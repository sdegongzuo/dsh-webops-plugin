import { BrowserError } from './types.ts'

export function validateFetchUrls(urls: readonly string[]): string[] {
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 50) {
    throw new BrowserError('ops.fetch requires 1-50 URLs', 'BROWSER_INVALID_PARAMS',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
  }
  return urls.map(raw => {
    const parsed = typeof raw === 'string' ? URL.parse(raw.trim()) : null
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new BrowserError('ops.fetch only supports http(s) URLs without credentials', 'BROWSER_URL_BLOCKED',
        { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
    }
    return parsed.href
  })
}

export function validateFetchHeaders(headers: Readonly<Record<string, string>> | undefined): void {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (!/^[\w-]+$/.test(key) || /^(cookie|authorization|host|content-length|connection|proxy-.*|sec-.*)$/i.test(key)
        || typeof value !== 'string' || /[\r\n]/.test(value)) {
      throw new BrowserError('ops.fetch 请求头不受支持，请使用浏览器现有会话。', 'BROWSER_INVALID_PARAMS',
        { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
    }
  }
}

export interface BrowserFetchPdfPage {
  readonly page: number
  readonly text: string
}

export interface BrowserFetchPdfInfo {
  readonly status: 'ok' | 'no_text' | 'truncated' | 'encrypted' | 'corrupted' | 'unsupported'
  readonly pageCount?: number
  readonly pages?: readonly BrowserFetchPdfPage[]
  readonly reason?: string
}

export type FetchCacheMode = 'default' | 'no-store' | 'reload'
const VALID_FETCH_CACHE_MODES = new Set<string>(['default', 'no-store', 'reload'])

export function validateFetchCache(cache: unknown): FetchCacheMode | undefined {
  if (cache === undefined) return undefined
  if (typeof cache !== 'string' || !VALID_FETCH_CACHE_MODES.has(cache)) {
    throw new BrowserError('ops.fetch cache 仅支持 default、no-store 或 reload。', 'BROWSER_INVALID_PARAMS',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
  }
  return cache as FetchCacheMode
}

export interface FetchResourcesRequest {
  readonly urls: readonly string[]
  readonly headers?: Readonly<Record<string, string>>
  readonly maxBytes?: number
  readonly timeoutMs?: number
  readonly method?: 'GET' | 'HEAD'
  readonly cache?: FetchCacheMode
  readonly egress?: string
}

export const FETCH_DEFAULT_MAX_BYTES = 500_000
export const FETCH_MAX_BYTES = 2_000_000
export const FETCH_DEFAULT_TIMEOUT_MS = 15_000
export const FETCH_MAX_TIMEOUT_MS = 30_000

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback
}

export function clampFetchMaxBytes(value: number | undefined): number {
  return Math.max(1, Math.min(FETCH_MAX_BYTES, Math.floor(finiteOr(value, FETCH_DEFAULT_MAX_BYTES))))
}

export function clampFetchTimeoutMs(value: number | undefined): number {
  return Math.max(1, Math.min(FETCH_MAX_TIMEOUT_MS, Math.floor(finiteOr(value, FETCH_DEFAULT_TIMEOUT_MS))))
}

export function clampFetchConcurrency(value: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(8, Math.floor(finiteOr(value, fallback))))
}
