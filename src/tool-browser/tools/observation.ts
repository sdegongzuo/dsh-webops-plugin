/** 页面打开、导航、快照与截图：专用 schema、输出渲染及注册集中在此。 */

import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  SESSION_OUTPUT_SCHEMA,
  formatSessionOutput,
  formatUnlockedBaseTools,
  toSessionOutput,
  SESSION_ID_PARAMETER,
} from '../common-output.ts'
import {
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_OBSERVE_TIMEOUT_MS,
} from '../config.ts'
import { BrowserError } from '../../browser/index.ts'
import type { BrowserConsoleEntry, BrowserConsoleResult, BrowserNetworkEntry, BrowserNetworkResult } from '../../browser/types.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import { type SnapshotCache } from '../snapshot-cache.ts'
import type { ToolDisclosure } from '../disclosure.ts'
import { MAX_SNAPSHOT_LINES, DEFAULT_SNAPSHOT_LIMITS } from '../../browser-cdp/snapshot.ts'
import { formatSnapshotOutput, SNAPSHOT_BRIEF_SCHEMA, SNAPSHOT_OUTPUT_SCHEMA, rememberBrowserSnapshot, toSnapshotOutput } from '../snapshot-output.ts'
export { formatSnapshotOutput, SNAPSHOT_BRIEF_SCHEMA, SNAPSHOT_OUTPUT_SCHEMA, toSnapshotOutput, rememberBrowserSnapshot, type SnapshotOutput } from '../snapshot-output.ts'

/** observe=true 导航后等首屏安静的预算；超时仍由 provider 附观察，不把慢页谎报成稳定。 */
const NAVIGATE_OBSERVE_STABLE_TIMEOUT_MS = 5_000
const NAVIGATION_NETWORK_LIMIT = 20
const ACTION_NETWORK_LIMIT = 50
const MAX_NETWORK_SUMMARY_ITEMS = 5
const ERROR_CONSOLE_LIMIT = 20
const MAX_ERROR_SUMMARY_ITEMS = 5
const MAX_PAGE_ERROR_CHARS = 300

/** 导航与点击/按键 observe 回执共用的近期 API 请求摘要结构。 */
export interface NetworkRequestSummary {
  request_id: string
  method?: string
  url: string
  status?: number
  mime_type?: string
}

/** 导航与点击/按键 observe 回执共用的运行期页面错误摘要。 */
export interface PageErrorSummary {
  source: string
  text: string
}

/** 导航与点击/按键 observe 回执共用的失败请求摘要（status >= 400 或加载失败）。 */
export interface FailedRequestSummary {
  request_id: string
  method?: string
  status?: number
  error_text?: string
  url: string
}

/** 导航与点击/按键 observe 回执共用的 `network_requests` 输出 schema。 */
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

/** 导航与点击/按键 observe 回执共用的 `page_errors` 输出 schema。 */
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

/** 导航与点击/按键 observe 回执共用的 `failed_requests` 输出 schema。 */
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

/** 动作派发前采样的网络请求基线；仅在同一会话、可证明新旧边界时产出差集。 */
export interface NetworkBaseline {
  readonly sessionId: string
  readonly requestIds: ReadonlySet<string>
  readonly document?: number
  readonly truncated?: boolean
  readonly truncatedByBudget?: boolean
}

/** 动作派发前采样的 console 错误基线。 */
export interface ConsoleBaseline {
  readonly sessionId: string
  readonly document?: number
  readonly maxSeq?: number
  readonly seenAnchors: ReadonlySet<string>
}

interface NavigateObservation {
  snapshot?: import('../snapshot-output.ts').SnapshotOutput
  /** 同一次 observe 附带的当前文档近期 API 请求摘要（最新在前，最多 5 条）。 */
  network_requests?: NetworkRequestSummary[]
  /** 同一次 observe 附带的运行期页面错误（最新在前，最多 5 条；无错误时省略）。 */
  page_errors?: PageErrorSummary[]
  /** 同一次 observe 附带的失败请求（status >= 400 或加载失败，最新在前，最多 5 条；无失败时省略）。 */
  failed_requests?: FailedRequestSummary[]
  observation_error?: { code: string; message: string }
}

/** 导航与动作回执附带观察只需要这三项；不把宿主执行上下文类型拉进泛型递归。 */
interface NavigateExecContext {
  readonly agent?: unknown
  readonly parent?: unknown
  readonly signal?: AbortSignal
}

const NAVIGATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...SESSION_OUTPUT_SCHEMA.properties,
    snapshot: SNAPSHOT_BRIEF_SCHEMA,
    network_requests: { type: 'array', items: { type: 'object', additionalProperties: true } },
    page_errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
    failed_requests: { type: 'array', items: { type: 'object', additionalProperties: true } },
    observation_error: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', required: true },
        message: { type: 'string', required: true },
      },
    },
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

/** 将网络列表筛选并映射为最多 5 条的 API 请求摘要（保持原有最新在前顺序）。 */
function toNetworkRequestSummaries(entries: readonly BrowserNetworkEntry[]): NetworkRequestSummary[] | undefined {
  const api = entries.filter(isApiNetworkEntry)
  if (api.length === 0) return undefined
  return api.slice(0, MAX_NETWORK_SUMMARY_ITEMS).map(entry => ({
    request_id: entry.requestId,
    ...entry.method !== undefined ? { method: entry.method } : {},
    url: entry.url,
    ...entry.status !== undefined ? { status: entry.status } : {},
    ...entry.mimeType !== undefined ? { mime_type: entry.mimeType } : {},
  }))
}

/** 将网络列表筛选并映射为最多 5 条的失败请求摘要（保持最新在前顺序）。 */
function toFailedRequestSummaries(entries: readonly BrowserNetworkEntry[]): FailedRequestSummary[] | undefined {
  const failed = entries.filter(isFailedNetworkEntry)
  if (failed.length === 0) return undefined
  return failed.slice(0, MAX_ERROR_SUMMARY_ITEMS).map(entry => ({
    request_id: entry.requestId,
    ...entry.method !== undefined ? { method: entry.method } : {},
    ...entry.status !== undefined ? { status: entry.status } : {},
    ...entry.errorText !== undefined ? { error_text: entry.errorText } : {},
    url: entry.url,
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

/** 格式化近期 API 请求摘要；动作回执显式标注仅为时间相关，不冒充因果。 */
export function formatNetworkRequests(
  requests: readonly NetworkRequestSummary[] | undefined,
  source: 'navigation' | 'action',
): string {
  if (requests === undefined || requests.length === 0) return ''
  const heading = source === 'navigation'
    ? 'Recent API requests after navigation (newest first; request_id works with webpage_debug action="network_body" for JSON/body):'
    : 'Recent API requests observed after action (newest first; timing correlation only, not proof of causation; request_id works with webpage_debug action="network_body" for JSON/body):'
  return `\n\n${heading}\n`
    + requests.map(r => `- request_id=${r.request_id}${r.method ? ' ' + r.method : ''}${r.status !== undefined ? ' ' + r.status : ''}${r.mime_type ? ' ' + r.mime_type : ''} ${r.url}`).join('\n')
}

/** 格式化自动冒泡的运行期错误与失败请求；均为空时返回空串（0 额外字符）。 */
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
      lines.push(`- request_id=${req.request_id}${req.method ? ' ' + req.method : ''}${req.status !== undefined ? ' ' + String(req.status) : ''}${req.error_text ? ' failed:' + req.error_text : ''} ${req.url}`)
    }
    lines.push('(use webpage_debug(action="network_body", request_id=...) for redacted request/response details)')
  }
  return lines.join('\n')
}

/**
 * 动作派发前采样当前文档网络请求基线（同时确保网络采集已启用）。
 * 取消信号已触发时向上抛以阻止派发；其他网络错误返回 undefined，不阻塞原动作。
 */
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

/** 基于可靠基线提取动作后新出现的非降级网络条目。 */
function extractFreshNetworkEntries(
  baseline: NetworkBaseline,
  after: BrowserNetworkResult,
): readonly BrowserNetworkEntry[] | undefined {
  if (after.action !== 'list' || after.sessionId !== baseline.sessionId) return undefined
  const bDoc = baseline.document
  const aDoc = after.document
  // 文档序号缺失状态不一致或发生倒退，均视为不可靠基线。
  if ((bDoc === undefined) !== (aDoc === undefined)) return undefined
  if (bDoc !== undefined && aDoc !== undefined && aDoc < bDoc) return undefined

  const docAdvanced = bDoc !== undefined && aDoc !== undefined && aDoc > bDoc
  if (docAdvanced) {
    // 新文档请求（allDocuments=false）晚于基线文档，仍防御性排除基线 ID 与缺请求头的降级记录。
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
  // 同文档下若基线不完整且未命中任何基线锚点，无法排除旧请求混入，放弃上报。
  if (!foundAnchor && !baselineComplete) return undefined
  // 缺 requestWillBeSent 的孤儿记录无法证明发起于动作之后，宁可不报也不误报。
  return fresh.filter(entry => entry.partial !== true)
}

/**
 * 基于可靠基线同时计算动作后新出现的近期 API 请求与失败请求摘要（复用同一趟 list）。
 */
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

/**
 * 基于可靠基线计算动作后新出现的近期 API 请求摘要（纯函数）。
 * 无法证明新旧边界可靠时返回 undefined，避免把旧请求误报为新请求。
 */
export function diffNetworkRequests(
  baseline: NetworkBaseline,
  after: BrowserNetworkResult,
): NetworkRequestSummary[] | undefined {
  const fresh = extractFreshNetworkEntries(baseline, after)
  if (fresh === undefined) return undefined
  return toNetworkRequestSummaries(fresh)
}

/**
 * 动作并观察成功后读取一次网络列表并与基线取差集（同时提取 API 摘要与失败请求）。
 * 吞掉所有异常（含读取期间取消），确保绝不丢失已派发动作回执。
 */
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
    // 网络摘要只是加速信息，此时动作已派发，失败绝不丢回执。
    return {}
  }
}

/**
 * 动作派发前采样当前文档 console 错误基线。
 * 取消信号已触发时向上抛以阻止派发；其他错误返回 undefined，不阻塞原动作。
 */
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

/** 基于 console 基线计算动作后新出现的页面错误摘要（最多 5 条）。 */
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

/**
 * 动作并观察成功后读取一次 console 错误并与基线取差集。
 * 吞掉所有异常，绝不丢失已派发动作回执。
 */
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
    // 已有快照时跳过 formatSessionOutput 的重复 url/title/session_id 与重复 NOTICE（快照自身各带一份）。
    const dialog = value.dialog_generation === undefined
      ? ''
      : `javascript_dialog generation=${value.dialog_generation} type=${value.dialog_type ?? 'unknown'}. Use webpage_dialog. The page message is not included here.`
    const unlocked = formatUnlockedBaseTools(value.unlocked_tools)
    const prelude = [dialog, unlocked, value.quick_ref ?? ''].filter(part => part.length > 0).join('\n\n')
    const network = formatNetworkRequests(value.network_requests, 'navigation')
    const errors = formatRuntimeErrors(value.page_errors, value.failed_requests)
    return `${prelude.length > 0 ? `${prelude}\n\n` : ''}First-screen observation after navigation:\n${formatSnapshotOutput(value.snapshot, true)}${network}${errors}`
  }
  const base = formatSessionOutput(value)
  if (value.observation_error !== undefined) {
    return `${base}\n\nFirst-screen observation failed (${value.observation_error.code}): ${value.observation_error.message}`
  }
  return base
}

/** 观察成功时用快照的会话元数据覆盖顶层旧纪元/地址，方便模型直接用 snapshot 里的 refs。 */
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

async function observeFirstScreen(
  ctx: Context,
  cache: SnapshotCache,
  sessionId: string,
  exec: NavigateExecContext,
  networkSummary: boolean,
  consoleSummary: boolean,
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
    // view='content' 是纯只读正文提取，不写入 SnapshotCache 以免伪造空的 find 缓存。
    const snapshot = observeView === 'content'
      ? toSnapshotOutput(waited.snapshot)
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
        // 网络摘要只是加速信息，失败不拖垮观察回执。
      }
    }
    let pageErrors: NavigateObservation['page_errors']
    if (consoleSummary && typeof ctx.browser.console === 'function') {
      try {
        const logged = await ctx.browser.console({ sessionId, limit: ERROR_CONSOLE_LIMIT, level: 'error' }, callerOf(exec), exec.signal)
        pageErrors = toPageErrorSummaries(logged.entries)
      } catch (error: unknown) {
        if (exec.signal?.aborted === true) throw error
        // 错误摘要失败不拖垮观察回执。
      }
    }
    return {
      snapshot,
      ...networkRequests !== undefined ? { network_requests: networkRequests } : {},
      ...pageErrors !== undefined ? { page_errors: pageErrors } : {},
      ...failedRequests !== undefined ? { failed_requests: failedRequests } : {},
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

/** `webpage_screenshot` 的输出。 */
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

/** 截图的文本渲染；图片本身由 `render` 作为第二个内容块附上。 */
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

/**
 * 把一次成功的 snapshot 放进缓存（容量封顶，淘汰最旧）。
 * @param cache - 会话缓存。
 * @param snapshot - 刚产出的快照输出（取会话号与 ref 表）。
 * @param searchOutline - find 的检索底稿：打印行 ∪ 被折叠的实例行（见 {@link SnapshotCacheEntry}）。
 */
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
  // `max_lines` 在 region_tail 下就是尾部行数预算（默认 200，上限 800 由 provider 夹住）。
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

/** 截图的 attachment 引用 schema；放开额外字段，规范化过的图片会多带 originalDimensions。 */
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

/**
 * 注册 `webpage_navigate`：合并「打开/复用受控标签」与「已有标签导航/历史切换」。
 *
 * - 省略 `session_id`：打开或复用受控标签（可省略 `url` 打开空白页），成功后展开基础组（逐步披露）。
 * - 提供 `session_id`：在该标签上按 `url` 或 `history`（二选一）跳转。
 * - 成功即清空对应会话的本地大纲缓存（打开、复用、跳转均推进 ref 纪元）；失败不清理缓存，也不提升披露阶段。
 * - `observe: true` 时在同一次回执附首屏稳定后的紧凑快照并落 find 缓存；观察失败只附 observation_error，不回滚已完成的导航。
 *
 * @param ctx - 上下文；其 `browser` 服务执行打开与跳转。
 * @param cache - find 的 snapshot 缓存；成功即删。
 * @param disclosure - 逐步披露控制器；缺省时不接线（单测与未启用披露的场景）。
 * @param enabled - 细粒度开关：保持原有 `open` / `navigate` 配置不扩大权限；`networkSummary` 仅在网络采集开启时附带近期 API 请求摘要。
 */
export function registerNavigate(
  ctx: Context,
  cache: SnapshotCache,
  disclosure?: ToolDisclosure,
  enabled: { open: boolean; navigate: boolean; networkSummary?: boolean; consoleSummary?: boolean } = { open: true, navigate: true },
  teach?: (owner?: string) => string | undefined,
): void {
  ctx.tools.register(defineTool({
    name: 'webpage_navigate',
    description:
      'Open/reuse tab (omit session_id; new_tab=true keeps tabs) or navigate with session_id + url|history. '
      + 'BROWSER_NAVIGATION_FAILED if unavailable. Read-only (no click): view="content". Need click/expand/fill: observe=true (outline+refs).',
    parameters: {
      session_id: {
        type: 'string',
        description: 'Omit to open/reuse.',
      },
      url: { type: 'string', description: 'http(s) URL; excl. history.' },
      history: {
        type: 'string',
        enum: ['back', 'forward', 'reload'],
        description: 'Excl. url.',
      },
      new_tab: {
        type: 'boolean',
        description: 'Force new tab.',
      },
      observe: {
        type: 'boolean',
        description: 'Add first-screen snapshot.',
      },
      view: {
        type: 'string',
        enum: ['outline', 'content'],
        description: 'outline|content.',
      },
      section: {
        type: 'string',
        description: 'Heading filter.',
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
      const section = args.section === undefined ? undefined : String(args.section)
      const effectiveView: 'outline' | 'content' | undefined =
        args.view === 'content' || (args.view === undefined && section !== undefined)
          ? 'content'
          : args.view === 'outline' ? 'outline' : undefined
      const observe = args.observe === true || effectiveView === 'content'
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
          },
          callerOf(exec),
          exec.signal,
        )
        const unlocked = disclosure?.markOpened(exec.agent)
        cache.delete(session.id)
        const card = teach?.(callerOf(exec)?.ownerId)
        const base = { ...toSessionOutput(session, unlocked), ...(card ? { quick_ref: card } : {}) }
        if (!observe) return base as never
        return withObservedSession(base, await observeFirstScreen(ctx, cache, session.id, exec, enabled.networkSummary === true, enabled.consoleSummary === true, effectiveView, section)) as never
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
      const unlocked = disclosure?.markOpened(exec.agent)
      cache.delete(session.id)
      const base = toSessionOutput(session, unlocked)
      if (!observe) return base as never
      const observed = await observeFirstScreen(ctx, cache, session.id, exec, enabled.networkSummary === true, enabled.consoleSummary === true, effectiveView, section)
      return withObservedSession(base, observed) as never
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
  }))
}

/**
 * 注册 `webpage_snapshot`。
 * @param ctx - 上下文；其 `browser` 服务产出大纲。
 * @param cache - find 的 snapshot 缓存；成功即落表（旧纪元的大纲被覆盖）。
 */
export function registerSnapshot(ctx: Context, cache: SnapshotCache): void {
  ctx.tools.register(defineTool({
    name: 'webpage_snapshot',
    description:
      'Full resets refs; regional does NOT invalidate other refs. known region_ref. region_viewport reads only the visible fragment. webpage_find; truncated=true raise max_lines. view="content" reads text.',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      max_lines: {
        type: 'integer',
        description: `1-${String(MAX_SNAPSHOT_LINES)}, default ${String(DEFAULT_SNAPSHOT_LIMITS.maxLines)}.`,
      },
      region_ref: {
        type: 'string',
        description: 'Section or anchor.',
      },
      region_viewport: {
        type: 'boolean',
        description: 'Visible fragment.',
      },
      region_tail: {
        type: 'boolean',
        description: 'Document tail. Preview, not verbatim.',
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
        description: 'CSS px rectangle.',
      },
      incremental: { type: 'boolean', description: 'Changed lines only.' },
      full: { type: 'boolean', description: 'Full outline.' },
      view: { type: 'string', enum: ['outline', 'content'], description: 'outline|content.' },
      section: { type: 'string', description: 'Heading filter.' },
    },
    output: {
      schema: SNAPSHOT_OUTPUT_SCHEMA,
      render: (args, value) => {
        const text = formatSnapshotOutput(value)
        const note = value.view === 'content' && args.max_lines !== undefined
          ? 'Note: max_lines is ignored in view="content" (character budget applies; use section="..." to narrow).\n'
          : ''
        return [{ type: 'text', text: note + text }]
      },
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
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
          ...(section !== undefined ? { section } : {}),
        }, callerOf(exec), exec.signal)
        if (observation.kind !== 'snapshot') {
          throw new Error(`webpage_snapshot received a "${observation.kind}" observation`)
        }
        // 只读正文视图不覆盖现有 SnapshotCache，保留既有大纲与 refs 供 find/点击继续使用。
        return toSnapshotOutput(observation)
      }
      const region = snapshotRegionFromArgs(args)
      const observation = await ctx.browser.observe({
        kind: 'snapshot',
        sessionId: args.session_id,
        ...args.max_lines !== undefined ? { maxLines: args.max_lines } : {},
        ...region !== undefined ? { region } : {},
        ...args.incremental === true ? { incremental: true } : {},
        ...args.full === true ? { full: true } : {},
      }, callerOf(exec), exec.signal)
      if (observation.kind !== 'snapshot') {
        // 能力缝隙按 `kind` 分派，这里不可能拿到别的观察类型；真拿到就是缝隙有 bug。
        throw new Error(`webpage_snapshot received a "${observation.kind}" observation`)
      }
      // 落缓存给 webpage_find 用：它只查这份大纲，不再发任何 CDP 命令。
      // 底稿 = 打印行 ∪ 被折叠的实例行 —— 折叠标记承诺「用 find 拿全部实例的 ref」，缓存里少了实例，
      // 这句承诺就是假的（provider 不提供 fullOutline 时退回模型看到的那份，至少不更差）。
      // find 的契约是 LAST snapshot；区域新回复不能继续读旧全页缓存。
      // ⚠️ 范围优先取 provider 的**实际**范围：请求 region_tail 也可能因首次/导航/交还/新浮层
      // 被强制回退成全页，按请求参数记缓存会让 find 误以为只搜过尾部。provider 未给 scope
      // 的兼容夹具才按请求推导（真实 provider 一定给）。
      const requestedScope = region === undefined ? 'full'
        : region.ref !== undefined ? `ref:${region.ref}`
          : region.tail === true ? 'tail'
            : region.viewport === true ? 'viewport'
              : `box:${region.box!.x},${region.box!.y},${region.box!.width},${region.box!.height}`
      return rememberBrowserSnapshot(cache, observation, observation.scope ?? requestedScope)
    },
    presentCall: args => observeCall(`Snapshot ${args.session_id}`, 'read', args.session_id),
  }, cache))
}

/**
 * 注册 `webpage_screenshot`。
 * @param ctx - 上下文；其 `browser` 服务取图，`attachments` 服务落盘。
 */
export function registerScreenshot(ctx: Context, cache: SnapshotCache): void {
  ctx.tools.register(defineTool({
    name: 'webpage_screenshot',
    description:
      'PNG of the viewport, full_page, one ref, or marks. Stale refs fail BROWSER_STALE_REF.',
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
        // schema DSL 表达不了 `attachmentId` 的品牌类型，而这里塞进去的就是
        // `ctx.attachments.saveImage` 的返回体本身，运行时一定成立。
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
      const ref = await ctx.attachments.saveImage({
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
