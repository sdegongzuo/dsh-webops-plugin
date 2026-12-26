import { BrowserError } from '../browser/types.ts'
import { redactUrl } from '../browser/annotations-core.cjs'
import {
  formatRedactedValue,
  stripHeaderFingerprints,
  stripRedactionFingerprints,
  type RedactionFingerprintSalt,
} from './redaction-fingerprint.ts'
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
const MAX_REDACT_JSON_NODES = 200_000
const UNSAFE_INT_CANDIDATE_RE = /(?:^|[\s,{[:])(-?\d{16,})(?=$|[\s,}\]])/g
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER)
const ALREADY_REDACTED_RE = /^(?:(?:Bearer|Basic|Digest) )?\[REDACTED(?:#[0-9a-f]{6})?\]$/i
const TEXT_REDACT_HINT_RE = /password|passwd|pwd|secret|token|api[-_.[\]]*key|authorization|cookie|credential|private[-_.[\]]*key|bearer|basic|digest/i
const AUTH_HEADER_SCHEME_RE = /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|digest)\s+)(?:(?:[A-Za-z0-9_.-]+\s*=\s*(?:"[^"]*"|[^\s,]+)(?:,\s*)?)+|[^\s"',;)}<>]+)/gi
const DIGEST_CREDS_RE = /\b(Digest\s+)(?:[A-Za-z0-9_.-]+\s*=\s*(?:"[^"]*"|[^\s,]+)(?:,\s*)?)+/gi
const STANDALONE_SCHEME_RE = /\b([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])(\s+)([^\s"',;)}<>]+)/g
const KV_SECRET_RE = /(?<![A-Za-z0-9_"'])((?:'[^'\\]{1,128}'|[A-Za-z][A-Za-z0-9_.\[\]-]{0,63}))(\s*[=:]\s*)(?!(?:Bearer|Basic|Digest)\s+\[REDACTED\])(?!['"]\s*\+)('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\s,;&)}'"<>]+)/gi
const URL_PARAM_SECRET_RE = /([?&#]|&amp;)([A-Za-z][A-Za-z0-9_.-]{0,63})=([^\s"'&;#<>)}]+)/gi
const JS_CONCAT_KV_RE = /([?&;'"\s]|^)([A-Za-z][A-Za-z0-9_.\[\]-]{0,63})(\s*=\s*)(['"])(\s*\+\s*)(['"])((?:\\.|(?!\6).)+)\6/gi
const JS_CONCAT_SCHEME_RE = /(\b(?:Bearer|Basic)\s+)(['"])(\s*\+\s*)(['"])((?:\\.|(?!\4).)+)\4/gi
const HTML_INPUT_TAG_RE = /<input\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const HTML_TYPE_PASSWORD_RE = /(?:^|\s)type\s*=\s*(?:"password"|'password'|password(?=[\s/>]|$))/i
const HTML_VALUE_ATTR_RE = /((?:^|\s)value\s*=\s*)("([^"]*)"|'([^']*)'|([^\s/>]+))/i

// 供 console 与非 JSON/form 响应体复用：不误伤 "bad token format" / "Bearer format docs"，保留引号与非敏感业务键。
export function redactTextSecrets(text: string, salt?: RedactionFingerprintSalt): string {
  if (text.length === 0 || !TEXT_REDACT_HINT_RE.test(text)) return text
  const afterAuth = text
    .replace(AUTH_HEADER_SCHEME_RE, (match, prefix: string) => {
      const value = match.slice(prefix.length)
      return ALREADY_REDACTED_RE.test(value) ? match : `${prefix}${formatRedactedValue(value, salt)}`
    })
    .replace(DIGEST_CREDS_RE, (match, prefix: string) => {
      const value = match.slice(prefix.length)
      return ALREADY_REDACTED_RE.test(value) ? match : `${prefix}${formatRedactedValue(value, salt)}`
    })
    .replace(JS_CONCAT_SCHEME_RE, (match, prefix: string, q1: string, plus: string, q2: string, value: string) => (
      ALREADY_REDACTED_RE.test(value) ? match : `${prefix}${q1}${plus}${q2}${formatRedactedValue(value, salt)}${q2}`
    ))
    .replace(STANDALONE_SCHEME_RE, (match, scheme: string, sep: string, value: string) => {
      if (ALREADY_REDACTED_RE.test(value)) return match
      const isBasic = scheme.toLowerCase() === 'basic'
      const looksLikeSecret = /[0-9._~+/=-]/.test(value)
        || (isBasic ? value.length >= 8 && /[a-z].*[A-Z]/.test(value) : value.length >= 16)
      return looksLikeSecret ? `${scheme}${sep}${formatRedactedValue(value, salt)}` : match
    })
  const afterJson = redactMalformedJsonText(afterAuth, salt).text
  const afterConcat = afterJson.replace(
    JS_CONCAT_KV_RE,
    (match, lead: string, key: string, eq: string, q1: string, plus: string, q2: string, value: string) => {
      if (!isSensitiveFieldKey(key) || ALREADY_REDACTED_RE.test(value)) return match
      return `${lead}${key}${eq}${q1}${plus}${q2}${formatRedactedValue(value, salt)}${q2}`
    },
  )
  // 先独立扫 URL query/hash 参数，避免外层属性（如 href="...?token=..."）被 KV_SECRET_RE 整体消费跳过。
  const afterUrlParams = afterConcat.replace(
    URL_PARAM_SECRET_RE,
    (match, sep: string, key: string, value: string) => {
      if (!isSensitiveFieldKey(key) || ALREADY_REDACTED_RE.test(value) || value === '%5Bredacted%5D') return match
      return `${sep}${key}=${formatRedactedValue(value, salt)}`
    },
  )
  return afterUrlParams.replace(KV_SECRET_RE, (match, rawKey: string, sep: string, rawValue: string) => {
    const key = rawKey.startsWith("'") && rawKey.endsWith("'") ? rawKey.slice(1, -1) : rawKey
    if (!isSensitiveFieldKey(key)) return match
    const quote = rawValue[0] === '"' || rawValue[0] === "'" ? rawValue[0] : ''
    const inner = quote ? rawValue.slice(1, -1) : rawValue
    if (ALREADY_REDACTED_RE.test(inner)) return match
    return `${rawKey}${sep}${quote}${formatRedactedValue(inner, salt)}${quote}`
  })
}

function redactHtmlPasswordInputs(raw: string, salt?: RedactionFingerprintSalt): string {
  return raw.replace(HTML_INPUT_TAG_RE, (tag, attrs: string) => {
    if (!HTML_TYPE_PASSWORD_RE.test(attrs)) return tag
    const replaced = attrs.replace(HTML_VALUE_ATTR_RE, (m, prefix: string, rawVal: string, dq?: string, sq?: string, bare?: string) => {
      const inner = dq ?? sq ?? bare ?? ''
      if (ALREADY_REDACTED_RE.test(inner)) return m
      const quote = rawVal[0] === '"' || rawVal[0] === "'" ? rawVal[0] : '"'
      return `${prefix}${quote}${formatRedactedValue(inner, salt)}${quote}`
    })
    return replaced === attrs ? tag : `<input${replaced}>`
  })
}

function redactTextOrHtmlBody(raw: string, ct: string, salt?: RedactionFingerprintSalt): { text: string; changed: boolean } {
  if (!TEXT_REDACT_HINT_RE.test(raw)) return { text: raw, changed: false }
  const isHtmlLike = ct.includes('html') || ct.includes('xml') || /<input\b/i.test(raw)
  const step1 = isHtmlLike ? redactHtmlPasswordInputs(raw, salt) : raw
  const step2 = redactTextSecrets(step1, salt)
  return step2 === raw ? { text: raw, changed: false } : { text: step2, changed: true }
}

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
export function redactMalformedJsonText(raw: string, salt?: RedactionFingerprintSalt): { text: string; changed: boolean } {
  let changed = false
  const text = raw.replace(
    MALFORMED_JSON_KV_RE,
    (match, key: string, value: string) => {
      if (!isSensitiveFieldKey(key)) return match
      if (/^"(?:(?:Bearer|Basic|Digest) )?\[REDACTED(?:#[0-9a-f]{6})?\]"$/i.test(value)) return match
      let rawVal = value
      if (value.startsWith('"')) {
        try {
          rawVal = value.endsWith('"') ? JSON.parse(value) as string : value.slice(1)
        } catch {
          rawVal = value.endsWith('"') ? value.slice(1, -1) : value.slice(1)
        }
      }
      changed = true
      return `"${key}":"${formatRedactedValue(rawVal, salt)}"`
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

function hasUnsafeJsonIntegerLiteral(raw: string): boolean {
  UNSAFE_INT_CANDIDATE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = UNSAFE_INT_CANDIDATE_RE.exec(raw)) !== null) {
    const big = BigInt(match[1]!)
    if (big > MAX_SAFE_BIG || big < MIN_SAFE_BIG) return true
  }
  return false
}

// 仅在 JSON.parse 产出的新对象上显式栈迭代修改（避免递归深度盲区与栈溢出），未命中时外层直接原样返回 raw 保证逐字节不变。
function redactJsonInPlace(root: unknown, salt?: RedactionFingerprintSalt): { changed: boolean; truncated: boolean } {
  if (root === null || typeof root !== 'object') return { changed: false, truncated: false }
  const stack: object[] = [root]
  const seen = new Set<object>()
  let changed = false
  let visited = 0
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    if (++visited > MAX_REDACT_JSON_NODES) return { changed, truncated: true }
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const item = current[i]
        if (item !== null && typeof item === 'object') stack.push(item)
      }
      continue
    }
    const record = current as Record<string, unknown>
    const keys = Object.keys(record)
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i]!
      const value = record[key]
      if (isSensitiveFieldKey(key)) {
        if (typeof value !== 'string' || !ALREADY_REDACTED_RE.test(value)) {
          const rawVal = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
          record[key] = formatRedactedValue(rawVal, salt)
          changed = true
        }
      } else if (value !== null && typeof value === 'object') {
        stack.push(value)
      }
    }
  }
  return { changed, truncated: false }
}

function redactFormUrlEncoded(raw: string, salt?: RedactionFingerprintSalt): { text: string; changed: boolean } {
  try {
    const params = new URLSearchParams(raw)
    const parts: string[] = []
    let changed = false
    for (const [key, value] of params.entries()) {
      if (isSensitiveFieldKey(key)) {
        changed = true
        parts.push(`${encodeURIComponent(key)}=${formatRedactedValue(value, salt)}`)
      } else {
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      }
    }
    return changed ? { text: parts.join('&'), changed: true } : { text: raw, changed: false }
  } catch {
    return { text: raw, changed: false }
  }
}

export function redactStructuredBody(raw: string, contentType?: string, salt?: RedactionFingerprintSalt): { text: string; changed: boolean } {
  if (raw.length === 0) return { text: raw, changed: false }
  const ct = (contentType ?? '').toLowerCase()
  const first = firstNonWhitespaceChar(raw)
  const isJsonStart = first === '{' || first === '['
  const isJsonContent = ct.includes('json')
  const isFormContent = ct.includes('application/x-www-form-urlencoded')
  const isFormCandidate = isFormContent || (ct.length === 0 && raw.includes('='))
  if (!isJsonStart && !isJsonContent && !isFormCandidate) return redactTextOrHtmlBody(raw, ct, salt)
  if (!MAYBE_SENSITIVE_KEY_HINT_RE.test(raw) && !((isJsonStart || isJsonContent) && raw.includes('\\u'))) {
    return TEXT_REDACT_HINT_RE.test(raw) && !isJsonStart && !isJsonContent
      ? redactTextOrHtmlBody(raw, ct, salt)
      : { text: raw, changed: false }
  }
  if (isJsonStart) {
    try {
      const parsed = JSON.parse(raw)
      const result = redactJsonInPlace(parsed, salt)
      if (result.truncated) return redactMalformedJsonText(raw, salt)
      if (!result.changed) return { text: raw, changed: false }
      // 含 > MAX_SAFE_INTEGER 整数字面量时优先走文本脱敏并复解析验净，避免 JSON.stringify 改坏 64 位 ID。
      if (hasUnsafeJsonIntegerLiteral(raw)) {
        const fallback = redactMalformedJsonText(raw, salt)
        if (fallback.changed) {
          try {
            const verify = JSON.parse(fallback.text)
            const check = redactJsonInPlace(verify, salt)
            if (!check.truncated && !check.changed) return fallback
          } catch {
          }
        }
      }
      return { text: JSON.stringify(parsed), changed: true }
    } catch {
      return redactMalformedJsonText(raw, salt)
    }
  }
  if (isJsonContent) {
    return redactMalformedJsonText(raw, salt)
  }
  if (isFormContent || FORM_URLENCODED_HEURISTIC_RE.test(raw.trim())) {
    return redactFormUrlEncoded(raw, salt)
  }
  return redactTextOrHtmlBody(raw, ct, salt)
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

export function redactHeaders(raw: unknown, salt?: RedactionFingerprintSalt): Readonly<Record<string, string>> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key) continue
    if (count >= NETWORK_MAX_HEADERS) break
    const text = Array.isArray(value) ? value.map(String).join(', ') : String(value ?? '')
    if (SENSITIVE_HEADER_RE.test(normalizeKeyForRedaction(key))) {
      out[key] = ALREADY_REDACTED_RE.test(text) ? text : formatRedactedValue(text, salt)
    } else {
      out[key] = text.length <= NETWORK_MAX_HEADER_VALUE_CHARS
        ? text
        : `${text.slice(0, NETWORK_MAX_HEADER_VALUE_CHARS)}…`
    }
    count += 1
  }
  return count > 0 ? out : undefined
}

function mergeRedactedHeaders(
  base: Readonly<Record<string, string>> | undefined,
  extra: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (extra === undefined) return base
  if (base === undefined) return extra
  const merged: Record<string, string> = { ...base }
  const lowerToKey = new Map<string, string>()
  for (const key of Object.keys(merged)) lowerToKey.set(key.toLowerCase(), key)
  for (const [key, value] of Object.entries(extra)) {
    const lk = key.toLowerCase()
    const prevKey = lowerToKey.get(lk)
    if (prevKey !== undefined) {
      merged[prevKey] = value
      continue
    }
    if (Object.keys(merged).length >= NETWORK_MAX_HEADERS) break
    merged[key] = value
    lowerToKey.set(lk, key)
  }
  return merged
}

export function redactPostData(raw: string, contentType?: string, salt?: RedactionFingerprintSalt): { text: string; truncated: boolean } {
  const redacted = redactStructuredBody(raw, contentType, salt).text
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
  private readonly redactionSalt: RedactionFingerprintSalt | undefined
  private readonly requests = new Map<string, NetworkEntry>()
  private urlChars = 0
  private readonly unsubscribes: (() => void)[] = []
  private document = 0
  private seq = 0
  private evictedThrough = 0
  private readonly inflightIds = new Set<string>()

  constructor(connection: CdpConnection, options?: { readonly redactionSalt?: RedactionFingerprintSalt }) {
    this.connection = connection
    this.redactionSalt = options?.redactionSalt
    this.unsubscribes.push(connection.on('Network.requestWillBeSent', params => this.onRequest(params)))
    this.unsubscribes.push(connection.on('Network.responseReceived', params => this.onResponse(params)))
    this.unsubscribes.push(connection.on('Network.responseReceivedExtraInfo', params => this.onResponseExtraInfo(params)))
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

  list(limit: number, urlFilter?: string | undefined, allDocuments = false, redactionFingerprint = false): NetworkListResult {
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
      if (redactionFingerprint) {
        requests.push(entry)
      } else {
        const reqH = stripHeaderFingerprints(entry.requestHeaders)
        const resH = stripHeaderFingerprints(entry.responseHeaders)
        requests.push(reqH === entry.requestHeaders && resH === entry.responseHeaders
          ? entry
          : {
            ...entry,
            ...(reqH !== undefined ? { requestHeaders: reqH } : {}),
            ...(resH !== undefined ? { responseHeaders: resH } : {}),
          })
      }
      chars += entry.url.length
    }
    return { requests, document: this.document, earlierDocuments, truncated, truncatedByBudget }
  }

  get(requestId: string): NetworkEntry | undefined {
    return this.requests.get(requestId)
  }

  async body(
    requestId: string,
    options: { signal?: AbortSignal | undefined; timeoutMs: number },
    scriptBody = false,
    redactionFingerprint = false,
  ): Promise<NetworkBodyResult> {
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
        const headers = redactionFingerprint ? entry?.responseHeaders : stripHeaderFingerprints(entry?.responseHeaders)
        const headersNote = formatResponseHeadersSummary(headers)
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
      : redactStructuredBody(
        rawBody,
        readContentType(entry?.responseHeaders) ?? entry?.mimeType,
        redactionFingerprint ? this.redactionSalt : undefined,
      ).text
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
          const redacted = redactPostData(fetched.postData, readContentType(entry.requestHeaders), this.redactionSalt)
          postData = redacted.text
          postDataTruncated = redacted.truncated
        }
      } catch {
      }
    }
    const requestHeaders = redactionFingerprint ? entry?.requestHeaders : stripHeaderFingerprints(entry?.requestHeaders)
    const responseHeaders = redactionFingerprint ? entry?.responseHeaders : stripHeaderFingerprints(entry?.responseHeaders)
    const outPostData = postData === undefined
      ? undefined
      : redactionFingerprint ? postData : stripRedactionFingerprints(postData)
    return {
      body: outBody,
      base64Encoded,
      truncated,
      ...entry?.method !== undefined ? { method: entry.method } : {},
      ...entry !== undefined && entry.url.length > 0 ? { url: entry.url } : {},
      ...entry?.status !== undefined ? { status: entry.status } : {},
      ...requestHeaders !== undefined ? { requestHeaders } : {},
      ...responseHeaders !== undefined ? { responseHeaders } : {},
      ...outPostData !== undefined ? { postData: outPostData, postDataTruncated: postDataTruncated === true } : {},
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
    const requestHeaders = redactHeaders(rawHeaders, this.redactionSalt)
    const rawPostData = requestRecord['postData']
    const redactedPostData = typeof rawPostData === 'string'
      ? redactPostData(rawPostData, readContentType(rawHeaders), this.redactionSalt)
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
    const existing = this.requests.get(requestId)
    const responseHeaders = mergeRedactedHeaders(existing?.responseHeaders, redactHeaders(responseRecord['headers'], this.redactionSalt))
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

  private onResponseExtraInfo(params: unknown): void {
    if (typeof params !== 'object' || params === null) return
    const record = params as Record<string, unknown>
    const requestId = readString(record, 'requestId')
    if (requestId === undefined) return
    // ExtraInfo 携带真实 Set-Cookie 等受限头；必须先经 redactHeaders 脱敏再合入，绝不落存原值。
    const extraHeaders = redactHeaders(record['headers'], this.redactionSalt)
    if (extraHeaders === undefined) return
    const existing = this.requests.get(requestId)
    if (existing === undefined) {
      this.put({
        requestId,
        url: '',
        phase: 'headers',
        responseHeaders: extraHeaders,
        partial: true,
        reason: 'request-headers-missing',
      })
      return
    }
    const merged = mergeRedactedHeaders(existing.responseHeaders, extraHeaders)
    this.put({
      ...existing,
      requestId,
      ...(merged !== undefined ? { responseHeaders: merged } : {}),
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
