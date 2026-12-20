/**
 * 穷尽检查标签占用和同标签排队的组合。直接驱动 TabLeaseRegistry、TabCallQueue
 * 和 BrowserRuntime.withLease，不用另一份队列代替实现。
 *
 *   pnpm check:tab-lease
 *   pnpm check:tab-lease:deep
 *   pnpm check:tab-lease:mutations
 *
 * 退出码 0：契约场景、穷尽搜索和随机游走都没有失败，且所有变异都被抓住。
 * 退出码 1：出现失败，或有变异没被检出。
 */

import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import BrowserRuntime from '../src/browser/index.ts'
import { TabLeaseRegistry, leaseKey } from '../src/browser/lease.ts'
import { TabCallQueue } from '../src/browser/tab-call-queue.ts'
import type { BrowserProvider, BrowserOpenRequest, BrowserTabsRequest } from '../src/browser/index.ts'
import { absorbModel, applyModel, createModel, viewModel } from '../formal/tab-lease-concurrency/model.mjs'

const PROVIDER = 'cdp'
const KNOWN_FAULTS = new Set<string>([])

interface Fault {
  id: string
  detail: string
  scenario: string
}

interface Action {
  type: string
  owner?: string
  tab?: string
  call?: string
  how?: string
  codeMatches?: boolean
}

interface Gate {
  done: boolean
  resolve: (value?: unknown) => void
  reject: (error: unknown) => void
  promise: Promise<unknown>
}

interface CallRec {
  id: string
  owner: string
  tab: string
  controller: AbortController
  dispatched: number
  finished: boolean
  entered: boolean
  phase: string
  err: string | null
  genAtBegin: number | null
  abortedBeforeGrant: boolean
  gate: Gate | null
  promise: Promise<unknown>
}

interface Harness {
  browser: BrowserRuntime
  tabIds: string[]
  calls: Map<string, CallRec>
  waiting: Record<string, CallRec[]>
  codes: Map<string, string>
  closing: Record<string, boolean>
  closeGates: Map<string, Gate>
  closePromises: Map<string, Promise<unknown>>
  closeSnap: Record<string, { generation: number, owner: string | undefined }>
  depth: Record<string, number>
  sessions: Map<string, { sessionId: string, url: string, title: string }>
  forceId: string | undefined
  seq: number
  faults: Fault[]
  seen: Set<string>
  scenario: string
  justDispatched: string[]
  lease: LeaseView
}

interface LeaseEntry {
  state: string
  ownerId?: string
  generation: number
  activeCalls: number
  handoffHash?: string
  parentKey?: string
}

interface LeaseView {
  entries: Map<string, LeaseEntry>
  onRelease: (listener: (providerId: string, targetId: string, reason: string) => void) => () => void
}

interface ModelState {
  tabs: Record<string, { phase: string, owner: string | null, active: number, closing: boolean, hasCode: boolean }>
  calls: Record<string, { id: string, owner: string, tab: string, status: string, dispatched: boolean }>
  queue: Record<string, string[]>
}

const startedAt = performance.now()

function gate(): Gate {
  let resolve!: (value?: unknown) => void
  let reject!: (error: unknown) => void
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  const created: Gate = {
    done: false,
    resolve: (value) => {
      if (created.done) return
      created.done = true
      resolve(value)
    },
    reject: (error) => {
      if (created.done) return
      created.done = true
      reject(error)
    },
    promise,
  }
  return created
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
}

function codeOf(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  if (error instanceof Error) return error.message
  return String(error)
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

function leaseOf(browser: BrowserRuntime): LeaseView {
  return (browser as unknown as { lease: LeaseView }).lease
}

function entryOf(h: Harness, tab: string): LeaseEntry | undefined {
  return h.lease.entries.get(leaseKey(PROVIDER, tab))
}

function fault(h: Harness, id: string, detail: string): void {
  const key = `${h.scenario}|${id}|${detail}`
  if (h.seen.has(key)) return
  h.seen.add(key)
  h.faults.push({ id, detail, scenario: h.scenario })
}

function snapStructural(h: Harness): string {
  const tabs = h.tabIds.map(tab => {
    const entry = entryOf(h, tab)
    return entry === undefined
      ? `${tab}:absent`
      : `${tab}:${entry.state}:${entry.ownerId ?? '-'}:${entry.generation}:${entry.activeCalls}:${entry.handoffHash ? 'code' : '-'}`
  })
  return tabs.join(',')
}

async function mount(tabIds: string[]): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(BrowserRuntime, { provider: PROVIDER, reuseOwnTabOnOpen: false, maxOwnedTabs: 8 })
  const browser = ctx.browser
  const h: Harness = {
    browser,
    tabIds,
    calls: new Map(),
    waiting: Object.fromEntries(tabIds.map(id => [id, []])),
    codes: new Map(),
    closing: Object.fromEntries(tabIds.map(id => [id, false])),
    closeGates: new Map(),
    closePromises: new Map(),
    closeSnap: {},
    depth: Object.fromEntries(tabIds.map(id => [id, 0])),
    sessions: new Map(),
    forceId: undefined,
    seq: 0,
    faults: [],
    seen: new Set(),
    scenario: '',
    justDispatched: [],
    lease: leaseOf(browser),
  }
  const provider: BrowserProvider = {
    id: PROVIDER,
    available: () => true,
    open: (request: BrowserOpenRequest) => {
      const id = h.forceId ?? `t${h.seq + 1}`
      h.forceId = undefined
      h.seq += 1
      const url = request.url ?? 'https://example.com/'
      h.sessions.set(id, { sessionId: id, url, title: 'T' })
      request.onCreated?.(id)
      return Promise.resolve({ id, url, title: 'T', epoch: 1 })
    },
    navigate: (request) => Promise.resolve({ id: request.sessionId, url: request.url ?? 'https://example.com/', title: 'T', epoch: 1 }),
    observe: (request) => Promise.resolve({
      kind: 'snapshot' as const,
      sessionId: request.sessionId,
      epoch: 1,
      url: 'https://example.com/',
      title: 'T',
      outline: '',
      refs: [],
      truncated: false,
      outlineLines: 0,
    }),
    tabs: (request: BrowserTabsRequest) => {
      if (request.kind === 'close') {
        h.closing[request.sessionId] = true
        const created = gate()
        h.closeGates.set(request.sessionId, created)
        return created.promise.then(() => {
          h.closing[request.sessionId] = false
          h.sessions.delete(request.sessionId)
          return { action: 'close' as const, sessionId: request.sessionId, tabs: [...h.sessions.values()] }
        })
      }
      if (request.kind === 'list') return Promise.resolve({ action: 'list' as const, tabs: [...h.sessions.values()] })
      return Promise.resolve({ action: 'activate' as const, sessionId: request.sessionId, tabs: [...h.sessions.values()] })
    },
    mutate: (request) => Promise.resolve({
      kind: 'mutation' as const,
      sessionId: 'sessionId' in request ? request.sessionId : tabIds[0] ?? 't1',
      action: request.kind,
      epoch: 1,
      url: 'https://example.com/',
      title: 'T',
      navigated: false,
    }),
    execute: (request, signal) => {
      const rec = h.waiting[request.sessionId]?.shift()
      if (rec === undefined) {
        fault(h, 'unexpected-dispatch', request.sessionId)
        return Promise.reject(new Error(`unexpected dispatch ${request.sessionId}`))
      }
      rec.dispatched += 1
      rec.entered = true
      rec.phase = 'running'
      h.justDispatched.push(rec.id)
      h.depth[request.sessionId] = (h.depth[request.sessionId] ?? 0) + 1
      if ((h.depth[request.sessionId] ?? 0) > 1) fault(h, 'queue-overlap', request.sessionId)
      if (h.closing[request.sessionId] === true) fault(h, 'close-overlaps-call', `${rec.id}@${request.sessionId}`)
      const current = entryOf(h, request.sessionId)
      if (rec.abortedBeforeGrant) fault(h, 'aborted-dispatch', rec.id)
      if (rec.genAtBegin !== null && current !== undefined && rec.genAtBegin !== current.generation) {
        fault(h, 'stale-generation-dispatch', `${rec.id}:${rec.genAtBegin}->${current.generation}`)
      }
      if (current?.ownerId !== undefined && current.ownerId !== rec.owner) fault(h, 'foreign-dispatch', `${rec.id}->${current.ownerId}`)
      const created = gate()
      rec.gate = created
      if (signal !== undefined) {
        const reject = () => created.reject(signal.reason ?? new Error('cancel'))
        if (signal.aborted) reject()
        else signal.addEventListener('abort', reject, { once: true })
      }
      return created.promise.then(() => ({
        kind: 'execute' as const,
        sessionId: request.sessionId,
        method: request.method,
        epoch: 1,
        url: 'https://example.com/',
        navigated: false,
      })).finally(() => {
        h.depth[request.sessionId] = Math.max(0, (h.depth[request.sessionId] ?? 1) - 1)
      })
    },
    console: (request) => Promise.resolve({
      kind: 'console' as const, sessionId: request.sessionId, entries: [], buffered: 0, truncated: false,
      replayTruncated: false, document: 0, earlierDocuments: 0, truncatedByBudget: false,
    }),
    network: (request) => Promise.resolve({ kind: 'network' as const, sessionId: request.sessionId, action: request.kind, requests: [] }),
    locate: (request) => Promise.resolve({
      kind: 'locate' as const, sessionId: request.sessionId, epoch: 1, ref: request.ref, x: 0, y: 0, width: 1, height: 1,
      centered: false, scrollRequested: false, inViewport: true,
    }),
    revalidate: (request) => Promise.resolve({ kind: 'revalidate' as const, sessionId: request.sessionId, epoch: 1, restored: [], failed: [] }),
    invalidateSession: () => undefined,
    close: (sessionId: string) => {
      h.closing[sessionId] = true
      const created = gate()
      h.closeGates.set(sessionId, created)
      return created.promise.then(() => undefined).finally(() => {
        h.closing[sessionId] = false
        h.sessions.delete(sessionId)
      })
    },
  }
  browser.registerProvider(provider)
  for (const [index, tab] of tabIds.entries()) {
    h.forceId = tab
    const owner = index === 0 ? 'A' : 'B'
    await browser.open({ url: `https://example.com/${tab}` }, { ownerId: owner })
  }
  return h
}

function inspect(h: Harness): void {
  for (const tab of h.tabIds) {
    const entry = entryOf(h, tab)
    if (entry !== undefined && entry.activeCalls < 0) fault(h, 'negative-active', tab)
    const live = [...h.calls.values()].filter(call => call.tab === tab && call.entered && !call.finished)
    if (entry === undefined) {
      if (live.length > 0) fault(h, 'inflight-unaccounted', `${tab}:${live.map(call => call.id).join('+')}`)
      continue
    }
    if (entry.state === 'held' && entry.ownerId === undefined) fault(h, 'held-without-owner', tab)
    if (entry.state !== 'held' && entry.ownerId !== undefined) fault(h, 'owner-while-not-held', `${tab}:${entry.state}`)
    const sameGen = live.filter(call => call.genAtBegin === entry.generation)
    if (entry.activeCalls !== sameGen.length) {
      fault(h, 'active-mismatch', `${tab}:count=${entry.activeCalls},live=${sameGen.length}`)
    }
  }
  for (const call of h.calls.values()) {
    if (call.abortedBeforeGrant && call.dispatched > 0) fault(h, 'aborted-dispatch', call.id)
  }
  const quiescent = [...h.calls.values()].every(call => call.finished) && !Object.values(h.closing).some(Boolean)
  if (quiescent && h.calls.size > 0) {
    for (const tab of h.tabIds) {
      const entry = entryOf(h, tab)
      if (entry !== undefined && entry.activeCalls !== 0) fault(h, 'active-leak', `${tab}:${entry.activeCalls}`)
    }
    const tails = (h.browser as unknown as { tabCalls: { tails: Map<string, Promise<void>> } }).tabCalls.tails
    if (tails.size > 0) fault(h, 'queue-tail-leak', String(tails.size))
  }
}

function observe(h: Harness): { tabs: Record<string, { phase: string, owner: string | null, active: number, closing: boolean }>, calls: Record<string, { status: string, dispatched: boolean }> } {
  const tabs: Record<string, { phase: string, owner: string | null, active: number, closing: boolean }> = {}
  for (const tab of h.tabIds) {
    const entry = entryOf(h, tab)
    tabs[tab] = entry === undefined
      ? { phase: 'absent', owner: null, active: 0, closing: h.closing[tab] === true }
      : { phase: entry.state, owner: entry.ownerId ?? null, active: entry.activeCalls, closing: h.closing[tab] === true }
  }
  const calls: Record<string, { status: string, dispatched: boolean }> = {}
  for (const call of h.calls.values()) {
    const status = call.phase === 'running' ? 'running' : call.phase === 'queued' ? 'queued' : call.phase === 'done' ? 'done' : 'failed'
    calls[call.id] = { status, dispatched: call.dispatched > 0 }
  }
  return { tabs, calls }
}

function modelShape(h: Harness): ModelState {
  const observed = observe(h)
  const calls: ModelState['calls'] = {}
  const queue: Record<string, string[]> = {}
  for (const tab of h.tabIds) queue[tab] = []
  for (const call of h.calls.values()) {
    const status = call.phase === 'running' ? 'running' : call.phase === 'queued' ? 'queued' : call.phase === 'done' ? 'done' : 'failed'
    calls[call.id] = { id: call.id, owner: call.owner, tab: call.tab, status, dispatched: call.dispatched > 0 }
    if (status === 'queued' || status === 'running') queue[call.tab]?.push(call.id)
  }
  for (const tab of h.tabIds) {
    const list = queue[tab] ?? []
    list.sort((left, right) => {
      const a = h.calls.get(left)
      const b = h.calls.get(right)
      if (a?.phase === 'running') return -1
      if (b?.phase === 'running') return 1
      return 0
    })
  }
  return {
    tabs: Object.fromEntries(h.tabIds.map(tab => {
      const row = observed.tabs[tab] ?? { phase: 'absent', owner: null, active: 0, closing: false }
      const entry = entryOf(h, tab)
      return [tab, { ...row, hasCode: entry?.handoffHash !== undefined }]
    })),
    calls,
    queue,
  }
}

async function perform(h: Harness, action: Action): Promise<{ error: string | null, dispatched: string[] }> {
  h.justDispatched = []
  const before = snapStructural(h)
  const tab = action.tab
  const others = h.tabIds.filter(id => id !== tab).map(id => `${id}:${snapOne(h, id)}`).join('|')
  try {
    if (action.type === 'exec' && action.call !== undefined && action.owner !== undefined && tab !== undefined) {
      await startExec(h, action.call, action.owner, tab)
    } else if (action.type === 'abort' && action.call !== undefined) {
      await abortCall(h, action.call)
    } else if (action.type === 'settle' && action.call !== undefined) {
      await settleCall(h, action.call, action.how === 'err')
    } else if (action.type === 'release' && action.owner !== undefined && tab !== undefined) {
      await h.browser.tabs({ kind: 'release', sessionId: tab }, { ownerId: action.owner })
    } else if (action.type === 'handoff' && action.owner !== undefined && tab !== undefined) {
      const result = await h.browser.tabs({ kind: 'handoff', sessionId: tab }, { ownerId: action.owner })
      if (result.handoffCode !== undefined) h.codes.set(tab, result.handoffCode)
    } else if (action.type === 'claim' && action.owner !== undefined && tab !== undefined) {
      const code = action.codeMatches === true ? h.codes.get(tab) : action.codeMatches === false ? 'wrong-code' : undefined
      await h.browser.tabs({
        kind: 'claim',
        sessionId: tab,
        ...code !== undefined ? { handoffCode: code } : {},
      }, { ownerId: action.owner })
    } else if (action.type === 'close-begin' && action.owner !== undefined && tab !== undefined) {
      let settled: string | null = null
      const promise = h.browser.close(tab, { ownerId: action.owner })
      h.closePromises.set(tab, promise)
      promise.then(() => { settled = 'ok' }, error => { settled = codeOf(error) })
      await flush()
      rememberClose(h, tab)
      if (settled !== null && settled !== 'ok') {
        noteCrossTab(h, tab, others)
        return { error: settled, dispatched: [...h.justDispatched] }
      }
    } else if (action.type === 'close-end' && tab !== undefined) {
      const created = h.closeGates.get(tab)
      const promise = h.closePromises.get(tab)
      if (created === undefined || promise === undefined) return { error: 'NOT_CLOSING', dispatched: [] }
      const replaced = closeReplaced(h, tab)
      if (action.how === 'err') created.reject(Object.assign(new Error('close failed'), { code: 'CLOSE_FAILED' }))
      else created.resolve()
      const result = await promise.then(() => null, error => codeOf(error))
      await flush()
      if (replaced !== undefined && entryOf(h, tab) === undefined) fault(h, 'close-forgets-new-holder', replaced)
      noteCrossTab(h, tab, others)
      return { error: result, dispatched: [...h.justDispatched] }
    } else if (action.type === 'reopen' && action.owner !== undefined && tab !== undefined) {
      h.forceId = tab
      await h.browser.open({ url: `https://example.com/${tab}/again` }, { ownerId: action.owner })
    } else if (action.type === 'tabs-close-begin' && action.owner !== undefined && tab !== undefined) {
      const promise = h.browser.tabs({ kind: 'close', sessionId: tab }, { ownerId: action.owner })
      h.closePromises.set(tab, promise)
      promise.catch(() => undefined)
      await flush()
      rememberClose(h, tab)
    } else {
      return { error: `bad action ${action.type}`, dispatched: [] }
    }
  } catch (error) {
    const after = snapStructural(h)
    if (before !== after && action.type !== 'close-end' && action.type !== 'reopen') {
      fault(h, 'threw-but-mutated', `${action.type}:${before}->${after}`)
    }
    noteCrossTab(h, tab, others)
    return { error: codeOf(error), dispatched: [...h.justDispatched] }
  }
  noteCrossTab(h, tab, others)
  const call = action.call !== undefined ? h.calls.get(action.call) : undefined
  const startError = action.type === 'exec' && call !== undefined && call.dispatched === 0 && call.finished ? call.err : null
  return { error: startError, dispatched: [...h.justDispatched] }
}

function rememberClose(h: Harness, tab: string): void {
  if (h.closing[tab] !== true) return
  const entry = entryOf(h, tab)
  if (entry === undefined) return
  h.closeSnap[tab] = { generation: entry.generation, owner: entry.ownerId }
}

function closeReplaced(h: Harness, tab: string): string | undefined {
  const snap = h.closeSnap[tab]
  const entry = entryOf(h, tab)
  if (snap === undefined || entry === undefined) return undefined
  if (entry.generation === snap.generation && entry.ownerId === snap.owner) return undefined
  return entry.ownerId ?? 'absent'
}

function snapOne(h: Harness, tab: string): string {
  const entry = entryOf(h, tab)
  if (entry === undefined) return 'absent'
  return `${entry.state}:${entry.ownerId ?? '-'}:${entry.generation}:${entry.activeCalls}`
}

function noteCrossTab(h: Harness, tab: string | undefined, before: string): void {
  if (tab === undefined || before.length === 0) return
  const after = h.tabIds.filter(id => id !== tab).map(id => `${id}:${snapOne(h, id)}`).join('|')
  if (before !== after) fault(h, 'cross-tab', `${tab}:${before}->${after}`)
}

async function startExec(h: Harness, id: string, owner: string, tab: string): Promise<void> {
  const rec: CallRec = {
    id,
    owner,
    tab,
    controller: new AbortController(),
    dispatched: 0,
    finished: false,
    entered: false,
    phase: 'pending',
    err: null,
    genAtBegin: entryOf(h, tab)?.generation ?? null,
    abortedBeforeGrant: false,
    gate: null,
    promise: Promise.resolve(),
  }
  h.calls.set(id, rec)
  ;(h.waiting[tab] ??= []).push(rec)
  const promise = h.browser.execute(
    { sessionId: tab, method: 'Runtime.evaluate', params: { expression: '1' } },
    { ownerId: owner },
    rec.controller.signal,
  )
  rec.promise = promise
  promise.then(
    () => {
      rec.finished = true
      rec.phase = 'done'
    },
    (error: unknown) => {
      rec.finished = true
      rec.phase = 'failed'
      rec.err = codeOf(error)
    },
  )
  await flush()
  if (rec.dispatched > 0) {
    rec.phase = 'running'
    rec.entered = true
  } else if (!rec.finished) {
    rec.phase = 'queued'
    rec.entered = true
  } else {
    const queue = h.waiting[tab] ?? []
    const at = queue.indexOf(rec)
    if (at >= 0) queue.splice(at, 1)
  }
}

async function abortCall(h: Harness, id: string): Promise<void> {
  const rec = h.calls.get(id)
  if (rec === undefined || rec.finished) return
  rec.abortedBeforeGrant = rec.dispatched === 0
  rec.controller.abort(Object.assign(new Error('cancel'), { code: 'ABORT' }))
  await Promise.race([rec.promise.catch(() => undefined), flush()])
  await flush()
  if (rec.finished && rec.dispatched === 0) {
    const queue = h.waiting[rec.tab] ?? []
    const at = queue.indexOf(rec)
    if (at >= 0) queue.splice(at, 1)
  }
}

async function settleCall(h: Harness, id: string, failed: boolean): Promise<void> {
  const rec = h.calls.get(id)
  if (rec?.gate === undefined || rec.gate === null || rec.gate.done) return
  if (failed) rec.gate.reject(Object.assign(new Error('op failed'), { code: 'OP_FAILED' }))
  else rec.gate.resolve()
  await rec.promise.catch(() => undefined)
  await flush()
}

interface StepContext {
  h: Harness
  model: ModelState
  compare: boolean
  act: (action: Action) => Promise<void>
}

async function act(ctx: StepContext, action: Action): Promise<void> {
  const predicted = ctx.compare ? applyModel(ctx.model, action) as { error: string | null, dispatched: string[] } : null
  const real = await perform(ctx.h, action)
  inspect(ctx.h)
  if (!ctx.compare || predicted === null) return
  const diff = diffStep(predicted, real, ctx.h)
  if (diff !== null) {
    if (!ctx.h.faults.some(item => item.scenario === ctx.h.scenario && item.id !== 'model-diff')) {
      fault(ctx.h, 'model-diff', `${JSON.stringify(action)} ${diff}`)
    }
    absorbModel(ctx.model, modelShape(ctx.h))
  }
}

function diffStep(
  predicted: { error: string | null, dispatched: string[] },
  real: { error: string | null, dispatched: string[] },
  h: Harness,
): string | null {
  if ((predicted.error ?? null) !== (real.error ?? null)) return `error model=${predicted.error} real=${real.error}`
  const left = [...predicted.dispatched].sort().join(',')
  const right = [...real.dispatched].sort().join(',')
  if (left !== right) return `dispatch model=${left} real=${right}`
  const modelView = viewModel(h.modelSafe())
  const realView = observe(h)
  for (const tab of h.tabIds) {
    const want = modelView.tabs[tab]
    const got = realView.tabs[tab]
    if (want === undefined || got === undefined) continue
    if (want.phase !== got.phase || want.owner !== got.owner || want.active !== got.active || want.closing !== got.closing) {
      return `tab ${tab} model=${JSON.stringify(want)} real=${JSON.stringify(got)}`
    }
  }
  return null
}

declare module '../src/browser/index.ts' {
  interface BrowserRuntime {
    modelSafe?: never
  }
}

function attachModel(h: Harness, model: ModelState): void {
  (h as Harness & { modelSafe: () => ReturnType<typeof viewModel> }).modelSafe = () => viewModel(model)
}

async function runScenario(
  name: string,
  tabIds: string[],
  compare: boolean,
  body: (ctx: StepContext) => Promise<void>,
): Promise<Fault[]> {
  const h = await mount(tabIds)
  h.scenario = name
  const model = createModel(tabIds) as ModelState
  for (const [index, tab] of tabIds.entries()) {
    applyModel(model, { type: 'open', owner: index === 0 ? 'A' : 'B', tab })
  }
  attachModel(h, model)
  const ctx: StepContext = { h, model, compare, act: action => act(ctx, action) }
  await body(ctx)
  inspect(h)
  return h.faults
}

async function runPassing(): Promise<Fault[]> {
  const faults: Fault[] = []
  faults.push(...await runScenario('serial', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
    await ctx.act({ type: 'settle', call: 'c2', how: 'ok' })
  }))
  faults.push(...await runScenario('abort-queued', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'abort', call: 'c2' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
  }))
  faults.push(...await runScenario('cancel-unblocks', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'abort', call: 'c2' })
    await ctx.act({ type: 'exec', call: 'c3', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
    const third = ctx.h.calls.get('c3')
    if (third?.dispatched !== 1) fault(ctx.h, 'cancel-stuck-successor', 'c3')
    await ctx.act({ type: 'settle', call: 'c3', how: 'ok' })
  }))
  faults.push(...await runScenario('multi-cancel', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c3', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'abort', call: 'c2' })
    await ctx.act({ type: 'abort', call: 'c3' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
  }))
  faults.push(...await runScenario('head-throws', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'abort', call: 'c2' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'err' })
  }))
  faults.push(...await runScenario('busy-release', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'release', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'handoff', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'close-begin', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
    await ctx.act({ type: 'release', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'claim', owner: 'B', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
  }))
  faults.push(...await runScenario('two-tabs', ['t1', 't2'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'B', tab: 't2' })
    await ctx.act({ type: 'release', owner: 'A', tab: 't2' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'err' })
    await ctx.act({ type: 'settle', call: 'c2', how: 'ok' })
  }))
  faults.push(...await runScenario('late-settle-after-abort', ['t1'], true, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'abort', call: 'c1' })
    const rec = ctx.h.calls.get('c1')
    rec?.gate?.resolve()
    await flush()
    inspect(ctx.h)
  }))
  faults.push(...await runScenario('handoff-once', ['t1'], true, async ctx => {
    await ctx.act({ type: 'handoff', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'claim', owner: 'B', tab: 't1', codeMatches: false })
    await ctx.act({ type: 'claim', owner: 'B', tab: 't1', codeMatches: true })
    await ctx.act({ type: 'claim', owner: 'C' as 'A', tab: 't1', codeMatches: true })
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'B', tab: 't1' })
    await ctx.act({ type: 'settle', call: 'c2', how: 'ok' })
  }))
  faults.push(...await runScenario('other-owner-recheck', ['t1'], false, async ctx => {
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    ctx.h.lease.entries.delete(leaseKey(PROVIDER, 't1'))
    const registry = ctx.h.lease as unknown as TabLeaseRegistry
    registry.register(PROVIDER, 't1', 'B')
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
    const second = ctx.h.calls.get('c2')
    if (second !== undefined && second.dispatched > 0) fault(ctx.h, 'foreign-dispatch', 'c2')
  }))
  return faults
}

async function runKnown(): Promise<Fault[]> {
  const faults: Fault[] = []
  faults.push(...await runScenario('close-window', ['t1'], false, async ctx => {
    await ctx.act({ type: 'close-begin', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'close-end', tab: 't1', how: 'ok' })
    if (entryOf(ctx.h, 't1') !== undefined) fault(ctx.h, 'close-left-record', 'close-window')
  }))
  faults.push(...await runScenario('close-then-claim', ['t1'], false, async ctx => {
    await ctx.act({ type: 'close-begin', owner: 'A', tab: 't1' })
    const released = await perform(ctx.h, { type: 'release', owner: 'A', tab: 't1' })
    if (released.error !== 'BROWSER_TAB_BUSY') fault(ctx.h, 'closing-not-refused', `release:${released.error}`)
    const handed = await perform(ctx.h, { type: 'handoff', owner: 'A', tab: 't1' })
    if (handed.error !== 'BROWSER_TAB_BUSY') fault(ctx.h, 'closing-not-refused', `handoff:${handed.error}`)
    const claimed = await perform(ctx.h, { type: 'claim', owner: 'B', tab: 't1' })
    if (claimed.error !== 'BROWSER_TAB_BUSY') fault(ctx.h, 'closing-not-refused', `claim:${claimed.error}`)
    const replaced = closeReplaced(ctx.h, 't1')
    await ctx.act({ type: 'close-end', tab: 't1', how: 'ok' })
    if (replaced !== undefined && entryOf(ctx.h, 't1') === undefined) fault(ctx.h, 'close-forgets-new-holder', replaced)
    if (entryOf(ctx.h, 't1') !== undefined) fault(ctx.h, 'close-left-record', 'close-then-claim')
  }))
  faults.push(...await runScenario('close-settle-without-reuse', ['t1'], false, async ctx => {
    await ctx.act({ type: 'close-begin', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'close-end', tab: 't1', how: 'ok' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
    if ((ctx.h.calls.get('c2')?.dispatched ?? 0) > 0) fault(ctx.h, 'stale-generation-dispatch', 'without-reuse')
  }))
  faults.push(...await runScenario('tabs-close-window', ['t1'], false, async ctx => {
    await ctx.act({ type: 'tabs-close-begin', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'close-end', tab: 't1', how: 'ok' })
    if (entryOf(ctx.h, 't1') !== undefined) fault(ctx.h, 'close-left-record', 'tabs-close-window')
  }))
  faults.push(...await runScenario('reuse-after-close', ['t1'], false, async ctx => {
    await ctx.act({ type: 'close-begin', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c1', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'exec', call: 'c2', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'close-end', tab: 't1', how: 'ok' })
    await ctx.act({ type: 'reopen', owner: 'A', tab: 't1' })
    await ctx.act({ type: 'settle', call: 'c1', how: 'ok' })
  }))
  faults.push(...await handoffFamily())
  return faults
}

async function handoffFamily(): Promise<Fault[]> {
  const notes: string[] = []
  const clock = {
    time: 0,
    seq: 0,
    timers: new Map<number, { at: number, callback: () => void }>(),
    now() { return this.time },
    setTimer(callback: () => void, delayMs: number) {
      const id = ++this.seq
      this.timers.set(id, { at: this.time + delayMs, callback })
      return id
    },
    clearTimer(handle: unknown) { this.timers.delete(handle as number) },
    advance(ms: number) {
      this.time += ms
      for (let guard = 0; guard < 20; guard += 1) {
        const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.time)
        if (due.length === 0) return
        for (const [id, timer] of due) {
          this.timers.delete(id)
          timer.callback()
        }
      }
    },
  }
  const registry = new TabLeaseRegistry({ idleMs: 1_000, handoffTtlMs: 100, clock })
  registry.onRelease((_provider, target, reason) => { notes.push(`${target}:${reason}`) })
  registry.register(PROVIDER, 't1', 'A')
  registry.adoptChild(PROVIDER, 't2', 't1')
  registry.handoff(PROVIDER, 't1', 'A')
  clock.advance(100)
  const faults: Fault[] = []
  const counts = new Map<string, number>()
  for (const note of notes) counts.set(note, (counts.get(note) ?? 0) + 1)
  for (const [note, count] of counts) {
    if (count > 1) faults.push({ id: 'handoff-family-double-retire', detail: `${note} x${count}`, scenario: 'handoff-family' })
  }
  if (notes.length !== 2) {
    faults.push({ id: 'handoff-family-double-retire', detail: notes.join(','), scenario: 'handoff-family' })
  }
  return faults
}

interface SearchStats {
  states: number
  transitions: number
  depth: number
  faults: Fault[]
}

function exploreLease(depth: number, maxStates: number, owners: string[]): SearchStats {
  const tabs = ['t1', 't2']
  const seen = new Set<string>()
  const queue: Action[][] = [[]]
  let states = 0
  let transitions = 0
  const faults: Fault[] = []
  const noticed = new Set<string>()
  while (queue.length > 0 && states < maxStates) {
    const path = queue.shift()
    if (path === undefined) break
    const world = replayLease(path)
    if (world === null) continue
    if (world.faults.length > 0) {
      for (const item of world.faults) {
        if (noticed.has(item.id)) continue
        noticed.add(item.id)
        faults.push({ ...item, detail: `${item.detail} :: ${labelPath(path)}` })
      }
      if (world.faults.some(item => !KNOWN_FAULTS.has(item.id))) continue
    }
    const fingerprint = world.fingerprint
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    states += 1
    if (path.length >= depth) continue
    for (const action of leaseActions(world, owners, tabs)) {
      transitions += 1
      queue.push([...path, action])
    }
  }
  return { states, transitions, depth, faults }
}

interface LeaseWorld {
  fingerprint: string
  faults: Fault[]
  held: Record<string, { state: string, owner: string | null, active: number, generation: number }>
  outstanding: Array<{ tab: string, generation: number }>
  hasChild: boolean
}

function replayLease(path: Action[]): LeaseWorld | null {
  const notes: string[] = []
  const clock = {
    time: 0,
    seq: 0,
    timers: new Map<number, { at: number, callback: () => void }>(),
    now() { return this.time },
    setTimer(callback: () => void, delayMs: number) {
      const id = ++this.seq
      this.timers.set(id, { at: this.time + delayMs, callback })
      return id
    },
    clearTimer(handle: unknown) { this.timers.delete(handle as number) },
    advance(ms: number) {
      this.time += ms
      notes.length = 0
      for (let guard = 0; guard < 20; guard += 1) {
        const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.time)
        if (due.length === 0) return
        for (const [id, timer] of due) {
          this.timers.delete(id)
          timer.callback()
        }
      }
    },
  }
  const registry = new TabLeaseRegistry({ idleMs: 1_000, handoffTtlMs: 200, clock })
  registry.onRelease((_provider, target, reason) => { notes.push(`${target}:${reason}`) })
  const outstanding: Array<{ tab: string, generation: number }> = []
  const faults: Fault[] = []
  let code = ''
  for (const action of path) {
    notes.length = 0
    try {
      if (action.type === 'register' && action.owner !== undefined && action.tab !== undefined) registry.register(PROVIDER, action.tab, action.owner)
      else if (action.type === 'adopt' && action.tab !== undefined) registry.adoptChild(PROVIDER, action.tab, 't1')
      else if (action.type === 'begin' && action.owner !== undefined && action.tab !== undefined) {
        outstanding.push({ tab: action.tab, generation: registry.beginCall(PROVIDER, action.tab, action.owner) })
      } else if (action.type === 'end' && action.tab !== undefined) {
        const found = outstanding.findIndex(item => item.tab === action.tab)
        const item = found >= 0 ? outstanding.splice(found, 1)[0] : undefined
        if (item !== undefined) {
          const before = registry['entries'].get(leaseKey(PROVIDER, action.tab)) as LeaseEntry | undefined
          const beforeActive = before?.activeCalls
          const beforeGen = before?.generation
          registry.endCall(PROVIDER, action.tab, item.generation)
          const after = registry['entries'].get(leaseKey(PROVIDER, action.tab)) as LeaseEntry | undefined
          if (before !== undefined && beforeGen !== item.generation && beforeActive !== after?.activeCalls) {
            faults.push({ id: 'stale-end-dropped-count', detail: action.tab, scenario: 'lease-search' })
          }
        }
      } else if (action.type === 'release' && action.owner !== undefined && action.tab !== undefined) registry.release(PROVIDER, action.tab, action.owner)
      else if (action.type === 'handoff' && action.owner !== undefined && action.tab !== undefined) code = registry.handoff(PROVIDER, action.tab, action.owner)
      else if (action.type === 'claim' && action.owner !== undefined && action.tab !== undefined) {
        registry.claim(PROVIDER, action.tab, action.owner, action.codeMatches === true ? code : action.codeMatches === false ? 'nope' : undefined)
      } else if (action.type === 'forget' && action.tab !== undefined) registry.forget(PROVIDER, action.tab)
      else if (action.type === 'advance') clock.advance(action.how === 'handoff' ? 200 : 1_000)
    } catch {
      // 拒绝是正常结果，状态不应被非法操作改掉；结构指纹会接住后续差异。
    }
    const counts = new Map<string, number>()
    for (const note of notes) counts.set(note, (counts.get(note) ?? 0) + 1)
    for (const [note, count] of counts) {
      if (count > 1) faults.push({ id: 'handoff-family-double-retire', detail: note, scenario: 'lease-search' })
    }
    for (const [key, entry] of registry['entries'] as Map<string, LeaseEntry>) {
      if (entry.activeCalls < 0) faults.push({ id: 'negative-active', detail: key, scenario: 'lease-search' })
      if (entry.state === 'held' && entry.ownerId === undefined) faults.push({ id: 'held-without-owner', detail: key, scenario: 'lease-search' })
    }
  }
  const held: LeaseWorld['held'] = {}
  for (const tab of ['t1', 't2']) {
    const entry = registry['entries'].get(leaseKey(PROVIDER, tab)) as LeaseEntry | undefined
    held[tab] = entry === undefined
      ? { state: 'absent', owner: null, active: 0, generation: 0 }
      : { state: entry.state, owner: entry.ownerId ?? null, active: entry.activeCalls, generation: entry.generation }
  }
  const fingerprint = JSON.stringify({
    held: Object.fromEntries(Object.entries(held).map(([tab, row]) => [tab, `${row.state}:${row.owner}:${row.active}:g${row.generation}`])),
    outstanding: outstanding.map(item => `${item.tab}:g${item.generation}`).sort(),
  })
  return { fingerprint, faults, held, outstanding, hasChild: held.t2?.state !== 'absent' }
}

function leaseActions(world: LeaseWorld, owners: string[], tabs: string[]): Action[] {
  const actions: Action[] = []
  for (const tab of tabs) {
    const row = world.held[tab]
    if (row === undefined) continue
    if (row.state === 'absent' && (tab === 't1' || world.hasChild || tab === 't2')) {
      if (tab === 't2' && world.held.t1?.state === 'absent') continue
      for (const owner of owners) {
        if (tab === 't2' && world.held.t1?.state !== 'absent' && row.state === 'absent' && !world.hasChild) {
          actions.push({ type: 'adopt', tab })
          break
        }
        if (tab === 't1' || row.state === 'absent') actions.push({ type: 'register', owner, tab })
      }
    }
    if (row.state === 'held' && row.owner !== null && world.outstanding.filter(item => item.tab === tab).length < 2) {
      actions.push({ type: 'begin', owner: row.owner, tab })
      actions.push({ type: 'release', owner: row.owner, tab })
      actions.push({ type: 'handoff', owner: row.owner, tab })
    }
    if (row.state !== 'absent') actions.push({ type: 'forget', tab })
    if (row.state === 'available') for (const owner of owners) actions.push({ type: 'claim', owner, tab })
    if (row.state === 'handoff') {
      for (const owner of owners) {
        actions.push({ type: 'claim', owner, tab, codeMatches: true })
        actions.push({ type: 'claim', owner, tab, codeMatches: false })
      }
    }
  }
  if (world.outstanding.length > 0) actions.push({ type: 'end', tab: world.outstanding[0]?.tab })
  actions.push({ type: 'advance', how: 'idle' })
  actions.push({ type: 'advance', how: 'handoff' })
  return actions
}

function labelPath(path: Action[]): string {
  return path.map(action => `${action.type}${action.owner ? ':' + action.owner : ''}${action.tab ? '@' + action.tab : ''}${action.call ? '#' + action.call : ''}${action.how ? ':' + action.how : ''}${action.codeMatches === false ? ':bad' : ''}`).join(' > ')
}

async function exploreBrowser(depth: number, maxStates: number, tabs: string[], maxExecs: number): Promise<SearchStats & { sequences: number }> {
  const seen = new Set<string>()
  const queue: Action[][] = [[]]
  let states = 0
  let transitions = 0
  let sequences = 0
  const faults: Fault[] = []
  const noticed = new Set<string>()
  while (queue.length > 0 && states < maxStates && sequences < maxStates * 20) {
    const path = queue.shift()
    if (path === undefined) break
    sequences += 1
    const h = await mount(tabs)
    h.scenario = 'browser-search'
    let failed = false
    for (const action of path) {
      await perform(h, action)
      inspect(h)
      if (h.faults.some(item => !KNOWN_FAULTS.has(item.id))) {
        failed = true
        break
      }
    }
    for (const item of h.faults) {
      if (noticed.has(item.id)) continue
      noticed.add(item.id)
      faults.push({ ...item, detail: `${item.detail} :: ${labelPath(path)}` })
    }
    if (failed) continue
    const fingerprint = `${snapStructural(h)}|closing=${h.tabIds.map(tab => h.closing[tab] ? 1 : 0).join('')}|${[...h.calls.values()].map(call => `${call.phase}:${call.dispatched}`).join(',')}`
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    states += 1
    if (path.length >= depth) continue
    const next = browserActions(h, path.filter(action => action.type === 'exec').length, maxExecs)
    for (const action of next) {
      transitions += 1
      queue.push([...path, action])
    }
  }
  return { states, transitions, depth, faults, sequences }
}

function browserActions(h: Harness, execs: number, maxExecs: number): Action[] {
  const actions: Action[] = []
  const owners = ['A', 'B', 'C']
  for (const tab of h.tabIds) {
    const entry = entryOf(h, tab)
    for (const owner of owners) {
      if (execs < maxExecs && entry?.state === 'held' && entry.ownerId === owner) actions.push({ type: 'exec', call: `c${execs}`, owner, tab })
      if (entry?.state === 'held' && entry.ownerId === owner) {
        actions.push({ type: 'release', owner, tab })
        actions.push({ type: 'handoff', owner, tab })
        if (h.closing[tab] !== true) {
          actions.push({ type: 'close-begin', owner, tab })
          actions.push({ type: 'tabs-close-begin', owner, tab })
        }
      }
      if (entry?.state === 'available') actions.push({ type: 'claim', owner, tab })
      if (entry?.state === 'handoff') {
        actions.push({ type: 'claim', owner, tab, codeMatches: true })
        actions.push({ type: 'claim', owner, tab, codeMatches: false })
      }
      if (entry === undefined && h.closing[tab] !== true) actions.push({ type: 'reopen', owner, tab })
    }
    if (h.closing[tab] === true) actions.push({ type: 'close-end', tab, how: 'ok' })
  }
  for (const call of h.calls.values()) {
    if (call.finished) continue
    if (call.phase === 'queued') actions.push({ type: 'abort', call: call.id })
    if (call.phase === 'running') {
      actions.push({ type: 'settle', call: call.id, how: 'ok' })
      actions.push({ type: 'abort', call: call.id })
    }
  }
  return actions
}

async function randomWalks(count: number, steps: number, seed: number, tabs: string[], maxExecs: number): Promise<{ faults: Fault[], trials: number, seed: number }> {
  const random = mulberry32(seed)
  const faults: Fault[] = []
  const noticed = new Set<string>()
  for (let trial = 0; trial < count; trial += 1) {
    const h = await mount(tabs)
    h.scenario = `random-${seed}-${trial}`
    const path: Action[] = []
    for (let index = 0; index < steps; index += 1) {
      const options = browserActions(h, path.filter(action => action.type === 'exec').length, maxExecs)
      if (options.length === 0) break
      const action = options[Math.floor(random() * options.length)]
      if (action === undefined) break
      path.push(action)
      await perform(h, action)
      inspect(h)
      if (h.faults.length > 0) break
    }
    for (const item of h.faults) {
      if (noticed.has(item.id)) continue
      noticed.add(item.id)
      const shrunk = await shrink(path, item.id, tabs)
      faults.push({ ...item, detail: `${item.detail} :: ${labelPath(shrunk)}` })
    }
  }
  return { faults, trials: count, seed }
}

async function shrink(path: Action[], id: string, tabs: string[]): Promise<Action[]> {
  let current = path
  let index = 0
  while (index < current.length && current.length > 1) {
    const trial = current.filter((_action, at) => at !== index)
    const h = await mount(tabs)
    h.scenario = 'shrink'
    for (const action of trial) {
      await perform(h, action)
      inspect(h)
      if (h.faults.some(item => item.id === id)) break
    }
    if (h.faults.some(item => item.id === id)) current = trial
    else index += 1
    if (current.length > 12) break
  }
  return current
}

const MUTATIONS: Record<string, string> = {
  'no-gen-check': 'stale-end-dropped-count',
  'ignore-family-busy': 'family-busy-ignored',
  'idle-releases-busy': 'idle-released-busy',
  'ignore-abort': 'aborted-dispatch',
  'stuck-cancel': 'cancel-stuck-successor',
  'skip-endcall': 'active-leak',
  'parallel-queue': 'queue-overlap',
  'no-recheck': 'foreign-dispatch',
}

function installMutation(id: string): void {
  const leaseProto = TabLeaseRegistry.prototype as unknown as {
    endCall: (providerId: string, targetId: string, generation: number) => void
    assertFamilyIdle: (key: string, action: string) => void
    familyBusy: (key: string) => boolean
    entries: Map<string, LeaseEntry>
  }
  const queueProto = TabCallQueue.prototype as unknown as {
    acquire: (key: string, signal?: AbortSignal) => (() => void) | Promise<() => void>
  }
  if (id === 'no-gen-check') {
    const original = leaseProto.endCall
    leaseProto.endCall = function (this: { entries: Map<string, LeaseEntry> }, providerId: string, targetId: string, generation: number) {
      const entry = this.entries.get(leaseKey(providerId, targetId))
      const saved = entry?.generation
      if (entry !== undefined && saved !== generation) entry.generation = generation
      original.call(this, providerId, targetId, generation)
      if (entry !== undefined && saved !== undefined && entry.generation === generation) entry.generation = saved
    }
  } else if (id === 'ignore-family-busy') {
    leaseProto.assertFamilyIdle = function (this: { entries: Map<string, LeaseEntry>, assertIdle: (entry: LeaseEntry, targetId: string, action: string) => void }, key: string, action: string) {
      const member = this.entries.get(key)
      if (member !== undefined) this.assertIdle(member, key, action)
    }
  } else if (id === 'idle-releases-busy') {
    leaseProto.familyBusy = () => false
  } else if (id === 'ignore-abort') {
    const original = queueProto.acquire
    queueProto.acquire = function (this: TabCallQueue, key: string) {
      return original.call(this, key, undefined)
    }
  } else if (id === 'stuck-cancel') {
    queueProto.acquire = function (this: { tails: Map<string, Promise<void>> }, key: string, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const pending = this.tails.get(key)
      const previous = pending ?? Promise.resolve()
      let release!: () => void
      const finished = new Promise<void>(resolve => { release = resolve })
      const tail = previous.then(() => finished)
      this.tails.set(key, tail)
      if (pending === undefined) return release
      return previous.then(() => {
        if (signal?.aborted) throw signal.reason
        return release
      })
    }
  } else if (id === 'skip-endcall') {
    leaseProto.endCall = () => undefined
  } else if (id === 'parallel-queue') {
    queueProto.acquire = () => {
      let release!: () => void
      new Promise<void>(resolve => { release = resolve })
      return release
    }
  } else if (id === 'no-recheck') {
    const lease = TabLeaseRegistry.prototype as unknown as {
      entries: Map<string, LeaseEntry>
      assertHeld: (providerId: string, targetId: string, ownerId: string) => number
    }
    const originalAssert = lease.assertHeld
    // 出队后不再核对主人：只要记录还在持有态就放行。旧调用会打进新主人的页面。
    lease.assertHeld = function (this: { entries: Map<string, LeaseEntry> }, providerId: string, targetId: string, ownerId: string) {
      const entry = this.entries.get(leaseKey(providerId, targetId))
      if (entry?.state === 'held') return entry.generation
      return originalAssert.call(this, providerId, targetId, ownerId)
    }
  }
}

async function mutationProbe(id: string): Promise<{ caught: boolean, detail: string }> {
  const expected = MUTATIONS[id]
  if (expected === undefined) return { caught: false, detail: 'unknown mutation' }
  installMutation(id)
  if (id === 'no-gen-check') {
    const registry = new TabLeaseRegistry({ idleMs: 1_000, handoffTtlMs: 1_000, clock: { now: () => 0, setTimer: () => 1, clearTimer: () => undefined } })
    registry.register(PROVIDER, 't1', 'A')
    const stale = registry.beginCall(PROVIDER, 't1', 'A')
    registry.forget(PROVIDER, 't1')
    registry.register(PROVIDER, 't1', 'B')
    const fresh = registry.beginCall(PROVIDER, 't1', 'B')
    registry.endCall(PROVIDER, 't1', stale)
    let busy = true
    try { registry.release(PROVIDER, 't1', 'B') ; busy = false } catch { busy = true }
    registry.endCall(PROVIDER, 't1', fresh)
    const caught = !busy
    return { caught, detail: caught ? expected : 'stale endCall still refused release' }
  }
  if (id === 'ignore-family-busy') {
    const registry = new TabLeaseRegistry({ idleMs: 1_000, handoffTtlMs: 1_000, clock: { now: () => 0, setTimer: () => 1, clearTimer: () => undefined } })
    registry.register(PROVIDER, 't1', 'A')
    registry.adoptChild(PROVIDER, 't2', 't1')
    registry.beginCall(PROVIDER, 't2', 'A')
    let released = false
    try { registry.release(PROVIDER, 't1', 'A'); released = true } catch { released = false }
    return { caught: released, detail: released ? expected : 'parent release still busy' }
  }
  if (id === 'idle-releases-busy') {
    const clock = {
      time: 0,
      now() { return this.time },
      setTimer: () => 1,
      clearTimer: () => undefined,
    }
    const registry = new TabLeaseRegistry({ idleMs: 50, handoffTtlMs: 50, clock })
    registry.register(PROVIDER, 't1', 'A')
    registry.beginCall(PROVIDER, 't1', 'A')
    clock.time = 51
    registry.view(PROVIDER, 't1')
    const entry = (registry as unknown as { entries: Map<string, LeaseEntry> }).entries.get(leaseKey(PROVIDER, 't1'))
    const released = entry?.state !== 'held'
    return { caught: released, detail: released ? expected : `state=${entry?.state}` }
  }
  const h = await mount(['t1'])
  h.scenario = `mutation-${id}`
  if (id === 'ignore-abort' || id === 'stuck-cancel') {
    await startExec(h, 'c1', 'A', 't1')
    await startExec(h, 'c2', 'A', 't1')
    if (id === 'stuck-cancel') await startExec(h, 'c3', 'A', 't1')
    await abortCall(h, 'c2')
    if (id === 'stuck-cancel') await abortCall(h, 'c2')
    await settleCall(h, 'c1', false)
    if (id === 'ignore-abort') {
      const caught = (h.calls.get('c2')?.dispatched ?? 0) > 0
      return { caught, detail: caught ? expected : 'aborted call stayed undispatched' }
    }
    const third = h.calls.get('c3')
    const caught = third !== undefined && third.dispatched === 0 && !third.finished
    return { caught, detail: caught ? expected : `c3 phase=${third?.phase} dispatched=${third?.dispatched}` }
  }
  if (id === 'skip-endcall') {
    await startExec(h, 'c1', 'A', 't1')
    await settleCall(h, 'c1', false)
    const entry = entryOf(h, 't1')
    const caught = (entry?.activeCalls ?? 0) !== 0
    return { caught, detail: caught ? expected : 'activeCalls returned to 0' }
  }
  if (id === 'parallel-queue') {
    await startExec(h, 'c1', 'A', 't1')
    await startExec(h, 'c2', 'A', 't1')
    const caught = (h.calls.get('c1')?.dispatched ?? 0) > 0 && (h.calls.get('c2')?.dispatched ?? 0) > 0
    return { caught, detail: caught ? expected : 'second call stayed queued' }
  }
  if (id === 'no-recheck') {
    await startExec(h, 'c1', 'A', 't1')
    await startExec(h, 'c2', 'A', 't1')
    h.lease.entries.delete(leaseKey(PROVIDER, 't1'))
    ;(h.lease as unknown as TabLeaseRegistry).register(PROVIDER, 't1', 'B')
    await settleCall(h, 'c1', false)
    const caught = (h.calls.get('c2')?.dispatched ?? 0) > 0
    return { caught, detail: caught ? expected : 'second call was refused' }
  }
  return { caught: false, detail: 'probe missing' }
}

function runChild(id: string): Promise<{ code: number, out: string }> {
  const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const script = fileURLToPath(import.meta.url)
  return new Promise(resolve => {
    const child = spawn(process.execPath, [tsx, script, '--mutation-probe'], {
      env: { ...process.env, TAB_LEASE_MUTATION: id },
      cwd: fileURLToPath(new URL('..', import.meta.url)),
    })
    let out = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    child.stderr.on('data', chunk => { out += String(chunk) })
    child.on('close', code => resolve({ code: code ?? 1, out }))
  })
}

function argsOf(argv: string[]): { deep: boolean, mutationsOnly: boolean, probe: boolean, random: number | undefined, seed: number } {
  return {
    deep: argv.includes('--deep'),
    mutationsOnly: argv.includes('--mutations'),
    probe: argv.includes('--mutation-probe'),
    random: (() => {
      const found = argv.find(arg => arg.startsWith('--random='))
      return found === undefined ? undefined : Number(found.slice('--random='.length))
    })(),
    seed: (() => {
      const found = argv.find(arg => arg.startsWith('--seed='))
      return found === undefined ? 20261218 : Number(found.slice('--seed='.length))
    })(),
  }
}

function printReport(report: Record<string, unknown>): void {
  console.log(JSON.stringify(report, null, 2))
}

async function main(): Promise<void> {
  const args = argsOf(process.argv.slice(2))
  if (args.probe) {
    const id = process.env.TAB_LEASE_MUTATION ?? ''
    const result = await mutationProbe(id)
    if (result.caught) {
      console.log(`MUTATION_CAUGHT ${id} ${result.detail}`)
      process.exit(0)
    }
    console.error(`MUTATION_MISSED ${id} ${result.detail}`)
    process.exit(1)
  }
  if (args.mutationsOnly) {
    const results = []
    for (const id of Object.keys(MUTATIONS)) {
      const child = await runChild(id)
      results.push({ id, caught: child.code === 0 && child.out.includes(`MUTATION_CAUGHT ${id}`), out: child.out.trim() })
    }
    const missed = results.filter(item => !item.caught)
    printReport({ mutations: results, missed: missed.map(item => item.id) })
    process.exit(missed.length === 0 ? 0 : 1)
  }

  const deep = args.deep
  const lease = exploreLease(deep ? 7 : 4, deep ? 8_000 : 3_000, deep ? ['A', 'B', 'C'] : ['A', 'B'])
  const passing = await runPassing()
  const known = await runKnown()
  const browser = await exploreBrowser(deep ? 6 : 3, deep ? 12_000 : 80, deep ? ['t1', 't2'] : ['t1'], deep ? 3 : 2)
  const random = await randomWalks(args.random ?? (deep ? 200 : 8), deep ? 12 : 6, args.seed, deep ? ['t1', 't2'] : ['t1'], deep ? 3 : 2)
  const mutationResults = []
  for (const id of Object.keys(MUTATIONS)) {
    const child = await runChild(id)
    mutationResults.push({ id, expected: MUTATIONS[id], caught: child.code === 0 && child.out.includes(`MUTATION_CAUGHT ${id}`), out: child.out.trim().split('\n').slice(-2).join(' ') })
  }

  const allFaults = [...passing, ...known, ...lease.faults, ...browser.faults, ...random.faults]
  const ids = [...new Set(allFaults.map(item => item.id))]
  const unknown = ids.filter(id => !KNOWN_FAULTS.has(id))
  const missingKnown = [...KNOWN_FAULTS].filter(id => !ids.includes(id))
  const missedMutations = mutationResults.filter(item => !item.caught).map(item => item.id)
  const elapsedMs = Math.round(performance.now() - startedAt)
  const report = {
    elapsedMs,
    knownFaults: [...KNOWN_FAULTS],
    observedFaultIds: ids,
    unknown,
    missingKnown,
    missedMutations,
    passingFaults: passing,
    knownFindings: known,
    lease: { states: lease.states, transitions: lease.transitions, depth: lease.depth, faults: lease.faults },
    browser: { states: browser.states, transitions: browser.transitions, sequences: browser.sequences, depth: browser.depth, faults: browser.faults },
    random: { trials: random.trials, seed: random.seed, faults: random.faults },
    mutations: mutationResults,
  }
  printReport(report)
  const failed = unknown.length > 0 || missingKnown.length > 0 || missedMutations.length > 0 || passing.length > 0
  process.exit(failed ? 1 : 0)
}

await main()
