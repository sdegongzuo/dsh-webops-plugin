import {
  type BrowserLocateRequest,
  type BrowserLocateResult,
  BrowserError,
  type BrowserRevalidateFailure,
} from '../browser/types.ts'
import { READ_ROW_CONTEXT_HASH, staleMint, verifyAnchor } from './execute-anchor.ts'
import type { RefPublishRow, RefTarget } from './refs.ts'
import { sameDocumentIdentity } from './dirty.ts'
import type { StaleRefMetrics } from './metrics.ts'
import {
  type EvaluateResult,
  type SessionState,
  type AxTreeResult,
  type ResolveNodeResult,
  noteDocumentChange,
  type HitTestOutcome,
  type ScreenshotClip,
  type BoxModelResult,
  type LayoutMetricsResult,
  type CallFunctionResult,
} from './provider-session.ts'
import {
  boxCenteredInViewport,
  axIdentity,
  boxIntersectsViewport,
  sleepForRetry,
} from './provider-helpers.ts'
import { LOCATE_MEASURE_SNIPPET, HIT_TEST_FUNCTION, CONTROL_STATE_FUNCTION } from './page-scripts.ts'
import type { ResolvedConfig } from './provider-config.ts'
import { assertFrameIdentity } from './frame-snapshot.ts'

export interface NodeCommandBudget {
  readonly timeoutMs: number
  remaining(): number
}

const EXECUTE_TARGET_CHECK_FUNCTION = 'function () { const node = this; let isElement = false; let connected = false; let mainDocument = false; let nodeType = null; try { nodeType = node && typeof node === "object" ? node.nodeType : null; isElement = typeof Element === "function" && node instanceof Element; connected = !!node && node.isConnected === true; mainDocument = typeof window === "object" && window === window.top && !!node && node.ownerDocument === document && document === window.top.document; } catch (error) { mainDocument = false; } return { isElement, connected, mainDocument, nodeType }; }'

export class PageNodes {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs'>,
    private readonly metrics: StaleRefMetrics,
  ) {}

  async withRowContextHashes(session: SessionState, rows: readonly RefPublishRow[], signal?: AbortSignal): Promise<RefPublishRow[]> {
    if (rows.length === 0) return []
    const annotated = new Array<RefPublishRow>(rows.length)
    let next = 0
    const lane = async () => {
      for (;;) {
        const index = next++
        if (index >= rows.length) return
        const row = rows[index] as RefPublishRow
        annotated[index] = await this.readRowContextHash(session, row, signal)
      }
    }
    await Promise.all(Array.from({ length: Math.min(16, rows.length) }, lane))
    return annotated
  }

  private async readRowContextHash(session: SessionState, row: RefPublishRow, signal?: AbortSignal): Promise<RefPublishRow> {
    if (!/(?:^|>)(?:row|listitem)(?::|>|$)/.test(row.ancestorPath ?? '')) return row
    try {
      const objectId = await this.resolveNodeObjectId(session, row.backendNodeId, signal, row.cdpSessionId)
      if (objectId === undefined) return row
      try {
        const response = await session.connection.send<CallFunctionResult>('Runtime.callFunctionOn',
          { objectId, functionDeclaration: READ_ROW_CONTEXT_HASH, returnByValue: true },
          this.nodeOptions(signal, row.cdpSessionId))
        const hash = response.result?.value
        return typeof hash === 'string' && hash.length > 0 ? { ...row, rowContextHash: hash } : row
      } finally {
        this.releaseObject(session, objectId, undefined, row.cdpSessionId)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      return row
    }
  }

  private async verifyRowContext(session: SessionState, target: RefTarget, objectId: string, signal?: AbortSignal, budget?: NodeCommandBudget): Promise<void> {
    if (target.rowContextHash === undefined) return
    const response = await session.connection.send<CallFunctionResult>('Runtime.callFunctionOn',
      { objectId, functionDeclaration: READ_ROW_CONTEXT_HASH, returnByValue: true },
      this.nodeOptionsWithBudget(signal, target.cdpSessionId, budget))
    if (response.result?.value !== target.rowContextHash) {
      this.metrics.noteStale(session.targetId, 'row_changed')
      throw new BrowserError(
        `the row containing ref "${target.ref}" changed since the snapshot (the page may have reused the row for another item); the action was NOT dispatched; run webpage_snapshot again`,
        'BROWSER_STALE_REF',
        { reason: 'row_changed', dispatchState: 'not_dispatched' },
      )
    }
  }

  private async verifySnapshotIdentity(session: SessionState, target: RefTarget, signal?: AbortSignal, budget?: NodeCommandBudget): Promise<void> {
    if (target.anchor === true || target.executeAnchor || target.name === '') return
    const partial = await session.connection.send<AxTreeResult>(
      'Accessibility.getPartialAXTree',
      { backendNodeId: target.backendNodeId },
      this.nodeOptionsWithBudget(signal, target.cdpSessionId, budget),
    )
    const nodes = partial.nodes ?? []
    const live = nodes.some(node => node.backendDOMNodeId === target.backendNodeId)
      ? axIdentity(nodes, target.backendNodeId) : undefined
    if (live === undefined || live.role !== target.role || live.name !== target.name) {
      this.metrics.noteStale(session.targetId, 'identity_mismatch')
      throw new BrowserError(
        `the role or name for ref "${target.ref}" changed since the snapshot; the action was NOT dispatched; run webpage_snapshot again`,
        'BROWSER_STALE_REF',
        { reason: 'identity_mismatch', dispatchState: 'not_dispatched' },
      )
    }
  }

  async locateInMainViewport(session: SessionState, request: BrowserLocateRequest, signal?: AbortSignal): Promise<BrowserLocateResult> {
    const located = await this.locate(session, request, signal)
    const target = session.refs.resolve(request.ref)
    if (target.frameId === undefined || target.rootOwnerBackendNodeId === undefined) return located
    const ownerObject = await this.resolveNodeObjectId(session, target.rootOwnerBackendNodeId, signal)
    if (ownerObject === undefined) {
      throw new BrowserError(
        'the iframe element is gone, so the inner ref position cannot be measured. Run webpage_snapshot again.',
        'BROWSER_STALE_REF',
        { reason: 'node_gone', dispatchState: 'not_dispatched' },
      )
    }
    try {
      const origin = await this.quadBox(session, ownerObject, signal, undefined, 'content')
      return { ...located, x: located.x + origin.x, y: located.y + origin.y }
    } finally {
      this.releaseObject(session, ownerObject, signal)
    }
  }

  async locate(session: SessionState, request: BrowserLocateRequest, signal?: AbortSignal): Promise<BrowserLocateResult> {
    this.metrics.noteRefCall(session.targetId)
    const target = session.refs.resolve(request.ref)
    await assertFrameIdentity(session, target, signal)
    const options = this.nodeOptions(signal, target.cdpSessionId)
    const objectId = await this.resolveBackendNodeId(session, request.ref, target.backendNodeId, signal, target.cdpSessionId)
    if (objectId === undefined && target.executeAnchor) throw staleMint()
    if (objectId === undefined) {
      this.metrics.noteStale(session.targetId, 'node_gone')
      throw new BrowserError(
        `the element for ref "${request.ref}" is no longer attached to the document; run webpage_snapshot again`,
        'BROWSER_STALE_REF',
        { reason: 'node_gone', dispatchState: 'not_dispatched' },
      )
    }
    try {
      await this.verifySnapshotIdentity(session, target, signal)
      if (target.executeAnchor) await verifyAnchor(session, target, objectId, signal)
      const connected = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: 'function () { return this.isConnected; }', returnByValue: true },
        options,
      )
      if (connected.result?.value !== true) {
        this.metrics.noteStale(session.targetId, 'detached')
        throw new BrowserError(
          `the element for ref "${request.ref}" was removed from the document (the page may have `
          + 're-rendered); run webpage_snapshot again',
          'BROWSER_STALE_REF',
          { reason: 'detached', dispatchState: 'not_dispatched' },
        )
      }
      const scroll = request.scroll ?? false
      let box
      try {
        box = await this.elementViewportBox(session, objectId, signal, scroll, scroll ? 'centred' : 'visible', target.cdpSessionId)
      } catch (error) {
        if (error instanceof BrowserError && error.code === 'BROWSER_PROTOCOL_ERROR'
          && error.message.includes('layout box')) {
          throw new BrowserError(
            `the element for ref "${request.ref}" has no usable layout box (display:none or not laid out); `
            + 'this was a read-only measurement and NOTHING was changed on the page',
            'BROWSER_PROTOCOL_ERROR',
            { cause: error.cause },
          )
        }
        throw error
      }
      if (request.highlight === true) await this.paintHighlight(session, objectId, signal)
      else if (session.highlightPainted) await this.clearHighlight(session, signal)
      const inViewport = box.viewportWidth === undefined || box.viewportHeight === undefined
        ? undefined
        : box.x + box.width > 0 && box.y + box.height > 0
          && box.x < box.viewportWidth && box.y < box.viewportHeight
      const centered = scroll ? boxCenteredInViewport(box) === true : false
      let occluded: boolean | undefined
      if (inViewport === true) {
        try {
          const hit = await session.connection.send<EvaluateResult>('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: 'function (point) { const e=this.ownerDocument.elementFromPoint(point.x,point.y); return e ? e!==this && !this.contains(e) : null; }',
            arguments: [{ value: { x: box.x + box.width / 2, y: box.y + box.height / 2 } }],
            returnByValue: true,
          }, options)
          if (typeof hit.result?.value === 'boolean') occluded = hit.result.value
        } catch { signal?.throwIfAborted() }
      }
      return {
        kind: 'locate',
        sessionId: session.targetId,
        epoch: session.refs.currentEpoch,
        ref: request.ref,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        centered,
        scrollRequested: scroll,
        ...inViewport !== undefined ? { inViewport } : {},
        ...(occluded === undefined ? {} : { occluded }),
      }
    } finally {
      this.releaseObject(session, objectId, signal)
    }
  }

  async revalidateOne(
    session: SessionState,
    ref: string,
    loaderId: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; target: RefTarget; restore: boolean }
    | { ok: false; reason: BrowserRevalidateFailure['reason'] }
  > {
    try {
      const current = session.refs.resolve(ref)
      return { ok: true, target: current, restore: false }
    } catch (error: unknown) {
      if (error instanceof BrowserError && error.code === 'BROWSER_SNAPSHOT_REQUIRED') throw error
      if (!(error instanceof BrowserError) || error.code !== 'BROWSER_STALE_REF') throw error
    }
    const archived = session.refs.archived(ref)
    if (archived === undefined) return { ok: false, reason: 'not_archived' }
    if (archived.loaderId === undefined || loaderId === undefined) {
      return { ok: false, reason: 'document_identity_unknown' }
    }
    if (archived.loaderId !== loaderId) {
      return { ok: false, reason: 'document_changed' }
    }
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    let objectId: string | undefined
    try {
      objectId = await this.resolveNodeObjectId(session, archived.target.backendNodeId, signal)
    } catch (error: unknown) {
      if (error instanceof BrowserError
        && (error.code === 'BROWSER_DEBUGGER_DETACHED' || error.code === 'BROWSER_CONNECTION_LOST')) {
        throw error
      }
      this.metrics.noteStale(session.targetId, 'node_gone')
      return { ok: false, reason: 'node_gone' }
    }
    if (objectId === undefined) {
      this.metrics.noteStale(session.targetId, 'node_gone')
      return { ok: false, reason: 'node_gone' }
    }
    try {
      const connected = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: 'function () { return this.isConnected; }', returnByValue: true },
        options,
      )
      if (connected.result?.value !== true) {
        this.metrics.noteStale(session.targetId, 'detached')
        return { ok: false, reason: 'node_gone' }
      }
    } finally {
      this.releaseObject(session, objectId, signal)
    }
    const partial = await session.connection.send<AxTreeResult>(
      'Accessibility.getPartialAXTree',
      { backendNodeId: archived.target.backendNodeId },
      options,
    )
    const live = axIdentity(partial.nodes ?? [], archived.target.backendNodeId)
    if (live === undefined
      || live.role !== archived.target.role
      || live.name !== archived.target.name) {
      this.metrics.noteStale(session.targetId, 'identity_mismatch')
      return { ok: false, reason: 'identity_mismatch' }
    }
    return { ok: true, target: archived.target, restore: true }
  }

  private nodeOptions(signal?: AbortSignal, frameSessionId?: string): { signal?: AbortSignal; timeoutMs: number; sessionId?: string } {
    return this.nodeOptionsWithBudget(signal, frameSessionId)
  }

  private nodeOptionsWithBudget(
    signal?: AbortSignal,
    frameSessionId?: string,
    budget?: NodeCommandBudget,
  ): { signal?: AbortSignal; timeoutMs: number; sessionId?: string } {
    let timeoutMs = this.config.commandTimeoutMs
    if (budget !== undefined) {
      const remaining = budget.remaining()
      if (remaining <= 0) {
        throw new BrowserError(
          `CDP command did not complete within ${String(budget.timeoutMs)} ms`,
          'BROWSER_CDP_COMMAND_TIMEOUT',
          { timeoutMs: budget.timeoutMs },
        )
      }
      timeoutMs = Math.max(1, Math.min(remaining, this.config.commandTimeoutMs))
    }
    return {
      timeoutMs,
      ...signal !== undefined ? { signal } : {},
      ...frameSessionId !== undefined && frameSessionId !== '' ? { sessionId: frameSessionId } : {},
    }
  }

  private async resolveNodeObjectId(
    session: SessionState,
    backendNodeId: number,
    signal?: AbortSignal,
    frameSessionId?: string,
    budget?: NodeCommandBudget,
  ): Promise<string | undefined> {
    const resolved = await session.connection.send<ResolveNodeResult>(
      'DOM.resolveNode',
      { backendNodeId },
      this.nodeOptionsWithBudget(signal, frameSessionId, budget),
    )
    return resolved.object?.objectId
  }

  async resolveBackendNodeId(
    session: SessionState,
    ref: string,
    backendNodeId: number,
    signal?: AbortSignal,
    frameSessionId?: string,
    budget?: NodeCommandBudget,
  ): Promise<string | undefined> {
    try {
      return await this.resolveNodeObjectId(session, backendNodeId, signal, frameSessionId, budget)
    } catch (error: unknown) {
      if (!(error instanceof BrowserError) || error.code !== 'BROWSER_PROTOCOL_ERROR'
        || !/No node with given id|Node with given id does not belong to the document/.test(error.message)) throw error
      this.metrics.noteStale(session.targetId, 'node_gone')
      throw new BrowserError(
        `the element for ref "${ref}" is gone from the document; run webpage_snapshot again`,
        'BROWSER_STALE_REF',
        { cause: error, reason: 'node_gone', dispatchState: 'not_dispatched' },
      )
    }
  }

  async resolveObjectId(
    session: SessionState,
    ref: string,
    signal?: AbortSignal,
    options?: { allowDetached?: boolean; budget?: NodeCommandBudget },
  ): Promise<string> {
    const target = session.refs.resolve(ref)
    await assertFrameIdentity(session, target, signal)
    const objectId = await this.resolveBackendNodeId(session, ref, target.backendNodeId, signal, target.cdpSessionId, options?.budget)
    if (objectId === undefined && target.executeAnchor) throw staleMint()
    if (objectId === undefined) {
      this.metrics.noteStale(session.targetId, 'node_gone')
      throw new BrowserError(
        'the observed element is no longer attached to the document; run webpage_snapshot again',
        'BROWSER_STALE_REF',
        { reason: 'node_gone', dispatchState: 'not_dispatched' },
      )
    }
    try {
      if (target.executeAnchor) await verifyAnchor(session, target, objectId, signal)
      else await this.verifyRowContext(session, target, objectId, signal, options?.budget)
      await this.verifySnapshotIdentity(session, target, signal, options?.budget)
      await this.assertPreActionGate(session, ref, objectId, signal, options?.allowDetached === true, target.cdpSessionId, options?.budget)
      return objectId
    } catch (error) {
      this.releaseObject(session, objectId, undefined, target.cdpSessionId)
      throw error
    }
  }

  async resolveExecuteElement(
    session: SessionState,
    ref: string,
    signal: AbortSignal | undefined,
    budget: NodeCommandBudget,
   ): Promise<string> {
     const target = session.refs.resolve(ref)
    if (target.anchor === true) {
      throw new BrowserError(
        `webpage_execute(ref) needs an actionable element; ref=${ref} (${target.role} "${target.name}") is a `
          + 'read-only text anchor for locating content. Reading the section it anchors is what webpage_snapshot(region_ref=...) already does; to run code from a section start, take a webpage_snapshot and use a link/button ref inside that section as the element. The function body was NOT executed.',
        'BROWSER_READ_ONLY_ANCHOR',
        { dispatchState: 'not_dispatched' },
      )
    }
    if (target.frameId !== undefined || target.cdpSessionId !== undefined || target.frameUrl !== undefined) {
      throw new BrowserError(
        `ref "${ref}" belongs to an iframe document; webpage_execute(ref) only accepts an Element from the current main document. The function body was NOT executed. Run webpage_snapshot again and choose a main-document element ref, or omit ref and query the page inside code.`,
        'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
        { dispatchState: 'not_dispatched' },
      )
    }
    await assertFrameIdentity(session, target, signal)
    let objectId: string | undefined
    try {
      objectId = await this.resolveBackendNodeId(session, ref, target.backendNodeId, signal, target.cdpSessionId, budget)
      if (objectId === undefined) {
        this.metrics.noteStale(session.targetId, 'node_gone')
        throw new BrowserError(
          `the element for ref "${ref}" is no longer attached to the document; run webpage_snapshot again. The function body was NOT executed.`,
          'BROWSER_STALE_REF',
          { reason: 'node_gone', dispatchState: 'not_dispatched' },
        )
      }
      if (target.executeAnchor) await verifyAnchor(session, target, objectId, signal)
      else await this.verifyRowContext(session, target, objectId, signal, budget)
      await this.verifySnapshotIdentity(session, target, signal, budget)
      await this.assertPreActionGate(session, ref, objectId, signal, false, target.cdpSessionId, budget)
      const checked = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: EXECUTE_TARGET_CHECK_FUNCTION, returnByValue: true },
        this.nodeOptionsWithBudget(signal, undefined, budget),
      )
      const value = checked.result?.value
      if (typeof value !== 'object' || value === null) {
        throw new BrowserError(
          `the node for ref "${ref}" could not be inspected before execution; run webpage_snapshot again. The function body was NOT executed.`,
          'BROWSER_STALE_REF',
          { reason: 'node_gone', dispatchState: 'not_dispatched' },
        )
      }
      const facts = value as Record<string, unknown>
      if (facts['connected'] !== true) {
        this.metrics.noteStale(session.targetId, 'detached')
        throw new BrowserError(
          `the element for ref "${ref}" was removed from the document (the page may have re-rendered); run webpage_snapshot again. The function body was NOT executed.`,
          'BROWSER_STALE_REF',
          { reason: 'detached', dispatchState: 'not_dispatched' },
        )
      }
      if (facts['isElement'] !== true) {
        throw new BrowserError(
          `ref "${ref}" points to a non-Element node (nodeType=${String(facts['nodeType'])}); webpage_execute(ref) requires an Element from the current main document. The function body was NOT executed. Run webpage_snapshot again and choose an element ref, or omit ref and query the page inside code.`,
          'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
          { dispatchState: 'not_dispatched' },
        )
      }
      if (facts['mainDocument'] !== true) {
        throw new BrowserError(
          `ref "${ref}" is not in the current main document (it may belong to an iframe or an old document); webpage_execute(ref) only accepts a main-document Element. The function body was NOT executed. Run webpage_snapshot again and choose a main-document element ref, or omit ref and query the page inside code.`,
          'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
          { dispatchState: 'not_dispatched' },
        )
      }
      return objectId
    } catch (error) {
      if (objectId !== undefined) this.releaseObject(session, objectId, undefined, target.cdpSessionId)
      throw error
    }
  }

  private async assertPreActionGate(
    session: SessionState,
    ref: string,
    objectId: string,
    signal?: AbortSignal,
    allowDetached = false,
    frameSessionId?: string,
    budget?: NodeCommandBudget,
  ): Promise<void> {
    const publishedUrl = session.refs.publishedUrl
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: 'function () { let top = null; try { top = window.top.location.href; } catch (e) { top = null; } return { url: top, connected: this.isConnected }; }',
        returnByValue: true,
      },
      this.nodeOptionsWithBudget(signal, frameSessionId, budget),
    ).catch(() => undefined)
    const value = evaluated?.result?.value
    if (typeof value !== 'object' || value === null) return
    const { url, connected } = value as Record<string, unknown>
    if (publishedUrl !== undefined && typeof url === 'string' && url !== '') {
      if (!sameDocumentIdentity(url, publishedUrl)) {
        session.refs.invalidate()
        noteDocumentChange(session)
        this.metrics.noteStale(session.targetId, 'stale_document')
        throw new BrowserError(
          `ref "${ref}" points at a stale document: the page moved from ${publishedUrl} to ${url} `
          + 'since the snapshot; the action was NOT dispatched; run webpage_snapshot again',
          'BROWSER_STALE_REF',
          { reason: 'stale_document', dispatchState: 'not_dispatched' },
        )
      }
      if (url !== publishedUrl) session.dirty.noteAddressDrift(publishedUrl, url)
    }
    if (connected === false && !allowDetached) {
      this.metrics.noteStale(session.targetId, 'detached')
      throw new BrowserError(
        `the element for ref "${ref}" was removed from the document (the page may have re-rendered); `
        + 'the action was NOT dispatched; run webpage_snapshot again',
        'BROWSER_STALE_REF',
        { reason: 'detached', dispatchState: 'not_dispatched' },
      )
    }
  }

  releaseObject(session: SessionState, objectId: string, signal?: AbortSignal, frameSessionId?: string): void {
    void session.connection
      .send('DOM.releaseObject', { objectId }, this.nodeOptions(signal, frameSessionId))
      .catch(() => undefined)
  }

  async elementViewportBox(
    session: SessionState,
    objectId: string,
    signal?: AbortSignal,
    scroll = true,
    waitGoal: 'visible' | 'centred' = 'visible',
    frameSessionId?: string,
  ): Promise<{ x: number; y: number; width: number; height: number; viewportWidth?: number; viewportHeight?: number }> {
    const measure = LOCATE_MEASURE_SNIPPET
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: scroll
          ? `function () { this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });${measure}`
          : `function () {${measure}`,
        returnByValue: true,
      },
      this.nodeOptions(signal, frameSessionId),
    )
    let value = evaluated.result?.value
    if (typeof value !== 'object' || value === null) {
      throw new BrowserError('could not read the element box for interaction', 'BROWSER_PROTOCOL_ERROR')
    }
    let box = value as Record<string, unknown>
    const x = box['x']
    const y = box['y']
    const width = box['width']
    const height = box['height']
    if (
      typeof x !== 'number' || typeof y !== 'number'
      || typeof width !== 'number' || typeof height !== 'number'
      || !(width > 0) || !(height > 0)
    ) {
      throw new BrowserError('the element has no usable layout box to interact with', 'BROWSER_PROTOCOL_ERROR')
    }
    let result = {
      x,
      y,
      width,
      height,
      ...typeof box['viewportWidth'] === 'number' ? { viewportWidth: box['viewportWidth'] as number } : {},
      ...typeof box['viewportHeight'] === 'number' ? { viewportHeight: box['viewportHeight'] as number } : {},
    }
    this.assertUsableViewport(result.viewportWidth, result.viewportHeight)
    if (scroll) {
      for (let attempt = 0; attempt < 4; attempt++) {
        // 超宽/超高元素已相交视口时无法让中心点落进视口，按轴豁免以避免无意义的 4×150ms 重试滚动。
        const centerXOk = result.viewportWidth === undefined || result.width >= result.viewportWidth
          || (result.x + result.width / 2 >= 0 && result.x + result.width / 2 < result.viewportWidth)
        const centerYOk = result.viewportHeight === undefined || result.height >= result.viewportHeight
          || (result.y + result.height / 2 >= 0 && result.y + result.height / 2 < result.viewportHeight)
        const centerInside = centerXOk && centerYOk
        const settled = waitGoal === 'centred'
          ? boxCenteredInViewport(result) !== false
          : boxIntersectsViewport(result) && centerInside
        if (settled) break
        await sleepForRetry(150, signal)
        // 嵌套 overflow 侧栏首次 scrollIntoView 后中心点仍可能越界，重试滚动而非仅重测。
        result = await this.measureViewportBox(session, objectId, signal, frameSessionId, !centerInside)
      }
    }
    return result
  }

  private async measureViewportBox(
    session: SessionState,
    objectId: string,
    signal?: AbortSignal,
    frameSessionId?: string,
    retryScroll = false,
  ): Promise<{ x: number; y: number; width: number; height: number; viewportWidth?: number; viewportHeight?: number }> {
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: retryScroll
          ? `function () { this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });${LOCATE_MEASURE_SNIPPET}`
          : `function () {${LOCATE_MEASURE_SNIPPET}`,
        returnByValue: true,
      },
      this.nodeOptions(signal, frameSessionId),
    )
    const value = evaluated.result?.value
    if (typeof value !== 'object' || value === null) {
      throw new BrowserError('could not read the element box for interaction', 'BROWSER_PROTOCOL_ERROR')
    }
    const box = value as Record<string, unknown>
    const x = box['x']
    const y = box['y']
    const width = box['width']
    const height = box['height']
    if (
      typeof x !== 'number' || typeof y !== 'number'
      || typeof width !== 'number' || typeof height !== 'number'
      || !(width > 0) || !(height > 0)
    ) {
      throw new BrowserError('the element has no usable layout box to interact with', 'BROWSER_PROTOCOL_ERROR')
    }
    const remeasured = {
      x,
      y,
      width,
      height,
      ...typeof box['viewportWidth'] === 'number' ? { viewportWidth: box['viewportWidth'] as number } : {},
      ...typeof box['viewportHeight'] === 'number' ? { viewportHeight: box['viewportHeight'] as number } : {},
    }
    this.assertUsableViewport(remeasured.viewportWidth, remeasured.viewportHeight)
    return remeasured
  }

  private async viewportSize(session: SessionState, signal?: AbortSignal): Promise<{ width: number; height: number }> {
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      {
        expression: '({ width: window.innerWidth, height: window.innerHeight, outerWidth: window.outerWidth, outerHeight: window.outerHeight, visibilityState: document.visibilityState })',
        returnByValue: true,
      },
      { signal, timeoutMs: this.config.commandTimeoutMs },
    ).catch(() => undefined)
    const value = evaluated?.result?.value
    if (typeof value === 'object' && value !== null) {
      const size = value as Record<string, unknown>
      const width = size['width']
      const height = size['height']
      if (typeof width === 'number' && typeof height === 'number') {
        this.assertUsableViewport(width, height, {
          ...(typeof size['outerWidth'] === 'number' ? { outerWidth: size['outerWidth'] } : {}),
          ...(typeof size['outerHeight'] === 'number' ? { outerHeight: size['outerHeight'] } : {}),
          ...(typeof size['visibilityState'] === 'string' ? { visibilityState: size['visibilityState'] } : {}),
        })
        if (width > 0 && height > 0) return { width, height }
      }
    }
    return { width: 400, height: 300 }
  }

  private assertUsableViewport(
    viewportWidth: number | undefined,
    viewportHeight: number | undefined,
    extra?: { outerWidth?: number; outerHeight?: number; visibilityState?: string },
  ): void {
    if (viewportWidth === undefined || viewportHeight === undefined) return
    if (viewportWidth > 0 && viewportHeight > 0) return
    const detail = extra !== undefined
      ? `, outerWidth=${String(extra.outerWidth)}, outerHeight=${String(extra.outerHeight)}, visibilityState=${String(extra.visibilityState)}`
      : ''
    const hint = extra?.visibilityState === 'visible' && (extra.outerWidth === 0 || extra.outerHeight === 0)
      ? 'the WebContentsView layout bounds are 0×0 even though visibilityState is "visible" (possible view layout/tab-switch race or inactive window state)'
      : 'the window is most likely minimized or hidden, or its WebContentsView has 0×0 layout bounds'
    throw new BrowserError(
      `the browser window currently reports a zero-size viewport (innerWidth=${String(viewportWidth)}, `
      + `innerHeight=${String(viewportHeight)}${detail}) — ${hint}. `
      + 'Layout coordinates, hit-testing and input dispatch are all meaningless in this state, and '
      + 'NOTHING was sent to the page.',
      'BROWSER_WINDOW_NOT_VISIBLE',
    )
  }

  private async paintHighlight(session: SessionState, objectId: string, signal?: AbortSignal): Promise<void> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    // highlightNode 要求本 session 先 DOM.enable 再 Overlay.enable，缺一不可。
    await session.connection.send('DOM.enable', {}, options)
    await session.connection.send('Overlay.enable', {}, options)
    await session.connection.send('Overlay.highlightNode', {
      objectId,
      highlightConfig: {
        contentColor: { r: 250, g: 200, b: 60, a: 0.5 },
        borderColor: { r: 220, g: 120, b: 0, a: 1 },
      },
    }, options)
    session.highlightPainted = true
  }

  private async clearHighlight(session: SessionState, signal?: AbortSignal): Promise<void> {
    const options = { signal, timeoutMs: this.config.commandTimeoutMs }
    await session.connection.send('DOM.enable', {}, options)
    await session.connection.send('Overlay.enable', {}, options)
    await session.connection.send('Overlay.hideHighlight', {}, options)
    session.highlightPainted = false
  }

  async assertEnabled(session: SessionState, objectId: string, ref: string, signal?: AbortSignal, frameSessionId?: string): Promise<void> {
    try {
      const outcome = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: CONTROL_STATE_FUNCTION, returnByValue: true },
        this.nodeOptions(signal, frameSessionId),
      )
      if (outcome.result?.value !== 'disabled') return
    } catch {
      return
    }
    throw new BrowserError(
      `ref=${ref} is disabled (disabled or aria-disabled="true"). The click was NOT dispatched. `
      + 'Do not report a successful click. Enable the control or choose another one, then take a fresh snapshot.',
      'BROWSER_TARGET_DISABLED',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }

  async hitTest(
    session: SessionState,
    objectId: string,
    point: { x: number; y: number },
    signal?: AbortSignal,
    frameSessionId?: string,
  ): Promise<HitTestOutcome | undefined> {
    try {
      const outcome = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: HIT_TEST_FUNCTION,
          arguments: [{ value: { x: point.x, y: point.y } }],
          returnByValue: true,
        },
        this.nodeOptions(signal, frameSessionId),
      )
      const value = outcome.result?.value as HitTestOutcome | undefined
      return value?.hit === undefined ? undefined : value
    } catch {
      return undefined
    }
  }

  async viewportCenter(session: SessionState, signal?: AbortSignal): Promise<{ x: number; y: number }> {
    const size = await this.viewportSize(session, signal)
    return { x: Math.round(size.width / 2), y: Math.round(size.height / 2) }
  }

  async elementClip(
    session: SessionState,
    ref: string,
    signal?: AbortSignal,
  ): Promise<ScreenshotClip> {
    const target = session.refs.resolve(ref)
    const objectId = await this.resolveObjectId(session, ref, signal)
    try {
      const box = target.cdpSessionId === undefined
        ? await this.quadBox(session, objectId, signal, undefined, 'border')
        : await this.oopifViewportBox(session, target, objectId, signal)
      const metrics = await session.connection.send<LayoutMetricsResult>(
        'Page.getLayoutMetrics', {}, this.nodeOptions(signal),
      )
      const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport
      return {
        x: box.x + (viewport?.pageX ?? 0),
        y: box.y + (viewport?.pageY ?? 0),
        width: box.width,
        height: box.height,
        scale: 1,
      }
    } finally {
      this.releaseObject(session, objectId, signal, target.cdpSessionId)
    }
  }

  private async oopifViewportBox(
    session: SessionState,
    target: RefTarget,
    objectId: string,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number; width: number; height: number }> {
    const local = await this.quadBox(session, objectId, signal, target.cdpSessionId, 'border')
    if (target.rootOwnerBackendNodeId === undefined) {
      throw new BrowserError(
        'the iframe is in another process and its position on the page could not be confirmed. The screenshot was NOT captured.',
        'BROWSER_STALE_REF',
        { reason: 'stale_document', dispatchState: 'not_dispatched' },
      )
    }
    const ownerObject = await this.resolveNodeObjectId(session, target.rootOwnerBackendNodeId, signal)
    if (ownerObject === undefined) {
      throw new BrowserError(
        'the iframe element is gone, so the inner target cannot be captured. Run webpage_snapshot again.',
        'BROWSER_STALE_REF',
        { reason: 'node_gone', dispatchState: 'not_dispatched' },
      )
    }
    try {
      const origin = await this.quadBox(session, ownerObject, signal, undefined, 'content')
      return { x: origin.x + local.x, y: origin.y + local.y, width: local.width, height: local.height }
    } finally {
      this.releaseObject(session, ownerObject, signal)
    }
  }

  async frameClickPoint(
    session: SessionState,
    target: RefTarget,
    objectId: string,
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
    if (target.frameId === undefined) return undefined
    if (target.rootOwnerBackendNodeId !== undefined) {
      const ownerId = await this.resolveNodeObjectId(session, target.rootOwnerBackendNodeId, signal).catch(() => undefined)
      if (ownerId !== undefined) {
        try {
          await session.connection.send('Runtime.callFunctionOn', {
            objectId: ownerId,
            functionDeclaration: 'function () { this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }',
          }, this.nodeOptions(signal))
        } catch {
        } finally {
          this.releaseObject(session, ownerId, signal)
        }
      }
    }
    const local = await this.quadBox(session, objectId, signal, target.cdpSessionId, 'border')
    if (target.cdpSessionId === undefined) {
      await this.assertInsideTopViewport(session, local, signal)
      return local
    }
    if (target.rootOwnerBackendNodeId === undefined) {
      throw new BrowserError(
        'the iframe is in another process and its position on the page could not be confirmed. The action was NOT dispatched.',
        'BROWSER_STALE_REF',
        { reason: 'stale_document', dispatchState: 'not_dispatched' },
      )
    }
    const ownerObject = await this.resolveNodeObjectId(session, target.rootOwnerBackendNodeId, signal)
    if (ownerObject === undefined) {
      throw new BrowserError(
        'the iframe element is gone, so the inner target cannot be clicked. The action was NOT dispatched. Run webpage_snapshot again.',
        'BROWSER_STALE_REF',
        { reason: 'node_gone', dispatchState: 'not_dispatched' },
      )
    }
    try {
      const origin = await this.quadBox(session, ownerObject, signal, undefined, 'content')
      const translated = { x: origin.x + local.x, y: origin.y + local.y, width: local.width, height: local.height }
      await this.assertInsideTopViewport(session, translated, signal)
      return translated
    } finally {
      this.releaseObject(session, ownerObject, signal)
    }
  }

  async frameOwnerHit(
    session: SessionState,
    target: RefTarget,
    point: { x: number; y: number },
    signal?: AbortSignal,
  ): Promise<'frame' | 'other' | 'none' | undefined> {
    if (target.rootOwnerBackendNodeId === undefined) return undefined
    const objectId = await this.resolveNodeObjectId(session, target.rootOwnerBackendNodeId, signal).catch(() => undefined)
    if (objectId === undefined) return undefined
    try {
      const outcome = await session.connection.send<EvaluateResult>('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function (point) {'
          + ' const hit = document.elementFromPoint(Math.round(point.x), Math.round(point.y));'
          + ' if (!hit) return "none";'
          + ' return hit === this || this.contains(hit) ? "frame" : "other";'
          + ' }',
        arguments: [{ value: point }],
        returnByValue: true,
      }, this.nodeOptions(signal))
      const value = outcome.result?.value
      return value === 'frame' || value === 'other' || value === 'none' ? value : undefined
    } catch {
      return undefined
    } finally {
      this.releaseObject(session, objectId, signal)
    }
  }

  private async assertInsideTopViewport(
    session: SessionState,
    box: { x: number; y: number; width: number; height: number },
    signal?: AbortSignal,
  ): Promise<void> {
    const metrics = await session.connection.send<LayoutMetricsResult>(
      'Page.getLayoutMetrics', {}, this.nodeOptions(signal),
    )
    const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport
    const width = viewport?.clientWidth
    const height = viewport?.clientHeight
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    if (typeof width === 'number' && typeof height === 'number' && (x < 0 || y < 0 || x >= width || y >= height)) {
      throw new BrowserError(
        'the target centre is still outside the viewport after scrolling; no mouse event was dispatched. '
          + 'Use webpage_snapshot(inspect_ref=...) to verify its position or take a fresh snapshot before retrying.',
        'BROWSER_PROTOCOL_ERROR',
      )
    }
  }

  private async quadBox(
    session: SessionState,
    objectId: string,
    signal: AbortSignal | undefined,
    frameSessionId: string | undefined,
    which: 'border' | 'content',
  ): Promise<{ x: number; y: number; width: number; height: number }> {
    const box = await session.connection.send<BoxModelResult>(
      'DOM.getBoxModel', { objectId }, this.nodeOptions(signal, frameSessionId),
    )
    const quad = which === 'content' ? box.model?.content ?? box.model?.border : box.model?.border ?? box.model?.content
    if (quad === undefined || quad.length < 8) {
      throw new BrowserError('the element has no layout box to interact with', 'BROWSER_PROTOCOL_ERROR')
    }
    const xs = [quad[0], quad[2], quad[4], quad[6]] as number[]
    const ys = [quad[1], quad[3], quad[5], quad[7]] as number[]
    const x = Math.min(...xs)
    const y = Math.min(...ys)
    const width = Math.max(...xs) - x
    const height = Math.max(...ys) - y
    if (!(width > 0) || !(height > 0)) {
      throw new BrowserError('the element has no usable layout box to interact with', 'BROWSER_PROTOCOL_ERROR')
    }
    return { x, y, width, height }
  }

}
