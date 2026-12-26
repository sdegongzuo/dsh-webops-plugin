export const DEFAULT_BATCH_NAV_THRESHOLD = 3
export const DEFAULT_BATCH_NAV_COOLDOWN_MS = 60_000
export const DEFAULT_BATCH_NAV_COOLDOWN_NAVIGATIONS = 3
const MAX_TRACKED_OWNERS = 512

const RESET_TOOLS = new Set(['webpage_interact', 'webpage_file', 'webpage_execute'])

export interface BatchNavObserveInput {
  readonly tool: string
  readonly args: Readonly<Record<string, unknown>>
  readonly url?: string
  readonly ok: boolean
}

export interface BatchNavDetection {
  readonly origin: string
  readonly count: number
  readonly hint: string
}

/** 仅提取 http/https 的 origin，避免把路径、查询串或令牌带入提示轨。 */
export function originOfHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export function formatBatchNavHint(origin: string, count: number): string {
  return `检测到连续 ${String(count)} 次同源（${origin}）只读导航：若目标是批量读取多页内容，请改用单次 webpage_execute(mode="script") 配合 ops.fetch（Promise.all 并发，返回精简 JSON），不要继续逐页 navigate 消耗预算；需要页面交互或写操作时可忽略本提示。`
}

/**
 * 追踪同一会话内连续同源只读 webpage_navigate（允许中间穿插 snapshot/debug）。
 * 一旦发生 interact/file/execute 则清零，避免把正常多步表单/业务流程误判为逐页采集退化。
 */
export class SequentialNavTracker {
  private readonly threshold: number
  private origin: string | undefined
  private count = 0
  private lastHintAtCount = 0
  private lastHintAtMs = Number.NEGATIVE_INFINITY

  constructor(threshold = DEFAULT_BATCH_NAV_THRESHOLD) {
    this.threshold = Math.max(2, threshold)
  }

  reset(): void {
    this.origin = undefined
    this.count = 0
    this.lastHintAtCount = 0
    this.lastHintAtMs = Number.NEGATIVE_INFINITY
  }

  observe(input: BatchNavObserveInput): BatchNavDetection | undefined {
    if (RESET_TOOLS.has(input.tool)) {
      this.reset()
      return undefined
    }
    if (input.tool !== 'webpage_navigate' || !input.ok) return undefined
    if (typeof input.args['history'] === 'string' && input.args['history'].length > 0) return undefined
    const origin = originOfHttpUrl(input.url) ?? originOfHttpUrl(input.args['url'])
    if (origin === undefined) return undefined
    if (origin === this.origin) {
      this.count += 1
    } else {
      this.origin = origin
      this.count = 1
      this.lastHintAtCount = 0
      this.lastHintAtMs = Number.NEGATIVE_INFINITY
    }
    if (this.count < this.threshold) return undefined
    return {
      origin,
      count: this.count,
      hint: formatBatchNavHint(origin, this.count),
    }
  }

  /** 带轻量冷却的桌面端触发判断，避免连续翻页每轮重复刷屏。 */
  observeWithCooldown(
    input: BatchNavObserveInput,
    options: { readonly now?: number; readonly cooldownNavs?: number; readonly cooldownMs?: number } = {},
  ): BatchNavDetection | undefined {
    const detected = this.observe(input)
    if (detected === undefined) return undefined
    const now = options.now ?? Date.now()
    const cooldownNavs = options.cooldownNavs ?? DEFAULT_BATCH_NAV_COOLDOWN_NAVIGATIONS
    const cooldownMs = options.cooldownMs ?? DEFAULT_BATCH_NAV_COOLDOWN_MS
    if (this.lastHintAtCount > 0
      && detected.count - this.lastHintAtCount < cooldownNavs
      && now - this.lastHintAtMs < cooldownMs) {
      return undefined
    }
    this.lastHintAtCount = detected.count
    this.lastHintAtMs = now
    return detected
  }
}

const desktopTrackers = new Map<string, SequentialNavTracker>()

function isExternalGatewayOwner(ownerId: string): boolean {
  return ownerId.startsWith('ext:')
}

function getOrCreateTracker(ownerId: string): SequentialNavTracker {
  const existing = desktopTrackers.get(ownerId)
  if (existing !== undefined) {
    desktopTrackers.delete(ownerId)
    desktopTrackers.set(ownerId, existing)
    return existing
  }
  if (desktopTrackers.size >= MAX_TRACKED_OWNERS) {
    const oldest = desktopTrackers.keys().next().value
    if (oldest !== undefined) desktopTrackers.delete(oldest)
  }
  const created = new SequentialNavTracker()
  desktopTrackers.set(ownerId, created)
  return created
}

export function noteDesktopBatchNavTool(ownerId: string, tool: string): void {
  if (!ownerId || isExternalGatewayOwner(ownerId)) return
  if (!RESET_TOOLS.has(tool)) return
  desktopTrackers.get(ownerId)?.reset()
}

export function observeDesktopSequentialNav(
  ownerId: string,
  args: Readonly<Record<string, unknown>>,
  url: string | undefined,
  now?: number,
): string | undefined {
  if (!ownerId || isExternalGatewayOwner(ownerId)) return undefined
  const detected = getOrCreateTracker(ownerId).observeWithCooldown(
    { tool: 'webpage_navigate', args, ...(url === undefined ? {} : { url }), ok: true },
    now === undefined ? {} : { now },
  )
  return detected?.hint
}

export function clearBatchNavStateForOwner(ownerId: string): void {
  desktopTrackers.delete(ownerId)
}
