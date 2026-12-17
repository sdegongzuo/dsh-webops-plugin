/**
 * 关闭或读取当前代次的 JS 弹框。只发 Page.handleJavaScriptDialog，不用 evaluate。
 */

import { BrowserError, type BrowserDialogRequest, type BrowserDialogResult } from '../browser/types.ts'
import type { SessionState } from './provider-session.ts'
import { delay } from './polling.ts'

const SETTLE_MS = 1_000

export async function handlePageDialog(
  session: SessionState,
  request: BrowserDialogRequest,
  signal?: AbortSignal,
): Promise<BrowserDialogResult> {
  const current = session.dialog.current
  if (request.action === 'status') return project(request.action, current, current)
  if (request.generation === undefined) {
    throw new BrowserError(
      'webpage_dialog accept/dismiss 需要 generation。先用 action=status 读取当前代次。未派发关闭命令。',
      'BROWSER_INVALID_PARAMS',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  if (current === undefined || current.generation !== request.generation) {
    throw new BrowserError(
      `javascript dialog generation ${request.generation} is not the current dialog. Read webpage_dialog(action=status) again. No dialog command was sent.`,
      'BROWSER_JAVASCRIPT_DIALOG',
      { actionSent: 'false', retry: 'reobserve', dispatchState: 'not_dispatched' },
    )
  }
  if (current.type === 'beforeunload' && request.action === 'accept') {
    throw new BrowserError(
      'beforeunload asks whether to leave a page. Leaving stays a human decision. No dialog command was sent.',
      'BROWSER_JAVASCRIPT_DIALOG',
      { actionSent: 'false', retry: 'never', dispatchState: 'not_dispatched' },
    )
  }
  if (request.promptText !== undefined && current.type !== 'prompt') {
    throw new BrowserError(
      'prompt_text is only accepted for a prompt dialog. No dialog command was sent.',
      'BROWSER_INVALID_PARAMS',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
  await session.connection.send('Page.handleJavaScriptDialog', {
    accept: request.action === 'accept',
    ...request.promptText !== undefined ? { promptText: request.promptText.slice(0, 2_000) } : {},
  }, { signal, timeoutMs: 5_000 })
  const next = await waitNext(session, current.generation, signal)
  return project(request.action, current, next)
}

function project(
  action: BrowserDialogRequest['action'],
  handled: SessionState['dialog']['current'],
  next: SessionState['dialog']['current'],
): BrowserDialogResult {
  return {
    action,
    open: handled !== undefined,
    ...handled === undefined ? {} : { generation: handled.generation, type: handled.type, message: handled.message },
    nextOpen: next !== undefined,
    ...next === undefined ? {} : { nextGeneration: next.generation, nextType: next.type },
  }
}

async function waitNext(session: SessionState, previous: number, signal?: AbortSignal): Promise<SessionState['dialog']['current']> {
  const deadline = Date.now() + SETTLE_MS
  while (Date.now() < deadline) {
    if (session.dialog.current?.generation !== previous) return session.dialog.current
    await delay(20, signal)
  }
  return session.dialog.current
}
