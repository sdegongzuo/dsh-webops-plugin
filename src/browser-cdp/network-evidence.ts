/**
 * 动作之后的网络证据。只说明时间窗口里出现了什么，不把 HTTP 状态升级成任务成功。
 */

import type { NetworkEntry } from './network.ts'

export type NetworkEvidenceStatus = 'none' | 'headers' | 'finished' | 'failed' | 'timeout' | 'insufficient'

export interface NetworkEvidenceQuery {
  readonly afterSeq: number
  readonly document: number
  readonly url?: string
  readonly method?: string
  readonly evictedThrough: number
}

export interface NetworkEvidence {
  readonly status: NetworkEvidenceStatus
  readonly requestId?: string
  readonly httpStatus?: number
  readonly note: string
}

export function formatActionRef(sessionId: string, document: number, seq: number): string {
  return `net:${sessionId}:${document}:${seq}`
}

export function parseActionRef(value: string): { sessionId: string; document: number; seq: number } | undefined {
  const matched = /^net:([^:]+):(\d+):(\d+)$/.exec(value)
  if (matched?.[1] === undefined || matched[2] === undefined || matched[3] === undefined) return undefined
  return { sessionId: matched[1], document: Number(matched[2]), seq: Number(matched[3]) }
}

export function explainNetworkMatch(
  entries: readonly NetworkEntry[],
  query: NetworkEvidenceQuery,
): NetworkEvidence {
  const candidates = entries.filter(entry => {
    if (entry.document !== query.document || entry.seq <= query.afterSeq) return false
    if (query.url !== undefined && !entry.url.toLowerCase().includes(query.url.toLowerCase())) return false
    if (query.method !== undefined && entry.method !== query.method) return false
    return true
  })
  const whole = candidates.filter(entry => entry.partial !== true)
  if (whole.length === 0) {
    if (candidates.some(entry => entry.partial === true)) {
      return { status: 'insufficient', note: 'a response in this window has no request start; evidence is incomplete' }
    }
    if (query.evictedThrough > query.afterSeq) {
      return { status: 'insufficient', note: 'the request buffer dropped events after the mark; evidence is incomplete' }
    }
    return { status: 'none', note: 'no request started after the mark in this document' }
  }
  const first = [...whole].sort((left, right) => left.seq - right.seq)[0]
  if (first === undefined) return { status: 'none', note: 'no request started after the mark in this document' }
  const correlation = whole.length > 1
    ? 'several requests share this time window; that shows timing, not that one of them caused the outcome'
    : 'one request started after the mark'
  if (first.phase === 'failed') {
    return { status: 'failed', requestId: first.requestId, ...first.status !== undefined ? { httpStatus: first.status } : {}, note: correlation }
  }
  if (first.phase === 'finished') {
    return { status: 'finished', requestId: first.requestId, ...first.status !== undefined ? { httpStatus: first.status } : {}, note: `${correlation}; a finished response is not task success` }
  }
  return { status: 'headers', requestId: first.requestId, ...first.status !== undefined ? { httpStatus: first.status } : {}, note: `${correlation}; response headers are not task success` }
}
