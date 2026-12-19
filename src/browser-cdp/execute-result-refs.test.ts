import { describe, expect, it, vi } from 'vitest'
import { RefRegistry, type RefPublishRow } from './refs.ts'
import { readExecuteEnvelope } from './execute-result-refs.ts'
import type { SessionState } from './provider-session.ts'

const url = 'https://fixture.test/'
const remote = { result: { type: 'object', objectId: 'envelope' } }

function fixture(rows: readonly RefPublishRow[], backendId: number, options: { detached?: boolean; changeEpoch?: boolean } = {}) {
  const refs = new RefRegistry()
  const publication = refs.publish(rows, false, 'loader-1', url)
  const scope = { epoch: refs.currentEpoch, controlGeneration: 0 }
  const send = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'DOM.describeNode') {
      if (options.changeEpoch) refs.invalidate()
      return { node: { backendNodeId: backendId } }
    }
    const declaration = String(params['functionDeclaration'])
    if (declaration.includes('...data')) {
      return { result: { type: 'object', value: {
        __dsh_webpage_execute_result_v1__: 1, has_value: true,
        value: { items: [null, { ref: 'plain page data' }] }, ref_paths: [['items', 0]],
      } } }
    }
    if (declaration.includes('every(')) return { result: { type: 'boolean', value: !options.detached } }
    return { result: { type: 'object', objectId: 'exact-node' } }
  })
  const session = { refs, holder: 'agent', controlGeneration: 0, url, connection: { send } } as unknown as SessionState
  return { session, scope, publication, send }
}

describe('execute toRef identity conversion', () => {
  const button = (backendNodeId: number): RefPublishRow => ({ backendNodeId, role: 'button', name: 'Same name' })

  it('maps identical-named neighboring buttons only by backend identity', async () => {
    const { session, scope, publication, send } = fixture([button(11), button(12)], 12)
    const result = await readExecuteEnvelope(session, remote, 'test-group', scope, () => 5_000)
    expect(result).toEqual({
      returnedRefs: true,
      value: {
        __dsh_webpage_execute_result_v1__: 1, has_value: true,
        value: { items: [{ ref: publication.refs[1]!.ref }, { ref: 'plain page data' }] },
      },
    })
    expect(send).toHaveBeenCalledWith('DOM.describeNode', { objectId: 'exact-node', depth: 0 }, expect.anything())
  })

  it('refuses an unseen replacement, iframe-only reference, and read-only anchor', async () => {
    for (const [rows, id] of [
      [[button(11)], 12],
      [[{ ...button(11), frameId: 'other-frame', cdpSessionId: 'iframe' }], 11],
      [[{ ...button(11), anchor: true }], 11],
    ] as const) {
      const { session, scope } = fixture(rows, id)
      await expect(readExecuteEnvelope(session, remote, 'test-group', scope, () => 5_000))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' })
    }
  })

  it('checks the control/snapshot scope and detached state again while reading', async () => {
    for (const options of [{ changeEpoch: true }, { detached: true }]) {
      const { session, scope } = fixture([button(11)], 11, options)
      await expect(readExecuteEnvelope(session, remote, 'test-group', scope, () => 5_000))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' })
    }
    const { session, scope } = fixture([button(11)], 11)
    session.controlGeneration++
    await expect(readExecuteEnvelope(session, remote, 'test-group', scope, () => 5_000))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' })
  })
})
