import type { AnnotationDeliveryMode } from '../browser/annotations.ts'

export const UNOWNED_ANNOTATION_KEY = '__unowned__'
export const MAX_PENDING_BATCHES_PER_OWNER = 20
export const ANNOTATION_BATCH_TTL_MS = 10 * 60 * 1000
export const ANNOTATION_PULL_TIMEOUT_MS = 25_000
export const ANNOTATION_CONSUMER_LEASE_MS = 4_000

export interface QueuedAnnotationBatch {
  readonly id: string
  readonly tabId: string
  readonly text: string
  readonly count: number
  readonly url: string
  readonly createdAt: number
}

export type AnnotationEnqueueResult = 'ok' | 'external-owner' | 'invalid' | 'duplicate' | 'no-consumer'

interface ConsumerLease {
  readonly sessionId: string | undefined
  readonly includeUnowned: boolean
  expiresAt: number
  timer: ReturnType<typeof setTimeout> | undefined
}

interface PullWaiter {
  readonly consumer: string
  readonly sessionId: string | undefined
  readonly includeUnowned: boolean
  done: boolean
  resolve: () => void
  cancel: () => void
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

function normalizeOwner(ownerId: string | undefined): string | undefined {
  return typeof ownerId === 'string' && ownerId.trim() !== '' ? ownerId.trim() : undefined
}

function normalizeConsumerId(consumerId: string | undefined): string | undefined {
  return typeof consumerId === 'string' && consumerId.trim() !== '' ? consumerId.trim().slice(0, 128) : undefined
}

function consumerKey(sessionId: string | undefined, includeUnowned: boolean): string {
  return `${sessionId ?? ''}\u0000${includeUnowned ? '1' : '0'}`
}

export class AnnotationQueue {
  private readonly buckets = new Map<string, QueuedAnnotationBatch[]>()
  private readonly seenIds = new Map<string, number>()
  private readonly consumers = new Map<string, ConsumerLease>()
  private readonly waiters = new Set<PullWaiter>()

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = ANNOTATION_BATCH_TTL_MS,
    private readonly maxPerOwner: number = MAX_PENDING_BATCHES_PER_OWNER,
    private readonly leaseMs: number = ANNOTATION_CONSUMER_LEASE_MS,
  ) {}

  enqueue(ownerId: string | undefined, batch: QueuedAnnotationBatch): boolean {
    if (isExternalMcpOwner(ownerId)) return false
    if (batch.id === '' || batch.text.trim() === '') return false
    this.prune()
    if (this.seenIds.has(batch.id)) return false
    this.push(ownerId, batch)
    return true
  }

  /** 入队并同时确认存在活跃消费端；无消费者时明确拒绝，供宿主回执并触发剪贴板回退。 */
  tryEnqueue(ownerId: string | undefined, batch: QueuedAnnotationBatch): AnnotationEnqueueResult {
    if (isExternalMcpOwner(ownerId)) return 'external-owner'
    if (batch.id === '' || batch.text.trim() === '') return 'invalid'
    this.prune()
    if (this.seenIds.has(batch.id)) return 'duplicate'
    if (!this.hasConsumer(ownerId)) return 'no-consumer'
    this.push(ownerId, batch)
    return 'ok'
  }

  private push(ownerId: string | undefined, batch: QueuedAnnotationBatch): void {
    const key = ownerKeyForAnnotation(ownerId)
    const bucket = this.buckets.get(key) ?? []
    bucket.push(batch)
    while (bucket.length > this.maxPerOwner) bucket.shift()
    this.buckets.set(key, bucket)
    this.seenIds.set(batch.id, this.now())
    this.wakeWaiters(normalizeOwner(ownerId))
  }

  private wakeWaiters(ownerId: string | undefined): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.done) continue
      const matches = ownerId !== undefined
        ? waiter.sessionId === ownerId
        : waiter.includeUnowned
      if (!matches) continue
      waiter.done = true
      this.waiters.delete(waiter)
      waiter.resolve()
    }
  }

  /** 判断指定归属（或默认无归属）当前是否有可见的拉取消费端。 */
  hasConsumer(ownerId: string | undefined): boolean {
    this.pruneExpiredConsumers()
    const owner = normalizeOwner(ownerId)
    for (const lease of this.consumers.values()) {
      if (owner !== undefined ? lease.sessionId === owner : lease.includeUnowned) return true
    }
    for (const waiter of this.waiters) {
      if (waiter.done) continue
      if (owner !== undefined ? waiter.sessionId === owner : waiter.includeUnowned) return true
    }
    return false
  }

  /** 注册长轮询消费端；有货立即返回，否则挂起至入队、超时或客户端中止。 */
  async pull(
    sessionId: string | undefined,
    includeUnowned: boolean | undefined,
    options?: {
      readonly signal?: AbortSignal | undefined
      readonly timeoutMs?: number | undefined
      readonly consumerId?: string | undefined
    },
  ): Promise<readonly QueuedAnnotationBatch[]> {
    this.prune()
    const cleanSessionId = normalizeOwner(sessionId)
    const allowUnowned = includeUnowned === true || (includeUnowned === undefined && cleanSessionId !== undefined)
    const key = consumerKey(cleanSessionId, allowUnowned)
    const consumer = normalizeConsumerId(options?.consumerId) ?? key
    this.registerConsumer(consumer, cleanSessionId, allowUnowned)
    const signal = options?.signal
    const timeoutMs = options?.timeoutMs ?? ANNOTATION_PULL_TIMEOUT_MS
    if (signal?.aborted) {
      this.dropConsumer(consumer)
      return []
    }
    const drainNow = () => this.drain(cleanSessionId, { includeUnowned: allowUnowned })
    let batches = drainNow()
    if (batches.length === 0 && timeoutMs > 0) {
      const deadline = Date.now() + timeoutMs
      while (!signal?.aborted) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const woke = await this.waitForMatch(consumer, cleanSessionId, allowUnowned, signal, remaining)
        if (!woke) break
        batches = drainNow()
        if (batches.length > 0) break
      }
    }
    if (signal?.aborted) this.dropConsumer(consumer)
    else this.releaseConsumer(consumer)
    return batches
  }

  /** 显式释放消费端（隐藏/卸载时调用，不依赖传输层是否传播 abort）；按 consumerId 精确取消，旧调用方按范围兜底。 */
  release(sessionId: string | undefined, includeUnowned: boolean | undefined, consumerId?: string): number {
    const cleanSessionId = normalizeOwner(sessionId)
    const allowUnowned = includeUnowned === true || (includeUnowned === undefined && cleanSessionId !== undefined)
    const id = normalizeConsumerId(consumerId)
    const leaseKey = id ?? consumerKey(cleanSessionId, allowUnowned)
    let released = 0
    if (this.consumers.has(leaseKey)) {
      this.dropConsumer(leaseKey)
      released += 1
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.done) continue
      const matches = id !== undefined
        ? waiter.consumer === id
        : waiter.sessionId === cleanSessionId && waiter.includeUnowned === allowUnowned
      if (!matches) continue
      waiter.done = true
      this.waiters.delete(waiter)
      waiter.cancel()
      released += 1
    }
    return released
  }

  private waitForMatch(
    consumer: string,
    sessionId: string | undefined,
    includeUnowned: boolean,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let waiter: PullWaiter | undefined
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (waiter !== undefined) this.waiters.delete(waiter)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = (): void => finish(false)
      waiter = { consumer, sessionId, includeUnowned, done: false, resolve: () => finish(true), cancel: () => finish(false) }
      this.waiters.add(waiter)
      timer = setTimeout(() => finish(false), timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private registerConsumer(key: string, sessionId: string | undefined, includeUnowned: boolean): void {
    const existing = this.consumers.get(key)
    if (existing?.timer !== undefined) clearTimeout(existing.timer)
    this.consumers.set(key, { sessionId, includeUnowned, expiresAt: Number.POSITIVE_INFINITY, timer: undefined })
  }

  private releaseConsumer(key: string): void {
    const lease = this.consumers.get(key)
    if (lease === undefined) return
    if (lease.timer !== undefined) clearTimeout(lease.timer)
    if (this.leaseMs <= 0) {
      this.consumers.delete(key)
      return
    }
    lease.expiresAt = this.now() + this.leaseMs
    lease.timer = setTimeout(() => {
      const current = this.consumers.get(key)
      if (current === lease && this.now() >= current.expiresAt) this.consumers.delete(key)
    }, this.leaseMs)
    ;(lease.timer as { unref?: () => void }).unref?.()
  }

  private dropConsumer(key: string): void {
    const lease = this.consumers.get(key)
    if (lease?.timer !== undefined) clearTimeout(lease.timer)
    this.consumers.delete(key)
  }

  private pruneExpiredConsumers(): void {
    const current = this.now()
    for (const [key, lease] of [...this.consumers.entries()]) {
      if (lease.expiresAt <= current) {
        if (lease.timer !== undefined) clearTimeout(lease.timer)
        this.consumers.delete(key)
      }
    }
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
