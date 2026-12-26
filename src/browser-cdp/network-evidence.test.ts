import { describe, expect, it } from 'vitest'
import { explainNetworkMatch, formatActionRef, parseActionRef, type NetworkEvidenceQuery } from './network-evidence.ts'
import type { NetworkEntry } from './network.ts'

function entry(patch: Partial<NetworkEntry> & Pick<NetworkEntry, 'requestId' | 'url' | 'seq'>): NetworkEntry {
  return {
    document: 0,
    phase: 'finished',
    ...patch,
  }
}

const base = { afterSeq: 1, document: 0, evictedThrough: 0 } satisfies NetworkEvidenceQuery

describe('network evidence', () => {
  it('命中水位之后的响应，不把旧的同名响应算进来', () => {
    const oldOne = entry({ requestId: 'old', url: 'http://lab/api/named?op=save', seq: 1, status: 200 })
    const fresh = entry({ requestId: 'new', url: 'http://lab/api/named?op=save', seq: 2, status: 200, phase: 'headers' })
    const match = explainNetworkMatch([oldOne, fresh], { ...base, url: '/api/named' })
    expect(match).toMatchObject({ status: 'headers', requestId: 'new', httpStatus: 200 })
    expect(match.note).toContain('not task success')
  })

  it('另一个文档、动作前已开始的请求、以及不完整响应都不算命中', () => {
    const otherDocument = entry({ requestId: 'other', url: 'http://lab/api/fast', seq: 3, document: 1 })
    const startedBefore = entry({ requestId: 'before', url: 'http://lab/api/fast', seq: 1, phase: 'finished' })
    const partial = entry({ requestId: 'orphan', url: 'http://lab/api/fast', seq: 4, partial: true, phase: 'headers' })
    expect(explainNetworkMatch([otherDocument], base).status).toBe('none')
    expect(explainNetworkMatch([startedBefore], { ...base, url: '/api/fast' }).status).toBe('none')
    expect(explainNetworkMatch([partial], { ...base, url: '/api/fast' }).status).toBe('insufficient')
  })

  it('4xx、失败和多个同名请求分开说明', () => {
    const failed = entry({ requestId: 'f', url: 'http://lab/api/fail', seq: 2, status: 422, phase: 'failed' })
    expect(explainNetworkMatch([failed], base)).toMatchObject({ status: 'failed', httpStatus: 422 })
    const many = [
      entry({ requestId: 'a', url: 'http://lab/api/named?op=save', seq: 2 }),
      entry({ requestId: 'b', url: 'http://lab/api/named?op=save', seq: 3 }),
    ]
    expect(explainNetworkMatch(many, { ...base, url: 'op=save' }).note).toContain('timing')
  })

  it('动作引用带会话，不能套到另一个会话', () => {
    expect(parseActionRef(formatActionRef('t1', 2, 4))).toEqual({ sessionId: 't1', document: 2, seq: 4 })
    expect(parseActionRef('net:t1:nope')).toBeUndefined()
  })

  it('method 匹配大小写不敏感（Step 0.5 #09）', () => {
    const post = entry({ requestId: 'p1', url: 'http://lab/api/save', seq: 2, method: 'POST', status: 200 })
    const match = explainNetworkMatch([post], { ...base, url: '/api/save', method: 'post' })
    expect(match).toMatchObject({ status: 'finished', requestId: 'p1', httpStatus: 200 })
    const miss = explainNetworkMatch([post], { ...base, url: '/api/save', method: 'GET' })
    expect(miss.status).toBe('none')
  })
})
