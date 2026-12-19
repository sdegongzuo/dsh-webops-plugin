/**
 * 一个标签上的 JS 弹框。事件在 Page.enable 之前订阅。
 * 弹框打开时中止还在等页面 JS 的命令，不取消已经派发出去的页面动作。
 */

import { BrowserError } from '../browser/types.ts'
import type { CdpConnection } from './protocol.ts'

const MESSAGE_LIMIT = 240
const BLOCKED_METHODS = new Set([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.awaitPromise',
  'Page.navigate',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Accessibility.getFullAXTree',
  'DOMSnapshot.captureSnapshot',
])

export type DialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'unknown'

export interface DialogFact {
  readonly generation: number
  readonly type: DialogType
  readonly message: string
  readonly url: string
}

interface SendOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class DialogTracker {
  current: DialogFact | undefined
  private generation = 0
  private opens = 0
  private closes = 0
  private readonly inflight = new Set<AbortController>()

  constructor(connection: { on(method: string, listener: (params: unknown) => void): () => void }) {
    connection.on('Page.javascriptDialogOpening', params => this.noteOpening(params))
    connection.on('Page.javascriptDialogClosed', () => this.noteClosed())
  }

  guard(method: string, options?: SendOptions): SendOptions {
    if (!BLOCKED_METHODS.has(method)) return options ?? {}
    if (this.current !== undefined) throw dialogAlreadyOpen(this.current)
    const controller = new AbortController()
    this.inflight.add(controller)
    const parent = options?.signal
    const onParent = (): void => controller.abort(parent?.reason)
    if (parent !== undefined) {
      if (parent.aborted) controller.abort(parent.reason)
      else parent.addEventListener('abort', onParent, { once: true })
    }
    controller.signal.addEventListener('abort', () => {
      this.inflight.delete(controller)
      parent?.removeEventListener('abort', onParent)
    }, { once: true })
    return { ...options, signal: controller.signal }
  }

  private noteOpening(params: unknown): void {
    this.opens += 1
    this.generation += 1
    const record = params !== null && typeof params === 'object' ? params as Record<string, unknown> : {}
    this.current = {
      generation: this.generation,
      type: dialogType(record['type']),
      message: clip(typeof record['message'] === 'string' ? record['message'] : '', MESSAGE_LIMIT),
      url: typeof record['url'] === 'string' ? record['url'].slice(0, 500) : '',
    }
    const error = dialogInterrupted(this.current)
    for (const controller of [...this.inflight]) controller.abort(error)
  }

  private noteClosed(): void {
    this.closes += 1
    if (this.closes >= this.opens) this.current = undefined
  }
}

export function attachDialogTracker(connection: CdpConnection): DialogTracker {
  const tracker = new DialogTracker(connection)
  const raw = connection.send.bind(connection)
  connection.send = ((method: string, params?: Record<string, unknown>, options?: SendOptions) => {
    return raw(method, params, tracker.guard(method, options))
  }) as CdpConnection['send']
  return tracker
}

export function dialogAlreadyOpen(fact: DialogFact): BrowserError {
  return new BrowserError(
    `javascript dialog generation ${fact.generation} (${fact.type}) is already open; this command was not sent. Use webpage_dialog on that generation.`,
    'BROWSER_JAVASCRIPT_DIALOG',
    { actionSent: 'false', retry: 'never', dispatchState: 'not_dispatched' },
  )
}

export function dialogInterrupted(fact: DialogFact): BrowserError {
  return new BrowserError(
    `javascript dialog generation ${fact.generation} (${fact.type}) opened while a page call was waiting. Waiting stopped. The page action was not cancelled. Use webpage_dialog on that generation before another write.`,
    'BROWSER_JAVASCRIPT_DIALOG',
    { actionSent: 'unknown', retry: 'reobserve' },
  )
}

export function dialogType(value: unknown): DialogType {
  if (value === 'alert' || value === 'confirm' || value === 'prompt' || value === 'beforeunload') return value
  return 'unknown'
}

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit)
}
