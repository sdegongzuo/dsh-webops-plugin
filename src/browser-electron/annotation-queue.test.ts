import { describe, expect, it } from 'vitest'
import { AnnotationQueue, isExternalMcpOwner, resolveAnnotationDelivery } from './annotation-queue.ts'

describe('AnnotationQueue', () => {
  it('routes external MCP owners to copy mode and refuses to enqueue them', () => {
    expect(isExternalMcpOwner('ext:sess-1')).toBe(true)
    expect(resolveAnnotationDelivery('ext:sess-1')).toBe('copy')
    expect(resolveAnnotationDelivery('session-abc')).toBe('composer')
    expect(resolveAnnotationDelivery(undefined)).toBe('composer')

    const queue = new AnnotationQueue(() => 1000)
    expect(queue.enqueue('ext:sess-1', { id: 'b1', tabId: 't1', text: 'secret', count: 1, url: 'https://a.test', createdAt: 1000 })).toBe(false)
    expect(queue.size()).toBe(0)
    expect(queue.drain('session-abc')).toEqual([])
  })

  it('isolates internal DSH sessions and drains atomically without duplication', () => {
    const queue = new AnnotationQueue(() => 1000)
    const b1 = { id: 'b1', tabId: 't1', text: 'one', count: 1, url: 'https://a.test', createdAt: 1000 }
    expect(queue.enqueue('session-a', b1)).toBe(true)
    expect(queue.enqueue('session-a', b1)).toBe(false)

    expect(queue.drain('session-b')).toEqual([])
    expect(queue.drain('session-a')).toEqual([b1])
    expect(queue.drain('session-a')).toEqual([])
  })

  it('expires stale batches and caps per-owner queue size', () => {
    let now = 1000
    const queue = new AnnotationQueue(() => now, 5000, 2)
    expect(queue.enqueue('s1', { id: '1', tabId: 't1', text: 'a', count: 1, url: 'u', createdAt: 1000 })).toBe(true)
    expect(queue.enqueue('s1', { id: '2', tabId: 't1', text: 'b', count: 1, url: 'u', createdAt: 1000 })).toBe(true)
    expect(queue.enqueue('s1', { id: '3', tabId: 't1', text: 'c', count: 1, url: 'u', createdAt: 1000 })).toBe(true)
    expect(queue.drain('s1').map(b => b.id)).toEqual(['2', '3'])

    expect(queue.enqueue('s1', { id: '4', tabId: 't1', text: 'd', count: 1, url: 'u', createdAt: 1000 })).toBe(true)
    now = 7000
    expect(queue.drain('s1')).toEqual([])
  })

  it('prevents empty or background sessions from stealing unowned batches', () => {
    const queue = new AnnotationQueue(() => 1000)
    const b = { id: 'u1', tabId: 't1', text: 'unowned', count: 1, url: 'https://a.test', createdAt: 1000 }
    expect(queue.enqueue(undefined, b)).toBe(true)
    expect(queue.drain(undefined)).toEqual([])
    expect(queue.drain('')).toEqual([])
    expect(queue.drain('bg-session', { includeUnowned: false })).toEqual([])
    expect(queue.drain('active-session', { includeUnowned: true })).toEqual([b])
    expect(queue.drain('other-session', { includeUnowned: true })).toEqual([])
  })

  it('refuses delivery when no active consumer is polling', () => {
    const queue = new AnnotationQueue(() => 1000, 10_000, 20, 0)
    const batch = { id: 'b1', tabId: 't1', text: 'hello', count: 1, url: 'https://a.test', createdAt: 1000 }
    expect(queue.tryEnqueue('session-a', batch)).toBe('no-consumer')
    expect(queue.tryEnqueue('ext:mcp', batch)).toBe('external-owner')
    expect(queue.tryEnqueue('', { ...batch, id: '', text: '' })).toBe('invalid')
    expect(queue.size()).toBe(0)
    expect(queue.enqueue('session-a', batch)).toBe(true)
    expect(queue.tryEnqueue('session-a', batch)).toBe('duplicate')
  })

  it('wakes a long-poll waiter and rejects cross-session/unowned mismatches', async () => {
    const queue = new AnnotationQueue(() => 1000, 10_000, 20, 0)
    const owned = { id: 'owned', tabId: 't1', text: 'owned', count: 1, url: 'https://a.test', createdAt: 1000 }
    const unowned = { id: 'unowned', tabId: 't1', text: 'unowned', count: 1, url: 'https://a.test', createdAt: 1000 }
    const pendingB = queue.pull('session-b', true, { timeoutMs: 1000 })
    expect(queue.hasConsumer('session-b')).toBe(true)
    expect(queue.hasConsumer('session-a')).toBe(false)
    expect(queue.tryEnqueue('session-a', owned)).toBe('no-consumer')
    expect(queue.tryEnqueue(undefined, unowned)).toBe('ok')
    expect(await pendingB).toEqual([unowned])
    expect(queue.hasConsumer('session-b')).toBe(false)
  })

  it('delivers unowned batches only to a consumer that included unowned', async () => {
    const queue = new AnnotationQueue(() => 1000, 10_000, 20, 0)
    const unowned = { id: 'u1', tabId: 't1', text: 'u', count: 1, url: 'https://a.test', createdAt: 1000 }
    const bg = queue.pull('subagent-session', false, { timeoutMs: 30 })
    expect(queue.tryEnqueue(undefined, unowned)).toBe('no-consumer')
    expect(await bg).toEqual([])
    const main = queue.pull('main-session', true, { timeoutMs: 1000 })
    expect(queue.tryEnqueue(undefined, unowned)).toBe('ok')
    expect(await main).toEqual([unowned])
  })

  it('drops the consumer immediately when the poll is aborted and expires leases after the grace window', async () => {
    let now = 1000
    const queue = new AnnotationQueue(() => now, 10_000, 20, 100)
    const controller = new AbortController()
    const aborted = queue.pull('s1', false, { signal: controller.signal, timeoutMs: 5000 })
    expect(queue.hasConsumer('s1')).toBe(true)
    controller.abort()
    expect(await aborted).toEqual([])
    expect(queue.hasConsumer('s1')).toBe(false)

    expect(await queue.pull('s2', false, { timeoutMs: 1 })).toEqual([])
    expect(queue.hasConsumer('s2')).toBe(true)
    now += 101
    expect(queue.hasConsumer('s2')).toBe(false)
    expect(queue.tryEnqueue('s2', { id: 'late', tabId: 't1', text: 'late', count: 1, url: 'u', createdAt: now })).toBe('no-consumer')
  })

  it('releases one consumer token without consuming or cancelling other tokens', async () => {
    const queue = new AnnotationQueue(() => 1000, 10_000, 20, 0)
    const batch = { id: 'after-release', tabId: 't1', text: 'after', count: 1, url: 'https://a.test', createdAt: 1000 }
    const oldConsumer = queue.pull('s1', true, { timeoutMs: 5000, consumerId: 'c-old' })
    expect(queue.hasConsumer('s1')).toBe(true)
    expect(queue.hasConsumer(undefined)).toBe(true)
    expect(queue.release('s1', true, 'c-old')).toBe(2)
    expect(await oldConsumer).toEqual([])
    expect(queue.hasConsumer('s1')).toBe(false)
    expect(queue.hasConsumer(undefined)).toBe(false)
    expect(queue.tryEnqueue(undefined, batch)).toBe('no-consumer')
    expect(queue.size()).toBe(0)

    const fresh = queue.pull('s1', true, { timeoutMs: 1000, consumerId: 'c-new' })
    expect(queue.release('s1', true, 'c-old')).toBe(0)
    expect(queue.tryEnqueue(undefined, batch)).toBe('ok')
    expect(await fresh).toEqual([batch])
  })

  it('clears a completed poll lease immediately on release and supports scope fallback', async () => {
    const queue = new AnnotationQueue(() => 1000, 10_000, 20, 4000)
    expect(await queue.pull('s1', false, { timeoutMs: 1, consumerId: 'c-done' })).toEqual([])
    expect(queue.hasConsumer('s1')).toBe(true)
    expect(queue.release('s1', false, 'c-done')).toBe(1)
    expect(queue.hasConsumer('s1')).toBe(false)

    const legacy = queue.pull('legacy', false, { timeoutMs: 5000 })
    expect(queue.release('legacy', false)).toBe(2)
    expect(await legacy).toEqual([])
    expect(queue.hasConsumer('legacy')).toBe(false)
  })
})
