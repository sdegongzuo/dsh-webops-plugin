import { describe, expect, it } from 'vitest'
import { mount, CALLER } from './fetch-fixture.ts'

describe('ops.fetch L1 标签池配额与 L0 challenge 兄弟页升级回归', () => {
  it('并发 L1 批次预占标签槽位：不超额开标签也不因槽位竞争产生 BROWSER_TOO_MANY_TABS 失败页', async () => {
    const { browser, provider, main } = await mount({ maxOwnedTabs: 4 })
    const livePool = new Set<string>()
    let peakPool = 0
    const origOpen = provider.open.bind(provider)
    const origClose = provider.close.bind(provider)
    const origNavigate = provider.navigate.bind(provider)
    provider.open = async (req) => {
      const session = await origOpen(req)
      livePool.add(session.id)
      peakPool = Math.max(peakPool, livePool.size)
      return session
    }
    provider.close = async (id) => { livePool.delete(id); return origClose(id) }
    provider.navigate = async (req, ...rest) => {
      await new Promise(resolve => setTimeout(resolve, 15))
      return origNavigate(req, ...rest)
    }

    const [r1, r2] = await Promise.all([
      browser.fetch({ sessionId: main.id, transport: 'tab', concurrency: 2, urls: Array.from({ length: 4 }, (_, i) => `https://a.example.com/${i}`) }, CALLER),
      browser.fetch({ sessionId: main.id, transport: 'tab', concurrency: 2, urls: Array.from({ length: 4 }, (_, i) => `https://b.example.com/${i}`) }, CALLER),
    ])
    expect(r1.pages.every(page => page.ok)).toBe(true)
    expect(r2.pages.every(page => page.ok)).toBe(true)
    expect(r1.pages.map(p => p.errorCode)).not.toContain('BROWSER_TOO_MANY_TABS')
    expect(r2.pages.map(p => p.errorCode)).not.toContain('BROWSER_TOO_MANY_TABS')
    expect(peakPool).toBeLessThanOrEqual(3)
    expect(provider.opened.length).toBeLessThanOrEqual(3)
    await browser.dispose()
  })

  it('跨源切换 close 失败与 worker 收尾 close 失败都不丢整批已完成结果', async () => {
    const { browser, provider, main } = await mount({ maxOwnedTabs: 8 })
    provider.close = async () => { throw new Error('tab already closed') }
    const result = await browser.fetch({
      sessionId: main.id, transport: 'tab', concurrency: 1,
      urls: ['https://a.example.com/1', 'https://b.example.com/2'],
    }, CALLER)
    expect(result.pages.map(page => page.ok)).toEqual([true, true])
    expect(result.pages.map(page => page.errorCode)).toEqual([undefined, undefined])
    await browser.dispose()
  })

  it('transport=auto：L0 同源兄弟页因 challenge 暂停后随探针升级 L1，探针放行后兄弟页一并返回', async () => {
    const { browser, provider, main } = await mount()
    const l0Urls: string[] = []
    provider.l0 = async request => {
      for (const url of request.urls) l0Urls.push(url)
      return request.urls.map(url => ({
        url, ok: true, status: 200, contentType: 'text/html',
        text: '<!DOCTYPE html><html><head><title>请稍候…</title></head><body>正在进行安全验证 本网站使用安全服务防护恶意自动程序。</body></html>',
      }))
    }
    // L1 只对 /a 模拟一次挑战页（首次 observe），其余返回正常正文；L1 探针通过挑战后应放行 /b。
    provider.observe = async (request) => ({
      kind: 'snapshot' as const, sessionId: request.sessionId, epoch: 1,
      url: request.sessionId, title: 'OK',
      outline: '正常正文内容已经出现，足够长的正文用于通过 L1 就绪判断并返回给调用方。'.repeat(4),
      refs: [], truncated: false, outlineLines: 1,
    })
    const urls = ['https://a.example.org/a', 'https://a.example.org/b', 'https://a.example.org/c']
    const result = await browser.fetch({ sessionId: main.id, urls, concurrency: 1, transport: 'auto', timeoutMs: 1500 }, CALLER)
    expect(l0Urls).not.toContain(urls[1])
    expect(l0Urls).not.toContain(urls[2])
    expect(result.pages.map(page => page.ok)).toEqual([true, true, true])
    expect(result.pages.every(page => page.transport_used === 'tab_escalated')).toBe(true)
    expect(provider.navigated.some(line => line.endsWith(urls[1]!))).toBe(true)
    expect(result.remaining).toEqual([])
    await browser.dispose()
  })

  it('transport=fetch：L0 同源暂停仍保留 SITE_CHALLENGE_PAUSED 且不升级 L1', async () => {
    const { browser, provider, main } = await mount()
    provider.l0 = async request => request.urls.map(url => ({
      url, ok: true, status: 200, contentType: 'text/html',
      text: '<!DOCTYPE html><html><head><title>请稍候…</title></head><body>正在进行安全验证 本网站使用安全服务防护恶意自动程序。</body></html>',
    }))
    const result = await browser.fetch({
      sessionId: main.id, urls: ['https://a.example.org/a', 'https://a.example.org/b'], concurrency: 1, transport: 'fetch',
    }, CALLER)
    expect(result.pages[1]).toMatchObject({ ok: false, errorCode: 'SITE_CHALLENGE_PAUSED', transport_used: 'fetch' })
    expect(result.remaining).toEqual(['https://a.example.org/b'])
    expect(provider.opened).toEqual([])
    await browser.dispose()
  })
})
