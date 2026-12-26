import { describe, expect, it, vi } from 'vitest'
import { PageNodes } from './page-nodes.ts'
import { RefRegistry } from './refs.ts'
import type { SessionState } from './provider-session.ts'

const url = 'https://fixture.test/'

describe('快照引用派发前身份', () => {
  it.each([
    ['button', 'A', 'button', 'B', false],
    ['button', 'A', 'link', 'A', false],
    ['button', 'A', 'button', 'A', true],
    ['button', '', 'button', '', true],
  ])('快照 %s %s，当前 %s %s', async (role, name, liveRole, liveName, accepted) => {
    const refs = new RefRegistry()
    refs.publish([{ backendNodeId: 42, role, name }], false, 'loader-1', url)
    const send = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-42' } }
      if (method === 'Accessibility.getPartialAXTree') return {
        nodes: [{ backendDOMNodeId: 42, role: { value: liveRole }, name: { value: liveName } }],
      }
      if (String(params['functionDeclaration']).includes('window.top.location.href')) {
        return { result: { value: { url, connected: true } } }
      }
      return { result: { value: true } }
    })
    const noteStale = vi.fn()
    const session = { refs, targetId: 'tab-1', url, holder: 'agent', controlGeneration: 0,
      dirty: { noteAddressDrift: vi.fn() }, connection: { send } } as unknown as SessionState
    const nodes = new PageNodes({ commandTimeoutMs: 1000 }, { noteStale } as never)
    if (accepted) await expect(nodes.resolveObjectId(session, 'e1')).resolves.toBe('node-42')
    else {
      await expect(nodes.resolveObjectId(session, 'e1')).rejects.toMatchObject({
        code: 'BROWSER_STALE_REF', reason: 'identity_mismatch', dispatchState: 'not_dispatched',
      })
      expect(noteStale).toHaveBeenCalledWith('tab-1', 'identity_mismatch')
    }
    expect(send.mock.calls.some(([method]) => method.startsWith('Input.'))).toBe(false)
  })
})
