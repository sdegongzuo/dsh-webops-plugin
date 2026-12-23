import { describe, expect, it } from 'vitest'
import type { CdpConnection } from './protocol.ts'
import { NavigationResponseTracker } from './navigation-response.ts'

function fakeConnection() {
  const listeners = new Map<string, Set<(params: unknown) => void>>()
  const connection = {
    on(method: string, listener: (params: unknown) => void) {
      let set = listeners.get(method)
      if (set === undefined) {
        set = new Set()
        listeners.set(method, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
  } as unknown as CdpConnection
  return {
    connection,
    emit(method: string, params: unknown) {
      for (const listener of listeners.get(method) ?? []) listener(params)
    },
  }
}

describe('NavigationResponseTracker', () => {
  it('记录主文档 302 重定向链与最终 200 状态', () => {
    const { connection, emit } = fakeConnection()
    const tracker = new NavigationResponseTracker(connection)
    tracker.setMainFrameId('main')
    emit('Network.requestWillBeSent', {
      requestId: 'req-1', loaderId: 'loader-1', frameId: 'main', type: 'Document',
      request: { url: 'https://example.com/old' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'req-1', loaderId: 'loader-1', frameId: 'main', type: 'Document',
      request: { url: 'https://example.com/new' },
      redirectResponse: { url: 'https://example.com/old', status: 302 },
    })
    emit('Network.responseReceived', {
      requestId: 'req-1', loaderId: 'loader-1', frameId: 'main', type: 'Document',
      response: { url: 'https://example.com/new', status: 200, statusText: 'OK' },
    })
    expect(tracker.lookupByLoader('loader-1')).toEqual({
      finalUrl: 'https://example.com/new',
      status: 200,
      statusText: 'OK',
      statusKnown: true,
      redirects: [{ url: 'https://example.com/old', status: 302 }],
      source: 'network',
    })
    tracker.dispose()
  })

  it('忽略 iframe 主文档事件和子资源响应', () => {
    const { connection, emit } = fakeConnection()
    const tracker = new NavigationResponseTracker(connection)
    tracker.setMainFrameId('main')
    emit('Network.requestWillBeSent', {
      requestId: 'iframe-1', loaderId: 'loader-iframe', frameId: 'child', type: 'Document',
      request: { url: 'https://example.com/frame' },
    })
    emit('Network.responseReceived', {
      requestId: 'iframe-1', loaderId: 'loader-iframe', frameId: 'child', type: 'Document',
      response: { url: 'https://example.com/frame', status: 403 },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'script-1', loaderId: 'loader-main', frameId: 'main', type: 'Script',
      request: { url: 'https://example.com/app.js' },
    })
    emit('Network.responseReceived', {
      requestId: 'script-1', loaderId: 'loader-main', frameId: 'main', type: 'Script',
      response: { url: 'https://example.com/app.js', status: 503 },
    })
    emit('Network.responseReceived', {
      requestId: 'xhr-1', loaderId: 'loader-main', frameId: 'main', type: 'XHR',
      response: { url: 'https://example.com/api', status: 429 },
    })
    expect(tracker.lookupByLoader('loader-iframe')).toBeUndefined()
    expect(tracker.lookupByLoader('loader-main')).toBeUndefined()
    tracker.dispose()
  })

  it('主文档加载失败记录网络错误，取消错误忽略', () => {
    const { connection, emit } = fakeConnection()
    const tracker = new NavigationResponseTracker(connection)
    tracker.setMainFrameId('main')
    emit('Network.requestWillBeSent', {
      requestId: 'req-1', loaderId: 'loader-1', frameId: 'main', type: 'Document',
      request: { url: 'https://down.example.com/' },
    })
    emit('Network.loadingFailed', {
      requestId: 'req-1', loaderId: 'loader-1', frameId: 'main', type: 'Document',
      canceled: true, errorText: 'net::ERR_ABORTED',
    })
    emit('Network.loadingFailed', {
      requestId: 'req-1', loaderId: 'loader-1', frameId: 'main', type: 'Document',
      canceled: false, errorText: 'net::ERR_CONNECTION_REFUSED',
    })
    expect(tracker.lookupByLoader('loader-1')).toEqual({
      requestedUrl: 'https://down.example.com/',
      statusKnown: false,
      networkError: 'net::ERR_CONNECTION_REFUSED',
      source: 'network',
    })
    tracker.dispose()
  })

  it('新导航不复用上一页状态，只接受 mark 之后的响应', () => {
    const { connection, emit } = fakeConnection()
    const tracker = new NavigationResponseTracker(connection)
    tracker.setMainFrameId('main')
    emit('Network.requestWillBeSent', {
      requestId: 'req-old', loaderId: 'loader-old', frameId: 'main', type: 'Document',
      request: { url: 'https://example.com/same' },
    })
    emit('Network.responseReceived', {
      requestId: 'req-old', loaderId: 'loader-old', frameId: 'main', type: 'Document',
      response: { url: 'https://example.com/same', status: 503 },
    })
    expect(tracker.lookupByLoader('loader-old')?.status).toBe(503)
    const mark = tracker.mark()
    expect(tracker.lookupAfter(mark, 'https://example.com/same')).toBeUndefined()
    expect(tracker.lookupByLoader('loader-new')).toBeUndefined()
    emit('Network.requestWillBeSent', {
      requestId: 'req-new', loaderId: 'loader-new', frameId: 'main', type: 'Document',
      request: { url: 'https://example.com/same' },
    })
    emit('Network.responseReceived', {
      requestId: 'req-new', loaderId: 'loader-new', frameId: 'main', type: 'Document',
      response: { url: 'https://example.com/same', status: 200 },
    })
    expect(tracker.lookupByLoader('loader-new')?.status).toBe(200)
    expect(tracker.lookupAfter(mark, 'https://example.com/same')?.status).toBe(200)
    tracker.dispose()
  })

  it('同 loaderId 的旧响应也不会越过 mark 被复用', () => {
    const { connection, emit } = fakeConnection()
    const tracker = new NavigationResponseTracker(connection)
    tracker.setMainFrameId('main')
    emit('Network.requestWillBeSent', {
      requestId: 'req-old', loaderId: 'loader-same', frameId: 'main', type: 'Document',
      request: { url: 'https://example.com/page' },
    })
    emit('Network.responseReceived', {
      requestId: 'req-old', loaderId: 'loader-same', frameId: 'main', type: 'Document',
      response: { url: 'https://example.com/page', status: 503 },
    })
    const mark = tracker.mark()
    expect(tracker.lookupByLoader('loader-same', mark)).toBeUndefined()
    expect(tracker.lookupAfter(mark, 'https://example.com/page')).toBeUndefined()
    emit('Network.requestWillBeSent', {
      requestId: 'req-same-doc', loaderId: 'loader-same', frameId: 'main', type: 'Document',
      request: { url: 'https://example.com/page#section' },
    })
    emit('Network.responseReceived', {
      requestId: 'req-same-doc', loaderId: 'loader-same', frameId: 'main', type: 'Document',
      response: { url: 'https://example.com/page#section', status: 200 },
    })
    expect(tracker.lookupByLoader('loader-same', mark)?.status).toBe(200)
    tracker.dispose()
  })
})
