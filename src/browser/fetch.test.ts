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
  BrowserObserveRequest,
  BrowserOpenRequest,
  BrowserProvider,
  BrowserTabsRequest,
} from './index.ts'

const CALLER: BrowserCaller = { ownerId: 'fetch-owner' }
const PAGE = { url: 'https://example.com/', title: 'Example', epoch: 1 }

interface FetchProvider extends BrowserProvider {
  l0: (request: BrowserFetchRequest) => Promise<readonly BrowserFetchResource[]>
  fetchL0: (request: BrowserFetchRequest) => Promise<readonly BrowserFetchResource[]>
  opened: string[]
  closed: string[]
  navigated: string[]
  observed: string[]
  snapshots: Map<string, string>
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
  const sessions = new Map<string, { url: string }>()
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
      sessions.set(request.sessionId, { url: request.url ?? PAGE.url })
      return { id: request.sessionId, url: request.url ?? PAGE.url, title: PAGE.title, epoch: 1 }
    },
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

async function mount(config: Record<string, unknown> = {}) {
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

describe('ops.fetch 双通道并发引擎', () => {
  it('只读批量默认走 L0，逐项返回并保持输入顺序与重复来源', async () => {
    const { browser, provider, main } = await mount()
    const seen: string[] = []
    provider.l0 = async (request) => {
      seen.push(...request.urls)
      return request.urls.map((url) => ({
        url, ok: true, status: 200, contentType: 'application/json',
        text: JSON.stringify({ value: url.endsWith('/b') ? 'second' : 'dup ' + url, pad: 'x'.repeat(130) }), bytes: 160,
      }))
    }
    const urls = ['https://example.com/a', 'https://example.com/b', 'https://example.com/a']
    const result = await browser.fetch({ sessionId: main.id, urls }, CALLER)
    expect(seen.sort()).toEqual([...urls].sort())
    expect(result.transport_used).toBe('fetch')
    expect(result.pages.map(page => (page.json as { value: string }).value)).toEqual(['dup https://example.com/a', 'second', 'dup https://example.com/a'])
    expect(result.completed).toEqual(urls)
    expect(result.remaining ?? []).toEqual([])
    expect(provider.opened).toEqual([])
    await browser.dispose()
  })

  it('L0 命中硬异常信号时仅该页升级到 L1 池化标签，结束后回收', async () => {
    const { browser, provider, main } = await mount()
    provider.l0 = async request => request.urls.map((url) => ({
      url, ok: true, status: 200, contentType: 'text/html',
      text: url.endsWith('/spa')
        ? '<html><body><div id="app"></div><script src="/app.js"></script></body></html>'
        : '<html><body><article>' + 'plain article content long enough to read normally. '.repeat(4) + '</article></body></html>',
      bytes: 60,
    }))
    provider.snapshots.set('https://example.com/spa', 'rendered spa content')
    const result = await browser.fetch({
      sessionId: main.id,
      urls: ['https://example.com/plain', 'https://example.com/spa'],
    }, CALLER)
    expect(result.transport_used).toBe('mixed')
    expect(result.pages[0]).toMatchObject({ transport_used: 'fetch', ok: true })
    expect(result.pages[1]).toMatchObject({ transport_used: 'tab_escalated', ok: true, text: 'rendered spa content', escalation_reason: 'empty_content' })
    expect(provider.opened).toHaveLength(1)
    expect(provider.closed).toEqual(provider.opened)
    expect(provider.navigated).toEqual([provider.opened[0] + ':https://example.com/spa'])
    await browser.dispose()
  })

  it('L1 遇到 CF 安全验证页时不当作就绪，等放行后再返回正文', async () => {
    const { browser, provider, main } = await mount()
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: false, status: 403, contentType: 'text/html',
      text: '<html><body>' + 'x'.repeat(200) + '</body></html>', bytes: 240,
    }))
    let polls = 0
    provider.observe = async (request) => {
      polls += 1
      const current = (request as { sessionId: string }).sessionId
      const ready = polls >= 3
      return {
        kind: 'snapshot' as const, sessionId: current, epoch: 1,
        url: 'https://challenge.example.org/book', title: ready ? '《蛊魔》紫楼著' : '请稍候…',
        outline: ready ? '《蛊魔》紫楼著 第一章 屠夫之子 ' + '正文'.repeat(40) : '# 站点\n\n## 正在进行安全验证\n本网站使用安全服务防护恶意自动程序。',
        refs: [], truncated: false, outlineLines: 3,
      }
    }
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://challenge.example.org/book'], transport: 'tab', timeoutMs: 5000,
    }, CALLER)
    expect(polls).toBeGreaterThanOrEqual(3)
    expect(result.pages[0]).toMatchObject({ ok: true, title: '《蛊魔》紫楼著' })
    expect(result.pages[0]?.text).toContain('第一章 屠夫之子')
    await browser.dispose()
  })

  it('L1 并发受上限约束、标签在批次内复用并全部关闭', async () => {
    const { browser, provider, main } = await mount()
    const urls = Array.from({ length: 5 }, (_, index) => 'https://example.com/p' + index)
    const result = await browser.fetch({ sessionId: main.id, urls, transport: 'tab', concurrency: 2 }, CALLER)
    expect(result.pages.every(page => page.transport_used === 'tab' && page.ok)).toBe(true)
    expect(provider.opened).toHaveLength(2)
    expect(provider.closed.sort()).toEqual(provider.opened.sort())
    expect(provider.peak).toBeLessThanOrEqual(2)
    expect(new Set(provider.navigated.map(entry => entry.split(':')[0])).size).toBe(2)
    await browser.dispose()
  })

  it('L0 网络错误与超时在 auto 下不升级，保留 fetch 结果与 content_len', async () => {
    const { browser, provider, main } = await mount()
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: false, error: url.endsWith('/timeout') ? 'timeout' : 'network error',
      ...(url.endsWith('/timeout') ? { errorCode: 'FETCH_TIMEOUT' } : { errorCode: 'L0_NETWORK_ERROR' }),
    }))
    const result = await browser.fetch({
      sessionId: main.id,
      urls: ['https://example.com/timeout', 'https://example.com/network'],
    }, CALLER)
    expect(result.transport_used).toBe('fetch')
    expect(provider.opened).toEqual([])
    expect(provider.observed).toEqual([])
    expect(result.pages).toHaveLength(2)
    for (const page of result.pages) {
      expect(page).toMatchObject({ ok: false, transport_used: 'fetch', content_len: 0 })
      expect(page.error).toBeTruthy()
      expect(page.escalation_reason).toBeUndefined()
    }
    await browser.dispose()
  })

  it('L1 返回带层级的 headings 与按标题切分的 sections', async () => {
    const { browser, provider, main } = await mount()
    provider.observe = async (request) => ({
      kind: 'snapshot' as const, sessionId: (request as { sessionId: string }).sessionId, epoch: 1,
      url: 'https://example.com/doc', title: '文档',
      outline: '# 标题\n正文内容\n## 子节\n子节内容',
      headings: ['# 标题', '## 子节'],
      refs: [], truncated: false, outlineLines: 4,
    })
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://example.com/doc'], transport: 'tab',
    }, CALLER)
    expect(result.pages[0]).toMatchObject({
      ok: true,
      transport_used: 'tab',
      headings: [{ level: 1, text: '标题' }, { level: 2, text: '子节' }],
      sections: { 标题: '正文内容', 子节: '子节内容' },
      content_len: '# 标题\n正文内容\n## 子节\n子节内容'.length,
    })
    await browser.dispose()
  })

  it('L1 解析正文 Markdown 链接并按页面 URL 解析相对地址、去重限流', async () => {
    const { browser, provider, main } = await mount()
    provider.observe = async (request) => ({
      kind: 'snapshot' as const, sessionId: (request as { sessionId: string }).sessionId, epoch: 1,
      url: 'https://example.com/docs/page', title: '文档',
      outline: [
        '# 标题',
        '[文档](guide/intro) 与 [文档](guide/intro)',
        '[外链](https://other.example/x "标题")',
        '[锚点](#top) [脚本](javascript:void(0))',
      ].join('\n'),
      headings: ['# 标题'],
      refs: [], truncated: false, outlineLines: 4,
    })
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://example.com/docs/page'], transport: 'tab',
    }, CALLER)
    expect(result.pages[0]).toMatchObject({
      ok: true,
      transport_used: 'tab',
      links: [
        { href: 'https://example.com/docs/guide/intro', text: '文档' },
        { href: 'https://other.example/x', text: '外链' },
      ],
    })
    await browser.dispose()
  })

  it('抓取限幅对 NaN/Infinity 回退默认值，与宿主侧一致', () => {
    expect(clampFetchMaxBytes(Number.NaN)).toBe(500_000)
    expect(clampFetchMaxBytes(Number.POSITIVE_INFINITY)).toBe(500_000)
    expect(clampFetchTimeoutMs(Number.NaN)).toBe(15_000)
    expect(clampFetchConcurrency(Number.NaN, 6)).toBe(6)
    expect(clampFetchMaxBytes(2_000_000)).toBe(2_000_000)
    expect(clampFetchTimeoutMs(30_000)).toBe(30_000)
  })

  it('L1 并发与 open 共享 maxOwnedTabs 预留，容量为 0 时返回 BROWSER_TOO_MANY_TABS', async () => {
    const full = await mount({ maxOwnedTabs: 1 })
    const fullResult = await full.browser.fetch({
      sessionId: full.main.id, urls: ['https://example.com/a', 'https://example.com/b'], transport: 'tab',
    }, CALLER)
    expect(full.provider.opened).toEqual([])
    expect(fullResult.pages.every(page => page.ok === false && page.errorCode === 'BROWSER_TOO_MANY_TABS')).toBe(true)
    await full.browser.dispose()

    const { browser, provider, main } = await mount({ maxOwnedTabs: 2 })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalNavigate = provider.navigate
    provider.navigate = async (request) => {
      await gate
      return originalNavigate(request)
    }
    const fetching = browser.fetch({
      sessionId: main.id, urls: ['https://example.com/a', 'https://example.com/b'], transport: 'tab', concurrency: 3,
    }, CALLER)
    while (provider.opened.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
    await expect(browser.open({ url: 'https://example.com/new', newTab: true }, CALLER))
      .rejects.toMatchObject({ code: 'BROWSER_TOO_MANY_TABS' })
    release()
    const result = await fetching
    expect(provider.opened).toHaveLength(1)
    expect(result.pages.every(page => page.ok)).toBe(true)
    expect(provider.closed.sort()).toEqual(provider.opened.sort())
    await browser.dispose()
  })

  it('取消信号会中止批次并清理已创建的标签', async () => {
    const { browser, provider, main } = await mount()
    const controller = new AbortController()
    const originalNavigate = provider.navigate
    provider.navigate = async (request) => {
      controller.abort()
      return originalNavigate(request)
    }
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://example.com/1', 'https://example.com/2'], transport: 'tab', concurrency: 1,
    }, CALLER, controller.signal)
    expect((result.remaining ?? []).length).toBeGreaterThan(0)
    expect(result.pages.every(page => page.ok === false)).toBe(true)
    expect(provider.closed.sort()).toEqual(provider.opened.sort())
    await browser.dispose()
  })
})
