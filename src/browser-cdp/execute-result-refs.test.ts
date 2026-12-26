import { describe, expect, it, vi } from 'vitest'
import { RefRegistry, type RefPublishRow } from './refs.ts'
import { readExecuteEnvelope } from './execute-result-refs.ts'
import { runInNewContext } from 'node:vm'
import { READ_ANCHOR, READ_ROW_CONTEXT_HASH, verifyAnchor } from './execute-anchor.ts'
import { PageNodes } from './page-nodes.ts'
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
  it('动态 ref 的行上下文哈希变化时拒绝继续写（原地换行零静默错点）', async () => {
    const { session } = fixture([], 1)
    const anchor = { tag: 'button', role: 'button', textHash: 1, idOrName: '', rowContextHash: 'a1b2c3d4' }
    const target = session.refs.mintExecute(1, anchor)
    expect(target.executeAnchor?.rowContextHash).toBe('a1b2c3d4')
    vi.mocked(session.connection.send).mockResolvedValueOnce({ result: { value: { ...anchor, rowContextHash: 'ffffffff' } } })
    await expect(verifyAnchor(session, target, 'node')).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_REF_STALE' })
    vi.mocked(session.connection.send).mockResolvedValueOnce({ result: { value: { ...anchor } } })
    await expect(verifyAnchor(session, target, 'node')).resolves.toBeUndefined()
  })

  it('真实锚点脚本：行编号变化必然换哈希，行内可折叠空白不影响哈希', () => {
    class FakeElement {}
    const document = {}
    const sandbox = { Element: FakeElement, document, getComputedStyle: () => ({ visibility: 'visible' }) }
    const make = (rowText: string, buttonText = '处理') => {
      const row = { innerText: rowText, textContent: rowText }
      const button = Object.assign(new FakeElement(), {
        localName: 'button', ownerDocument: document, isConnected: true, innerText: buttonText, textContent: buttonText,
        getAttribute: () => null, getClientRects: () => [{}], closest: (selector: string) => selector.includes('tr') ? row : null,
      })
      return { row, button }
    }
    const runHash = (rowText: string) => runInNewContext('(' + READ_ROW_CONTEXT_HASH + ')', sandbox).call(make(rowText).button) as string
    const runAnchor = (rowText: string, buttonText = '处理') => runInNewContext('(' + READ_ANCHOR + ')', sandbox).call(make(rowText, buttonText).button) as Record<string, unknown>
    expect(runHash('T-001 商品 处理')).toMatch(/^[0-9a-f]{8}$/)
    expect(runHash('T-001 商品 处理')).not.toBe(runHash('T-004 商品 处理'))
    expect(runAnchor('T-001 商品 处理').rowContextHash).toBe(runHash('T-001 商品 处理'))
    expect(runAnchor('T-001   商品\t处理').rowContextHash).toBe(runAnchor('T-001 商品 处理').rowContextHash)
    expect(runAnchor('T-004 商品 处理').rowContextHash).not.toBe(runAnchor('T-001 商品 处理').rowContextHash)
    const plain = make('x').button as unknown as Record<string, unknown>
    plain.closest = () => null
    expect(runInNewContext('(' + READ_ANCHOR + ')', sandbox).call(plain)).not.toHaveProperty('rowContextHash')
  })

  it('快照 ref 写前校验 rowContextHash：行变了报 BROWSER_STALE_REF(row_changed)，不变正常放行', async () => {
    for (const liveHash of ['ffffffff', 'a1b2c3d4']) {
      const refs = new RefRegistry()
      const publication = refs.publish([{ backendNodeId: 42, role: 'button', name: '处理', ancestorPath: 'row:1', rowContextHash: 'a1b2c3d4' }], false, 'loader-1', url)
      expect(publication.refs[0]?.rowContextHash).toBe('a1b2c3d4')
      const send = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'DOM.resolveNode') return { object: { objectId: 'node-42' } }
        if (method === 'Accessibility.getPartialAXTree') return {
          nodes: [{ backendDOMNodeId: 42, role: { value: 'button' }, name: { value: '处理' } }],
        }
        if (method === 'DOM.releaseObject') return {}
        if (method === 'Runtime.callFunctionOn') {
          const declaration = String(params['functionDeclaration'])
          if (declaration === READ_ROW_CONTEXT_HASH) return { result: { value: liveHash } }
          if (declaration.includes('window.top.location.href')) return { result: { value: { url, connected: true } } }
        }
        return { result: { value: true } }
      })
      const noteStale = vi.fn()
      const session = { refs, targetId: 'tab-1', url, holder: 'agent', controlGeneration: 0, dirty: { noteAddressDrift: vi.fn() }, connection: { send } } as unknown as SessionState
      const nodes = new PageNodes({ commandTimeoutMs: 1000 }, { noteStale } as never)
      if (liveHash === 'a1b2c3d4') {
        await expect(nodes.resolveObjectId(session, 'e1')).resolves.toBe('node-42')
        expect(noteStale).not.toHaveBeenCalled()
      } else {
        await expect(nodes.resolveObjectId(session, 'e1')).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'row_changed', dispatchState: 'not_dispatched' })
        expect(noteStale).toHaveBeenCalledWith('tab-1', 'row_changed')
      }
    }
  })

  it('快照采集把行上下文哈希写入 RefPublishRow', async () => {
    const refs = new RefRegistry()
    refs.publish([], false, 'loader-1', url)
    const send = vi.fn(async (method: string) => {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-7' } }
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'deadbeef' } }
      return {}
    })
    const session = { refs, targetId: 'tab-1', url, connection: { send } } as unknown as SessionState
    const nodes = new PageNodes({ commandTimeoutMs: 1000 }, { noteStale: vi.fn() } as never)
    const rows = await nodes.withRowContextHashes(session, [{ backendNodeId: 7, role: 'button', name: '处理', ancestorPath: 'row:1' }])
    expect(rows[0]).toMatchObject({ backendNodeId: 7, rowContextHash: 'deadbeef' })
  })

  it('动态目标按签发顺序淘汰，换文案或换纪元后拒绝使用', async () => {
    const { session } = fixture([], 1)
    const old = session.refs.publish([{backendNodeId:500,role:'button',name:'旧'}],false,'loader-1',url).refs[0]!
    session.refs.publish([],false,'loader-1',url)
    const anchor = { tag: 'button', role: 'button', textHash: 1, idOrName: '' }
    const refs = Array.from({ length: 257 }, (_, i) => session.refs.mintExecute(i + 1, anchor))
    expect(() => session.refs.resolve(refs[0]!.ref)).toThrowError(expect.objectContaining({ code: 'BROWSER_EXECUTE_REF_STALE' }))
    const target = session.refs.resolve(refs[1]!.ref)
    expect(() => session.refs.resolve(old.ref)).toThrowError(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    vi.mocked(session.connection.send).mockResolvedValueOnce({ result: { value: { ...anchor, textHash: 2 } } })
    await expect(verifyAnchor(session, target, 'node')).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_REF_STALE' })
    session.refs.invalidate()
    expect(() => session.refs.resolve(target.ref)).toThrow()
  })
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
