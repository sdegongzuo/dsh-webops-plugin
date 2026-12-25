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
})
