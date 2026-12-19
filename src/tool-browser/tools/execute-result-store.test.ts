import { describe, expect, it } from 'vitest'
import {
  ExecuteResultStore, EXECUTE_RESULT_MAX_ENTRIES, EXECUTE_RESULT_MAX_STORED_CHARS, EXECUTE_RESULT_TTL_MS,
} from './execute-result-store.ts'
import { EXECUTE_RESULT_MAX_CHARS, EXECUTE_RESULT_PAGE_MAX_CHARS } from '../../browser/execute-limits.ts'

const scope = { sessionId: 't1', ownerId: 'alice', leaseGeneration: 'cdp:1' }

describe('execute result continuation store', () => {
  it('reads exact UTF-16 slices without splitting a surrogate pair', () => {
    const store = new ExecuteResultStore<{ epoch: number }>()
    const text = 'x'.repeat(EXECUTE_RESULT_PAGE_MAX_CHARS - 1) + '🌍tail'
    const first = store.put(scope, text, { epoch: 2 })
    expect(first.chunk).toBe('x'.repeat(EXECUTE_RESULT_PAGE_MAX_CHARS - 1))
    expect(first.next_offset).toBe(EXECUTE_RESULT_PAGE_MAX_CHARS - 1)
    const second = store.read(scope, first.result_id, first.next_offset!, 1)
    expect(second.chunk).toBe('🌍')
    expect(second.epoch).toBe(2)
    expect(second.next_offset).toBe(EXECUTE_RESULT_PAGE_MAX_CHARS + 1)
    const last = store.read(scope, first.result_id, second.next_offset!, 100)
    expect(last.next_offset).toBeUndefined()
    expect(first.chunk + second.chunk + last.chunk).toBe(text)
    expect(() => store.read(scope, first.result_id, EXECUTE_RESULT_PAGE_MAX_CHARS, 2))
      .toThrow(expect.objectContaining({ code: 'BROWSER_INVALID_PARAMS' }))
  })

  it('protects owner, tab and lease generation and hides expired or unknown ids alike', () => {
    let now = 0
    const store = new ExecuteResultStore<object>(() => now)
    const first = store.put(scope, 'secret', {})
    for (const otherScope of [
      { ...scope, ownerId: 'bob' }, { ...scope, sessionId: 't2' }, { ...scope, leaseGeneration: 'cdp:2' },
    ]) {
      expect(() => store.read(otherScope, first.result_id, 0, 100)).toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' }))
    }
    now = EXECUTE_RESULT_TTL_MS - 1
    expect(store.read(scope, first.result_id, 0, 100).chunk).toBe('secret')
    now = EXECUTE_RESULT_TTL_MS
    expect(() => store.read(scope, first.result_id, 0, 100)).toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' }))
  })

  it('evicts old entries at both count and aggregate character budgets', () => {
    const store = new ExecuteResultStore<object>()
    const first = store.put(scope, 'first', {})
    for (let i = 0; i < EXECUTE_RESULT_MAX_ENTRIES; i++) store.put(scope, String(i), {})
    expect(() => store.read(scope, first.result_id, 0, 10)).toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' }))
    const large = 'x'.repeat(EXECUTE_RESULT_MAX_CHARS)
    const oldestLarge = store.put(scope, large, {})
    let latest = oldestLarge
    for (let i = 0; i < Math.floor(EXECUTE_RESULT_MAX_STORED_CHARS / large.length); i++) {
      latest = store.put(scope, large, {})
    }
    expect(() => store.read(scope, oldestLarge.result_id, 0, 10)).toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' }))
    expect(store.read(scope, latest.result_id, 0, 10).chunk).toBe('x'.repeat(10))
    store.deleteSession('t1')
    expect(() => store.read(scope, latest.result_id, 0, 10)).toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' }))
    expect(() => store.put(scope, 'x'.repeat(EXECUTE_RESULT_MAX_CHARS + 1), {}))
      .toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' }))
  })
})
