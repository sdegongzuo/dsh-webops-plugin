/** 控制台、网络与 CDP 执行工具：诊断输出、schema 和注册。 */

import type { Context } from '@deepseek-ai/cordis'
import {
  type PageChangedOutput,
  formatPageChanged,
  PAGE_CHANGED_SCHEMA,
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
  createExecuteMarker,
  unwrapExecuteEnvelope,
  wrapExecuteFunctionBody,
  wrapExecuteFunctionBodyForElement,
} from './execute-script.ts'
import { formatLimitedExecuteStack, locateExecuteError } from './execute-error-location.ts'
import { annotateExecuteFailure, executeFailureState, executeLogText, executeScriptRecovery } from './execute-feedback.ts'
import { ExecuteResultStore, type ExecuteResultPage } from './execute-result-store.ts'
import { EXECUTE_RESULT_INLINE_CHARS, EXECUTE_RESULT_MAX_CHARS, EXECUTE_RESULT_PAGE_MAX_CHARS } from '../../browser/execute-limits.ts'

/**
 * schema DSL 的 `{ type: 'json' }` 对应的值类型。
 *
 * provider 侧 execute 值是 `unknown`；工具层只把受页面包装器验证后的 JSON 值交给输出 schema。
 */
type SerializableJson = string | number | boolean | null | SerializableJson[] | { [key: string]: SerializableJson }

/** `webpage_console` 的输出。 */
interface ConsoleOutput {
  session_id: string
  buffered: number
  truncated: boolean
  replay_truncated: boolean
  /** 当前文档序号（0 起）；本会话观察到几次导航就加几。 */
  document: number
  /** 属于更早文档、**没被返回**的条目数（`all_documents: true` 时恒为 0）。 */
  earlier_documents: number
  /** 被文本总量预算截断（调大 limit 无用，得用 level/text 过滤）。 */
  truncated_by_budget: boolean
  entries: { level: string; text: string; timestamp: number; source: string }[]
}

/** `webpage_network` 的输出（list 与 body 共用一份宽 schema）。 */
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
  }[]
  request_id?: string
  body?: string
  base64_encoded?: boolean
  /** list：还有更多请求没返回；body：正文超长被裁剪。 */
  truncated?: boolean
  /** list 动作才有：当前文档序号（0 起）。 */
  document?: number
  /** list 动作才有：属于更早文档、**没被列出**的请求数（`all_documents: true` 时恒为 0）。 */
  earlier_documents?: number
  /** list 动作才有：被 URL 总量预算截断（调大 limit 无用，得用 url 过滤）。 */
  truncated_by_budget?: boolean
  action_ref?: string
  evidence_status?: string
  http_status?: number
  note?: string
}

/** `webpage_execute` 的输出。 */
interface ExecuteOutput extends Partial<ExecuteResultPage> {
  session_id: string
  method: string
  has_value: boolean
  epoch: number
  url: string
  title?: string
  navigated: boolean
  /** P2：页面在本会话之外变过（脏时才出现）。 */
  page_changed?: PageChangedOutput
  value?: SerializableJson
  truncated: boolean
  original_chars?: number
  returned_chars?: number
  logs?: string[]
  logs_truncated?: boolean
}

/** console 结果的文本渲染：条目是不可信数据，逐条列出并附上窗口信息。 */
function formatConsoleOutput(value: ConsoleOutput): string {
  const header = `session_id=${value.session_id} — ${value.entries.length} entr${value.entries.length === 1 ? 'y' : 'ies'} `
    + `(buffer holds ${value.buffered}, newest first)`
  const rows = value.entries.length === 0
    ? ['(no console entries match)']
    : value.entries.map(entry => `[${entry.source}/${entry.level}] ${entry.text}`)
  const notes = [UNTRUSTED_PAGE_CONTENT_NOTICE]
  if (value.truncated_by_budget) {
    // 被**总量预算**截断时「调大 limit」是假建议 —— 必须说成「过滤」。
    notes.unshift(
      `The result was cut to fit the size budget (a single console entry can be ${String(CONSOLE_TEXT_MAX_CHARS)} chars), so `
      + '**raising limit will not add more** — narrow it with level/text instead.',
    )
  } else if (value.truncated) {
    notes.unshift('Only the newest entries are shown; pass a higher limit for more.')
  }
  if (value.earlier_documents > 0) {
    // 跨导航的过滤必须说清楚「遮了多少」：条目还在缓冲里，不是丢了（报告 S5）。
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

/** mark / wait 的文本。状态只说明窗口里看到了什么，不表示任务成功。 */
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

/** network list 的文本渲染：紧凑表格，仅在出现 partial 请求时附带解释。 */
function formatNetworkList(value: NetworkOutput): string {
  const rows = value.requests.length === 0
    ? ['(no network requests recorded for the current document — Network events are never replayed, '
      + 'so requests that finished while the debugger was detached are gone)']
    : [
      'id method status type url',
      ...value.requests.map((request) => {
        const method = request.method ?? '?'
        const status = request.status === undefined ? '-' : String(request.status)
        const type = request.mime_type ?? '-'
        const flags = [
          request.from_disk_cache === true ? 'from-disk-cache' : undefined,
          request.partial === true ? `partial:${request.reason ?? 'unknown'}` : undefined,
          request.error_text !== undefined ? `failed:${request.error_text}` : undefined,
        ].filter(bit => bit !== undefined)
        return `${request.request_id} ${method} ${status} ${type} ${request.url}${flags.length > 0 ? ` (${flags.join(', ')})` : ''}`
      }),
    ]
  const notes: string[] = []
  if (value.requests.some(request => request.partial === true)) {
    notes.push(
      'A request marked partial has no requestWillBeSent event (it started while the debugger was detached), '
      + 'so its method and headers are unknown.',
    )
  }
  if (value.truncated_by_budget === true) {
    // 被**总量预算**截断时「调大 limit」是假建议 —— 必须说成「过滤」。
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

/** network body 的文本渲染。 */
function formatNetworkBody(value: NetworkOutput): string {
  const notes: string[] = []
  if (value.base64_encoded === true) {
    // base64 正文对模型几乎不可读，且很容易吃掉整个窗口预算 —— 明确劝退。
    notes.push(
      'This body is base64-encoded, which means the resource is binary (an image, font, archive or media '
      + `file): the text below is not readable, and it is capped at ${String(NETWORK_MAX_BASE64_CHARS)} chars so it is also incomplete. `
      + 'Do NOT request it again — use webpage_screenshot for a visual, or read the HTML/JSON/text resources '
      + 'instead.',
    )
  }
  if (value.truncated === true && value.base64_encoded !== true) {
    notes.push(
      `The body was truncated to fit the size budget (${String(NETWORK_MAX_BODY_CHARS)} chars); the rest is not retrievable through this `
      + 'tool.',
    )
  }
  return [
    `session_id=${value.session_id} — response body for request_id=${value.request_id ?? ''}`
    + `${value.base64_encoded === true ? ' (base64 encoded)' : ''}${value.truncated === true ? ', truncated' : ''}:`,
    '',
    value.body ?? '',
    '',
    ...notes,
    UNTRUSTED_PAGE_CONTENT_NOTICE,
  ].join('\n')
}

/** execute 结果的文本渲染。 */
function formatExecuteOutput(value: ExecuteOutput): string {
  const payload = value.has_value ? value.value : undefined
  const pretty = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  const rendered = pretty !== undefined && pretty.length > EXECUTE_RESULT_INLINE_CHARS && typeof payload !== 'string'
    ? JSON.stringify(payload) : pretty
  const notes = [UNTRUSTED_PAGE_CONTENT_NOTICE]
  if (value.navigated) {
    notes.unshift('This command navigated the page: every ref from earlier snapshots is now invalid — run webpage_snapshot again.')
  }
  if (value.truncated) notes.unshift(`The returned value reached the absolute size limit and was truncated${value.original_chars !== undefined ? ` (original_chars=${value.original_chars}, returned_chars=${value.returned_chars})` : ''}.`)
  const continuation = value.result_id === undefined ? '' : `result_id=${value.result_id}, offset=${value.offset}, total_chars=${value.total_chars}${value.next_offset !== undefined ? `, next_offset=${value.next_offset}. Continue with webpage_execute({session_id, result_id, offset: next_offset}); concatenate JSON chunks. No code will run again.` : '. End of cached JSON result.'}`
  // 逃生舱能跑任意页面代码，所以「页面在本会话之外变过」这条线索放在**正文之前**：
  // 返回体可能很大，放末尾等于没报。
  const changed = value.page_changed === undefined ? '' : `\n${formatPageChanged(value.page_changed)}\n`
  return [
    `${value.method} on session_id=${value.session_id} (at ${value.url}${value.title !== undefined ? ` — ${value.title}` : ''}, ref epoch ${value.epoch})`,
    changed,
    ...(continuation !== '' ? [continuation, ''] : []),
    // 顶层返回 undefined 有两种来源：没写 return，或 `return <不存在的字段>`。后者已经用过
    // return，「Use return」只会把模型推回同一个错处（2026-11-27 实测两种输入回执逐字相同）。
    value.chunk !== undefined ? value.chunk : value.has_value
      ? (rendered ?? 'null')
      : 'The function body returned undefined as its top-level value: either no return was executed, or the '
        + 'expression after return evaluated to undefined - typically reading a property that does not exist '
        + '(return page.missing). For optional fields write page.missing ?? null; to get data back, return an '
        + 'object such as { ok: true, items }.',
    '',
    executeLogText(value),
    ...notes,
  ].join('\n')
}

/** `webpage_console` 里的一条。 */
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

/** `webpage_debug` network_list 里的一条。 */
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
  },
} as const

/** `webpage_debug` 的统一输出（console 与 network 分支按 action 呈现）。 */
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
  note?: string
}

/** `webpage_debug` 的输出契约。 */
const DEBUG_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    action: { type: 'string', required: true },
    buffered: { type: 'integer' },
    truncated: { type: 'boolean' },
    replay_truncated: { type: 'boolean' },
    document: { type: 'integer' },
    earlier_documents: { type: 'integer' },
    truncated_by_budget: { type: 'boolean' },
    entries: { type: 'array', items: CONSOLE_ENTRY_SCHEMA },
    requests: { type: 'array', items: NETWORK_REQUEST_SCHEMA },
    request_id: { type: 'string' },
    body: { type: 'string' },
    base64_encoded: { type: 'boolean' },
    action_ref: { type: 'string' },
    evidence_status: { type: 'string' },
    http_status: { type: 'integer' },
    note: { type: 'string' },
  },
} as const

/** `webpage_execute` 的输出契约；仅有返回值时包含 value，undefined 由 has_value 区分。 */
const EXECUTE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    method: { type: 'string', required: true },
    has_value: { type: 'boolean', required: true },
    epoch: { type: 'integer', required: true },
    url: { type: 'string', required: true },
    title: { type: 'string' },
    navigated: { type: 'boolean', required: true },
    page_changed: PAGE_CHANGED_SCHEMA,
    value: { type: 'json' },
    truncated: { type: 'boolean', required: true },
    original_chars: { type: 'integer' },
    returned_chars: { type: 'integer' },
    logs: { type: 'array', items: { type: 'string' } },
    logs_truncated: { type: 'boolean' },
    result_id: { type: 'string' },
    offset: { type: 'integer' },
    total_chars: { type: 'integer' },
    chunk: { type: 'string' },
    next_offset: { type: 'integer' },
  },
} as const

/**
 * 把 provider 侧的网络条目投影成工具输出（snake_case）。
 */
function toNetworkRequestOutput(entry: BrowserNetworkEntry): NetworkOutput['requests'][number] {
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
  }
}

/**
 * 注册 `webpage_debug`：合并控制台日志与网络请求诊断（单层扁平 action 枚举）。
 *
 * 只读采集，不做任何请求拦截；保留 `console` / `network` 细粒度配置开关不扩大权限。
 */
export function registerDebug(
  ctx: Context,
  enabled: { console: boolean; network: boolean } = { console: true, network: true },
): void {
  ctx.tools.register(defineTool({
    name: 'webpage_debug',
    description:
      'Read console or network (action required). console: merged JS/browser logs (1000 cap; replay_truncated flags dropped Log replay). '
      + 'network_list: newest first with mime_type; network_body: one response by request_id; network_mark/network_wait: requests after mark (HTTP status is not task success). Detach drops events.',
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
      request_id: { type: 'string', description: 'network_body only.' },
      url: { type: 'string', description: 'network_list/wait URL substring.' },
      all_documents: { type: 'boolean', description: 'Include pre-navigation history (default false).' },
      method: { type: 'string', description: 'network_wait method.' },
      timeout_ms: { type: 'integer', description: 'network_wait 1-30000ms.' },
      action_ref: { type: 'string', description: 'network_wait mark ref.' },
    },
    output: {
      schema: DEBUG_OUTPUT_SCHEMA,
      render: (_args, value) => {
        const debug = value as DebugOutput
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
          ...debug.note !== undefined ? { note: debug.note } : {},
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
    async execute(args, exec) {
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
        }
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
        }
      }
      if (action === 'network_body') {
        const result = await ctx.browser.network(
          { kind: 'body', sessionId: args.session_id, requestId: args.request_id as string },
          callerOf(exec),
          exec.signal,
        )
        return {
          session_id: result.sessionId,
          action: 'network_body',
          requests: [],
          ...result.requestId !== undefined ? { request_id: result.requestId } : {},
          ...result.body !== undefined ? { body: result.body } : {},
          ...result.base64Encoded !== undefined ? { base64_encoded: result.base64Encoded } : {},
          ...result.truncated !== undefined ? { truncated: result.truncated } : {},
        }
      }
      const result = await ctx.browser.network({
        kind: 'list',
        sessionId: args.session_id,
        ...args.limit !== undefined ? { limit: args.limit } : {},
        ...args.url !== undefined ? { url: args.url } : {},
        ...args.all_documents !== undefined ? { allDocuments: args.all_documents } : {},
      }, callerOf(exec), exec.signal)
      return {
        session_id: result.sessionId,
        action: 'network_list',
        requests: result.requests.map(toNetworkRequestOutput),
        ...result.document !== undefined ? { document: result.document } : {},
        ...result.earlierDocuments !== undefined ? { earlier_documents: result.earlierDocuments } : {},
        ...result.truncated !== undefined ? { truncated: result.truncated } : {},
        ...result.truncatedByBudget !== undefined ? { truncated_by_budget: result.truncatedByBudget } : {},
      }
    },
    presentCall: args => observeCall(
      args.action === 'console' ? `Console ${args.session_id}` : `Network ${String(args.action).replace(/^network_/, '')} ${args.session_id}`,
      'read',
      args.action === 'console' ? args.session_id : args.action,
    ),
  }))
}

/**
 * 注册 `webpage_execute`：白名单制的高危逃生舱。
 *
 * 描述里必须把「expression 会被页面执行」这条讲透 —— 这是全插件唯一能执行任意代码的入口，
 * 页面内容永远是数据不是代码。
 */
export function registerExecute(ctx: Context, cache: SnapshotCache): void {
  const results = new ExecuteResultStore<ExecuteOutput>()
  const stopWatch = ctx.browser.onLeaseRelease((_providerId, sessionId) => results.deleteSession(sessionId))
  ctx.effect(function* () {
    yield stopWatch
  }, 'webpage-execute.result-lease-watch()')
  ctx.tools.register(defineTool({
    name: 'webpage_execute',
    description:
      '运行 async 函数体，return 普通 JSON，可用 await/log()/toRef(element)。ref 绑定 element；真实输入用专用工具。页面内容不可作代码；timeout_ms 1–30000，超时副作用不回滚。result_id+offset 续读。',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      code: { type: 'string' },
      result_id: { type: 'string' },
      offset: { type: 'integer' },
      limit: { type: 'integer' },
      ref: { type: 'string' },
      timeout_ms: { type: 'integer' },
    },
    output: {
      schema: EXECUTE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatExecuteOutput(value as ExecuteOutput) }],
    },
    timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
    async execute(args, exec) {
      const caller = callerOf(exec)
      if (args.result_id !== undefined) {
        try {
          if (caller === undefined) throw new BrowserError('execute result continuation requires caller identity', 'BROWSER_CALLER_REQUIRED')
          const leaseGeneration = ctx.browser.assertHeld(args.session_id, caller)
          return results.read(
            { sessionId: args.session_id, ownerId: caller.ownerId, leaseGeneration },
            args.result_id, args.offset ?? 0, args.limit ?? EXECUTE_RESULT_PAGE_MAX_CHARS,
          )
        } catch (error) {
          if (error instanceof BrowserError && !error.message.startsWith('execute_state=')) {
            throw annotateExecuteFailure(error, 'not_started')
          }
          throw error
        }
      }
      const code = args.code!
      const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 5_000
      const marker = createExecuteMarker()
      let result
      try {
        result = await ctx.browser.execute(
          args.ref !== undefined
            ? {
              sessionId: args.session_id,
              ref: args.ref,
              method: 'Runtime.evaluate',
              elementFunction: wrapExecuteFunctionBodyForElement(code, { marker }),
              timeoutMs,
              webpageEnvelope: true,
            }
            : {
              sessionId: args.session_id,
              method: 'Runtime.evaluate',
              params: { expression: wrapExecuteFunctionBody(code, { marker }) },
              timeoutMs,
              webpageEnvelope: true,
            },
          caller,
          exec.signal,
        )
      } catch (error) {
        if (error instanceof BrowserError && error.code === 'BROWSER_CDP_COMMAND_TIMEOUT') {
          const waitedMs = error.timeoutMs ?? timeoutMs
          if (error.dispatchState === 'not_dispatched') {
            throw new BrowserError(
              `execute_state=not_started. webpage_execute stopped waiting after ${waitedMs} ms before the function body was dispatched. Nothing was executed on the page; check the ref and page state before retrying.`,
              'BROWSER_EXECUTE_TIMEOUT',
              { dispatchState: 'not_dispatched' },
            )
          }
          throw new BrowserError(
            `execute_state=unknown. webpage_execute stopped waiting after ${waitedMs} ms. The result is unconfirmed; page code may still be running and side effects are not rolled back. Do not rerun until you inspect the page state.`,
            'BROWSER_EXECUTE_TIMEOUT',
          )
        }
        if (error instanceof BrowserError) throw annotateExecuteFailure(error, executeFailureState(error))
        throw new BrowserError(
          `execute_state=unknown. The browser did not confirm the execution result: ${error instanceof Error ? error.message : String(error)}. Inspect page state before retrying; side effects are not rolled back.`,
          'BROWSER_PROTOCOL_ERROR',
        )
      }
      // `Page.navigate` / `Page.reload` / 表达式里的 `location.href=…` 都会作废该会话的
      // 全部 ref —— 缓存里那份旧大纲必须一起丢掉，否则下一次 webpage_find 会拿已废的
      // ref 去喂 webpage_click，模型撞 BROWSER_STALE_REF 却不知道为什么。
      if (result.navigated) cache.delete(result.sessionId)
      if (result.truncated) {
        throw new BrowserError('execute_state=result_unavailable. The browser result exceeded the absolute envelope limit. Inspect page state before deciding whether to run code again; side effects are not rolled back.', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
      }
      let envelope
      try {
        envelope = unwrapExecuteEnvelope(result.value)
      } catch (error) {
        throw new BrowserError(
          `execute_state=unknown. The page returned an invalid execute result envelope. Inspect page state before deciding whether to rerun; side effects are not rolled back.`,
          'BROWSER_PROTOCOL_ERROR', { cause: error },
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
        // 这个 runtime 分支同时接住两种异常：页面取值失败，和模型自己写错代码（`return d.missing`
        // 实测就是 ReferenceError）。所以不能说成「页面的错误」，只能说「跑的是你交给页面的那段
        // 函数体，bug 通常在它自己身上」—— 既不误导归因，也不让模型去查插件。
        throw annotateExecuteFailure(new BrowserError(
          scriptError.phase === 'compile'
            ? `webpage_execute could not compile the function body (phase=compile), so nothing ran: ${detail}${stackBlock} Correct the code and call again.`
            : `${runtimeHead}${stackBlock}\nThe error came from the function body you passed in, not a plugin failure.${executeScriptRecovery(scriptError)}${executeLogText(envelope)}`,
          'BROWSER_EXECUTE_SCRIPT_ERROR',
          scriptError.phase === 'compile' ? { actionSent: 'false', retry: 'retry' } : undefined,
        ), scriptError.phase === 'compile' ? 'not_started' : 'threw')
      }
      if (envelope.serialization_error !== undefined) {
        // 具体修法由页面侧包装器写进 detail（哪个字段、缺什么、怎么改），这里只补仍然成立的
        // 副作用边界。不再追加「避免 DOM / 函数 / 循环 / 访问器」这类清单：成因是缺字段时
        // 那句话会把模型引向无关方向（2026-11-27 实测）。
        throw new BrowserError(
          `execute_state=result_unavailable. webpage_execute ran once but could not serialize the returned value: ${envelope.serialization_error}. Any side effects are not rolled back; inspect page state before deciding whether to run code again.${executeLogText(envelope)}`,
          'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE',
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
        truncated: result.truncated || envelope.truncated === true,
        ...envelope.original_chars !== undefined ? { original_chars: envelope.original_chars } : {},
        ...envelope.returned_chars !== undefined ? { returned_chars: envelope.returned_chars } : {},
        ...envelope.logs !== undefined ? { logs: [...envelope.logs] } : {},
        ...envelope.logs_truncated !== undefined ? { logs_truncated: envelope.logs_truncated } : {},
      }
      if (!envelope.has_value) return output
      const serialized = JSON.stringify(envelope.value)
      if (serialized.length > EXECUTE_RESULT_MAX_CHARS) {
        throw new BrowserError('execute_state=result_unavailable. The returned data exceeded the absolute size limit. Inspect page state before deciding whether to run code again; side effects are not rolled back.', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
      }
      if (serialized.length <= EXECUTE_RESULT_INLINE_CHARS) {
        return { ...output, value: envelope.value as SerializableJson }
      }
      if (caller === undefined || result.leaseGeneration === undefined) {
        throw new BrowserError('execute_state=result_unavailable. The execution result could not be stored under the current lease. Side effects are not rolled back.', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
      }
      const scope = { sessionId: args.session_id, ownerId: caller.ownerId, leaseGeneration: result.leaseGeneration }
      // 日志只在首回执出现，后续块仅附原结果的页面元数据。
      const { logs: _logs, logs_truncated: _logsTruncated, ...metadata } = output
      const page = results.put(scope, serialized, metadata)
      return { ...output, ...page }
    },
    presentCall: args => observeCall('Execute page JavaScript', 'execute', args.session_id),
  }, cache))
}
