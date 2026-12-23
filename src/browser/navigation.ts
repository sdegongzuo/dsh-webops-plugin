import type { BrowserNavigationResponse } from './types.ts'

export type NavigationStatusCode = 'HTTP_ERROR' | 'RATE_LIMITED' | 'HTTP_STATUS_UNKNOWN'

export interface NavigationStatusOutcome {
  readonly ok: boolean
  readonly statusUnknown: boolean
  readonly errorCode?: NavigationStatusCode
  readonly error?: string
  readonly retryable?: boolean
}

/** 统一 HTTP 状态分类，L0/L1 均只按主文档最终响应状态判定。 */
export function classifyNavigationStatus(status: number | undefined, statusText?: string): NavigationStatusOutcome {
  if (status === undefined || !Number.isFinite(status) || status <= 0) {
    return { ok: false, statusUnknown: true, errorCode: 'HTTP_STATUS_UNKNOWN', error: 'HTTP status could not be observed', retryable: true }
  }
  const suffix = statusText !== undefined && statusText.length > 0 ? ` ${statusText}` : ''
  if (status === 429) {
    return { ok: false, statusUnknown: false, errorCode: 'RATE_LIMITED', error: `HTTP ${String(status)}${suffix}`, retryable: true }
  }
  if (status >= 200 && status < 300) return { ok: true, statusUnknown: false }
  if (status >= 300 && status < 400) {
    return { ok: false, statusUnknown: false, errorCode: 'HTTP_ERROR', error: `HTTP ${String(status)}${suffix} (redirect was not followed)`, retryable: false }
  }
  return {
    ok: false,
    statusUnknown: false,
    errorCode: 'HTTP_ERROR',
    error: `HTTP ${String(status)}${suffix}`,
    retryable: status >= 500,
  }
}

export function navigationUnknown(requestedUrl?: string, source: BrowserNavigationResponse['source'] = 'unknown'): BrowserNavigationResponse {
  return {
    ...(requestedUrl !== undefined ? { requestedUrl } : {}),
    statusKnown: false,
    ...(source !== undefined ? { source } : {}),
  }
}
