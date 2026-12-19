/**
 * Electron 窗口 provider：把 `CdpBrowserProvider` 的 CDP 语义接到「桌面端自己的窗口」上。
 *
 * 为什么是继承而不是重写：`open` / `navigate` / `observe` / `close` 这套语义与端点是
 * Chrome 还是 Electron 窗口无关 —— 两边都吃标准 CDP。差别只在于「怎么造一个 target」
 * 与「怎么连上它」，而那两件事已经被 {@link ElectronWindowTransport} 封住了。
 *
 * provider id 是 `electron`，与 `cdp` 并列注册；两者是否可用由
 * {@link ElectronBrowserProvider.available} 与 `browser` 服务的配置决定。
 *
 * @module dsh-webops-plugin/browser-electron/provider
 */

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

/** 本 provider 的 id，用于 `browser` 服务的 `provider` 配置。 */
export const ELECTRON_PROVIDER_ID = 'electron'

/**
 * 把窗口宿主当作一种浏览器。
 *
 * `available()` 多一道 `enabled` 闸门：Electron 二进制在多数的 CLI 环境里也能找到
 * （桌面端就装了），若不加这道闸，`cdp` 与 `electron` 会同时「可用」，
 * `browser` 服务就会因为无法自动选择而报 `BROWSER_PROVIDER_AMBIGUOUS`。
 * 所以默认只有显式要求（配置或环境变量）时才承认自己可用。
 */
export class ElectronBrowserProvider extends CdpBrowserProvider {
  /** @inheritdoc */
  override readonly id = ELECTRON_PROVIDER_ID

  private readonly enabled: boolean
  private readonly windowTransport: ElectronWindowTransport | undefined
  private readonly checkGate = createProbeGate({ minIntervalMs: 1500 })
  /** 人工接管通道的订阅（只挂一次；同一个宿主进程里所有标签共用一条）。 */
  private takeoverChannel: Promise<void> | undefined
  /** 「宿主自己开的新标签」通报的订阅（只挂一次，与接管通道同模式）。 */
  private tabOpenedChannel: Promise<void> | undefined
  /** 控制权变化（§6.5 人工接管按钮）的订阅（只挂一次，与接管通道同模式）。 */
  private controlChannel: Promise<void> | undefined

  /**
   * @param config - 超时与快照上限（端点无关，保留给基类）。
   * @param transport - 窗口宿主传输层。
   * @param enabled - 是否允许自己参与 provider 选择。
   */
  constructor(config: CdpProviderConfig, transport: CdpTransport, enabled: boolean) {
    super(config, transport)
    this.enabled = enabled
    // 基类把 transport 收成私有了，这里留一份具体类型，好用上标签页相关的那几个动作。
    this.windowTransport = transport instanceof ElectronWindowTransport ? transport : undefined
    // 宿主空闲退出或崩溃重启后会换新连接，清掉旧连接上缓存的订阅 promise 以便重新挂接。
    this.windowTransport?.onBridgeClose(() => {
      this.takeoverChannel = undefined
      this.tabOpenedChannel = undefined
      this.tabCreatedChannel = undefined
      this.tabWokenChannel = undefined
      this.controlChannel = undefined
    })
  }

  /** 本 provider 当前是否愿意被选中。 */
  get isEnabled(): boolean {
    return this.enabled
  }

  /**
   * 开一个会话，并把宿主的人工接管通知接进来（方案 4.1.1）。
   *
   * 订阅放在 `super.open()` **之后**：宿主此刻已经起来（`connect()` 需要它），会话 id 也才
   * 存在 —— 接管通知带 `tabId`，早挂少一次竞态。通道只有一条，后续会话共用（幂等）。
   */
  override async open(request: BrowserOpenRequest, signal?: AbortSignal): Promise<BrowserSession> {
    // 导航可能在 open 返回前弹窗：创建通道必须先挂，避免丢掉 created 事件。
    this.ensureTabOpenedChannel()
    this.ensureControlChannel()
    const session = await super.open(request, signal)
    this.ensureTakeoverChannel()
    this.ensureTabOpenedChannel()
    this.ensureControlChannel()
    return session
  }

  /**
   * 按需运行检查。桥还没起来就报告未测，不调用 showWindow，也不为检查启动宿主。
   */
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

  /**
   * 用户明确要求新开一页。旧标签留着，旧 ref 作废，不重放之前的写操作。
   * 调试器只在宿主已经起来时重接，这个动作本身可以打开新标签。
   */
  async recoverRuntime(): Promise<{ kept: number; reattached: number; opened: string }> {
    const kept = this.invalidateObservedSessions()
    const reattached = await this.windowTransport?.reattachKnown() ?? 0
    const opened = await this.open({})
    return { kept: kept.length, reattached, opened: opened.id }
  }

  /** 等用户点当前页上的一个元素，解析成已有 ref。没有窗口时不启动浏览器。 */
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

  /** 从桌面状态栏显示窗口，并接收人工创建的标签。 */
  async showWindow(): Promise<void> {
    const transport = this.windowTransport
    if (transport === undefined) {
      throw new BrowserError('网页窗口宿主不可用', 'BROWSER_TARGET_NOT_FOUND')
    }
    // 等宿主握手成功再订阅。首次启动失败时，下一次点击可重新建立通道。
    await transport.version()
    this.ensureTabOpenedChannel()
    this.ensureControlChannel()
    this.ensureTakeoverChannel()
    await transport.showWindow()
  }

  /**
   * 订阅「宿主自己开的新标签」通报（只挂一次）。
   *
   * 页面弹窗转的新标签、标签条「+」开的标签都没走 `open()` —— 不订阅通报的话，
   * 它们对 `webpage_tabs(list)` 和一切工具永远不可见（2026-09-13 实测：窗口上明明
   * 有两个标签，`tabs(list)` 只报一个）。收到通报就调用基类 `adoptSession` 收编；
   * 收编失败静默放过 —— 通报链路本身不能成为工具失败源。
   */
  private ensureTabOpenedChannel(): void {
    const transport = this.windowTransport
    if (transport === undefined) return
    this.tabCreatedChannel ??= transport.onTabCreated((tabId, openerTabId) => this.registerCreatedSession(tabId, openerTabId)).then(() => undefined)
    this.tabWokenChannel ??= transport.onTabWoken((tabId) => this.invalidateSession(tabId)).then(() => undefined, () => undefined)
    this.tabOpenedChannel ??= transport.onTabOpened((tabId, url, title, openerTabId) => {
      // open 命令自己开的标签不会发通报（宿主侧只对非命令创建的标签 announce），
      // 所以这里不存在「把 open 的会话再收编一遍」的去重问题。
      noteLoaded('browser-electron', `provider: adopting opened tab ${tabId} url=${url}${openerTabId === undefined ? '' : ` opener=${openerTabId}`}`)
      void this.adoptSession(
        { id: tabId, type: 'page', url, title, webSocketDebuggerUrl: tabHandle(tabId) },
        openerTabId,
      ).then(
        (session) => noteLoaded('browser-electron', `provider: adopted ${session.id} url=${session.url}`),
        (error: unknown) => noteLoaded('browser-electron', `provider: adopt failed for ${tabId}: ${error instanceof Error ? error.message : String(error)}`),
      )
    }).then(() => undefined, () => undefined)
  }

  private tabCreatedChannel: Promise<void> | undefined
  private tabWokenChannel: Promise<void> | undefined

  /**
   * 订阅宿主的人工接管通道（只挂一次）。
   *
   * 宿主没起来 / 不是窗口传输层时跳过；订阅失败不致命（接管提示只是增强信息），
   * 所以这里把 rejection 吞掉，不让它冒泡成 `open()` 的失败。
   */
  private ensureTakeoverChannel(): void {
    const transport = this.windowTransport
    if (transport === undefined) return
    this.takeoverChannel ??= transport.onTakeover((tabId, active) => {
      this.setTakeover(tabId, active)
    }).then(() => undefined, () => undefined)
  }

  /**
   * 订阅控制权变化通道（只挂一次，§6.5）。
   *
   * 收到就交给基类 `setHolder` —— 它会**作废该会话的 ref 纪元**并拒掉后续写操作
   * （切到 human 时），或只解除封锁、**不恢复**任何 ref（切回 agent 时）。这两条
   * 语义都在基类里，这里只负责转发，免得两个 provider 各写一份走样的版本。
   *
   * 与接管通道同样的容错：宿主没起来、或不是窗口传输层时跳过；订阅失败不致命
   * （拒写只是增强保护，不能因此让 `open()` 失败）。
   */
  private ensureControlChannel(): void {
    const transport = this.windowTransport
    if (transport === undefined) return
    this.controlChannel ??= transport.onControl((tabId, holder) => {
      this.setHolder(tabId, holder)
    }).then(() => undefined, () => undefined)
  }

  /**
   * 把某个标签页切到前台（同一个壳窗口里换页，不是新开窗口）。
   *
   * @param sessionId - 会话 id，即标签 id。
   * @throws `BROWSER_TARGET_NOT_FOUND` 会话不存在或本 provider 没有窗口传输层。
   */
  async activate(sessionId: string): Promise<void> {
    if (this.windowTransport === undefined) {
      throw new BrowserError('this provider has no window host to activate tabs on', 'BROWSER_TARGET_NOT_FOUND')
    }
    await this.tabs({ kind: 'activate', sessionId })
  }

  /**
   * 收摊：关掉会话之后**还要关掉宿主进程**。
   *
   * 基类只关会话 —— 那对 `cdp` provider 是对的（它连的是用户自己的 Chrome，不能把人家的
   * 浏览器关了）。但窗口宿主的 Electron 是**本插件自己 spawn 的**：只关会话的话，桥上的
   * TCP socket 一直活着，宿主进程也不退，于是跑完 `smoke:*` 这类脚本的 node 进程会一直挂
   * 在那里（事件循环还有活跃句柄），桌面端卸载插件时也会留下孤儿窗口。
   */
  override async dispose(): Promise<void> {
    try {
      await super.dispose()
    } finally {
      // 有会话没能干净关掉时，宿主仍然要收 —— 否则错误会把进程泄漏一起带出来。
      await this.windowTransport?.dispose()
    }
  }

  /** @inheritdoc */
  override available(): boolean {
    if (!this.enabled) return false
    return super.available()
  }
}
