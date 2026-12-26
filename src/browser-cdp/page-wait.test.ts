import { describe, expect, it, vi } from 'vitest'
import { recoveryAdviceOf } from '../browser/types.ts'
import { PageWait } from './page-wait.ts'
import { RefRegistry } from './refs.ts'
import { SessionDirtyTracker } from './dirty.ts'
import type { SessionState } from './provider-session.ts'

function createSession(
  send: (method: string, params: Record<string, unknown>, options?: { sessionId?: string }) => Promise<unknown>,
): { session: SessionState; oopifRef: string } {
  const refs = new RefRegistry()
  const pub = refs.publish([
    {
      backendNodeId: 10,
      role: 'button',
      name: 'Run Check',
      anchor: false,
      frameId: 'oopif-f1',
      frameLoaderId: 'oopif-l1',
      frameUrl: 'http://localhost:9811/gate',
      cdpSessionId: 'oopif-sess',
    },
  ], false, 'main-loader', 'http://127.0.0.1:9811/pipeline')
  const connection = { send, on: () => () => undefined } as never
  const session: SessionState = {
    targetId: 't1',
    url: 'http://127.0.0.1:9811/pipeline',
    title: 'Pipeline',
    holder: 'agent',
    controlGeneration: 1,
    needsReobserve: false,
    takeover: false,
    highlightPainted: false,
    refs,
    dirty: new SessionDirtyTracker(connection, 'http://127.0.0.1:9811/pipeline'),
    connection,
    consoleCollector: {} as never,
    networkCollector: {} as never,
    dialog: {} as never,
    knownFrames: new Map([[
      'oopif-f1',
      {
        frameId: 'oopif-f1',
        frameLoaderId: 'oopif-l1',
        frameUrl: 'http://localhost:9811/gate',
        cdpSessionId: 'oopif-sess',
      },
    ]]),
  }
  return { session, oopifRef: pub.refs[0]!.ref }
}

describe('PageWait OOPIF & frame support', () => {
  it('webpage_snapshot wait(frame_id, text) 在 OOPIF 子会话内采样基线并轮询', async () => {
    const calls: { method: string; sessionId?: string }[] = []
    let bodyText = 'not run'
    const releaseObject = vi.fn()
    const { session } = createSession(async (method, params, options) => {
      calls.push({ method, ...(options?.sessionId ? { sessionId: options.sessionId } : {}) })
      if (method === 'DOM.getDocument') return { root: { backendNodeId: 77 } }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'doc-oopif-1' } }
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params['functionDeclaration'] ?? '')
        if (fn.includes('textPresent')) {
          return { result: { value: { length: bodyText.length, textPresent: bodyText.includes('GATE_PASS_') } } }
        }
        const matched = bodyText.includes('GATE_PASS_')
        if (!matched) bodyText = 'GATE_PASS_GP-4419'
        return { result: { value: matched } }
      }
      return {}
    })
    const waiter = new PageWait(
      { commandTimeoutMs: 5_000, waitTimeoutMs: 2_000, stableQuietWindowMs: 200, stableNetworkGraceMs: 500 },
      { releaseObject } as never,
      { settleMutation: vi.fn(async () => ({ kind: 'mutation', sessionId: 't1', action: 'wait', epoch: 1, url: session.url, title: session.title, navigated: false })) } as never,
    )
    const res = await waiter.wait(session, { kind: 'wait', sessionId: 't1', frameId: 'oopif-f1', text: 'GATE_PASS_', timeoutMs: 1_000 })
    expect(res.satisfied).toBe(true)
    expect(res.waitEvidence).toMatchObject({ completion: 'verified', basis: 'exclusive_text_marker' })
    expect(calls.every(c => c.sessionId === 'oopif-sess')).toBe(true)
    expect(releaseObject).toHaveBeenCalledWith(session, 'doc-oopif-1', undefined, 'oopif-sess')
  })

  it('click/press 的 sourceRef 与 readBaseline 自动跟随 OOPIF 子会话', async () => {
    const seenSessions: (string | undefined)[] = []
    const releaseObject = vi.fn()
    const { session, oopifRef } = createSession(async (method, params, options) => {
      seenSessions.push(options?.sessionId)
      if (method === 'DOM.getDocument') return { root: { backendNodeId: 88 } }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'doc-oopif-2' } }
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params['functionDeclaration'] ?? '')
        if (fn.includes('textPresent')) return { result: { value: { length: 3, textPresent: false } } }
        return { result: { value: true } }
      }
      return {}
    })
    const waiter = new PageWait(
      { commandTimeoutMs: 5_000, waitTimeoutMs: 2_000, stableQuietWindowMs: 200, stableNetworkGraceMs: 500 },
      { releaseObject } as never,
      { settleMutation: vi.fn(async () => ({ kind: 'mutation', sessionId: 't1', action: 'wait', epoch: 1, url: session.url, title: session.title, navigated: false })) } as never,
    )
    const baseline = await waiter.readBaseline(session, '已核对', undefined, { ref: oopifRef })
    expect(baseline).toEqual({ length: 3, textPresent: false })
    const res = await waiter.wait(session, {
      kind: 'wait',
      sessionId: 't1',
      sourceRef: oopifRef,
      text: '已核对',
      ...(baseline !== undefined ? { preactionBaseline: baseline } : {}),
      timeoutMs: 500,
    })
    expect(res.satisfied).toBe(true)
    expect(seenSessions.every(s => s === 'oopif-sess')).toBe(true)
  })

  it('ref_state 等待 OOPIF 元素时向轮询、boxProbe 和 releaseObject 传递 cdpSessionId', async () => {
    const callSessions: (string | undefined)[] = []
    const releaseObject = vi.fn()
    const { session, oopifRef } = createSession(async (method, _params, options) => {
      if (method === 'Runtime.callFunctionOn') {
        callSessions.push(options?.sessionId)
        return { result: { value: callSessions.length === 1 ? false : 'visible' } }
      }
      return {}
    })
    const waiter = new PageWait(
      { commandTimeoutMs: 5_000, waitTimeoutMs: 50, stableQuietWindowMs: 20, stableNetworkGraceMs: 20 },
      { resolveObjectId: vi.fn(async () => 'el-oopif-1'), releaseObject } as never,
      { settleMutation: vi.fn(async () => ({ kind: 'mutation', sessionId: 't1', action: 'wait', epoch: 1, url: session.url, title: session.title, navigated: false })) } as never,
    )
    const res = await waiter.wait(session, { kind: 'wait', sessionId: 't1', ref: oopifRef, refState: 'hidden', timeoutMs: 30 })
    expect(res.satisfied).toBe(false)
    expect(res.refState).toBe('visible')
    expect(callSessions.length).toBeGreaterThanOrEqual(2)
    expect(callSessions.every(s => s === 'oopif-sess')).toBe(true)
    expect(releaseObject).toHaveBeenCalledWith(session, 'el-oopif-1', undefined, 'oopif-sess')
  })

  it('BROWSER_NETWORK_BODY_UNAVAILABLE 具备不冲突的专属恢复建议', () => {
    const advice = recoveryAdviceOf('BROWSER_NETWORK_BODY_UNAVAILABLE')
    expect(advice).toContain('do not retry network_body')
    expect(advice).not.toContain('retry only when')
  })

  it('主文档 text 等待超时且存在已知子 frame 时附带 frameHint', async () => {
    const { session } = createSession(async (method) => {
      if (method === 'Runtime.evaluate') return { result: { value: false } }
      return {}
    })
    const waiter = new PageWait(
      { commandTimeoutMs: 5_000, waitTimeoutMs: 30, stableQuietWindowMs: 20, stableNetworkGraceMs: 20 },
      { releaseObject: vi.fn() } as never,
      { settleMutation: vi.fn(async () => ({ kind: 'mutation', sessionId: 't1', action: 'wait', epoch: 1, url: session.url, title: session.title, navigated: false })) } as never,
    )
    const res = await waiter.wait(session, { kind: 'wait', sessionId: 't1', text: 'MISSING_TEXT', timeoutMs: 20 })
    expect(res.satisfied).toBe(false)
    expect(res.frameHint).toContain('frame_id')
    expect(res.frameHint).toContain('oopif-f1')
  })
})

describe('PageWait wait.ref selector validation', () => {
  function createWaiter(observed: boolean) {
    const refs = new RefRegistry()
    if (observed) {
      refs.publish([{ backendNodeId: 10, role: 'button', name: 'OK', anchor: false }], false, 'main-loader', 'http://127.0.0.1:9811/')
    }
    const send = vi.fn(async () => ({ result: { value: { length: 0, textPresent: false } } }))
    const connection = { send, on: () => () => undefined } as never
    const session: SessionState = {
      targetId: 't1',
      url: 'http://127.0.0.1:9811/',
      title: 'Test',
      holder: 'agent',
      controlGeneration: 1,
      needsReobserve: false,
      takeover: false,
      highlightPainted: false,
      refs,
      dirty: new SessionDirtyTracker(connection, 'http://127.0.0.1:9811/'),
      connection,
      consoleCollector: {} as never,
      networkCollector: {} as never,
      dialog: {} as never,
    }
    const resolveObjectId = vi.fn(async (s: SessionState, ref: string) => {
      s.refs.resolve(ref)
      return 'obj-1'
    })
    const waiter = new PageWait(
      { commandTimeoutMs: 5_000, waitTimeoutMs: 50, stableQuietWindowMs: 20, stableNetworkGraceMs: 20 },
      { resolveObjectId, releaseObject: vi.fn() } as never,
      { settleMutation: vi.fn(async () => ({ kind: 'mutation', sessionId: 't1', action: 'wait', epoch: refs.currentEpoch, url: session.url, title: session.title, navigated: false })) } as never,
    )
    return { session, waiter, send, resolveObjectId }
  }

  it.each([
    '[data-ready="true"]',
    '#submit',
    '.card > button',
  ])('从未拍过快照时 wait.ref=%s 返回 BROWSER_INVALID_PARAMS 并指路', async (ref) => {
    const { session, waiter, send, resolveObjectId } = createWaiter(false)
    await expect(waiter.wait(session, { kind: 'wait', sessionId: 't1', ref, timeoutMs: 30 }))
      .rejects.toMatchObject({
        code: 'BROWSER_INVALID_PARAMS',
        message: expect.stringMatching(/webpage_execute[\s\S]*readySelector/),
      })
    expect(resolveObjectId).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    '[data-ready="true"]',
    '#submit',
    '.card > button',
  ])('已拍过快照时 wait.ref=%s 返回 BROWSER_INVALID_PARAMS 并指路', async (ref) => {
    const { session, waiter, send, resolveObjectId } = createWaiter(true)
    await expect(waiter.wait(session, { kind: 'wait', sessionId: 't1', ref, timeoutMs: 30 }))
      .rejects.toMatchObject({
        code: 'BROWSER_INVALID_PARAMS',
        message: expect.stringMatching(/webpage_execute[\s\S]*readySelector/),
      })
    expect(resolveObjectId).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('合法 ref 形态仍按原语义返回 BROWSER_SNAPSHOT_REQUIRED / BROWSER_STALE_REF', async () => {
    const unobserved = createWaiter(false)
    await expect(unobserved.waiter.wait(unobserved.session, { kind: 'wait', sessionId: 't1', ref: 'e1', timeoutMs: 30 }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED' })

    const observed = createWaiter(true)
    await expect(observed.waiter.wait(observed.session, { kind: 'wait', sessionId: 't1', ref: 'e999', timeoutMs: 30 }))
      .rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
  })
})
