import { createHash } from 'node:crypto'
import type {
  GatewayAttribution,
  GatewayEventRecord,
  GatewayEventStatus,
  GatewayEventView,
} from './types.ts'

export const GATEWAY_HISTORY_LIMIT = 500
const SOURCE_NAME_LIMIT = 32
const ERROR_MESSAGE_LIMIT = 400
const SUMMARY_LIMIT = 160
const TAB_LIMIT = 64
const URL_LIMIT = 200
export const RECORD_INTENT_LIMIT = 120

function clipCodePoints(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length <= limit ? text : chars.slice(0, limit).join('')
}

function cleanSingleLine(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** 意图是人工/Agent 提交的 Why，最多 120 字符；写入前统一清掉控制字符、凭据样式片段与 URL 查询串。 */
export function sanitizeIntent(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined
  let text = cleanSingleLine(input)
  text = text.replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s]*/giu, '$1?[redacted]')
  text = text.replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|cookie|authorization)\s*[=:]\s*\S+/giu, '$1=[redacted]')
  text = text.replace(/\bBearer\s+\S+/giu, 'Bearer [redacted]')
  text = text.replace(/\b(set-cookie|cookie)\s*:\s*[^;]+/giu, '$1=[redacted]')
  text = clipCodePoints(text.trim(), RECORD_INTENT_LIMIT).trim()
  return text.length === 0 ? undefined : text
}

/** 去掉 query、fragment 与凭据，只保留 origin + pathname（about: 仅保留协议与路径）。 */
export function sanitizeEventUrl(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.trim() === '') return undefined
  try {
    const url = new URL(input)
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'file:' && url.protocol !== 'about:') return undefined
    const value = url.protocol === 'about:' ? `${url.protocol}${url.pathname}` : `${url.origin}${url.pathname}`
    return Array.from(value).slice(0, URL_LIMIT).join('')
  } catch {
    return undefined
  }
}

export function sanitizeSourceName(input: unknown): string {
  const raw = typeof input === 'string' ? input : 'client'
  // 只保留可见字符，去掉控制字符和可能混淆的格式字符，再按长度截断。
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/gu, '')
    .replace(/\s+/gu, ' ').trim()
  const text = cleaned.length === 0 ? 'client' : cleaned
  return text.length <= SOURCE_NAME_LIMIT ? text : text.slice(0, SOURCE_NAME_LIMIT)
}

export function shortSessionId(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest()
  const value = digest.readUInt32BE(0) % 36 ** 3
  return value.toString(36).toUpperCase().padStart(3, '0')
}

export function sanitizeTabId(input: unknown): string {
  if (typeof input !== 'string' && typeof input !== 'number') return '-'
  const raw = String(input).replace(/[^A-Za-z0-9._-]/gu, '')
  if (raw.length === 0) return '-'
  const text = raw.length <= TAB_LIMIT ? raw : raw.slice(0, TAB_LIMIT)
  return text.startsWith('t') ? `#${text.slice(1)}` : `#${text}`
}

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
}

export function sanitizeSummary(tool: string, args: Record<string, unknown>): string {
  const safeTool = tool.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 48)
  const enumField = (key: string): string | undefined => {
    const value = args[key]
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,24}$/u.test(value) ? value : undefined
  }
  const action = enumField('action')
  const scope = enumField('scope')
  const history = enumField('history')
  const view = enumField('view')
  const mode = enumField('mode')
  const help = enumField('help')
  const exportAs = enumField('export_as')
  const hasResultId = typeof args['result_id'] === 'string' && args['result_id'].length > 0
  const hasCode = typeof args['code'] === 'string'
  const execKind = safeTool === 'webpage_execute' && help === undefined
    ? hasResultId
      ? (hasCode ? 'query_cache' : 'read_chunk')
      : mode === undefined
        ? 'page'
        : undefined
    : undefined
  const lod = typeof args['lod'] === 'number' && Number.isInteger(args['lod']) && args['lod'] >= 0 && args['lod'] <= 2
    ? `lod=${String(args['lod'])}`
    : undefined
  const timeMs = typeof args['time_ms'] === 'number' && Number.isFinite(args['time_ms']) && args['time_ms'] >= 0
    ? `time=${String(Math.round(args['time_ms']))}ms`
    : undefined
  const newTab = args['new_tab'] === true ? 'new_tab' : undefined
  const observe = args['observe'] === true ? 'observe' : undefined
  const scroll = (safeTool === 'webpage_element' || safeTool === 'webpage_snapshot') && args['scroll'] === true ? 'scroll' : undefined
  const batchClose = Array.isArray(args['session_ids']) && args['session_ids'].length > 0
    ? `batch=${String(args['session_ids'].length)}`
    : undefined
  const hasRef = typeof args['ref'] === 'string' && /^(ref:)?e[0-9]+$/u.test(args['ref'])
  const region = typeof args['region_ref'] === 'string'
  const pieces = [
    safeTool,
    ...(action === undefined ? [] : [action]),
    ...(scope === undefined ? [] : [scope]),
    ...(lod === undefined ? [] : [lod]),
    ...(history === undefined ? [] : [history]),
    ...(view === undefined ? [] : [view]),
    ...(execKind === undefined ? [] : [execKind]),
    ...(mode === undefined ? [] : [mode]),
    ...(help === undefined ? [] : [`help=${help}`]),
    ...(exportAs === undefined ? [] : [`export=${exportAs}`]),
    ...(newTab === undefined ? [] : [newTab]),
    ...(observe === undefined ? [] : [observe]),
    ...(scroll === undefined ? [] : [scroll]),
    ...(batchClose === undefined ? [] : [batchClose]),
    ...(timeMs === undefined ? [] : [timeMs]),
    ...(hasRef ? ['ref'] : []),
    ...(region ? ['region_ref'] : []),
  ]
  // 专门不记录 URL 参数、脚本、表单值、文件路径或原始返回。
  return clip(pieces.join(' '), SUMMARY_LIMIT)
}

export function sanitizeErrorMessage(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined
  let text = input.replace(/file:\/\/\/[^\s"'<>]+/giu, '[path]')
  text = text.replace(/https?:\/\/[^\s"'<>]+/giu, '[url]')
  text = text.replace(/[A-Za-z]:[\\/][^\s"'<>]+/gu, '[path]')
  text = text.replace(/\\\\[^\s"'<>]+/gu, '[path]')
  text = text.replace(/\b(base64|password|passwd|pwd|secret|token|api[_-]?key|cookie|authorization|bearer)\s*[=:]\s*\S+/giu, '$1=[redacted]')
  text = text.replace(/\bBearer\s+\S+/giu, 'Bearer [redacted]')
  text = text.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim()
  if (text.length === 0) return undefined
  return clip(text, ERROR_MESSAGE_LIMIT)
}

export class GatewayEventStore {
  readonly bootId: string
  private seq = 0
  private version = 0
  private attributionSignature = '{}'
  private readonly running = new Map<string, GatewayEventRecord>()
  private readonly history: GatewayEventRecord[] = []
  private truncated = false
  private readonly attribution = new Map<string, GatewayAttribution>()

  constructor(bootId: string) {
    this.bootId = bootId
  }

  nextSeq(): number {
    this.seq += 1
    return this.seq
  }

  currentVersion(): number {
    return this.version
  }

  start(input: {
    readonly requestId: string
    readonly source: string
    readonly sessionShort: string
    readonly tab: string
    readonly tool: string
    readonly time: number
    readonly summary: string
    readonly url?: string
    readonly intent?: string
  }): GatewayEventRecord {
    const url = sanitizeEventUrl(input.url)
    const intent = sanitizeIntent(input.intent)
    const record: GatewayEventRecord = {
      bootId: this.bootId,
      seq: this.nextSeq(),
      requestId: input.requestId,
      source: sanitizeSourceName(input.source),
      sessionShort: input.sessionShort,
      tab: input.tab,
      tool: input.tool,
      time: input.time,
      status: 'running',
      summary: input.summary,
      ...(url === undefined ? {} : { url }),
      ...(intent === undefined ? {} : { intent }),
    }
    this.running.set(input.requestId, record)
    this.version += 1
    return record
  }

  finish(requestId: string, patch: {
    readonly status: GatewayEventStatus
    readonly finishedAt: number
    readonly tab?: string
    readonly url?: string
    readonly dispatchState?: GatewayEventRecord['dispatchState']
    readonly errorCode?: string
    readonly errorMessage?: string
    readonly recovery?: string
    readonly executeState?: string
  }): GatewayEventRecord | undefined {
    const current = this.running.get(requestId)
    if (current === undefined) return undefined
    this.running.delete(requestId)
    const sanitizedMessage = patch.errorMessage === undefined ? undefined : sanitizeErrorMessage(patch.errorMessage)
    const sanitizedUrl = patch.url === undefined ? undefined : sanitizeEventUrl(patch.url)
    const finished: GatewayEventRecord = {
      ...current,
      ...(patch.tab !== undefined && patch.tab !== '-' ? { tab: patch.tab } : {}),
      ...(sanitizedUrl === undefined ? {} : { url: sanitizedUrl }),
      status: patch.status,
      finishedAt: patch.finishedAt,
      durationMs: Math.max(0, patch.finishedAt - current.time),
      ...(patch.dispatchState === undefined ? {} : { dispatchState: patch.dispatchState }),
      ...(patch.errorCode === undefined ? {} : { errorCode: patch.errorCode }),
      ...(sanitizedMessage === undefined ? {} : { errorMessage: sanitizedMessage }),
      ...(patch.recovery === undefined ? {} : { recovery: clip(patch.recovery, ERROR_MESSAGE_LIMIT) }),
      ...(patch.executeState === undefined ? {} : { executeState: patch.executeState }),
    }
    this.history.push(finished)
    if (this.history.length > GATEWAY_HISTORY_LIMIT) {
      this.history.splice(0, this.history.length - GATEWAY_HISTORY_LIMIT)
      this.truncated = true
    }
    this.version += 1
    return finished
  }

  cancelAllRunning(): void {
    for (const record of [...this.running.values()]) {
      this.finish(record.requestId, { status: 'unknown', finishedAt: Date.now(), dispatchState: 'unknown' })
    }
  }

  setAttribution(map: ReadonlyMap<string, GatewayAttribution>): void {
    const next = new Map<string, GatewayAttribution>()
    for (const [tabId, value] of map) {
      if (!/^[A-Za-z0-9._-]{1,64}$/u.test(tabId)) continue
      next.set(tabId, {
        source: sanitizeSourceName(value.source),
        sessionShort: value.sessionShort.slice(0, 8),
      })
    }
    const obj: Record<string, GatewayAttribution> = {}
    for (const [tabId, value] of next) obj[tabId] = value
    const sig = JSON.stringify(obj)
    if (sig === this.attributionSignature) return
    this.attributionSignature = sig
    this.attribution.clear()
    for (const [tabId, value] of next) this.attribution.set(tabId, value)
    this.version += 1
  }

  view(enabled: boolean, connected: boolean): GatewayEventView {
    const events = [...this.history]
    events.push(...this.running.values())
    const sorted = events.sort((a, b) => b.time - a.time || b.seq - a.seq)
    const attribution: Record<string, GatewayAttribution> = {}
    for (const [tabId, value] of this.attribution) attribution[tabId] = value
    return {
      enabled,
      connected,
      bootId: this.bootId,
      seq: this.seq,
      running: this.running.size,
      maxHistory: GATEWAY_HISTORY_LIMIT,
      truncated: this.truncated,
      updatedAt: Date.now(),
      events: sorted,
      attribution,
    }
  }
}
