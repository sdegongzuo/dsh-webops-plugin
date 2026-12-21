import { BrowserError } from '../browser/types.ts'
import { WAIT_POLL_INTERVAL_MS } from './provider-config.ts'

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new BrowserError('the operation was aborted', 'BROWSER_CONNECTION_LOST'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal === undefined) return
    if (signal.aborted) {
      clearTimeout(timer)
      reject(signal.reason ?? new BrowserError('the operation was aborted', 'BROWSER_CONNECTION_LOST'))
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function pollUntil(
  probe: (remainingMs: number) => Promise<boolean>,
  options: {
    timeoutMs: number
    intervalMs?: number | undefined
    signal?: AbortSignal | undefined
    swallowErrors?: boolean | undefined
  },
): Promise<boolean> {
  const interval = options.intervalMs ?? WAIT_POLL_INTERVAL_MS
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    const remainingBeforeProbe = deadline - Date.now()
    const ok = options.swallowErrors === true
      ? await probe(Math.max(1, remainingBeforeProbe)).catch(error => {
        if (options.signal?.aborted === true) throw error
        if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
        return false
      })
      : await probe(Math.max(1, remainingBeforeProbe))
    if (ok) return true
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await delay(Math.min(interval, remaining), options.signal)
  }
}
