import { describe, expect, it } from 'vitest'
import { CALLER, PAGE, mount } from './fetch-fixture.ts'
import { clampFetchConcurrency, clampFetchMaxBytes, clampFetchTimeoutMs } from './fetch-types.ts'
import { parseFetchBody } from './fetch-parse.ts'

describe('ops.fetch 双通道并发引擎', () => {
  it('自动通道复用完整短静态正文，动态、截断与空壳仍升级', async () => {
    const { browser, provider, main } = await mount()
    const urls = ['list', 'detail', 'script', 'truncated', 'empty'].map(p => 'https://example.com/' + p)
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: true, status: 200, contentType: 'text/html',
      text: '<html><body><h1>索引</h1>' +
        (url.endsWith('/empty') ? '' : url.endsWith('/list') ? '<a href="/detail">详情</a>' : '<p>编号 12</p>') +
        (url.endsWith('/script') ? '<script src="/load.js"></script>' : '') + '</body></html>',
      truncated: url.endsWith('/truncated'), bytes: 95,
    }))
    for (const url of urls.slice(2)) provider.snapshots.set(url, 'rendered content')
    try {
      const result = await browser.fetch({ sessionId: main.id, urls }, CALLER)
      expect(result.pages.map(p => p.transport_used)).toEqual(['fetch', 'fetch', 'tab_escalated', 'tab_escalated', 'tab_escalated'])
      expect(result.pages[0]?.links?.[0]?.href).toBe(urls[1])
      expect(result.pages[1]?.text).toContain('编号 12')
      expect(provider.navigated).toHaveLength(3)
    } finally {
      await browser.dispose()
    }
  })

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

  it('在指定 egress 的标签内调用 fetch 时，L0 和 L1 默认继承该标签的 egress', async () => {
    const { browser, provider } = await mount()
    const seenL0Egress: (string | undefined)[] = []
    const seenOpenEgress: (string | undefined)[] = []
    const originalOpen = provider.open
    provider.open = async (request) => {
      seenOpenEgress.push(request.egress)
      const session = await originalOpen(request)
      return request.egress === undefined ? session : { ...session, egress: request.egress }
    }
    provider.l0 = async (request) => {
      seenL0Egress.push(request.egress)
      return request.urls.map(url => ({
        url, finalUrl: url, status: 200, ok: true, contentType: 'text/html',
        text: '<title>OK</title><p>' + 'x'.repeat(200) + '</p>',
        bytes: 220, truncated: false,
        ...(request.egress !== undefined ? { egress: request.egress } : {}),
      }))
    }

    const directTab = await browser.open({ url: 'https://direct.example/', newTab: true, egress: 'direct' }, CALLER)
    const l0Result = await browser.fetch({
      sessionId: directTab.id, urls: ['https://direct.example/a', 'https://other.example/b'], transport: 'fetch',
    }, CALLER)
    expect(seenL0Egress).toEqual(['direct', 'direct'])
    expect(l0Result.pages.every(page => page.ok && page.egress === 'direct')).toBe(true)

    const l1Result = await browser.fetch({
      sessionId: directTab.id, urls: ['https://direct.example/a', 'https://other.example/b'], transport: 'tab', concurrency: 1,
    }, CALLER)
    expect(seenOpenEgress).toEqual(['direct', 'direct'])
    expect(l1Result.pages.every(page => page.ok && page.egress === 'direct')).toBe(true)
    await browser.dispose()
  })

  it('parseFetchBody 通用提取 main_text 剥离导航与页脚噪声，纯正文不冗余返回', () => {
    const prose = '这是一段足够长的正文内容，用来验证通用主内容提取能够跳过顶部导航、侧边栏、页脚与相关链接列表，同时完整保留章节正文。'.repeat(6)
    const noisyHtml = [
      '<html><head><title>测试页</title></head><body>',
      '<header><a href="/">首页</a> <a href="/rank">排行榜</a></header>',
      '<nav><a href="/a">分类一</a> <a href="/b">分类二</a></nav>',
      '<div class="wrapper">',
      `<div class="article-body"><h1>第1章</h1><p>${prose}</p></div>`,
      '<aside><a href="/r1">推荐一</a> <a href="/r2">推荐二</a></aside>',
      '</div>',
      '<footer><p>版权所有 示例站点 备案号 1234567890 联系我们 声明</p><a href="/about">关于</a></footer>',
      '</body></html>',
    ].join('')
    const parsed = parseFetchBody(noisyHtml, 'text/html', 'https://example.com/ch1')
    expect(parsed.text).toContain('首页')
    expect(parsed.text).toContain('版权所有')
    expect(parsed.main_text).toBeDefined()
    expect(parsed.main_text).toContain('这是一段足够长的正文内容')
    expect(parsed.main_text).not.toContain('排行榜')
    expect(parsed.main_text).not.toContain('版权所有')
    expect(parsed.main_text).not.toContain('推荐一')
    expect(parsed.main_text!.length).toBeLessThan(parsed.text.length * 0.9)

    const cleanHtml = `<html><body><main><p>${prose}</p></main></body></html>`
    const cleanParsed = parseFetchBody(cleanHtml, 'text/html', 'https://example.com/clean')
    expect(cleanParsed.main_text).toBeUndefined()

    const longProse = '长章节正文段落内容，用来模拟真实长文页面外层包裹了导航与页脚但整体链接比例仍然较低的情况。'.repeat(80)
    const wrappedHtml = [
      '<html><body><div id="wrapper">',
      '<div class="nav"><a href="/1">首页导航</a><a href="/2">分类列表一</a><a href="/3">分类列表二</a><a href="/4">分类列表三</a><a href="/5">完本排行榜</a><a href="/6">我的书架</a></div>',
      '<div class="box_con">',
      '<div class="recommend">推荐阅读：<a href="/r1">推荐书籍一</a><a href="/r2">推荐书籍二</a><a href="/r3">推荐书籍三</a><a href="/r4">推荐书籍四</a><a href="/r5">推荐书籍五</a></div>',
      `<div id="content">${longProse}</div>`,
      '</div>',
      '<div class="footer"><a href="/f1">页脚链接一</a><a href="/f2">页脚链接二</a><a href="/f3">页脚链接三</a><a href="/f4">页脚链接四</a><p>本站所有内容均为示例转载作品，仅供测试通用主内容提取。Copyright Example Site All Rights Reserved.</p></div>',
      '</div></body></html>',
    ].join('')
    const wrappedParsed = parseFetchBody(wrappedHtml, 'text/html', 'https://example.com/long')
    expect(wrappedParsed.main_text).toBeDefined()
    expect(wrappedParsed.main_text).toContain('长章节正文段落内容')
    expect(wrappedParsed.main_text).not.toContain('首页导航')
    expect(wrappedParsed.main_text).not.toContain('推荐书籍一')
    expect(wrappedParsed.main_text).not.toContain('Copyright Example Site')
  })

  it('parseFetchBody 通用提取保留标题与元数据块，剥离导航、目录列表与页脚', () => {
    // 1. 文章内含 <header> 标题/署名/日期，站点顶部 <header> 为多链接导航栏。
    const articleHtml = [
      '<html><body>',
      '<header><a href="/">首页</a><a href="/news">要闻</a><a href="/tech">科技</a><a href="/about">关于</a></header>',
      '<article>',
      '<header><h1>通用主内容提取测试</h1><p>作者：张三 · 2026-12-24</p></header>',
      `<p>${'这是正文段落内容，验证文章内部标题与署名头不会被全局删除。'.repeat(6)}</p>`,
      '<aside><a href="/r1">延伸一</a><a href="/r2">延伸二</a></aside>',
      '</article>',
      '<footer>版权所有 示例站点</footer>',
      '</body></html>',
    ].join('')
    const article = parseFetchBody(articleHtml, 'text/html', 'https://example.com/article')
    expect(article.main_text).toContain('通用主内容提取测试')
    expect(article.main_text).toContain('作者：张三')
    expect(article.main_text).toContain('这是正文段落内容')
    expect(article.main_text).not.toContain('要闻')
    expect(article.main_text).not.toContain('延伸一')
    expect(article.main_text).not.toContain('版权所有')

    // 2. 详情型页面：低链接密度元数据块 + 描述正文 + 高链接密度列表块，应保留前两者并剥离后者。
    const tocItems = Array.from({ length: 40 }, (_, i) => `<dd><a href="/item/${i}">条目链接 ${i}</a></dd>`).join('')
    const detailHtml = [
      '<html><body><div class="shell">',
      '<div class="nav"><a href="/">首页</a><a href="/cat1">分类一</a><a href="/cat2">分类二</a><a href="/cat3">分类三</a></div>',
      '<div class="detail-top">',
      '<div class="meta"><h1>示例条目名称</h1><p>作者：<a href="/author/1">李四</a></p><p>状态：已更新</p><p>更新：2026-12-24 00:00:00</p><p>最新：<a href="/item/39">第 39 项</a></p></div>',
      `<div class="summary"><p>${'这是一段简短的条目简介正文，没有嵌套链接，不应因为链接惩罚而挤掉同级元数据块。'.repeat(3)}</p></div>`,
      '</div>',
      `<div class="toc"><dl>${tocItems}</dl></div>`,
      '<div class="footer"><p>示例底部声明 Copyright 2026</p></div>',
      '</div></body></html>',
    ].join('')
    const detail = parseFetchBody(detailHtml, 'text/html', 'https://example.com/detail')
    expect(detail.main_text).toBeDefined()
    expect(detail.main_text).toContain('示例条目名称')
    expect(detail.main_text).toContain('作者： 李四')
    expect(detail.main_text).toContain('状态：已更新')
    expect(detail.main_text).toContain('2026-12-24 00:00:00')
    expect(detail.main_text).toContain('这是一段简短的条目简介正文')
    expect(detail.main_text).not.toContain('分类二')
    expect(detail.main_text).not.toContain('条目链接 20')
    expect(detail.main_text).not.toContain('Copyright 2026')

    // 3. 含箭头实体与分隔符的翻页条/面包屑会被通用 linkDensity（去分隔符后）剔除。
    const pagedHtml = [
      '<html><body><div class="container">',
      '<div class="pager"><a href="/p1">上一页</a> &larr; <a href="/idx">返回目录</a> &rarr; <a href="/p3">下一页</a></div>',
      `<div class="body"><p>${'这是一段完整且独立的阅读正文内容，应当完整保留在主内容输出中。'.repeat(5)}</p></div>`,
      '<div class="pager"><a href="/p1">上一页</a> | <a href="/idx">返回目录</a> | <a href="/p3">下一页</a></div>',
      '</div></body></html>',
    ].join('')
    const paged = parseFetchBody(pagedHtml, 'text/html', 'https://example.com/p2')
    expect(paged.main_text).toBeDefined()
    expect(paged.main_text).toContain('完整且独立的阅读正文内容')
    expect(paged.main_text).not.toContain('返回目录')
    expect(paged.main_text).not.toContain('&larr;')
  })

  it('parseFetchBody 支持提取超过 200 个链接（上限 500）', () => {
    const linksHtml = Array.from({ length: 520 }, (_, i) => `<a href="/c/${i}">第${i}章</a>`).join('')
    const parsed = parseFetchBody(`<html><body>${linksHtml}</body></html>`, 'text/html', 'https://example.com/book')
    expect(parsed.links).toHaveLength(500)
    expect(parsed.links[0]).toEqual({ href: 'https://example.com/c/0', text: '第0章' })
    expect(parsed.links[499]).toEqual({ href: 'https://example.com/c/499', text: '第499章' })
  })
})
