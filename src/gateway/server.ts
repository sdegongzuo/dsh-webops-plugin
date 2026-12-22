import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { BrowserRuntime } from '../browser/index.ts'
import {
  GATEWAY_PROTOCOL_VERSION,
  type GatewayArtifactRef,
  type GatewayCatalogView,
  type GatewayClientType,
  type GatewayEventView,
  type GatewayHealth,
  type GatewayInvokeResponse,
  type GatewaySessionInfo,
} from './types.ts'
import { buildCatalogView, catalogDigestOf, isExternallyAllowed, type SharedToolCatalog } from './catalog.ts'
import { GatewayArtifactStore } from './artifact-store.ts'
import {
  bootId as makeBootId,
  gatewayToken,
  isProcessAlive,
  isValidTokenFormat,
  probeGateway,
  publishDiscovery,
  readDiscoveryFile,
  tokensEqual,
  type DiscoveryLease,
  type InstanceIdentity,
} from './discovery.ts'
import {
  GatewayEventStore,
  sanitizeSourceName,
  sanitizeSummary,
  sanitizeTabId,
  shortSessionId,
} from './events.ts'
import { executeSharedTool } from './tool-adapter.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const BODY_READ_TIMEOUT_MS = 5000
const MAX_CONCURRENT_REQUESTS = 64
const SESSION_TOKEN_LIMIT = 256
const RECENT_REQUEST_LIMIT = 256
const RELEASED_SESSION_RETENTION = 64
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
const ALIAS_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u

type BodyError = { error: { status: number; code: string; message: string } }

function isBodyError(body: Record<string, unknown> | BodyError): body is BodyError {
  if (!('error' in body)) return false
  const error = (body as { error?: unknown }).error
  return error !== null && typeof error === 'object'
    && typeof (error as { status?: unknown }).status === 'number'
    && typeof (error as { code?: unknown }).code === 'string'
    && typeof (error as { message?: unknown }).message === 'string'
}

interface SessionState {
  readonly sessionId: string
  readonly token: string
  readonly ownerId: string
  readonly clientType: GatewayClientType
  readonly source: string
  readonly sessionShort: string
  expiresAt: number
  state: 'active' | 'releasing' | 'released'
  readonly heartbeatIntervalMs: number
  releasedAt?: number
  readonly inflight: Map<string, AbortController>
  readonly recent: Map<string, Promise<GatewayInvokeResponse>>
  releaseResult?: {
    readonly released: string[]
    readonly pending: { sessionId: string; reason: string }[]
    readonly failed: { sessionId: string; reason: string }[]
  }
}

export interface GatewayServerOptions {
  readonly identity: InstanceIdentity
  readonly pluginVersion: string
  readonly provider: string
  readonly definitions: ReadonlyMap<string, ToolDefinition>
  readonly browser: BrowserRuntime
  readonly mcpIdleMs?: number
  readonly cliIdleMs?: number
  readonly onState?: (view: GatewayEventView) => void
  readonly log?: (line: string) => void
}

export class GatewayServer {
  private readonly options: GatewayServerOptions
  private readonly bootId = makeBootId()
  private readonly discoveryToken = gatewayToken()
  private readonly events = new GatewayEventStore(this.bootId)
  private readonly artifacts: GatewayArtifactStore
  private readonly sessions = new Map<string, SessionState>()
  private readonly sessionByToken = new Map<string, SessionState>()
  private readonly servers: Server[] = []
  private lease: DiscoveryLease | undefined
  private port = 0
  private activeRequests = 0
  private disposed = false
  private closing = false
  private timers: ReturnType<typeof setInterval>[] = []
  private currentCatalog: GatewayCatalogView
  private catalogAt = 0
  private readonly log: (line: string) => void

  constructor(options: GatewayServerOptions) {
    this.options = options
    this.log = options.log ?? (() => undefined)
    this.currentCatalog = buildCatalogView(options.definitions)
    this.artifacts = new GatewayArtifactStore({ root: options.identity.dataRoot, instanceId: options.identity.instanceId })
    this.catalogAt = Date.now()
  }

  get info(): { readonly bootId: string; readonly port: number; readonly instanceId: string; readonly schemaHash: string } {
    return {
      bootId: this.bootId,
      port: this.port,
      instanceId: this.options.identity.instanceId,
      schemaHash: this.currentCatalog.schemaHash,
    }
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error('网关已关闭')
    const before = readDiscoveryFile(`${this.options.identity.discoveryRoot}/${this.options.identity.instanceId}.json`)
    if (before !== undefined) {
      const probe = await probeGateway(before)
      if (probe.state === 'incompatible') {
        throw new Error(`实例 ${this.options.identity.instanceId} 上已有不兼容协议的网关（protocolVersion=${String(before.protocolVersion)}），请升级客户端`)
      }
      if (probe.state === 'alive' || probe.state === 'uncertain') {
        this.log(`已有发现文件探测：state=${probe.state} pid=${String(before.pid)} alive=${String(isProcessAlive(before.pid))} port=${String(before.port)}`)
        throw new Error(`实例 ${this.options.identity.instanceId} 的网关已在运行或身份不确定，拒绝重复监听`)
      }
    }
    const server = createServer((req, res) => { void this.handleRequest(req, res) })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      server.close()
      throw new Error('网关无法取得监听端口')
    }
    this.port = address.port
    this.servers.push(server)
    try {
      this.lease = await publishDiscovery({
        identity: this.options.identity,
        pluginVersion: this.options.pluginVersion,
        schemaHash: this.currentCatalog.schemaHash,
        bootId: this.bootId,
        port: this.port,
        provider: this.options.provider,
        token: this.discoveryToken,
      })
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => { resolve() }))
      this.servers.length = 0
      throw error
    }
    const tick = setInterval(() => { void this.periodic() }, 1000)
    tick.unref?.()
    this.timers.push(tick)
    this.pushState()
    this.log(`webops 网关已监听 127.0.0.1:${String(this.port)}（实例 ${this.options.identity.instanceId}）`)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.closing = true
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
    for (const session of [...this.sessions.values()]) {
      for (const controller of session.inflight.values()) controller.abort(new Error('gateway shutting down'))
    }
    const deadline = Date.now() + 3000
    while ([...this.sessions.values()].some(session => session.inflight.size > 0) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    for (const session of [...this.sessions.values()]) {
      if (session.state === 'active' || session.state === 'releasing') {
        session.state = 'releasing'
        this.tryRelease(session)
      }
    }
    this.events.cancelAllRunning()
    this.events.setAttribution(new Map())
    this.pushState()
    for (const server of this.servers) {
      await new Promise<void>(resolve => {
        server.closeAllConnections?.()
        server.close(() => { resolve() })
      })
    }
    this.servers.length = 0
    this.lease?.cleanup()
    this.lease = undefined
  }

  private clampIdle(raw: number | undefined, fallback: number): number {
    if (raw === undefined || !Number.isFinite(raw) || raw < 1000) return fallback
    return Math.min(Math.floor(raw), 24 * 60 * 60 * 1000)
  }

  private async periodic(): Promise<void> {
    if (this.disposed) return
    const now = Date.now()
    for (const session of [...this.sessions.values()]) {
      if (session.state === 'active' && now > session.expiresAt) {
        session.state = 'releasing'
        for (const controller of session.inflight.values()) controller.abort(new Error('session expired'))
      }
      if (session.state === 'releasing') {
        if (session.inflight.size === 0) this.tryRelease(session)
      }
    }
    if (now - this.catalogAt > 2000) {
      this.catalogAt = now
      this.currentCatalog = buildCatalogView(this.options.definitions)
      this.pushState()
    } else {
      this.pushState()
    }
    if (now % 60000 < 1000) this.artifacts.sweep(now)
  }

  private refreshCatalog(): GatewayCatalogView {
    this.currentCatalog = buildCatalogView(this.options.definitions)
    return this.currentCatalog
  }

  private tryRelease(session: SessionState): { released: string[]; pending: { sessionId: string; reason: string }[]; failed: { sessionId: string; reason: string }[] } {
    if (session.releaseResult !== undefined) return session.releaseResult
    if (session.inflight.size > 0) return { released: [], pending: [], failed: [] }
    const result = this.options.browser.releaseCallerDetailed({ ownerId: session.ownerId })
    const out = {
      released: result.released,
      pending: result.pending,
      failed: result.failed,
    }
    if (out.pending.length === 0) {
      session.state = 'released'
      session.releaseResult = out
      session.releasedAt = Date.now()
      // 已释放会话只保留幂等回执；结果引用和请求缓存不再占用。
      session.recent.clear()
      this.pruneReleasedSessions()
      this.pushState()
    } else {
      // 等家族空闲后重试；期间拒绝新操作。
      session.state = 'releasing'
    }
    return out
  }

  private pruneReleasedSessions(): void {
    const released = [...this.sessions.values()]
      .filter(session => session.state === 'released')
      .sort((a, b) => (a.releasedAt ?? 0) - (b.releasedAt ?? 0))
    while (released.length > RELEASED_SESSION_RETENTION) {
      const oldest = released.shift()
      if (oldest === undefined) break
      this.sessions.delete(oldest.sessionId)
      this.sessionByToken.delete(oldest.token)
    }
  }

  private pushState(): void {
    if (this.options.onState === undefined) return
    const attribution = new Map<string, { source: string; sessionShort: string }>()
    try {
      for (const item of this.options.browser.ownershipSnapshot()) {
        if (item.ownerId.length === 0) continue
        const ext = item.ownerId.startsWith('ext:') ? this.sessions.get(item.ownerId.slice(4)) : undefined
        attribution.set(item.targetId, ext === undefined
          ? { source: 'DSH', sessionShort: shortSessionId(item.ownerId) }
          : { source: ext.source, sessionShort: ext.sessionShort })
      }
    } catch {
    }
    this.events.setAttribution(attribution)
    const enabled = !this.disposed
    const view = this.events.view(enabled, enabled && !this.closing)
    this.options.onState(view)
  }

  private catalogViewCached(): GatewayCatalogView {
    // 目录必须即时反映当前能力开关与授权；撤销敏感能力后旧客户端不能继续看到或调用它。
    this.catalogAt = Date.now()
    this.currentCatalog = buildCatalogView(this.options.definitions)
    return this.currentCatalog
  }

  private hostAllowed(req: IncomingMessage): boolean {
    if (typeof req.headers.origin === 'string' && req.headers.origin.length > 0) return false
    const host = req.headers.host
    if (typeof host !== 'string') return false
    const expected = new Set([`127.0.0.1:${String(this.port)}`, `localhost:${String(this.port)}`])
    if (!expected.has(host.toLowerCase())) return false
    const remote = req.socket.remoteAddress
    return remote === '127.0.0.1' || remote === '::ffff:127.0.0.1' || remote === '::1'
  }

  private bearer(req: IncomingMessage): string | undefined {
    const header = req.headers.authorization
    if (typeof header !== 'string') return undefined
    const match = /^Bearer (\S+)$/u.exec(header)
    return match?.[1]
  }

  private requireDiscoveryAuth(req: IncomingMessage): boolean {
    const token = this.bearer(req)
    return isValidTokenFormat(token) && tokensEqual(this.discoveryToken, token)
  }

  private findSessionByToken(req: IncomingMessage): SessionState | undefined {
    const token = this.bearer(req)
    if (!isValidTokenFormat(token)) return undefined
    const session = this.sessionByToken.get(token)
    if (session === undefined) return undefined
    return tokensEqual(session.token, token) ? session : undefined
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown> | BodyError> {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return { error: { status: 413, code: 'GATEWAY_BODY_TOO_LARGE', message: '请求体超过 2 MiB 上限' } }
    }
    return new Promise(resolve => {
      let size = 0
      let done = false
      const chunks: Buffer[] = []
      const timer = setTimeout(() => {
        if (done) return
        done = true
        req.destroy()
        resolve({ error: { status: 408, code: 'GATEWAY_BODY_TIMEOUT', message: '读取请求体超时' } })
      }, BODY_READ_TIMEOUT_MS)
      const finish = (value: Record<string, unknown> | BodyError): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(value)
      }
      req.on('data', (chunk: Buffer) => {
        if (done) return
        size += chunk.byteLength
        if (size > MAX_BODY_BYTES) {
          finish({ error: { status: 413, code: 'GATEWAY_BODY_TOO_LARGE', message: '请求体超过 2 MiB 上限' } })
          req.pause()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (done) return
        if (size === 0) {
          finish({})
          return
        }
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            finish({ error: { status: 400, code: 'GATEWAY_INVALID_JSON', message: '请求体必须是 JSON 对象' } })
            return
          }
          finish(parsed as Record<string, unknown>)
        } catch {
          finish({ error: { status: 400, code: 'GATEWAY_INVALID_JSON', message: '请求体不是合法 JSON' } })
        }
      })
      req.on('error', () => {
        finish({ error: { status: 400, code: 'GATEWAY_BODY_ERROR', message: '读取请求体失败' } })
      })
    })
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(payload)
  }

  private sendError(res: ServerResponse, status: number, code: string, message: string): void {
    this.sendJson(res, status, { ok: false, error: { code, message } })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.on('error', () => undefined)
    if (this.disposed || this.closing) {
      this.sendError(res, 503, 'GATEWAY_CLOSING', '网关正在关闭')
      return
    }
    if (!this.hostAllowed(req)) {
      this.sendError(res, 403, 'GATEWAY_FORBIDDEN', 'Host 或 Origin 不受信任')
      return
    }
    if (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
      this.sendError(res, 503, 'GATEWAY_BUSY', '并发请求超过上限')
      return
    }
    this.activeRequests += 1
    try {
      await this.route(req, res)
    } catch (error) {
      if (!res.headersSent) {
        this.sendError(res, 500, 'GATEWAY_INTERNAL_ERROR', error instanceof Error ? error.message : String(error))
      }
    } finally {
      this.activeRequests -= 1
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const path = new URL(req.url ?? '/', `http://127.0.0.1:${String(this.port)}`).pathname

    if (path === '/health' && method === 'GET') {
      if (!this.requireDiscoveryAuth(req)) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '凭据缺失或错误')
      const catalog = this.catalogViewCached()
      const health: GatewayHealth = {
        instanceId: this.options.identity.instanceId,
        bootId: this.bootId,
        protocolVersion: GATEWAY_PROTOCOL_VERSION,
        pluginVersion: this.options.pluginVersion,
        provider: this.options.provider,
        schemaHash: catalog.schemaHash,
        catalogDigest: catalogDigestOf(catalog),
      }
      return this.sendJson(res, 200, health)
    }

    if (path === '/tools' && method === 'GET') {
      if (!this.requireDiscoveryAuth(req)) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '凭据缺失或错误')
      return this.sendJson(res, 200, {
        protocolVersion: GATEWAY_PROTOCOL_VERSION,
        bootId: this.bootId,
        ...this.catalogViewCached(),
      })
    }

    if (path === '/sessions' && method === 'POST') {
      if (!this.requireDiscoveryAuth(req)) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '凭据缺失或错误')
      const body = await this.readBody(req)
      if (isBodyError(body)) return this.sendError(res, body.error.status, body.error.code, body.error.message)
      const clientType = body['clientType']
      if (clientType !== 'mcp' && clientType !== 'cli') {
        return this.sendError(res, 400, 'GATEWAY_INVALID_SESSION', 'clientType 必须是 mcp 或 cli')
      }
      const alias = body['alias']
      if (alias !== undefined && (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias))) {
        return this.sendError(res, 400, 'GATEWAY_INVALID_SESSION', '会话别名只允许受限字符')
      }
      const displayName = sanitizeSourceName(body['displayName'] ?? (clientType === 'cli' ? 'CLI' : 'MCP'))
      if (this.sessions.size >= SESSION_TOKEN_LIMIT) return this.sendError(res, 503, 'GATEWAY_BUSY', '会话数量达到上限')
      const info = this.createSession(clientType, displayName, alias)
      this.pushState()
      return this.sendJson(res, 200, info)
    }

    if (path === '/sessions/current/heartbeat' && method === 'POST') {
      const session = this.findSessionByToken(req)
      if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
      if (session.state === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
      if (session.state === 'releasing') {
        if (session.inflight.size > 0) {
          return this.sendJson(res, 202, {
            sessionId: session.sessionId,
            bootId: this.bootId,
            state: 'releasing',
            expiresAt: session.expiresAt,
          })
        }
        return this.sendJson(res, 202, {
          sessionId: session.sessionId,
          bootId: this.bootId,
          state: 'releasing',
          expiresAt: session.expiresAt,
          release: session.releaseResult ?? this.tryRelease(session),
        })
      }
      const now = Date.now()
      if (now > session.expiresAt) {
        session.state = 'releasing'
        return this.sendJson(res, 202, { sessionId: session.sessionId, bootId: this.bootId, state: 'releasing' })
      }
      const idle = session.clientType === 'mcp'
        ? this.clampIdle(this.options.mcpIdleMs, 60_000)
        : this.clampIdle(this.options.cliIdleMs, 30 * 60 * 1000)
      session.expiresAt = now + idle
      return this.sendJson(res, 200, {
        sessionId: session.sessionId,
        bootId: this.bootId,
        state: 'active',
        expiresAt: session.expiresAt,
        heartbeatIntervalMs: session.heartbeatIntervalMs,
      })
    }

    if (path === '/invoke' && method === 'POST') {
      const session = this.findSessionByToken(req)
      if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
      if (session.state === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
      if (session.state === 'releasing') return this.sendError(res, 409, 'GATEWAY_SESSION_RELEASING', '会话正在回收，拒绝新操作')
      const body = await this.readBody(req)
      if (isBodyError(body)) return this.sendError(res, body.error.status, body.error.code, body.error.message)
      // readBody 可能挂起数秒；等待期间会话可能被释放、过期或网关进入关闭流程，派发前必须重新判定。
      if (this.disposed || this.closing) return this.sendError(res, 503, 'GATEWAY_CLOSING', '网关正在关闭')
      const stateAfterBody = session.state as SessionState['state']
      if (stateAfterBody === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
      if (stateAfterBody === 'releasing') return this.sendError(res, 409, 'GATEWAY_SESSION_RELEASING', '会话正在回收，拒绝新操作')
      const requestId = body['requestId']
      const tool = body['tool']
      const args = body['args']
      if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
        return this.sendError(res, 400, 'GATEWAY_INVALID_REQUEST_ID', 'requestId 格式无效')
      }
      if (typeof tool !== 'string') return this.sendError(res, 400, 'GATEWAY_INVALID_TOOL', 'tool 必须是字符串')
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return this.sendError(res, 400, 'GATEWAY_INVALID_ARGS', 'args 必须是 JSON 对象')
      }
      const catalog = this.catalogViewCached()
      const definition = this.options.definitions.get(tool)
      if (definition === undefined) {
        return this.sendError(res, 404, 'GATEWAY_TOOL_NOT_FOUND', `工具不存在或宿主未启用：${tool}`)
      }
      if (!isExternallyAllowed(tool, this.options.definitions)) {
        const warning = catalog.warnings.find(line => line.startsWith(tool + ' '))
        return this.sendError(res, 403, 'GATEWAY_TOOL_FORBIDDEN', warning ?? '该工具未获得外部授权')
      }
      const screenshotPolicy = body['screenshotPolicy']
      if (screenshotPolicy !== undefined && screenshotPolicy !== 'path' && screenshotPolicy !== 'image' && screenshotPolicy !== 'both') {
        return this.sendError(res, 400, 'GATEWAY_INVALID_POLICY', 'screenshotPolicy 无效')
      }
      const prior = session.recent.get(requestId)
      if (prior !== undefined) {
        const response = await prior
        return this.sendJson(res, 200, response)
      }
      const controller = new AbortController()
      req.on('aborted', () => { controller.abort(new Error('client disconnected')) })
      res.on('close', () => {
        if (!res.writableEnded) controller.abort(new Error('client disconnected'))
      })
      const promise = this.invoke(session, requestId, tool, args as Record<string, unknown>, controller, screenshotPolicy ?? 'both')
      session.recent.set(requestId, promise)
      while (session.recent.size > RECENT_REQUEST_LIMIT) {
        const first = session.recent.keys().next().value
        if (first === undefined) break
        session.recent.delete(first)
      }
      const response = await promise
      this.sendJson(res, 200, response)
      return
    }

    if (path === '/sessions/current' && method === 'DELETE') {
      const session = this.findSessionByToken(req)
      if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
      if (session.state === 'active') {
        session.state = 'releasing'
        for (const controller of session.inflight.values()) controller.abort(new Error('session released'))
      }
      if (session.state === 'released' && session.releaseResult !== undefined) {
        return this.sendJson(res, 200, { state: 'released', ...session.releaseResult })
      }
      if (session.inflight.size > 0) {
        this.pushState()
        return this.sendJson(res, 202, { state: 'draining', released: [], pending: [], failed: [] })
      }
      const result = this.tryRelease(session)
      this.pushState()
      if (session.state === 'released') {
        return this.sendJson(res, 200, { state: 'released', ...result })
      }
      if (result.pending.length > 0) {
        return this.sendJson(res, 202, { state: 'pending', ...result })
      }
      return this.sendJson(res, 202, { state: 'draining', released: result.released, pending: [], failed: result.failed })
    }

    if (method === 'OPTIONS') return this.sendError(res, 403, 'GATEWAY_CORS_DISABLED', '不启用跨域')
    return this.sendError(res, 404, 'GATEWAY_NOT_FOUND', '接口不存在')
  }

  private createSession(clientType: GatewayClientType, displayName: string, alias?: unknown): GatewaySessionInfo {
    const sessionId = randomBytes(12).toString('base64url')
    const token = gatewayToken()
    const idle = clientType === 'mcp'
      ? this.clampIdle(this.options.mcpIdleMs, 60_000)
      : this.clampIdle(this.options.cliIdleMs, 30 * 60 * 1000)
    const session: SessionState = {
      sessionId,
      token,
      ownerId: `ext:${sessionId}`,
      clientType,
      source: displayName,
      sessionShort: shortSessionId(sessionId),
      expiresAt: Date.now() + idle,
      state: 'active',
      heartbeatIntervalMs: clientType === 'mcp' ? 15_000 : Math.max(1000, Math.round(idle / 2)),
      inflight: new Map(),
      recent: new Map(),
    }
    this.sessions.set(sessionId, session)
    this.sessionByToken.set(token, session)
    return {
      sessionId,
      token,
      bootId: this.bootId,
      heartbeatIntervalMs: session.heartbeatIntervalMs,
      expiresAt: session.expiresAt,
      source: session.source,
      sessionShort: session.sessionShort,
    }
  }

  private async invoke(
    session: SessionState,
    requestId: string,
    tool: string,
    args: Record<string, unknown>,
    controller: AbortController,
    screenshotPolicy: 'path' | 'image' | 'both',
  ): Promise<GatewayInvokeResponse> {
    const definition = this.options.definitions.get(tool)
    if (definition === undefined) {
      return {
        ok: false,
        requestId,
        dispatchState: 'not_dispatched',
        error: { code: 'GATEWAY_TOOL_NOT_FOUND', message: '工具不存在', dispatchState: 'not_dispatched' },
      }
    }
    const startedAt = Date.now()
    this.events.start({
      requestId,
      source: session.source,
      sessionShort: session.sessionShort,
      tab: sanitizeTabId(args['session_id']),
      tool,
      time: startedAt,
      summary: sanitizeSummary(tool, args),
    })
    this.pushState()
    session.inflight.set(requestId, controller)
    let response: GatewayInvokeResponse
    try {
      const saved: GatewayArtifactRef[] = []
      const result = await executeSharedTool({
        definition,
        args,
        ownerId: session.ownerId,
        signal: controller.signal,
        imagePolicy: screenshotPolicy,
        ...(tool === 'webpage_screenshot' ? {
          saveImage: async (image: { data: Uint8Array; mediaType: string; name?: string }) => {
            const artifact = this.artifacts.saveImage(image.data, image.mediaType)
            saved.push(artifact)
            return {
              attachmentId: `gateway-${artifact.name}`,
              mediaType: image.mediaType,
              bytes: image.data.byteLength,
            }
          },
        } : {}),
      })
      const artifacts = [...saved, ...result.artifacts.filter(item => !saved.some(existing => existing.path === item.path))]
      const content = result.content.map(block => block.type === 'image' && block.artifactPath === undefined && artifacts[0] !== undefined
        ? { ...block, artifactPath: artifacts[0].path, mimeType: artifacts[0].mime }
        : block)
      response = {
        ok: result.ok,
        requestId,
        dispatchState: result.dispatchState,
        ...(result.ok && result.value !== undefined ? { data: result.value } : {}),
        content,
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
      // execute_state/action_sent 为 unknown 时即使 HTTP 响应丢了也要按“结果未知”展示，不能误报成明确失败。
      const outcomeUnknown = result.dispatchState === 'unknown'
        || result.error?.execute_state === 'unknown'
        || result.error?.action_sent === 'unknown'
      const status = result.ok ? 'success'
        : result.error?.code === 'BROWSER_HUMAN_HOLDING' ? 'human_takeover'
          : outcomeUnknown ? 'unknown' : 'error'
      this.events.finish(requestId, {
        status,
        finishedAt: Date.now(),
        dispatchState: result.dispatchState,
        ...(result.error === undefined ? {} : {
          errorCode: result.error.code,
          errorMessage: result.error.message,
          ...(result.error.recovery === undefined ? {} : { recovery: result.error.recovery }),
          ...(result.error.execute_state === undefined ? {} : { executeState: result.error.execute_state }),
        }),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const aborted = controller.signal.aborted
      const dispatchState = aborted ? 'unknown' : 'dispatched'
      response = {
        ok: false,
        requestId,
        dispatchState,
        content: [{ type: 'text', text: message }],
        error: {
          code: aborted ? 'GATEWAY_ABORTED' : 'GATEWAY_INTERNAL_ERROR',
          message,
          ...(aborted ? { recovery: '先查看页面和调用记录，不要自动重放写操作。' } : {}),
          dispatchState,
        },
      }
      this.events.finish(requestId, {
        status: 'unknown',
        finishedAt: Date.now(),
        dispatchState,
        errorCode: aborted ? 'GATEWAY_ABORTED' : 'GATEWAY_INTERNAL_ERROR',
        errorMessage: message,
      })
    } finally {
      session.inflight.delete(requestId)
      if (session.state === 'releasing' && session.inflight.size === 0) this.tryRelease(session)
    }
    this.pushState()
    return response
  }
}
