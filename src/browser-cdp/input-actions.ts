import { planComposition, type ComposeOptions } from '../browser/compose.ts'
import {
  BrowserError,
  type BrowserKeyModifier,
  type BrowserMutationResult,
} from '../browser/types.ts'
import { extractEvaluateException } from './execute.ts'
import { dispatchKeyPress } from './keyboard-actions.ts'
import type { PageNavigation } from './page-navigation.ts'
import type { PageNodes } from './page-nodes.ts'
import { COMPOSE_PREP_FUNCTION, FILL_FUNCTION } from './page-scripts.ts'
import { delay } from './polling.ts'
import { type CdpTransport, type CdpWindowTicket } from './protocol.ts'
import { WHEEL_ACK_TIMEOUT_MS } from './provider-config.ts'
import { describeKey, rejectFill } from './provider-helpers.ts'
import { type EvaluateResult, type SessionState, type WindowInputLease } from './provider-session.ts'
import type { RefTarget } from './refs.ts'

export interface InputActionEnv {
  readonly commandTimeoutMs: number
  readonly transport: CdpTransport
  readonly nodes: PageNodes
  readonly navigation: PageNavigation
  readonly executionBatch?: symbol | undefined
  acquireWindowInput(targetId: string, signal?: AbortSignal): Promise<WindowInputLease | undefined>
  assertWritable(session: SessionState, allowHuman?: boolean, requireReady?: boolean, executionBatch?: symbol): void
  assertInputNotRevoked(lease: WindowInputLease | undefined): void
  assertInteractive(target: RefTarget, action: string): void
}

async function readVisibilityState(env: InputActionEnv, session: SessionState, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      { expression: 'document.visibilityState', returnByValue: true },
      { signal, timeoutMs: env.commandTimeoutMs },
    )
    return typeof evaluated.result?.value === 'string' ? evaluated.result.value : undefined
  } catch {
    return undefined
  }
}

const INPUT_FRAME_WAIT_TIMEOUT_MS = 5_000
const INPUT_FRAME_FALLBACK_MS = 250

export async function waitForInputFrames(env: InputActionEnv, session: SessionState, signal?: AbortSignal): Promise<void> {
  // Windows Electron 窗口在 visible 但失焦/被遮挡时，即使 backgroundThrottling=false 也可能暂停 rAF；
  // 若无兜底定时器，Runtime.evaluate 会挂满 30s 并把 inFlight 留在 WindowInputQueue 中导致队列永久 BLOCKED。
  const expression = `new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => finish(!document.hidden), ${String(INPUT_FRAME_FALLBACK_MS)});
    requestAnimationFrame(() => requestAnimationFrame(() => finish(!document.hidden)));
  })`
  let evaluated: EvaluateResult
  try {
    evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      { signal, timeoutMs: Math.min(env.commandTimeoutMs, INPUT_FRAME_WAIT_TIMEOUT_MS) },
    )
  } catch (error: unknown) {
    if (error instanceof BrowserError && error.code === 'BROWSER_CDP_COMMAND_TIMEOUT') {
      throw new BrowserError(error.message, error.code, { actionSent: 'false', retry: 'reobserve' })
    }
    throw error
  }
  if (extractEvaluateException(evaluated) !== undefined || evaluated.result?.value !== true) {
    throw new BrowserError(
      'the visible page did not confirm input frame readiness; no mouse event was dispatched',
      'BROWSER_PROTOCOL_ERROR',
    )
  }
}

export async function ensureInputDispatchable(
  env: InputActionEnv,
  session: SessionState,
  signal?: AbortSignal,
  allowActivation = true,
  ticket?: CdpWindowTicket,
): Promise<void> {
  // Electron 后台 WebContents 也能报告 visible。持票时先核对宿主前台，测量后禁止再切页。
  if (allowActivation && ticket !== undefined) await ensureForeground(env, session, signal, ticket)
  const state = await readVisibilityState(env, session, signal)
  if (state === undefined || state === 'visible') return
  if (!allowActivation) {
    throw new BrowserError(
      `session_id=${session.targetId} became visibilityState=${state} after the click position was measured. `
        + 'No mouse event was dispatched; activate the tab and retry once so scrolling and hit testing '
        + 'start from the current visible layout.',
      'BROWSER_TAB_NOT_VISIBLE',
    )
  }
  const activate = env.transport.activateTarget
  if (activate === undefined) {
    throw new BrowserError(
      `session_id=${session.targetId} is not visible (visibilityState=${state}); real input only lands on a `
        + `visible tab — run webpage_tabs(action=activate, session_id=${session.targetId}) first, then retry`,
      'BROWSER_TAB_NOT_VISIBLE',
    )
  }
  await activate.call(env.transport, session.targetId, signal, ticket)
  let last = state
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const probe = await readVisibilityState(env, session, signal)
    if (probe === 'visible') return
    if (probe !== undefined) last = probe
    await delay(40, signal)
  }
  throw new BrowserError(
    `session_id=${session.targetId} stayed visibilityState=${last} after activation — the controlled "dsh网页窗口" window is `
      + 'probably minimized or not shown. No input event was dispatched; ask the user to restore "dsh网页窗口" '
      + '(or click "打开网页窗口"), do not use desktop CUA to search other browsers (Chrome/Brave/Edge), then retry.',
    'BROWSER_TAB_NOT_VISIBLE',
  )
}

async function ensureForeground(env: InputActionEnv, session: SessionState, signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void> {
  const activeTargetId = env.transport.activeTargetId
  if (activeTargetId === undefined) return
  const activeId = await activeTargetId.call(env.transport).catch(() => undefined)
  if (activeId === undefined || activeId === session.targetId) return
  const activate = env.transport.activateTarget
  if (activate === undefined) {
    throw new BrowserError(
      `session_id=${session.targetId} is in the background; `
        + 'run webpage_tabs(action=activate, session_id=...) first, then scroll again',
      'BROWSER_NOT_IMPLEMENTED',
    )
  }
  await activate.call(env.transport, session.targetId, signal, ticket)
}

async function readScrollPosition(
  env: InputActionEnv,
  session: SessionState,
  signal?: AbortSignal,
): Promise<{ top: number; height: number } | undefined> {
  try {
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      {
        expression: '({ top: document.scrollingElement ? document.scrollingElement.scrollTop : window.scrollY,'
          + ' height: document.scrollingElement ? document.scrollingElement.scrollHeight : document.documentElement.scrollHeight })',
        returnByValue: true,
      },
      { signal, timeoutMs: env.commandTimeoutMs },
    )
    const value = evaluated.result?.value
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as { top?: unknown; height?: unknown }
    if (typeof record.top !== 'number' || typeof record.height !== 'number') return undefined
    if (!Number.isFinite(record.top) || !Number.isFinite(record.height)) return undefined
    return { top: Math.round(record.top), height: Math.round(record.height) }
  } catch (error) {
    if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
    if (signal?.aborted === true) throw error
    return undefined
  }
}

async function dispatchWheel(
  session: SessionState,
  point: { x: number; y: number },
  deltaX: number,
  deltaY: number,
  signal?: AbortSignal,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(resolve, WHEEL_ACK_TIMEOUT_MS, 'timeout')
  })
  const sent = session.connection.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: point.x,
    y: point.y,
    deltaX,
    deltaY,
  }, { signal }).then((): 'acked' => 'acked').catch((error: unknown) => ({ failed: error }))
  try {
    const outcome = await Promise.race([sent, timeout])
    if (outcome === 'acked') return true
    if (outcome === 'timeout') return false
    throw outcome.failed
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function performFill(
  env: InputActionEnv,
  session: SessionState,
  ref: string,
  value: string,
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const beforeUrl = session.url
  env.assertInteractive(session.refs.resolve(ref), 'webpage_interact action=fill')
  let objectId: string | undefined
  let inputKind: 'value' | 'select' | 'contenteditable' | undefined
  let targetWarning: string | undefined
  try {
    const lease = await env.acquireWindowInput(session.targetId, signal)
    try {
      env.assertWritable(session, false, true, env.executionBatch)
      if (lease !== undefined) session.connection.setWindowTicket(lease.ticket)
      await ensureInputDispatchable(env, session, signal, true, lease?.ticket)
      const frameTarget = session.refs.resolve(ref)
      objectId = await env.nodes.resolveObjectId(session, ref, signal)
      const outcome = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: FILL_FUNCTION, arguments: [{ value }, { value: true }], returnByValue: true },
        {
          signal,
          timeoutMs: env.commandTimeoutMs,
          ...frameTarget.cdpSessionId !== undefined ? { sessionId: frameTarget.cdpSessionId } : {},
        },
      )
      const rawFilled = outcome.result?.value
      const filled = typeof rawFilled === 'object' && rawFilled !== null
        ? (rawFilled as { status?: unknown }).status
        : rawFilled
      targetWarning = typeof rawFilled === 'object' && rawFilled !== null
        && typeof (rawFilled as { targetWarning?: unknown }).targetWarning === 'string'
        ? (rawFilled as { targetWarning: string }).targetWarning
        : undefined
      if (filled === 'select-miss') {
        throw new BrowserError(
          'webpage_interact action=fill did not change the dropdown: no option value or label matched the requested text. '
          + 'Existing options were left intact and nothing was written. Choose a value or label from the latest snapshot.',
          'BROWSER_OPTION_NOT_FOUND',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve' },
        )
      }
      if (filled !== 'value' && filled !== 'select' && filled !== 'editable') {
        throw rejectFill(filled)
      }
      inputKind = filled === 'editable' ? 'contenteditable' : filled
      await env.transport.projectTyping?.(session.targetId, objectId).catch(() => undefined)
      env.assertWritable(session, false, true, env.executionBatch)
      env.assertInputNotRevoked(lease)
      if (filled === 'editable') {
        await session.connection.send(
          'Input.insertText',
          { text: value },
          {
            signal,
            timeoutMs: env.commandTimeoutMs,
            ...frameTarget.cdpSessionId !== undefined ? { sessionId: frameTarget.cdpSessionId } : {},
          },
        )
      }
    } finally {
      if (lease !== undefined) {
        session.connection.setWindowTicket(undefined)
        await lease.release()
      }
    }
  } finally {
    if (objectId !== undefined) env.nodes.releaseObject(session, objectId, signal)
  }
  const settled = await env.navigation.settleMutation(session, 'fill', beforeUrl, false, signal)
  return {
    ...settled,
    ...inputKind !== undefined ? { inputKind } : {},
    ...targetWarning !== undefined ? { targetWarning } : {},
  }
}

export async function performCompose(
  env: InputActionEnv,
  session: SessionState,
  ref: string,
  value: string,
  options: ComposeOptions,
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const beforeUrl = session.url
  env.assertInteractive(session.refs.resolve(ref), 'webpage_interact action=compose')
  if (value.length === 0) {
    throw new BrowserError(
      'webpage_interact action=compose needs a non-empty value; nothing was focused or typed.',
      'BROWSER_PROTOCOL_ERROR',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  const plan = planComposition(value, options)
  if (!plan.ok) {
    const detail = plan.error === 'invalid-steps'
      ? 'steps must contain 1 to 32 non-empty strings'
      : 'steps plus the final value must contain at most 32 candidates'
    throw new BrowserError(
      `webpage_interact action=compose ${detail}; nothing was focused or typed.`,
      'BROWSER_PROTOCOL_ERROR',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  const cancel = plan.outcome === 'cancelled'
  const candidates = plan.candidates
  let updates = 0
  let objectId: string | undefined
  try {
    const lease = await env.acquireWindowInput(session.targetId, signal)
    try {
      env.assertWritable(session, false, true, env.executionBatch)
      if (lease !== undefined) session.connection.setWindowTicket(lease.ticket)
      await ensureInputDispatchable(env, session, signal, true, lease?.ticket)
      const frameTarget = session.refs.resolve(ref)
      objectId = await env.nodes.resolveObjectId(session, ref, signal)
      const frameOptions = {
        signal,
        timeoutMs: env.commandTimeoutMs,
        ...frameTarget.cdpSessionId !== undefined ? { sessionId: frameTarget.cdpSessionId } : {},
      }
      const preparedOutcome = await session.connection.send<EvaluateResult>(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: COMPOSE_PREP_FUNCTION,
          arguments: [{ value }, { value: cancel ? 'cancel' : 'commit' }],
          returnByValue: true,
        },
        frameOptions,
      )
      const prepared = preparedOutcome.result?.value
      if (prepared !== 'value' && prepared !== 'editable') {
        const reason = prepared === 'disabled'
          ? 'the control is disabled'
          : prepared === 'readonly'
            ? 'the control is read-only'
            : prepared === 'maxlength'
              ? 'the text is longer than the control maxlength (UTF-16 code units)'
              : prepared === 'cancel-unsupported'
                ? 'the control does not support caret placement for cancel'
                : 'the target does not accept text'
        throw new BrowserError(
          `webpage_interact action=compose was not dispatched: ${reason}. The current value was left unchanged, and no composition or input event was sent.`,
          'BROWSER_FILL_REJECTED',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      await env.transport.projectTyping?.(session.targetId, objectId).catch(() => undefined)
      let composing = false
      try {
        for (const candidate of candidates) {
          env.assertWritable(session, false, true, env.executionBatch)
          env.assertInputNotRevoked(lease)
          composing = true
          await session.connection.send(
            'Input.imeSetComposition',
            { text: candidate, selectionStart: candidate.length, selectionEnd: candidate.length },
            frameOptions,
          )
          updates += 1
        }
        env.assertWritable(session, false, true, env.executionBatch)
        env.assertInputNotRevoked(lease)
        if (cancel) {
          await session.connection.send(
            'Input.imeSetComposition',
            { text: '', selectionStart: 0, selectionEnd: 0 },
            frameOptions,
          )
        } else {
          await session.connection.send('Input.insertText', { text: value }, frameOptions)
        }
        composing = false
      } catch (error) {
        if (composing) {
          try {
            await session.connection.send(
              'Input.imeSetComposition',
              { text: '', selectionStart: 0, selectionEnd: 0 },
              frameOptions,
            )
          } catch {}
        }
        throw error
      }
    } finally {
      if (lease !== undefined) {
        session.connection.setWindowTicket(undefined)
        await lease.release()
      }
    }
  } finally {
    if (objectId !== undefined) env.nodes.releaseObject(session, objectId, signal)
  }
  const settled = await env.navigation.settleMutation(session, 'compose', beforeUrl, false, signal)
  return {
    ...settled,
    inputKind: 'compose',
    composition: { candidateSteps: updates, outcome: plan.outcome },
  }
}

export async function performPress(
  env: InputActionEnv,
  session: SessionState,
  ref: string,
  key: string,
  modifiers?: readonly BrowserKeyModifier[],
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const beforeUrl = session.url
  describeKey(key)
  env.assertInteractive(session.refs.resolve(ref), 'webpage_interact action=press')
  let objectId: string | undefined
  try {
    const lease = await env.acquireWindowInput(session.targetId, signal)
    try {
      env.assertWritable(session, false, true, env.executionBatch)
      if (lease !== undefined) session.connection.setWindowTicket(lease.ticket)
      await ensureInputDispatchable(env, session, signal, true, lease?.ticket)
      const frameTarget = session.refs.resolve(ref)
      objectId = await env.nodes.resolveObjectId(session, ref, signal)
      const options = { signal, timeoutMs: env.commandTimeoutMs }
      const focusOptions = {
        ...options,
        ...frameTarget.cdpSessionId !== undefined ? { sessionId: frameTarget.cdpSessionId } : {},
      }
      await session.connection.send(
        'Runtime.callFunctionOn',
        { objectId, functionDeclaration: 'function () { this.focus(); }', returnByValue: true },
        focusOptions,
      )
      await env.transport.projectTyping?.(session.targetId, objectId).catch(() => undefined)
      env.assertWritable(session, false, true, env.executionBatch)
      await dispatchKeyPress(
        session.connection,
        key,
        modifiers,
        options,
        () => { env.assertInputNotRevoked(lease) },
      )
    } catch (error) {
      env.assertInputNotRevoked(lease)
      throw error
    } finally {
      if (lease !== undefined) {
        session.connection.setWindowTicket(undefined)
        await lease.release()
      }
    }
  } finally {
    if (objectId !== undefined) env.nodes.releaseObject(session, objectId, signal)
  }
  return env.navigation.settleMutation(session, 'press', beforeUrl, true, signal)
}

export async function performScroll(
  env: InputActionEnv,
  session: SessionState,
  ref: string | undefined,
  deltaX: number | undefined,
  deltaY: number | undefined,
  signal?: AbortSignal,
): Promise<BrowserMutationResult> {
  const dx = typeof deltaX === 'number' && Number.isFinite(deltaX) ? deltaX : 0
  const dy = typeof deltaY === 'number' && Number.isFinite(deltaY) ? deltaY : 0
  if (dx === 0 && dy === 0) {
    throw new BrowserError('webpage_interact action=scroll needs a non-zero deltaX or deltaY', 'BROWSER_PROTOCOL_ERROR')
  }
  const lease = await env.acquireWindowInput(session.targetId, signal)
  try {
    if (lease !== undefined) session.connection.setWindowTicket(lease.ticket)
    await ensureForeground(env, session, signal, lease?.ticket)
    const beforeUrl = session.url
    const point = ref === undefined
      ? await env.nodes.viewportCenter(session, signal)
      : await (async (): Promise<{ x: number; y: number }> => {
        const scrollTarget = session.refs.resolve(ref)
        const objectId = await env.nodes.resolveObjectId(session, ref, signal)
        try {
          const framed = await env.nodes.frameClickPoint(session, scrollTarget, objectId, signal)
          if (framed !== undefined) return { x: framed.x + framed.width / 2, y: framed.y + framed.height / 2 }
          const box = await env.nodes.elementViewportBox(session, objectId, signal, true, 'visible', scrollTarget.cdpSessionId)
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        } finally {
          env.nodes.releaseObject(session, objectId, signal)
        }
      })()
    const before = await readScrollPosition(env, session, signal)
    const acked = await dispatchWheel(session, point, dx, dy, signal)
    const result = await env.navigation.settleMutation(session, 'scroll', beforeUrl, false, signal)
    const after = await readScrollPosition(env, session, signal)
    return {
      ...(acked ? result : { ...result, unconfirmed: true }),
      ...after !== undefined ? { scrollTop: after.top, scrollHeight: after.height } : {},
      ...before !== undefined && after !== undefined ? { scrollMoved: before.top !== after.top } : {},
    }
  } finally {
    if (lease !== undefined) {
      session.connection.setWindowTicket(undefined)
      await lease.release()
    }
  }
}
