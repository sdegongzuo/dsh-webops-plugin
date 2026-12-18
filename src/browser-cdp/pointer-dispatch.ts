/**
 * 指针事件序列：悬停、单击、双击、右键、拖拽共用。
 *
 * 只负责「已经算好的视口坐标」上的 `Input.dispatchMouseEvent`。
 * 不解析 ref、不滚动、不申请输入权。默认左键单击保持原先的两个事件，
 * 不额外插入移动，避免改变现有点击行为。
 */

export interface PointerPoint {
  readonly x: number
  readonly y: number
}

export interface PointerSendOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  /** 失败后的抬起。调用方不再做撤销检查，避免按钮留下按下状态。 */
  readonly cleanup?: boolean
}

export interface PointerSender {
  send(method: string, params: Record<string, unknown>, options?: PointerSendOptions): Promise<unknown>
}

export interface PointerTrace {
  readonly pressed: boolean
  readonly released: boolean
  /** 按下之后未能确认抬起。 */
  readonly buttonState: 'up' | 'unknown'
  readonly steps: number
}

const DRAG_STEP_PAUSE_MS = 12

/** 把位移拆成多步，保证页面能收到拖动过程，而不是从起点瞬移到终点。 */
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

/** 只移动，不按下。 */
export async function dispatchHover(
  sender: PointerSender,
  point: PointerPoint,
  options: PointerSendOptions,
): Promise<PointerTrace> {
  options.signal?.throwIfAborted()
  await sender.send('Input.dispatchMouseEvent', mouseEvent('mouseMoved', point, 'none', 0, 0), options)
  return { pressed: false, released: true, buttonState: 'up', steps: 1 }
}

/**
 * 单击或双击。`clickCount === 1` 且左键时不带 buttons/pointerType，与原点击参数一致。
 * 双击在同一调用里完成两次按下/抬起；`beforeSecond` 返回字符串则不再发第二击。
 */
/**
 * 单击或双击。`clickCount === 1` 且左键时不带 buttons/pointerType，与原点击参数一致。
 * 双击在同一调用里完成两次按下/抬起；`beforeSecond` 返回字符串则不再发第二击。
 * 按下后若输入权被撤销，不补发抬起：那次抬起会把单击完成。
 */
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

/**
 * 按下、沿路径移动、抬起。任一步失败或取消时，在同一 sender 上补一次抬起。
 * 抬起不使用已经中止的 signal，避免清理本身被取消掉。
 */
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
