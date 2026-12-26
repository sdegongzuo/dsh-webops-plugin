import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { BrowserControlChange, BrowserRuntime, BrowserTabGone } from '../browser/index.ts'
import {
  GATEWAY_PROTOCOL_VERSION,
  type GatewayArtifactRef,
  type GatewayCatalogView,
  type GatewayClientCapabilities,
  type GatewayClientType,
  type GatewayEdgeEvent,
  type GatewayElicitationAction,
  type GatewayElicitationKind,
  type GatewayElicitationRequest,
  type GatewayTaskHandle,
  type GatewayEventView,
  type GatewayHealth,
  type GatewayInvokeResponse,
  type GatewaySessionInfo,
  type GatewayTabInfo,
  type GatewayTabsView,
} from './types.ts'
import { createCatalogCache, isExternallyAllowed, type CatalogCache } from './catalog.ts'
import { GatewayArtifactStore } from './artifact-store.ts'
import { GatewayEdgeEvents } from './edge-events.ts'
import {
  buildAnnotationSubmittedData,
  extractChallengeSignal,
  resolveInvocationStatus,
  resolveInvocationUrl,
  resolveRawInvocationTab,
} from './event-projector.ts'
import { HintEngine, sessionExpiryWarningMs } from './hint-engine.ts'
import { isTaskHandle, mergeClientCapabilities, normalizeElicitationAction, parsePartialClientCapabilities } from './protocol-shared.ts'
import { GatewayRecordStore, getActiveRecordStore, sanitizeIntent, setActiveRecordStore, type GatewayResultReader } from './record-store.ts'
import { GATEWAY_TASK_FAST_WINDOW_MS, GatewayTaskStore } from './task-store.ts'
import {
  clearGatewayElicitation,
  onGatewayAnnotationBatch,
  onGatewayElicitationAction,
  pushGatewayChallengeState,
  pushGatewayElicitation,
  type GatewayExternalAnnotationBatch,
} from '../browser-electron/gateway-channel.ts'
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
  sanitizeEventUrl,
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
const ELICITATION_TTL_MS = 5 * 60 * 1000
const ELICITATION_RETENTION_MS = 10 * 60 * 1000
const ELICITATION_LIMIT = 128

type BodyError = { error: { status: number; code: string; message: string } }

function isBodyError(body: Record<string, unknown> | BodyError): body is BodyError {
  if (!('error' in body)) return false
  const error = (body as { error?: unknown }).error
  return error !== null && typeof error === 'object'
    && typeof (error as { status?: unknown }).status === 'number'
    && typeof (error as { code?: unknown }).code === 'string'
    && typeof (error as { message?: unknown }).message === 'string'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export { parsePartialClientCapabilities as parseClientCapabilities }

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
  readonly recent: Map<string, Promise<GatewayInvokeResponse | GatewayTaskHandle>>
  readonly clientCapabilities: GatewayClientCapabilities
  readonly approvals: Set<string>
  readonly hints: HintEngine
  expiringWarned: boolean
  releaseResult?: {
    readonly released: string[]
    readonly pending: { sessionId: string; reason: string }[]
    readonly failed: { sessionId: string; reason: string }[]
  }
}

interface PendingElicitation {
  readonly id: string
  readonly sessionId: string
  readonly requestId: string
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly screenshotPolicy: 'path' | 'image' | 'both'
  readonly maxInlineChars?: number
  readonly caps: GatewayClientCapabilities
  readonly asyncMode: 'auto' | 'sync'
  readonly kind: GatewayElicitationKind
  readonly tabId?: string
  readonly message: string
  readonly impact?: string
  readonly requestedSchema?: unknown
  readonly modes: readonly ('url' | 'form')[]
  readonly url?: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly originalResponse?: GatewayInvokeResponse
  readonly challengeKinds?: readonly string[]
  status: 'pending' | 'completed' | 'failed' | 'declined' | 'cancelled' | 'expired'
  resolving: boolean
  finalResponse?: GatewayInvokeResponse | GatewayTaskHandle
  errorCode?: string
  errorMessage?: string
}

interface EventStreamState {
  readonly res: ServerResponse
  readonly sessionId: string
  readonly names: ReadonlySet<string> | undefined
  readonly timer: ReturnType<typeof setInterval>
  readonly unsubscribe: () => void
  close: () => void
}

export interface GatewayServerOptions {
  readonly identity: InstanceIdentity
  readonly pluginVersion: string
  readonly provider: string
  readonly definitions: ReadonlyMap<string, ToolDefinition>
  readonly browser: BrowserRuntime
  readonly mcpIdleMs?: number
  readonly cliIdleMs?: number
  readonly resultReader?: GatewayResultReader
  readonly onState?: (view: GatewayEventView) => void
  readonly onHeartbeat?: () => boolean
  readonly log?: (line: string) => void
  readonly taskFastWindowMs?: number
}

export class GatewayServer {
  private readonly options: GatewayServerOptions
  private readonly bootId = makeBootId()
  private readonly discoveryToken = gatewayToken()
  private readonly events = new GatewayEventStore(this.bootId)
  private readonly artifacts: GatewayArtifactStore
  private readonly records: GatewayRecordStore
  private readonly tasks: GatewayTaskStore
  private readonly edge: GatewayEdgeEvents
  private readonly elicitations = new Map<string, PendingElicitation>()
  private readonly eventStreams = new Set<EventStreamState>()
  private readonly lastHolders = new Map<string, 'agent' | 'human'>()
  private readonly targetSessions = new Map<string, string>()
  private stopControlListener: (() => void) | undefined
  private stopTabGoneListener: (() => void) | undefined
  private stopElicitationAction: (() => void) | undefined
  private stopAnnotationListener: (() => void) | undefined
  private readonly sessions = new Map<string, SessionState>()
  private readonly sessionByToken = new Map<string, SessionState>()
  private readonly servers: Server[] = []
  private lease: DiscoveryLease | undefined
  private port = 0
  private activeRequests = 0
  private disposed = false
  private closing = false
  private timers: ReturnType<typeof setInterval>[] = []
  private readonly catalogCache: CatalogCache
  private currentCatalog: GatewayCatalogView
  private lastPushedVersion = -1
  private lastSweepAt = 0
  private readonly log: (line: string) => void

  constructor(options: GatewayServerOptions) {
    this.options = options
    this.log = options.log ?? (() => undefined)
    this.catalogCache = createCatalogCache(options.definitions)
    this.currentCatalog = this.catalogCache.get()
    this.artifacts = new GatewayArtifactStore({ root: options.identity.dataRoot, instanceId: options.identity.instanceId })
    this.records = new GatewayRecordStore({
      dataRoot: options.identity.dataRoot,
      instanceId: options.identity.instanceId,
      asyncHead: true,
      ...(options.resultReader === undefined ? {} : { resultReader: options.resultReader }),
    })
    this.edge = new GatewayEdgeEvents(this.bootId)
    this.tasks = new GatewayTaskStore({
      onTerminal: info => {
        const task = info.task
        const name = task.status === 'completed' ? 'task.completed' : 'task.failed'
        this.edge.emit({
          name,
          sessionId: info.sessionId,
          data: {
            taskId: task.taskId,
            status: task.status,
            tool: task.tool,
            summary: task.summary,
            ...(task.result_id === undefined ? {} : { result_id: task.result_id }),
            ...(task.dispatchState === undefined ? {} : { dispatchState: task.dispatchState }),
            ...(task.errorCode === undefined ? {} : { errorCode: task.errorCode }),
          },
        })
      },
    })
    setActiveRecordStore(this.records)
    this.installBrowserSubscriptions()
  }

  private installBrowserSubscriptions(): void {
    const browser = this.options.browser
    if (typeof browser.onControlChanged === 'function') {
      this.stopControlListener = browser.onControlChanged(event => { this.handleControlChanged(event) })
    }
    if (typeof browser.onTabGone === 'function') {
      this.stopTabGoneListener = browser.onTabGone(event => { this.handleTabGone(event) })
    }
    this.stopElicitationAction = onGatewayElicitationAction(action => {
      void this.handleElicitationChannelAction(action)
    })
    this.stopAnnotationListener = onGatewayAnnotationBatch(payload => this.handleExternalAnnotationBatch(payload))
  }

  private handleExternalAnnotationBatch(payload: GatewayExternalAnnotationBatch): boolean {
    if (this.disposed || this.closing) return false
    const ownerId = payload.ownerId
    if (!ownerId.startsWith('ext:')) return false
    const session = this.sessions.get(ownerId.slice(4))
    if (session === undefined || session.state !== 'active') return false
    const batchRecord = asRecord(payload.batch)
    const tabId = typeof batchRecord?.['tabId'] === 'string' ? batchRecord['tabId'] : ''
    if (tabId === '') return false
    // 双重校验标签归属，防止伪造或竞态跨会话投递。
    let ownsTab = this.targetSessions.get(tabId) === session.sessionId
    if (!ownsTab) {
      try {
        ownsTab = this.options.browser.ownershipSnapshot().some(item => item.targetId === tabId && item.ownerId === ownerId)
      } catch {
        ownsTab = false
      }
    }
    if (!ownsTab) return false
    const data = buildAnnotationSubmittedData(
      payload.batch,
      payload.text,
      (bytes, mime) => this.artifacts.saveImage(bytes, mime),
    )
    if (data === undefined) return false
    this.edge.emit({
      name: 'annotation.submitted',
      sessionId: session.sessionId,
      tab: sanitizeTabId(tabId),
      data,
    })
    return true
  }

  private handleControlChanged(event: BrowserControlChange): void {
    const previous = this.lastHolders.get(event.targetId)
    this.lastHolders.set(event.targetId, event.holder)
    const ownerSession = this.sessionForTarget(event.targetId)
    try {
      this.records.setTabState({
        tabId: event.targetId,
        humanTakeover: event.holder === 'human',
        ...(event.url === undefined ? {} : { origin: event.url }),
        ...(event.title === undefined ? {} : { title: event.title }),
        ...(ownerSession === undefined ? {} : { leaseOwner: ownerSession.sessionShort }),
      })
    } catch { }
    if (previous === 'human' && event.holder === 'agent') {
      this.emitTakeoverReleased(event.targetId, event.url, event.title, event.epoch)
    }
    if (event.holder === 'agent') {
      pushGatewayChallengeState({ tabId: event.targetId, blocking: false })
      for (const pending of [...this.elicitations.values()]) {
        if (pending.kind !== 'human_takeover' || pending.status !== 'pending') continue
        if (pending.tabId !== event.targetId) continue
        void this.resolveElicitation(pending.id, 'released')
      }
    }
  }

  private handleTabGone(event: BrowserTabGone): void {
    const sessionId = this.targetSessions.get(event.targetId)
    if (event.reason === 'closed') {
      this.targetSessions.delete(event.targetId)
      this.lastHolders.delete(event.targetId)
    }
    this.edge.emit({
      name: 'tab.crashed',
      ...(sessionId === undefined ? {} : { sessionId }),
      tab: sanitizeTabId(event.targetId),
      data: { tab: sanitizeTabId(event.targetId), reason: event.reason, providerId: event.providerId },
    })
  }

  private emitTakeoverReleased(tabId: string, url?: string, title?: string, epoch?: number, fallbackSessionId?: string): void {
    const session = this.sessionForTarget(tabId)
    const targetSessionId = session?.sessionId ?? fallbackSessionId
    const head = this.records.headSnapshot().tabs[sanitizeTabId(tabId)]
    this.edge.emit({
      name: 'human.takeover_released',
      ...(targetSessionId === undefined ? {} : { sessionId: targetSessionId }),
      tab: sanitizeTabId(tabId),
      data: {
        tab: sanitizeTabId(tabId),
        ...(head?.origin === undefined && url === undefined ? {} : { url: head?.origin ?? url }),
        ...(head?.title === undefined && title === undefined ? {} : { title: head?.title ?? title }),
        ...(epoch === undefined ? {} : { refEpoch: epoch }),
        sessionShort: session?.sessionShort ?? shortSessionId(targetSessionId ?? tabId),
      },
    })
  }

  private heldTabCount(ownerId: string): number {
    try {
      let count = 0
      for (const item of this.options.browser.ownershipSnapshot()) {
        if (item.ownerId === ownerId && item.state === 'held') count += 1
      }
      return count
    } catch {
      return 0
    }
  }

  private sessionForTarget(targetId: string): SessionState | undefined {
    const cached = this.targetSessions.get(targetId)
    if (cached !== undefined) {
      const session = this.sessions.get(cached)
      if (session !== undefined && session.state !== 'released') return session
    }
    try {
      for (const item of this.options.browser.ownershipSnapshot()) {
        if (item.targetId !== targetId) continue
        if (!item.ownerId.startsWith('ext:')) return undefined
        const session = this.sessions.get(item.ownerId.slice(4))
        if (session !== undefined && session.state !== 'released') return session
      }
    } catch { }
    return undefined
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
    this.stopControlListener?.()
    this.stopTabGoneListener?.()
    this.stopElicitationAction?.()
    this.stopAnnotationListener?.()
    this.tasks.dispose()
    for (const stream of [...this.eventStreams]) stream.close()
    for (const pending of this.elicitations.values()) {
      if (pending.status === 'pending') clearGatewayElicitation(pending.id)
    }
    if (getActiveRecordStore() === this.records) setActiveRecordStore(undefined)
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
    this.records.flush()
    this.pushState(true)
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

  private sessionIdleMs(clientType: GatewayClientType): number {
    return clientType === 'mcp'
      ? this.clampIdle(this.options.mcpIdleMs, 60_000)
      : this.clampIdle(this.options.cliIdleMs, 30 * 60 * 1000)
  }

  private async periodic(): Promise<void> {
    if (this.disposed) return
    const now = Date.now()
    for (const session of [...this.sessions.values()]) {
      const warningWindow = sessionExpiryWarningMs(this.sessionIdleMs(session.clientType))
      if (session.state === 'active' && !session.expiringWarned
        && session.expiresAt - now > 0 && session.expiresAt - now <= warningWindow) {
        session.expiringWarned = true
        this.edge.emit({
          name: 'session.expiring',
          sessionId: session.sessionId,
          data: {
            sessionShort: session.sessionShort,
            source: session.source,
            expiresAt: session.expiresAt,
            remainingMs: Math.max(0, session.expiresAt - now),
          },
        })
      }
      if (session.state === 'active' && now > session.expiresAt) {
        session.state = 'releasing'
        for (const controller of session.inflight.values()) controller.abort(new Error('session expired'))
      }
      if (session.state === 'releasing') {
        if (session.inflight.size === 0) this.tryRelease(session)
      }
    }
    this.expireElicitations(now)
    this.pushState(false)
    if (now - this.lastSweepAt >= 60_000) {
      this.lastSweepAt = now
      this.artifacts.sweep(now)
    }
  }

  private expireElicitations(now: number): void {
    for (const [id, pending] of this.elicitations) {
      if (pending.status === 'pending' && now > pending.expiresAt) {
        pending.status = 'expired'
        pending.errorCode = 'GATEWAY_ELICITATION_EXPIRED'
        pending.errorMessage = '原位交互已超时，操作未派发。'
        pending.finalResponse = pending.originalResponse ?? {
          ok: false,
          requestId: pending.requestId,
          dispatchState: 'not_dispatched',
          content: [{ type: 'text', text: '原位交互已超时，操作未派发。' }],
          error: {
            code: 'GATEWAY_ELICITATION_EXPIRED',
            message: '原位交互已超时，操作未派发。',
            dispatchState: 'not_dispatched',
          },
        }
        clearGatewayElicitation(id)
        this.emitElicitationUpdated(pending)
      }
      if (pending.status !== 'pending' && now - pending.expiresAt > ELICITATION_RETENTION_MS) {
        this.elicitations.delete(id)
      }
    }
    while (this.elicitations.size > ELICITATION_LIMIT) {
      const first = this.elicitations.keys().next().value
      if (first === undefined) break
      const pending = this.elicitations.get(first)
      if (pending?.status === 'pending') break
      this.elicitations.delete(first)
    }
  }

  private emitElicitationUpdated(pending: PendingElicitation): void {
    this.edge.emit({
      name: 'elicitation.updated',
      sessionId: pending.sessionId,
      ...(pending.tabId === undefined ? {} : { tab: sanitizeTabId(pending.tabId) }),
      data: {
        elicitationId: pending.id,
        kind: pending.kind,
        status: pending.status,
        ...(pending.errorCode === undefined ? {} : { errorCode: pending.errorCode }),
      },
    })
  }

  private refreshCatalog(): GatewayCatalogView {
    this.currentCatalog = this.catalogCache.get()
    return this.currentCatalog
  }

  private tryRelease(session: SessionState): { released: string[]; pending: { sessionId: string; reason: string }[]; failed: { sessionId: string; reason: string }[] } {
    if (session.releaseResult !== undefined) return session.releaseResult
    if (session.inflight.size > 0) return { released: [], pending: [], failed: [] }
    let out: { released: string[]; pending: { sessionId: string; reason: string }[]; failed: { sessionId: string; reason: string }[] }
    try {
      const result = this.options.browser.releaseCallerDetailed({ ownerId: session.ownerId })
      out = {
        released: result.released,
        pending: result.pending,
        failed: result.failed,
      }
    } catch (error) {
      // 单会话释放异常不能打断 periodic 里的其他会话回收与弹窗过期清理；保持 releasing 以便下次重试。
      const reason = error instanceof Error ? error.message : String(error)
      this.log(`会话 ${session.sessionShort} 释放租约失败（保留标签并等待重试）：${reason}`)
      session.state = 'releasing'
      return { released: [], pending: [], failed: [{ sessionId: session.sessionId, reason }] }
    }
    if (out.pending.length === 0 && out.failed.length === 0) {
      session.state = 'released'
      session.releaseResult = out
      session.releasedAt = Date.now()
      // 已释放会话只保留幂等回执；结果引用和请求缓存不再占用。
      session.recent.clear()
      this.closeEventStreamsForSession(session.sessionId)
      this.cancelSessionElicitations(session.sessionId)
      this.pruneReleasedSessions()
      this.pushState()
    } else {
      // 等家族空闲或瞬态故障恢复后重试；期间拒绝新操作且不强关标签页。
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
      for (const [targetId, ownerSessionId] of this.targetSessions) {
        if (ownerSessionId === oldest.sessionId) this.targetSessions.delete(targetId)
      }
    }
  }

  private closeEventStreamsForSession(sessionId: string): void {
    for (const stream of [...this.eventStreams]) {
      if (stream.sessionId === sessionId) stream.close()
    }
  }

  private cancelSessionElicitations(sessionId: string): void {
    for (const pending of [...this.elicitations.values()]) {
      if (pending.sessionId !== sessionId || pending.status !== 'pending') continue
      pending.status = 'failed'
      pending.errorCode = 'GATEWAY_SESSION_RELEASED'
      pending.errorMessage = '会话已释放，原位交互无法继续。'
      pending.finalResponse = {
        ok: false,
        requestId: pending.requestId,
        dispatchState: 'not_dispatched',
        content: [{ type: 'text', text: '会话已释放，原位交互无法继续。' }],
        error: { code: 'GATEWAY_SESSION_RELEASED', message: '会话已释放，原位交互无法继续。', dispatchState: 'not_dispatched' },
      }
      clearGatewayElicitation(pending.id)
      this.emitElicitationUpdated(pending)
    }
  }

  private pushState(force = true): void {
    const attribution = new Map<string, { source: string; sessionShort: string }>()
    try {
      for (const item of this.options.browser.ownershipSnapshot()) {
        if (item.ownerId.length === 0) continue
        const ext = item.ownerId.startsWith('ext:') ? this.sessions.get(item.ownerId.slice(4)) : undefined
        attribution.set(item.targetId, ext === undefined
          ? { source: 'DSH', sessionShort: shortSessionId(item.ownerId) }
          : { source: ext.source, sessionShort: ext.sessionShort })
        if (ext !== undefined && ext.state !== 'released') this.targetSessions.set(item.targetId, ext.sessionId)
      }
    } catch {
    }
    this.events.setAttribution(attribution)
    if (this.options.onState === undefined) return
    const currentVersion = this.events.currentVersion()
    if (!force && currentVersion === this.lastPushedVersion) {
      if (this.options.onHeartbeat?.() === true) return
    }
    this.lastPushedVersion = currentVersion
    const enabled = !this.disposed
    const view = this.events.view(enabled, enabled && !this.closing)
    this.options.onState(view)
  }

  private catalogViewCached(): GatewayCatalogView {
    // 缓存按授权环境与定义快照失效，撤销敏感能力仍会立即重建。
    this.currentCatalog = this.catalogCache.get()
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
        catalogDigest: this.catalogCache.digest(),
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
      const capabilities = parsePartialClientCapabilities(body['clientCapabilities'])
      const info = this.createSession(clientType, displayName, alias, capabilities)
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
      const idle = this.sessionIdleMs(session.clientType)
      session.expiresAt = now + idle
      if (session.expiresAt - now > sessionExpiryWarningMs(idle)) session.expiringWarned = false
      return this.sendJson(res, 200, {
        sessionId: session.sessionId,
        bootId: this.bootId,
        state: 'active',
        expiresAt: session.expiresAt,
        heartbeatIntervalMs: session.heartbeatIntervalMs,
        heldTabCount: this.heldTabCount(session.ownerId),
      })
    }

    if (path === '/v1/events/stream' && method === 'GET') {
      return this.handleEventStream(req, res)
    }

    if (path === '/v1/tabs' && method === 'GET') {
      return this.handleListTabs(req, res)
    }

    const taskMatch = /^\/v1\/tasks\/([A-Za-z0-9_-]+)(\/cancel)?$/u.exec(path)
    if (taskMatch !== null) {
      const taskId = taskMatch[1]!
      const cancel = taskMatch[2] !== undefined
      if ((cancel && method !== 'POST') || (!cancel && method !== 'GET')) return this.sendError(res, 405, 'GATEWAY_METHOD_NOT_ALLOWED', '不支持的请求方法')
      const session = this.findSessionByToken(req)
      if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
      if (session.state === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
      if (this.tasks.sessionOf(taskId) !== session.sessionId) return this.sendError(res, 404, 'GATEWAY_TASK_NOT_FOUND', '任务不存在或已过期')
      const view = cancel ? await this.tasks.cancel(taskId) : this.tasks.get(taskId)
      if (view === undefined) return this.sendError(res, 404, 'GATEWAY_TASK_NOT_FOUND', '任务不存在或已过期')
      return this.sendJson(res, 200, view)
    }

    const elicitationMatch = /^\/v1\/elicitations\/([A-Za-z0-9_-]+)(\/respond)?$/u.exec(path)
    if (elicitationMatch !== null) {
      const elicitationId = elicitationMatch[1]!
      const respond = elicitationMatch[2] !== undefined
      if ((respond && method !== 'POST') || (!respond && method !== 'GET')) return this.sendError(res, 405, 'GATEWAY_METHOD_NOT_ALLOWED', '不支持的请求方法')
      const session = this.findSessionByToken(req)
      if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
      if (session.state === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
      this.expireElicitations(Date.now())
      const pending = this.elicitations.get(elicitationId)
      if (pending === undefined || pending.sessionId !== session.sessionId) {
        return this.sendError(res, 404, 'GATEWAY_ELICITATION_NOT_FOUND', '原位交互不存在或已过期')
      }
      if (!respond) return this.sendJson(res, 200, this.elicitationStatusView(pending))
      const body = await this.readBody(req)
      if (isBodyError(body)) return this.sendError(res, body.error.status, body.error.code, body.error.message)
      const rawAction = body['action'] ?? body['decision']
      const action = normalizeElicitationAction(pending.kind, rawAction)
      if (action === undefined) return this.sendError(res, 400, 'GATEWAY_INVALID_ELICITATION_ACTION', 'action 无效')
      await this.resolveElicitation(elicitationId, action)
      return this.sendJson(res, 200, this.elicitationStatusView(pending))
    }

    if ((path === '/invoke' || path === '/v1/invoke') && method === 'POST') {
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
      const asyncModeRaw = body['asyncMode']
      if (asyncModeRaw !== undefined && asyncModeRaw !== 'auto' && asyncModeRaw !== 'sync') {
        return this.sendError(res, 400, 'GATEWAY_INVALID_ASYNC_MODE', 'asyncMode 必须是 auto 或 sync')
      }
      const asyncMode: 'auto' | 'sync' = asyncModeRaw === 'auto' ? 'auto' : 'sync'
      const effectiveCaps = mergeClientCapabilities(
        session.clientCapabilities,
        parsePartialClientCapabilities(body['clientCapabilities'] ?? body['capabilities']),
      )
      const catalog = this.catalogViewCached()
      const definition = this.options.definitions.get(tool)
      if (definition === undefined) {
        return this.sendError(res, 404, 'GATEWAY_TOOL_NOT_FOUND', `工具不存在或宿主未启用：${tool}`)
      }
      const screenshotPolicy = body['screenshotPolicy']
      if (screenshotPolicy !== undefined && screenshotPolicy !== 'path' && screenshotPolicy !== 'image' && screenshotPolicy !== 'both') {
        return this.sendError(res, 400, 'GATEWAY_INVALID_POLICY', 'screenshotPolicy 无效')
      }
      const rawMaxInlineChars = body['maxInlineChars']
      if (rawMaxInlineChars !== undefined && (typeof rawMaxInlineChars !== 'number' || !Number.isInteger(rawMaxInlineChars) || rawMaxInlineChars < 1_000)) {
        return this.sendError(res, 400, 'GATEWAY_INVALID_POLICY', 'maxInlineChars 必须为 >= 1000 的整数')
      }
      const maxInlineChars = rawMaxInlineChars as number | undefined
      const prior = session.recent.get(requestId)
      if (prior !== undefined) {
        const response = await prior
        return this.sendJson(res, 200, response)
      }
      const argsRecord = args as Record<string, unknown>
      if (!isExternallyAllowed(tool, this.options.definitions) && !session.approvals.has(tool)) {
        if (effectiveCaps.elicitation === true) {
          const pending = this.createElicitation({
            session,
            requestId,
            tool,
            args: argsRecord,
            screenshotPolicy: screenshotPolicy ?? 'both',
            ...(maxInlineChars === undefined ? {} : { maxInlineChars }),
            caps: effectiveCaps,
            asyncMode,
            kind: 'tool_approval',
            ...(typeof argsRecord['session_id'] === 'string' ? { tabId: argsRecord['session_id'] } : {}),
          })
          const response = this.elicitationRequiredResponse(pending)
          session.recent.set(requestId, Promise.resolve(response))
          this.pruneRecent(session)
          return this.sendJson(res, 200, response)
        }
        const warning = catalog.warnings.find(line => line.startsWith(tool + ' '))
        return this.sendError(res, 403, 'GATEWAY_TOOL_FORBIDDEN', warning ?? '该工具未获得外部授权')
      }
      const controller = new AbortController()
      let promoted = false
      req.on('aborted', () => {
        if (!promoted) controller.abort(new Error('client disconnected'))
      })
      res.on('close', () => {
        if (!res.writableEnded && !promoted) controller.abort(new Error('client disconnected'))
      })
      const startedAt = Date.now()
      const promise = this.startInvocation({
        session,
        requestId,
        tool,
        args: argsRecord,
        controller,
        screenshotPolicy: screenshotPolicy ?? 'both',
        ...(maxInlineChars === undefined ? {} : { maxInlineChars }),
        caps: effectiveCaps,
        asyncMode,
        startedAt,
        onPromote: () => { promoted = true },
      })
      session.recent.set(requestId, promise)
      this.pruneRecent(session)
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

  private pruneRecent(session: SessionState): void {
    while (session.recent.size > RECENT_REQUEST_LIMIT) {
      const first = session.recent.keys().next().value
      if (first === undefined) break
      session.recent.delete(first)
    }
  }

  private createSession(clientType: GatewayClientType, displayName: string, alias?: unknown, clientCapabilities: GatewayClientCapabilities = {}): GatewaySessionInfo {
    const sessionId = randomBytes(12).toString('base64url')
    const token = gatewayToken()
    const idle = this.sessionIdleMs(clientType)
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
      clientCapabilities,
      approvals: new Set(),
      hints: new HintEngine(),
      expiringWarned: false,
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

  /** /v1/invoke 与 Elicitation 放行后的续跑共享同一套 fastWindow 升级后台任务语义。 */
  private startInvocation(input: {
    readonly session: SessionState
    readonly requestId: string
    readonly tool: string
    readonly args: Record<string, unknown>
    readonly controller: AbortController
    readonly screenshotPolicy: 'path' | 'image' | 'both'
    readonly maxInlineChars?: number
    readonly caps: GatewayClientCapabilities
    readonly asyncMode: 'auto' | 'sync'
    readonly startedAt: number
    readonly onPromote?: () => void
    readonly finalize?: (response: GatewayInvokeResponse) => GatewayInvokeResponse
  }): Promise<GatewayInvokeResponse | GatewayTaskHandle> {
    let promotedTaskId: string | undefined
    let latestProgress: { readonly checkpoint?: unknown } | undefined
    const corePromise = this.invokeCore(
      input.session,
      input.requestId,
      input.tool,
      input.args,
      input.controller,
      input.screenshotPolicy,
      input.caps,
      input.asyncMode,
      progress => {
        latestProgress = progress
        if (promotedTaskId !== undefined) this.tasks.updateProgress(promotedTaskId, progress)
      },
      input.maxInlineChars,
    ).then(response => input.finalize === undefined ? response : input.finalize(response))
    if (input.asyncMode !== 'auto') return corePromise
    return (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const fastWindowMs = this.options.taskFastWindowMs ?? GATEWAY_TASK_FAST_WINDOW_MS
      const timeout = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), fastWindowMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        corePromise.then(response => ({ kind: 'done' as const, response })),
        timeout.then(() => ({ kind: 'timeout' as const })),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome.kind === 'done') return outcome.response
      input.onPromote?.()
      const adopted = this.tasks.adopt({
        sessionId: input.session.sessionId,
        requestId: input.requestId,
        tool: input.tool,
        summary: sanitizeSummary(input.tool, input.args),
        controller: input.controller,
        pending: corePromise,
        startedAt: input.startedAt,
      })
      promotedTaskId = adopted.taskId
      if (latestProgress !== undefined) this.tasks.updateProgress(adopted.taskId, latestProgress)
      return adopted.handle
    })()
  }

  private async invokeCore(
    session: SessionState,
    requestId: string,
    tool: string,
    args: Record<string, unknown>,
    controller: AbortController,
    screenshotPolicy: 'path' | 'image' | 'both',
    caps: GatewayClientCapabilities,
    asyncMode: 'auto' | 'sync',
    onProgress?: (progress: { readonly checkpoint?: unknown }) => void,
    maxInlineChars?: number,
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
    session.hints.nextStep()
    const startedTab = sanitizeTabId(resolveRawInvocationTab(args))
    const startedUrl = resolveInvocationUrl(args, undefined, startedTab, this.records.headSnapshot().tabs, false)
    const startedIntent = sanitizeIntent(args['intent'])
    this.events.start({
      requestId,
      source: session.source,
      sessionShort: session.sessionShort,
      tab: startedTab,
      tool,
      time: startedAt,
      summary: sanitizeSummary(tool, args),
      ...(startedUrl === undefined ? {} : { url: startedUrl }),
      ...(startedIntent === undefined ? {} : { intent: startedIntent }),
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
        ...(onProgress === undefined ? {} : { onProgress }),
        imagePolicy: screenshotPolicy,
        ...(maxInlineChars === undefined ? {} : { maxInlineChars }),
        recordStore: this.records,
        ...(tool === 'webpage_screenshot' || (tool === 'webpage_debug' && args['action'] === 'screenshot') ? {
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
      const imageArtifacts = artifacts.filter(item => item.mime.startsWith('image/'))
      let imageIndex = 0
      const content = result.content.map(block => {
        if (block.type !== 'image' || block.artifactPath !== undefined) return block
        const image = imageArtifacts[imageIndex++]
        return image === undefined ? block : { ...block, artifactPath: image.path, mimeType: image.mime }
      })
      response = {
        ok: result.ok,
        requestId,
        dispatchState: result.dispatchState,
        ...(result.ok && result.value !== undefined ? { data: result.value } : {}),
        content,
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
      const status = resolveInvocationStatus(result)
      const dataRecord = asRecord(result.value)
      const resolvedTab = sanitizeTabId(resolveRawInvocationTab(args, dataRecord))
      const resolvedUrl = resolveInvocationUrl(args, dataRecord, resolvedTab, this.records.headSnapshot().tabs, true)
      this.events.finish(requestId, {
        status,
        finishedAt: Date.now(),
        tab: resolvedTab,
        ...(resolvedUrl === undefined ? {} : { url: resolvedUrl }),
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
    }
    session.inflight.delete(requestId)
    if (session.state === 'releasing' && session.inflight.size === 0) this.tryRelease(session)

    const hints = session.hints.collect({
      tool,
      args,
      response,
      expiresAt: session.expiresAt,
      idleMs: this.sessionIdleMs(session.clientType),
    })
    if (hints.length > 0) response = { ...response, hints }

    if (!(tool === 'webpage_tabs' && args['action'] === 'records')) {
      try {
        this.records.recordInvocation({
          tool,
          args,
          response,
          requestId,
          sessionShort: session.sessionShort,
          source: session.source,
          leaseOwner: session.sessionShort,
          durationMs: Date.now() - startedAt,
          time: startedAt,
        })
      } catch { }
    }
    this.emitDownloadEvent(tool, args, response, session)

    const challengeSignal = extractChallengeSignal(tool, args, response)
    if (challengeSignal !== undefined) {
      pushGatewayChallengeState({
        tabId: challengeSignal.tabId,
        blocking: challengeSignal.blocking,
        kinds: challengeSignal.kinds,
        ...(challengeSignal.hint === undefined ? {} : { hint: challengeSignal.hint }),
      })
    }

    const shouldElicitHumanTakeover = !response.ok && (
      response.error?.code === 'BROWSER_HUMAN_HOLDING'
      || (challengeSignal?.blocking === true && challengeSignal.triggerElicitation)
    )
    if (shouldElicitHumanTakeover && caps.elicitation === true) {
      const tabId = challengeSignal?.tabId ?? (typeof args['session_id'] === 'string' ? args['session_id'] : undefined)
      const pending = this.createElicitation({
        session,
        requestId,
        tool,
        args,
        screenshotPolicy,
        caps,
        asyncMode,
        kind: 'human_takeover',
        ...(tabId === undefined ? {} : { tabId }),
        originalResponse: response,
        ...(challengeSignal?.blocking === true ? { challengeKinds: challengeSignal.kinds } : {}),
      })
      if (pending.tabId !== undefined) {
        pushGatewayElicitation({
          id: pending.id,
          tabId: pending.tabId,
          kind: pending.kind,
          message: pending.message,
          label: '完成后点击交还 Agent',
        })
      }
      this.pushState()
      return this.elicitationRequiredResponse(pending)
    }
    this.pushState()
    return response
  }

  private emitDownloadEvent(
    tool: string,
    args: Record<string, unknown>,
    response: GatewayInvokeResponse,
    session: SessionState,
  ): void {
    if ((tool !== 'webpage_download' && tool !== 'webpage_file') || !response.ok) return
    const data = asRecord(response.data)
    if (data === undefined) return
    const phase = typeof data['phase'] === 'string' ? data['phase'] : ''
    if (phase === '') return
    const tab = sanitizeTabId(args['session_id'])
    const action = typeof data['action'] === 'string' ? data['action'] : typeof args['action'] === 'string' ? args['action'] : 'unknown'
    const taskId = typeof data['task_id'] === 'string' ? data['task_id'] : undefined
    if (phase === 'complete') {
      const path = typeof data['path'] === 'string' ? data['path'] : undefined
      const baseData = {
        tab,
        action,
        ...(typeof data['name'] === 'string' ? { name: data['name'] } : {}),
        ...(typeof data['size'] === 'number' ? { bytes: data['size'] } : {}),
        ...(path === undefined ? {} : { path }),
        ...(taskId === undefined ? {} : { task_id: taskId }),
      }
      if (path === undefined) {
        this.edge.emit({ name: 'download.completed', sessionId: session.sessionId, tab, data: baseData })
        return
      }
      // 流式异步计算 SHA-256，避免大文件同步 readFileSync 阻塞主线程事件循环。
      void this.hashFileAsync(path).then(sha256 => {
        if (this.disposed) return
        this.edge.emit({
          name: 'download.completed',
          sessionId: session.sessionId,
          tab,
          data: sha256 === undefined ? baseData : { ...baseData, sha256 },
        })
      })
      return
    }
    if (['failed', 'partial', 'unknown', 'interrupted', 'cancelled', 'rejected'].includes(phase)) {
      this.edge.emit({
        name: 'download.failed',
        sessionId: session.sessionId,
        tab,
        data: {
          tab,
          action,
          phase,
          errorCode: `DOWNLOAD_${phase.toUpperCase()}`,
          ...(typeof data['name'] === 'string' ? { name: data['name'] } : {}),
          ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
          ...(taskId === undefined ? {} : { task_id: taskId }),
        },
      })
    }
  }

  private hashFileAsync(path: string): Promise<string | undefined> {
    return new Promise(resolve => {
      const hash = createHash('sha256')
      const stream = createReadStream(path)
      stream.on('data', chunk => { hash.update(chunk) })
      stream.on('end', () => { resolve(hash.digest('hex')) })
      stream.on('error', () => { resolve(undefined) })
    })
  }

  private describeToolImpact(tool: string): string {
    switch (tool) {
      case 'webpage_file': return '读取本机指定文件上传到页面，或保存下载文件到本机磁盘'
      case 'webpage_upload': return '读取本机指定文件并提交给页面文件输入框'
      case 'webpage_download': return '保存下载文件到本机磁盘'
      case 'webpage_debug': return '读取页面控制台日志、网络请求与响应内容'
      case 'webpage_execute': return '在页面内执行脚本，可读写页面 DOM 与触发页面动作'
      default: return '访问页面内容与执行页面操作'
    }
  }

  private createElicitation(input: {
    readonly session: SessionState
    readonly requestId: string
    readonly tool: string
    readonly args: Record<string, unknown>
    readonly screenshotPolicy: 'path' | 'image' | 'both'
    readonly maxInlineChars?: number
    readonly caps: GatewayClientCapabilities
    readonly asyncMode: 'auto' | 'sync'
    readonly kind: GatewayElicitationKind
    readonly tabId?: string
    readonly originalResponse?: GatewayInvokeResponse
    readonly challengeKinds?: readonly string[]
  }): PendingElicitation {
    const now = Date.now()
    const id = `elc_${randomBytes(9).toString('base64url')}`
    const tabDisplay = input.tabId === undefined ? undefined : sanitizeTabId(input.tabId)
    const head = input.tabId === undefined ? undefined : this.records.headSnapshot().tabs[sanitizeTabId(input.tabId)]
    const title = head?.title
    const impact = input.kind === 'tool_approval' ? this.describeToolImpact(input.tool) : undefined
    const target = tabDisplay === undefined ? '' : `目标标签 ${tabDisplay}${title === undefined ? '' : `（${title}）`}；`
    const challengeDetail = input.challengeKinds !== undefined && input.challengeKinds.length > 0
      ? `（${input.challengeKinds.join(' / ')}）`
      : ''
    const message = input.kind === 'tool_approval'
      ? `敏感工具 ${input.tool} 未在静态白名单中。${target}工具名：${input.tool}；影响范围：${impact}。请选择 allow_once、allow_session 或 deny。`
      : input.challengeKinds !== undefined
        ? `${target || '目标标签'}检测到高置信度验证挑战${challengeDetail}，已暂停后续写操作。请在 Electron 窗口人工完成验证后点击“完成后点击交还 Agent”，网关将要求重新观察并续跑。`
        : `${target || '目标标签'}正由人工操作。请在 Electron 窗口完成操作后点击“完成后点击交还 Agent”，网关会自动续跑本次调用。`
    const requestedSchema = input.kind === 'tool_approval'
      ? {
        type: 'object',
        properties: {
          decision: {
            type: 'string',
            title: '审批决定',
            enum: ['allow_once', 'allow_session', 'deny'],
            description: 'allow_once 仅本次放行；allow_session 本会话同类工具免重复审批；deny 拒绝。',
          },
        },
        required: ['decision'],
      }
      : { type: 'object', properties: {} }
    // 当前未实现 dsh://webops/elicitation/* 桌面协议处理器，只对外下发可落地的 form 模式避免死链。
    const modes: ('url' | 'form')[] = ['form']
    const pending: PendingElicitation = {
      id,
      sessionId: input.session.sessionId,
      requestId: input.requestId,
      tool: input.tool,
      args: input.args,
      screenshotPolicy: input.screenshotPolicy,
      ...(input.maxInlineChars === undefined ? {} : { maxInlineChars: input.maxInlineChars }),
      caps: input.caps,
      asyncMode: input.asyncMode,
      kind: input.kind,
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      message,
      ...(impact === undefined ? {} : { impact }),
      requestedSchema,
      modes,
      createdAt: now,
      expiresAt: now + ELICITATION_TTL_MS,
      ...(input.originalResponse === undefined ? {} : { originalResponse: input.originalResponse }),
      ...(input.challengeKinds === undefined ? {} : { challengeKinds: input.challengeKinds }),
      status: 'pending',
      resolving: false,
    }
    this.elicitations.set(id, pending)
    while (this.elicitations.size > ELICITATION_LIMIT) {
      const first = this.elicitations.keys().next().value
      if (first === undefined || first === id) break
      const candidate = this.elicitations.get(first)
      if (candidate?.status === 'pending') break
      this.elicitations.delete(first)
    }
    return pending
  }

  private elicitationRequestView(pending: PendingElicitation): GatewayElicitationRequest {
    return {
      id: pending.id,
      kind: pending.kind,
      tool: pending.tool,
      ...(pending.tabId === undefined ? {} : { tab: sanitizeTabId(pending.tabId) }),
      ...(pending.impact === undefined ? {} : { impact: pending.impact }),
      message: pending.message,
      ...(pending.requestedSchema === undefined ? {} : { requestedSchema: pending.requestedSchema }),
      modes: pending.modes,
      ...(pending.url === undefined ? {} : { url: pending.url }),
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
    }
  }

  private elicitationRequiredResponse(pending: PendingElicitation): GatewayInvokeResponse {
    return {
      ok: false,
      requestId: pending.requestId,
      dispatchState: 'not_dispatched',
      status: 'elicitation_required',
      elicitation: this.elicitationRequestView(pending),
      content: [{ type: 'text', text: pending.message }],
      error: {
        code: 'GATEWAY_ELICITATION_REQUIRED',
        message: pending.message,
        dispatchState: 'not_dispatched',
      },
      ...(pending.originalResponse?.hints === undefined ? {} : { hints: pending.originalResponse.hints }),
    }
  }

  private elicitationStatusView(pending: PendingElicitation): Record<string, unknown> {
    return {
      id: pending.id,
      status: pending.status,
      ...(pending.status === 'pending' ? { elicitation: this.elicitationRequestView(pending) } : {}),
      ...(pending.finalResponse === undefined ? {} : { request: pending.finalResponse }),
      ...(pending.errorCode === undefined ? {} : { errorCode: pending.errorCode }),
      ...(pending.errorMessage === undefined ? {} : { errorMessage: pending.errorMessage }),
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
    }
  }

  private async handleElicitationChannelAction(action: { id: string; action: string }): Promise<void> {
    const pending = this.elicitations.get(action.id)
    if (pending === undefined || pending.status !== 'pending') return
    const normalized = normalizeElicitationAction(pending.kind, action.action)
    if (normalized === undefined) return
    await this.resolveElicitation(action.id, normalized)
  }

  private async resolveElicitation(id: string, rawAction: GatewayElicitationAction): Promise<void> {
    const pending = this.elicitations.get(id)
    if (pending === undefined || pending.status !== 'pending' || pending.resolving) return
    pending.resolving = true
    clearGatewayElicitation(id)
    try {
      const session = this.sessions.get(pending.sessionId)
      const denied = (code: string, message: string): GatewayInvokeResponse => ({
        ok: false,
        requestId: pending.requestId,
        dispatchState: 'not_dispatched',
        content: [{ type: 'text', text: message }],
        error: { code, message, dispatchState: 'not_dispatched' },
      })
      if (session === undefined || session.state !== 'active') {
        pending.status = 'failed'
        pending.errorCode = 'GATEWAY_SESSION_RELEASED'
        pending.errorMessage = '会话已释放，原位交互无法继续。'
        pending.finalResponse = denied('GATEWAY_SESSION_RELEASED', '会话已释放，原位交互无法继续。')
        return
      }
      if (pending.kind === 'tool_approval') {
        const allowed = rawAction === 'allow_once' || rawAction === 'allow_session'
        if (!allowed) {
          const cancelled = rawAction === 'cancel'
          const reason = cancelled
            ? '敏感工具审批已取消或客户端未完成交互审批，未派发任何页面操作。'
            : '用户拒绝了敏感工具调用，未派发任何页面操作。'
          pending.status = cancelled ? 'cancelled' : 'declined'
          pending.errorCode = 'GATEWAY_TOOL_DENIED'
          pending.errorMessage = cancelled ? '敏感工具审批已取消或客户端未完成交互审批。' : '用户拒绝了敏感工具调用。'
          pending.finalResponse = denied('GATEWAY_TOOL_DENIED', reason)
          session.recent.set(pending.requestId, Promise.resolve(pending.finalResponse))
          this.pruneRecent(session)
          try {
            this.records.recordAction({
              tool: pending.tool,
              args: pending.args,
              tabId: typeof pending.args['session_id'] === 'string' ? pending.args['session_id'] : undefined,
              requestId: pending.requestId,
              sessionShort: session.sessionShort,
              source: session.source,
              status: 'error',
              dispatchState: 'not_dispatched',
              errorCode: 'GATEWAY_TOOL_DENIED',
              leaseOwner: session.sessionShort,
              ...(typeof pending.args['intent'] === 'string' ? { intent: pending.args['intent'] } : {}),
            })
          } catch { }
          return
        }
        if (rawAction === 'allow_session') session.approvals.add(pending.tool)
        const controller = new AbortController()
        const response = await this.startInvocation({
          session,
          requestId: pending.requestId,
          tool: pending.tool,
          args: pending.args,
          controller,
          screenshotPolicy: pending.screenshotPolicy,
          ...(pending.maxInlineChars === undefined ? {} : { maxInlineChars: pending.maxInlineChars }),
          caps: pending.caps,
          asyncMode: pending.asyncMode,
          startedAt: Date.now(),
        })
        pending.finalResponse = response
        session.recent.set(pending.requestId, Promise.resolve(response))
        this.pruneRecent(session)
        pending.status = isTaskHandle(response) || response.ok || response.status === 'elicitation_required' ? 'completed' : 'failed'
        if (!isTaskHandle(response) && response.error !== undefined) {
          pending.errorCode = response.error.code
          pending.errorMessage = response.error.message
        }
        return
      }
      const accepted = rawAction === 'accept' || rawAction === 'released'
      if (!accepted) {
        pending.status = 'declined'
        pending.errorCode = 'BROWSER_HUMAN_HOLDING'
        pending.errorMessage = '用户未交还控制权。'
        pending.finalResponse = pending.originalResponse ?? denied('BROWSER_HUMAN_HOLDING', '页面仍由人工控制，操作未派发。')
        session.recent.set(pending.requestId, Promise.resolve(pending.finalResponse))
        this.pruneRecent(session)
        return
      }
      if (pending.tabId !== undefined) {
        pushGatewayChallengeState({ tabId: pending.tabId, blocking: false })
        if (this.lastHolders.get(pending.tabId) !== 'agent' || pending.challengeKinds !== undefined) {
          this.lastHolders.set(pending.tabId, 'agent')
          this.emitTakeoverReleased(pending.tabId, undefined, undefined, undefined, session.sessionId)
        }
      }
      const isChallengeHandback = pending.challengeKinds !== undefined
        && pending.tabId !== undefined
        && this.options.definitions.has('webpage_snapshot')
      const resumeTool = isChallengeHandback ? 'webpage_snapshot' : pending.tool
      const resumeArgs = isChallengeHandback ? { session_id: pending.tabId } : pending.args
      const controller = new AbortController()
      const response = await this.startInvocation({
        session,
        requestId: pending.requestId,
        tool: resumeTool,
        args: resumeArgs,
        controller,
        screenshotPolicy: pending.screenshotPolicy,
        ...(pending.maxInlineChars === undefined ? {} : { maxInlineChars: pending.maxInlineChars }),
        caps: pending.caps,
        asyncMode: pending.asyncMode,
        startedAt: Date.now(),
        finalize: candidate => {
          if (!candidate.ok || pending.tabId === undefined) return candidate
          if (isChallengeHandback) {
            return {
              ...candidate,
              content: [
                ...(candidate.content ?? []),
                { type: 'text', text: '验证挑战已交还，已自动重拍；请基于最新快照确认状态后再继续原操作。' },
              ],
            }
          }
          const head = this.records.headSnapshot().tabs[sanitizeTabId(pending.tabId)]
          if (head?.origin === undefined) return candidate
          const summary = head.title === undefined ? head.origin : `${head.origin}（${head.title}）`
          return { ...candidate, content: [...(candidate.content ?? []), { type: 'text', text: `页面已交还：${summary}` }] }
        },
      })
      pending.finalResponse = response
      session.recent.set(pending.requestId, Promise.resolve(response))
      this.pruneRecent(session)
      pending.status = isTaskHandle(response) || response.ok || response.status === 'elicitation_required' ? 'completed' : 'failed'
      if (!isTaskHandle(response) && response.error !== undefined) {
        pending.errorCode = response.error.code
        pending.errorMessage = response.error.message
      }
    } finally {
      pending.resolving = false
      if (pending.status !== 'pending') this.emitElicitationUpdated(pending)
    }
  }

  private async handleListTabs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.findSessionByToken(req)
    if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
    if (session.state === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
    if (typeof this.options.browser.tabs !== 'function') {
      return this.sendError(res, 501, 'GATEWAY_UNSUPPORTED', '当前宿主不支持只读标签查询')
    }
    const controller = new AbortController()
    const onAbort = (): void => { controller.abort() }
    req.on('aborted', onAbort)
    res.on('close', onAbort)
    try {
      const listed = await this.options.browser.tabs({ kind: 'list' }, { ownerId: session.ownerId }, controller.signal)
      const tabs: GatewayTabInfo[] = listed.tabs.map(tab => ({
        session_id: tab.sessionId,
        ...(tab.url === undefined ? {} : { url: tab.url }),
        ...(tab.title === undefined ? {} : { title: tab.title }),
        ...(tab.active === undefined ? {} : { active: tab.active }),
        ...(tab.holder === undefined ? {} : { holder: tab.holder }),
        ...(tab.needsReobserve === true ? { needs_reobserve: true } : {}),
        ...(tab.lease === undefined ? {} : {
          lease: {
            state: tab.lease.state,
            ...(tab.lease.remainingMs === undefined ? {} : { remaining_ms: tab.lease.remainingMs }),
          },
        }),
      }))
      const view: GatewayTabsView = {
        bootId: this.bootId,
        sessionId: session.sessionId,
        updatedAt: Date.now(),
        tabs,
      }
      this.sendJson(res, 200, view)
    } catch (error) {
      if (!res.headersSent) {
        const message = error instanceof Error ? error.message : String(error)
        this.sendError(res, 500, 'GATEWAY_TABS_ERROR', message)
      }
    } finally {
      req.off('aborted', onAbort)
      res.off('close', onAbort)
    }
  }

  private async handleEventStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.findSessionByToken(req)
    if (session === undefined) return this.sendError(res, 401, 'GATEWAY_UNAUTHORIZED', '会话凭据缺失或错误')
    if (session.state === 'released') return this.sendError(res, 410, 'GATEWAY_SESSION_RELEASED', '会话已释放')
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${String(this.port)}`)
    const requestedSession = url.searchParams.get('sessionId')
    if (requestedSession !== null && requestedSession !== session.sessionId) {
      return this.sendError(res, 403, 'GATEWAY_EVENTS_SESSION_MISMATCH', '事件流只能订阅当前会话')
    }
    const namesRaw = url.searchParams.get('names') ?? url.searchParams.get('name')
    const names = namesRaw === null || namesRaw.trim() === ''
      ? undefined
      : new Set(namesRaw.split(',').map(name => name.trim()).filter(name => name.length > 0))
    const lastEventHeader = req.headers['last-event-id']
    const sinceRaw = url.searchParams.get('since') ?? (typeof lastEventHeader === 'string' ? lastEventHeader : undefined)
    let lastCursor = 0
    if (sinceRaw !== null && sinceRaw !== undefined && sinceRaw !== '') {
      const numeric = Number(sinceRaw)
      if (Number.isFinite(numeric) && numeric > 0) {
        lastCursor = Math.floor(numeric)
      } else {
        const matched = this.edge.since(0).find(event => event.eventId === sinceRaw)
        if (matched !== undefined) lastCursor = matched.cursor
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    res.flushHeaders?.()
    let closed = false
    let state: EventStreamState | undefined
    const closeStream = (): void => {
      if (closed) return
      closed = true
      clearInterval(timer)
      unsubscribe()
      if (state !== undefined) this.eventStreams.delete(state)
      if (!res.writableEnded && !res.destroyed) res.end()
    }
    const writeEvent = (event: GatewayEdgeEvent): boolean => {
      if (closed || res.writableEnded || res.destroyed) return false
      if (event.sessionId !== session.sessionId) return false
      if (event.cursor <= lastCursor) return false
      if (names !== undefined && !names.has(event.name)) return false
      lastCursor = event.cursor
      try {
        res.write(`id: ${String(event.cursor)}\nevent: ${event.name}\ndata: ${JSON.stringify(event)}\n\n`)
        return true
      } catch {
        closeStream()
        return false
      }
    }
    const unsubscribe = this.edge.subscribe(event => { writeEvent(event) })
    const timer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        closeStream()
        return
      }
      try {
        res.write(': ping\n\n')
      } catch {
        closeStream()
      }
    }, 15_000)
    timer.unref?.()
    state = {
      res,
      sessionId: session.sessionId,
      names,
      timer,
      unsubscribe,
      close: closeStream,
    }
    this.eventStreams.add(state)
    res.on('close', closeStream)
    req.on('aborted', closeStream)
    // 连接建立后注册监听，再顺序回放缓冲，避免回放与实时事件交错或漏发。
    for (const event of this.edge.since(lastCursor)) writeEvent(event)
  }
}
