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
import { classifyImplicitClickableNodes } from './clickable-elements.ts'
import { OVERLAY_PROBE_EXPRESSION, TRANSIENT_OVERLAY_PROBE_EXPRESSION, OVERLAY_CONTAINER_EXPRESSION, ENCLOSING_BLOCK_FUNCTION, CHALLENGE_PROBE_EXPRESSION } from './page-scripts.ts'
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
import { SCREENSHOT_TIMEOUT_MS, type ResolvedConfig } from './provider-config.ts'
import { embedChildFrames } from './frame-snapshot.ts'
import { buildContentDistillExpression, parseContentDistillResult } from './page-content.ts'

export class PageObservation {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs' | 'snapshotLimits' | 'screenshotTimeoutMs'>,
    private readonly nodes: PageNodes,
    private readonly navigation: PageNavigation,
    private readonly takeoverEntry = false,
  ) {}

  async snapshot(
    session: SessionState,
    signal?: AbortSignal,
    maxLines?: number,
    region?: Extract<BrowserObserveRequest, { kind: 'snapshot' }>['region'],
    guardGlobal = false,
    incremental = false,
    forceFull = false,
    geometry = false,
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
    let implicitClickableIds: ReadonlySet<number> | undefined
    let datetimeByBackendId: ReadonlyMap<number, string> | undefined
    let outlineOptions: SnapshotBuildOptions | undefined
    const makeOutlineOptions = (
      ids: ReadonlySet<number> | undefined,
      datetimes?: ReadonlyMap<number, string>,
      clickables?: ReadonlySet<number>,
    ): SnapshotBuildOptions | undefined => {
      const pageUrl = session.url.length > 0 ? session.url : undefined
      if (ids === undefined && clickables === undefined && pageUrl === undefined && (datetimes === undefined || datetimes.size === 0)) return undefined
      return {
        ...ids !== undefined ? { hiddenEditableIds: ids } : {},
        ...clickables !== undefined && clickables.size > 0 ? { implicitClickableIds: clickables } : {},
        ...pageUrl !== undefined ? { pageUrl } : {},
        ...datetimes !== undefined && datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
      }
    }
    if (region?.enclosing !== undefined || region?.previous === true) {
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
        try {
          const inherited = await this.snapshot(session, signal, maxLines, { ref: previous.ref }, guardGlobal, incremental, forceFull)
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
          scopeReason = 'previous_region_expired'
          region = undefined
          regional = false
        } else {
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
        implicitClickableIds = hints.implicitClickableIds
        datetimeByBackendId = hints.datetimeByBackendId
        outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId, implicitClickableIds)
      } else {
        nodes = filtered
        const cached = session.lastHiddenEditable
        if (cached !== undefined
          && cached.epoch === session.refs.currentEpoch
          && cached.controlGeneration === controlGeneration) {
          hiddenEditableIds = cached.ids.size > 0 ? cached.ids : undefined
          implicitClickableIds = cached.clickableIds !== undefined && cached.clickableIds.size > 0 ? cached.clickableIds : undefined
          datetimeByBackendId = await this.resolveDatetimeMap(session, signal)
        } else {
          const hints = await this.resolveOutlineHints(session, full.nodes ?? [], signal)
          hiddenEditableIds = hints.hiddenEditableIds
          implicitClickableIds = hints.implicitClickableIds
          datetimeByBackendId = hints.datetimeByBackendId
        }
        outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId, implicitClickableIds)
        const partOutline = buildOutline(nodes, limits, outlineOptions)
        outsideRegion = Math.max(0, countReferenceableRows(full.nodes ?? [], limits, outlineOptions) - partOutline.rows.length)
        prebuiltOutline = partOutline
      }
    } else if (region?.ref !== undefined) {
      const target = session.refs.resolve(region.ref)
      let fullNodes: readonly AxNode[]
      let reusedCapture: { captured: CaptureSnapshotResult; scale: number } | undefined
      if (target.anchor === true) {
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
      implicitClickableIds = hints.implicitClickableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId, implicitClickableIds)
      const partOutline = buildOutline(nodes, limits, outlineOptions)
      outsideRegion = Math.max(0, countReferenceableRows(fullNodes, limits, outlineOptions) - partOutline.rows.length)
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
      implicitClickableIds = hints.implicitClickableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId, implicitClickableIds)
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
      const full = await session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options)
      const fullNodes = full.nodes ?? []
      globalNodes = fullNodes
      const hints = await this.resolveOutlineHints(session, fullNodes, signal)
      hiddenEditableIds = hints.hiddenEditableIds
      implicitClickableIds = hints.implicitClickableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId, implicitClickableIds)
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
        scopeReason ??= source.truncated ? 'tail_source_truncated' : 'default_reply_tail'
      }
    } else {
      const tree = await session.connection.send<AxTreeResult>('Accessibility.getFullAXTree', {}, options)
      nodes = tree.nodes ?? []
      const hints = await this.resolveOutlineHints(session, nodes, signal)
      hiddenEditableIds = hints.hiddenEditableIds
      implicitClickableIds = hints.implicitClickableIds
      datetimeByBackendId = hints.datetimeByBackendId
      outlineOptions = makeOutlineOptions(hiddenEditableIds, datetimeByBackendId, implicitClickableIds)
    }
    const guardedOverlay = regional && guardGlobal ? await this.detectOverlay(session, signal) : undefined
    const transientOverlay = regional && guardGlobal && guardedOverlay === undefined
      ? await this.detectTransientOverlay(session, signal)
      : false
    if (regional && guardGlobal && (guardedOverlay !== undefined || transientOverlay || globalNodes?.some(node => ['dialog', 'alertdialog', 'alert', 'menu', 'listbox', 'tooltip'].includes(String(node.role?.value).toLowerCase())))) {
      nodes = globalNodes ?? nodes
      regional = false
      outsideRegion = undefined
      prebuiltOutline = undefined
      tailOmittedLines = undefined
      tailBudget = undefined
      scrollTop = undefined
      limits = resolveSnapshotLimits(this.config.snapshotLimits, maxLines)
      scopeReason = 'global_overlay'
    }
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
    // 地址与 loaderId 必须随这份 ref 表一起发布；超时或取消后绝不发布新纪元，避免模型收到失败却丢掉手上的 ref。
    const meta = await this.navigation.readPageMeta(session.connection, signal)
    const loaderId = regional ? undefined : await this.navigation.readMainLoaderId(session, signal)
    signal?.throwIfAborted()
    const changed = session.dirty.report()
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
    if (!regional || controlGeneration !== session.controlGeneration) {
      delete session.lastObservationRegion
      delete session.lastActionBlockObservation
      if (!regional && controlGeneration === session.controlGeneration) {
        session.lastHiddenEditable = {
          epoch: publication.epoch,
          controlGeneration: session.controlGeneration,
          ids: hiddenEditableIds ?? new Set<number>(),
          ...implicitClickableIds !== undefined && implicitClickableIds.size > 0 ? { clickableIds: implicitClickableIds } : {},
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
      if (session.lastObservationRegion?.kind === 'viewport' || session.lastObservationRegion?.kind === 'box') {
        delete session.lastObservationRegion
      }
    }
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
    session.incrementalBaseline = projected.baseline
    let geometryEntries: BrowserSnapshot['geometry']
    if (geometry) {
      const entries: { ref: string; x: number; y: number; width: number; height: number }[] = []
      for (const item of projected.refs) {
        if (entries.length >= 32) break
        if (item.anchor === true) continue
        try {
          const located = await this.nodes.locateInMainViewport(session, { sessionId: session.targetId, ref: item.ref }, signal)
          if ([located.x, located.y, located.width, located.height].every(value => Number.isFinite(value))) {
            entries.push({ ref: item.ref, x: located.x, y: located.y, width: located.width, height: located.height })
          }
        } catch (error) {
          if (signal?.aborted === true) throw error
          if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
        }
      }
      geometryEntries = entries
    }
    return {
      kind: 'snapshot',
      scope,
      ...scopeReason !== undefined ? { scopeReason } : {},
      sessionId: session.targetId,
      epoch: publication.epoch,
      url: session.url,
      title: session.title,
      outline: projected.outline,
      fullOutline: renderOutline(outline, publication.refs, { unfoldRepeats: true }),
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
      refs: projected.refs,
      ...projected.searchRefs !== undefined ? { searchRefs: projected.searchRefs } : {},
      ...projected.incrementalMode !== undefined ? {
        incrementalMode: projected.incrementalMode,
        ...projected.incrementalReason !== undefined ? { incrementalReason: projected.incrementalReason } : {},
        ...projected.unchangedLines !== undefined ? { unchangedLines: projected.unchangedLines } : {},
        ...projected.changedLines !== undefined ? { changedLines: projected.changedLines } : {},
        ...projected.droppedLines !== undefined ? { droppedLines: projected.droppedLines } : {},
        ...projected.droppedRefs !== undefined ? { droppedRefs: projected.droppedRefs } : {},
        ...projected.updatedRefs !== undefined ? { updatedRefs: projected.updatedRefs } : {},
        ...projected.addedRefs !== undefined ? { addedRefs: projected.addedRefs } : {},
      } : {},
      truncated: regional ? outline.truncated || liveRefs.length < observedRefs.size : publication.truncated,
      outlineLines: outline.lines.length,
      ...outline.truncated ? { droppedElements: outline.droppedElements } : {},
      ...outline.foldedRepeats > 0 ? { foldedRepeats: outline.foldedRepeats } : {},
      ...outline.dedupedLines > 0 ? { dedupedLines: outline.dedupedLines } : {},
      ...outsideRegion !== undefined ? { outsideRegion } : {},
      ...tailOmittedLines !== undefined ? { tailOmittedLines, tailLines: outline.lines.length } : {},
      ...scrollTop !== undefined ? { scrollTop } : {},
      ...session.takeover ? { takeover: true } : {},
      ...challenge.state === 'absent' ? {} : {
        challenge: {
          state: challenge.state,
          resolved: challenge.resolved,
          kinds: challenge.kinds,
          hint: challenge.hint,
        },
      },
      ...changed !== undefined ? { pageChanged: changed } : {},
      ...publication.rebound.length > 0 ? { reboundRefs: publication.rebound } : {},
      ...geometryEntries !== undefined ? { geometry: geometryEntries } : {},
    }
  }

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
      ...(distilled.rootTag !== undefined ? { rootTag: distilled.rootTag } : {}),
      ...(distilled.outsideMainNonNoiseChars !== undefined ? { outsideMainNonNoiseChars: distilled.outsideMainNonNoiseChars } : {}),
      ...(distilled.outsideMainRegions !== undefined && distilled.outsideMainRegions.length > 0 ? { outsideMainRegions: distilled.outsideMainRegions } : {}),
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

  private async detectOverlay(session: SessionState, signal?: AbortSignal): Promise<OverlayProbe | undefined> {
    try {
      const evaluated = await session.connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: OVERLAY_PROBE_EXPRESSION, returnByValue: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const value = evaluated.result?.value as Partial<OverlayProbe> | null | undefined
      if (value === null || typeof value !== 'object') return undefined
      const role = typeof value.role === 'string' ? value.role : ''
      const name = typeof value.name === 'string' ? value.name : ''
      const hint = typeof value.hint === 'string' ? value.hint : ''
      if (role.length === 0 && name.length === 0 && hint.length === 0) return undefined
      return { role, name, hint }
    } catch {
      return undefined
    }
  }

  private async detectTransientOverlay(session: SessionState, signal?: AbortSignal): Promise<boolean> {
    try {
      const evaluated = await session.connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: TRANSIENT_OVERLAY_PROBE_EXPRESSION, returnByValue: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      return evaluated.result?.value === true
    } catch {
      return false
    }
  }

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

  async screenshot(
    session: SessionState,
    ref: string | undefined,
    fullPage: boolean,
    signal?: AbortSignal,
    marks = false,
  ): Promise<BrowserScreenshot> {
    const timeoutMs = this.config.screenshotTimeoutMs ?? SCREENSHOT_TIMEOUT_MS
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onAbort = (): void => controller.abort()
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([
        this.captureScreenshot(session, ref, fullPage, controller.signal, marks),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => {
            if (timedOut) {
              reject(new BrowserError(
                `Screenshot timed out after ${String(timeoutMs)} ms. Use webpage_snapshot for the current page structure, or retry webpage_debug(action="screenshot") later.`,
                'BROWSER_CDP_COMMAND_TIMEOUT',
              ))
            }
          }, { once: true })
        }),
      ])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async captureScreenshot(
    session: SessionState,
    ref: string | undefined,
    fullPage: boolean,
    signal?: AbortSignal,
    marks = false,
  ): Promise<BrowserScreenshot> {
    if (marks) return this.markedScreenshot(session, signal)
    let clip: ScreenshotClip | undefined
    if (ref !== undefined) {
      clip = await this.nodes.elementClip(session, ref, signal)
    }
    // 视口截图同样走 surface 路径，避免 Windows HDR 桌面下 renderer 默认路径抓到未做色调映射的过曝帧。
    const params: Record<string, unknown> = { format: 'png', fromSurface: true }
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

  private async enclosingAnchor(session: SessionState, ref: string, signal?: AbortSignal): Promise<number | undefined> {
    try {
      const target = session.refs.resolve(ref)
      const objectId = await this.nodes.resolveBackendNodeId(session, ref, target.backendNodeId, signal)
      if (objectId === undefined) return undefined
      try {
        const found = await session.connection.send<CallFunctionResult>(
          'Runtime.callFunctionOn',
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

  private async captureStructure(session: SessionState, signal?: AbortSignal, withEditableStyles = false): Promise<CaptureSnapshotResult> {
    return session.connection.send<CaptureSnapshotResult>(
      'DOMSnapshot.captureSnapshot',
      { computedStyles: withEditableStyles ? [...EDITABLE_COMPUTED_STYLES] : [] },
      { signal, timeoutMs: this.config.commandTimeoutMs },
    )
  }

  private async resolveOutlineHints(
    session: SessionState,
    axNodes: readonly AxNode[],
    signal?: AbortSignal,
    reuse?: { captured: CaptureSnapshotResult; scale: number },
  ): Promise<{
    hiddenEditableIds?: ReadonlySet<number>
    implicitClickableIds?: ReadonlySet<number>
    datetimeByBackendId?: ReadonlyMap<number, string>
  }> {
    const candidates = findEditableCandidateIds(axNodes)
    if (reuse !== undefined && (reuse.captured.documents?.some(doc => doc.layout?.styles !== undefined) ?? false)) {
      const hidden = candidates.size > 0 ? classifyHiddenEditableNodes(reuse.captured, candidates, reuse.scale) : undefined
      const clickables = classifyImplicitClickableNodes(reuse.captured, reuse.scale)
      const datetimes = collectDatetimeByBackendId(reuse.captured)
      return {
        ...hidden !== undefined && hidden.size > 0 ? { hiddenEditableIds: hidden } : {},
        ...clickables.size > 0 ? { implicitClickableIds: clickables } : {},
        ...datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
      }
    }
    try {
      const options = { signal, timeoutMs: this.config.commandTimeoutMs }
      if (candidates.size === 0) {
        if (reuse !== undefined) return {}
        const captured = await session.connection.send<CaptureSnapshotResult>(
          'DOMSnapshot.captureSnapshot',
          { computedStyles: [...EDITABLE_COMPUTED_STYLES] },
          options,
        )
        const datetimes = collectDatetimeByBackendId(captured)
        const cursorPos = EDITABLE_COMPUTED_STYLES.indexOf('cursor')
        const strings = captured.strings ?? []
        const hasPointer = cursorPos >= 0 && (captured.documents ?? []).some(doc =>
          (doc.layout?.styles ?? []).some(row => strings[row[cursorPos] ?? -1]?.toLowerCase() === 'pointer'),
        )
        if (!hasPointer) {
          return datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {}
        }
        // 仅当页面实际存在 cursor:pointer 节点时才读取视口缩放并运行隐式可点击识别，避免纯文本页多余往返。
        const metrics = await session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, options)
        const clickables = classifyImplicitClickableNodes(captured, layoutScaleFromMetrics(metrics))
        return {
          ...clickables.size > 0 ? { implicitClickableIds: clickables } : {},
          ...datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
        }
      }
      const [metrics, captured] = await Promise.all([
        session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, options),
        session.connection.send<CaptureSnapshotResult>(
          'DOMSnapshot.captureSnapshot',
          { computedStyles: [...EDITABLE_COMPUTED_STYLES] },
          options,
        ),
      ])
      const scale = layoutScaleFromMetrics(metrics)
      const hidden = classifyHiddenEditableNodes(captured, candidates, scale)
      const clickables = classifyImplicitClickableNodes(captured, scale)
      const datetimes = collectDatetimeByBackendId(captured)
      return {
        ...hidden.size > 0 ? { hiddenEditableIds: hidden } : {},
        ...clickables.size > 0 ? { implicitClickableIds: clickables } : {},
        ...datetimes.size > 0 ? { datetimeByBackendId: datetimes } : {},
      }
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      if (signal?.aborted === true) throw error
      return {}
    }
  }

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

  private async backendIdsInRegion(
    session: SessionState,
    region: { readonly viewport?: boolean; readonly box?: BoxRect },
    signal?: AbortSignal,
  ): Promise<{ keep: Set<number>; capture?: { captured: CaptureSnapshotResult; scale: number } }> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    const metrics = await session.connection.send<LayoutMetricsResult>('Page.getLayoutMetrics', {}, options)
    let area: BoxRect | undefined = region.box ?? viewportBoxFromMetrics(metrics)
    if (area === undefined) return { keep: new Set() }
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

function layoutScaleFromMetrics(metrics: LayoutMetricsResult | undefined): number {
  const css = metrics?.cssLayoutViewport ?? metrics?.cssVisualViewport
  const layout = metrics?.layoutViewport ?? metrics?.visualViewport
  return css?.clientWidth !== undefined && css.clientWidth > 0
    && layout?.clientWidth !== undefined && layout.clientWidth > 0
    ? layout.clientWidth / css.clientWidth : 1
}
