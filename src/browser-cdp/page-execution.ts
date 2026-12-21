import { BrowserError, type BrowserExecuteRequest, type BrowserExecuteResult, type BrowserPageChanged } from '../browser/types.ts'
import { EXECUTE_ENVELOPE_MAX_CHARS, EXECUTE_EXPORT_MAX_CHARS } from '../browser/execute-limits.ts'
import { assertExecuteAllowed, translateEvaluateError, extractEvaluateException, extractEvaluateValue } from './execute.ts'
import { NAVIGATION_COMMANDS, type ResolvedConfig } from './provider-config.ts'
import { capResult } from './provider-helpers.ts'
import { noteDocumentChange, type KnownFrame, type SessionState } from './provider-session.ts'
import type { PageNodes, NodeCommandBudget } from './page-nodes.ts'
import type { PageNavigation } from './page-navigation.ts'
import { assertExecuteRefScope, readExecuteEnvelope, type ExecuteFrameScope, type ExecuteRefScope } from './execute-result-refs.ts'
import { assertFrameIdentity, resolveFrameDocumentObjectId } from './frame-snapshot.ts'
import { randomUUID } from 'node:crypto'

export class PageExecution {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs'>,
    private readonly nodes: Pick<PageNodes, 'resolveExecuteElement' | 'resolveObjectId' | 'releaseObject'>,
    private readonly navigation: Pick<PageNavigation, 'detectNavigation' | 'settleDocument'>,
    private readonly assertWritable: (session: SessionState, beforeInput?: boolean, requireObservation?: boolean, executionBatch?: symbol) => void,
  ) {}

  async execute(session: SessionState, request: BrowserExecuteRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserExecuteResult> {
    this.assertWritable(session, request.webpageEnvelope === true, true, executionBatch)
    assertExecuteAllowed(request.method)
    if (request.webpageFrameId !== undefined && request.ref === undefined) {
      const expression = request.params?.['expression']
      if (!request.webpageEnvelope || request.method !== 'Runtime.evaluate' || typeof expression !== 'string') {
        throw new BrowserError(
          'webpage_execute(frame_id) requires Runtime.evaluate with a string expression.',
          'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
          { dispatchState: 'not_dispatched' },
        )
      }
      const target = session.refs.frameTarget(request.webpageFrameId)
      if (target) {
        return this.executeOnElement(session, request, target.ref, 'function(){return ' + expression + '\n}', signal, executionBatch)
      }
      const known = session.knownFrames?.get(request.webpageFrameId)
      if (known) {
        return this.executeInFrame(session, request, known, 'function(){return ' + expression + '\n}', signal, executionBatch)
      }
      throw new BrowserError(
        `Frame unavailable (frame_id="${request.webpageFrameId}"). Refresh webpage_snapshot to get a current frame_id, or open the frame URL in a tab.`,
        'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
        { dispatchState: 'not_dispatched' },
      )
    }
    if (request.ref !== undefined || request.elementFunction !== undefined) {
      if (request.method !== 'Runtime.evaluate'
        || typeof request.ref !== 'string' || request.ref.trim().length === 0
        || typeof request.elementFunction !== 'string' || request.elementFunction.trim().length === 0
        || request.params !== undefined) {
        throw new BrowserError(
          'internal execute ref request must pair a non-empty ref with elementFunction on Runtime.evaluate and must not put ref into CDP params',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched' },
        )
      }
      return this.executeOnElement(session, request, request.ref, request.elementFunction, signal, executionBatch)
    }
    const beforeUrl = session.url
    const scope: ExecuteRefScope = { epoch: session.refs.currentEpoch, controlGeneration: session.controlGeneration, query: request.webpageQuery === true }
    const effectiveTimeoutMs = Math.min(request.timeoutMs ?? this.config.commandTimeoutMs, this.config.commandTimeoutMs)
    const deadline = Date.now() + effectiveTimeoutMs
    const objectGroup = request.webpageEnvelope === true ? `dsh-webpage-execute-${randomUUID()}` : undefined
    session.dirty.expectSelfNavigation()
    const params: Record<string, unknown> = { ...request.params }
    if (request.method === 'Runtime.evaluate') {
      params['returnByValue'] = request.webpageEnvelope !== true
      if (objectGroup !== undefined) params['objectGroup'] = objectGroup
      params['awaitPromise'] = true
      params['userGesture'] = true
    }
    let raw: unknown
    try {
      raw = await session.connection.send(request.method, params, {
        signal,
        timeoutMs: effectiveTimeoutMs,
      })
    } catch (error: unknown) {
      this.releaseEnvelope(session, objectGroup)
      throw translateEvaluateError(error)
    }
    if (NAVIGATION_COMMANDS.has(request.method)) {
      const changed = await this.navigation.detectNavigation(session, beforeUrl, true, signal)
      if (!changed) {
        session.refs.invalidate()
        noteDocumentChange(session)
      }
      const capped = capResult(raw)
      return {
        kind: 'execute',
        sessionId: session.targetId,
        method: request.method,
        epoch: session.refs.currentEpoch,
        url: session.url,
        title: session.title,
        navigated: true,
        ...this.dirtyField(session),
        result: capped.payload,
        truncated: capped.truncated,
      }
    }
    if (request.method === 'Runtime.evaluate') {
      try {
        return await this.completeEvaluate(session, request, raw, beforeUrl, scope, () => deadline - Date.now(), objectGroup, signal)
      } finally {
        this.releaseEnvelope(session, objectGroup)
      }
    }
    const capped = capResult(raw)
    return {
      kind: 'execute',
      sessionId: session.targetId,
      method: request.method,
      epoch: session.refs.currentEpoch,
      url: session.url,
      title: session.title,
      navigated: false,
      ...this.dirtyField(session),
      result: capped.payload,
      truncated: capped.truncated,
    }
  }

  private async executeOnElement(
    session: SessionState,
    request: BrowserExecuteRequest,
    ref: string,
    elementFunction: string,
    signal?: AbortSignal,
    executionBatch?: symbol,
  ): Promise<BrowserExecuteResult> {
    const effectiveTimeoutMs = request.timeoutMs === undefined
      ? this.config.commandTimeoutMs
      : Math.min(request.timeoutMs, this.config.commandTimeoutMs)
    const deadline = Date.now() + effectiveTimeoutMs
    const budget: NodeCommandBudget = {
      timeoutMs: effectiveTimeoutMs,
      remaining: () => deadline - Date.now(),
    }
    const beforeUrl = session.url
    const frame = request.webpageFrameId ? session.refs.resolve(ref) : undefined
    if (frame && frame.frameId !== request.webpageFrameId)
      throw new BrowserError('Frame and ref mismatch', 'BROWSER_EXECUTE_TARGET_UNSUPPORTED', { dispatchState: 'not_dispatched' })
    const scope: ExecuteRefScope = { epoch: session.refs.currentEpoch, controlGeneration: session.controlGeneration,
      query: request.webpageQuery === true, ...(frame ? { frame } : {}) }
    const objectGroup = request.webpageEnvelope === true ? `dsh-webpage-execute-${randomUUID()}` : undefined
    let dispatched = false
    let objectId: string | undefined
    try {
      try {
        if (frame && request.ref && frame.anchor) throw new BrowserError('Read-only frame anchor', 'BROWSER_READ_ONLY_ANCHOR')
        objectId = frame ? await this.nodes.resolveObjectId(session, ref, signal, { budget })
          : await this.nodes.resolveExecuteElement(session, ref, signal, budget)
      } catch (error) {
        throw this.normalizeExecuteBudgetError(error, effectiveTimeoutMs, false)
      }
      const remaining = budget.remaining()
      if (remaining <= 0) {
        throw new BrowserError(
          `CDP command did not complete within ${String(effectiveTimeoutMs)} ms`,
          'BROWSER_CDP_COMMAND_TIMEOUT',
          { timeoutMs: effectiveTimeoutMs, dispatchState: 'not_dispatched' },
        )
      }
      this.assertWritable(session, true, true, executionBatch)
      session.refs.resolve(ref)
      session.dirty.expectSelfNavigation()
      dispatched = true
      let raw: unknown
      try {
        raw = await session.connection.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: elementFunction,
          returnByValue: request.webpageEnvelope !== true,
          ...(objectGroup !== undefined ? { objectGroup } : {}),
          awaitPromise: true,
          userGesture: true,
        }, {
          signal,
          timeoutMs: Math.max(1, Math.min(remaining, this.config.commandTimeoutMs)),
          ...(frame?.cdpSessionId ? { sessionId: frame.cdpSessionId } : {}),
        })
      } catch (error: unknown) {
        throw this.normalizeExecuteBudgetError(translateEvaluateError(error), effectiveTimeoutMs, dispatched)
      }
      return await this.completeEvaluate(session, request, raw, beforeUrl, scope, budget.remaining, objectGroup, signal)
    } finally {
      if (objectId !== undefined) this.nodes.releaseObject(session, objectId, undefined, frame?.cdpSessionId)
      if (dispatched) this.releaseEnvelope(session, objectGroup, frame?.cdpSessionId)
    }
  }

  private async executeInFrame(
    session: SessionState,
    request: BrowserExecuteRequest,
    known: KnownFrame,
    elementFunction: string,
    signal?: AbortSignal,
    executionBatch?: symbol,
  ): Promise<BrowserExecuteResult> {
    const effectiveTimeoutMs = request.timeoutMs === undefined
      ? this.config.commandTimeoutMs
      : Math.min(request.timeoutMs, this.config.commandTimeoutMs)
    const deadline = Date.now() + effectiveTimeoutMs
    const budget: NodeCommandBudget = {
      timeoutMs: effectiveTimeoutMs,
      remaining: () => deadline - Date.now(),
    }
    const beforeUrl = session.url
    const frameScope: ExecuteFrameScope = {
      frameId: known.frameId,
      frameLoaderId: known.frameLoaderId,
      frameUrl: known.frameUrl,
      ...(known.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: known.rootOwnerBackendNodeId } : {}),
      ...(known.cdpSessionId !== undefined ? { cdpSessionId: known.cdpSessionId } : {}),
    }
    const scope: ExecuteRefScope = {
      epoch: session.refs.currentEpoch,
      controlGeneration: session.controlGeneration,
      query: request.webpageQuery === true,
      frame: frameScope,
    }
    const objectGroup = request.webpageEnvelope === true ? `dsh-webpage-execute-${randomUUID()}` : undefined
    let dispatched = false
    let objectId: string | undefined
    try {
      try {
        await assertFrameIdentity(session, { ref: known.frameId, ...frameScope }, signal)
        objectId = await resolveFrameDocumentObjectId(session, known, signal, () => {
          const left = budget.remaining()
          if (left <= 0) {
            throw new BrowserError(
              `CDP command did not complete within ${String(effectiveTimeoutMs)} ms`,
              'BROWSER_CDP_COMMAND_TIMEOUT',
              { timeoutMs: effectiveTimeoutMs, dispatchState: 'not_dispatched' },
            )
          }
          return Math.min(left, this.config.commandTimeoutMs)
        })
      } catch (error) {
        throw this.normalizeExecuteBudgetError(error, effectiveTimeoutMs, false)
      }
      if (!objectId) {
        throw new BrowserError(
          `Frame unavailable (frame_id="${known.frameId}"). Refresh webpage_snapshot to get a current frame_id, or open the frame URL in a tab.`,
          'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
          { dispatchState: 'not_dispatched' },
        )
      }
      const remaining = budget.remaining()
      if (remaining <= 0) {
        throw new BrowserError(
          `CDP command did not complete within ${String(effectiveTimeoutMs)} ms`,
          'BROWSER_CDP_COMMAND_TIMEOUT',
          { timeoutMs: effectiveTimeoutMs, dispatchState: 'not_dispatched' },
        )
      }
      this.assertWritable(session, true, true, executionBatch)
      session.dirty.expectSelfNavigation()
      dispatched = true
      let raw: unknown
      try {
        raw = await session.connection.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: elementFunction,
          returnByValue: request.webpageEnvelope !== true,
          ...(objectGroup !== undefined ? { objectGroup } : {}),
          awaitPromise: true,
          userGesture: true,
        }, {
          signal,
          timeoutMs: Math.max(1, Math.min(remaining, this.config.commandTimeoutMs)),
          ...(known.cdpSessionId ? { sessionId: known.cdpSessionId } : {}),
        })
      } catch (error: unknown) {
        throw this.normalizeExecuteBudgetError(translateEvaluateError(error), effectiveTimeoutMs, dispatched)
      }
      return await this.completeEvaluate(session, request, raw, beforeUrl, scope, budget.remaining, objectGroup, signal)
    } finally {
      if (objectId !== undefined) this.nodes.releaseObject(session, objectId, undefined, known.cdpSessionId)
      if (dispatched) this.releaseEnvelope(session, objectGroup, known.cdpSessionId)
    }
  }

  private async completeEvaluate(
    session: SessionState, request: BrowserExecuteRequest, raw: unknown, beforeUrl: string,
    scope: ExecuteRefScope, remaining: () => number, objectGroup?: string, signal?: AbortSignal,
  ): Promise<BrowserExecuteResult> {
    const exception = extractEvaluateException(raw)
    if (exception !== undefined) {
      throw new BrowserError(
        `the evaluated ${request.ref === undefined ? 'expression' : 'function'} threw in the page: ${exception}. The ${request.ref === undefined ? 'expression' : 'function body'} has already run, `
        + 'so any side effect it had is NOT rolled back.',
        'BROWSER_PROTOCOL_ERROR',
      )
    }
    const read = objectGroup !== undefined
      ? await readExecuteEnvelope(session, raw, objectGroup, scope, remaining, signal)
      : { value: extractEvaluateValue(raw), returnedRefs: false }
    const limit = request.webpageExport ? EXECUTE_EXPORT_MAX_CHARS + 24_000 : EXECUTE_ENVELOPE_MAX_CHARS
    const capped = capResult(read.value, request.webpageEnvelope ? limit : undefined)
    const navigated = await this.navigation.detectNavigation(session, beforeUrl, false, signal)
    if (navigated) await this.navigation.settleDocument(session, signal)
    if (read.returnedRefs) assertExecuteRefScope(session, scope)
    return {
      kind: 'execute',
      sessionId: session.targetId,
      method: request.method,
      epoch: session.refs.currentEpoch,
      url: session.url,
      title: session.title,
      navigated,
      ...this.dirtyField(session),
      value: capped.payload,
      truncated: capped.truncated,
    }
  }

  private releaseEnvelope(session: SessionState, objectGroup?: string, sessionId?: string): void {
    if (objectGroup === undefined) return
    void session.connection.send('Runtime.releaseObjectGroup', { objectGroup },
      { timeoutMs: Math.min(1000, this.config.commandTimeoutMs), ...(sessionId ? { sessionId } : {}) }).catch(() => undefined)
  }

  private normalizeExecuteBudgetError(error: unknown, timeoutMs: number, dispatched: boolean): unknown {
    if (dispatched && (!(error instanceof BrowserError) || error.code !== 'BROWSER_CDP_COMMAND_TIMEOUT')) return error
    const browserError = error instanceof BrowserError ? error : new BrowserError(error instanceof Error ? error.message : String(error), 'BROWSER_PROTOCOL_ERROR', { cause: error })
    return new BrowserError(browserError.message, browserError.code, {
      ...(browserError.cause !== undefined ? { cause: browserError.cause } : {}),
      ...(browserError.reason !== undefined ? { reason: browserError.reason } : {}),
      ...(browserError.status !== undefined ? { status: browserError.status } : {}),
      ...(browserError.method !== undefined ? { method: browserError.method } : {}),
      ...(browserError.code === 'BROWSER_CDP_COMMAND_TIMEOUT' ? { timeoutMs } : browserError.timeoutMs !== undefined ? { timeoutMs: browserError.timeoutMs } : {}),
      ...(dispatched ? {} : { dispatchState: 'not_dispatched' as const }),
      ...(browserError.actionSent !== undefined ? { actionSent: browserError.actionSent } : {}),
      ...(browserError.retry !== undefined ? { retry: browserError.retry } : {}),
    })
  }

  private dirtyField(session: SessionState): { pageChanged?: BrowserPageChanged } {
    const changed = session.dirty.report()
    return changed === undefined ? {} : { pageChanged: changed }
  }
}
