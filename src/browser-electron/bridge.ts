import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noteLoaded } from '../debug.ts'
import { connectLoopback, loopbackCandidates } from '../loopback.ts'
import { BrowserError } from '../browser/types.ts'
import type { BrowserFetchResource } from '../browser/types.ts'
import type { FetchResourcesRequest } from '../browser/fetch-types.ts'

interface ChildEnvironmentCompleter {
  (env: NodeJS.ProcessEnv, options?: { platform?: NodeJS.Platform }): NodeJS.ProcessEnv
}
const { completeChildEnvironment } = createRequire(import.meta.url)('./child-environment.cjs') as {
  completeChildEnvironment: ChildEnvironmentCompleter
}

export const APP_HOST_ENV = 'DSH_BROWSER_ELECTRON_HOST'

export interface BridgeTab {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly active: boolean
  readonly egress?: string
}

export interface BridgeOptions {
  readonly electronPath: string
  readonly hostScript: string
  readonly appMode?: boolean
  readonly windowSize?: { readonly width: number; readonly height: number }
  readonly commandTimeoutMs?: number
  readonly handshakeTimeoutMs?: number
  readonly keepAlive?: boolean
}

export class BridgeError extends Error {
  readonly code: string
  readonly timeoutMs: number | undefined
  readonly method: string | undefined

  constructor(message: string, code: string, options: { timeoutMs?: number; method?: string } = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.timeoutMs = options.timeoutMs
    this.method = options.method
  }
}

export const DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS = 30_000

export const DEFAULT_BRIDGE_HANDSHAKE_TIMEOUT_MS = 20_000

const LEGACY_ANNOUNCED_HOST = '127.0.0.1'

// 必须与主应用分离 userData，否则会撞 profile 锁或污染主应用本地状态。
function hostUserDataDir(): string {
  return process.env.DSH_BROWSER_USER_DATA_DIR?.trim() || join(tmpdir(), 'dsh-browser-electron-host')
}

export function resolveHostLaunch(options: BridgeOptions): {
  args: string[]
  environment: NodeJS.ProcessEnv
} {
  const environment: NodeJS.ProcessEnv = { ...process.env }
  // 宿主必须是真正的 Electron 进程：带 ELECTRON_RUN_AS_NODE 会退化为纯 Node，app 不存在。
  delete environment['ELECTRON_RUN_AS_NODE']
  // 补齐被 run_code 白名单裁剪掉的 Windows 系统变量，避免子进程把 %SystemDrive%\ProgramData 当相对路径落到 cwd。
  completeChildEnvironment(environment)
  const userDataDir = hostUserDataDir()
  const userDataSource = process.env.DSH_BROWSER_USER_DATA_DIR?.trim() ? 'DSH_BROWSER_USER_DATA_DIR 环境变量' : '系统临时目录兼容回退'
  noteLoaded('browser-electron', `浏览器数据目录=${userDataDir} 来源=${userDataSource} 共享范围=本实例全部网页标签与对话`)

  if (options.appMode === true) {
    environment[APP_HOST_ENV] = options.hostScript
    return { args: [`--user-data-dir=${userDataDir}`], environment }
  }
  return { args: [`--user-data-dir=${userDataDir}`, options.hostScript], environment }
}

interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export interface BridgeTabBar {
  readonly tabs: number
  readonly rendered: number
  readonly active: string | undefined
}

export interface BridgeDevTools {
  readonly action: 'opened' | 'closed'
  readonly isOpen: boolean
  readonly tabId: string | undefined
}

export type EventListener = (method: string, params: unknown) => void

export type TakeoverListener = (tabId: string, active: boolean) => void

export type ControlHolder = 'agent' | 'human'

export type ControlListener = (tabId: string, holder: ControlHolder) => void

export interface GatewayElicitationPrompt {
  readonly id: string
  readonly tabId?: string
  readonly kind: 'human_takeover' | 'tool_approval'
  readonly message: string
  readonly label?: string
}

export interface GatewayElicitationAction {
  readonly id: string
  readonly action: string
}

export interface GatewayChallengeState {
  readonly tabId: string
  readonly blocking: boolean
  readonly kinds?: readonly string[]
  readonly hint?: string
}

export interface InputTicket {
  readonly ticketId: string
  readonly requestId: string
  readonly tabId: string
  readonly epoch: number
  readonly controlEpoch: number
  readonly selectEpoch: number
  readonly acquiredAt: number
}

export interface InputRevoked {
  readonly ticketId: string
  readonly tabId: string
  readonly stage: string
  readonly dispatched: boolean
  readonly reason: string
}

export type BlockedEvidence = 'settled' | 'endpoint-destroyed'

export interface BridgeControl {
  readonly tabId: string
  readonly holder: ControlHolder
}

export type TabOpenedListener = (
  tabId: string,
  url: string,
  title: string,
  openerTabId?: string,
  holder?: ControlHolder,
) => void

export type TabCreatedListener = (tabId: string, openerTabId: string) => boolean

export interface TabHostChannel {
  readonly isClosed: boolean
  open: (url: string, options?: { readonly keepAlive?: boolean; readonly foreground?: boolean; readonly ticket?: InputTicket }) => Promise<BridgeTab>
  showWindow: () => Promise<void>
  diagnose: () => Promise<Record<string, unknown>>
  reattach: () => Promise<number>
  pick: () => Promise<Record<string, unknown>>
  list: () => Promise<readonly BridgeTab[]>
  bar: () => Promise<BridgeTabBar>
  command: (tabId: string, method: string, params: Record<string, unknown>, ticket?: InputTicket, cdpSessionId?: string) => Promise<unknown>
  fetchResources?: (request: FetchResourcesRequest) => Promise<readonly BrowserFetchResource[]>
  activate: (tabId: string, ticket?: InputTicket) => Promise<void>
  acquireInput: (request: {
    readonly onForegroundWait?: (waiting: boolean) => void
    readonly tabId: string
    readonly requestId: string
    readonly budgetMs: number
  }) => Promise<InputTicket | undefined>
  releaseInput: (ticketId: string) => Promise<void>
  cancelInput: (ticketIdOrRequestId: string) => Promise<{ status: string; stage: string }>
  resolveBlocked: (ticketId: string, evidence: BlockedEvidence) => Promise<boolean>
  onInputRevoked: (listener: (revoked: InputRevoked) => void) => () => void
  toggleDevTools: () => Promise<BridgeDevTools>
  closeTab: (tabId: string) => Promise<void>
  dispose: () => Promise<void>
  onEvent: (tabId: string, listener: EventListener) => () => void
  onTakeover: (listener: TakeoverListener) => () => void
  setControl: (tabId: string | undefined, holder: ControlHolder) => Promise<BridgeControl>
  onControl: (listener: ControlListener) => () => void
  onTabOpened: (listener: TabOpenedListener) => () => void
  onTabCreated?: (listener: TabCreatedListener) => () => void
  onTabWoken?: (listener: (tabId: string) => void) => () => void
  onClose: (listener: () => void) => () => void
  pushGatewayState?: (state: unknown) => void
  pushGatewayHeartbeat?: () => void
  showElicitation?: (prompt: GatewayElicitationPrompt) => Promise<void>
  clearElicitation?: (id: string) => Promise<void>
  setChallengeState?: (state: GatewayChallengeState) => Promise<void>
  onElicitationAction?: (listener: (action: GatewayElicitationAction) => void) => () => void
  onGatewayToggle?: (listener: (enabled: boolean) => void) => () => void
  onAnnotationBatch?: (listener: (batch: unknown) => void) => () => void
  ackAnnotationBatch?: (id: string, ok: boolean, reason?: string) => void
  onTabGone?: (listener: (tabId: string, reason: 'crashed' | 'closed') => void) => () => void
}

export class ElectronWindowBridge implements TabHostChannel {
  private readonly child: ChildProcess
  private readonly socket: Socket
  private readonly commandTimeoutMs: number
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Map<string, Set<EventListener>>()
  private readonly takeoverListeners = new Set<TakeoverListener>()
  private readonly controlListeners = new Set<ControlListener>()
  private readonly tabWokenListeners = new Set<(tabId: string) => void>()
  private readonly tabOpenedListeners = new Set<TabOpenedListener>()
  private readonly tabCreatedListeners = new Set<TabCreatedListener>()
  private readonly waitingInputs = new Map<string, (waiting: boolean) => void>()
  private readonly inputRevokedListeners = new Set<(revoked: InputRevoked) => void>()
  private readonly elicitationActionListeners = new Set<(action: GatewayElicitationAction) => void>()
  private readonly gatewayToggleListeners = new Set<(enabled: boolean) => void>()
  private readonly annotationBatchListeners = new Set<(batch: unknown) => void>()
  private readonly tabGoneListeners = new Set<(tabId: string, reason: 'crashed' | 'closed') => void>()
  private readonly closeListeners = new Set<() => void>()
  private readonly windowSize: { readonly width: number; readonly height: number } | undefined
  private readonly keepAlive: boolean
  private nextId = 1
  private closed = false
  private disposal: Promise<void> | undefined

  private constructor(
    child: ChildProcess,
    socket: Socket,
    options: BridgeOptions,
  ) {
    this.child = child
    this.socket = socket
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS
    this.windowSize = options.windowSize
    this.keepAlive = options.keepAlive === true
    this.wire()
  }

  static async start(options: BridgeOptions): Promise<ElectronWindowBridge> {
    if (!existsSync(options.electronPath)) {
      throw new BridgeError(
        `Electron executable not found at ${options.electronPath}; point DSH_BROWSER_ELECTRON_PATH `
        + 'at an Electron binary (the desktop app ships one under node_modules/electron/dist)',
        'BRIDGE_ELECTRON_MISSING',
      )
    }
    if (!existsSync(options.hostScript)) {
      throw new BridgeError(`window host script not found at ${options.hostScript}`, 'BRIDGE_HOST_MISSING')
    }

    const { args, environment } = resolveHostLaunch(options)
    if (options.appMode === true) {
      noteLoaded('browser-electron', `窗口宿主以打包应用模式启动：${options.electronPath}`)
    }

    const child = spawn(options.electronPath, args, {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    })

    const tails = { stdout: '', stderr: '' }
    const collect = (stream: NodeJS.ReadableStream | null, key: 'stdout' | 'stderr'): void => {
      if (stream === null) return
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => {
        const next = tails[key] + chunk
        tails[key] = next.length > STREAM_TAIL_LIMIT ? next.slice(-STREAM_TAIL_LIMIT) : next
      })
    }
    collect(child.stdout, 'stdout')
    collect(child.stderr, 'stderr')

    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_BRIDGE_HANDSHAKE_TIMEOUT_MS
    const announced = await readAnnouncedAddress(child, handshakeTimeoutMs)
      .catch((error: unknown) => {
        child.kill()
        throw new BridgeError(
          `the Electron window host failed to start within ${String(handshakeTimeoutMs)}ms: `
          + `${error instanceof Error ? error.message : String(error)}${formatHostOutput(tails)}`,
          'BRIDGE_START_FAILED',
        )
      })

    const hosts = loopbackCandidates(announced.host)
    let socket: Socket
    try {
      const connected = await connectLoopback(announced.port, { hosts, timeoutMs: handshakeTimeoutMs })
      socket = connected.socket
      if (connected.host !== announced.host) {
        noteLoaded('browser-electron', `bridge: ${announced.host} 连不上，改用回环兜底 ${connected.host}`)
      }
    } catch (error: unknown) {
      child.kill()
      throw new BridgeError(
        `cannot connect to the Electron window host on port ${String(announced.port)} `
        + `(tried ${hosts.join(', ')}): ${error instanceof Error ? error.message : String(error)}${formatHostOutput(tails)}`,
        'BRIDGE_START_FAILED',
      )
    }

    const bridge = new ElectronWindowBridge(child, socket, options)
    child.once('exit', () => { bridge.handleClosed() })
    return bridge
  }

  static forTesting(child: ChildProcess, socket: Socket, options: BridgeOptions): ElectronWindowBridge {
    return new ElectronWindowBridge(child, socket, options)
  }

  get isClosed(): boolean {
    return this.closed
  }

  onEvent(tabId: string, listener: EventListener): () => void {
    const set = this.listeners.get(tabId) ?? new Set<EventListener>()
    set.add(listener)
    this.listeners.set(tabId, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(tabId)
    }
  }

  pushGatewayState(state: unknown): void {
    if (this.closed) return
    try {
      this.socket.write(`${JSON.stringify({ type: 'gateway-state', state })}\n`)
    } catch {
    }
  }

  pushGatewayHeartbeat(): void {
    if (this.closed) return
    try {
      this.socket.write('{"type":"gateway-heartbeat"}\n')
    } catch {
    }
  }

  async showElicitation(prompt: GatewayElicitationPrompt): Promise<void> {
    await this.request({
      op: 'elicitation-show',
      id: prompt.id,
      ...(prompt.tabId === undefined ? {} : { tabId: prompt.tabId }),
      kind: prompt.kind,
      message: prompt.message,
      ...(prompt.label === undefined ? {} : { label: prompt.label }),
    })
  }

  async clearElicitation(id: string): Promise<void> {
    await this.request({ op: 'elicitation-clear', id })
  }

  async setChallengeState(state: GatewayChallengeState): Promise<void> {
    await this.request({
      op: 'challenge-state',
      tabId: state.tabId,
      blocking: state.blocking,
      ...(Array.isArray(state.kinds) ? { kinds: [...state.kinds] } : {}),
    })
  }

  onElicitationAction(listener: (action: GatewayElicitationAction) => void): () => void {
    this.elicitationActionListeners.add(listener)
    return () => { this.elicitationActionListeners.delete(listener) }
  }

  onGatewayToggle(listener: (enabled: boolean) => void): () => void {
    this.gatewayToggleListeners.add(listener)
    return () => { this.gatewayToggleListeners.delete(listener) }
  }

  onAnnotationBatch(listener: (batch: unknown) => void): () => void {
    this.annotationBatchListeners.add(listener)
    return () => { this.annotationBatchListeners.delete(listener) }
  }

  ackAnnotationBatch(id: string, ok: boolean, reason?: string): void {
    if (this.closed || id === '') return
    try {
      this.socket.write(`${JSON.stringify({
        type: 'annotation-ack',
        id,
        ok,
        ...(reason === undefined ? {} : { reason }),
      })}\n`)
    } catch {
    }
  }

  onTabGone(listener: (tabId: string, reason: 'crashed' | 'closed') => void): () => void {
    this.tabGoneListeners.add(listener)
    return () => { this.tabGoneListeners.delete(listener) }
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener()
      return () => undefined
    }
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  onTakeover(listener: TakeoverListener): () => void {
    this.takeoverListeners.add(listener)
    return () => this.takeoverListeners.delete(listener)
  }

  onControl(listener: ControlListener): () => void {
    this.controlListeners.add(listener)
    return () => this.controlListeners.delete(listener)
  }

  onTabOpened(listener: TabOpenedListener): () => void {
    this.tabOpenedListeners.add(listener)
    return () => this.tabOpenedListeners.delete(listener)
  }

  onTabCreated(listener: TabCreatedListener): () => void {
    this.tabCreatedListeners.add(listener)
    return () => { this.tabCreatedListeners.delete(listener) }
  }

  onTabWoken(listener: (tabId: string) => void): () => void {
    this.tabWokenListeners.add(listener)
    return () => { this.tabWokenListeners.delete(listener) }
  }

  onInputRevoked(listener: (revoked: InputRevoked) => void): () => void {
    this.inputRevokedListeners.add(listener)
    return () => this.inputRevokedListeners.delete(listener)
  }

  async open(
    url: string,
    options: { readonly keepAlive?: boolean; readonly foreground?: boolean; readonly ticket?: InputTicket; readonly egress?: string; readonly targetUrl?: string } = {},
  ): Promise<BridgeTab> {
    let response: Record<string, unknown>
    try {
      response = await this.request({
        op: 'open',
        url,
        ...this.windowSize === undefined ? {} : { size: this.windowSize },
        ...this.keepAlive || options.keepAlive === true ? { keepAlive: true } : {},
        ...options.foreground === false ? { foreground: false } : {},
        ...options.ticket === undefined ? {} : { ticket: options.ticket },
        ...options.egress === undefined ? {} : { egress: options.egress },
        ...options.targetUrl === undefined ? {} : { targetUrl: options.targetUrl },
      })
    } catch (error) {
      if (error instanceof BridgeError && error.code === 'BROWSER_INVALID_PARAMS') {
        throw new BrowserError(error.message, 'BROWSER_INVALID_PARAMS', {
          dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
        })
      }
      throw error
    }
    return {
      id: String(response['tabId']),
      url: typeof response['url'] === 'string' ? response['url'] : url,
      title: typeof response['title'] === 'string' ? response['title'] : '',
      active: response['foreground'] === false ? false : true,
      ...(typeof response['egress'] === 'string' ? { egress: response['egress'] } : {}),
    }
  }

  async list(): Promise<readonly BridgeTab[]> {
    const response = await this.request({ op: 'list' })
    const entries = response['tabs']
    if (!Array.isArray(entries)) return []
    return entries.map((entry) => {
      const record = entry as Record<string, unknown>
      return {
        id: String(record['id']),
        url: typeof record['url'] === 'string' ? record['url'] : '',
        title: typeof record['title'] === 'string' ? record['title'] : '',
        active: record['active'] === true,
      }
    })
  }

  async showWindow(): Promise<void> {
    await this.request({ op: 'show-window', size: this.windowSize })
  }

  async diagnose(): Promise<Record<string, unknown>> {
    const response = await this.request({ op: 'diagnose' })
    const facts = response['facts']
    return facts !== null && typeof facts === 'object' ? facts as Record<string, unknown> : {}
  }

  async reattach(): Promise<number> {
    const response = await this.request({ op: 'reattach' })
    return typeof response['kept'] === 'number' ? response['kept'] : 0
  }

  async pick(): Promise<Record<string, unknown>> {
    return this.request({ op: 'pick' })
  }

  async bar(): Promise<BridgeTabBar> {
    const response = await this.request({ op: 'bar' })
    return {
      tabs: typeof response['tabs'] === 'number' ? response['tabs'] : 0,
      rendered: typeof response['rendered'] === 'number' ? response['rendered'] : -1,
      active: typeof response['active'] === 'string' ? response['active'] : undefined,
    }
  }

  async command(
    tabId: string,
    method: string,
    params: Record<string, unknown>,
    ticket?: InputTicket,
    cdpSessionId?: string,
  ): Promise<unknown> {
    const response = await this.request({
      op: 'cdp',
      tabId,
      method,
      params,
      ...ticket === undefined ? {} : { ticket },
      ...cdpSessionId !== undefined && cdpSessionId !== '' ? { cdpSessionId } : {},
    })
    return response['result']
  }

  async activate(tabId: string, ticket?: InputTicket): Promise<void> {
    await this.request({
      op: 'activate',
      tabId,
      ...ticket === undefined ? {} : { ticket },
    })
  }

  async fetchResources(request: FetchResourcesRequest): Promise<readonly BrowserFetchResource[]> {
    let response: Record<string, unknown>
    try {
      response = await this.request({
        op: 'fetch',
        urls: [...request.urls],
        ...(request.headers !== undefined ? { headers: request.headers } : {}),
        ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.method !== undefined ? { method: request.method } : {}),
        ...(request.cache !== undefined ? { cache: request.cache } : {}),
        ...(request.egress !== undefined ? { egress: request.egress } : {}),
      })
    } catch (error) {
      if (error instanceof BridgeError && error.code === 'BROWSER_INVALID_PARAMS') {
        throw new BrowserError(error.message, 'BROWSER_INVALID_PARAMS', {
          dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
        })
      }
      throw error
    }
    const results = response['results']
    return Array.isArray(results) ? results as BrowserFetchResource[] : []
  }

  async acquireInput(request: {
    readonly onForegroundWait?: (waiting: boolean) => void
    readonly tabId: string
    readonly requestId: string
    readonly budgetMs: number
  }): Promise<InputTicket | undefined> {
    if (request.onForegroundWait) this.waitingInputs.set(request.requestId,request.onForegroundWait)
    const response = await this.request({
      op: 'acquire-input',
      ...(request.onForegroundWait ? { deferHuman: true } : {}),
      tabId: request.tabId,
      requestId: request.requestId,
      budgetMs: request.budgetMs,
    }).finally(() => {
      this.waitingInputs.delete(request.requestId)
      request.onForegroundWait?.(false)
    })
    const ticket = response['ticket']
    if (response['reason'] === 'human-foreground') {
      throw new BrowserError('窗口前台由人工使用。等待输入权已到期，动作未派发，候补已移除；请等待人工交还或主动切到 agent 标签，不要自动切走人工页面。', 'BROWSER_WINDOW_HUMAN_FOREGROUND', { dispatchState: 'not_dispatched' })
    }
    if (ticket === undefined || ticket === null || typeof ticket !== 'object') return undefined
    const record = ticket as Record<string, unknown>
    if (typeof record['ticketId'] !== 'string' || typeof record['tabId'] !== 'string') return undefined
    return {
      ticketId: record['ticketId'],
      requestId: typeof record['requestId'] === 'string' ? record['requestId'] : request.requestId,
      tabId: record['tabId'],
      epoch: typeof record['epoch'] === 'number' ? record['epoch'] : 0,
      controlEpoch: typeof record['controlEpoch'] === 'number' ? record['controlEpoch'] : 0,
      selectEpoch: typeof record['selectEpoch'] === 'number' ? record['selectEpoch'] : 0,
      acquiredAt: typeof record['acquiredAt'] === 'number' ? record['acquiredAt'] : 0,
    }
  }

  async releaseInput(ticketId: string): Promise<void> {
    await this.request({ op: 'release-input', ticketId })
  }

  async cancelInput(ticketIdOrRequestId: string): Promise<{ status: string; stage: string }> {
    const response = await this.request({ op: 'cancel-input', ticketId: ticketIdOrRequestId })
    return {
      status: typeof response['status'] === 'string' ? response['status'] : 'unknown',
      stage: typeof response['stage'] === 'string' ? response['stage'] : 'unknown',
    }
  }

  async resolveBlocked(ticketId: string, evidence: BlockedEvidence): Promise<boolean> {
    const response = await this.request({ op: 'resolve-blocked', ticketId, evidence })
    return response['ok'] === true
  }

  async toggleDevTools(): Promise<BridgeDevTools> {
    const response = await this.request({ op: 'devtools' })
    const isOpen = response['isOpen'] === true
    const reported = response['action']
    return {
      action: reported === 'opened' || reported === 'closed' ? reported : (isOpen ? 'opened' : 'closed'),
      isOpen,
      tabId: typeof response['tabId'] === 'string' ? response['tabId'] : undefined,
    }
  }

  async setControl(tabId: string | undefined, holder: ControlHolder): Promise<BridgeControl> {
    const response = await this.request({
      op: 'control',
      ...tabId === undefined ? {} : { tabId },
      holder,
    })
    return {
      tabId: typeof response['tabId'] === 'string' ? response['tabId'] : String(tabId ?? ''),
      holder: response['holder'] === 'human' ? 'human' : 'agent',
    }
  }

  async closeTab(tabId: string): Promise<void> {
    try {
      await this.request({ op: 'close', tabId })
    } catch {
    }
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.disposal = this.disposeHost()
    return this.disposal
  }

  private async disposeHost(): Promise<void> {
    let acknowledged = false
    if (!this.closed) {
      try {
        await this.request({ op: 'dispose' })
        acknowledged = true
      } catch {
      }
    }
    const exited = await waitForChildExit(this.child, 10_000)
    if (!exited) {
      this.child.kill()
      await waitForChildExit(this.child, 1_000)
      this.handleClosed()
      throw new BridgeError(
        `窗口宿主未在 10000ms 内正常退出${acknowledged ? '（已收到 dispose 确认）' : ''}，已尝试强制结束`,
        'BRIDGE_SHUTDOWN_TIMEOUT',
      )
    }
    this.handleClosed()
    if (this.child.exitCode !== 0 || this.child.signalCode !== null) {
      throw new BridgeError(
        `窗口宿主退出状态异常：exitCode=${String(this.child.exitCode)} signal=${String(this.child.signalCode)}`,
        'BRIDGE_SHUTDOWN_FAILED',
      )
    }
  }

  private request(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new BridgeError('the window host channel is closed', 'BRIDGE_CLOSED'))
    const id = this.nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const cdp = fields['op'] === 'cdp'
        reject(new BridgeError(
          `window host did not answer "${String(fields['op'])}" in time`,
          cdp ? 'CDP_COMMAND_TIMEOUT' : 'BRIDGE_TIMEOUT',
          {
            ...(cdp ? { timeoutMs: this.commandTimeoutMs } : {}),
            ...(cdp && typeof fields['method'] === 'string' ? { method: fields['method'] } : {}),
          },
        ))
      }, this.commandTimeoutMs)
      this.pending.set(id, { resolve: value => resolve(value as Record<string, unknown>), reject, timer })
      this.socket.write(`${JSON.stringify({ ...fields, id })}\n`)
    })
  }

  private wire(): void {
    this.socket.setEncoding('utf8')
    let buffer = ''
    this.socket.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.trim() === '') continue
        let message: Record<string, unknown>
        try {
          message = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        this.dispatch(message)
      }
    })
    this.socket.on('error', () => { this.handleClosed() })
    this.socket.on('close', () => { this.handleClosed() })
  }

  private dispatch(message: Record<string, unknown>): void {
    const type = message['type']
    const id = message['id']

    if (type === 'event') {
      const tabId = String(message['tabId'])
      const method = String(message['method'])
      for (const listener of [...this.listeners.get(tabId) ?? []]) listener(method, message['params'])
      return
    }

    if (type === 'takeover') {
      const tabId = String(message['tabId'])
      const active = message['active'] === true
      for (const listener of [...this.takeoverListeners]) listener(tabId, active)
      return
    }

    if (type === 'control') {
      const tabId = String(message['tabId'])
      const holder: ControlHolder = message['holder'] === 'human' ? 'human' : 'agent'
      for (const listener of [...this.controlListeners]) listener(tabId, holder)
      return
    }

    if (type === 'elicitation-action') {
      const elicitationId = typeof message['id'] === 'string' ? message['id'] : ''
      const action = typeof message['action'] === 'string' ? message['action'] : ''
      if (elicitationId.length > 0 && action.length > 0) {
        for (const listener of [...this.elicitationActionListeners]) listener({ id: elicitationId, action })
      }
      return
    }

    if (type === 'gateway-toggle') {
      if (typeof message['enabled'] === 'boolean') {
        for (const listener of [...this.gatewayToggleListeners]) listener(message['enabled'])
      }
      return
    }

    if (type === 'annotation-batch') {
      for (const listener of [...this.annotationBatchListeners]) listener(message['batch'])
      return
    }

    if (type === 'tab-crashed') {
      const tabId = String(message['tabId'])
      for (const listener of [...this.tabGoneListeners]) listener(tabId, 'crashed')
      return
    }

    if (type === 'input-deferred') {
      this.waitingInputs.get(String(message['requestId']))?.(true)
      return
    }
    if (type === 'input-revoked') {
      const revoked: InputRevoked = {
        ticketId: String(message['ticketId']),
        tabId: String(message['tabId']),
        stage: typeof message['stage'] === 'string' ? message['stage'] : 'unknown',
        dispatched: message['dispatched'] === true,
        reason: typeof message['reason'] === 'string' ? message['reason'] : 'unknown',
      }
      for (const listener of [...this.inputRevokedListeners]) listener(revoked)
      return
    }

    if (type === 'tab-woken') {
      const tabId = String(message['tabId'])
      for (const listener of [...this.tabWokenListeners]) listener(tabId)
      return
    }

    if (type === 'created') {
      const tabId = String(message['tabId']), openerTabId = String(message['openerTabId'])
      const accepted = [...this.tabCreatedListeners].some(listener => listener(tabId, openerTabId))
      void this.request({ op: 'register-created', tabId, creationId: message['creationId'], accepted }).catch(() => undefined)
      return
    }

    if (type === 'opened' && typeof id !== 'number') {
      const tabId = String(message['tabId'])
      const url = typeof message['url'] === 'string' ? message['url'] : ''
      const title = typeof message['title'] === 'string' ? message['title'] : ''
      const openerTabId = typeof message['openerTabId'] === 'string' ? message['openerTabId'] : undefined
      const holder: ControlHolder | undefined = message['holder'] === 'human'
        ? 'human'
        : message['holder'] === 'agent'
          ? 'agent'
          : undefined
      noteLoaded('browser-electron', `bridge: opened announcement tabId=${tabId} url=${url}${openerTabId === undefined ? '' : ` opener=${openerTabId}`}${holder === undefined ? '' : ` holder=${holder}`}`)
      for (const listener of [...this.tabOpenedListeners]) listener(tabId, url, title, openerTabId, holder)
      return
    }

    if (type === 'closed' && typeof id !== 'number') {
      const tabId = String(message['tabId'])
      for (const listener of [...this.tabGoneListeners]) listener(tabId, 'closed')
      for (const listener of [...this.listeners.get(tabId) ?? []]) {
        listener('Inspector.detached', { reason: 'tab closed by the user' })
      }
      return
    }

    if (type === 'error') {
      const detail = typeof message['message'] === 'string'
        ? message['message']
        : 'window host reported an error'
      if (typeof id === 'number') {
        const entry = this.pending.get(id)
        if (entry !== undefined) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.reject(new BridgeError(detail, 'BRIDGE_COMMAND_FAILED'))
        }
        return
      }
      noteLoaded('browser-electron', `bridge: host error: ${detail}`)
      return
    }

    if (typeof id !== 'number') return
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    clearTimeout(entry.timer)

    const error = message['error']
    if (error !== undefined) {
      const payload = error as { message?: unknown; code?: unknown; timeoutMs?: unknown; method?: unknown }
      const detail = payload.message
      const timedOut = payload.code === 'CDP_COMMAND_TIMEOUT'
      const code = timedOut
        ? 'CDP_COMMAND_TIMEOUT'
        : payload.code === 'BROWSER_INVALID_PARAMS' ? 'BROWSER_INVALID_PARAMS' : 'BRIDGE_COMMAND_FAILED'
      entry.reject(new BridgeError(
        typeof detail === 'string' ? detail : 'window host reported an error',
        code,
        {
          ...(timedOut && typeof payload.timeoutMs === 'number' ? { timeoutMs: payload.timeoutMs } : {}),
          ...(timedOut && typeof payload.method === 'string' ? { method: payload.method } : {}),
        },
      ))
      return
    }
    entry.resolve(message)
  }

  private handleClosed(): void {
    if (this.closed) return
    this.closed = true
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new BridgeError('the window host channel closed', 'BRIDGE_CLOSED'))
    }
    this.pending.clear()
    for (const listener of [...this.closeListeners]) listener()
    this.closeListeners.clear()
    this.listeners.clear()
    this.takeoverListeners.clear()
    this.controlListeners.clear()
    this.tabWokenListeners.clear()
    this.tabOpenedListeners.clear()
    this.inputRevokedListeners.clear()
    this.elicitationActionListeners.clear()
    this.tabGoneListeners.clear()
    try {
      this.socket.destroy()
    } catch {
    }
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise(resolveExit => {
    const finish = (exited: boolean) => {
      clearTimeout(timer)
      child.off('exit', onExit)
      resolveExit(exited)
    }
    const onExit = () => { finish(true) }
    const timer = setTimeout(() => { finish(false) }, timeoutMs)
    child.once('exit', onExit)
  })
}

const STREAM_TAIL_LIMIT = 64 * 1024

export function formatHostOutput(tails: { readonly stdout: string; readonly stderr: string }): string {
  const parts: string[] = []
  if (tails.stdout.trim() !== '') parts.push(`host stdout:\n${tails.stdout.trim()}`)
  if (tails.stderr.trim() !== '') parts.push(`host stderr:\n${tails.stderr.trim()}`)
  if (parts.length === 0) parts.push('the host printed nothing at all on stdout or stderr')
  return `; ${parts.join('; ')}`
}

interface AnnouncedAddress {
  readonly port: number
  readonly host: string
}

export function parseAnnouncedAddress(line: string): AnnouncedAddress | undefined {
  let message: Record<string, unknown>
  try {
    message = JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
  const port = message['port']
  if (message['type'] !== 'listening' || typeof port !== 'number') return undefined
  return {
    port,
    host: typeof message['host'] === 'string' ? message['host'] : LEGACY_ANNOUNCED_HOST,
  }
}

function readAnnouncedAddress(child: ChildProcess, timeoutMs: number): Promise<AnnouncedAddress> {
  return new Promise<AnnouncedAddress>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('the host never announced a port')) }, timeoutMs)
    const finish = (error?: Error, address?: AnnouncedAddress): void => {
      clearTimeout(timer)
      if (error === undefined && address !== undefined) resolve(address)
      else reject(error ?? new Error('unknown handshake failure'))
    }
    child.once('exit', (code) => { finish(new Error(`the host exited early with code ${String(code)}`)) })
    child.stdout?.setEncoding('utf8')
    let buffer = ''
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        const trimmed = line.trim()
        if (trimmed === '') continue
        const announced = parseAnnouncedAddress(trimmed)
        if (announced !== undefined) {
          finish(undefined, announced)
          return
        }
      }
    })
  })
}
