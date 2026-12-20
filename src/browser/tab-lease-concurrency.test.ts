/**
 * 标签占用和同标签排队合在一起时，当前实现已经守住的顺序。
 * 关闭窗口里的竞态和家族移交的重复回收在
 * `scripts/check-tab-lease-concurrency.ts` 里，不放进默认套件。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BrowserRuntime, { BrowserError } from './index.ts'
import type { BrowserProvider, BrowserExecuteRequest } from './index.ts'
import { TabLeaseRegistry } from './lease.ts'

const A = { ownerId: 'A' }
const B = { ownerId: 'B' }

function deferred(): { promise: Promise<void>, resolve: () => void, reject: (error: unknown) => void, done: boolean } {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  let done = false
  const promise = new Promise<void>((res, rej) => {
    resolve = () => { done = true; res() }
    reject = (error) => { done = true; rej(error) }
  })
  return { promise, resolve, reject, get done() { return done } }
}

async function mount(): Promise<{ browser: BrowserRuntime, depth: { n: number }, gates: Array<ReturnType<typeof deferred>> }> {
  const ctx = new Context()
  await ctx.plugin(BrowserRuntime, { provider: 'cdp', reuseOwnTabOnOpen: false })
  const gates: Array<ReturnType<typeof deferred>> = []
  const depth = { n: 0 }
  const provider: BrowserProvider = {
    id: 'cdp',
    available: () => true,
    open: (request) => {
      const id = 't1'
      request.onCreated?.(id)
      return Promise.resolve({ id, url: 'https://example.com/', title: 'T', epoch: 1 })
    },
    navigate: (request) => Promise.resolve({ id: request.sessionId, url: 'https://example.com/', title: 'T', epoch: 1 }),
    observe: () => Promise.reject(new Error('unused')),
    tabs: (request) => Promise.resolve({
      action: request.kind,
      ...request.kind === 'list' ? {} : { sessionId: request.sessionId },
      tabs: [],
    }),
    mutate: () => Promise.reject(new Error('unused')),
    console: () => Promise.reject(new Error('unused')),
    network: () => Promise.reject(new Error('unused')),
    locate: () => Promise.reject(new Error('unused')),
    revalidate: () => Promise.reject(new Error('unused')),
    execute: (_request: BrowserExecuteRequest, signal?: AbortSignal) => {
      depth.n += 1
      const gate = deferred()
      gates.push(gate)
      if (signal?.aborted) gate.reject(signal.reason)
      else signal?.addEventListener('abort', () => gate.reject(signal.reason), { once: true })
      return gate.promise.then(() => ({
        kind: 'execute' as const,
        sessionId: 't1',
        method: 'Runtime.evaluate',
        epoch: 1,
        url: 'https://example.com/',
        navigated: false,
        truncated: false,
      })).finally(() => { depth.n -= 1 })
    },
    close: () => Promise.resolve(),
  }
  ctx.browser.registerProvider(provider)
  await ctx.browser.open({ url: 'https://example.com/' }, A)
  return { browser: ctx.browser, depth, gates }
}

describe('标签占用与同标签排队', () => {
  it('同一标签的第二次调用等第一次结束，深度不超过 1', async () => {
    const { browser, depth, gates } = await mount()
    const first = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    const second = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    await Promise.resolve()
    expect(depth.n).toBe(1)
    expect(gates).toHaveLength(1)
    gates[0]?.resolve()
    await first
    await Promise.resolve()
    expect(gates).toHaveLength(2)
    expect(depth.n).toBe(1)
    gates[1]?.resolve()
    await second
    expect(depth.n).toBe(0)
  })

  it('取消排队中的调用不会派发，后继仍等前任', async () => {
    const { browser, depth, gates } = await mount()
    const first = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    const controller = new AbortController()
    const second = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A, controller.signal)
    const third = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    const cancelled = expect(second).rejects.toThrow('取消')
    controller.abort(new Error('取消'))
    await cancelled
    expect(gates).toHaveLength(1)
    gates[0]?.resolve()
    await first
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    expect(gates).toHaveLength(2)
    expect(depth.n).toBe(1)
    gates[1]?.resolve()
    await third
  })

  it('执行中释放、移交、关闭都报忙，主人不变', async () => {
    const { browser, gates } = await mount()
    const running = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    await Promise.resolve()
    await expect(browser.tabs({ kind: 'release', sessionId: 't1' }, A)).rejects.toMatchObject({ code: 'BROWSER_TAB_BUSY' })
    await expect(browser.tabs({ kind: 'handoff', sessionId: 't1' }, A)).rejects.toMatchObject({ code: 'BROWSER_TAB_BUSY' })
    await expect(browser.close('t1', A)).rejects.toMatchObject({ code: 'BROWSER_TAB_BUSY' })
    expect(() => browser.assertHeld('t1', A)).not.toThrow()
    expect(() => browser.assertHeld('t1', B)).toThrow(BrowserError)
    gates[0]?.resolve()
    await running
  })

  it('排队期间换成另一个主人后，旧调用不会派发', async () => {
    const { browser, gates } = await mount()
    const first = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    const second = browser.execute({ sessionId: 't1', method: 'Runtime.evaluate' }, A)
    const lease = (browser as unknown as { lease: TabLeaseRegistry }).lease
    lease.forget('cdp', 't1')
    lease.register('cdp', 't1', 'B')
    gates[0]?.resolve()
    await first
    await expect(second).rejects.toMatchObject({ code: 'BROWSER_TAB_NOT_HELD' })
    expect(gates).toHaveLength(1)
  })

  it('两个标签的调用可以同时处于 provider', async () => {
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, { provider: 'cdp', reuseOwnTabOnOpen: false, maxOwnedTabs: 8 })
    let sequence = 0
    const gates: Array<ReturnType<typeof deferred>> = []
    const provider: BrowserProvider = {
      id: 'cdp',
      available: () => true,
      open: (request) => {
        const id = `t${++sequence}`
        request.onCreated?.(id)
        return Promise.resolve({ id, url: 'https://example.com/', title: 'T', epoch: 1 })
      },
      navigate: (request) => Promise.resolve({ id: request.sessionId, url: 'https://example.com/', title: 'T', epoch: 1 }),
      observe: () => Promise.reject(new Error('unused')),
      tabs: (request) => Promise.resolve({
        action: request.kind,
        ...request.kind === 'list' ? {} : { sessionId: request.sessionId },
        tabs: [],
      }),
      mutate: () => Promise.reject(new Error('unused')),
      console: () => Promise.reject(new Error('unused')),
      network: () => Promise.reject(new Error('unused')),
      locate: () => Promise.reject(new Error('unused')),
      revalidate: () => Promise.reject(new Error('unused')),
      execute: (request) => {
        const gate = deferred()
        gates.push(gate)
        return gate.promise.then(() => ({
          kind: 'execute' as const,
          sessionId: request.sessionId,
          method: request.method,
          epoch: 1,
          url: 'https://example.com/',
          navigated: false,
          truncated: false,
        }))
      },
      close: () => Promise.resolve(),
    }
    ctx.browser.registerProvider(provider)
    const first = await ctx.browser.open({ url: 'https://example.com/a' }, A)
    const second = await ctx.browser.open({ url: 'https://example.com/b' }, B)
    const left = ctx.browser.execute({ sessionId: first.id, method: 'Runtime.evaluate' }, A)
    const right = ctx.browser.execute({ sessionId: second.id, method: 'Runtime.evaluate' }, B)
    await Promise.resolve()
    expect(gates).toHaveLength(2)
    gates[0]?.resolve()
    gates[1]?.resolve()
    await left
    await right
  })
})
