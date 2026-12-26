import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  SESSION_OUTPUT_SCHEMA,
  compactNetworkUrl,
  formatSessionOutput,
  formatNavigationStatus,
  type NoticeTracker,
  toSessionOutput,
  SESSION_ID_PARAMETER,
} from '../common-output.ts'
import {
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_OBSERVE_TIMEOUT_MS,
} from '../config.ts'
import { BrowserError } from '../../browser/index.ts'
import { redactUrl } from '../../browser/annotations-core.cjs'
import type { BrowserConsoleEntry, BrowserConsoleResult, BrowserNetworkEntry, BrowserNetworkResult } from '../../browser/types.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import { observeDesktopSequentialNav } from '../batch-nav-guard.ts'
import { type SnapshotCache, DEFAULT_SNAPSHOT_READ_CHARS, MAX_SNAPSHOT_READ_CHARS, type FindMatch, normalizeFindLimit, normalizeWhitespace, searchOutline } from '../snapshot-cache.ts'
import { parseSnapshotFetchBody } from '../../browser/fetch-parse.ts'
import { MAX_SNAPSHOT_LINES, DEFAULT_SNAPSHOT_LIMITS } from '../../browser-cdp/snapshot.ts'
import { MAX_CONTENT_MAX_CHARS } from '../../browser-cdp/page-content.ts'
import {
  formatSnapshotOutput,
  SNAPSHOT_BRIEF_SCHEMA,
  DEFAULT_PREVIEW_OUTLINE_CHARS,
  DEFAULT_PREVIEW_OUTLINE_LINES,
  SNAPSHOT_OUTPUT_SCHEMA,
  previewSnapshotOutput,
  rememberBrowserSnapshot,
  rememberContentSnapshot,
  toSnapshotOutput,
} from '../snapshot-output.ts'
export { formatSnapshotOutput, SNAPSHOT_BRIEF_SCHEMA, SNAPSHOT_OUTPUT_SCHEMA, toSnapshotOutput, rememberBrowserSnapshot, type SnapshotOutput } from '../snapshot-output.ts'

const NAVIGATE_OBSERVE_STABLE_TIMEOUT_MS = 5_000
export const NAVIGATE_PREVIEW_OUTLINE_LINES = DEFAULT_PREVIEW_OUTLINE_LINES
export const NAVIGATE_PREVIEW_OUTLINE_CHARS = DEFAULT_PREVIEW_OUTLINE_CHARS
export const NAVIGATE_PREVIEW_CONTENT_CHARS = 3_200
export const NAVIGATE_PREVIEW_MAX_CHARS = 8_000
export const NAVIGATE_CONTENT_LINK_SAMPLE = 8
const NAVIGATION_NETWORK_LIMIT = 20
const ACTION_NETWORK_LIMIT = 50
const MAX_NETWORK_SUMMARY_ITEMS = 5
const ERROR_CONSOLE_LIMIT = 20
const MAX_ERROR_SUMMARY_ITEMS = 5
const MAX_PAGE_ERROR_CHARS = 300

export interface NetworkRequestSummary {
  request_id: string
  method?: string
  url: string
  status?: number
  mime_type?: string
}

export interface PageErrorSummary {
  source: string
  text: string
}

export interface FailedRequestSummary {
  request_id: string
  method?: string
  status?: number
  error_text?: string
  url: string
}

export const NETWORK_REQUESTS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      request_id: { type: 'string', required: true },
      method: { type: 'string' },
      url: { type: 'string', required: true },
      status: { type: 'integer' },
      mime_type: { type: 'string' },
    },
  },
} as const

export const PAGE_ERRORS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      source: { type: 'string', required: true },
      text: { type: 'string', required: true },
    },
  },
} as const

export const FAILED_REQUESTS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      request_id: { type: 'string', required: true },
      method: { type: 'string' },
      status: { type: 'integer' },
      error_text: { type: 'string' },
      url: { type: 'string', required: true },
    },
  },
} as const

export interface NetworkBaseline {
  readonly sessionId: string
  readonly requestIds: ReadonlySet<string>
  readonly document?: number
  readonly truncated?: boolean
  readonly truncatedByBudget?: boolean
}

export interface ConsoleBaseline {
  readonly sessionId: string
  readonly document?: number
  readonly maxSeq?: number
  readonly seenAnchors: ReadonlySet<string>
}

interface NavigateObservation {
  snapshot?: import('../snapshot-output.ts').SnapshotOutput
  network_requests?: NetworkRequestSummary[]
  page_errors?: PageErrorSummary[]
  failed_requests?: FailedRequestSummary[]
  observation_error?: { code: string; message: string }
  content_links?: readonly { href: string; text: string }[]
  content_links_total?: number
  content_total_chars?: number
  query_matches?: readonly FindMatch[]
  query_truncated?: boolean
  query_observation_id?: number
  stall_hint?: string
}

interface NavigateExecContext {
  readonly agent?: unknown
  readonly parent?: unknown
  readonly signal?: AbortSignal
}

const NAVIGATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ...SESSION_OUTPUT_SCHEMA.properties,
    snapshot: SNAPSHOT_BRIEF_SCHEMA,
    network_requests: { type: 'array', items: { type: 'object', additionalProperties: true } },
    page_errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
    failed_requests: { type: 'array', items: { type: 'object', additionalProperties: true } },
    stall_hint: { type: 'string' },
  },
} as const

function isApiNetworkEntry(entry: BrowserNetworkEntry): boolean {
  return entry.resourceType === 'XHR' || entry.resourceType === 'Fetch'
    || (entry.mimeType ?? '').toLowerCase().includes('json')
}

function isFailedNetworkEntry(entry: BrowserNetworkEntry): boolean {
  return (entry.status !== undefined && entry.status >= 400) || entry.errorText !== undefined
}

function clipPageErrorText(text: string): string {
  return text.length <= MAX_PAGE_ERROR_CHARS ? text : `${text.slice(0, MAX_PAGE_ERROR_CHARS - 1)}…`
}

function toNetworkRequestSummaries(entries: readonly BrowserNetworkEntry[]): NetworkRequestSummary[] | undefined {
  const api = entries.filter(isApiNetworkEntry)
  if (api.length === 0) return undefined
  return api.slice(0, MAX_NETWORK_SUMMARY_ITEMS).map(entry => ({
    request_id: entry.requestId,
    ...entry.method !== undefined ? { method: entry.method } : {},
    url: redactUrl(entry.url),
    ...entry.status !== undefined ? { status: entry.status } : {},
    ...entry.mimeType !== undefined ? { mime_type: entry.mimeType } : {},
  }))
}

function toFailedRequestSummaries(entries: readonly BrowserNetworkEntry[]): FailedRequestSummary[] | undefined {
  const failed = entries.filter(isFailedNetworkEntry)
  if (failed.length === 0) return undefined
  return failed.slice(0, MAX_ERROR_SUMMARY_ITEMS).map(entry => ({
    request_id: entry.requestId,
    ...entry.method !== undefined ? { method: entry.method } : {},
    ...entry.status !== undefined ? { status: entry.status } : {},
    ...entry.errorText !== undefined ? { error_text: entry.errorText } : {},
    url: redactUrl(entry.url),
  }))
}

function toPageErrorSummaries(entries: readonly BrowserConsoleEntry[]): PageErrorSummary[] | undefined {
  if (entries.length === 0) return undefined
  return entries.slice(0, MAX_ERROR_SUMMARY_ITEMS).map(entry => ({
    source: entry.source,
    text: clipPageErrorText(entry.text),
  }))
}

function anchorOfConsoleEntry(entry: BrowserConsoleEntry): string {
  return `${entry.source}\u0000${entry.level}\u0000${String(entry.timestamp)}\u0000${entry.text}`
}

export function formatNetworkRequests(
  requests: readonly NetworkRequestSummary[] | undefined,
  source: 'navigation' | 'action',
): string {
  if (requests === undefined || requests.length === 0) return ''
  const heading = source === 'navigation'
    ? 'Recent API requests after navigation (newest first; request_id works with webpage_debug action="network_body" for JSON/body):'
    : 'Recent API requests observed after action (newest first; timing correlation only, not proof of causation; request_id works with webpage_debug action="network_body" for JSON/body):'
  return `\n\n${heading}\n`
    + requests.map(r => `- request_id=${r.request_id}${r.method ? ' ' + r.method : ''}${r.status !== undefined ? ' ' + r.status : ''}${r.mime_type ? ' ' + r.mime_type : ''} ${compactNetworkUrl(r.url)}`).join('\n')
}

export function formatRuntimeErrors(
  pageErrors: readonly PageErrorSummary[] | undefined,
  failedRequests: readonly FailedRequestSummary[] | undefined,
): string {
  const hasErrors = pageErrors !== undefined && pageErrors.length > 0
  const hasFailed = failedRequests !== undefined && failedRequests.length > 0
  if (!hasErrors && !hasFailed) return ''
  const lines: string[] = ['\n\nRuntime errors detected:']
  if (hasErrors) {
    lines.push('page_errors:')
    for (const err of pageErrors) {
      lines.push(`- [${err.source}/error] ${err.text}`)
    }
  }
  if (hasFailed) {
    lines.push('failed_requests:')
    for (const req of failedRequests) {
      lines.push(`- request_id=${req.request_id}${req.method ? ' ' + req.method : ''}${req.status !== undefined ? ' ' + String(req.status) : ''}${req.error_text ? ' failed:' + req.error_text : ''} ${compactNetworkUrl(req.url)}`)
    }
    lines.push('(use webpage_debug(action="network_body", request_id=...) for redacted request/response details)')
  }
  return lines.join('\n')
}

export async function captureNetworkBaseline(
  ctx: Context,
  sessionId: string,
  exec: NavigateExecContext,
): Promise<NetworkBaseline | undefined> {
  try {
    const listed = await ctx.browser.network(
      { kind: 'list', sessionId, limit: ACTION_NETWORK_LIMIT },
      callerOf(exec),
      exec.signal,
    )
    if (listed.action !== 'list' || listed.sessionId !== sessionId) return undefined
    return {
      sessionId: listed.sessionId,
      requestIds: new Set(listed.requests.map(entry => entry.requestId)),
      ...listed.document !== undefined ? { document: listed.document } : {},
      ...listed.truncated !== undefined ? { truncated: listed.truncated } : {},
      ...listed.truncatedByBudget !== undefined ? { truncatedByBudget: listed.truncatedByBudget } : {},
    }
  } catch (error: unknown) {
    if (exec.signal?.aborted === true) throw error
    return undefined
  }
}

function extractFreshNetworkEntries(
  baseline: NetworkBaseline,
  after: BrowserNetworkResult,
): readonly BrowserNetworkEntry[] | undefined {
  if (after.action !== 'list' || after.sessionId !== baseline.sessionId) return undefined
  const bDoc = baseline.document
  const aDoc = after.document
  if ((bDoc === undefined) !== (aDoc === undefined)) return undefined
  if (bDoc !== undefined && aDoc !== undefined && aDoc < bDoc) return undefined

  const docAdvanced = bDoc !== undefined && aDoc !== undefined && aDoc > bDoc
  if (docAdvanced) {
    return after.requests.filter(entry => !baseline.requestIds.has(entry.requestId) && entry.partial !== true)
  }
  const baselineComplete = baseline.truncated === false && baseline.truncatedByBudget !== true
  const fresh: BrowserNetworkEntry[] = []
  let foundAnchor = false
  for (const entry of after.requests) {
    if (baseline.requestIds.has(entry.requestId)) {
      foundAnchor = true
      break
    }
    fresh.push(entry)
  }
  if (!foundAnchor && !baselineComplete) return undefined
  return fresh.filter(entry => entry.partial !== true)
}

export function diffActionNetwork(
  baseline: NetworkBaseline,
  after: BrowserNetworkResult,
): { network_requests?: NetworkRequestSummary[]; failed_requests?: FailedRequestSummary[] } {
  const fresh = extractFreshNetworkEntries(baseline, after)
  if (fresh === undefined) return {}
  const networkRequests = toNetworkRequestSummaries(fresh)
  const failedRequests = toFailedRequestSummaries(fresh)
  return {
    ...networkRequests !== undefined ? { network_requests: networkRequests } : {},
    ...failedRequests !== undefined ? { failed_requests: failedRequests } : {},
  }
}

export function diffNetworkRequests(
  baseline: NetworkBaseline,
  after: BrowserNetworkResult,
): NetworkRequestSummary[] | undefined {
  const fresh = extractFreshNetworkEntries(baseline, after)
  if (fresh === undefined) return undefined
  return toNetworkRequestSummaries(fresh)
}

export async function observeActionNetwork(
  ctx: Context,
  sessionId: string,
  exec: NavigateExecContext,
  baseline: NetworkBaseline,
): Promise<{ network_requests?: NetworkRequestSummary[]; failed_requests?: FailedRequestSummary[] }> {
  if (baseline.sessionId !== sessionId) return {}
  try {
    const listed = await ctx.browser.network(
      { kind: 'list', sessionId, limit: ACTION_NETWORK_LIMIT },
      callerOf(exec),
      exec.signal,
    )
    return diffActionNetwork(baseline, listed)
  } catch {
    return {}
  }
}

export async function captureConsoleBaseline(
  ctx: Context,
  sessionId: string,
  exec: NavigateExecContext,
): Promise<ConsoleBaseline | undefined> {
  if (typeof ctx.browser.console !== 'function') return undefined
  try {
    const res = await ctx.browser.console(
      { sessionId, limit: ERROR_CONSOLE_LIMIT, level: 'error' },
      callerOf(exec),
      exec.signal,
    )
    if (res.sessionId !== sessionId) return undefined
    let maxSeq: number | undefined
    if (res.entries.length > 0 && res.entries.every(e => typeof e.seq === 'number')) {
      maxSeq = Math.max(...res.entries.map(e => e.seq!))
    }
    return {
      sessionId: res.sessionId,
      ...res.document !== undefined ? { document: res.document } : {},
      ...maxSeq !== undefined ? { maxSeq } : {},
      seenAnchors: new Set(res.entries.map(anchorOfConsoleEntry)),
    }
  } catch (error: unknown) {
    if (exec.signal?.aborted === true) throw error
    return undefined
  }
}

export function diffPageErrors(
  baseline: ConsoleBaseline,
  after: BrowserConsoleResult,
): PageErrorSummary[] | undefined {
  if (after.sessionId !== baseline.sessionId) return undefined
  const bDoc = baseline.document
  const aDoc = after.document
  if ((bDoc === undefined) !== (aDoc === undefined)) return undefined
  if (bDoc !== undefined && aDoc !== undefined && aDoc < bDoc) return undefined
  const docAdvanced = bDoc !== undefined && aDoc !== undefined && aDoc > bDoc

  let fresh: readonly BrowserConsoleEntry[]
  if (baseline.maxSeq !== undefined && after.entries.every(e => typeof e.seq === 'number')) {
    fresh = after.entries.filter(e => e.seq! > baseline.maxSeq!)
  } else if (docAdvanced) {
    fresh = after.entries
  } else {
    const collected: BrowserConsoleEntry[] = []
    for (const entry of after.entries) {
      if (baseline.seenAnchors.has(anchorOfConsoleEntry(entry))) break
      collected.push(entry)
    }
    fresh = collected
  }
  return toPageErrorSummaries(fresh)
}

export async function observeActionPageErrors(
  ctx: Context,
  sessionId: string,
  exec: NavigateExecContext,
  baseline: ConsoleBaseline,
): Promise<PageErrorSummary[] | undefined> {
  if (baseline.sessionId !== sessionId || typeof ctx.browser.console !== 'function') return undefined
  try {
    const res = await ctx.browser.console(
      { sessionId, limit: ERROR_CONSOLE_LIMIT, level: 'error' },
      callerOf(exec),
      exec.signal,
    )
    return diffPageErrors(baseline, res)
  } catch {
    return undefined
  }
}

function formatNavigateOutput(value: Parameters<typeof formatSessionOutput>[0] & NavigateObservation): string {
  if (value.snapshot !== undefined) {
    const dialog = value.dialog_generation === undefined
      ? ''
      : `javascript_dialog generation=${value.dialog_generation} type=${value.dialog_type ?? 'unknown'}. Use webpage_debug(action="dialog"). The page message is not included here.`
    const status = formatNavigationStatus(value)
    const prelude = [dialog, status, value.quick_ref ?? ''].filter(part => part.length > 0).join('\n\n')
    const network = formatNetworkRequests(value.network_requests, 'navigation')
    const errors = formatRuntimeErrors(value.page_errors, value.failed_requests)
    const extras = formatNavigateExtraBlocks(value)
    return `${prelude.length > 0 ? `${prelude}\n\n` : ''}First-screen observation after navigation:\nUse visible facts and current refs here directly when sufficient. Read again only for missing evidence or changes, and verify writes.\n${formatSnapshotOutput(value.snapshot, true)}${extras.length > 0 ? `\n\n${extras}` : ''}${network}${errors}`
  }
  const base = formatSessionOutput(value)
  const extras = formatNavigateExtraBlocks(value)
  const baseWithExtras = extras.length > 0 ? `${base}\n\n${extras}` : base
  if (value.observation_error !== undefined) {
    return `${baseWithExtras}\n\nFirst-screen observation failed (${value.observation_error.code}): ${value.observation_error.message}`
  }
  return baseWithExtras
}

function formatNavigateExtraBlocks(value: NavigateObservation): string {
  const blocks: string[] = []
  if (value.content_links !== undefined) {
    const items = value.content_links
    const total = value.content_links_total ?? items.length
    const body = items.length === 0 ? '(no internal links found)' : items.map(link => `- ${link.href}`).join('\n')
    blocks.push(`Internal links (${items.length}${total > items.length ? ` of ${total}` : ''}):\n${body}`)
  }
  if (value.query_matches !== undefined) {
    const matches = value.query_matches
    const body = matches.length === 0 ? '(no cached line matched query)' : matches.map(m => `${m.ref ? `[ref=${m.ref}] ` : ''}${(m.excerpt ?? m.line).slice(0, 240)}`).join('\n')
    blocks.push(`Cached query matches (${matches.length}${value.query_truncated ? '+' : ''}, observation_id=${String(value.query_observation_id ?? '')}):\n${body}`)
  }
  if (typeof value.stall_hint === 'string' && value.stall_hint.length > 0) {
    blocks.push(value.stall_hint)
  }
  return blocks.join('\n\n')
}

function withObservedSession<T extends { session_id: string; url: string; title: string; epoch: number }>(
  base: T,
  observed: NavigateObservation,
): T & NavigateObservation {
  const snapshot = observed.snapshot
  return {
    ...base,
    ...snapshot === undefined ? {} : {
      session_id: snapshot.session_id,
      url: snapshot.url,
      title: snapshot.title,
      epoch: snapshot.epoch,
    },
    ...observed,
  }
}

/** 5–8 条站内去重绝对 URL，按路径首段前缀轮转采样（优先覆盖不同路由前缀，再在桶内补齐）。纯内存提取。 */
export function sampleContentLinks(
  links: readonly { href: string; text: string }[],
  pageUrl: string,
  maxCount = NAVIGATE_CONTENT_LINK_SAMPLE,
): { href: string; text: string }[] {
  let origin: string | undefined
  try { origin = new URL(pageUrl).origin } catch { origin = undefined }
  const internal = links.filter((link) => {
    try { return origin === undefined || new URL(link.href).origin === origin } catch { return false }
  })
  const pool = internal.length > 0 ? internal : links
  const seen = new Set<string>()
  const buckets = new Map<string, { href: string; text: string }[]>()
  for (const link of pool) {
    if (seen.has(link.href)) continue
    seen.add(link.href)
    let prefix = '/'
    try { prefix = '/' + (new URL(link.href).pathname.split('/')[1] ?? '') } catch { /* 保持根前缀 */ }
    const list = buckets.get(prefix) ?? []
    list.push(link)
    buckets.set(prefix, list)
  }
  const limit = Math.max(5, Math.min(maxCount, 8))
  const out: { href: string; text: string }[] = []
  const lists = [...buckets.values()]
  for (let round = 0; round < 8 && out.length < limit; round++) {
    for (const list of lists) {
      const item = list[round]
      if (item !== undefined) out.push(item)
      if (out.length >= limit) break
    }
    if (lists.every(list => list.length <= round + 1)) break
  }
  return out.slice(0, limit)
}

function fitNavigatePreview(
  base: Parameters<typeof formatSessionOutput>[0],
  snapshot: import('../snapshot-output.ts').SnapshotOutput,
  extras: Omit<NavigateObservation, 'snapshot'>,
  options: { readonly maxLines?: number; readonly totalBudget: number },
): import('../snapshot-output.ts').SnapshotOutput {
  const totalBudget = Math.max(0, Math.floor(options.totalBudget))
  const fullLength = formatNavigateOutput(withObservedSession(base, { ...extras, snapshot })).length
  if (fullLength <= totalBudget) return snapshot
  const previewOpts = (maxChars: number) => ({
    ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
    maxChars,
  })
  const emptyPreview = previewSnapshotOutput(snapshot, previewOpts(0))
  const overhead = formatNavigateOutput(withObservedSession(base, { ...extras, snapshot: emptyPreview })).length
  let bodyBudget = Math.max(0, totalBudget - overhead)
  let preview = previewSnapshotOutput(snapshot, previewOpts(bodyBudget))
  const actualLength = formatNavigateOutput(withObservedSession(base, { ...extras, snapshot: preview })).length
  if (actualLength > totalBudget && bodyBudget > 0) {
    // offset/controls_shown 位数变化可能带来数个字符偏差，再收紧一次确保整份回执落在预算内。
    bodyBudget = Math.max(0, bodyBudget - (actualLength - totalBudget))
    preview = previewSnapshotOutput(snapshot, previewOpts(bodyBudget))
  }
  return preview
}

async function observeFirstScreen(
  ctx: Context,
  cache: SnapshotCache,
  sessionId: string,
  exec: NavigateExecContext & { readonly maxInlineChars?: unknown },
  networkSummary: boolean,
  consoleSummary: boolean,
  base: Parameters<typeof formatSessionOutput>[0],
  observeView?: 'outline' | 'content',
  observeSection?: string,
): Promise<NavigateObservation> {
  try {
    const waited = await ctx.browser.mutate({
      kind: 'wait',
      sessionId,
      until: 'stable',
      timeoutMs: NAVIGATE_OBSERVE_STABLE_TIMEOUT_MS,
      ...(observeView === 'content' ? { observeView: 'content' } : {}),
      ...(observeSection !== undefined ? { observeSection } : {}),
    }, callerOf(exec), exec.signal)
    if (waited.snapshot === undefined || waited.snapshot.kind !== 'snapshot') {
      throw new BrowserError('webpage_navigate observe finished without a snapshot', 'BROWSER_PROTOCOL_ERROR')
    }
    const snapshot = observeView === 'content'
      ? rememberContentSnapshot(cache, waited.snapshot)
      : rememberBrowserSnapshot(cache, waited.snapshot)
    let networkRequests: NavigateObservation['network_requests']
    let failedRequests: NavigateObservation['failed_requests']
    if (networkSummary) {
      try {
        const listed = await ctx.browser.network({ kind: 'list', sessionId, limit: NAVIGATION_NETWORK_LIMIT }, callerOf(exec), exec.signal)
        networkRequests = toNetworkRequestSummaries(listed.requests)
        failedRequests = toFailedRequestSummaries(listed.requests)
      } catch (error: unknown) {
        if (exec.signal?.aborted === true) throw error
      }
    }
    let pageErrors: NavigateObservation['page_errors']
    if (consoleSummary && typeof ctx.browser.console === 'function') {
      try {
        const logged = await ctx.browser.console({ sessionId, limit: ERROR_CONSOLE_LIMIT, level: 'error' }, callerOf(exec), exec.signal)
        pageErrors = toPageErrorSummaries(logged.entries)
      } catch (error: unknown) {
        if (exec.signal?.aborted === true) throw error
      }
    }
    const extras: Omit<NavigateObservation, 'snapshot'> = {
      ...networkRequests !== undefined ? { network_requests: networkRequests } : {},
      ...pageErrors !== undefined ? { page_errors: pageErrors } : {},
      ...failedRequests !== undefined ? { failed_requests: failedRequests } : {},
    }
    if (observeView === 'content') {
      const allLinks = parseSnapshotFetchBody(snapshot.outline, snapshot.headings, snapshot.url).links
      const sample = sampleContentLinks(allLinks, snapshot.url, NAVIGATE_CONTENT_LINK_SAMPLE)
      extras.content_links = sample
      extras.content_links_total = allLinks.length
      extras.content_total_chars = snapshot.outline.length
    }
    const channelBudget = typeof exec.maxInlineChars === 'number' && Number.isFinite(exec.maxInlineChars) && exec.maxInlineChars >= 1_000
      ? Math.floor(exec.maxInlineChars) - 120
      : undefined
    const defaultBudget = observeView === 'content' ? NAVIGATE_PREVIEW_CONTENT_CHARS : NAVIGATE_PREVIEW_OUTLINE_CHARS
    const preview = fitNavigatePreview(base, snapshot, extras, {
      ...(observeView === 'content' ? {} : { maxLines: NAVIGATE_PREVIEW_OUTLINE_LINES }),
      totalBudget: channelBudget !== undefined ? Math.min(defaultBudget, Math.max(500, channelBudget)) : defaultBudget,
    })
    return {
      snapshot: preview,
      ...extras,
    }
  } catch (error: unknown) {
    if (exec.signal?.aborted === true) throw error
    return {
      observation_error: {
        code: error instanceof BrowserError ? error.code : 'BROWSER_PROTOCOL_ERROR',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

interface ScreenshotOutput {
  session_id: string
  epoch: number
  width: number
  height: number
  ref?: string
  marks?: { n: number; ref: string; role: string; name: string }[]
  marks_omitted?: number
  marks_discarded?: string
  attachment: { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string }
}

function formatScreenshotOutput(args: { session_id: string; full_page?: boolean }, value: ScreenshotOutput): string {
  const scope = value.ref !== undefined ? `element ref=${value.ref}` : args.full_page === true ? 'the full page' : 'the viewport'
  const lines = [`Captured ${scope} at ${value.width}x${value.height} px (session_id=${args.session_id}, ref epoch ${value.epoch}), saved as image attachment ${value.attachment.attachmentId}.`]
  if (value.marks_discarded !== undefined) lines.push(`marks discarded: ${value.marks_discarded}. The picture has no numbers.`)
  else if (value.marks !== undefined && value.marks.length > 0) {
    lines.push(value.marks.map(mark => `${mark.n}=${mark.ref} ${mark.role} ${mark.name}`).join('; '))
    lines.push('Numbers are not coordinates. Click the ref, and measure it again first. Read-only anchors are not numbered.')
  }
  if (value.marks_omitted !== undefined) lines.push(`marks omitted=${value.marks_omitted}`)
  return lines.join('\n')
}

function snapshotRegionFromArgs(args: {
  region_ref?: unknown
  region_viewport?: unknown
  region_box?: unknown
  region_tail?: unknown
  max_lines?: unknown
}): { ref?: string; viewport?: boolean; tail?: boolean; tailLines?: number; box?: { x: number; y: number; width: number; height: number } } | undefined {
  const ref = typeof args.region_ref === 'string' ? args.region_ref : undefined
  const viewport = args.region_viewport === true
  const tail = args.region_tail === true
  const box = parseRegionBox(args.region_box)
  const kinds = [ref !== undefined, viewport, tail, box !== undefined].filter(Boolean).length
  if (kinds > 1) {
    throw new Error('region_ref, region_viewport, region_tail and region_box are mutually exclusive; pass at most one')
  }
  if (ref !== undefined) return { ref }
  if (tail) return { tail: true, ...typeof args.max_lines === 'number' ? { tailLines: args.max_lines } : {} }
  if (viewport) return { viewport: true }
  if (box !== undefined) return { box }
  return undefined
}

function parseRegionBox(
  value: unknown,
): { x: number; y: number; width: number; height: number } | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('region_box must be an object {x, y, width, height} in CSS pixels')
  }
  const record = value as Record<string, unknown>
  const x = record['x']
  const y = record['y']
  const width = record['width']
  const height = record['height']
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new Error('region_box needs finite x, y, width, height')
  }
  if (width <= 0 || height <= 0) {
    throw new Error('region_box width and height must be positive')
  }
  return { x, y, width, height }
}

const ATTACHMENT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    bytes: { type: 'number', required: true },
    width: { type: 'number', required: true },
    height: { type: 'number', required: true },
    name: { type: 'string' },
  },
} as const

export function registerNavigate(
  ctx: Context,
  cache: SnapshotCache,
  enabled: { open: boolean; navigate: boolean; networkSummary?: boolean; consoleSummary?: boolean } = { open: true, navigate: true },
  teach?: (owner?: string, error?: boolean, source?: 'navigate' | 'execute') => string | undefined,
  noticeTracker?: NoticeTracker,
): void {
  ctx.tools.register(defineTool({
    name: 'webpage_navigate',
    description:
      'Open/reuse tab (omit session_id; new_tab=true keeps tabs) or navigate with session_id+url|history. '
      + 'BROWSER_NAVIGATION_FAILED if unavailable. view="content" fills read-only find cache (no refs). '
      + 'observe=true previews long pages; full observation cached for webpage_snapshot(query=...). '
      + 'Direct single open/navigate: call this tool once (skip help round). Multi-page batch fetch: webpage_execute with ops.fetch.',
    parameters: {
      session_id: {
        type: 'string',
      },
      url: { type: 'string' },
      history: {
        type: 'string',
        enum: ['back', 'forward', 'reload'],
      },
      new_tab: {
        type: 'boolean',
      },
      egress: {
        type: 'string',
        description: 'Optional egress override when opening a new tab after default routing is blocked (e.g. "direct", "system", or a configured profile). Leave unset normally.',
      },
      observe: {
        type: 'boolean',
      },
      view: {
        type: 'string',
        enum: ['outline', 'content'],
      },
      query: { type: 'string', description: 'Search cached observation in the same navigate call (substring or /regex/i); returns matching lines/refs.' },
      section: {
        type: 'string',
      },
      intent: {
        type: 'string',
      },
    },
    output: {
      schema: NAVIGATE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatNavigateOutput(value as unknown as Parameters<typeof formatSessionOutput>[0] & NavigateObservation) }],
    },
    timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
    async execute(args, exec) {
      const sessionId = args.session_id === undefined ? undefined : String(args.session_id)
      const url = args.url === undefined ? undefined : String(args.url)
      const history = args.history === undefined ? undefined : String(args.history)
      const newTab = args.new_tab === true
      const rawEgress = args.egress
      const egress = typeof rawEgress === 'string' && rawEgress.trim() !== '' ? rawEgress.trim() : undefined
      if (rawEgress !== undefined && egress === undefined) {
        throw new BrowserError(
          'egress 必须是非空字符串（例如 "direct"、"system" 或已配置的代理名称）。未派发任何浏览器操作。',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      const section = args.section === undefined ? undefined : String(args.section)
      const effectiveView: 'outline' | 'content' | undefined =
        args.view === 'content' || (args.view === undefined && section !== undefined)
          ? 'content'
          : args.view === 'outline' ? 'outline' : undefined
      const queryArg = typeof args.query === 'string' && args.query.trim().length > 0 ? args.query : undefined
      let matcher: ((line: string) => boolean) | undefined
      if (queryArg !== undefined) {
        const slash = /^\/([\s\S]+)\/i?$/u.exec(queryArg.trim())
        if (slash) {
          let re: RegExp
          try { re = new RegExp(slash[1]!, 'i') } catch (error) {
            throw new BrowserError(`webpage_navigate 参数无效：query 不是合法正则：${(error as Error).message}。未派发任何页面操作。`, 'BROWSER_INVALID_PARAMS', { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
          }
          matcher = line => re.test(line)
        } else {
          const needle = normalizeWhitespace(queryArg).toLowerCase()
          matcher = line => normalizeWhitespace(line).toLowerCase().includes(needle)
        }
      }
      const withBatchHint = <T extends { url?: string }>(base: T): T & { stall_hint?: string } => {
        const ownerId = callerOf(exec)?.ownerId ?? ''
        const batchHint = observeDesktopSequentialNav(
          ownerId,
          args as Record<string, unknown>,
          typeof base.url === 'string' ? base.url : undefined,
        )
        return batchHint === undefined ? base : { ...base, stall_hint: batchHint }
      }
      const finish = <T extends object>(result: T, sid: string): never => {
        if (matcher === undefined) return result as never
        const cached = cache.get(sid)
        if (cached === undefined) return result as never
        const limit = normalizeFindLimit(20)
        const found = searchOutline(cached, matcher, limit + 1)
        return { ...result, query_matches: found.slice(0, limit), query_truncated: found.length > limit, query_observation_id: cached.observationId } as never
      }
      const observe = args.observe === true || effectiveView === 'content' || queryArg !== undefined
      if (sessionId === undefined) {
        if (!enabled.open) {
          throw new BrowserError(
            'webpage_navigate 的打开新页能力（open）在当前配置中已关闭。未派发任何浏览器操作。',
            'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
          )
        }
        const session = await ctx.browser.open(
          {
            ...url !== undefined ? { url } : {},
            ...newTab ? { newTab: true } : {},
            ...egress !== undefined ? { egress } : {},
          },
          callerOf(exec),
          exec.signal,
        )
        cache.delete(session.id)
        const card = teach?.(callerOf(exec)?.ownerId, false, 'navigate')
        const base = withBatchHint({ ...toSessionOutput(session), ...(card ? { quick_ref: card } : {}) })
        if (!observe) return finish(base, session.id)
        return finish(withObservedSession(base, await observeFirstScreen(ctx, cache, session.id, exec, enabled.networkSummary === true, enabled.consoleSummary === true, base, effectiveView, section)), session.id)
      }
      if (egress !== undefined) {
        throw new BrowserError(
          'egress 仅在打开新标签时生效；如需切换出口重试，请省略 session_id（可同时传 new_tab=true）。未派发任何浏览器操作。',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      if (!enabled.navigate) {
        throw new BrowserError(
          'webpage_navigate 的已有标签导航能力（navigate）在当前配置中已关闭。未派发任何浏览器操作。',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      const session = await ctx.browser.navigate({
        sessionId,
        ...url !== undefined ? { url } : {},
        ...history !== undefined ? { history: history as 'back' | 'forward' | 'reload' } : {},
      }, callerOf(exec), exec.signal)
      cache.delete(session.id)
      const base = withBatchHint(toSessionOutput(session))
      if (!observe) return finish(base, session.id)
      const observed = await observeFirstScreen(ctx, cache, session.id, exec, enabled.networkSummary === true, enabled.consoleSummary === true, base, effectiveView, section)
      return finish(withObservedSession(base, observed), session.id)
    },
    presentCall: args => {
      if (args.session_id === undefined) {
        return observeCall(
          args.url === undefined ? 'Open browser tab' : `Open browser tab: ${String(args.url)}`,
          'fetch',
          args.url === undefined ? undefined : String(args.url),
        )
      }
      return observeCall(
        args.history === undefined ? `Navigate to ${String(args.url)}` : `Navigate ${String(args.history)}`,
        'fetch',
        args.history === undefined ? String(args.url) : undefined,
      )
    },
  }, undefined, noticeTracker))
}

export function registerSnapshot(ctx: Context, cache: SnapshotCache, noticeTracker?: NoticeTracker): void {
  ctx.tools.register(defineTool({
    name: 'webpage_snapshot',
    description:
      'Full resets refs; regional does NOT invalidate other refs. Cache read: read:{observation_id?,offset?,limit?} pages cached content/outline without browser call — prefer it on preview/truncated/total_chars large. Read known region_ref; region_viewport reads only the visible fragment. Use query for cached search; truncated=true raise max_lines; view="content" text; geometry=true boxes (read-only).',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      max_lines: {
        type: 'integer',
        description: `1-${String(MAX_SNAPSHOT_LINES)}, default ${String(DEFAULT_SNAPSHOT_LIMITS.maxLines)}.`,
      },
      region_ref: {
        type: 'string',
      },
      region_viewport: {
        type: 'boolean',
      },
      region_tail: {
        type: 'boolean',
      },
      region_box: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'number', required: true },
          y: { type: 'number', required: true },
          width: { type: 'number', required: true },
          height: { type: 'number', required: true },
        },
      },
      incremental: { type: 'boolean' },
      full: { type: 'boolean' },
      geometry: { type: 'boolean' },
      view: { type: 'string', enum: ['outline', 'content'] },
      section: { type: 'string' },
      read: {
        type: 'object',
        additionalProperties: false,
        description: '首选续读：不访问页面，按字符分片或按行号读缓存正文/大纲（observation_id?,offset?,limit?≤8000 或 start_line/end_line）；preview/truncated/total_chars 大时先用它，勿用 execute 抓整页。',
        properties: {
          observation_id: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
        },
      },
    },
    output: {
      schema: SNAPSHOT_OUTPUT_SCHEMA,
      render: (args, value) => {
        const text = formatSnapshotOutput(value as unknown as import('../snapshot-output.ts').SnapshotOutput)
        const note = value.view === 'content' && args.max_lines !== undefined
          ? 'Note: max_lines is ignored in view="content" (character budget applies; use section="..." to narrow).\n'
          : ''
        return [{ type: 'text', text: note + text }]
      },
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      if (args.read !== undefined) {
        ctx.browser.assertHeld(args.session_id, callerOf(exec))
        const cached = cache.get(args.session_id)
        if (cached === undefined) {
          throw new BrowserError(
            `no snapshot is cached for session "${args.session_id}"; run webpage_snapshot first or webpage_navigate(view="content"), then read the cached text. The cache is dropped by navigation or release.`,
            'BROWSER_SNAPSHOT_REQUIRED',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve' },
          )
        }
        const cachedView = cached.contentView === true ? 'content' : (cached.view ?? 'outline')
        if (args.view !== undefined && args.view !== cachedView) {
          throw new BrowserError(
            `read 续读的 view="${args.view}" 与缓存视图 view="${cachedView}" 不一致；省略 view 或使用与缓存一致的 view。`,
            'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
          )
        }
        const read = args.read
        if (read.observation_id !== undefined && read.observation_id !== cached.observationId) {
          throw new BrowserError(
            `read.observation_id=${String(read.observation_id)} is not the cached observation (latest observation_id=${String(cached.observationId)}). Omit observation_id to read the latest cached text.`,
            'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
          )
        }
        const text = cached.outline
        const total = text.length
        const lineMode = read.start_line !== undefined || read.end_line !== undefined
        const lines = lineMode ? text.split('\n') : undefined
        const totalLines = lines?.length ?? 0
        let offset = read.offset ?? 0
        let lineRange: { start_line: number; end_line: number; total_lines: number; next_start_line?: number; next_offset?: number } | undefined
        let limit = Math.min(read.limit ?? DEFAULT_SNAPSHOT_READ_CHARS, MAX_SNAPSHOT_READ_CHARS)
        let end: number
        if (lineMode && lines !== undefined) {
          const startLine = read.start_line ?? 1
          const requestedEnd = read.end_line ?? totalLines
          if (startLine > totalLines) {
            throw new BrowserError(
              `read.start_line=${String(startLine)} exceeds cached line count ${String(totalLines)}; lines are 1-based.`,
              'BROWSER_INVALID_PARAMS',
              { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
            )
          }
          const endLine = Math.min(requestedEnd, totalLines)
          if (startLine > endLine) {
            throw new BrowserError('read.start_line 不能大于 read.end_line', 'BROWSER_INVALID_PARAMS',
              { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
          }
          offset = 0
          for (let i = 0; i < startLine - 1; i++) offset += lines[i]!.length + 1
          const rangeEnd = offset
          let requestedEndOffset = offset
          for (let i = startLine - 1; i < endLine; i++) requestedEndOffset += lines[i]!.length + (i < endLine - 1 ? 1 : 0)
          let sliceEnd = requestedEndOffset
          let midLine = false
          if (sliceEnd - rangeEnd > MAX_SNAPSHOT_READ_CHARS) {
            const cut = rangeEnd + MAX_SNAPSHOT_READ_CHARS
            const lastNl = text.lastIndexOf('\n', cut - 1)
            if (lastNl >= rangeEnd) sliceEnd = lastNl + 1
            else { sliceEnd = cut; midLine = true }
          }
          if (sliceEnd > rangeEnd && sliceEnd < total
            && /[\uD800-\uDBFF]/u.test(text[sliceEnd - 1]!) && /[\uDC00-\uDFFF]/u.test(text[sliceEnd]!)) sliceEnd -= 1
          const returned = text.slice(rangeEnd, sliceEnd)
          const newlineCount = (returned.match(/\n/gu) ?? []).length
          const endsWithNewline = returned.endsWith('\n')
          const actualEndLine = midLine
            ? startLine
            : endsWithNewline && sliceEnd === total && totalLines > startLine + newlineCount - 1
              ? totalLines
              : endsWithNewline ? startLine + newlineCount - 1 : startLine + newlineCount
          end = sliceEnd
          limit = Math.max(1, end - rangeEnd)
          lineRange = {
            start_line: startLine,
            end_line: actualEndLine,
            total_lines: totalLines,
            ...(midLine
              ? end < total ? { next_offset: end } : {}
              : actualEndLine < totalLines ? { next_start_line: actualEndLine + 1 } : {}),
          }
        } else {
        if (offset > total) offset = total
        end = Math.min(offset + limit, total)
        if (end > offset && end < total
          && /[\uD800-\uDBFF]/u.test(text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(text[end]!)) end -= 1
        }
        const slice = text.slice(offset, end)
        return {
          session_id: cached.session_id,
          url: cached.url ?? '',
          title: cached.title ?? '',
          epoch: cached.epoch ?? 0,
          outline: slice,
          truncated: cached.truncated,
          refs: [],
          observation_id: cached.observationId,
          ...cached.view !== undefined ? { view: cached.view } : {},
          ...cached.scope !== undefined ? { scope: cached.scope } : {},
          ...cached.scopeReason !== undefined ? { scope_reason: cached.scopeReason } : {},
          ...cached.headings !== undefined ? { headings: [...cached.headings] } : {},
          ...cached.section !== undefined ? { section: cached.section } : {},
          ...cached.sectionMatched !== undefined ? { section_matched: cached.sectionMatched } : {},
          ...cached.totalChars !== undefined ? { total_chars: cached.totalChars } : {},
          read: {
            observation_id: cached.observationId,
            offset,
            limit,
            returned_chars: slice.length,
            total_chars: total,
            ...(cached.contentView === true && cached.truncated === true
              ? {
                  source_truncated: true,
                  ...(cached.totalChars !== undefined && cached.totalChars > total ? { source_total_chars: cached.totalChars } : {}),
                }
              : {}),
            ...(end >= total ? { end_of_cached_text: true } : {}),
            ...(lineRange !== undefined ? lineRange : end < total ? { next_offset: end } : {}),
            kind: cached.contentView === true ? 'content' : 'outline',
          },
        } as never
      }
      const section = args.section === undefined ? undefined : String(args.section)
      const effectiveView: 'outline' | 'content' | undefined =
        args.view === 'content' || (args.view === undefined && section !== undefined)
          ? 'content'
          : args.view === 'outline' ? 'outline' : undefined
      if (effectiveView === 'content') {
        const observation = await ctx.browser.observe({
          kind: 'snapshot',
          sessionId: args.session_id,
          view: 'content',
          maxChars: MAX_CONTENT_MAX_CHARS,
          ...(section !== undefined ? { section } : {}),
        }, callerOf(exec), exec.signal)
        if (observation.kind !== 'snapshot') {
          throw new Error(`webpage_snapshot received a "${observation.kind}" observation`)
        }
        return rememberContentSnapshot(cache, observation) as never
      }
      const region = snapshotRegionFromArgs(args)
      const observation = await ctx.browser.observe({
        kind: 'snapshot',
        sessionId: args.session_id,
        ...args.max_lines !== undefined ? { maxLines: args.max_lines } : {},
        ...region !== undefined ? { region } : {},
        ...args.incremental === true ? { incremental: true } : {},
        ...args.full === true ? { full: true } : {},
        ...args.geometry === true ? { geometry: true } : {},
      }, callerOf(exec), exec.signal)
      if (observation.kind !== 'snapshot') {
        throw new Error(`webpage_snapshot received a "${observation.kind}" observation`)
      }
      const requestedScope = region === undefined ? 'full'
        : region.ref !== undefined ? `ref:${region.ref}`
          : region.tail === true ? 'tail'
            : region.viewport === true ? 'viewport'
              : `box:${region.box!.x},${region.box!.y},${region.box!.width},${region.box!.height}`
      return rememberBrowserSnapshot(cache, observation, observation.scope ?? requestedScope) as never
    },
    presentCall: args => observeCall(`Snapshot ${args.session_id}`, 'read', args.session_id),
  }, cache, noticeTracker))
}

export function registerScreenshot(ctx: Context, cache: SnapshotCache): void {
  ctx.tools.register(defineTool({
    name: 'webpage_screenshot',
    description:
      'Capture PNG of viewport, full_page, one ref or marks; 10s timeout (fallback snapshot/retry); stale refs fail BROWSER_STALE_REF.',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: {
        type: 'string',
        description: 'Capture just this element instead of the viewport.',
      },
      full_page: {
        type: 'boolean',
        description: 'Capture the whole scrollable page. Exclusive with ref.',
      },
      marks: { type: 'boolean', description: 'Number the viewport. Not with ref or full_page.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', required: true },
          epoch: { type: 'integer', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          ref: { type: 'string' },
          marks: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                n: { type: 'integer', required: true },
                ref: { type: 'string', required: true },
                role: { type: 'string', required: true },
                name: { type: 'string', required: true },
              },
            },
          },
          marks_omitted: { type: 'integer' },
          marks_discarded: { type: 'string' },
          attachment: { ...ATTACHMENT_SCHEMA, required: true },
        },
      },
      render: (args, value) => [
        { type: 'text', text: formatScreenshotOutput(args, value) },
        { type: 'image', attachment: value.attachment as unknown as ImageAttachmentRef },
      ],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      if (args.ref !== undefined && args.full_page === true) {
        throw new Error('ref and full_page are mutually exclusive; pass at most one')
      }
      const shot = () => ctx.browser.observe({
        kind: 'screenshot',
        sessionId: args.session_id,
        ...args.ref !== undefined ? { ref: args.ref } : {},
        ...args.full_page !== undefined ? { fullPage: args.full_page } : {},
        ...args.marks === true ? { marks: true } : {},
      }, callerOf(exec), exec.signal)
      let observation
      try {
        observation = await shot()
      } catch (error) {
        if (args.marks !== true || !(error instanceof BrowserError) || error.code !== 'BROWSER_SNAPSHOT_REQUIRED') throw error
        const fresh = await ctx.browser.observe({ kind: 'snapshot', sessionId: args.session_id }, callerOf(exec), exec.signal)
        if (fresh.kind === 'snapshot') rememberBrowserSnapshot(cache, fresh)
        observation = await shot()
      }
      const screenshot = observation
      if (screenshot.kind !== 'screenshot') {
        throw new Error(`webpage_screenshot received a "${observation.kind}" observation`)
      }
      const saveImage = (exec as unknown as {
        saveImage?: (input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<ImageAttachmentRef>
      }).saveImage ?? ctx.attachments.saveImage.bind(ctx.attachments)
      const ref = await saveImage({
        data: screenshot.data,
        mediaType: screenshot.mediaType,
        name: 'browser-screenshot.png',
      })
      return {
        session_id: screenshot.sessionId,
        epoch: screenshot.epoch,
        width: screenshot.width,
        height: screenshot.height,
        ...screenshot.ref !== undefined ? { ref: screenshot.ref } : {},
        ...screenshot.marks !== undefined ? { marks: screenshot.marks.map(mark => ({ ...mark })) } : {},
        ...screenshot.marksOmitted !== undefined ? { marks_omitted: screenshot.marksOmitted } : {},
        ...screenshot.marksDiscarded !== undefined ? { marks_discarded: screenshot.marksDiscarded } : {},
        attachment: {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
        },
      }
    },
    presentCall: args => observeCall(
      args.ref === undefined ? `Screenshot ${args.session_id}` : `Screenshot ${args.session_id} ${args.ref}`,
      'read',
      args.ref,
    ),
  }, cache))
}
