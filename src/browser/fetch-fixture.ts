import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import BrowserRuntime from './index.ts'
import { clampFetchConcurrency, clampFetchMaxBytes, clampFetchTimeoutMs } from './fetch-types.ts'
import type {
  BrowserCaller,
  BrowserFetchRequest,
  BrowserFetchResource,
  BrowserMutationRequest,
  BrowserNavigateRequest,
  BrowserNavigationResponse,
  BrowserObserveRequest,
  BrowserOpenRequest,
  BrowserProvider,
  BrowserTabsRequest,
} from './index.ts'

export const CALLER: BrowserCaller = { ownerId: 'fetch-owner' }
export const PAGE = { url: 'https://example.com/', title: 'Example', epoch: 1 }

interface FetchProvider extends BrowserProvider {
  l0: (request: BrowserFetchRequest) => Promise<readonly BrowserFetchResource[]>
  fetchL0: (request: BrowserFetchRequest) => Promise<readonly BrowserFetchResource[]>
  opened: string[]
  closed: string[]
  navigated: string[]
  observed: string[]
  snapshots: Map<string, string>
  navigationResponse: (sessionId: string) => Promise<BrowserNavigationResponse | undefined>
  active: number
  peak: number
}

function makeProvider(): FetchProvider {
  let seq = 0
  const opened: string[] = []
  const closed: string[] = []
  const navigated: string[] = []
  const observed: string[] = []
  const snapshots = new Map<string, string>()
  const sessions = new Map<string, { url: string; navigation?: BrowserNavigationResponse }>()
  const provider: FetchProvider = {
    id: 'cdp',
    opened, closed, navigated, observed, snapshots,
    active: 0, peak: 0,
    available: () => true,
    l0: async request => request.urls.map(url => ({
      url, ok: true, status: 200, contentType: 'application/json',
      text: JSON.stringify({ url, body: 'x'.repeat(130) }), bytes: 160,
    })),
    fetchL0: async request => provider.l0(request),
    open: async (request: BrowserOpenRequest) => {
      const id = 'tab' + (++seq)
      opened.push(id)
      sessions.set(id, { url: request.url ?? 'about:blank' })
      return { id, url: request.url ?? 'about:blank', title: 'new', epoch: 1 }
    },
    navigate: async (request: BrowserNavigateRequest) => {
      navigated.push(request.sessionId + ':' + (request.url ?? ''))
      const targetUrl = request.url ?? PAGE.url
      const navigation: BrowserNavigationResponse = { finalUrl: targetUrl, status: 200, statusKnown: true, source: 'network' }
      sessions.set(request.sessionId, { url: targetUrl, navigation })
      return { id: request.sessionId, url: targetUrl, title: PAGE.title, epoch: 1, navigation }
    },
    navigationResponse: async sessionId => sessions.get(sessionId)?.navigation,
    observe: async (request: BrowserObserveRequest) => {
      observed.push(request.sessionId)
      const current = sessions.get(request.sessionId)?.url ?? PAGE.url
      provider.active += 1
      provider.peak = Math.max(provider.peak, provider.active)
      await new Promise(resolve => setTimeout(resolve, 10))
      provider.active -= 1
      return {
        kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
        url: current, title: PAGE.title,
        outline: snapshots.get(current) ?? 'content of ' + current,
        refs: [], truncated: false, outlineLines: 1,
      }
    },
    tabs: async (_request: BrowserTabsRequest) => ({ action: 'list' as const, tabs: [] }),
    mutate: async (request: BrowserMutationRequest) => ({
      kind: 'mutation' as const, sessionId: 's1', action: request.kind,
      epoch: 1, url: PAGE.url, title: PAGE.title, navigated: false,
    }),
    console: async () => ({
      kind: 'console' as const, sessionId: 's1', entries: [], buffered: 0,
      truncated: false, replayTruncated: false, document: 0, earlierDocuments: 0, truncatedByBudget: false,
    }),
    network: async () => ({ kind: 'network' as const, sessionId: 's1', action: 'list' as const, requests: [] }),
    execute: async () => ({
      kind: 'execute' as const, sessionId: 's1', method: 'Runtime.evaluate',
      epoch: 1, url: PAGE.url, navigated: false, truncated: false,
    }),
    locate: async (request) => ({
      kind: 'locate' as const, sessionId: 's1', epoch: 1, ref: request.ref,
      x: 0, y: 0, width: 1, height: 1, centered: false, scrollRequested: false,
    }),
    revalidate: async () => ({ kind: 'revalidate' as const, sessionId: 's1', epoch: 1, restored: [], failed: [] }),
    close: async (id: string) => {
      closed.push(id)
      sessions.delete(id)
    },
  }
  return provider
}

export async function mount(config: Record<string, unknown> = {}) {
  const ctx = new Context()
  await ctx.plugin(BrowserRuntime, config as never)
  const browser = ctx.browser
  const provider = makeProvider()
  browser.registerProvider(provider)
  const main = await browser.open({ url: PAGE.url }, CALLER)
  provider.opened.length = 0
  provider.closed.length = 0
  return { browser, provider, main }
}
