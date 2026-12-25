import { staleMint, type RefAnchor } from './execute-anchor.ts'
import { BrowserError } from '../browser/types.ts'
import type { BrowserRef, BrowserStaleRefReason } from '../browser/types.ts'

export interface RefTarget {
  readonly executeAnchor?: RefAnchor
  readonly rowContextHash?: string
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly backendNodeId: number
  readonly anchor?: boolean
  readonly semanticKey: string
  readonly frameId?: string
  readonly frameLoaderId?: string
  readonly frameUrl?: string
  readonly rootOwnerBackendNodeId?: number
  readonly cdpSessionId?: string
}

export type RefPublishRow = Omit<RefTarget, 'ref' | 'semanticKey'> & {
  readonly ancestorPath?: string
}

export interface RefRebind {
  readonly ref: string
  readonly role: string
  readonly name: string
}

export interface RefPublication {
  readonly epoch: number
  readonly refs: readonly RefTarget[]
  readonly truncated: boolean
  readonly rebound: readonly RefRebind[]
}

export interface ArchivedEpoch {
  readonly epoch: number
  readonly loaderId: string | undefined
  readonly target: RefTarget
}

export const ARCHIVE_EPOCH_LIMIT = 3

export const ARCHIVE_ENTRY_CAP = 2000

export const LIVE_BINDING_CAP = 2000

export const EVICTED_BINDING_CAP = 2000

export interface SemanticBinding {
  readonly ref: string
  readonly semanticKey: string
}

interface EpochArchive {
  readonly epoch: number
  readonly loaderId: string | undefined
  readonly targets: Map<string, RefTarget>
}

// ref 编号全局单调递增且不复用，避免旧回执里的 ref 在新会话中误命中。
export class RefAllocator {
  private next = 0
  private readonly owners = new Map<string, string>()

  allocate(ownerId: string): string {
    this.next += 1
    const ref = `e${this.next}`
    this.owners.set(ref, ownerId)
    return ref
  }

  claim(ownerId: string, ref: string): boolean {
    const owner = this.owners.get(ref)
    if (owner !== undefined && owner !== ownerId) return false
    this.owners.set(ref, ownerId)
    const serial = refSerial(ref)
    if (Number.isFinite(serial) && serial > this.next) this.next = serial
    return true
  }

  observe(serial: number): void {
    if (Number.isFinite(serial) && serial > this.next) this.next = serial
  }
}

let nextRegistryOwner = 0

export class RefRegistry {
  private readonly onStale: ((reason: BrowserStaleRefReason) => void) | undefined
  private readonly allocator: RefAllocator | undefined
  private readonly ownerId = `r${nextRegistryOwner += 1}`

  private epoch = 0
  private readonly dynamic = new Map<string, RefTarget>()
  private readonly retiredDynamic = new Set<string>()

  frameTarget(frameId: string, backendNodeId?: number): RefTarget | undefined {
    for (const target of this.targets?.values() ?? []) {
      if (target.frameId === frameId && (backendNodeId === undefined || target.backendNodeId === backendNodeId)) return target
    }
    return undefined
  }

  mintExecute(backendNodeId: number, anchor: RefAnchor, frame?: Pick<RefTarget, 'frameId' | 'frameLoaderId' | 'frameUrl' | 'rootOwnerBackendNodeId' | 'cdpSessionId'>): RefTarget {
    if (!this.observed || !this.targets) throw staleMint()
    const row = { ...frame, backendNodeId, role: anchor.role || anchor.tag, name: anchor.idOrName, anchor: false }
    const target = { ...this.mint(row, ''), executeAnchor: anchor }
    this.dynamic.set(target.ref, target)
    if (this.dynamic.size > 256) {
      const first = this.dynamic.keys().next().value!
      this.dynamic.delete(first)
      this.retiredDynamic.add(first)
    }
    return target
  }

  constructor(options?: { onStale?: (reason: BrowserStaleRefReason) => void; allocator?: RefAllocator }) {
    this.onStale = options?.onStale
    this.allocator = options?.allocator
  }

  private targets: Map<string, RefTarget> | undefined

  private sequence = 0

  private loaderId: string | undefined

  private epochUrl: string | undefined

  private readonly archives: EpochArchive[] = []

  private pendingRebind: Map<string, string> | undefined

  private readonly evicted = new Map<string, string>()

  private readonly lastSeen = new Map<string, number>()

  private clock = 0

  get currentEpoch(): number {
    return this.epoch
  }

  get observed(): boolean {
    return this.targets !== undefined
  }
  private fullObservedEpoch: number | undefined

  get hasFullObservation(): boolean {
    return this.fullObservedEpoch === this.epoch
  }

  get publishedUrl(): string | undefined {
    return this.epochUrl
  }

  publish(
    rows: readonly RefPublishRow[],
    truncated: boolean,
    loaderId?: string,
    url?: string,
  ): RefPublication {
    this.archiveCurrent()
    this.evicted.clear()
    this.lastSeen.clear()
    const targets = new Map<string, RefTarget>()
    const refs: RefTarget[] = []
    const pending = this.pendingRebind
    this.pendingRebind = undefined
    const { keys, counts } = indexBatch(rows)
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as RefPublishRow
      const semanticKey = keys[index] as string
      const reused = pending !== undefined
        && (counts.get(semanticKey) ?? 0) === 1
        ? pending.get(semanticKey)
        : undefined
      const entry = reused !== undefined && this.claim(reused)
        ? bindTarget(reused, row, semanticKey)
        : this.mint(row, semanticKey)
      targets.set(entry.ref, entry)
      refs.push(entry)
      this.touch(entry.ref)
    }
    this.targets = targets
    this.loaderId = loaderId
    this.epochUrl = url === undefined || url === '' ? undefined : url
    this.epoch += 1
    this.dynamic.clear()
    this.retiredDynamic.clear()
    this.fullObservedEpoch = this.epoch
    this.trimLive()
    return { epoch: this.epoch, refs, truncated, rebound: [] }
  }

  adopt(rows: readonly RefPublishRow[]): RefPublication {
    if (this.targets === undefined) {
      this.epoch = this.epoch === 0 ? 1 : this.epoch
      this.targets = new Map<string, RefTarget>()
    }
    const { keys, counts } = indexBatch(rows)
    const refs: RefTarget[] = []
    const rebound: RefRebind[] = []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as RefPublishRow
      const uniqueInBatch = (counts.get(keys[index] as string) ?? 0) === 1
      const bound = this.bindRow(row, uniqueInBatch)
      refs.push(bound.target)
      if (bound.rebound) rebound.push({ ref: bound.target.ref, role: bound.target.role, name: bound.target.name })
    }
    this.trimLive()
    return { epoch: this.epoch, refs, truncated: false, rebound }
  }

  restore(targets: readonly RefTarget[], observedUrl?: string): void {
    if (this.targets === undefined) {
      this.epoch = this.epoch === 0 ? 1 : this.epoch
      this.targets = new Map<string, RefTarget>()
    }
    if (this.epochUrl === undefined && observedUrl !== undefined && observedUrl !== '') {
      this.epochUrl = observedUrl
    }
    for (const target of targets) {
      if (!this.claim(target.ref)) continue
      this.targets.set(target.ref, target)
      this.retiredDynamic.delete(target.ref)
      this.evicted.delete(target.ref)
      this.touch(target.ref)
      const serial = refSerial(target.ref)
      if (Number.isFinite(serial) && serial > this.sequence) this.sequence = serial
    }
    this.trimLive()
  }

  archived(ref: string): ArchivedEpoch | undefined {
    for (let index = this.archives.length - 1; index >= 0; index -= 1) {
      const archive = this.archives[index]
      if (archive === undefined) continue
      const target = archive.targets.get(ref)
      if (target !== undefined) {
        return { epoch: archive.epoch, loaderId: archive.loaderId, target }
      }
    }
    return undefined
  }

  invalidate(): number {
    this.archiveCurrent()
    this.epoch += 1
    this.dynamic.clear()
    this.retiredDynamic.clear()
    this.targets = new Map<string, RefTarget>()
    this.loaderId = undefined
    this.epochUrl = undefined
    this.pendingRebind = undefined
    this.evicted.clear()
    this.lastSeen.clear()
    return this.epoch
  }

  resolve(ref: string): RefTarget {
    const targets = this.targets
    if (targets === undefined) {
      throw new BrowserError(
        `ref "${ref}" cannot be resolved: this session has never been observed; run webpage_snapshot first`,
        'BROWSER_SNAPSHOT_REQUIRED',
      )
    }
    const target = targets.get(ref) ?? this.dynamic.get(ref)
    if (target === undefined) {
      if (this.retiredDynamic.has(ref)) throw staleMint()
      this.onStale?.('obsolete_epoch')
      throw new BrowserError(
        `ref "${ref}" belongs to an obsolete observation epoch (current epoch ${this.epoch}); run webpage_snapshot again and use the refs it returns `
        + '(an earlier observe=true or full snapshot may have advanced the epoch; omit observe on intermediate steps or read the latest receipt refs)',
        'BROWSER_STALE_REF',
        { reason: 'obsolete_epoch', dispatchState: 'not_dispatched' },
      )
    }
    return target
  }

  findByBackend(backendNodeId: number, mainDocumentOnly = false): RefTarget | undefined {
    if (this.targets === undefined) return undefined
    for (const target of this.targets.values()) {
      if (target.backendNodeId === backendNodeId
        && (!mainDocumentOnly || (target.frameId === undefined && target.frameUrl === undefined && target.cdpSessionId === undefined))) return target
    }
    return undefined
  }

  list(): readonly BrowserRef[] {
    if (this.targets === undefined) return []
    return [...this.targets.values()].map(({ ref, role, name, anchor }) => ({
      ref,
      role,
      name,
      ...(anchor === true ? { anchor: true } : {}),
    }))
  }

  exportBindings(): readonly SemanticBinding[] {
    const bindings: SemanticBinding[] = []
    if (this.targets !== undefined) {
      for (const { ref, semanticKey } of this.targets.values()) bindings.push({ ref, semanticKey })
    }
    for (const [ref, semanticKey] of this.evicted) bindings.push({ ref, semanticKey })
    return bindings
  }

  hydrate(bindings: readonly SemanticBinding[]): void {
    this.loaderId = undefined
    this.epochUrl = undefined
    const byKey = new Map<string, string[]>()
    for (const binding of bindings) {
      if (!this.claim(binding.ref)) continue
      const list = byKey.get(binding.semanticKey) ?? []
      list.push(binding.ref)
      byKey.set(binding.semanticKey, list)
      const serial = refSerial(binding.ref)
      if (serial > this.sequence) this.sequence = serial
    }
    const pending = new Map<string, string>()
    for (const [key, refs] of byKey) {
      const only = refs[0]
      if (refs.length === 1 && only !== undefined) pending.set(key, only)
    }
    this.pendingRebind = pending
  }

  private bindRow(row: RefPublishRow, uniqueInBatch: boolean): { target: RefTarget; rebound: boolean } {
    const live = this.targets
    if (live === undefined) {
      throw new Error('bindRow requires a live table')
    }
    const semanticKey = computeSemanticKey(row.role, row.name, row.ancestorPath ?? '')
    if (!uniqueInBatch) {
      const minted = this.mint(row, semanticKey)
      live.set(minted.ref, minted)
      this.touch(minted.ref)
      return { target: minted, rebound: false }
    }
    const hits: RefTarget[] = []
    for (const target of live.values()) {
      if (target.semanticKey === semanticKey) hits.push(target)
    }
    if (hits.length === 1) {
      const existing = hits[0] as RefTarget
      const updated = bindTarget(existing.ref, row, semanticKey)
      live.set(existing.ref, updated)
      this.touch(existing.ref)
      return { target: updated, rebound: existing.backendNodeId !== updated.backendNodeId }
    }
    const evictedHits: string[] = []
    for (const [ref, key] of this.evicted) {
      if (key === semanticKey) evictedHits.push(ref)
    }
    if (hits.length === 0 && evictedHits.length === 1) {
      const ref = evictedHits[0] as string
      this.evicted.delete(ref)
      const updated = bindTarget(ref, row, semanticKey)
      live.set(ref, updated)
      this.touch(ref)
      return { target: updated, rebound: true }
    }
    const entry = this.mint(row, semanticKey)
    live.set(entry.ref, entry)
    this.touch(entry.ref)
    return { target: entry, rebound: false }
  }

  private touch(ref: string): void {
    this.clock += 1
    this.lastSeen.delete(ref)
    this.lastSeen.set(ref, this.clock)
  }

  private trimLive(): void {
    const live = this.targets
    if (live === undefined) return
    while (live.size > LIVE_BINDING_CAP) {
      const oldestRef = this.lastSeen.keys().next().value
      if (oldestRef === undefined) break
      const target = live.get(oldestRef)
      live.delete(oldestRef)
      this.lastSeen.delete(oldestRef)
      if (target !== undefined) {
        this.evicted.delete(oldestRef)
        this.evicted.set(oldestRef, target.semanticKey)
        while (this.evicted.size > EVICTED_BINDING_CAP) {
          const oldestEvicted = this.evicted.keys().next().value
          if (oldestEvicted === undefined) break
          this.evicted.delete(oldestEvicted)
        }
      }
    }
  }

  private claim(ref: string): boolean {
    if (this.allocator === undefined) return true
    return this.allocator.claim(this.ownerId, ref)
  }

  private mint(row: RefPublishRow, semanticKey: string): RefTarget {
    if (this.allocator !== undefined) {
      this.allocator.observe(this.sequence)
      const ref = this.allocator.allocate(this.ownerId)
      const serial = refSerial(ref)
      if (Number.isFinite(serial) && serial > this.sequence) this.sequence = serial
      return bindTarget(ref, row, semanticKey)
    }
    this.sequence += 1
    return bindTarget(`e${this.sequence}`, row, semanticKey)
  }

  private archiveCurrent(): void {
    const { targets } = this
    if (targets === undefined || targets.size === 0) return
    this.archives.push({
      epoch: this.epoch,
      loaderId: this.loaderId,
      targets,
    })
    while (this.archives.length > ARCHIVE_EPOCH_LIMIT) this.archives.shift()
    while (this.archiveSize() > ARCHIVE_ENTRY_CAP && this.archives.length > 0) this.archives.shift()
  }

  private archiveSize(): number {
    let total = 0
    for (const archive of this.archives) total += archive.targets.size
    return total
  }
}

export function computeSemanticKey(role: string, name: string, ancestorPath = ''): string {
  return djb2Hex(`${role}\u0000${name}\u0000${ancestorPath}`)
}

function indexBatch(rows: readonly RefPublishRow[]): { keys: string[]; counts: Map<string, number> } {
  const keys = rows.map(row => computeSemanticKey(row.role, row.name, row.ancestorPath ?? ''))
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return { keys, counts }
}

function bindTarget(ref: string, row: RefPublishRow, semanticKey: string): RefTarget {
  return {
    ref,
    role: row.role,
    name: row.name,
    backendNodeId: row.backendNodeId,
    semanticKey,
    ...(row.anchor === true ? { anchor: true } : {}),
    ...(row.frameId !== undefined ? { frameId: row.frameId } : {}),
    ...(row.frameLoaderId !== undefined ? { frameLoaderId: row.frameLoaderId } : {}),
    ...(row.frameUrl !== undefined && row.frameUrl !== '' ? { frameUrl: row.frameUrl } : {}),
    ...(row.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: row.rootOwnerBackendNodeId } : {}),
    ...(row.cdpSessionId !== undefined ? { cdpSessionId: row.cdpSessionId } : {}),
    ...(row.rowContextHash !== undefined && row.rowContextHash !== '' ? { rowContextHash: row.rowContextHash } : {}),
  }
}

function refSerial(ref: string): number {
  const match = /^e(\d+)$/u.exec(ref)
  return match === null ? Number.NaN : Number(match[1])
}

function djb2Hex(text: string): string {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) + hash) ^ text.charCodeAt(index)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
