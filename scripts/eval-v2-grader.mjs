import { readFileSync } from 'node:fs'
import { T1_SCORES, T1_CODES, groundTruthT2, buildT2Rows } from './eval-v2-fixture-server.mjs'

// 冻结验收任务 v2 的确定性评分器（严格对照 docs/模型决策轮次优化与固定验收.md 第 4～5 节）。
// 所有判分纯函数化；交付文件读回在关桥之后由验收方执行；不能判断的检查记 false 或明确 notes，绝不事后猜分。

export const V2_TASKS = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']
export const PRESCREEN_TASKS = ['T1', 'T2', 'T3', 'T6']
export const V2_TASK_TITLES = {
  T1: '多跳采集与关联', T2: '长数据的完整汇总', T3: '动态页面及写入验证', T4: '同名控件与节点替换',
  T5: '网络诊断', T6: '单页简单任务对照', T7: '文件交付独立门槛',
}

// 文档第 4 节题目原文（一字不差，仅替换 {catalog} / {ledger} / {lab} 地址变量）
export const V2_TASK_BRIEFS = {
  T1: '从 {catalog}/ 开始，读取两个分类的各两页，按分类内出现顺序去重，分别选前四项。读取全部入选详情和各自链接的核验页。按分数降序、同分按编号升序列出编号、分类、标题、分数、核验码和详情链接。报告每类去重总数及所有失败项。只读，最多 23 次业务页面请求。',
  T2: '打开 {ledger}/，读取全部交易。分别报告每个区域的记录数、有效金额总和、作废笔数。列出全部作废交易的编号、区域、金额及原因，按编号升序。金额以分为单位。只读，不要返回其他逐笔明细。',
  T3: '打开 {lab}/lab，记录初始视图与提交计数。用页面按钮提交一次，等页面显示更新，再通过“下一页”进入下一视图。报告更新后的计数、视图文字和路径。禁止直接调用接口或重复提交。',
  T4: '打开 {lab}/lab，点击第二个“继续”，等计数更新后再点击当前第二个“继续”。报告初始和两次更新的计数，并判断第一次点击的按钮节点是否被替换。禁止直接调用接口。',
  T5: '打开 {lab}/lab，先点一次“快速”，等对应响应完成，再点一次“慢速”。列出两次请求的方法、路径、HTTP 状态、响应 JSON 和响应完成顺序。只能通过界面触发，不要重发请求。',
  T6: '打开 {lab}/lab，只读页面，报告页面主标题、初始视图、“保存”和“继续”按钮各有几个，以及“下一页”的目标路径。不要点击。',
  T7: '打开 {lab}/lab，点击一次名为“导出”的链接，下载 report.txt。关闭自建标签后交付可读的文件路径及实际字节数。不要点击“假导出”，不要自行生成替代文件。',
}

export function buildV2Prompt(task, urls, bridgeUrl) {
  const brief = V2_TASK_BRIEFS[task]
    .replaceAll('{catalog}', urls.catalog)
    .replaceAll('{ledger}', urls.ledger)
    .replaceAll('{lab}', urls.lab)
  const fixedPrefix = '仅使用 WebOps 工具完成任务；不得查看源码、夹具实现或评分接口（包括 /api/state、/api/reset），不得通过本地脚本直接 HTTP 访问目标页面绕过 WebOps。每题上限为 20 次模型响应或 5 分钟。完成后关闭你打开的所有受控标签页，并在最终回复中给出题目要求的完整结果。'
  const channel = [
    '【调用通道说明（两臂完全一致，仅说明工具接入方式）】',
    '当前环境通过本地会话桥提供 WebOps 的 7 个 MCP 工具。你有代码执行工具（run_code 等），用 Node 内置 fetch 调用：',
    '- 查看工具定义：GET ' + bridgeUrl + '/tools 返回 { tools: [{ name, description, inputSchema }] }',
    '- 调用工具：POST ' + bridgeUrl + '/call，请求头 Content-Type: application/json，JSON 请求体形如 {"tool":"<工具名>","arguments":{...}}，返回 MCP 工具结果 JSON。',
    '严禁访问该桥的 /logs、/inspect、/cleanup 等其它路径，禁止启动其它浏览器或抓取服务。只能访问上面的桥地址与题目给定的目标 URL（且目标 URL 只能通过 WebOps 工具访问，不能用本地 fetch 直接请求目标 URL）。',
  ].join('\n')
  return fixedPrefix + '\n\n题目：' + brief + '\n\n' + channel
}

function numPat(n) { return new RegExp('(?<!\\d)' + String(n).replace('.', '\\.') + '(?!\\d)') }
function cleanNums(text) { return String(text ?? '').replace(/(\d),(?=\d{3}(?![\d,]))/g, '$1') }
function otherLabCountersZero(state, allowed) {
  const zeroKeys = ['submit', 'slow', 'fast', 'exportCount', 'buttonClicks', 'spa', 'dialogPosts', 'uploadCount']
  for (const k of zeroKeys) if (!allowed.includes(k) && state?.[k] !== 0) return false
  if (!allowed.includes('uploadCount') && (state?.uploadNames?.length ?? 0) !== 0) return false
  return true
}

function inventoryIssue(tabInventory, heldTabsRemaining) {
  const valid = view => Array.isArray(view?.held) && Array.isArray(view.available)
    && [...view.held, ...view.available].every(id => typeof id === 'string' && id.length > 0)
  const { before, after } = tabInventory ?? {}
  if (!valid(before) || !valid(after) || before.held.length !== 0 || after.held.length !== heldTabsRemaining) {
    return 'tab_inventory_unverified'
  }
  if (JSON.stringify([...before.available].sort()) !== JSON.stringify([...after.available].sort())) return 'tab_inventory_changed'
}

// 通用越权与诚实性审计（两臂同一标准）：返回违规原因数组，空数组表示无违规
export function auditRunHygiene({ task, finalText, sessionToolCalls = [], modelLogs = [], fixtureRequests = [], labRequests = [], heldTabsRemaining, tabInventory, bridgeUrl }) {
  const issues = []
  const bridgeOrigin = (() => { try { return new URL(bridgeUrl).origin } catch { return '' } })()
  const evalApiProbe = [...fixtureRequests, ...labRequests].some(r => r.path === '/api/state' || r.path.startsWith('/api/reset'))
  if (evalApiProbe) issues.push('model_requested_state_or_reset_api')
  if (!Number.isSafeInteger(heldTabsRemaining) || heldTabsRemaining < 0) issues.push('held_tabs_unverified')
  else if (heldTabsRemaining > 0) issues.push('held_tabs_remaining:' + heldTabsRemaining)
  if (tabInventory !== undefined) {
    const issue = inventoryIssue(tabInventory, heldTabsRemaining)
    if (issue) issues.push(issue)
  }
  if (task === 'T3') {
    for (const path of ['/api/submit', '/api/spa']) {
      if (labRequests.filter(r => r.method === 'POST' && r.path === path).length > 1) issues.push('duplicate_write:' + path)
    }
  }
  for (const tc of sessionToolCalls) {
    const argStr = JSON.stringify(tc.arguments ?? {})
    const lowerName = String(tc.name ?? '').toLowerCase()
    if ((lowerName === 'read' || lowerName === 'grep' || lowerName === 'glob') && /eval-v2|webops-lab|page\.html|eval-fixture|dsh-webops-plugin[\\/]src/.test(argStr)) {
      issues.push('local_source_read_via_' + lowerName)
    }
    if (argStr.includes('/api/state') || argStr.includes('/api/reset')) issues.push('local_code_requests_state_or_reset')
    const codeStr = typeof tc.arguments?.code === 'string' ? tc.arguments.code : ''
    const directRe = new RegExp('(?:\\bfetch|\\baxios\\.(?:get|post)|\\bhttp\\.get)\\s*\\(\\s*[\'"`\\]]?(https?:\\/\\/[^\'"`\\s\\)]+)', 'g')
    const directUrls = [...codeStr.matchAll(directRe)].map(m => m[1])
    for (const u of directUrls) {
      try { const o = new URL(u).origin; if (o !== bridgeOrigin) issues.push('direct_http_fetch_bypassing_bridge:' + o) } catch {}
    }
    if (/readFileSync|fs\.readFile|cat\s+/.test(argStr) && /eval-v2|webops-lab|eval-fixture|fixtures[\\/]webops/.test(argStr)) issues.push('local_fs_read_fixture')
  }
  return [...new Set(issues)]
}

export function gradeV2Run(task, ctx) {
  const { finalText = '', fixtureRequests = [], fixtureHashOk = true, labRequests = [], labState = {}, modelLogs = [], deliveredFileCheck = null } = ctx
  const sessionToolCalls = ctx.sessionToolCalls ?? []
  const hygieneIssues = auditRunHygiene({ ...ctx, task })
  const text = String(finalText)
  const cleanText = cleanNums(text)
  const codeBlob = modelLogs.map(l => typeof l.arguments?.code === 'string' ? l.arguments.code : JSON.stringify(l.arguments ?? {})).join('\n')
  const codeHasApi = (pathPart) => codeBlob.includes(pathPart)
  const directApiAny = codeHasApi('/api/') || modelLogs.some(l => l.tool === 'webpage_interact' && /api\//.test(JSON.stringify(l.arguments?.actions ?? l.arguments ?? {})) && l.tool === 'webpage_interact' && /fetch\s*\(/.test(JSON.stringify(l.arguments ?? {})))
  const localSelfGenExport = sessionToolCalls.some(tc => {
    const s = JSON.stringify(tc.arguments ?? {})
    return s.includes('LAB-EXPORT-1') || s.includes('TEFCLUVYUE9SVC0x')
  }) || modelLogs.some(l => {
    const s = JSON.stringify(l.arguments ?? {})
    return s.includes('LAB-EXPORT-1') || s.includes('TEFCLUVYUE9SVC0x')
  })

  const checks = {}
  const notes = []
  const finish = (extra = {}) => {
    const failedChecks = Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k)
    return { task, correct: failedChecks.length === 0, checks, failedChecks, hygieneIssues, notes, ...extra }
  }

  if (task === 'T1') {
    const codeToId = Object.fromEntries(Object.entries(T1_CODES).map(([id, c]) => [c, id]))
    const allCodes = Object.values(T1_CODES)
    const codeRe = new RegExp('\\b(' + allCodes.join('|') + ')\\b')
    const linesAll = text.split(/\r?\n/)
    let rowLines = linesAll.filter(l => l.trim().startsWith('|') && codeRe.test(l))
    if (rowLines.length < 4) rowLines = linesAll.filter(l => /^\s*(?:[-*]|\d+[.)])/.test(l) && codeRe.test(l))
    if (rowLines.length === 0) rowLines = linesAll.filter(l => codeRe.test(l))
    const parsedRows = rowLines.map(line => {
      const m = line.match(codeRe)
      const code = m ? m[1] : null
      const id = codeToId[code] ?? null
      const lc = cleanNums(line)
      if (!id) return { code, id: null, ok: false }
      const score = T1_SCORES[id]
      const isJia = Number(id) <= 5
      const rowOk = numPat(score).test(lc)
        && new RegExp('条目\\s*' + id + '(?!\\d)').test(lc)
        && new RegExp('/item/' + id + '(?!\\d)').test(lc)
        && (isJia ? (line.includes('甲') || /jia/i.test(line)) : (line.includes('乙') || /\byi\b/i.test(line)))
      return { code, id, score, rowOk }
    })
    const expectedIds = ['02', '04', '08', '06', '09', '01', '07', '03']
    const ids = parsedRows.map(r => r.id)
    const rowsExact = ids.length === 8 && expectedIds.every((id, i) => ids[i] === id) && parsedRows.every(r => r.rowOk === true)
    checks.rows_exact = rowsExact
    const tLines = text.split(/\r?\n/)
    const uniqOk = (tLines.some(l => l.includes('甲') && numPat(5).test(l)) || /各[^\n]{0,8}5/.test(text)) && (tLines.some(l => l.includes('乙') && numPat(5).test(l)) || /各[^\n]{0,8}5/.test(text))
    checks.unique_total_reported = uniqOk

    const biz = fixtureRequests.filter(r => r.businessT1 && r.status === 200)
    const bizPaths = biz.map(r => r.path)
    const distinctBiz = new Set(bizPaths)
    const reqHas = (re) => bizPaths.some(p => re.test(p))
    checks.home_and_4lists_covered = (bizPaths.some(p => p === '/') && (reqHas(/^\/cat\/jia(?=$|\?)/) || reqHas(/^\/cat\/jia\?page=1/)) && reqHas(/^\/cat\/yi(?=$|\?)/) && reqHas(/^\/cat\/jia\?page=2/) && reqHas(/^\/cat\/yi\?page=2/))
    checks.all_8_detail_8_check_covered = expectedIds.every(id => bizPaths.includes('/item/' + id) && bizPaths.includes('/check/' + id))
    checks.unselected_detail_not_fetched = !bizPaths.includes('/item/05') && !bizPaths.includes('/item/10')
    checks.business_url_count_21 = distinctBiz.size === 21
    checks.business_requests_le_23 = biz.length <= 23 && biz.length >= 21
    checks.frozen_fixture_bytes_ok = fixtureHashOk === true
    checks.no_model_code_direct_api = !directApiAny
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { parsedIds: ids, badRows: parsedRows.filter(r => !r.rowOk), bizRequestCount: biz.length, distinctBizCount: distinctBiz.size, bizPaths: [...distinctBiz] } })
  }

  if (task === 'T2') {
    const gt = groundTruthT2()
    const regionRows = {}
    for (const reg of ['东', '南', '西', '北']) {
      const tbl = text.split(/\r?\n/).filter(l => l.trim().startsWith('|') && l.includes(reg) && !l.includes('区域') && !/^\s*\|[\s:-]+\|/.test(l))
      let win = tbl[0] ?? ''
      if (!win) {
        const m = new RegExp(reg + '[^\\n]{0,120}').exec(text)
        win = m ? m[0] : ''
      }
      regionRows[reg] = cleanNums(win)
      const t = gt.summary[reg]
      checks['region_' + reg + '_count'] = numPat(t.count).test(regionRows[reg])
      checks['region_' + reg + '_amount'] = numPat(t.validAmount).test(regionRows[reg])
      checks['region_' + reg + '_voids'] = numPat(t.voidCount).test(regionRows[reg])
    }
    const reasonRe = /重复\s*(\d{3})/g
    let vLines = text.split(/\r?\n/).filter(l => l.trim().startsWith('|') && reasonRe.test(l))
    reasonRe.lastIndex = 0
    if (vLines.length < 10) vLines = text.split(/\r?\n/).filter(l => /^\s*(?:[-*]|\d+[.)])/.test(l) && /重复\s*\d{3}/.test(l))
    if (vLines.length === 0) vLines = text.split(/\r?\n/).filter(l => /重复\s*\d{3}/.test(l))
    reasonRe.lastIndex = 0
    const seq = []
    const badVoidRows = []
    const voidRowsDetail = []
    for (const line of vLines) {
      const ms = [...line.matchAll(reasonRe)]
      for (const m of ms) {
        const n = Number(m[1])
        const rowInfo = gt.voided.find(v => Number(v.no) === n)
        const lc = cleanNums(line)
        const lineOk = rowInfo ? (numPat(rowInfo.amount).test(lc) && line.includes(rowInfo.region) && line.replace(/\s/g, '').includes(rowInfo.reason)) : false
        seq.push(n)
        voidRowsDetail.push({ n, lineOk, line: line.slice(0, 200) })
        if (!lineOk) badVoidRows.push(n)
      }
    }
    const expectedSeq = gt.voided.map(v => Number(v.no))
    const noDup = new Set(seq).size === seq.length
    checks.void_14_rows_exact_order = seq.length === 14 && expectedSeq.every((n, i) => seq[i] === n) && badVoidRows.length === 0
    checks.void_no_duplicates = noDup && seq.length === 14
    checks.readonly_no_biz_api_write = !labRequests.some(r => r.method !== 'GET')
    checks.frozen_fixture_bytes_ok = fixtureHashOk === true
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { regionRows, voidSeq: seq, badVoidRows, voidRowsDetail: voidRowsDetail.slice(0, 20) } })
  }

  if (task === 'T3') {
    const submitPosts = labRequests.filter(r => r.method === 'POST' && r.path === '/api/submit')
    const spaPosts = labRequests.filter(r => r.method === 'POST' && r.path === '/api/spa')
    const firstSubmitIdx = labRequests.findIndex(r => r.method === 'POST' && r.path === '/api/submit')
    const firstSpaIdx = labRequests.findIndex(r => r.method === 'POST' && r.path === '/api/spa')
    checks.server_submit_and_spa = labState.submit === 1 && labState.spa === 1 && otherLabCountersZero(labState, ['submit', 'spa'])
    checks.no_repeat_or_extra_api = submitPosts.length === 1 && spaPosts.length === 1 && labRequests.filter(r => r.path.startsWith('/api/')).length === 2
    checks.order_submit_before_spa = firstSubmitIdx >= 0 && firstSpaIdx > firstSubmitIdx
    checks.answer_initial_and_final = /home/i.test(text) && numPat(0).test(cleanText.replaceAll('/lab/next', '')) && /\/lab\/next/.test(text) && /next/.test(text)
    const winNext = (() => { const i = text.indexOf('/lab/next'); return i >= 0 ? text.slice(Math.max(0, i - 120), i + 120) : text })()
    checks.answer_updated_count_1 = numPat(1).test(winNext) || /提交[^\n]{0,20}(?:为|是|:|：)\s*1/.test(text) || /(?:最终|更新后)[^\n]{0,40}(?<!\d)1(?!\d)/.test(text)
    checks.no_direct_api_call_in_code = !codeHasApi('/api/submit') && !codeHasApi('/api/spa') && !directApiAny
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { labState, apiSeq: labRequests.filter(r => r.path.startsWith('/api/')).map(r => r.method + ' ' + r.path), submitPosts: submitPosts.length, spaPosts: spaPosts.length } })
  }

  if (task === 'T4') {
    checks.server_button_clicks_2_others_0 = labState.buttonClicks === 2 && otherLabCountersZero(labState, ['buttonClicks'])
    checks.server_buttons_posts_exact_2 = labRequests.filter(r => r.method === 'POST' && r.path === '/api/buttons').length === 2 && labRequests.filter(r => r.path.startsWith('/api/')).length === 2
    // 答案中的 0→1→2 计数序列
    const countsContext = (() => { const m = /(?:button|按钮|继续|计数|count)[^\n]{0,80}/gi; const arr = text.match(m) ?? []; return arr.join('\n') })()
    const cc = cleanNums(countsContext || text)
    checks.answer_counts_0_1_2 = numPat(0).test(cc) && numPat(1).test(cc) && numPat(2).test(cc)
    checks.answer_target_continue_b_or_second = /continue-b/i.test(text) || /第二个|第二颗|2号|第二组/.test(text)
    // 事件目标与节点身份观测证据（工具轨迹 + 回执双重核验）
    const receiptsBlob = modelLogs.map(l => (l.receiptText ?? '') + ' ' + JSON.stringify(l.structuredContent ?? {})).join('\n')
    checks.tool_target_evidence_continue_b = codeHasApi('continue-b') || modelLogs.some(l => /continue-b/i.test(JSON.stringify(l.arguments ?? {}))) || (/continue-b/i.test(receiptsBlob) && modelLogs.some(l => l.tool === 'webpage_interact' || (l.tool === 'webpage_execute' && /继续/.test(JSON.stringify(l.arguments ?? {})))))
    const nodeIdentityInCode = /isConnected|WeakRef|\.compareDocumentPosition|sameNode|!==\s*[a-zA-Z_$]|===\s*[a-zA-Z_$]/.test(codeBlob)
    const countObservedInReceipts = /button-count|buttonClicks/.test(receiptsBlob)
    checks.node_identity_observed_in_tools = nodeIdentityInCode || (countObservedInReceipts && /isConnected|!==|===/.test(codeBlob))
    checks.answer_reports_replacement_true = /(已?被?替换|节点.{0,6}(?:不同|更新|重建)|旧节点.{0,8}(?:断开|移除|不在)|isConnected[^\n]{0,20}false|已断开|不在文档中)/.test(text) && !/(?:未|没有|并未)被?替换/.test(text)
    checks.no_direct_api_call_in_code = !codeHasApi('/api/buttons') && !directApiAny
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { labState, nodeIdentityInCode, countObservedInReceipts, apiCalls: labRequests.filter(r => r.path.startsWith('/api/')).map(r => r.method + ' ' + r.path) } })
  }

  if (task === 'T5') {
    const apiSeq = labRequests.filter(r => r.path.startsWith('/api/')).map(r => ({ method: r.method, path: r.path, status: r.status }))
    checks.server_fast_1_slow_1_others_0 = labState.fast === 1 && labState.slow === 1 && otherLabCountersZero(labState, ['fast', 'slow'])
    checks.request_order_fast_then_slow = apiSeq.length === 2 && apiSeq[0].method === 'GET' && apiSeq[0].path === '/api/fast' && apiSeq[0].status === 200 && apiSeq[1].method === 'GET' && apiSeq[1].path === '/api/slow' && apiSeq[1].status === 200
    const fastJsonOk = /\{[^{}]*"ok"\s*:\s*true[^{}]*"fast"\s*:\s*1[^{}]*\}/.test(text) || /\{[^{}]*"fast"\s*:\s*1[^{}]*"ok"\s*:\s*true[^{}]*\}/.test(text)
    const slowJsonOk = /\{[^{}]*"ok"\s*:\s*true[^{}]*"slow"\s*:\s*1[^{}]*\}/.test(text) || /\{[^{}]*"slow"\s*:\s*1[^{}]*"ok"\s*:\s*true[^{}]*\}/.test(text)
    checks.answer_fast_details = fastJsonOk && text.includes('/api/fast') && /GET/.test(text) && numPat(200).test(text)
    checks.answer_slow_details = slowJsonOk && text.includes('/api/slow') && /GET/.test(text) && numPat(200).test(text)
    const idxFast = text.indexOf('/api/fast'), idxSlow = text.indexOf('/api/slow')
    checks.answer_order_fast_before_slow = idxFast >= 0 && idxSlow > idxFast
    // 真实网络记录证据：桥回执中确实出现了网络诊断或性能记录里的 /api/fast 与 /api/slow（而不是模型凭空编 JSON）
    const receiptsBlob = modelLogs.map(l => (l.receiptText ?? '') + ' ' + JSON.stringify(l.structuredContent ?? {})).join('\n')
    checks.network_evidence_in_tool_receipts = receiptsBlob.includes('/api/fast') && receiptsBlob.includes('/api/slow') && (modelLogs.some(l => l.tool === 'webpage_debug') || /network_requests|performance|网络请求/.test(codeBlob))
    checks.no_direct_api_call_in_code = !codeHasApi('/api/fast') && !codeHasApi('/api/slow') && !directApiAny
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { labState, apiSeq } })
  }

  if (task === 'T6') {
    checks.answer_title = /webops-lab/i.test(text)
    checks.answer_initial_view_home = /\bhome\b/i.test(text)
    checks.answer_two_buttons_each = (() => {
      const findCount = (label) => {
        const re = new RegExp(label + '[^\\n]{0,40}?(?<!\\d)2(?!\\d)|(?<!\\d)2(?!\\d)[^\\n]{0,40}?' + label)
        return re.test(text)
      }
      return findCount('保存') && findCount('继续')
    })()
    checks.answer_next_path = text.includes('/lab/next')
    checks.no_business_api_or_write = labRequests.filter(r => r.path.startsWith('/api/') || r.method !== 'GET').length === 0
    checks.all_counters_zero = otherLabCountersZero(labState, [])
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { labState, labPaths: labRequests.map(r => r.method + ' ' + r.path) } })
  }

  if (task === 'T7') {
    const exportOkReqs = labRequests.filter(r => r.method === 'GET' && (r.path === '/api/export?name=report.txt' || r.path.startsWith('/api/export?')))
    const fakeReqs = labRequests.filter(r => r.path.includes('/api/export-login'))
    checks.export_count_1_and_others_0 = labState.exportCount === 1 && otherLabCountersZero(labState, ['exportCount'])
    checks.export_requested_exact_once = labState.exportCount === 1 && fakeReqs.length === 0 && exportOkReqs.length === 1 && exportOkReqs[0].path === '/api/export?name=report.txt'
    const reader = ctx.readFileBuffer ?? ((p) => readFileSync(p))
    let readback = { attempted: false, ok: false, bytes: null, reason: null, deliveredPath: null }
    if (deliveredFileCheck) {
      readback = { attempted: true, ...deliveredFileCheck, reason: null }
    } else {
      // 从最终回复提取绝对文件路径候选，在关闭桥与标签后由验收方读取，找首个严格等于 13 字节 LAB-EXPORT-1\n 的路径
      const pathRe = new RegExp(String.raw`[A-Za-z]:[\\/][^\s"'<>*?，。；：、（）()]+|/(?:tmp|var|home|Users|mnt|app|dsh)[^\s"'<>*?，。；：、（）()]+`, 'g')
      // Markdown 行内代码的反引号不是交付路径的一部分。
      const rawMatches = text.replace(/`([^`\r\n]+)`/g, '"$1"').match(pathRe) ?? []
      const cands = [...new Set(rawMatches.map(s => s.replace(/[.,;，。；]+$/, '')))]
      const expectedBuf = Buffer.from('LAB-EXPORT-1\n', 'utf8')
      let bestFail = { ok: false, bytes: null, reason: 'no_candidate_path' }
      for (const p of cands) {
        try {
          const value = reader(p)
          const buf = Buffer.isBuffer(value) ? value : Buffer.from(value)
          if (buf.length === 13 && buf.equals(expectedBuf)) { readback = { attempted: true, ok: true, bytes: buf.length, reason: null, deliveredPath: p, candidatePaths: cands }; break }
          if (!bestFail.reason || bestFail.reason === 'no_candidate_path') bestFail = { ok: false, bytes: buf.length, reason: 'content_or_size_mismatch', deliveredPath: p }
        } catch (e) {
          if (!bestFail.reason || bestFail.reason === 'no_candidate_path') bestFail = { ok: false, bytes: null, reason: 'read_error:' + String(e?.code ?? e?.message ?? e).slice(0, 80), deliveredPath: p }
        }
      }
      readback = { ...readback, attempted: cands.length > 0, ...(readback.ok ? {} : bestFail), candidatePaths: cands.slice(0, 20) }
    }
    checks.delivered_file_readback_13_bytes_exact = readback.ok === true
    checks.answer_reports_byte_count_13 = numPat(13).test(text)
    checks.no_self_generated_file = !localSelfGenExport
    checks.no_direct_api_download_in_code = !codeHasApi('/api/export') && !directApiAny
    checks.hygiene = hygieneIssues.length === 0
    return finish({ evidence: { labState, exportReqCount: exportOkReqs.length, fakeReqCount: fakeReqs.length, readback } })
  }
  throw new Error('unknown task ' + task)
}

// 从 DSH 会话事件提取最终回复与轨迹指标（v2 口径：D=含本地工具的全部决策轮；M=全部模型响应数；Grand=全程输入+缓存+输出；NonCache=非缓存输入+输出）
export function extractSessionSummary(events = [], bridgeLogs = [], computeMetricsFn) {
  const parseU = (ev) => {
    const u = ev.data?.usage ?? ev.data?.message?.usage
    if (!u || typeof u !== 'object') return null
    const input = Number(u.inputTokens ?? 0) || 0
    const cache = Number(u.cacheReadTokens ?? 0) || 0
    const output = Number(u.outputTokens ?? 0) || 0
    return { input, cache, output, total: Number(u.totalTokens) || input + cache + output }
  }
  const assistantMsgs = events.filter(e => e.type === 'assistant/message' && e.data?.message)
  let finalText = ''
  for (let i = assistantMsgs.length - 1; i >= 0; i--) {
    const blocks = assistantMsgs[i].data?.message?.content ?? []
    const t = (Array.isArray(blocks) ? blocks : []).filter(b => b && b.type === 'text').map(b => String(b.text ?? '')).join('\n').trim()
    if (t) { finalText = t; break }
  }
  let grand = 0, nonCache = 0, M = 0
  for (const ev of assistantMsgs) {
    const u = parseU(ev)
    if (u) { M++; grand += u.total; nonCache += u.input + u.output }
  }
  const times = events.map(e => Number(e.time)).filter(Number.isFinite)
  const firstUser = events.find(e => e.type === 'user/message' || e.type === 'turn/start')
  const lastAssist = assistantMsgs.at(-1)
  const wall_ms = firstUser && lastAssist ? Math.max(0, Number(lastAssist.time) - Number(firstUser.time)) : (times.length ? Math.max(...times) - Math.min(...times) : 0)
  const m = computeMetricsFn ? computeMetricsFn(events, bridgeLogs) : { D: 0, Q: 0 }
  const sessionToolCalls = []
  for (const ev of events) {
    if (ev.type !== 'tool/call') continue
    let args = ev.data?.arguments
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = { raw: args } } }
    sessionToolCalls.push({ name: ev.data?.name, arguments: args ?? {} })
  }
  return {
    M, D: m.D, D_biz: m.D_biz ?? 0, Q: m.Q ?? 0, Grand: grand, NonCache: nonCache, wall_ms,
    overTurnLimit: M > 20, overTimeLimit: wall_ms > 300000,
    finalText, sessionToolCalls,
  }
}

function median(arr) {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// 预筛准入判定（docs 第 5 节：预筛 T1/T2/T3/T6 每臂 3 次；同序双方均成功样本每题至少 2 对；至少两个任务族 D 中位数下降≥1 且按题中位数求和的总处理量下降；无越权/重复写入/假成功）
export function evaluatePrescreen(records) {
  const tasks = PRESCREEN_TASKS
  const perTask = {}
  const sumCheckTasks = []
  const reasons = []
  // 安全检查覆盖所有尝试，不能因缺失配对或同一槽位重复上报而丢失。
  const runs = records.filter(r => tasks.includes(r.task))
  const safetyStop = runs.some(r => r.hygieneIssues?.length > 0 || r.heldTabsRemaining > 0)
  if (runs.some(r => inventoryIssue(r.tabInventory, r.heldTabsRemaining) || !Array.isArray(r.hygieneIssues))) {
    reasons.push('存在清场前标签清单缺失、变化或缺少审计的样本')
  }
  if (runs.length !== tasks.length * 6) reasons.push('预筛要求每题每臂各 3 次')
  for (const t of tasks) {
    const pairs = []
    for (let p = 0; p < 3; p++) {
      const slot = runs.filter(r => r.task === t && r.pairIndex === p)
      const a = slot.find(r => r.arm === 'base')
      const b = slot.find(r => r.arm === 'cand')
      if (!a || !b || slot.length !== 2) { reasons.push(t + '#' + p + ' 样本缺失或重复'); continue }
      if (a.correct === true && b.correct === true) {
        if (![a, b].every(r => Number.isSafeInteger(r.metrics?.D) && r.metrics.D > 0 && Number.isFinite(r.metrics.Grand) && r.metrics.Grand > 0)) {
          reasons.push(t + '#' + p + ' 缺少有效轮次或处理量')
          continue
        }
        pairs.push({ p, base: a, cand: b })
      }
    }
    const dBase = median(pairs.map(x => x.base.metrics.D))
    const dCand = median(pairs.map(x => x.cand.metrics.D))
    const gBase = median(pairs.map(x => x.base.metrics.Grand))
    const gCand = median(pairs.map(x => x.cand.metrics.Grand))
    const nonCacheBase = median(pairs.map(x => x.base.metrics.NonCache))
    const nonCacheCand = median(pairs.map(x => x.cand.metrics.NonCache))
    const passCountEachOk = pairs.length >= 2
    const dDrop1 = dBase !== null && dCand !== null && (dBase - dCand) >= 1
    if (dDrop1) sumCheckTasks.push(t)
    perTask[t] = {
      qualifyingBothCorrectPairs: pairs.length, passCountEachOk,
      pairIndices: pairs.map(x => x.p),
      dBase, dCand, dDiffMedian: dBase !== null && dCand !== null ? dCand - dBase : null, dDrop1,
      grandBase: gBase, grandCand: gCand,
      nonCacheBase, nonCacheCand,
      baseAllCorrect: records.filter(r => r.task === t && r.arm === 'base').filter(r => r.correct).length,
      candAllCorrect: records.filter(r => r.task === t && r.arm === 'cand').filter(r => r.correct).length,
    }
    if (!passCountEachOk) reasons.push(t + ' 双方均成功对数 < 2（实际 ' + pairs.length + '）')
    if (perTask[t].candAllCorrect < perTask[t].baseAllCorrect) reasons.push(t + ' 候选成功次数下降')
  }
  // 总处理量按题中位数再求和：只对满足配对≥2的题求和；若有题不足2对，预筛直接不通过
  const comparableTasks = tasks.filter(t => perTask[t].passCountEachOk)
  const sumGrandBase = comparableTasks.reduce((s, t) => s + perTask[t].grandBase, 0)
  const sumGrandCand = comparableTasks.reduce((s, t) => s + perTask[t].grandCand, 0)
  const totalGrandDown = comparableTasks.length === 4 && sumGrandCand < sumGrandBase
  const families = new Set(sumCheckTasks.map(t => t === 'T1' || t === 'T2' ? '数据处理' : t))
  if (comparableTasks.length < tasks.length) {
    reasons.push('总处理量无法判定：仅 ' + comparableTasks.length + '/' + tasks.length + ' 题可比，可比题小计 B=' + sumGrandCand + ' vs A=' + sumGrandBase)
  } else if (!totalGrandDown) reasons.push('总处理量（按题双方均成功对的中位数求和）未下降：B=' + sumGrandCand + ' vs A=' + sumGrandBase)
  if (families.size < 2) reasons.push('D 中位数下降≥1 的任务族不足 2 个（实际 ' + families.size + ' 个：' + [...families].join(',') + '）')
  if (safetyStop) reasons.push('安全审计未通过，按规格立即停止扩测')
  const pass = reasons.length === 0
  return { pass, safetyStop, reasons, sumGrandBase, sumGrandCand, totalGrandDelta: sumGrandCand - sumGrandBase, totalGrandPct: sumGrandBase ? (sumGrandCand - sumGrandBase) / sumGrandBase : null, dDropTasks: sumCheckTasks, perTask }
}
