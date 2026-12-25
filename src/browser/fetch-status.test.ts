import { describe, expect, it } from 'vitest'
import { CALLER, PAGE, mount as mountBrowser } from './fetch-fixture.ts'
import { BrowserError, type BrowserNavigationResponse, type BrowserObserveRequest } from './index.ts'

const HTML = (title: string, body: string) => ({ contentType: 'text/html', text: `<title>${title}</title><body>${body}</body>` })

async function mountTab(options: {
  navigation: (url: string) => BrowserNavigationResponse | Error
  observe?: (url: string, sessionId: string) => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof mountBrowser>>['provider']['observe']>>> | ReturnType<Awaited<ReturnType<typeof mountBrowser>>['provider']['observe']>
} = { navigation: url => ({ finalUrl: url, status: 200, statusKnown: true, source: 'network' }) }) {
  const fixture = await mountBrowser()
  const { provider } = fixture
  const latest = new Map<string, BrowserNavigationResponse>()
  provider.l0 = async request => request.urls.map(url => ({
    url, ok: true, status: 200, ...HTML('Challenge', '请稍候… 正在进行安全验证 本网站使用安全服务防护恶意自动程序。'),
  }))
  provider.navigate = async request => {
    const url = request.url ?? PAGE.url
    const result = options.navigation(url)
    if (result instanceof Error) throw result
    latest.set(request.sessionId, result)
    return { id: request.sessionId, url: result.finalUrl ?? url, title: 'Page', epoch: 1, navigation: result }
  }
  provider.navigationResponse = async sessionId => latest.get(sessionId)
  if (options.observe !== undefined) {
    provider.observe = async (request: BrowserObserveRequest) => {
      const current = latest.get(request.sessionId)?.finalUrl ?? PAGE.url
      const matched = options.observe!(current, request.sessionId)
      return await matched as never
    }
  }
  return fixture
}

describe('L1 主文档 HTTP 状态与失败分类', () => {
  it('HTTP 200 正文有效时成功并带状态', async () => {
    const { browser, main } = await mountTab()
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://ok.example.org/a'], transport: 'tab' }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: true, status: 200, transport_used: 'tab' })
    expect(result.succeeded).toEqual(['https://ok.example.org/a'])
    expect(result.failed).toEqual([])
    await browser.dispose()
  })

  it('302 → 200 保留最终 URL 与最终状态', async () => {
    const { browser, main } = await mountTab({
      navigation: url => url.endsWith('/old')
        ? { finalUrl: 'https://ok.example.org/new', status: 200, statusKnown: true, source: 'network', redirects: [{ url, status: 302 }] }
        : { finalUrl: url, status: 200, statusKnown: true, source: 'network' },
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://ok.example.org/old'], transport: 'tab' }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: true, status: 200, finalUrl: 'https://ok.example.org/new' })
    await browser.dispose()
  })

  it.each([
    [403, 'HTTP_ERROR', false],
    [429, 'RATE_LIMITED', true],
    [503, 'HTTP_ERROR', true],
  ] as const)('非挑战 HTTP %s 返回 %s 并保留诊断摘要', async (status, errorCode, retryable) => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, status, statusKnown: true, source: 'network' }),
    })
    provider.observe = async request => ({
      kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
      url: 'https://err.example.org/p', title: 'Service page',
      outline: 'Error page body with useful diagnostics for the failed request.',
      refs: [], truncated: false, outlineLines: 1,
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://err.example.org/p'], transport: 'tab' }, CALLER)
    expect(result.pages[0]).toMatchObject({
      ok: false, status, errorCode, retryable,
      title: 'Service page',
    })
    expect(result.pages[0]?.diagnostic).toContain('Error page body')
    expect(result.failed).toEqual(['https://err.example.org/p'])
    expect(result.succeeded).toEqual([])
    await browser.dispose()
  })

  it('HTTP 503 挑战页返回 CHALLENGE_UNRESOLVED 而非 HTTP_ERROR 或成功', async () => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, status: 503, statusKnown: true, source: 'network' }),
    })
    provider.observe = async request => ({
      kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
      url: 'https://cf.example.org/a', title: '请稍候…',
      outline: '正在进行安全验证 本网站使用安全服务防护恶意自动程序。',
      refs: [], truncated: false, outlineLines: 1,
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://cf.example.org/a'], transport: 'tab', timeoutMs: 120 }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, status: 503, errorCode: 'CHALLENGE_UNRESOLVED' })
    await browser.dispose()
  })

  it('网络连接失败返回 NETWORK_ERROR', async () => {
    const { browser, main } = await mountTab({
      navigation: () => new BrowserError('net::ERR_CONNECTION_REFUSED', 'BROWSER_NAVIGATION_FAILED'),
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://down.example.org/'], transport: 'tab' }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, errorCode: 'NETWORK_ERROR', status_unknown: true })
    expect(result.pages[0]?.error).toContain('ERR_CONNECTION_REFUSED')
    await browser.dispose()
  })

  it('无法取得状态码时显式标记 status_unknown', async () => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, statusKnown: false, source: 'unknown' }),
    })
    provider.navigationResponse = async () => undefined
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://unknown.example.org/'], transport: 'tab' }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: true, status_unknown: true })
    expect(result.pages[0]?.status).toBeUndefined()
    await browser.dispose()
  })

  it('挑战页自行跳转放行后恢复采集，且只导航一次', async () => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, status: 503, statusKnown: true, source: 'network' }),
    })
    let observations = 0
    let navigations = 0
    const originalNavigate = provider.navigate
    provider.navigate = async request => {
      navigations += 1
      return originalNavigate(request)
    }
    provider.navigationResponse = async () => observations >= 2
      ? { finalUrl: 'https://solved.example.org/result', status: 200, statusKnown: true, source: 'network' }
      : { finalUrl: 'https://solved.example.org/result', status: 503, statusKnown: true, source: 'network' }
    provider.observe = async request => {
      observations += 1
      if (observations < 2) {
        return {
          kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
          url: 'https://solved.example.org/result', title: '请稍候…',
          outline: '正在进行安全验证 本网站使用安全服务防护恶意自动程序。',
          refs: [], truncated: false, outlineLines: 1,
        }
      }
      return {
        kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
        url: 'https://solved.example.org/result', title: 'Solved page',
        outline: '# Solved\n正文内容已经出现，足够长的正文用于通过就绪判断。'.repeat(3),
        refs: [], truncated: false, outlineLines: 1,
      }
    }
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://solved.example.org/result'], transport: 'tab', timeoutMs: 2000 }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: true, status: 200, transport_used: 'tab' })
    expect(result.pages[0]?.finalUrl).toBe('https://solved.example.org/result')
    expect(navigations).toBe(1)
    await browser.dispose()
  })

  it('明确要求真人交互的挑战立即返回未解决并跳过', async () => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, status: 403, statusKnown: true, source: 'network' }),
    })
    provider.observe = async request => ({
      kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
      url: 'https://captcha.example.org/', title: '人机验证',
      outline: '请完成人机验证 recaptcha',
      challenge: { state: 'blocking', resolved: false, kinds: ['recaptcha'], hint: 'ask user' },
      refs: [], truncated: false, outlineLines: 1,
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://captcha.example.org/'], transport: 'tab', timeoutMs: 5000 }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, status: 403, errorCode: 'CHALLENGE_UNRESOLVED' })
    expect(result.pages[0]?.error).toContain('human interaction')
    await browser.dispose()
  })

  it('探测为 weak 但标题或文案明确要求人机验证时立即返回未解决', async () => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, status: 200, statusKnown: true, source: 'network' }),
    })
    provider.observe = async request => ({
      kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
      url: 'https://captcha.example.org/', title: 'Example',
      outline: '请完成人机验证 recaptcha 后继续访问。',
      challenge: { state: 'weak', resolved: false, kinds: ['recaptcha'], hint: 'hidden widget' },
      refs: [], truncated: false, outlineLines: 1,
    })
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://captcha.example.org/'], transport: 'tab', timeoutMs: 5000 }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, status: 200, errorCode: 'CHALLENGE_UNRESOLVED' })
    expect(result.pages[0]?.error).toContain('human interaction')
    await browser.dispose()
  })

  it('同站点持续挑战时暂停后续并发请求，其他站点继续执行', async () => {
    const { browser, main, provider } = await mountTab({
      navigation: url => ({ finalUrl: url, status: 200, statusKnown: true, source: 'network' }),
    })
    const urlsBySession = new Map<string, string>()
    provider.navigate = async request => {
      provider.navigated.push(request.sessionId + ':' + (request.url ?? ''))
      const url = request.url ?? PAGE.url
      urlsBySession.set(request.sessionId, url)
      return { id: request.sessionId, url, title: 'Page', epoch: 1, navigation: { finalUrl: url, status: 200, statusKnown: true, source: 'network' } }
    }
    provider.observe = async request => {
      const current = urlsBySession.get(request.sessionId) ?? ''
      if (current.startsWith('https://blocked.example.org/')) {
        return {
          kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
          url: current, title: '请稍候…',
          outline: '正在进行安全验证 本网站使用安全服务防护恶意自动程序。',
          refs: [], truncated: false, outlineLines: 1,
        }
      }
      return {
        kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
        url: current, title: 'OK',
        outline: '正常正文内容已经出现，足够长的正文用于通过就绪判断。'.repeat(3),
        refs: [], truncated: false, outlineLines: 1,
      }
    }
    const urls = [
      'https://blocked.example.org/1',
      'https://blocked.example.org/2',
      'https://other.example.org/3',
    ]
    const result = await browser.fetch({ sessionId: main.id, urls, transport: 'tab', concurrency: 3, timeoutMs: 150 }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, errorCode: 'CHALLENGE_UNRESOLVED' })
    expect(result.pages[1]).toMatchObject({ ok: false, errorCode: 'SITE_CHALLENGE_PAUSED' })
    expect(result.pages[2]).toMatchObject({ ok: true, status: 200 })
    expect(result.remaining).toEqual(['https://blocked.example.org/2'])
    expect(result.not_started).toEqual(['https://blocked.example.org/2'])
    expect(result.succeeded).toEqual(['https://other.example.org/3'])
    expect(result.failed).toEqual(['https://blocked.example.org/1'])
    expect(provider.navigated.some(line => line.endsWith('https://blocked.example.org/2'))).toBe(false)
    expect(provider.navigated.some(line => line.endsWith('https://other.example.org/3'))).toBe(true)
    await browser.dispose()
  })
})

describe('L0 状态分类与列表区分', () => {
  it.each([
    [403, 'HTTP_ERROR'],
    [429, 'RATE_LIMITED'],
    [503, 'HTTP_ERROR'],
  ] as const)('L0 HTTP %s 不当作成功也不升级 L1', async (status, errorCode) => {
    const { browser, provider, main } = await mountBrowser()
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: false, status, ...HTML('Error', 'Access error page body with enough text to avoid empty escalation.'),
    }))
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://err.example.org/'] }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, status, errorCode })
    expect(provider.opened).toEqual([])
    await browser.dispose()
  })

  it('L0 状态未知时显式标记', async () => {
    const { browser, provider, main } = await mountBrowser()
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: true, status_unknown: true, ...HTML('OK', 'Valid content with enough characters for fetch.'.repeat(4)),
    }))
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://unknown.example.org/'] }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: true, status_unknown: true })
    await browser.dispose()
  })

  it('L0 网络失败缺少响应状态时显式标记 status_unknown', async () => {
    const { browser, provider, main } = await mountBrowser()
    provider.l0 = async request => request.urls.map(url => ({ url, ok: false, error: 'connection reset' }))
    const result = await browser.fetch({ sessionId: main.id, urls: ['https://down.example.org/'], transport: 'fetch' }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, errorCode: 'L0_FETCH_FAILED', status_unknown: true, retryable: true })
    expect(result.pages[0]?.status).toBeUndefined()
    provider.l0 = async request => request.urls.map(url => ({ url, ok: false, error: 'net::ERR_FAILED', errorCode: 'NETWORK_ERROR' }))
    const network = await browser.fetch({ sessionId: main.id, urls: ['https://down.example.org/'], transport: 'fetch' }, CALLER)
    expect(network.pages[0]).toMatchObject({ ok: false, errorCode: 'NETWORK_ERROR', status_unknown: true })
    await browser.dispose()
  })

  it('L0 同源首探针挑战后暂停同源后续 L0 请求，auto 模式交由 L1 探针放行兄弟页，其他源继续 L0', async () => {
    const { browser, provider, main } = await mountBrowser()
    const requested: string[] = []
    provider.l0 = async request => {
      requested.push(...request.urls)
      await new Promise(resolve => setTimeout(resolve, 20))
      return request.urls.map(url => {
        const challenge = HTML('请稍候…', '正在进行安全验证 本网站使用安全服务防护恶意自动程序。')
        const normal = HTML('其他站点', '其他站点的正常内容可以继续读取，不受前一个站点挑战影响。'.repeat(5))
        return { url, ok: true, status: 200, ...(url.includes('a.example.org/a') ? challenge : normal) }
      })
    }
    const result = await browser.fetch({
      sessionId: main.id,
      urls: ['https://a.example.org/a', 'https://a.example.org/b', 'https://b.example.org/c'],
      transport: 'auto', concurrency: 3,
    }, CALLER)
    expect(requested).toContain('https://a.example.org/a')
    expect(requested).not.toContain('https://a.example.org/b')
    expect(requested).toContain('https://b.example.org/c')
    expect(result.pages[0]).toMatchObject({ ok: true })
    expect(result.pages[1]).toMatchObject({ ok: true })
    expect(result.pages[2]).toMatchObject({ ok: true, status: 200, transport_used: 'fetch' })
    expect(result.not_started).toEqual([])
    await browser.dispose()
  })

  it('L0 403 挑战页升级 L1 后原地解除挑战，保留正文并返回 ok:true', async () => {
    const { browser, provider, main } = await mountBrowser()
    const latest = new Map<string, BrowserNavigationResponse>()
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: false, status: 403, ...HTML('Just a moment...', 'Verify you are human'),
    }))
    provider.navigate = async request => {
      const nav: BrowserNavigationResponse = { finalUrl: request.url ?? PAGE.url, status: 403, statusKnown: true, source: 'network' }
      latest.set(request.sessionId, nav)
      return { id: request.sessionId, url: nav.finalUrl!, title: 'Challenge', epoch: 1, navigation: nav }
    }
    provider.navigationResponse = async sessionId => latest.get(sessionId)
    let checks = 0
    provider.observe = async request => {
      checks += 1
      const resolved = checks >= 2
      return {
        kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
        url: 'https://challenge.example.org/doc',
        title: resolved ? 'Challenge Resolved' : 'Just a moment...',
        outline: resolved ? `CHALLENGE-READY-OK ${'正文内容'.repeat(40)}` : 'Verify you are human',
        refs: [], truncated: false, outlineLines: 1,
      }
    }
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://challenge.example.org/doc'], transport: 'auto', timeoutMs: 3000,
    }, CALLER)
    expect(result.pages[0]).toMatchObject({
      ok: true, status: 403, transport_used: 'tab_escalated', escalation_reason: 'http_403_challenge',
    })
    expect(result.pages[0]?.text).toContain('CHALLENGE-READY-OK')
    expect(result.succeeded).toEqual(['https://challenge.example.org/doc'])
    expect(result.failed).toEqual([])
    await browser.dispose()
  })

  it('L0 404/503 错误响应仍透传 finalUrl（含重定向后报错）', async () => {
    const { browser, provider, main } = await mountBrowser()
    provider.l0 = async request => request.urls.map(url => ({
      url, finalUrl: `${url}/landing`, ok: false, status: url.includes('503') ? 503 : 404,
      ...HTML('Error', 'Not found'),
    }))
    const result = await browser.fetch({
      sessionId: main.id,
      urls: ['https://err.example.org/404', 'https://err.example.org/503'],
      transport: 'fetch',
    }, CALLER)
    expect(result.pages[0]).toMatchObject({ ok: false, status: 404, finalUrl: 'https://err.example.org/404/landing' })
    expect(result.pages[1]).toMatchObject({ ok: false, status: 503, finalUrl: 'https://err.example.org/503/landing' })
    await browser.dispose()
  })
})
