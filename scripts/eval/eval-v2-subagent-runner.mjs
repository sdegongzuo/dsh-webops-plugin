import fs from 'node:fs'

// 冻结验收任务 v2 的真子代理配对执行器（在 DSH run_code 内传入 tools.subagent / wait_agent / list_agents）。
// 不绑定本机路径：poolUrl、sessionsRoot、fixtureUrls 与 checkpointFile 均由调用方传入。
export async function makeV2Runner(deps = {}) {
  const { subagentFn, waitAgentFn, listAgentsFn } = deps
  if (typeof subagentFn !== 'function' || typeof waitAgentFn !== 'function' || typeof listAgentsFn !== 'function') throw new Error('subagentFn/waitAgentFn/listAgentsFn 必填')
  const poolUrl = deps.poolUrl
  const sessionsRoot = deps.sessionsRoot
  const fixtureUrls = deps.fixtureUrls
  if (!poolUrl || !sessionsRoot || !fixtureUrls) throw new Error('poolUrl/sessionsRoot/fixtureUrls 必填')
  const provider = deps.provider || 'workbuddy'
  const model = deps.model || 'kimi-k3.2-flash'
  const runTimeoutMs = deps.runTimeoutMs || 300_000
  const graderMod = await import(new URL('./eval-v2-grader.mjs?ts=' + Date.now(), import.meta.url).href)
  const statsMod = await import(new URL('./eval-paired-stats.mjs', import.meta.url).href)

  const post = (url, body, timeoutMs = 120000) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(timeoutMs) }).then(r => r.json())

  async function runOne({ task, pairIndex, order, arm, tag, checkpointFile }) {
    const t0 = Date.now()
    await post(poolUrl + '/admin/begin-run', { task })
    const bridge = await post(poolUrl + '/open', { arm, tag: tag + '-' + task + '-p' + pairIndex + '-' + arm })
    if (!bridge.ok || bridge.buildShaMatched !== true) throw new Error('v2 桥启动失败或 buildSha 不匹配: ' + JSON.stringify(bridge).slice(0, 300))
    const inventory = () => post(bridge.url + '/inspect', { inventory: true }, 15000)
      .then(r => r.ok ? r.inventory ?? null : null).catch(() => null)
    const before = await inventory()
    if (!before || before.held?.length !== 0 || !Array.isArray(before.available)) {
      await post(poolUrl + '/close', { url: bridge.url }, 60000)
      throw new Error('预筛开始前无法确认独立标签基线，请检查会话桥版本与占用状态')
    }
    const runToken = 'V2RT-' + tag + '-' + task + '-p' + pairIndex + '-' + arm + '-' + Math.random().toString(36).slice(2, 7)
    const prompt = graderMod.buildV2Prompt(task, fixtureUrls, bridge.url) + '\n\n（外部评测追踪标识：runToken=' + runToken + '，仅用于运行记录匹配，请勿写入网页、表单或报告。）'
    const baseName = ('v2-' + tag + '-' + task + '-' + pairIndex + '-' + arm).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 25)
    const uniqueName = baseName + '-' + Math.random().toString(36).slice(2, 6)
    let timeoutFlag = false
    let subErr = ''
    let finished = false
    try {
      const spawnMs = Date.now()
      await subagentFn({ description: 'v2 ' + task + ' ' + arm + ' p' + pairIndex, name: uniqueName, prompt, provider, model })
      const deadline = Date.now() + runTimeoutMs
      while (Date.now() < deadline) {
        await waitAgentFn({ timeout_ms: 15000 })
        const la = await listAgentsFn({})
        const row = (la.agents || []).find(a => a.name === uniqueName)
        if (row && row.status === 'inactive' && Date.now() - spawnMs > 8000) { finished = true; break }
      }
      if (!finished) timeoutFlag = true
    } catch (e) {
      subErr = String((e && e.message) || e)
      timeoutFlag = true
    }
    // end-run 可能清场，必须先保存任务结束瞬间的标签证据。
    const tabInventory = { before, after: await inventory() }
    const heldTabsRemaining = tabInventory.after?.held?.length
    let end
    try {
      end = await post(poolUrl + '/admin/end-run', { url: bridge.url, task }, 180000)
    } catch (e) {
      try { await post(poolUrl + '/close', { url: bridge.url }, 60000) } catch {}
      throw new Error('end-run 采集失败: ' + String(e?.message ?? e) + ' subErr=' + subErr)
    }
    if (!end.ok) throw new Error('end-run 失败: ' + JSON.stringify(end).slice(0, 300))
    const modelLogs = end.modelLogs || []
    let events = [], metricErr = null, sessionId = null
    let summary = { M: 0, D: 0, D_biz: 0, Grand: 0, NonCache: 0, wall_ms: 0, Q: 0, finalText: '', sessionToolCalls: [], overTurnLimit: false, overTimeLimit: false }
    try {
      const found = statsMod.findAndMeasureSubagentSession({ sessionsRoot, runToken, bridgeLogs: modelLogs, sinceMs: t0 - 120000 })
      sessionId = found.sessionId
      events = statsMod.readSessionJsonlFromZstd(found.sessionFile)
      const rawM = statsMod.computeRunMetricsFromEvents(events, end.logs || modelLogs)
      const s = graderMod.extractSessionSummary(events, end.logs || modelLogs, () => rawM)
      summary = s
      summary.metrics = { D: s.D, D_biz: rawM.D_biz, M: s.M, Q: s.Q, Grand: rawM.Grand, NonCache: rawM.NonCache, wall_ms: s.wall_ms, secondary_folds: rawM.secondary_folds }
    } catch (e) {
      metricErr = String((e && e.message) || e)
      summary.metrics = { D: 0, D_biz: 0, M: summary.M, Q: 0, Grand: summary.Grand, NonCache: summary.NonCache, wall_ms: summary.wall_ms, secondary_folds: 0 }
    }
    const grade = graderMod.gradeV2Run(task, {
      finalText: summary.finalText, sessionToolCalls: summary.sessionToolCalls, modelLogs,
      fixtureRequests: end.fixtureRequests || [], fixtureHashOk: end.fixtureVerify?.ok !== false,
      labRequests: end.labRequests || [], labState: end.labState || {},
      heldTabsRemaining, tabInventory, bridgeUrl: bridge.url,
    })
    if (timeoutFlag) {
      grade.correct = false
      grade.failedChecks.push('subagent_timeout_or_error')
    }
    if (metricErr) { grade.correct = false; grade.failedChecks.push('session_metrics_missing') }
    const rec = {
      tag, task, pairIndex, order, arm, runToken, subagentName: uniqueName, sessionId,
      model: provider + '/' + model,
      bridgeBuildSha: bridge.buildSha, expectedBuildSha: bridge.expectedBuildSha, schemaHash: bridge.schemaHash, buildShaMatched: bridge.buildShaMatched,
      bridgeLogPath: end.logPath, timeoutFlag, subErr, metricErr,
      metrics: summary.metrics,
      budget: { overTurnLimit: summary.overTurnLimit, overTimeLimit: summary.overTimeLimit, wallTotalMs: Date.now() - t0 },
      bridgeStats: {
        modelToolCalls: modelLogs.length,
        foldedCalls: modelLogs.filter(l => l.folded).length,
        isErrorCalls: modelLogs.filter(l => l.isError).length,
        inlineReceiptCharsSum: modelLogs.filter(l => !l.folded).reduce((s, l) => s + (l.receiptChars || 0), 0),
      },
      correct: grade.correct, checks: grade.checks, failedChecks: grade.failedChecks, hygieneIssues: grade.hygieneIssues,
      evidence: grade.evidence, fixtureRequests: end.fixtureRequests || [], labRequests: end.labRequests || [], labState: end.labState || {}, heldTabsRemaining, tabInventory, inspectText: end.inspectText,
      finalText: summary.finalText,
      modelCallSummary: modelLogs.map(l => ({ seq: l.seq, tool: l.tool, isError: l.isError === true, folded: l.folded === true, receiptChars: l.receiptChars || 0 })),
      savedAt: Date.now(),
    }
    if (checkpointFile) fs.appendFileSync(checkpointFile, JSON.stringify(rec) + '\n', 'utf8')
    return rec
  }
  return { runOne }
}
