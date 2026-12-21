/** provider 内部会话状态、协议返回体和文档变化通知；同一会话由入口持有。 */

import type { CdpConnection, CdpWindowTicket } from './protocol.ts'
import { RefRegistry } from './refs.ts'
import { ConsoleCollector } from './console.ts'
import { NetworkCollector } from './network.ts'
import { SessionDirtyTracker } from './dirty.ts'
import type { DialogTracker } from './dialog-tracker.ts'
import type { ChallengeMemory } from './challenge-probe.ts'
import type { AxNode } from './snapshot.ts'
import type { IncrementalBaseline } from './incremental-snapshot.ts'

/**
 * 一个会话的**控制权**归属（方案 §6.5 的人工接管按钮）。
 *
 * 与 `SessionState.takeover` 是两个独立的信号，**别合并**：
 * - `holder` 是**声明** —— 人按了按钮，明说「现在换我操作」，它决定 agent 能不能动手；
 * - `takeover` 是**观测** —— 有人开着 DevTools，只影响 snapshot 回执里的提示。
 *
 * 合并的后果是真实的：「人在接管期间开一次 DevTools 又关掉」会把他自己的接管一起撤掉。
 */
export type BrowserHolder = 'agent' | 'human'

/**
 * 窗口输入权租约（方案 §4）：provider 侧的临界区凭证。
 *
 * `ticket` 同时是 CDP 命令的票上下文（`connection.setWindowTicket`）—— 临界区内
 * 的 `Input.*` 派发由宿主在最终投递边界验票；`release` 只表示共享窗口可以交给
 * 下一动作，不表示业务动作成功。
 */
export interface WindowInputLease {
  readonly ticket: CdpWindowTicket
  release(): Promise<void>
}

/**
 * 撤销通报里的事实（宿主快照 → 父进程回执，方案 §4/§6）。
 *
 * `dispatched=true` = 撤销时输入可能已落地、结果未知 —— 回执禁止宣称「零副作用」，
 * 也禁止自动重放；`stage` / `reason` 原样带上，供诊断。
 *
 * `dispatched=false` 只覆盖宿主收到的 `Input.*` 命令：click/fill/press 的准备动作
 * （激活、`scrollIntoView`、`focus()`、页面内写值）在撤销检查之前就已经跑过了，
 * 所以它**只**能读成「这次没替你发出输入」，不能读成「页面没被改过」（2026-11-28 核对）。
 */
export interface WindowInputRevokedFact {
  readonly stage: string
  readonly dispatched: boolean
  readonly reason: string
}

/** 一个受控标签页的全部状态。 */
export interface SessionState {
  readonly targetId: string
  readonly connection: CdpConnection
  readonly refs: RefRegistry
  /** P2 console 采集器（Runtime + Log 两域，按域分桶去重）。 */
  readonly consoleCollector: ConsoleCollector
  /** P2 network 采集器（requestId 直接用，不做映射）。 */
  readonly networkCollector: NetworkCollector
  /**
   * P2 跨轮次脏累加器（方案 §6.2 ①）：攒着「页面在本会话之外变过」的分类计数，
   * 下一次回执夹带。与 `takeover` 是两个维度 —— 见 `dirty.ts` 的文件头。
   */
  readonly dirty: SessionDirtyTracker
  url: string
  title: string
  /** 最近一次全页观察落地时的 URL，供后续区域/wait 识别 SPA pushState 与查询串变化。 */
  lastFullObservationUrl?: string
  /**
   * P3 人工接管状态位（方案 4.1.1）：有人正开着 DevTools 操作这个页面。
   * **幂等状态位，不是计数器** —— agent 自己 toggle DevTools 时也会被置位，无需去重。
   * 它只影响 snapshot 结果里的提示，**绝不推进 ref 纪元**（`[V31]`）。
   *
   * 与 {@link SessionState.dirty} 是**两个维度**，别合并：这个说「有人正开着 DevTools」（状态），
   * 那个说「页面自上次快照之后变过」（动作计数）。人工不开 DevTools 改页面时这一位是 `false`
   * 而那一边有数 —— 回执里两者同时出现不矛盾。
   */
  takeover: boolean
  /**
   * §6.5 控制权：谁在操作这个页面。
   *
   * `'agent'`（默认）时本会话的写操作全放行；`'human'` 时（人在标签条上按了「接管」）
   * 写操作一律拒（`BROWSER_HUMAN_HOLDING`），且 ref 纪元在**切换那一刻**就已作废 ——
   * 所以交还之后也不能复用接管前的号，必须重拍快照（判据 J5/J6）。
   */
  holder: BrowserHolder
  /** 控制权每次真实切换递增，用于隔离跨 await 完成的旧观察。 */
  controlGeneration: number
  /** 人工交还后，在 agent 成功全页观察前保持为 true。 */
  needsReobserve: boolean
  /** 若清除 needsReobserve 的完整观察发生在某个 PTC 批次内，记录该批次令牌；在该批次结束前禁止对该标签写入。 */
  reobserveBarrierToken?: symbol
  /** 本页是否出现过可见挑战。换地址后不沿用。探测失败时不改。 */
  challengeTrack?: ChallengeMemory
  /**
   * 可被后续 wait 继承的**回复区域**观察。
   *
   * 与「被操作元素所在区块」严格分开：输入框区块不是回复区，动作后 `region.enclosing`
   * 的观察只写进 {@link SessionState.lastActionBlockObservation} 做诊断，不写这里。
   * `tail` / `viewport` / `box` 继承时按**当前页面重新求值**（滚动后的语义见设计记录），
   * `ref` 继承按锚点解析。只有 ref 纪元与控制代次都一致才允许继承。
   */
  lastObservationRegion?: {
    readonly kind: 'ref' | 'tail' | 'viewport' | 'box'
    readonly ref?: string
    readonly tailLines?: number
    readonly box?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    readonly epoch: number
    readonly controlGeneration: number
  }
  /**
   * 上一次已返回给模型的大纲视图。只在内存里，用来做可选增量；重启或换会话即消失。
   * 不把页面正文写到磁盘。
   */
  incrementalBaseline?: IncrementalBaseline
  /** 最近一次动作区块观察：只用于说明「为什么没有可继承的回复区」，不参与继承。 */
  lastActionBlockObservation?: {
    readonly ref: string
    readonly epoch: number
    readonly controlGeneration: number
  }
  /** 最近一次全页/布局快照计算的隐藏可编辑节点集合；供动作后默认区块观察（enclosing）复用，避免重扫全文档 DOMSnapshot。 */
  lastHiddenEditable?: {
    readonly epoch: number
    readonly controlGeneration: number
    readonly ids: ReadonlySet<number>
  }
  /**
   * P3 locate 高亮状态位：本 session 是否画过一层 `Overlay.highlightNode` 高亮。
   * 用于 `highlight: false` 时决定要不要补发 `Overlay.hideHighlight`（只弹自己那层，`[V31]`）。
   */
  highlightPainted: boolean
  /** 当前标签的 JS 弹框。在 Page.enable 之前建好。 */
  readonly dialog: DialogTracker
  /** 独立进程 iframe 的扁平会话。没有这类框时不创建。 */
  frameWatch?: FrameWatch
  /** 最近一次快照收集到的可访问子 frame 身份（含无交互控件的只读 iframe，供 frame_id 求值）。 */
  knownFrames?: Map<string, KnownFrame>
}

/** 快照收集到的子 frame 身份（含纯只读 iframe，不依赖框内存在可操作 ref）。 */
export interface KnownFrame {
  readonly frameId: string
  readonly frameLoaderId: string
  readonly frameUrl: string
  readonly ownerBackendNodeId?: number
  readonly rootOwnerBackendNodeId?: number
  readonly cdpSessionId?: string
}

/** 一次 `Target.setAutoAttach` 之后跟住的 iframe 目标。页面关闭时退订。 */
export interface FrameWatch {
  attached: boolean
  readonly targets: Map<string, { readonly sessionId: string; readonly url: string }>
  unsubscribe?: () => void
}

/** 页面元信息，由一次 `Runtime.evaluate` 取回。 */
export interface PageMeta {
  readonly url: string
  readonly title: string
}

/** `Runtime.evaluate` 的返回体（只声明用到的字段）。 */
export interface EvaluateResult {
  readonly result?: { readonly value?: unknown }
}

/**
 * `Runtime.callFunctionOn` 的返回体：`returnByValue: true` 时读 `value`，
 * 传 `false`（返回 DOM 节点这类对象）时读 `objectId`。动作后默认区域观察走后者。
 */
export interface CallFunctionResult {
  readonly result?: { readonly value?: unknown; readonly objectId?: string }
}

/** DOM.describeNode 的实际子树形状；pierce=true 时穿透文档和 shadow root。 */
export interface DomNodeDescription {
  readonly backendNodeId?: number
  readonly children?: readonly DomNodeDescription[]
  readonly shadowRoots?: readonly DomNodeDescription[]
  readonly pseudoElements?: readonly DomNodeDescription[]
  readonly contentDocument?: DomNodeDescription
}

/** `DOM.describeNode` 的节点身份或完整子树。 */
export interface DescribeNodeResult {
  readonly node?: DomNodeDescription
}

/** `Page.navigate` 的返回体。 */
export interface NavigateResult {
  readonly loaderId?: string
  readonly errorText?: string
  readonly isDownload?: boolean
}

/** `Page.getNavigationHistory` 的返回体（`back` / `forward` 要用）。 */
export interface NavigationHistoryResult {
  readonly currentIndex?: number
  readonly entries?: readonly { readonly id: number; readonly url?: string }[]
}

/** `Page.captureScreenshot` 的返回体。 */
export interface CaptureResult {
  readonly data?: string
}

/** `Accessibility.getFullAXTree` 的返回体。 */
export interface AxTreeResult {
  readonly nodes?: readonly AxNode[]
}

/** `Page.getFrameTree` 的一节。子 frame 用来观察 iframe，不拿它的 url 当主文档地址。 */
export interface FrameTreeNode {
  readonly frame?: { readonly id?: string; readonly loaderId?: string; readonly url?: string; readonly name?: string }
  readonly childFrames?: readonly FrameTreeNode[]
}

/** `Page.getFrameTree` 的返回体。主 frame 的 url 与渲染进程地址不同源，见 `readMainLoaderId`。 */
export interface FrameTreeResult {
  readonly frameTree?: FrameTreeNode
}

/** `Page.getLayoutMetrics` 的视口矩形。 */
interface LayoutViewportMetrics {
  readonly pageX?: number
  readonly pageY?: number
  readonly clientWidth?: number
  readonly clientHeight?: number
  readonly scale?: number
}

export interface LayoutMetricsResult {
  readonly visualViewport?: LayoutViewportMetrics
  readonly cssVisualViewport?: LayoutViewportMetrics
  readonly layoutViewport?: LayoutViewportMetrics
  readonly cssLayoutViewport?: LayoutViewportMetrics
}

/** `DOMSnapshot.captureSnapshot` 的布局树。 */
export interface CaptureSnapshotResult {
  readonly strings?: readonly string[]
  readonly documents?: readonly {
    readonly nodes?: {
      readonly backendNodeId?: readonly number[]
      readonly parentIndex?: readonly number[]
      readonly nodeName?: readonly number[]
      readonly attributes?: readonly (readonly number[])[]
    }
    readonly layout?: {
      readonly nodeIndex?: readonly number[]
      readonly bounds?: readonly (readonly number[])[]
      readonly styles?: readonly (readonly number[])[]
    }
  }[]
}

/** `DOM.resolveNode` 的返回体。 */
export interface ResolveNodeResult {
  readonly object?: { readonly objectId?: string }
}

/** `DOM.getBoxModel` 的返回体。 */
export interface BoxModelResult {
  readonly model?: { readonly border?: readonly number[]; readonly content?: readonly number[] }
}

/** 截图裁剪区域（CSS 像素，相对文档）。 */
export interface ScreenshotClip {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly scale: number
}

/** 落点命中校验的结果（页面里算完带回来的一小坨描述，`hitTest` 的返回体）。 */
export interface HitTestOutcome {
  /** 目标自身（或其祖先链上最近的可链接者）的绝对 href；不是链接时为 `null`。 */
  href?: string | null
  /** `target` = 落点上就是目标（或其子孙）；`other` = 被别人盖着；`none` = 落点不在视口内。 */
  hit?: 'target' | 'other' | 'none'
  /** 只在 `hit === 'other'` 时带：盖住落点的那个元素的描述。 */
  node?: { role: string; name: string; hint: string } | null
}

/** 视口中心那层浮层的描述（{@link OVERLAY_PROBE_EXPRESSION} 的返回体）。 */
export interface OverlayProbe {
  role: string
  name: string
  hint: string
}

/**
 * 通报两个采集器「这个会话换文档了」。
 *
 * console / network 的缓冲都是按会话累积的，不区分文档时会把上一个页面的日志与请求
 * 一股脑端给模型（报告 S5）。换文档只推进文档序号、不丢数据：`read` / `list` 默认只给
 * 当前文档的，被遮掉多少条如实报告。
 */
export function noteDocumentChange(session: SessionState): void {
  session.consoleCollector.noteNavigation()
  session.networkCollector.noteNavigation()
}
