import type { CdpConnection } from './protocol.ts'
import { isSensitiveFieldKey, redactMalformedJsonText, redactStructuredBody } from './network.ts'

export const CONSOLE_RING_CAPACITY = 1000

export const CONSOLE_TEXT_MAX_CHARS = 2_000

export const CONSOLE_RESULT_MAX_CHARS = 40_000

export interface ConsoleEntry {
  readonly level: string
  readonly text: string
  readonly timestamp: number
  readonly source: 'runtime' | 'log'
  readonly document: number
  readonly seq: number
}

export interface ConsoleReadOptions {
  readonly limit: number
  readonly level?: string | undefined
  readonly text?: string | undefined
  readonly allDocuments?: boolean | undefined
}

export interface ConsoleReadResult {
  readonly entries: readonly ConsoleEntry[]
  readonly truncated: boolean
  readonly buffered: number
  readonly document: number
  readonly earlierDocuments: number
  readonly truncatedByBudget: boolean
}

export function normalizeTimestamp(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return raw
  if (raw < 1e11) return raw * 1000
  if (raw < 1e14) return raw
  return raw / 1000
}

interface ConsoleApiParams {
  readonly type?: unknown
  readonly args?: unknown
  readonly executionContextId?: unknown
  readonly timestamp?: unknown
}

function stringify(value: unknown): string {
  try {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? String(value) : encoded
  } catch {
    return String(value)
  }
}

const CONSOLE_REDACT_HINT_RE = /password|passwd|pwd|secret|token|api[-_.[\]]*key|authorization|cookie|credential|private[-_.[\]]*key|bearer|basic|digest/i
const AUTH_HEADER_SCHEME_RE = /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|digest)\s+)(?:(?:[A-Za-z0-9_.-]+\s*=\s*(?:"[^"]*"|[^\s,]+)(?:,\s*)?)+|[^\s"',;)}]+)/gi
const DIGEST_CREDS_RE = /\b(Digest\s+)(?:[A-Za-z0-9_.-]+\s*=\s*(?:"[^"]*"|[^\s,]+)(?:,\s*)?)+/gi
const STANDALONE_SCHEME_RE = /\b([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])(\s+)([^\s"',;)}]+)/g
const CONSOLE_KV_RE = /(?<![A-Za-z0-9_"'])((?:'[^'\\]{1,128}'|[A-Za-z][A-Za-z0-9_.\[\]-]{0,63}))(\s*[=:]\s*)(?!(?:Bearer|Basic|Digest)\s+\[REDACTED\])('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\s,;&)}]+)/gi

// 独立于 annotations-core.cjs：不误伤 "bad token format" / "Bearer format docs"，并保留 JSON 引号结构。
function redactConsoleText(text: string): string {
  if (text.length === 0 || !CONSOLE_REDACT_HINT_RE.test(text)) return text
  const afterAuth = text
    .replace(AUTH_HEADER_SCHEME_RE, '$1[REDACTED]')
    .replace(DIGEST_CREDS_RE, '$1[REDACTED]')
    .replace(STANDALONE_SCHEME_RE, (match, scheme: string, sep: string, value: string) => {
      if (value === '[REDACTED]') return match
      const isBasic = scheme.toLowerCase() === 'basic'
      const looksLikeSecret = /[0-9._~+/=-]/.test(value)
        || (isBasic ? value.length >= 8 && /[a-z].*[A-Z]/.test(value) : value.length >= 16)
      return looksLikeSecret ? `${scheme}${sep}[REDACTED]` : match
    })
  const afterJson = redactMalformedJsonText(afterAuth).text
  return afterJson.replace(CONSOLE_KV_RE, (match, rawKey: string, sep: string, rawValue: string) => {
    const key = rawKey.startsWith("'") && rawKey.endsWith("'") ? rawKey.slice(1, -1) : rawKey
    if (!isSensitiveFieldKey(key)) return match
    const quote = rawValue[0] === '"' || rawValue[0] === "'" ? rawValue[0] : ''
    return `${rawKey}${sep}${quote}[REDACTED]${quote}`
  })
}

function formatRemoteObject(arg: unknown): string {
  if (typeof arg !== 'object' || arg === null) return String(arg)
  const record = arg as Record<string, unknown>
  const value = record['value']
  if (value !== undefined) {
    if (typeof value === 'string') return value
    if (typeof value === 'object') {
      const encoded = stringify(value)
      return value === null ? encoded : redactStructuredBody(encoded, 'application/json').text
    }
    return String(value)
  }
  const description = record['description']
  if (typeof description === 'string') return description
  const type = record['type']
  return typeof type === 'string' ? type : 'undefined'
}

function clip(text: string): string {
  return text.length <= CONSOLE_TEXT_MAX_CHARS
    ? text
    : `${text.slice(0, CONSOLE_TEXT_MAX_CHARS)}…[truncated ${text.length - CONSOLE_TEXT_MAX_CHARS} chars]`
}

export class ConsoleCollector {
  private readonly connection: CdpConnection
  private readonly entries: ConsoleEntry[] = []
  private readonly watermarks = new Map<string, number>()
  private readonly notices = new Set<string>()
  private readonly unsubscribes: (() => void)[] = []
  private replayTruncated = false
  private document = 0
  private nextSeq = 0

  constructor(connection: CdpConnection) {
    this.connection = connection
    this.unsubscribes.push(connection.on('Runtime.consoleAPICalled', params => this.onConsoleApi(params)))
    this.unsubscribes.push(connection.on('Runtime.exceptionThrown', params => this.onExceptionThrown(params)))
    this.unsubscribes.push(connection.on('Log.entryAdded', params => this.onLogEntry(params)))
  }

  get buffered(): number {
    return this.entries.length
  }

  get truncatedReplay(): boolean {
    return this.replayTruncated
  }

  get currentDocument(): number {
    return this.document
  }

  noteNavigation(): void {
    this.document += 1
  }

  async refresh(options: { signal?: AbortSignal | undefined; timeoutMs: number }): Promise<void> {
    await this.connection.send('Runtime.enable', {}, options)
    await this.connection.send('Log.enable', {}, options)
  }

  read(options: ConsoleReadOptions): ConsoleReadResult {
    const level = options.level?.toLowerCase()
    const text = options.text?.toLowerCase()
    const allDocuments = options.allDocuments === true
    const matched: ConsoleEntry[] = []
    let total = 0
    let earlierDocuments = 0
    let chars = 0
    let truncatedByBudget = false
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index]
      if (entry === undefined) continue
      if (entry.document !== this.document && !allDocuments) {
        earlierDocuments += 1
        continue
      }
      if (level !== undefined && entry.level.toLowerCase() !== level) continue
      if (text !== undefined && !entry.text.toLowerCase().includes(text)) continue
      total += 1
      if (matched.length >= options.limit) continue
      if (matched.length > 0 && chars >= CONSOLE_RESULT_MAX_CHARS) {
        truncatedByBudget = true
        continue
      }
      matched.push(entry)
      chars += entry.text.length
    }
    return {
      entries: matched,
      truncated: total > matched.length,
      buffered: this.entries.length,
      document: this.document,
      earlierDocuments,
      truncatedByBudget,
    }
  }

  dispose(): void {
    for (const off of this.unsubscribes) off()
    this.unsubscribes.length = 0
  }

  private accept(entry: Omit<ConsoleEntry, 'document' | 'seq'>, bucket: string): void {
    const { timestamp } = entry
    // timestamp 为 0 的合成条目（重放补齐/截断提示）必须绕过高水位，否则会被当成旧消息丢弃。
    if (timestamp > 0) {
      const watermark = this.watermarks.get(bucket)
      if (watermark !== undefined && timestamp <= watermark) return
      this.watermarks.set(bucket, watermark === undefined ? timestamp : Math.max(watermark, timestamp))
    } else {
      const key = `${this.document}\u0000${bucket}\u0000${entry.text}`
      if (this.notices.has(key)) return
      this.notices.add(key)
      this.replayTruncated = true
    }
    this.entries.push({ ...entry, document: this.document, seq: ++this.nextSeq })
    if (this.entries.length > CONSOLE_RING_CAPACITY) {
      this.entries.splice(0, this.entries.length - CONSOLE_RING_CAPACITY)
    }
  }

  private onExceptionThrown(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const record = params as Record<string, unknown>
    const detailsRaw = record['exceptionDetails']
    if (typeof detailsRaw !== 'object' || detailsRaw === null) return
    const details = detailsRaw as Record<string, unknown>
    const contextId = typeof details['executionContextId'] === 'number' ? details['executionContextId'] : -1
    const timestamp = typeof record['timestamp'] === 'number' ? normalizeTimestamp(record['timestamp']) : Date.now()
    const exception = details['exception']
    const detailText = typeof details['text'] === 'string' && details['text'].length > 0 ? details['text'] : undefined
    let exceptionText: string | undefined
    if (typeof exception === 'object' && exception !== null) {
      const excRecord = exception as Record<string, unknown>
      if (typeof excRecord['description'] === 'string' && excRecord['description'].length > 0) {
        exceptionText = excRecord['description']
      } else if (excRecord['value'] !== undefined) {
        const formatted = formatRemoteObject(exception)
        exceptionText = detailText !== undefined && !formatted.includes(detailText)
          ? `${detailText}: ${formatted}`
          : formatted
      }
    }
    const baseText = exceptionText ?? detailText ?? 'Uncaught exception'
    const url = typeof details['url'] === 'string' && details['url'].length > 0 ? details['url'] : undefined
    const lineNumber = typeof details['lineNumber'] === 'number' && Number.isFinite(details['lineNumber'])
      ? details['lineNumber'] + 1
      : undefined
    const location = url !== undefined && !baseText.includes(url)
      ? ` (${url}${lineNumber !== undefined ? `:${String(lineNumber)}` : ''})`
      : ''
    // 必须在 clip() 之前脱敏，避免超长文本在截断边界泄露敏感值前缀。
    this.accept({ level: 'error', text: clip(redactConsoleText(`${baseText}${location}`)), timestamp, source: 'runtime' }, `rt:${contextId}:exception`)
  }

  private onConsoleApi(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const record = params as ConsoleApiParams
    const type = typeof record.type === 'string' ? record.type : 'log'
    const contextId = typeof record.executionContextId === 'number' ? record.executionContextId : -1
    const timestamp = typeof record.timestamp === 'number' ? normalizeTimestamp(record.timestamp) : Date.now()
    const args = Array.isArray(record.args) ? record.args : []
    const text = clip(redactConsoleText(args.map(formatRemoteObject).join(' ')))
    this.accept({ level: type, text, timestamp, source: 'runtime' }, `rt:${contextId}:${type}`)
  }

  private onLogEntry(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const entry = (params as { entry?: unknown }).entry
    if (typeof entry !== 'object' || entry === null) return
    const record = entry as Record<string, unknown>
    const source = typeof record['source'] === 'string' ? record['source'] : 'other'
    const level = typeof record['level'] === 'string' ? record['level'] : 'info'
    const rawText = typeof record['text'] === 'string' ? record['text'] : ''
    const timestamp = typeof record['timestamp'] === 'number' ? normalizeTimestamp(record['timestamp']) : Date.now()
    this.accept({ level, text: clip(redactConsoleText(rawText)), timestamp, source: 'log' }, `log:${source}`)
  }
}
