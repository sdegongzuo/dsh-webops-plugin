import { describe, expect, it } from 'vitest'
import {
  NETWORK_LIST_MAX_CHARS,
  NETWORK_MAX_BASE64_CHARS,
  NETWORK_MAX_BODY_CHARS,
  NETWORK_MAX_HEADERS,
  NETWORK_MAX_HEADER_VALUE_CHARS,
  NETWORK_MAX_POST_DATA_CHARS,
  NETWORK_TABLE_CAPACITY,
  NetworkCollector,
  redactHeaders,
  redactPostData,
} from './network.ts'
import { createRedactionFingerprintSalt } from './redaction-fingerprint.ts'
import { CdpConnection } from './protocol.ts'
import type { CdpSocket } from './protocol.ts'

class EventSocket implements CdpSocket {
  closed = false
  readonly sent: { method: string; params: Record<string, unknown> }[] = []
  private readonly handlers = new Map<string, ((event: unknown) => void)[]>()

  muted = false

  constructor(private readonly body = 'pong', private readonly base64Encoded = false) {}

  send(data: string): void {
    const request = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> }
    const params = request.params ?? {}
    this.sent.push({ method: request.method, params })
    queueMicrotask(() => {
      const result = request.method === 'Network.getResponseBody'
        ? { body: this.body, base64Encoded: this.base64Encoded }
        : {}
      this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
    })
  }

  close(): void {
    this.closed = true
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(listener)
    this.handlers.set(type, list)
  }

  emit(method: string, params: unknown): void {
    if (this.muted) return
    this.dispatch('message', { data: JSON.stringify({ method, params }) })
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of [...this.handlers.get(type) ?? []]) listener(event)
  }
}

function requestEvent(requestId: string, method: string, url: string): Record<string, unknown> {
  return { requestId, request: { method, url } }
}

function responseEvent(requestId: string, url: string, status: number, mimeType?: string, fromDiskCache = false): Record<string, unknown> {
  return { requestId, response: { url, status, mimeType, fromDiskCache } }
}

describe('NetworkCollector', () => {
  it('tracks inflight: requestWillBeSent +1, loadingFinished/loadingFailed −1, never negative', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))
    expect(collector.inflight).toBe(0)

    socket.emit('Network.requestWillBeSent', requestEvent('a', 'GET', 'https://example.com/sse'))
    socket.emit('Network.requestWillBeSent', requestEvent('b', 'GET', 'https://example.com/img'))
    expect(collector.inflight).toBe(2)

    socket.emit('Network.loadingFinished', { requestId: 'b' })
    expect(collector.inflight).toBe(1)

    socket.emit('Network.loadingFailed', { requestId: 'a', errorText: 'net::ERR_ABORTED' })
    expect(collector.inflight).toBe(0)

    socket.emit('Network.loadingFinished', { requestId: 'ghost' })
    expect(collector.inflight).toBe(0)
  })

  it('collects request, response and failure events into a newest-first table', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('1', 'GET', 'https://api.example.com/x'))
    socket.emit('Network.responseReceived', responseEvent('1', 'https://api.example.com/x', 200, 'application/json'))
    socket.emit('Network.requestWillBeSent', requestEvent('2', 'POST', 'https://api.example.com/y'))
    socket.emit('Network.loadingFailed', { requestId: '2', errorText: 'net::ERR_FAILED' })
    socket.emit('Network.requestWillBeSent', requestEvent('3', 'GET', 'https://static.example.com/logo.png'))
    socket.emit('Network.responseReceived', responseEvent('3', 'https://static.example.com/logo.png', 200, 'image/png', true))

    const { requests: entries } = collector.list(50)
    expect(entries.map(entry => entry.requestId)).toEqual(['3', '2', '1'])
    expect(entries[0]).toMatchObject({ method: 'GET', mimeType: 'image/png', fromDiskCache: true })
    expect(entries[1]).toMatchObject({ method: 'POST', errorText: 'net::ERR_FAILED' })
    expect(entries[2]).toMatchObject({ method: 'GET', status: 200, mimeType: 'application/json' })
  })

  it('fetches a body with the requestId taken verbatim from the events ([V18])', async () => {
    const socket = new EventSocket('pong')
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('37668.2', 'GET', 'https://api.example.com/ping'))

    const result = await collector.body('37668.2', { timeoutMs: 100 })
    expect(result).toEqual({
      body: 'pong',
      base64Encoded: false,
      truncated: false,
      method: 'GET',
      url: 'https://api.example.com/ping',
    })
    const call = socket.sent.find(entry => entry.method === 'Network.getResponseBody')
    expect(call?.params).toEqual({ requestId: '37668.2' })
  })

  it('truncates an oversized response body and marks it truncated', async () => {
    const socket = new EventSocket('x'.repeat(25_000))
    const collector = new NetworkCollector(new CdpConnection(socket))

    const result = await collector.body('big', { timeoutMs: 100 })
    expect(result.truncated).toBe(true)
    expect(result.body.length).toBeLessThan(25_000)
    expect(result.body).toContain('truncated')
    expect(result.body).toContain(`truncated ${25_000 - NETWORK_MAX_BODY_CHARS} chars`)
  })

  it('caps a base64 body ten times tighter than a text body — binary is unreadable noise', async () => {
    const binary = 'iVBORw0KGgo'.repeat(3_000)
    const result = await new NetworkCollector(new CdpConnection(new EventSocket(binary, true)))
      .body('img', { timeoutMs: 100 })

    expect(result.base64Encoded).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.body).toContain(`truncated ${binary.length - NETWORK_MAX_BASE64_CHARS} chars`)
    expect(result.body.startsWith(binary.slice(0, NETWORK_MAX_BASE64_CHARS))).toBe(true)

    const text = await new NetworkCollector(new CdpConnection(new EventSocket('y'.repeat(36_000))))
      .body('big', { timeoutMs: 100 })
    expect(text.body.length).toBeGreaterThan(NETWORK_MAX_BASE64_CHARS * 5)
  })

  it('stops the list at the URL size budget and marks it as a budget cut, not a limit cut', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    const longUrl = (index: number): string => `https://example.com/${index}/${'u'.repeat(20_000)}`
    for (let index = 0; index < 5; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`r-${index}`, 'GET', longUrl(index)))
    }

    const budgeted = collector.list(50)
    expect(budgeted.requests)
      .toHaveLength(Math.ceil(NETWORK_LIST_MAX_CHARS / longUrl(0).length))
    expect(budgeted.requests[0]?.url.length).toBeGreaterThan(NETWORK_LIST_MAX_CHARS / 4)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.truncatedByBudget).toBe(true)

    const byLimit = collector.list(1)
    expect(byLimit.requests).toHaveLength(1)
    expect(byLimit.truncated).toBe(true)
    expect(byLimit.truncatedByBudget).toBe(false)

    expect(collector.list(50, 'nomatch')).toMatchObject({ truncated: false, truncatedByBudget: false })
  })

  it('never reports truncation when everything fits (budget accounting does not over-fire)', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('1', 'GET', 'https://api.example.com/x'))
    socket.emit('Network.requestWillBeSent', requestEvent('2', 'GET', 'https://api.example.com/y'))

    expect(collector.list(50)).toMatchObject({ truncated: false, truncatedByBudget: false })
    expect(collector.list(2)).toMatchObject({ truncated: false, truncatedByBudget: false })
    expect(collector.list(1)).toMatchObject({ truncated: true, truncatedByBudget: false })
  })

  it('filters by a case-insensitive URL substring', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('1', 'GET', 'https://api.example.com/users'))
    socket.emit('Network.requestWillBeSent', requestEvent('2', 'GET', 'https://static.example.com/app.js'))

    const { requests: matched } = collector.list(50, 'API.Example')
    expect(matched.map(entry => entry.requestId)).toEqual(['1'])
  })

  it('keeps an orphan response as a partial entry instead of dropping it ([V40])', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.responseReceived', responseEvent('orph-1', 'https://api.example.com/late', 200, 'text/html'))
    socket.emit('Network.loadingFailed', { requestId: 'orph-2', errorText: 'net::ERR_ABORTED' })

    const { requests: entries } = collector.list(50)
    expect(entries.map(entry => entry.requestId)).toEqual(['orph-2', 'orph-1'])
    expect(entries[1]).toMatchObject({
      url: 'https://api.example.com/late',
      status: 200,
      partial: true,
      reason: 'request-headers-missing',
    })
    expect(entries[1]?.method).toBeUndefined()
    expect(entries[0]).toMatchObject({ partial: true, reason: 'request-headers-missing', errorText: 'net::ERR_ABORTED' })
  })

  it('completes an entry whose response only arrives after re-attach (request started before detach)', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('r1', 'GET', 'https://api.example.com/slow'))
    socket.muted = true
    socket.muted = false
    socket.emit('Network.responseReceived', responseEvent('r1', 'https://api.example.com/slow', 200, 'text/html'))

    const entry = collector.get('r1')
    expect(entry).toMatchObject({ method: 'GET', status: 200, mimeType: 'text/html' })
    expect(entry?.partial).toBeUndefined()
    expect(entry?.reason).toBeUndefined()
  })

  it('loses a request that both started and finished during detach — permanently ([V38])', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('kept', 'GET', 'https://api.example.com/kept'))
    socket.muted = true
    socket.emit('Network.requestWillBeSent', requestEvent('lost', 'GET', 'https://api.example.com/lost'))
    socket.emit('Network.responseReceived', responseEvent('lost', 'https://api.example.com/lost', 200, 'text/html'))
    socket.muted = false
    socket.emit('Network.requestWillBeSent', requestEvent('kept-2', 'GET', 'https://api.example.com/kept-2'))

    const { requests } = collector.list(50)
    expect(requests.map(entry => entry.requestId)).toEqual(['kept-2', 'kept'])
    expect(collector.get('lost')).toBeUndefined()
  })

  it('updates an existing entry without marking it partial', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('1', 'GET', 'https://api.example.com/x'))
    socket.emit('Network.responseReceived', responseEvent('1', 'https://api.example.com/x', 304, 'text/html'))

    const entry = collector.get('1')
    expect(entry).toMatchObject({ method: 'GET', status: 304 })
    expect(entry?.partial).toBeUndefined()
    expect(entry?.reason).toBeUndefined()
  })

  it('caps the request table at its ring capacity, evicting the oldest requestId', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    for (let index = 1; index <= NETWORK_TABLE_CAPACITY + 5; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`r-${index}`, 'GET', `https://example.com/${index}`))
    }

    expect(collector.size).toBe(NETWORK_TABLE_CAPACITY)
    expect(collector.get('r-1')).toBeUndefined()
    expect(collector.get('r-6')).toBeDefined()
    expect(collector.get(`r-${NETWORK_TABLE_CAPACITY + 5}`)).toBeDefined()
  })

  it('caps the table by TOTAL url characters too, not only by entry count (2026-09-17)', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))
    const longUrl = `https://example.com/?q=${'x'.repeat(300_000)}`

    for (let index = 1; index <= 10; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`big-${index}`, 'GET', longUrl))
    }

    expect(collector.size).toBeLessThan(10)
    expect(collector.get('big-1')).toBeUndefined()
    expect(collector.get('big-10')).toBeDefined()
    expect(collector.size).toBeGreaterThanOrEqual(1)
  })

  it('does NOT let the byte budget shrink a table of normal-sized urls', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    for (let index = 1; index <= 50; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`r-${index}`, 'GET', `https://example.com/${index}`))
    }

    expect(collector.size).toBe(50)
    expect(collector.get('r-1')).toBeDefined()
  })

  it('hides earlier-document requests by default and reports how many are hidden (2026-09-14)', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('a-1', 'GET', 'https://wikipedia.org/'))
    socket.emit('Network.requestWillBeSent', requestEvent('a-2', 'GET', 'https://wikipedia.org/logo.png'))
    collector.noteNavigation()
    socket.emit('Network.requestWillBeSent', requestEvent('b-1', 'GET', 'https://httpbin.org/html'))

    const current = collector.list(50)
    expect(current.document).toBe(1)
    expect(current.requests.map(entry => entry.requestId)).toEqual(['b-1'])
    expect(current.earlierDocuments).toBe(2)

    const all = collector.list(50, undefined, true)
    expect(all.requests.map(entry => entry.requestId)).toEqual(['b-1', 'a-2', 'a-1'])
    expect(collector.get('a-1')).toBeDefined()
  })

  it('keeps a request in the document it started in, even if it is updated after a navigation', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('slow', 'GET', 'https://example.com/slow'))
    collector.noteNavigation()
    socket.emit('Network.responseReceived', responseEvent('slow', 'https://example.com/slow', 200, 'text/html'))

    expect(collector.get('slow')).toMatchObject({ document: 0, status: 200 })
    expect(collector.list(50).requests).toEqual([])
    expect(collector.list(50).earlierDocuments).toBe(1)
  })

  it('keeps one sequence when a request redirects, and the mark sits before later requests', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))
    socket.emit('Network.requestWillBeSent', requestEvent('old', 'GET', 'https://example.com/api/fast'))
    const mark = collector.mark()
    socket.emit('Network.requestWillBeSent', requestEvent('redir', 'GET', 'https://example.com/api/named'))
    socket.emit('Network.requestWillBeSent', requestEvent('redir', 'GET', 'https://example.com/api/named?op=save'))
    socket.emit('Network.responseReceived', responseEvent('redir', 'https://example.com/api/named?op=save', 200))
    socket.emit('Network.loadingFinished', { requestId: 'redir' })
    expect(collector.get('old')).toMatchObject({ seq: mark.seq })
    expect(collector.get('redir')).toMatchObject({ seq: mark.seq + 1, phase: 'finished', status: 200 })
  })

  it('redacts sensitive headers and bounds header count and value length (AC-33)', () => {
    const raw: Record<string, string> = {
      Authorization: 'Bearer super-secret',
      'Proxy-Authorization': 'Basic abc',
      Cookie: 'sid=123',
      'Set-Cookie': 'sid=456; HttpOnly',
      'X-API-Key': 'key-1',
      'X-Auth-Token': 'tok-1',
      'X-CSRF-Token': 'csrf-1',
      'X-XSRF-Token': 'xsrf-1',
      'X-Session-Id': 'sess-1',
      'Content-Type': 'application/json',
      'X-Long': 'v'.repeat(NETWORK_MAX_HEADER_VALUE_CHARS + 50),
    }
    for (let i = 0; i < 50; i += 1) raw[`X-Custom-${i}`] = `val-${i}`
    const redacted = redactHeaders(raw)!
    expect(Object.keys(redacted).length).toBe(NETWORK_MAX_HEADERS)
    expect(redacted['Authorization']).toBe('[REDACTED]')
    expect(redacted['Proxy-Authorization']).toBe('[REDACTED]')
    expect(redacted['Cookie']).toBe('[REDACTED]')
    expect(redacted['Set-Cookie']).toBe('[REDACTED]')
    expect(redacted['X-API-Key']).toBe('[REDACTED]')
    expect(redacted['X-Auth-Token']).toBe('[REDACTED]')
    expect(redacted['X-CSRF-Token']).toBe('[REDACTED]')
    expect(redacted['X-XSRF-Token']).toBe('[REDACTED]')
    expect(redacted['X-Session-Id']).toBe('[REDACTED]')
    expect(redacted['Content-Type']).toBe('application/json')
    expect(redacted['X-Long']).toBe(`${'v'.repeat(NETWORK_MAX_HEADER_VALUE_CHARS)}…`)
    expect(redactHeaders(null)).toBeUndefined()
    expect(redactHeaders({})).toBeUndefined()
  })

  it('redacts sensitive JSON and form-urlencoded postData and truncates oversized bodies (AC-33)', () => {
    const json = redactPostData(JSON.stringify({
      email: 'alice@example.com',
      password: 'pw',
      nested: { api_key: 'k', accessToken: 't', newPassword: 'np', csrfToken: 'ct', note: 'keep' },
      items: [{ client_secret: 's', name: 'ok' }],
    }), 'application/json')
    expect(json.truncated).toBe(false)
    expect(JSON.parse(json.text)).toEqual({
      email: 'alice@example.com',
      password: '[REDACTED]',
      nested: { api_key: '[REDACTED]', accessToken: '[REDACTED]', newPassword: '[REDACTED]', csrfToken: '[REDACTED]', note: 'keep' },
      items: [{ client_secret: '[REDACTED]', name: 'ok' }],
    })

    const form = redactPostData('user=bob&password=secret&token=abc&user[password]=nested&auth.token=dot', 'application/x-www-form-urlencoded')
    expect(form.truncated).toBe(false)
    expect(form.text).toBe('user=bob&password=[REDACTED]&token=[REDACTED]&user%5Bpassword%5D=[REDACTED]&auth.token=[REDACTED]')

    const malformedJson = redactPostData('{"email":"a@b.com","password":"pw-truncated","apiKey":"k1","nested":', 'application/json')
    expect(malformedJson.truncated).toBe(false)
    expect(malformedJson.text).toBe('{"email":"a@b.com","password":"[REDACTED]","apiKey":"[REDACTED]","nested":')

    const big = redactPostData('a'.repeat(NETWORK_MAX_POST_DATA_CHARS + 123), 'text/plain')
    expect(big.truncated).toBe(true)
    expect(big.text).toContain('truncated 123 chars')
  })

  it('stores redacted headers/postData and falls back to Network.getRequestPostData best-effort (AC-33)', async () => {
    const customSocket = new class extends EventSocket {
      postDataResult: { ok: boolean; data?: string } = { ok: true, data: '{"user":"a","password":"secret"}' }
      override send(data: string): void {
        const request = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> }
        this.sent.push({ method: request.method, params: request.params ?? {} })
        queueMicrotask(() => {
          if (request.method === 'Network.getRequestPostData') {
            if (this.postDataResult.ok) {
              this['dispatch']('message', { data: JSON.stringify({ id: request.id, result: { postData: this.postDataResult.data } }) })
            } else {
              this['dispatch']('message', { data: JSON.stringify({ id: request.id, error: { code: -32000, message: 'No post data' } }) })
            }
            return
          }
          const result = request.method === 'Network.getResponseBody'
            ? { body: '{"error":"invalid"}', base64Encoded: false }
            : {}
          this['dispatch']('message', { data: JSON.stringify({ id: request.id, result }) })
        })
      }
    }()
    const collector = new NetworkCollector(new CdpConnection(customSocket))

    customSocket.emit('Network.requestWillBeSent', {
      requestId: 'p1',
      request: {
        method: 'POST',
        url: 'https://api.example.com/submit',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        postData: '{"amount":-5,"api_key":"k-secret"}',
      },
    })
    customSocket.emit('Network.responseReceived', {
      requestId: 'p1',
      response: { url: 'https://api.example.com/submit', status: 422, mimeType: 'application/json', headers: { 'Set-Cookie': 'a=b', 'X-Trace': 't1' } },
    })
    expect(collector.list(10).requests[0]?.hasPostData).toBe(true)
    const b1 = await collector.body('p1', { timeoutMs: 100 })
    expect(b1).toMatchObject({
      method: 'POST',
      url: 'https://api.example.com/submit',
      status: 422,
      requestHeaders: { Authorization: '[REDACTED]', 'Content-Type': 'application/json' },
      responseHeaders: { 'Set-Cookie': '[REDACTED]', 'X-Trace': 't1' },
      postData: '{"amount":-5,"api_key":"[REDACTED]"}',
      postDataTruncated: false,
    })

    customSocket.emit('Network.requestWillBeSent', {
      requestId: 'p2',
      request: { method: 'POST', url: 'https://api.example.com/login', hasPostData: true, headers: { 'Content-Type': 'application/json' } },
    })
    const b2 = await collector.body('p2', { timeoutMs: 100 })
    expect(b2.postData).toBe('{"user":"a","password":"[REDACTED]"}')
    expect(customSocket.sent.some(c => c.method === 'Network.getRequestPostData' && c.params['requestId'] === 'p2')).toBe(true)

    customSocket.postDataResult = { ok: false }
    customSocket.emit('Network.requestWillBeSent', {
      requestId: 'p3',
      request: { method: 'POST', url: 'https://api.example.com/fail', hasPostData: true },
    })
    const b3 = await collector.body('p3', { timeoutMs: 100 })
    expect(b3.body).toBe('{"error":"invalid"}')
    expect(b3.postData).toBeUndefined()
  })

  it('将 CDP No data found for resource 错误翻译为自解释的响应体不可用提示', async () => {
    const customSocket = new class extends EventSocket {
      override send(data: string): void {
        const request = JSON.parse(data) as { id: number; method: string }
        queueMicrotask(() => {
          if (request.method === 'Network.getResponseBody') {
            this['dispatch']('message', {
              data: JSON.stringify({ id: request.id, error: { code: -32000, message: 'No data found for resource with given identifier' } }),
            })
            return
          }
          this['dispatch']('message', { data: JSON.stringify({ id: request.id, result: {} }) })
        })
      }
    }()
    const collector = new NetworkCollector(new CdpConnection(customSocket))
    customSocket.emit('Network.requestWillBeSent', {
      requestId: 'no-body-1',
      request: { method: 'GET', url: 'http://127.0.0.1:9798/api/health-check' },
    })
    customSocket.emit('Network.responseReceived', {
      requestId: 'no-body-1',
      response: { url: 'http://127.0.0.1:9798/api/health-check', status: 500, mimeType: 'application/json', headers: { 'Cache-Control': 'no-store', 'X-Audit-Code': 'NOSTORE-9815' } },
    })
    await expect(collector.body('no-body-1', { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'BROWSER_NETWORK_BODY_UNAVAILABLE',
      retry: 'never',
      message: expect.stringMatching(/Response body is unavailable for requestId="no-body-1" \(status 500\).*no-store.*X-Audit-Code: NOSTORE-9815/i) as unknown as string,
    })
  })

  it('将 CDP No resource with given identifier found 也翻译为 BROWSER_NETWORK_BODY_UNAVAILABLE', async () => {
    const customSocket = new class extends EventSocket {
      override send(data: string): void {
        const request = JSON.parse(data) as { id: number; method: string }
        queueMicrotask(() => {
          if (request.method === 'Network.getResponseBody') {
            this['dispatch']('message', {
              data: JSON.stringify({ id: request.id, error: { code: -32000, message: 'No resource with given identifier found' } }),
            })
            return
          }
          this['dispatch']('message', { data: JSON.stringify({ id: request.id, result: {} }) })
        })
      }
    }()
    const collector = new NetworkCollector(new CdpConnection(customSocket))
    await expect(collector.body('gone-1', { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'BROWSER_NETWORK_BODY_UNAVAILABLE',
      retry: 'never',
    })
  })
})

describe('NetworkCollector response.body redaction (Step 0.5 #16)', () => {
  const marker = 'resp-marker-7c3d9a1e-4321-8765-fedc'

  async function fetchBody(body: string, opts?: { mimeType?: string; headers?: Record<string, string>; base64Encoded?: boolean }) {
    const socket = new EventSocket(body, opts?.base64Encoded ?? false)
    const collector = new NetworkCollector(new CdpConnection(socket))
    socket.emit('Network.requestWillBeSent', requestEvent('r1', 'GET', 'https://api.example.com/item'))
    socket.emit('Network.responseReceived', {
      requestId: 'r1',
      response: {
        url: 'https://api.example.com/item',
        status: 200,
        mimeType: opts?.mimeType,
        headers: opts?.headers,
      },
    })
    return collector.body('r1', { timeoutMs: 100 })
  }

  it('redacts sensitive JSON fields, nested objects/arrays, and keeps valid JSON and public-control', async () => {
    const simple = await fetchBody(JSON.stringify({ token: marker, id_token: marker, public: 'public-control' }), { mimeType: 'application/json' })
    expect(simple.truncated).toBe(false)
    expect(simple.body).not.toContain(marker)
    expect(JSON.parse(simple.body)).toEqual({ token: '[REDACTED]', id_token: '[REDACTED]', public: 'public-control' })

    const nested = await fetchBody(JSON.stringify({
      user: { name: 'alice', credentials: { client_secret: marker, apiKey: marker } },
      items: [{ accessToken: marker, label: 'public-control' }, { refresh_token: marker }],
    }), { mimeType: 'application/json' })
    expect(nested.body).not.toContain(marker)
    expect(JSON.parse(nested.body)).toEqual({
      user: { name: 'alice', credentials: { client_secret: '[REDACTED]', apiKey: '[REDACTED]' } },
      items: [{ accessToken: '[REDACTED]', label: 'public-control' }, { refresh_token: '[REDACTED]' }],
    })
  })

  it('redacts malformed JSON, form-urlencoded responses, and oversized JSON crossing truncation boundary', async () => {
    const malformed = await fetchBody(`{"token":"${marker}","public":"public-control","broken":`, { mimeType: 'application/json' })
    expect(malformed.body).not.toContain(marker)
    expect(malformed.body).toBe('{"token":"[REDACTED]","public":"public-control","broken":')

    const form = await fetchBody(`user=bob&password=${marker}&token=${marker}&public=public-control`, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    })
    expect(form.body).not.toContain(marker)
    expect(form.body).toBe('user=bob&password=[REDACTED]&token=[REDACTED]&public=public-control')

    const pad = 'p'.repeat(NETWORK_MAX_BODY_CHARS - 12)
    const boundary = await fetchBody(`{"a":"${pad}","token":"${marker}","public":"public-control"}`, { mimeType: 'application/json' })
    expect(boundary.truncated).toBe(true)
    expect(boundary.body).not.toContain(marker)
    expect(boundary.body).not.toContain(marker.slice(0, 6))
  })

  it('leaves non-sensitive JSON, large non-sensitive JSON, error JSON, and base64 bodies byte-for-byte unchanged', async () => {
    const pretty = '{\n  "id": 1\n}'
    const rPretty = await fetchBody(pretty, { mimeType: 'application/json' })
    expect(rPretty.body).toBe(pretty)

    const large = JSON.stringify({ data: 'z'.repeat(260_000), tail: 'end' })
    const rLarge = await fetchBody(large, { mimeType: 'application/json' })
    expect(rLarge.truncated).toBe(true)
    expect(rLarge.body).toBe(`${large.slice(0, NETWORK_MAX_BODY_CHARS)}\n…[truncated ${large.length - NETWORK_MAX_BODY_CHARS} chars]`)

    const invalidAmount = '{"error":"invalid amount"}'
    const rErr = await fetchBody(invalidAmount, { mimeType: 'application/json' })
    expect(rErr.body).toBe(invalidAmount)

    const b64 = Buffer.from(`{"token":"${marker}"}`).toString('base64')
    const rB64 = await fetchBody(b64, { mimeType: 'application/octet-stream', base64Encoded: true })
    expect(rB64.base64Encoded).toBe(true)
    expect(rB64.body).toBe(b64)
  })

  it('redacts sensitive URL query/hash/credentials in list() and body() while preserving non-sensitive params', async () => {
    const socket = new EventSocket('{"ok":true}')
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('u1', 'GET', 'https://api.example.com/data?api_key=SECRET&rev=2'))
    socket.emit('Network.responseReceived', responseEvent('u1', 'https://api.example.com/data?api_key=SECRET&rev=2', 200, 'application/json'))
    socket.emit('Network.requestWillBeSent', requestEvent('u2', 'GET', 'https://user:pass@api.example.com/cb#access_token=SECRET'))
    socket.emit('Network.requestWillBeSent', requestEvent('u3', 'GET', 'https://api.example.com/list?page=1&sort=asc'))
    socket.emit('Network.requestWillBeSent', requestEvent('u4', 'GET', 'https://api.example.com/target?rev=2'))
    socket.emit('Network.requestWillBeSent', requestEvent('u5', 'GET', 'https://api.example.com/s?session_id=SECRET&tab=info'))

    const listed = collector.list(20)
    const byId = new Map(listed.requests.map(r => [r.requestId, r.url]))
    expect(byId.get('u1')).toBe('https://api.example.com/data?api_key=%5Bredacted%5D&rev=2')
    expect(byId.get('u2')).toBe('https://user:redacted@api.example.com/cb#access_token=%5Bredacted%5D')
    expect(byId.get('u3')).toBe('https://api.example.com/list?page=1&sort=asc')
    expect(byId.get('u4')).toBe('https://api.example.com/target?rev=2')
    expect(byId.get('u5')).toBe('https://api.example.com/s?session_id=%5Bredacted%5D&tab=info')
    expect(JSON.stringify(listed)).not.toContain('SECRET')
    expect(JSON.stringify(listed)).not.toContain(':pass@')

    const b1 = await collector.body('u1', { timeoutMs: 100 })
    expect(b1.url).toBe('https://api.example.com/data?api_key=%5Bredacted%5D&rev=2')
    expect(JSON.stringify(b1)).not.toContain('SECRET')
  })

  it('preserves pagination/count business keys while still redacting auth token keys', async () => {
    const payload = JSON.stringify({
      pageToken: 'page-cursor-1',
      nextPageToken: 'next-cursor-2',
      prevPageToken: 'prev-cursor-0',
      tokenCount: 128,
      tokensCount: 129,
      maxTokens: 4096,
      promptTokens: 100,
      completionTokens: 28,
      totalTokens: 128,
      token: 'SECRET-1',
      access_token: 'SECRET-2',
      refresh_token: 'SECRET-3',
      id_token: 'SECRET-4',
      csrfToken: 'SECRET-5',
      auth_token: 'SECRET-6',
      password: 'SECRET-7',
      api_key: 'SECRET-8',
      secret: 'SECRET-9',
    })
    const result = await fetchBody(payload, { mimeType: 'application/json' })
    const parsed = JSON.parse(result.body) as Record<string, unknown>
    expect(parsed).toEqual({
      pageToken: 'page-cursor-1',
      nextPageToken: 'next-cursor-2',
      prevPageToken: 'prev-cursor-0',
      tokenCount: 128,
      tokensCount: 129,
      maxTokens: 4096,
      promptTokens: 100,
      completionTokens: 28,
      totalTokens: 128,
      token: '[REDACTED]',
      access_token: '[REDACTED]',
      refresh_token: '[REDACTED]',
      id_token: '[REDACTED]',
      csrfToken: '[REDACTED]',
      auth_token: '[REDACTED]',
      password: '[REDACTED]',
      api_key: '[REDACTED]',
      secret: '[REDACTED]',
    })
  })

  it('redacts sensitive fields nested deeper than 16 levels (Step 0.5 #09)', async () => {
    let payload: Record<string, unknown> = { token: marker, public: 'keep' }
    for (let i = 0; i < 18; i += 1) {
      payload = { [`level${i}`]: payload }
    }
    const result = await fetchBody(JSON.stringify(payload), { mimeType: 'application/json' })
    expect(result.body).not.toContain(marker)
    expect(result.body).toContain('"[REDACTED]"')
    expect(result.body).toContain('"public":"keep"')
    // Ensure valid JSON
    expect(() => JSON.parse(result.body)).not.toThrow()
  })

  it('redacts sensitive fields without corrupting 64-bit integer literals when safe fallback suffices (Step 0.5 #09)', async () => {
    const raw = `{"orderId":9007199254740993,"token":"${marker}","public":"keep"}`
    const result = await fetchBody(raw, { mimeType: 'application/json' })
    expect(result.body).not.toContain(marker)
    expect(result.body).toContain('"orderId":9007199254740993')
    expect(result.body).toContain('"token":"[REDACTED]"')
    expect(result.body).toContain('"public":"keep"')

    // Deeply nested (18 levels) + 64-bit integer ID
    const deepRaw = '{"orderId":9007199254740993,' + Array.from({ length: 18 }, (_, i) => `"l${i}":{`).join('')
      + `"token":"${marker}"` + '}'.repeat(19)
    const deepResult = await fetchBody(deepRaw, { mimeType: 'application/json' })
    expect(deepResult.body).not.toContain(marker)
    expect(deepResult.body).toContain('"orderId":9007199254740993')
    expect(deepResult.body).toContain('"token":"[REDACTED]"')
  })

  it('redacts HTML password inputs, query links, inline script secrets, and plain text while preserving quotes and non-sensitive values', async () => {
    const html = [
      '<!doctype html><meta charset="utf-8">',
      '<p>公开字段：hello_public_ok</p>',
      '<input type="text" value="hello_public_ok">',
      `<input type="password" value="${marker}">`,
      `<input value='${marker}' type='password'>`,
      `<input type=password value=${marker}>`,
      `<a href="/secret/api?token=${marker}&page_token=pg_next_7">接口链接</a>`,
      `<a href="/secret/api?token=${marker}">末尾token</a>`,
      `<a href="/secret/api?api_key=${marker}&amp;page_token=pg_next_7">实体分隔</a>`,
      '<script>',
      `  console.log('debug token=' + "${marker}");`,
      `  console.error('Bearer ' + "${marker}");`,
      `  const r = await fetch('/secret/api?token=' + "${marker}" + '&page_token=pg_next_7');`,
      `  const auth = "Bearer ${marker}";`,
      `  const apiToken = "${marker}";`,
      `  console.log("bad token format", "Bearer format docs");`,
      '</script>',
    ].join('\n')

    const res = await fetchBody(html, { mimeType: 'text/html;charset=utf-8' })
    expect(res.body).not.toContain(marker)
    expect(res.body).not.toContain(marker.slice(0, 8))
    expect(res.body).toContain('hello_public_ok')
    expect(res.body).toContain('<input type="text" value="hello_public_ok">')
    expect(res.body).toContain('<input type="password" value="[REDACTED]">')
    expect(res.body).toContain("<input value='[REDACTED]' type='password'>")
    expect(res.body).toContain('<input type=password value="[REDACTED]">')
    expect(res.body).toContain('<a href="/secret/api?token=[REDACTED]&page_token=pg_next_7">')
    expect(res.body).toContain('<a href="/secret/api?token=[REDACTED]">')
    expect(res.body).toContain('<a href="/secret/api?api_key=[REDACTED]&amp;page_token=pg_next_7">')
    expect(res.body).toContain('bad token format')
    expect(res.body).toContain('Bearer format docs')

    const safeHtml = '<!doctype html><main><h1>Normal Page</h1><p>hello_public_ok</p></main>'
    const safeRes = await fetchBody(safeHtml, { mimeType: 'text/html' })
    expect(safeRes.body).toBe(safeHtml)

    const boundaryPad = 'x'.repeat(NETWORK_MAX_BODY_CHARS - 8)
    const longHtml = `<p>${boundaryPad}</p><input type="password" value="${marker}">`
    const longRes = await fetchBody(longHtml, { mimeType: 'text/html' })
    expect(longRes.truncated).toBe(true)
    expect(longRes.body).not.toContain(marker)
    expect(longRes.body).not.toContain(marker.slice(0, 6))

    const plainText = `status=ok\ntoken=${marker}\npage_token=pg_next_7\nAuthorization: Bearer ${marker}`
    const plainRes = await fetchBody(plainText, { mimeType: 'text/plain' })
    expect(plainRes.body).not.toContain(marker)
    expect(plainRes.body).toContain('status=ok')
    expect(plainRes.body).toContain('page_token=pg_next_7')
  })

  it('merges Network.responseReceivedExtraInfo Set-Cookie strictly redacted regardless of event order', () => {
    const marker = 'SYNTH_COOKIE_SECRET_99'
    const socket = new EventSocket('{}')
    const collector = new NetworkCollector(new CdpConnection(socket))
    try {
      // 顺序 1：ExtraInfo 先于 responseReceived 到达
      socket.emit('Network.requestWillBeSent', {
        requestId: 'r1',
        request: { url: 'https://example.test/api', method: 'GET' },
      })
      socket.emit('Network.responseReceivedExtraInfo', {
        requestId: 'r1',
        headers: { 'Set-Cookie': `session=${marker}; HttpOnly`, 'X-Trace': 'ok-1' },
      })
      socket.emit('Network.responseReceived', {
        requestId: 'r1',
        response: { url: 'https://example.test/api', status: 200, mimeType: 'application/json', headers: { 'Content-Type': 'application/json' } },
      })
      const r1 = collector.get('r1')
      expect(r1?.responseHeaders).toEqual({
        'Set-Cookie': '[REDACTED]',
        'X-Trace': 'ok-1',
        'Content-Type': 'application/json',
      })
      expect(JSON.stringify(r1)).not.toContain(marker)

      // 顺序 2：responseReceived 先于 ExtraInfo 到达
      socket.emit('Network.requestWillBeSent', {
        requestId: 'r2',
        request: { url: 'https://example.test/api2', method: 'GET' },
      })
      socket.emit('Network.responseReceived', {
        requestId: 'r2',
        response: { url: 'https://example.test/api2', status: 200, mimeType: 'application/json', headers: { 'Content-Type': 'application/json' } },
      })
      socket.emit('Network.responseReceivedExtraInfo', {
        requestId: 'r2',
        headers: { 'set-cookie': `sid=${marker}` },
      })
      const r2 = collector.get('r2')
      expect(r2?.responseHeaders).toMatchObject({
        'Content-Type': 'application/json',
        'set-cookie': '[REDACTED]',
      })
      expect(JSON.stringify(r2)).not.toContain(marker)
    } finally {
      collector.dispose()
    }
  })

  it('supports opt-in per-session random-salt fingerprints without leaking raw values or lengths', async () => {
    const secretA = 'SYNTH_FP_ALPHA_1234567890'
    const secretB = 'SYNTH_FP_BETA_Z'
    const salt1 = createRedactionFingerprintSalt()
    const salt2 = createRedactionFingerprintSalt()
    const socket = new EventSocket(JSON.stringify({ token: secretA, other_token: secretA, alt_token: secretB }))
    const collector = new NetworkCollector(new CdpConnection(socket), { redactionSalt: salt1 })
    try {
      socket.emit('Network.requestWillBeSent', {
        requestId: 'fp1',
        request: {
          url: 'https://example.test/api',
          method: 'POST',
          headers: { Authorization: secretA },
          postData: JSON.stringify({ password: secretA }),
        },
      })
      socket.emit('Network.responseReceivedExtraInfo', {
        requestId: 'fp1',
        headers: { 'Set-Cookie': secretA },
      })
      socket.emit('Network.responseReceived', {
        requestId: 'fp1',
        response: { url: 'https://example.test/api', status: 200, mimeType: 'application/json', headers: { 'Content-Type': 'application/json' } },
      })

      // 默认关闭：必须返回纯 [REDACTED]
      const plainList = collector.list(10)
      expect(plainList.requests[0]?.requestHeaders?.['Authorization']).toBe('[REDACTED]')
      expect(plainList.requests[0]?.responseHeaders?.['Set-Cookie']).toBe('[REDACTED]')
      const plainBody = await collector.body('fp1', { timeoutMs: 1000 })
      expect(plainBody.requestHeaders?.['Authorization']).toBe('[REDACTED]')
      expect(plainBody.responseHeaders?.['Set-Cookie']).toBe('[REDACTED]')
      expect(plainBody.postData).toBe('{"password":"[REDACTED]"}')
      expect(JSON.parse(plainBody.body)).toEqual({ token: '[REDACTED]', other_token: '[REDACTED]', alt_token: '[REDACTED]' })

      // 显式开启：同值同指纹、异值异指纹、固定 6 位 hex 不暴露长度
      const fpList = collector.list(10, undefined, false, true)
      const authTag = fpList.requests[0]?.requestHeaders?.['Authorization'] ?? ''
      const cookieTag = fpList.requests[0]?.responseHeaders?.['Set-Cookie'] ?? ''
      expect(authTag).toMatch(/^\[REDACTED#[0-9a-f]{6}\]$/)
      expect(cookieTag).toBe(authTag)
      const fpBody = await collector.body('fp1', { timeoutMs: 1000 }, false, true)
      const parsedBody = JSON.parse(fpBody.body) as Record<string, string>
      expect(parsedBody['token']).toBe(authTag)
      expect(parsedBody['other_token']).toBe(authTag)
      expect(parsedBody['alt_token']).toMatch(/^\[REDACTED#[0-9a-f]{6}\]$/)
      expect(parsedBody['alt_token']).not.toBe(authTag)
      expect(fpBody.postData).toBe(`{"password":"${authTag}"}`)
      expect(fpBody.body).not.toContain(secretA)
      expect(fpBody.body).not.toContain(secretB)

      // 跨会话不同随机盐 -> 指纹不同
      expect(salt2.tag(secretA)).not.toBe(authTag)
    } finally {
      collector.dispose()
    }
  })
})
