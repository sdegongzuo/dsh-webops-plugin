// Tier 1 历史真实轨迹离线反事实回放（规格 3.1）。
// 直接消费 docs/records/raw-evals-2026-12-23/R1..R5.jsonl，使用 tsImport 加载工作区当前 TS 实现（compact/execute/mcp），0 模型 Token。
// 数据还原原则：能从后续内联回执/折叠预览/管道串还原的真实字段 100% 取原件；仅对未内联的 artifact.sample 字符串做长度校准，使 JSON.stringify(value).length 与归档 total_chars 逐字节相等。
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const repoRootDefault = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function extractBalancedJson(text, marker) {
  const idx = text.indexOf(marker)
  if (idx < 0) return null
  const start = text.indexOf('{', idx)
  if (start < 0) return null
  let depth = 0, inStr = false, esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (esc) { esc = false; continue }
    if (ch === '\\') { esc = true; continue }
    if (ch === '"') inStr = !inStr
    if (!inStr) {
      if (ch === '{') depth++
      else if (ch === '}') { depth--; if (depth === 0) return JSON.parse(text.slice(start, i + 1)) }
    }
  }
  return null
}

function extractNumberedArrayObjects(text) {
  const out = []
  for (const line of text.split('\n')) {
    const m = /^\s*\d+\s+(\{.*\})\s*$/.exec(line)
    if (m) { try { out.push(JSON.parse(m[1])) } catch {} }
  }
  return out
}

function extractArtifacts(content) {
  const out = []
  for (const m of content.matchAll(/- (.+?) \(name=([^,]+), mime=([^,]+), bytes=(\d+), sha256=([0-9a-f]+)\)/g)) {
    out.push({ path: m[1], name: m[2], mime: m[3], bytes: Number(m[4]), sha256: m[5], sample: '' })
  }
  return out
}

function calibrateSample(value, targetChars) {
  // 调整 value 树内所有 key==='sample' 字符串总长度，使 JSON.stringify(value).length 恰好等于 targetChars
  const holders = []
  const walk = obj => {
    if (!obj || typeof obj !== 'object') return
    for (const k of Object.keys(obj)) {
      if (k === 'sample' && typeof obj[k] === 'string') holders.push(obj)
      else walk(obj[k])
    }
  }
  walk(value)
  for (const h of holders) h.sample = ''
  const baseLen = JSON.stringify(value).length
  const deficit = targetChars - baseLen
  if (holders.length === 0 || deficit < 0) return { exact: JSON.stringify(value).length === targetChars, deficit, uncalibrated: true }
  // JSON 字符串内的普通 'x' 不产生额外转义，每字符精确贡献 1 字节长度。
  holders.forEach((h, i) => {
    const len = i === holders.length - 1 ? 0 : Math.floor(deficit / holders.length)
    h.sample = 'x'.repeat(len)
  })
  const last = holders[holders.length - 1]
  const remain = targetChars - JSON.stringify(value).length
  if (remain >= 0) last.sample = 'x'.repeat(remain)
  return { exact: JSON.stringify(value).length === targetChars, deficit, uncalibrated: remain < 0, actualChars: JSON.stringify(value).length }
}

export async function runCounterfactualReplay(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? repoRootDefault)
  const rawDir = resolve(options.rawDir ?? join(repoRoot, 'docs', 'records', 'raw-evals-2026-12-23'))
  const { tsImport } = await import('tsx/esm/api')
  const compactMod = await tsImport(pathToFileURL(join(repoRoot, 'src/tool-browser/tools/execute-compact.ts')).href, import.meta.url)
  const diagMod = await tsImport(pathToFileURL(join(repoRoot, 'src/tool-browser/tools/diagnostics.ts')).href, import.meta.url)
  const foldMod = await tsImport(pathToFileURL(join(repoRoot, 'src/tool-browser/tools/execute-fold.ts')).href, import.meta.url)
  const mcpMod = await tsImport(pathToFileURL(join(repoRoot, 'src/peripheral/mcp.ts')).href, import.meta.url)
  const { compactHomogeneousTables, expandCompactTables, safeBatchQueryHint } = compactMod
  const { dedupeArtifactDisplay, executeInlineFits } = diagMod
  const { foldExecuteValue } = foldMod
  const { responseResult, structuredContentFor } = mcpMod

  const SCRIPT_INLINE_BUDGET = 6400 // executeInlineBudget(maxInlineChars=6900, overhead=500)
  const QUERY_INLINE_BUDGET = 6650   // executeInlineBudget(maxInlineChars=6900, overhead=250)

  function loadSteps(fileName) {
    return readFileSync(join(rawDir, fileName), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  }
  function stepContent(steps, idx) { return String(steps.find(s => s.step_index === idx)?.content ?? '') }
  function plannerCode(steps, idx) {
    const s = steps.find(x => x.step_index === idx)
    const tc = (s?.tool_calls ?? []).find(t => (t.args?.ToolName || t.name) === 'webpage_execute')
    return tc?.args?.Arguments?.code ?? ''
  }

  // 候选决策：精确复刻 diagnostics.ts script 分支的 普通JSON -> 紧凑表试算 -> 折叠 流程（使用导出纯函数）。
  function candidateInlineDecision(value, baseMeta, budget) {
    const displayValue = dedupeArtifactDisplay(value, baseMeta.artifacts ?? [])
    const plainOut = { ...baseMeta, value: displayValue, result_state: 'inline' }
    const plainFits = executeInlineFits(plainOut, budget)
    const compacted = compactHomogeneousTables(displayValue)
    const tableOut = { ...baseMeta, value: compacted.value, result_state: 'inline' }
    const tableFits = compacted.compacted && executeInlineFits(tableOut, budget)
    let chosen = plainOut, mode = 'plain-inline'
    if (!plainFits) {
      if (tableFits) { chosen = tableOut; mode = 'compact-table-inline' }
      else {
        const foldBudget = Math.max(1200, budget - 1200)
        const folded = foldExecuteValue(displayValue, foldBudget)
        const hintObj = safeBatchQueryHint(displayValue, budget)
        const qHint = hintObj?.hint ?? folded.query_hint
        let sliceLen = null, secondaryFoldAvoided = null
        if (qHint) {
          try {
            const sliced = vm.runInNewContext(qHint.replace(/^data/, 'data'), { data: displayValue })
            sliceLen = JSON.stringify(sliced).length
            secondaryFoldAvoided = executeInlineFits({ ...baseMeta, value: sliced, result_state: 'inline' }, budget)
          } catch { secondaryFoldAvoided = false }
        }
        chosen = { ...baseMeta, result_id: 'replay-rid', total_chars: JSON.stringify(value).length, folded: true, result_state: 'cached', ...(folded.value !== undefined ? { value: folded.value } : {}), ...(folded.folded_fields ? { folded_fields: folded.folded_fields } : {}), query_hint: qHint }
        return { folded: true, mode: 'folded-cached', inlineOut: chosen, inlineOutChars: JSON.stringify(chosen).length, qHint, sliceLen, secondaryFoldAvoided }
      }
    }
    return { folded: false, mode, inlineOut: chosen, inlineOutChars: JSON.stringify(chosen).length, valueChars: JSON.stringify(displayValue).length, tableCompacted: compacted.compacted, losslessRoundTrip: compacted.compacted ? JSON.stringify(expandCompactTables(compacted.value)) === JSON.stringify(displayValue) : true }
  }

  const r5 = loadSteps('R5-35a3b329.jsonl')
  const r4 = loadSteps('R4-56ec9af8.jsonl')
  const cases = []

  // 1. R5 s26（模型 step 26 触发、GENERIC step 27 回执折叠 total_chars=6423；s28 追查查询，s29 返回 12 行）
  {
    const foldGen = stepContent(r5, 27)
    const fj = extractBalancedJson(foldGen, '{"value":')
    const rows = extractNumberedArrayObjects(stepContent(r5, 29))
    const arts = extractArtifacts(stepContent(r5, 29))
    const value = { jsonArt: arts[0], csvArt: arts[1], rankedCount: fj.value.rankedCount, sampleCount: fj.value.sampleCount, rankingPreview: rows }
    const cal = calibrateSample(value, 6423)
    const artifactsMeta = arts.map(a => ({ path: a.path, name: a.name, mime: a.mime, bytes: a.bytes, sha256: a.sha256 }))
    const baseMeta = { session_id: 't2', method: 'script', has_value: true, epoch: 1, url: 'https://www.bqduo.cc/book_1_1/', navigated: false, truncated: false, ops: 7, artifacts: artifactsMeta }
    const cand = candidateInlineDecision(value, baseMeta, SCRIPT_INLINE_BUDGET)
    // 验证历史折叠回执的 artifact 路径/sha256 在 candidates 展示中已替换为 artifact_ref
    const displayHasArtifactRef = JSON.stringify(cand.inlineOut).includes('artifact_ref')
    // 原模型的查询代码 data.rankingPreview 在候选内联结果中直接可读，无需再查询
    cases.push({
      id: 'R5-s26', archivedReceiptStep: 27, followUpQueryStep: 28,
      reconstructed: { rowsRecovered: rows.length, artifactCount: arts.length, calibration: cal },
      baseline: { total_chars: 6423, folded: 6423 > SCRIPT_INLINE_BUDGET, followUpQueryRounds: 1 },
      candidate: { folded: cand.folded, mode: cand.mode, inlineOutChars: cand.inlineOutChars, valueChars: cand.valueChars, displayHasArtifactRef, losslessRoundTrip: cand.losslessRoundTrip, avoidsFollowUpQuery: !cand.folded },
      foldAvoided: !cand.folded,
      ...(cand.secondaryFoldAvoided !== undefined ? { queryHintSafety: { qHint: cand.qHint, sliceLen: cand.sliceLen, secondaryFoldAvoided: cand.secondaryFoldAvoided } } : {}),
    })
  }

  // 2. R4 s31 首折（total_chars=7298）与 R4 s32 查询二次折叠（s34 回执 total_chars=6725）
  {
    const foldGen31 = stepContent(r4, 31)
    const fj = extractBalancedJson(foldGen31, '{"value":')
    const previewRows = fj.folded_fields.rankingCompact.preview || []
    const templateKeys = Object.keys(previewRows[0] ?? { rank: 1, title: '', cat: '', author: '', status: '', updatedAt: '', latest: '', l0Words: null, l1Words: null, ch1Words: null, hasChUrls: false })
    // 从 s37 管道串恢复 12 行全部字段
    const pipeMatch = stepContent(r4, 37).match(/\["[\s\S]*?\]/)
    const pipeRows = pipeMatch ? JSON.parse(pipeMatch[0]) : []
    const rows = pipeRows.map(str => {
      const p = String(str).split('|')
      const num = s => s === '-' || s === undefined ? null : Number(s)
      const obj = {
        rank: Number(p[0]), title: p[1], cat: p[2], author: p[3], status: p[4], updatedAt: p[5], latest: p[6],
        l0Words: num((p[7] || '').replace('L0:', '')),
        l1Words: num((p[8] || '').replace('L1:', '')),
        ch1Words: num((p[9] || '').replace('ch1:', '')),
        hasChUrls: (p[10] || '').replace('chUrl:', '') === 'true',
      }
      const ordered = {}
      for (const k of templateKeys) ordered[k] = obj[k]
      return ordered
    })
    // 交叉核对前 3 行与 folded_fields.preview 原件一致（只记录不一致键，不篡改）
    const previewMismatches = []
    for (let i = 0; i < previewRows.length && i < rows.length; i++) {
      for (const k of templateKeys) if (JSON.stringify(previewRows[i][k]) !== JSON.stringify(rows[i][k])) previewMismatches.push({ row: i, key: k, preview: previewRows[i][k], parsed: rows[i][k] })
    }
    // s36 恢复 3 条 hop4L1 样本值；按归档 planner s29 脚本补齐 13 键中的非查询投影字段（category/kind/url/ok/status/rawNonWsLen）。
    const s36Arr = extractNumberedArrayObjects(stepContent(r4, 36))
    const hopCats = ['玄幻魔法', '玄幻魔法', '科幻小说']
    const hopUrls = ['https://www.bqduo.cc/biquge/57_57132/c45271537.html', 'https://www.bqduo.cc/biquge/38_38296/c969747455.html', 'https://www.bqduo.cc/biquge/1_1127/c45264499.html']
    const hop4L1 = s36Arr.map((x, i) => ({
      bookTitle: x.bookTitle, category: hopCats[i], kind: 'latest', url: hopUrls[i], ok: true, status: 200,
      transport_used: x.t, timings_ms: { fetch_or_nav: x.ms }, chapterTitle: x.chapterTitle,
      wordCount: x.wordCount, excerpt50: x.excerpt50, isPlaceholder: x.isPlaceholder, rawNonWsLen: x.wordCount,
    }))
    const arts31 = extractArtifacts(foldGen31)
    const artifacts = { json: arts31[0], csv: arts31[1] }
    const l1Batch = { succeeded: 3, failed: 0, hop4L1 }
    const value = { elapsed_ms: fj.value.elapsed_ms, l1Batch, artifacts, rankingCompact: rows }
    // 线性校准：timings_ms.phaseNote 不被 s32 查询投影，只贡献 value 长度差；公共 sample 同时计入 value 与 query 结果。
    // 因此解一组整数相位使同一对象严格满足 JSON.stringify(value).length=7298 与 queryResult=6725。
    const qCode = plannerCode(r4, 32)
    const runQ = () => vm.runInNewContext('(' + qCode + ')', { data: value, timeout: 3000 })
    const diffTarget = 7298 - 6725
    const diffBase = JSON.stringify(value).length - JSON.stringify(runQ()).length
    const phaseNoteLen = Math.max(0, diffTarget - diffBase)
    hop4L1[0].timings_ms.phaseNote = 't'.repeat(phaseNoteLen)
    const calInit = calibrateSample(value, 7298)
    const queryResult = runQ()
    const queryActualChars = JSON.stringify(queryResult).length
    const baseMeta = { session_id: 't2', method: 'script', has_value: true, epoch: 0, url: 'https://www.bqduo.cc/', navigated: false, truncated: false, ops: 7, artifacts: [artifacts.json, artifacts.csv] }
    const candInit = candidateInlineDecision(value, baseMeta, SCRIPT_INLINE_BUDGET)

    // 真实查询分支 base = entry.metadata（含原脚本 artifacts 描述数组），dedupe 因此生效
    const queryBaseMeta = { ...baseMeta, method: 'script' }
    const candQuery = candidateInlineDecision(queryResult, queryBaseMeta, QUERY_INLINE_BUDGET)

    cases.push({
      id: 'R4-s31-initial-fold', archivedReceiptStep: 31,
      reconstructed: { rowsRecovered: rows.length, hop4L1Recovered: hop4L1.length, previewCrossCheckMismatches: previewMismatches, calibration: calInit, phaseNoteLen, queryCharsWithSameValue: queryActualChars, bothLengthsExact: JSON.stringify(value).length === 7298 && queryActualChars === 6725, scalarNote: 'l1Batch.succeeded/failed 标量取 3/0，hop4L1[0].timings_ms.phaseNote 为未查询投影字段的校准填充' },
      baseline: { total_chars: 7298, folded: 7298 > SCRIPT_INLINE_BUDGET, followUpQueryRounds: 1 },
      candidate: { folded: candInit.folded, mode: candInit.mode, inlineOutChars: candInit.inlineOutChars, valueChars: candInit.valueChars, losslessRoundTrip: candInit.losslessRoundTrip, avoidsFollowUpQuery: !candInit.folded },
      foldAvoided: !candInit.folded,
    })
    cases.push({
      id: 'R4-s32-secondary-fold', plannerStep: 32, archivedReceiptStep: 34,
      reconstructed: { queryCodeSource: 'archived planner step 32 verbatim', queryValueJsonChars: queryActualChars, archivedSecondaryTotalChars: 6725, exactMatchArchivedTotalChars: queryActualChars === 6725 },
      baseline: { total_chars: 6725, folded: true, isSecondaryFold: true },
      candidate: { folded: candQuery.folded, mode: candQuery.mode, inlineOutChars: candQuery.inlineOutChars, valueChars: candQuery.valueChars, losslessRoundTrip: candQuery.losslessRoundTrip, queryHintSafety: candQuery.folded ? { qHint: candQuery.qHint, sliceLen: candQuery.sliceLen, secondaryFoldAvoided: candQuery.secondaryFoldAvoided } : null },
      secondaryFoldAvoided: !candQuery.folded,
      foldAvoided: !candQuery.folded,
    })
  }

  // 全量扫描 R1..R5 所有 execute 折叠回执，统计 [0.9*budget, 1.3*budget] = [5760, 8320] 临界折叠带。
  const allFoldEvents = []
  for (const f of readdirSync(rawDir).filter(n => /^R[1-5]-.*\.jsonl$/.test(n)).sort()) {
    const steps = loadSteps(f)
    for (const s of steps) {
      if (s.type !== 'GENERIC') continue
      const c = String(s.content ?? '')
      const m = c.match(/result_id=([0-9a-f-]+), total_chars=(\d+)/)
      if (m) allFoldEvents.push({ file: f.slice(0, 2), step_index: s.step_index, total_chars: Number(m[2]), inScriptNearMissBand: Number(m[2]) >= SCRIPT_INLINE_BUDGET * 0.9 && Number(m[2]) <= SCRIPT_INLINE_BUDGET * 1.3, queryFollowedNextStep: steps.some(n => n.step_index > s.step_index && n.type === 'PLANNER_RESPONSE' && (n.tool_calls || []).some(t => t.args?.Arguments?.result_id === m[1] || (t.args?.Arguments?.code || '').includes('data'))) })
    }
  }
  const nearMissBandTotal = allFoldEvents.filter(e => e.inScriptNearMissBand).length

  // AC-08 structuredContent 双轨回放：取 R4 真实快照 GENERIC 大纲原文构造 responseResult 双轨输出，测量字节降幅。
  const snapGen = r4.find(s => s.type === 'GENERIC' && String(s.content || '').includes('ref epoch') && String(s.content || '').includes('[ref='))
  const snapTextRaw = String(snapGen?.content ?? '')
  const bodyStart = snapTextRaw.indexOf('[untrusted external data]')
  const outlineBody = bodyStart >= 0 ? snapTextRaw.slice(bodyStart + '[untrusted external data]'.length).split('\n').filter(l => !l.startsWith('Created At') && !l.startsWith('Completed At')).join('\n').trim() : '- button \"a\" [ref=e1]'
  const refMatches = [...outlineBody.matchAll(/\[ref=(e\d+)\]/g)]
  const refs = refMatches.map(m => ({ ref: m[1], role: 'button', name: 'control' }))
  const snapData = { session_id: 't2', url: 'https://www.bqduo.cc/', title: '回放页', epoch: 1, truncated: false, outline: outlineBody, refs, observation_id: 1 }
  const baselineStructured = structuredContentFor({ ok: true, requestId: '', dispatchState: 'dispatched', data: snapData, content: [] })
  const candMcp = responseResult({ ok: true, requestId: 'r', dispatchState: 'dispatched', data: snapData, content: [{ type: 'text', text: 'Snapshot\n' + outlineBody }] })
  const baselineStructuredChars = JSON.stringify(baselineStructured).length
  const candidateStructuredChars = JSON.stringify(candMcp.structuredContent).length
  const scReductionRatio = 1 - candidateStructuredChars / baselineStructuredChars

  // AC-08 内联 execute：baseline structuredContent 含完整 data.value，候选只留控制面且文本包含完整值
  const sampleInlineVal = compactHomogeneousTables(extractNumberedArrayObjects(stepContent(r5, 29))).value
  const inlineTextBody = 'script result\n' + JSON.stringify({ rows: sampleInlineVal })
  const inlineData = { session_id: 't2', method: 'script', has_value: true, epoch: 1, url: 'https://www.bqduo.cc/', truncated: false, result_state: 'inline', value: sampleInlineVal }
  const inlineBaselineSc = structuredContentFor({ ok: true, requestId: '', dispatchState: 'dispatched', data: inlineData, content: [] })
  const inlineCandRes = responseResult({ ok: true, requestId: 'r2', dispatchState: 'dispatched', data: inlineData, content: [{ type: 'text', text: inlineTextBody }] })
  const inlineBaselineScChars = JSON.stringify(inlineBaselineSc).length
  const inlineCandScChars = JSON.stringify(inlineCandRes.structuredContent).length
  const inlineText = (inlineCandRes.content || []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
  const inlineFullValuePresentInText = inlineText.includes(JSON.stringify(sampleInlineVal))

  const r5Case = cases.find(c => c.id === 'R5-s26')
  const r4InitCase = cases.find(c => c.id === 'R4-s31-initial-fold')
  const r4SecCase = cases.find(c => c.id === 'R4-s32-secondary-fold')
  const gate = {
    r5FoldEliminated: r5Case.foldAvoided === true,
    r4InitialFoldEliminated: r4InitCase.foldAvoided === true,
    r4SecondaryFoldEliminated: r4SecCase.secondaryFoldAvoided === true,
    structuredContentReductionAtLeast50Pct: scReductionRatio >= 0.5,
    inlineExecuteFullValueInTextNotStructured: inlineFullValuePresentInText && inlineCandScChars < inlineBaselineScChars,
  }
  const pass = Object.values(gate).every(Boolean)

  return {
    generatedAt: new Date().toISOString(),
    tier: 'Tier-1-deterministic-counterfactual-replay',
    inputs: { rawDir, files: readdirSync(rawDir).filter(n => /^R[1-5]-.*\.jsonl$/.test(n)).sort() },
    budgets: { mcpMaxInlineChars: 6900, scriptInlineBudget: SCRIPT_INLINE_BUDGET, queryInlineBudget: QUERY_INLINE_BUDGET, nearMissBand: [Math.round(SCRIPT_INLINE_BUDGET * 0.9), Math.round(SCRIPT_INLINE_BUDGET * 1.3)] },
    summary: {
      fold_avoided_count: cases.filter(c => c.foldAvoided).length,
      secondary_fold_avoided_count: cases.filter(c => c.secondaryFoldAvoided === true).length,
      named_fold_cases_total: cases.length,
      named_cases_fold_avoided: cases.filter(c => c.foldAvoided).length,
      near_miss_folds_total_in_r1_r5: nearMissBandTotal,
      content_chars_delta: r5Case.candidate.inlineOutChars - 6423,
      content_chars_delta_named_total: cases.reduce((s, c) => s + (c.candidate.inlineOutChars - (c.baseline.total_chars)), 0),
      structured_content_chars_delta: candidateStructuredChars - baselineStructuredChars,
      structured_content_reduction_ratio: scReductionRatio,
      execute_inline_structured_reduction_ratio: 1 - inlineCandScChars / inlineBaselineScChars,
    },
    scanAllHistoricalFolds: allFoldEvents,
    namedCases: cases,
    structuredContentReplay: {
      snapshot: { baselineStructuredChars, candidateStructuredChars, reductionRatio: scReductionRatio, outlineLines: outlineBody.split('\n').length, textStillContainsFullOutline: candMcp.content.filter(b => b.type === 'text').some(b => (b.text ?? '').includes(outlineBody.slice(0, 80))) },
      executeInline: { baselineStructuredChars: inlineBaselineScChars, candidateStructuredChars: inlineCandScChars, reductionRatio: 1 - inlineCandScChars / inlineBaselineScChars, fullValueInText: inlineFullValuePresentInText },
    },
    gate,
    pass,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const i = argv.indexOf('--out')
  const outPath = i >= 0 && argv[i + 1] ? resolve(argv[i + 1]) : resolve(repoRootDefault, '.sharp-wish', 'evidence-turns-token', 'tier1-replay.json')
  const report = await runCounterfactualReplay({})
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
  process.stdout.write(JSON.stringify({ outPath, pass: report.pass, gate: report.gate, summary: report.summary, named: report.namedCases.map(c => ({ id: c.id, baselineTotal: c.baseline.total_chars, candidateMode: c.candidate.mode, candidateInlineOutChars: c.candidate.inlineOutChars, foldAvoided: c.foldAvoided })) }, null, 2) + '\n')
  if (!report.pass) process.exitCode = 1
}
