import { randomBytes, createHash } from 'node:crypto'
import { BrowserError } from './types.ts'
import type { BrowserTabLeaseState } from './types.ts'

export const DEFAULT_TAB_LEASE_IDLE_MS = 1_800_000

export const DEFAULT_TAB_HANDOFF_TTL_MS = 300_000

export function leaseKey(providerId: string, targetId: string): string {
  return `${providerId}\u0000${targetId}`
}

export function splitLeaseKey(key: string): { providerId: string; targetId: string } {
  const at = key.indexOf('\u0000')
  return at < 0
    ? { providerId: '', targetId: key }
    : { providerId: key.slice(0, at), targetId: key.slice(at + 1) }
}

export interface TabLeaseClock {
  now(): number
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
}

const SYSTEM_CLOCK: TabLeaseClock = {
  now: () => performance.now(),
  setTimer: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs)
    // 必须 unref，否则定时器会拖住进程退出直到租期结束。
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimer: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export interface TabLeaseConfig {
  readonly idleMs: number
  readonly handoffTtlMs: number
}

export type TabLeaseReleaseReason = 'idle' | 'handoff-expired'

export type TabLeaseReleaseListener = (
  providerId: string,
  targetId: string,
  reason: TabLeaseReleaseReason,
) => void

export interface TabLeaseView {
  readonly targetId: string
  readonly state: BrowserTabLeaseState
  readonly remainingMs?: number
}

interface LeaseEntry {
  state: BrowserTabLeaseState
  ownerId: string | undefined
  generation: number
  discloseMetadata: boolean
  activeCalls: number
  closing: boolean
  deadline: number
  handoffHash: string | undefined
  parentKey: string | undefined
}

function requirePositiveMs(value: number, field: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new BrowserError(
      `browser config "${field}" must be a positive integer number of milliseconds, got ${String(value)}; `
      + 'a zero or negative lease would disable the guard instead of tuning it — remove the option to keep the default',
      'BROWSER_PROTOCOL_ERROR',
    )
  }
  return value
}

function hashHandoffCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

export function mintHandoffCode(): string {
  return randomBytes(16).toString('base64url')
}

export class TabLeaseRegistry {
  private readonly config: TabLeaseConfig
  private readonly clock: TabLeaseClock
  private readonly entries = new Map<string, LeaseEntry>()
  private readonly releaseListeners = new Set<TabLeaseReleaseListener>()
  private readonly endListeners = new Set<(sessionId: string) => void>()

  onEnd(listener: (sessionId: string) => void): () => void {
    this.endListeners.add(listener)
    return () => this.endListeners.delete(listener)
  }

  private end(key: string): void {
    const { targetId } = splitLeaseKey(key)
    for (const listener of this.endListeners) listener(targetId)
  }
  private timer: unknown
  private generationSequence = 0

  constructor(options: { idleMs?: number; handoffTtlMs?: number; clock?: TabLeaseClock } = {}) {
    this.config = {
      idleMs: requirePositiveMs(options.idleMs ?? DEFAULT_TAB_LEASE_IDLE_MS, 'tabLeaseIdleMs'),
      handoffTtlMs: requirePositiveMs(options.handoffTtlMs ?? DEFAULT_TAB_HANDOFF_TTL_MS, 'tabHandoffTtlMs'),
    }
    this.clock = options.clock ?? SYSTEM_CLOCK
  }

  get configValues(): TabLeaseConfig {
    return this.config
  }

  onRelease(listener: TabLeaseReleaseListener): () => void {
    this.releaseListeners.add(listener)
    return () => this.releaseListeners.delete(listener)
  }

  register(providerId: string, targetId: string, ownerId: string): void {
    const key = leaseKey(providerId, targetId)
    const now = this.clock.now()
    const existing = this.entries.get(key)
    if (existing !== undefined && existing.state === 'held' && existing.ownerId === ownerId) return
    this.entries.set(key, {
      state: 'held',
      ownerId,
      generation: this.allocateGeneration(),
      discloseMetadata: false,
      activeCalls: 0,
      closing: false,
      deadline: now + this.config.idleMs,
      handoffHash: undefined,
      parentKey: undefined,
    })
    this.armTimer()
  }

  registerAvailable(
    providerId: string,
    targetId: string,
    options?: { readonly discloseMetadata?: boolean },
  ): boolean {
    this.expire()
    const key = leaseKey(providerId, targetId)
    if (this.entries.has(key)) return false
    this.entries.set(key, {
      state: 'available',
      ownerId: undefined,
      generation: this.allocateGeneration(),
      discloseMetadata: options?.discloseMetadata === true,
      activeCalls: 0,
      closing: false,
      deadline: Number.POSITIVE_INFINITY,
      handoffHash: undefined,
      parentKey: undefined,
    })
    return true
  }

  disclosesMetadata(providerId: string, targetId: string): boolean {
    const entry = this.entries.get(leaseKey(providerId, targetId))
    return entry?.state === 'available' && entry.discloseMetadata
  }

  adoptChild(providerId: string, childTargetId: string, parentTargetId: string): boolean {
    this.expire()
    const parentKey = leaseKey(providerId, parentTargetId)
    const parent = this.entries.get(parentKey)
    if (parent === undefined) return false
    const key = leaseKey(providerId, childTargetId)
    if (this.entries.get(key)?.parentKey === parentKey) return true
    this.entries.set(key, {
      state: parent.state,
      ownerId: parent.ownerId,
      generation: this.allocateGeneration(),
      discloseMetadata: false,
      activeCalls: 0,
      closing: false,
      deadline: parent.deadline,
      handoffHash: parent.handoffHash,
      parentKey,
    })
    this.armTimer()
    return true
  }

  forget(providerId: string, targetId: string): void {
    const key = leaseKey(providerId, targetId)
    if (this.entries.delete(key)) this.end(key)
  }

  has(providerId: string, targetId: string): boolean {
    this.expire()
    return this.entries.has(leaseKey(providerId, targetId))
  }

  private heldIdsHint(providerId: string, ownerId: string): string {
    const ids: string[] = []
    for (const [key, entry] of this.entries) {
      const { providerId: owner, targetId } = splitLeaseKey(key)
      if (owner === providerId && entry.state === 'held' && entry.ownerId === ownerId) {
        ids.push(targetId)
      }
    }
    if (ids.length === 0) return 'Your held session_id(s): (none).'
    const shown = ids.slice(0, 12)
    const more = ids.length > shown.length ? ` (+${String(ids.length - shown.length)} more)` : ''
    return `Your held session_id(s): ${shown.join(', ')}${more}.`
  }

  assertHeld(providerId: string, targetId: string, ownerId: string): number {
    this.expire()
    const entry = this.entries.get(leaseKey(providerId, targetId))
    if (entry === undefined) {
      throw new BrowserError(
        `session "${targetId}" is not held by this conversation and is not in the controlled `
        + 'tab ledger at all — it was closed, or it belongs to a window this plugin did not open. '
        + 'Open your own tab with webpage_navigate; a tab that is not in the ledger can never be claimed. '
        + this.heldIdsHint(providerId, ownerId),
        'BROWSER_TAB_NOT_HELD',
      )
    }
    if (entry.state === 'held' && entry.ownerId === ownerId) return entry.generation
    throw new BrowserError(
      `session "${targetId}" is not held by this conversation (state: ${entry.state}). `
      + (entry.state === 'available'
        ? 'It is idle: claim it with webpage_tabs(action=claim, session_id=...) and take a fresh '
        : entry.state === 'handoff'
          ? 'It is being handed over: claim it with webpage_tabs(action=claim, session_id=..., handoff_code=...) '
            + 'using the one-time code the previous owner received, and take a fresh '
          : 'It is held by another conversation; it cannot be taken over, only waited for or handed over. '
            + 'Use a different idle tab, or take a fresh ')
      + 'webpage_snapshot before acting: the lease change invalidated every ref from earlier snapshots. '
      + this.heldIdsHint(providerId, ownerId),
      'BROWSER_TAB_NOT_HELD',
    )
  }

  beginCall(providerId: string, targetId: string, ownerId: string): number {
    this.assertHeld(providerId, targetId, ownerId)
    const entry = this.entries.get(leaseKey(providerId, targetId)) as LeaseEntry
    this.throwIfClosing(entry, targetId)
    entry.activeCalls += 1
    return entry.generation
  }

  endCall(providerId: string, targetId: string, generation: number): void {
    const key = leaseKey(providerId, targetId)
    const entry = this.entries.get(key)
    if (entry === undefined || entry.generation !== generation) return
    entry.activeCalls = Math.max(0, entry.activeCalls - 1)
    if (entry.activeCalls === 0 && entry.state === 'held' && !this.familyBusy(key)) {
      const deadline = this.clock.now() + this.config.idleMs
      for (const memberKey of this.familyOf(key)) {
        const member = this.entries.get(memberKey)
        if (member?.state === 'held' && member.ownerId === entry.ownerId) member.deadline = deadline
      }
    }
    this.armTimer()
  }

  release(providerId: string, targetId: string, ownerId: string): void {
    this.expire()
    const key = leaseKey(providerId, targetId)
    const entry = this.requireHeld(key, targetId, ownerId, 'release')
    this.throwIfFamilyClosing(key, targetId)
    this.assertFamilyIdle(key, 'release')
    this.setAvailable(key, entry)
    this.armTimer()
  }

  handoff(providerId: string, targetId: string, ownerId: string): string {
    this.expire()
    const key = leaseKey(providerId, targetId)
    this.requireHeld(key, targetId, ownerId, 'handoff')
    this.throwIfFamilyClosing(key, targetId)
    this.assertFamilyIdle(key, 'handoff')
    const code = mintHandoffCode()
    const now = this.clock.now()
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member === undefined) continue
      member.state = 'handoff'
      member.ownerId = undefined
      member.handoffHash = hashHandoffCode(code)
      this.end(memberKey)
      member.deadline = now + this.config.handoffTtlMs
      member.generation = this.allocateGeneration()
    }
    this.armTimer()
    return code
  }

  assertClosable(providerId: string, targetId: string, ownerId: string): void {
    this.expire()
    const key = leaseKey(providerId, targetId)
    const entry = this.requireHeld(key, targetId, ownerId, 'close')
    this.throwIfClosing(entry, targetId)
    this.assertFamilyIdle(key, 'close')
  }

  assertNotClosing(providerId: string, targetId: string): void {
    const entry = this.entries.get(leaseKey(providerId, targetId))
    if (entry === undefined) return
    this.throwIfClosing(entry, targetId)
  }

  beginClose(providerId: string, targetId: string, ownerId: string): number {
    this.assertClosable(providerId, targetId, ownerId)
    const entry = this.entries.get(leaseKey(providerId, targetId)) as LeaseEntry
    entry.closing = true
    return entry.generation
  }

  abortClose(providerId: string, targetId: string, generation: number): void {
    const entry = this.entries.get(leaseKey(providerId, targetId))
    if (entry === undefined || entry.generation !== generation) return
    entry.closing = false
  }

  finishClose(providerId: string, targetId: string, ownerId: string, generation: number): void {
    const key = leaseKey(providerId, targetId)
    const entry = this.entries.get(key)
    if (entry === undefined) return
    if (entry.generation !== generation || entry.ownerId !== ownerId || entry.closing !== true) return
    this.entries.delete(key)
    this.end(key)
  }

  claim(providerId: string, targetId: string, ownerId: string, handoffCode?: string): boolean {
    this.expire()
    const key = leaseKey(providerId, targetId)
    const entry = this.entries.get(key)
    if (entry === undefined) {
      throw new BrowserError(
        `session "${targetId}" is not in the controlled tab ledger, so it cannot be claimed — `
        + 'it was closed, or this plugin never owned it. Open your own tab with webpage_navigate.',
        'BROWSER_TAB_NOT_HELD',
      )
    }
    this.throwIfFamilyClosing(key, targetId)
    if (handoffCode !== undefined && entry.state !== 'handoff') {
      throw new BrowserError(
        `the handoff code for session "${targetId}" is wrong, expired, or was already used. `
        + 'Codes are single-use and short-lived — ask the previous owner for a NEW one instead of '
        + 'retrying this code.',
        'BROWSER_HANDOFF_INVALID',
      )
    }
    if (entry.state === 'held') {
      if (entry.ownerId === ownerId) return false
      throw new BrowserError(
        `session "${targetId}" is already claimed by another conversation; it cannot be taken over. `
        + 'Wait for its owner to release or hand it over, or use a different idle tab '
        + '(webpage_tabs(action=list, scope=available)).',
        'BROWSER_TAB_OCCUPIED',
      )
    }
    if (entry.state === 'handoff') {
      if (handoffCode === undefined || handoffCode.length === 0) {
        throw new BrowserError(
          `session "${targetId}" is being handed over: it needs the one-time handoff code from the `
          + 'previous owner (webpage_tabs(action=claim, session_id=..., handoff_code=...)). '
          + 'A handoff code expires and can be used exactly once, so it cannot be replayed.',
          'BROWSER_HANDOFF_INVALID',
        )
      }
      if (entry.handoffHash !== hashHandoffCode(handoffCode)) {
        throw new BrowserError(
          `the handoff code for session "${targetId}" is wrong, expired, or was already used. `
          + 'Codes are single-use and short-lived — ask the previous owner for a NEW one instead of '
          + 'retrying this code.',
          'BROWSER_HANDOFF_INVALID',
        )
      }
    }
    const now = this.clock.now()
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member === undefined) continue
      if (member.state === 'held' && member.ownerId !== ownerId) continue
      member.state = 'held'
      member.ownerId = ownerId
      member.discloseMetadata = false
      member.handoffHash = undefined
      member.deadline = now + this.config.idleMs
      member.generation = this.allocateGeneration()
    }
    this.armTimer()
    return true
  }

  listHeld(providerId: string, ownerId: string): TabLeaseView[] {
    this.expire()
    const views: TabLeaseView[] = []
    for (const [key, entry] of this.entries) {
      const { providerId: owner, targetId } = splitLeaseKey(key)
      if (owner !== providerId) continue
      if (entry.state !== 'held' || entry.ownerId !== ownerId) continue
      views.push(this.viewOf(targetId, entry))
    }
    return views
  }

  listAvailable(providerId: string): string[] {
    this.expire()
    const ids: string[] = []
    for (const [key, entry] of this.entries) {
      const { providerId: owner, targetId } = splitLeaseKey(key)
      if (owner !== providerId) continue
      if (entry.state === 'available') ids.push(targetId)
    }
    return ids
  }

  view(providerId: string, targetId: string): TabLeaseView | undefined {
    this.expire()
    const entry = this.entries.get(leaseKey(providerId, targetId))
    return entry === undefined ? undefined : this.viewOf(targetId, entry)
  }

  storedHandoffHash(providerId: string, targetId: string): string | undefined {
    return this.entries.get(leaseKey(providerId, targetId))?.handoffHash
  }

  dispose(): void {
    for (const key of this.entries.keys()) this.end(key)
    this.endListeners.clear()
    this.entries.clear()
    this.releaseListeners.clear()
    if (this.timer !== undefined) {
      this.clock.clearTimer(this.timer)
      this.timer = undefined
    }
  }

  private allocateGeneration(): number {
    this.generationSequence += 1
    return this.generationSequence
  }

  private requireHeld(key: string, targetId: string, ownerId: string, action: string): LeaseEntry {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.state !== 'held' || entry.ownerId !== ownerId) {
      this.assertHeld(...this.partsOf(key), ownerId)
      throw new BrowserError(
        `session "${targetId}" is no longer held by this conversation, so it cannot be ${action}ed`,
        'BROWSER_TAB_NOT_HELD',
      )
    }
    return entry
  }

  private throwIfClosing(entry: LeaseEntry, targetId: string): void {
    if (!entry.closing) return
    throw new BrowserError(
      `session "${targetId}" is closing. New calls, release, handoff and claim are refused until that close finishes, `
      + 'and nothing was dispatched.',
      'BROWSER_TAB_BUSY',
    )
  }

  private throwIfFamilyClosing(key: string, targetId: string): void {
    if (!this.familyClosing(key)) return
    throw new BrowserError(
      `session "${targetId}" is closing, or a popup in its family is closing. Release, handoff and claim are refused `
      + 'until that close finishes, and nothing was dispatched.',
      'BROWSER_TAB_BUSY',
    )
  }

  private familyClosing(key: string): boolean {
    for (const memberKey of this.familyOf(key)) {
      if (this.entries.get(memberKey)?.closing === true) return true
    }
    return false
  }

  private assertIdle(entry: LeaseEntry, targetId: string, action: string): void {
    if (entry.activeCalls === 0) return
    const past = action.endsWith('e') ? `${action}d` : `${action}ed`
    throw new BrowserError(
      `session "${targetId}" has ${String(entry.activeCalls)} call(s) still running, so it cannot be `
      + `${past} right now. This IS retryable: wait for those calls to finish and send the same `
      + 'request again — the plugin will not interrupt an operation in flight.',
      'BROWSER_TAB_BUSY',
    )
  }

  private assertFamilyIdle(key: string, action: string): void {
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member === undefined) continue
      this.assertIdle(member, splitLeaseKey(memberKey).targetId, action)
    }
  }

  private familyBusy(key: string): boolean {
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member !== undefined && member.activeCalls > 0) return true
    }
    return false
  }

  isDirectChild(providerId: string, parent: string, child: string) {
    return this.entries.get(leaseKey(providerId, child))?.parentKey === leaseKey(providerId, parent)
  }

  familyTargets(providerId: string, targetId: string): string[] {
    return this.familyOf(leaseKey(providerId, targetId)).map(key => splitLeaseKey(key).targetId)
  }

  ownerOf(providerId: string, targetId: string): string | undefined {
    return this.entries.get(leaseKey(providerId, targetId))?.ownerId
  }

  snapshot(): { providerId: string; targetId: string; state: BrowserTabLeaseState; ownerId: string | undefined }[] {
    this.expire()
    const out: { providerId: string; targetId: string; state: BrowserTabLeaseState; ownerId: string | undefined }[] = []
    for (const [key, entry] of this.entries) {
      const { providerId, targetId } = splitLeaseKey(key)
      out.push({ providerId, targetId, state: entry.state, ownerId: entry.ownerId })
    }
    return out
  }

  private setAvailable(key: string, entry: LeaseEntry): void {
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member === undefined) continue
      member.state = 'available'
      this.end(memberKey)
      member.ownerId = undefined
      member.handoffHash = undefined
      member.generation = this.allocateGeneration()
      member.deadline = Number.POSITIVE_INFINITY
    }
  }

  private viewOf(targetId: string, entry: LeaseEntry): TabLeaseView {
    if (entry.state === 'available' || !Number.isFinite(entry.deadline)) {
      return { targetId, state: entry.state }
    }
    return {
      targetId,
      state: entry.state,
      remainingMs: Math.max(0, Math.round(entry.deadline - this.clock.now())),
    }
  }

  private partsOf(key: string): [string, string] {
    const { providerId, targetId } = splitLeaseKey(key)
    return [providerId, targetId]
  }

  private familyOf(key: string): string[] {
    const family = new Set<string>([key])
    let cursor = key
    for (let guard = 0; guard < 64; guard++) {
      const entry = this.entries.get(cursor)
      const parentKey = entry?.parentKey
      if (parentKey === undefined || family.has(parentKey)) break
      family.add(parentKey)
      cursor = parentKey
    }
    for (let guard = 0; guard < this.entries.size; guard++) {
      let grew = false
      for (const [candidateKey, candidate] of this.entries) {
        if (candidate.parentKey !== undefined && family.has(candidate.parentKey) && !family.has(candidateKey)) {
          family.add(candidateKey)
          grew = true
        }
      }
      if (!grew) break
    }
    return [...family]
  }

  // 有执行中调用的标签/家族不得到期回收；到期只释放占用、保留页面。
  private expire(): void {
    const now = this.clock.now()
    const dueIdle: string[] = []
    const dueHandoff: string[] = []
    for (const key of [...this.entries.keys()]) {
      const entry = this.entries.get(key)
      if (entry === undefined) continue
      if (entry.state === 'held') {
        if (!Number.isFinite(entry.deadline) || entry.deadline > now) continue
        dueIdle.push(key)
        continue
      }
      if (entry.state === 'handoff' && Number.isFinite(entry.deadline) && entry.deadline <= now) {
        dueHandoff.push(key)
      }
    }
    for (const key of dueIdle) {
      const entry = this.entries.get(key)
      if (entry === undefined || this.familyBusy(key)) continue
      if (entry.state !== 'held' || this.familyClosing(key)) continue
      this.retire(key, entry, 'idle')
    }
    for (const key of dueHandoff) {
      const entry = this.entries.get(key)
      if (entry === undefined || entry.state !== 'handoff' || this.familyClosing(key)) continue
      this.retire(key, entry, 'handoff-expired')
    }
    this.armTimer()
  }

  private retire(key: string, entry: LeaseEntry, reason: TabLeaseReleaseReason): void {
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member === undefined) continue
      const wasHeld = member.state === 'held'
      member.state = 'available'
      member.ownerId = undefined
      member.handoffHash = undefined
      member.generation = this.allocateGeneration()
      member.deadline = Number.POSITIVE_INFINITY
      const { providerId, targetId } = splitLeaseKey(memberKey)
      if (wasHeld || reason === 'handoff-expired') {
        this.end(memberKey)
        for (const listener of [...this.releaseListeners]) listener(providerId, targetId, reason)
      }
    }
  }

  private armTimer(): void {
    const now = this.clock.now()
    let next = Number.POSITIVE_INFINITY
    for (const [key, entry] of this.entries) {
      if (!Number.isFinite(entry.deadline)) continue
      if (entry.state === 'held' && entry.activeCalls > 0) continue
      if (entry.deadline <= now && this.familyBusy(key)) continue
      if (entry.deadline < next) next = entry.deadline
    }
    if (this.timer !== undefined) {
      this.clock.clearTimer(this.timer)
      this.timer = undefined
    }
    if (!Number.isFinite(next)) return
    const delay = Math.max(1, next - this.clock.now())
    this.timer = this.clock.setTimer(() => {
      this.timer = undefined
      this.expire()
    }, delay)
  }
}
