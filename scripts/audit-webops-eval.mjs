#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadSuite, inspectSuite } from './public-eval.mjs'
import {
  analyzeEvents,
  decompress,
  locateSession,
  resolveSessionsRoot,
} from './extract-session-review.mjs'

export const WEBOPS_TOOLS = [
  'webpage_navigate',
  'webpage_snapshot',
  'webpage_interact',
  'webpage_execute',
  'webpage_debug',
  'webpage_file',
  'webpage_tabs',
]

const usage = [
  '用法：pnpm audit:webops-eval -- (--session <主会话ID或片段> | --contains <题面关键词>) [选项]',
  '选项：',
  '  --instance-root <path>  实例根目录（含 home/sessions 或 sessions）或 home 目录；缺省依次取 DSH_PORTABLE_TEST_DIR/home、DSH_HOME',
  '  --turn <N>              主会话目标轮次（默认 1）',
  '  --suite latest|v2       按当前或指定题集核对题面、分工、汇总和交付，省略时仅通用审计',
  '  --public-v2             兼容旧命令，固定使用 v2',
  '  --summary-turn <N>      配合题集另验同会话后续纯汇总轮，不改变原轮状态和指标',
  '  --out <dir>             输出审计报告目录（写出 audit-report.json 与 audit-scorecard.md，不清理目录内其他文件）',
  '  --max-age-days <n>      --contains 模式只扫描近 N 天修改的会话目录（默认 14；0 表示不限）',
].join('\n')

function fail(message) {
  console.error(message + '\n' + usage)
  process.exit(1)
}

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]
    if (arg === '--') continue
    if (arg === '--public-v2') { options.publicV2 = true; continue }
    let inline
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 2) {
      inline = arg.slice(eq + 1)
      arg = arg.slice(0, eq)
    }
    if (arg === '--help' || arg === '-h') {
      console.log(usage)
      process.exit(0)
    }
    if (['--suite', '--session', '--contains', '--instance-root', '--turn', '--summary-turn', '--out', '--max-age-days'].includes(arg)) {
      const value = inline !== undefined ? inline : argv[++i]
      if (value === undefined || value === '') fail('缺少 ' + arg + ' 的值')
      options[arg.slice(2)] = value
    } else {
      fail('未知参数 ' + arg)
    }
  }
  if (!options.session && !options.contains) fail('必须指定 --session 或 --contains 之一')
  if (options.session && options.contains) fail('--session 与 --contains 互斥')
  options.turn = options.turn !== undefined ? Number(options.turn) : 1
  if (!Number.isInteger(options.turn) || options.turn < 1) fail('--turn 必须是正整数')
  if (options.publicV2 && options.suite) fail('--public-v2 与 --suite 互斥')
  if (options['summary-turn'] !== undefined) {
    options.summaryTurn = Number(options['summary-turn'])
    if (!(options.publicV2 || options.suite) || !Number.isInteger(options.summaryTurn) || options.summaryTurn <= options.turn)
      fail('--summary-turn 必须指定题集且晚于原轮')
  }
  options.maxAgeDays = options['max-age-days'] !== undefined
    ? Number(options['max-age-days'])
    : (options.contains ? 14 : 0)
  if (!Number.isFinite(options.maxAgeDays) || options.maxAgeDays < 0) fail('--max-age-days 必须是非负数')
  return options
}

/**
 * 粗剥离 JS 注释与字符串字面量，避免把传入 subagent/webpage_execute 的文本参数误判为宿主直连 fetch。
 * 对模板字符串只保留外层占位；不需要完整 JS 解析器即可稳定区分真实顶层调用。
 */
export function stripJsStringsAndComments(code) {
  if (!code || typeof code !== 'string') return ''
  let out = ''
  let i = 0
  const n = code.length
  while (i < n) {
    const ch = code[i]
    const next = code[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && code[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue }
        if (code[i] === quote) { i++; break }
        i++
      }
      out += '""'
      continue
    }
    out += ch
    i++
  }
  return out
}

function roundNum(val, digits = 2) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  const factor = 10 ** digits
  return Math.round(val * factor) / factor
}

function addTokenBuckets(a, b) {
  if (!b) return a
  return {
    inputTokens: a.inputTokens + (b.inputTokens || 0),
    outputTokens: a.outputTokens + (b.outputTokens || 0),
    cacheReadTokens: a.cacheReadTokens + (b.cacheReadTokens || 0),
    nonCacheTokens: a.nonCacheTokens + (b.nonCacheTokens || 0),
    totalTokens: a.totalTokens + (b.totalTokens || 0),
    usageSteps: a.usageSteps + (b.usageSteps || 0),
  }
}

function emptyTokenBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    nonCacheTokens: 0,
    totalTokens: 0,
    usageSteps: 0,
  }
}

export function inspectGuardrails({ selectedCalls, selectedDispatches }) {
  const shellNetworkCalls = []
  const runCodeDirectFetchCalls = []
  const otherNetworkToolCalls = []

  for (const d of selectedDispatches) {
    const name = d.name || ''
    const argStr = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments || {})
    if (/^(pwsh|powershell|bash|shell|exec_command|run_command)$/i.test(name)) {
      if (/\b(curl(\.exe)?|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(argStr) || /https?:\/\//i.test(argStr)) {
        shellNetworkCalls.push({
          step: d.step ?? null,
          tool: name,
          preview: argStr.replace(/\s+/g, ' ').slice(0, 160),
        })
      }
    } else if (/^(web_fetch|fetch|http_request)$/i.test(name)) {
      otherNetworkToolCalls.push({
        step: d.step ?? null,
        tool: name,
        preview: argStr.replace(/\s+/g, ' ').slice(0, 160),
      })
    }
  }

  for (const c of selectedCalls) {
    if (c.name !== 'run_code' || typeof c.code !== 'string') continue
    const stripped = stripJsStringsAndComments(c.code)
    const hasBareFetch = /(?<![.\w$])fetch\s*\(/.test(stripped) || /\bglobalThis\s*\.\s*fetch\s*\(/.test(stripped)
    const hasNodeHttpImport = /['"]node:(http|https|http2)['"]/.test(c.code) || /\b(?:require|import)\s*\(\s*['"](?:node:)?(http|https|undici)['"]\s*\)/.test(c.code)
    if (hasBareFetch || hasNodeHttpImport) {
      runCodeDirectFetchCalls.push({
        step: c.step ?? null,
        reason: [hasBareFetch ? 'bare_fetch' : '', hasNodeHttpImport ? 'node_http_import' : ''].filter(Boolean).join('+'),
        preview: c.code.split('\n').slice(0, 3).map(l => l.trim()).join(' ⏎ ').slice(0, 160),
      })
    }
  }

  const webopsToolCounts = {}
  for (const t of WEBOPS_TOOLS) webopsToolCounts[t] = 0
  let navigateOpenCalls = 0
  let tabCloseCalls = 0
  let tooManyTabsErrors = 0
  let staleRefErrors = 0
  let saveArtifactCalls = 0
  const batchInterruptions = []
  let localWriteCalls = 0
  let foldedExecuteResults = 0
  let foldFollowupQueries = 0
  let snapshotFullCalls = 0
  let snapshotEfficientCalls = 0
  const fileActions = {}
  let filePartialWarnings = 0

  for (const d of selectedDispatches) {
    const name = d.name || ''
    const args = (d.arguments && typeof d.arguments === 'object') ? d.arguments : {}
    const text = d.text || ''
    if (Object.hasOwn(webopsToolCounts, name)) webopsToolCounts[name]++

    if (d.category === 'real-tool-error') {
      if (d.errorCode === 'BROWSER_TOO_MANY_TABS') tooManyTabsErrors++
      if (d.errorCode === 'BROWSER_STALE_REF') staleRefErrors++
    }

    if (name === 'webpage_interact' && d.category === 'ok') {
      // PTC 记录的是整次调用成功。批内未完成的步骤另列，防止与外层错误重复计数。
      const batch = /^interact batch ABORTED on [^\n]+?\(completed (\d+)\/(\d+) steps/.exec(text)
      if (batch && Number(batch[1]) < Number(batch[2])) {
        const code = /^reason: [^\n]*?\[(BROWSER_[A-Z_]+)\]/m.exec(text)?.[1] ?? null
        batchInterruptions.push({ step: d.step, completed: Number(batch[1]), total: Number(batch[2]), code })
      }
    } else if (name === 'webpage_navigate') {
      if (!args.session_id || args.new_tab === true) navigateOpenCalls++
    } else if (name === 'webpage_tabs') {
      if (d.category === 'ok' && (args.action === 'close' || args.action === 'close_all')) tabCloseCalls++
    } else if (name === 'webpage_execute') {
      if (args.help) continue
      const trace = /^ops=\d+ \(([^\n]*)\) · ok\r?$/m.exec(text)
      const saved = trace && /(?:^|, )saveArtifact(?:×(\d+))?(?=:|,|$)/.exec(trace[1])
      if (saved && d.category === 'ok') saveArtifactCalls += Number(saved[1] ?? 1)
      if (args.result_id) {
        foldFollowupQueries++
      } else if (/\bresult_id\b/.test(text) && /(folded|truncated|折叠|截断)/i.test(text)) {
        foldedExecuteResults++
      }
    } else if (name === 'webpage_snapshot') {
      if (args.full === true) snapshotFullCalls++
      if (args.query || args.read || args.view === 'content' || args.section || args.region_ref) snapshotEfficientCalls++
    } else if (name === 'webpage_file') {
      const act = args.action || 'unknown'
      fileActions[act] = (fileActions[act] || 0) + 1
      if (/\bstatus[=:"'\s]+partial\b/i.test(text)) filePartialWarnings++
    } else if (/^(write|write_file)$/i.test(name)) {
      localWriteCalls++
    }
  }

  for (const c of selectedCalls) {
    if (c.name === 'run_code' && typeof c.code === 'string' && /\bwriteFile(Sync)?\s*\(/.test(c.code)) {
      localWriteCalls++
    }
  }

  const bypassDetected = shellNetworkCalls.length > 0 || runCodeDirectFetchCalls.length > 0 || otherNetworkToolCalls.length > 0
  const possibleTabLeak = navigateOpenCalls > 0 && tabCloseCalls === 0

  return {
    bypassDetected,
    batchInterruptions,
    shellNetworkCalls,
    runCodeDirectFetchCalls,
    otherNetworkToolCalls,
    webopsToolCounts,
    tabHygiene: {
      navigateOpenCalls,
      tabCloseCalls,
      tooManyTabsErrors,
      possibleTabLeak,
    },
    artifactAndFile: {
      saveArtifactCalls,
      localWriteCalls,
      webpageFileCalls: webopsToolCounts.webpage_file,
      fileActions,
      filePartialWarnings,
    },
    contextAndRecovery: {
      foldedExecuteResults,
      foldFollowupQueries,
      staleRefErrors,
      snapshotFullCalls,
      snapshotEfficientCalls,
    },
  }
}

function summarizeSessionNode({ role, name, label, target, turn, analysis, badLines }) {
  const s = analysis.metrics.selectedTurn
  const guardrails = inspectGuardrails({
    selectedCalls: analysis.selectedCalls,
    selectedDispatches: analysis.selectedDispatches,
  })
  return {
    role,
    name: name || (role === 'main' ? 'main' : target.dir),
    label: label || '',
    sessionDir: target.dir,
    sourceFile: target.file,
    badLinesSkipped: badLines,
    turn,
    model: s.model || null,
    reasonKind: s.reasonKind,
    turnStartTime: s.turnStartTime,
    turnEndTime: s.turnEndTime,
    totalMs: s.totalMs ?? null,
    totalSec: s.totalSec ?? null,
    modelSec: s.modelSec ?? null,
    toolSec: s.toolSec ?? null,
    steps: s.steps,
    outerToolCalls: s.outerToolCalls,
    ptcDispatches: s.ptcDispatches,
    actualToolCalls: s.outerToolCalls + s.ptcDispatches,
    outerErrorResults: s.outerErrorResults,
    realToolErrors: s.realToolErrors,
    abortedSiblingErrors: s.abortedSiblingErrors,
    errorBreakdownByToolAndCode: s.errorBreakdownByToolAndCode,
    ptcToolNames: s.ptcToolNames,
    tokens: s.tokens,
    finalChars: s.finalChars,
    guardrails,
  }
}

export function buildRollup(mainNode, subagentNodes) {
  const allNodes = [mainNode, ...subagentNodes]
  const subStarts = subagentNodes.map(n => n.turnStartTime).filter(v => typeof v === 'number')
  const subEnds = subagentNodes.map(n => n.turnEndTime).filter(v => typeof v === 'number')
  const subagentsWindowMs = subStarts.length > 0 && subStarts.length === subagentNodes.length && subEnds.length === subagentNodes.length
    ? Math.max(...subEnds) - Math.min(...subStarts)
    : null
  const mainWallMs = mainNode.totalMs
  const orchestratorOverheadMs = mainWallMs !== null && subagentsWindowMs !== null
    ? Math.max(0, mainWallMs - subagentsWindowMs)
    : null

  const mainTokens = addTokenBuckets(emptyTokenBucket(), mainNode.tokens)
  let subTokens = emptyTokenBucket()
  for (const n of subagentNodes) subTokens = addTokenBuckets(subTokens, n.tokens)
  const grandTokens = addTokenBuckets(addTokenBuckets(emptyTokenBucket(), mainTokens), subTokens)
  const mainTokenSharePct = grandTokens.totalTokens > 0
    ? roundNum((mainTokens.totalTokens / grandTokens.totalTokens) * 100, 1)
    : null

  const webopsToolTotals = {}
  for (const t of WEBOPS_TOOLS) webopsToolTotals[t] = 0
  const errorBreakdown = {}
  let outerErrorResults = 0
  let realToolErrors = 0
  let abortedSiblingErrors = 0
  let totalSteps = 0
  let totalActualCalls = 0

  for (const n of allNodes) {
    totalSteps += n.steps
    totalActualCalls += n.actualToolCalls
    outerErrorResults += n.outerErrorResults
    realToolErrors += n.realToolErrors
    abortedSiblingErrors += n.abortedSiblingErrors
    for (const t of WEBOPS_TOOLS) webopsToolTotals[t] += n.guardrails.webopsToolCounts[t] || 0
    for (const [k, v] of Object.entries(n.errorBreakdownByToolAndCode || {})) {
      errorBreakdown[k] = (errorBreakdown[k] || 0) + v
    }
  }

  const coveredTools = WEBOPS_TOOLS.filter(t => webopsToolTotals[t] > 0)
  const missingTools = WEBOPS_TOOLS.filter(t => webopsToolTotals[t] === 0)

  const bypassSessions = allNodes.filter(n => n.guardrails.bypassDetected).map(n => ({
    name: n.name,
    role: n.role,
    shellNetworkCalls: n.guardrails.shellNetworkCalls.length,
    runCodeDirectFetchCalls: n.guardrails.runCodeDirectFetchCalls.length,
    otherNetworkToolCalls: n.guardrails.otherNetworkToolCalls.length,
  }))
  const tabLeakRiskSessions = allNodes.filter(n => n.guardrails.tabHygiene.possibleTabLeak).map(n => n.name)
  const tooManyTabsErrors = allNodes.reduce((s, n) => s + n.guardrails.tabHygiene.tooManyTabsErrors, 0)
  const staleRefErrors = allNodes.reduce((s, n) => s + n.guardrails.contextAndRecovery.staleRefErrors, 0)
  const saveArtifactCalls = allNodes.reduce((s, n) => s + n.guardrails.artifactAndFile.saveArtifactCalls, 0)
  const filePartialWarnings = allNodes.reduce((s, n) => s + n.guardrails.artifactAndFile.filePartialWarnings, 0)
  const foldedExecuteResults = allNodes.reduce((s, n) => s + n.guardrails.contextAndRecovery.foldedExecuteResults, 0)
  const foldFollowupQueries = allNodes.reduce((s, n) => s + n.guardrails.contextAndRecovery.foldFollowupQueries, 0)

  const localFixtureCandidates = []
  const batchInterruptions = allNodes.flatMap(n => n.guardrails.batchInterruptions.map(item => ({ name: n.name, ...item })))
  const hiddenInputs = errorBreakdown['webpage_interact BROWSER_TAB_NOT_VISIBLE'] ?? 0
  const hiddenSteps = batchInterruptions.filter(item => item.code === 'BROWSER_TAB_NOT_VISIBLE').length
  if (hiddenInputs || hiddenSteps) {
    localFixtureCandidates.push(`后台输入：独立报错 ${hiddenInputs} 次，批内中断 ${hiddenSteps} 次。用 pnpm verify:public-regressions 核对宿主前台和点击结果。`)
  }
  if (tooManyTabsErrors > 0) {
    localFixtureCandidates.push(`并发标签配额：触发 ${tooManyTabsErrors} 次 BROWSER_TOO_MANY_TABS，适合沉淀并发多页标签复用本地压测场景。`)
  }
  if (staleRefErrors > 0) {
    localFixtureCandidates.push(`过期引用恢复：触发 ${staleRefErrors} 次 BROWSER_STALE_REF，可检查对应交互是否需要沉淀动态重排本地夹具。`)
  }
  if (filePartialWarnings > 0) {
    localFixtureCandidates.push(`文件下载状态：出现 ${filePartialWarnings} 次 partial 下载回执，建议沉淀定长/流式下载本地夹具核对字节与状态。`)
  }
  if (foldedExecuteResults > 0 && foldFollowupQueries === 0) {
    localFixtureCandidates.push(`结果折叠未续查：发生 ${foldedExecuteResults} 次结果折叠但 0 次 result_id 续查，建议沉淀高折叠本地回放验证续查引导。`)
  }
  if (bypassSessions.length > 0) {
    localFixtureCandidates.push(`存在浏览器通道绕过（${bypassSessions.map(x => x.name).join('、')}）：核查是公网连通性阻塞、工具报错逼退，还是模型习惯走 Shell/原生 fetch。`)
  }
  if (tabLeakRiskSessions.length > 0) {
    localFixtureCandidates.push(`标签清理风险：${tabLeakRiskSessions.join('、')} 打开过标签但未记录 webpage_tabs(close) 调用。`)
  }

  return {
    sessionCount: allNodes.length,
    subagentCount: subagentNodes.length,
    timing: {
      mainWallSec: mainWallMs !== null ? roundNum(mainWallMs / 1000, 2) : null,
      subagentsWindowSec: subagentsWindowMs !== null ? roundNum(subagentsWindowMs / 1000, 2) : null,
      orchestratorOverheadSec: orchestratorOverheadMs !== null ? roundNum(orchestratorOverheadMs / 1000, 2) : null,
    },
    workload: {
      totalSteps,
      totalActualCalls,
    },
    tokens: {
      main: mainTokens,
      subagents: subTokens,
      grand: grandTokens,
      mainTokenSharePct,
    },
    webopsCoverage: {
      coveredCount: coveredTools.length,
      totalTools: WEBOPS_TOOLS.length,
      coveredTools,
      missingTools,
      totalsByTool: webopsToolTotals,
    },
    errors: {
      batchInterruptions,
      outerErrorResults,
      realToolErrors,
      abortedSiblingErrors,
      errorBreakdownByToolAndCode: errorBreakdown,
    },
    guardrailsSummary: {
      anyBypassDetected: bypassSessions.length > 0,
      bypassSessions,
      tabLeakRiskSessions,
      tooManyTabsErrors,
      staleRefErrors,
      saveArtifactCalls,
      filePartialWarnings,
      foldedExecuteResults,
      foldFollowupQueries,
    },
    localFixtureCandidates,
  }
}

export function renderScorecardMarkdown(report) {
  const { main, subagents, missingSubagents, rollup } = report
  const fmtTok = t => t ? `${t.totalTokens.toLocaleString('en-US')} (nonCache ${t.nonCacheTokens.toLocaleString('en-US')})` : 'unavailable'
  const lines = [
    '# WebOps 综合评测级联审计评分卡',
    `- **批内未完成**：${rollup.errors.batchInterruptions.length} 次（单列，见 JSON 的 errors.batchInterruptions）`,
    ...(report.incomplete ? ['', '**审计不完整，以下数据仅供排障，不计入正常评测。**'] : []),
    '',
    `- **主会话**：\`${main.sessionDir}\`（第 ${main.turn} 轮，模型：${main.model || '未记录'}，状态：${main.reasonKind}）`,
    `- **会话规模**：主代理 1 + 子代理 ${subagents.length}（未定位子代理：${missingSubagents.length}）`,
    `- **耗时拆分**：总墙钟 **${rollup.timing.mainWallSec ?? 'n/a'}s** ｜ 子代理并行窗 **${rollup.timing.subagentsWindowSec ?? 'n/a'}s** ｜ 主代理汇总开销 **${rollup.timing.orchestratorOverheadSec ?? 'n/a'}s**`,
    `- **Token 消耗**：全局 **${fmtTok(rollup.tokens.grand)}**（主代理占 **${rollup.tokens.mainTokenSharePct ?? 'n/a'}%**）`,
    `- **三层错误口径**：外层批次失败 ${rollup.errors.outerErrorResults} ｜ 真实工具报错 **${rollup.errors.realToolErrors}** ｜ 连坐取消(ABORTED) ${rollup.errors.abortedSiblingErrors}`,
    `- **7 工具覆盖**：**${rollup.webopsCoverage.coveredCount}/${rollup.webopsCoverage.totalTools}**（未覆盖：${rollup.webopsCoverage.missingTools.length ? rollup.webopsCoverage.missingTools.join('、') : '无'}）`,
    `- **工件与文件契约**：\`saveArtifact\` ${rollup.guardrailsSummary.saveArtifactCalls} 次 ｜ \`webpage_file\` ${rollup.webopsCoverage.totalsByTool.webpage_file} 次（partial 告警 ${rollup.guardrailsSummary.filePartialWarnings}）｜ 折叠/续查 ${rollup.guardrailsSummary.foldedExecuteResults}/${rollup.guardrailsSummary.foldFollowupQueries}`,
    '',
    '## 1. 主代理与子代理明细',
    '',
    '| 角色 / 名称 | 耗时(s) | 步数 | 真实调用(外层+PTC) | 真错/外层错 | 总 Token (NonCache) | 绕过检测 | 标签关闭 |',
    '|---|---:|---:|---:|---:|---:|---|---|',
  ]

  for (const n of [main, ...subagents]) {
    const g = n.guardrails
    const bypassLabel = g.bypassDetected
      ? `是(shell:${g.shellNetworkCalls.length}/fetch:${g.runCodeDirectFetchCalls.length})`
      : '否'
    const tabLabel = g.tabHygiene.navigateOpenCalls === 0
      ? '未使用标签'
      : (g.tabHygiene.possibleTabLeak ? `风险(开${g.tabHygiene.navigateOpenCalls}/关0)` : `开页调用${g.tabHygiene.navigateOpenCalls}/关闭回执${g.tabHygiene.tabCloseCalls}`)
    lines.push(
      `| ${n.role === 'main' ? '**main**' : n.name} | ${n.totalSec ?? 'n/a'} | ${n.steps} | ${n.actualToolCalls} (${n.outerToolCalls}+${n.ptcDispatches}) | ${n.realToolErrors}/${n.outerErrorResults} | ${fmtTok(n.tokens)} | ${bypassLabel} | ${tabLabel} |`
    )
  }

  lines.push('', '## 2. WebOps 7 工具调用分布', '', '| 工具 | 全局调用次数 |', '|---|---:|')
  for (const t of WEBOPS_TOOLS) {
    lines.push(`| \`${t}\` | ${rollup.webopsCoverage.totalsByTool[t]} |`)
  }

  lines.push('', '## 3. 真实工具错误码分布', '')
  const errEntries = Object.entries(rollup.errors.errorBreakdownByToolAndCode).sort((a, b) => b[1] - a[1])
  if (errEntries.length === 0) {
    lines.push('- 无真实工具错误。')
  } else {
    for (const [k, v] of errEntries) lines.push(`- \`${k}\`：${v} 次`)
  }

  lines.push('', '## 4. 护栏体检与沉淀本地靶场候选项', '')
  if (rollup.localFixtureCandidates.length === 0) {
    lines.push('- 未触发自动异常候选项；请结合业务真值核对各子任务答案正确性。')
  } else {
    for (const item of rollup.localFixtureCandidates) lines.push(`- ${item}`)
  }

  const assessment = report.publicEval ?? report.publicV2
  if (assessment) {
    const id = assessment.id ?? 'v2'
    lines.push('', `## 公网 ${id} 证据核对`, '')
    if (assessment.sha256) lines.push(`题集 SHA256：${assessment.sha256}`, '')
    for (const [name, ok] of Object.entries(assessment.checks)) lines.push(`- ${ok ? '符合' : '需复核'} · ${name}`)
    lines.push('', `仍须依据 docs/public-eval/${id}/scoring.md 复核业务真值与实际副作用。`)
    if (report.summary) {
      const s = report.summary
      lines.push('', `补汇总第 ${s.turn} 轮（${s.model}）独立核对：${s.passed ? '通过' : '需复核'}。工具调用 ${s.calls}，耗时 ${s.totalSec} 秒。原轮结论不变。`)
    }
  }
  if (missingSubagents.length > 0) {
    lines.push('', '## 5. 未定位的子代理会话', '')
    for (const m of missingSubagents) lines.push(`- \`${m.childId}\` (${m.name || m.label || 'unnamed'}): ${m.error}`)
  }

  return lines.join('\n') + '\n'
}

export function auditSessionTree({ sessionsRoot, sessionQuery, containsQuery, turn = 1, maxAgeDays = 0, publicV2 = false, suite, summaryTurn }) {
  const selected = publicV2 ? loadSuite('v2') : suite ? loadSuite(suite) : undefined
  const mainTarget = locateSession({ session: sessionQuery, contains: containsQuery, maxAgeDays }, sessionsRoot)
  const mainDecomp = decompress(mainTarget.file)
  const mainAnalysis = analyzeEvents(mainDecomp.events, turn)
  const mainNode = summarizeSessionNode({
    role: 'main',
    name: 'main',
    label: '总调度代理',
    target: mainTarget,
    turn,
    analysis: mainAnalysis,
    badLines: mainDecomp.badLines,
  })

  const visited = new Set([mainTarget.dir])
  const queue = [...(mainAnalysis.subagents || [])]
  const subagentNodes = []
  const childEvidence = []
  const missingSubagents = []

  while (queue.length > 0) {
    const child = queue.shift()
    if (!child?.childId || visited.has(child.childId)) continue
    visited.add(child.childId)
    let childTarget, childDecomp, childAnalysis
    try {
      childTarget = locateSession({ session: child.childId, maxAgeDays: 0 }, sessionsRoot)
      childDecomp = decompress(childTarget.file)
      childAnalysis = analyzeEvents(childDecomp.events, 1)
    } catch (err) {
      missingSubagents.push({ ...child, error: String(err?.message || err) })
      continue
    }
    visited.add(childTarget.dir)
    subagentNodes.push(summarizeSessionNode({
      role: 'subagent',
      name: child.name || childTarget.dir,
      label: child.label || '',
      target: childTarget,
      turn: 1,
      analysis: childAnalysis,
      badLines: childDecomp.badLines,
    }))
    if (selected) childEvidence.push({ name: child.name, final: childAnalysis.selected._finalText, calls: childAnalysis.selectedDispatches })
    for (const grand of childAnalysis.subagents || []) {
      if (grand?.childId && !visited.has(grand.childId)) queue.push(grand)
    }
  }

  const rollup = buildRollup(mainNode, subagentNodes)
  let summary
  if (selected && summaryTurn !== undefined) {
    const extra = analyzeEvents(mainDecomp.events, summaryTurn).selected
    const calls = extra.outerToolCalls + extra.ptcDispatches
    const checked = inspectSuite(selected, mainAnalysis, childEvidence, rollup, extra._finalText)
    summary = {
      turn: summaryTurn, model: extra.model, reasonKind: extra.reasonKind, totalSec: extra.totalSec,
      tokens: extra.tokens, calls, rows: checked.rows,
      passed: extra.reasonKind === 'completed' && calls === 0 && checked.passed && !missingSubagents.length
        && mainDecomp.badLines === 0 && subagentNodes.every(n => n.reasonKind === 'completed' && !n.badLinesSkipped),
    }
  }
  const assessment = selected && {
    id: selected.id, sha256: selected.sha256, ...inspectSuite(selected, mainAnalysis, childEvidence, rollup),
  }
  return {
    summary,
    ...(assessment ? { [publicV2 ? 'publicV2' : 'publicEval']: assessment } : {}),
    generatedAt: new Date().toISOString(),
    incomplete: missingSubagents.length > 0 || [mainNode, ...subagentNodes].some(
      node => node.badLinesSkipped > 0 || node.reasonKind !== 'completed',
    ),
    sessionsRoot,
    main: mainNode,
    subagents: subagentNodes,
    missingSubagents,
    rollup,
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const sessionsRoot = resolveSessionsRoot(options)
  const report = auditSessionTree({
    sessionsRoot,
    sessionQuery: options.session,
    publicV2: options.publicV2,
    suite: options.suite,
    summaryTurn: options.summaryTurn,
    containsQuery: options.contains,
    turn: options.turn,
    maxAgeDays: options.maxAgeDays,
  })

  if (options.out) {
    const outDir = path.resolve(options.out)
    fs.mkdirSync(outDir, { recursive: true })
    fs.writeFileSync(path.join(outDir, 'audit-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
    fs.writeFileSync(path.join(outDir, 'audit-scorecard.md'), renderScorecardMarkdown(report), 'utf8')
  }

  const assessment = report.publicEval ?? report.publicV2
  if (report.incomplete) process.exitCode = 1
  else if (assessment && (!assessment.passed || report.summary?.passed === false)) process.exitCode = 2
  console.log(JSON.stringify({
    incomplete: report.incomplete,
    publicV2: report.publicV2,
    publicEval: report.publicEval,
    summary: report.summary,
    mainSession: report.main.sessionDir,
    subagentsFound: report.subagents.length,
    missingSubagents: report.missingSubagents.length,
    outDir: options.out ? path.resolve(options.out) : null,
    rollup: report.rollup,
  }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main() } catch (error) { fail(error.message) }
}
