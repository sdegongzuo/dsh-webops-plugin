import type { AnnotationDeliveryMode } from '../browser/annotations.ts'

export const UNOWNED_ANNOTATION_KEY = '__unowned__'
export const MAX_PENDING_BATCHES_PER_OWNER = 20
export const ANNOTATION_BATCH_TTL_MS = 10 * 60 * 1000

export interface QueuedAnnotationBatch {
  readonly id: string
  readonly tabId: string
  readonly text: string
  readonly count: number
  readonly url: string
  readonly createdAt: number
}

export function isExternalMcpOwner(ownerId: string | undefined): boolean {
  return typeof ownerId === 'string' && ownerId.startsWith('ext:')
}

export function resolveAnnotationDelivery(ownerId: string | undefined): AnnotationDeliveryMode {
  return isExternalMcpOwner(ownerId) ? 'copy' : 'composer'
}

export function ownerKeyForAnnotation(ownerId: string | undefined): string {
  if (typeof ownerId === 'string' && ownerId.trim() !== '') return ownerId.trim()
  return UNOWNED_ANNOTATION_KEY
}

export class AnnotationQueue {
  private readonly buckets = new Map<string, QueuedAnnotationBatch[]>()
  private readonly seenIds = new Map<string, number>()

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = ANNOTATION_BATCH_TTL_MS,
    private readonly maxPerOwner: number = MAX_PENDING_BATCHES_PER_OWNER,
  ) {}

  enqueue(ownerId: string | undefined, batch: QueuedAnnotationBatch): boolean {
    if (isExternalMcpOwner(ownerId)) return false
    if (batch.id === '' || batch.text.trim() === '') return false
    this.prune()
    if (this.seenIds.has(batch.id)) return false
    const key = ownerKeyForAnnotation(ownerId)
    const bucket = this.buckets.get(key) ?? []
    bucket.push(batch)
    while (bucket.length > this.maxPerOwner) bucket.shift()
    this.buckets.set(key, bucket)
    this.seenIds.set(batch.id, this.now())
    return true
  }

  /** 按会话原子取出待写入草稿的批注；严格隔离其他 DSH 会话，避免空会话/后台会话抢占无归属批注。 */
  drain(
    sessionId: string | undefined,
    options?: { readonly includeUnowned?: boolean },
  ): readonly QueuedAnnotationBatch[] {
    this.prune()
    const results: QueuedAnnotationBatch[] = []
    const cleanSession = typeof sessionId === 'string' ? sessionId.trim() : ''
    const hasSession = cleanSession !== ''
    if (hasSession) {
      const owned = this.buckets.get(cleanSession)
      if (owned !== undefined && owned.length > 0) {
        this.buckets.delete(cleanSession)
        results.push(...owned)
      }
    }
    const allowUnowned = options?.includeUnowned === true
      || (options?.includeUnowned === undefined && hasSession)
    if (allowUnowned) {
      const unowned = this.buckets.get(UNOWNED_ANNOTATION_KEY)
      if (unowned !== undefined && unowned.length > 0) {
        this.buckets.delete(UNOWNED_ANNOTATION_KEY)
        results.push(...unowned)
      }
    }
    return results
  }

  size(ownerId?: string): number {
    this.prune()
    if (ownerId !== undefined) return this.buckets.get(ownerKeyForAnnotation(ownerId))?.length ?? 0
    let total = 0
    for (const bucket of this.buckets.values()) total += bucket.length
    return total
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs
    for (const [key, bucket] of [...this.buckets.entries()]) {
      const kept = bucket.filter(item => item.createdAt >= cutoff)
      if (kept.length === 0) this.buckets.delete(key)
      else if (kept.length !== bucket.length) this.buckets.set(key, kept)
    }
    for (const [id, seenAt] of [...this.seenIds.entries()]) {
      if (seenAt < cutoff) this.seenIds.delete(id)
    }
  }
}
