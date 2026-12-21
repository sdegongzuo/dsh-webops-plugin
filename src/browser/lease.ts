/**
 * 标签租约（tab lease）—— 多宿主对话对同一个受控标签页的互斥占用。
 *
 * ## 它治的是哪个缺陷
 *
 * `webpage_open` 每开一个标签页就得到一个新的 `sessionId`，而 `sessionId` 是**全局可见**的
 * （`sessions: Map` 在 provider 实例上）。于是同一个宿主进程里的两个宿主对话只要拿到彼此的
 * session id，就能读写对方的页面：清单互相串台、快照读到别人的页面、`close` 关掉别人的标签。
 * 2026-09-30 实测：两个独立对话分别开了 t2 和 t3，`list` 与 `close` 回执里都出现了对方的标签。
 *
 * 这一层给每个标签**记一个主人**：只有主人能操作，别人要先领取（空闲时）或凭一次性移交码
 * 接管（移交时）。租约是**内存态**，重启即清空（见实施方案 §3.2：不从历史回执恢复权限）。
 *
 * ## 三条状态与一条隐含状态
 *
 * | 状态 | 谁能看见 | 谁能操作 |
 * |---|---|---|
 * | `held` | 只有 owner 的默认清单 | 只有 owner |
 * | `available` | 空闲清单（只给标签 id） | 先 claim 再读写 |
 * | `handoff` | 不入普通清单 | 凭一次性移交码 claim |
 * | （无记录） | 谁都看不见 | 谁都操作不了 |
 *
 * 最后那条「无记录」是故意的：宿主标签条「+」开出来的标签、以及**没有受控父标签**的收编
 * 页面，都不猜主人 —— 猜错等于把别人的页面塞给某个对话（实施方案 §5.2）。它们既不在空闲
 * 清单里、也不能被 claim，只能由它自己的创建者重新 `open`。
 *
 * ## 时间
 *
 * 全部用**单调时钟**（`performance.now()`），不是墙钟：系统时间被改（NTP、手动校时、
 * 跨时区）不该让租约凭空提前过期或永不过期。时钟与定时器都可注入，单测据此跳过真实等待。
 *
 * 过期有两条路，缺一不可：
 * - **惰性**：每一次查询与操作先 `expire()`，保证读到的状态永远不是过期的；
 * - **定时**：一个全局定时器（不是每标签一个，避免长会话的定时器风暴）把「到期」变成
 *   真事件 —— 空闲回收要同时作废 ref 纪元与快照缓存，那件事没有任何调用方来触发。
 *
 * @module dsh-webops-plugin/browser/lease
 */

import { randomBytes, createHash } from 'node:crypto'
import { BrowserError } from './types.ts'
import type { BrowserTabLeaseState } from './types.ts'

/** 空闲租期默认值：30 分钟。首版按真实工具调用间隔调整（实施方案 §3）。 */
export const DEFAULT_TAB_LEASE_IDLE_MS = 1_800_000

/** 移交码默认有效期：5 分钟。 */
export const DEFAULT_TAB_HANDOFF_TTL_MS = 300_000

/** 占用表的主键。provider 之间不共享号空间（`cdp` 与 `electron` 各有一批标签）。 */
export function leaseKey(providerId: string, targetId: string): string {
  return `${providerId}\u0000${targetId}`
}

/** 把一个主键拆回 provider 与标签。 */
export function splitLeaseKey(key: string): { providerId: string; targetId: string } {
  const at = key.indexOf('\u0000')
  return at < 0
    ? { providerId: '', targetId: key }
    : { providerId: key.slice(0, at), targetId: key.slice(at + 1) }
}

/** 时钟与定时器。测试注入假实现，生产用单调时钟。 */
export interface TabLeaseClock {
  /** 单调毫秒（只用于比较差值，绝对值无意义）。 */
  now(): number
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
}

/**
 * 默认时钟：`performance.now()` + 一个 **unref 过**的定时器。
 *
 * unref 是必须的：定时器若把事件循环钉住，宿主进程退出会被拖到租期结束（30 分钟）。
 */
const SYSTEM_CLOCK: TabLeaseClock = {
  now: () => performance.now(),
  setTimer: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs)
    // Node 的 Timeout 有 unref；浏览器/Electron 渲染侧没有，故按可选调用。
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimer: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export interface TabLeaseConfig {
  /** 空闲多久后自动释放占用（毫秒）。 */
  readonly idleMs: number
  /** 移交码有效期（毫秒）。 */
  readonly handoffTtlMs: number
}

/** 释放原因：空闲超时 / 移交码过期。两者都要作废 ref 纪元，但回执文案不同。 */
export type TabLeaseReleaseReason = 'idle' | 'handoff-expired'

/** 占用被自动释放时的通知（宿主据此作废 ref 纪元与快照缓存）。 */
export type TabLeaseReleaseListener = (
  providerId: string,
  targetId: string,
  reason: TabLeaseReleaseReason,
) => void

/** 清单里的一项。 */
export interface TabLeaseView {
  readonly targetId: string
  readonly state: BrowserTabLeaseState
  /** 距释放 / 码过期还有多少毫秒；`available` 无期限，故缺席。 */
  readonly remainingMs?: number
}

/** 一条占用记录。 */
interface LeaseEntry {
  state: BrowserTabLeaseState
  ownerId: string | undefined
  /** 归属代次：每次换主 / 释放都 +1。旧代次的回调据此失效。 */
  generation: number
  /** 空闲时是否允许在 `scope=available` 列表里披露标题、地址与前台标记（仅人工主动交还自建页为 true）。 */
  discloseMetadata: boolean
  /** 执行中的调用数。非零时禁止释放 / 移交 / 关闭，也禁止超时回收。 */
  activeCalls: number
  /** 关闭已通过空闲检查、页面关闭尚未结束。期间禁止新调用、释放、移交和领取。 */
  closing: boolean
  /** 单调时钟上的期限：`held` 是空闲截止，`handoff` 是码截止，`available` 无意义。 */
  deadline: number
  /** 移交码的 sha256（十六进制）。**明文永不落表**。 */
  handoffHash: string | undefined
  /** 弹窗父标签的完整主键；无父（不是弹窗）时缺席。 */
  parentKey: string | undefined
}

/** 校验一个租期配置项：必须是正整数。`0` 不是「关掉门禁」的写法。 */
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

/** 哈希一个移交码。 */
function hashHandoffCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

/** 造一个 128 位密码学随机的移交码（22 字符的 base64url）。 */
export function mintHandoffCode(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * 标签占用注册表。
 *
 * 全部裁决都走这里，**不锁整个浏览器**：每个标签独立记账，不同标签可以并行操作。
 */
export class TabLeaseRegistry {
  private readonly config: TabLeaseConfig
  private readonly clock: TabLeaseClock
  private readonly entries = new Map<string, LeaseEntry>()
  private readonly releaseListeners = new Set<TabLeaseReleaseListener>()
  private readonly endListeners = new Set<(sessionId: string) => void>()

  /** 含显式释放、移交、关闭和到期，供租约私有数据销毁使用。 */
  onEnd(listener: (sessionId: string) => void): () => void {
    this.endListeners.add(listener)
    return () => this.endListeners.delete(listener)
  }

  private end(key: string): void {
    const { targetId } = splitLeaseKey(key)
    for (const listener of this.endListeners) listener(targetId)
  }
  private timer: unknown
  /**
   * 归属代次的发号器，**全局单调**。
   *
   * 为什么不是「每条记录自增」：记录会被 `forget` 掉（标签关闭），同一个 targetId 之后再
   * 登记时自增会从 0 重来 —— 于是「旧代次」与「新代次」可能撞号，一个跨越两次登记的旧
   * 回调就能核销掉新租期的计数。全局发号让任何一次归属变化都拿到一个从未出现过的号。
   */
  private generationSequence = 0

  constructor(options: { idleMs?: number; handoffTtlMs?: number; clock?: TabLeaseClock } = {}) {
    this.config = {
      idleMs: requirePositiveMs(options.idleMs ?? DEFAULT_TAB_LEASE_IDLE_MS, 'tabLeaseIdleMs'),
      handoffTtlMs: requirePositiveMs(options.handoffTtlMs ?? DEFAULT_TAB_HANDOFF_TTL_MS, 'tabHandoffTtlMs'),
    }
    this.clock = options.clock ?? SYSTEM_CLOCK
  }

  /** 生效的配置（回执与诊断用）。 */
  get configValues(): TabLeaseConfig {
    return this.config
  }

  /**
   * 订阅「占用被自动释放」。返回退订函数。
   *
   * 只有到期回收需要它 —— 显式 release / handoff / close 都在调用栈里，调用方自己就顺手
   * 作了废；空闲超时是唯一「没有调用方」的状态迁移。
   */
  onRelease(listener: TabLeaseReleaseListener): () => void {
    this.releaseListeners.add(listener)
    return () => this.releaseListeners.delete(listener)
  }

  /** 登记一个**新开的**标签，归 `ownerId` 独占。 */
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

  /**
   * 把人工主动交还的自建标签登记为空闲待领（`available`）。
   *
   * 仅在台账里**尚无记录**时生效；已在台账中的标签保留原归属（比如某对话开的标签
   * 被人工接管后再交还，应回到原对话而非转空闲）。
   */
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

  /** 该空闲标签是否允许在认领前披露标题、地址与前台标记。 */
  disclosesMetadata(providerId: string, targetId: string): boolean {
    const entry = this.entries.get(leaseKey(providerId, targetId))
    return entry?.state === 'available' && entry.discloseMetadata
  }

  /**
   * 收编一个页面自己开出来的标签，归属**跟着受控父标签走**。
   *
   * - 父有记录（`held` / `available` / `handoff`）→ 子继承同一状态；`handoff` 时父子共享
   *   同一个码哈希与截止时间，于是「领取时一并迁移」不需要第二套机制。
   * - 父没有记录（人工开的标签、或父本身就是收编来的）→ **不登记**，返回 `false`。
   *   不猜主人：猜错就是把别人的页面交出去。
   *
   * @returns 是否登记成功。
   */
  adoptChild(providerId: string, childTargetId: string, parentTargetId: string): boolean {
    this.expire()
    const parentKey = leaseKey(providerId, parentTargetId)
    const parent = this.entries.get(parentKey)
    if (parent === undefined) return false
    // 父自己没有主人时（available）也不留空子：子照样是空闲的，但必须**留记录**，
    // 否则它连空闲清单都进不去，成了谁也拿不到的僵尸标签。
    const key = leaseKey(providerId, childTargetId)
    // created 已登记的家族在 debugger-ready 后再次通报；不重置代次和在途调用。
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

  /** 摘掉一条记录（标签关闭、连接断开）。幂等。 */
  forget(providerId: string, targetId: string): void {
    const key = leaseKey(providerId, targetId)
    if (this.entries.delete(key)) this.end(key)
  }

  /** 是否在受控台账里（含空闲与移交）。 */
  has(providerId: string, targetId: string): boolean {
    this.expire()
    return this.entries.has(leaseKey(providerId, targetId))
  }

  /**
   * 只列出**该调用方自己**当前持有的 `session_id`（不泄露其他会话或用户标签），
   * 让 `BROWSER_TAB_NOT_HELD` 错误就地自解释，省去再调一轮 `webpage_tabs(list)`。
   */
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

  /**
   * 操作前的门禁：这个标签必须正被 `ownerId` 持有。
   *
   * @throws `BROWSER_TAB_NOT_HELD`：不是自己的（空闲、别人占着、移交待领、或根本没有记录）。
   * @throws `BROWSER_CALLER_REQUIRED`：调用方没有身份。
   */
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

  /**
   * 开始一次受授权的调用：`activeCalls` +1，返回**本次归属代次**。
   *
   * 代次必须沿调用链传下去，收尾时按期核销 —— 否则一次跨越了释放 / 移交的长调用，
   * 会在新 owner 的租期上把 `activeCalls` 减出负数，或者给别人的租期续期。
   */
  beginCall(providerId: string, targetId: string, ownerId: string): number {
    this.assertHeld(providerId, targetId, ownerId)
    const entry = this.entries.get(leaseKey(providerId, targetId)) as LeaseEntry
    this.throwIfClosing(entry, targetId)
    entry.activeCalls += 1
    return entry.generation
  }

  /**
   * 结束一次调用。家族中最后一个执行中的调用结束时**统一重置空闲截止**（网站或 CDP 失败也算 ——
   * 「还活着」这件事与调用成不成功无关）。
   *
   * 代次对不上（期间换过主人）时整条忽略：既不动别人租期的计数，也不给它续期。
   */
  endCall(providerId: string, targetId: string, generation: number): void {
    const key = leaseKey(providerId, targetId)
    const entry = this.entries.get(key)
    if (entry === undefined || entry.generation !== generation) return
    entry.activeCalls = Math.max(0, entry.activeCalls - 1)
    if (entry.activeCalls === 0 && entry.state === 'held' && !this.familyBusy(key)) {
      // 回收以家族为单位，续期也必须一致；否则父标签的旧截止会释放刚续期的子标签。
      const deadline = this.clock.now() + this.config.idleMs
      for (const memberKey of this.familyOf(key)) {
        const member = this.entries.get(memberKey)
        if (member?.state === 'held' && member.ownerId === entry.ownerId) member.deadline = deadline
      }
    }
    this.armTimer()
  }

  /**
   * 释放占用，**保留页面**。释放后标签进入空闲清单，等着谁领取。
   *
   * 同族标签（弹窗父子）一起转空闲，所以**全族**都不能有执行中的调用 —— 只查请求目标
   * 会把正在跑调用的子标签一并放走（§5.1）。
   *
   * @throws `BROWSER_TAB_BUSY`：本标签或它的弹窗家族里还有执行中的调用。
   */
  release(providerId: string, targetId: string, ownerId: string): void {
    this.expire()
    const key = leaseKey(providerId, targetId)
    const entry = this.requireHeld(key, targetId, ownerId, 'release')
    this.throwIfFamilyClosing(key, targetId)
    this.assertFamilyIdle(key, 'release')
    this.setAvailable(key, entry)
    this.armTimer()
  }

  /**
   * 发起移交：立即交出操作权，返回**一次性**明文移交码。
   *
   * 明文只在这一刻存在，表里只有它的哈希；发起方自己也不该留着它。
   *
   * 同族标签跟着一起移交（父子共用一个码、一个截止时间），所以活动调用的检查也是**全族**
   * 的：子标签正在跑调用时移交父标签，等于把那条调用连同操作权一起送人（§5.1）。
   *
   * @returns 明文移交码。
   * @throws `BROWSER_TAB_BUSY`：本标签或它的弹窗家族里还有执行中的调用（实施方案 §5.1）。
   */
  handoff(providerId: string, targetId: string, ownerId: string): string {
    this.expire()
    const key = leaseKey(providerId, targetId)
    this.requireHeld(key, targetId, ownerId, 'handoff')
    this.throwIfFamilyClosing(key, targetId)
    this.assertFamilyIdle(key, 'handoff')
    const code = mintHandoffCode()
    const now = this.clock.now()
    // 同族的标签（弹窗父子）跟着一起移交：父子共用一个码、一个截止时间。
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

  /**
   * 关闭前的检查：必须是主人，且没有执行中的调用（§5.1「release、handoff、close 遇到
   * activeCalls 非零直接报忙」）。
   *
   * 与 `release` 分开是因为**记录的去向不同**：释放是转空闲（页面留着），关闭是摘记录
   * （页面没了）。但两者的前置条件一样，所以共用同一段校验。
   */
  assertClosable(providerId: string, targetId: string, ownerId: string): void {
    this.expire()
    const key = leaseKey(providerId, targetId)
    const entry = this.requireHeld(key, targetId, ownerId, 'close')
    this.throwIfClosing(entry, targetId)
    this.assertFamilyIdle(key, 'close')
  }

  /** 这个标签正在关闭时拒绝操作。记录不存在时不抛，交给前面的持有检查。 */
  assertNotClosing(providerId: string, targetId: string): void {
    const entry = this.entries.get(leaseKey(providerId, targetId))
    if (entry === undefined) return
    this.throwIfClosing(entry, targetId)
  }

  /**
   * 开始关闭：先通过 {@link assertClosable}，再把记录标成关闭中。
   *
   * 关闭页面是异步的。标上之后，释放、移交、领取和新的调用都拒绝，避免关闭途中
   * 换了主人再被 `finishClose` 摘掉，或把操作派进正在关掉的页面。
   * 页面关闭失败时调用 {@link abortClose} 把标记清掉。
   * @returns 关闭开始时的归属代次。`finishClose` 代次不一致就不摘记录。
   */
  beginClose(providerId: string, targetId: string, ownerId: string): number {
    this.assertClosable(providerId, targetId, ownerId)
    const entry = this.entries.get(leaseKey(providerId, targetId)) as LeaseEntry
    entry.closing = true
    return entry.generation
  }

  /** 页面关闭失败：只清掉同代次的关闭标记，记录和页面都留着。 */
  abortClose(providerId: string, targetId: string, generation: number): void {
    const entry = this.entries.get(leaseKey(providerId, targetId))
    if (entry === undefined || entry.generation !== generation) return
    entry.closing = false
  }

  /**
   * 页面已经关掉：仅当记录仍是开始关闭时的主人、代次和关闭标记时才摘掉。
   * 对不上就留下记录，不删掉关闭期间新出现的占用。
   */
  finishClose(providerId: string, targetId: string, ownerId: string, generation: number): void {
    const key = leaseKey(providerId, targetId)
    const entry = this.entries.get(key)
    if (entry === undefined) return
    if (entry.generation !== generation || entry.ownerId !== ownerId || entry.closing !== true) return
    this.entries.delete(key)
    this.end(key)
  }

  /**
   * 领取一个空闲 / 移交待领的标签。
   *
   * 幂等：重复领取自己仍持有的标签**成功且不推进代次**（实施方案 §3.2）。
   *
   * @returns 归属是否真的变了。调用方据此决定要不要作废 ref 纪元 —— 幂等领取若也作废，
   *   就会凭空把模型手上的 ref 全废掉，那是「同号装回」这条路走不通的直接原因。
   * @throws `BROWSER_TAB_OCCUPIED`：另一个对话正持有它。
   * @throws `BROWSER_HANDOFF_INVALID`：码错、过期或已消费。
   */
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
    // 带码领取只能消费当前有效的移交；不能退回普通空闲领取或同 owner 的幂等领取。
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
      // 同族里已经在别人手上的那些不动（正常情况下不会出现：同族状态总是一起迁移）。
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

  /** 本对话占用的标签（默认清单）。 */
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

  /** 本运行实例里空闲待领的标签 id（只给 id —— 领取前不披露页面内容）。 */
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

  /** 一条记录的状态视图；不在表里时返回 `undefined`。 */
  view(providerId: string, targetId: string): TabLeaseView | undefined {
    this.expire()
    const entry = this.entries.get(leaseKey(providerId, targetId))
    return entry === undefined ? undefined : this.viewOf(targetId, entry)
  }

  /**
   * 表里存的**哈希**（诊断 / 断言用）。
   *
   * 存在的意义只有一条：把「表里只有哈希、没有明文」变成可断言的事实。它永远不回明文 ——
   * 明文在 `handoff()` 返回之后就不存在于本模块的任何状态里。
   */
  storedHandoffHash(providerId: string, targetId: string): string | undefined {
    return this.entries.get(leaseKey(providerId, targetId))?.handoffHash
  }

  /** 卸载：清空表与定时器。 */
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

  /** 发一个新代次。只有真正换了归属（登记 / 领取 / 移交 / 释放 / 回收）才调用。 */
  private allocateGeneration(): number {
    this.generationSequence += 1
    return this.generationSequence
  }

  /** 取一条 `held` 记录，并核对主人。 */
  private requireHeld(key: string, targetId: string, ownerId: string, action: string): LeaseEntry {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.state !== 'held' || entry.ownerId !== ownerId) {
      // 复用门禁的三种文案，避免「release 失败」与「操作失败」讲两套话。
      this.assertHeld(...this.partsOf(key), ownerId)
      // assertHeld 不抛 = 状态在它跑完之后又变了（不可能，除非未来引入并发）；兜一个。
      throw new BrowserError(
        `session "${targetId}" is no longer held by this conversation, so it cannot be ${action}ed`,
        'BROWSER_TAB_NOT_HELD',
      )
    }
    return entry
  }

  /**
   * 执行中的调用非零时拒绝释放 / 移交 / 关闭。
   *
   * 为什么不排队等：等待会把「一次工具调用」变成「不确定时长」的阻塞（对方可能正在跑
   * 30 秒的 wait），而模型需要的恰恰是一个能立刻决策的答案 —— 报忙、让它下轮再来。
   */
  private throwIfClosing(entry: LeaseEntry, targetId: string): void {
    if (!entry.closing) return
    throw new BrowserError(
      `session "${targetId}" is closing. New calls, release, handoff and claim are refused until that close finishes, `
      + 'and nothing was dispatched.',
      'BROWSER_TAB_BUSY',
    )
  }

  /** 家族里有一条正在关闭时，释放、移交和领取会改写整族，所以整族都拒绝。 */
  private throwIfFamilyClosing(key: string, targetId: string): void {
    if (!this.familyClosing(key)) return
    throw new BrowserError(
      `session "${targetId}" is closing, or a popup in its family is closing. Release, handoff and claim are refused `
      + 'until that close finishes, and nothing was dispatched.',
      'BROWSER_TAB_BUSY',
    )
  }

  /** 家族里是否有一条正在关闭。回收以家族为单位，关闭中的成员不能被一起转走。 */
  private familyClosing(key: string): boolean {
    for (const memberKey of this.familyOf(key)) {
      if (this.entries.get(memberKey)?.closing === true) return true
    }
    return false
  }

  private assertIdle(entry: LeaseEntry, targetId: string, action: string): void {
    if (entry.activeCalls === 0) return
    // `release` 直接加 `ed` 会拼出 "releaseed"，`close` 加 `d` 才是 "closed"（既有文案）。
    const past = action.endsWith('e') ? `${action}d` : `${action}ed`
    throw new BrowserError(
      `session "${targetId}" has ${String(entry.activeCalls)} call(s) still running, so it cannot be `
      + `${past} right now. This IS retryable: wait for those calls to finish and send the same `
      + 'request again — the plugin will not interrupt an operation in flight.',
      'BROWSER_TAB_BUSY',
    )
  }

  /**
   * 释放 / 移交 / 关闭前的**全族**活动调用检查。
   *
   * 单看请求目标是不够的：迁移是以家族为单位做的，只查目标会让「子标签正在跑调用」这一
   * 事实被漏掉 —— 调用还在旧 owner 名下跑着，操作权却已经易主（§5.1）。
   *
   * @throws `BROWSER_TAB_BUSY`：家族里任一条记录还有执行中的调用（文案点名那个标签）。
   */
  private assertFamilyIdle(key: string, action: string): void {
    for (const memberKey of this.familyOf(key)) {
      const member = this.entries.get(memberKey)
      if (member === undefined) continue
      this.assertIdle(member, splitLeaseKey(memberKey).targetId, action)
    }
  }

  /** 家族里是否还有执行中的调用（含自己）。 */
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

  /**
   * 与本标签同族（弹窗父子）的全部标签 id，**含自己**。
   *
   * 受控入口用它做「迁移波及了谁」的查询：ref 纪元作废与快照缓存清理都必须**逐个**做，
   * 只作废请求目标会给新主人留下旧主人的 ref（§3.2）。成员关系不随迁移变化，所以迁移
   * 前后取都一样。
   */
  familyTargets(providerId: string, targetId: string): string[] {
    return this.familyOf(leaseKey(providerId, targetId)).map(key => splitLeaseKey(key).targetId)
  }

  /** 当前主人；空闲 / 移交待领 / 没有记录时是 `undefined`。回执过滤用（不猜无主标签）。 */
  ownerOf(providerId: string, targetId: string): string | undefined {
    return this.entries.get(leaseKey(providerId, targetId))?.ownerId
  }

  /**
   * 转空闲（释放占用，保留页面）。
   *
   * ⚠ 这里**不发** `onRelease` 通知 —— 那条通知的语义是「占用被自动回收」（超时 / 移交码
   * 过期），订阅方靠它补做超时路径上的清理。显式 `release` / `handoff` 由受控入口按
   * `familyTargets()` 逐个作废 ref 与缓存（`BrowserTabsResult.affectedSessionIds`），
   * 两头各走各的，不重叠。以后新增订阅者时别在这里补发 —— 那会双触发。
   */
  private setAvailable(key: string, entry: LeaseEntry): void {
    // 同族一起转：弹窗父子共用状态，留一个 held 会造出「半个主人」。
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

  /**
   * 同族标签：沿父链向上找到根，再把根的所有后代并进来。
   *
   * 弹窗只有一层，但迭代到不动点更稳妥（未来若出现「弹窗里再弹窗」不必改这里）。
   */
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

  /**
   * 惰性过期：每次查询 / 操作前跑一遍。
   *
   * 定时器可能因为宿主卡顿、事件循环阻塞而迟到很久，所以**不能**只信定时器：
   * 判据永远是「当下这一刻有没有过 deadline」。
   */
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
    // activeCalls 非零时**不得**超时释放（§3.1）：一次跨越截止时间的长调用不能被截断。
    // 判据是**全族**的：回收以家族为单位（弹窗父子一起转空闲），只看自己到期没到期会
    // 把正在跑调用的子标签一起放走，让旧调用与新主人的操作重叠。整族跳过而不是只跳过
    // 忙的那一条 —— 留下「半个家族」等于造出半个主人。
    for (const key of dueIdle) {
      const entry = this.entries.get(key)
      if (entry === undefined || this.familyBusy(key)) continue
      // 同一族里可能好几条一起到期：第一条 `retire` 已经把整族转走了，后面的不该再跑一遍
      // （那会白白再推进一次代次）。关闭中的标签也不回收，免得和正在进行的关闭抢记录。
      if (entry.state !== 'held' || this.familyClosing(key)) continue
      this.retire(key, entry, 'idle')
    }
    // 移交码过期不涉及活动调用：能进入 handoff 状态本身就说明当时全族都是闲的。
    // 第一条 retire 会把整族转成 available，后面的条目必须再看一眼状态，否则同一家族会被作废两次。
    for (const key of dueHandoff) {
      const entry = this.entries.get(key)
      if (entry === undefined || entry.state !== 'handoff' || this.familyClosing(key)) continue
      this.retire(key, entry, 'handoff-expired')
    }
    this.armTimer()
  }

  /**
   * 到期回收一条记录。**只释放占用，保留页面**（实施方案 §3.1.6）—— 原主人必须重新领取；
   * 别人已经领走时明确拒绝，不等待、不抢占。
   */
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
      // 通知按**标签**粒度发：宿主需要逐个作废 ref 纪元。
      const { providerId, targetId } = splitLeaseKey(memberKey)
      if (wasHeld || reason === 'handoff-expired') {
        this.end(memberKey)
        for (const listener of [...this.releaseListeners]) listener(providerId, targetId, reason)
      }
    }
  }

  /**
   * 重排全局定时器：取全表**最近的一个期限**。
   *
   * 一个定时器管全表（而不是每标签一个）：长会话动辄几十个标签，每标签一个定时器就是
   * 定时器风暴，而这里真正需要的只是「下一次该醒来的时刻」。
   */
  private armTimer(): void {
    const now = this.clock.now()
    let next = Number.POSITIVE_INFINITY
    for (const [key, entry] of this.entries) {
      if (!Number.isFinite(entry.deadline)) continue
      if (entry.state === 'held' && entry.activeCalls > 0) continue
      // 已经过期却还在表里 = 家族里有调用在跑（expire 整族跳过）。这时**不能**按 1ms 重排
      // 定时器：那会变成每毫秒一轮全表遍历的空转。交给 endCall 唤醒 —— 调用收尾时那里会
      // 重排定时器，那时家族不再忙，这一轮到期就会真正被回收。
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
