import { describe, expect, it, vi } from 'vitest'
import { BrowserError, recoveryAdviceOf } from '../browser/types.ts'
import { PageExecution } from './page-execution.ts'
import { RefRegistry } from './refs.ts'
import { SessionDirtyTracker } from './dirty.ts'
import type { SessionState } from './provider-session.ts'

function createSession(send: (method: string, params: Record<string, unknown>, options?: { sessionId?: string }) => Promise<unknown>): SessionState {
  const refs = new RefRegistry()
  refs.publish([{ backendNodeId: 1, role: 'button', name: 'main', anchor: false }], false, 'main-loader', 'http://127.0.0.1:9798/orders')
  const connection = { send, on: () => () => undefined } as never
  return {
    targetId: 't1',
    url: 'http://127.0.0.1:9798/orders',
    title: 'Orders',
    holder: 'agent',
    controlGeneration: 1,
    needsReobserve: false,
    takeover: false,
    highlightPainted: false,
    refs,
    dirty: new SessionDirtyTracker(connection, 'http://127.0.0.1:9798/orders'),
    connection,
    consoleCollector: {} as never,
    networkCollector: {} as never,
    dialog: {} as never,
  }
}

function createRunner(releaseObject = vi.fn()): PageExecution {
  return new PageExecution(
    { commandTimeoutMs: 5_000 },
    { resolveExecuteElement: vi.fn(), resolveObjectId: vi.fn(), releaseObject },
    { detectNavigation: vi.fn(async () => false), settleDocument: vi.fn(async () => undefined) },
    () => undefined,
  )
}

describe('PageExecution read-only iframe frame_id', () => {
  it('纯只读同进程 iframe（无 ref）经 contentDocument 主世界执行并返回信封', async () => {
    const calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = []
    const session = createSession(async (method, params, options) => {
      calls.push({ method, params, ...(options?.sessionId ? { sessionId: options.sessionId } : {}) })
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main', loaderId: 'main-loader', url: 'http://127.0.0.1:9798/orders' },
            childFrames: [{
              frame: { id: 'audit-f1', loaderId: 'audit-l1', url: 'http://127.0.0.1:9798/audit-frame/ORD-104' },
            }],
          },
        }
      }
      if (method === 'DOM.describeNode') return { node: { contentDocument: { backendNodeId: 77 } } }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'doc-obj-1' } }
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params['functionDeclaration'] ?? '')
        if (fn.includes('ref_nodes')) return { result: { value: { ok: true, value: 'AUD-7741-K9' } } }
        return { result: { objectId: 'env-obj-1' } }
      }
      return {}
    })
    session.knownFrames = new Map([[
      'audit-f1',
      {
        frameId: 'audit-f1',
        frameLoaderId: 'audit-l1',
        frameUrl: 'http://127.0.0.1:9798/audit-frame/ORD-104',
        ownerBackendNodeId: 55,
        rootOwnerBackendNodeId: 55,
      },
    ]])
    const releaseObject = vi.fn()
    const runner = createRunner(releaseObject)
    const result = await runner.execute(session, {
      sessionId: 't1',
      method: 'Runtime.evaluate',
      webpageEnvelope: true,
      webpageFrameId: 'audit-f1',
      params: { expression: 'document.body.textContent' },
    })
    expect(result.value).toEqual({ ok: true, value: 'AUD-7741-K9' })
    expect(calls.some(c => c.method === 'DOM.describeNode' && c.params['backendNodeId'] === 55)).toBe(true)
    expect(calls.some(c => c.method === 'DOM.resolveNode' && c.params['backendNodeId'] === 77)).toBe(true)
    expect(releaseObject).toHaveBeenCalledWith(session, 'doc-obj-1', undefined, undefined)
  })

  it('纯只读 OOPIF iframe 经子会话 DOM.getDocument 执行', async () => {
    const calls: { method: string; sessionId?: string }[] = []
    const session = createSession(async (method, params, options) => {
      calls.push({ method, ...(options?.sessionId ? { sessionId: options.sessionId } : {}) })
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'oopif-f1', loaderId: 'oopif-l1', url: 'http://localhost:9798/audit' },
          },
        }
      }
      if (method === 'DOM.getDocument') return { root: { backendNodeId: 88 } }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'oopif-doc-1' } }
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params['functionDeclaration'] ?? '')
        if (fn.includes('ref_nodes')) return { result: { value: { ok: true, value: 'OOPIF-OK' } } }
        return { result: { objectId: 'env-obj-2' } }
      }
      return {}
    })
    session.knownFrames = new Map([[
      'oopif-f1',
      {
        frameId: 'oopif-f1',
        frameLoaderId: 'oopif-l1',
        frameUrl: 'http://localhost:9798/audit',
        ownerBackendNodeId: 66,
        rootOwnerBackendNodeId: 66,
        cdpSessionId: 'sub-sess-1',
      },
    ]])
    const releaseObject = vi.fn()
    const runner = createRunner(releaseObject)
    const result = await runner.execute(session, {
      sessionId: 't1',
      method: 'Runtime.evaluate',
      webpageEnvelope: true,
      webpageFrameId: 'oopif-f1',
      params: { expression: 'document.title' },
    })
    expect(result.value).toEqual({ ok: true, value: 'OOPIF-OK' })
    expect(calls.some(c => c.method === 'DOM.getDocument' && c.sessionId === 'sub-sess-1')).toBe(true)
    expect(calls.some(c => c.method === 'DOM.resolveNode' && c.sessionId === 'sub-sess-1')).toBe(true)
    expect(releaseObject).toHaveBeenCalledWith(session, 'oopif-doc-1', undefined, 'sub-sess-1')
  })

  it('未知 frame_id 给出准确错误且 Recovery 覆盖 frame_id 语义', async () => {
    const session = createSession(async () => ({}))
    const runner = createRunner()
    await expect(runner.execute(session, {
      sessionId: 't1',
      method: 'Runtime.evaluate',
      webpageEnvelope: true,
      webpageFrameId: 'missing-frame',
      params: { expression: 'document.title' },
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof BrowserError
      && error.code === 'BROWSER_EXECUTE_TARGET_UNSUPPORTED'
      && error.message.includes('missing-frame')
      && error.dispatchState === 'not_dispatched'
    ))
    expect(recoveryAdviceOf('BROWSER_EXECUTE_TARGET_UNSUPPORTED')).toContain('frame_id')
    expect(recoveryAdviceOf('BROWSER_EXECUTE_TARGET_UNSUPPORTED')).toContain('ref')
  })
})
