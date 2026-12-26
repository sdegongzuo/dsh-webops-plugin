import { describe, expect, it, vi } from 'vitest'
import { CALLER, PAGE, mount as mountBrowser } from './fetch-fixture.ts'
import type { BrowserObserveRequest, BrowserNavigateRequest } from './index.ts'

async function mount() {
  const fixture = await mountBrowser()
  fixture.provider.l0 = async request => request.urls.map(url => ({
    url, ok: true, status: 200, contentType: 'text/html',
    text: '<title>请稍候…</title><body>正在进行安全验证 本网站使用安全服务防护恶意自动程序。</body>',
  }))
  return fixture
}

describe('批次边界', () => {
  it.each(['fetch', 'tab'] as const)('%s 同源首探的排队时间不能占用下一页的单页预算', async transport => {
    const { browser, provider, main } = await mountBrowser()
    const urls = ['https://example.org/one', 'https://example.org/two']
    const load = provider.l0
    const navigate = provider.navigate
    const delay = () => new Promise(resolve => setTimeout(resolve, 70))
    provider.l0 = async req => { await delay(); return load(req) }
    provider.navigate = async req => { await delay(); return navigate(req) }
    vi.useFakeTimers()
    try {
      const pending = browser.fetch({ sessionId: main.id, urls, concurrency: 2, transport, timeoutMs: 100 }, CALLER)
      await vi.advanceTimersByTimeAsync(300)
      const batch = await pending
      expect(batch.succeeded).toEqual(urls)
      expect(batch.pages[1]?.timings_ms.queue).toBeGreaterThanOrEqual(70)
      expect(batch.pages[1]?.timings_ms.fetch_or_nav).toBe(70)
    } finally {
      vi.useRealTimers()
      await browser.dispose()
    }
  })

  it('强制 L0 不把挑战当正文，技术文章提及验证码不误判', async () => {
    const { browser, main, provider } = await mount()
    const request = { sessionId: main.id, urls: [PAGE.url] }
    const result = await browser.fetch({ ...request, transport: 'fetch' }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, errorCode: 'CHALLENGE_UNRESOLVED' })
    provider.l0 = async () => [{ url: PAGE.url, status: 200, ok: true, contentType: 'text/html',
      text: '<title>Release notes</title><body>Added reCAPTCHA and Turnstile. ' + 'Product changes. '.repeat(20) + '</body>' }]
    expect((await browser.fetch(request, CALLER)).pages[0]).toMatchObject({ ok: true, transport_used: 'fetch' })
    expect(provider.opened).toEqual([])
    await browser.dispose()
  })

  it('后台页导航前有归属，结束后释放，进度保留重复项', async () => {
    const { browser, main, provider } = await mount()
    const open = provider.open.bind(provider)
    const navigate = provider.navigate.bind(provider)
    const progress: number[] = []
    provider.open = async req => {
      expect(req.background).toBe(true)
      return open(req)
    }
    provider.navigate = async req => {
      expect(browser.assertHeld(req.sessionId, CALLER)).toBeTruthy()
      expect(() => browser.assertHeld(req.sessionId, { ownerId: 'other' })).toThrow()
      return navigate(req)
    }
    const r = await browser.fetch({ sessionId: main.id, urls: [PAGE.url, PAGE.url], concurrency: 1,
      transport: 'tab', onProgress: result => progress.push(result.completed!.length) }, CALLER)
    expect(r.pages.map(page => page.ok)).toEqual([true, true])
    expect(progress).toContain(1)
    expect(() => browser.assertHeld(provider.opened[0]!, CALLER)).toThrow()
    expect(provider.closed).toEqual(provider.opened)
    await browser.dispose()
  })
})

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
