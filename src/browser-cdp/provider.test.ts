import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserError } from '../browser/types.ts'
import type { BrowserSnapshot } from '../browser/types.ts'
import { scriptInput } from '../browser/script-input.ts'
import { METRICS_ENV, StaleRefMetrics } from './metrics.ts'
import { CdpBrowserProvider } from './provider.ts'
import type { BrowserHolder } from './provider.ts'
import { PAGE_DOCUMENT_STATE_KEY } from './state.ts'
import { CdpConnection } from './protocol.ts'
import type { CdpSocket, CdpTarget, CdpTransport, CdpVersion, CdpWindowInputRevoked, CdpWindowTicket } from './protocol.ts'
import type { AxNode } from './snapshot.ts'
import type { PageObservation } from './page-observation.ts'
import { PageNodes } from './page-nodes.ts'

/** 造一个尺寸正确的极小 PNG（只填签名 + IHDR，够 `pngDimensions` 读宽高）。 */
function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

/** 一个可编程的假 Chrome：按方法名回结果，并记录收到的每一条命令。 */
class FakeChrome {
  readonly calls: { method: string; params: Record<string, unknown>; ticket?: CdpWindowTicket | undefined }[] = []
  readonly sockets: FakeSocket[] = []
  readonly closedTargets: string[] = []
  readonly targets: CdpTarget[] = []
  newTabError: BrowserError | undefined
  versionError: BrowserError | undefined
  navigateErrorText: string | undefined
  axeNodes: AxNode[] = []
  page = { url: 'https://example.com/', title: 'Example' }
  /** 当前文档的地址；`Page.navigate` 一被调用就变（模拟导航提交）。 */
  href = 'about:blank'
  png = pngBytes(640, 480)
  readyStateComplete = true
  boxModel: readonly number[] | undefined = [10, 20, 110, 20, 110, 60, 10, 60]
  /** P1：点击是否引发导航（模拟链接点击）。 */
  navigateOnClick = false
  /**
   * P1/P2：点击（或回车）引发导航时，是否同时发 `Page.frameNavigated`。
   *
   * 默认 **true** —— 真导航一定会发这个事件（`scripts/probe-within-document.ts` 实测）。
   * 关掉它只在「只关心地址变化、不关心事件流」的用例里有意义；P2 的去重路径必须开着才测得准。
   */
  navigationEventOnClick = true
  /**
   * P1：设置后，点击的 `mouseReleased` 会「弹出一个新窗口」（模拟 `target=_blank` /
   * `window.open`）。真链路上是宿主 `setWindowOpenHandler` → `openTab` → 通报 → 收编，
   * 这里由测试直接调 `adoptSession` 代替，只弹一次。
   */
  popupOnClick: CdpTarget | undefined
  /** 弹窗发生时的回调；测试用它把新目标收编成会话。 */
  onPopup: ((target: CdpTarget) => void) | undefined
  /**
   * 弹窗「通报」的延迟（毫秒）。**必须大于 0**：真链路上宿主收编是异步的，实测从派发到
   * provider 登记为 min 140 / 中位 152ms。默认 120 就是照着这个量级来的 ——
   * 若同步触发，`click` 的 800ms 轮询与补观测窗口都成了摆设，测试会假绿。
   */
  popupDelayMs = 120
  /**
   * P2：设置后，点击引发一次**同文档软导航**（`history.pushState` / `replaceState` 那一类），
   * 地址换成这个值，并补发 `Page.navigatedWithinDocument`。
   *
   * 这是真机上最常见的一档（Google 结果页每交互一次换一批遥测令牌，§5.1.2 ① 实测 17 次检出里
   * 5 次是纯抖动）。与 `navigateOnClick` 的区别是**文档身份不变** —— 不 replace 文档、
   * `loaderId` 不动，所以走的是 D-19 的「不作废纪元」那一档。
   */
  withinDocumentOnClick: string | undefined
  /** P1：回车是否引发导航（模拟表单提交，报告 S1 的维基搜索）。 */
  navigateOnEnter = false
  /**
   * 前 N 次读页面元信息时把 `title` 报成空串 —— 模拟「文档已提交、`<title>` 还没解析」
   * （报告 S1：press 返回的 title 是空串，调用方据此误判「页没就绪」）。
   */
  titleEmptyReads = 0
  /**
   * 让接下来 N 次 `readPageMeta` **整个读不到**（真实现里空白页 / 已崩溃的页面就是这种情况）：
   * provider 拿到 `undefined`，于是那一次 `publish` 没能为纪元留下粗门依据。
   */
  pageMetaFailReads = 0
  /** P1：wait-hidden 里元素是否还连在文档上。 */
  elementConnected = true
  /**
   * wait(ref_state='hidden')：元素此刻是否「在文档里但不可见」（display:none 等）。
   * 与 `elementConnected` 正交：连着但藏起来了 ≠ 被移除。
   */
  elementHidden = false
  /** 写前门：元素所在**子文档**的地址（null = 元素在顶层文档）。用于验 iframe 不误伤。 */
  frameHref: string | null = null
  /** 写前门：true = 子 frame 跨源，顶层地址读不到（脚本抛 SecurityError → 门没证据）。 */
  crossOriginFrame = false
  /**
   * `Page.getFrameTree` 里主 frame 的 url。缺省 = 与 `page.url` 一致；设成别的值就是在模拟
   * **浏览器进程镜像比 renderer 慢一拍**（导航在飞 / 重定向 / 特权页）。回填纪元地址若误用
   * 这一份，两条同源用例立刻红。
   */
  frameTreeUrl: string | undefined = undefined
  /** P1：wait-text 里页面文本是否包含目标串。 */
  waitTextFound = true
  /**
   * 完成证据基线探针：`readContentBaseline` 读到的正文长度。每次读自增 10，
   * 让「等待前后正文增长」这一事实在夹具里真的发生，而不是靠测试替身自证。
   */
  bodyTextLength = 100
  /** 完成证据基线探针：本轮标记在等待开始前是否已存在（旧轮完成标记场景）。 */
  markerPresentBeforeWait = false
  /** 基线探针读不到（页面空白 / 命令失败）：完成证据必须保守标 unverified。 */
  baselineUnavailable = false
  /** `readScrollTop` 的返回值；undefined = 读不到（探测失败按「省略」处理）。 */
  scrollTopValue: number | undefined = undefined
  /** 模拟 AC-27 `buildContentDistillExpression` 的返回值。 */
  contentDistillResult: unknown = undefined
  /** `until: 'stable'`：每次读 DOM 探针返回的增量（0 = 本窗口安静）。 */
  domMutationDelta = 0
  /**
   * P2：设置后**所有**命令都抛这条消息 —— 模拟 detach 期间 `webContents.debugger` 的
   * 同步失败（`No target available`，`[V16]`）。
   */
  detachError: string | undefined
  /** P2：`Network.getResponseBody` 的返回体。 */
  responseBody = 'pong'
  /** P3：`getBoundingClientRect` 的返回值（locate / click 共用）。 */
  elementRect = { x: 10, y: 20, width: 100, height: 40 }
  /**
   * P3：rect 序列——按调用次序逐个消费，耗尽后回落到 `elementRect`。
   * 模拟 smooth 滚动（CSS `scroll-behavior: smooth`）：`scrollIntoView` 后立即量到的是
   * 滚动前的旧布局，要等动画推进后重测才能看到目标真的进入视口。
   */
  elementRectSequence: { x: number; y: number; width: number; height: number }[] = []
  /** P3：视口尺寸（locate 的 `in_viewport` 与「不带 ref 的 scroll」都要它）；`undefined` 模拟读不到。 */
  viewport: { width: number; height: number } | undefined = { width: 1280, height: 720 }
  /** P3：设置后 `DOM.resolveNode` 抛这条消息（模拟节点已被销毁）。 */
  resolveNodeError: string | undefined
  /** P2：设置后，含 `throw` 的表达式返回 `exceptionDetails`（异常文本）。 */
  evaluateThrows: string | undefined
  /**
   * B1-d：落点命中校验（`elementFromPoint`）的返回值。
   *
   * 缺省是「命中目标」—— 正常页面上没有浮层盖住目标中心。改成 `other` 就是模拟登录浮层 /
   * fixed 遮罩；设成 `undefined` 模拟**查不出来**（跨源 / CSP 拦下 evaluate），用来验
   * 命中校验失败时**不许把 click 打成失败**。
   */
  hitTest: { hit: 'target' | 'other' | 'none'; href?: string | null; node?: { role: string; name: string; hint: string } | null } | undefined
    = { hit: 'target', href: null, node: null }
  /** 点击目标是 disabled / aria-disabled。 */
  elementDisabled = false
  /** fill 的 select 分支没有匹配项。 */
  fillSelectMiss = false
  /** 页面填写函数的返回值。缺省仍按富文本/普通输入区分。 */
  fillOutcome: string | undefined = undefined
  /** B1-e：`Input.dispatchMouseEvent` 的 `mouseWheel` 是否回包（Electron 上实测不回）。 */
  wheelAcks = true
  /**
   * B5-d：`Runtime.evaluate` 是否**永不回包** —— 模拟用户在页面里跑了一个永不落定的
   * Promise（等一个不会来的事件 / `await` 了被拦的 fetch）。用来验「调用方给的
   * `timeoutMs` 真的把等待压短了」，而不是靠读 mock 参数自证。
   */
  hangEvaluate = false
  /** 设置后 Runtime.evaluate 延迟回包，检验调用方 deadline 是否先结束等待。 */
  delayEvaluateMs = 0
  /** execute(ref) 的入口节点检查结果。 */
  executeTargetFacts: { isElement: boolean; connected: boolean; mainDocument: boolean; nodeType: number } = {
    isElement: true, connected: true, mainDocument: true, nodeType: 1,
  }
  /** execute(ref) 用户包装函数返回的信封。 */
  executeElementEnvelope: unknown = { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' }
  /** execute(ref) 包装函数抛错（CDP exceptionDetails）。 */
  executeElementThrows: string | undefined
  /** execute(ref) 包装函数永不回包。 */
  executeElementHang = false
  /** execute(ref) 包装函数延迟回包。 */
  executeElementDelayMs = 0
  /** execute(ref) 执行期间页面跳到该地址。 */
  executeElementNavigateTo: string | undefined
  /** DOM.resolveNode 永不回包（验解析阶段超时）。 */
  hangResolveNode = false
  /** execute(ref) 包装函数被调用的次数（含超时后仍会跑到的调用）。 */
  executeElementCalls = 0
  /**
   * B1-e：transport 报的「前台标签」；`undefined` = 这个 provider 答不出（外部 Chrome）。
   *
   * 缺省**不挂**这两个能力 —— 既有的 tabs 用例正是在验「没有 activate 能力时报
   * `BROWSER_NOT_IMPLEMENTED`」与「答不出前台时清单不带 active」，默认挂上会把它们全打红。
   * 要测 scroll 的前台处理，用例自己显式设。
   */
  activeTargetId: string | undefined = undefined
  /** B1-e：transport 有没有把标签切到前台的能力（缺省没有，理由同上）。 */
  canActivate = false
  /** B1-e：被切到前台的 targetId 流水。 */
  readonly activateCalls: string[] = []
  /**
   * L2（2026-10-08）：页面级 `document.visibilityState`；`undefined` = 不挂这条
   * evaluate 分支（保持既有用例「读不到可见性」的形状）。
   */
  visibilityState: string | undefined = undefined
  /** 挑战探针事实。缺省是「没发现」，避免每张快照都变成探测失败。 */
  challengeFacts: Record<string, unknown> | undefined = undefined
  /** L2：activateTarget 成功后 visibilityState 变成什么；`undefined` = 激活不改可见性。 */
  visibilityAfterActivate: string | undefined = undefined
  /** B2-d：视口中心浮层探测的返回值；`null` = 没有浮层。 */
  overlay: { role: string; name: string; hint: string } | null = null
  /**
   * B2-b：`Page.getNavigationHistory` 的返回体。
   * 默认只有一条历史 —— 于是 `back` / `forward` 都落在尽头，测试想验成功路径要自己铺栈。
   */
  history: { currentIndex: number; entries: { id: number; url: string }[] } = {
    currentIndex: 0,
    entries: [{ id: 1, url: 'https://example.com/' }],
  }
  /** B2-b：`Page.reload` 被调用了几次。 */
  reloadCount = 0
  /**
   * `webpage_fill` 的目标是不是 `contenteditable`（模拟 AI 问答页的富文本输入框）。
   * 真实现里由页面内的 `isContentEditable` 判定，provider 据此改走 `Input.insertText`。
   */
  fillEditable = false
  /** 主 frame 文档身份；`Page.getFrameTree` 按需读取。 */
  loaderId = 'loader-1'
  navigationLoader?: string
  /** `DOM.resolveNode` 对这些 backendNodeId 返回空对象（节点已死）。 */
  missingBackendNodeIds = new Set<number>()
  /**
   * `DOMSnapshot.captureSnapshot` 的布局盒。默认把 PAGE_TREE 里的节点都放进视口，
   * 区域测试会改成「一个在屏内、一个在屏外」。
   */
  layoutBoxes: { backendNodeId: number; bounds: number[] }[] = [
    { backendNodeId: 7, bounds: [0, 0, 200, 40] },
    { backendNodeId: 8, bounds: [0, 50, 200, 30] },
    { backendNodeId: 9, bounds: [0, 90, 200, 30] },
  ]
  layoutMetricsOverride: unknown
  /**
   * 动作后默认区域观察（2026-10-18）：假页面里「被操作元素所在区块」的 backendNodeId。
   * `null` = 页面脚本返回 null（元素已脱离文档 / 没有块级祖先）；`undefined` = 不挂这条脚本，
   * `callFunctionOn` 走兜底分支（既不返回 objectId，provider 就回退全页）。
   */
  enclosingBackendNodeId: number | null | undefined = undefined
  /** 设了就用它回答 `DOMSnapshot.captureSnapshot`：区块子树要找真实父子关系。 */
  domTree: { backendNodeId: number[]; parentIndex: number[]; nodeName?: number[] } | undefined
  /** 子树读取阶段的协议错误；与前置 objectId 描述分开，验证读取失败的分类。 */
  subtreeError: string | undefined
  /**
   * 窗口输入权（并发网页操作方案 §4）：transport 有没有这个能力面。缺省**不挂** ——
   * 外部 Chrome 就是这个形状（没有共享窗口概念，不宣称窗口级隔离保护），既有用例
   * 正是在验「没有输入权保护时照旧派发」。要测临界区的用例自己显式打开。
   */
  windowInputEnabled = false
  /**
   * 页面是否确认「输入帧已就绪」（双 requestAnimationFrame 探测）。false = 可见但还没准备
   * 好输入帧的 Electron 新视图 —— provider 必须在派发前拒绝，不能先量点再打空。
   */
  inputFrameReady = true
  /** true = 只让「等输入帧」那条 evaluate 永不回包（验等待期取消/超时，不影响其它读）。 */
  hangInputFrames = false
  /** false = 模拟排队超时：acquire 回 `undefined`（宿主没在预算内颁票）。 */
  windowInputGrantsTicket = true
  /** true = 模拟人工持有前台：acquire 抛 `BROWSER_WINDOW_HUMAN_FOREGROUND`。 */
  windowInputHumanForeground = false
  /** true = acquire 返回手工控制的 promise（测试精确控制「票何时到」，见 `windowInputPending`）。 */
  windowInputDeferredAcquire = false
  /** 每条 CDP 命令处理前的钩子 —— 测试用它把「宿主撤销通报」搭在临界区中段。 */
  onCall: ((method: string, params: Record<string, unknown>) => void) | undefined
  /** 输入权申请流水（按申请次序）。 */
  readonly windowInputAcquires: { tabId: string; requestId: string; budgetMs: number }[] = []
  /** 宿主自动颁出的票据流水（按颁出次序；超时与手工 acquire 不进这里）。 */
  readonly windowInputGranted: CdpWindowTicket[] = []
  /** 已释放的 ticketId 流水。 */
  readonly windowInputReleases: string[] = []
  /** 已取消的 requestId 流水。 */
  readonly windowInputCancels: string[] = []
  /** `resolveBlocked` 调用流水。 */
  readonly windowInputResolved: { ticketId: string; evidence: string }[] = []
  /** 手工 acquire 的 resolve 钩子（按申请次序；带 requestId 便于按申请精确颁票）。 */
  readonly windowInputPending: { requestId: string; resolve: (ticket: CdpWindowTicket | undefined) => void }[] = []
  /** `newTab` 收到的票上下文流水（`undefined` = 无票建标签）。 */
  readonly newTabTickets: (CdpWindowTicket | undefined)[] = []
  /** 宿主撤销通报的订阅者（provider 构造时注册；测试触发它模拟人工接管）。 */
  windowInputRevokedListener: ((revoked: CdpWindowInputRevoked) => void) | undefined

  /** 记录一条命令并给出它的结果。 */
  handle(socket: FakeSocket, method: string, params: Record<string, unknown>): unknown {
    if (this.detachError !== undefined) throw new Error(this.detachError)
    this.onCall?.(method, params)
    this.calls.push({ method, params, ticket: socket.ticket })
    switch (method) {
      case 'Page.enable':
      case 'Runtime.enable':
      case 'Log.enable':
      case 'Network.enable':
        return {}
      case 'Runtime.evaluate': {
        const expression = String(params['expression'])
        if (this.contentDistillResult !== undefined && expression.includes('minTextareaChars')) {
          return { result: { value: this.contentDistillResult } }
        }
        if (expression.includes('requestAnimationFrame')) return { result: { value: this.inputFrameReady } }
        // L2：页面级可见性。只在夹具显式挂上时才应答 —— 缺省走兜底对象，
        // provider 的 readVisibilityState 对非字符串返回 undefined（不做无证据拒绝）。
        if (expression === 'document.visibilityState' && this.visibilityState !== undefined) {
          return { result: { value: this.visibilityState } }
        }
        // B2-d：视口中心浮层探测。判据串 `elementFromPoint` 只有这条脚本里有；
        // 缺省 `null` = 没有浮层。
        if (expression.includes('elementFromPoint')) {
          return { result: { value: this.overlay } }
        }
        // 表达式抛错 / 被 await 的 Promise reject：CDP 走 `exceptionDetails`，不是协议错误。
        if (this.evaluateThrows !== undefined && expression.includes('throw')) {
          return {
            result: { type: 'object', subtype: 'error' },
            exceptionDetails: { text: 'Uncaught (in promise)', exception: { description: this.evaluateThrows } },
          }
        }
        // 导航判据里带 `ready:`；`readPageMeta` 也读 location.href，但没有这个键。
        if (expression.includes('ready:')) {
          return {
            result: {
              value: JSON.stringify({ ready: this.readyStateComplete, href: this.href }),
            },
          }
        }
        // 等待前/后的正文基线探针（完成证据）：与 wait-text 的命中探针都含 innerText，
        // 但返回体是 {length, textPresent}，必须先认出来，否则基线会恒为「读不到」。
        if (expression.includes('textPresent')) {
          if (this.baselineUnavailable) return { result: { value: true } }
          const length = this.bodyTextLength
          this.bodyTextLength += 10
          return { result: { value: { length, textPresent: this.markerPresentBeforeWait } } }
        }
        if (expression.includes('innerText')) {
          return { result: { value: this.waitTextFound } }
        }
        if (expression.includes('scrollingElement') && this.scrollTopValue !== undefined) {
          return { result: { value: this.scrollTopValue } }
        }
        if (expression === '1 + 1') {
          return { result: { value: 2 } }
        }
        if (expression.includes('innerWidth')) {
          return { result: { value: { ...this.viewport } } }
        }
        if (expression.includes('readyState')) {
          return { result: { value: this.readyStateComplete } }
        }
        if (expression.includes('__dsh_mut_installed')) {
          return { result: { value: true } }
        }
        if (expression.includes('__dsh_mut_count')) {
          return { result: { value: this.domMutationDelta } }
        }
        if (expression.includes('__dshChallengeProbe')) {
          return {
            result: {
              value: this.challengeFacts ?? {
                mark: '__dshChallengeProbe',
                iframes: [],
                nodes: [],
                scripts: [],
                text: '',
                inputs: [],
              },
            },
          }
        }
        // 读页面元信息：先按 `titleEmptyReads` 把标题报成空串，再给真实值。
        // `readPageMeta` 是唯一读 `document.title` 的表达式，所以按它来定点失败。
        if (this.pageMetaFailReads > 0 && expression.includes('document.title')) {
          this.pageMetaFailReads -= 1
          return { result: {} }
        }
        if (this.titleEmptyReads > 0) {
          this.titleEmptyReads -= 1
          return { result: { value: { url: this.page.url, title: '' } } }
        }
        return { result: { value: { url: this.page.url, title: this.page.title } } }
      }
      case 'Runtime.callFunctionOn': {
        const fn = String(params['functionDeclaration'])
        if (fn.includes('mainDocument') && fn.includes('isElement')) {
          return { result: { value: { ...this.executeTargetFacts } } }
        }
        if (fn.includes('__dshAsyncFunction')) {
          this.executeElementCalls += 1
          if (this.executeElementNavigateTo !== undefined) {
            this.href = this.executeElementNavigateTo
            this.page = { url: this.executeElementNavigateTo, title: 'Navigated' }
          }
          if (this.executeElementThrows !== undefined) {
            return {
              result: { type: 'object', subtype: 'error' },
              exceptionDetails: { text: 'Uncaught (in promise)', exception: { description: this.executeElementThrows } },
            }
          }
          return { result: { value: this.executeElementEnvelope } }
        }
        // 动作后默认区域观察：页面脚本交回「被操作元素所在的区块」这个**节点**。
        // 判据 `enclosingBlock` 是该脚本独有的局部变量名；放最前面，避免被下面的兜底吃掉。
        if (fn.includes('enclosingBlock')) {
          return this.enclosingBackendNodeId === undefined || this.enclosingBackendNodeId === null
            ? { result: { value: null } }
            : { result: { objectId: 'obj-enclosing', subtype: 'node' } }
        }
        // wait(ref_state='hidden') 的等待条件：成功 = 元素还连着文档且已不可见。
        // 脚本里含 `checkVisibility`（与其它 wait 探测共用串没有），先于 isConnected 分支判。
        if (fn.includes('checkVisibility') && fn.includes('isConnected') && fn.includes('return false')) {
          return { result: { value: this.elementConnected && this.elementHidden } }
        }
        // wait 超时后的三态探测（项 2）：`laidOut` 是该脚本独有的局部变量名 ——
        // 返回 'removed' / 'visible' / 'hidden' 字符串，不是 boolean。
        if (fn.includes('getBoundingClientRect') && fn.includes('laidOut')) {
          if (!this.elementConnected) return { result: { value: 'removed' } }
          const rect = this.elementRectSequence[0] ?? this.elementRect
          const laidOut = rect.width > 0 && rect.height > 0 && !this.elementHidden
          return { result: { value: laidOut ? 'visible' : 'hidden' } }
        }
        if (fn.includes('__dshMarkBox')) {
          return {
            result: {
              value: {
                mark: '__dshMarkBox',
                ...this.elementRect,
                occluded: false,
                viewportWidth: this.viewport?.width ?? 1280,
                viewportHeight: this.viewport?.height ?? 720,
              },
            },
          }
        }
        if (fn.includes('__dshFill')) {
          if (this.fillOutcome !== undefined) return { result: { value: this.fillOutcome } }
          if (this.fillSelectMiss) return { result: { value: 'select-miss' } }
          return { result: { value: this.fillEditable ? 'editable' : 'value' } }
        }
        if (fn.includes('getBoundingClientRect')) {
          const next = this.elementRectSequence.shift()
          const rect = next ?? this.elementRect
          return {
            result: {
              value: {
                ...rect,
                viewportWidth: this.viewport?.width,
                viewportHeight: this.viewport?.height,
              },
            },
          }
        }
        if (fn.includes('!this.isConnected')) {
          // wait-hidden 的判据：true = 元素已从文档移除。
          return { result: { value: !this.elementConnected } }
        }
        if (fn.includes('connected:')) {
          // 写前门（方案 §5.1）：一次往返读回「顶层文档地址 + 元素还在不在文档里」。
          // 判据用 `connected:`（对象字面量的键，只有门的脚本里有）而不是 `location.href` ——
          // 分支是首个命中即返回，用共用串的话重排一次就会让门拿到 boolean 而静默放行。
          // 地址按脚本**实际读的是哪个 window** 给，三条退路都必须能变红：
          //   · 读 `window.top` 且兜了异常 → 跨源回 null（没证据），同源回顶层地址
          //   · 读 `window.top` 却没兜异常 → 整个调用没有返回值，两道门一起静默
          //   · 只读 `location.href` → 拿到子文档地址，于是「iframe 误杀」一旦复发必然红
          const readsTop = fn.includes('window.top')
          if (this.crossOriginFrame && readsTop && !fn.includes('try')) return { result: {} }
          const url = readsTop
            ? (this.crossOriginFrame ? null : this.page.url)
            : this.frameHref ?? this.page.url
          return { result: { value: { url, connected: this.elementConnected } } }
        }
        if (fn.includes('isConnected')) {
          // locate 的守卫判据：true = 元素还连在文档上。
          return { result: { value: this.elementConnected } }
        }
        if (fn.includes('aria-disabled')) {
          return { result: { value: this.elementDisabled ? 'disabled' : 'ok' } }
        }
        if (fn.includes('SELECT') && this.fillSelectMiss) {
          return { result: { value: 'select-miss' } }
        }
        if (fn.includes('isContentEditable')) {
          // fill 的分支判定：'editable' = 富文本（调用方随后发 Input.insertText）。
          return { result: { value: this.fillEditable ? 'editable' : 'value' } }
        }
        if (fn.includes('dispatchEvent')) {
          return { result: { value: true } }
        }
        // B1-d：落点命中校验。判据串取 `elementFromPoint` —— 它是这条脚本独有的，
        // 夹在 `getBoundingClientRect`（取 rect）之后、兜底之前，顺序动一下就会掉到兜底分支。
        if (fn.includes('elementFromPoint')) {
          return { result: { value: this.hitTest } }
        }
        // focus() 之类没有返回值。
        return { result: { value: undefined } }
      }
      case 'Accessibility.getFullAXTree':
        return { nodes: this.axeNodes }
      case 'Accessibility.getPartialAXTree': {
        const backend = Number(params['backendNodeId'])
        const start = this.axeNodes.find(node => node.backendDOMNodeId === backend)
        if (start === undefined) return { nodes: [] }
        const byId = new Map(this.axeNodes.map(node => [node.nodeId, node]))
        const collected: AxNode[] = []
        const walk = (node: AxNode): void => {
          collected.push(node)
          for (const childId of node.childIds ?? []) {
            const child = byId.get(childId)
            if (child !== undefined) walk(child)
          }
        }
        walk(start)
        return { nodes: collected }
      }
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame: { id: 'frame-1', loaderId: this.loaderId, url: this.frameTreeUrl ?? this.page.url },
          },
        }
      case 'Page.getLayoutMetrics':
        if (this.layoutMetricsOverride !== undefined) return this.layoutMetricsOverride
        // viewport 可能是 undefined（模拟视口尺寸读不到）：布局度量按缺省视口给。
        return {
          visualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: this.viewport?.width ?? 1280,
            clientHeight: this.viewport?.height ?? 720,
            offsetX: 0,
            offsetY: 0,
            scale: 1,
          },
          layoutViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: this.viewport?.width ?? 1280,
            clientHeight: this.viewport?.height ?? 720,
          },
        }
      case 'DOMSnapshot.captureSnapshot':
        if (this.domTree !== undefined) return { documents: [{ nodes: this.domTree }] }
        return {
          documents: [{
            nodes: { backendNodeId: this.layoutBoxes.map(entry => entry.backendNodeId) },
            layout: {
              nodeIndex: this.layoutBoxes.map((_, index) => index),
              bounds: this.layoutBoxes.map(entry => entry.bounds),
            },
          }],
        }
      case 'Network.getResponseBody':
        return { body: this.responseBody, base64Encoded: false }
      case 'Page.navigate':
        this.href = String(params['url'])
        return this.navigateErrorText === undefined ? { loaderId: this.navigationLoader } : { errorText: this.navigateErrorText }
      // B2-b：历史栈。`navigateToHistoryEntry` 一被调用就换地址，模拟「回退真的发生了」。
      case 'Page.getNavigationHistory':
        return { currentIndex: this.history.currentIndex, entries: this.history.entries }
      case 'Page.navigateToHistoryEntry': {
        const entry = this.history.entries.find(candidate => candidate.id === Number(params['entryId']))
        if (entry !== undefined) {
          this.href = entry.url
          this.page = { url: entry.url, title: 'Navigated' }
        }
        return {}
      }
      case 'Page.reload':
        this.reloadCount += 1
        return {}
      case 'Page.captureScreenshot':
        return { data: Buffer.from(this.png).toString('base64') }
      case 'DOM.resolveNode':
        if (this.resolveNodeError !== undefined) throw new Error(this.resolveNodeError)
        if (this.missingBackendNodeIds.has(Number(params['backendNodeId']))) return {}
        return params['backendNodeId'] === 0 ? {} : { object: { objectId: 'obj-1' } }
      case 'DOM.describeNode':
        if (typeof params['backendNodeId'] === 'number') {
          if (this.subtreeError !== undefined) throw new Error(this.subtreeError)
          const tree = this.domTree
          const start = tree?.backendNodeId.indexOf(params['backendNodeId']) ?? -1
          if (tree === undefined || start < 0) return {}
          const build = (index: number): { backendNodeId: number; children: unknown[] } => ({
            backendNodeId: tree.backendNodeId[index]!,
            children: tree.parentIndex.flatMap((parent, child) => parent === index ? [build(child)] : []),
          })
          return { node: build(start) }
        }
        // 区块节点的 objectId → backendNodeId（动作后默认区域观察的唯一目的）。
        return this.enclosingBackendNodeId === undefined || this.enclosingBackendNodeId === null
          ? {}
          : { node: { backendNodeId: this.enclosingBackendNodeId } }
      case 'DOM.getBoxModel':
        return this.boxModel === undefined ? {} : { model: { border: [...this.boxModel] } }
      case 'DOM.releaseObject':
        return {}
      case 'DOM.enable':
        return {}
      case 'Overlay.enable':
        return {}
      case 'Overlay.highlightNode':
        return {}
      case 'Overlay.hideHighlight':
        return {}
      case 'Input.dispatchMouseEvent':
        // 模拟「点在链接上会导航」：点击落点一变，地址跟着变。
        if (this.navigateOnClick && params['type'] === 'mouseReleased') {
          this.href = 'https://example.com/next'
          this.page = { url: 'https://example.com/next', title: 'Next' }
          // 真导航**一定**会发 `Page.frameNavigated`（`scripts/probe-within-document.ts` 实测），
          // 而 provider 的脏累加器搭在这条事件流上 —— 不补这一条，P2 的去重路径就是假绿。
          if (this.navigationEventOnClick) {
            emitCdp(socket, 'Page.frameNavigated', {
              frame: { id: 'frame-1', loaderId: 'loader-2', url: this.page.url },
            })
          }
        }
        // 同文档软导航：地址变了、**文档没换**（`loaderId` 不动），事件走另一条通道。
        if (this.withinDocumentOnClick !== undefined && params['type'] === 'mouseReleased') {
          this.page = { url: this.withinDocumentOnClick, title: this.page.title }
          this.href = this.withinDocumentOnClick
          if (this.navigationEventOnClick) {
            emitCdp(socket, 'Page.navigatedWithinDocument', {
              frameId: 'frame-1',
              url: this.withinDocumentOnClick,
            })
          }
        }
        // 模拟「这点开了一个新窗口」：与导航可以同时发生（脚本里两者并发）。
        if (this.popupOnClick !== undefined && params['type'] === 'mouseReleased') {
          const target = this.popupOnClick
          this.popupOnClick = undefined
          const fire = (): void => { this.onPopup?.(target) }
          if (this.popupDelayMs > 0) setTimeout(fire, this.popupDelayMs)
          else fire()
        }
        return {}
      case 'Input.dispatchKeyEvent':
        if (this.navigateOnEnter && params['type'] === 'keyUp' && params['key'] === 'Enter') {
          this.href = 'https://zh.wikipedia.org/w/index.php?search=Electron'
          this.page = { url: this.href, title: 'Electron (software) - 维基百科，自由的百科全书' }
          if (this.navigationEventOnClick) {
            emitCdp(socket, 'Page.frameNavigated', {
              frame: { id: 'frame-1', loaderId: 'loader-2', url: this.page.url },
            })
          }
        }
        return {}
      case 'Input.insertText':
        return {}
      default:
        throw new Error(`unscripted method ${method}`)
    }
  }

  /** 造一个 transport；`connect` 直接返回一条已建好的连接。 */
  transport(): CdpTransport {
    const chrome = this
    return {
      // B1-e：这两个能力**按需挂上** —— 缺省是「能答前台、也能切」，
      // 测试把它们摘掉就是在模拟「外部 Chrome（答不出前台）」与「切不动前台的 provider」。
      ...chrome.activeTargetId !== undefined
        ? { activeTargetId: (): Promise<string> => Promise.resolve(chrome.activeTargetId as string) }
        : {},
      ...chrome.canActivate
        ? {
            activateTarget: (targetId: string): Promise<void> => {
              chrome.activateCalls.push(targetId)
              if (chrome.visibilityAfterActivate !== undefined) chrome.visibilityState = chrome.visibilityAfterActivate
              return Promise.resolve()
            },
          }
        : {},
      // 窗口输入权能力面（方案 §4）：只有控制真实共享窗口的传输层（Electron 宿主）有它。
      ...chrome.windowInputEnabled
        ? {
            windowInput: {
              acquire: (request: { tabId: string; requestId: string; budgetMs: number }): Promise<CdpWindowTicket | undefined> => {
                chrome.windowInputAcquires.push({
                  tabId: request.tabId,
                  requestId: request.requestId,
                  budgetMs: request.budgetMs,
                })
                if (chrome.windowInputHumanForeground) {
                  return Promise.reject(new BrowserError(
                    '窗口前台由人工使用。等待输入权已到期，动作未派发，候补已移除；请等待人工交还或主动切到 agent 标签，不要自动切走人工页面。',
                    'BROWSER_WINDOW_HUMAN_FOREGROUND',
                    { dispatchState: 'not_dispatched' },
                  ))
                }
                if (chrome.windowInputDeferredAcquire) {
                  return new Promise<CdpWindowTicket | undefined>((resolve) => {
                    // 颁票即离队（宿主放行后不再算候补）—— 与真调度器 startNext 的形状一致。
                    const entry = {
                      requestId: request.requestId,
                      resolve: (ticket: CdpWindowTicket | undefined): void => {
                        const index = chrome.windowInputPending.indexOf(entry)
                        if (index >= 0) chrome.windowInputPending.splice(index, 1)
                        resolve(ticket)
                      },
                    }
                    chrome.windowInputPending.push(entry)
                  })
                }
                if (!chrome.windowInputGrantsTicket) return Promise.resolve(undefined)
                const ticket: CdpWindowTicket = {
                  ticketId: `ticket-${String(chrome.windowInputGranted.length + 1)}`,
                  requestId: request.requestId,
                  tabId: request.tabId,
                  epoch: 1,
                  controlEpoch: 0,
                  selectEpoch: 0,
                  acquiredAt: Date.now(),
                }
                chrome.windowInputGranted.push(ticket)
                return Promise.resolve(ticket)
              },
              release: (ticketId: string): Promise<void> => {
                chrome.windowInputReleases.push(ticketId)
                return Promise.resolve()
              },
              cancel: (ticketIdOrRequestId: string): Promise<{ status: string; stage: string }> => {
                chrome.windowInputCancels.push(ticketIdOrRequestId)
                return Promise.resolve({ status: 'cancelled', stage: 'queued' })
              },
              resolveBlocked: (ticketId: string, evidence: 'settled' | 'endpoint-destroyed'): Promise<boolean> => {
                chrome.windowInputResolved.push({ ticketId, evidence })
                return Promise.resolve(true)
              },
              onRevoked: (listener: (revoked: CdpWindowInputRevoked) => void): Promise<() => void> => {
                chrome.windowInputRevokedListener = listener
                return Promise.resolve(() => { chrome.windowInputRevokedListener = undefined })
              },
            },
          }
        : {},
      version: (): Promise<CdpVersion> => chrome.versionError !== undefined
        ? Promise.reject(chrome.versionError)
        : Promise.resolve({ browser: 'Chrome/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/x' }),
      list: (): Promise<readonly CdpTarget[]> => Promise.resolve(chrome.targets),
      newTab: (url: string, _signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<CdpTarget> => {
        if (chrome.newTabError !== undefined) return Promise.reject(chrome.newTabError)
        chrome.newTabTickets.push(ticket)
        const target: CdpTarget = {
          id: `tab-${chrome.targets.length + 1}`,
          type: 'page',
          url,
          title: '',
          webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/tab-${chrome.targets.length + 1}`,
        }
        chrome.targets.push(target)
        return Promise.resolve(target)
      },
      closeTarget: (targetId: string): Promise<void> => {
        chrome.closedTargets.push(targetId)
        return Promise.resolve()
      },
      connect: (): Promise<CdpConnection> => {
        const socket = new FakeSocket(chrome)
        chrome.sockets.push(socket)
        return Promise.resolve(new CdpConnection(socket))
      },
    }
  }
}

/** 收到命令就排队回一条结果的假 socket。 */
class FakeSocket implements CdpSocket {
  closed = false
  /** 当前票上下文：provider 临界区内 `setWindowTicket` 设的，随每条命令记进 `calls`。 */
  ticket: CdpWindowTicket | undefined
  private readonly handlers = new Map<string, ((event: unknown) => void)[]>()

  constructor(private readonly chrome: FakeChrome) {}

  /** provider 侧临界区凭证的落点（`CdpConnection.setWindowTicket` 委托到这里）。 */
  setWindowTicket(ticket: CdpWindowTicket | undefined): void {
    this.ticket = ticket
  }

  send(data: string): void {
    const request = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> }
    const params = request.params ?? {}
    // B1-e：`wheelAcks=false` 时在**记下命令之后**故意不回包 —— 模拟 Electron / 后台标签上
    // `mouseWheel` 石沉大海。命令必须照样记进 `calls`（断言「已投递」靠它）。
    if (request.method === 'Input.dispatchMouseEvent' && params['type'] === 'mouseWheel'
      && !this.chrome.wheelAcks) {
      this.chrome.handle(this, request.method, params)
      return
    }
    // B5-d：`hangEvaluate=true` 时 `Runtime.evaluate` 同样「记下命令、绝不回包」——
    // 实测就是永不 settle 的 Promise 的表现（V44）。
    if (request.method === 'Runtime.evaluate' && (this.chrome.hangEvaluate
      || (this.chrome.hangInputFrames && String(params['expression']).includes('requestAnimationFrame')))) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Runtime.evaluate' && this.chrome.delayEvaluateMs > 0) {
      setTimeout(() => {
        if (this.closed) return
        const result = this.chrome.handle(this, request.method, params)
        this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
      }, this.chrome.delayEvaluateMs)
      return
    }
    if (request.method === 'DOM.resolveNode' && this.chrome.hangResolveNode) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Runtime.callFunctionOn'
      && String(params['functionDeclaration']).includes('__dshAsyncFunction')
      && (this.chrome.executeElementHang || this.chrome.executeElementDelayMs > 0)) {
      const result = this.chrome.handle(this, request.method, params)
      if (this.chrome.executeElementDelayMs > 0) {
        setTimeout(() => {
          if (this.closed) return
          this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
        }, this.chrome.executeElementDelayMs)
      }
      return
    }
    // 用微任务回消息，保持与真实 WebSocket 一致的「先发后收」时序。
    queueMicrotask(() => {
      if (this.closed) return
      try {
        const result = this.chrome.handle(this, request.method, params)
        this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
      } catch (error: unknown) {
        this.dispatch('message', {
          data: JSON.stringify({ id: request.id, error: { code: -32601, message: (error as Error).message } }),
        })
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.dispatch('close', {})
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(listener)
    this.handlers.set(type, list)
  }

  /** 触发一个入站事件。 */
  dispatch(type: string, event: unknown): void {
    for (const listener of [...this.handlers.get(type) ?? []]) listener(event)
  }
}

/**
 * 把 protected 的 `adoptSession` 露出来，模拟宿主「弹窗转标签」链路的最后一跳
 * （`ElectronBrowserProvider.ensureTabOpenedChannel` 收到 `{type:'opened'}` 就是这么调的）。
 */
class AdoptableProvider extends CdpBrowserProvider {
  /** `opener` 省略 = 无受控父标签（宿主标签条「+」开的页面），归属不继承。 */
  adopt(target: CdpTarget, opener?: string): Promise<unknown> {
    return this.adoptSession(target, opener)
  }
}

/** 一个刚被页面弹出来的新标签页（`webSocketDebuggerUrl` 在假 transport 里没用途）。 */
function popupTarget(): CdpTarget {
  return {
    id: 'popup-9',
    type: 'page',
    url: 'https://example.com/hot-5',
    title: '热搜第五条',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/popup-9',
  }
}

/** 一页常见的可访问性树：一个标题 + 一个输入框 + 一个按钮。 */
const PAGE_TREE: AxNode[] = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['2'], ignored: false },
  { nodeId: '2', role: { value: 'heading' }, name: { value: 'Hello' }, ignored: false, backendDOMNodeId: 7 },
  { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Email' }, ignored: false, backendDOMNodeId: 8 },
  { nodeId: '4', role: { value: 'button' }, name: { value: 'Submit' }, ignored: false, backendDOMNodeId: 9 },
]

/**
 * 两个 section 的页面（动作后默认区块观察用）：backend 20 这块里是「网页对话」
 * （标题 + 输入框 + 发送按钮），backend 30 是页面另一块。默认落点只该是 20 那一块。
 */
const SECTIONED_TREE: AxNode[] = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['2', '6'], ignored: false },
  { nodeId: '2', role: { value: 'section' }, name: { value: '' }, childIds: ['3', '4', '5'], ignored: false, backendDOMNodeId: 20 },
  { nodeId: '3', role: { value: 'heading' }, name: { value: '网页对话' }, ignored: false, backendDOMNodeId: 21 },
  { nodeId: '4', role: { value: 'textbox' }, name: { value: '消息' }, ignored: false, backendDOMNodeId: 22 },
  { nodeId: '5', role: { value: 'button' }, name: { value: '发送' }, ignored: false, backendDOMNodeId: 23 },
  { nodeId: '6', role: { value: 'section' }, name: { value: '' }, childIds: ['7', '8'], ignored: false, backendDOMNodeId: 30 },
  { nodeId: '7', role: { value: 'heading' }, name: { value: '其它章节' }, ignored: false, backendDOMNodeId: 31 },
  { nodeId: '8', role: { value: 'link' }, name: { value: '别处' }, ignored: false, backendDOMNodeId: 32 },
]

/** 与 {@link SECTIONED_TREE} 对应的 DOM 父子关系（`parentIndex` 指向数组下标）。 */
const SECTIONED_DOM = {
  backendNodeId: [1, 20, 21, 22, 23, 30, 31, 32],
  parentIndex: [-1, 0, 1, 1, 1, 0, 5, 5],
}

describe('CdpBrowserProvider', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('opens a blank tab by default and enables the Page domain', async () => {
    const session = await provider.open({})

    expect(session).toEqual({ id: 'tab-1', url: 'https://example.com/', title: 'Example', epoch: 0 })
    expect(chrome.calls.map(call => call.method)).toContain('Page.enable')
    expect(provider.sessionCount).toBe(1)
  })

  it('rejects a blocked URL before creating any tab', async () => {
    await expect(provider.open({ url: 'file:///etc/passwd' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_URL_BLOCKED' }))
    expect(chrome.targets).toHaveLength(0)
  })

  it('does not leave an orphan tab when the websocket cannot be opened', async () => {
    const failing: CdpTransport = {
      ...chrome.transport(),
      connect: () => Promise.reject(new BrowserError('boom', 'BROWSER_ENDPOINT_UNREACHABLE')),
    }
    provider = new CdpBrowserProvider({}, failing)

    await expect(provider.open({})).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_ENDPOINT_UNREACHABLE' }))
    expect(chrome.closedTargets).toEqual(['tab-1'])
    expect(provider.sessionCount).toBe(0)
  })

  it('reports an unreachable endpoint when the tab cannot even be created', async () => {
    chrome.newTabError = new BrowserError('no chrome', 'BROWSER_ENDPOINT_UNREACHABLE')
    await expect(provider.open({})).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_ENDPOINT_UNREACHABLE' }))
    expect(chrome.closedTargets).toEqual([])
  })

  it('reports a clear error when the endpoint refuses to create tabs, instead of hijacking a page', async () => {
    chrome.newTabError = new BrowserError('/json/new responded 500', 'BROWSER_PROTOCOL_ERROR')
    chrome.targets.push({
      id: 'user-tab',
      type: 'page',
      url: 'https://mail.example.com/',
      title: 'Inbox',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/user-tab',
    })

    await expect(provider.open({ url: 'https://example.com/' }))
      .rejects.toThrow(expect.objectContaining({
        code: 'BROWSER_PROTOCOL_ERROR',
        message: expect.stringContaining('refused to create a new tab') as unknown as string,
      }))
    // 用户自己的页面既没被导航、也没被关掉，连接更没建立。
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.navigate')
    expect(chrome.closedTargets).toEqual([])
    expect(chrome.sockets).toHaveLength(0)
    expect(provider.sessionCount).toBe(0)
  })

  it('snapshots into an outline with refs and a fresh epoch', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })

    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(snapshot.epoch).toBe(1)
    expect(snapshot.refs).toEqual([
      { ref: 'e1', role: 'heading', name: 'Hello', anchor: true },
      { ref: 'e2', role: 'textbox', name: 'Email' },
      { ref: 'e3', role: 'button', name: 'Submit' },
    ])
    expect(snapshot.outline).toContain('textbox "Email" [ref=e2]')
    expect(snapshot.outline).toContain('button "Submit" [ref=e3]')
    expect(snapshot.url).toBe('https://example.com/')
    expect(snapshot.truncated).toBe(false)
  })

  it('只读标题锚点拒绝 click/fill/press，三个调用均零输入副作用', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const anchor = snapshot.refs.find(target => target.anchor === true)
    expect(anchor?.name).toBe('Hello')
    if (anchor === undefined) throw new Error('missing read-only anchor')
    const before = chrome.calls.length
    for (const request of [
      { kind: 'click' as const, sessionId: session.id, ref: anchor.ref },
      { kind: 'fill' as const, sessionId: session.id, ref: anchor.ref, value: '拒绝写入' },
      { kind: 'press' as const, sessionId: session.id, ref: anchor.ref, key: 'Enter' },
    ]) {
      await expect(provider.mutate(request)).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_READ_ONLY_ANCHOR' }))
    }
    expect(chrome.calls.slice(before)).toEqual([])
  })

  it('puts an OVERLAY line on top of the outline when something covers the viewport center (B2-d · J1)', async () => {
    await provider.open({})
    // 没有 `role=dialog` 的浮层在 AX 里排在 body 末尾，小 max_lines 会把它整段截掉 ——
    // 于是模型拿到的第一屏看着「可以直接点正文」。这一行就是为了让那种错觉不再可能。
    chrome.overlay = { role: 'div', name: '登录后查看', hint: '#login-modal' }

    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', maxLines: 60 })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const lines = snapshot.outline.split('\n')
    expect(lines[0]).toContain('OVERLAY at viewport center')
    expect(lines[0]).toContain('登录后查看')
    expect(lines[0]).toContain('#login-modal')
    expect(lines[0]).toContain('Raise max_lines')
    // 提示行**不进** find 的检索底稿：它不是一个可操作元素，混进去就是一条 ref 为空的幻影命中。
    expect(snapshot.fullOutline ?? '').not.toContain('OVERLAY')
  })

  it('omits the OVERLAY line when nothing covers the center (反向验证 · 不误报)', async () => {
    await provider.open({})
    chrome.overlay = null

    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    // 误报会骗模型去关一个根本不存在的浮层，比漏报更糟。
    expect(snapshot.outline).not.toContain('OVERLAY')
  })

  it('does not probe for an overlay on a regional snapshot (区域快照只看那一块)', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = full.refs.find(target => target.anchor !== true)?.ref as string
    chrome.overlay = { role: 'div', name: '登录后查看', hint: '#login-modal' }

    const region = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    if (region.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(region.outline).not.toContain('OVERLAY')
  })

  it('动作后区域观察发现无dialog角色的新浮层时回退全页，仍返回浮层与当前引用', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.anchor !== true)!.ref
    chrome.overlay = { role: 'div', name: '新确认浮层', hint: '#confirm' }
    const guarded = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref }, guardGlobal: true })
    if (guarded.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(guarded.scope).toBe('full')
    expect(guarded.outline).toContain('OVERLAY')
    expect(guarded.outline).toContain('新确认浮层')
    expect(guarded.epoch).toBeGreaterThan(full.epoch)
    expect(guarded.outsideRegion).toBeUndefined()
  })

  it('动作后默认区块观察：只回被操作元素所在的 section，区域外条目照常计数，纪元不推进', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const send = full.refs.find(target => target.name === '发送')
    if (send === undefined) throw new Error('missing the send button ref')
    chrome.enclosingBackendNodeId = 20
    chrome.calls.length = 0

    const regional = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: send.ref }, guardGlobal: true,
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.scope).toBe(`ref:${send.ref}`)
    // 区块观察走 adopt：纪元不换，旧 ref 继续可用。
    expect(regional.epoch).toBe(full.epoch)
    expect(regional.outline).toContain('button "发送"')
    expect(regional.outline).toContain('heading "网页对话"')
    // 另一块必须真的没进来 —— 否则「默认区块」只是换了个说法的全页。
    expect(regional.outline).not.toContain('别处')
    expect(regional.outsideRegion).toBeGreaterThan(0)
    expect(chrome.calls.some(call => call.method === 'DOMSnapshot.captureSnapshot')).toBe(false)
    expect(chrome.calls.some(call => call.method === 'DOM.describeNode' && call.params['depth'] === -1 && call.params['pierce'] === true)).toBe(true)
  })

  it('反向：区块解析不出来（元素已被这次动作换掉）时回退全页，观察不算失败', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const send = full.refs.find(target => target.name === '发送')
    if (send === undefined) throw new Error('missing the send button ref')
    // 页面脚本报 null = 点击把元素连同它的块一起换掉了（SPA 重渲染的常态）。
    chrome.enclosingBackendNodeId = null

    const fallback = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: send.ref }, guardGlobal: true,
    })
    if (fallback.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(fallback.scope).toBe('full')
    expect(fallback.scopeReason).toBe('anchor_unavailable')
    expect(fallback.outline).toContain('别处')
    expect(fallback.outsideRegion).toBeUndefined()
  })

  it('等待沿用同一纪元最近成功的显式区域；动作区块不是回复区，不参与继承', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.name === '发送')!.ref
    // 显式 region_ref 是「结果区」，可继承；enclosing 是「被操作元素所在区块」，不可继承。
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    const waited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true })
    expect(waited).toMatchObject({ scope: `ref:${ref}`, epoch: full.epoch, scopeReason: 'inherited_ref' })
    if (waited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(waited.outline).not.toContain('别处')
    chrome.enclosingBackendNodeId = 20
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: ref } })
    const fromActionBlock = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    // 动作区块观察不能覆盖先前的回复区：仍继承显式 ref 区域。
    expect(fromActionBlock).toMatchObject({ scope: `ref:${ref}`, scopeReason: 'inherited_ref' })
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const reset = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    // 全页观察清空继承：不再回整页，改读文档尾部有界区域并说明原因。
    expect(reset).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
  })

  it.each(['No node found for given backend id', 'unknown protocol failure'])('子树读取失败分类：%s', async message => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    chrome.enclosingBackendNodeId = 20
    chrome.subtreeError = message
    const observed = provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: full.refs.find(target => target.name === '发送')!.ref } })
    if (message.startsWith('No node found')) {
      await expect(observed).resolves.toMatchObject({ scope: 'full', scopeReason: 'empty_region' })
    } else {
      await expect(observed).rejects.toMatchObject({ code: 'BROWSER_PROTOCOL_ERROR', message: expect.stringContaining(message) })
    }
  })

  it('等待继承区域在租约/控制权作废后回退全页，旧区域不能跨代次', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    provider.invalidateSession('tab-1')
    const waited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    expect(waited).toMatchObject({ scope: 'full', scopeReason: 'previous_region_expired' })
  })

  it('等待沿用区域时发现全局浮层必须回全页，并清空后续默认区域', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    chrome.overlay = { role: 'div', name: '等待期间出现的确认', hint: '#confirm' }
    const guarded = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true })
    expect(guarded).toMatchObject({ scope: 'full', scopeReason: 'global_overlay' })
    const next = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    expect(next).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
  })

  it('动作区块观察不可继承为回复区，独立 wait 改读文档尾部并说明原因', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    chrome.enclosingBackendNodeId = 20
    const send = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: send } })
    chrome.enclosingBackendNodeId = null
    const waited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true })
    expect(waited).toMatchObject({ scope: 'tail', scopeReason: 'previous_region_is_action_block' })
    if (waited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(waited.scope).not.toBe('full')
    expect(waited.outline.length).toBeGreaterThan(0)
  })

  it('反向：区块在 DOM 里但 AX 侧没有可呈现内容时回退全页，不返回空大纲', async () => {
    await provider.open({})
    chrome.axeNodes = PAGE_TREE
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const field = full.refs.find(target => target.name === 'Email')
    if (field === undefined) throw new Error('missing the textbox ref')
    // 区块（20）在 DOM 里完整存在，但 AX 树里一个节点都不落在这个子树 —— 空区域毫无信息量。
    chrome.domTree = SECTIONED_DOM
    chrome.enclosingBackendNodeId = 20

    const fallback = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: field.ref }, guardGlobal: true,
    })
    if (fallback.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(fallback.scope).toBe('full')
    expect(fallback.outline).toContain('button "Submit"')
  })

  it('region.enclosing 与 region.ref 互斥（拒绝而不是猜一个）', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    await expect(provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { ref: 'e1', enclosing: 'e2' },
    })).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('region.ref snapshot adopts into the current epoch so earlier refs stay usable', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = full.refs.find(target => target.anchor !== true)?.ref as string
    const epoch = full.epoch

    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: 'tab-1',
      region: { ref: first },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.epoch).toBe(epoch)
    expect(regional.outsideRegion).toBeGreaterThanOrEqual(0)
    const later = await provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: first })
    expect(later.kind).toBe('screenshot')
  })

  it('不传 incremental 时不带增量字段；第二次增量只返回变化行，完整大纲仍留给检索', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    if (first.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(first.incrementalMode).toBe('full')
    expect(first.incrementalReason).toBe('no_baseline')
    expect(first.outline).toContain('Submit')

    chrome.axeNodes = chrome.axeNodes.map(node =>
      node.backendDOMNodeId === 9 ? { ...node, name: { value: 'Go' }, properties: [{ name: 'disabled', value: { value: true } }] } : node)
    const second = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    if (second.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(second.incrementalMode).toBe('diff')
    expect(second.outline).toContain('Go')
    expect(second.outline).toContain('disabled')
    expect(second.outline).not.toContain('Hello')
    expect(second.fullOutline).toContain('Hello')
    expect(second.fullOutline).toContain('Go')
    expect(second.refs.map(entry => entry.name)).toEqual(['Go'])
    expect(second.searchRefs?.map(entry => entry.name).sort()).toEqual(['Email', 'Go', 'Hello'])
    const plain = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (plain.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(plain.incrementalMode).toBeUndefined()
    expect(plain.outline).toContain('Hello')
  })

  it('节点大半换掉时增量退回全量', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    chrome.axeNodes = [
      { nodeId: '10', role: { value: 'RootWebArea' }, name: { value: 'Other' }, childIds: ['11'], ignored: false },
      { nodeId: '11', role: { value: 'button' }, name: { value: 'Other' }, ignored: false, backendDOMNodeId: 99 },
    ]
    const rebuilt = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    if (rebuilt.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(rebuilt.incrementalMode).toBe('full')
    expect(rebuilt.incrementalReason).toBe('low_survival')
    expect(rebuilt.outline).toContain('Other')
  })

  it('revalidates a stale ref onto the same number when the document and identity still match', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(target => target.anchor !== true)?.ref as string
    const second = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (second.kind !== 'snapshot') throw new Error('expected a snapshot')
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.epoch).toBe(second.epoch)
    expect(result.restored.map(entry => entry.ref)).toEqual([stale])
    expect(result.failed).toEqual([])
    const shot = await provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale })
    expect(shot.kind).toBe('screenshot')
  })

  it('refuses to bind when the document loaderId changed (反向：跳过文档校验会误绑)', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(target => target.anchor !== true)?.ref as string
    chrome.loaderId = 'loader-2'
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.restored).toEqual([])
    expect(result.failed).toEqual([{ ref: stale, reason: 'document_changed' }])
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    expect(chrome.calls.some(call => call.method === 'DOM.resolveNode' && call.params['backendNodeId'] === 8)).toBe(false)
  })

  it('reports node_gone when resolveNode cannot bind the archived backend id', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(target => target.anchor !== true)?.ref as string
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.missingBackendNodeIds.add(8)

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.failed).toEqual([{ ref: stale, reason: 'node_gone' }])
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('reports identity_mismatch when the live role or name no longer match the archive', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(entry => entry.role === 'button')?.ref as string
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.axeNodes = chrome.axeNodes.map(node =>
      node.backendDOMNodeId === 9 ? { ...node, name: { value: 'Go' } } : node)

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.failed).toEqual([{ ref: stale, reason: 'identity_mismatch' }])
  })

  it('keeps old refs usable after a viewport region snapshot', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    chrome.layoutBoxes = [
      { backendNodeId: 8, bounds: [0, 50, 200, 30] },
      { backendNodeId: 9, bounds: [0, 2000, 200, 30] },
    ]
    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: 'tab-1',
      region: { viewport: true },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.epoch).toBe(full.epoch)
    expect(regional.outline).toContain('Email')
    expect(regional.outline).not.toContain('Submit')
    expect(regional.refs.some(entry => entry.name === 'Submit')).toBe(false)
    expect(regional.outsideRegion).toBe(2)
    const outside = full.refs.find(target => target.name === 'Submit')
    if (outside === undefined) throw new Error('缺少全页中的区域外控件')
    const shot = await provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: outside.ref })
    expect(shot.kind).toBe('screenshot')
  })

  it('snapshots only elements intersecting region.box', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.layoutBoxes = [
      { backendNodeId: 8, bounds: [0, 50, 200, 30] },
      { backendNodeId: 9, bounds: [0, 800, 200, 30] },
    ]
    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: 'tab-1',
      region: { box: { x: 0, y: 780, width: 400, height: 80 } },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.refs.some(entry => entry.name === 'Submit')).toBe(true)
    expect(regional.outline).not.toContain('Email')
    expect(regional.outsideRegion).toBe(2)
  })

  it('高 DPI 下滚动后的视口和 CSS 区域盒与布局快照使用同一坐标系', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.layoutMetricsOverride = {
      cssLayoutViewport: { pageX: 0, pageY: 800, clientWidth: 500, clientHeight: 300 },
      layoutViewport: { pageX: 0, pageY: 1600, clientWidth: 1000, clientHeight: 600 },
    }
    chrome.layoutBoxes = [
      { backendNodeId: 8, bounds: [0, 100, 200, 30] },
      { backendNodeId: 9, bounds: [0, 1700, 200, 30] },
    ]
    for (const region of [{ viewport: true }, { box: { x: 0, y: 800, width: 500, height: 300 } }]) {
      const result = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region })
      if (result.kind !== 'snapshot') throw new Error('expected a snapshot')
      expect(result.outline).toContain('Submit')
      expect(result.outline).not.toContain('Email')
    }
  })

  it('increments the epoch on every snapshot so earlier refs go stale', async () => {
    const session = await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: session.id })
    const second = await provider.observe({ kind: 'snapshot', sessionId: session.id })

    if (second.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(second.epoch).toBe(2)
    // 序号跨 snapshot 连续，因此旧 ref 不可能撞上新元素。
    expect(second.refs.map(ref => ref.ref)).toEqual(['e4', 'e5', 'e6'])
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('同址重载等待新文档，旧文档 complete 不算完成', async () => {
    const session = await provider.open({ url: 'https://example.com/' })
    chrome.navigationLoader = 'loader-new'
    const timer = setTimeout(() => { chrome.loaderId = 'loader-new' }, 30)
    try {
      await provider.navigate({ sessionId: session.id, url: 'https://example.com/' })
      expect(chrome.loaderId).toBe('loader-new')
    } finally { clearTimeout(timer) }
  })

  it('invalidates refs on navigation and fails a stale ref instead of capturing the wrong element', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    const navigated = await provider.navigate({ sessionId: session.id, url: 'https://example.com/next' })
    expect(navigated.epoch).toBe(2)

    const before = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').length
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    // 关键：ref 失效时根本没发截图命令，不可能静默截到别的元素。
    expect(chrome.calls.filter(call => call.method === 'Page.captureScreenshot')).toHaveLength(before)
  })

  it('asks for a snapshot first when a ref is used before any observation', async () => {
    const session = await provider.open({})
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
  })

  it('surfaces a CDP navigation failure', async () => {
    const session = await provider.open({})
    chrome.navigateErrorText = 'net::ERR_NAME_NOT_RESOLVED'

    await expect(provider.navigate({ sessionId: session.id, url: 'https://nope.invalid/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_NAVIGATION_FAILED' }))
  })

  it('reports an unknown session id rather than guessing', async () => {
    await expect(provider.observe({ kind: 'snapshot', sessionId: 'nope' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
    await expect(provider.navigate({ sessionId: 'nope', url: 'https://example.com/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
    await expect(provider.close('nope')).resolves.toBeUndefined()
  })

  it('captures the viewport and reads its size from the PNG header', async () => {
    const session = await provider.open({})
    chrome.png = pngBytes(1280, 720)
    const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id })

    if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')
    expect(shot.width).toBe(1280)
    expect(shot.height).toBe(720)
    expect(shot.mediaType).toBe('image/png')
    expect(shot.ref).toBeUndefined()
    expect(Buffer.from(shot.data)).toEqual(Buffer.from(chrome.png))
  })

  it('captures the full page when asked to go beyond the viewport', async () => {
    const session = await provider.open({})
    await provider.observe({ kind: 'screenshot', sessionId: session.id, fullPage: true })

    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params).toEqual({ format: 'png', captureBeyondViewport: true, fromSurface: true })
  })

  it('clips an element screenshot to the ref box and releases the remote handle', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs[1]?.ref as string

    const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id, ref })
    if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')

    expect(shot.ref).toBe(ref)
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['clip']).toEqual({ x: 10, y: 20, width: 100, height: 40, scale: 1 })
    expect(capture?.params['fromSurface']).toBe(true)
    expect(chrome.calls.map(call => call.method)).toContain('DOM.releaseObject')
  })

  it('视口标注画在副本上，只读标题没有编号', async () => {
    const { encodeRgbaPng } = await import('./png-image.ts')
    chrome.axeNodes = PAGE_TREE
    chrome.png = encodeRgbaPng(1280, 720, new Uint8Array(1280 * 720 * 4).fill(180))
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const anchor = snapshot.refs.find(target => target.anchor === true)
    const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id, marks: true })
    if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')
    expect(shot.marks?.some(mark => mark.ref === anchor?.ref)).toBe(false)
    expect(shot.marks?.map(mark => mark.role).sort()).toEqual(['button', 'textbox'])
    expect(shot.marksDiscarded).toBeUndefined()
    expect(shot.data).not.toEqual(chrome.png)
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['clip']).toBeUndefined()
    expect(capture?.params['captureBeyondViewport']).toBeUndefined()
  })

  it('滚动后元素裁剪使用 CSS 文档坐标，不混入旧设备坐标', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw Error('expected snapshot')
    chrome.layoutMetricsOverride = {
      cssVisualViewport: { pageX: 5, pageY: 800, clientWidth: 500, clientHeight: 300 },
      visualViewport: { pageX: 10, pageY: 1600, clientWidth: 1000, clientHeight: 600 },
    }
    await provider.observe({ kind: 'screenshot', sessionId: session.id, ref: snapshot.refs[1]!.ref })
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['clip']).toEqual({ x: 15, y: 820, width: 100, height: 40, scale: 1 })
  })

  it('fails an element screenshot whose element has no layout box', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    chrome.boxModel = [10, 20, 10, 20, 10, 20, 10, 20]

    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('reports a detached element as a stale ref', async () => {
    const session = await provider.open({})
    // backendNodeId 0 在假 Chrome 里表示「节点已不在文档里」。
    chrome.axeNodes = [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Gone' }, ignored: false, backendDOMNodeId: 0 }]
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')

    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('closes a session once, releasing both the socket and the tab it owns', async () => {
    const session = await provider.open({})
    const socket = chrome.sockets[0] as FakeSocket

    await provider.close(session.id)
    expect(socket.closed).toBe(true)
    expect(chrome.closedTargets).toEqual(['tab-1'])
    expect(provider.sessionCount).toBe(0)

    await expect(provider.close(session.id)).resolves.toBeUndefined()
    expect(chrome.closedTargets).toEqual(['tab-1'])
  })

  it('drops a session whose tab the user closed', async () => {
    const session = await provider.open({})
    expect(provider.sessionCount).toBe(1)

    ;(chrome.sockets[0] as FakeSocket).close()
    await expect(provider.observe({ kind: 'snapshot', sessionId: session.id }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
  })

  it('releases every remaining session on dispose', async () => {
    await provider.open({})
    await provider.open({})
    expect(provider.sessionCount).toBe(2)

    await provider.dispose()
    expect(provider.sessionCount).toBe(0)
    expect(chrome.closedTargets).toEqual(['tab-1', 'tab-2'])
    expect(chrome.sockets.every(socket => socket.closed)).toBe(true)
  })

  it('reports a provider whose endpoint is gone as unavailable once the probe settles', async () => {
    chrome.versionError = new BrowserError('nope', 'BROWSER_ENDPOINT_UNREACHABLE')
    // 拿不准时乐观为真：让 open() 给出「Chrome 没开调试端口」这种可操作的诊断。
    expect(provider.available()).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(provider.available()).toBe(false)
  })

  it('treats a live session as available without probing', async () => {
    chrome.versionError = new BrowserError('nope', 'BROWSER_ENDPOINT_UNREACHABLE')
    const session = await provider.open({})
    expect(session.id).toBe('tab-1')
    expect(provider.available()).toBe(true)
  })
})

describe('CdpBrowserProvider.tabs (P1)', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('lists only the tabs this provider opened, and marks the active one when the transport can tell', async () => {
    await provider.open({ url: 'https://example.com/a' })
    await provider.open({ url: 'https://example.com/b' })

    const plain = await provider.tabs({ kind: 'list' })
    expect(plain.action).toBe('list')
    expect(plain.tabs.map(tab => tab.sessionId)).toEqual(['tab-1', 'tab-2'])
    expect(plain.tabs.some(tab => tab.active === true)).toBe(false)

    // 换一个能回答「谁在前台」的 transport：Electron 宿主就是这个角色。
    const activeChrome = new FakeChrome()
    activeChrome.axeNodes = PAGE_TREE
    const withActiveTransport = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, {
      ...activeChrome.transport(),
      activeTargetId: () => Promise.resolve('tab-1'),
    })
    await withActiveTransport.open({})
    const marked = await withActiveTransport.tabs({ kind: 'list' })
    expect(marked.tabs).toEqual([
      { sessionId: 'tab-1', url: 'https://example.com/', title: 'Example', active: true },
    ])
  })

  it('activates through the transport when supported', async () => {
    await provider.open({})
    const activations: string[] = []
    const activating: CdpTransport = {
      ...chrome.transport(),
      activateTarget: (targetId: string) => {
        activations.push(targetId)
        return Promise.resolve()
      },
    }
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, activating)
    const session = await provider.open({})

    const result = await provider.tabs({ kind: 'activate', sessionId: session.id })
    expect(activations).toEqual([session.id])
    expect(result).toMatchObject({ action: 'activate', sessionId: session.id })
  })

  it('reports BROWSER_NOT_IMPLEMENTED when the transport cannot activate', async () => {
    await provider.open({})
    await expect(provider.tabs({ kind: 'activate', sessionId: 'tab-1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_NOT_IMPLEMENTED' }))
  })

  it('closes a controlled tab through tabs(close) and returns the remaining list', async () => {
    await provider.open({ url: 'https://example.com/a' })
    await provider.open({ url: 'https://example.com/b' })

    const result = await provider.tabs({ kind: 'close', sessionId: 'tab-1' })
    expect(result.action).toBe('close')
    expect(result.tabs.map(tab => tab.sessionId)).toEqual(['tab-2'])
    expect(chrome.closedTargets).toEqual(['tab-1'])
    await expect(provider.observe({ kind: 'snapshot', sessionId: 'tab-1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
  })

  it('never lists or closes tabs it does not own', async () => {
    chrome.targets.push({
      id: 'user-tab',
      type: 'page',
      url: 'https://mail.example.com/',
      title: 'Inbox',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/user-tab',
    })
    await provider.open({})

    const result = await provider.tabs({ kind: 'list' })
    expect(result.tabs.map(tab => tab.sessionId)).toEqual(['tab-2'])

    // 对不认识的 id 语义上等同「没这个会话」：不动它，也不误伤用户自己的页面。
    const closed = await provider.tabs({ kind: 'close', sessionId: 'user-tab' })
    expect(closed.action).toBe('close')
    expect(closed.tabs.map(tab => tab.sessionId)).toEqual(['tab-2'])
    expect(chrome.closedTargets).toEqual([])
  })
})

describe('CdpBrowserProvider.mutate (P1)', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  /** 开会话并 snapshot，返回第一个 ref。 */
  async function firstRef(): Promise<string> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    // heading 现在也发只读锚点（项 3 补正）：可操作测试要的是第一个**非锚点** ref。
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('快照里一个可操作 ref 都没有')
    return first.ref
  }

  /** 开会话并 snapshot，返回第一个 ref **以及它的 role/name**（未导航回执要报这两个）。 */
  async function firstRefWithIdentity(): Promise<{ ref: string; role: string; name: string }> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    // heading 现在也发只读锚点（项 3 补正）：这里要的是第一个**非锚点** ref。
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('快照里一个可操作 ref 都没有')
    return { ref: first.ref, role: first.role, name: first.name }
  }

  /**
   * 这一条命令**是不是写前门**。必须按脚本内容判，不能只看方法名 ——
   * `Runtime.callFunctionOn` 在 click 路径上还用于 `locate` 的 `isConnected`、取 rect、
   * fill 的分支判定等（`provider.ts:941`、`:1504`、`:1635`、`:1665`），
   * 断 `toContain('Runtime.callFunctionOn')` 等于没断。
   */
  const isGateCall = (call: { method: string; params: Record<string, unknown> }): boolean =>
    call.method === 'Runtime.callFunctionOn'
    && String(call.params['functionDeclaration']).includes('location.href')

  it('clicks the element center with real mouse events', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ kind: 'mutation', action: 'click', epoch: 1, navigated: false })

    const presses = chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(presses.map(call => call.params['type'])).toEqual(['mousePressed', 'mouseReleased'])
    expect(presses[0]?.params).toMatchObject({ x: 60, y: 40, button: 'left', clickCount: 1 })
    // 远端对象句柄用完即还。
    expect(chrome.calls.map(call => call.method)).toContain('DOM.releaseObject')
  })

  it('names what was clicked, so a no-navigation result can say what to try next (B2-a · J5)', async () => {
    const { ref, role, name } = await firstRefWithIdentity()
    chrome.hitTest = { hit: 'target', href: 'https://example.com/go', node: null }

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    // 「点了什么」必须跟着回执走：`navigated=false` 时不说目标是谁，模型只能去翻
    // console / network 猜（方案 §6 禁止清单第四条）。
    expect(result.target).toEqual({ role, name, href: 'https://example.com/go' })
  })

  it('rejects an occluded click BEFORE dispatching — zero page side effects (2026-10-07 独立验收)', async () => {
    const ref = await firstRef()
    // 落点上最顶层的是浮层，不是目标 —— 真实场景：登录浮层盖住正文里的外链。
    chrome.hitTest = {
      hit: 'other',
      href: 'https://example.com/go',
      node: { role: 'dialog', name: '登录后查看', hint: '#login-modal' },
    }

    // 旧实现「事件照发、回执如实」：连续三次点击全部 DISPATCHED 给遮罩 —— 被盖按钮的
    // onclick 不该触发却可能被遮罩上的控件误收，页面已被动了。验收要求派发前拒绝。
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_OCCLUDED' }))
    // 拒绝必须发生在派发之前：一次鼠标事件都不许出去。
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
    // 错误文本要点名遮罩与恢复建议，模型才知道下一步是「关浮层」而不是「重试」。
    try {
      await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
      throw new Error('expected the occluded click to be rejected')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).toContain('dialog')
      expect(message).toContain('#login-modal')
      expect(message).toContain('NOT dispatched')
    }
  })

  it('rejects a disabled control before any mouse event', async () => {
    const ref = await firstRef()
    chrome.elementDisabled = true
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      `ref=${ref} is disabled (disabled or aria-disabled="true"). The click was NOT dispatched. `
      + 'Do not report a successful click. Enable the control or choose another one, then take a fresh snapshot.',
    )
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('rejects a dropdown fill that matches no option', async () => {
    const ref = await firstRef()
    chrome.fillSelectMiss = true
    await expect(provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: '丙' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_OPTION_NOT_FOUND' }))
  })

  it('clicks through when the point really is the target (反向验证 · 不误拒)', async () => {
    const ref = await firstRef()
    chrome.hitTest = { hit: 'target', href: null, node: null }

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    // 误拒比漏报更糟：模型会去关一个根本不存在的浮层。命中目标时必须照常派发。
    expect(result).toMatchObject({ action: 'click', navigated: false })
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('still clicks when the hit test itself cannot answer (命中校验失败不许把 click 打成失败)', async () => {
    const ref = await firstRef()
    // 跨源 iframe / CSP 拦下 evaluate 时查不出来。这时宁可放过（无证据不拒绝），
    // 也不许把 click 打成失败 —— 加了新探针反而让点击不可用是最糟的回归。
    chrome.hitTest = undefined

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click', navigated: false })
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('fails a stale ref BEFORE any page command is issued (write-then-check is forbidden)', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await provider.navigate({ sessionId: session.id, url: 'https://example.com/next' })

    for (const kind of ['click', 'fill', 'press', 'scroll'] as const) {
      const before = chrome.calls.length
      const request = kind === 'fill'
        ? { kind, sessionId: session.id, ref, value: 'x' }
        : kind === 'press'
          ? { kind, sessionId: session.id, ref, key: 'Enter' }
          : kind === 'scroll'
            ? { kind, sessionId: session.id, ref, deltaY: 100 }
            : { kind, sessionId: session.id, ref }
      await expect(provider.mutate(request as never))
        .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
      // 关键断言：纪元检查在一切页面命令之前，失败时连一条新命令都没发。
      expect(chrome.calls.slice(before)).toEqual([])
    }

    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('blocks the action when a human navigated the page behind our back (写前门 · 粗门)', async () => {
    const ref = await firstRef()
    // 关键前提：这条路由变化**没**经过 provider —— 人工在页面上点了链接，
    // `backendNodeId` 在 SPA 里根本不重编，所以纪元表和 resolveNode 全都是绿的。
    chrome.page = { url: 'https://example.com/next', title: 'Next' }

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: `ref "${ref}" points at a stale document: the page moved from https://example.com/ `
          + 'to https://example.com/next since the snapshot; the action was NOT dispatched; '
          + 'run webpage_snapshot again',
      }),
    )
    // 「动作没发出」是这道门存在的全部意义：一条输入事件都没派发。
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')

    // 整个纪元已作废：同一个 ref 再用，连一条 CDP 都不会发。
    const afterInvalidate = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    expect(chrome.calls.slice(afterInvalidate)).toEqual([])
  })

  it('blocks the action when the element was detached but the url is unchanged (写前门 · 细门)', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: `the element for ref "${ref}" was removed from the document (the page may have `
          + 're-rendered); the action was NOT dispatched; run webpage_snapshot again',
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')
    // 「不作废纪元」必须真被验到：地址没变，页面上其余 ref 仍然可用，所以把元素放回去之后
    // 同一个号还能走到门并成功派发。若细门也 invalidate()，这里会是「零命令」的 stale 失败
    // （对照上一条用例），那才是真正的判据。
    chrome.elementConnected = true
    const afterGate = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .resolves.toMatchObject({ action: 'click' })
    const retry = chrome.calls.slice(afterGate).map(call => call.method)
    // 精确到「门那一条」：`Runtime.callFunctionOn` 本身在 click 路径上有好几处，断方法名恒真。
    expect(chrome.calls.slice(afterGate).filter(isGateCall)).toHaveLength(1)
    expect(retry).toContain('Input.dispatchMouseEvent')
  })

  it('reports an unacknowledged wheel instead of blocking the tool for 30s (B1-e · J6)', async () => {
    const ref = await firstRef()
    // Electron 上 `Input.dispatchMouseEvent{type:'mouseWheel'}` 实测不回包；
    // 以前它吃的是 `commandTimeoutMs`（30s），一次 scroll 就把 agent 卡满一轮工具超时。
    chrome.wheelAcks = false

    const started = Date.now()
    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })
    const elapsed = Date.now() - started
    expect(result).toMatchObject({ action: 'scroll', unconfirmed: true })
    // 判据：远小于 30s 的协议超时。上限取 5s（2s 等回包 + settle 那一小段）。
    expect(elapsed).toBeLessThan(5_000)
    // **事件确实投递出去了** —— 「未确认」不等于「没发」。
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params['type']))
      .toEqual(['mouseWheel'])
  })

  it('says nothing about being unconfirmed when the wheel does come back (反向验证 · 不误报)', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })
    expect(result.unconfirmed).toBeUndefined()
  })

  it('brings a background tab forward before scrolling (B1-e · 后台标签)', async () => {
    // 前台是别的标签：滚轮只送前台，不切前台就是白滚（而且不会报错，只会沉默地没效果）。
    chrome.activeTargetId = 'tab-2'
    chrome.canActivate = true
    // transport 的「有没有这个能力」在 `transport()` 那一步就定下来了，所以改完必须重建 provider。
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })
    expect(result).toMatchObject({ action: 'scroll' })
    expect(chrome.activateCalls).toEqual(['tab-1'])
  })

  it('refuses to scroll a background tab when the provider cannot activate (B1-e · 明确拒绝)', async () => {
    chrome.activeTargetId = 'tab-2'
    chrome.canActivate = false
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const ref = await firstRef()

    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_NOT_IMPLEMENTED',
        message: expect.stringContaining('is in the background; run webpage_tabs(action=activate'),
      }),
    )
    expect(chrome.activateCalls).toEqual([])
  })

  it('does not touch the foreground when the provider cannot tell which tab is active (B1-e · 能力缺口)', async () => {
    const ref = await firstRef()
    // 外部 Chrome 答不出「谁在前台」：那是能力缺口，不是错误 —— 不许因为查不出来就拒绝滚动。
    chrome.activeTargetId = undefined

    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 }))
      .resolves.toMatchObject({ action: 'scroll' })
    expect(chrome.activateCalls).toEqual([])
  })

  it('blocks the action when DOM.resolveNode itself throws for a reused ref (解析失败 · 节点已消失)', async () => {
    const ref = await firstRef()
    // CDP 对**已消失**的节点是抛 -32000 协议错误，不是「成功返回但缺 objectId」。
    // 这条路径以前只有 `locate` 兜住了（它自己写了一份映射），mutate 与元素截图都漏：
    // 模型收到的是裸的 `CDP error: No node with given id found` —— 既不知道页面变了，
    // 也没有「重拍快照」的指引。真机坐实：`scripts/probe-stale-node.ts`
    //（同 URL 整页刷新后再用旧 ref，同一处代码路径）。
    chrome.resolveNodeError = 'No node with given id found'

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'x' })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: `the element for ref "${ref}" is gone from the document; run webpage_snapshot again`,
      }),
    )
    // 「动作没发出」：一条输入事件都没派发。
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.insertText')
  })

  it('keeps a session-level failure distinct from a stale ref on the mutate path too', async () => {
    const ref = await firstRef()
    // detach（[V16]）是会话级状态，不是 ref 失效 —— 让模型「重拍快照」是错的指引。
    // 与 `locate` 同一分寸：这一条不许被上面那个 catch 吞成 BROWSER_STALE_REF。
    chrome.resolveNodeError = 'No target available'

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_DEBUGGER_DETACHED' }))
  })

  it('reports the same stale ref for an element screenshot whose node is gone (同一口径)', async () => {
    const ref = await firstRef()
    // `elementClip` 以前是**裸调** `DOM.resolveNode` 的第二处 —— 同一个洞的两份拷贝。
    chrome.resolveNodeError = 'Node with given id does not belong to the document'

    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('元素截图拒绝已摘除节点，不发截图命令，并给未派发证明', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false
    const mark = chrome.calls.length
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref }))
      .rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'detached', dispatchState: 'not_dispatched' })
    expect(chrome.calls.slice(mark).some(call => call.method === 'Page.captureScreenshot')).toBe(false)
  })

  it('lets an untouched page through, costing exactly one extra round-trip (零回归)', async () => {
    const ref = await firstRef()
    const before = chrome.calls.length

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click', navigated: false })

    const trace = chrome.calls.slice(before)
    // 门必须在第一个输入事件之前，且整条路径上只此一次（+1 次往返，不是 +2/+3）。
    expect(trace.filter(isGateCall)).toHaveLength(1)
    expect(trace.findIndex(isGateCall)).toBeLessThan(
      trace.findIndex(call => call.method === 'Input.dispatchMouseEvent'),
    )
  })

  it('does not trip the fine gate on wait-hidden — 消失正是它要等的结果 (J2 不误伤)', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false

    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'wait', satisfied: true })
  })

  it('still runs the coarse gate for wait-hidden — 地址变了就不该接着等', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false
    chrome.page = { url: 'https://example.com/next', title: 'Next' }

    await expect(provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: expect.stringContaining('points at a stale document') as unknown as string,
      }),
    )
  })

  it('compares the top document url, so refs inside an iframe are not false positives (J2 不误伤)', async () => {
    const ref = await firstRef()
    // 元素在 iframe 里：它自己那个文档的地址与纪元里那份完全不同。门若读 `location.href`
    // 就会把一次正常点击判成「页面导航了」并作废整张 ref 表。
    chrome.frameHref = 'https://child.example.com/form'

    const before = chrome.calls.length
    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click' })
    expect(chrome.calls.slice(before).map(call => call.method)).toContain('Input.dispatchMouseEvent')
  })

  it('lets an iframe ref through when the top document url is unreadable (跨源 · 没证据就放行)', async () => {
    const ref = await firstRef()
    chrome.crossOriginFrame = true
    chrome.frameHref = 'https://child.example.com/form'

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('keeps the fine gate alive inside a cross-origin iframe — 兜住异常才有 connected 可读', async () => {
    const ref = await firstRef()
    chrome.crossOriginFrame = true
    chrome.frameHref = 'https://child.example.com/form'
    chrome.elementConnected = false

    // 脚本里那个 try/catch 不是为了让粗门多覆盖一档（跨源本来就读不到，照样放行），而是为了让
    // 同一次往返**仍然带回 `isConnected`**。把 try/catch 摘掉，整次调用就没有返回值，两道门一起
    // 静默 —— 这条用例即红。
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({ code: 'BROWSER_STALE_REF' }),
    )
  })

  it('re-arms the coarse gate after revalidate refills the epoch url (堵住「拦一次、永久放行」)', async () => {
    const ref = await firstRef()
    // ① 人工在同一个文档里换路由（SPA：`loaderId` 不变，所以归档四道门放得行）。
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    // ② 模型 revalidate 把同一个号装回来。这一步必须把「恢复当下」的地址补给纪元 ——
    //    `invalidate()` 已经把 `epochUrl` 清空了。
    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [ref] })
    expect(result.restored.map(entry => entry.ref)).toEqual([ref])
    expect(result.failed).toEqual([])

    // ③ 再来一次人工导航：粗门必须**仍然拦得住**。少实参 / 少回填任何一环，纪元地址都是空的，
    //    按「没证据就放行」的纪律这次 click 会直接派发 —— 那正是本用例要消灭的复发形态。
    chrome.page = { url: 'https://example.com/third', title: 'Third' }
    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: expect.stringContaining('points at a stale document') as unknown as string,
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')
  })

  it('refills the epoch url from the SAME source the gate reads, not the frame-tree mirror (J2 不误伤)', async () => {
    const ref = await firstRef()
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    // 浏览器进程侧的 frame tree 还停在旧地址（导航在飞 / 重定向 / 特权页读到 about:blank#blocked）。
    // provider 现在根本不读这一份，所以纪元的基线只能来自 renderer：回填之后地址没再动，
    // 点击**必须放行**。若把回填改回 `Page.getFrameTree` 的 url，这里会变红 —— 一次完全正常的
    // 操作被判成「页面导航了」并作废整个纪元。
    chrome.frameTreeUrl = 'https://example.com/'
    await provider.revalidate({ sessionId: 'tab-1', refs: [ref] })

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .resolves.toMatchObject({ action: 'click' })
    expect(chrome.calls.slice(before).map(call => call.method)).toContain('Input.dispatchMouseEvent')
  })

  it('refills the epoch url even when revalidate restores nothing (publish 没读到地址的纪元)', async () => {
    // 开会话与那次 snapshot 的页面地址都读不到（空白页 / 已崩溃）→ 纪元里的 ref 有效，
    // 但从来没有过粗门依据。
    chrome.pageMetaFailReads = 2
    const ref = await firstRef()

    // revalidate 命中的是**当前表**（`pending` 为空），什么也没恢复 —— 但依据必须照样补上。
    // 少这一环，这个纪元从此永久关掉粗门（下面那次导航会变成静默点错）。
    await provider.revalidate({ sessionId: 'tab-1', refs: [ref] })
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: expect.stringContaining('points at a stale document') as unknown as string,
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')
  })

  it('requires a snapshot before mutating a page the model never observed', async () => {
    const session = await provider.open({})
    const before = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
    expect(chrome.calls.slice(before)).toEqual([])
  })

  it('counts each stale hit into the bucket of the gate that refused it (P0 取数)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-p0-'))
    const saved = process.env[METRICS_ENV]
    process.env[METRICS_ENV] = directory
    try {
      // 计数在 provider **构造时**读环境变量，所以这条用例必须自己建一个实例，不能借 beforeEach 那个。
      const counted = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
      const session = await counted.open({})
      const snapshot = await counted.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

      // ① 人工在后台换了路由 → 粗门拒，桶是 `stale_document`。
      chrome.page = { url: 'https://example.com/next', title: 'Next' }
      await expect(counted.mutate({ kind: 'click', sessionId: session.id, ref }))
        .rejects.toThrow(expect.objectContaining({ reason: 'stale_document' }))
      // ② 纪元已被作废 → 同一个号再来一次走 `resolve` 那一档，落在**另一只**桶里 ——
      //    「换文档导致的旧号」与「号本身过期」混在一个数里，P0 就白做了。
      await expect(counted.mutate({ kind: 'click', sessionId: session.id, ref }))
        .rejects.toThrow(expect.objectContaining({ reason: 'obsolete_epoch' }))

      await counted.dispose()
      const lines = (await readFile(join(directory, `${session.id}.jsonl`), 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        sessionId: session.id,
        // 分母：两次 mutate（`observe` 不算，见 metrics.ts 对 refCalls 的定义）。
        refCalls: 2,
        stale: { stale_document: 1, obsolete_epoch: 1 },
        staleTotal: 2,
      })
    } finally {
      if (saved === undefined) delete process.env[METRICS_ENV]
      else process.env[METRICS_ENV] = saved
      // 按文件删除规则保留独立验收目录。
    }
  })

  it('produces no file at all when DSH_BROWSER_PLUGIN_METRICS is unset (默认关)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-p0-off-'))
    const saved = process.env[METRICS_ENV]
    delete process.env[METRICS_ENV]
    try {
      const quiet = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
      const session = await quiet.open({})
      const snapshot = await quiet.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      chrome.page = { url: 'https://example.com/next', title: 'Next' }
      await expect(quiet.mutate({ kind: 'click', sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }))
        .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
      await quiet.dispose()

      // 两半判据缺一不可。
      // ② 目录里**一个条目都没有**，不是「文件是空的」—— 空文件同样是 IO，也是「说好了默认关」的破例。
      expect(await readdir(directory)).toEqual([])
      // ① 但只有 ② 是**装饰性的**：环境变量没设时 sink 本来就不知道该写哪个目录，② 永远绿。
      //    真正钉住「未设置 = 整条 no-op」的是这一条 —— provider 用的是无参构造，
      //    而无参构造在环境变量缺席时必须报告「没在计数」。把构造改成写死一个默认目录，这条即红。
      expect(new StaleRefMetrics().active).toBe(false)
    } finally {
      if (saved === undefined) delete process.env[METRICS_ENV]
      else process.env[METRICS_ENV] = saved
      // 按文件删除规则保留独立验收目录。
    }
  })

  it('reports navigated=true and invalidates the epoch when a click navigates', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    chrome.navigateOnClick = true

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result).toMatchObject({
      action: 'click',
      navigated: true,
      url: 'https://example.com/next',
      epoch: 2,
    })
    // 旧 ref 已随导航作废：旧 ref 再来一次点击必须立刻失败。
    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('reports a tab the page popped open during the click (openedTabs)', async () => {
    const ref = await firstRef()
    // 闭包必须绑**本用例的实例**：`provider` 是 module 级变量，会被 beforeEach 重指，
    // 若直接引用变量，延迟触发的通报会落进下一个用例的 provider（串台）。
    const instance = provider
    let adopted: Promise<unknown> | undefined
    chrome.popupOnClick = popupTarget()
    // 真链路上是宿主收编；这里直接调 adoptSession 走同一条登记路径。
    chrome.onPopup = target => { adopted = instance.adopt(target) }

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })

    expect(result.navigated).toBe(false)
    // 不导航的点击会跑满 800ms 导航轮询，150ms 级的通报天然被覆盖 —— 无需补窗口。
    expect(result.openedTabs?.map(tab => tab.sessionId)).toEqual(['popup-9'])
    // transport 判不了前台（默认 FakeChrome 没有 activeTargetId）时省略 active 字段。
    expect(result.openedTabs?.[0]).toEqual({ sessionId: 'popup-9', url: expect.any(String), title: expect.any(String) })
    await adopted
  })

  it('marks the popped-open tab as foreground when the transport can tell (openedTabs active)', async () => {
    // 与 listTabs 同一信号（transport.activeTargetId）：新标签被点名时还带 [foreground]。
    const activeChrome = new FakeChrome()
    activeChrome.axeNodes = PAGE_TREE
    const withActive = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...activeChrome.transport(),
      activeTargetId: () => Promise.resolve('popup-9'),
    })
    const session = await withActive.open({})
    const snapshot = await withActive.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    let adopted: Promise<unknown> | undefined
    activeChrome.popupOnClick = popupTarget()
    activeChrome.onPopup = target => { adopted = withActive.adopt(target) }

    const result = await withActive.mutate({ kind: 'click', sessionId: session.id, ref })

    expect(result.openedTabs?.[0]).toMatchObject({ sessionId: 'popup-9', active: true })
    await adopted
  })

  it('reports the popup even when the click also navigated the opener (grace window)', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    // 脚本里 `location.href = ...` 与 `window.open` 并发：导航首检即命中，
    // 800ms 轮询窗口提前结束 —— 通报还没到。这正是补观测窗口存在的理由。
    chrome.navigateOnClick = true
    const instance = provider
    let adopted: Promise<unknown> | undefined
    chrome.popupOnClick = popupTarget()
    chrome.onPopup = target => { adopted = instance.adopt(target) }

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })

    expect(result.navigated).toBe(true)
    expect(result.openedTabs?.map(tab => tab.sessionId)).toEqual(['popup-9'])
    await adopted
  })

  it('omits openedTabs when the click opened nothing (反向验证)', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })

    // 字段本身不出现（不是空数组）：工具层据此决定要不要渲染那一段提示。
    expect(result.openedTabs).toBeUndefined()
    expect('openedTabs' in result).toBe(false)
  })

  it('fills through the native value setter and fires input + change', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'me@example.com' })
    expect(result).toMatchObject({ action: 'fill', navigated: false })

    // 按脚本内容挑，不按「第一条 callFunctionOn」挑 —— mutate 路径现在第一条是写前门。
    const call = chrome.calls.find(candidate => candidate.method === 'Runtime.callFunctionOn'
      && String(candidate.params['functionDeclaration']).includes('dispatchEvent'))
    expect(call?.params['arguments']).toEqual([{ value: 'me@example.com' }, { value: true }])
    expect(String(call?.params['functionDeclaration'])).toContain('dispatchEvent')
  })

  it('presses a named key after focusing the element, and rejects unknown keys', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter' })
    expect(result).toMatchObject({ action: 'press' })

    const keyEvents = chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')
    expect(keyEvents.map(call => call.params['type'])).toEqual(['keyDown', 'keyUp'])
    expect(keyEvents[0]?.params).toMatchObject({ key: 'Enter', windowsVirtualKeyCode: 13 })

    await expect(provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Bogus' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('presses a printable character with its text payload', async () => {
    const ref = await firstRef()
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'a' })

    const down = chrome.calls.find(call =>
      call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
    expect(down?.params).toMatchObject({ key: 'a', text: 'a' })
  })

  it('accepts both "Space" and " " as the space key ([2026-09-18]: the advertised name was rejected)', async () => {
    const ref = await firstRef()

    // 工具描述与错误文案都把 `Space` 当命名键宣传 —— 它必须真的能用，否则模型照描述写就被拒。
    const named = await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Space' })
    expect(named).toMatchObject({ action: 'press' })
    const down = chrome.calls.find(call =>
      call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
    // `text` 不能少：CDP 的 keyDown 不带 text 不会合成字符插入（聚焦输入框按空格收不到东西）。
    expect(down?.params).toMatchObject({ key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })

    // 单字符写法等价（两个名字共用同一份键参数）。
    chrome.calls.length = 0
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: ' ' })
    const spaced = chrome.calls.find(call =>
      call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
    expect(spaced?.params).toMatchObject({ key: ' ', code: 'Space', text: ' ' })

    // 反向验证：不在这张表里、也不是单字符的键名照样拒。
    await expect(provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Meta' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('fills a contenteditable through the browser input pipeline so beforeinput fires', async () => {
    const ref = await firstRef()
    chrome.fillEditable = true

    await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: '帮我写个总结' })

    // 页面内那一步只做「聚焦 + 全选」：`Input.insertText` 是「在选区处插入」，
    // 不先全选就会把新值拼到旧内容后面。
    // 按脚本内容挑，并核对它排在插入之前 —— mutate 路径上现在还有写前门那条 `callFunctionOn`，
    // 「第一条」不再是它。
    const probeIndex = chrome.calls.findIndex(call => call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('selectNodeContents'))
    const insertIndex = chrome.calls.findIndex(call => call.method === 'Input.insertText')
    expect(probeIndex).toBeGreaterThanOrEqual(0)
    expect(probeIndex).toBeLessThan(insertIndex)
    // 真正的写入走原生输入管线 —— 否则 Lexical / ProseMirror 收不到 beforeinput，状态不更新。
    expect(chrome.calls[insertIndex]?.params).toEqual({ text: '帮我写个总结' })
  })

  it('never calls Input.insertText for a plain input (反向验证)', async () => {
    const ref = await firstRef()

    await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'me@example.com' })

    expect(chrome.calls.some(call => call.method === 'Input.insertText')).toBe(false)
  })

  it('rejects a disabled fill before insertText and does not echo the value', async () => {
    const ref = await firstRef()
    chrome.fillOutcome = 'disabled'
    const before = chrome.calls.length
    const rejected = await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'secret-value' }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(rejected).toMatchObject({
      code: 'BROWSER_FILL_REJECTED',
      dispatchState: 'not_dispatched',
      actionSent: 'false',
    })
    expect(rejected).toBeInstanceOf(Error)
    expect((rejected as Error).message).not.toContain('secret-value')
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.insertText')
    chrome.fillOutcome = undefined
  })

  it('scrolls with a wheel event at the element center and refuses zero deltas', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 600 })
    expect(result).toMatchObject({ action: 'scroll' })

    const wheel = chrome.calls.find(call => call.method === 'Input.dispatchMouseEvent')
    expect(wheel?.params).toMatchObject({ type: 'mouseWheel', x: 60, y: 40, deltaY: 600 })

    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('scrolls at the viewport centre when no ref is given, without requiring a snapshot', async () => {
    await provider.open({})
    const before = chrome.calls.length

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', deltaY: 800 })
    expect(result).toEqual({
      kind: 'mutation',
      sessionId: 'tab-1',
      action: 'scroll',
      epoch: 0,
      url: 'https://example.com/',
      title: 'Example',
      navigated: false,
    })

    const wheel = chrome.calls.slice(before).find(call => call.method === 'Input.dispatchMouseEvent')
    // 视口 1280×720 ⇒ 落点是正中央。
    expect(wheel?.params).toMatchObject({ type: 'mouseWheel', x: 640, y: 360, deltaY: 800 })
    // 没有任何 ref 参与：既不该 resolveNode，也不该因为「没 snapshot 过」而拒绝 ——
    // 这正是「只有标题的页面」与长文页上唯一能用的滚动方式（报告 S3/S5）。
    expect(chrome.calls.slice(before).some(call => call.method === 'DOM.resolveNode')).toBe(false)
  })

  it('waits for the new document title after a navigating press (report S1)', async () => {
    const ref = await firstRef()
    chrome.navigateOnEnter = true
    // 第一次读元信息时地址已变、标题还没解析出来；此时文档也还没 complete。
    chrome.titleEmptyReads = 1
    chrome.readyStateComplete = false

    const result = await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter' })

    expect(result.navigated).toBe(true)
    expect(result.url).toBe('https://zh.wikipedia.org/w/index.php?search=Electron')
    // 关键断言：返回的 title 不再是空串（旧实现会给 ''，调用方据此误判「页没就绪」）。
    expect(result.title).toBe('Electron (software) - 维基百科，自由的百科全书')
  })

  it('waits for a duration, for text to appear, or for an element to disappear', async () => {
    await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    const timed = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 10 })
    expect(timed).toMatchObject({ action: 'wait', satisfied: true })

    chrome.waitTextFound = true
    const text = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'Hello' })
    expect(text).toMatchObject({ action: 'wait', satisfied: true })

    chrome.elementConnected = false
    const hidden = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(hidden).toMatchObject({ action: 'wait', satisfied: true })
  })

  it('reports satisfied=false (not an error) when a wait times out, and rejects ambiguous waits', async () => {
    chrome.waitTextFound = false
    chrome.elementConnected = true
    const timeoutProvider = new CdpBrowserProvider({ waitTimeoutMs: 150 }, chrome.transport())
    await timeoutProvider.open({})
    const snapshot = await timeoutProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')

    const timedOut = await timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'Never' })
    expect(timedOut).toMatchObject({ action: 'wait', satisfied: false })

    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 100, text: 'x' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 40_000 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 10, timeoutMs: 100 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', refState: 'hidden', text: 'x' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('waits until the page is stable when DOM and network stay quiet', async () => {
    chrome.readyStateComplete = true
    chrome.domMutationDelta = 0
    const stableProvider = new CdpBrowserProvider({
      navigationTimeoutMs: 200,
      stableQuietWindowMs: 20,
      stableNetworkGraceMs: 50,
    }, chrome.transport())
    await stableProvider.open({})

    const result = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 400 })
    expect(result).toMatchObject({
      action: 'wait',
      satisfied: true,
      signals: { readyState: 'complete', dom: 'quiet', network: 'quiet' },
    })
  })

  it('times out on a heartbeat page and reports which signals stayed busy', async () => {
    chrome.readyStateComplete = true
    chrome.domMutationDelta = 3
    const stableProvider = new CdpBrowserProvider({
      navigationTimeoutMs: 200,
      stableQuietWindowMs: 20,
      stableNetworkGraceMs: 50,
    }, chrome.transport())
    await stableProvider.open({})

    const result = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 80 })
    expect(result.satisfied).toBe(false)
    expect(result.signals).toEqual({ readyState: 'complete', dom: 'busy', network: 'quiet' })
  })

  it('keeps stable wait probes, including observer setup, inside timeout_ms', async () => {
    const stableProvider = new CdpBrowserProvider({ commandTimeoutMs: 30_000 }, chrome.transport())
    await stableProvider.open({})
    chrome.delayEvaluateMs = 200
    const started = Date.now()
    const result = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 40 })
    expect(result.satisfied).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('does not swallow cancellation in text-condition polling', async () => {
    const timeoutProvider = new CdpBrowserProvider({ waitTimeoutMs: 500 }, chrome.transport())
    await timeoutProvider.open({})
    chrome.waitTextFound = false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('cancel wait')), 5)
    try {
      await expect(timeoutProvider.mutate(
        { kind: 'wait', sessionId: 'tab-1', text: 'never' }, controller.signal,
      )).rejects.toThrow('cancel wait')
    } finally {
      clearTimeout(timer)
    }
  })

  it('caps a text probe command to the caller remaining deadline', async () => {
    const timeoutProvider = new CdpBrowserProvider({ commandTimeoutMs: 30_000, waitTimeoutMs: 1_000 }, chrome.transport())
    await timeoutProvider.open({})
    chrome.delayEvaluateMs = 200
    const started = Date.now()
    const result = await timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'never', timeoutMs: 40 })
    expect(result.satisfied).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('rejects mixing until:stable with time_ms / text / ref', async () => {
    await provider.open({})
    await expect(provider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeMs: 10 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })
})

/**
 * 多会话防冲突 · A4：收编通报 + 归属变化时的 ref 纪元作废。
 *
 * provider 这一层只负责**报事实**（谁被收编、它是谁弹的；谁的归属变了），裁决在能力缝隙。
 * 这两件事一旦有一件没做到，上层看到的是「弹窗不进任何人的名下」或「新主人拿到旧 ref」，
 * 而两者都不会报错 —— 所以必须单独钉住。
 */
describe('归属通报与 ref 纪元作废（多会话防冲突 · A4）', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(async () => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    await provider.open({})
  })

  it('收编成功后通报 (targetId, openerTargetId)；无父标签的通报带 undefined', async () => {
    const seen: { targetId: string; opener: string | undefined }[] = []
    provider.onSessionAdopted((targetId, openerTargetId) => { seen.push({ targetId, opener: openerTargetId }) })

    // 页面弹窗：宿主通报里带 openerTabId。
    await provider.adopt(popupTarget(), 'tab-1')
    // 标签条「+」开的页面：宿主通报里没有这个字段。
    await provider.adopt({ ...popupTarget(), id: 'tab-9' })

    expect(seen).toEqual([
      { targetId: 'popup-9', opener: 'tab-1' },
      { targetId: 'tab-9', opener: undefined },
    ])
  })

  it('通报发生在会话已登记之后（订阅方当场就能看见它）', async () => {
    // 钉住 `adoptSession` 里「先 `sessions.set`、再通报」那句注释。
    //
    // 能被抓住的前提是 `tabs(list)` 的快照取在**同步段**内：`activeTargetId` 没挂时
    // `listTabs` 在第一个 await 之前就把 `[...sessions.values()]` 读完了 —— 所以订阅方
    // 在监听函数里同步调它，拿到的就是「通报那一刻」的表。把这句通报挪到 `sessions.set`
    // 之前，这里立刻红；若哪天 `listTabs` 前面多出一个 await，这条用例就会退化成装饰品。
    let listedInsideListener: Promise<boolean> | undefined
    const stop = provider.onSessionAdopted((targetId) => {
      listedInsideListener = provider.tabs({ kind: 'list' })
        .then(result => result.tabs.some(tab => tab.sessionId === targetId))
    })

    await provider.adopt(popupTarget(), 'tab-1')
    stop()

    expect(await listedInsideListener).toBe(true)
  })

  it('收编失败时一条通报都不发（通报的是事实，不是意图）', async () => {
    // 连接都建不起来就不该有人被告知「这个标签归你了」—— 否则能力缝隙会为一张
    // 根本不存在的标签建立占用记录，之后谁都领不走它。
    const failing = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...chrome.transport(),
      connect: () => Promise.reject(new Error('target is gone')),
    })
    const seen: string[] = []
    failing.onSessionAdopted(targetId => { seen.push(targetId) })

    await expect(failing.adopt(popupTarget(), 'tab-1')).rejects.toThrow('target is gone')
    expect(seen).toEqual([])
  })

  it('退订后不再收到通报', async () => {
    const seen: string[] = []
    const stop = provider.onSessionAdopted(targetId => { seen.push(targetId) })

    await provider.adopt(popupTarget(), 'tab-1')
    stop()
    await provider.adopt({ ...popupTarget(), id: 'tab-9' })

    expect(seen).toEqual(['popup-9'])
  })

  it('invalidateSession 作废该会话的 ref 纪元，旧 ref 立刻报 BROWSER_STALE_REF', async () => {
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    provider.invalidateSession('tab-1')

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('invalidateSession 只动被点名的会话；未知 id 是 no-op', async () => {
    const stale = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (stale.kind !== 'snapshot') throw new Error('expected a snapshot')
    const staleRef = stale.refs.find(target => target.anchor !== true)?.ref as string

    // 第二个会话：它的 ref 必须不受影响（作废是「点名作废」，不是清空全表）。
    const other = await provider.open({})
    const kept = await provider.observe({ kind: 'snapshot', sessionId: other.id })
    if (kept.kind !== 'snapshot') throw new Error('expected a snapshot')
    const keptRef = kept.refs.find(target => target.anchor !== true)?.ref as string

    expect(() => { provider.invalidateSession('tab-1') }).not.toThrow()
    expect(() => { provider.invalidateSession('never-opened') }).not.toThrow()

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref: staleRef }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    await expect(provider.mutate({ kind: 'click', sessionId: other.id, ref: keptRef }))
      .resolves.toMatchObject({ action: 'click' })
  })
})

/** 往一条已建立的连接里注入一条 CDP 事件。 */
function emitCdp(socket: FakeSocket, method: string, params: unknown): void {
  socket.dispatch('message', { data: JSON.stringify({ method, params }) })
}

describe('P2: console / network / execute', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('forces returnByValue on Runtime.evaluate and returns the value', async () => {
    await provider.open({})

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    })

    expect(result).toMatchObject({ kind: 'execute', method: 'Runtime.evaluate', value: 2, truncated: false })
    const call = chrome.calls.filter(entry => entry.method === 'Runtime.evaluate')
      .find(entry => entry.params['expression'] === '1 + 1')
    expect(call?.params['returnByValue']).toBe(true)
    // 2026-09-14：Promise 必须被 await —— 否则 `fetch(...).then(...)` 只会回一个没有 value
    // 的 Promise，被当成「不可序列化」拒掉（报告 S5，而副作用其实已经发生）。
    expect(call?.params['awaitPromise']).toBe(true)
  })

  it('runs Runtime.evaluate with a user gesture so activation-gated APIs work (2026-09-18)', async () => {
    await provider.open({})

    await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: 'navigator.clipboard.writeText("x")' },
    })

    const call = chrome.calls.filter(entry => entry.method === 'Runtime.evaluate')
      .find(entry => String(entry.params['expression']).includes('clipboard'))
    // 不带 user gesture 时，clipboard / requestFullscreen / window.open / 媒体自动播放一律被
    // 页面拒成 `NotAllowedError: Transient user activation is required` —— 模型看到的就是
    // 「JS 执行不了」。
    expect(call?.params['userGesture']).toBe(true)
  })

  it('stops waiting for a hung Runtime.evaluate at the caller-supplied timeout (B5-d · J8)', async () => {
    await provider.open({})
    // 永不落定的表达式：CDP 永远不回包（V44 实测形态）。不传 timeoutMs 时，
    // 调用方要被 provider 的 commandTimeoutMs（默认 30s）硬挂 30 秒。
    chrome.hangEvaluate = true

    const started = Date.now()
    let failure: unknown
    try {
      await provider.execute({
        sessionId: 'tab-1',
        method: 'Runtime.evaluate',
        params: { expression: 'new Promise(() => {})' },
        timeoutMs: 150,
      })
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(BrowserError)
    // 判据精确到「150ms 那一档收的」—— 只断言「抛了错」证明不了 override 生效。
    expect((failure as BrowserError).message).toContain('within 150 ms')
    expect(Date.now() - started).toBeLessThan(2_000)
    // 「超时」不等于「没发」：命令确实投递出去了，表达式已经在页面里跑过。
    expect(chrome.calls.filter(entry => entry.method === 'Runtime.evaluate').at(-1)?.params['expression'])
      .toBe('new Promise(() => {})')
  })

  it('never lets timeout_ms lengthen the provider budget (B5-d · 反向)', async () => {
    // 换一个更小的 provider 预算：既验「不传时配置生效」，也验「传更大的值不许放大」。
    provider = new CdpBrowserProvider({ commandTimeoutMs: 300, navigationTimeoutMs: 200 }, chrome.transport())
    await provider.open({})
    chrome.hangEvaluate = true

    const cases = [
      [undefined, 'within 300 ms'],
      [5_000, 'within 300 ms'],
      [120, 'within 120 ms'],
    ] as const
    for (const [timeoutMs, expected] of cases) {
      let failure: unknown
      try {
        await provider.execute({
          sessionId: 'tab-1',
          method: 'Runtime.evaluate',
          params: { expression: 'new Promise(() => {})' },
          ...timeoutMs === undefined ? {} : { timeoutMs },
        })
      } catch (error: unknown) {
        failure = error
      }
      expect((failure as BrowserError | undefined)?.message, `timeout_ms=${String(timeoutMs)}`).toContain(expected)
    }
  })

  it('reports navigated=true when the evaluated expression changed the URL (2026-09-17)', async () => {
    await provider.open({})
    // 表达式本身照旧返回 2，但页面地址被它改了（`location.href = '/next'` 那类副作用）。
    chrome.page = { url: 'https://example.com/next', title: 'Next' }

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    })

    // 以前这里恒 false —— 回执说「refs 仍有效」，模型拿着已废的 ref 继续点，
    // 撞 BROWSER_STALE_REF 时毫无预兆。
    expect(result).toMatchObject({ kind: 'execute', navigated: true, url: 'https://example.com/next', value: 2 })
  })

  it('still reports navigated=false when the expression left the URL alone', async () => {
    await provider.open({})

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    })

    expect(result.navigated).toBe(false)
  })

  it('overrides a caller that tries to turn awaitPromise off', async () => {
    await provider.open({})
    await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1', awaitPromise: false },
    })

    const call = chrome.calls.filter(entry => entry.method === 'Runtime.evaluate')
      .find(entry => entry.params['expression'] === '1 + 1')
    expect(call?.params['awaitPromise']).toBe(true)
  })

  it('surfaces the real exception text instead of "unserializable" when the expression throws', async () => {
    await provider.open({})
    chrome.evaluateThrows = 'TypeError: Cannot read properties of null (reading "x")'

    await expect(provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: 'throw new Error("boom")' },
    })).rejects.toThrow(expect.objectContaining({
      code: 'BROWSER_PROTOCOL_ERROR',
      message: expect.stringContaining('TypeError: Cannot read properties of null') as unknown as string,
    }))
  })

  it('refuses a non-allow-listed command before anything is sent', async () => {
    await provider.open({})

    await expect(provider.execute({
      sessionId: 'tab-1',
      method: 'Network.emulateNetworkConditions',
      params: { offline: true },
    })).rejects.toThrow(expect.objectContaining({
      code: 'BROWSER_EXECUTE_NOT_ALLOWED',
      message: expect.stringContaining('Network.emulateNetworkConditions') as unknown as string,
    }))

    expect(chrome.calls.some(call => call.method === 'Network.emulateNetworkConditions')).toBe(false)
  })

  describe('webpage_execute(ref) provider path', () => {
    const ELEMENT_FUNCTION = 'function(){ const __dshAsyncFunction = Object.getPrototypeOf(async function(){}).constructor; return Promise.resolve(this); }'

    class ExecuteHolderProvider extends CdpBrowserProvider {
      setControlHolder(sessionId: string, holder: BrowserHolder): void {
        this.setHolder(sessionId, holder)
      }
    }

    async function snapshotRef(): Promise<{ ref: string; epoch: number }> {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const ref = snapshot.refs.find(target => target.role === 'button')?.ref
      if (ref === undefined) throw new Error('missing ref')
      return { ref, epoch: snapshot.epoch }
    }

    it('resolves the current main-document Element and runs Runtime.callFunctionOn with the wrapper', async () => {
      await provider.open({})
      const { ref, epoch } = await snapshotRef()
      const before = chrome.calls.length

      const result = await provider.execute({
        sessionId: 'tab-1',
        ref,
        method: 'Runtime.evaluate',
        elementFunction: ELEMENT_FUNCTION,
      })

      expect(result).toMatchObject({
        kind: 'execute', method: 'Runtime.evaluate', truncated: false, navigated: false, epoch,
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' },
      })
      const calls = chrome.calls.slice(before)
      expect(calls.some(call => call.method === 'DOM.resolveNode' && call.params['backendNodeId'] === 9)).toBe(true)
      const check = calls.find(call => call.method === 'Runtime.callFunctionOn'
        && String(call.params['functionDeclaration']).includes('mainDocument'))
      expect(check?.params['objectId']).toBe('obj-1')
      const execution = calls.find(call => call.method === 'Runtime.callFunctionOn'
        && String(call.params['functionDeclaration']) === ELEMENT_FUNCTION)
      expect(execution?.params).toMatchObject({
        objectId: 'obj-1', returnByValue: true, awaitPromise: true, userGesture: true,
      })
      expect(calls.some(call => call.method === 'Runtime.evaluate'
        && String(call.params['expression']).includes(ref))).toBe(false)
      expect(calls.some(call => call.method === 'DOM.releaseObject' && call.params['objectId'] === 'obj-1')).toBe(true)
    })

    it('rejects unobserved, stale, gone, detached, non-element and non-main-document refs without running user code', async () => {
      await provider.open({})
      await expect(provider.execute({
        sessionId: 'tab-1', ref: 'e1', method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED' })
      expect(chrome.executeElementCalls).toBe(0)

      const first = await snapshotRef()
      const second = await snapshotRef()
      await expect(provider.execute({
        sessionId: 'tab-1', ref: first.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'obsolete_epoch' })

      chrome.missingBackendNodeIds.add(9)
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'node_gone' })
      chrome.missingBackendNodeIds.clear()

      chrome.elementConnected = false
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'detached' })
      chrome.elementConnected = true

      chrome.executeTargetFacts = { isElement: false, connected: true, mainDocument: true, nodeType: 3 }
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_TARGET_UNSUPPORTED', message: expect.stringContaining('nodeType=3') as unknown as string })
      chrome.executeTargetFacts = { isElement: true, connected: true, mainDocument: false, nodeType: 1 }
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_TARGET_UNSUPPORTED', message: expect.stringContaining('main document') as unknown as string })
      expect(chrome.executeElementCalls).toBe(0)
      expect(chrome.calls.some(call => call.method === 'DOM.releaseObject')).toBe(true)
    })

    it('times out during resolution without dispatching, and times out during execution without retry', async () => {
      await provider.open({})
      const { ref } = await snapshotRef()

      chrome.hangResolveNode = true
      const startedResolve = Date.now()
      const resolveFailure = await provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, timeoutMs: 120,
      }).then(() => undefined, (error: unknown) => error as BrowserError)
      expect(resolveFailure).toMatchObject({ code: 'BROWSER_CDP_COMMAND_TIMEOUT', timeoutMs: 120, dispatchState: 'not_dispatched' })
      expect(Date.now() - startedResolve).toBeLessThan(1_500)
      expect(chrome.executeElementCalls).toBe(0)

      chrome.hangResolveNode = false
      chrome.executeElementHang = true
      const startedExecute = Date.now()
      const executeFailure = await provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, timeoutMs: 120,
      }).then(() => undefined, (error: unknown) => error as BrowserError)
      expect(executeFailure).toMatchObject({ code: 'BROWSER_CDP_COMMAND_TIMEOUT', timeoutMs: 120 })
      expect(executeFailure?.dispatchState).toBeUndefined()
      expect(Date.now() - startedExecute).toBeLessThan(1_500)
      expect(chrome.executeElementCalls).toBe(1)
      expect(chrome.calls.some(call => call.method === 'DOM.releaseObject')).toBe(true)
    })

    it('honors cancellation before dispatch and during execution without auto retry', async () => {
      await provider.open({})
      const { ref } = await snapshotRef()
      const beforeAbort = new AbortController()
      beforeAbort.abort(new Error('cancel before dispatch'))
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      }, beforeAbort.signal)).rejects.toThrow('cancel before dispatch')
      expect(chrome.executeElementCalls).toBe(0)

      chrome.executeElementHang = true
      const duringAbort = new AbortController()
      const pending = provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, timeoutMs: 5_000,
      }, duringAbort.signal)
      setTimeout(() => duringAbort.abort(new Error('cancel during execution')), 20)
      await expect(pending).rejects.toThrow('cancel during execution')
      expect(chrome.executeElementCalls).toBe(1)
    })

    it('detects navigation after the function body ran and invalidates old refs', async () => {
      await provider.open({})
      const { ref, epoch } = await snapshotRef()
      chrome.executeElementNavigateTo = 'https://example.com/next'

      const result = await provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })

      expect(result).toMatchObject({
        navigated: true, url: 'https://example.com/next',
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' },
      })
      expect(result.epoch).toBeGreaterThan(epoch)
      expect(chrome.executeElementCalls).toBe(1)
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
      expect(chrome.executeElementCalls).toBe(1)
    })

    it('rejects mixed internal request shapes before touching the page', async () => {
      await provider.open({})
      const { ref } = await snapshotRef()
      const before = chrome.calls.length
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate',
      })).rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS' })
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, params: { expression: '1' },
      })).rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS' })
      expect(chrome.calls.length).toBe(before)
    })

    it('interprets a ref only in its own session epoch, never in another tab', async () => {
      const first = await provider.open({})
      const second = await provider.open({})
      const firstSnapshot = await provider.observe({ kind: 'snapshot', sessionId: first.id })
      const secondSnapshot = await provider.observe({ kind: 'snapshot', sessionId: second.id })
      if (firstSnapshot.kind !== 'snapshot' || secondSnapshot.kind !== 'snapshot') throw new Error('expected snapshots')
      const firstRef = firstSnapshot.refs.find(target => target.anchor !== true)?.ref
      const secondRef = secondSnapshot.refs.find(target => target.anchor !== true)?.ref
      if (firstRef === undefined || secondRef === undefined) throw new Error('missing refs')
      expect(firstRef).not.toBe(secondRef)

      await expect(provider.execute({
        sessionId: second.id, ref: firstRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'obsolete_epoch' })
      expect(chrome.executeElementCalls).toBe(0)

      const result = await provider.execute({
        sessionId: second.id, ref: secondRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })
      expect(result).toMatchObject({
        sessionId: second.id,
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' },
      })
      expect(chrome.executeElementCalls).toBe(1)
    })

    it('re-checks holder and epoch right before dispatch when a takeover lands mid-resolution', async () => {
      const localChrome = new FakeChrome()
      localChrome.axeNodes = PAGE_TREE
      const holderProvider = new ExecuteHolderProvider({ navigationTimeoutMs: 200 }, localChrome.transport())
      await holderProvider.open({})
      const snapshot = await holderProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const ref = snapshot.refs.find(target => target.role === 'button')?.ref
      if (ref === undefined) throw new Error('missing ref')
      // 接管通报落在入口节点检查那条 callFunctionOn 上 —— 解析已拿到句柄、
      // 页面还没收到用户代码，这正是旧实现会漏跑函数体的窗口。
      localChrome.onCall = (method, params) => {
        if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('mainDocument')) {
          holderProvider.setControlHolder('tab-1', 'human')
        }
      }

      await expect(holderProvider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_HUMAN_HOLDING' })
      expect(localChrome.executeElementCalls).toBe(0)

      // 变体二：人接管又立刻交还。先交还 + 重拍清掉待重观察标记，让入口检查能过；
      // 解析中途再触发一次接管+交还后，派发前重查落在 needsReobserve 上 ——
      // 错误是 SNAPSHOT_REQUIRED（与写路径同一口径），同样保证函数体未执行。
      holderProvider.setControlHolder('tab-1', 'agent')
      const second = await holderProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (second.kind !== 'snapshot') throw new Error('expected a snapshot')
      const secondRef = second.refs.find(target => target.role === 'button')?.ref
      if (secondRef === undefined) throw new Error('missing ref')
      localChrome.onCall = (method, params) => {
        if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('mainDocument')) {
          holderProvider.setControlHolder('tab-1', 'human')
          holderProvider.setControlHolder('tab-1', 'agent')
        }
      }
      await expect(holderProvider.execute({
        sessionId: 'tab-1', ref: secondRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
      expect(localChrome.executeElementCalls).toBe(0)
    })

    it('rejects a read-only heading anchor before any page command', async () => {
      await provider.open({})
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const anchorRef = snapshot.refs.find(target => target.anchor === true)?.ref
      if (anchorRef === undefined) throw new Error('fixture has no anchor ref')
      const before = chrome.calls.length

      await expect(provider.execute({
        sessionId: 'tab-1', ref: anchorRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({
        code: 'BROWSER_READ_ONLY_ANCHOR',
        dispatchState: 'not_dispatched',
        message: expect.stringContaining('read-only text anchor') as unknown as string,
      })
      expect(chrome.calls.length).toBe(before)
      expect(chrome.executeElementCalls).toBe(0)
    })
  })

  it('runs a navigation command through the existing epoch path ([Page.navigate])', async () => {
    await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const epochBefore = snapshot.epoch
    const staleRef = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Page.navigate',
      params: { url: 'https://other.example/' },
    })

    // FakeChrome 里 page.url 不变 → detectNavigation 判定「地址没变」，
    // 但导航类命令仍无条件作废旧纪元（Page.reload 语义）。
    expect(result).toMatchObject({ kind: 'execute', method: 'Page.navigate', navigated: true })
    expect(result.epoch).toBeGreaterThan(epochBefore)
    // 旧 ref 已随纪元作废：再用必须立刻报 BROWSER_STALE_REF。
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: staleRef }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('re-enables both console domains before reading and propagates the detached error', async () => {
    await provider.open({})
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('no connection was opened')

    // detach 期间读 console：enable 命令同步抛 `No target available` → 可恢复错误上抛。
    chrome.detachError = 'No target available'
    await expect(provider.console({ sessionId: 'tab-1', limit: 10 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_DEBUGGER_DETACHED' }))
    const enablesBefore = chrome.calls.filter(call => call.method === 'Runtime.enable').length

    // re-attach 后恢复：实时事件入缓冲，读取前先补发 enable，重放被高水位吃掉。
    chrome.detachError = undefined
    emitCdp(socket, 'Runtime.consoleAPICalled', {
      type: 'log',
      timestamp: 1000_500,
      executionContextId: 1,
      args: [{ type: 'string', value: 'hello' }],
    })
    const result = await provider.console({ sessionId: 'tab-1', limit: 10 })

    expect(result).toMatchObject({ kind: 'console', replayTruncated: false })
    expect(result.entries.map(entry => entry.text)).toEqual(['hello'])
    expect(chrome.calls.filter(call => call.method === 'Runtime.enable').length).toBeGreaterThan(enablesBefore)
    expect(chrome.calls.filter(call => call.method === 'Log.enable').length).toBeGreaterThan(0)
  })

  it('scopes console / network to the current document and reports what it hid (report S5)', async () => {
    await provider.open({})
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('no connection was opened')

    // 第一个文档（维基）：一条 console + 一次请求。
    emitCdp(socket, 'Runtime.consoleAPICalled', {
      type: 'log', timestamp: 1000_500, executionContextId: 1, args: [{ type: 'string', value: 'from-wikipedia' }],
    })
    emitCdp(socket, 'Network.requestWillBeSent', {
      requestId: 'wiki-1', request: { method: 'GET', url: 'https://wikipedia.org/' },
    })

    // 导航到别的站（走 provider.navigate，它会推进文档序号）。
    await provider.navigate({ sessionId: 'tab-1', url: 'https://httpbin.org/html' })
    emitCdp(socket, 'Runtime.consoleAPICalled', {
      type: 'log', timestamp: 2000_500, executionContextId: 2, args: [{ type: 'string', value: 'from-httpbin' }],
    })
    emitCdp(socket, 'Network.requestWillBeSent', {
      requestId: 'http-1', request: { method: 'GET', url: 'https://httpbin.org/html' },
    })

    const console = await provider.console({ sessionId: 'tab-1', limit: 50 })
    expect(console.entries.map(entry => entry.text)).toEqual(['from-httpbin'])
    expect(console.document).toBe(1)
    expect(console.earlierDocuments).toBe(1)

    const network = await provider.network({ kind: 'list', sessionId: 'tab-1' })
    expect(network.requests.map(entry => entry.requestId)).toEqual(['http-1'])
    expect(network.document).toBe(1)
    expect(network.earlierDocuments).toBe(1)

    // 显式要看全部时能读回来（过滤不等于丢数据）。
    const all = await provider.console({ sessionId: 'tab-1', limit: 50, allDocuments: true })
    expect(all.entries.map(entry => entry.text)).toEqual(['from-httpbin', 'from-wikipedia'])
    const allRequests = await provider.network({ kind: 'list', sessionId: 'tab-1', allDocuments: true })
    expect(allRequests.requests.map(entry => entry.requestId)).toEqual(['http-1', 'wiki-1'])
  })

  it('lists collected requests and fetches a body by the id from the events', async () => {
    await provider.open({})
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('no connection was opened')

    emitCdp(socket, 'Network.requestWillBeSent', {
      requestId: '37668.2',
      request: { method: 'GET', url: 'https://api.example.com/ping' },
    })
    emitCdp(socket, 'Network.responseReceived', {
      requestId: '37668.2',
      response: { url: 'https://api.example.com/ping', status: 200, mimeType: 'application/json' },
    })

    const listed = await provider.network({ kind: 'list', sessionId: 'tab-1' })
    expect(listed).toMatchObject({ kind: 'network', action: 'list' })
    expect(listed.requests).toEqual([
      expect.objectContaining({
        requestId: '37668.2',
        method: 'GET',
        url: 'https://api.example.com/ping',
        status: 200,
        mimeType: 'application/json',
      }),
    ])

    const body = await provider.network({ kind: 'body', sessionId: 'tab-1', requestId: '37668.2' })
    expect(body).toMatchObject({ kind: 'network', action: 'body', requestId: '37668.2', body: 'pong' })
    const call = chrome.calls.filter(entry => entry.method === 'Network.getResponseBody').at(-1)
    expect(call?.params).toEqual({ requestId: '37668.2' })
  })
})

describe('B2-b: webpage_navigate 走历史栈（back / forward / reload）', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('goes back through Page.getNavigationHistory + navigateToHistoryEntry (J4)', async () => {
    await provider.open({})
    // 先真的跳到第二页（否则「回退」前后地址一样，等地址变就永远等不出来）。
    // `page` 是 `readPageMeta` 的返回值源，改它才能让 provider 记住「现在在第二页」。
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await provider.navigate({ sessionId: 'tab-1', url: 'https://example.com/next' })
    // 铺一条两节的历史栈，当前停在第二节 —— 回到上一页才有意义。
    chrome.history = {
      currentIndex: 1,
      entries: [{ id: 1, url: 'https://example.com/' }, { id: 2, url: 'https://example.com/next' }],
    }

    const before = chrome.calls.length
    const session = await provider.navigate({ sessionId: 'tab-1', history: 'back' })
    expect(session.url).toBe('https://example.com/')
    // 只看 back 这一段：上面那次 url 跳转自然带着 `Page.navigate`。
    const methods = chrome.calls.slice(before).map(call => call.method)
    expect(methods).toContain('Page.getNavigationHistory')
    expect(methods).toContain('Page.navigateToHistoryEntry')
    expect(methods).not.toContain('Page.navigate')
    // 回退的是**上一节**，不是随便哪一节。
    const entryCall = chrome.calls.find(call => call.method === 'Page.navigateToHistoryEntry')
    expect(entryCall?.params['entryId']).toBe(1)
  })

  it('refuses to go past either end of the history instead of silently no-op-ing (J4)', async () => {
    await provider.open({})
    // 默认只有一条历史：两头都是尽头。
    await expect(provider.navigate({ sessionId: 'tab-1', history: 'back' })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_NAVIGATION_FAILED',
        message: expect.stringContaining('cannot go back'),
      }),
    )
    await expect(provider.navigate({ sessionId: 'tab-1', history: 'forward' })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_NAVIGATION_FAILED',
        message: expect.stringContaining('cannot go forward'),
      }),
    )
    // 静默 no-op 才是这里要防的：什么都没做，就不许发出任何跳转命令。
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.navigateToHistoryEntry')
  })

  it('reloads the current document without waiting for a url change', async () => {
    await provider.open({})

    const session = await provider.navigate({ sessionId: 'tab-1', history: 'reload' })
    // reload 地址不变 —— 判据若是「等地址变」就会等到超时。这里必须成功返回。
    expect(session.url).toBe('https://example.com/')
    expect(chrome.reloadCount).toBe(1)
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.getNavigationHistory')
  })

  it('rejects url and history together, and rejects neither (互斥 · 不猜)', async () => {
    await provider.open({})

    await expect(provider.navigate({ sessionId: 'tab-1', url: 'https://example.com/x', history: 'back' }))
      .rejects.toThrow(expect.objectContaining({
        code: 'BROWSER_PROTOCOL_ERROR',
        message: 'webpage_navigate needs exactly one of url or history (back / forward / reload)',
      }))
    await expect(provider.navigate({ sessionId: 'tab-1' })).rejects.toThrow(
      expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }),
    )
    // 被拒的请求一条命令都不许发（与写前门同一分寸）。
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.navigate')
  })

  it('invalidates the refs of the session it navigated (与 url 跳转同口径)', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await provider.navigate({ sessionId: 'tab-1', url: 'https://example.com/next' })
    chrome.history = {
      currentIndex: 1,
      entries: [{ id: 1, url: 'https://example.com/' }, { id: 2, url: 'https://example.com/next' }],
    }

    await provider.navigate({ sessionId: 'tab-1', history: 'back' })
    // 历史跳转也是「换文档」：旧 ref 必须失效，否则模型会静默点到新页面上的另一个元素。
    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })
})

describe('P3: locate', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  /** 开会话并 snapshot，返回第一个 ref（以及 snapshot 结束时的调用数）。 */
  async function firstRef(): Promise<{ ref: string; before: number }> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    return { ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string, before: chrome.calls.length }
  }

  it('resolves the ref, checks isConnected, then measures a fresh rect — in that order', async () => {
    const { ref, before } = await firstRef()

    const result = await provider.locate({ sessionId: 'tab-1', ref })
    expect(result).toEqual({
      kind: 'locate',
      sessionId: 'tab-1',
      epoch: 1,
      ref,
      x: 10,
      y: 20,
      width: 100,
      height: 40,
      centered: false,
      scrollRequested: false,
      inViewport: true,
    })

    // 链路顺序（[V36]）：resolveNode → isConnected 守卫 → callFunctionOn 现算 rect。
    const trace = chrome.calls.slice(before).map(call => call.method === 'Runtime.callFunctionOn'
      ? String(call.params['functionDeclaration'])
      : call.method)
    expect(trace[0]).toBe('DOM.resolveNode')
    expect(trace[1]).toContain('isConnected')
    expect(trace[2]).toContain('getBoundingClientRect')
    // 2026-09-14 改：默认**不**滚动视口 —— 否则 locate 验证不了上一次 scroll 到底生效没有。
    expect(trace[2]).not.toContain('scrollIntoView')
    // 远端对象句柄用完即还，且没有 DOM.enable / Overlay 之类的多余命令。
    expect(trace).toContain('DOM.releaseObject')
    expect(trace).not.toContain('Overlay.highlightNode')
  })

  it('scrolls the element to the centre only when scroll=true, and then reports centered=true', async () => {
    const { ref } = await firstRef()
    // 元素最终停在居中位（1280×720 视口，100×40 元素 → x=590 / y=340）。
    chrome.elementRect = { x: 590, y: 340, width: 100, height: 40 }

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.centered).toBe(true)
    expect(result.scrollRequested).toBe(true)

    const rectCall = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect')).at(-1)
    expect(String(rectCall?.params['functionDeclaration'])).toContain('scrollIntoView({ block: "center", inline: "center", behavior: "instant" })')
  })

  it('frameClickPoint 滚动外层 iframe 时同样显式传入 behavior: "instant"（AC-23）', async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = []
    const session = {
      connection: {
        send: async (method: string, params: Record<string, unknown> = {}) => {
          calls.push({ method, params })
          if (method === 'DOM.resolveNode') return { object: { objectId: 'owner-obj-1' } }
          if (method === 'Runtime.callFunctionOn') return { result: { value: undefined } }
          if (method === 'DOM.getBoxModel') return { model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } }
          if (method === 'Page.getLayoutMetrics') {
            return { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 } }
          }
          if (method === 'DOM.releaseObject') return {}
          return {}
        },
      },
    } as unknown as Parameters<PageNodes['frameClickPoint']>[0]
    const nodes = new PageNodes({ commandTimeoutMs: 5_000 }, new StaleRefMetrics())
    const point = await nodes.frameClickPoint(session, {
      ref: 'e1',
      role: 'button',
      name: '展开',
      backendNodeId: 2,
      semanticKey: 'button:展开',
      frameId: 'frame-1',
      rootOwnerBackendNodeId: 99,
    }, 'inner-obj-1')
    expect(point).toEqual({ x: 10, y: 20, width: 100, height: 40 })
    const scrollCall = calls.find(call => call.method === 'Runtime.callFunctionOn')
    expect(String(scrollCall?.params['functionDeclaration'])).toContain(
      'scrollIntoView({ block: "center", inline: "center", behavior: "instant" })',
    )
  })

  it('reports scrollRequested=false without echo semantics when scroll is not requested', async () => {
    const { ref } = await firstRef()

    const result = await provider.locate({ sessionId: 'tab-1', ref })
    expect(result.scrollRequested).toBe(false)
    expect(result.centered).toBe(false)
  })

  it('re-measures a multi-frame smooth scroll (several outside frames) until centred, then reports the final box', async () => {
    const { ref } = await firstRef()
    // 多帧都在视口外的 smooth 滚动：连续两帧量到滚动前旧布局（y=5171），动画结束后
    // 才落到居中位（100×40 在 1280×720 → x=590 / y=340）。旧实现 y=300 就收（交集即停），
    // 且按「中心落在视口内」谎报居中。
    chrome.elementRectSequence = [
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 590, y: 340, width: 100, height: 40 },
    ]

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.x).toBe(590)
    expect(result.y).toBe(340)
    expect(result.centered).toBe(true)
    expect(result.inViewport).toBe(true)

    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeGreaterThanOrEqual(3)
  })

  it('gives up re-measuring within a bounded budget and reports the centring as NOT achieved', async () => {
    const { ref } = await firstRef()
    // 元素永远到不了视口（滚动容器拒绝/目标不可达）：有界重测后必须如实说没居中，
    // 不许把 scroll=true 回显成成功，也不许无限重试。
    chrome.elementRectSequence = [
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
    ]

    const startedAt = Date.now()
    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    const elapsed = Date.now() - startedAt

    expect(result.y).toBe(5171)
    expect(result.centered).toBe(false)
    expect(result.inViewport).toBe(false)
    // 有界：重测总预算 ≤600ms，加调度余量也不许超过 2 秒。
    expect(elapsed).toBeLessThan(2000)

    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeLessThanOrEqual(6)
  })

  it('re-measures after a smooth scroll until the element is CENTRED, then reports the final box', async () => {
    const { ref } = await firstRef()
    // smooth 滚动模拟：scrollIntoView 后第一次量到滚动前旧布局（y=5171 在视口外），
    // 第二帧已进视口但远未居中（y=650，1280×720 视口的中途帧），动画结束后才真正居中
    // （100×40 居中位 x=590 / y=340）。旧实现「有交集就停」会在 y=650 就声称居中 ——
    // 正是 2026-10-07 独立验收抓到的「刚进视口就停止，仍可能未居中却声称居中」。
    chrome.elementRectSequence = [
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 650, width: 100, height: 40 },
      { x: 590, y: 340, width: 100, height: 40 },
    ]

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.x).toBe(590)
    expect(result.y).toBe(340)
    expect(result.centered).toBe(true)
    expect(result.inViewport).toBe(true)

    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeGreaterThanOrEqual(3)
  })

  it('never claims centred from a merely-visible frame: budget may end NOT centred (诚实判据)', async () => {
    const { ref } = await firstRef()
    // 动画每帧都「在视口内但未居中」直到预算耗尽：必须如实报 centered=false，
    // 不许把「看得见」冒充「居中」（旧判据「元素中心落在视口内」正是这么谎报的）。
    chrome.elementRectSequence = [
      { x: 10, y: 650, width: 100, height: 40 },
      { x: 10, y: 655, width: 100, height: 40 },
      { x: 10, y: 660, width: 100, height: 40 },
      { x: 10, y: 665, width: 100, height: 40 },
      { x: 10, y: 670, width: 100, height: 40 },
    ]

    const startedAt = Date.now()
    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    const elapsed = Date.now() - startedAt

    expect(result.centered).toBe(false)
    expect(result.inViewport).toBe(true)
    // 有界：重测总预算 ≤600ms，加调度余量也不许超过 2 秒。
    expect(elapsed).toBeLessThan(2000)
    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeLessThanOrEqual(6)
  })

  it('reports centered=false when the viewport size cannot be measured (缺视口尺寸不许默认成功)', async () => {
    const { ref } = await firstRef()
    // 视口尺寸读不到（undefined）：无法证伪就不许声称居中 —— 旧实现 `?? true` 把
    // 「没测到」回显成「已居中」，独立验收明令禁止。
    chrome.viewport = undefined

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.centered).toBe(false)
    expect(result.inViewport).toBeUndefined()
  })

  it('reports in_viewport=false when the element sits outside the current viewport', async () => {
    const { ref } = await firstRef()
    // 视口高 720，元素在 y=900（文档下方、当前没滚到）：不滚视口就应当如实说「不在视口里」。
    chrome.elementRect = { x: 10, y: 900, width: 100, height: 40 }

    const result = await provider.locate({ sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ centered: false, inViewport: false, y: 900 })
  })

  it('rejects click / scroll / locate on a zero-size viewport instead of faking success (最小化窗口)', async () => {
    const { ref } = await firstRef()
    // 最小化窗口：innerWidth/innerHeight = 0，布局坐标全是负数、命中测试与鼠标派发都无意义。
    // 旧实现 click 回「成功」但页面计数不增、locate 拿负坐标声称 in viewport
    // （验收原始证据 D:/dsh-build/accept-verify-20261007/item6-round1-mid.txt）。
    // 零视口必须明确拒绝 —— 宿主在最小化期间刻意不跑 layout（host.cjs 的退化读数守卫），
    // 插件侧也没有安全的恢复路径，所以只拒绝 + 指路，不代恢复。
    chrome.viewport = { width: 0, height: 0 }

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_WINDOW_NOT_VISIBLE' }))
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_WINDOW_NOT_VISIBLE' }))
    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', deltaX: 0, deltaY: -120 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_WINDOW_NOT_VISIBLE' }))
    // 一条鼠标事件都不许在零视口上派发出去。
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('prepares a hidden (background-reloaded) tab before dispatching real click input (L2 · 2026-10-08)', async () => {
    // 证据 session-409fd63d：后台 reload 后 viewport 非零、elementFromPoint 命中目标，
    // 但 visibilityState=hidden —— click/press 回执 done 而页面计数不动。派发前必须把
    // 标签真正带到前台（prepare → dispatch）。transport 在构造时定型，先挂能力再建 provider。
    chrome.canActivate = true
    chrome.visibilityState = 'hidden'
    chrome.visibilityAfterActivate = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    const originalHandle = chrome.handle.bind(chrome)
    const geometryVisibility: (string | undefined)[] = []
    vi.spyOn(chrome, 'handle').mockImplementation((socket, method, params) => {
      if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('scrollIntoView')) {
        geometryVisibility.push(chrome.visibilityState)
      }
      return originalHandle(socket, method, params)
    })
    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click' })
    expect(chrome.activateCalls).toContain('tab-1')
    expect(geometryVisibility).toEqual(['visible'])
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('测量命中后被切到后台时拒绝点击，不再次激活并复用旧落点', async () => {
    chrome.canActivate = true
    chrome.visibilityState = 'visible'
    chrome.visibilityAfterActivate = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()
    const originalHandle = chrome.handle.bind(chrome)
    vi.spyOn(chrome, 'handle').mockImplementation((socket, method, params) => {
      const result = originalHandle(socket, method, params)
      if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('elementFromPoint')) {
        chrome.visibilityState = 'hidden'
      }
      return result
    })
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.activateCalls).toHaveLength(0)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('滚动预算结束后落点仍在视口外时拒绝真实点击，不能报告假成功', async () => {
    chrome.elementRect = { x: 434, y: 1048, width: 100, height: 40 }
    chrome.viewport = { width: 1087, height: 683 }
    const { ref } = await firstRef()
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('refuses to dispatch click into a tab that stays hidden after activation (L2 · 不派发输入)', async () => {
    // 激活了仍不可见（窗口最小化 / 未显示）：宁可拒绝也不给「done 但没效果」的假回执，
    // 且一条输入事件都不许出去。
    chrome.canActivate = true
    chrome.visibilityState = 'hidden'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.activateCalls).toContain('tab-1')
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('激活期间人工接管保持原错误码，不投递输入', async () => {
    chrome.visibilityState = 'hidden'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...chrome.transport(),
      activateTarget: async () => { throw new BrowserError('人工接管', 'BROWSER_HUMAN_HOLDING') },
    })
    const { ref } = await firstRef()
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toEqual([])
  })

  it('已知隐藏后激活观察缺失不能误当可见，零输入副作用', async () => {
    chrome.visibilityState = 'hidden'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...chrome.transport(),
      activateTarget: async () => { chrome.visibilityState = undefined },
    })
    const { ref } = await firstRef()
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toEqual([])
  })

  it('covers press with the same prepare→dispatch gate, and skips it on visible tabs (L2)', async () => {
    // 可见标签：不激活、直接派发（既有后台 A/B 通过的行为不打扰）。
    chrome.canActivate = true
    chrome.visibilityState = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session1 = await provider.open({})
    const snapshot1 = await provider.observe({ kind: 'snapshot', sessionId: session1.id })
    if (snapshot1.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref1 = snapshot1.refs.find(target => target.anchor !== true)?.ref as string
    const pressed = await provider.mutate({ kind: 'press', sessionId: session1.id, ref: ref1, key: 'Enter' })
    expect(pressed).toMatchObject({ action: 'press' })
    expect(chrome.activateCalls).toEqual([])
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')).toHaveLength(2)

    // 隐藏标签：先激活（键盘事件同样落不进不可见页面 —— MDN 第二轮六次 press/click
    // 回执成功都不导航，最后靠 execute 绕行）。
    chrome.visibilityState = 'hidden'
    chrome.visibilityAfterActivate = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session2 = await provider.open({})
    const snapshot2 = await provider.observe({ kind: 'snapshot', sessionId: session2.id })
    if (snapshot2.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref2 = snapshot2.refs.find(target => target.anchor !== true)?.ref as string
    const prepared = await provider.mutate({ kind: 'press', sessionId: session2.id, ref: ref2, key: 'Enter' })
    expect(prepared).toMatchObject({ action: 'press' })
    expect(chrome.activateCalls).toContain(session2.id)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')).toHaveLength(4)

    // 激活后仍不可见：派发前拒绝。
    chrome.visibilityState = 'hidden'
    chrome.visibilityAfterActivate = undefined
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session3 = await provider.open({})
    const snapshot3 = await provider.observe({ kind: 'snapshot', sessionId: session3.id })
    if (snapshot3.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref3 = snapshot3.refs.find(target => target.anchor !== true)?.ref as string
    await expect(provider.mutate({ kind: 'press', sessionId: session3.id, ref: ref3, key: 'Enter' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')).toHaveLength(4)
  })

  it('reports BROWSER_STALE_REF when resolveNode says the node is gone', async () => {
    const { ref } = await firstRef()
    chrome.resolveNodeError = 'No node with given id found'

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('wait(ref) timeout reports the element state: hidden vs visible (项 2 · 2026-10-07)', async () => {
    // 等待窗口压短（200ms），元素永不移除 → satisfied=false。
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, waitTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    // 默认 rect 非零：元素还在且显示着。
    const visible = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(visible.satisfied).toBe(false)
    expect(visible.refState).toBe('visible')

    // 元素被 display:none（盒子为 0）：还在文档里但已经不可见 —— 与「没移除」区分开。
    chrome.elementRect = { x: 0, y: 0, width: 0, height: 0 }
    const hidden = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(hidden.satisfied).toBe(false)
    expect(hidden.refState).toBe('hidden')
  })

  it('wait(ref_state="hidden") succeeds when the element is hidden but still attached (项 2 补正 · 2026-10-08)', async () => {
    // 流式页发送按钮提交后往往只是被隐藏而不是被移除：removed 条件永远等不到，
    // hidden 条件必须能在「还在文档里但已不可见」时成功。
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, waitTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    chrome.elementHidden = true
    const satisfied = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref, refState: 'hidden' })
    expect(satisfied.satisfied).toBe(true)
  })

  it('wait(ref_state="hidden") timeout distinguishes visible vs removed, and rejects a bare ref_state', async () => {
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, waitTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    // 元素还在且显示着：hidden 条件不成立，超时如实报 visible。
    const visible = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref, refState: 'hidden' })
    expect(visible.satisfied).toBe(false)
    expect(visible.refState).toBe('visible')

    // 等隐藏却先被移除：不是成功，也不能谎成 hidden —— refState 必须说 removed。
    chrome.elementConnected = false
    const removed = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref, refState: 'hidden' })
    expect(removed.satisfied).toBe(false)
    expect(removed.refState).toBe('removed')

    // ref_state 是 ref 条件的修饰，单独给没有意义。
    await expect(provider.mutate({ kind: 'wait', sessionId: 'tab-1', refState: 'hidden' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('keeps BROWSER_DEBUGGER_DETACHED distinct from a stale ref', async () => {
    const { ref } = await firstRef()
    // [V16]：detach 期间的同步失败是会话级状态，不该被守卫吞成 BROWSER_STALE_REF。
    chrome.resolveNodeError = 'No target available'

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_DEBUGGER_DETACHED' }))
  })

  it('reports BROWSER_STALE_REF when isConnected is false ([V36]: resolveNode alone would miss this)', async () => {
    const { ref } = await firstRef()
    // replaceWith 换掉元素后 resolveNode 仍然成功，只有 isConnected 变 false —— 唯一会漏的场景。
    chrome.elementConnected = false

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('reports a zero-sized box as not visible instead of returning 0 coordinates', async () => {
    const { ref } = await firstRef()
    chrome.elementRect = { x: 0, y: 0, width: 0, height: 0 }

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('describes a locate zero-box failure as a read-only measurement with no page effect', async () => {
    const { ref } = await firstRef()
    chrome.elementRect = { x: 0, y: 0, width: 0, height: 0 }

    // 2026-10-07 计划项 5：只读定位失败 ≠ 已派发动作失败 —— 必须明说「页面上什么都没改」，
    // 模型才不会把一次 display:none 定位失败当成已生效的写操作去补救。
    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(/read-only measurement and NOTHING was changed/)
  })

  it('requires a snapshot first and fails stale refs before any command', async () => {
    await provider.open({})
    await expect(provider.locate({ sessionId: 'tab-1', ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
    expect(chrome.calls.some(call => call.method === 'DOM.resolveNode')).toBe(false)
  })

  it('highlights through DOM.enable + Overlay.enable + highlightNode, never highlightRect', async () => {
    const { ref, before } = await firstRef()

    await provider.locate({ sessionId: 'tab-1', ref, highlight: true })

    // 两道门的顺序（[V15][V20]）：DOM.enable → Overlay.enable → highlightNode。
    const trace = chrome.calls.slice(before).map(call => call.method)
    const domAt = trace.indexOf('DOM.enable')
    const overlayAt = trace.indexOf('Overlay.enable')
    const highlightAt = trace.indexOf('Overlay.highlightNode')
    expect(domAt).toBeGreaterThanOrEqual(0)
    expect(overlayAt).toBeGreaterThan(domAt)
    expect(highlightAt).toBeGreaterThan(overlayAt)
    // [V32]：highlightRect 会把整个视口染色，绝不允许出现。
    expect(trace).not.toContain('Overlay.highlightRect')
    const highlight = chrome.calls.slice(before).find(call => call.method === 'Overlay.highlightNode')
    expect(highlight?.params['objectId']).toBe('obj-1')
    expect(highlight?.params['highlightConfig']).toMatchObject({
      contentColor: { r: 250, g: 200, b: 60, a: 0.5 },
      borderColor: { r: 220, g: 120, b: 0, a: 1 },
    })
  })

  it('clears its own highlight on a later locate without highlight, and never unprompted', async () => {
    const { ref } = await firstRef()
    await provider.locate({ sessionId: 'tab-1', ref, highlight: true })
    await provider.locate({ sessionId: 'tab-1', ref })
    expect(chrome.calls.some(call => call.method === 'Overlay.hideHighlight')).toBe(true)

    // 没画过的会话不得多手去弹别人的层（[V31]：hideHighlight 只弹自己那层，但没画就该闭嘴）。
    const fresh = new FakeChrome()
    fresh.axeNodes = PAGE_TREE
    const freshProvider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, fresh.transport())
    await freshProvider.open({})
    const snapshot = await freshProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    await freshProvider.locate({ sessionId: 'tab-1', ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string })
    expect(fresh.calls.some(call => call.method === 'Overlay.hideHighlight')).toBe(false)
  })
})

describe('§6.5 控制权（人工接管按钮）', () => {
  /**
   * 生产上 `setHolder` 由 `browser-electron` 的 control 通道驱动（人按了标签条上的按钮）；
   * 这里把两个 protected 入口暴露出来，等价于「人按了按钮」与「人开了 DevTools」。
   */
  class HolderProvider extends CdpBrowserProvider {
    setControlHolder(sessionId: string, holder: BrowserHolder): void {
      this.setHolder(sessionId, holder)
    }

    /** 只为断言「两条线不合并」而暴露。 */
    setDevToolsTakeover(sessionId: string, active: boolean): void {
      this.setTakeover(sessionId, active)
    }
  }

  let chrome: FakeChrome
  let provider: HolderProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new HolderProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  /** 开一个会话并 snapshot；返回会话 id 与首个可用 ref。 */
  async function openWithRef(): Promise<{ sessionId: string; ref: string }> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    return { sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }
  }

  it('人工交还后标注截图先要求完整观察，不发截图命令', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    const mark = chrome.calls.length
    await expect(provider.observe({ kind: 'screenshot', sessionId, marks: true }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
    expect(chrome.calls.slice(mark).some(call => call.method === 'Page.captureScreenshot')).toBe(false)
  })

  it('切到 human 后写族全被拒（BROWSER_HUMAN_HOLDING），且一条 CDP 命令都没派发（J5）', async () => {
    const { sessionId, ref } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    const mark = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.navigate({ sessionId, url: 'https://example.com/other' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.execute({ sessionId, method: 'Runtime.evaluate', params: { expression: '1' } }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.tabs({ kind: 'activate', sessionId }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.tabs({ kind: 'close', sessionId }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.close(sessionId))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.scriptDownload(sessionId, new AbortController().signal))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))

    // 这一半才是「零静默」：不是「拒是拒了、但已经点下去了」—— 与写前门同一条纪律。
    expect(chrome.calls.slice(mark)).toEqual([])
  })

  it('human 期间读型操作照常放行 —— 让渡是「停手 + 重新观察」，不是断连', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')

    const during = await provider.observe({ kind: 'snapshot', sessionId })
    expect(during.kind).toBe('snapshot')
    await expect(provider.tabs({ kind: 'list' })).resolves.toMatchObject({ action: 'list' })
  })
  it('输入投影等待期间接管，恢复执行也不得投递按键', async () => {
    const transport = chrome.transport()
    transport.projectTyping = async () => { provider.setControlHolder('tab-1', 'human') }
    provider = new HolderProvider({ navigationTimeoutMs: 200 }, transport)
    const { sessionId, ref } = await openWithRef()
    const mark = chrome.calls.length
    await expect(provider.mutate({ kind: 'press', sessionId, ref, key: 'Enter' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    expect(chrome.calls.slice(mark).some(call => call.method === 'Input.dispatchKeyEvent')).toBe(false)
  })

  it('交还后恢复可写，但接管前的 ref 一律失效 —— 必须重拍快照（J6）', async () => {
    const { sessionId, ref } = await openWithRef()

    provider.setControlHolder(sessionId, 'human')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    const during = await provider.observe({ kind: 'snapshot', sessionId })
    if (during.kind !== 'snapshot') throw new Error('expected a snapshot')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)
    await provider.observe({ kind: 'snapshot', sessionId, region: { viewport: true } })
    expect(provider.needsReobserve(sessionId)).toBe(true)
    provider.setControlHolder(sessionId, 'human')
    expect(provider.needsReobserve(sessionId)).toBe(true)
    await provider.observe({ kind: 'snapshot', sessionId })
    expect(provider.needsReobserve(sessionId)).toBe(true)
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    await expect(provider.mutate({ kind: 'click', sessionId, ref: during.refs.find(target => target.anchor !== true)?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))

    // 交还**不**复活旧号 —— 这是 J6 的核心，别期待「像什么都没发生过」。
    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))

    // 重拍之后才拿得到能用的号。
    const fresh = await provider.observe({ kind: 'snapshot', sessionId })
    if (fresh.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    await expect(provider.mutate({ kind: 'click', sessionId, ref: fresh.refs.find(target => target.anchor !== true)?.ref as string }))
      .resolves.toMatchObject({ action: 'click' })

    provider.setControlHolder(sessionId, 'human')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    await provider.observe({ kind: 'snapshot', sessionId })
    expect(provider.needsReobserve(sessionId)).toBe(false)
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)
  })

  it('控制权在全页快照返回前再次切换时，旧快照不能清掉新交还标记', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    const observation = (provider as unknown as { observation: PageObservation }).observation
    const originalSnapshot = observation.snapshot.bind(observation)
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let releaseSnapshot!: () => void
    const delayed = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const snapshotSpy = vi.spyOn(observation, 'snapshot').mockImplementation(async (...args) => {
      const result = await originalSnapshot(...args)
      markStarted()
      await delayed
      return result
    })

    const inFlight = provider.observe({ kind: 'snapshot', sessionId })
    await started
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    releaseSnapshot()
    await inFlight
    expect(provider.needsReobserve(sessionId)).toBe(true)

    snapshotSpy.mockRestore()
    await provider.observe({ kind: 'snapshot', sessionId })
    expect(provider.needsReobserve(sessionId)).toBe(false)
  })

  it('内部恢复旧 ref 也不能绕过交还观察门禁；输入事件保持为零', async () => {
    const { sessionId, ref } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    const restored = await provider.revalidate({ sessionId, refs: [ref] })
    expect(restored.restored.map(entry => entry.ref)).toContain(ref)
    const mark = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
    await expect(provider.execute({ sessionId, method: 'Runtime.evaluate', params: { expression: '1' } }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED' })
    expect(chrome.calls.slice(mark)).toEqual([])
    expect(provider.needsReobserve(sessionId)).toBe(true)
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    const again = await provider.revalidate({ sessionId, refs: [ref] })
    expect(again.failed).toEqual([{ ref, reason: 'document_identity_unknown' }])
  })

  it('接管只作废本会话 —— 别的会话照常可写（不误伤）', async () => {
    const first = await openWithRef()
    const second = await openWithRef()

    provider.setControlHolder(first.sessionId, 'human')

    await expect(provider.mutate({ kind: 'click', sessionId: second.sessionId, ref: second.ref }))
      .resolves.toMatchObject({ action: 'click' })
    await expect(provider.mutate({ kind: 'click', sessionId: first.sessionId, ref: first.ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
  })

  it('「开着 DevTools」那条（takeover）不拒写 —— 两条线不合并（防回归）', async () => {
    const { sessionId, ref } = await openWithRef()

    // `setTakeover` 是**观测**到的信号：它只让 snapshot 回执带个提示，不该挡住 agent 动手。
    // 哪天有人把 holder 与 takeover 合成一位，这条就会红。
    provider.setDevToolsTakeover(sessionId, true)

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('会话关掉后，它的接管窗口与簿记一起清掉（不留悬账）', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    await expect(provider.close(sessionId)).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    provider.setControlHolder(sessionId, 'agent')
    await provider.close(sessionId)

    // 会话没了，再切它的 holder 应当是静默 no-op（而不是抛「未知会话」之类的噪音）。
    expect(() => { provider.setControlHolder(sessionId, 'agent') }).not.toThrow()
  })

  it('交还后 navigate 拒写携带 dispatchState=not_dispatched，且不派发 CDP 命令', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    const mark = chrome.calls.length
    await expect(provider.navigate({ sessionId, url: 'https://example.com/next' }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
    expect(chrome.calls.slice(mark)).toEqual([])
  })

  it('PTC 批次内完成交还全页观察后，同批次写入被 BROWSER_OBSERVATION_UNREVIEWED 拦截，读操作放行，跨批次自动放行', async () => {
    const { sessionId } = await openWithRef()
    const batch1 = Symbol('ptc-batch-1')
    const batch2 = Symbol('ptc-batch-2')

    // 非交还时的普通全页观察不立屏障
    await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch1)
    await expect(provider.navigate({ sessionId, url: 'https://example.com/ok' }, undefined, batch1))
      .resolves.toMatchObject({ id: sessionId })

    // 交还后，在 batch1 内拍完整快照：清除 needsReobserve 并立下 batch1 屏障
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    const fresh = await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch1)
    if (fresh.kind !== 'snapshot') throw new Error('expected a snapshot')
    const freshRef = fresh.refs.find(target => target.anchor !== true)?.ref as string
    expect(provider.needsReobserve(sessionId)).toBe(false)

    // 同批次 batch1 内：navigate / click / execute 全被拒且带 not_dispatched，零 CDP 命令派发
    const mark = chrome.calls.length
    await expect(provider.navigate({ sessionId, url: 'https://example.com/blocked' }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })
    await expect(provider.mutate({ kind: 'click', sessionId, ref: freshRef }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })
    await expect(provider.execute({ sessionId, method: 'Runtime.evaluate', params: { expression: '1' } }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })
    expect(chrome.calls.slice(mark)).toEqual([])

    // 同批次 batch1 内：读操作（再拍全页快照）放行，且不能绕过清除既有屏障
    const again = await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch1)
    if (again.kind !== 'snapshot') throw new Error('expected a snapshot')
    const againRef = again.refs.find(target => target.anchor !== true)?.ref as string
    await expect(provider.navigate({ sessionId, url: 'https://example.com/still-blocked' }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })

    // 换批次 batch2 后自动清除屏障并放行
    await expect(provider.mutate({ kind: 'click', sessionId, ref: againRef }, undefined, batch2))
      .resolves.toMatchObject({ action: 'click' })
    await expect(provider.navigate({ sessionId, url: 'https://example.com/after-review' }, undefined, batch1))
      .resolves.toMatchObject({ id: sessionId })
  })

  it('人工再次接管重置 reobserveBarrierToken，普通直调清除 needsReobserve 不立屏障', async () => {
    const { sessionId } = await openWithRef()
    const batch = Symbol('ptc-batch')

    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch)
    await expect(provider.navigate({ sessionId, url: 'https://example.com/blocked' }, undefined, batch))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })

    // 人工再次接管并交还：屏障重置，错误回到 BROWSER_SNAPSHOT_REQUIRED
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    await expect(provider.navigate({ sessionId, url: 'https://example.com/after-handback' }, undefined, batch))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })

    // 普通直调（无 executionBatch）清除 needsReobserve 后不立屏障，后续写入立刻放行
    const direct = await provider.observe({ kind: 'snapshot', sessionId })
    if (direct.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    await expect(provider.navigate({ sessionId, url: 'https://example.com/direct-ok' }))
      .resolves.toMatchObject({ id: sessionId })
    // 即使随后在某 PTC 批次内写入也放行
    await expect(provider.navigate({ sessionId, url: 'https://example.com/batch-ok' }, undefined, batch))
      .resolves.toMatchObject({ id: sessionId })
  })
})

/**
 * P2（方案 §6.2 ①②③）+ D-5（§5.2）+ D-19（§13）。
 *
 * 三条放在同一个 describe 里，因为它们钉的是**同一条链**：页面在模型之外变过 → 攒着 →
 * 下一次回执夹带 → 顺带写进簿记；而「只改 query 的抖动不算换文档」是这条链的取数口径。
 */
describe('§6.2 决策时通知（P2）+ D-5 + D-19', () => {
  class DirtyProvider extends CdpBrowserProvider {
    /** 等价于「人在标签条上按了接管 / 交还」。 */
    setControlHolder(sessionId: string, holder: BrowserHolder): void {
      this.setHolder(sessionId, holder)
    }

    /** 等价于「人开了 DevTools」。 */
    setDevToolsTakeover(sessionId: string, active: boolean): void {
      this.setTakeover(sessionId, active)
    }

    /** §6.2 ③ 的簿记：页面文档这条伪状态的记录。 */
    documentRecord(sessionId: string): { owner: string; at: number; applied: unknown } | undefined {
      return this.stateRegistry.get(sessionId, PAGE_DOCUMENT_STATE_KEY)
    }
  }

  let chrome: FakeChrome
  let provider: DirtyProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new DirtyProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  /** 已建立的连接；事件注入走它。 */
  function socket(): FakeSocket {
    const found = chrome.sockets[0]
    if (found === undefined) throw new Error('no connection was opened')
    return found
  }

  /**
   * 补发 `open()` 那一次导航的事件。
   *
   * 夹具不模拟浏览器，所以 `open()` 期间不会有 `Page.frameNavigated` 进来 —— 而真实链路上有。
   * 不补这一条，累加器里的 `lastUrl` 会停在 `about:blank`，`route.from` 就成了一个假地址。
   * 它同时被 `open()` 记下的赊账抵掉，所以不会污染计数。
   */
  function emitOpenNavigation(url: string): void {
    emitCdp(socket(), 'Page.frameNavigated', { frame: { id: 'frame-1', loaderId: 'loader-1', url } })
  }

  /** 观察一次并窄化到快照（`observe` 的返回是 snapshot | screenshot 的联合）。 */
  async function fullSnapshot(sessionId: string): Promise<BrowserSnapshot> {
    const observed = await provider.observe({ kind: 'snapshot', sessionId })
    if (observed.kind !== 'snapshot') throw new Error('expected a snapshot')
    return observed
  }

  /** 开一个会话 + 全页快照；返回会话 id 与首个可用 ref。 */
  async function openWithRef(): Promise<{ sessionId: string; ref: string }> {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    return { sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }
  }

  it('全页快照回执带上「页面在模型之外变过」，并把锚点前移（下一次就干净了）', async () => {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)

    // open 自己引发的那一次导航不算：赊账抵掉 + `reset()`。
    const first = await fullSnapshot(session.id)
    expect(first.pageChanged).toBeUndefined()

    // 人工在两轮之间导航走了（这里靠事件流复现：地址也真的变了）。
    chrome.page = { url: 'https://example.com/report', title: 'Report' }
    emitCdp(socket(), 'Page.frameNavigated', {
      frame: { id: 'frame-1', loaderId: 'loader-2', url: 'https://example.com/report' },
    })

    const second = await fullSnapshot(session.id)
    expect(second.pageChanged).toMatchObject({
      navigated: 1,
      withinDocument: 0,
      route: { from: 'https://example.com/', to: 'https://example.com/report' },
    })
    // 「观察不到这条通道」不等于「观察到 0 次」：没有接管信号时整条不出现。
    expect(second.pageChanged).not.toHaveProperty('takeoverWindow')

    // 全页快照落地 = 锚点前移，同一笔账不会再报第二遍。
    const third = await fullSnapshot(session.id)
    expect(third.pageChanged).toBeUndefined()
  })

  it('mutate 回执也带（人工的操作落在两轮之间时，模型下一轮往往是 click 而不是 snapshot）', async () => {
    const { sessionId, ref } = await openWithRef()

    // 页面自己软导航了一次（pushState 换路由）—— 地址栏没换文档，但模型手里的 ref 已经不再可信。
    emitCdp(socket(), 'Page.navigatedWithinDocument', {
      frameId: 'frame-1',
      url: 'https://example.com/#/inbox',
    })

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result.navigated).toBe(false)
    expect(result.pageChanged).toMatchObject({
      navigated: 0,
      withinDocument: 1,
      route: { to: 'https://example.com/#/inbox' },
    })
  })

  it('自己动作引发的导航不报成「页面在模型之外变过」—— 那条已由 navigated 报过（§6.3 去重）', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.navigateOnClick = true

    const result = await provider.mutate({ kind: 'click', sessionId, ref })

    expect(result.navigated).toBe(true)
    expect(result.pageChanged).toBeUndefined()
  })

  it('③ 文档变化写进 TargetStateRegistry，让「谁 / 何时」真的可报', async () => {
    const { sessionId } = await openWithRef()

    chrome.page = { url: 'https://example.com/other', title: 'Other' }
    emitCdp(socket(), 'Page.frameNavigated', {
      frame: { id: 'frame-1', loaderId: 'loader-2', url: 'https://example.com/other' },
    })

    const record = provider.documentRecord(sessionId)
    expect(record).toBeDefined()
    // owner 是这套词表里「非本会话」的那一侧；插件在事件层分不出「真人」与「页面脚本」，
    // 所以回执文案按「本会话之外」写，不写死「有人」。
    expect(record?.owner).toBe('human')
    expect(record?.at).toBeGreaterThan(0)
    expect(record?.applied).toMatchObject({ navigated: 1 })
  })

  it('D-19：同 host+path 只换了 query（遥测令牌抖动）不作废纪元、不拦动作，只如实标脏', async () => {
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=AAA', title: 'cat - Google' }
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    // 同 host + 同 path，只有遥测参数变了 —— §5.1.2 ① 实测的那种「每次交互都抖一下」。
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=BBB', title: 'cat - Google' }

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result).toMatchObject({ navigated: false, epoch: snapshot.epoch })
    expect(result.pageChanged?.addressDrift).toBe(1)

    // 关键：纪元没被作废，同一个 ref 还能接着用（旧行为要让模型白重拍一次快照）。
    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('自己点击引发的「仅 query 变」软导航归因给这次点击，不报成「页面在本会话之外变过」', async () => {
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=AAA', title: 'cat - Google' }
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    // 这一次不是「页面在外面被人改了」，而是**这次点击自己**触发的软导航：
    // 页面脚本换了一批遥测令牌（`replaceState`），文档身份不变。
    //
    // 事件线看到 `Page.navigatedWithinDocument` → 被点击前记下的赊账抵掉（§6.3 去重）；
    // 轮询线（`detectNavigation`）随后也读到地址变了 —— 它必须**认出这是同一次变化**。
    // 修前它在这里又数了一笔 `addressDrift`，回执于是渲染成「PAGE CHANGED OUTSIDE THIS
    // SESSION … run webpage_snapshot (full)」：既把归因说反了，又让模型为一次遥测抖动
    // 白付一次全量重拍（中位 ≈5500 字符）—— 正是 D-19 要省掉的那笔。
    chrome.withinDocumentOnClick = 'https://www.google.com/search?q=cat&sxsrf=BBB'

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result.navigated).toBe(false)
    expect(result.pageChanged).toBeUndefined()

    // 纪元照旧没被作废：这一次点击的效果模型从回执自己的 `url` 就读得到（D-19 的口径）。
    expect(result.url).toBe('https://www.google.com/search?q=cat&sxsrf=BBB')
    expect(result.epoch).toBe(snapshot.epoch)
  })

  it('反向验证：地址变了但它**没进过事件流**时，轮询路径照旧如实标脏（兜底那一档还在）', async () => {
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=AAA', title: 'cat - Google' }
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    // **故意不发事件**：模拟 `Page.enable` 之前就加载完 / 事件丢失那一档 —— 事件线从头到尾
    // 没见过新地址，所以轮询线是这个变化唯一的观测者，它必须报出来。
    // 与上一条配对：同样的动作、同样的地址变化，**只差事件到没到**，读数必须相反。
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=BBB', title: 'cat - Google' }

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result.pageChanged).toMatchObject({
      navigated: 0,
      withinDocument: 0,
      addressDrift: 1,
      route: {
        from: 'https://www.google.com/search?q=cat&sxsrf=AAA',
        to: 'https://www.google.com/search?q=cat&sxsrf=BBB',
      },
    })
  })

  it('同一次外部软导航不会在两个桶里各记一笔（事件线报过 → 轮询线不重复记）', async () => {
    const { sessionId, ref } = await openWithRef()

    // 页面自己在外面软导航了一次，**事件到齐**（地址也真的变了，两条线都会看见它）。
    chrome.page = { url: 'https://example.com/#/inbox', title: 'Example' }
    emitCdp(socket(), 'Page.navigatedWithinDocument', {
      frameId: 'frame-1',
      url: 'https://example.com/#/inbox',
    })

    // 下一次点击的门 / 轮询同样读到「地址与纪元不同」—— 但那是**同一次**变化，事件线已经记过。
    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result.pageChanged?.withinDocument).toBe(1)
    expect(result.pageChanged?.addressDrift).toBeUndefined()
  })

  it('D-19 反向验证：path 真的换了照旧作废 + 抛 stale_document（放宽只针对 query/hash）', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.page = { url: 'https://example.com/other', title: 'Other' }

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF', reason: 'stale_document' }))
  })

  it('takeoverWindow：人按了接管 → 下一次回执报出来；交还本身不记', async () => {
    const { sessionId } = await openWithRef()

    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')

    const snapshot = await fullSnapshot(sessionId)
    expect(snapshot.pageChanged).toMatchObject({ takeoverWindow: 1, navigated: 0, withinDocument: 0 })
  })

  it('takeoverWindow：DevTools 被打开也算一次窗口（两条来源都进同一个桶）', async () => {
    const { sessionId } = await openWithRef()
    provider.setDevToolsTakeover(sessionId, true)

    const snapshot = await fullSnapshot(sessionId)
    expect(snapshot.pageChanged).toMatchObject({ takeoverWindow: 1 })
  })

  it('D-5：区域快照复用旧号换了指针 → 回执带 reboundRefs，且 epoch 不动（只报不作废）', async () => {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const full = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const submit = full.refs.find(entry => entry.name === 'Submit')
    if (submit === undefined) throw new Error('expected a Submit ref')

    // 「提交」被换成了一个**新节点**，role / name / 祖先路径一字不差 —— 于是 adopt 的唯一命中
    // 规则会复用旧号，把指针就地改写（§5.2 七步链的第 5 步）。
    chrome.axeNodes = PAGE_TREE.map(node =>
      node.backendDOMNodeId === 9 ? { ...node, backendDOMNodeId: 99 } : node)
    chrome.layoutBoxes = [
      { backendNodeId: 7, bounds: [0, 0, 200, 40] },
      { backendNodeId: 8, bounds: [0, 50, 200, 30] },
      { backendNodeId: 99, bounds: [0, 90, 200, 30] },
    ]

    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: session.id,
      region: { viewport: true },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')

    expect(regional.epoch).toBe(full.epoch)
    expect(regional.reboundRefs).toEqual([{ ref: submit.ref, role: 'button', name: 'Submit' }])
    // 区域快照不推进锚点：别的 ref 依然可用（D-5 选 C 的前提）。
    expect(regional.refs.find(entry => entry.name === 'Email')).toBeDefined()
  })

  it('D-5 反向验证：同一个节点被区域快照再次覆盖时**不报** rebound（别把重观察说成改绑）', async () => {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    await provider.observe({ kind: 'snapshot', sessionId: session.id })

    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: session.id,
      region: { viewport: true },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')

    expect(regional.reboundRefs).toBeUndefined()
  })
})

describe('CdpBrowserProvider 窗口输入权（并发网页操作方案 §4）', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    // 挂上输入权能力面 —— Electron 宿主就是这个角色；外部 Chrome 的「没有」由下面的
    // 回退用例显式验（缺省关闭，既有用例全部不受影响）。
    chrome.windowInputEnabled = true
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  /** 开会话并 snapshot，返回 sessionId 与第一个可操作 ref。 */
  async function openWithRef(target: AdoptableProvider = provider): Promise<{ sessionId: string; ref: string }> {
    const session = await target.open({})
    const snapshot = await target.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('快照里一个可操作 ref 都没有')
    return { sessionId: session.id, ref: first.ref }
  }

  /** 按 requestId 给挂起的 acquire 颁票（模拟宿主在预算内放行）。 */
  function grant(requestId: string, ticketId: string, tabId: string): void {
    const entry = chrome.windowInputPending.find(item => item.requestId === requestId)
    if (entry === undefined) throw new Error(`没有挂起的输入权申请：${requestId}`)
    entry.resolve({
      ticketId,
      requestId,
      tabId,
      epoch: 1,
      controlEpoch: 0,
      selectEpoch: 0,
      acquiredAt: Date.now(),
    })
  }

  it('click：临界区内 Input.* 带票，结束即清票并释放票据', async () => {
    const { sessionId, ref } = await openWithRef()

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result).toMatchObject({ action: 'click' })

    // open 的展示段先取一张窗口级票；click 再取一张标签票（方案 §3 open/click 行）。
    expect(chrome.windowInputAcquires.map(entry => entry.tabId)).toEqual(['', sessionId])
    const ticket = chrome.windowInputGranted.at(-1)
    expect(ticket?.requestId).toBe(`wi-${sessionId}-2`)
    const presses = chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(presses).toHaveLength(2)
    expect(presses.every(call => call.ticket?.ticketId === ticket?.ticketId)).toBe(true)
    // 临界区结束后票上下文清掉：settleMutation 等收尾命令不再带票。
    expect(chrome.calls.at(-1)?.ticket).toBeUndefined()
    // 两张票都归还了宿主（释放 ≠ 业务动作成功，只是窗口可交给下一动作）。
    expect(chrome.windowInputReleases).toEqual(['ticket-1', 'ticket-2'])
  })

  it('click：派发前同步双帧，等帧带票且先于解析、测量和鼠标事件（双窗口漏点击候选）', async () => {
    const { sessionId, ref } = await openWithRef()
    const before = chrome.calls.length

    await provider.mutate({ kind: 'click', sessionId, ref })

    const trace = chrome.calls.slice(before)
    const frames = trace.filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('requestAnimationFrame'))
    // 一次 click 恰一次等帧往返：多了就是重复等待，少了就是没有等到输入帧。
    expect(frames).toHaveLength(1)
    // 等帧发生在输入临界区内 —— 无票的等待等于没保护（票可能被撤销、人已接管）。
    expect(frames[0]?.ticket?.ticketId).toBe(chrome.windowInputGranted.at(-1)?.ticketId)
    const frameIndex = trace.indexOf(frames[0]!)
    // 顺序是这条修复的全部意义：先等帧，再量点，再派发。反过来量到的是旧布局。
    const measureIndex = trace.findIndex(call => call.method === 'DOM.resolveNode' || call.method === 'DOM.getBoxModel')
    const pressIndex = trace.findIndex(call => call.method === 'Input.dispatchMouseEvent')
    expect(measureIndex).toBeGreaterThan(frameIndex)
    expect(pressIndex).toBeGreaterThan(frameIndex)
    // 等帧本身不发输入、不激活：不得混进任何 Input.* / Page.bringToFront。
    const waitSegment = trace.slice(frameIndex, measureIndex)
    expect(waitSegment.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
  })

  it('click：页面没确认输入帧时在派发前拒绝，零鼠标副作用', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.inputFrameReady = false
    const before = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId, ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_PROTOCOL_ERROR',
        message: expect.stringContaining('did not confirm input frame readiness') as unknown as string,
      }),
    )
    expect(chrome.calls.slice(before).filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
    // 拒绝后票据照常归还，条目不会卡在「持票中」。
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })


  it('等帧期间取消：原信号透传到底层等待，零输入副作用，票据仍归还', async () => {
    const { sessionId, ref } = await openWithRef()
    const controller = new AbortController()
    chrome.hangInputFrames = true
    let fired = false
    chrome.onCall = (method: string, params: Record<string, unknown>): void => {
      if (fired || method !== 'Runtime.evaluate') return
      if (!String(params['expression']).includes('requestAnimationFrame')) return
      fired = true
      controller.abort()
    }
    const before = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId, ref }, controller.signal)).rejects.toThrow()
    expect(fired).toBe(true)
    expect(chrome.calls.slice(before).filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('等帧不落定：按原调用的命令预算收手，零鼠标副作用', async () => {
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, commandTimeoutMs: 200 }, chrome.transport())
    const { sessionId, ref } = await openWithRef()
    chrome.hangInputFrames = true
    const before = chrome.calls.length
    const started = Date.now()

    await expect(provider.mutate({ kind: 'click', sessionId, ref })).rejects.toThrow(/within 200 ms/)
    // 预算就是原调用那一档：既不能被等帧放大，也不能被吞成成功的空点击。
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(chrome.calls.slice(before).filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('没有窗口输入权（外部 Chrome）时不加等帧往返', async () => {
    chrome.windowInputEnabled = false
    // 能力面在构造时读取：必须在建 provider 之前摘掉，否则测的仍是 Electron 形状。
    const plain = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { sessionId, ref } = await openWithRef(plain)
    const before = chrome.calls.length

    await plain.mutate({ kind: 'click', sessionId, ref })

    // 等帧只在「有共享窗口、可能抢输入权」时才有意义；外部 Chrome 不能白白多一次往返。
    const frames = chrome.calls.slice(before).filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('requestAnimationFrame'))
    expect(frames).toHaveLength(0)
  })

  it('press：keyDown/keyUp 在同一张票的临界区内派发', async () => {
    const { sessionId, ref } = await openWithRef()

    await provider.mutate({ kind: 'press', sessionId, ref, key: 'Enter' })

    const keys = chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')
    expect(keys.map(call => call.params['type'])).toEqual(['keyDown', 'keyUp'])
    expect(keys.every(call => call.ticket?.ticketId === chrome.windowInputGranted.at(-1)?.ticketId)).toBe(true)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('fill：Input.insertText 带票（富文本输入路径）', async () => {
    chrome.fillEditable = true
    const { sessionId, ref } = await openWithRef()

    await provider.mutate({ kind: 'fill', sessionId, ref, value: 'hello' })

    const inserts = chrome.calls.filter(call => call.method === 'Input.insertText')
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.ticket?.ticketId).toBe(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('scroll：后台标签先带票激活，activateTarget 收到同一张票', async () => {
    chrome.canActivate = true
    chrome.activeTargetId = 'other-tab'
    const activatedTickets: (CdpWindowTicket | undefined)[] = []
    const activating: CdpTransport = {
      ...chrome.transport(),
      activateTarget: (targetId: string, _signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void> => {
        chrome.activateCalls.push(targetId)
        activatedTickets.push(ticket)
        return Promise.resolve()
      },
    }
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, activating)
    const { sessionId } = await openWithRef()

    await provider.mutate({ kind: 'scroll', sessionId, deltaY: 120 })

    expect(chrome.activateCalls).toContain(sessionId)
    expect(activatedTickets.at(-1)).toMatchObject({ tabId: sessionId })
  })

  it('tabs(activate)：agent 引起的前台变更同样走输入权，带票激活', async () => {
    chrome.canActivate = true
    const activatedTickets: (CdpWindowTicket | undefined)[] = []
    const activating: CdpTransport = {
      ...chrome.transport(),
      activateTarget: (targetId: string, _signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void> => {
        chrome.activateCalls.push(targetId)
        activatedTickets.push(ticket)
        return Promise.resolve()
      },
    }
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, activating)
    const { sessionId } = await openWithRef()

    await provider.tabs({ kind: 'activate', sessionId })

    expect(chrome.activateCalls).toEqual([sessionId])
    expect(activatedTickets.at(-1)).toMatchObject({ tabId: sessionId })
  })

  it('locate：scroll=false 纯读不申请输入权；scroll=true 才申请', async () => {
    const { sessionId, ref } = await openWithRef()
    const before = chrome.windowInputAcquires.length

    await provider.locate({ sessionId, ref })
    expect(chrome.windowInputAcquires).toHaveLength(before)

    await provider.locate({ sessionId, ref, scroll: true })
    expect(chrome.windowInputAcquires).toHaveLength(before + 1)
    expect(chrome.windowInputAcquires.at(-1)?.tabId).toBe(sessionId)
  })

  it('open 的展示段：取到票时随建标签命令下发，用完即还', async () => {
    const session = await provider.open({})

    expect(chrome.windowInputAcquires[0]).toMatchObject({ tabId: '', requestId: 'wi-window-1' })
    expect(chrome.newTabTickets[0]?.ticketId).toBe('ticket-1')
    expect(chrome.windowInputReleases).toContain('ticket-1')
    expect(session).toMatchObject({ id: 'tab-1' })
  })

  it('open 的展示段排队超时：不阻止建标签（宿主按无票自动展示排队）', async () => {
    chrome.windowInputGrantsTicket = false

    const session = await provider.open({ url: 'https://example.com/' })

    expect(session).toMatchObject({ id: 'tab-1' })
    expect(chrome.windowInputAcquires.map(entry => entry.tabId)).toEqual([''])
    expect(chrome.newTabTickets).toEqual([undefined])
  })

  it('人工持有前台（如用户自开标签页）时，open 不降级无票建标签，抛 BROWSER_WINDOW_HUMAN_FOREGROUND', async () => {
    chrome.windowInputHumanForeground = true

    await expect(provider.open({ url: 'https://example.com/' })).rejects.toMatchObject({
      code: 'BROWSER_WINDOW_HUMAN_FOREGROUND',
    })
    expect(chrome.windowInputAcquires.map(entry => entry.tabId)).toEqual([''])
    expect(chrome.newTabTickets).toEqual([])
  })

  it('脚本带 signal 时，人工前台拒绝绝不切走人工前台（无票建标签计数为空）', async () => {
    const foregroundSwitches: string[] = []
    const connection = {
      onClose: () => () => {},
      on: () => () => {},
      setWindowTicket() {},
      close() {},
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method === 'Runtime.evaluate') {
          const expression = String(params?.expression ?? '')
          if (expression.includes('readyState')) return { result: { value: true } }
          return { result: { value: { url: 'about:blank', title: '' } } }
        }
        return {}
      },
    }
    const transport = {
      async version() { return { browser: 'fake', webSocketDebuggerUrl: 'fake' } },
      async list() { return [] },
      async newTab(url: string, _signal?: unknown, ticket?: unknown) {
        if (ticket === undefined) foregroundSwitches.push(url)
        throw new Error('STOP_AFTER_CREATE')
      },
      async closeTarget() {},
      async connect() { return connection },
      windowInput: {
        async acquire(request: { onForegroundWait?: (waiting: boolean) => void }) {
          request.onForegroundWait?.(true)
          throw new BrowserError('human foreground', 'BROWSER_WINDOW_HUMAN_FOREGROUND')
        },
        async release() {},
        async cancel() { return { status: 'cancelled', stage: 'queued' } },
        async resolveBlocked() { return true },
        async onRevoked() { return () => {} },
      },
    }
    const controller = new AbortController()
    scriptInput.set(controller.signal, () => {})
    const local = new AdoptableProvider({ navigationTimeoutMs: 200 }, transport as unknown as CdpTransport)

    await expect(local.open({ url: 'https://example.com/' }, controller.signal)).rejects.toMatchObject({
      code: 'BROWSER_WINDOW_HUMAN_FOREGROUND',
    })
    expect(foregroundSwitches).toEqual([])
  })

  it('排队超时回执明确「等待输入权阶段、动作未派发、候补已移除」，且零输入副作用', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputGrantsTicket = false

    let caught: unknown
    try {
      await provider.mutate({ kind: 'click', sessionId, ref })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'BROWSER_WINDOW_INPUT_TIMEOUT' })
    // 回执文案（方案 §6.3）：等待输入权阶段、动作未派发、候补已移除。
    expect((caught as Error).message).toMatch(/waiting for window input rights/)
    expect((caught as Error).message).toMatch(/removed from the window queue/)
    // 一次鼠标/键盘/插入都不许出去：超时发生在派发之前。
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    // 没拿到票就没有可释放的票据（不制造幽灵释放）。
    expect(chrome.windowInputReleases).toEqual(['ticket-1'])
  })

  it('宿主迟迟不颁票：provider 按 budgetMs 等，不自己提前超时', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputDeferredAcquire = true

    const pending = provider.mutate({ kind: 'click', sessionId, ref })
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(1))
    expect(chrome.windowInputAcquires.at(-1)).toMatchObject({ tabId: sessionId, budgetMs: 15_000 })

    // 宿主在预算内放行：动作必须照常完成（provider 没有更短的本地时限）。
    grant(`wi-${sessionId}-2`, 'ticket-late', sessionId)
    await expect(pending).resolves.toMatchObject({ action: 'click' })
    expect(chrome.windowInputReleases).toContain('ticket-late')
  })

  it('输入权预算可配置：inputQueueBudgetMs 原样传给宿主申请', async () => {
    const tight = new AdoptableProvider({ navigationTimeoutMs: 200, inputQueueBudgetMs: 1234 }, chrome.transport())
    const { sessionId, ref } = await openWithRef(tight)

    expect(chrome.windowInputAcquires[0]).toMatchObject({ budgetMs: 1234 })
    await tight.mutate({ kind: 'click', sessionId, ref })
    expect(chrome.windowInputAcquires.at(-1)).toMatchObject({ tabId: sessionId, budgetMs: 1234 })
  })

  it('等待输入权期间取消：本地立刻拒绝，并走宿主取消协议确认候补移除', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputDeferredAcquire = true
    const controller = new AbortController()

    const pending = provider.mutate({ kind: 'click', sessionId, ref }, controller.signal)
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(1))
    controller.abort()

    let caught: unknown
    try {
      await pending
    } catch (error: unknown) {
      caught = error
    }
    expect((caught as Error).name).toBe('AbortError')
    // 宿主取消协议带的是本次申请的 requestId（可追可取消）。
    expect(chrome.windowInputCancels).toEqual([`wi-${sessionId}-2`])
  })

  it('取消之后宿主迟到的颁票不被使用（本地已拒绝，迟票不进临界区）', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputDeferredAcquire = true
    const controller = new AbortController()

    const pending = provider.mutate({ kind: 'click', sessionId, ref }, controller.signal)
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(1))
    controller.abort()
    await pending.catch(() => undefined)

    // 宿主在取消确认之后才放行 —— provider 早已收手：迟票不进任何临界区。
    grant(`wi-${sessionId}-2`, 'ticket-late', sessionId)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).not.toContain('ticket-late')
    expect(chrome.windowInputCancels).toContain('ticket-late')
  })

  it('人工接管撤销：派发前最后一道门拒绝，零输入副作用，票据仍归还', async () => {
    const { sessionId, ref } = await openWithRef()
    // 撤销通报搭在 click 临界区中段的第一次 evaluate 上（宿主异步通知的形状）。
    let fired = false
    chrome.onCall = (method: string): void => {
      if (fired || method !== 'Runtime.evaluate') return
      fired = true
      const ticket = chrome.windowInputGranted.at(-1)
      if (ticket === undefined) return
      chrome.windowInputRevokedListener?.({
        ticketId: ticket.ticketId,
        tabId: ticket.tabId,
        stage: 'dispatching',
        dispatched: false,
        reason: 'human-takeover',
      })
    }

    const caught = await provider.mutate({ kind: 'click', sessionId, ref }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toMatchObject({ code: 'BROWSER_WINDOW_INPUT_REVOKED' })
    // 未派发分支：结构化标出 not_dispatched，报告侧不必再从文案里猜。
    // 注意这条标记只说明「输入没发出去」，**不是**零页面副作用：click 的 scrollIntoView
    // 排在第二次撤销检查之前（见 provider.ts 的 assertInputNotRevoked 注释）。
    expect((caught as BrowserError).dispatchState).toBe('not_dispatched')

    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    // 临界区有界：拒绝也走 finally，票据归还宿主，不占着窗口不放。
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('撤销时已派发（含 blocked）：回执说「结果未知、禁止盲目重放」，不宣称零副作用', async () => {
    const { sessionId, ref } = await openWithRef()
    // 宿主在 blocked 里被控制代次变化撤销：stage='blocked'、dispatched=true
    // （window-input-queue.revokeAll 的形状）—— 输入可能已落地、结果未知。
    let fired = false
    chrome.onCall = (method: string): void => {
      if (fired || method !== 'Runtime.evaluate') return
      fired = true
      const ticket = chrome.windowInputGranted.at(-1)
      if (ticket === undefined) return
      chrome.windowInputRevokedListener?.({
        ticketId: ticket.ticketId,
        tabId: ticket.tabId,
        stage: 'blocked',
        dispatched: true,
        reason: 'control-changed',
      })
    }

    let caught: unknown
    try {
      await provider.mutate({ kind: 'click', sessionId, ref })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'BROWSER_WINDOW_INPUT_REVOKED' })
    // 已派发 / 结果未知的口径：不宣称「没有输入替你发出」，只要求先观察再决定。
    expect((caught as Error).message).toMatch(/may already have been dispatched/)
    expect((caught as Error).message).toMatch(/effect on the page is unknown/)
    expect((caught as Error).message).not.toMatch(/No input was dispatched/)
    // 已派发 / 结果未知：不设结构化标记，免得报告把它说成「没有作用到页面」。
    expect((caught as BrowserError).dispatchState).toBeUndefined()
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
  })

  it('mousePressed 已返回后撤销：不继续业务抬起，回执保留部分派发事实', async () => {
    const { sessionId, ref } = await openWithRef()
    let fired = false
    chrome.onCall = method => {
      if (fired || method !== 'Input.dispatchMouseEvent') return
      fired = true
      const ticket = chrome.windowInputGranted.at(-1)!
      chrome.windowInputRevokedListener?.({ ticketId: ticket.ticketId, tabId: ticket.tabId,
        stage: 'finishing', dispatched: true, reason: 'human-takeover' })
    }
    await expect(provider.mutate({ kind: 'click', sessionId, ref })).rejects.toThrow(/may already have been dispatched/)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params['type'])).toEqual(['mousePressed'])
  })

  it('transport 没有输入权能力（外部 Chrome）：回退老路径照旧派发，不宣称窗口级保护', async () => {
    const plain = new FakeChrome()
    plain.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, plain.transport())
    const { sessionId, ref } = await openWithRef()

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result).toMatchObject({ action: 'click' })
    expect(plain.windowInputAcquires).toHaveLength(0)
    expect(plain.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('两个对话共享一个窗口：申请各自排队，宿主按序颁票，provider 只等不抢', async () => {
    const other = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const a = await openWithRef(provider)
    const b = await openWithRef(other)
    // 两个会话都开好之后再挂起颁票 —— 只让两个 click 的申请排队。
    chrome.windowInputDeferredAcquire = true

    // 两个动作同时进入输入权申请（互斥由宿主强制执行，provider 侧只是排队等）。
    const pendingA = provider.mutate({ kind: 'click', sessionId: a.sessionId, ref: a.ref })
    const pendingB = other.mutate({ kind: 'click', sessionId: b.sessionId, ref: b.ref })
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(2))

    const tail = chrome.windowInputAcquires.slice(-2)
    expect(tail.map(entry => entry.tabId).sort()).toEqual([a.sessionId, b.sessionId].sort())
    expect(tail.every(entry => entry.budgetMs === 15_000)).toBe(true)

    // 宿主先放行 A：A 的临界区跑完并归还票据，B 仍在候补（没有被本地超时打掉）。
    grant(`wi-${a.sessionId}-2`, 'ticket-A', a.sessionId)
    await expect(pendingA).resolves.toMatchObject({ action: 'click' })
    expect(chrome.windowInputReleases).toContain('ticket-A')
    expect(chrome.windowInputPending.map(entry => entry.requestId)).toEqual([`wi-${b.sessionId}-2`])

    grant(`wi-${b.sessionId}-2`, 'ticket-B', b.sessionId)
    await expect(pendingB).resolves.toMatchObject({ action: 'click' })
    expect(chrome.windowInputReleases).toContain('ticket-B')
  })
})

/**
 * 十轮长会话的复现夹具：900 行历史 + 末尾「本轮回复」+「发送」。
 * 默认全页 800 行预算会**从头保留**，恰好把本轮回复截掉（原始会话后三轮
 * 100/202/335 条未返回）；tail 从文档末尾读则必然包含它。
 */
function longConversationTree(historyLines = 900): AxNode[] {
  const childIds = Array.from({ length: historyLines + 2 }, (_, index) => `n${String(index)}`)
  return [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['wrap'], ignored: false },
    { nodeId: 'wrap', role: { value: 'generic' }, childIds, ignored: false },
    ...Array.from({ length: historyLines }, (_, index) => ({
      nodeId: `n${String(index)}`,
      role: { value: 'heading' },
      name: { value: `历史第 ${String(index + 1)} 行` },
      ignored: false,
      backendDOMNodeId: 1000 + index,
    })),
    { nodeId: `n${String(historyLines)}`, role: { value: 'heading' }, name: { value: '本轮回复' }, ignored: false, backendDOMNodeId: 9000 },
    { nodeId: `n${String(historyLines + 1)}`, role: { value: 'button' }, name: { value: '发送' }, ignored: false, backendDOMNodeId: 9001 },
  ]
}

describe('连续对话观察：尾部有界读取与区域继承（会话 07e69431）', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = longConversationTree()
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('全页 800 行预算会截掉当前轮；tail 从文档末尾读能拿回本轮回复', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(full.truncated).toBe(true)
    expect(full.outline).not.toContain('本轮回复')

    const tailed = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { tail: true } })
    if (tailed.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(tailed).toMatchObject({ scope: 'tail', scopeReason: 'default_reply_tail' })
    expect(tailed.outline).toContain('本轮回复')
    expect(tailed.outline).toContain('发送')
    expect(tailed.outline).not.toContain('历史第 1 行')
    expect(tailed.tailLines).toBeLessThanOrEqual(200)
    expect(tailed.tailOmittedLines).toBeGreaterThan(0)
    // 主动省略的头部行数与预算截断分开报告，不能混成一个数。
    expect(tailed.tailOmittedLines).not.toBe(tailed.droppedElements)
  })

  it('独立 wait 无有效回复区时默认落到 tail，不再整页重拍', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const waited = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true,
    })
    if (waited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(waited).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
    expect(waited.outline).toContain('本轮回复')
  })

  it('显式 tail 行数被记住；previous 继承按当前页面重算而不是复用旧大纲', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const explicit = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { tail: true, tailLines: 5 },
    })
    if (explicit.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(explicit.tailLines).toBe(5)
    expect(explicit.tailOmittedLines).toBeGreaterThan(0)

    const inherited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    if (inherited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(inherited).toMatchObject({ scope: 'tail', scopeReason: 'inherited_tail_recomputed', tailLines: 5 })
    expect(inherited.outline).toContain('本轮回复')
  })

  it('tail 是文档顺序，不随滚动位置变化，也不需要布局盒', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.scrollTopValue = 0
    const beforeScroll = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { tail: true } })
    chrome.scrollTopValue = 12_345
    const afterScroll = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { tail: true } })
    if (beforeScroll.kind !== 'snapshot' || afterScroll.kind !== 'snapshot') throw new Error('expected snapshots')
    expect(beforeScroll.scrollTop).toBe(0)
    expect(afterScroll.scrollTop).toBe(12_345)
    expect(afterScroll.outline).toBe(beforeScroll.outline)
    expect(chrome.calls.some(call => call.method === 'Page.getLayoutMetrics')).toBe(false)
  })

  it('viewport 也是可继承区域，但每次按当前视口重算', async () => {
    await provider.open({})
    // 视口内只放本轮回复与发送按钮：几何区域按布局盒裁剪，必须有盒才可能命中。
    chrome.layoutBoxes = [
      { backendNodeId: 9000, bounds: [0, 600, 400, 30] },
      { backendNodeId: 9001, bounds: [0, 640, 120, 30] },
    ]
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const viewport = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { viewport: true } })
    if (viewport.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(viewport.scope).toBe('viewport')
    const inherited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    if (inherited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(inherited).toMatchObject({ scope: 'viewport', scopeReason: 'inherited_viewport_recomputed' })
    expect(chrome.calls.filter(call => call.method === 'Page.getLayoutMetrics')).toHaveLength(2)
  })

  it('等待期间出现全局浮层：tail 也必须回退全页并清空继承', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.overlay = { role: 'dialog', name: '确认', hint: '#confirm' }
    const guarded = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true,
    })
    if (guarded.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(guarded).toMatchObject({ scope: 'full', scopeReason: 'global_overlay' })
    expect(guarded.tailOmittedLines).toBeUndefined()
    expect(guarded.tailLines).toBeUndefined()
    chrome.overlay = null
    const next = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    if (next.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(next).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
  })
})

describe('本轮回复完成证据：只有本轮独有文本标记才 verified', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('等待前不存在、等待中出现的本轮标记 → verified / exclusive_text_marker', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.markerPresentBeforeWait = false
    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: '本轮完成' })
    expect(result.waitEvidence).toMatchObject({
      condition: 'text', conditionMet: true, completion: 'verified',
      basis: 'exclusive_text_marker', newContent: 'observed',
    })
    const baselines = chrome.calls.filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('textPresent'))
    expect(baselines).toHaveLength(2)
    // 第一条基线必须带本轮标记，且发生在等待轮询之前（旧轮标记不能拿来充数）。
    expect(String(baselines[0]?.params['expression'])).toContain('本轮完成')
    expect(String(baselines[1]?.params['expression'])).not.toContain('本轮完成')
    const baselineAt = chrome.calls.findIndex(call => String(call.params['expression']).includes('textPresent'))
    const pollAt = chrome.calls.findIndex(call => String(call.params['expression']).includes('innerText')
      && !String(call.params['expression']).includes('textPresent'))
    expect(baselineAt).toBeLessThan(pollAt)
  })

  it('等待前就存在的旧轮标记 → unverified / preexisting_marker', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.markerPresentBeforeWait = true
    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: '上一轮已完成' })
    expect(result.waitEvidence).toMatchObject({
      condition: 'text', conditionMet: true, completion: 'unverified', basis: 'preexisting_marker',
    })
  })

  it('动作前注入的 preactionBaseline 优先于等待开始时采样，快速更新不再误判旧标记', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.markerPresentBeforeWait = true
    const result = await provider.mutate({
      kind: 'wait', sessionId: 'tab-1', text: '本轮完成',
      preactionBaseline: { length: 0, textPresent: false },
    })
    expect(result.waitEvidence).toMatchObject({
      condition: 'text', conditionMet: true, completion: 'verified', basis: 'exclusive_text_marker',
    })
    const baseline = await provider.readWaitTextBaseline('tab-1', '本轮完成')
    expect(baseline).toEqual({ length: expect.any(Number), textPresent: true })
  })

  it('基线读不到 → unverified / baseline_unavailable，不把探测失败当成本轮证据', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.baselineUnavailable = true
    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: '本轮完成' })
    expect(result.waitEvidence).toMatchObject({
      completion: 'unverified', basis: 'baseline_unavailable', newContent: 'unknown',
    })
  })

  it('页面安静、固定延时、节点变化都只能 unverified', async () => {
    chrome.readyStateComplete = true
    chrome.domMutationDelta = 0
    const stableProvider = new CdpBrowserProvider({
      navigationTimeoutMs: 200, stableQuietWindowMs: 20, stableNetworkGraceMs: 50,
    }, chrome.transport())
    await stableProvider.open({})
    await stableProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const stable = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 400 })
    expect(stable.waitEvidence).toMatchObject({ condition: 'stable', completion: 'unverified', basis: 'quiet_only' })

    const timed = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 5 })
    expect(timed.waitEvidence).toMatchObject({ condition: 'time', completion: 'unverified', basis: 'fixed_delay' })

    const snapshot = await stableProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = snapshot.refs.find(entry => entry.anchor !== true)?.ref
    if (ref === undefined) throw new Error('missing actionable ref')
    chrome.elementConnected = false
    const node = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(node.waitEvidence).toMatchObject({ condition: 'ref', completion: 'unverified', basis: 'node_only' })
  })

  it('条件未命中/超时 → unverified / timeout，且不再发第二次探测', async () => {
    const timeoutProvider = new CdpBrowserProvider({ waitTimeoutMs: 120 }, chrome.transport())
    await timeoutProvider.open({})
    chrome.waitTextFound = false
    const result = await timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'Never' })
    expect(result.waitEvidence).toMatchObject({
      conditionMet: false, completion: 'unverified', basis: 'timeout', newContent: 'unknown',
    })
    const baselines = chrome.calls.filter(call => String(call.params['expression']).includes('textPresent'))
    expect(baselines).toHaveLength(1)
  })
})

describe('AC-27 view=content 只读正文提取安全不变式', () => {
  it('跳过 Accessibility.getFullAXTree/DOMSnapshot/withRowContextHashes，不改 epoch/refs、不清 needsReobserve、不重置 dirty', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 101,
        role: { value: 'RootWebArea' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        backendDOMNodeId: 102,
        role: { value: 'button' },
        name: { value: '打开' },
        parentId: '1',
      },
    ]
    chrome.contentDistillResult = {
      text: '# 文档\n\n正文 5 days ago [2026-12-17T11:51:53Z]',
      headings: ['# 文档'],
      totalChars: 42,
      truncated: false,
      sectionMatched: true,
    }
    const provider = new CdpBrowserProvider({}, chrome.transport())
    await provider.open({ url: 'https://example.com/' })
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('expected socket')
    // 消费掉 open() 自己记的赊账，与真实浏览器的 Page.frameNavigated 一致。
    emitCdp(socket, 'Page.frameNavigated', { frame: { id: 'frame-1', loaderId: 'loader-1', url: 'https://example.com/' } })
    const initial = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (initial.kind !== 'snapshot') throw new Error('expected snapshot')
    const initialEpoch = initial.epoch
    const firstRef = initial.refs.find(r => r.role === 'button')?.ref
    expect(firstRef).toBeDefined()

    // 模拟人工接管后交还（needsReobserve=true），并记录一次外部同文档变化使 dirty 非空。
    const internal = (provider as unknown as { sessions: Map<string, { needsReobserve: boolean; dirty: { report: () => unknown } }> }).sessions.get('tab-1')!
    internal.needsReobserve = true
    emitCdp(socket, 'Page.navigatedWithinDocument', { frameId: 'frame-1', url: 'https://example.com/#section' })
    expect(provider.needsReobserve('tab-1')).toBe(true)

    chrome.calls.length = 0
    const content = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', view: 'content', section: '文档' })
    expect(content.kind).toBe('snapshot')
    if (content.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(content.view).toBe('content')
    expect(content.scope).toBe('content:文档')
    expect(content.epoch).toBe(initialEpoch)
    expect(content.refs).toEqual([])
    expect(content.headings).toEqual(['# 文档'])
    expect(content.totalChars).toBe(42)
    expect(content.section).toBe('文档')
    expect(content.sectionMatched).toBe(true)
    expect(content.pageChanged?.withinDocument).toBe(1)

    // 关键：完全跳过重型 AX/DOMSnapshot 与 rowContextHashes 调用。
    const methods = chrome.calls.map(c => c.method)
    expect(methods).not.toContain('Accessibility.getFullAXTree')
    expect(methods).not.toContain('DOMSnapshot.captureSnapshot')
    expect(methods).not.toContain('Runtime.callFunctionOn')

    // 关键：交还后的 needsReobserve 仍为 true；dirty 未被 reset；原有 refs 未被作废。
    expect(provider.needsReobserve('tab-1')).toBe(true)
    expect(internal.dirty.report()).toMatchObject({ withinDocument: 1 })
    const secondContent = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', view: 'content' })
    if (secondContent.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(secondContent.pageChanged?.withinDocument).toBe(1)
    expect(secondContent.epoch).toBe(initialEpoch)
    expect(provider.lookupBackend('tab-1', 102)?.ref).toBe(firstRef)
  })

  it('press 支持组合键 modifiers，无 modifiers 保持旧两次派发不变，异常时仍在 finally 逆序抬起（AC-32）', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 101,
        role: { value: 'RootWebArea' },
        name: { value: 'Example' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        backendDOMNodeId: 102,
        role: { value: 'button' },
        name: { value: '打开' },
        parentId: '1',
      },
    ]
    const provider = new CdpBrowserProvider({}, chrome.transport())
    await provider.open({ url: 'https://example.com/' })
    const initial = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (initial.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = initial.refs.find(r => r.role === 'button')!.ref

    const keyEvents = (start: number) => chrome.calls
      .slice(start)
      .filter(call => call.method === 'Input.dispatchKeyEvent')
      .map(call => call.params)

    // 1. 无 modifiers：精确保持旧的两次派发且无多余字段。
    let mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter' })
    const plain = keyEvents(mark)
    expect(plain).toHaveLength(2)
    expect(plain[0]).toMatchObject({ type: 'keyDown', key: 'Enter', text: '\r' })
    expect(plain[0]).not.toHaveProperty('modifiers')
    expect(plain[1]).toMatchObject({ type: 'keyUp', key: 'Enter' })

    // 2. Shift+Enter：保留 text: '\r' 以换行，bit=8。
    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter', modifiers: ['Shift'] })
    expect(keyEvents(mark)).toEqual([
      { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 8 },
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8, text: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 },
      { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 0 },
    ])

    // 3. Control+a：省略 text，附带 commands: ['selectAll']。
    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'a', modifiers: ['Control'] })
    const ctrlA = keyEvents(mark)
    expect(ctrlA[1]).toMatchObject({ type: 'keyDown', key: 'a', modifiers: 2, commands: ['selectAll'] })
    expect(ctrlA[1]).not.toHaveProperty('text')
    expect(ctrlA[3]).toMatchObject({ type: 'keyUp', key: 'Control', modifiers: 0 })

    // 4. Control+k：省略 text，无 commands。
    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'k', modifiers: ['Control'] })
    const ctrlK = keyEvents(mark)
    expect(ctrlK[1]).toMatchObject({ type: 'keyDown', key: 'k', modifiers: 2 })
    expect(ctrlK[1]).not.toHaveProperty('text')
    expect(ctrlK[1]).not.toHaveProperty('commands')

    // 4b. Control+Shift+z -> redo；Control+Shift+a 不误附带 selectAll。
    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'z', modifiers: ['Control', 'Shift'] })
    const ctrlShiftZ = keyEvents(mark)
    expect(ctrlShiftZ[2]).toMatchObject({ type: 'keyDown', key: 'z', modifiers: 10, commands: ['redo'] })
    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'a', modifiers: ['Control', 'Shift'] })
    const ctrlShiftA = keyEvents(mark)
    expect(ctrlShiftA[2]).toMatchObject({ type: 'keyDown', key: 'a', modifiers: 10 })
    expect(ctrlShiftA[2]).not.toHaveProperty('commands')

    // 5. 多修饰键 Control+Shift 逆序抬起，且主键 keyDown 抛错时仍释放修饰键。
    let injected = false
    chrome.onCall = (method, params) => {
      if (!injected && method === 'Input.dispatchKeyEvent' && params['type'] === 'keyDown' && params['key'] === 'z') {
        injected = true
        throw new Error('simulated keyDown failure')
      }
    }
    mark = chrome.calls.length
    await expect(provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'z', modifiers: ['Control', 'Shift'] }))
      .rejects.toThrow(/simulated keyDown failure/)
    const aborted = keyEvents(mark)
    expect(aborted.map(e => `${String(e['type'])}:${String(e['key'])}:${String(e['modifiers'])}`)).toEqual([
      'rawKeyDown:Control:2',
      'rawKeyDown:Shift:10',
      'keyUp:Shift:2',
      'keyUp:Control:0',
    ])
  })
})
