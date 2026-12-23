import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import BrowserRuntime from './index.ts'
import type {
  BrowserCaller, BrowserFetchRequest, BrowserFetchResource, BrowserObserveRequest,
  BrowserOpenRequest, BrowserProvider, BrowserNavigateRequest, BrowserMutationRequest,
  BrowserTabsRequest,
} from './index.ts'

const CALLER: BrowserCaller = { ownerId: 'challenge-owner' }
const PAGE = { url: 'https://example.com/', title: 'Example', epoch: 1 }

function makeProvider() {
  let seq = 0
  const snapshots = new Map<string, () => { title: string; outline: string }>()
  let polls = 0
  const provider: BrowserProvider & {
    l0: (request: BrowserFetchRequest) => Promise<readonly BrowserFetchResource[]>
    polls: () => number
  } = {
    id: 'cdp',
    available: () => true,
    fetchL0: async (request: BrowserFetchRequest) => provider.l0(request),
    l0: async request => request.urls.map(url => ({
      url, ok: true, status: 200, contentType: 'text/html',
      title: '请稍候…',
      text: '<html><head><title>请稍候…</title></head><body>## 正在进行安全验证 本网站使用安全服务防护恶意自动程序。</body></html>',
    })),
    polls: () => polls,
    open: async (request: BrowserOpenRequest) => {
      const id = 'tab' + (++seq)
      return { id, url: request.url ?? 'about:blank', title: 'new', epoch: 1 }
    },
    navigate: async (request: BrowserNavigateRequest) => ({
      id: request.sessionId, url: request.url ?? PAGE.url, title: PAGE.title, epoch: 1,
    }),
    observe: async (request: BrowserObserveRequest) => {
      polls += 1
      const view = snapshots.get((request as { sessionId: string }).sessionId)
      const current = view ?? (() => ({ title: PAGE.title, outline: 'content' }))
      const value = current()
      return {
        kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
        url: 'https://challenge.example.org/book', title: value.title, outline: value.outline,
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
    locate: async (request: { sessionId: string; ref: string }) => ({
      kind: 'locate' as const, sessionId: request.sessionId, epoch: 1, ref: request.ref,
      x: 0, y: 0, width: 1, height: 1, centered: false, scrollRequested: false,
    }),
    revalidate: async () => ({ kind: 'revalidate' as const, sessionId: 's1', epoch: 1, restored: [], failed: [] }),
    close: async () => undefined,
    setSnapshots: (value: Map<string, () => { title: string; outline: string }>) => snapshots,
  }
  return provider
}

async function mount() {
  const ctx = new Context()
  await ctx.plugin(BrowserRuntime, {} as never)
  const browser = ctx.browser
  const provider = makeProvider()
  browser.registerProvider(provider)
  const main = await browser.open({ url: PAGE.url }, CALLER)
  return { browser, provider, main }
}

describe('ops.fetch 统一挑战页升级与失败收敛', () => {
  it('L0 返回 200 中文 Cloudflare 挑战页时自动升级并在放行后返回正文', async () => {
    const { browser, provider, main } = await mount()
    let ready = false
    provider.observe = async (request: BrowserObserveRequest) => {
      ready = true
      return {
        kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
        url: 'https://challenge.example.org/book', title: '《蛊魔》紫楼著',
        outline: '《蛊魔》紫楼著 第一章 屠夫之子 ' + '正文'.repeat(40),
        refs: [], truncated: false, outlineLines: 1,
      }
    }
    provider.navigate = async (request: BrowserNavigateRequest) => ({
      id: request.sessionId, url: request.url ?? PAGE.url, title: PAGE.title, epoch: 1,
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://challenge.example.org/book'] }, CALLER)
    expect(ready).toBe(true)
    expect(result.pages[0]).toMatchObject({
      ok: true, transport_used: 'tab_escalated', escalation_reason: 'http_200_challenge',
    })
    expect(result.pages[0]?.text).toContain('第一章 屠夫之子')
    await browser.dispose()
  })

  it('L1 挑战页持续未放行时返回 CHALLENGE_UNRESOLVED，不把验证文案当正文', async () => {
    const { browser, provider, main } = await mount()
    provider.observe = async (request: BrowserObserveRequest) => ({
      kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
      url: 'https://challenge.example.org/book', title: '请稍候…',
      outline: '# 站点 ## 正在进行安全验证 本网站使用安全服务防护恶意自动程序。',
      refs: [], truncated: false, outlineLines: 1,
    })
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://challenge.example.org/book'], transport: 'tab', timeoutMs: 120,
    }, CALLER)
    expect(result.pages[0]).toMatchObject({
      ok: false, errorCode: 'CHALLENGE_UNRESOLVED', transport_used: 'tab',
    })
    expect(result.pages[0]?.error).toContain('challenge page remained unresolved')
    await browser.dispose()
  })
})
