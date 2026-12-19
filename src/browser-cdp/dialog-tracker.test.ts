import { describe, expect, it } from 'vitest'
import { DialogTracker } from './dialog-tracker.ts'
import { handlePageDialog } from './page-dialog.ts'
import { BrowserError } from '../browser/types.ts'

function fakeConnection() {
  const listeners = new Map<string, (params: unknown) => void>()
  return {
    listeners,
    on(method: string, listener: (params: unknown) => void) {
      listeners.set(method, listener)
      return () => listeners.delete(method)
    },
    emit(method: string, params: unknown) {
      listeners.get(method)?.(params)
    },
    async send(method: string, params?: unknown) {
      sent.push({ method, params })
      return {}
    },
  }
}

const sent: { method: string; params?: unknown }[] = []

describe('dialog tracker', () => {
  it('打开时中止正在等待的页面调用，不把等待说成未派发', async () => {
    sent.length = 0
    const connection = fakeConnection()
    const tracker = new DialogTracker(connection)
    let rejected: unknown
    const options = tracker.guard('Runtime.evaluate', {})
    const waiting = new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(options.signal?.reason))
    }).catch(error => { rejected = error })
    connection.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'leave?', url: 'http://lab' })
    await waiting
    expect(rejected).toBeInstanceOf(BrowserError)
    expect(rejected).toMatchObject({ code: 'BROWSER_JAVASCRIPT_DIALOG', actionSent: 'unknown', retry: 'reobserve' })
    expect((rejected as BrowserError).dispatchState).toBeUndefined()
    expect(tracker.current).toMatchObject({ generation: 1, type: 'confirm', message: 'leave?' })
  })

  it('已经开着时不再发送依赖页面 JS 的命令', () => {
    const connection = fakeConnection()
    const tracker = new DialogTracker(connection)
    connection.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
    expect(() => tracker.guard('Runtime.evaluate')).toThrow(BrowserError)
    try {
      tracker.guard('Runtime.evaluate')
    } catch (error) {
      expect(error).toMatchObject({ code: 'BROWSER_JAVASCRIPT_DIALOG', actionSent: 'false', dispatchState: 'not_dispatched' })
    }
    expect(tracker.guard('Page.handleJavaScriptDialog').signal).toBeUndefined()
  })

  it('连续两个框要等两次关闭才清空', () => {
    const connection = fakeConnection()
    const tracker = new DialogTracker(connection)
    connection.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'one' })
    connection.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'two' })
    connection.emit('Page.javascriptDialogClosed', {})
    expect(tracker.current?.message).toBe('two')
    connection.emit('Page.javascriptDialogClosed', {})
    expect(tracker.current).toBeUndefined()
  })

  it('代次不符、beforeunload 离开和接管前都不发关闭命令', async () => {
    sent.length = 0
    const connection = fakeConnection()
    const tracker = new DialogTracker(connection)
    const session = { dialog: tracker, connection, targetId: 't1', holder: 'agent' } as never
    connection.emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: 'unsaved' })
    await expect(handlePageDialog(session, { sessionId: 't1', action: 'accept', generation: 1 }))
      .rejects.toMatchObject({ code: 'BROWSER_JAVASCRIPT_DIALOG', retry: 'never', dispatchState: 'not_dispatched' })
    await expect(handlePageDialog(session, { sessionId: 't1', action: 'dismiss', generation: 9 }))
      .rejects.toMatchObject({ retry: 'reobserve', dispatchState: 'not_dispatched' })
    expect(sent).toEqual([])
    const closed = handlePageDialog(session, { sessionId: 't1', action: 'dismiss', generation: 1 })
    connection.emit('Page.javascriptDialogClosed', {})
    await expect(closed).resolves.toMatchObject({ action: 'dismiss', nextOpen: false })
    expect(sent).toEqual([{ method: 'Page.handleJavaScriptDialog', params: { accept: false } }])
  })

  it('点击或快照期间弹出同步弹框立即中止等待，已开弹框时直接拒绝后续快照与输入', async () => {
    const connection = fakeConnection()
    const tracker = new DialogTracker(connection)
    let rejected: unknown
    const mouseOpts = tracker.guard('Input.dispatchMouseEvent', {})
    const waiting = new Promise((_resolve, reject) => {
      mouseOpts.signal?.addEventListener('abort', () => reject(mouseOpts.signal?.reason))
    }).catch(error => { rejected = error })
    connection.emit('Page.javascriptDialogOpening', { type: 'confirm', message: '确认删除？' })
    await waiting
    expect(rejected).toBeInstanceOf(BrowserError)
    expect(rejected).toMatchObject({ code: 'BROWSER_JAVASCRIPT_DIALOG', actionSent: 'unknown' })
    expect(() => tracker.guard('Accessibility.getFullAXTree')).toThrow(BrowserError)
    expect(() => tracker.guard('Input.dispatchKeyEvent')).toThrow(BrowserError)
  })
})
