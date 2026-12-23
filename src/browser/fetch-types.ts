export interface FetchResourcesRequest {
  readonly urls: readonly string[]
  readonly headers?: Readonly<Record<string, string>>
  readonly maxBytes?: number
  readonly timeoutMs?: number
  readonly method?: 'GET' | 'HEAD'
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
