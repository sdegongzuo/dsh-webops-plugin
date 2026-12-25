import { BrowserError } from '../browser/types.ts'
import type { BrowserErrorCode, BrowserFetchResource } from '../browser/types.ts'
import type { FetchResourcesRequest } from '../browser/fetch-types.ts'
import { noteLoaded } from '../debug.ts'
import { decideRebind } from '../browser/runtime-check.ts'
import { isLoopbackHost, loopbackCandidates, withHost } from '../loopback.ts'

export interface CdpTarget {
  readonly id: string
  readonly type: string
  readonly url: string
  readonly title: string
  readonly webSocketDebuggerUrl: string
  readonly egress?: string
}

export interface CdpNewTabOptions {
  readonly egress?: string
  readonly targetUrl?: string
}

export interface CdpVersion {
  readonly browser: string
  readonly webSocketDebuggerUrl: string
}

export interface CdpCommandOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal | undefined
  readonly sessionId?: string
}

export interface CdpSocket {
  send(data: string): void
  close(): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void
}

export type CdpSocketFactory = (url: string) => CdpSocket

export interface CdpTransport {
  projectTyping?(targetId: string, objectId: string): Promise<void>
  version(signal?: AbortSignal): Promise<CdpVersion>
  list(signal?: AbortSignal): Promise<readonly CdpTarget[]>
  newTab(url: string, signal?: AbortSignal, ticket?: CdpWindowTicket, background?: boolean, options?: CdpNewTabOptions): Promise<CdpTarget>
  closeTarget(targetId: string, signal?: AbortSignal): Promise<void>
  connect(webSocketDebuggerUrl: string, signal?: AbortSignal): Promise<CdpConnection>
  activateTarget?(targetId: string, signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void>
  fetchResources?(request: FetchResourcesRequest, signal?: AbortSignal): Promise<readonly BrowserFetchResource[]>
  activeTargetId?(): Promise<string | undefined>
  windowInput?: CdpWindowInputCapability
}

export interface CdpWindowTicket {
  readonly ticketId: string
  readonly requestId: string
  readonly tabId: string
  readonly epoch: number
  readonly controlEpoch: number
  readonly selectEpoch: number
  readonly acquiredAt: number
}

export type CdpWindowBlockedEvidence = 'settled' | 'endpoint-destroyed'

export interface CdpWindowInputRevoked {
  readonly ticketId: string
  readonly tabId: string
  readonly stage: string
  readonly dispatched: boolean
  readonly reason: string
}

export interface CdpWindowInputCapability {
  acquire(request: {
    readonly onForegroundWait?: (waiting: boolean) => void
    readonly tabId: string
    readonly requestId: string
    readonly budgetMs: number
  }): Promise<CdpWindowTicket | undefined>
  release(ticketId: string): Promise<void>
  cancel(ticketIdOrRequestId: string): Promise<{ status: string; stage: string }>
  resolveBlocked(ticketId: string, evidence: CdpWindowBlockedEvidence): Promise<boolean>
  onRevoked(listener: (revoked: CdpWindowInputRevoked) => void): Promise<() => void>
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000

interface PendingCommand {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly detachAbort: () => void
}

interface CdpErrorPayload {
  readonly code?: number
  readonly message?: string
  readonly data?: { readonly kind?: unknown; readonly timeoutMs?: unknown; readonly method?: unknown }
}

export class CdpConnection {
  private readonly socket: CdpSocket
  private readonly commandTimeoutMs: number
  private readonly pending = new Map<number, PendingCommand>()
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>()
  private readonly closeListeners = new Set<() => void>()
  private nextId = 1
  private closed = false

  constructor(socket: CdpSocket, commandTimeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS) {
    this.socket = socket
    this.commandTimeoutMs = commandTimeoutMs
    socket.addEventListener('message', event => this.handleMessage(event))
    socket.addEventListener('close', () => this.handleClosed())
    socket.addEventListener('error', () => this.handleClosed())
  }

  get isClosed(): boolean {
    return this.closed
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener()
      return () => undefined
    }
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  setWindowTicket(ticket: CdpWindowTicket | undefined): void {
    const socket = this.socket as { setWindowTicket?: (ticket: CdpWindowTicket | undefined) => void }
    socket.setWindowTicket?.(ticket)
  }

  send<T>(method: string, params?: Record<string, unknown>, options?: CdpCommandOptions): Promise<T> {
    if (this.closed) {
      return Promise.reject(connectionLost(`cannot send "${method}": the CDP connection is closed`))
    }
    const id = this.nextId
    this.nextId += 1
    const timeoutMs = options?.timeoutMs ?? this.commandTimeoutMs
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        this.pending.delete(id)
        entry?.detachAbort()
        reject(new BrowserError(
          `CDP command "${method}" did not complete within ${timeoutMs} ms`,
          'BROWSER_CDP_COMMAND_TIMEOUT',
          { timeoutMs, method },
        ))
      }, timeoutMs)
      const signal = options?.signal
      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (entry === undefined) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        reject(signal?.reason ?? new BrowserError(`CDP command "${method}" was aborted`, 'BROWSER_CONNECTION_LOST'))
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          clearTimeout(timer)
          reject(signal.reason ?? new BrowserError(`CDP command "${method}" was aborted`, 'BROWSER_CONNECTION_LOST'))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
        detachAbort: () => signal?.removeEventListener('abort', onAbort),
      })
      try {
        const payload: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string } = { id, method }
        if (params !== undefined) payload.params = params
        if (options?.sessionId !== undefined && options.sessionId !== '') payload.sessionId = options.sessionId
        this.socket.send(JSON.stringify(payload))
      } catch (error: unknown) {
        this.settle(id, () => reject(new BrowserError(
          `failed to write CDP command "${method}"`,
          'BROWSER_CONNECTION_LOST',
          { cause: error },
        )))
      }
    })
  }

  on(method: string, listener: (params: unknown) => void): () => void {
    const set = this.listeners.get(method) ?? new Set<(params: unknown) => void>()
    set.add(listener)
    this.listeners.set(method, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(method)
    }
  }

  close(): void {
    if (this.closed) return
    try {
      this.socket.close()
    } catch {
    }
    this.handleClosed()
  }

  private settle(id: number, settle: (entry: PendingCommand) => void): void {
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    entry.detachAbort()
    settle(entry)
  }

  private handleMessage(event: unknown): void {
    const raw = (event as { data?: unknown }).data
    if (typeof raw !== 'string') return
    let message: { id?: unknown; method?: unknown; result?: unknown; error?: CdpErrorPayload; params?: unknown }
    try {
      message = JSON.parse(raw) as typeof message
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const error = message.error
      this.settle(message.id, (entry) => {
        if (error !== undefined) {
          entry.reject(mapCdpError(error))
          return
        }
        entry.resolve(message.result)
      })
      return
    }
    if (typeof message.method === 'string') {
      for (const listener of this.listeners.get(message.method) ?? []) {
        try {
          listener(message.params)
        } catch (error: unknown) {
          noteLoaded('browser-cdp', `${message.method} 的订阅者抛错，该条事件已跳过：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  private handleClosed(): void {
    if (this.closed) return
    this.closed = true
    for (const [id, entry] of [...this.pending]) this.settle(id, entry => entry.reject(
      connectionLost('the CDP connection closed before the command completed'),
    ))
    this.listeners.clear()
    for (const listener of [...this.closeListeners]) {
      try {
        listener()
      } catch {
      }
    }
    this.closeListeners.clear()
  }
}

function connectionLost(message: string): BrowserError {
  return new BrowserError(message, 'BROWSER_CONNECTION_LOST')
}

function mapCdpError(error: CdpErrorPayload): BrowserError {
  const detail = error.message ?? 'unknown error'
  if (error.data?.['kind'] === 'command-timeout') {
    const timeoutMs = typeof error.data.timeoutMs === 'number' ? error.data.timeoutMs : undefined
    const method = typeof error.data.method === 'string' ? error.data.method : undefined
    return new BrowserError(
      `Electron host CDP command${method === undefined ? '' : ` "${method}"`} timed out${timeoutMs === undefined ? '' : ` after ${timeoutMs} ms`}`,
      'BROWSER_CDP_COMMAND_TIMEOUT',
      {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(method === undefined ? {} : { method }),
      },
    )
  }
  if (detail.includes('BROWSER_TAB_SLEEPING')) {
    return new BrowserError(
      `background tab is sleeping (${detail}); activate it to reload, then take a fresh webpage_snapshot.`,
      'BROWSER_TAB_SLEEPING',
      { dispatchState: 'not_dispatched' },
    )
  }
  if (detail.includes('BROWSER_HUMAN_HOLDING')) {
    return new BrowserError(
      `tab is under human control (${detail}); wait for handback, then take a fresh webpage_snapshot.`,
      'BROWSER_HUMAN_HOLDING',
      { dispatchState: 'not_dispatched' },
    )
  }
  if (detail.includes('BROWSER_TAB_NOT_VISIBLE')) {
    return new BrowserError(
      `input target is not the active visible tab (${detail}); activate the tab with webpage_tabs(action="activate") before retrying.`,
      'BROWSER_TAB_NOT_VISIBLE',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'retry' },
    )
  }
  if (detail.includes('BROWSER_TAB_BUSY')) {
    return new BrowserError(
      `another capture is already active on this tab (${detail})`,
      'BROWSER_TAB_BUSY',
    )
  }
  if (detail.includes('BROWSER_PICK_ACTIVE')) {
    return new BrowserError(
      'an element pick is waiting for the user; the write was not sent. Wait until the pick finishes, then take a fresh webpage_snapshot.',
      'BROWSER_PICK_ACTIVE',
    )
  }
  if (detail.includes('No target available')) {
    return new BrowserError(
      `the CDP debugger is detached from this target (${detail}); it re-attaches by itself once DevTools `
      + 'finishes opening — retry the same call or take a fresh webpage_snapshot',
      'BROWSER_DEBUGGER_DETACHED',
    )
  }
  return new BrowserError(
    `CDP error: ${detail}${error.code === undefined ? '' : ` (code ${error.code})`}`,
    'BROWSER_PROTOCOL_ERROR',
  )
}

function isTargetGone(error: unknown): boolean {
  return error instanceof BrowserError
    && error.code === 'BROWSER_PROTOCOL_ERROR'
    && error.status === 404
}

function transportError(what: string, error: unknown): BrowserError {
  return new BrowserError(
    `cannot reach the Chrome DevTools endpoint (${what}); start Chrome with --remote-debugging-port=<port>`,
    'BROWSER_ENDPOINT_UNREACHABLE',
    { cause: error },
  )
}

function isCdpTarget(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const { id, type, url, title } = value as Record<string, unknown>
  return typeof id === 'string' && typeof type === 'string' && typeof url === 'string' && typeof title === 'string'
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' ? value : undefined
}

function defaultSocketFactory(url: string): CdpSocket {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => CdpSocket }).WebSocket
  if (Ctor === undefined) {
    throw new BrowserError(
      'the runtime exposes no global WebSocket; Node 22 or newer is required',
      'BROWSER_ENDPOINT_UNREACHABLE',
    )
  }
  return new Ctor(url)
}

function endpointHosts(endpoint: string): readonly string[] {
  try {
    return loopbackCandidates(new URL(endpoint).hostname)
  } catch {
    return []
  }
}

export class HttpCdpTransport implements CdpTransport {
  private readonly baseEndpoint: string
  private readonly hosts: readonly string[]
  private hostIndex = 0
  private settled = false
  private endpoint: string
  private readonly requestTimeoutMs: number
  private readonly commandTimeoutMs: number
  private readonly socketFactory: CdpSocketFactory

  constructor(
    endpoint: string,
    options: { requestTimeoutMs?: number; commandTimeoutMs?: number; socketFactory?: CdpSocketFactory } = {},
  ) {
    this.baseEndpoint = endpoint
    this.hosts = endpointHosts(endpoint)
    this.endpoint = this.hosts.length === 0 ? endpoint : withHost(endpoint, this.hosts[0] as string)
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    this.socketFactory = options.socketFactory ?? defaultSocketFactory
  }

  async version(signal?: AbortSignal): Promise<CdpVersion> {
    const body = await this.request('/json/version', signal)
    const webSocketDebuggerUrl = readString(body, 'webSocketDebuggerUrl')
    if (webSocketDebuggerUrl === undefined) {
      throw new BrowserError('/json/version returned no webSocketDebuggerUrl', 'BROWSER_PROTOCOL_ERROR')
    }
    return { browser: readString(body, 'Browser') ?? 'unknown', webSocketDebuggerUrl }
  }

  async list(signal?: AbortSignal): Promise<readonly CdpTarget[]> {
    const body = await this.requestRaw('/json/list', signal, 'GET')
    if (!Array.isArray(body)) {
      throw new BrowserError('/json/list did not return an array', 'BROWSER_PROTOCOL_ERROR')
    }
    return body.filter(isCdpTarget).map(entry => this.toTarget(entry))
  }

  async newTab(url: string, signal?: AbortSignal, _ticket?: CdpWindowTicket, background = false, options?: CdpNewTabOptions): Promise<CdpTarget> {
    if (options?.egress !== undefined) {
      throw new BrowserError('外部 CDP 浏览器暂不支持按请求切换 egress 代理（仅 Electron 内置浏览器支持）', 'BROWSER_NOT_IMPLEMENTED')
    }
    if (background) {
      const version = await this.version(signal)
      const browser = await this.connect(version.webSocketDebuggerUrl, signal)
      try {
        signal?.throwIfAborted()
        // 创建已派发后需取回标识，取消时才能精确关闭本次创建的目标。
        const result = await browser.send<{ targetId?: string }>('Target.createTarget', { url, background: true })
        if (typeof result.targetId !== 'string') throw new BrowserError('Target.createTarget returned no targetId', 'BROWSER_PROTOCOL_ERROR')
        try {
          const target = (await this.list(signal)).find(item => item.id === result.targetId)
          if (target === undefined) throw new BrowserError('Created background target is not visible in /json/list', 'BROWSER_PROTOCOL_ERROR')
          return target
        } catch (error) {
          await this.closeTarget(result.targetId)
          throw error
        }
      } finally { browser.close() }
    }
    const body = await this.request(`/json/new?${encodeURIComponent(url)}`, signal, 'PUT')
    if (!isCdpTarget(body)) {
      throw new BrowserError('/json/new did not return a target description', 'BROWSER_PROTOCOL_ERROR')
    }
    return this.toTarget(body)
  }

  async closeTarget(targetId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.requestText(`/json/close/${encodeURIComponent(targetId)}`, signal, 'PUT')
    } catch (error: unknown) {
      if (isTargetGone(error)) return
      throw error
    }
  }

  async activateTarget(targetId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.requestText(`/json/activate/${encodeURIComponent(targetId)}`, signal, 'GET')
    } catch (error: unknown) {
      if (isTargetGone(error)) return
      throw error
    }
  }

  private rewriteWsHost(webSocketDebuggerUrl: string): string {
    const host = this.hosts[this.hostIndex]
    if (host === undefined) return webSocketDebuggerUrl
    try {
      const parsed = new URL(webSocketDebuggerUrl)
      if (!isLoopbackHost(parsed.hostname) || parsed.hostname.replace(/^\[|\]$/gu, '') === host) {
        return webSocketDebuggerUrl
      }
      return withHost(webSocketDebuggerUrl, host)
    } catch {
      return webSocketDebuggerUrl
    }
  }

  async connect(webSocketDebuggerUrl: string, signal?: AbortSignal): Promise<CdpConnection> {
    const url = this.rewriteWsHost(webSocketDebuggerUrl)
    let rawSocket: CdpSocket
    try {
      rawSocket = this.socketFactory(url)
    } catch (error: unknown) {
      throw transportError('websocket', error)
    }
    try {
      await openSocket(rawSocket, signal)
    } catch (error: unknown) {
      try {
        rawSocket.close()
      } catch {
      }
      throw error
    }
    return new CdpConnection(rawSocket, this.commandTimeoutMs)
  }

  private toTarget(entry: Record<string, unknown>): CdpTarget {
    const id = entry['id'] as string
    const webSocketDebuggerUrl = readString(entry, 'webSocketDebuggerUrl')
      ?? `${this.endpoint.replace(/^http/u, 'ws')}/devtools/page/${encodeURIComponent(id)}`
    return {
      id,
      type: readString(entry, 'type') ?? 'page',
      url: readString(entry, 'url') ?? '',
      title: readString(entry, 'title') ?? '',
      webSocketDebuggerUrl,
    }
  }

  private async request(path: string, signal?: AbortSignal, method = 'GET'): Promise<Record<string, unknown>> {
    const body = await this.requestRaw(path, signal, method)
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      return body as Record<string, unknown>
    }
    throw new BrowserError(`${path} did not return a JSON object`, 'BROWSER_PROTOCOL_ERROR')
  }

  private async requestRaw(path: string, signal: AbortSignal | undefined, method: string): Promise<unknown> {
    const text = await this.requestText(path, signal, method)
    if (text.length === 0) return {}
    try {
      return JSON.parse(text)
    } catch (error: unknown) {
      throw new BrowserError(`DevTools endpoint ${path} returned malformed JSON`, 'BROWSER_PROTOCOL_ERROR', { cause: error })
    }
  }

  private async requestText(path: string, signal: AbortSignal | undefined, method: string): Promise<string> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    for (;;) {
      let response: Response
      try {
        response = await fetch(`${this.endpoint}${path}`, { method, signal: combined })
      } catch (error: unknown) {
        if (combined.aborted || !this.fallback()) throw transportErrorHttp(path, error)
        continue
      }
      if (!response.ok) {
        throw new BrowserError(
          `DevTools endpoint ${path} responded ${response.status}`,
          'BROWSER_PROTOCOL_ERROR',
          { status: response.status },
        )
      }
      this.settled = true
      return await response.text()
    }
  }

  private fallback(): boolean {
    if (this.settled) return false
    const next = this.hostIndex + 1
    const host = this.hosts[next]
    if (host === undefined) return false
    const candidate = withHost(this.baseEndpoint, host)
    let remote = false
    try {
      remote = !isLoopbackHost(new URL(this.baseEndpoint).hostname)
    } catch {
      return false
    }
    const decision = decideRebind({
      backend: 'chrome',
      remote,
      endpoint: candidate,
      originalEndpoint: this.baseEndpoint,
    })
    if (decision.action !== 'verify-original') return false
    const from = this.hosts[this.hostIndex]
    this.hostIndex = next
    this.endpoint = withHost(this.baseEndpoint, host)
    noteLoaded('browser-cdp', `端点 ${String(from)} 连不上，改用回环兜底 ${host}`)
    return true
  }
}

function transportErrorHttp(path: string, error: unknown): BrowserError {
  const code: BrowserErrorCode = 'BROWSER_ENDPOINT_UNREACHABLE'
  return new BrowserError(
    `cannot reach the Chrome DevTools endpoint at ${path}; start Chrome with --remote-debugging-port=<port> and a distinct --user-data-dir`,
    code,
    { cause: error },
  )
}

function openSocket(socket: CdpSocket, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: BrowserError): void => {
      if (settled) return
      settled = true
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onAbort = (): void => finish(connectionLost('the CDP connection attempt was aborted'))
    if (signal !== undefined) {
      if (signal.aborted) {
        finish(connectionLost('the CDP connection attempt was aborted'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    socket.addEventListener('open', () => finish())
    socket.addEventListener('error', event => finish(new BrowserError(
      `failed to open the CDP websocket: ${describeEvent(event)}`,
      'BROWSER_ENDPOINT_UNREACHABLE',
    )))
    socket.addEventListener('close', () => finish(connectionLost(
      'the CDP websocket closed before it opened',
    )))
  })
}

function describeEvent(event: unknown): string {
  if (typeof event === 'object' && event !== null) {
    const message = (event as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) return message
  }
  return 'no detail reported'
}
