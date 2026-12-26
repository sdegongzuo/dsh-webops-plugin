import { statSync } from 'node:fs'
import { captureDownload } from './script-download.ts'
import { buildCausalEvidence } from './causal.ts'
import { createRedactionFingerprintSalt } from './redaction-fingerprint.ts'
import { clampFetchMaxBytes, clampFetchTimeoutMs } from '../browser/fetch-types.ts'

import { type CdpNewTabOptions, type CdpTransport, HttpCdpTransport, type CdpConnection, type CdpTarget, type CdpWindowInputCapability, type CdpWindowTicket } from './protocol.ts'
import { releaseFrameWatch } from './frame-snapshot.ts'
import { StaleRefMetrics } from './metrics.ts'
import { TargetStateRegistry, PAGE_DOCUMENT_STATE_KEY } from './state.ts'
import { validateEndpoint, validateTargetUrl } from './url-policy.ts'
import {
  type BrowserOpenRequest,
  type BrowserSession,
  BrowserError,
  type BrowserNavigateRequest,
  type BrowserNavigationResponse,
  type BrowserObserveRequest,
  type BrowserObservation,
  type BrowserRevalidateRequest,
  type BrowserRevalidateResult,
  type BrowserRevalidateFailure,
  type BrowserTabsRequest,
  type BrowserTabsResult,
  type BrowserMutationRequest,
  type BrowserMutationResult,
  type BrowserTabInfo,
  type BrowserConsoleRequest,
  type BrowserConsoleResult,
  type BrowserNetworkRequest,
  type BrowserNetworkResult,
  type BrowserExecuteRequest,
  type BrowserExecuteResult,
  type BrowserFetchRequest,
  type BrowserFetchResource,
  type BrowserPageChanged,
  type BrowserMutationTarget,
  type BrowserProvider,
  type BrowserLocateRequest,
  type BrowserLocateResult,
  type BrowserDialogRequest,
  type BrowserDialogResult,
  type BrowserUploadRequest,
  type BrowserUploadResult,
  type BrowserDownloadRequest,
  type BrowserDownloadResult,
  type BrowserTextBaseline,
} from '../browser/types.ts'
import { RefAllocator, RefRegistry, type RefTarget } from './refs.ts'
import { ConsoleCollector } from './console.ts'
import { scriptInput } from '../browser/script-input.ts'
import { NetworkCollector } from './network.ts'
import { explainNetworkMatch, formatActionRef, parseActionRef } from './network-evidence.ts'
import { SessionDirtyTracker } from './dirty.ts'
import { attachDialogTracker, type DialogTracker } from './dialog-tracker.ts'
import { handlePageDialog } from './page-dialog.ts'
import { sendDownload, setPageFiles } from './page-files.ts'
import {
  CDP_PROVIDER_ID,
  type ResolvedConfig,
  type CdpProviderConfig,
  DEFAULT_CONFIG,
  TAB_OPEN_WATCH_MS,
  TAB_OPEN_WATCH_POLL_MS,
  MAX_WAIT_TIME_MS,
} from './provider-config.ts'
import {
  type SessionState,
  type WindowInputLease,
  type WindowInputRevokedFact,
  noteDocumentChange,
  type NavigationHistoryResult,
  type FrameTreeResult,
  type EvaluateResult,
  type BrowserHolder,
  type HitTestOutcome,
} from './provider-session.ts'
import { PageNavigation } from './page-navigation.ts'
import { NavigationResponseTracker } from './navigation-response.ts'
import { navigationUnknown } from '../browser/navigation.ts'
import { PageObservation } from './page-observation.ts'
import { PageNodes } from './page-nodes.ts'
import { PageExecution } from './page-execution.ts'
import { PageWait } from './page-wait.ts'
import { pollUntil, delay } from './polling.ts'
import { normalizeLimit } from './provider-helpers.ts'
import { performClick, performDrag, performHold, performHover, performTouch, type PointerEnv } from './pointer-actions.ts'
import {
  ensureInputDispatchable,
  performCompose,
  performFill,
  performPress,
  performScroll,
  waitForInputFrames,
  type InputActionEnv,
} from './input-actions.ts'

export {
  CDP_PROVIDER_ID,
  DEFAULT_CDP_ENDPOINT,
  type CdpProviderConfig,
  MAX_WAIT_TIME_MS,
  MUTATION_NAVIGATION_POLL_MS,
  TAB_OPEN_WATCH_MS,
  MUTATION_NAVIGATION_SETTLE_MS,
  WHEEL_ACK_TIMEOUT_MS,
  DEFAULT_P2_LIMIT,
  MAX_P2_LIMIT,
  EXECUTE_MAX_RESULT_CHARS,
  validateProviderConfig,
} from './provider-config.ts'

export {
  type BrowserHolder,
} from './provider-session.ts'

export {
  HIT_TEST_FUNCTION,
  OVERLAY_PROBE_EXPRESSION,
} from './page-scripts.ts'

/**
 * 判断 script 模式下观测到的写请求是否仍在当前页面同源或同主域直属子域内。
 * GitHub 等真实站点在页面加载期间会向 collector.github.com 等同主域子域发遥测 POST；
 * 仅允许同协议、同端口且为非单标签/非 IP 主机名的直属子域，跨站写与降级协议仍阻断。
 */
export function isAllowedScriptWriteOrigin(destUrl: string, currentUrl: string): boolean {
  let dest: URL
  let current: URL
  try {
    dest = new URL(destUrl)
    current = new URL(currentUrl)
  } catch {
    return false
  }
  if (dest.origin === current.origin) return true
  if (dest.protocol !== 'https:' && dest.protocol !== 'http:') return false
  if (dest.protocol !== current.protocol || dest.port !== current.port) return false
  const curHost = current.hostname.toLowerCase()
  const destHost = dest.hostname.toLowerCase()
  if (!curHost.includes('.') || /^(\d+\.){3}\d+$/.test(curHost) || curHost.includes(':')) return false
  return destHost.endsWith(`.${curHost}`)
}

const AGENT_SCRIPT_URL_PREFIX = 'dsh-webpage-execute-'

// watchScript 只对 Agent 注入页面执行的脚本发起的写请求负责；页面自身脚本、跳转与埋点产生的 POST 不应归因给工具调用。
function isAgentScriptRequest(payload: { initiator?: { url?: string; stack?: { callFrames?: { url?: string }[] } } }): boolean {
  const { initiator } = payload
  if (!initiator) return false
  const urls = [initiator.url, ...(initiator.stack?.callFrames ?? []).map(frame => frame?.url)]
  return urls.some(url => typeof url === 'string' && url.startsWith(AGENT_SCRIPT_URL_PREFIX))
}

export class CdpBrowserProvider implements BrowserProvider {
  private readonly execution: PageExecution
  private readonly nodes: PageNodes
  private readonly observation: PageObservation
  private readonly navigation: PageNavigation
  private readonly waiting: PageWait

  readonly id: string = CDP_PROVIDER_ID

  private readonly config: ResolvedConfig

  private readonly transport: CdpTransport

  private readonly sessions = new Map<string, SessionState>()

  private readonly metrics = new StaleRefMetrics()

  protected readonly stateRegistry = new TargetStateRegistry()

  private readonly adoptListeners = new Set<(targetId: string, openerTargetId: string | undefined) => void>()
  private readonly createdListeners = new Set<(targetId: string, openerTargetId: string) => boolean>()
  private readonly controlListeners = new Set<(targetId: string, holder: BrowserHolder) => void>()

  private probe: { readonly at: number; readonly ok: boolean } | undefined

  private probing: Promise<boolean> | undefined

  private readonly revokedInputs = new Map<string, Map<string, WindowInputRevokedFact>>()

  private inputRequestSeq = 0
  private readonly refAllocator = new RefAllocator()

  constructor(config: CdpProviderConfig = {}, transport?: CdpTransport) {
    this.config = {
      endpoint: validateEndpoint(config.endpoint ?? DEFAULT_CONFIG.endpoint),
      commandTimeoutMs: config.commandTimeoutMs ?? DEFAULT_CONFIG.commandTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULT_CONFIG.requestTimeoutMs,
      navigationTimeoutMs: config.navigationTimeoutMs ?? DEFAULT_CONFIG.navigationTimeoutMs,
      probeTtlMs: config.probeTtlMs ?? DEFAULT_CONFIG.probeTtlMs,
      snapshotLimits: config.snapshotLimits ?? DEFAULT_CONFIG.snapshotLimits,
      waitTimeoutMs: config.waitTimeoutMs ?? DEFAULT_CONFIG.waitTimeoutMs,
      stableQuietWindowMs: config.stableQuietWindowMs ?? DEFAULT_CONFIG.stableQuietWindowMs,
      stableNetworkGraceMs: config.stableNetworkGraceMs ?? DEFAULT_CONFIG.stableNetworkGraceMs,
      inputQueueBudgetMs: config.inputQueueBudgetMs ?? DEFAULT_CONFIG.inputQueueBudgetMs,
      screenshotTimeoutMs: config.screenshotTimeoutMs ?? DEFAULT_CONFIG.screenshotTimeoutMs,
    }
    this.transport = transport ?? new HttpCdpTransport(this.config.endpoint, {
      requestTimeoutMs: this.config.requestTimeoutMs,
      commandTimeoutMs: this.config.commandTimeoutMs,
    })
    const windowInput = this.transport.windowInput
    if (windowInput !== undefined) {
      void windowInput.onRevoked((revoked) => {
        const facts = this.revokedInputs.get(revoked.tabId) ?? new Map<string, WindowInputRevokedFact>()
        facts.set(revoked.ticketId, {
          stage: revoked.stage,
          dispatched: revoked.dispatched,
          reason: revoked.reason,
        })
        this.revokedInputs.set(revoked.tabId, facts)
      }).catch(() => undefined)
    }
    this.navigation = new PageNavigation(this.config)
    this.nodes = new PageNodes(this.config, this.metrics)
    this.execution = new PageExecution(this.config, this.nodes, this.navigation,
      (session, beforeInput, requireObservation, executionBatch) => this.assertWritable(session, beforeInput, requireObservation, executionBatch))
    this.observation = new PageObservation(this.config, this.nodes, this.navigation, this.transport.windowInput !== undefined)
    this.waiting = new PageWait(this.config, this.nodes, this.navigation)
  }

  available(): boolean {
    if (this.sessions.size > 0) return true
    const cached = this.probe
    if (cached !== undefined && Date.now() - cached.at < this.config.probeTtlMs) return cached.ok
    void this.refreshProbe()
    return true
  }

  async open(request: BrowserOpenRequest, signal?: AbortSignal): Promise<BrowserSession> {
    const url = request.url === undefined ? 'about:blank' : validateTargetUrl(request.url)
    let lease: WindowInputLease | undefined
    try {
      if (!request.background) lease = await this.acquireWindowInput('', signal)
    } catch (error: unknown) {
      if (!(error instanceof BrowserError && error.code === 'BROWSER_WINDOW_INPUT_TIMEOUT')) throw error
    }
    let target: CdpTarget
    try {
      const targetUrl = request.egressTargetUrl ?? (url !== 'about:blank' ? url : undefined)
      const tabOptions: CdpNewTabOptions | undefined =
        request.egress !== undefined || targetUrl !== undefined
          ? {
            ...(request.egress !== undefined ? { egress: request.egress } : {}),
            ...(targetUrl !== undefined ? { targetUrl } : {}),
          }
          : undefined
      target = await this.createTarget('about:blank', signal, lease?.ticket, request.background === true, tabOptions)
      request.onCreated?.(target.id)
    } finally {
      if (lease !== undefined) await lease.release()
    }
    return await this.openWithTarget(request, url, target, signal)
  }

  private async openWithTarget(
    request: BrowserOpenRequest,
    url: string,
    target: CdpTarget,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    this.probe = { at: Date.now(), ok: true }

    let connection: CdpConnection
    try {
      connection = await this.transport.connect(target.webSocketDebuggerUrl)
    } catch (error: unknown) {
      await this.transport.closeTarget(target.id).catch(() => undefined)
      throw error
    }

    const redactionSalt = createRedactionFingerprintSalt()
    const session: SessionState = {
      targetId: target.id,
      connection,
      refs: new RefRegistry({
        allocator: this.refAllocator,
        onStale: reason => { this.metrics.noteStale(target.id, reason) },
      }),
      consoleCollector: new ConsoleCollector(connection, { redactionSalt }),
      networkCollector: new NetworkCollector(connection, { redactionSalt }),
      navigationResponses: new NavigationResponseTracker(connection),
      dirty: new SessionDirtyTracker(connection, target.url, {
        onDocumentChanged: report => {
          this.stateRegistry.reportExternalRewrite(target.id, PAGE_DOCUMENT_STATE_KEY, report)
        },
      }),
      url: target.url,
      title: target.title,
      ...(target.egress !== undefined ? { egress: target.egress } : {}),
      takeover: false,
      holder: 'agent',
      controlGeneration: 0,
      needsReobserve: false,
      highlightPainted: false,
      dialog: attachDialogTracker(connection),
    }
    this.sessions.set(session.targetId, session)
    connection.onClose(() => {
      if (this.sessions.get(session.targetId) !== session) return
      this.sessions.delete(session.targetId)
      session.navigationResponses?.dispose()
      this.stateRegistry.forget(session.targetId)
      this.metrics.forget(session.targetId)
    })
    try {
      // console/network 采集器在构造时已订阅事件，必须在 enable 之前建好，否则会丢首批事件。
      await connection.send('Page.enable', {}, { signal, timeoutMs: this.config.commandTimeoutMs })
      for (const domain of ['Runtime.enable', 'Log.enable', 'Network.enable']) {
        await connection.send(domain, {}, { signal, timeoutMs: this.config.commandTimeoutMs }).catch(() => undefined)
      }
      await this.readFrameIdentity(session, signal)
      session.dirty.expectSelfNavigation()
      const mark = session.navigationResponses?.mark() ?? 0
      await this.navigation.navigateTo(connection, url, session.url, signal)
      const meta = await this.navigation.readPageMeta(connection, signal)
      if (meta !== undefined) {
        session.url = meta.url
        session.title = meta.title
      }
      session.navigation = await this.readNavigationResponse(session, signal, mark)
      session.dirty.reset()
    } catch (error: unknown) {
      if (signal?.aborted) throw error
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') {
        return this.toSession(session)
      }
      connection.close()
      await this.transport.closeTarget(target.id).catch(() => undefined)
      throw error
    }

    return this.toSession(session)
  }

  protected async adoptSession(
    target: CdpTarget,
    openerTargetId: string | undefined,
    signal?: AbortSignal,
    beforeAdopt?: () => void,
    initialHolder: BrowserHolder = 'agent',
  ): Promise<BrowserSession> {
    const connection = await this.transport.connect(target.webSocketDebuggerUrl, signal)
    const redactionSalt = createRedactionFingerprintSalt()
    const session: SessionState = {
      targetId: target.id,
      connection,
      refs: new RefRegistry({
        allocator: this.refAllocator,
        onStale: reason => { this.metrics.noteStale(target.id, reason) },
      }),
      consoleCollector: new ConsoleCollector(connection, { redactionSalt }),
      networkCollector: new NetworkCollector(connection, { redactionSalt }),
      navigationResponses: new NavigationResponseTracker(connection),
      dirty: new SessionDirtyTracker(connection, target.url, {
        onDocumentChanged: report => {
          this.stateRegistry.reportExternalRewrite(target.id, PAGE_DOCUMENT_STATE_KEY, report)
        },
      }),
      url: target.url,
      title: target.title,
      ...(target.egress !== undefined ? { egress: target.egress } : {}),
      takeover: false,
      holder: initialHolder,
      controlGeneration: 0,
      needsReobserve: false,
      highlightPainted: false,
      dialog: attachDialogTracker(connection),
    }
    // console/network 采集器在构造时已订阅事件，必须在 enable 之前建好，否则会丢首批事件。
    await connection.send('Page.enable', {}, { signal, timeoutMs: this.config.commandTimeoutMs })
      .catch(() => undefined)
    for (const domain of ['Runtime.enable', 'Log.enable', 'Network.enable']) {
      await connection.send(domain, {}, { signal, timeoutMs: this.config.commandTimeoutMs }).catch(() => undefined)
    }
    await this.readFrameIdentity(session, signal)
    this.sessions.set(session.targetId, session)
    if (initialHolder === 'human') {
      this.stateRegistry.markTakeover(target.id, true, 'human')
    }
    connection.onClose(() => {
      if (this.sessions.get(session.targetId) !== session) return
      this.sessions.delete(session.targetId)
      this.stateRegistry.forget(session.targetId)
      this.metrics.forget(session.targetId)
    })
    try {
      session.dirty.expectSelfNavigation()
      const mark = session.navigationResponses?.mark() ?? 0
      await this.navigation.waitForDocument(connection, signal, this.config.navigationTimeoutMs).catch(error => {
        if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') return false
        throw error
      })
      const meta = await this.navigation.readPageMeta(connection, signal)
      if (meta !== undefined && meta.url !== '') {
        session.url = meta.url
        session.title = meta.title
      }
      session.navigation = await this.readNavigationResponse(session, signal, mark)
      session.dirty.reset()
      beforeAdopt?.()
    } catch (error) {
      if (this.sessions.get(target.id) === session) {
        this.sessions.delete(target.id)
        this.stateRegistry.forget(target.id)
        this.metrics.forget(target.id)
      }
      session.consoleCollector.dispose()
      session.networkCollector.dispose()
      session.navigationResponses?.dispose()
      session.dirty.dispose()
      releaseFrameWatch(session)
      connection.close()
      throw error
    }
    for (const listener of [...this.adoptListeners]) listener(session.targetId, openerTargetId)
    return this.toSession(session)
  }

  onSessionAdopted(listener: (targetId: string, openerTargetId: string | undefined) => void): () => void {
    this.adoptListeners.add(listener)
    return () => this.adoptListeners.delete(listener)
  }

  onSessionCreated(listener: (targetId: string, openerTargetId: string) => boolean): () => void {
    this.createdListeners.add(listener)
    return () => { this.createdListeners.delete(listener) }
  }

  onControlChanged(listener: (targetId: string, holder: BrowserHolder) => void): () => void {
    this.controlListeners.add(listener)
    return () => { this.controlListeners.delete(listener) }
  }

  controlMeta(targetId: string): { readonly url?: string; readonly title?: string; readonly epoch?: number } | undefined {
    const session = this.sessions.get(targetId)
    if (session === undefined) return undefined
    return { url: session.url, title: session.title, epoch: session.refs.currentEpoch }
  }

  protected registerCreatedSession(targetId: string, openerTargetId: string): boolean {
    if (!this.sessions.has(openerTargetId)) return false
    return [...this.createdListeners].some(listener => listener(targetId, openerTargetId))
  }

  invalidateSession(sessionId: string, options?: { readonly requireReobserve?: boolean }): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    session.refs.invalidate()
    if (options?.requireReobserve === true) {
      session.needsReobserve = true
      delete session.reobserveBarrierToken
    }
  }

  invalidateObservedSessions(): string[] {
    const ids = [...this.sessions.keys()]
    for (const id of ids) {
      const session = this.sessions.get(id)
      if (session === undefined) continue
      session.refs.invalidate()
      session.needsReobserve = true
      delete session.reobserveBarrierToken
    }
    return ids
  }

  lookupBackend(sessionId: string, backendNodeId: number): { ref: string; role: string; name: string; anchor?: boolean; backendNodeId: number } | undefined {
    return this.sessions.get(sessionId)?.refs.findByBackend(backendNodeId)
  }

  private async createTarget(
    url: string,
    signal?: AbortSignal,
    ticket?: CdpWindowTicket,
    background = false,
    options?: CdpNewTabOptions,
  ): Promise<CdpTarget> {
    try {
      return options === undefined
        ? await this.transport.newTab(url, signal, ticket, background)
        : await this.transport.newTab(url, signal, ticket, background, options)
    } catch (error: unknown) {
      if (!(error instanceof BrowserError) || error.code !== 'BROWSER_PROTOCOL_ERROR') throw error
      const pages = await this.transport.list(signal)
        .then(targets => targets.filter(target => target.type === 'page').length)
        .catch(() => 0)
      throw new BrowserError(
        `the DevTools endpoint at ${this.config.endpoint} refused to create a new tab (${error.message}); `
        + `it currently exposes ${pages} page target(s). Embedded Chromium builds (Electron-based apps) do not `
        + 'implement PUT /json/new — point the endpoint at a real Chrome started with --remote-debugging-port.',
        'BROWSER_PROTOCOL_ERROR',
        { cause: error },
      )
    }
  }

  async navigate(request: BrowserNavigateRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserSession> {
    const session = this.require(request.sessionId)
    this.assertWritable(session, true, true, executionBatch)
    const wantsUrl = typeof request.url === 'string' && request.url.length > 0
    const wantsHistory = request.history !== undefined
    if (wantsUrl === wantsHistory) {
      throw new BrowserError(
        'webpage_navigate needs exactly one of url or history (back / forward / reload)',
        'BROWSER_PROTOCOL_ERROR',
      )
    }
    const previousUrl = session.url
    session.dirty.expectSelfNavigation()
    await this.readFrameIdentity(session, signal)
    const mark = session.navigationResponses?.mark() ?? 0
    delete session.navigation
    const target = wantsUrl ? validateTargetUrl(request.url as string) : request.history as string
    const loaded = wantsHistory
      ? await this.navigateHistory(session, request.history as 'back' | 'forward' | 'reload', previousUrl, signal)
      : await this.navigation.navigateTo(session.connection, target, previousUrl, signal)
    session.refs.invalidate()
    const meta = await this.navigation.readPageMeta(session.connection, signal)
    if (meta !== undefined) {
      session.url = meta.url
      session.title = meta.title
    } else {
      session.url = wantsUrl ? target : previousUrl
    }
    if (loaded || (meta !== undefined && meta.url !== '' && meta.url !== previousUrl)) {
      noteDocumentChange(session)
    }
    if (!loaded) {
      throw new BrowserError(
        `navigation to ${target} did not finish loading within ${this.config.navigationTimeoutMs} ms; the page may still be loading`,
        'BROWSER_NAVIGATION_FAILED',
      )
    }
    if (session.title.length === 0) await this.navigation.settleDocument(session, signal)
    session.navigation = await this.readNavigationResponse(session, signal, mark)
    session.dirty.reset()
    return this.toSession(session)
  }

  private async readFrameIdentity(session: SessionState, signal?: AbortSignal): Promise<{ id?: string; loaderId?: string } | undefined> {
    try {
      const tree = await session.connection.send<FrameTreeResult>('Page.getFrameTree', {}, {
        signal, timeoutMs: this.config.commandTimeoutMs,
      })
      const frame = tree.frameTree?.frame
      if (typeof frame?.id === 'string' && frame.id.length > 0) session.navigationResponses?.setMainFrameId(frame.id)
      return frame
    } catch (error: unknown) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      return undefined
    }
  }

  private async readPerformanceNavigation(session: SessionState, signal?: AbortSignal): Promise<BrowserNavigationResponse | undefined> {
    try {
      const evaluated = await session.connection.send<EvaluateResult>('Runtime.evaluate', {
        expression: `(() => {
          const entry = performance.getEntriesByType('navigation')[0]
          if (!entry) return null
          return {
            url: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : String(location.href),
            status: typeof entry.responseStatus === 'number' ? entry.responseStatus : 0
          }
        })()`,
        returnByValue: true,
      }, { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, 3_000) })
      const value = evaluated.result?.value
      if (value === null || typeof value !== 'object') return undefined
      const { url, status } = value as { url?: unknown; status?: unknown }
      if (typeof status !== 'number' || !Number.isFinite(status) || status <= 0) return undefined
      return {
        ...(typeof url === 'string' && url.length > 0 ? { finalUrl: url } : {}),
        status,
        statusKnown: true,
        source: 'performance',
      }
    } catch (error: unknown) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      return undefined
    }
  }

  private async readNavigationResponse(session: SessionState, signal?: AbortSignal, mark?: number): Promise<BrowserNavigationResponse> {
    const frame = await this.readFrameIdentity(session, signal)
    const tracked = session.navigationResponses?.lookupByLoader(frame?.loaderId, mark)
    if (tracked !== undefined) return tracked
    if (mark !== undefined) {
      const after = session.navigationResponses?.lookupAfter(mark, session.url)
      if (after !== undefined) return after
    }
    const performance = await this.readPerformanceNavigation(session, signal)
    if (performance !== undefined) return performance
    return navigationUnknown(session.url)
  }

  async navigationResponse(sessionId: string, signal?: AbortSignal): Promise<BrowserNavigationResponse | undefined> {
    const session = this.require(sessionId)
    return await this.readNavigationResponse(session, signal)
  }

  private async navigateHistory(
    session: SessionState,
    direction: 'back' | 'forward' | 'reload',
    previousUrl: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    if (direction === 'reload') {
      await session.connection.send('Page.reload', {}, options)
      return this.navigation.waitForDocument(session.connection, signal, this.config.navigationTimeoutMs)
    }
    const history = await session.connection.send<NavigationHistoryResult>(
      'Page.getNavigationHistory',
      {},
      options,
    )
    const entries = history.entries ?? []
    const currentIndex = history.currentIndex ?? -1
    const targetIndex = direction === 'back' ? currentIndex - 1 : currentIndex + 1
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= entries.length) {
      throw new BrowserError(
        `cannot go ${direction}: the session is at history entry ${currentIndex + 1} of ${entries.length}`
        + ` (session_id=${session.targetId}); there is nothing ${direction === 'back' ? 'behind' : 'ahead'} it. `
        + 'Take a webpage_snapshot and act on the page instead of retrying.',
        'BROWSER_NAVIGATION_FAILED',
      )
    }
    const entry = entries[targetIndex]
    if (entry === undefined) {
      throw new BrowserError(`cannot go ${direction}: history entry ${targetIndex} is unreadable`, 'BROWSER_NAVIGATION_FAILED')
    }
    await session.connection.send('Page.navigateToHistoryEntry', { entryId: entry.id }, options)
    return this.navigation.waitForNavigation(session.connection, previousUrl, signal, this.config.navigationTimeoutMs)
  }

  async observe(request: BrowserObserveRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserObservation> {
    const session = this.require(request.sessionId)
    if (request.kind === 'snapshot') {
      if (request.view === 'content') {
        return this.observation.contentSnapshot(session, signal, request.section, request.maxChars)
      }
      const controlGeneration = session.controlGeneration
      const shouldClearReobserve = session.needsReobserve && session.holder === 'agent'
      const result = await this.observation.snapshot(
        session, signal, request.maxLines, request.region, request.guardGlobal,
        request.incremental === true, request.full === true, request.geometry === true,
      )
      if ((request.region === undefined || result.scope === 'full') && shouldClearReobserve
        && session.holder === 'agent' && session.controlGeneration === controlGeneration) {
        session.needsReobserve = false
        if (executionBatch !== undefined) session.reobserveBarrierToken = executionBatch
        else delete session.reobserveBarrierToken
      }
      return result
    }
    return this.observation.screenshot(session, request.ref, request.fullPage ?? false, signal, request.marks === true)
  }

  needsReobserve(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.needsReobserve === true
  }

  hasFullObservation(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.refs.hasFullObservation === true
  }

  refRecoveryState(sessionId: string): number | undefined {
    const session = this.sessions.get(sessionId)
    return session?.holder === 'agent' ? session.controlGeneration : undefined
  }

  async revalidate(request: BrowserRevalidateRequest, signal?: AbortSignal): Promise<BrowserRevalidateResult> {
    const session = this.require(request.sessionId)
    this.metrics.noteRefCall(session.targetId)
    if (!session.refs.observed) {
      throw new BrowserError(
        'this session has never been observed; run webpage_snapshot first',
        'BROWSER_SNAPSHOT_REQUIRED',
      )
    }
    const loaderId = await this.navigation.readMainLoaderId(session, signal)
    const restored: { ref: string; role: string; name: string }[] = []
    const failed: BrowserRevalidateFailure[] = []
    const pending: RefTarget[] = []
    for (const ref of request.refs) {
      const outcome = await this.nodes.revalidateOne(session, ref, loaderId, signal)
      if (outcome.ok) {
        restored.push({ ref: outcome.target.ref, role: outcome.target.role, name: outcome.target.name })
        if (outcome.restore) pending.push(outcome.target)
      } else {
        failed.push({ ref, reason: outcome.reason })
      }
    }
    const missingEpochUrl = session.refs.publishedUrl === undefined
    if (missingEpochUrl || pending.length > 0) {
      const meta = missingEpochUrl ? await this.navigation.readPageMeta(session.connection, signal) : undefined
      session.refs.restore(pending, meta?.url)
    }
    return {
      kind: 'revalidate',
      sessionId: session.targetId,
      epoch: session.refs.currentEpoch,
      restored,
      failed,
      ...this.dirtyField(session),
    }
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    this.assertWritable(session, false, false)
    await this.transport.closeTarget(session.targetId)
    this.sessions.delete(sessionId)
    this.stateRegistry.forget(sessionId)
    await this.metrics.flush(sessionId, session.refs.currentEpoch)
    this.metrics.forget(sessionId)
    session.consoleCollector.dispose()
    session.networkCollector.dispose()
    session.navigationResponses?.dispose()
    session.dirty.dispose()
    releaseFrameWatch(session)
    session.connection.close()
  }

  async tabs(request: BrowserTabsRequest, signal?: AbortSignal): Promise<BrowserTabsResult> {
    if (request.kind === 'list') {
      return { action: 'list', tabs: await this.listTabs(signal) }
    }
    if (request.kind === 'activate') {
      const session = this.require(request.sessionId)
      this.assertWritable(session, false, false)
      const activate = this.transport.activateTarget
      if (activate === undefined) {
        throw new BrowserError(
          'this browser provider cannot bring tabs to the foreground; activation needs a provider that controls a real window',
          'BROWSER_NOT_IMPLEMENTED',
        )
      }
      const lease = await this.acquireWindowInput(session.targetId, signal)
      try {
        await activate.call(this.transport, session.targetId, signal, lease?.ticket)
      } finally {
        if (lease !== undefined) await lease.release()
      }
      return { action: 'activate', sessionId: session.targetId, tabs: await this.listTabs(signal) }
    }
    if (this.sessions.has(request.sessionId)) await this.close(request.sessionId)
    return { action: 'close', sessionId: request.sessionId, tabs: await this.listTabs(signal) }
  }

  async mutate(request: BrowserMutationRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserMutationResult> {
    const session = this.require(request.sessionId)
    this.assertWritable(session, true, request.kind !== 'wait', executionBatch)
    this.metrics.noteRefCall(session.targetId)
    const beforeIds = new Set(this.sessions.keys())
    const watchUntil = Date.now() + TAB_OPEN_WATCH_MS
    if (request.kind === 'click' || request.kind === 'press' || request.kind === 'hover' || request.kind === 'drag'
      || request.kind === 'hold' || request.kind === 'touch') {
      session.dirty.expectSelfNavigation()
    }
    const result = await this.dispatchMutation(session, request, signal, executionBatch)
    if (request.kind === 'fill' || request.kind === 'compose' || request.kind === 'scroll') return result
    const openedTabs = await this.collectOpenedTabs(beforeIds, watchUntil, signal)
    return openedTabs.length === 0 ? result : { ...result, openedTabs }
  }

  private async dispatchMutation(
    session: SessionState,
    request: BrowserMutationRequest,
    signal?: AbortSignal,
    executionBatch?: symbol,
  ): Promise<BrowserMutationResult> {
    switch (request.kind) {
      case 'click':
        return this.click(session, request.ref, signal, {
          ...request.button !== undefined ? { button: request.button } : {},
          ...request.clickCount !== undefined ? { clickCount: request.clickCount } : {},
        }, executionBatch)
      case 'hover':
        return performHover(this.pointerEnv(executionBatch), session, request.ref, signal)
      case 'drag':
        return performDrag(this.pointerEnv(executionBatch), session, {
          ref: request.ref,
          ...request.toRef !== undefined ? { toRef: request.toRef } : {},
          ...request.deltaX !== undefined ? { deltaX: request.deltaX } : {},
          ...request.deltaY !== undefined ? { deltaY: request.deltaY } : {},
          ...request.fromX !== undefined ? { fromX: request.fromX } : {},
          ...request.fromY !== undefined ? { fromY: request.fromY } : {},
          ...request.toX !== undefined ? { toX: request.toX } : {},
          ...request.toY !== undefined ? { toY: request.toY } : {},
        }, signal)
      case 'hold':
        return performHold(this.pointerEnv(executionBatch), session, request.ref, {
          ...request.durationMs !== undefined ? { durationMs: request.durationMs } : {},
        }, signal)
      case 'touch':
        return performTouch(this.pointerEnv(executionBatch), session, {
          action: request.action,
          ref: request.ref,
          ...request.toRef !== undefined ? { toRef: request.toRef } : {},
          ...request.deltaX !== undefined ? { deltaX: request.deltaX } : {},
          ...request.deltaY !== undefined ? { deltaY: request.deltaY } : {},
          ...request.fromX !== undefined ? { fromX: request.fromX } : {},
          ...request.fromY !== undefined ? { fromY: request.fromY } : {},
          ...request.toX !== undefined ? { toX: request.toX } : {},
          ...request.toY !== undefined ? { toY: request.toY } : {},
          ...request.durationMs !== undefined ? { durationMs: request.durationMs } : {},
        }, signal)
      case 'fill':
        return performFill(this.inputEnv(executionBatch), session, request.ref, request.value, signal)
      case 'compose':
        return performCompose(this.inputEnv(executionBatch), session, request.ref, request.value, {
          ...request.steps !== undefined ? { steps: request.steps } : {},
          ...request.cancel === true ? { cancel: true } : {},
        }, signal)
      case 'press':
        return performPress(this.inputEnv(executionBatch), session, request.ref, request.key, request.modifiers, signal)
      case 'scroll':
        return performScroll(this.inputEnv(executionBatch), session, request.ref, request.deltaX, request.deltaY, signal)
      case 'wait':
        return this.waiting.wait(session, request, signal)
    }
  }

  private async collectOpenedTabs(
    beforeIds: ReadonlySet<string>,
    watchUntil: number,
    signal?: AbortSignal,
  ): Promise<readonly BrowserTabInfo[]> {
    const withActive = async (opened: readonly BrowserTabInfo[]): Promise<readonly BrowserTabInfo[]> => {
      if (opened.length === 0) return opened
      const activeId = this.transport.activeTargetId === undefined
        ? undefined
        : await this.transport.activeTargetId().catch(() => undefined)
      return opened.map((tab) =>
        activeId !== undefined && activeId === tab.sessionId ? { ...tab, active: true } : tab,
      )
    }
    let opened: readonly BrowserTabInfo[] = []
    await pollUntil(
      async () => {
        opened = [...this.sessions.values()].filter((session) => !beforeIds.has(session.targetId))
          .map((session) => ({ sessionId: session.targetId, url: session.url, title: session.title }))
        return opened.length > 0
      },
      { timeoutMs: Math.max(0, watchUntil - Date.now()), intervalMs: TAB_OPEN_WATCH_POLL_MS, signal },
    )
    return await withActive(opened)
  }

  async console(request: BrowserConsoleRequest, signal?: AbortSignal): Promise<BrowserConsoleResult> {
    const session = this.require(request.sessionId)
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    await session.consoleCollector.refresh(options)
    const limit = normalizeLimit(request.limit)
    const result = session.consoleCollector.read({
      limit,
      level: request.level,
      text: request.text,
      allDocuments: request.allDocuments === true,
      redactionFingerprint: request.redactionFingerprint === true,
    })
    return {
      kind: 'console',
      sessionId: session.targetId,
      entries: result.entries,
      buffered: result.buffered,
      truncated: result.truncated,
      replayTruncated: session.consoleCollector.truncatedReplay,
      document: result.document,
      earlierDocuments: result.earlierDocuments,
      truncatedByBudget: result.truncatedByBudget,
    }
  }

  async network(request: BrowserNetworkRequest, signal?: AbortSignal): Promise<BrowserNetworkResult> {
    const session = this.require(request.sessionId)
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    await session.networkCollector.refresh(options)
    if (request.kind === 'mark' || request.kind === 'wait') return this.networkWindow(session, request, signal)
    if (request.kind === 'body') {
      const body = await session.networkCollector.body(
        request.requestId,
        options,
        request.scriptBody,
        request.redactionFingerprint === true,
      )
      return {
        kind: 'network',
        sessionId: session.targetId,
        action: 'body',
        requests: [],
        requestId: request.requestId,
        body: body.body,
        base64Encoded: body.base64Encoded,
        truncated: body.truncated,
        ...body.method !== undefined ? { requestMethod: body.method } : {},
        ...body.url !== undefined ? { requestUrl: body.url } : {},
        ...body.status !== undefined ? { httpStatus: body.status } : {},
        ...body.requestHeaders !== undefined ? { requestHeaders: body.requestHeaders } : {},
        ...body.responseHeaders !== undefined ? { responseHeaders: body.responseHeaders } : {},
        ...body.postData !== undefined ? { requestPostData: body.postData } : {},
        ...body.postDataTruncated !== undefined ? { requestPostDataTruncated: body.postDataTruncated } : {},
      }
    }
    if (request.scriptWindow) {
      const collector = session.networkCollector
      const { document } = collector.mark()
      return { kind: 'network', sessionId: session.targetId, action: 'list',
        requests: collector.entries().filter(entry => entry.document === document).reverse() }
    }
    const listed = session.networkCollector.list(
      normalizeLimit(request.limit),
      request.url,
      request.allDocuments === true,
      request.redactionFingerprint === true,
    )
    return {
      kind: 'network',
      sessionId: session.targetId,
      action: 'list',
      requests: listed.requests,
      document: listed.document,
      earlierDocuments: listed.earlierDocuments,
      truncated: listed.truncated,
      truncatedByBudget: listed.truncatedByBudget,
    }
  }

  /** 被动因果取证：只读已有 console/network 收集器，不新开 CDP 订阅，正常返回空数组。 */
  async causalEvidence(
    request: { readonly sessionId: string; readonly since: number; readonly limit?: number },
    signal?: AbortSignal,
  ): Promise<readonly import('../browser/types.ts').BrowserCausalEvidence[]> {
    const session = this.require(request.sessionId)
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    await session.consoleCollector.refresh(options)
    const consoleErrors = session.consoleCollector.read({ limit: 200, level: 'error' }).entries
    await session.networkCollector.refresh(options)
    return buildCausalEvidence(consoleErrors, session.networkCollector.entries(), request.since, request.limit)
  }

  async readWaitTextBaseline(
    sessionId: string,
    text: string,
    signal?: AbortSignal,
    options?: { readonly ref?: string; readonly frameId?: string },
  ): Promise<BrowserTextBaseline | undefined> {
    const session = this.require(sessionId)
    return this.waiting.readBaseline(session, text, signal, options)
  }

  private async networkWindow(
    session: SessionState,
    request: Extract<BrowserNetworkRequest, { kind: 'mark' | 'wait' }>,
    signal?: AbortSignal,
  ): Promise<BrowserNetworkResult> {
    if (request.kind === 'mark') {
      const mark = session.networkCollector.mark()
      return {
        kind: 'network',
        sessionId: session.targetId,
        action: 'mark',
        requests: [],
        document: mark.document,
        actionRef: formatActionRef(session.targetId, mark.document, mark.seq),
      }
    }
    const parsed = request.actionRef === undefined ? undefined : parseActionRef(request.actionRef)
    if (request.actionRef !== undefined && (parsed === undefined || parsed.sessionId !== session.targetId)) {
      throw new BrowserError(
        'webpage_debug action_ref must be a mark from this session',
        'BROWSER_INVALID_PARAMS',
        { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
      )
    }
    const timeoutMs = request.timeoutMs ?? 5000
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_WAIT_TIME_MS) {
      throw new BrowserError(
        `webpage_debug timeout_ms must be between 1 and ${String(MAX_WAIT_TIME_MS)}`,
        'BROWSER_INVALID_PARAMS',
        { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
      )
    }
    const marked = parsed ?? session.networkCollector.mark()
    const deadline = Date.now() + timeoutMs
    const read = (): ReturnType<typeof explainNetworkMatch> => explainNetworkMatch(session.networkCollector.entries(), {
      afterSeq: marked.seq,
      document: marked.document,
      evictedThrough: session.networkCollector.evictedThroughSeq,
      ...request.url !== undefined ? { url: request.url } : {},
      ...request.method !== undefined ? { method: request.method } : {},
    })
    let evidence = read()
    while (evidence.status === 'none' && Date.now() < deadline) {
      await delay(Math.min(50, Math.max(1, deadline - Date.now())), signal)
      evidence = read()
    }
    if (evidence.status === 'none') {
      evidence = { status: 'timeout', note: 'no matching request started after the mark before the deadline' }
    }
    return {
      kind: 'network',
      sessionId: session.targetId,
      action: 'wait',
      requests: [],
      document: marked.document,
      actionRef: formatActionRef(session.targetId, marked.document, marked.seq),
      evidenceStatus: evidence.status,
      ...evidence.requestId !== undefined ? { requestId: evidence.requestId } : {},
      ...evidence.httpStatus !== undefined ? { httpStatus: evidence.httpStatus } : {},
      note: evidence.note,
    }
  }

  async scriptDownload(sessionId: string, signal: AbortSignal) {
    const session = this.require(sessionId)
    this.assertWritable(session, false, false)
    return captureDownload(this.transport, session.connection, this.id === 'electron', signal)
  }

  private readonly adoptingPopups = new Set<string>()

  async scriptPopups(parent: string, before: ReadonlySet<string> | undefined, signal: AbortSignal, check: () => void) {
    if (this.id !== CDP_PROVIDER_ID) return []
    const {targetInfos} = await this.require(parent).connection.send<{
      targetInfos: {targetId:string; type:string; openerId?:string}[]
    }>('Target.getTargets', {}, {signal,timeoutMs:this.config.commandTimeoutMs})
    if (!before) return targetInfos.map(t=>t.targetId)
    const fresh = targetInfos.filter(t=>t.type === 'page' && t.openerId === parent && !before.has(t.targetId))
    if (!fresh.length) return []
    for (const target of await this.transport.list(signal)) {
      if (!fresh.some(t=>t.targetId === target.id) || this.sessions.has(target.id)
        || this.adoptingPopups.has(target.id) || !target.url || target.url === 'about:blank') continue
      check()
      validateTargetUrl(target.url)
      this.adoptingPopups.add(target.id)
      try {
        await this.adoptSession(target, parent, signal, check)
      } finally { this.adoptingPopups.delete(target.id) }
      break
    }
    return []
  }

  watchScript(sessionId: string) {
    const session = this.require(sessionId)
    const generation = session.controlGeneration
    let blocked = ''
    const dispose = session.connection.on('Network.requestWillBeSent', event => {
      const payload = event as {
        request?: { method?: string; url?: string }
        documentURL?: string
        initiator?: { url?: string; stack?: { callFrames?: { url?: string }[] } }
      }
      const request = payload?.request
      if (!request?.url || !/^(POST|PUT|PATCH|DELETE)$/i.test(request.method ?? '')) return
      if (!isAgentScriptRequest(payload)) return
      const baseUrl = /^https?:/i.test(session.url)
        ? session.url
        : (typeof payload.documentURL === 'string' && /^https?:/i.test(payload.documentURL) ? payload.documentURL : session.url)
      if (!isAllowedScriptWriteOrigin(request.url, baseUrl)) {
        try { blocked = new URL(request.url).origin } catch { blocked = 'unknown' }
      }
    })
    return {
      check: () => {
        if (session.holder === 'human' || session.controlGeneration !== generation)
          throw new BrowserError('Control changed during script', 'BROWSER_HUMAN_HOLDING')
        if (blocked) throw new BrowserError('cross_origin_write_detected: ' + blocked, 'BROWSER_EXECUTE_POLICY_BLOCKED')
        return { url: session.url, epoch: session.refs.currentEpoch }
      },
      dispose,
    }
  }

  async execute(request: BrowserExecuteRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserExecuteResult> {
    return this.execution.execute(this.require(request.sessionId), request, signal, executionBatch)
  }

  async fetchL0(request: BrowserFetchRequest, signal?: AbortSignal): Promise<readonly BrowserFetchResource[]> {
    const maxBytes = clampFetchMaxBytes(request.maxBytes)
    const timeoutMs = clampFetchTimeoutMs(request.timeoutMs)
    if (this.transport.fetchResources !== undefined) {
      const egress = request.egress ?? this.sessions.get(request.sessionId)?.egress
      return await this.transport.fetchResources({
        urls: request.urls,
        ...(request.headers !== undefined ? { headers: request.headers } : {}),
        maxBytes,
        timeoutMs,
        ...(request.method !== undefined ? { method: request.method } : {}),
        ...(request.cache !== undefined ? { cache: request.cache } : {}),
        ...(egress !== undefined ? { egress } : {}),
      }, signal)
    }
    if (request.egress !== undefined) {
      return request.urls.map(url => ({ url, ok: false, error: '当前浏览器后端不支持按请求切换 egress 代理（仅 Electron 内置浏览器支持）', errorCode: 'L0_UNAVAILABLE' }))
    }
    const session = this.sessions.get(request.sessionId)
    if (session === undefined) {
      return request.urls.map(url => ({ url, ok: false, error: 'No browser session is available for L0 fetch', errorCode: 'L0_UNAVAILABLE' }))
    }
    if (request.method !== undefined && request.method !== 'GET') return request.urls.map(url => ({ url, ok: false, error: `CDP L0 does not support method ${request.method}`, errorCode: 'L0_UNAVAILABLE' }))
    if (request.headers !== undefined && Object.keys(request.headers).length > 0) return request.urls.map(url => ({ url, ok: false, error: 'CDP L0 does not support custom request headers', errorCode: 'L0_UNAVAILABLE' }))
    try {
      const tree = await session.connection.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, { signal })
      const frameId = tree.frameTree?.frame?.id
      if (frameId === undefined) throw new Error('No main frame is available')
      return await Promise.all(request.urls.map(async url => {
        let handle: string | undefined
        try {
          const loaded = await session.connection.send<{ resource?: { success?: boolean; netError?: number; httpStatusCode?: number; stream?: string; headers?: Record<string,string> } }>(
            'Network.loadNetworkResource', { frameId, url, options: { disableCache: request.cache === 'no-store' || request.cache === 'reload', includeCredentials: true } }, { signal, timeoutMs })
          const resource = loaded.resource
          const status = typeof resource?.httpStatusCode === 'number' && resource.httpStatusCode >= 100 && resource.httpStatusCode < 600 ? resource.httpStatusCode : undefined
          const headers: Record<string, string> = {}
          for (const name of ['content-type', 'content-length', 'location', 'last-modified', 'etag', 'cache-control', 'vary', 'content-language']) {
            const value = Object.entries(resource?.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1]
            if (value !== undefined) headers[name] = value
          }
          const contentType = headers['content-type'] ?? ''
          // Chrome 在 HTTP 错误时可能只给状态和响应头，不提供可读流。
          if (resource?.stream === undefined) {
            if (status !== undefined && status >= 300) return { url, ok: false, status, headers, contentType }
            return { url, ok: false, ...(status === undefined ? { status_unknown: true } : { status }),
              error: `Network resource load failed (${resource?.netError ?? 'unknown'})`, errorCode: 'NETWORK_ERROR' }
          }
          handle = resource.stream
          let bytes = 0
          let retainedBytes = 0
          const kept: Buffer[] = []
          let eof = false
          while (!eof) {
            const chunk = await session.connection.send<{ data?: string; base64Encoded?: boolean; eof?: boolean }>('IO.read', { handle, size: 64 * 1024 }, { signal, timeoutMs })
            eof = chunk.eof === true
            const part = chunk.base64Encoded ? Buffer.from(chunk.data ?? '', 'base64') : Buffer.from(chunk.data ?? '', 'utf8')
            bytes += part.length
            if (retainedBytes < maxBytes) {
              const keptPart = part.subarray(0, maxBytes - retainedBytes)
              kept.push(keptPart)
              retainedBytes += keptPart.length
            }
            if (bytes > maxBytes) break
          }
          const body = Buffer.concat(kept)
          const textual = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|xhtml\+xml)|image\/svg)/i.test(contentType)
          return {
            url,
            ...(status !== undefined ? { status } : { status_unknown: true }),
            ok: status !== undefined ? status >= 200 && status < 300 : resource.success === true,
            contentType,
            ...(textual ? { text: body.toString('utf8') } : { base64: body.toString('base64') }),
            bytes, truncated: bytes > maxBytes, headers,
          }
        } catch (error) { return { url, ok: false, error: error instanceof Error ? error.message : String(error), errorCode: 'NETWORK_ERROR' }
        } finally { if (handle !== undefined) await session.connection.send('IO.close', { handle }, { timeoutMs: 1_000 }).catch(() => undefined) }
      }))
    } catch (error) { return request.urls.map(url => ({ url, ok: false, error: error instanceof Error ? error.message : String(error), errorCode: 'L0_FETCH_FAILED' })) }
  }

  async dispose(): Promise<void> {
    const sessions = [...this.sessions.values()]
    await Promise.all(sessions.map(session =>
      this.metrics.flush(session.targetId, session.refs.currentEpoch)))
    for (const session of sessions) this.metrics.forget(session.targetId)
    this.sessions.clear()
    const results = await Promise.allSettled(sessions.map(async (session) => {
      session.consoleCollector.dispose()
      session.networkCollector.dispose()
      session.navigationResponses?.dispose()
      session.dirty.dispose()
      session.connection.close()
      await this.transport.closeTarget(session.targetId)
    }))
    const failures = results.filter(result => result.status === 'rejected')
    if (failures.length > 0) {
      throw new BrowserError(
        `${failures.length} browser session(s) failed to close cleanly`,
        'BROWSER_DISPOSE_FAILED',
        { cause: (failures[0] as PromiseRejectedResult).reason },
      )
    }
  }

  get sessionCount(): number {
    return this.sessions.size
  }

  protected setTakeover(sessionId: string, active: boolean): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    session.takeover = active
    this.stateRegistry.markTakeover(sessionId, active, 'devtools')
    if (active) session.dirty.noteTakeoverWindow()
  }

  protected setHolder(sessionId: string, holder: BrowserHolder): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    if (session.holder !== holder) {
      session.controlGeneration += 1
      session.holder = holder
      delete session.reobserveBarrierToken
      if (holder === 'human') {
        session.refs.invalidate()
        this.stateRegistry.markTakeover(sessionId, true, 'human')
        session.dirty.noteTakeoverWindow()
      } else {
        session.refs.invalidate()
        session.needsReobserve = true
        this.stateRegistry.markTakeover(sessionId, false, 'human')
      }
    }
    for (const listener of [...this.controlListeners]) listener(sessionId, holder)
  }

  private assertWritable(
    session: SessionState,
    beforeInput = false,
    requireObservation = true,
    executionBatch?: symbol,
  ): void {
    if (session.holder !== 'human') {
      if (requireObservation && session.needsReobserve) {
        throw new BrowserError('handback requires a fresh full observation before writing',
          'BROWSER_SNAPSHOT_REQUIRED', beforeInput ? { dispatchState: 'not_dispatched' } : undefined)
      }
      if (requireObservation && session.reobserveBarrierToken !== undefined) {
        if (executionBatch !== undefined && executionBatch === session.reobserveBarrierToken) {
          throw new BrowserError(
            'post-handback full snapshot was captured in the current tool batch but has not been reviewed yet; '
            + 'writing in the same batch is blocked until that snapshot is reviewed in a following call.',
            'BROWSER_OBSERVATION_UNREVIEWED',
            { dispatchState: 'not_dispatched' },
          )
        }
        delete session.reobserveBarrierToken
      }
      return
    }
    throw new BrowserError(
      `session "${session.targetId}" is under human control right now: a person pressed the `
      + '"take over" button on the dsh tab bar and is operating this page themselves. '
      + 'This is NOT retryable — resending the same command changes nothing while the page is theirs. '
      + 'Wait for them to press "hand back", then take a fresh webpage_snapshot before acting again: '
      + 'the takeover invalidated the ref epoch, so no ref you held before it is valid again.',
      'BROWSER_HUMAN_HOLDING',
    )
  }

  private async acquireWindowInput(
    tabId: string,
    signal?: AbortSignal,
  ): Promise<WindowInputLease | undefined> {
    const capability = this.transport.windowInput
    if (capability === undefined) return undefined
    signal?.throwIfAborted()
    const requestId = `wi-${tabId || 'window'}-${String(++this.inputRequestSeq)}`
    const onForegroundWait = signal && scriptInput.get(signal)
    const acquire = capability.acquire({
      ...(onForegroundWait ? { onForegroundWait } : {}),
      tabId,
      requestId,
      budgetMs: this.config.inputQueueBudgetMs,
    })
    void acquire.then(async ticket => {
      if (signal?.aborted && ticket !== undefined) await capability.cancel(ticket.ticketId)
    }).catch(() => undefined)
    const settle = async (ticket: CdpWindowTicket | undefined): Promise<WindowInputLease> => {
      signal?.throwIfAborted()
      if (ticket === undefined) {
        throw new BrowserError(
          `the shared browser window did not grant the input lease within ${String(this.config.inputQueueBudgetMs)}ms `
          + `(another action's input critical section is still running, or the window is blocked). `
          + 'The action was still waiting for window input rights and was NOT dispatched; '
          + 'the queued request has been removed from the window queue. '
          + 'Input critical sections are bounded — retry once.',
          'BROWSER_WINDOW_INPUT_TIMEOUT',
        )
      }
      return { ticket, release: () => capability.release(ticket.ticketId) }
    }
    if (signal === undefined) return settle(await acquire)
    let abortCancel: (() => void) | undefined
    const cancelled = new Promise<never>((_resolve, reject) => {
      abortCancel = () => {
        void capability.cancel(requestId).then(() => reject(signal.reason), reject)
      }
      signal.addEventListener('abort', abortCancel, { once: true })
    })
    try {
      return settle(await Promise.race([acquire, cancelled]))
    } finally {
      if (abortCancel !== undefined) signal.removeEventListener('abort', abortCancel)
    }
  }

  private assertInputNotRevoked(lease: WindowInputLease | undefined): void {
    if (lease === undefined) return
    const fact = this.revokedInputs.get(lease.ticket.tabId)?.get(lease.ticket.ticketId)
    if (fact === undefined) return
    const message = fact.dispatched
      ? 'the window input lease was revoked after input may already have been dispatched '
        + `(stage "${fact.stage}", reason "${fact.reason}") — the effect on the page is unknown. `
        + 'Do NOT replay the action blindly: a second click/fill/press could double the effect. '
        + 'Take a fresh webpage_snapshot first and decide from what the page actually shows.'
      : 'the window input lease was revoked before dispatch '
        + `(a human took over, the window was torn down, or the control generation changed; `
        + `stage "${fact.stage}", reason "${fact.reason}"). No input was dispatched on your behalf. `
        + 'Do NOT replay the action blindly — take a fresh webpage_snapshot first.'
    throw new BrowserError(
      message,
      'BROWSER_WINDOW_INPUT_REVOKED',
      fact.dispatched ? undefined : { dispatchState: 'not_dispatched' },
    )
  }

  private refreshProbe(): Promise<boolean> {
    if (this.probing !== undefined) return this.probing
    const attempt = this.transport.version(AbortSignal.timeout(this.config.requestTimeoutMs))
      .then(() => true)
      .catch(() => false)
      .then((ok) => {
        this.probe = { at: Date.now(), ok }
        this.probing = undefined
        return ok
      })
    this.probing = attempt
    return attempt
  }

  private require(sessionId: string): SessionState {
    const session = this.sessions.get(sessionId)
    if (session === undefined) {
      throw new BrowserError(
        `unknown browser session "${sessionId}"; open one with webpage_navigate and reuse the session id it returns`,
        'BROWSER_TARGET_NOT_FOUND',
      )
    }
    return session
  }

  private toSession(session: SessionState): BrowserSession {
    const dialog = session.dialog.current
    return {
      id: session.targetId,
      url: session.url,
      title: session.title,
      epoch: session.refs.currentEpoch,
      ...session.egress === undefined ? {} : { egress: session.egress },
      ...dialog === undefined ? {} : { dialogGeneration: dialog.generation, dialogType: dialog.type },
      ...session.navigation === undefined ? {} : { navigation: session.navigation },
    }
  }

  private dirtyField(session: SessionState): { pageChanged?: BrowserPageChanged } {
    const changed = session.dirty.report()
    return changed === undefined ? {} : { pageChanged: changed }
  }

  private inputEnv(executionBatch?: symbol): InputActionEnv {
    return {
      commandTimeoutMs: this.config.commandTimeoutMs,
      transport: this.transport,
      nodes: this.nodes,
      navigation: this.navigation,
      executionBatch,
      acquireWindowInput: (tabId, signal) => this.acquireWindowInput(tabId, signal),
      assertWritable: (session, allowHuman, requireReady, batch) => { this.assertWritable(session, allowHuman, requireReady, batch) },
      assertInputNotRevoked: (lease) => { this.assertInputNotRevoked(lease) },
      assertInteractive: (target, action) => { this.assertInteractive(target, action) },
    }
  }

  private pointerEnv(executionBatch?: symbol): PointerEnv {
    const input = this.inputEnv(executionBatch)
    return {
      commandTimeoutMs: this.config.commandTimeoutMs,
      assertInteractive: (target, action) => { this.assertInteractive(target, action) },
      assertWritable: (session) => { this.assertWritable(session, false, true, executionBatch) },
      assertInputNotRevoked: (lease) => { this.assertInputNotRevoked(lease) },
      acquireWindowInput: (tabId, signal) => this.acquireWindowInput(tabId, signal),
      ensureInputDispatchable: (session, signal, allowActivation, ticket) => ensureInputDispatchable(input, session, signal, allowActivation, ticket),
      waitForInputFrames: (session, signal) => waitForInputFrames(input, session, signal),
      occludedMessage: (hit) => this.occludedMessage(hit),
      nodes: this.nodes,
      settle: (session, action, beforeUrl, awaitNavigation, signal) => this.navigation.settleMutation(session, action, beforeUrl, awaitNavigation, signal),
      describeTarget: (result, target, hit) => this.describeClick(result, target, hit),
    }
  }

  private async click(
    session: SessionState,
    ref: string,
    signal?: AbortSignal,
    gesture: { readonly button?: 'left' | 'right'; readonly clickCount?: 1 | 2 } = {},
    executionBatch?: symbol,
  ): Promise<BrowserMutationResult> {
    return performClick(this.pointerEnv(executionBatch), session, ref, gesture, signal)
  }

  private occludedMessage(hit: HitTestOutcome): string {
    const node = hit.node
    const who = node === undefined || node === null
      ? 'another element'
      : [
        node.role.length > 0 ? `role=${node.role}` : '',
        node.name.length > 0 ? `name="${node.name}"` : '',
        node.hint.length > 0 ? `hint=${node.hint}` : '',
      ].filter(part => part.length > 0).join(' ') || 'another element'
    const href = typeof hit.href === 'string' && /^https?:\/\//i.test(hit.href) && hit.href.length <= 500
      ? hit.href
      : undefined
    const linkHint = href === undefined
      ? ''
      : ` Target link: ${href} — if you only need its destination, navigate there directly with webpage_navigate(url="${href}", session_id=...) instead of clicking.`
    return `the click was NOT dispatched: the target's centre is covered by ${who}. The mouse event would `
      + 'have gone to that element instead of your target, and dispatching it anyway would change the '
      + 'page without clicking what you asked for. Close the overlay or act on the element on top first '
      + '(it is usually not in the ref table, so take a webpage_snapshot to find it), then re-snapshot '
      + 'and click the target again. No mouse click was dispatched by this call (a scrollIntoView before '
      + 'the occlusion check may have scrolled the page — that is the only possible side effect).'
      + linkHint
  }

  private assertInteractive(target: RefTarget, action: string): void {
    if (target.anchor !== true) return
    throw new BrowserError(
      `${action} needs an actionable element; ref=${target.ref} (${target.role} "${target.name}") is a `
        + 'read-only text anchor for locating content. Use it with webpage_snapshot(region_ref=...), '
        + 'webpage_snapshot(inspect_ref=...) or a screenshot; to interact, take a webpage_snapshot and use a '
        + 'link/button/textbox ref instead. Nothing was dispatched.',
      'BROWSER_READ_ONLY_ANCHOR',
    )
  }

  private describeClick(
    result: BrowserMutationResult,
    target: RefTarget,
    hit: HitTestOutcome | undefined,
  ): BrowserMutationResult {
    const href = hit?.href
    const usable = typeof href === 'string' && /^https?:/i.test(href) ? href : undefined
    const identity: BrowserMutationTarget = {
      role: target.role,
      name: target.name,
      ...usable !== undefined ? { href: usable } : {},
    }
    return {
      ...result,
      target: identity,
    }
  }

  private async listTabs(signal?: AbortSignal): Promise<readonly BrowserTabInfo[]> {
    const [activeId, targets] = await Promise.all([
      this.transport.activeTargetId === undefined
        ? Promise.resolve(undefined)
        : this.transport.activeTargetId().catch(() => undefined),
      this.transport.list(signal).catch(() => undefined),
    ])
    const targetById = targets === undefined
      ? undefined
      : new Map(targets.map(target => [target.id, target]))
    return [...this.sessions.values()].map((session) => {
      const live = targetById?.get(session.targetId)
      // 仅使用传输层或导航事件返回的实时非空值覆写展示字段，避免把已观察页面误回退为 about:blank 或空标题，也不污染 session.url 基线。
      const eventUrl = session.dirty.currentUrl
      const isUsableUrl = (value: string): boolean => value.length > 0 && (value !== 'about:blank' || session.url.length === 0)
      let candidateUrl = session.url
      if (live !== undefined && isUsableUrl(live.url)) candidateUrl = live.url
      else if (isUsableUrl(eventUrl)) candidateUrl = eventUrl
      const liveTitle = live !== undefined && live.title.length > 0
        ? live.title
        : session.title
      return {
        sessionId: session.targetId,
        url: candidateUrl,
        title: liveTitle,
        ...(activeId !== undefined && activeId === session.targetId ? { active: true } : {}),
        ...(session.holder === 'human' ? { holder: 'human' as const } : {}),
        ...(session.needsReobserve ? { needsReobserve: true } : {}),
      }
    })
  }

  async locate(request: BrowserLocateRequest, signal?: AbortSignal): Promise<BrowserLocateResult> {
    const session = this.require(request.sessionId)
    if (request.scroll !== true) return this.nodes.locate(session, request, signal)
    const lease = await this.acquireWindowInput(session.targetId, signal)
    try {
      if (lease !== undefined) session.connection.setWindowTicket(lease.ticket)
      await ensureInputDispatchable(this.inputEnv(), session, signal, true, lease?.ticket)
      return await this.nodes.locate(session, request, signal)
    } finally {
      if (lease !== undefined) {
        session.connection.setWindowTicket(undefined)
        await lease.release()
      }
    }
  }

  async dialog(request: BrowserDialogRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserDialogResult> {
    const session = this.require(request.sessionId)
    if (request.action !== 'status') this.assertWritable(session, true, true, executionBatch)
    return handlePageDialog(session, request, signal)
  }

  async upload(request: BrowserUploadRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserUploadResult> {
    const session = this.require(request.sessionId)
    this.assertWritable(session, true, true, executionBatch)
    return setPageFiles({
      onChooser: listener => session.connection.on('Page.fileChooserOpened', listener),
      checkWritable: () => { this.assertWritable(session, true, true, executionBatch) },
      send: (method, params, options) => session.connection.send(method, params, {
        signal: options?.signal, timeoutMs: this.config.commandTimeoutMs,
      }),
      resolveObjectId: (ref, active) => this.nodes.resolveObjectId(session, ref, active),
      releaseObject: (objectId, active) => { this.nodes.releaseObject(session, objectId, active) },
      mark: () => session.networkCollector.mark(),
      entries: () => session.networkCollector.entries(),
      evictedThrough: () => session.networkCollector.evictedThroughSeq,
      stat: (file) => {
        try { return { isFile: statSync(file).isFile() } } catch { return undefined }
      },
    }, request, signal)
  }

  async download(request: BrowserDownloadRequest, signal?: AbortSignal): Promise<BrowserDownloadResult> {
    const session = this.require(request.sessionId)
    if (request.kind !== 'status' && request.kind !== 'reveal') this.assertWritable(session, true, false)
    return sendDownload({
      send: (method, params, options) => session.connection.send(method, params, {
        signal: options?.signal, timeoutMs: this.config.commandTimeoutMs,
      }),
    }, request, signal)
  }

}
