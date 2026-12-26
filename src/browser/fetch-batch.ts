import { isChallengePage, isChallengeSnapshot } from './challenge.ts'
import { BrowserError, type BrowserFetchFailureSummary, type BrowserFetchPage, type BrowserFetchRequest, type BrowserSnapshot } from './types.ts'

export function fetchEscalationReason(page: BrowserFetchPage, request: BrowserFetchRequest): string | undefined {
  if (page.error !== undefined) return undefined
  if (isChallengePage({ title: page.title, text: page.text })) {
    return page.status === undefined ? 'challenge' : `http_${page.status}_challenge`
  }
  // 无流时仅在调用方指定渲染就绪条件时核实一次，不能仅凭状态码认定有挑战。
  if ((page.status === 403 || page.status === 503) && page.text === undefined && page.base64 === undefined &&
      /^text\/html\b/i.test(page.contentType ?? '') && (request.readySelector || request.readyText) &&
      request.method !== 'HEAD' && !Object.keys(request.headers ?? {}).length && request.transport !== 'fetch') {
    return `http_${page.status}_body_unavailable`
  }
  if (page.status_unknown !== true && page.status !== undefined && (page.status < 200 || page.status >= 300)) return undefined
  if (request.method !== 'HEAD' && page.json === undefined && page.base64 === undefined && page.content_len < 120) return 'empty_content'
  return undefined
}

export function failureDiagnostic(text: string | undefined, limit = 500): string | undefined {
  if (typeof text !== 'string') return undefined
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (normalized.length === 0) return undefined
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`
}

export function looksLikeUnreadySnapshot(snapshot: BrowserSnapshot): boolean {
  const text = snapshot.outline ?? ''
  if (text.trim().length === 0) return true
  // 挑战页正文非空但尚未放行；误判为就绪会把验证文案当正文提前返回。
  if (isChallengeSnapshot(snapshot)) return true
  return /<script\b/iu.test(text) && text.replace(/<script[\s\S]*?<\/script>/giu, '').replace(/<[^>]+>/gu, '').trim().length < 80
}

export function perPageSignal(parent: AbortSignal, timeoutMs: number): {
  readonly signal: AbortSignal
  start(): number
  timedOut(): boolean
  cleanup(): void
} {
  const controller = new AbortController()
  let timedOut = false
  const onParent = () => controller.abort(parent.reason)
  if (parent.aborted) controller.abort(parent.reason)
  else parent.addEventListener('abort', onParent, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    signal: controller.signal,
    // 同源探测期间仅受整批取消约束，单页计时从准入后开始。
    start: () => {
      controller.signal.throwIfAborted()
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new BrowserError(`page timeout after ${timeoutMs}ms`, 'BROWSER_NAVIGATION_FAILED'))
      }, timeoutMs)
      timer.unref?.()
      return Date.now()
    },
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', onParent)
    },
  }
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new BrowserError('aborted', 'BROWSER_TAB_NOT_HELD'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new BrowserError('aborted', 'BROWSER_TAB_NOT_HELD'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export function failureFetchPage(
  url: string,
  transportUsed: 'fetch' | 'tab' | 'tab_escalated',
  message: string,
  timings: BrowserFetchPage['timings_ms'],
  extra: Partial<BrowserFetchPage> = {},
): BrowserFetchPage {
  return {
    url, ok: false, transport_used: transportUsed, error: message, retryable: true,
    content_len: 0, timings_ms: timings, ...extra,
  }
}

export type FetchFailureCategory =
  | 'timeout'
  | 'tab_limit'
  | 'challenge'
  | 'http_error'
  | 'network_error'
  | 'cancelled'
  | 'invalid_params'
  | 'other'

export function classifyFetchFailureReason(page: BrowserFetchPage): FetchFailureCategory {
  const code = page.errorCode ?? ''
  if (code === 'FETCH_TIMEOUT' || /timeout/i.test(page.error ?? '')) return 'timeout'
  if (code === 'BROWSER_TOO_MANY_TABS') return 'tab_limit'
  if (code === 'CHALLENGE_UNRESOLVED' || code === 'SITE_CHALLENGE_PAUSED') return 'challenge'
  if (code === 'HTTP_ERROR' || code === 'HTTP_STATUS_UNKNOWN' || code.startsWith('HTTP_')) return 'http_error'
  if (code === 'NETWORK_ERROR' || code === 'L0_FETCH_FAILED' || code === 'L1_FETCH_FAILED' || code === 'L0_UNAVAILABLE') return 'network_error'
  if (code === 'FETCH_CANCELLED' || code === 'FETCH_NOT_STARTED') return 'cancelled'
  if (code === 'BROWSER_INVALID_PARAMS' || code === 'L1_UNSUPPORTED_OPTIONS') return 'invalid_params'
  return 'other'
}

export function summarizeFetchFailures(pages: readonly BrowserFetchPage[]): BrowserFetchFailureSummary | undefined {
  const byReason: Record<string, number> = {}
  let total = 0
  let shortEscalated = 0
  for (const page of pages) {
    if (!page.ok) {
      total += 1
      const category = classifyFetchFailureReason(page)
      byReason[category] = (byReason[category] ?? 0) + 1
    } else if (page.transport_used === 'tab_escalated' && page.diagnostic?.startsWith('Short escalated content') === true) {
      shortEscalated += 1
    }
  }
  if (total === 0 && shortEscalated === 0) return undefined
  return {
    total,
    by_reason: byReason,
    ...(shortEscalated > 0 ? { short_escalated_content: shortEscalated } : {}),
  }
}

/** 仅在本对话自身有在途 L1 抓页槽位可释放时排队等待，绝不突破硬上限，也不为人工/持久标签空等。 */
export class FetchSlotPool {
  private readonly activeWorkers = new Map<string, number>()
  private readonly waiters = new Map<string, Set<() => void>>()

  activeCount(key: string): number {
    return this.activeWorkers.get(key) ?? 0
  }

  acquire(key: string, count: number): void {
    if (count <= 0) return
    this.activeWorkers.set(key, (this.activeWorkers.get(key) ?? 0) + count)
  }

  release(key: string): void {
    const next = (this.activeWorkers.get(key) ?? 0) - 1
    if (next > 0) this.activeWorkers.set(key, next)
    else this.activeWorkers.delete(key)
    const set = this.waiters.get(key)
    if (set === undefined) return
    this.waiters.delete(key)
    for (const wake of set) wake()
  }

  waitForChange(key: string, signal: AbortSignal, timeoutMs: number): Promise<'changed' | 'timeout' | 'aborted'> {
    if (signal.aborted) return Promise.resolve('aborted')
    if (timeoutMs <= 0) return Promise.resolve('timeout')
    return new Promise(resolve => {
      let settled = false
      let set = this.waiters.get(key)
      if (set === undefined) {
        set = new Set()
        this.waiters.set(key, set)
      }
      const finish = (outcome: 'changed' | 'timeout' | 'aborted') => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        const current = this.waiters.get(key)
        if (current !== undefined) {
          current.delete(onWake)
          if (current.size === 0) this.waiters.delete(key)
        }
        resolve(outcome)
      }
      const onWake = () => finish('changed')
      const onAbort = () => finish('aborted')
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      timer.unref?.()
      set.add(onWake)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}
