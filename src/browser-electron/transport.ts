import { CdpConnection, type CdpNewTabOptions, type CdpTarget, type CdpTransport, type CdpVersion, type CdpWindowInputCapability, type CdpWindowTicket } from '../browser-cdp/protocol.ts'
import { ElectronWindowBridge, type BridgeControl, type BridgeDevTools, type BridgeOptions, type BridgeTabBar, type TabHostChannel, type TabCreatedListener, type GatewayChallengeState, type GatewayElicitationAction, type GatewayElicitationPrompt } from './bridge.ts'
import type { ControlHolder, ControlListener, TakeoverListener, TabOpenedListener } from './bridge.ts'
import type { BrowserFetchResource } from '../browser/types.ts'
import type { FetchResourcesRequest } from '../browser/fetch-types.ts'
import { DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS } from './bridge.ts'
import { WindowCdpSocket } from './socket.ts'

export const ELECTRON_TAB_SCHEME = 'electron-tab:'

export function tabHandle(tabId: string): string {
  return `${ELECTRON_TAB_SCHEME}//${encodeURIComponent(tabId)}`
}

export function tabIdFromHandle(handle: string): string | undefined {
  if (!handle.startsWith(ELECTRON_TAB_SCHEME)) return undefined
  const rest = handle.slice(ELECTRON_TAB_SCHEME.length).replace(/^\/\//u, '')
  return rest === '' ? undefined : decodeURIComponent(rest)
}

export class ElectronWindowTransport implements CdpTransport {
  async projectTyping(targetId: string, objectId: string): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.command(targetId, 'Dsh.projectTyping', { objectId })
  }
  private bridge: Promise<TabHostChannel> | undefined
  private lastGatewayState: unknown
  private readonly bridgeCloseListeners = new Set<() => void>()
  private readonly elicitationActionListeners = new Set<(action: GatewayElicitationAction) => void>()
  private readonly gatewayToggleListeners = new Set<(enabled: boolean) => void>()
  private readonly annotationBatchListeners = new Set<(batch: unknown) => void>()
  private readonly commandTimeoutMs: number
  private readonly keepAlive: boolean
  private readonly startBridge: () => Promise<TabHostChannel>

  constructor(
    options: BridgeOptions,
    startBridge?: () => Promise<TabHostChannel>,
  ) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS
    this.keepAlive = options.keepAlive === true
    this.startBridge = startBridge ?? (() => ElectronWindowBridge.start(options))
  }

  async version(): Promise<CdpVersion> {
    await this.requireBridge()
    return {
      browser: `Electron/${process.versions['electron'] ?? 'unknown'}`,
      webSocketDebuggerUrl: tabHandle('host'),
    }
  }

  async list(): Promise<readonly CdpTarget[]> {
    const bridge = await this.requireBridge()
    const tabs = await bridge.list()
    return tabs.map(tab => ({
      id: tab.id,
      type: 'page',
      url: tab.url,
      title: tab.title,
      webSocketDebuggerUrl: tabHandle(tab.id),
    }))
  }

  async newTab(url: string, signal?: AbortSignal, ticket?: CdpWindowTicket, background = false, options?: CdpNewTabOptions): Promise<CdpTarget> {
    const bridge = await this.requireBridge()
    const tab = await bridge.open(url, {
      keepAlive: this.keepAlive,
      foreground: !background,
      ...(ticket === undefined ? {} : { ticket }),
      ...(options?.egress === undefined ? {} : { egress: options.egress }),
      ...(options?.targetUrl === undefined ? {} : { targetUrl: options.targetUrl }),
    })
    return {
      id: tab.id,
      type: 'page',
      url: tab.url,
      title: tab.title,
      webSocketDebuggerUrl: tabHandle(tab.id),
      ...(tab.egress === undefined ? {} : { egress: tab.egress }),
    }
  }

  async closeTarget(targetId: string): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.closeTab(targetId)
  }

  async showWindow(): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.showWindow()
  }

  async reattachKnown(): Promise<number> {
    const pending = this.bridge
    if (pending === undefined) return 0
    try {
      const bridge = await pending
      if (bridge.isClosed) return 0
      return await bridge.reattach()
    } catch {
      return 0
    }
  }

  async pickElement(): Promise<Record<string, unknown>> {
    const pending = this.bridge
    if (pending === undefined) return { ok: false, reason: 'no-target' }
    try {
      const bridge = await pending
      if (bridge.isClosed) return { ok: false, reason: 'no-target' }
      return await bridge.pick()
    } catch {
      return { ok: false, reason: 'miss' }
    }
  }

  async diagnoseKnown(): Promise<Record<string, unknown> | undefined> {
    const pending = this.bridge
    if (pending === undefined) return undefined
    try {
      const bridge = await pending
      if (bridge.isClosed) return undefined
      return await bridge.diagnose()
    } catch {
      return undefined
    }
  }

  async barState(): Promise<BridgeTabBar> {
    const bridge = await this.requireBridge()
    return bridge.bar()
  }

  async activateTarget(targetId: string, signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.activate(targetId, ticket)
  }

  get windowInput(): CdpWindowInputCapability {
    return this.windowInputCapability ??= {
      acquire: async (request) => {
        const bridge = await this.requireBridge()
        const ticket = await bridge.acquireInput(request)
        return ticket === undefined ? undefined : { ...ticket }
      },
      release: async (ticketId) => {
        const bridge = await this.requireBridge()
        await bridge.releaseInput(ticketId)
      },
      cancel: async (ticketIdOrRequestId) => {
        const bridge = await this.requireBridge()
        return bridge.cancelInput(ticketIdOrRequestId)
      },
      resolveBlocked: async (ticketId, evidence) => {
        const bridge = await this.requireBridge()
        return bridge.resolveBlocked(ticketId, evidence)
      },
      onRevoked: async (listener) => {
        const bridge = await this.requireBridge()
        return bridge.onInputRevoked(listener)
      },
    }
  }

  private windowInputCapability: CdpWindowInputCapability | undefined

  async toggleDevTools(): Promise<BridgeDevTools> {
    const bridge = await this.requireBridge()
    return bridge.toggleDevTools()
  }

  async onTakeover(listener: TakeoverListener): Promise<() => void> {
    const bridge = await this.requireBridge()
    return bridge.onTakeover(listener)
  }

  async setControl(tabId: string | undefined, holder: ControlHolder): Promise<BridgeControl> {
    const bridge = await this.requireBridge()
    return bridge.setControl(tabId, holder)
  }

  async onControl(listener: ControlListener): Promise<() => void> {
    const bridge = await this.requireBridge()
    return bridge.onControl(listener)
  }

  async onElicitationAction(listener: (action: GatewayElicitationAction) => void): Promise<() => void> {
    this.elicitationActionListeners.add(listener)
    const pending = this.bridge
    if (pending !== undefined) {
      const bridge = await pending.catch(() => undefined)
      if (bridge !== undefined && !bridge.isClosed) bridge.onElicitationAction?.(listener)
    }
    return () => { this.elicitationActionListeners.delete(listener) }
  }

  async onGatewayToggle(listener: (enabled: boolean) => void): Promise<() => void> {
    this.gatewayToggleListeners.add(listener)
    const pending = this.bridge
    if (pending !== undefined) {
      const bridge = await pending.catch(() => undefined)
      if (bridge !== undefined && !bridge.isClosed) bridge.onGatewayToggle?.(listener)
    }
    return () => { this.gatewayToggleListeners.delete(listener) }
  }

  async onAnnotationBatch(listener: (batch: unknown) => void): Promise<() => void> {
    this.annotationBatchListeners.add(listener)
    const pending = this.bridge
    if (pending !== undefined) {
      const bridge = await pending.catch(() => undefined)
      if (bridge !== undefined && !bridge.isClosed) bridge.onAnnotationBatch?.(listener)
    }
    return () => { this.annotationBatchListeners.delete(listener) }
  }

  ackAnnotationBatch(id: string, ok: boolean, reason?: string): void {
    const pending = this.bridge
    if (pending === undefined) return
    void pending.then((bridge) => {
      if (!bridge.isClosed) bridge.ackAnnotationBatch?.(id, ok, reason)
    }).catch(() => undefined)
  }

  async showElicitation(prompt: GatewayElicitationPrompt): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.showElicitation?.(prompt)
  }

  async clearElicitation(id: string): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.clearElicitation?.(id)
  }

  async setChallengeState(state: GatewayChallengeState): Promise<void> {
    const bridge = await this.requireBridge()
    await bridge.setChallengeState?.(state)
  }

  async onTabGone(listener: (tabId: string, reason: 'crashed' | 'closed') => void): Promise<() => void> {
    const bridge = await this.requireBridge()
    return bridge.onTabGone?.(listener) ?? (() => {})
  }

  async onTabOpened(listener: TabOpenedListener): Promise<() => void> {
    const bridge = await this.requireBridge()
    return bridge.onTabOpened(listener)
  }

  async onTabCreated(listener: TabCreatedListener): Promise<() => void> {
    const bridge = await this.requireBridge()
    return bridge.onTabCreated?.(listener) ?? (() => {})
  }

  async onTabWoken(listener: (tabId: string) => void): Promise<() => void> {
    const bridge = await this.requireBridge()
    return bridge.onTabWoken?.(listener) ?? (() => {})
  }

  async activeTargetId(): Promise<string | undefined> {
    const bridge = await this.requireBridge()
    const bar = await bridge.bar().catch(() => undefined)
    return bar?.active
  }

  async connect(webSocketDebuggerUrl: string): Promise<CdpConnection> {
    const tabId = tabIdFromHandle(webSocketDebuggerUrl)
    if (tabId === undefined) {
      throw new Error(`not an Electron tab handle: ${webSocketDebuggerUrl}`)
    }
    const bridge = await this.requireBridge()
    return new CdpConnection(new WindowCdpSocket(bridge, tabId), this.commandTimeoutMs)
  }

  async fetchResources(request: FetchResourcesRequest, signal?: AbortSignal): Promise<readonly BrowserFetchResource[]> {
    signal?.throwIfAborted()
    const bridge = await this.requireBridge()
    if (bridge.fetchResources === undefined) return []
    const results = await bridge.fetchResources(request)
    signal?.throwIfAborted()
    return results
  }

  pushGatewayState(state: unknown): void {
    this.lastGatewayState = state
    const pending = this.bridge
    if (pending === undefined) return
    void pending.then((bridge) => {
      if (!bridge.isClosed) bridge.pushGatewayState?.(this.lastGatewayState)
    }).catch(() => undefined)
  }

  pushGatewayHeartbeat(): void {
    const pending = this.bridge
    if (pending === undefined) return
    void pending.then((bridge) => {
      if (!bridge.isClosed) bridge.pushGatewayHeartbeat?.()
    }).catch(() => undefined)
  }

  onBridgeClose(listener: () => void): () => void {
    this.bridgeCloseListeners.add(listener)
    return () => { this.bridgeCloseListeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    const pending = this.bridge
    this.bridge = undefined
    if (pending === undefined) return
    const bridge = await pending.catch(() => undefined)
    await bridge?.dispose()
  }

  private requireBridge(): Promise<TabHostChannel> {
    const cached = this.bridge
    if (cached !== undefined) {
      return cached.then(async (bridge) => {
        if (!bridge.isClosed) return bridge
        if (this.bridge === cached) this.bridge = undefined
        return this.requireBridge()
      })
    }
    const started = this.startBridge().then((bridge) => {
      if (this.lastGatewayState !== undefined) bridge.pushGatewayState?.(this.lastGatewayState)
      for (const listener of [...this.elicitationActionListeners]) bridge.onElicitationAction?.(listener)
      for (const listener of [...this.gatewayToggleListeners]) bridge.onGatewayToggle?.(listener)
      for (const listener of [...this.annotationBatchListeners]) bridge.onAnnotationBatch?.(listener)
      bridge.onClose(() => {
        if (this.bridge === started) {
          this.bridge = undefined
          for (const listener of [...this.bridgeCloseListeners]) listener()
        }
      })
      return bridge
    }, (error: unknown) => {
      if (this.bridge === started) this.bridge = undefined
      throw error
    })
    this.bridge = started
    return started
  }
}
