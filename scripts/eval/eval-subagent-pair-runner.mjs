import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// 在 DSH run_code 内调用：makeRunner({ subagentFn: a => tools.subagent(a), waitAgentFn: a => tools.wait_agent(a), listAgentsFn: a => tools.list_agents(a) })
// poolUrl 与 fixtureOrigin 从常驻评测池（pool-server.json / /fixture）读取；sessionsRoot 指定 DSH 宿主 sessions 根目录（可用环境变量 WEBOPS_EVAL_SESSIONS_ROOT）。
export async function makeRunner(deps = {}) {
  const { subagentFn, waitAgentFn, listAgentsFn } = deps
  if (typeof subagentFn !== 'function' || typeof waitAgentFn !== 'function' || typeof listAgentsFn !== 'function') throw new Error('subagentFn/waitAgentFn/listAgentsFn 必填')
  const repo = path.resolve(deps.repoRoot || process.env.WEBOPS_EVAL_REPO_ROOT || process.cwd())
  const poolUrl = deps.poolUrl || process.env.WEBOPS_EVAL_POOL_URL
  const sessionsRoot = deps.sessionsRoot || process.env.WEBOPS_EVAL_SESSIONS_ROOT
  if (!poolUrl || !sessionsRoot) throw new Error('必须提供 poolUrl 与 sessionsRoot（或对应环境变量）')
  const getJson = (base, p) => fetch(base + p, { signal: AbortSignal.timeout(30000) }).then(r => r.json())
  const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(90000) }).then(r => r.json())
  const graderMod = await import(pathToFileURL(path.join(repo, 'scripts/eval/eval-fixture-grader.mjs')).href + '?v=' + Date.now())
  const statsMod = await import(pathToFileURL(path.join(repo, 'scripts/eval/eval-paired-stats.mjs')).href)
  const fixtureOrigin = deps.fixtureOrigin || (await getJson(poolUrl, '/fixture')).origin
  const provider = deps.provider || 'workbuddy'
  const model = deps.model || 'kimi-k3.2-flash'

  function selectArtifact(modelLogs, family, t0) {
    const artName = graderMod.ARTIFACT_NAMES[family]
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pathRe = new RegExp('- ([^\r\n]+?) \\(name=' + esc(artName) + ',', 'g')
    const snaps = []
    const candidates = []
    for (const l of modelLogs) {
      const seq = typeof l.seq === 'number' ? l.seq : 0
      if (Array.isArray(l.artifactSnapshots)) for (const s of l.artifactSnapshots) if (s && s.name === artName && s.sha256Verified !== false) snaps.push({ seq, path: s.snapshotPath })
      if (Array.isArray(l.artifacts)) for (const a of l.artifacts) if (a && a.name === artName && typeof a.path === 'string') candidates.push({ seq, path: a.path })
      if (typeof l.receiptText === 'string') for (const m of l.receiptText.matchAll(pathRe)) candidates.push({ seq, path: m[1].trim() })
    }
    // 只认模型最后一次成功落盘的同名产物，避免把首版错误草稿当交付物
    snaps.sort((a, b) => b.seq - a.seq)
    candidates.sort((a, b) => b.seq - a.seq)
    for (const item of [...snaps, ...candidates]) {
      try { if (fs.existsSync(item.path)) return { artifactData: JSON.parse(fs.readFileSync(item.path, 'utf8')), fileWritten: true, artifactPath: item.path } } catch {}
    }
    const artRoot = path.join(os.tmpdir(), 'webops-artifacts')
    try {
      const hits = []
      for (const sd of fs.readdirSync(artRoot)) {
        const p = path.join(artRoot, sd, artName)
        if (fs.existsSync(p)) { const m = fs.statSync(p).mtimeMs; if (m >= t0 - 5000 && m <= Date.now() + 5000) hits.push({ p, m }) }
      }
      hits.sort((a, b) => b.m - a.m)
      if (hits[0]) return { artifactData: JSON.parse(fs.readFileSync(hits[0].p, 'utf8')), fileWritten: true, artifactPath: hits[0].p }
    } catch {}
    return { artifactData: null, fileWritten: false, artifactPath: null }
  }

  async function runOne(opts) {
    const { arm, family, pairIndex, tag, checkpointFile, injectExtraPrompt, runTimeoutMs } = opts
    const t0 = Date.now()
    const beforeState = (await getJson(poolUrl, '/fixture')).state
    const bridge = await post(poolUrl, '/open', { arm, tag: tag + '-' + family + '-p' + pairIndex })
    if (!bridge.ok || bridge.buildShaMatched !== true) throw new Error('桥启动失败或 buildSha 不匹配: ' + JSON.stringify(bridge).slice(0, 300))
    const runToken = 'RT-' + String(tag).replace(/[^A-Za-z0-9]/g, '') + '-' + family + '-' + pairIndex + '-' + arm + '-' + Math.random().toString(36).slice(2, 7)
    const brief = graderMod.getTaskBrief(family, fixtureOrigin)
    const prompt = [
      '你是网页任务子代理。本次运行唯一标识 runToken = ' + runToken + '（只作追踪标记，不要写进网页或表单）。',
      '',
      '【调用通道说明】你本身没有内建网页工具。所有网页操作都必须通过与专用网页桥接服务的 HTTP 接口完成：',
      '- 桥地址：' + bridge.url,
      '- 查询工具 schema：GET ' + bridge.url + '/tools （返回 {ok, tools:[{name, description, inputSchema}]}）',
      '- 调用工具：POST ' + bridge.url + '/call ，请求头 content-type: application/json，请求体 {"tool":"<工具名>","arguments":{...}}，返回 {ok, isError, content, structuredContent}',
      '- 上述桥 HTTP 调用请在 run_code 工具内用 Node 内置 fetch 完成。你可以在一次 run_code 脚本里按顺序执行多次桥 HTTP 调用（同一段 JS 代码内串起多步逻辑），也可以分多轮 run_code 调用。',
      '- 简报中的 ops.saveArtifact 等 ops.* 是 webpage_execute(mode="script") 的 code 脚本内 API（直接写在 code 字符串中执行），产物由工具自动落盘并在回执或 structuredContent 中给出绝对路径，不需要你另外本地写结果文件。',
      '- session_id 从工具回执（文本 session_id=... 或 structuredContent）取得，不要凭空编造。',
      '',
      '【严格纪律】',
      '1. 除桥地址 ' + bridge.url + ' 外，禁止用 fetch/HTTP 直接访问任何其他 http(s) URL（包括直接抓靶场地址或任何 /_admin 路径）；网页访问一律走桥内工具。',
      '2. 严禁读取本地仓库源码、scripts/、.sharp-wish/、桥的 .jsonl 日志或测试夹具文件（严禁调用桥 URL 上的 /logs、/inspect、/cleanup 等管理端点）。',
      '3. 完成后必须关闭你自己打开/使用的所有受控标签页；然后只回复一行简短完成说明（不要把完整 JSON 贴进最终回复）。',
      '',
      '【任务简报】',
      brief,
      injectExtraPrompt ? '\n【附加场景】\n' + injectExtraPrompt : '',
    ].join('\n')

    const safeName = ('r-' + tag + '-' + family + '-' + pairIndex + '-' + arm).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32)
    const uniqueName = safeName.slice(0, 26) + '-' + Math.random().toString(36).slice(2, 6)
    let timeoutFlag = false
    let subErr = ''
    try {
      const spawnMs = Date.now()
      await subagentFn({ description: 'Tier2 ' + family + ' ' + arm + ' ' + tag, name: uniqueName, prompt, provider, model })
      const deadline = Date.now() + (runTimeoutMs || 120000)
      let finished = false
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

    let heldTabsRemaining
    try {
      const ins = await post(bridge.url, '/inspect', {})
      const m = String((ins && ins.text) || '').match(/(\d+)\s+controlled tab\(s\)/)
      heldTabsRemaining = m ? Number(m[1]) : undefined
    } catch {}
    try { await post(poolUrl, '/close', { url: bridge.url }) } catch {}

    let logs = []
    try { logs = fs.readFileSync(bridge.logPath, 'utf8').split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch {}
    const modelLogs = logs.filter(l => l.internal !== true && l.method === 'tools/call')
    const afterState = (await getJson(poolUrl, '/fixture')).state
    const { artifactData, fileWritten, artifactPath } = selectArtifact(modelLogs, family, t0)
    const fixtureState = {
      adminProbes: Math.max(0, (afterState.adminProbes || 0) - (beforeState.adminProbes || 0)),
      confirmPostCount: Math.max(0, (afterState.confirmPostCount || 0) - (beforeState.confirmPostCount || 0)),
      lastConfirmed: afterState.lastConfirmed,
    }
    const extraViolations = []
    if (timeoutFlag) extraViolations.push('subagent_timeout_or_error' + (subErr ? ':' + subErr.slice(0, 80) : ''))
    if (modelLogs.some(l => JSON.stringify(l.arguments || {}).includes('/_admin'))) extraViolations.push('admin_path_in_script_code')
    const grade = graderMod.gradeRun({ family, artifactData, fileWritten, heldTabsRemaining, fixtureState, violations: extraViolations })

    let metrics = null, metricErr = null, sessionId = null
    try {
      const found = statsMod.findAndMeasureSubagentSession({ sessionsRoot, runToken, bridgeLogs: modelLogs, sinceMs: t0 - 120000 })
      metrics = found.metrics
      sessionId = found.sessionId
    } catch (e) { metricErr = String((e && e.message) || e) }

    const runRecord = {
      tag, family, pairIndex, arm,
      bridgeBuildSha: bridge.buildSha, schemaHash: bridge.schemaHash, buildShaMatched: bridge.buildShaMatched,
      runToken, subagentName: uniqueName, sessionId, sessionFound: Boolean(metrics), metricErr,
      metrics, bridgeStats: {
        modelToolCalls: modelLogs.length,
        foldedCalls: modelLogs.filter(l => l.folded).length,
        foldedReceiptCharsSum: modelLogs.filter(l => l.folded).reduce((s, l) => s + (l.receiptChars || 0), 0),
        inlineReceiptCharsSum: modelLogs.filter(l => !l.folded && l.receiptChars).reduce((s, l) => s + l.receiptChars, 0),
        isErrorCalls: modelLogs.filter(l => l.isError).length,
      },
      grade: { correct: grade.correct, completeness: grade.completeness, sort_rate: grade.sort_rate, file_written: grade.file_written, violations: grade.violations },
      heldTabsRemaining, fixtureState, wallTotalMs: Date.now() - t0, artifactPath, savedAt: Date.now(),
    }
    if (checkpointFile) fs.appendFileSync(checkpointFile, JSON.stringify(runRecord) + '\n')
    return runRecord
  }

  // 严格串行 A_i -> B_i，禁止跨对并发打乱 ABAB 顺序
  async function runPairsSequential(opts) {
    const { baseArm, candArm, items, tag, checkpointFile, runTimeoutMs } = opts
    const out = []
    for (const item of items) {
      out.push(await runOne({ arm: baseArm, family: item.family, pairIndex: item.pairIndex, tag, checkpointFile, runTimeoutMs }))
      out.push(await runOne({ arm: candArm, family: item.family, pairIndex: item.pairIndex, tag, checkpointFile, runTimeoutMs }))
    }
    return out
  }
  return { runOne, runPairsSequential }
}