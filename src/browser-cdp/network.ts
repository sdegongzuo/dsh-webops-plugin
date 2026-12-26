import { BrowserError } from '../browser/types.ts'
import { redactUrl } from '../browser/annotations-core.cjs'
import type { CdpConnection } from './protocol.ts'

export const NETWORK_TABLE_CAPACITY = 500

export const NETWORK_MAX_BODY_CHARS = 20_000

export const NETWORK_MAX_BASE64_CHARS = 2_000

export const NETWORK_LIST_MAX_CHARS = 40_000

// 条数上限挡不住 data:/超长 query URL，存储侧另设 URL 总字符预算。
export const NETWORK_TABLE_MAX_URL_CHARS = 2_000_000

export const NETWORK_MAX_POST_DATA_CHARS = 8_000

export const NETWORK_MAX_HEADERS = 40

export const NETWORK_MAX_HEADER_VALUE_CHARS = 500

const SENSITIVE_HEADER_RE = /(?:^|[-_])(auth|authorization|cookie|token|secret|api[-_]?key|session[-_]?id|credential|passwd|password)(?:$|[-_])/i
const SENSITIVE_FIELD_RE = /(?:^|[-_])(password|passwd|pwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|authorization|cookie|credential|client[-_]?secret|private[-_]?key)(?:$|[-_])/i
// 仅豁免精确归一化的分页游标与计数业务键，避免误伤 pageToken/tokenCount 同时不放行任何鉴权 token 变体。
const NON_SENSITIVE_TOKEN_KEYS = new Set([
  'page_token',
  'next_page_token',
  'prev_page_token',
  'previous_page_token',
  'token_count',
  'tokens_count',
  'max_tokens',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cached_tokens',
  'input_tokens',
  'output_tokens',
])
// 粗筛覆盖 SENSITIVE_FIELD_RE 所有词根，避免对无敏感键的大 JSON / scriptBody 做无谓解析或拷贝。
const MAYBE_SENSITIVE_KEY_HINT_RE = /password|passwd|pwd|secret|token|api[-_.[\]]*key|authorization|cookie|credential|private[-_.[\]]*key/i
const MALFORMED_JSON_KV_RE = /"([^"\\]{1,128})"\s*:\s*("(?:\\.|[^"\\])*"|"(?:\\.|[^"\\])*$|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/g
const FORM_URLENCODED_HEURISTIC_RE = /^[^=\s&]+=[^&]*(?:&[^=\s&]+=[^&]*)*$/

function normalizeKeyForRedaction(key: string): string {
  return key
    .replace(/[.\[\]]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
}

export function isSensitiveFieldKey(key: string): boolean {
  const normalized = normalizeKeyForRedaction(key)
  if (NON_SENSITIVE_TOKEN_KEYS.has(normalized.toLowerCase().replace(/-/g, '_'))) return false
  return SENSITIVE_FIELD_RE.test(normalized)
}

function firstNonWhitespaceChar(raw: string): string {
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i)
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13 && ch !== 0xfeff) return raw[i]!
  }
  return ''
}

// 畸形 JSON 无法解析时按敏感键名就地脱敏，避免回落成明文；已脱敏占位符跳过以保持幂等与 changed 精确。
export function redactMalformedJsonText(raw: string): { text: string; changed: boolean } {
  let changed = false
  const text = raw.replace(
    MALFORMED_JSON_KV_RE,
    (match, key: string, value: string) => {
      if (!isSensitiveFieldKey(key)) return match
      if (/^"(?:(?:Bearer|Basic|Digest) )?\[REDACTED\]"$/i.test(value)) return match
      changed = true
      return `"${key}":"[REDACTED]"`
    },
  )
  return { text, changed }
}

function readContentType(headers: unknown): string | undefined {
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) return undefined
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === 'content-type' && typeof value === 'string') return value
  }
  return undefined
}

// 仅在 JSON.parse 产出的新对象上就地修改并返回是否发生替换，未命中时外层可直接原样返回 raw 保证逐字节不变。
function redactJsonInPlace(value: unknown, depth = 0): boolean {
  if (depth > 16 || value === null || typeof value !== 'object') return false
  let changed = false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (redactJsonInPlace(value[i], depth + 1)) changed = true
    }
    return changed
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (isSensitiveFieldKey(key)) {
      record[key] = '[REDACTED]'
      changed = true
    } else if (redactJsonInPlace(record[key], depth + 1)) {
      changed = true
    }
  }
  return changed
}

function redactFormUrlEncoded(raw: string): { text: string; changed: boolean } {
  try {
    const params = new URLSearchParams(raw)
    const parts: string[] = []
    let changed = false
    for (const [key, value] of params.entries()) {
      if (isSensitiveFieldKey(key)) {
        changed = true
        parts.push(`${encodeURIComponent(key)}=[REDACTED]`)
      } else {
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      }
    }
    return changed ? { text: parts.join('&'), changed: true } : { text: raw, changed: false }
  } catch {
    return { text: raw, changed: false }
  }
}

export function redactStructuredBody(raw: string, contentType?: string): { text: string; changed: boolean } {
  if (raw.length === 0) return { text: raw, changed: false }
  const ct = (contentType ?? '').toLowerCase()
  const first = firstNonWhitespaceChar(raw)
  const isJsonStart = first === '{' || first === '['
  const isJsonContent = ct.includes('json')
  const isFormContent = ct.includes('application/x-www-form-urlencoded')
  const isFormCandidate = isFormContent || (ct.length === 0 && raw.includes('='))
  if (!isJsonStart && !isJsonContent && !isFormCandidate) return { text: raw, changed: false }
  if (!MAYBE_SENSITIVE_KEY_HINT_RE.test(raw) && !((isJsonStart || isJsonContent) && raw.includes('\\u'))) {
    return { text: raw, changed: false }
  }
  if (isJsonStart) {
    try {
      const parsed = JSON.parse(raw)
      return redactJsonInPlace(parsed)
        ? { text: JSON.stringify(parsed), changed: true }
        : { text: raw, changed: false }
    } catch {
      return redactMalformedJsonText(raw)
    }
  }
  if (isJsonContent) {
    return redactMalformedJsonText(raw)
  }
  if (isFormContent || FORM_URLENCODED_HEURISTIC_RE.test(raw.trim())) {
    return redactFormUrlEncoded(raw)
  }
  return { text: raw, changed: false }
}

export function formatResponseHeadersSummary(headers: Readonly<Record<string, string>> | undefined, maxChars = 600): string {
  if (headers === undefined) return ''
  const entries = Object.entries(headers)
  if (entries.length === 0) return ''
  const priority = (k: string): number => {
    const lk = k.toLowerCase()
    if (lk === 'content-type' || lk === 'cache-control' || lk === 'location' || lk === 'retry-after') return 0
    if (lk.startsWith('x-')) return 1
    return 2
  }
  const sorted = [...entries].sort((a, b) => priority(a[0]) - priority(b[0]) || a[0].localeCompare(b[0]))
  const parts: string[] = []
  let used = 0
  for (const [k, v] of sorted) {
    const piece = `${k}: ${v}`
    const nextLen = used + (parts.length > 0 ? 2 : 0) + piece.length
    if (parts.length > 0 && nextLen > maxChars) break
    parts.push(piece.slice(0, maxChars))
    used = nextLen
  }
  return parts.length > 0 ? ` Response headers: {${parts.join('; ')}}.` : ''
}

export function redactHeaders(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key) continue
    if (count >= NETWORK_MAX_HEADERS) break
    if (SENSITIVE_HEADER_RE.test(normalizeKeyForRedaction(key))) {
      out[key] = '[REDACTED]'
    } else {
      const text = Array.isArray(value) ? value.map(String).join(', ') : String(value ?? '')
      out[key] = text.length <= NETWORK_MAX_HEADER_VALUE_CHARS
        ? text
        : `${text.slice(0, NETWORK_MAX_HEADER_VALUE_CHARS)}…`
    }
    count += 1
  }
  return count > 0 ? out : undefined
}

export function redactPostData(raw: string, contentType?: string): { text: string; truncated: boolean } {
  const redacted = redactStructuredBody(raw, contentType).text
  if (redacted.length <= NETWORK_MAX_POST_DATA_CHARS) {
    return { text: redacted, truncated: false }
  }
  return {
    text: `${redacted.slice(0, NETWORK_MAX_POST_DATA_CHARS)}\n…[truncated ${redacted.length - NETWORK_MAX_POST_DATA_CHARS} chars]`,
    truncated: true,
  }
}

export interface NetworkEntry {
  readonly ts?: number
  readonly resourceType?: string
  readonly requestId: string
  readonly method?: string
  readonly url: string
  readonly status?: number
  readonly mimeType?: string
  readonly fromDiskCache?: boolean
  readonly partial?: boolean
  readonly reason?: string
  readonly errorText?: string
  readonly document: number
  readonly seq: number
  readonly phase: 'started' | 'headers' | 'finished' | 'failed'
  readonly hasPostData?: boolean
  readonly requestHeaders?: Readonly<Record<string, string>>
  readonly responseHeaders?: Readonly<Record<string, string>>
  readonly postData?: string
  readonly postDataTruncated?: boolean
}

export interface NetworkBodyResult {
  readonly body: string
  readonly base64Encoded: boolean
  readonly truncated: boolean
  readonly method?: string
  readonly url?: string
  readonly status?: number
  readonly requestHeaders?: Readonly<Record<string, string>>
  readonly responseHeaders?: Readonly<Record<string, string>>
  readonly postData?: string
  readonly postDataTruncated?: boolean
}

interface LoadingFailedParams {
  readonly requestId?: unknown
  readonly errorText?: unknown
}

interface MutableEntry {
  ts?: number
  resourceType?: string
  requestId: string
  method?: string
  url: string
  status?: number
  mimeType?: string
  fromDiskCache?: boolean
  partial?: boolean
  reason?: string
  errorText?: string
  document?: number
  seq?: number
  phase?: NetworkEntry['phase']
  hasPostData?: boolean
  requestHeaders?: Readonly<Record<string, string>>
  responseHeaders?: Readonly<Record<string, string>>
  postData?: string
  postDataTruncated?: boolean
}

export interface NetworkListResult {
  readonly requests: readonly NetworkEntry[]
  readonly document: number
  readonly earlierDocuments: number
  readonly truncated: boolean
  readonly truncatedByBudget: boolean
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' ? value : undefined
}

// 只读采集边界：禁止 Fetch.enable，以及会跨 client 覆盖的 emulateNetworkConditions / setExtraHTTPHeaders。
export class NetworkCollector {
  private readonly connection: CdpConnection
  private readonly requests = new Map<string, NetworkEntry>()
  private urlChars = 0
  private readonly unsubscribes: (() => void)[] = []
  private document = 0
  private seq = 0
  private evictedThrough = 0
  private readonly inflightIds = new Set<string>()

  constructor(connection: CdpConnection) {
    this.connection = connection
    this.unsubscribes.push(connection.on('Network.requestWillBeSent', params => this.onRequest(params)))
    this.unsubscribes.push(connection.on('Network.responseReceived', params => this.onResponse(params)))
    this.unsubscribes.push(connection.on('Network.loadingFinished', params => this.onFinished(params)))
    this.unsubscribes.push(connection.on('Network.loadingFailed', params => this.onFailed(params)))
  }

  get inflight(): number {
    return this.inflightIds.size
  }

  get size(): number {
    return this.requests.size
  }

  async refresh(options: { signal?: AbortSignal | undefined; timeoutMs: number }): Promise<void> {
    await this.connection.send('Network.enable', {}, options)
  }

  get currentDocument(): number {
    return this.document
  }

  noteNavigation(): void {
    this.document += 1
  }

  mark(): { seq: number; document: number } {
    return { seq: this.seq, document: this.document }
  }

  entries(): readonly NetworkEntry[] {
    return [...this.requests.values()]
  }

  get evictedThroughSeq(): number {
    return this.evictedThrough
  }

  list(limit: number, urlFilter?: string | undefined, allDocuments = false): NetworkListResult {
    const needle = urlFilter?.toLowerCase()
    const requests: NetworkEntry[] = []
    let earlierDocuments = 0
    let chars = 0
    let truncated = false
    let truncatedByBudget = false
    const values = [...this.requests.values()]
    for (let index = values.length - 1; index >= 0; index -= 1) {
      const entry = values[index]
      if (entry === undefined) continue
      if (entry.document !== this.document && !allDocuments) {
        earlierDocuments += 1
        continue
      }
      if (needle !== undefined && !entry.url.toLowerCase().includes(needle)) continue
      if (requests.length >= limit) {
        truncated = true
        break
      }
      if (requests.length > 0 && chars >= NETWORK_LIST_MAX_CHARS) {
        truncated = true
        truncatedByBudget = true
        break
      }
      requests.push(entry)
      chars += entry.url.length
    }
    return { requests, document: this.document, earlierDocuments, truncated, truncatedByBudget }
  }

  get(requestId: string): NetworkEntry | undefined {
    return this.requests.get(requestId)
  }

  async body(requestId: string, options: { signal?: AbortSignal | undefined; timeoutMs: number }, scriptBody = false): Promise<NetworkBodyResult> {
    let response: { body?: unknown; base64Encoded?: unknown }
    try {
      response = await this.connection.send<{ body?: unknown; base64Encoded?: unknown }>(
        'Network.getResponseBody',
        { requestId },
        options,
      )
    } catch (error: unknown) {
      if (error instanceof BrowserError && /No (?:data found for resource|resource) with given identifier/i.test(error.message)) {
        const entry = this.requests.get(requestId)
        const statusNote = entry?.status !== undefined ? ` (status ${String(entry.status)})` : ''
        const headersNote = formatResponseHeadersSummary(entry?.responseHeaders)
        throw new BrowserError(
          `Response body is unavailable for requestId="${requestId}"${statusNote}: the browser did not retain or consume this response body (common with Cache-Control: no-store, unconsumed fetch()/stream bodies, redirects, or evicted entries).${headersNote}`,
          'BROWSER_NETWORK_BODY_UNAVAILABLE',
          { cause: error, retry: 'never' },
        )
      }
      throw error
    }
    const rawBody = typeof response.body === 'string' ? response.body : ''
    const base64Encoded = response.base64Encoded === true
    const entry = this.requests.get(requestId)
    // 先按完整响应体脱敏再按 cap 截断，避免长响应在截断边界泄露敏感值前缀。
    const body = base64Encoded
      ? rawBody
      : redactStructuredBody(rawBody, readContentType(entry?.responseHeaders) ?? entry?.mimeType).text
    const cap = scriptBody ? 14_000_000 : base64Encoded ? NETWORK_MAX_BASE64_CHARS : NETWORK_MAX_BODY_CHARS
    const truncated = body.length > cap
    const outBody = truncated ? `${body.slice(0, cap)}\n…[truncated ${body.length - cap} chars]` : body
    let postData = entry?.postData
    let postDataTruncated = entry?.postDataTruncated
    if (entry?.hasPostData === true && postData === undefined) {
      try {
        const fetched = await this.connection.send<{ postData?: unknown }>(
          'Network.getRequestPostData',
          { requestId },
          options,
        )
        if (typeof fetched.postData === 'string') {
          const redacted = redactPostData(fetched.postData, readContentType(entry.requestHeaders))
          postData = redacted.text
          postDataTruncated = redacted.truncated
        }
      } catch {
      }
    }
    return {
      body: outBody,
      base64Encoded,
      truncated,
      ...entry?.method !== undefined ? { method: entry.method } : {},
      ...entry !== undefined && entry.url.length > 0 ? { url: entry.url } : {},
      ...entry?.status !== undefined ? { status: entry.status } : {},
      ...entry?.requestHeaders !== undefined ? { requestHeaders: entry.requestHeaders } : {},
      ...entry?.responseHeaders !== undefined ? { responseHeaders: entry.responseHeaders } : {},
      ...postData !== undefined ? { postData, postDataTruncated: postDataTruncated === true } : {},
    }
  }

  dispose(): void {
    for (const off of this.unsubscribes) off()
    this.unsubscribes.length = 0
  }

  private evictOldest(): void {
    const oldest = this.requests.keys().next().value
    if (oldest === undefined) return
    const dropped = this.requests.get(oldest)
    if (dropped !== undefined) {
      this.urlChars -= dropped.url.length
      if (dropped.seq > this.evictedThrough) this.evictedThrough = dropped.seq
    }
    this.requests.delete(oldest)
  }

  private put(entry: MutableEntry): void {
    const previous = this.requests.get(entry.requestId)
    const seq = previous?.seq ?? entry.seq ?? ++this.seq
    const phase = entry.phase ?? previous?.phase ?? (entry.errorText !== undefined ? 'failed' : entry.status !== undefined ? 'headers' : 'started')
    const url = entry.url.length > 0 ? redactUrl(entry.url) : ''
    const stored = {
      ...entry,
      url,
      ts: previous?.ts ?? entry.ts ?? Date.now(),
      document: previous?.document ?? entry.document ?? this.document,
      seq,
      phase,
    }
    if (previous !== undefined) this.urlChars -= previous.url.length
    this.requests.set(entry.requestId, stored)
    this.urlChars += stored.url.length

    while (this.requests.size > NETWORK_TABLE_CAPACITY) this.evictOldest()
    while (this.urlChars > NETWORK_TABLE_MAX_URL_CHARS && this.requests.size > 1) this.evictOldest()
  }

  private onRequest(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const record = params as Record<string, unknown>
    const requestId = readString(record, 'requestId')
    const request = record['request']
    if (requestId === undefined || typeof request !== 'object' || request === null) return
    const requestRecord = request as Record<string, unknown>
    const method = readString(requestRecord, 'method')
    const rawHeaders = requestRecord['headers']
    const requestHeaders = redactHeaders(rawHeaders)
    const rawPostData = requestRecord['postData']
    const redactedPostData = typeof rawPostData === 'string'
      ? redactPostData(rawPostData, readContentType(rawHeaders))
      : undefined
    const hasPostData = redactedPostData !== undefined || requestRecord['hasPostData'] === true
    this.put({
      requestId,
      url: readString(requestRecord, 'url') ?? '',
      phase: 'started',
      ...(typeof record['type'] === 'string' ? { resourceType: record['type'] } : {}),
      ...(typeof record['wallTime'] === 'number' ? { ts: Math.round(record['wallTime'] * 1000) } : {}),
      ...method !== undefined ? { method } : {},
      ...requestHeaders !== undefined ? { requestHeaders } : {},
      ...hasPostData ? { hasPostData: true } : {},
      ...redactedPostData !== undefined ? { postData: redactedPostData.text, postDataTruncated: redactedPostData.truncated } : {},
    })
    this.inflightIds.add(requestId)
  }

  private onFinished(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const requestId = readString(params as Record<string, unknown>, 'requestId')
    if (requestId === undefined) return
    const existing = this.requests.get(requestId)
    if (existing !== undefined) this.put({ ...existing, requestId, phase: 'finished' })
    this.inflightIds.delete(requestId)
  }

  private onResponse(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const record = params as Record<string, unknown>
    const requestId = readString(record, 'requestId')
    const response = record['response']
    if (requestId === undefined || typeof response !== 'object' || response === null) return
    const responseRecord = response as Record<string, unknown>
    const url = readString(responseRecord, 'url') ?? ''
    const status = typeof responseRecord['status'] === 'number' ? responseRecord['status'] : undefined
    const mimeType = readString(responseRecord, 'mimeType')
    const fromDiskCache = responseRecord['fromDiskCache'] === true
    const responseHeaders = redactHeaders(responseRecord['headers'])
    const existing = this.requests.get(requestId)
    if (existing === undefined) {
      // detach 期间发起的请求缺 requestWillBeSent；为孤儿响应保留 partial 记录，不静默丢弃。
      this.put({
        requestId,
        url,
        phase: 'headers',
        ...status !== undefined ? { status } : {},
        ...mimeType !== undefined ? { mimeType } : {},
        ...fromDiskCache ? { fromDiskCache } : {},
        ...responseHeaders !== undefined ? { responseHeaders } : {},
        partial: true,
        reason: 'request-headers-missing',
      })
      return
    }
    this.put({
      ...existing,
      requestId,
      url: url.length > 0 ? url : existing.url,
      phase: 'headers',
      ...status !== undefined ? { status } : {},
      ...mimeType !== undefined ? { mimeType } : {},
      ...fromDiskCache ? { fromDiskCache } : {},
      ...responseHeaders !== undefined ? { responseHeaders } : {},
    })
  }

  private onFailed(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const record = params as LoadingFailedParams
    const requestId = typeof record.requestId === 'string' ? record.requestId : undefined
    if (requestId === undefined) return
    const errorText = typeof record.errorText === 'string' ? record.errorText : 'loading failed'
    const existing = this.requests.get(requestId)
    this.put(existing === undefined
      ? { requestId, url: '', errorText, partial: true, reason: 'request-headers-missing', phase: 'failed' }
      : { ...existing, requestId, errorText, phase: 'failed' })
    this.inflightIds.delete(requestId)
  }
}
