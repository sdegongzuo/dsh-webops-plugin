#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { loadLocalEnv } from '../local-env.mjs'
import { analyzeEvents, decompress, locateSession, resolveSessionsRoot } from './extract-session-review.mjs'

loadLocalEnv()

const require = createRequire(import.meta.url)
const { redactText, redactUrl } = require('../../src/browser/annotations-core.cjs')

const DEFAULT_CONTEXT_CALLS = 3
const DEFAULT_MAX_SNAPSHOT_LINES = 40
const DEFAULT_MAX_SNAPSHOT_CHARS = 2400
const DEFAULT_MAX_ERROR_CHARS = 1200
const DEFAULT_MAX_ARG_STRING_CHARS = 240
const SNAPSHOT_PRIORITY_TOOLS = new Set(['webpage_snapshot', 'webpage_navigate', 'webpage_execute', 'webpage_interact'])
const SENSITIVE_KEY_NAME = /^(?:password|passwd|pwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|csrf_?token|xsrf_?token|api_?key|private_?key|cookie|set-cookie|authorization|bearer|credential|jwt|sig|signature)$/iu

const USAGE = [
  '用法：pnpm extract:regression-fixture -- (--session <id或片段> | --dispatches <json文件>) [选项]',
  '',
  '输入选项（--session 与 --dispatches 互斥）：',
  '  --session <id>              会话目录名、完整 UUID 或唯一片段（复用 extract-session-review 定位）',
  '  --turn <N>                  目标轮次（默认 1，仅 --session 模式生效）',
  '  --instance-root <path>      实例根目录或 home 目录（缺省取 .env.local 的 DSH_PORTABLE_TEST_DIR / DSH_HOME）',
  '  --dispatches <path>         已导出的 dispatches-turn<N>.json 路径',
  '  --records-dir <path>        可选：GatewayRecordStore 数据目录（含 head.json 与 ledger.jsonl*），补充账本状态',
  '',
  '筛选与裁剪选项：',
  '  --list                      仅列出真实失败候选（过滤 ABORTED 连坐取消），不写文件',
  '  --index <N>                 选择第 N 个候选（从 1 开始；候选仅 1 个时可省略）',
  '  --sub-call <id>             按 subCallId 精确选择候选',
  '  --include-aborted           将 aborted-sibling 也纳入候选（默认过滤，避免重复建夹具）',
  '  --context-calls <N>         回溯同标签前置相关调用上限（默认 3）',
  '  --max-snapshot-lines <N>    关键快照片段最大行数（默认 40）',
  '  --max-snapshot-chars <N>    关键快照片段最大字符数（默认 2400）',
  '',
  '输出选项：',
  '  --slug <name>               夹具标识（仅 [a-z0-9-]，缺省由工具名/错误码/短序号生成）',
  '  --template <kind>           auto | tool-browser | gateway（默认 auto）',
  '  --fixtures-root <path>      夹具根目录（默认 fixtures/regressions）',
  '  --test-out <path>           显式指定 vitest 测试文件输出路径',
  '  --no-test                   仅生成 fixtures/ 夹具，不生成 vitest 测试文件',
  '  --dry-run                   仅打印输出计划与脱敏预览，不写磁盘',
  '  --force                     允许覆盖已存在的同名文件',
].join('\n')

function fail(message) {
  console.error(message + '\n' + USAGE)
  process.exit(1)
}

function parsePositiveInt(raw, flagName, allowZero = false) {
  const value = Number(raw)
  const min = allowZero ? 0 : 1
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${flagName} 必须是大于等于 ${min} 的整数，实际收到：${raw}`)
  }
  return value
}

export function parseArgs(argv) {
  const options = {
    turn: 1,
    list: false,
    includeAborted: false,
    contextCalls: DEFAULT_CONTEXT_CALLS,
    maxSnapshotLines: DEFAULT_MAX_SNAPSHOT_LINES,
    maxSnapshotChars: DEFAULT_MAX_SNAPSHOT_CHARS,
    template: 'auto',
    fixturesRoot: 'fixtures/regressions',
    writeTest: true,
    dryRun: false,
    force: false,
  }
  const valueFlags = new Map([
    ['--session', 'session'],
    ['--turn', 'turn'],
    ['--instance-root', 'instanceRoot'],
    ['--dispatches', 'dispatches'],
    ['--records-dir', 'recordsDir'],
    ['--index', 'index'],
    ['--sub-call', 'subCall'],
    ['--context-calls', 'contextCalls'],
    ['--max-snapshot-lines', 'maxSnapshotLines'],
    ['--max-snapshot-chars', 'maxSnapshotChars'],
    ['--slug', 'slug'],
    ['--template', 'template'],
    ['--fixtures-root', 'fixturesRoot'],
    ['--test-out', 'testOut'],
  ])

  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]
    if (arg === '--') continue
    let inline
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 2) {
      inline = arg.slice(eq + 1)
      arg = arg.slice(0, eq)
    }
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE)
      process.exit(0)
    }
    if (arg === '--list') { options.list = true; continue }
    if (arg === '--include-aborted') { options.includeAborted = true; continue }
    if (arg === '--no-test') { options.writeTest = false; continue }
    if (arg === '--dry-run') { options.dryRun = true; continue }
    if (arg === '--force') { options.force = true; continue }
    const key = valueFlags.get(arg)
    if (!key) throw new Error(`未知参数：${arg}`)
    const raw = inline !== undefined ? inline : argv[++i]
    if (raw === undefined || raw === '') throw new Error(`缺少 ${arg} 的值`)
    options[key] = raw
  }

  if (!options.session && !options.dispatches) {
    throw new Error('必须指定 --session 或 --dispatches 之一')
  }
  if (options.session && options.dispatches) {
    throw new Error('--session 与 --dispatches 互斥')
  }
  if (options.index !== undefined && options.subCall !== undefined) {
    throw new Error('--index 与 --sub-call 互斥')
  }
  options.turn = parsePositiveInt(options.turn, '--turn')
  if (options.index !== undefined) options.index = parsePositiveInt(options.index, '--index')
  options.contextCalls = parsePositiveInt(options.contextCalls, '--context-calls', true)
  options.maxSnapshotLines = parsePositiveInt(options.maxSnapshotLines, '--max-snapshot-lines')
  options.maxSnapshotChars = parsePositiveInt(options.maxSnapshotChars, '--max-snapshot-chars')
  if (!['auto', 'tool-browser', 'gateway'].includes(options.template)) {
    throw new Error(`--template 必须是 auto、tool-browser 或 gateway，实际收到：${options.template}`)
  }
  if (options.slug !== undefined) {
    options.slug = sanitizeSlug(options.slug)
    if (!options.slug) throw new Error('--slug 清洗后为空，请仅使用字母、数字或连字符')
  }
  return options
}

export function sanitizeSlug(input) {
  return String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64)
}

function sanitizeInlinePaths(text) {
  return text
    .replace(/file:\/\/\/[^\s"'<>)]+/giu, '[path]')
    .replace(/[A-Za-z]:[\\/][^\s"'<>)]+/gu, '[path]')
    .replace(/\\\\[^\s"'<>)]+/gu, '[path]')
}

function redactInlineUrls(text) {
  return text.replace(/https?:\/\/[^\s"'<>)]+/giu, (match) => redactUrl(match))
}

/** 保留换行的多行脱敏：复用 annotations-core 的凭据/URL 规则，再补充 Cookie 头与本机路径掩码。 */
export function sanitizeMultilineText(input, maxChars = DEFAULT_MAX_SNAPSHOT_CHARS) {
  if (typeof input !== 'string' || input === '') return ''
  const lines = input.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n')
  const cleanedLines = lines.map(line => {
    const indent = /^[ \t]*/u.exec(line)?.[0] ?? ''
    const body = line.slice(indent.length)
    if (body === '') return ''
    let next = redactInlineUrls(body)
    next = sanitizeInlinePaths(next)
    next = next.replace(/\b(set-cookie|cookie)\s*:\s*[^;\n]+/giu, '$1: [redacted]')
    next = next.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/gu, '[redacted-key]')
    next = next.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, '[redacted-jwt]')
    const redacted = redactText(next, Math.max(next.length + 64, 512))
    return `${indent}${redacted}`
  })
  const joined = cleanedLines.join('\n').trimEnd()
  if (joined.length <= maxChars) return joined
  return joined.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…'
}

export function sanitizeUrlValue(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return undefined
  const trimmed = rawUrl.trim()
  if (/^file:\/\//iu.test(trimmed)) return '[path]'
  const safe = redactUrl(trimmed)
  return safe || undefined
}

function sanitizeArgs(value, keyName = '') {
  if (keyName && SENSITIVE_KEY_NAME.test(keyName)) return '[redacted]'
  if (typeof value === 'string') {
    if (keyName === 'url' || /^https?:\/\//iu.test(value.trim())) return sanitizeUrlValue(value) ?? ''
    if (keyName === 'code' || keyName === 'script') {
      const compact = sanitizeMultilineText(value, DEFAULT_MAX_ARG_STRING_CHARS)
      return compact.length < value.length ? `${compact}` : compact
    }
    if (keyName === 'value' || keyName === 'text') {
      return sanitizeMultilineText(value, DEFAULT_MAX_ARG_STRING_CHARS)
    }
    return sanitizeMultilineText(value, DEFAULT_MAX_ARG_STRING_CHARS)
  }
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizeArgs(item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = sanitizeArgs(v, k)
    }
    return out
  }
  return value
}

/** 扫描最终产物文本，给出未完全脱敏的可疑片段类别计数（不回显敏感原文）。 */
export function scanPrivacyFindings(text) {
  const checks = [
    ['bearer_token', /\bBearer\s+(?!\[redacted\])\S+/giu],
    ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu],
    ['api_key_prefix', /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/gu],
    ['cookie_header', /\b(?:set-cookie|cookie)\s*:\s*(?!\[redacted\])[^\s;]+/giu],
    ['credential_kv', /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[=:]\s*(?!\[redacted\]|%5Bredacted%5D)(?:"[^"]+"|'[^']+'|[A-Za-z0-9._~+/=-]{6,})/giu],
    ['windows_path', /[A-Za-z]:\\(?:Users|home|APP|Dev|Temp)\\[^\s"'<>)]+/giu],
  ]
  const findings = []
  for (const [kind, pattern] of checks) {
    const matches = text.match(pattern)
    if (matches && matches.length > 0) findings.push({ kind, count: matches.length })
  }
  return {
    clean: findings.length === 0,
    findings,
  }
}

function getTabKey(dispatch) {
  const args = dispatch?.arguments
  if (args && typeof args === 'object') {
    if (typeof args.session_id === 'string' && args.session_id) return args.session_id
    if (typeof args.tab === 'string' && args.tab) return args.tab
  }
  const match = /\bsession_id["']?\s*[:=]\s*["']?([A-Za-z0-9._-]+)/u.exec(dispatch?.text ?? '')
  return match?.[1]
}

function extractUrlFromDispatch(dispatch) {
  const argUrl = dispatch?.arguments?.url
  if (typeof argUrl === 'string' && argUrl.trim() !== '') return sanitizeUrlValue(argUrl)
  const text = typeof dispatch?.text === 'string' ? dispatch.text : ''
  const lineMatch = /^\s*url\s*[:=]\s*(https?:\/\/[^\s"'<>)]+)/imu.exec(text)
    ?? /\b(https?:\/\/[^\s"'<>)]+)/u.exec(text)
  return lineMatch ? sanitizeUrlValue(lineMatch[1]) : undefined
}

function normalizeTabForRecordCompare(tabId) {
  if (typeof tabId !== 'string' || tabId.trim() === '') return undefined
  const raw = tabId.replace(/[^A-Za-z0-9._-]/gu, '')
  if (!raw) return undefined
  return raw.startsWith('t') ? `#${raw.slice(1)}` : raw.startsWith('#') ? raw : `#${raw}`
}

function classifyFailureCategory(dispatch) {
  if (dispatch.category) return dispatch.category
  if (!dispatch.isError) return 'ok'
  if (dispatch.errorCode === 'ABORTED' || /\bABORTED\b/u.test(dispatch.text ?? '')) return 'aborted-sibling'
  return 'real-tool-error'
}

export function extractFailureCandidates(dispatches, { includeAborted = false } = {}) {
  const list = []
  for (let i = 0; i < dispatches.length; i++) {
    const d = dispatches[i]
    const category = classifyFailureCategory(d)
    const isMatch = category === 'real-tool-error' || (includeAborted && category === 'aborted-sibling')
    if (!isMatch) continue
    const rawFirstLine = (d.text ?? '').split(/\r?\n/u).find(line => line.trim() !== '') ?? ''
    const code = d.errorCode ?? /\[([A-Z][A-Z0-9_]{2,})\]/u.exec(d.text ?? '')?.[1] ?? 'TOOL_ERROR'
    list.push({
      index: list.length + 1,
      dispatchIndex: i,
      subCallId: d.subCallId ?? `idx:${String(i)}`,
      step: d.step ?? null,
      turn: d.turn ?? null,
      tool: d.name ?? 'unknown',
      category,
      errorCode: code,
      tab: getTabKey(d) ?? null,
      url: extractUrlFromDispatch(d) ?? null,
      firstLine: sanitizeMultilineText(rawFirstLine, 160),
      dispatch: d,
    })
  }
  return list
}

function collectContextDispatches(dispatches, targetIndex, maxCalls) {
  if (maxCalls <= 0) return []
  const target = dispatches[targetIndex]
  const targetTab = getTabKey(target)
  const sameTab = []
  const fallback = []

  for (let i = targetIndex - 1; i >= 0; i--) {
    const item = dispatches[i]
    if (classifyFailureCategory(item) !== 'ok') continue
    if (!SNAPSHOT_PRIORITY_TOOLS.has(item.name)) continue
    const itemTab = getTabKey(item)
    if (targetTab && itemTab === targetTab) {
      sameTab.push({ dispatchIndex: i, dispatch: item })
      if (sameTab.length >= maxCalls) break
    } else if (!targetTab && fallback.length < maxCalls) {
      fallback.push({ dispatchIndex: i, dispatch: item })
    }
  }
  return (sameTab.length > 0 ? sameTab : fallback).reverse()
}

function extractSnapshotMeta(text) {
  const meta = {}
  const obsMatch = /\bobservation_id["']?\s*[:=]\s*["']?([A-Za-z0-9._-]+)/u.exec(text)
  if (obsMatch) meta.observation_id = obsMatch[1]
  const resultMatch = /\bresult_id["']?\s*[:=]\s*["']?([A-Za-z0-9._-]+)/u.exec(text)
  if (resultMatch) meta.result_id = resultMatch[1]
  const totalMatch = /\btotal_?chars["']?\s*[:=]\s*(\d+)/iu.exec(text)
  if (totalMatch) meta.total_chars = Number(totalMatch[1])
  if (/\btruncated["']?\s*[:=]\s*true\b|\[truncated\]|已截断|还有\s*\d+\s*字符/iu.test(text)) {
    meta.truncated = true
  }
  return meta
}

function collectFocusTerms(target) {
  const terms = new Set()
  const refArg = target.arguments?.ref ?? target.arguments?.inspect_ref ?? target.arguments?.region_ref
  if (typeof refArg === 'string' && refArg.trim() !== '') {
    terms.add(refArg.replace(/^ref:/u, '').trim())
  }
  const queryArg = target.arguments?.query
  if (typeof queryArg === 'string' && queryArg.trim().length >= 2 && queryArg.trim().length <= 40) {
    terms.add(queryArg.trim())
  }
  const errorText = typeof target.text === 'string' ? target.text : ''
  for (const m of errorText.matchAll(/\b(?:ref:)?(e\d+)\b/gu)) {
    terms.add(m[1])
  }
  for (const m of errorText.matchAll(/\b(obs_[A-Za-z0-9_-]+)\b/gu)) {
    terms.add(m[1])
  }
  return [...terms]
}

function looksLikeSnapshotText(text) {
  if (!text || text.length < 20) return false
  return /(?:^|\n)\s*-\s+(?:link|button|textbox|heading|text|listitem|document|main|region|img|checkbox|combobox)\b/u.test(text)
    || /\bobservation_id["']?\s*[:=]/u.test(text)
    || /\boutline\b/iu.test(text)
}

/** 围绕错误引用的 ref / query / observation_id 截取最小快照片段，无命中则取头部窗口。 */
export function selectSnapshotExcerpt(dispatches, targetIndex, contextItems, options) {
  const target = dispatches[targetIndex]
  const candidates = [
    ...contextItems.slice().reverse().map(item => ({ source: item.dispatch.name, subCallId: item.dispatch.subCallId, text: item.dispatch.text ?? '' })),
    { source: target.name, subCallId: target.subCallId, text: target.text ?? '' },
  ]
  const chosen = candidates.find(item =>
    (item.source === 'webpage_snapshot' || looksLikeSnapshotText(item.text)) && item.text.trim().length > 0,
  )
  if (!chosen) return null

  const lines = chosen.text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n')
  const focusTerms = collectFocusTerms(target)
  const maxLines = options.maxSnapshotLines
  const maxChars = options.maxSnapshotChars

  let start = 0
  let matchedTerm = null
  if (focusTerms.length > 0) {
    const hitIndex = lines.findIndex(line => focusTerms.some(term => line.includes(term)))
    if (hitIndex >= 0) {
      matchedTerm = focusTerms.find(term => lines[hitIndex].includes(term)) ?? null
      const before = Math.floor(maxLines / 3)
      start = Math.max(0, hitIndex - before)
    }
  }
  const end = Math.min(lines.length, start + maxLines)
  const slice = lines.slice(start, end)
  const excerpt = sanitizeMultilineText(slice.join('\n'), maxChars)
  if (!excerpt) return null
  return {
    sourceTool: chosen.source,
    sourceSubCallId: chosen.subCallId ?? null,
    totalLines: lines.length,
    lineRange: [start + 1, end],
    truncated: start > 0 || end < lines.length || slice.join('\n').length > maxChars,
    matchedTerm,
    meta: extractSnapshotMeta(chosen.text),
    text: excerpt,
  }
}

/** 可选读取 GatewayRecordStore（head.json + ledger.jsonl*），只提取状态元信息，绝不写原始盘上文件。 */
export function loadRecordStoreSupplement(recordsDir, hint) {
  if (!recordsDir) return null
  const dir = path.resolve(recordsDir)
  const headPath = path.join(dir, 'head.json')
  const ledgerFiles = [
    path.join(dir, 'ledger.jsonl.2'),
    path.join(dir, 'ledger.jsonl.1'),
    path.join(dir, 'ledger.jsonl'),
  ]
  const normalizedTab = normalizeTabForRecordCompare(hint.tab)
  let tabHead = null
  if (fs.existsSync(headPath)) {
    try {
      const head = JSON.parse(fs.readFileSync(headPath, 'utf8'))
      const tabs = head?.tabs && typeof head.tabs === 'object' ? head.tabs : {}
      const raw = normalizedTab ? tabs[normalizedTab] : undefined
      if (raw) {
        tabHead = {
          tab: raw.tab,
          ...(raw.origin ? { origin: sanitizeUrlValue(raw.origin) } : {}),
          ...(raw.title ? { title: sanitizeMultilineText(raw.title, 120) } : {}),
          ...(raw.leaseOwner ? { leaseOwner: String(raw.leaseOwner) } : {}),
          humanTakeover: raw.humanTakeover === true,
          ...(raw.intent ? { intent: sanitizeMultilineText(raw.intent, 120) } : {}),
          updatedAt: raw.updatedAt,
        }
      }
    } catch { }
  }

  const matchedEntries = []
  for (const file of ledgerFiles) {
    if (!fs.existsSync(file)) continue
    let raw = ''
    try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
    for (const line of raw.split(/\r?\n/u)) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      const tabMatch = normalizedTab ? entry.tab === normalizedTab : true
      const toolMatch = hint.tool ? entry.tool === hint.tool : true
      const codeMatch = hint.errorCode ? entry.errorCode === hint.errorCode : true
      if ((codeMatch && toolMatch && tabMatch) || (codeMatch && tabMatch)) {
        matchedEntries.push({
          eventId: entry.eventId,
          time: entry.time,
          tab: entry.tab,
          tool: entry.tool,
          summary: sanitizeMultilineText(entry.summary ?? '', 160),
          status: entry.status,
          ...(entry.dispatchState ? { dispatchState: entry.dispatchState } : {}),
          ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
          ...(entry.origin ? { origin: sanitizeUrlValue(entry.origin) } : {}),
          ...(entry.intent ? { intent: sanitizeMultilineText(entry.intent, 120) } : {}),
        })
      }
    }
  }
  if (!tabHead && matchedEntries.length === 0) return null
  return {
    tabHead,
    matchedEntries: matchedEntries.slice(-5),
  }
}

export function inferTemplate(candidate, requested) {
  if (requested === 'tool-browser' || requested === 'gateway') return requested
  const code = candidate.errorCode ?? ''
  const tool = candidate.tool ?? ''
  const action = candidate.dispatch?.arguments?.action
  if (code.startsWith('GATEWAY_') || action === 'records' || tool === 'webpage_tabs') return 'gateway'
  return 'tool-browser'
}

function defaultTestPath(template, slug) {
  return template === 'gateway'
    ? path.join('src', 'gateway', `${slug}.test.ts`)
    : path.join('src', 'tool-browser', 'tools', `${slug}.test.ts`)
}

function toPosixRelative(fromFile, toFile) {
  const rel = path.relative(path.dirname(fromFile), toFile).replace(/\\/gu, '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

export function renderVitestTemplate({ template, slug, fixture, fixtureJsonPath, snapshotPath, testOutPath }) {
  const fixtureImport = toPosixRelative(testOutPath, fixtureJsonPath)
  const snapshotRel = snapshotPath ? toPosixRelative(testOutPath, snapshotPath) : null
  const headerLines = [
    `import { readFileSync } from 'node:fs'`,
    `import { fileURLToPath } from 'node:url'`,
    `import { describe, expect, it } from 'vitest'`,
  ]
  const loadBlock = [
    `const fixturePath = fileURLToPath(new URL(${JSON.stringify(fixtureImport)}, import.meta.url))`,
    `const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {`,
    `  readonly slug: string`,
    `  readonly source: { readonly tool: string; readonly errorCode: string; readonly url?: string }`,
    `  readonly target: { readonly arguments: Record<string, unknown>; readonly errorText: string }`,
    `  readonly snapshot?: { readonly meta: Record<string, unknown> } | null`,
    `  readonly recordContext?: Record<string, unknown> | null`,
    `}`,
    ...(snapshotRel
      ? [`const snapshotText = readFileSync(fileURLToPath(new URL(${JSON.stringify(snapshotRel)}, import.meta.url)), 'utf8')`]
      : []),
  ]

  const title = `${fixture.source.tool} ${fixture.source.errorCode} 回归（${slug}）`
  const todoBlock = [
    `  // TODO: 先把 it.skip 改为 it，确认当前实现上能复现并变红；修复后再验证变绿，不要保留假绿断言。`,
    `  it.skip(${JSON.stringify(`复现：${fixture.failureSummary || title}`)}, async () => {`,
  ]

  if (template === 'gateway') {
    const recordImport = toPosixRelative(testOutPath, path.resolve('src/gateway/record-store.ts'))
    return [
      ...headerLines,
      `import { mkdtempSync, rmSync } from 'node:fs'`,
      `import { tmpdir } from 'node:os'`,
      `import { join } from 'node:path'`,
      `import { GatewayRecordStore } from ${JSON.stringify(recordImport)}`,
      ``,
      ...loadBlock,
      ``,
      `describe(${JSON.stringify(title)}, () => {`,
      ...todoBlock,
      `    const root = mkdtempSync(join(tmpdir(), 'webops-reg-'))`,
      `    try {`,
      `      const store = new GatewayRecordStore({ dataRoot: root, instanceId: 'reg' })`,
      `      store.recordAction({`,
      `        tool: fixture.source.tool,`,
      `        args: fixture.target.arguments,`,
      `        status: 'error',`,
      `        errorCode: fixture.source.errorCode,`,
      `        ...(fixture.source.url === undefined ? {} : { origin: fixture.source.url }),`,
      `      })`,
      `      const lod1 = store.readLod1()`,
      `      // TODO: 替换为针对具体根因（HintEngine / 脱敏 / 状态机 / LOD 回执）的断言。`,
      `      expect(lod1.entries[0]?.errorCode).toBe(fixture.source.errorCode)`,
      `    } finally {`,
      `      rmSync(root, { recursive: true, force: true })`,
      `    }`,
      `  })`,
      `})`,
      ``,
    ].join('\n')
  }

  const snapshotCacheImport = toPosixRelative(testOutPath, path.resolve('src/tool-browser/snapshot-cache.ts'))
  const unifiedImport = toPosixRelative(testOutPath, path.resolve('src/tool-browser/tools/unified.ts'))
  return [
    ...headerLines,
    `import type { Context } from '@deepseek-ai/cordis'`,
    `import type { ToolDefinition } from '@deepseek-ai/dsh-tools'`,
    `import { rememberSnapshot, type SnapshotCache } from ${JSON.stringify(snapshotCacheImport)}`,
    `import { registerUnifiedSnapshot } from ${JSON.stringify(unifiedImport)}`,
    ``,
    ...loadBlock,
    ``,
    `describe(${JSON.stringify(title)}, () => {`,
    ...todoBlock,
    `    const tools = new Map<string, ToolDefinition>()`,
    `    const ctx = {`,
    `      tools: {`,
    `        register: (definition: ToolDefinition) => { tools.set(definition.name, definition); return () => tools.delete(definition.name) },`,
    `        get: (name: string) => tools.get(name),`,
    `      },`,
    `      browser: { assertHeld: () => 'gen-1', observe: async () => ({}) },`,
    `    } as unknown as Context`,
    `    const cache: SnapshotCache = new Map()`,
    ...(snapshotRel
      ? [`    rememberSnapshot(cache, { session_id: 's1', refs: [], truncated: Boolean(fixture.snapshot?.meta?.['truncated']) }, snapshotText)`]
      : [`    void rememberSnapshot`]),
    `    registerUnifiedSnapshot(ctx, cache)`,
    `    const tool = tools.get(fixture.source.tool) ?? tools.get('webpage_snapshot')!`,
    `    const exec = { token: Symbol('t'), signal: new AbortController().signal } as never`,
    `    // TODO: 按实际失败工具替换注册函数与 mock provider，然后断言修复后的返回值/回执文本。`,
    `    await expect(tool.execute(fixture.target.arguments, exec)).resolves.toBeDefined()`,
    `  })`,
    `})`,
    ``,
  ].join('\n')
}

export function buildRegressionFixture({ dispatches, sourceMeta, candidate, contextItems, options }) {
  const target = candidate.dispatch
  const template = inferTemplate(candidate, options.template)
  const shortId = sanitizeSlug(candidate.subCallId).slice(-8) || String(candidate.index)
  const slug = options.slug ?? sanitizeSlug(`${candidate.tool.replace(/^webpage_/u, '')}-${candidate.errorCode}-${shortId}`)
  const snapshot = selectSnapshotExcerpt(dispatches, candidate.dispatchIndex, contextItems, options)
  const url = candidate.url
    ?? contextItems.slice().reverse().map(item => extractUrlFromDispatch(item.dispatch)).find(Boolean)
    ?? null
  const recordContext = loadRecordStoreSupplement(options.recordsDir, {
    tab: candidate.tab,
    tool: candidate.tool,
    errorCode: candidate.errorCode,
  })

  const fixture = {
    schemaVersion: 1,
    slug,
    template,
    extractedFrom: {
      kind: sourceMeta.kind,
      ...(sourceMeta.sessionDir ? { sessionDir: sourceMeta.sessionDir } : {}),
      ...(sourceMeta.turn !== undefined ? { turn: sourceMeta.turn } : {}),
      ...(sourceMeta.dispatchesFile ? { dispatchesFile: sourceMeta.dispatchesFile } : {}),
      subCallId: candidate.subCallId,
      step: candidate.step,
    },
    source: {
      tool: candidate.tool,
      category: candidate.category,
      errorCode: candidate.errorCode,
      ...(url ? { url } : {}),
      ...(candidate.tab ? { tab: candidate.tab } : {}),
    },
    failureSummary: candidate.firstLine,
    contextCalls: contextItems.map(item => ({
      subCallId: item.dispatch.subCallId ?? null,
      step: item.dispatch.step ?? null,
      tool: item.dispatch.name,
      url: extractUrlFromDispatch(item.dispatch) ?? null,
      arguments: sanitizeArgs(item.dispatch.arguments ?? {}),
      responseMeta: extractSnapshotMeta(item.dispatch.text ?? ''),
    })),
    target: {
      arguments: sanitizeArgs(target.arguments ?? {}),
      durationMs: target.durationMs ?? null,
      errorText: sanitizeMultilineText(target.text ?? '', DEFAULT_MAX_ERROR_CHARS),
    },
    snapshot: snapshot
      ? {
          file: 'snapshot.txt',
          sourceTool: snapshot.sourceTool,
          sourceSubCallId: snapshot.sourceSubCallId,
          totalLines: snapshot.totalLines,
          lineRange: snapshot.lineRange,
          truncated: snapshot.truncated,
          matchedTerm: snapshot.matchedTerm,
          meta: snapshot.meta,
        }
      : null,
    recordContext,
  }

  const auditInput = JSON.stringify(fixture) + '\n' + (snapshot?.text ?? '')
  fixture.privacyAudit = scanPrivacyFindings(auditInput)
  return { slug, template, fixture, snapshotText: snapshot?.text ?? null }
}

function loadInputDispatches(options) {
  if (options.dispatches) {
    const file = path.resolve(options.dispatches)
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) throw new Error('--dispatches 文件必须是 JSON 数组')
    return {
      dispatches: parsed,
      sourceMeta: { kind: 'dispatches-json', dispatchesFile: path.basename(file) },
    }
  }
  const sessionsRoot = resolveSessionsRoot({ 'instance-root': options.instanceRoot })
  const target = locateSession({ session: options.session, maxAgeDays: 0 }, sessionsRoot)
  const { events, badLines } = decompress(target.file)
  if (badLines > 0) console.error(`警告：有 ${badLines} 行 JSON 解析失败，已跳过`)
  const analysis = analyzeEvents(events, options.turn)
  return {
    dispatches: analysis.selectedDispatches,
    sourceMeta: { kind: 'session-log', sessionDir: target.dir, turn: options.turn },
  }
}

function ensureWritable(filePath, force) {
  if (fs.existsSync(filePath) && !force) {
    throw new Error(`目标文件已存在：${filePath}（如需覆盖请显式传入 --force）`)
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const { dispatches, sourceMeta } = loadInputDispatches(options)
  const candidates = extractFailureCandidates(dispatches, { includeAborted: options.includeAborted })
  const abortedSkipped = options.includeAborted
    ? 0
    : dispatches.filter(d => classifyFailureCategory(d) === 'aborted-sibling').length

  if (options.list) {
    console.log(JSON.stringify({
      source: sourceMeta,
      abortedSiblingSkipped: abortedSkipped,
      candidates: candidates.map(({ dispatch: _d, dispatchIndex: _i, ...rest }) => rest),
    }, null, 2))
    return
  }

  if (candidates.length === 0) {
    throw new Error('未找到符合条件的真实工具失败记录（可用 --include-aborted 查看连坐取消）')
  }

  let candidate
  if (options.subCall !== undefined) {
    candidate = candidates.find(item => item.subCallId === options.subCall)
    if (!candidate) throw new Error(`未找到 subCallId=${options.subCall} 的失败候选`)
  } else if (options.index !== undefined) {
    candidate = candidates.find(item => item.index === options.index)
    if (!candidate) throw new Error(`候选编号超出范围：${options.index}（共有 ${candidates.length} 条）`)
  } else if (candidates.length === 1) {
    candidate = candidates[0]
  } else {
    console.error(`发现 ${candidates.length} 条真实失败候选，请使用 --index 或 --sub-call 指定：`)
    for (const item of candidates) {
      console.error(`  [${item.index}] ${item.subCallId}  ${item.tool} ${item.errorCode}  ${item.firstLine}`)
    }
    process.exit(1)
  }

  const contextItems = collectContextDispatches(dispatches, candidate.dispatchIndex, options.contextCalls)
  const { slug, template, fixture, snapshotText } = buildRegressionFixture({
    dispatches,
    sourceMeta,
    candidate,
    contextItems,
    options,
  })

  const fixtureDir = path.resolve(options.fixturesRoot, slug)
  const fixtureJsonPath = path.join(fixtureDir, 'fixture.json')
  const snapshotPath = snapshotText ? path.join(fixtureDir, 'snapshot.txt') : null
  const testOutPath = options.writeTest
    ? path.resolve(options.testOut ?? defaultTestPath(template, slug))
    : null
  const testContent = testOutPath
    ? renderVitestTemplate({ template, slug, fixture, fixtureJsonPath, snapshotPath, testOutPath })
    : null

  if (!options.dryRun) {
    ensureWritable(fixtureJsonPath, options.force)
    if (snapshotPath) ensureWritable(snapshotPath, options.force)
    if (testOutPath) ensureWritable(testOutPath, options.force)

    fs.mkdirSync(fixtureDir, { recursive: true })
    fs.writeFileSync(fixtureJsonPath, JSON.stringify(fixture, null, 2) + '\n', 'utf8')
    if (snapshotPath && snapshotText) fs.writeFileSync(snapshotPath, snapshotText + '\n', 'utf8')
    if (testOutPath && testContent) {
      fs.mkdirSync(path.dirname(testOutPath), { recursive: true })
      fs.writeFileSync(testOutPath, testContent, 'utf8')
    }
  }

  if (!fixture.privacyAudit.clean) {
    console.error('警告：脱敏自检发现疑似敏感片段，请人工复核后再提交入库：', JSON.stringify(fixture.privacyAudit.findings))
  }

  console.log(JSON.stringify({
    dryRun: options.dryRun,
    slug,
    template,
    abortedSiblingSkipped: abortedSkipped,
    privacyAudit: fixture.privacyAudit,
    outputs: {
      fixtureJson: fixtureJsonPath,
      snapshot: snapshotPath,
      testFile: testOutPath,
    },
    ...(options.dryRun ? { fixture } : {}),
  }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main() } catch (error) { fail(error.message) }
}
