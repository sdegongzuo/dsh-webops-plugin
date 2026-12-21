/** CDP 执行：内部白名单、页面求值、共享预算和网页工具信封。 */
import { BrowserError, type BrowserExecuteRequest, type BrowserExecuteResult, type BrowserPageChanged } from '../browser/types.ts'
import { EXECUTE_ENVELOPE_MAX_CHARS, EXECUTE_EXPORT_MAX_CHARS } from '../browser/execute-limits.ts'
import { assertExecuteAllowed, translateEvaluateError, extractEvaluateException, extractEvaluateValue } from './execute.ts'
import { NAVIGATION_COMMANDS, type ResolvedConfig } from './provider-config.ts'
import { capResult } from './provider-helpers.ts'
import { noteDocumentChange, type KnownFrame, type SessionState } from './provider-session.ts'
import type { PageNodes, NodeCommandBudget } from './page-nodes.ts'
import type { PageNavigation } from './page-navigation.ts'
import { assertExecuteRefScope, readExecuteEnvelope, type ExecuteFrameScope, type ExecuteRefScope } from './execute-result-refs.ts'
import { assertFrameIdentity } from './frame-snapshot.ts'
import { randomUUID } from 'node:crypto'

export class PageExecution {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs'>,
    private readonly nodes: Pick<PageNodes, 'resolveExecuteElement' | 'resolveObjectId' | 'releaseObject'>,
    private readonly navigation: Pick<PageNavigation, 'detectNavigation' | 'settleDocument'>,
    private readonly assertWritable: (session: SessionState, beforeInput?: boolean, requireObservation?: boolean, executionBatch?: symbol) => void,
  ) {}

  /**
   * P2：白名单制的逃生舱（方案 3.3）。
   *
   * 顺序是**先过白名单再发命令**（默认拒，`assertExecuteAllowed`）；`Runtime.evaluate` 强制
   * `returnByValue: true` 并按三态处理返回值；导航类命令（`Page.navigate` / `Page.reload`）
   * 走既有的导航检测 / 纪元推进路径，`Page.reload` 即使地址不变也**无条件**作废旧 ref。
   *
   * ⚠ `expression` 会被**页面直接执行** —— 这是全插件最高危的入口，工具描述里已写明只执行
   * 可信代码；页面内容永远是数据不是代码。
   */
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
    // 逃生舱跑的是页面真代码，`Page.navigate` / `location.href=` / `form.submit()` 都能换文档。
    // 派发前记一笔赊账，让那一刻的文档变化事件算在**本次动作**头上（回执里 navigated 已报过），
    // 不进脏累加器 —— 否则模型会以为旁边有人在动页面（§6.3 的去重要求）。
    session.dirty.expectSelfNavigation()
    const params: Record<string, unknown> = { ...request.params }
    if (request.method === 'Runtime.evaluate') {
      // 强制按值返回（`[V22]`）：返回引用的话拿到的 objectId 会随会话泄漏。
      params['returnByValue'] = request.webpageEnvelope !== true
      if (objectGroup !== undefined) params['objectGroup'] = objectGroup
      // 强制 await Promise（2026-09-14 修）：不 await 时 `fetch(...).then(r => r.status)` 这种
      // 表达式只会回一个没有 value 的 Promise 对象，被当成「不可序列化」拒掉 —— 可它其实
      // **已经跑完并产生了副作用**（报告 S5：network 里那条 GET 明明已经 200）。等它落定，
      // 返回兑现值才是调用方要的东西。
      params['awaitPromise'] = true
      // 强制带 user gesture（2026-09-18 修）：不带的话，需要 transient activation 的 API
      // 一律被页面拒 —— `navigator.clipboard.writeText`、`requestFullscreen`、`window.open`、
      // 媒体自动播放都报 `NotAllowedError: Transient user activation is required`，模型看到的
      // 就是「JS 执行不了」。这个逃生舱的契约本来就是「在页面里跑真代码」，而 click 本身也会
      // 授予激活，两者保持一致。
      params['userGesture'] = true
    }
    let raw: unknown
    try {
      raw = await session.connection.send(request.method, params, {
        signal,
        // B5-d：逃生舱允许调用方把**这一条命令**的等待压短。取 `min` 而不是直接用 ——
        // 传一个比 `commandTimeoutMs` 更大的值不该放大内层超时（那只会让「挂住」更贵），
        // 而配置里把 `commandTimeoutMs` 调小时也只有 `min` 才尊重配置。
        timeoutMs: effectiveTimeoutMs,
      })
    } catch (error: unknown) {
      // 把「循环引用 / Symbol」这两条序列化错误映射成 BROWSER_EXECUTE_RESULT_UNSERIALIZABLE。
      this.releaseEnvelope(session, objectGroup)
      throw translateEvaluateError(error)
    }
    if (NAVIGATION_COMMANDS.has(request.method)) {
      // 显式导航：地址变了 detectNavigation 会作废；地址没变（reload）这里再作废一次。
      const changed = await this.navigation.detectNavigation(session, beforeUrl, true, signal)
      if (!changed) {
        session.refs.invalidate()
        // reload 的地址不变但文档确实换了，采集器的文档序号必须跟着走（否则旧日志会混进来）。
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

  /**
   * webpage_execute(ref) 的 provider 路径：解析当前纪元主文档 Element → 入口检查 →
   * 通过 Runtime.callFunctionOn 执行工具层包装的函数声明。
   *
   * 解析、检查与执行共享同一份剩余超时预算和取消信号；执行请求一旦发出，超时/断连/
   * 导航都不能推断没有副作用。句柄在 finally 中尽力释放，清理失败不覆盖主错误。
   */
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
      // 解析经历了多次异步 CDP 往返，期间人工接管会同步作废纪元并切走持有者。
      // 派发用户代码之前重查写权限与 ref 有效性：接管报 BROWSER_HUMAN_HOLDING，
      // 纪元被作废（接管或交还）报 BROWSER_STALE_REF —— 两种都保证函数体未执行。
      // beforeInput=true 只借用「附带 not_dispatched 证明」这一层：此刻确实什么都没派发，
      // 且该证明让可信的派发前失效能走恢复观察。重查之后到 CDP 发送之间仍存在极小窗口；
      // 与 click 的输入票不同，execute 不占用窗口输入资源，按逃生舱口径接受这一残留。
      this.assertWritable(session, true, true, executionBatch)
      session.refs.resolve(ref)
      // 赊账必须在真正派发用户代码之前记；解析/检查失败不留下抵账记录。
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

  /**
   * 纯只读 iframe（框内无任何可操作 ref）的 frame_id 求值路径：
   * 解析该 frame 的主世界 Document 句柄（OOPIF 走子会话 DOM.getDocument，同进程走
   * DOM.describeNode.contentDocument），随后复用同一套预算/写前检查/信封/释放逻辑。
   */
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
        objectId = await this.resolveFrameDocumentObjectId(session, known, signal, budget)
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

  private async resolveFrameDocumentObjectId(
    session: SessionState,
    known: KnownFrame,
    signal: AbortSignal | undefined,
    budget: NodeCommandBudget,
  ): Promise<string | undefined> {
    const send = <T>(method: string, params: Record<string, unknown>, sessionId?: string): Promise<T> => {
      const remaining = budget.remaining()
      if (remaining <= 0) {
        throw new BrowserError(
          `CDP command did not complete within ${String(budget.timeoutMs)} ms`,
          'BROWSER_CDP_COMMAND_TIMEOUT',
          { timeoutMs: budget.timeoutMs, dispatchState: 'not_dispatched' },
        )
      }
      return session.connection.send<T>(method, params, {
        signal,
        timeoutMs: Math.max(1, Math.min(remaining, this.config.commandTimeoutMs)),
        ...(sessionId ? { sessionId } : {}),
      })
    }
    if (known.cdpSessionId !== undefined) {
      const doc = await send<{ root?: { backendNodeId?: number } }>('DOM.getDocument', { depth: 0 }, known.cdpSessionId)
      const backendNodeId = doc.root?.backendNodeId
      if (typeof backendNodeId !== 'number') return undefined
      const resolved = await send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId }, known.cdpSessionId)
      return resolved.object?.objectId
    }
    let ownerBackendNodeId = known.ownerBackendNodeId
    if (ownerBackendNodeId === undefined) {
      const owner = await send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId: known.frameId })
      ownerBackendNodeId = owner.backendNodeId
    }
    if (typeof ownerBackendNodeId !== 'number') return undefined
    const described = await send<{ node?: { contentDocument?: { backendNodeId?: number } } }>(
      'DOM.describeNode',
      { backendNodeId: ownerBackendNodeId, depth: 0 },
    )
    const contentDocId = described.node?.contentDocument?.backendNodeId
    if (typeof contentDocId !== 'number') return undefined
    const resolved = await send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: contentDocId })
    return resolved.object?.objectId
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
    // 地址检测保持既有语义，不为异步导航增加轮询。ref 在工具回执之前再核一次纪元，
    // 后续 mouse/input/element 仍经过各自原有写前门。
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

  /** 信封、DOM 引用和读回数据的 CDP 句柄均归此组，无需写入页面全局变量。 */
  private releaseEnvelope(session: SessionState, objectGroup?: string, sessionId?: string): void {
    if (objectGroup === undefined) return
    void session.connection.send('Runtime.releaseObjectGroup', { objectGroup },
      { timeoutMs: Math.min(1000, this.config.commandTimeoutMs), ...(sessionId ? { sessionId } : {}) }).catch(() => undefined)
  }

  /** 把共享预算内任一步的超时统一成总预算口径，并在未派发时标 not_dispatched。 */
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
