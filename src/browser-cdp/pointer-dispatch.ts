export interface PointerPoint {
  readonly x: number
  readonly y: number
}

export interface PointerSendOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  readonly cleanup?: boolean
}

export interface PointerSender {
  send(method: string, params: Record<string, unknown>, options?: PointerSendOptions): Promise<unknown>
}

export interface PointerTrace {
  readonly pressed: boolean
  readonly released: boolean
  readonly buttonState: 'up' | 'unknown'
  readonly steps: number
}

export interface TouchTrace {
  readonly started: boolean
  readonly ended: boolean
  readonly touchState: 'up' | 'unknown'
  readonly steps: number
  readonly durationMs: number
}

export type TouchDispatchSpec =
  | { readonly action: 'tap'; readonly durationMs?: number }
  | { readonly action: 'long_press'; readonly durationMs: number }
  | { readonly action: 'swipe'; readonly durationMs: number }

const DRAG_STEP_PAUSE_MS = 12

export function pointerPath(from: PointerPoint, to: PointerPoint): PointerPoint[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy)
  const steps = distance < 1 ? 1 : Math.max(8, Math.min(30, Math.ceil(distance / 10)))
  const points: PointerPoint[] = []
  for (let index = 1; index <= steps; index += 1) {
    points.push({
      x: from.x + (dx * index) / steps,
      y: from.y + (dy * index) / steps,
    })
  }
  return points
}

function mouseEvent(
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
  point: PointerPoint,
  button: 'none' | 'left' | 'right',
  buttons: number,
  clickCount: number,
): Record<string, unknown> {
  return {
    type,
    x: point.x,
    y: point.y,
    button,
    buttons,
    clickCount,
    pointerType: 'mouse',
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('pointer action aborted')
}

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  if (signal?.aborted === true) throw abortError(signal)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError(signal as AbortSignal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function dispatchHover(
  sender: PointerSender,
  point: PointerPoint,
  options: PointerSendOptions,
): Promise<PointerTrace> {
  options.signal?.throwIfAborted()
  await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseMoved', point, 'none', 0, 0), options)
  return { pressed: false, released: true, buttonState: 'up', steps: 1 }
}

export async function dispatchClick(
  sender: PointerSender,
  point: PointerPoint,
  spec: {
    readonly button: 'left' | 'right'
    readonly clickCount: 1 | 2
    readonly beforeSecond?: () => Promise<string | undefined>
  },
  options: PointerSendOptions,
): Promise<{ readonly trace: PointerTrace; readonly stopped?: string }> {
  const plain = spec.button === 'left' && spec.clickCount === 1
  const sendClick = async (clickCount: number): Promise<void> => {
    options.signal?.throwIfAborted()
    const press = plain
      ? { type: 'mousePressed', x: point.x, y: point.y, button: 'left' as const, clickCount }
      : mouseEvent('mousePressed', point, spec.button, spec.button === 'right' ? 2 : 1, clickCount)
    const release = plain
      ? { type: 'mouseReleased', x: point.x, y: point.y, button: 'left' as const, clickCount }
      : mouseEvent('mouseReleased', point, spec.button, 0, clickCount)
    await sender.send('Input.dispatchMouseEvent', press, options)
    options.signal?.throwIfAborted()
    await sender.send('Input.dispatchMouseEvent', release, options)
  }
  await sendClick(1)
  if (spec.clickCount === 1) return { trace: { pressed: true, released: true, buttonState: 'up', steps: 1 } }
  const stopped = await spec.beforeSecond?.()
  if (stopped !== undefined) {
    return { trace: { pressed: true, released: true, buttonState: 'up', steps: 1 }, stopped }
  }
  await sendClick(2)
  return { trace: { pressed: true, released: true, buttonState: 'up', steps: 2 } }
}

export async function dispatchDrag(
  sender: PointerSender,
  from: PointerPoint,
  to: PointerPoint,
  options: PointerSendOptions,
): Promise<PointerTrace> {
  const path = pointerPath(from, to)
  let down = false
  let released = false
  let last = from
  const lift = async (): Promise<boolean> => {
    if (!down || released) return true
    try {
      await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseReleased', last, 'left', 0, 1), {
        timeoutMs: Math.min(options.timeoutMs, 2000),
        cleanup: true,
      })
      released = true
      down = false
      return true
    } catch {
      return false
    }
  }
  try {
    options.signal?.throwIfAborted()
    await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseMoved', from, 'none', 0, 0), options)
    options.signal?.throwIfAborted()
    await sender.send('Input.dispatchMouseEvent', mouseEvent('mousePressed', from, 'left', 1, 1), options)
    down = true
    for (let index = 0; index < path.length; index += 1) {
      options.signal?.throwIfAborted()
      const point = path[index]
      if (point === undefined) continue
      last = point
      await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseMoved', point, 'left', 1, 1), options)
      if (index + 1 < path.length) await pause(DRAG_STEP_PAUSE_MS, options.signal)
    }
    const lifted = await lift()
    if (!lifted) return { pressed: true, released: false, buttonState: 'unknown', steps: path.length }
    return { pressed: true, released: true, buttonState: 'up', steps: path.length }
  } catch (error) {
    const lifted = await lift()
    if (!lifted) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`pointer drag failed and the mouse button may still be down: ${message}`)
    }
    throw error
  }
}

export async function dispatchHold(
  sender: PointerSender,
  point: PointerPoint,
  durationMs: number,
  options: PointerSendOptions,
): Promise<PointerTrace> {
  let down = false
  let released = false
  const lift = async (): Promise<boolean> => {
    if (!down || released) return true
    try {
      await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseReleased', point, 'left', 0, 1), {
        timeoutMs: Math.min(options.timeoutMs, 2000),
        cleanup: true,
      })
      released = true
      down = false
      return true
    } catch {
      return false
    }
  }
  try {
    options.signal?.throwIfAborted()
    await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseMoved', point, 'none', 0, 0), options)
    options.signal?.throwIfAborted()
    await sender.send('Input.dispatchMouseEvent', mouseEvent('mousePressed', point, 'left', 1, 1), options)
    down = true
    await pause(durationMs, options.signal)
    const lifted = await lift()
    if (!lifted) return { pressed: true, released: false, buttonState: 'unknown', steps: 1 }
    return { pressed: true, released: true, buttonState: 'up', steps: 1 }
  } catch (error) {
    const lifted = await lift()
    if (!lifted) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`pointer hold failed and the mouse button may still be down: ${message}`)
    }
    throw error
  }
}

function touchPoint(point: PointerPoint): Record<string, unknown> {
  return { x: point.x, y: point.y, id: 1, radiusX: 1, radiusY: 1, force: 1 }
}

async function sendTouch(
  sender: PointerSender,
  type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
  points: readonly PointerPoint[],
  options: PointerSendOptions,
): Promise<void> {
  await sender.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: points.map(touchPoint),
    modifiers: 0,
  }, options)
}

export async function dispatchTouch(
  sender: PointerSender,
  spec: TouchDispatchSpec & { readonly from: PointerPoint; readonly to?: PointerPoint },
  options: PointerSendOptions,
): Promise<TouchTrace> {
  const durationMs = spec.action === 'tap'
    ? (spec.durationMs ?? 40)
    : spec.durationMs
  let started = false
  let ended = false
  let last = spec.from
  const cleanup = async (): Promise<boolean> => {
    if (!started || ended) return true
    try {
      await sendTouch(sender, 'touchCancel', [], {
        timeoutMs: Math.min(options.timeoutMs, 2000),
        cleanup: true,
      })
      ended = true
      return true
    } catch {
      return false
    }
  }
  try {
    options.signal?.throwIfAborted()
    await sendTouch(sender, 'touchStart', [spec.from], options)
    started = true
    if (spec.action === 'swipe') {
      const target = spec.to ?? spec.from
      const path = pointerPath(spec.from, target)
      const stepPause = path.length > 0 ? durationMs / path.length : 0
      for (let index = 0; index < path.length; index += 1) {
        options.signal?.throwIfAborted()
        const point = path[index]
        if (point === undefined) continue
        last = point
        await sendTouch(sender, 'touchMove', [point], options)
        if (index + 1 < path.length && stepPause > 0) await pause(stepPause, options.signal)
      }
    } else {
      await pause(durationMs, options.signal)
    }
    options.signal?.throwIfAborted()
    await sendTouch(sender, 'touchEnd', [], {
      ...options,
      timeoutMs: Math.min(options.timeoutMs, 2000),
      cleanup: true,
    })
    ended = true
    return {
      started: true,
      ended: true,
      touchState: 'up',
      steps: spec.action === 'swipe' ? pointerPath(spec.from, spec.to ?? spec.from).length : 1,
      durationMs,
    }
  } catch (error) {
    const cleaned = await cleanup()
    if (!cleaned) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`touch gesture failed and the touch point may still be down at ${last.x},${last.y}: ${message}`)
    }
    throw error
  }
}
