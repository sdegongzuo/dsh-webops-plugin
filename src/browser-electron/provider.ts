import { CdpBrowserProvider } from '../browser-cdp/provider.ts'
import type { CdpProviderConfig } from '../browser-cdp/provider.ts'
import type { CdpTransport } from '../browser-cdp/protocol.ts'
import { BrowserError } from '../browser/types.ts'
import type { BrowserOpenRequest, BrowserSession } from '../browser/types.ts'
import { noteLoaded } from '../debug.ts'
import { resolvePick, type PickResolution } from '../browser/pick-target.ts'
import { createProbeGate, presentFacts } from '../browser/runtime-check.ts'
import type { RuntimeCheckReport } from '../window-rpc.ts'
import { ElectronWindowTransport, tabHandle } from './transport.ts'

export const ELECTRON_PROVIDER_ID = 'electron'

export class ElectronBrowserProvider extends CdpBrowserProvider {
  override readonly id = ELECTRON_PROVIDER_ID

  private readonly enabled: boolean
  private readonly windowTransport: ElectronWindowTransport | undefined
  private readonly checkGate = createProbeGate({ minIntervalMs: 1500 })
  private takeoverChannel: Promise<void> | undefined
  private tabOpenedChannel: Promise<void> | undefined
  private controlChannel: Promise<void> | undefined
  private tabGoneChannel: Promise<void> | undefined
  private readonly tabGoneListeners = new Set<(tabId: string, reason: 'crashed' | 'closed') => void>()

  constructor(config: CdpProviderConfig, transport: CdpTransport, enabled: boolean) {
    super(config, transport)
    this.enabled = enabled
    this.windowTransport = transport instanceof ElectronWindowTransport ? transport : undefined
    this.windowTransport?.onBridgeClose(() => {
      this.takeoverChannel = undefined
      this.tabOpenedChannel = undefined
      this.tabCreatedChannel = undefined
      this.tabWokenChannel = undefined
      this.controlChannel = undefined
      this.tabGoneChannel = undefined
    })
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  override async open(request: BrowserOpenRequest, signal?: AbortSignal): Promise<BrowserSession> {
    this.ensureTabOpenedChannel()
    this.ensureControlChannel()
    const session = await super.open(request, signal)
    this.ensureTakeoverChannel()
    this.ensureTabOpenedChannel()
    this.ensureControlChannel()
    return session
  }

  async diagnoseRuntime(signal?: AbortSignal): Promise<RuntimeCheckReport> {
    const raw = await this.windowTransport?.diagnoseKnown()
    const known = raw ?? { instance: 'electron', backend: 'electron', bridge: 'down' }
    const generation = typeof known['generation'] === 'number' ? known['generation'] : 0
    const settled = await this.checkGate.run(
      { instance: 'electron', target: 'host', generation, scope: 'read' },
      async () => known,
      signal,
    )
    return presentFacts(settled)
  }

  async recoverRuntime(): Promise<{ kept: number; reattached: number; opened: string }> {
    const kept = this.invalidateObservedSessions()
    const reattached = await this.windowTransport?.reattachKnown() ?? 0
    const opened = await this.open({})
    return { kept: kept.length, reattached, opened: opened.id }
  }

  async pickElement(): Promise<PickResolution> {
    const transport = this.windowTransport
    if (transport === undefined) return { ok: false, reason: 'no-target' }
    const hit = await transport.pickElement()
    if (hit['ok'] !== true || typeof hit['tabId'] !== 'string' || typeof hit['backendNodeId'] !== 'number') {
      return { ok: false, reason: typeof hit['reason'] === 'string' ? hit['reason'] : 'miss' }
    }
    const nodeName = typeof hit['nodeName'] === 'string' ? hit['nodeName'] : undefined
    return resolvePick(
      { ok: true, backendNodeId: hit['backendNodeId'], ...(nodeName === undefined ? {} : { nodeName }) },
      this.lookupBackend(hit['tabId'], hit['backendNodeId']),
    )
  }

  async showWindow(): Promise<void> {
    const transport = this.windowTransport
    if (transport === undefined) {
      throw new BrowserError('网页窗口宿主不可用', 'BROWSER_TARGET_NOT_FOUND')
    }
    await transport.version()
    this.ensureTabOpenedChannel()
    this.ensureControlChannel()
    this.ensureTakeoverChannel()
    await transport.showWindow()
  }

  private ensureTabOpenedChannel(): void {
    const transport = this.windowTransport
    if (transport === undefined) return
    this.tabGoneChannel ??= transport.onTabGone((tabId, reason) => {
      if (reason === 'crashed') this.invalidateSession(tabId, { requireReobserve: true })
      else if (reason === 'closed') this.invalidateSession(tabId)
      for (const listener of [...this.tabGoneListeners]) listener(tabId, reason)
    }).then(() => undefined, () => undefined)
    this.tabCreatedChannel ??= transport.onTabCreated((tabId, openerTabId) => this.registerCreatedSession(tabId, openerTabId)).then(() => undefined)
    this.tabWokenChannel ??= transport.onTabWoken((tabId) => this.invalidateSession(tabId)).then(() => undefined, () => undefined)
    this.tabOpenedChannel ??= transport.onTabOpened((tabId, url, title, openerTabId, holder) => {
      noteLoaded('browser-electron', `provider: adopting opened tab ${tabId} url=${url}${openerTabId === undefined ? '' : ` opener=${openerTabId}`}${holder === undefined ? '' : ` holder=${holder}`}`)
      void this.adoptSession(
        { id: tabId, type: 'page', url, title, webSocketDebuggerUrl: tabHandle(tabId) },
        openerTabId,
        undefined,
        undefined,
        holder,
      ).then(
        (session) => noteLoaded('browser-electron', `provider: adopted ${session.id} url=${session.url}`),
        (error: unknown) => noteLoaded('browser-electron', `provider: adopt failed for ${tabId}: ${error instanceof Error ? error.message : String(error)}`),
      )
    }).then(() => undefined, () => undefined)
  }

  private tabCreatedChannel: Promise<void> | undefined
  private tabWokenChannel: Promise<void> | undefined

  private ensureTakeoverChannel(): void {
    const transport = this.windowTransport
    if (transport === undefined) return
    this.takeoverChannel ??= transport.onTakeover((tabId, active) => {
      this.setTakeover(tabId, active)
    }).then(() => undefined, () => undefined)
  }

  private ensureControlChannel(): void {
    const transport = this.windowTransport
    if (transport === undefined) return
    this.controlChannel ??= transport.onControl((tabId, holder) => {
      this.setHolder(tabId, holder)
    }).then(() => undefined, () => undefined)
  }

  onTabGone(listener: (tabId: string, reason: 'crashed' | 'closed') => void): () => void {
    this.tabGoneListeners.add(listener)
    return () => { this.tabGoneListeners.delete(listener) }
  }

  async activate(sessionId: string): Promise<void> {
    if (this.windowTransport === undefined) {
      throw new BrowserError('this provider has no window host to activate tabs on', 'BROWSER_TARGET_NOT_FOUND')
    }
    await this.tabs({ kind: 'activate', sessionId })
  }

  override async dispose(): Promise<void> {
    try {
      await super.dispose()
    } finally {
      await this.windowTransport?.dispose()
    }
  }

  override available(): boolean {
    if (!this.enabled) return false
    return super.available()
  }
}
