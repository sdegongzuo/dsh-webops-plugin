import type { BrowserNavigationRedirect, BrowserNavigationResponse } from '../browser/types.ts'
import type { CdpConnection } from './protocol.ts'

interface RequestTrack {
  loaderId?: string
  frameId?: string
  url?: string
  readonly redirects: BrowserNavigationRedirect[]
}

interface ResponseRecord {
  readonly seq: number
  readonly loaderId?: string
  readonly url: string
  readonly status: number
  readonly statusText?: string
  readonly redirects: readonly BrowserNavigationRedirect[]
}

interface FailureRecord {
  readonly seq: number
  readonly loaderId?: string
  readonly url?: string
  readonly errorText: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** 订阅 Network 事件，只记录主框架 Document 的最终响应与重定向链；每个 loaderId 独立，避免复用上一页状态。 */
export class NavigationResponseTracker {
  private mainFrameId: string | undefined
  private eventSeq = 0
  private readonly requests = new Map<string, RequestTrack>()
  private readonly responsesByLoader = new Map<string, ResponseRecord>()
  private readonly failuresByLoader = new Map<string, FailureRecord>()
  private lastFailure: FailureRecord | undefined
  private readonly unsubscribes: (() => void)[] = []

  constructor(connection: CdpConnection) {
    this.unsubscribes.push(
      connection.on('Network.requestWillBeSent', params => { this.onRequest(params) }),
      connection.on('Network.responseReceived', params => { this.onResponse(params) }),
      connection.on('Network.loadingFailed', params => { this.onFailed(params) }),
    )
  }

  setMainFrameId(frameId: string | undefined): void {
    this.mainFrameId = frameId
  }

  mark(): number {
    return this.eventSeq
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribes) unsubscribe()
    this.unsubscribes.length = 0
  }

  lookupByLoader(loaderId: string | undefined, afterSeq = 0): BrowserNavigationResponse | undefined {
    if (loaderId === undefined || loaderId === '') return undefined
    const response = this.responsesByLoader.get(loaderId)
    if (response !== undefined && response.seq > afterSeq) return this.responseInfo(response)
    const failure = this.failuresByLoader.get(loaderId)
    if (failure !== undefined && failure.seq > afterSeq) return this.failureInfo(failure)
    return undefined
  }

  lookupAfter(mark: number, currentUrl?: string): BrowserNavigationResponse | undefined {
    let latest: ResponseRecord | undefined
    for (const record of this.responsesByLoader.values()) {
      if (record.seq <= mark) continue
      if (latest === undefined || record.seq > latest.seq) latest = record
    }
    if (latest !== undefined && (currentUrl === undefined || sameDocumentUrl(latest.url, currentUrl))) {
      return this.responseInfo(latest)
    }
    if (this.lastFailure !== undefined && this.lastFailure.seq > mark) {
      if (currentUrl === undefined || sameDocumentUrl(this.lastFailure.url, currentUrl)) return this.failureInfo(this.lastFailure)
    }
    return undefined
  }

  private onRequest(raw: unknown): void {
    const params = asRecord(raw)
    if (params === undefined) return
    const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : undefined
    if (requestId === undefined) return
    const type = params['type']
    const frameId = typeof params['frameId'] === 'string' ? params['frameId'] : undefined
    const loaderId = typeof params['loaderId'] === 'string' ? params['loaderId'] : undefined
    const request = asRecord(params['request'])
    const url = typeof request?.['url'] === 'string' ? request['url'] : undefined
    const redirectResponse = asRecord(params['redirectResponse'])
    const isMainDocument = type === 'Document' && frameId !== undefined && frameId === this.mainFrameId
    let track = this.requests.get(requestId)
    if (track === undefined && isMainDocument) {
      track = { ...(loaderId !== undefined ? { loaderId } : {}), ...(frameId !== undefined ? { frameId } : {}), ...(url !== undefined ? { url } : {}), redirects: [] }
      this.requests.set(requestId, track)
    }
    if (track === undefined) return
    if (loaderId !== undefined) track.loaderId = loaderId
    if (url !== undefined) track.url = url
    if (redirectResponse !== undefined) {
      const redirectUrl = typeof redirectResponse['url'] === 'string' ? redirectResponse['url'] : track.url
      const status = typeof redirectResponse['status'] === 'number' ? redirectResponse['status'] : undefined
      if (redirectUrl !== undefined && status !== undefined) track.redirects.push({ url: redirectUrl, status })
    }
  }

  private onResponse(raw: unknown): void {
    const params = asRecord(raw)
    if (params === undefined) return
    const type = params['type']
    const frameId = typeof params['frameId'] === 'string' ? params['frameId'] : undefined
    if (type !== 'Document' || frameId === undefined || frameId !== this.mainFrameId) return
    const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : undefined
    if (requestId === undefined) return
    const response = asRecord(params['response'])
    if (response === undefined) return
    const status = typeof response['status'] === 'number' && Number.isFinite(response['status']) ? response['status'] : undefined
    if (status === undefined) return
    const loaderId = typeof params['loaderId'] === 'string' ? params['loaderId'] : this.requests.get(requestId)?.loaderId
    const url = typeof response['url'] === 'string' && response['url'].length > 0
      ? response['url']
      : this.requests.get(requestId)?.url ?? ''
    const statusText = typeof response['statusText'] === 'string' ? response['statusText'] : undefined
    const track = this.requests.get(requestId)
    const record: ResponseRecord = {
      seq: ++this.eventSeq,
      ...(loaderId !== undefined ? { loaderId } : {}),
      url,
      status,
      ...(statusText !== undefined && statusText.length > 0 ? { statusText } : {}),
      redirects: track !== undefined ? [...track.redirects] : [],
    }
    if (loaderId !== undefined) {
      this.responsesByLoader.set(loaderId, record)
      this.failuresByLoader.delete(loaderId)
    }
  }

  private onFailed(raw: unknown): void {
    const params = asRecord(raw)
    if (params === undefined) return
    if (params['canceled'] === true) return
    const type = params['type']
    const frameId = typeof params['frameId'] === 'string' ? params['frameId'] : undefined
    const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : undefined
    if (requestId === undefined) return
    const track = this.requests.get(requestId)
    if (type !== 'Document' && track === undefined) return
    if (frameId !== undefined && frameId !== this.mainFrameId && track === undefined) return
    if (this.mainFrameId !== undefined && track?.frameId !== undefined && track.frameId !== this.mainFrameId) return
    const errorText = typeof params['errorText'] === 'string' ? params['errorText'] : 'network error'
    const loaderId = typeof params['loaderId'] === 'string' ? params['loaderId'] : track?.loaderId
    const failure: FailureRecord = {
      seq: ++this.eventSeq,
      ...(loaderId !== undefined ? { loaderId } : {}),
      ...(track?.url !== undefined ? { url: track.url } : {}),
      errorText,
    }
    if (loaderId !== undefined) this.failuresByLoader.set(loaderId, failure)
    this.lastFailure = failure
  }

  private responseInfo(record: ResponseRecord): BrowserNavigationResponse {
    return {
      ...(record.url !== '' ? { finalUrl: record.url } : {}),
      status: record.status,
      ...(record.statusText !== undefined ? { statusText: record.statusText } : {}),
      statusKnown: true,
      ...(record.redirects.length > 0 ? { redirects: [...record.redirects] } : {}),
      source: 'network',
    }
  }

  private failureInfo(record: FailureRecord): BrowserNavigationResponse {
    return {
      ...(record.url !== undefined ? { requestedUrl: record.url } : {}),
      statusKnown: false,
      networkError: record.errorText,
      source: 'network',
    }
  }
}

function sameDocumentUrl(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false
  const stripHash = (value: string): string => {
    const index = value.indexOf('#')
    return index < 0 ? value : value.slice(0, index)
  }
  return stripHash(a) === stripHash(b)
}
