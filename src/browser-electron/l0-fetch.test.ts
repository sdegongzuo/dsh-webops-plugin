import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const { fetchElectronResource, validateFetchHeaders, validateFetchCache } = createRequire(import.meta.url)('./l0-fetch.cjs') as {
  validateFetchHeaders: (headers: unknown) => Record<string, string>
  validateFetchCache?: (cache: unknown) => string | undefined
  fetchElectronResource: (options: Record<string, unknown>) => Promise<Record<string, unknown>>
}

function streamResponse(chunks: Uint8Array[], onCancel?: () => void, status = 200, headers?: Record<string, string>): Response {
  let sent = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent < chunks.length) controller.enqueue(chunks[sent++]!)
      else controller.close()
    },
    cancel() { onCancel?.() },
  })
  return new Response(stream, { status, ...(headers !== undefined ? { headers } : {}) })
}

describe('Electron L0 fetch（流式上限、header 黑名单与逐跳重定向）', () => {
  it('header 规则与 fetch-types 对齐：拒绝 proxy-*/sec-*、非法头名与 CRLF 值', () => {
    expect(validateFetchHeaders({ Accept: 'text/html', 'X-Trace': '1' })).toEqual({ Accept: 'text/html', 'X-Trace': '1' })
    for (const bad of [
      { 'Proxy-Authorization': 'Basic x' },
      { 'proxy-token': 'x' },
      { 'Sec-Fetch-Site': 'none' },
      { Cookie: 'a=b' },
      { 'bad header': 'x' },
      { 'X-Test': 'line1\r\nX-Evil: 1' },
    ]) {
      expect(() => validateFetchHeaders(bad)).toThrowError(expect.objectContaining({ code: 'BROWSER_INVALID_PARAMS' }))
    }
  })

  it('响应体流式读取：累计字节超过 maxBytes 立即 cancel，不全量缓冲响应', async () => {
    let cancelled = false
    const pullCount = vi.fn()
    const bigChunks = Array.from({ length: 20 }, () => new Uint8Array(200).fill(65))
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const idx = pullCount.mock.calls.length
        pullCount()
        if (idx < bigChunks.length) controller.enqueue(bigChunks[idx]!)
        else controller.close()
      },
      cancel() { cancelled = true },
    })
    const response = new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    const { readBoundedBody } = createRequire(import.meta.url)('./l0-fetch.cjs') as {
      readBoundedBody: (r: Response, max: number) => Promise<{ buffer: Buffer; bytes: number; retained: number; truncated: boolean }>
    }
    const out = await readBoundedBody(response, 100)
    expect(cancelled).toBe(true)
    expect(out.buffer.length).toBe(100)
    expect(out.retained).toBe(100)
    expect(out.truncated).toBe(true)
    expect(out.bytes).toBeGreaterThan(100)
    expect(pullCount.mock.calls.length).toBeLessThan(5)
    void bigChunks
  })

  it('截断响应优先使用 Content-Length 作为稳定 bytes，并附 retained_bytes', async () => {
    const chunks = [new Uint8Array(200).fill(65), new Uint8Array(200).fill(66), new Uint8Array(200).fill(67)]
    const out = await fetchElectronResource({
      url: 'https://pdf.test/large.pdf',
      headers: {},
      method: 'GET',
      maxBytes: 100,
      signal: new AbortController().signal,
      egressConfig: {},
      resolveEgressFn: () => ({ name: 'direct', mode: 'direct' }),
      egressManager: {
        ensureSession: async () => ({
          fetch: async () => streamResponse(chunks, undefined, 200, {
            'content-type': 'application/pdf',
            'content-length': '2002580',
          }),
        }),
      },
    })
    expect(out).toMatchObject({ ok: true, truncated: true, bytes: 2002580, retained_bytes: 100 })
  })

  it('redirect: manual 逐跳重做 resolveEgress 分流与协议检查，拒绝跳向非 http(s)', async () => {
    const calls: string[] = []
    const initModes: string[] = []
    const sessionA = { fetch: async (url: string, init: { redirect: string }) => {
      calls.push('A:' + url); initModes.push(init.redirect)
      return new Response(null, { status: 302, headers: { location: 'https://b.test/landing' } })
    } }
    const sessionB = { fetch: async (url: string, init: { redirect: string }) => {
      calls.push('B:' + url); initModes.push(init.redirect)
      return new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } })
    } }
    const ensureSession = vi.fn(async (resolved: { name: string }) => resolved.name === 'eg-b' ? sessionB : sessionA)
    const resolveEgressFn = vi.fn((_cfg: unknown, opts: { url: string }) => ({ name: opts.url.includes('b.test') ? 'eg-b' : 'eg-a' }))
    const base = { headers: {}, method: 'GET', maxBytes: 10000, signal: new AbortController().signal, egressConfig: {}, explicitEgress: undefined, egressManager: { ensureSession }, resolveEgressFn }

    const ok = await fetchElectronResource({ ...base, url: 'https://a.test/start' })
    expect(ok).toMatchObject({ ok: true, status: 200, finalUrl: 'https://b.test/landing', egress: 'eg-b', text: '{"ok":1}' })
    expect(calls).toEqual(['A:https://a.test/start', 'B:https://b.test/landing'])
    expect(initModes).toEqual(['manual', 'manual'])

    const blocked = await fetchElectronResource({
      ...base,
      url: 'https://a.test/start',
      egressManager: { ensureSession: async () => ({ fetch: async () => new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }) }) },
    })
    expect(blocked).toMatchObject({ ok: false, errorCode: 'L0_FETCH_FAILED' })
    expect(calls).toEqual(['A:https://a.test/start', 'B:https://b.test/landing'])
  })

  it('超过最大重定向跳数时返回 L0_FETCH_FAILED', async () => {
    const out = await fetchElectronResource({
      url: 'https://loop.test/', headers: {}, method: 'GET', maxBytes: 1024, signal: new AbortController().signal,
      egressConfig: {}, resolveEgressFn: () => ({ name: 'direct', mode: 'direct' }), egressManager: { ensureSession: async () => ({ fetch: async () => streamResponse([], undefined, 302, { location: '/next' }) }) },
    })
    expect(out).toMatchObject({ ok: false, errorCode: 'L0_FETCH_FAILED' })
    expect(String(out.error)).toContain('redirect limit')
  })

  it('Electron session.fetch 抛 Redirect was cancelled 时改用 net.request 逐跳跟随重定向', async () => {
    const hops: string[] = []
    const netModule = {
      request: (opts: { url: string; redirect: string }) => {
        hops.push(`${opts.redirect}:${opts.url}`)
        const listeners = new Map<string, (...args: unknown[]) => void>()
        return {
          setHeader: vi.fn(),
          abort: vi.fn(),
          on: (event: string, fn: (...args: unknown[]) => void) => { listeners.set(event, fn) },
          end: () => {
            if (opts.url.endsWith('/redirect/2')) listeners.get('redirect')?.(302, 'GET', 'https://a.test/redirect/1')
            else if (opts.url.endsWith('/redirect/1')) listeners.get('redirect')?.(302, 'GET', 'https://a.test/final')
          },
        }
      },
    }
    const ensureSession = vi.fn(async () => ({
      fetch: async (url: string) => {
        if (url.includes('/redirect/')) throw new Error('Redirect was cancelled')
        return new Response('{"reached":"final"}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
    }))
    const out = await fetchElectronResource({
      url: 'https://a.test/redirect/2', headers: {}, method: 'GET', maxBytes: 10000,
      signal: new AbortController().signal, egressConfig: {},
      resolveEgressFn: () => ({ name: 'direct', mode: 'direct' }),
      egressManager: { ensureSession },
      netModule,
    })
    expect(out).toMatchObject({ ok: true, status: 200, finalUrl: 'https://a.test/final', text: '{"reached":"final"}' })
    expect(hops).toEqual(['manual:https://a.test/redirect/2', 'manual:https://a.test/redirect/1'])
  })

  it('仅显式传入合法 cache 时透传给 session.fetch，并保留 cache-control/vary/content-language（Step 0.5 #13）', async () => {
    expect(validateFetchCache?.(undefined)).toBeUndefined()
    expect(validateFetchCache?.('default')).toBe('default')
    expect(validateFetchCache?.('no-store')).toBe('no-store')
    expect(validateFetchCache?.('reload')).toBe('reload')
    expect(() => validateFetchCache?.('force-cache')).toThrowError(expect.objectContaining({ code: 'BROWSER_INVALID_PARAMS' }))

    const capturedInits: Record<string, unknown>[] = []
    const ensureSession = vi.fn(async () => ({
      fetch: async (_url: string, init: Record<string, unknown>) => {
        capturedInits.push(init)
        return new Response('hello', {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'cache-control': 'no-cache',
            vary: 'Origin',
            'content-language': 'en-US',
            'set-cookie': 'sid=secret',
          },
        })
      },
    }))
    const base = {
      url: 'https://a.test/item', headers: {}, method: 'GET', maxBytes: 10000,
      signal: new AbortController().signal, egressConfig: {},
      resolveEgressFn: () => ({ name: 'direct', mode: 'direct' }),
      egressManager: { ensureSession },
    }
    const rDefault = await fetchElectronResource(base)
    const rNoStore = await fetchElectronResource({ ...base, cache: 'no-store' })
    const rReload = await fetchElectronResource({ ...base, cache: 'reload' })
    const rBad = await fetchElectronResource({ ...base, cache: 'invalid' })

    expect('cache' in capturedInits[0]!).toBe(false)
    expect(capturedInits[1]!['cache']).toBe('no-store')
    expect(capturedInits[2]!['cache']).toBe('reload')
    expect(rBad).toMatchObject({ ok: false, errorCode: 'BROWSER_INVALID_PARAMS' })
    expect(rDefault.headers).toEqual({
      'content-type': 'text/plain',
      'cache-control': 'no-cache',
      vary: 'Origin',
      'content-language': 'en-US',
    })
    expect(rNoStore.ok).toBe(true)
    expect(rReload.ok).toBe(true)
  })
})
