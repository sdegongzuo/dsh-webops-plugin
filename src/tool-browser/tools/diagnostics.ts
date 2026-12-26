import type { Context } from '@deepseek-ai/cordis'
import {
  type NoticeTracker,
  type PageChangedOutput,
  compactNetworkUrl,
  formatPageChanged,
  SESSION_ID_PARAMETER,
  toPageChangedOutput,
} from '../common-output.ts'
import {
  UNTRUSTED_PAGE_CONTENT_NOTICE,
  BROWSER_OBSERVE_TIMEOUT_MS,
  BROWSER_NAVIGATION_TIMEOUT_MS,
} from '../config.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import { CONSOLE_TEXT_MAX_CHARS } from '../../browser-cdp/console.ts'
import { NETWORK_MAX_BASE64_CHARS, NETWORK_MAX_BODY_CHARS } from '../../browser-cdp/network.ts'
import { type BrowserNetworkEntry, BrowserError } from '../../browser/index.ts'
import { MAX_P2_LIMIT, DEFAULT_P2_LIMIT } from '../../browser-cdp/provider.ts'
import {
  compileFailure,
  createExecuteMarker,
  unwrapExecuteEnvelope,
  wrapExecuteFunctionBody,
  wrapExecuteFunctionBodyForElement,
} from './execute-script.ts'
import { formatLimitedExecuteStack, locateExecuteError } from './execute-error-location.ts'
import { annotateExecuteFailure, executeFailureState, executeLogText, executeScriptRecovery } from './execute-feedback.ts'
import type { Config } from '../config.ts'
import { ExecuteAudit } from '../orchestrator/audit.ts'
import { ScriptSessions } from '../orchestrator/ops.ts'
import { help, quickRef, SDK_VERSION } from '../orchestrator/help.ts'
import { ExecuteArtifacts } from './execute-artifacts.ts'
import { queryResult, tooLarge } from './execute-query.ts'
import { cachedQueryHint, foldExecuteValue, omitPdfBase64ForDisplay } from './execute-fold.ts'
import { compactHomogeneousTables, safeBatchQueryHint } from './execute-compact.ts'
import {
  ExecuteResultStore,
  type ExecuteResultPage,
  type ExecuteResultScope,
} from './execute-result-store.ts'
import {
  EXECUTE_RESULT_INLINE_CHARS,
  EXECUTE_RESULT_MAX_CHARS,
  EXECUTE_RESULT_PAGE_MAX_CHARS,
} from '../../browser/execute-limits.ts'

type SerializableJson = string | number | boolean | null | SerializableJson[] | { [key: string]: SerializableJson }

interface ConsoleOutput {
  session_id: string
  buffered: number
  truncated: boolean
  replay_truncated: boolean
  document: number
  earlier_documents: number
  truncated_by_budget: boolean
  entries: { level: string; text: string; timestamp: number; source: string }[]
}

interface NetworkOutput {
  session_id: string
  action: 'list' | 'body' | 'mark' | 'wait'
  requests: {
    request_id: string
    method?: string
    url: string
    status?: number
    mime_type?: string
    from_disk_cache?: boolean
    partial?: boolean
    reason?: string
    error_text?: string
    has_post_data?: boolean
  }[]
  request_id?: string
  body?: string
  base64_encoded?: boolean
  truncated?: boolean
  document?: number
  earlier_documents?: number
  truncated_by_budget?: boolean
  action_ref?: string
  evidence_status?: string
  http_status?: number
  request_method?: string
  request_url?: string
  request_headers?: Record<string, string>
  response_headers?: Record<string, string>
  request_post_data?: string
  request_post_data_truncated?: boolean
  note?: string
  result_id?: string
  cached?: boolean
}

interface ExecuteTraceStep {
  tab?: string
  step: number
  op: string
  ms: number
  ok: boolean
  err_code?: string
}

export interface ExecuteOutput extends Partial<ExecuteResultPage> {
  session_id: string
  method: string
  has_value: boolean
  epoch: number
  url: string
  title?: string
  navigated: boolean
  page_changed?: PageChangedOutput
  value?: SerializableJson
  truncated: boolean
  original_chars?: number
  returned_chars?: number
  sdk_version?: string
  quick_ref?: string
  trace?: ExecuteTraceStep[]
  trace_truncated?: boolean
  audit_flags?: string[]
  artifact?: SerializableJson
  artifacts?: SerializableJson[]
  schema_summary?: SerializableJson
  checkpoint?: SerializableJson
  log_ms?: number[]
  logs?: string[]
  logs_truncated?: boolean
  folded?: boolean
  preview?: SerializableJson
  preview_total?: number
  preview_shown?: number
  preview_remaining?: number
  folded_fields?: SerializableJson
  query_hint?: string
  note?: string
  result_state?: 'inline' | 'cached' | 'no_return_value' | 'execution_failed'
}

function executeInlineBudget(exec: unknown, overhead = 500): number {
  const raw = (exec as { readonly maxInlineChars?: unknown } | null | undefined)?.maxInlineChars
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1_000) return EXECUTE_RESULT_INLINE_CHARS
  // 给回执头/元数据与安全提示预留空间，避免折叠后的 MCP 回执仍触发宿主落盘；
  // 精简样板后 mode=script 仅需预留 500，result_id+code 无 trace/logs/quick_ref/checkpoint 仅需 250。
  return Math.min(EXECUTE_RESULT_INLINE_CHARS, Math.max(800, Math.floor(raw) - overhead))
}

function formatTraceLine(trace: ExecuteTraceStep[] | undefined, auditFlags?: string[]): string {
  if (trace === undefined) return ''
  const flags = auditFlags ?? []
  if (flags.length > 0 || trace.some(step => !step.ok)) {
    return JSON.stringify({ trace, audit_flags: flags })
  }
  if (trace.length === 0) return ''
  const grouped = new Map<string, { count: number; ms: number }>()
  for (const step of trace) {
    const prev = grouped.get(step.op)
    if (prev !== undefined) {
      prev.count += 1
      prev.ms += step.ms
    } else {
      grouped.set(step.op, { count: 1, ms: step.ms })
    }
  }
  const parts: string[] = []
  for (const [op, stats] of grouped) {
    parts.push(`${op}${stats.count > 1 ? `×${stats.count}` : ''}${stats.ms >= 10 ? `:${stats.ms}ms` : ''}`)
  }
  return `ops=${trace.length} (${parts.join(', ')}) · ok`
}

export const SESSIONLESS_SCOPE_ID = '__sessionless__'
export const SESSIONLESS_SCRIPT_OPS: readonly string[] = ['fetch', 'saveArtifact', 'state.get', 'state.set', 'state.delete']
/** MCP 文本回执在插件输出之外再包的 [untrusted] 标记、duration_ms 等开销预留。 */
export const EXECUTE_RECEIPT_MARGIN_CHARS = 160

export function executeInlineFits(out: ExecuteOutput, inlineBudget: number): boolean {
  return formatExecuteOutput(out).length + EXECUTE_RECEIPT_MARGIN_CHARS <= inlineBudget
}

/** 展示层去重：与已落盘 artifacts 相同（path + sha256/bytes）的对象替换为 { artifact_ref: basename, bytes }；不改缓存对象。 */
export function dedupeArtifactDisplay(value: unknown, artifacts: readonly SerializableJson[] | undefined): unknown {
  const byPath = new Map<string, Record<string, unknown>>()
  for (const item of artifacts ?? []) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec['path'] === 'string') byPath.set(rec['path'], rec)
  }
  if (byPath.size === 0) return value
  const ARTIFACT_DESCRIPTOR_KEYS = new Set(['path', 'name', 'mime', 'bytes', 'sha256', 'sample'])
  const visit = (node: unknown, depth: number): unknown => {
    if (node === null || typeof node !== 'object' || depth > 24) return node
    if (Array.isArray(node)) return node.map(item => visit(item, depth + 1))
    const rec = node as Record<string, unknown>
    const hit = typeof rec['path'] === 'string' ? byPath.get(rec['path']) : undefined
    const onlyArtifactKeys = Object.keys(rec).every(key => ARTIFACT_DESCRIPTOR_KEYS.has(key))
    if (hit !== undefined && onlyArtifactKeys
      && (rec['sha256'] !== undefined || rec['bytes'] !== undefined)
      && (rec['sha256'] === undefined || rec['sha256'] === hit['sha256'])
      && (rec['bytes'] === undefined || rec['bytes'] === hit['bytes'])) {
      const path = String(hit['path'])
      const base = path.split(/[\\/]/u).pop() || path
      return { artifact_ref: base, ...(typeof hit['bytes'] === 'number' ? { bytes: hit['bytes'] } : {}) }
    }
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(rec)) out[key] = visit(child, depth + 1)
    return out
  }
  return visit(value, 0)
}

function storeCachedExecute<T extends ExecuteOutput>(
  results: ExecuteResultStore<ExecuteOutput>,
  scope: ExecuteResultScope,
  text: string,
  value: unknown,
  base: T,
  metadata: ExecuteOutput = base,
  inlineBudget = EXECUTE_RESULT_INLINE_CHARS,
  queryBudget = EXECUTE_RESULT_INLINE_CHARS,
): T & { value?: SerializableJson; result_id: string; total_chars: number; folded: boolean; result_state: 'cached' } {
  const { result_id, total_chars } = results.put(scope, text, metadata)
  const displayValue = omitPdfBase64ForDisplay(value)
  const envelopeOverhead = formatExecuteOutput({ ...base, has_value: false, folded: true, result_id, total_chars, result_state: 'cached' } as T).length
  let foldBudget = Math.max(1_200, Math.floor(inlineBudget - envelopeOverhead - EXECUTE_RECEIPT_MARGIN_CHARS - 400))
  const build = (fb: number) => {
    const folded = foldExecuteValue(displayValue, fb)
    const safeHint = safeBatchQueryHint(displayValue, queryBudget)?.hint ?? folded.query_hint
    return {
      ...base,
      ...(folded.value !== undefined ? { value: folded.value as SerializableJson } : {}),
      ...(folded.preview !== undefined ? { preview: folded.preview as SerializableJson } : {}),
      ...(folded.preview_total !== undefined ? { preview_total: folded.preview_total } : {}),
      ...(folded.preview_shown !== undefined ? { preview_shown: folded.preview_shown } : {}),
      ...(folded.preview_remaining !== undefined ? { preview_remaining: folded.preview_remaining } : {}),
      ...(folded.folded_fields !== undefined ? { folded_fields: folded.folded_fields as unknown as SerializableJson } : {}),
      ...(safeHint !== undefined ? { query_hint: safeHint } : {}),
      result_id, total_chars, folded: folded.folded, result_state: 'cached' as const,
    }
  }
  let out = build(foldBudget)
  if (!executeInlineFits(out, inlineBudget) && foldBudget > 900) {
    foldBudget = Math.max(800, Math.floor(foldBudget * 0.6))
    out = build(foldBudget)
  }
  return out as T & { value?: SerializableJson; result_id: string; total_chars: number; folded: boolean; result_state: 'cached' }
}

function formatConsoleOutput(value: ConsoleOutput): string {
  const header = `session_id=${value.session_id} — ${value.entries.length} entr${value.entries.length === 1 ? 'y' : 'ies'} `
    + `(buffer holds ${value.buffered}, newest first)`
  const rows = value.entries.length === 0
    ? ['(no console entries match)']
    : value.entries.map(entry => `[${entry.source}/${entry.level}] ${entry.text}`)
  const notes = [UNTRUSTED_PAGE_CONTENT_NOTICE]
  if (value.truncated_by_budget) {
    notes.unshift(
      `The result was cut to fit the size budget (a single console entry can be ${String(CONSOLE_TEXT_MAX_CHARS)} chars), so `
      + '**raising limit will not add more** — narrow it with level/text instead.',
    )
  } else if (value.truncated) {
    notes.unshift('Only the newest entries are shown; pass a higher limit for more.')
  }
  if (value.earlier_documents > 0) {
    notes.unshift(
      `${value.earlier_documents} buffered entr${value.earlier_documents === 1 ? 'y belongs' : 'ies belong'} `
      + 'to an earlier document (this tab navigated since) and is not shown; pass all_documents=true to read it too.',
    )
  }
  if (value.replay_truncated) {
    notes.unshift(
      'The Log domain reported that older entries were dropped, so this window is incomplete '
      + '(the console buffer keeps at most 1000 entries, the same cap on replay after a detach).',
    )
  }
  return [header, ...rows, '', ...notes].join('\n')
}

function formatNetworkWindow(value: NetworkOutput): string {
  const lines = [
    `session_id=${value.session_id} action=${value.action}`
      + (value.action_ref !== undefined ? ` action_ref=${value.action_ref}` : '')
      + (value.document !== undefined ? ` document=${String(value.document)}` : ''),
  ]
  if (value.evidence_status !== undefined) lines.push(`evidence=${value.evidence_status}`)
  if (value.request_id !== undefined) lines.push(`request_id=${value.request_id}`)
  if (value.http_status !== undefined) lines.push(`http_status=${String(value.http_status)}`)
  if (value.note !== undefined) lines.push(value.note)
  lines.push('A finished response is not task success. Do not repeat the click just because a request ended.')
  return lines.join('\n')
}

const NETWORK_LIST_RENDER_MAX_CHARS = 12_000

function formatNetworkList(value: NetworkOutput): string {
  const allRows = value.requests.map((request) => {
    const method = request.method ?? '?'
    const status = request.status === undefined ? '-' : String(request.status)
    const type = request.mime_type ?? '-'
    const flags = [
      request.from_disk_cache === true ? 'from-disk-cache' : undefined,
      request.partial === true ? `partial:${request.reason ?? 'unknown'}` : undefined,
      request.error_text !== undefined ? `failed:${request.error_text}` : undefined,
      request.has_post_data === true ? 'has-post-data' : undefined,
    ].filter(bit => bit !== undefined)
    return `${request.request_id} ${method} ${status} ${type} ${compactNetworkUrl(request.url)}${flags.length > 0 ? ` (${flags.join(', ')})` : ''}`
  })
  const keptRows: string[] = []
  let renderedChars = 0
  let cutByRenderBudget = false
  for (const row of allRows) {
    if (keptRows.length > 0 && renderedChars + row.length + 1 > NETWORK_LIST_RENDER_MAX_CHARS) {
      cutByRenderBudget = true
      break
    }
    keptRows.push(row)
    renderedChars += row.length + 1
  }
  const rows = value.requests.length === 0
    ? ['(no network requests recorded for the current document — Network events are never replayed, '
      + 'so requests that finished while the debugger was detached are gone)']
    : ['id method status type url', ...keptRows]
  const headerCap = 2_000
  for (const request of value.requests) {
    const rh = (request as { response_headers?: Record<string, string> }).response_headers
    const qh = (request as { request_headers?: Record<string, string> }).request_headers
    if (rh !== undefined && Object.keys(rh).length > 0) {
      const text = JSON.stringify(rh)
      rows.push(`  response_headers(${request.request_id}): ${text.length > headerCap ? `${text.slice(0, headerCap)}…[truncated]` : text}`)
    }
    if (qh !== undefined && Object.keys(qh).length > 0) {
      const text = JSON.stringify(qh)
      rows.push(`  request_headers(${request.request_id}): ${text.length > headerCap ? `${text.slice(0, headerCap)}…[truncated]` : text}`)
    }
  }
  const notes: string[] = []
  if (value.requests.some(request => request.partial === true)) {
    notes.push(
      'A request marked partial has no requestWillBeSent event (it started while the debugger was detached), '
      + 'so its method and headers are unknown.',
    )
  }
  if (cutByRenderBudget) {
    notes.unshift(
      `Showing ${String(keptRows.length)}/${String(allRows.length)} row(s) (render cap ${String(NETWORK_LIST_RENDER_MAX_CHARS)} chars); narrow with url="..." for specific requests.`,
    )
  }
  if (value.truncated_by_budget === true) {
    notes.unshift(
      'The list was cut to fit the total size budget (URLs can be very long), so **raising limit will not '
      + 'add more** — narrow it with url instead.',
    )
  } else if (value.truncated === true) {
    notes.unshift('Only the newest requests are shown; pass a higher limit or narrow with url for more.')
  }
  if ((value.earlier_documents ?? 0) > 0) {
    notes.unshift(
      `${value.earlier_documents ?? 0} recorded request(s) belong to an earlier document (this tab navigated `
      + 'since) and are hidden; pass all_documents=true to list them too.',
    )
  }
  return [
    `session_id=${value.session_id} — ${value.requests.length} request(s) for the current document, newest first`,
    ...rows,
    ...notes,
    '',
    UNTRUSTED_PAGE_CONTENT_NOTICE,
  ].join('\n')
}

function networkBodyCacheKey(requestId: string): string {
  return `network_body:${requestId}`
}

function parseCompleteJsonBody(body: string | undefined, base64Encoded?: boolean, truncated?: boolean): unknown {
  if (base64Encoded === true || truncated === true || typeof body !== 'string') return undefined
  const trimmed = body.trim()
  if (trimmed.length === 0) return undefined
  const first = trimmed[0]
  if (first !== '{' && first !== '[') return undefined
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

function formatNetworkBody(value: NetworkOutput): string {
  const notes: string[] = []
  if (value.base64_encoded === true) {
    notes.push(
      'This body is base64-encoded, which means the resource is binary (an image, font, archive or media '
      + `file): the text below is not readable, and it is capped at ${String(NETWORK_MAX_BASE64_CHARS)} chars so it is also incomplete. `
      + 'Do NOT request it again — use webpage_debug(action="screenshot") for a visual, or read the HTML/JSON/text resources '
      + 'instead.',
    )
  }
  if (value.truncated === true && value.base64_encoded !== true) {
    notes.push(
      `The body was truncated to fit the size budget (${String(NETWORK_MAX_BODY_CHARS)} chars); the rest is not retrievable through this `
      + 'tool. To save the full text body (up to 14 MB), use webpage_execute(mode="script") with '
      + 'ops.network.getBody(request_id, { saveAs }).',
    )
  }
  const detailLines: string[] = []
  if (value.request_method !== undefined || value.request_url !== undefined || value.http_status !== undefined) {
    const parts = [
      value.request_method,
      value.request_url,
      value.http_status !== undefined ? `(status ${String(value.http_status)})` : undefined,
    ].filter((part): part is string => part !== undefined && part.length > 0)
    if (parts.length > 0) detailLines.push(`Request: ${parts.join(' ')}`)
  }
  if (value.request_headers !== undefined) {
    const entries = Object.entries(value.request_headers)
    if (entries.length > 0) {
      detailLines.push('Request headers:')
      for (const [k, v] of entries) detailLines.push(`  ${k}: ${v}`)
    }
  }
  if (value.response_headers !== undefined) {
    const entries = Object.entries(value.response_headers)
    if (entries.length > 0) {
      detailLines.push('Response headers:')
      for (const [k, v] of entries) detailLines.push(`  ${k}: ${v}`)
    }
  }
  if (value.request_post_data !== undefined) {
    detailLines.push(`Request post_data${value.request_post_data_truncated === true ? ' (truncated)' : ''}:\n${value.request_post_data}`)
  }
  return [
    `session_id=${value.session_id} — response body for request_id=${value.request_id ?? ''}`
    + `${value.cached === true ? ' (cached)' : ''}`
    + `${value.result_id !== undefined ? `, result_id=${value.result_id}` : ''}`
    + `${value.base64_encoded === true ? ' (base64 encoded)' : ''}${value.truncated === true ? ', truncated' : ''}:`,
    ...detailLines.length > 0 ? ['', ...detailLines] : [],
    '',
    value.body ?? '',
    '',
    ...notes,
    UNTRUSTED_PAGE_CONTENT_NOTICE,
  ].join('\n')
}

function formatSavedArtifacts(artifacts: SerializableJson[]): string[] {
  const lines = [`Artifacts saved by this script (${String(artifacts.length)}):`]
  for (const artifact of artifacts) {
    if (artifact === null || typeof artifact !== 'object' || Array.isArray(artifact) || typeof artifact.path !== 'string') {
      lines.push(`- ${JSON.stringify(artifact)}`)
      continue
    }
    const details = [
      typeof artifact.name === 'string' ? `name=${artifact.name}` : undefined,
      typeof artifact.mime === 'string' ? `mime=${artifact.mime}` : undefined,
      typeof artifact.bytes === 'number' ? `bytes=${String(artifact.bytes)}` : undefined,
      typeof artifact.sha256 === 'string' ? `sha256=${artifact.sha256}` : undefined,
    ].filter((detail): detail is string => detail !== undefined)
    lines.push(`- ${artifact.path}${details.length > 0 ? ` (${details.join(', ')})` : ''}`)
  }
  return lines
}

export function formatExecuteOutput(value: ExecuteOutput): string {
  const payload = value.has_value ? omitPdfBase64ForDisplay(value.value) : undefined
  const rendered = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const notes = [UNTRUSTED_PAGE_CONTENT_NOTICE]
  if (value.navigated) {
    notes.unshift('This command navigated the page: every ref from earlier snapshots is now invalid — run webpage_snapshot again.')
  }
  if (value.truncated) notes.unshift(`The returned value reached the absolute size limit and was truncated${value.original_chars !== undefined ? ` (original_chars=${value.original_chars}, returned_chars=${value.returned_chars})` : ''}.`)
  if (value.folded === true) notes.unshift('Folded: oversized fields cached; query via result_id + code, or ops.state.get({result_id}) in script (no re-fetch).')
  const continuation = value.result_id === undefined ? '' : `result_id=${value.result_id}, offset=${value.offset}, total_chars=${value.total_chars}${value.next_offset !== undefined ? `, next_offset=${value.next_offset}. Continue with webpage_execute({session_id, result_id, offset: next_offset}); concatenate JSON chunks. No code will run again.` : '. End of cached JSON result.'}`
  const queryHint = value.query_hint ?? cachedQueryHint(payload ?? value.schema_summary)
  const queryExample = value.result_id === undefined ? '' : `Query cached data: webpage_execute({ session_id: ${JSON.stringify(value.session_id)}, result_id: ${JSON.stringify(value.result_id)}, code: ${JSON.stringify(queryHint)} })`
  const changed = value.page_changed === undefined ? '' : `\n${formatPageChanged(value.page_changed)}\n`
  const artifactLines = value.artifacts !== undefined && value.artifacts.length > 0
    ? ['', ...formatSavedArtifacts(value.artifacts)] : []
  const hasBatchOrArtifactOp = value.trace?.some(step => step.op === 'fetch' || step.op === 'saveArtifact') === true
    || (value.artifacts?.length ?? 0) > 0
  const singleStepTip = value.method === 'script' && value.trace !== undefined
    && value.trace_truncated !== true && value.trace.length <= 2 && !hasBatchOrArtifactOp
    ? value.trace.length && value.trace.every(step => step.op === 'query')
      ? 'Tip: omit mode for a single DOM read. Use code: "return document.title" directly. Reuse result_id for filtering.'
      : value.trace.some(step => step.op.startsWith('network.'))
        ? 'Tip: put the whole network loop (click, waitForResponse, getBody, saveArtifact) in one script.'
        : 'Tip: batch multi-step loops in one script; use mode="page" or dedicated tools for single steps.' : ''
  return [
    value.method === 'network_body'
      ? `${value.method} cached JSON on session_id=${value.session_id}`
      : value.session_id === SESSIONLESS_SCOPE_ID
        ? `${value.method} on session_id=${value.session_id} (sessionless)`
        : `${value.method} on session_id=${value.session_id} (at ${value.url}${value.title !== undefined ? ` — ${value.title}` : ''}, ref epoch ${value.epoch})`,
    changed,
    ...(value.result_id !== undefined && (value.schema_summary !== undefined || value.folded === true)
      ? [
        `result_id=${String(value.result_id)}, total_chars=${String(value.total_chars)}. Query with result_id + code (expression over data), or read from offset=0.`,
        queryExample,
      ]
      : continuation !== '' ? [continuation, ''] : []),
    value.artifact !== undefined ? JSON.stringify(value.artifact) :
    value.schema_summary !== undefined && !value.has_value ? JSON.stringify(value.schema_summary) : value.chunk !== undefined ? value.chunk : value.has_value
      ? (value.folded === true
        ? JSON.stringify({
          ...(payload !== undefined ? { value: payload } : {}),
          ...(value.preview !== undefined ? { preview: omitPdfBase64ForDisplay(value.preview) } : {}),
          ...(value.preview_total !== undefined ? { preview_total: value.preview_total } : {}),
          ...(value.preview_shown !== undefined ? { preview_shown: value.preview_shown } : {}),
          ...(value.preview_remaining !== undefined ? { preview_remaining: value.preview_remaining } : {}),
          ...(value.folded_fields !== undefined ? { folded_fields: omitPdfBase64ForDisplay(value.folded_fields) } : {}),
        })
        : (rendered ?? 'null'))
      : 'The function body returned undefined as its top-level value: either no return was executed at the top level '
        + '(code runs as an async function body, so a bare expression or an IIFE without an outer return is discarded; '
        + 'use top-level return {...}), or the expression after return evaluated to undefined - typically reading a property '
        + 'that does not exist (return page.missing). For optional fields write page.missing ?? null.',
    '',
    ...artifactLines,
    ...((() => { const logText = executeLogText(value); return logText ? [logText] : [] })()),
    ...(value.quick_ref ? [value.quick_ref] : []),
    ...((() => { const traceLine = formatTraceLine(value.trace, value.audit_flags); return traceLine ? [traceLine] : [] })()),
    ...notes,
    ...(singleStepTip ? [singleStepTip] : []),
    ...(value.note !== undefined ? [value.note] : []),
  ].join('\n')
}

const CONSOLE_ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    level: { type: 'string', required: true },
    text: { type: 'string', required: true },
    timestamp: { type: 'number', required: true },
    source: { type: 'string', required: true },
  },
} as const

const NETWORK_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    request_id: { type: 'string', required: true },
    method: { type: 'string' },
    url: { type: 'string', required: true },
    status: { type: 'integer' },
    mime_type: { type: 'string' },
    from_disk_cache: { type: 'boolean' },
    partial: { type: 'boolean' },
    reason: { type: 'string' },
    error_text: { type: 'string' },
    has_post_data: { type: 'boolean' },
  },
} as const

interface DebugOutput {
  session_id: string
  action: 'console' | 'network_list' | 'network_body' | 'network_mark' | 'network_wait'
  buffered?: number
  truncated?: boolean
  replay_truncated?: boolean
  document?: number
  earlier_documents?: number
  truncated_by_budget?: boolean
  entries?: { level: string; text: string; timestamp: number; source: string }[]
  requests?: NetworkOutput['requests']
  request_id?: string
  body?: string
  base64_encoded?: boolean
  action_ref?: string
  evidence_status?: string
  http_status?: number
  request_method?: string
  request_url?: string
  request_headers?: Record<string, string>
  response_headers?: Record<string, string>
  request_post_data?: string
  request_post_data_truncated?: boolean
  note?: string
  result_id?: string
  cached?: boolean
}

const DEBUG_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    session_id: { type: 'string', required: true },
    action: { type: 'string', required: true },
    truncated: { type: 'boolean' },
    entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
    requests: { type: 'array', items: { type: 'object', additionalProperties: true } },
    request_id: { type: 'string' },
    body: { type: 'string' },
    result_id: { type: 'string' },
    cached: { type: 'boolean' },
  },
} as const

const EXECUTE_TRACE_STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tab: { type: 'string' },
    step: { type: 'integer', required: true },
    op: { type: 'string', required: true },
    ms: { type: 'integer', required: true },
    ok: { type: 'boolean', required: true },
    err_code: { type: 'string' },
  },
} as const

const EXECUTE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    session_id: { type: 'string', required: true },
    method: { type: 'string', required: true },
    has_value: { type: 'boolean', required: true },
    epoch: { type: 'integer', required: true },
    url: { type: 'string', required: true },
    navigated: { type: 'boolean', required: true },
    value: { type: 'json' },
    preview: { type: 'json' },
    preview_total: { type: 'integer' },
    preview_shown: { type: 'integer' },
    preview_remaining: { type: 'integer' },
    folded_fields: { type: 'json' },
    query_hint: { type: 'string' },
    truncated: { type: 'boolean', required: true },
    trace: { type: 'array', items: EXECUTE_TRACE_STEP_SCHEMA },
    artifacts: { type: 'array', items: { type: 'json' } },
    schema_summary: { type: 'json' },
    result_id: { type: 'string' },
    offset: { type: 'integer' },
    total_chars: { type: 'integer' },
    chunk: { type: 'string' },
    next_offset: { type: 'integer' },
  },
} as const

function toNetworkRequestOutput(entry: BrowserNetworkEntry, includeHeaders = false): NetworkOutput['requests'][number] {
  return {
    request_id: entry.requestId,
    ...entry.method !== undefined ? { method: entry.method } : {},
    url: entry.url,
    ...entry.status !== undefined ? { status: entry.status } : {},
    ...entry.mimeType !== undefined ? { mime_type: entry.mimeType } : {},
    ...entry.fromDiskCache !== undefined ? { from_disk_cache: entry.fromDiskCache } : {},
    ...entry.partial !== undefined ? { partial: entry.partial } : {},
    ...entry.reason !== undefined ? { reason: entry.reason } : {},
    ...entry.errorText !== undefined ? { error_text: entry.errorText } : {},
    ...entry.hasPostData === true ? { has_post_data: true } : {},
    ...includeHeaders && entry.requestHeaders !== undefined ? { request_headers: { ...entry.requestHeaders } } : {},
    ...includeHeaders && entry.responseHeaders !== undefined ? { response_headers: { ...entry.responseHeaders } } : {},
  }
}

interface NetworkBodyMeta {
  http_status?: number
  request_method?: string
  request_url?: string
  request_headers?: Record<string, string>
  response_headers?: Record<string, string>
  request_post_data?: string
  request_post_data_truncated?: boolean
}

export function registerDebug(
  ctx: Context,
  enabled: { console: boolean; network: boolean } = { console: true, network: true },
  results?: ExecuteResultStore<ExecuteOutput>,
  noticeTracker?: NoticeTracker,
): void {
  const bodyMeta = new Map<string, NetworkBodyMeta>()
  ctx.tools.register(defineTool({
    name: 'webpage_debug',
    description:
      'Inspect console logs and network requests/bodies: console（1000 条，replay_truncated 丢失）；network_list 新到旧含 mime_type；network_body 按 request_id；network_mark/wait；HTTP 状态非成功；断连丢事件。',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: {
        type: 'string',
        required: true,
        enum: ['console', 'network_list', 'network_body', 'network_mark', 'network_wait'],
      },
      limit: {
        type: 'integer',
        description: `console/network_list: 1-${String(MAX_P2_LIMIT)} (default ${String(DEFAULT_P2_LIMIT)}). On truncated_by_budget, filter instead.`,
      },
      level: { type: 'string', description: 'console level.' },
      text: { type: 'string', description: 'console substring.' },
      request_id: { type: 'string', description: 'network_body or network_list.' },
      url: { type: 'string', description: 'network_list/wait URL substring.' },
      all_documents: { type: 'boolean', description: 'Include pre-navigation history (default false).' },
      method: { type: 'string', description: 'network_wait method.' },
      timeout_ms: { type: 'integer', description: 'network_wait 1-30000ms.' },
      action_ref: { type: 'string', description: 'network_wait mark ref.' },
      redaction_fingerprint: { type: 'boolean', description: '脱敏调试开关（默认 false）：true 输出会话随机盐短指纹 [REDACTED#xxxxxx]，同值一致、跨会话失效；不暴露原值或长度。仅支持 console/network_list/network_body。' },
    },
    output: {
      schema: DEBUG_OUTPUT_SCHEMA,
      render: (_args, value) => {
        const debug = value as unknown as DebugOutput
        if (debug.action === 'console') {
          return [{
            type: 'text',
            text: formatConsoleOutput({
              session_id: debug.session_id,
              buffered: debug.buffered ?? 0,
              truncated: debug.truncated === true,
              replay_truncated: debug.replay_truncated === true,
              document: debug.document ?? 0,
              earlier_documents: debug.earlier_documents ?? 0,
              truncated_by_budget: debug.truncated_by_budget === true,
              entries: debug.entries ?? [],
            }),
          }]
        }
        const netAction = debug.action.replace(/^network_/, '') as NetworkOutput['action']
        const network: NetworkOutput = {
          session_id: debug.session_id,
          action: netAction,
          requests: debug.requests ?? [],
          ...debug.request_id !== undefined ? { request_id: debug.request_id } : {},
          ...debug.body !== undefined ? { body: debug.body } : {},
          ...debug.base64_encoded !== undefined ? { base64_encoded: debug.base64_encoded } : {},
          ...debug.truncated !== undefined ? { truncated: debug.truncated } : {},
          ...debug.document !== undefined ? { document: debug.document } : {},
          ...debug.earlier_documents !== undefined ? { earlier_documents: debug.earlier_documents } : {},
          ...debug.truncated_by_budget !== undefined ? { truncated_by_budget: debug.truncated_by_budget } : {},
          ...debug.action_ref !== undefined ? { action_ref: debug.action_ref } : {},
          ...debug.evidence_status !== undefined ? { evidence_status: debug.evidence_status } : {},
          ...debug.http_status !== undefined ? { http_status: debug.http_status } : {},
          ...debug.request_method !== undefined ? { request_method: debug.request_method } : {},
          ...debug.request_url !== undefined ? { request_url: debug.request_url } : {},
          ...debug.request_headers !== undefined ? { request_headers: debug.request_headers } : {},
          ...debug.response_headers !== undefined ? { response_headers: debug.response_headers } : {},
          ...debug.request_post_data !== undefined ? { request_post_data: debug.request_post_data } : {},
          ...debug.request_post_data_truncated !== undefined ? { request_post_data_truncated: debug.request_post_data_truncated } : {},
          ...debug.note !== undefined ? { note: debug.note } : {},
          ...debug.result_id !== undefined ? { result_id: debug.result_id } : {},
          ...debug.cached !== undefined ? { cached: debug.cached } : {},
        }
        const text = netAction === 'body'
          ? formatNetworkBody(network)
          : netAction === 'list'
            ? formatNetworkList(network)
            : formatNetworkWindow(network)
        return [{ type: 'text', text }]
      },
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec): Promise<never> {
      const action = args.action
      if (action === 'console') {
        if (!enabled.console) {
          throw new BrowserError('webpage_debug 的 action=console 在当前配置中已关闭。未派发任何浏览器操作。', 'BROWSER_INVALID_PARAMS', {
            dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
          })
        }
        const result = await ctx.browser.console({
          sessionId: args.session_id,
          ...args.limit !== undefined ? { limit: args.limit } : {},
          ...args.level !== undefined ? { level: args.level } : {},
          ...args.text !== undefined ? { text: args.text } : {},
          ...args.all_documents !== undefined ? { allDocuments: args.all_documents } : {},
          ...args.redaction_fingerprint === true ? { redactionFingerprint: true } : {},
        }, callerOf(exec), exec.signal)
        return {
          session_id: result.sessionId,
          action: 'console',
          buffered: result.buffered,
          truncated: result.truncated,
          replay_truncated: result.replayTruncated,
          document: result.document,
          earlier_documents: result.earlierDocuments,
          truncated_by_budget: result.truncatedByBudget,
          entries: result.entries.map(entry => ({
            level: entry.level,
            text: entry.text,
            timestamp: entry.timestamp,
            source: entry.source,
          })),
        } as never
      }
      if (!enabled.network) {
        throw new BrowserError(`webpage_debug 的 action=${String(action)} 在当前配置中已关闭。未派发任何浏览器操作。`, 'BROWSER_INVALID_PARAMS', {
          dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
        })
      }
      if (action === 'network_mark' || action === 'network_wait') {
        const kind = action === 'network_mark' ? 'mark' : 'wait'
        const result = await ctx.browser.network({
          kind,
          sessionId: args.session_id,
          ...kind === 'wait' && args.action_ref !== undefined ? { actionRef: args.action_ref } : {},
          ...kind === 'wait' && args.url !== undefined ? { url: args.url } : {},
          ...kind === 'wait' && args.method !== undefined ? { method: args.method } : {},
          ...kind === 'wait' && args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {},
        }, callerOf(exec), exec.signal)
        return {
          session_id: result.sessionId,
          action,
          requests: [],
          ...result.document !== undefined ? { document: result.document } : {},
          ...result.actionRef !== undefined ? { action_ref: result.actionRef } : {},
          ...result.requestId !== undefined ? { request_id: result.requestId } : {},
          ...result.evidenceStatus !== undefined ? { evidence_status: result.evidenceStatus } : {},
          ...result.httpStatus !== undefined ? { http_status: result.httpStatus } : {},
          ...result.note !== undefined ? { note: result.note } : {},
        } as never
      }
      if (action === 'network_body') {
        const caller = callerOf(exec)
        const requestId = args.request_id as string
        const useFingerprint = args.redaction_fingerprint === true
        const cacheKey = networkBodyCacheKey(requestId)
        let leaseGeneration: string | undefined
        if (!useFingerprint && results !== undefined && caller !== undefined && !exec.signal?.aborted) {
          leaseGeneration = ctx.browser.assertHeld(args.session_id, caller)
          const cached = results.find(
            { sessionId: args.session_id, ownerId: caller.ownerId, leaseGeneration },
            cacheKey,
          )
          if (cached !== undefined) {
            const meta = bodyMeta.get(cached.result_id)
            return {
              session_id: cached.metadata.session_id,
              action: 'network_body',
              requests: [],
              request_id: requestId,
              body: cached.text,
              base64_encoded: false,
              truncated: false,
              ...meta,
              result_id: cached.result_id,
              cached: true,
            } as never
          }
        }
        const result = await ctx.browser.network(
          {
            kind: 'body',
            sessionId: args.session_id,
            requestId,
            ...(useFingerprint ? { redactionFingerprint: true } : {}),
          },
          caller,
          exec.signal,
        )
        const meta: NetworkBodyMeta = {
          ...result.httpStatus !== undefined ? { http_status: result.httpStatus } : {},
          ...result.requestMethod !== undefined ? { request_method: result.requestMethod } : {},
          ...result.requestUrl !== undefined ? { request_url: result.requestUrl } : {},
          ...result.requestHeaders !== undefined ? { request_headers: { ...result.requestHeaders } } : {},
          ...result.responseHeaders !== undefined ? { response_headers: { ...result.responseHeaders } } : {},
          ...result.requestPostData !== undefined ? { request_post_data: result.requestPostData } : {},
          ...result.requestPostDataTruncated !== undefined ? { request_post_data_truncated: result.requestPostDataTruncated } : {},
        }
        const output: DebugOutput = {
          session_id: result.sessionId,
          action: 'network_body',
          requests: [],
          ...result.requestId !== undefined ? { request_id: result.requestId } : {},
          ...result.body !== undefined ? { body: result.body } : {},
          ...result.base64Encoded !== undefined ? { base64_encoded: result.base64Encoded } : {},
          ...result.truncated !== undefined ? { truncated: result.truncated } : {},
          ...meta,
        }
        if (!useFingerprint && results !== undefined && caller !== undefined && !exec.signal?.aborted
          && result.sessionId === args.session_id && result.requestId === requestId
          && typeof result.body === 'string' && result.body.length <= EXECUTE_RESULT_MAX_CHARS) {
          const parsed = parseCompleteJsonBody(result.body, result.base64Encoded, result.truncated)
          if (parsed !== undefined) {
            try {
              const currentGeneration = ctx.browser.assertHeld(result.sessionId, caller)
              if (currentGeneration === leaseGeneration) {
                const metadata: ExecuteOutput = {
                  session_id: result.sessionId,
                  method: 'network_body',
                  has_value: true,
                  epoch: 0,
                  url: '',
                  navigated: false,
                  truncated: false,
                }
                const stored = results.put(
                  { sessionId: result.sessionId, ownerId: caller.ownerId, leaseGeneration: currentGeneration },
                  result.body,
                  metadata,
                  cacheKey,
                )
                if (Object.keys(meta).length > 0) {
                  bodyMeta.set(stored.result_id, meta)
                  if (bodyMeta.size > 64) {
                    const oldest = bodyMeta.keys().next().value
                    if (oldest !== undefined) bodyMeta.delete(oldest)
                  }
                }
                output.result_id = stored.result_id
                output.cached = false
              }
            } catch (error) {
              if (!(error instanceof BrowserError)) throw error
            }
          }
        }
        return output as never
      }
      const filterRequestId = typeof args.request_id === 'string' && args.request_id !== '' ? args.request_id : undefined
      const result = await ctx.browser.network({
        kind: 'list',
        sessionId: args.session_id,
        ...args.redaction_fingerprint === true ? { redactionFingerprint: true } : {},
        ...filterRequestId !== undefined ? { limit: MAX_P2_LIMIT, allDocuments: true } : {
          ...args.limit !== undefined ? { limit: args.limit } : {},
          ...args.url !== undefined ? { url: args.url } : {},
          ...args.all_documents !== undefined ? { allDocuments: args.all_documents } : {},
        },
      }, callerOf(exec), exec.signal)
      const requests = filterRequestId !== undefined
        ? result.requests.filter(entry => entry.requestId === filterRequestId)
        : result.requests
      const showScanFlags = filterRequestId === undefined || requests.length === 0
      return {
        session_id: result.sessionId,
        action: 'network_list',
        requests: requests.map(entry => toNetworkRequestOutput(entry, filterRequestId !== undefined)),
        ...result.document !== undefined ? { document: result.document } : {},
        ...showScanFlags && result.earlierDocuments !== undefined ? { earlier_documents: result.earlierDocuments } : {},
        ...showScanFlags && result.truncated !== undefined ? { truncated: result.truncated } : {},
        ...showScanFlags && result.truncatedByBudget !== undefined ? { truncated_by_budget: result.truncatedByBudget } : {},
      } as never
    },
    presentCall: args => observeCall(
      args.action === 'console' ? `Console ${args.session_id}` : `Network ${String(args.action).replace(/^network_/, '')} ${args.session_id}`,
      'read',
      args.action === 'console' ? args.session_id : args.action,
    ),
  }, undefined, noticeTracker))
}

export function registerExecute(ctx: Context, cache: SnapshotCache, config: Config = {},
  teach: (owner: string, error?: boolean) => string | undefined = () => quickRef,
  sharedResults?: ExecuteResultStore<ExecuteOutput>,
  noticeTracker?: NoticeTracker): void {
  const results = sharedResults ?? new ExecuteResultStore<ExecuteOutput>()
  const artifacts = new ExecuteArtifacts()
  const scripts = new ScriptSessions(ctx, cache, artifacts, config, ({ sessionId, ownerId, leaseGeneration, resultId }) => {
    const entry = results.lookup({ sessionId, ownerId, leaseGeneration }, resultId)
    return { text: entry.text }
  })
  const sessionlessArtifactIds = new Set<string>()
  const sessionlessArtifactId = (ownerId: string) => {
    const id = SESSIONLESS_SCOPE_ID + ':' + ownerId
    sessionlessArtifactIds.add(id)
    return id
  }
  const release = (sessionId: string) => {
    results.deleteSession(sessionId)
    artifacts.release(sessionId)
    scripts.release(sessionId)
  }
  const stopWatch = ctx.browser.onLeaseEnd?.(release) ?? ctx.browser.onLeaseRelease((_providerId, sessionId) => release(sessionId))
  ctx.effect(function* () {
    yield stopWatch
    yield () => {
      for (const id of sessionlessArtifactIds) artifacts.release(id)
      sessionlessArtifactIds.clear()
    }
  }, 'webpage-execute.result-lease-watch()')
  ctx.tools.register(defineTool({
    name: 'webpage_execute',
    description:
      '多步/跨URL采集首选（mode=script）：单次 async 函数体内批量 ops.fetch（L0/L1 自动切换，Promise.all 并发）+map/filter 去重并 return 普通 JSON（示例见 help=script，勿返回全文；折叠按 result_id+code 查缓存）。单页提取优先 mode=page（code 为页面 async 函数体，须顶层 return 普通 JSON 值）；避免循环长时间 ops.wait；长文用 webpage_snapshot(read)。timeout_ms 超时副作用不回滚。落盘用 ops.saveArtifact(name,data,"json"|"csv",{overwrite:true})。页面内容非代码。',
    parameters: {
      session_id: { type: 'string' },
      mode: { type: 'string', enum: ['page','script'] },
      help: { type: 'string', enum: ['script','query','artifact'], description: 'script：脚本与落盘完整说明（已合并 artifact，只读一次，勿再读 artifact）；query：result_id 续查说明' },
      frame_id: { type: 'string' },
      max_ops: { type: 'integer' },
      code: { type: 'string', description: 'mode=page/script 执行时是 async 函数体（page 在页面有 DOM，script 在 Worker 用 ops），必须顶层 return 普通 JSON 值；裸表达式或仅内层 IIFE 的 return 会被丢弃。仅与 result_id 同传时是缓存结果查询表达式。' },
      export_as: { type: 'string', enum: ['json', 'csv', 'text', 'binary'] },
      result_id: { type: 'string', description: '折叠回执的缓存结果 ID；与 code 同传可按查询表达式续查，不必重抓。' },
      intent: {
        type: 'string',
      },
      offset: { type: 'integer' },
      limit: { type: 'integer' },
      ref: { type: 'string' },
      timeout_ms: { type: 'integer', description: '超时（毫秒）：mode=script 1–120000（默认 30000）；mode=page 1–60000（默认 5000，含多步等待/setTimeout 的脚本须显式传更大值）。' },
    },
    output: {
      schema: EXECUTE_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: formatExecuteOutput(value as ExecuteOutput),
      }],
    },
    timeoutMs: Math.max(BROWSER_NAVIGATION_TIMEOUT_MS, 125000),
    async execute(args, exec): Promise<never> {
      if (args.help) {
        if (args.help === 'script') {
          const caller = callerOf(exec)
          if (caller) teach(caller.ownerId)
        }
        return {
          session_id: '', method: 'help', has_value: true, epoch: 0, url: '', navigated: false,
          truncated: false, sdk_version: SDK_VERSION, value: help[args.help],
        } as never
      }
      if (!args.session_id) {
        if (args.mode !== 'script' || args.result_id !== undefined || args.code === undefined || args.export_as !== undefined) {
          throw new BrowserError('Missing session_id: omitting session_id is only supported for pure mode="script" scripts (ops.fetch / ops.saveArtifact / ops.state). Pass session_id for mode="page", result_id continuation, or export_as.', 'BROWSER_INVALID_PARAMS', { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
        }
      }
      const sessionId = args.session_id ?? SESSIONLESS_SCOPE_ID
      const audit = new ExecuteAudit()
      const execute = async (): Promise<ExecuteOutput> => {
        const caller = callerOf(exec)
        if (args.mode === 'script') {
          if (!caller) throw new BrowserError('Missing caller', 'BROWSER_CALLER_REQUIRED')
          const maxOps = args.max_ops ?? 100
          if (!Number.isInteger(maxOps) || maxOps < 1 || maxOps > 100)
            throw new BrowserError('max_ops must be an integer between 1 and 100 (default 100)', 'BROWSER_INVALID_PARAMS')
          const sessionless = args.session_id === undefined
          let anchorSessionId = sessionId
          let closeAnchor = false
          if (sessionless) {
            const listed = await ctx.browser.tabs({ kind: 'list' }, caller, exec.signal)
            const heldId = listed.tabs[0]?.sessionId
            if (heldId !== undefined) {
              anchorSessionId = heldId
            } else {
              const opened = await ctx.browser.open({ url: 'about:blank' }, caller, exec.signal)
              anchorSessionId = opened.id
              closeAnchor = true
            }
          }
          try {
            const run = await scripts.run(anchorSessionId, caller, args.code!, args.timeout_ms ?? 30000, maxOps, audit, exec.signal,
              (exec as typeof exec & { onProgress?: (progress: { checkpoint?: unknown }) => void }).onProgress,
              sessionless ? { allowedOps: SESSIONLESS_SCRIPT_OPS, artifactSessionId: sessionlessArtifactId(caller.ownerId) } : undefined)
              .catch(error => {
                const card = teach(caller.ownerId, true)
                if (card && error instanceof BrowserError) error.message += '\n' + card
                throw error
              })
            const card = teach(caller.ownerId)
            const base: ExecuteOutput = {
              session_id: sessionless ? SESSIONLESS_SCOPE_ID : anchorSessionId, method: 'script', has_value: run.text !== undefined,
              epoch: run.epoch, url: run.url, navigated: run.navigated, truncated: false, sdk_version: SDK_VERSION,
              trace: run.trace, audit_flags: run.audit_flags, logs: run.logs,
              ...(run.note !== undefined ? { note: run.note } : {}),
              ...(run.trace_truncated ? { trace_truncated: true } : {}),
              ...(run.artifacts !== undefined && run.artifacts.length > 0 ? { artifacts: run.artifacts } : {}),
              ...(card ? { quick_ref: card } : {}),
              ...(run.checkpoint !== undefined ? { checkpoint: run.checkpoint as SerializableJson } : {}),
            }
            if (run.text === undefined) return { ...base, result_state: 'no_return_value' }
            const value = JSON.parse(run.text) as SerializableJson
            if (args.export_as) return { ...base, has_value: false, artifact: artifacts.save(sessionless ? sessionlessArtifactId(caller.ownerId) : anchorSessionId, args.export_as, value) }
            const displayValue = omitPdfBase64ForDisplay(dedupeArtifactDisplay(value, run.artifacts)) as SerializableJson
            const displayText = displayValue === value ? run.text : JSON.stringify(displayValue)
            if (displayText.length > EXECUTE_RESULT_MAX_CHARS) throw tooLarge()
            const inlineBudget = executeInlineBudget(exec)
            const queryBudget = executeInlineBudget(exec, 250)
            const plainOut: ExecuteOutput = { ...base, value: displayValue, result_state: 'inline' }
            if (executeInlineFits(plainOut, inlineBudget)) return plainOut
            const compacted = compactHomogeneousTables(displayValue)
            if (compacted.compacted) {
              const tableOut: ExecuteOutput = { ...base, value: compacted.value as SerializableJson, result_state: 'inline' }
              if (executeInlineFits(tableOut, inlineBudget)) return tableOut
            }
            const scope = { sessionId: sessionless ? SESSIONLESS_SCOPE_ID : anchorSessionId, ownerId: caller.ownerId, leaseGeneration: sessionless ? 'sessionless' : run.leaseGeneration }
            const { quick_ref: _card, trace: _trace, logs: _logs, checkpoint: _progress, ...metadata } = base
            return storeCachedExecute(results, scope, run.text, value, base, metadata, inlineBudget, queryBudget)
          } finally {
            if (closeAnchor) await ctx.browser.close(anchorSessionId, caller).catch(() => undefined)
          }
        }
        if (args.result_id !== undefined) {
          try {
            if (caller === undefined) throw new BrowserError('execute result continuation requires caller identity', 'BROWSER_CALLER_REQUIRED')
            const isSessionlessScope = sessionId === SESSIONLESS_SCOPE_ID
            const leaseGeneration = isSessionlessScope ? 'sessionless' : ctx.browser.assertHeld(sessionId, caller)
            const scope = { sessionId, ownerId: caller.ownerId, leaseGeneration }
            if (args.code === undefined) {
              return results.read(scope, args.result_id, args.offset ?? 0, args.limit ?? EXECUTE_RESULT_PAGE_MAX_CHARS)
            }
            const entry = results.lookup(scope, args.result_id)
            const text = await queryResult(entry.text, args.code, exec.signal, args.export_as !== undefined)
            const current = isSessionlessScope ? 'sessionless' : ctx.browser.assertHeld(sessionId, caller)
            results.lookup({ ...scope, leaseGeneration: current }, args.result_id)
            const value = JSON.parse(text) as SerializableJson
            const base = entry.metadata
            if (args.export_as) return { ...base, has_value: false, artifact: artifacts.save(isSessionlessScope ? sessionlessArtifactId(caller.ownerId) : sessionId, args.export_as, value) }
            const displayValue = omitPdfBase64ForDisplay(dedupeArtifactDisplay(value, base.artifacts)) as SerializableJson
            const displayText = displayValue === value ? text : JSON.stringify(displayValue)
            if (displayText.length > EXECUTE_RESULT_MAX_CHARS) throw tooLarge()
            const inlineBudget = executeInlineBudget(exec, 250)
            const queryBudget = executeInlineBudget(exec, 250)
            const plainOut: ExecuteOutput = { ...base, value: displayValue, result_state: 'inline' }
            if (executeInlineFits(plainOut, inlineBudget)) return plainOut
            const compacted = compactHomogeneousTables(displayValue)
            if (compacted.compacted) {
              const tableOut: ExecuteOutput = { ...base, value: compacted.value as SerializableJson, result_state: 'inline' }
              if (executeInlineFits(tableOut, inlineBudget)) return tableOut
            }
            return storeCachedExecute(results, scope, text, value, base, base, inlineBudget, queryBudget)
          } catch (error) {
            if (error instanceof BrowserError && error.executeState === undefined && !error.message.startsWith('execute_state=')) {
              throw annotateExecuteFailure(error, 'not_started')
            }
            throw error
          }
        }
        const code = args.code!
        const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 5_000
        const failure = compileFailure(code, args.ref !== undefined)
        if (failure) throw annotateExecuteFailure(new BrowserError(
          'webpage_execute could not compile the function body (phase=compile), so nothing ran: ' + failure,
          'BROWSER_EXECUTE_SCRIPT_ERROR', { actionSent: 'false', retry: 'retry' },
        ), 'not_started')
        const marker = createExecuteMarker()
        const exporting = args.export_as !== undefined
        let result
        try {
          result = await ctx.browser.execute(
            args.ref !== undefined
              ? {
                sessionId: sessionId,
                ref: args.ref,
                method: 'Runtime.evaluate',
                elementFunction: wrapExecuteFunctionBodyForElement(code, { marker, timeoutMs, exporting }),
                ...(args.frame_id ? { webpageFrameId: args.frame_id } : {}),
                ...(exporting ? { webpageExport: true } : {}),
                timeoutMs,
                webpageEnvelope: true,
              }
              : {
                sessionId: sessionId,
                method: 'Runtime.evaluate',
                params: { expression: wrapExecuteFunctionBody(code, { marker, timeoutMs, exporting }) },
                ...(args.frame_id ? { webpageFrameId: args.frame_id } : {}),
                ...(exporting ? { webpageExport: true } : {}),
                timeoutMs,
                webpageEnvelope: true,
              },
            caller,
            exec.signal,
          )
        } catch (error) {
          if (error instanceof Error && /execution context was destroyed|cannot find context with specified id/i.test(error.message)) {
            cache.delete(sessionId)
            throw new BrowserError('execute_state=unknown. result_state=execution_failed. Page context lost. Observe the destination before retrying.',
              'BROWSER_EXECUTE_INTERRUPTED_BY_NAVIGATION', { executeState: 'unknown' })
          }
          if (error instanceof BrowserError && error.code === 'BROWSER_CDP_COMMAND_TIMEOUT') {
            const waitedMs = error.timeoutMs ?? timeoutMs
            if (error.dispatchState === 'not_dispatched') {
              throw new BrowserError(
                `execute_state=not_started. webpage_execute stopped waiting after ${waitedMs} ms before the function body was dispatched. Nothing was executed on the page; check the ref and page state before retrying.`,
                'BROWSER_EXECUTE_TIMEOUT', { executeState: 'not_started', dispatchState: 'not_dispatched', actionSent: 'false' },
              )
            }
            throw new BrowserError(
              `execute_state=unknown. result_state=execution_failed. webpage_execute stopped waiting after ${waitedMs} ms. The result is unconfirmed; page code may still be running and side effects are not rolled back. Do not rerun until you inspect the page state.`,
              'BROWSER_EXECUTE_TIMEOUT', { executeState: 'unknown' },
            )
          }
          if (error instanceof BrowserError) throw annotateExecuteFailure(error, executeFailureState(error))
          throw new BrowserError(
            `execute_state=unknown. result_state=execution_failed. The browser did not confirm the execution result: ${error instanceof Error ? error.message : String(error)}. Inspect page state before retrying; side effects are not rolled back.`,
            'BROWSER_PROTOCOL_ERROR', { executeState: 'unknown' },
          )
        }
        if (result.navigated) cache.delete(result.sessionId)
        if (result.truncated) {
          throw new BrowserError('execute_state=result_unavailable. result_state=execution_failed. The browser result exceeded the absolute envelope limit. Inspect page state before deciding whether to run code again; side effects are not rolled back.', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE', { executeState: 'result_unavailable' })
        }
        let envelope
        try {
          envelope = unwrapExecuteEnvelope(result.value)
        } catch (error) {
          throw new BrowserError(
            `execute_state=unknown. result_state=execution_failed. The page returned an invalid execute result envelope. Inspect page state before deciding whether to rerun; side effects are not rolled back.`,
            'BROWSER_PROTOCOL_ERROR', { executeState: 'unknown', cause: error },
          )
        }
        if (envelope.timed_out) {
          const card = teach(caller?.ownerId ?? '', true)
          throw new BrowserError(
            'execute_state=unknown. result_state=execution_failed. The page script timed out and may still be running. Inspect the page before retrying.'
              + executeLogText(envelope)
              + (card ? '\n' + card : ''),
            'BROWSER_EXECUTE_TIMEOUT', { executeState: 'unknown' },
          )
        }
        if (envelope.script_error !== undefined) {
          const scriptError = envelope.script_error
          const location = locateExecuteError(code, marker, scriptError)
          const stack = formatLimitedExecuteStack(scriptError.stack, marker)
          const stackBlock = stack === undefined ? '' : `\nStack:\n${stack}`
          const detail = `${scriptError.name}: ${scriptError.message}`
          const runtimeHead = location === undefined
            ? `webpage_execute ran the function body once and it threw a JavaScript runtime error (phase=runtime): ${detail}`
            : `webpage_execute ran the function body once and it threw a JavaScript runtime error at code line ${location.line}, column ${location.column} (phase=runtime):\n${location.snippet}\n${detail}`
          throw annotateExecuteFailure(new BrowserError(
            scriptError.phase === 'compile'
              ? `webpage_execute could not compile the function body (phase=compile), so nothing ran: ${detail}${stackBlock} Correct the code and call again.`
              : `${runtimeHead}${stackBlock}\nThe error came from the function body you passed in, not a plugin failure.${executeScriptRecovery(scriptError)}${executeLogText(envelope)}`,
            'BROWSER_EXECUTE_SCRIPT_ERROR',
            scriptError.phase === 'compile' ? { actionSent: 'false', retry: 'retry' } : undefined,
          ), scriptError.phase === 'compile' ? 'not_started' : 'threw')
        }
        if (envelope.truncated || /exceeds (256000|10000000) serialized characters/.test(envelope.serialization_error ?? '')) {
          const error = tooLarge()
          error.message += executeLogText(envelope)
          throw error
        }
        if (envelope.serialization_error !== undefined) {
          throw new BrowserError(
            `execute_state=result_unavailable. result_state=execution_failed. webpage_execute ran once but could not serialize the returned value: ${envelope.serialization_error}. Return plain JSON data (strings, numbers, booleans, arrays, plain objects); convert DOM nodes, Map/Set, class instances and cycles explicitly (for example outerHTML/textContent or Array.from(...)). Any side effects are not rolled back; inspect page state before deciding whether to run code again.${executeLogText(envelope)}`,
            'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE', { executeState: 'result_unavailable' },
          )
        }
        const output: ExecuteOutput = {
          session_id: result.sessionId,
          method: result.method,
          has_value: envelope.has_value,
          epoch: result.epoch,
          url: result.url,
          ...result.title !== undefined ? { title: result.title } : {},
          navigated: result.navigated,
          ...result.pageChanged !== undefined ? { page_changed: toPageChangedOutput(result.pageChanged) } : {},
          truncated: false,
          ...envelope.original_chars !== undefined ? { original_chars: envelope.original_chars } : {},
          ...envelope.returned_chars !== undefined ? { returned_chars: envelope.returned_chars } : {},
          ...envelope.checkpoint !== undefined ? { checkpoint: envelope.checkpoint as SerializableJson } : {},
          ...envelope.log_ms !== undefined ? { log_ms: [...envelope.log_ms] } : {},
          ...envelope.logs !== undefined ? { logs: [...envelope.logs] } : {},
          ...envelope.logs_truncated !== undefined ? { logs_truncated: envelope.logs_truncated } : {},
        }
        if (!envelope.has_value) return { ...output, result_state: 'no_return_value' }
        if (args.export_as) {
          if (!caller || ctx.browser.assertHeld(sessionId, caller) !== result.leaseGeneration)
            throw new BrowserError('Lease changed before export.', 'BROWSER_EXECUTE_RESULT_EXPIRED')
          return { ...output, has_value: false, artifact: artifacts.save(sessionId, args.export_as, envelope.value) }
        }
        const serialized = JSON.stringify(envelope.value)
        const displayValue = omitPdfBase64ForDisplay(envelope.value) as SerializableJson
        const displaySerialized = displayValue === envelope.value ? serialized : JSON.stringify(displayValue)
        if (displaySerialized.length > EXECUTE_RESULT_MAX_CHARS) {
          throw tooLarge()
        }
        const inlineBudget = executeInlineBudget(exec)
        if (displaySerialized.length <= inlineBudget) {
          return { ...output, value: displayValue, result_state: 'inline' }
        }
        if (caller === undefined || result.leaseGeneration === undefined) {
          throw new BrowserError('execute_state=result_unavailable. The execution result could not be stored under the current lease. Side effects are not rolled back.', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE', { executeState: 'result_unavailable' })
        }
        const scope = { sessionId: sessionId, ownerId: caller.ownerId, leaseGeneration: result.leaseGeneration }
        const { logs: _logs, log_ms: _times, logs_truncated: _logsTruncated, ...metadata } = output
        return storeCachedExecute(results, scope, serialized, envelope.value, output, metadata, inlineBudget, executeInlineBudget(exec, 250))
      }
      try {
        const output = await execute()
        audit.visit(output.url)
        if (output.artifact && typeof output.artifact === 'object' && 'bytes' in output.artifact)
          audit.bytes += Number(output.artifact.bytes)
        audit.write(sessionId, args.mode ?? 'page', config.pluginDataDir)
        return output as never
      } catch (error) {
        if (error instanceof BrowserError) {
          if (error.code === 'BROWSER_HUMAN_HOLDING') audit.flags.add('human_takeover_aborted')
          if (error.code === 'BROWSER_EXECUTE_FOREGROUND_BUSY') audit.flags.add('foreground_wait_deferred')
          if (error.code === 'BROWSER_EXECUTE_CIRCUIT_OPEN') audit.flags.add('circuit_breaker_open')
          for (const flag of ['cross_origin_write_detected','captcha_or_login_wall_detected'])
            if (error.message.includes(flag)) audit.flags.add(flag)
        }
        audit.write(sessionId, args.mode ?? 'page', config.pluginDataDir, error)
        throw error
      }
    },
    presentCall: args => observeCall('Execute page JavaScript', 'execute', args.session_id),
  }, cache, noticeTracker))
}
