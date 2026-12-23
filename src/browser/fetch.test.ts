import { describe, expect, it } from 'vitest'
import { CALLER, PAGE, mount } from './fetch-fixture.ts'
import { clampFetchConcurrency, clampFetchMaxBytes, clampFetchTimeoutMs } from './fetch-types.ts'

describe('ops.fetch 双通道并发引擎', () => {
  it('自定义请求头不会被 L1 静默丢弃，敏感头在派发前拒绝', async () => {
    const { browser, provider, main } = await mount()
    const request = { sessionId: main.id, urls: [PAGE.url] }
    let sent = false
    await expect(browser.fetch({ ...request, headers: { Cookie: 'no' }, onDispatch: () => { sent = true } }, CALLER))
      .rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS', dispatchState: 'not_dispatched' })
    const result = await browser.fetch({ ...request, transport: 'tab', headers: { Accept: 'text/plain' } }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, errorCode: 'L1_UNSUPPORTED_OPTIONS' })
    expect(sent).toBe(false)
    expect(provider.opened).toEqual([])
    await browser.dispose()
  })

  it('创建标签期间取消仍回收迟到的目标，原标签和配额均保留', async () => {
    const { browser, provider, main } = await mount({ maxOwnedTabs: 2 })
    const controller = new AbortController()
    const open = provider.open
    provider.open = async request => {
      const page = await open(request)
      request.onCreated?.(page.id)
      controller.abort()
      return page
    }
    const result = await browser.fetch({ sessionId: main.id, urls: [PAGE.url], transport: 'tab' }, CALLER, controller.signal)
    expect(result.remaining).toEqual([PAGE.url])
    expect(provider.closed).toEqual(provider.opened)
    expect(browser.assertHeld(main.id, CALLER)).toBeTruthy()
    provider.open = open
    const other = await browser.open({ newTab: true }, CALLER)
    await browser.close(other.id, CALLER)
    await browser.dispose()
  })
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
