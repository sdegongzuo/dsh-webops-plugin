import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserRuntime } from './index.ts'
import { CdpBrowserProvider } from '../browser-cdp/provider.ts'
import { registerExecute } from '../tool-browser/tools/diagnostics.ts'

const endpoint = process.env['DSH_CDP_ENDPOINT']
const live = typeof endpoint === 'string' && endpoint.length > 0

async function startFixture() {
  const requests: string[] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    requests.push(path)
    const parts = path.split('/')
    const kind = parts[1] ?? ''
    const id = parts[2] ?? '0'
    if (kind === 'static') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><head><title>Static ${id}</title></head><body><h1>Static ${id}</h1><p>STATIC-OK-${id} ${'正文'.repeat(60)}</p><a href="/static/${id}/next">next</a><div data-ready="true"></div></body></html>`)
      return
    }
    if (kind === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ id, kind: 'json', value: `JSON-OK-${id}`, pad: 'x'.repeat(200) }))
      return
    }
    if (kind === 'unicode') {
      const body = '跨源中文🙂结束'
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end(body)
      return
    }
    if (kind === 'csr') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><head><title>CSR ${id}</title></head><body><div id="app">loading</div><div id="ready-host"></div><script>setTimeout(()=>{document.title='CSR ${id}';const h=document.getElementById('ready-host');h.innerHTML='<h1>CSR ${id}</h1><p>CSR-READY-${id} ${'动态'.repeat(80)}</p>';h.setAttribute('data-ready','true')},120)</script></body></html>`)
      return
    }
    if (kind === 'denied') {
      res.writeHead(403, { 'Content-Type': 'text/html', 'Set-Cookie': 'fixture=private' })
      res.end('<title>Forbidden</title><p>Access denied</p>')
      return
    }
    if (kind === 'challenge') {
      res.statusCode = 403
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><head><title>Just a moment...</title></head><body><p>Verify you are human</p><script>setTimeout(()=>{document.title='Challenge ${id}';document.body.innerHTML='<h1>Challenge ${id}</h1><p>CHALLENGE-READY-${id} ${'恢复'.repeat(80)}</p><div data-ready="true"></div>'},120)</script></body></html>`)
      return
    }
    if (kind === 'slow-csr') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><head><title>Slow CSR ${id}</title></head><body><div id="app">loading</div><script>setTimeout(()=>{const h=document.createElement('div');h.innerHTML='<p>SLOW-READY-${id}</p>';h.setAttribute('data-ready','true');document.body.appendChild(h)},4000)</script></body></html>`)
      return
    }
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { server, port, requests }
}

describe('ops.fetch 真实 Chrome 双通道', () => {
  it.runIf(live)('清场前区分持有、释放与关闭，空闲页仍然存在', async () => {
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const browser = ctx.browser
    const provider = new CdpBrowserProvider({ endpoint: endpoint! })
    browser.registerProvider(provider)
    const caller = { ownerId: 'fetch-live-ownership' }
    const held = async () => (await browser.tabs({ kind: 'list' }, caller)).tabs.map(t => t.sessionId)
    const tabs = async () => (await provider.tabs({ kind: 'list' })).tabs.map(t => t.sessionId).sort()
    try {
      const before = await tabs()
      const opened = await browser.open({}, caller)
      expect(await held()).toEqual([opened.id])
      expect(browser.releaseCaller(caller)).toBe(1)
      expect(await held()).toEqual([])
      expect(await tabs()).toEqual([...before, opened.id].sort())
      await browser.tabs({ kind: 'claim', sessionId: opened.id }, caller)
      await browser.close(opened.id, caller)
      expect(await held()).toEqual([])
      expect(await tabs()).toEqual(before)
    } finally {
      browser.releaseCaller(caller)
      await provider.dispose()
    }
  })

  it.runIf(live)('20 页含 5 个动态页和 2 个超时，保留顺序与成功项，普通拒绝不重试', async () => {
    const { server, port, requests } = await startFixture()
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const browser = ctx.browser
    const provider = new CdpBrowserProvider({ endpoint: endpoint! })
    browser.registerProvider(provider)
    const caller = { ownerId: 'fetch-live-timeout' }
    const base = `http://127.0.0.1:${port}`
    const urls = Array.from({ length: 20 }, (_, i) =>
      `${base}/${i === 6 || i === 18 ? 'slow-csr' : i % 4 === 0 ? 'csr' : 'static'}/${i}`)
    try {
      const { id: sessionId } = await browser.open({ url: base + '/static/main' }, caller)
      const tabs = async () => (await provider.tabs({ kind: 'list' })).tabs.map(t => t.sessionId).sort()
      const before = await tabs()
      const batch = await browser.fetch({ sessionId, urls, concurrency: 4, timeoutMs: 1800,
        readySelector: '[data-ready="true"]' }, caller)
      expect(batch.pages.map(p => p.url)).toEqual(urls)
      expect(batch.succeeded, JSON.stringify(batch.pages.filter(p => !p.ok))).toHaveLength(18)
      expect(batch.failed).toEqual([urls[6], urls[18]])
      for (const [i, page] of batch.pages.entries()) {
        const path = new URL(page.url).pathname
        expect(requests.filter(p => p === path)).toHaveLength(path.startsWith('/static/') ? 1 : 2)
        if (i === 6 || i === 18) expect(page.errorCode).toBe('FETCH_TIMEOUT')
        else expect(page.text).toContain(i % 4 === 0 ? 'CSR-READY-' + i : 'STATIC-OK-' + i)
      }
      expect(await tabs()).toEqual(before)
      const denied = await browser.fetch({ sessionId, urls: [base + '/denied/1'] }, caller)
      expect(denied.pages[0]).toMatchObject({ status: 403, ok: false, errorCode: 'HTTP_ERROR' })
      expect(requests.filter(p => p === '/denied/1')).toHaveLength(1)
      const forced = await browser.fetch({ sessionId, urls: [base + '/denied/2'], transport: 'fetch',
        readySelector: 'body' }, caller)
      expect(forced.pages[0]).toMatchObject({ status: 403, ok: false, transport_used: 'fetch' })
      expect(requests.filter(p => p === '/denied/2')).toHaveLength(1)
      const checked = await browser.fetch({ sessionId, urls: [base + '/denied/3'], readySelector: 'body' }, caller)
      expect(checked.pages[0]).toMatchObject({ status: 403, ok: false, errorCode: 'HTTP_ERROR' })
      expect(await tabs()).toEqual(before)
    } finally {
      browser.releaseCaller(caller)
      await provider.dispose()
      server.closeAllConnections()
      server.close()
    }
  }, 30000)

  it.runIf(live)('CDP L0 用 Network.loadNetworkResource 读取跨源 JSON，绕过页面 CORS 且保留原始字节', async () => {
    const { server: pageServer, port: pagePort } = await startFixture()
    const { server: resourceServer, port: resourcePort } = await startFixture()
    const provider = new CdpBrowserProvider({ endpoint: endpoint! })
    const base = `http://127.0.0.1:${pagePort}`
    let sessionId = ''
    try {
      sessionId = (await provider.open({ url: `${base}/static/l0` })).id
      const jsonUrl = `http://localhost:${String(resourcePort)}/json/cross-origin`
      const unicodeUrl = `http://localhost:${String(resourcePort)}/unicode/1`
      const challengeUrl = `http://localhost:${String(resourcePort)}/challenge/denied`
      const result = await provider.fetchL0({ sessionId, urls: [jsonUrl, challengeUrl, base + '/denied/4'], timeoutMs: 8_000 })
      expect(result[0]).toMatchObject({ url: jsonUrl, ok: true, status: 200, contentType: expect.stringContaining('application/json') })
      expect(result[0]?.text).toContain('JSON-OK-cross-origin')
      expect(JSON.parse(result[0]?.text ?? '{}')).toMatchObject({ kind: 'json', id: 'cross-origin' })
      expect(result[0]?.bytes).toBe(Buffer.byteLength(result[0]?.text ?? '', 'utf8'))
      expect(result[1]).toMatchObject({ url: challengeUrl, ok: false, status: 403, headers: { 'content-type': expect.stringContaining('text/html') } })
      expect(result[2]?.status).toBe(403)
      expect(JSON.stringify(result[2])).not.toContain('fixture=private')
      const unicode = await provider.fetchL0({ sessionId, urls: [unicodeUrl], maxBytes: 16 })
      expect(unicode[0]).toMatchObject({ url: unicodeUrl, ok: true, status: 200, bytes: Buffer.byteLength('跨源中文🙂结束'), truncated: true })
      expect(unicode[0]?.text).toBe('跨源中文🙂')
      const unsupported = await provider.fetchL0({ sessionId, urls: [jsonUrl], headers: { 'X-Test': 'blocked' } })
      expect(unsupported[0]).toMatchObject({ ok: false, errorCode: 'L0_UNAVAILABLE' })
    } finally {
      if (sessionId !== '') await provider.close(sessionId).catch(() => undefined)
      await provider.dispose()
      pageServer.closeAllConnections()
      resourceServer.closeAllConnections()
      pageServer.close()
      resourceServer.close()
    }
  }, 15000)

  it.runIf(live)('20 页混合集（静态/JSON/CSR 延迟/403 挑战升级）完整采集且不泄漏标签', async () => {
    const { server, port } = await startFixture()
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const browser = ctx.browser
    const provider = new CdpBrowserProvider({ endpoint: endpoint! })
    browser.registerProvider(provider)
    const caller = { ownerId: 'fetch-live' }
    const base = `http://127.0.0.1:${port}`
    const urls = [
      ...Array.from({ length: 10 }, (_, i) => `${base}/static/${String(i)}`),
      ...Array.from({ length: 4 }, (_, i) => `${base}/json/${String(i)}`),
      ...Array.from({ length: 4 }, (_, i) => `${base}/csr/${String(i)}`),
      ...Array.from({ length: 2 }, (_, i) => `${base}/challenge/${String(i)}`),
    ]
    let sessionId = ''
    try {
      const opened = await browser.open({ url: `${base}/static/0` }, caller)
      sessionId = opened.id
      const beforeTabs = (await provider.tabs({ kind: 'list' })).tabs.map(tab => tab.sessionId)
      const started = Date.now()
      const result = await browser.fetch({
        sessionId, urls, transport: 'auto', concurrency: 6, timeoutMs: 8000, readySelector: '[data-ready="true"]',
      }, caller)
      const elapsed = Date.now() - started
      expect(result.completed).toHaveLength(20)
      expect(result.remaining).toHaveLength(0)
      expect(result.transport_used).toBe('mixed')
      expect(result.pages).toHaveLength(20)
      const byUrl = new Map(result.pages.map(page => [page.url, page]))
      for (let i = 0; i < 10; i++) {
        const page = byUrl.get(`${base}/static/${String(i)}`)
        expect(page).toMatchObject({ ok: true, transport_used: 'fetch', status: 200 })
        expect(page?.text).toContain(`STATIC-OK-${String(i)}`)
      }
      for (let i = 0; i < 4; i++) {
        const page = byUrl.get(`${base}/json/${String(i)}`)
        expect(page).toMatchObject({ ok: true, transport_used: 'fetch', status: 200 })
        expect(page?.json).toMatchObject({ id: String(i), value: `JSON-OK-${String(i)}` })
      }
      for (let i = 0; i < 4; i++) {
        const page = byUrl.get(`${base}/csr/${String(i)}`)
        expect(page).toMatchObject({ ok: true, transport_used: 'tab_escalated', escalation_reason: 'empty_content' })
        expect(page?.text).toContain(`CSR-READY-${String(i)}`)
      }
      for (let i = 0; i < 2; i++) {
        const page = byUrl.get(`${base}/challenge/${String(i)}`)
        expect(page).toMatchObject({ ok: true, transport_used: 'tab_escalated', escalation_reason: 'http_403_challenge' })
        expect(page?.text).toContain(`CHALLENGE-READY-${String(i)}`)
      }
      const afterTabs = (await provider.tabs({ kind: 'list' })).tabs.map(tab => tab.sessionId)
      expect(afterTabs).toEqual(beforeTabs)
      console.info('fetch-live 20-page', JSON.stringify({
        elapsed_ms: elapsed,
        transport_used: result.transport_used,
        pages: result.pages.map(page => ({
          kind: new URL(page.url).pathname.split('/')[1],
          transport_used: page.transport_used,
          ok: page.ok,
          timings_ms: page.timings_ms,
        })),
      }))
    } finally {
      if (sessionId !== '') await provider.close(sessionId).catch(() => undefined)
      browser.releaseCaller(caller)
      await provider.dispose()
      server.closeAllConnections()
      server.close()
    }
  }, 30000)

  it.runIf(live)('L1 等待中取消返回部分结果与 remaining 并关闭自建标签', async () => {
    const { server, port } = await startFixture()
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const browser = ctx.browser
    const provider = new CdpBrowserProvider({ endpoint: endpoint! })
    browser.registerProvider(provider)
    const caller = { ownerId: 'fetch-live-cancel' }
    const base = `http://127.0.0.1:${port}`
    const urls = [
      ...Array.from({ length: 4 }, (_, i) => `${base}/static/${String(i)}`),
      ...Array.from({ length: 4 }, (_, i) => `${base}/slow-csr/${String(i)}`),
    ]
    let sessionId = ''
    try {
      const opened = await browser.open({ url: `${base}/static/0` }, caller)
      sessionId = opened.id
      const beforeTabs = (await provider.tabs({ kind: 'list' })).tabs.map(tab => tab.sessionId)
      const controller = new AbortController()
      const pending = browser.fetch({
        sessionId, urls, transport: 'auto', concurrency: 2, timeoutMs: 10000, readySelector: '[data-ready="true"]',
      }, caller, controller.signal)
      setTimeout(() => controller.abort(), 350)
      const result = await pending
      expect(result.pages).toHaveLength(8)
      expect(result.completed).toHaveLength(4)
      expect(result.remaining).toHaveLength(4)
      for (const page of result.pages) {
        if (page.url.includes('/slow-csr/')) {
          expect(page).toMatchObject({ ok: false, errorCode: 'FETCH_CANCELLED', transport_used: 'tab_escalated', escalation_reason: 'empty_content' })
        } else {
          expect(page).toMatchObject({ ok: true, transport_used: 'fetch' })
        }
      }
      const afterTabs = (await provider.tabs({ kind: 'list' })).tabs.map(tab => tab.sessionId)
      expect(afterTabs).toEqual(beforeTabs)
    } finally {
      if (sessionId !== '') await provider.close(sessionId).catch(() => undefined)
      browser.releaseCaller(caller)
      await provider.dispose()
      server.closeAllConnections()
      server.close()
    }
  }, 30000)

  it.runIf(live)('webpage_execute 脚本内 ops.fetch 一次完成 20 页混合采集', async () => {
    const { server, port } = await startFixture()
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const browser = ctx.browser
    const provider = new CdpBrowserProvider({ endpoint: endpoint! })
    browser.registerProvider(provider)
    let tool!: ToolDefinition
    registerExecute({ browser, tools: { register(def: ToolDefinition) { tool = def } }, effect() {} } as unknown as Context,
      new Map(), { pluginDataDir: join(tmpdir(), 'webops-fetch-live-exec') }, () => undefined)
    const caller = { ownerId: 'fetch-live-exec' }
    const exec = { agent: { id: caller.ownerId } } as unknown as ToolRunContext
    const base = `http://127.0.0.1:${port}`
    const urls = [
      ...Array.from({ length: 10 }, (_, i) => `${base}/static/${String(i)}`),
      ...Array.from({ length: 4 }, (_, i) => `${base}/json/${String(i)}`),
      ...Array.from({ length: 4 }, (_, i) => `${base}/csr/${String(i)}`),
      ...Array.from({ length: 2 }, (_, i) => `${base}/challenge/${String(i)}`),
    ]
    let sessionId = ''
    try {
      const opened = await browser.open({ url: `${base}/static/0` }, caller)
      sessionId = opened.id
      const started = Date.now()
      const result = await tool.execute({
        session_id: sessionId, mode: 'script', timeout_ms: 15000,
        code: `const r = await ops.fetch(${JSON.stringify(urls)}, { concurrency: 6, timeoutMs: 8000, readySelector: '[data-ready="true"]' })\nreturn { transport_used: r.transport_used, completed: r.completed.length, remaining: r.remaining.length, pages: r.pages.map(p => ({ url: p.url, ok: p.ok, transport_used: p.transport_used, reason: p.escalation_reason, csr: p.text?.includes('CSR-READY-') === true, challenge: p.text?.includes('CHALLENGE-READY-') === true })) }`,
      }, exec) as { value: { transport_used: string; completed: number; remaining: number; pages: { url: string; ok: boolean; transport_used: string; reason?: string; csr: boolean; challenge: boolean }[] } }
      const elapsed = Date.now() - started
      expect(result.value).toMatchObject({ transport_used: 'mixed', completed: 20, remaining: 0 })
      expect(result.value.pages).toHaveLength(20)
      expect(result.value.pages.filter(page => page.csr)).toHaveLength(4)
      expect(result.value.pages.filter(page => page.challenge)).toHaveLength(2)
      expect(result.value.pages.every(page => page.ok)).toBe(true)
      expect(result.value.pages.filter(page => page.transport_used === 'tab_escalated')).toHaveLength(6)
      console.info('fetch-live execute ops.fetch', JSON.stringify({ elapsed_ms: elapsed, transport_used: result.value.transport_used, completed: result.value.completed }))
    } finally {
      if (sessionId !== '') await provider.close(sessionId).catch(() => undefined)
      browser.releaseCaller(caller)
      await provider.dispose()
      server.closeAllConnections()
      server.close()
    }
  }, 30000)
})
