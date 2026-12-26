import { redactUrl } from '../browser/annotations-core.cjs'
import type { BrowserCausalEvidence } from '../browser/types.ts'

export interface CausalConsoleEntry {
  readonly level: string
  readonly text: string
  readonly timestamp: number
  readonly source: 'runtime' | 'log'
}

export interface CausalNetworkEntry {
  readonly ts?: number
  readonly method?: string
  readonly url: string
  readonly status?: number
  readonly phase: 'started' | 'headers' | 'finished' | 'failed'
  readonly errorText?: string
}

/** 正常交互必须返回空数组：调用方据此保持零额外输出。 */
export function buildCausalEvidence(
  consoleErrors: readonly CausalConsoleEntry[],
  networkEntries: readonly CausalNetworkEntry[],
  since: number,
  limit = 5,
): BrowserCausalEvidence[] {
  const items: BrowserCausalEvidence[] = []
  for (const entry of networkEntries) {
    if (entry.ts === undefined || !(entry.ts >= since)) continue
    const safeUrl = redactUrl(entry.url)
    if (typeof entry.status === 'number' && entry.status >= 400) {
      items.push({
        type: 'http_error',
        summary: `HTTP ${String(entry.status)} ${entry.method ?? 'GET'} ${safeUrl}`.slice(0, 300),
        ts: entry.ts, url: safeUrl, status: entry.status,
      })
    } else if (entry.phase === 'failed' || entry.errorText !== undefined) {
      items.push({
        type: 'network_failed',
        summary: `${entry.errorText ?? 'request failed'} ${entry.method ?? 'GET'} ${safeUrl}`.slice(0, 300),
        ts: entry.ts, url: safeUrl, ...(entry.errorText === undefined ? {} : { code: entry.errorText }),
      })
    }
  }
  for (const entry of consoleErrors) {
    if (entry.level !== 'error' || !(entry.timestamp >= since)) continue
    items.push({
      type: entry.source === 'runtime' ? 'exception' : 'console_error',
      summary: entry.text.slice(0, 260),
      ts: entry.timestamp,
    })
  }
  items.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
  const seen = new Set<string>()
  const unique: BrowserCausalEvidence[] = []
  const max = Math.min(Math.max(limit, 1), 5)
  for (const item of items) {
    const key = `${item.type}:${item.summary}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
    if (unique.length >= max) break
  }
  return unique
}
