import { describe, expect, it } from 'vitest'
import { mount, CALLER } from './fetch-fixture.ts'
import { summarizeFetchFailures } from './fetch-batch.ts'
import { MAX_CONTENT_MAX_CHARS } from '../browser-cdp/page-content.ts'
import type { BrowserFetchPage } from './types.ts'

describe('B2/B3/B4: L1 槽位排队复用、navigate(content) 缓存对齐与失败分类汇总', () => {
  it('B2: 持满 7 个标签时两个并发 L1 ops.fetch 排队复用第 8 个槽位，峰值不超 8 且 0 失败页', async () => {
    const { browser, provider, main } = await mount({ maxOwnedTabs: 8 })
    // 占住额外 6 个标签（加上 main 共 7 个持久标签，只留 1 个槽位给 L1 抓页）
    for (let i = 0; i < 6; i++) {
      await browser.open({ url: `https://held.example.com/${i}`, newTab: true }, CALLER)
    }
    const livePool = new Set<string>()
    let peakLive = 0
    const origOpen = provider.open.bind(provider)
    const origClose = provider.close.bind(provider)
    const origNavigate = provider.navigate.bind(provider)
    provider.open = async (req) => {
      const session = await origOpen(req)
      livePool.add(session.id)
      peakLive = Math.max(peakLive, livePool.size)
      return session
    }
    provider.close = async (id) => {
      livePool.delete(id)
      return origClose(id)
    }
    provider.navigate = async (req, ...rest) => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return origNavigate(req, ...rest)
    }

    const [r1, r2] = await Promise.all([
      browser.fetch({ sessionId: main.id, transport: 'tab', concurrency: 2, timeoutMs: 3000, urls: ['https://a.example.com/1', 'https://b.example.com/2'] }, CALLER),
      browser.fetch({ sessionId: main.id, transport: 'tab', concurrency: 2, timeoutMs: 3000, urls: ['https://c.example.com/3', 'https://d.example.com/4'] }, CALLER),
    ])

    expect(r1.pages.every(p => p.ok)).toBe(true)
    expect(r2.pages.every(p => p.ok)).toBe(true)
    expect(r1.failure_summary).toBeUndefined()
    expect(r2.failure_summary).toBeUndefined()
    expect(peakLive).toBeLessThanOrEqual(1)
    expect(livePool.size).toBe(0)
    await browser.dispose()
  })

  it('B2: 8 个槽位全部被非抓页持久标签占满时仍立即失败返回 BROWSER_TOO_MANY_TABS', async () => {
    const { browser, main } = await mount({ maxOwnedTabs: 8 })
    for (let i = 0; i < 7; i++) {
      await browser.open({ url: `https://held.example.com/${i}`, newTab: true }, CALLER)
    }
    const started = Date.now()
    const res = await browser.fetch({
      sessionId: main.id, transport: 'tab', timeoutMs: 5000, urls: ['https://x.example.com/1'],
    }, CALLER)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(res.pages[0]).toMatchObject({ ok: false, errorCode: 'BROWSER_TOO_MANY_TABS' })
    expect(res.failure_summary).toEqual({ total: 1, by_reason: { tab_limit: 1 } })
    await browser.dispose()
  })

  it('B3: wait(observeView="content") 透传 maxChars=MAX_CONTENT_MAX_CHARS 与 snapshot(view="content") 对齐', async () => {
    const { browser, provider, main } = await mount()
    const observeCalls: Record<string, unknown>[] = []
    const origObserve = provider.observe.bind(provider)
    provider.observe = async (req, ...rest) => {
      observeCalls.push(req as Record<string, unknown>)
      return origObserve(req, ...rest)
    }
    await browser.mutate({ kind: 'wait', sessionId: main.id, until: 'stable', observeView: 'content', timeoutMs: 500 }, CALLER)
    const contentCall = observeCalls.find(call => call['view'] === 'content')
    expect(contentCall).toBeDefined()
    expect(contentCall?.['maxChars']).toBe(MAX_CONTENT_MAX_CHARS)
    await browser.dispose()
  })

  it('B4: summarizeFetchFailures 正确聚合 timeout/http_error/tab_limit/challenge/short_escalated_content 且不影响干净批次', () => {
    const z = { queue: 0, fetch_or_nav: 0, wait: 0, parse: 0 }
    const okPage: BrowserFetchPage = { url: 'https://ok.test', ok: true, transport_used: 'fetch', content_len: 200, timings_ms: z }
    expect(summarizeFetchFailures([okPage])).toBeUndefined()

    const mixed: BrowserFetchPage[] = [
      okPage,
      { url: 'https://short.test', ok: true, transport_used: 'tab_escalated', content_len: 5, diagnostic: 'Short escalated content ("hi"); pass readySelector or readyText to wait for async rendering.', timings_ms: z },
      { url: 'https://t1.test', ok: false, transport_used: 'tab_escalated', errorCode: 'FETCH_TIMEOUT', error: 'timeout after 1000ms', content_len: 0, timings_ms: z },
      { url: 'https://h1.test', ok: false, transport_used: 'fetch', errorCode: 'HTTP_ERROR', status: 500, error: 'HTTP 500', content_len: 0, timings_ms: z },
      { url: 'https://l1.test', ok: false, transport_used: 'tab', errorCode: 'BROWSER_TOO_MANY_TABS', error: 'limit', content_len: 0, timings_ms: z },
      { url: 'https://c1.test', ok: false, transport_used: 'tab', errorCode: 'CHALLENGE_UNRESOLVED', error: 'challenge', content_len: 0, timings_ms: z },
    ]
    expect(summarizeFetchFailures(mixed)).toEqual({
      total: 4,
      by_reason: { timeout: 1, http_error: 1, tab_limit: 1, challenge: 1 },
      short_escalated_content: 1,
    })
  })
})
