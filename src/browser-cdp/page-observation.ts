/** 页面快照、区域筛选与截图；ref 发布及正文采集集中维护。 */

import {
  type BrowserObserveRequest,
  type BrowserSnapshot,
  BrowserError,
  type BrowserScreenshot,
} from '../browser/types.ts'
import {
  type AxNode,
  filterAxTreeByBackendIds,
  buildOutline,
  collectDatetimeByBackendId,
  countReferenceableRows,
  resolveSnapshotLimits,
  renderOutline,
  renderOverlayNotice,
  sliceOutlineTail,
  DEFAULT_TAIL_LINES,
  MAX_TAIL_LINES,
  MAX_SNAPSHOT_LINES,
  type SnapshotBuildOptions,
  type SnapshotLimits,
  type SnapshotOutline,
  type BoxRect,
  boundsToBox,
  boxesIntersect,
} from './snapshot.ts'
import type {
  SessionState,
  AxTreeResult,
  OverlayProbe,
  EvaluateResult,
  ScreenshotClip,
  CaptureResult,
  CaptureSnapshotResult,
  LayoutMetricsResult,
  CallFunctionResult,
  DescribeNodeResult,
  DomNodeDescription,
  KnownFrame,
} from './provider-session.ts'
import { documentPathOf, projectIncremental, unitsFromLines } from './incremental-snapshot.ts'
import { PageNodes } from './page-nodes.ts'
import { PageNavigation } from './page-navigation.ts'
import {
  EDITABLE_COMPUTED_STYLES,
  classifyHiddenEditableNodes,
  findEditableCandidateIds,
} from './editable-visibility.ts'
import { OVERLAY_PROBE_EXPRESSION, OVERLAY_CONTAINER_EXPRESSION, ENCLOSING_BLOCK_FUNCTION, CHALLENGE_PROBE_EXPRESSION } from './page-scripts.ts'
import { classifyChallenge, failedChallenge, parseChallengeFacts, type ChallengeMemory, type ChallengeReport } from './challenge-probe.ts'
import { pngDimensions, viewportBoxFromMetrics } from './provider-helpers.ts'
import {
  layoutDrift,
  MARK_BOX_FUNCTION,
  paintReadyMarks,
  parseMarkBox,
  pixelScale,
  selectMarks,
  type MarkCandidate,
  type ViewStamp,
} from './screenshot-marks.ts'
import type { ResolvedConfig } from './provider-config.ts'
import { embedChildFrames } from './frame-snapshot.ts'
import { buildContentDistillExpression, parseContentDistillResult } from './page-content.ts'

export class PageObservation {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs' | 'snapshotLimits'>,
    private readonly nodes: PageNodes,
    private readonly navigation: PageNavigation,
    private readonly takeoverEntry = false,
  ) {}

  /**
   * 观察：可访问性树 → 大纲 → 分配 ref（推进纪元）。
   *
   * `maxLines` 只有调用方显式给时才改限额（见 {@link resolveSnapshotLimits}：行数预算和字符
   * 预算一起抬，否则只抬一半会「我调大了还是截断」。长文页默认 800 行必截，这是报告 S3 的
   * 原始问题 —— 现在模型可以自己要求多看几屏）。
   *
   * 四种范围：全页（`publish`，推进纪元）/ `region.ref`（给定 ref 的子树或标题章节）/
   * `region.viewport`·`region.box`（几何区域）/ `region.enclosing`（**动作后默认**：
   * 被操作元素所在的区块，见 {@link enclosingAnchor}）。后三种都走 `adopt`（不换表），
   * 并且 `enclosing` 解析不出来时静默降级成全页。
   */
  async snapshot(
    session: SessionState,
    signal?: AbortSignal,
    maxLines?: number,
    region?: Extract<BrowserObserveRequest, { kind: 'snapshot' }>['region'],
    guardGlobal = false,
    incremental = false,
    forceFull = false,
  ): Promise<BrowserSnapshot> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    let scopeReason: BrowserSnapshot['scopeReason']
    const regionKinds = [
      region?.ref !== undefined,
      region?.enclosing !== undefined,
      region?.previous === true,
      region?.tail === true,
      region?.viewport === true,
      region?.box !== undefined,
    ].filter(Boolean).length
    if (regionKinds > 1) {
      throw new BrowserError(
        'region.ref, region.enclosing, region.previous, region.tail, region.viewport and region.box are mutually exclusive; pass exactly one',
        'BROWSER_PROTOCOL_ERROR',
      )
    }
    let limits = resolveSnapshotLimits(this.config.snapshotLimits, maxLines)
    let regional = regionKinds === 1
    let prebuiltOutline: SnapshotOutline | undefined
    let tailOmittedLines: number | undefined
    let tailBudget: number | undefined
    let scrollTop: number | undefined
    let hiddenEditableIds: ReadonlySet<number> | undefined
    let datetimeByBackendId: ReadonlyMap<number, string> | undefined
    let outlineOptions: SnapshotBuildOptions | undefined
    const makeOutlineOptions = (
      ids: ReadonlySet<number> | undefined,
      datetimes?: ReadonlyMap<number, string>,
    ): SnapshotBuildOptions | undefined => {
      const pageUrl = session.url.length > 0 ? session.url : undefined
      if (ids === undefined && pageUrl === undefined && (datetimes === undefined || datetimes.size === 0)) return undefined
      return {
        ...ids !== undefined ? { hiddenEditableIds: ids } : {},
        ...pageUrl !== undefined ? { pageUrl } : {},
        ...datetimes !== undefined && datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
      }
    }
    if (region?.enclosing !== undefined || region?.previous === true) {
      // SPA 路由或查询串（history.pushState / replaceState / ?q=...）相对上次全页观察变化时，
      // 不再锁死在旧输入框区块（enclosing）或默认文档尾部（tail），改从主内容顶部重拍全页。
      const baselineUrl = session.lastFullObservationUrl ?? session.url
      if (baselineUrl.length > 0) {
        const liveMeta = await this.navigation.readPageMeta(session.connection, signal)
        if (liveMeta !== undefined && liveMeta.url.length > 0 && liveMeta.url !== baselineUrl) {
          region = undefined
          regional = false
          scopeReason = undefined
        }
      }
    }
    if (region?.previous === true) {
      const previous = session.lastObservationRegion
      const valid = previous !== undefined
        && previous.epoch === session.refs.currentEpoch
        && previous.controlGeneration === session.controlGeneration
      if (valid && previous?.kind === 'ref' && previous.ref !== undefined) {
        // ref 继承按锚点重新解析；锚点已消失时失效恢复到全页（不猜新目标）。
        try {
          const inherited = await this.snapshot(session, signal, maxLines, { ref: previous.ref }, guardGlobal, incremental, forceFull)
          // 内层若因全局浮层等回退全页，它给出的失效/兜底原因比「继承成功」更重要，
          // 不能被外层覆盖成 inherited_ref（否则模型会误以为仍只读了回复区）。
          const inheritedScope = inherited.kind === 'snapshot' ? inherited.scope : undefined
          if (inheritedScope !== undefined && inheritedScope.startsWith('ref:')) {
            return { ...inherited, scopeReason: 'inherited_ref' as const }
          }
          return inherited
        } catch (error) {
          if (!(error instanceof BrowserError) || !['BROWSER_STALE_REF', 'BROWSER_SNAPSHOT_REQUIRED'].includes(error.code)) throw error
          scopeReason = 'anchor_unavailable'
          region = undefined
          regional = false
        }
      } else if (valid) {
        // tail / viewport / box 继承 = 按**当前页面**重新求值，不复用上次观察的 DOM 节点。
        // 滚动后的语义：tail 读当前文档末尾，viewport 读当前视口，box 读当前坐标下的内容。
        if (previous?.kind === 'tail') {
          region = { tail: true, ...previous.tailLines !== undefined ? { tailLines: previous.tailLines } : {} }
          scopeReason = 'inherited_tail_recomputed'
        } else if (previous?.kind === 'viewport') {
          region = { viewport: true }
          scopeReason = 'inherited_viewport_recomputed'
        } else if (previous?.box !== undefined) {
          region = { box: previous.box }
          scopeReason = 'inherited_box_recomputed'
        } else {
          region = { tail: true }
          scopeReason = 'no_previous_region'
        }
      } else {
        const actionBlock = session.lastActionBlockObservation
        const recentActionBlock = actionBlock !== undefined
          && actionBlock.epoch === session.refs.currentEpoch
          && actionBlock.controlGeneration === session.controlGeneration
        if (previous !== undefined) {
          // 纪元或控制代次已变：继承状态失效，按失效恢复回退**全页**，不猜新区域。
          scopeReason = 'previous_region_expired'
          region = undefined
          regional = false
        } else {
          // 区分「没有前次区域」「前次是动作区块（输入框区块不是回复区）」，避免把继承空转
          // 伪装成正常；隐式兜底按较紧凑的尾部 80 行读取，避免无脑倾倒 200 行页脚/旧条目噪声。
          scopeReason = recentActionBlock ? 'previous_region_is_action_block' : 'no_previous_region'
          region = { tail: true, tailLines: 80 }
        }
      }
    }
    const controlGeneration = session.controlGeneration
    let nodes: readonly AxNode[]
    let outsideRegion: number | undefined
    let globalNodes: readonly AxNode[] | undefined
    if (region?.enclosing !== undefined) {
      // 动作驱动的默认观察：区域 = 被操作元素所在的区块（见 ENCLOSING_BLOCK_FUNCTION）。
      // 三种「不可用」都回退全页，且**不报错** —— 这是一次附带的观察，不能因为点了导航链接
      // 把元素点没了就让「点击已派发」的调用方收到一个观察失败：
      //   ① 元素已经不在了（`enclosingAnchor` 返回 undefined）；
      //   ② 区块在 DOM 里找得到、但 AX 里没有可呈现内容（`keep` 为空）。
      // 全页 AX 用来过滤区块并计算区域外条目。锚点解析不读这棵树，两者并行。
      const [full, anchor] = await Promise.all([
        session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options),
        this.enclosingAnchor(session, region.enclosing, signal),
      ])
      globalNodes = full.nodes ?? []
      const keep = anchor === undefined ? undefined : await this.backendIdsInSubtree(session, anchor, signal)
      const filtered = keep === undefined ? [] : filterAxTreeByBackendIds(full.nodes ?? [], keep)
      if (filtered.length === 0) {
        scopeReason = anchor === undefined ? 'anchor_unavailable' : 'empty_region'
        regional = false
        globalNodes = undefined
        nodes = full.nodes ?? []
        const hints = await this.resolveOutlineHints(session, nodes, signal)
        hiddenEditableIds = hints.hiddenEditableIds
        datetimeByBackendId = hints.datetimeByBackendId
        outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId)
      } else {
        nodes = filtered
        const cached = session.lastHiddenEditable
        if (cached !== undefined
          && cached.epoch === session.refs.currentEpoch
          && cached.controlGeneration === controlGeneration) {
          hiddenEditableIds = cached.ids.size > 0 ? cached.ids : undefined
          datetimeByBackendId = await this.resolveDatetimeMap(session, signal)
        } else {
          const hints = await this.resolveOutlineHints(session, full.nodes ?? [], signal)
          hiddenEditableIds = hints.hiddenEditableIds
          datetimeByBackendId = hints.datetimeByBackendId
        }
        outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId)
        const partOutline = buildOutline(nodes, limits, outlineOptions)
        outsideRegion = Math.max(0, countReferenceableRows(full.nodes ?? [], limits, outlineOptions) - partOutline.rows.length)
        prebuiltOutline = partOutline
      }
    } else if (region?.ref !== undefined) {
      const target = session.refs.resolve(region.ref)
      let fullNodes: readonly AxNode[]
      let reusedCapture: { captured: CaptureSnapshotResult; scale: number } | undefined
      if (target.anchor === true) {
        // heading 本身的 partial AX 不含后续兄弟正文；按真实 DOM 章节范围筛完整 AX。
        // 全 AX 与 DOM 快照互不依赖，并行取回后再算章节。
        const objectId = await this.nodes.resolveObjectId(session, region.ref, signal)
        try {
          const [full, captured, metrics] = await Promise.all([
            session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options),
            this.captureStructure(session, signal, true),
            session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, options).catch(() => undefined),
          ])
          fullNodes = full.nodes ?? []
          reusedCapture = { captured, scale: layoutScaleFromMetrics(metrics) }
          const keep = this.headingIds(target.backendNodeId, fullNodes, captured)
          nodes = filterAxTreeByBackendIds(fullNodes, keep)
        } finally {
          this.nodes.releaseObject(session, objectId, signal)
        }
      } else {
        const [full, partial] = await Promise.all([
          session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options),
          session.connection.send<AxTreeResult>(
            'Accessibility.getPartialAXTree', { backendNodeId: target.backendNodeId }, options,
          ),
        ])
        fullNodes = full.nodes ?? []
        nodes = partial.nodes ?? []
      }
      globalNodes = fullNodes
      const hints = await this.resolveOutlineHints(session, fullNodes, signal, reusedCapture)
      hiddenEditableIds = hints.hiddenEditableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId)
      const partOutline = buildOutline(nodes, limits, outlineOptions)
      outsideRegion = Math.max(0, countReferenceableRows(fullNodes, limits, outlineOptions) - partOutline.rows.length)
      // 区域解析成功但里面没有可呈现内容：不能把空大纲当成「继承成功」发给模型。
      if (partOutline.lines.length === 0) {
        scopeReason = 'empty_region'
        regional = false
        globalNodes = undefined
        outsideRegion = undefined
        nodes = fullNodes
      } else {
        prebuiltOutline = partOutline
      }
    } else if (region?.viewport === true || region?.box !== undefined) {
      const [full, regionResult] = await Promise.all([
        session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options),
        this.backendIdsInRegion(session, region, signal),
      ])
      globalNodes = full.nodes ?? []
      nodes = filterAxTreeByBackendIds(full.nodes ?? [], regionResult.keep)
      const hints = await this.resolveOutlineHints(session, globalNodes, signal, regionResult.capture)
      hiddenEditableIds = hints.hiddenEditableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId)
      const partOutline = buildOutline(nodes, limits, outlineOptions)
      outsideRegion = Math.max(0, countReferenceableRows(full.nodes ?? [], limits, outlineOptions) - partOutline.rows.length)
      if (partOutline.lines.length === 0) {
        scopeReason = 'empty_region'
        regional = false
        globalNodes = undefined
        outsideRegion = undefined
        nodes = full.nodes ?? []
      } else {
        prebuiltOutline = partOutline
      }
    } else if (region?.tail === true) {
      // 文档尾部有界读取。全页大纲默认 800 行会**从头保留**、把最新回复截掉（会话 07e69431
      // 后三轮 100/202/335 条未返回）。这里先按**输入规模**给足源预算建出完整大纲，
      // 再在行层取后缀；sliceOutlineTail 同时裁剪 rows 与 find 底稿，保证不发布区域外 ref。
      //
      // 为什么不能写死 MAX_SNAPSHOT_LINES=5000：buildOutline 的预算截断是「从头保留」，
      // 文档超过 5000 行时 source 丢掉的恰好是真尾部，后缀取到的只是「第 4801–5000 行」。
      // 源大纲不进模型上下文，预算按 AX 节点数给足即可：每个候选最多产出 1 行 + 1 折叠标记，
      // 每行文本被 maxTextLength 夹住、字符消耗有上界；最终对模型的输出仍被 sliceOutlineTail
      // 夹到 1–800 行。这不是调整全局 spill 阈值，只换掉 tail 内部的中间产物预算。
      const full = await session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options)
      const fullNodes = full.nodes ?? []
      globalNodes = fullNodes
      const hints = await this.resolveOutlineHints(session, fullNodes, signal)
      hiddenEditableIds = hints.hiddenEditableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId)
      tailBudget = Math.max(1, Math.min(Math.floor(region.tailLines ?? DEFAULT_TAIL_LINES), MAX_TAIL_LINES))
      const source = buildOutline(fullNodes, {
        ...limits,
        maxLines: Math.max(MAX_SNAPSHOT_LINES, fullNodes.length * 2 + 1),
        maxOutlineChars: Math.max(
          limits.maxOutlineChars,
          MAX_SNAPSHOT_LINES * 60,
          fullNodes.length * 500 + 1000,
        ),
      } satisfies SnapshotLimits, outlineOptions)
      const sliced = sliceOutlineTail(source, tailBudget)
      if (sliced.outline.lines.length === 0) {
        scopeReason = 'tail_empty'
        regional = false
        globalNodes = undefined
        nodes = fullNodes
      } else {
        prebuiltOutline = sliced.outline
        tailOmittedLines = sliced.omittedLines
        limits = resolveSnapshotLimits(this.config.snapshotLimits, tailBudget)
        outsideRegion = Math.max(0, source.lines.length - sliced.outline.lines.length)
        nodes = fullNodes
        scrollTop = await this.readScrollTop(session, signal)
        // 源大纲仍被 maxDepth/字符预算截断时如实标出：真尾部可能不完整，不能伪装成干净后缀。
        scopeReason ??= source.truncated ? 'tail_source_truncated' : 'default_reply_tail'
      }
    } else {
      const tree = await session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options)
      nodes = tree.nodes ?? []
      const hints = await this.resolveOutlineHints(session, nodes, signal)
      hiddenEditableIds = hints.hiddenEditableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId)
    }
    const guardedOverlay = regional && guardGlobal ? await this.detectOverlay(session, signal) : undefined
    if (regional && guardGlobal && (guardedOverlay !== undefined || globalNodes?.some(node => ['dialog', 'alertdialog', 'alert'].includes(String(node.role?.value).toLowerCase())))) {
      nodes = globalNodes ?? nodes
      regional = false
      outsideRegion = undefined
      // 回退全页时预建的尾部大纲必须一起作废，否则「全页」回执会只印尾部那几行。
      prebuiltOutline = undefined
      tailOmittedLines = undefined
      tailBudget = undefined
      scrollTop = undefined
      limits = resolveSnapshotLimits(this.config.snapshotLimits, maxLines)
      scopeReason = 'global_overlay'
    }
    // 全页快照才查浮层：区域快照本来就是「只看这一块」，中心被别的块盖住不算异常。
    const overlay = regional ? undefined : guardedOverlay ?? await this.detectOverlay(session, signal)
    let overlayOutline: SnapshotOutline | undefined
    let overlayNodes: readonly AxNode[] | undefined
    let overlayHiddenRows: number | undefined
    if (!regional && overlay !== undefined) {
      try {
        const overlayRoot = await this.overlaySubtreeRoot(session, signal)
        if (overlayRoot !== undefined) {
          const keep = await this.backendIdsInSubtree(session, overlayRoot, signal)
          const filtered = keep === undefined ? [] : filterAxTreeByBackendIds(nodes, keep)
          if (filtered.length > 0) {
            const builtOverlay = buildOutline(filtered, limits, outlineOptions)
            const hiddenOutside = Math.max(0, countReferenceableRows(nodes, limits, outlineOptions) - builtOverlay.rows.length)
            if (builtOverlay.lines.length > 0 && builtOverlay.rows.length > 0 && hiddenOutside > 0) {
              overlayOutline = builtOverlay
              overlayNodes = filtered
              overlayHiddenRows = hiddenOutside
            }
          }
        }
      } catch (error) {
        if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
        if (signal?.aborted === true) throw error
      }
    }
    const built = overlayOutline ?? prebuiltOutline ?? buildOutline(nodes, limits, outlineOptions)
    let collectedFrames: readonly KnownFrame[] | undefined
    const outline = region?.tail === true && overlayOutline === undefined
      ? built
      : await embedChildFrames(session, overlayNodes ?? nodes, built, limits, signal, (frames) => { collectedFrames = frames })
    // 地址与 `loaderId` 必须**随这一份 ref 表一起落地**、不能延后再读（粗门比的就是「发布那一刻的地址」，
    // 晚一步会把人工之间的导航记成快照状态，方案 §5.1.1）。「一起」不是「同一瞬间」：粗门是启发式不是事务。
    const meta = await this.navigation.readPageMeta(session.connection, signal)
    const loaderId = regional ? undefined : await this.navigation.readMainLoaderId(session, signal)
    // 超时/取消后不可发布新纪元，否则模型收到失败却丢掉手上的 ref。
    signal?.throwIfAborted()
    // 脏标记要在**建立新锚点之前**取：它说的是「上**一**次快照之后」，而下面这次 publish 就是新锚点。
    const changed = session.dirty.report()
    // 行上下文哈希只属于这一次快照：给可操作行记录「当时所在行」的文本指纹，写前才认得出原地换行。
    const rows = await this.nodes.withRowContextHashes(session, outline.rows, signal)
    signal?.throwIfAborted()
    const publication = regional
      ? session.refs.adopt(rows)
      : session.refs.publish(rows, outline.truncated, loaderId, meta?.url)
    if (controlGeneration === session.controlGeneration) {
      if (!regional) {
        if (collectedFrames !== undefined && collectedFrames.length > 0) {
          session.knownFrames = new Map(collectedFrames.map(frame => [frame.frameId, frame]))
        } else {
          delete session.knownFrames
        }
      } else if (collectedFrames !== undefined && collectedFrames.length > 0) {
        const merged = new Map(session.knownFrames)
        for (const frame of collectedFrames) merged.set(frame.frameId, frame)
        session.knownFrames = merged
      }
    }
    // 可继承状态按**区域种类**记录：动作区块（输入框所在块）不是回复区，只留诊断记录；
    // tail/viewport/box 记种类，后续 wait 按当前页面重算；全页观察清空两者。
    if (!regional || controlGeneration !== session.controlGeneration) {
      delete session.lastObservationRegion
      delete session.lastActionBlockObservation
      if (!regional && controlGeneration === session.controlGeneration) {
        session.lastHiddenEditable = {
          epoch: publication.epoch,
          controlGeneration: session.controlGeneration,
          ids: hiddenEditableIds ?? new Set<number>(),
        }
      } else {
        delete session.lastHiddenEditable
      }
    } else if (region?.ref !== undefined) {
      session.lastObservationRegion = { kind: 'ref', ref: region.ref, epoch: publication.epoch, controlGeneration }
    } else if (region?.tail === true) {
      session.lastObservationRegion = {
        kind: 'tail', ...tailBudget !== undefined ? { tailLines: tailBudget } : {},
        epoch: publication.epoch, controlGeneration,
      }
    } else if (region?.viewport === true) {
      session.lastObservationRegion = { kind: 'viewport', epoch: publication.epoch, controlGeneration }
    } else if (region?.box !== undefined) {
      session.lastObservationRegion = { kind: 'box', box: region.box, epoch: publication.epoch, controlGeneration }
    } else if (region?.enclosing !== undefined) {
      session.lastActionBlockObservation = { ref: region.enclosing, epoch: publication.epoch, controlGeneration }
      // 动作区块不是回复区。提交动作之后，此前按几何裁剪的 viewport/box 只是「上一次的屏幕」，
      // 不能让下一次 wait 继承它当本轮结果区（滚动/重渲染后它甚至不含回复尾部）。
      // 显式结果区 ref 会按锚点重新解析、tail 会按当前文档末尾重算，二者仍有效，予以保留。
      if (session.lastObservationRegion?.kind === 'viewport' || session.lastObservationRegion?.kind === 'box') {
        delete session.lastObservationRegion
      }
    }
    // 全页快照落地 = 锚点前移。**区域快照不清**：`adopt()` 不换表、旧 ref 继续有效，
    // 「页面在模型之外变过」这件事不会因为拍了一个角落就消失 —— D-5 那条静默改绑链正源于此。
    if (!regional) {
      session.dirty.reset()
      if (meta?.url !== undefined && meta.url.length > 0) session.lastFullObservationUrl = meta.url
      else if (session.url.length > 0) session.lastFullObservationUrl = session.url
    }
    if (meta !== undefined) {
      session.url = meta.url
      session.title = meta.title
    }
    const challenge = await this.readChallenge(session, signal)
    const observedRefs = new Set(publication.refs.map(ref => ref.ref))
    const liveRefs = session.refs.list().filter(ref => observedRefs.has(ref.ref))
    // `enclosing` 沿用 `ref:` 前缀（读作「包含该 ref 的区块」）：模型侧与 find 缓存只区分
    // 「是不是全页」，多造一个前缀只会让两处判据各写一遍。
    const scope = !regional ? 'full' : region?.ref !== undefined ? `ref:${region.ref}`
      : region?.enclosing !== undefined ? `ref:${region.enclosing}`
      : region?.tail === true ? 'tail'
      : region?.viewport === true ? 'viewport'
        : `box:${region!.box!.x},${region!.box!.y},${region!.box!.width},${region!.box!.height}`
    const overlayNotice = overlay === undefined ? undefined : renderOverlayNotice(overlay, overlayHiddenRows)
    const rendered = overlayNotice === undefined
      ? renderOutline(outline, publication.refs)
      : `${overlayNotice}\n${renderOutline(outline, publication.refs)}`
    const printedIds = new Set(outline.lines.map(line => line.lineId))
    const foldedLines = outline.unfoldedLines.filter(line => line.lineId === undefined || !printedIds.has(line.lineId))
    const projected = projectIncremental(session.incrementalBaseline, {
      requested: incremental,
      forceFull,
      controlGeneration: session.controlGeneration,
      scope,
      maxLines: limits.maxLines,
      documentPath: documentPathOf(session.url),
      navigated: (changed?.navigated ?? 0) > 0,
      needsReobserve: session.needsReobserve,
      truncated: outline.truncated,
      units: [
        ...unitsFromLines(outline.lines, publication.refs, false),
        ...unitsFromLines(foldedLines, publication.refs, true),
      ],
      outline: rendered,
      ...overlayNotice !== undefined ? { overlayNotice } : {},
      refs: liveRefs,
    })
    // 基线是「模型刚看到的完整视图」，只留在这个会话对象上，不落盘。
    session.incrementalBaseline = projected.baseline
    return {
      kind: 'snapshot',
      scope,
      ...scopeReason !== undefined ? { scopeReason } : {},
      sessionId: session.targetId,
      epoch: publication.epoch,
      url: session.url,
      title: session.title,
      outline: projected.outline,
      // 折叠前的完整大纲：`webpage_find` 的检索底稿。折叠标记承诺「用 find 拿全部实例的 ref」，
      // 前提是 find 手上那份底稿里一个实例都不少（`rows` 本来就是全量的，这里只是把它渲染出来）。
      fullOutline: renderOutline(outline, publication.refs, { unfoldRepeats: true }),
      // 正文读取（项 3）：底稿行的未裁切全文与同级 statictext 块文本（稀疏 {行号, 文本}，
      // 行号与 fullOutline 逐行对齐）—— find(full_text=true) 按行号取用。原文可能含换行，
      // 不能 join 成字符串；不进模型上下文，只有 find 按需读取。
      // 空数组也声明正文已采集但无附加全文条目，不能误报缺少快照。
      fullTexts: outline.unfoldedLines
        .map((line, index) => ({ line: index, text: line.full ?? '', ...line.fullLength !== undefined ? { sourceLength: line.fullLength, sourceTruncated: line.fullLength > (line.full?.length ?? 0) } : {} }))
        .filter(entry => entry.text !== ''),
      ...outline.unfoldedLines.some(line => line.block !== undefined)
        ? {
          textBlocks: outline.unfoldedLines
            .map((line, index) => ({ line: index, text: line.block ?? '', ...line.blockId !== undefined ? { blockId: line.blockId } : {}, ...line.blockLength !== undefined ? { sourceLength: line.blockLength, sourceTruncated: line.blockLength > (line.block?.length ?? 0) } : {} }))
            .filter(entry => entry.text !== ''),
        }
        : {},
      // 回执只计本次观察发布的引用；区域外旧引用仍保留在 registry，可正常解析。
      // 增量 diff 的模型回执只带变化项，searchRefs 把完整表留给 find 缓存。
      refs: projected.refs,
      ...projected.searchRefs !== undefined ? { searchRefs: projected.searchRefs } : {},
      ...projected.incrementalMode !== undefined ? {
        incrementalMode: projected.incrementalMode,
        ...projected.incrementalReason !== undefined ? { incrementalReason: projected.incrementalReason } : {},
        ...projected.unchangedLines !== undefined ? { unchangedLines: projected.unchangedLines } : {},
        ...projected.changedLines !== undefined ? { changedLines: projected.changedLines } : {},
        ...projected.droppedLines !== undefined ? { droppedLines: projected.droppedLines } : {},
        ...projected.droppedRefs !== undefined ? { droppedRefs: projected.droppedRefs } : {},
      } : {},
      truncated: regional ? outline.truncated || liveRefs.length < observedRefs.size : publication.truncated,
      outlineLines: outline.lines.length,
      ...outline.truncated ? { droppedElements: outline.droppedElements } : {},
      ...outline.foldedRepeats > 0 ? { foldedRepeats: outline.foldedRepeats } : {},
      ...outline.dedupedLines > 0 ? { dedupedLines: outline.dedupedLines } : {},
      ...outsideRegion !== undefined ? { outsideRegion } : {},
      // tail 的「前面主动省略」与全页截断的 droppedElements 是两套口径，分别报告。
      ...tailOmittedLines !== undefined ? { tailOmittedLines, tailLines: outline.lines.length } : {},
      ...scrollTop !== undefined ? { scrollTop } : {},
      // 人工接管只加提示，**不动 epoch** —— 开合 DevTools 不该作废模型的 ref（[V31]）。
      ...session.takeover ? { takeover: true } : {},
      ...challenge.state === 'absent' ? {} : {
        challenge: {
          state: challenge.state,
          resolved: challenge.resolved,
          kinds: challenge.kinds,
          hint: challenge.hint,
        },
      },
      // P2：页面在本会话之外变过的分类计数（脏时才出现）。
      ...changed !== undefined ? { pageChanged: changed } : {},
      // D-5：本次区域快照把哪几个号的指针换到了别的节点上（只报不作废）。只有 `adopt()`
      // 那条路会产生它 —— 全页 `publish()` 一律发新号，恒为空。
      ...publication.rebound.length > 0 ? { reboundRefs: publication.rebound } : {},
    }
  }

  /**
   * 通用只读正文提取（AC-27）：跳过 AX 全树、DOMSnapshot 与行上下文哈希。
   * 严格保持只读：不修改 ref 纪元、不重置 dirty、不清 needsReobserve。
   */
  async contentSnapshot(
    session: SessionState,
    signal?: AbortSignal,
    section?: string,
    maxChars?: number,
  ): Promise<BrowserSnapshot> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    const expression = buildContentDistillExpression({
      ...(section !== undefined ? { section } : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    })
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      { expression, returnByValue: true },
      options,
    )
    signal?.throwIfAborted()
    const distilled = parseContentDistillResult(evaluated.result?.value, section)
    const meta = await this.navigation.readPageMeta(session.connection, signal)
    if (meta !== undefined) {
      session.url = meta.url
      session.title = meta.title
    }
    signal?.throwIfAborted()
    const challenge = await this.readChallenge(session, signal)
    // 只读视图仅报告 dirty 计数，绝不 reset()，也不修改/作废 refs 纪元或区域状态。
    const changed = session.dirty.report()
    const outlineLines = distilled.text.length === 0 ? 0 : distilled.text.split('\n').length
    return {
      kind: 'snapshot',
      view: 'content',
      scope: section !== undefined ? `content:${section}` : 'content',
      sessionId: session.targetId,
      epoch: session.refs.currentEpoch,
      url: session.url,
      title: session.title,
      outline: distilled.text,
      refs: [],
      truncated: distilled.truncated,
      outlineLines,
      headings: distilled.headings,
      totalChars: distilled.totalChars,
      ...(section !== undefined ? { section, sectionMatched: distilled.sectionMatched ?? false } : {}),
      ...(session.takeover ? { takeover: true } : {}),
      ...(challenge.state === 'absent' ? {} : {
        challenge: {
          state: challenge.state,
          resolved: challenge.resolved,
          kinds: challenge.kinds,
          hint: challenge.hint,
        },
      }),
      ...(changed !== undefined ? { pageChanged: changed } : {}),
    }
  }

  /** 快照附带的只读挑战事实。弹框中断继续抛出；其余失败保留为 probe_failed，不当成没有挑战。 */
  private async readChallenge(session: SessionState, signal?: AbortSignal): Promise<ChallengeReport> {
    try {
      const evaluated = await session.connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: CHALLENGE_PROBE_EXPRESSION, returnByValue: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const facts = parseChallengeFacts(evaluated.result?.value)
      if (facts === undefined) return failedChallenge(this.takeoverEntry).report
      const next = classifyChallenge(facts, session.challengeTrack, session.url, this.takeoverEntry)
      session.challengeTrack = next.memory
      return next.report
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      if (signal?.aborted === true) throw error
      return failedChallenge(this.takeoverEntry).report
    }
  }

  /**
   * 观察时刻的文档滚动位置（仅信息）。tail 不依赖它，viewport 每次按当前视口重算；
   * 读不到就省略，绝不把探测失败当成「没滚动」。
   */
  private async readScrollTop(session: SessionState, signal?: AbortSignal): Promise<number | undefined> {
    try {
      const evaluated = await session.connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: 'Math.round((document.scrollingElement || document.documentElement || {}).scrollTop || 0)', returnByValue: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const value = evaluated.result?.value
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 查「视口中心是不是被一层浮层盖着」（B2-d）。
   *
   * 为什么需要它：没有 `role=dialog` 的浮层在 AX 里排在 `<body>` **末尾**，而小 `max_lines`
   * 会把它整段截掉 —— 于是模型拿到的第一屏看起来「页面可以直接点正文」，一点才发现点在遮罩上。
   *
   * 判定用「命中链上有没有一个 fixed/absolute 且盖住视口 60% 以上的祖先」而不是方案原文写的
   * 「命中行是否在前 30 行」：后者要靠 `DOM.requestNode` + `DOM.describeNode` 把命中元素换成
   * `backendNodeId` 再查 ref 表（多两条命令），且对**已截断**的大纲仍只能靠文本猜行号 ——
   * 花三倍代价换一个更脆的信号，不值。定位覆盖判据是纯 CSS 事实，与大纲怎么切无关。
   *
   * 失败/查不出来一律当「没有浮层」：这是回执增强，不许把快照打成失败。
   */
  private async detectOverlay(session: SessionState, signal?: AbortSignal): Promise<OverlayProbe | undefined> {
    try {
      const evaluated = await session.connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: OVERLAY_PROBE_EXPRESSION, returnByValue: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const value = evaluated.result?.value as Partial<OverlayProbe> | null | undefined
      if (value === null || typeof value !== 'object') return undefined
      // 页面里那份脚本的返回体是**不可信数据**（页面可以改写 `elementFromPoint` 之类的东西），
      // 字段一律按字符串收下；三项全空就当没查到。
      const role = typeof value.role === 'string' ? value.role : ''
      const name = typeof value.name === 'string' ? value.name : ''
      const hint = typeof value.hint === 'string' ? value.hint : ''
      if (role.length === 0 && name.length === 0 && hint.length === 0) return undefined
      return { role, name, hint }
    } catch {
      return undefined
    }
  }

  /**
   * 定位居中浮层/对话框容器节点的 `backendNodeId`，用于聚焦弹窗子树、避免重刷背景全页。
   * 任一步失败或无可用节点一律返回 `undefined`，安全回退到原有全页提示行为。
   */
  private async overlaySubtreeRoot(session: SessionState, signal?: AbortSignal): Promise<number | undefined> {
    try {
      const evaluated = await session.connection.send<CallFunctionResult>(
        'Runtime.evaluate',
        { expression: OVERLAY_CONTAINER_EXPRESSION, returnByValue: false },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const objectId = evaluated.result?.objectId
      if (objectId === undefined) return undefined
      try {
        const described = await session.connection.send<DescribeNodeResult>(
          'DOM.describeNode',
          { objectId },
          { signal, timeoutMs: this.config.commandTimeoutMs },
        )
        const backendNodeId = described.node?.backendNodeId
        return typeof backendNodeId === 'number' ? backendNodeId : undefined
      } finally {
        this.nodes.releaseObject(session, objectId, signal)
      }
    } catch {
      return undefined
    }
  }

  private async readViewStamp(session: SessionState, signal?: AbortSignal): Promise<ViewStamp> {
    const metrics = await session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, { signal, timeoutMs: this.config.commandTimeoutMs })
    const view = metrics.cssVisualViewport ?? metrics.visualViewport ?? metrics.cssLayoutViewport ?? metrics.layoutViewport
    return {
      url: session.url,
      scrollX: view?.pageX ?? 0,
      scrollY: view?.pageY ?? 0,
      width: view?.clientWidth ?? 0,
      height: view?.clientHeight ?? 0,
      scale: view?.scale ?? 1,
    }
  }

  private async readMarkCandidates(session: SessionState, signal?: AbortSignal): Promise<MarkCandidate[]> {
    const candidates: MarkCandidate[] = []
    for (const target of session.refs.list()) {
      if (candidates.length >= 24) break
      if (target.anchor === true) {
        candidates.push({ ref: target.ref, role: target.role, name: target.name, anchor: true, x: 0, y: 0, width: 0, height: 0, occluded: false })
        continue
      }
      try {
        const objectId = await this.nodes.resolveObjectId(session, target.ref, signal)
        try {
          const measured = await session.connection.send<EvaluateResult>('Runtime.callFunctionOn', {
            objectId, functionDeclaration: MARK_BOX_FUNCTION, returnByValue: true,
          }, { signal, timeoutMs: this.config.commandTimeoutMs })
          const box = parseMarkBox(measured.result?.value)
          if (box !== undefined) candidates.push({ ref: target.ref, role: target.role, name: target.name, anchor: false, ...box })
        } finally {
          this.nodes.releaseObject(session, objectId, signal)
        }
      } catch {
        // 单个控件消失不让整张视口图失败。
      }
    }
    return candidates
  }

  private async markedScreenshot(session: SessionState, signal?: AbortSignal): Promise<BrowserScreenshot> {
    if (session.needsReobserve || session.refs.list().length === 0) {
      throw new BrowserError('marks need a fresh full observation before numbering', 'BROWSER_SNAPSHOT_REQUIRED', {
        dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve',
      })
    }
    const before = await this.readViewStamp(session, signal)
    const candidates = await this.readMarkCandidates(session, signal)
    const choice = selectMarks(candidates, { width: before.width, height: before.height })
    const plain = await this.screenshot(session, undefined, false, signal, false)
    const after = await this.readViewStamp(session, signal)
    const again = await this.readMarkCandidates(session, signal)
    const drift = layoutDrift(before, after, choice.marks, again.filter(candidate => candidate.anchor !== true))
    const scale = pixelScale(plain.width, plain.height, before.width, before.height, before.scale)
    const omitted = choice.omitted
    if (drift !== undefined || scale === undefined) {
      return { ...plain, marks: [], ...omitted > 0 ? { marksOmitted: omitted } : {}, marksDiscarded: drift ?? 'viewport' }
    }
    try {
      const data = paintReadyMarks(plain.data, choice.marks, scale)
      return {
        ...plain,
        data,
        marks: choice.marks.map(({ n, ref, role, name }) => ({ n, ref, role, name })),
        ...omitted > 0 ? { marksOmitted: omitted } : {},
      }
    } catch {
      return { ...plain, marks: [], marksDiscarded: 'image' }
    }
  }

  /** 观察：整页 / 视口 / 元素截图。元素级截图会先解析 ref，旧 ref 直接 `BROWSER_STALE_REF`。 */
  async screenshot(
    session: SessionState,
    ref: string | undefined,
    fullPage: boolean,
    signal?: AbortSignal,
    marks = false,
  ): Promise<BrowserScreenshot> {
    if (marks) return this.markedScreenshot(session, signal)
    let clip: ScreenshotClip | undefined
    if (ref !== undefined) {
      // 解析放在发命令之前：ref 失效时应当立刻失败，而不是先截一张错的图。
      clip = await this.nodes.elementClip(session, ref, signal)
    }
    // 视口走 renderer；元素裁剪与整页必须走 surface，否则 Chromium 忽略范围。
    // Electron 后台 surface 的出帧由窗口宿主处理，不切活动标签。
    const params: Record<string, unknown> = { format: 'png', fromSurface: clip !== undefined || fullPage }
    if (clip !== undefined) {
      params['clip'] = clip
      params['captureBeyondViewport'] = true
    } else if (fullPage) {
      params['captureBeyondViewport'] = true
    }
    const captured = await session.connection.send<CaptureResult>(
      'Page.captureScreenshot',
      params,
      { signal, timeoutMs: this.config.commandTimeoutMs },
    )
    const encoded = captured.data
    if (encoded === undefined || encoded.length === 0) {
      throw new BrowserError('Page.captureScreenshot returned no image data', 'BROWSER_PROTOCOL_ERROR')
    }
    const data = Uint8Array.from(Buffer.from(encoded, 'base64'))
    const size = pngDimensions(data)
    return {
      kind: 'screenshot',
      sessionId: session.targetId,
      epoch: session.refs.currentEpoch,
      data,
      mediaType: 'image/png',
      width: size.width,
      height: size.height,
      ...ref !== undefined ? { ref } : {},
    }
  }

  /**
   * 把「被操作的元素」换算成它所在区块的 `backendNodeId`（动作后默认观察）。
   *
   * 每一步失败都返回 `undefined`，**绝不抛**：这条链跑在动作**之后**，元素被这次点击
   * 换掉（SPA 重渲染是常态）时 `resolveNode` / `callFunctionOn` 都会失败，而那时动作已经
   * 派发、页面已经变了 —— 把观察打成 `observationError` 是对调用方撒谎。找不到区块的语义
   * 就是「回退全页」，由 `snapshot()` 统一处理。
   *
   * 走 `resolveBackendNodeId` 而不是 `resolveObjectId`：后者带**写前门**，而这里是只读观察，
   * 拿不到「同一份文档」的证据时也该照常拍（门是给输入事件用的）。
   */
  private async enclosingAnchor(session: SessionState, ref: string, signal?: AbortSignal): Promise<number | undefined> {
    try {
      const target = session.refs.resolve(ref)
      const objectId = await this.nodes.resolveBackendNodeId(session, ref, target.backendNodeId, signal)
      if (objectId === undefined) return undefined
      try {
        const found = await session.connection.send<CallFunctionResult>(
          'Runtime.callFunctionOn',
          // 返回 DOM 节点本身（不是值）：对象形态才能拿到 objectId，再换 backendNodeId。
          { objectId, functionDeclaration: ENCLOSING_BLOCK_FUNCTION },
          { signal, timeoutMs: this.config.commandTimeoutMs },
        )
        const containerId = found.result?.objectId
        if (containerId === undefined) return undefined
        try {
          const described = await session.connection.send<DescribeNodeResult>(
            'DOM.describeNode',
            { objectId: containerId },
            { signal, timeoutMs: this.config.commandTimeoutMs },
          )
          const backendNodeId = described.node?.backendNodeId
          return typeof backendNodeId === 'number' ? backendNodeId : undefined
        } finally {
          this.nodes.releaseObject(session, containerId, signal)
        }
      } finally {
        this.nodes.releaseObject(session, objectId, signal)
      }
    } catch {
      return undefined
    }
  }

  /**
   * DOM 子树（含给定节点自身）→ AX 过滤用的 `backendNodeId` 集合。
   *
   * 只描述目标子树，不再采集全文档布局；仍按 DOM 身份过滤 AX，保留被 AX 折叠的容器。
   * 节点消失返回空集供全页兜底；连接、取消与预算故障不转成节点消失。
   */
  private async backendIdsInSubtree(
    session: SessionState, backendNodeId: number, signal?: AbortSignal,
  ): Promise<Set<number>> {
    let described: DescribeNodeResult
    try {
      described = await session.connection.send<DescribeNodeResult>(
        'DOM.describeNode', { backendNodeId, depth: -1, pierce: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'BROWSER_PROTOCOL_ERROR'
        && /No node with given id|No node found for given backend id|Node with given id does not belong to the document/.test(error.message)) return new Set()
      throw error
    }
    const keep = new Set<number>()
    const stack: DomNodeDescription[] = described.node === undefined ? [] : [described.node]
    while (stack.length > 0) {
      const node = stack.pop()!
      if (node.backendNodeId !== undefined) {
        if (keep.has(node.backendNodeId)) continue
        keep.add(node.backendNodeId)
      }
      stack.push(...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.pseudoElements ?? []))
      if (node.contentDocument !== undefined) stack.push(node.contentDocument)
    }
    return keep
  }

  /** 结构快照；需要过滤隐藏可编辑节点时顺带采集样式，复用同一次 CDP 往返。 */
  private async captureStructure(session: SessionState, signal?: AbortSignal, withEditableStyles = false): Promise<CaptureSnapshotResult> {
    return session.connection.send<CaptureSnapshotResult>(
      'DOMSnapshot.captureSnapshot',
      { computedStyles: withEditableStyles ? [...EDITABLE_COMPUTED_STYLES] : [] },
      { signal, timeoutMs: this.config.commandTimeoutMs },
    )
  }

  /**
   * 一次并行/复用 `DOMSnapshot.captureSnapshot`，同时采集隐藏可编辑节点与 `[datetime]` 映射。
   * 若页面无 `[datetime]` 且无编辑候选，仅跑一次极轻量的 `Boolean(document.querySelector('[datetime]'))`。
   */
  private async resolveOutlineHints(
    session: SessionState,
    axNodes: readonly AxNode[],
    signal?: AbortSignal,
    reuse?: { captured: CaptureSnapshotResult; scale: number },
  ): Promise<{
    hiddenEditableIds?: ReadonlySet<number>
    datetimeByBackendId?: ReadonlyMap<number, string>
  }> {
    const candidates = findEditableCandidateIds(axNodes)
    if (reuse !== undefined && (reuse.captured.documents?.some(doc => doc.layout?.styles !== undefined) ?? false)) {
      const hidden = candidates.size > 0 ? classifyHiddenEditableNodes(reuse.captured, candidates, reuse.scale) : undefined
      const datetimes = collectDatetimeByBackendId(reuse.captured)
      return {
        ...hidden !== undefined && hidden.size > 0 ? { hiddenEditableIds: hidden } : {},
        ...datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
      }
    }
    if (candidates.size === 0) {
      const datetimeByBackendId = await this.resolveDatetimeMap(session, signal)
      return datetimeByBackendId !== undefined ? { datetimeByBackendId } : {}
    }
    try {
      const options = { signal, timeoutMs: this.config.commandTimeoutMs }
      const [metrics, captured] = await Promise.all([
        session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, options),
        session.connection.send<CaptureSnapshotResult>(
          'DOMSnapshot.captureSnapshot',
          { computedStyles: [...EDITABLE_COMPUTED_STYLES] },
          options,
        ),
      ])
      const hidden = classifyHiddenEditableNodes(captured, candidates, layoutScaleFromMetrics(metrics))
      const datetimes = collectDatetimeByBackendId(captured)
      return {
        ...hidden.size > 0 ? { hiddenEditableIds: hidden } : {},
        ...datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
      }
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      if (signal?.aborted === true) throw error
      return {}
    }
  }

  /** 仅当页面确实存在 `[datetime]` 元素时才采集 `DOMSnapshot`，无时间元素页面零额外快照成本。 */
  private async resolveDatetimeMap(
    session: SessionState,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, string> | undefined> {
    try {
      const options = { signal, timeoutMs: this.config.commandTimeoutMs }
      const probe = await session.connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: 'typeof document !== "undefined" && Boolean(document.querySelector("[datetime]"))', returnByValue: true },
        options,
      )
      if (probe.result?.value !== true) return undefined
      const captured = await session.connection.send<CaptureSnapshotResult>(
        'DOMSnapshot.captureSnapshot',
        { computedStyles: [] },
        options,
      )
      const datetimes = collectDatetimeByBackendId(captured)
      return datetimes.size > 0 ? datetimes : undefined
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      if (signal?.aborted === true) throw error
      return undefined
    }
  }

  /** 从标题到下一个同级/更高级标题，限制在最近 section/article/main/body 内；只读已取回的 DOM。 */
  private headingIds(backendNodeId: number, axNodes: readonly AxNode[], captured: CaptureSnapshotResult): Set<number> {
    const levels = new Map<number, number>()
    for (const node of axNodes) {
      if (String(node.role?.value).toLowerCase() !== 'heading' || node.backendDOMNodeId === undefined) continue
      const level = node.properties?.find(property => property.name === 'level')?.value?.value
      levels.set(node.backendDOMNodeId, typeof level === 'number' ? level : 1)
    }
    for (const document of captured.documents ?? []) {
      const ids = document.nodes?.backendNodeId ?? []
      const start = ids.indexOf(backendNodeId)
      if (start < 0) continue
      const parents = document.nodes?.parentIndex ?? []
      const names = document.nodes?.nodeName ?? []
      const nameAt = (index: number): string => captured.strings?.[names[index] ?? -1]?.toUpperCase() ?? ''
      let scope = parents[start] ?? -1
      const seen = new Set<number>()
      while (scope >= 0 && !seen.has(scope)) {
        seen.add(scope)
        if (['SECTION', 'ARTICLE', 'MAIN', 'BODY'].includes(nameAt(scope))) break
        scope = parents[scope] ?? -1
      }
      const inScope = (index: number): boolean => {
        if (scope < 0) return true
        const visited = new Set<number>()
        for (let parent = index; parent >= 0 && !visited.has(parent); parent = parents[parent] ?? -1) {
          if (parent === scope) return true
          visited.add(parent)
        }
        return false
      }
      const keep = new Set<number>()
      const level = levels.get(backendNodeId) ?? (Number(nameAt(start).slice(1)) || 1)
      for (let index = start; index < ids.length && inScope(index); index += 1) {
        const id = ids[index]
        if (id === undefined) continue
        const nextLevel = levels.get(id)
        if (index > start && nextLevel !== undefined && nextLevel <= level) break
        keep.add(id)
      }
      return keep
    }
    throw new BrowserError('the heading anchor is absent from the current DOM; take a fresh snapshot', 'BROWSER_STALE_REF')
  }

  /** 视口 / 几何矩形：用一次 captureSnapshot 的布局盒与区域求交，得到 backendNodeId 集合，并复用样式给可编辑过滤。 */
  private async backendIdsInRegion(
    session: SessionState,
    region: { readonly viewport?: boolean; readonly box?: BoxRect },
    signal?: AbortSignal,
  ): Promise<{ keep: Set<number>; capture?: { captured: CaptureSnapshotResult; scale: number } }> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    const metrics = await session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, options)
    let area: BoxRect | undefined = region.box ?? viewportBoxFromMetrics(metrics)
    if (area === undefined) return { keep: new Set() }
    // 高 DPI 的真实 Chrome 布局快照使用设备坐标，而区域参数使用 CSS 坐标。
    // 从同次布局指标取比例，不把系统缩放固定成 2；缺 CSS 指标时沿用旧协议坐标。
    const scale = layoutScaleFromMetrics(metrics)
    area = { x: area.x * scale, y: area.y * scale, width: area.width * scale, height: area.height * scale }
    const captured = await session.connection.send<CaptureSnapshotResult>(
      'DOMSnapshot.captureSnapshot',
      { computedStyles: [...EDITABLE_COMPUTED_STYLES] },
      options,
    )
    const keep = new Set<number>()
    for (const document of captured.documents ?? []) {
      const ids = document.nodes?.backendNodeId ?? []
      const indexes = document.layout?.nodeIndex ?? []
      const bounds = document.layout?.bounds ?? []
      for (let index = 0; index < indexes.length; index += 1) {
        const nodeIndex = indexes[index]
        const raw = bounds[index]
        const box = raw === undefined ? undefined : boundsToBox(raw)
        if (nodeIndex === undefined || box === undefined) continue
        if (!boxesIntersect(area, box)) continue
        const backend = ids[nodeIndex]
        if (typeof backend === 'number') keep.add(backend)
      }
    }
    return { keep, capture: { captured, scale } }
  }

}

/** 从布局指标计算设备像素 / CSS 像素比例；缺字段时退回 1。 */
function layoutScaleFromMetrics(metrics: LayoutMetricsResult | undefined): number {
  const css = metrics?.cssLayoutViewport ?? metrics?.cssVisualViewport
  const layout = metrics?.layoutViewport ?? metrics?.visualViewport
  return css?.clientWidth !== undefined && css.clientWidth > 0
    && layout?.clientWidth !== undefined && layout.clientWidth > 0
    ? layout.clientWidth / css.clientWidth : 1
}
