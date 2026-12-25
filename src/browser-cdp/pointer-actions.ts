import { BrowserError, type BrowserMutationResult, type BrowserPointerFact } from '../browser/types.ts'
import type { CdpWindowTicket } from './protocol.ts'
import type { RefTarget } from './refs.ts'
import type { EvaluateResult, HitTestOutcome, SessionState } from './provider-session.ts'
import type { PageNodes } from './page-nodes.ts'
import {
  dispatchClick,
  dispatchDrag,
  dispatchHover,
  dispatchHold,
  dispatchTouch,
  type PointerPoint,
  type PointerSender,
} from './pointer-dispatch.ts'

export interface PointerLease {
  readonly ticket: CdpWindowTicket
  release(): Promise<void>
}

export interface PointerEnv {
  readonly commandTimeoutMs: number
  assertInteractive(target: RefTarget, action: string): void
  assertWritable(session: SessionState): void
  assertInputNotRevoked(lease: PointerLease | undefined): void
  acquireWindowInput(tabId: string, signal?: AbortSignal): Promise<PointerLease | undefined>
  ensureInputDispatchable(
    session: SessionState,
    signal: AbortSignal | undefined,
    allowActivation: boolean,
    ticket?: CdpWindowTicket,
  ): Promise<void>
  waitForInputFrames(session: SessionState, signal?: AbortSignal): Promise<void>
  occludedMessage(hit: HitTestOutcome): string
  readonly nodes: PageNodes
  settle(
    session: SessionState,
    action: BrowserMutationResult['action'],
    beforeUrl: string,
    awaitNavigation: boolean,
    signal?: AbortSignal,
  ): Promise<BrowserMutationResult>
  describeTarget(
    result: BrowserMutationResult,
    target: RefTarget,
    hit: HitTestOutcome | undefined,
  ): BrowserMutationResult
}

const SECOND_SHIFT_PX = 24

const SECOND_PROBE = `function () {
  if (!this.isConnected) return { connected: false };
  var rect = this.getBoundingClientRect();
  var cx = rect.left + rect.width / 2;
  var cy = rect.top + rect.height / 2;
  var top = document.elementFromPoint(cx, cy);
  var hit = top === this || (top !== null && this.contains(top));
  return { connected: true, cx: cx, cy: cy, hit: hit };
}`

interface Aimed {
  readonly target: RefTarget
  readonly objectId: string
  readonly point: PointerPoint
  readonly localPoint: PointerPoint
  readonly hit: HitTestOutcome | undefined
}

function ratioPoint(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  ratioX: number,
  ratioY: number,
): PointerPoint {
  return { x: box.x + box.width * ratioX, y: box.y + box.height * ratioY }
}

function sameFrame(left: RefTarget, right: RefTarget): boolean {
  return (left.frameId ?? '') === (right.frameId ?? '')
    && (left.cdpSessionId ?? '') === (right.cdpSessionId ?? '')
}

export async function performHover(
  env: PointerEnv,
  session: SessionState,
  ref: string,
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  return performAimed(env, session, ref, 'webpage_interact action=hover', 'hover', false, signal, async (aimed, sender, options) => {
    await dispatchHover(sender, aimed.point, options)
    return { gesture: 'move', dispatched: true, buttonState: 'up' } satisfies BrowserPointerFact
  })
}

export async function performClick(
  env: PointerEnv,
  session: SessionState,
  ref: string,
  gesture: { readonly button?: 'left' | 'right'; readonly clickCount?: 1 | 2 },
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const button = gesture.button ?? 'left'
  const clickCount = gesture.clickCount ?? 1
  const beforeUrl = session.url
  return performAimed(env, session, ref, 'webpage_interact action=click', 'click', true, signal, async (aimed, sender, options) => {
    const baseline = clickCount === 2
      ? await readProbe(env, session, aimed.objectId, aimed.target.cdpSessionId, signal)
      : undefined
    const sent = await dispatchClick(sender, aimed.point, {
      button,
      clickCount,
      ...clickCount === 2 ? { beforeSecond: () => secondClickGate(env, session, ref, baseline, beforeUrl, aimed.target.cdpSessionId, signal) } : {},
    }, options)
    if (button === 'left' && clickCount === 1 && sent.stopped === undefined) return undefined
    const fact: BrowserPointerFact = {
      gesture: sent.stopped !== undefined ? 'click' : clickCount === 2 ? 'double-click' : 'context-menu',
      dispatched: true,
      buttonState: 'up',
      ...sent.stopped !== undefined ? { stopped: sent.stopped } : {},
    }
    return fact
  })
}

const HOLD_DEFAULT_MS = 500
const LONG_PRESS_DEFAULT_MS = 650
const SWIPE_DEFAULT_MS = 200
const HOLD_MAX_MS = 30_000

export async function performHold(
  env: PointerEnv,
  session: SessionState,
  ref: string,
  request: { readonly durationMs?: number },
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const durationMs = request.durationMs ?? HOLD_DEFAULT_MS
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > HOLD_MAX_MS) {
    throw new BrowserError(
      `webpage_interact action=hold duration_ms must be between 0 and ${HOLD_MAX_MS}; nothing was pressed.`,
      'BROWSER_PROTOCOL_ERROR',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  return performAimed(env, session, ref, 'webpage_interact action=hold', 'hold', true, signal, async (aimed, sender, options) => {
    const trace = await dispatchHold(sender, aimed.point, durationMs, options)
    return {
      gesture: 'hold',
      dispatched: true,
      durationMs,
      pointerType: 'mouse',
      buttonState: trace.buttonState,
      ...trace.buttonState === 'unknown'
        ? { stopped: 'the hold was interrupted and the mouse button state could not be confirmed' }
        : {},
    } satisfies BrowserPointerFact
  })
}

export async function performTouch(
  env: PointerEnv,
  session: SessionState,
  request: {
    readonly action: 'tap' | 'long_press' | 'swipe'
    readonly ref: string
    readonly toRef?: string
    readonly deltaX?: number
    readonly deltaY?: number
    readonly fromX?: number
    readonly fromY?: number
    readonly toX?: number
    readonly toY?: number
    readonly durationMs?: number
  },
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const actionName = `webpage_touch action=${request.action}`
  const durationMs = request.action === 'tap'
    ? (request.durationMs ?? 40)
    : request.action === 'long_press' ? (request.durationMs ?? LONG_PRESS_DEFAULT_MS) : (request.durationMs ?? SWIPE_DEFAULT_MS)
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > HOLD_MAX_MS) {
    throw new BrowserError(
      `${actionName} duration_ms must be between 0 and ${HOLD_MAX_MS}; no touch event was dispatched.`,
      'BROWSER_PROTOCOL_ERROR',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  const startTarget = session.refs.resolve(request.ref)
  env.assertInteractive(startTarget, actionName)
  if (request.action !== 'swipe') {
    return performAimed(env, session, request.ref, actionName, 'touch', true, signal, async (aimed, sender, options) => {
      const trace = await dispatchTouch(sender, {
        action: request.action === 'tap' ? 'tap' : 'long_press',
        from: aimed.point,
        ...request.action === 'long_press' ? { durationMs } : { durationMs },
      }, options)
      return touchFact(trace, request.action === 'tap' ? 'tap' : 'long-press')
    })
  }
  if (request.toRef !== undefined) {
    const endTarget = session.refs.resolve(request.toRef)
    env.assertInteractive(endTarget, actionName)
    if (!sameFrame(startTarget, endTarget)) {
      throw new BrowserError(
        'touch swipe across frames was rejected before any touch event was dispatched. '
        + 'Swipe between elements in the same frame, or swipe by a pixel offset inside one frame.',
        'BROWSER_NOT_IMPLEMENTED',
        { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
      )
    }
  }
  const dx = request.deltaX ?? 0
  const dy = request.deltaY ?? 0
  if (request.toRef === undefined && dx === 0 && dy === 0) {
    throw new BrowserError(
      'webpage_touch action=swipe needs to_ref or a non-zero delta_x / delta_y. No touch event was dispatched.',
      'BROWSER_PROTOCOL_ERROR',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  const fromX = request.fromX ?? 0.5
  const fromY = request.fromY ?? 0.5
  return withLease(env, session, signal, async (lease, sender, options) => {
    const start = await aim(env, session, request.ref, actionName, fromX, fromY, true, lease, signal)
    const held: string[] = [start.objectId]
    try {
      if (request.toRef !== undefined) {
        const toX = request.toX ?? 0.5
        const toY = request.toY ?? 0.5
        const dropped = await aim(env, session, request.toRef, actionName, toX, toY, true, lease, signal)
        held.push(dropped.objectId)
        const again = await aim(env, session, request.ref, actionName, fromX, fromY, false, lease, signal)
        held.push(again.objectId)
        const droppedAgain = await aim(env, session, request.toRef, actionName, toX, toY, false, lease, signal)
        held.push(droppedAgain.objectId)
        const trace = await dispatchTouch(sender, {
          action: 'swipe',
          from: again.point,
          to: droppedAgain.point,
          durationMs,
        }, options)
        return { pointer: touchFact(trace, 'swipe'), target: again.target, hit: again.hit }
      }
      const end = { x: start.point.x + dx, y: start.point.y + dy }
      const trace = await dispatchTouch(sender, { action: 'swipe', from: start.point, to: end, durationMs }, options)
      return { pointer: touchFact(trace, 'swipe'), target: start.target, hit: start.hit }
    } finally {
      for (const objectId of held) env.nodes.releaseObject(session, objectId, signal, start.target.cdpSessionId)
    }
  }, 'touch', true)
}

function touchFact(
  trace: { readonly touchState: 'up' | 'unknown'; readonly steps: number; readonly durationMs: number },
  gesture: 'tap' | 'long-press' | 'swipe',
): BrowserPointerFact {
  return {
    gesture,
    dispatched: true,
    pointerType: 'touch',
    durationMs: trace.durationMs,
    steps: trace.steps,
    touchState: trace.touchState,
    ...trace.touchState === 'unknown'
      ? { stopped: 'the touch gesture was interrupted and the touch point state could not be confirmed' }
      : {},
  }
}

export async function performDrag(
  env: PointerEnv,
  session: SessionState,
  request: {
    readonly ref: string
    readonly toRef?: string
    readonly deltaX?: number
    readonly deltaY?: number
    readonly fromX?: number
    readonly fromY?: number
    readonly toX?: number
    readonly toY?: number
  },
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const fromX = request.fromX ?? 0.5
  const fromY = request.fromY ?? 0.5
  const startTarget = session.refs.resolve(request.ref)
  env.assertInteractive(startTarget, 'webpage_interact action=drag')
  if (request.toRef !== undefined) {
    const endTarget = session.refs.resolve(request.toRef)
    env.assertInteractive(endTarget, 'webpage_interact action=drag')
    if (!sameFrame(startTarget, endTarget)) {
      throw new BrowserError(
        'drag across frames was rejected before the mouse button went down. '
        + 'Drag between elements in the same frame, or drag by a pixel offset inside one frame.',
        'BROWSER_NOT_IMPLEMENTED',
        { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
      )
    }
  }
  const dx = request.deltaX ?? 0
  const dy = request.deltaY ?? 0
  if (request.toRef === undefined && dx === 0 && dy === 0) {
    throw new BrowserError(
      'webpage_interact action=drag needs to_ref or a non-zero delta_x / delta_y. Nothing was pressed.',
      'BROWSER_PROTOCOL_ERROR',
      { dispatchState: 'not_dispatched', actionSent: 'false' },
    )
  }
  return withLease(env, session, signal, async (lease, sender, options) => {
    const start = await aim(env, session, request.ref, 'webpage_interact action=drag', fromX, fromY, true, lease, signal)
    let end: PointerPoint
    const held: string[] = [start.objectId]
    try {
      if (request.toRef !== undefined) {
        const toX = request.toX ?? 0.5
        const toY = request.toY ?? 0.5
        const dropped = await aim(env, session, request.toRef, 'webpage_interact action=drag', toX, toY, true, lease, signal)
        held.push(dropped.objectId)
        const again = await aim(env, session, request.ref, 'webpage_interact action=drag', fromX, fromY, false, lease, signal)
        held.push(again.objectId)
        const droppedAgain = await aim(env, session, request.toRef, 'webpage_interact action=drag', toX, toY, false, lease, signal)
        held.push(droppedAgain.objectId)
        end = droppedAgain.point
        const trace = await dispatchDrag(sender, again.point, end, options)
        return { pointer: dragFact(trace), target: again.target, hit: again.hit }
      }
      end = { x: start.point.x + dx, y: start.point.y + dy }
      const trace = await dispatchDrag(sender, start.point, end, options)
      return { pointer: dragFact(trace), target: start.target, hit: start.hit }
    } finally {
      for (const objectId of held) env.nodes.releaseObject(session, objectId, signal, start.target.cdpSessionId)
    }
  }, 'drag', true)
}

function dragFact(trace: { readonly steps: number; readonly buttonState: 'up' | 'unknown' }): BrowserPointerFact {
  return {
    gesture: 'drag',
    dispatched: true,
    steps: trace.steps,
    buttonState: trace.buttonState,
    ...trace.buttonState === 'unknown'
      ? { stopped: 'the drag path was interrupted and the mouse button state could not be confirmed' }
      : {},
  }
}

async function performAimed(
  env: PointerEnv,
  session: SessionState,
  ref: string,
  actionName: string,
  action: BrowserMutationResult['action'],
  awaitNavigation: boolean,
  signal: AbortSignal | undefined,
  act: (
    aimed: Aimed,
    sender: PointerSender,
    options: { signal?: AbortSignal; timeoutMs: number },
  ) => Promise<BrowserPointerFact | undefined>,
): Promise<BrowserMutationResult> {
  const target = session.refs.resolve(ref)
  env.assertInteractive(target, actionName)
  return withLease(env, session, signal, async (lease, sender, options) => {
    const aimed = await aim(env, session, ref, actionName, 0.5, 0.5, true, lease, signal)
    try {
      const pointer = await act(aimed, sender, options)
      return { pointer, target: aimed.target, hit: aimed.hit }
    } finally {
      env.nodes.releaseObject(session, aimed.objectId, signal, aimed.target.cdpSessionId)
    }
  }, action, awaitNavigation)
}

async function withLease(
  env: PointerEnv,
  session: SessionState,
  signal: AbortSignal | undefined,
  act: (
    lease: PointerLease | undefined,
    sender: PointerSender,
    options: { signal?: AbortSignal; timeoutMs: number },
  ) => Promise<{ pointer?: BrowserPointerFact | undefined; target?: RefTarget | undefined; hit?: HitTestOutcome | undefined }>,
  action: BrowserMutationResult['action'],
  awaitNavigation: boolean,
): Promise<BrowserMutationResult> {
  const beforeUrl = session.url
  const lease = await env.acquireWindowInput(session.targetId, signal)
  let payload: { pointer?: BrowserPointerFact | undefined; target?: RefTarget | undefined; hit?: HitTestOutcome | undefined } | undefined
  try {
    env.assertWritable(session)
    if (lease !== undefined) session.connection.setWindowTicket(lease.ticket)
    const sender: PointerSender = {
      send: (method, params, sendOptions) => {
        if (sendOptions?.cleanup !== true) env.assertInputNotRevoked(lease)
        return session.connection.send(method, params, {
          signal: sendOptions?.signal,
          timeoutMs: sendOptions?.timeoutMs ?? env.commandTimeoutMs,
        })
      },
    }
    const options = { timeoutMs: env.commandTimeoutMs, ...signal !== undefined ? { signal } : {} }
    payload = await act(lease, sender, options)
  } catch (error) {
    env.assertInputNotRevoked(lease)
    throw error
  } finally {
    if (lease !== undefined) {
      session.connection.setWindowTicket(undefined)
      await lease.release()
    }
  }
  const settled = await env.settle(session, action, beforeUrl, awaitNavigation, signal)
  const described = payload?.target !== undefined
    ? env.describeTarget(settled, payload.target, payload.hit)
    : settled
  return payload?.pointer !== undefined ? { ...described, pointer: payload.pointer } : described
}

async function aim(
  env: PointerEnv,
  session: SessionState,
  ref: string,
  actionName: string,
  ratioX: number,
  ratioY: number,
  scroll: boolean,
  lease: PointerLease | undefined,
  signal?: AbortSignal,
): Promise<Aimed> {
  await env.ensureInputDispatchable(session, signal, true, lease?.ticket)
  if (lease !== undefined && scroll) {
    await env.waitForInputFrames(session, signal)
    env.assertWritable(session)
    env.assertInputNotRevoked(lease)
  }
  const target = session.refs.resolve(ref)
  env.assertInteractive(target, actionName)
  const objectId = await env.nodes.resolveObjectId(session, ref, signal)
  try {
    await env.nodes.assertEnabled(session, objectId, ref, signal, target.cdpSessionId)
    const box = await env.nodes.elementViewportBox(session, objectId, signal, scroll, 'visible', target.cdpSessionId)
    const framed = await env.nodes.frameClickPoint(session, target, objectId, signal)
    const localPoint = ratioPoint(box, ratioX, ratioY)
    const point = framed === undefined ? localPoint : ratioPoint(framed, ratioX, ratioY)
    if (framed === undefined && ((box.viewportWidth !== undefined && (point.x < 0 || point.x >= box.viewportWidth))
      || (box.viewportHeight !== undefined && (point.y < 0 || point.y >= box.viewportHeight)))) {
      throw new BrowserError(
        'the target point is still outside the viewport after scrolling; no mouse event was dispatched. '
        + 'Use webpage_snapshot(inspect_ref=...) to verify its position or take a fresh snapshot before retrying.',
        'BROWSER_PROTOCOL_ERROR',
      )
    }
    const hit = await env.nodes.hitTest(session, objectId, localPoint, signal, target.cdpSessionId)
    const effectiveLocalPoint = hit?.hit === 'target' && hit.point ? hit.point : localPoint
    const effectivePoint = hit?.hit === 'target' && hit.point
      ? { x: point.x + (hit.point.x - localPoint.x), y: point.y + (hit.point.y - localPoint.y) }
      : point
    if (framed !== undefined) {
      const ownerHit = await env.nodes.frameOwnerHit(session, target, effectivePoint, signal)
      if (ownerHit === 'other' || ownerHit === 'none') {
        throw new BrowserError(env.occludedMessage({
          hit: 'other',
          node: { role: 'element', name: ownerHit === 'none' ? '' : 'page overlay', hint: '' },
        }), 'BROWSER_TARGET_OCCLUDED')
      }
    }
    if (hit?.hit === 'other') throw new BrowserError(env.occludedMessage(hit), 'BROWSER_TARGET_OCCLUDED')
    env.assertWritable(session)
    env.assertInputNotRevoked(lease)
    await env.ensureInputDispatchable(session, signal, false, lease?.ticket)
    return { target, objectId, point: effectivePoint, localPoint: effectiveLocalPoint, hit }
  } catch (error) {
    env.nodes.releaseObject(session, objectId, signal, target.cdpSessionId)
    throw error
  }
}

async function readProbe(
  env: PointerEnv,
  session: SessionState,
  objectId: string,
  frameSessionId: string | undefined,
  signal?: AbortSignal,
): Promise<{ cx: number; cy: number } | undefined> {
  try {
    const outcome = await session.connection.send<EvaluateResult>(
      'Runtime.callFunctionOn',
      { objectId, functionDeclaration: SECOND_PROBE, returnByValue: true },
      {
        signal,
        timeoutMs: env.commandTimeoutMs,
        ...frameSessionId !== undefined ? { sessionId: frameSessionId } : {},
      },
    )
    const value = outcome.result?.value as { cx?: number; cy?: number } | undefined
    if (typeof value?.cx !== 'number' || typeof value.cy !== 'number') return undefined
    return { cx: value.cx, cy: value.cy }
  } catch {
    return undefined
  }
}

async function readHref(
  env: PointerEnv,
  session: SessionState,
  frameSessionId: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const outcome = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      { expression: 'location.href', returnByValue: true },
      {
        signal,
        timeoutMs: env.commandTimeoutMs,
        ...frameSessionId !== undefined ? { sessionId: frameSessionId } : {},
      },
    )
    const value = outcome.result?.value
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

async function secondClickGate(
  env: PointerEnv,
  session: SessionState,
  ref: string,
  baseline: { cx: number; cy: number } | undefined,
  beforeUrl: string,
  frameSessionId: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted === true) return 'the first click was sent, but the action was cancelled before the second click'
  if (session.url !== beforeUrl) return 'the first click navigated; the second click was not sent'
  const href = await readHref(env, session, frameSessionId, signal)
  if (href !== undefined && href !== beforeUrl) return 'the first click navigated; the second click was not sent'
  try {
    session.refs.resolve(ref)
  } catch {
    return 'the first click invalidated the ref; the second click was not sent'
  }
  let objectId: string | undefined
  try {
    objectId = await env.nodes.resolveObjectId(session, ref, signal)
    const outcome = await session.connection.send<EvaluateResult>(
      'Runtime.callFunctionOn',
      { objectId, functionDeclaration: SECOND_PROBE, returnByValue: true },
      {
        signal,
        timeoutMs: env.commandTimeoutMs,
        ...frameSessionId !== undefined ? { sessionId: frameSessionId } : {},
      },
    )
    const value = outcome.result?.value as { connected?: boolean; cx?: number; cy?: number; hit?: boolean } | undefined
    if (value?.connected !== true) return 'the first click removed the target; the second click was not sent'
    if (baseline !== undefined && typeof value.cx === 'number' && typeof value.cy === 'number'
      && Math.hypot(value.cx - baseline.cx, value.cy - baseline.cy) > SECOND_SHIFT_PX) {
      return 'the first click moved the target; the second click was not sent'
    }
    if (value?.hit === false) return 'the first click covered the target; the second click was not sent'
    return undefined
  } catch {
    return 'the first click changed the page; the second click was not sent'
  } finally {
    if (objectId !== undefined) env.nodes.releaseObject(session, objectId, signal, frameSessionId)
  }
}
