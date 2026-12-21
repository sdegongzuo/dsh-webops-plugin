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
import { CdpConnection } from './protocol.ts'
import type { CdpSocket } from './protocol.ts'

/**
 * 可注入 CDP 事件的假 socket：命令按脚本回复（默认空 result），
 * `Network.getResponseBody` 的返回体由 `body` 字段决定。
 */
class EventSocket implements CdpSocket {
  closed = false
  readonly sent: { method: string; params: Record<string, unknown> }[] = []
  private readonly handlers = new Map<string, ((event: unknown) => void)[]>()

  /**
   * detach 模拟：置 true 后 `emit` 的事件**不会**送达采集器。
   * CDP 会话不在线时就是这个效果 —— 事件不是迟到，是永久不到。
   */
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

  /** 注入一条 CDP 事件。 */
  emit(method: string, params: unknown): void {
    if (this.muted) return
    this.dispatch('message', { data: JSON.stringify({ method, params }) })
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of [...this.handlers.get(type) ?? []]) listener(event)
  }
}

/** 发起一个请求（建档的唯一来源）。 */
function requestEvent(requestId: string, method: string, url: string): Record<string, unknown> {
  return { requestId, request: { method, url } }
}

/** 补一个响应（更新 status / mimeType / fromDiskCache）。 */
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
    // 发出的就是事件里原样的 id —— 不存在任何映射表。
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
    const binary = 'iVBORw0KGgo'.repeat(3_000) // 36000 字符：超过两个上限，能看出分流
    const result = await new NetworkCollector(new CdpConnection(new EventSocket(binary, true)))
      .body('img', { timeoutMs: 100 })

    expect(result.base64Encoded).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.body).toContain(`truncated ${binary.length - NETWORK_MAX_BASE64_CHARS} chars`)
    // 前缀保留到 base64 上限为止 —— 够看出「这是什么格式」，读不出内容。
    expect(result.body.startsWith(binary.slice(0, NETWORK_MAX_BASE64_CHARS))).toBe(true)

    // 同一份长度，文本响应仍然拿得到 2 万字符：上限是**按编码分流**的，不是一刀切。
    const text = await new NetworkCollector(new CdpConnection(new EventSocket('y'.repeat(36_000))))
      .body('big', { timeoutMs: 100 })
    expect(text.body.length).toBeGreaterThan(NETWORK_MAX_BASE64_CHARS * 5)
  })

  it('stops the list at the URL size budget and marks it as a budget cut, not a limit cut', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    // 每条 URL 约 2 万字符（data: URI 就是这个量级）；预算 4 万 → 第三条被挡下。
    const longUrl = (index: number): string => `https://example.com/${index}/${'u'.repeat(20_000)}`
    for (let index = 0; index < 5; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`r-${index}`, 'GET', longUrl(index)))
    }

    // 闸门是在「push 之前」判 `>=`，所以放行条数 = ceil(预算 / 单条 URL 长度)。
    const budgeted = collector.list(50)
    expect(budgeted.requests)
      .toHaveLength(Math.ceil(NETWORK_LIST_MAX_CHARS / longUrl(0).length))
    expect(budgeted.requests[0]?.url.length).toBeGreaterThan(NETWORK_LIST_MAX_CHARS / 4)
    expect(budgeted.truncated).toBe(true)
    // 关键：这是**预算**截断 —— 调大 limit 拿不到更多，只能靠 url 过滤。
    expect(budgeted.truncatedByBudget).toBe(true)

    // 小 limit 时是「条数」截断：两个标志必须分得开，否则工具层会给出假建议。
    const byLimit = collector.list(1)
    expect(byLimit.requests).toHaveLength(1)
    expect(byLimit.truncated).toBe(true)
    expect(byLimit.truncatedByBudget).toBe(false)

    // 一条都不匹配时不算截断：没有「还有更多」这回事。
    expect(collector.list(50, 'nomatch')).toMatchObject({ truncated: false, truncatedByBudget: false })
  })

  it('never reports truncation when everything fits (budget accounting does not over-fire)', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('1', 'GET', 'https://api.example.com/x'))
    socket.emit('Network.requestWillBeSent', requestEvent('2', 'GET', 'https://api.example.com/y'))

    expect(collector.list(50)).toMatchObject({ truncated: false, truncatedByBudget: false })
    // 正则边界：恰好取满 `limit` 且没有更多时，也不能报截断。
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

    // detach 期间发起、re-attach 后完成的请求：`requestWillBeSent` 不会补发。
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
    // detach：这段窗口里什么都没发生（请求是在 detach **之前**发起的）。
    socket.muted = true
    socket.muted = false
    // re-attach 之后才完成：收尾链完整，不该被标成半截记录。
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
    // detach：这期间发生的一切事件一条都到不了采集器（不是迟到，是永久不到）。
    socket.muted = true
    socket.emit('Network.requestWillBeSent', requestEvent('lost', 'GET', 'https://api.example.com/lost'))
    socket.emit('Network.responseReceived', responseEvent('lost', 'https://api.example.com/lost', 200, 'text/html'))
    socket.muted = false
    socket.emit('Network.requestWillBeSent', requestEvent('kept-2', 'GET', 'https://api.example.com/kept-2'))

    const { requests } = collector.list(50)
    expect(requests.map(entry => entry.requestId)).toEqual(['kept-2', 'kept'])
    // 这条断言的是「它确实没来」——[V38] 是已知且接受的能力边界，将来谁想加
    // 「detach 期间的事件回填」，得先证明 CDP 真有这个能力，而不是把这条删掉。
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
    // 单条 300K 字符：十条就 3M > 2M 预算，而条数（10）远不到 500 ——
    // 只按条数封顶的话这十条会全留着，常驻 3MB 只为十条请求。
    const longUrl = `https://example.com/?q=${'x'.repeat(300_000)}`

    for (let index = 1; index <= 10; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`big-${index}`, 'GET', longUrl))
    }

    expect(collector.size).toBeLessThan(10)
    // 留下来的是最新的那几条，最旧的先没。
    expect(collector.get('big-1')).toBeUndefined()
    expect(collector.get('big-10')).toBeDefined()
    // 至少留一条，不会把表清成空。
    expect(collector.size).toBeGreaterThanOrEqual(1)
  })

  it('does NOT let the byte budget shrink a table of normal-sized urls', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    for (let index = 1; index <= 50; index += 1) {
      socket.emit('Network.requestWillBeSent', requestEvent(`r-${index}`, 'GET', `https://example.com/${index}`))
    }

    // 常态下字节预算（2M）根本碰不到，行为与只按条数封顶时完全一致。
    expect(collector.size).toBe(50)
    expect(collector.get('r-1')).toBeDefined()
  })

  it('hides earlier-document requests by default and reports how many are hidden (2026-09-14)', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    // 第一个文档：两次请求。
    socket.emit('Network.requestWillBeSent', requestEvent('a-1', 'GET', 'https://wikipedia.org/'))
    socket.emit('Network.requestWillBeSent', requestEvent('a-2', 'GET', 'https://wikipedia.org/logo.png'))
    collector.noteNavigation()
    // 第二个文档（导航之后）：一次请求。
    socket.emit('Network.requestWillBeSent', requestEvent('b-1', 'GET', 'https://httpbin.org/html'))

    const current = collector.list(50)
    expect(current.document).toBe(1)
    expect(current.requests.map(entry => entry.requestId)).toEqual(['b-1'])
    expect(current.earlierDocuments).toBe(2)

    // 不是丢弃：allDocuments 能读回来，body 也照样按 requestId 取。
    const all = collector.list(50, undefined, true)
    expect(all.requests.map(entry => entry.requestId)).toEqual(['b-1', 'a-2', 'a-1'])
    expect(collector.get('a-1')).toBeDefined()
  })

  it('keeps a request in the document it started in, even if it is updated after a navigation', () => {
    const socket = new EventSocket()
    const collector = new NetworkCollector(new CdpConnection(socket))

    socket.emit('Network.requestWillBeSent', requestEvent('slow', 'GET', 'https://example.com/slow'))
    collector.noteNavigation()
    // 导航后迟到的响应：这条请求属于**上一个**文档。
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

    // hasPostData=true 且无 inline postData → best-effort 调 getRequestPostData 并脱敏。
    customSocket.emit('Network.requestWillBeSent', {
      requestId: 'p2',
      request: { method: 'POST', url: 'https://api.example.com/login', hasPostData: true, headers: { 'Content-Type': 'application/json' } },
    })
    const b2 = await collector.body('p2', { timeoutMs: 100 })
    expect(b2.postData).toBe('{"user":"a","password":"[REDACTED]"}')
    expect(customSocket.sent.some(c => c.method === 'Network.getRequestPostData' && c.params['requestId'] === 'p2')).toBe(true)

    // getRequestPostData 失败不影响响应体返回。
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
