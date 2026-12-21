/**
 * ref 纪元（epoch）—— P0 唯一一件「不做就会出错」的状态机。
 *
 * ## 为什么不能只靠 ref 字符串
 *
 * 一次 snapshot 给页面上每个可操作元素编号。下一次 snapshot 若从 1 重新编号，那么模型拿
 * 上一次的 `e3` 来操作时，很可能**命中一个完全不同的元素** —— 这是静默的、最难排查的错误。
 * 所以本实现用两条规则把这个可能性从根上删掉：
 *
 * 1. **序号在会话内单调递增，绝不重置。** `e1`、`e2` …… 只属于历史上某一次 snapshot；
 *    新 snapshot 从上一个纪元的最大值之后继续编号，因此「同号不同元素」不可能出现。
 * 2. **解析前先比纪元。** 持有 ref 表的永远是「当前纪元」那一份；换纪元就把整张表换掉。
 * 3. **区域快照走 {@link RefRegistry.adopt}，不换表。** 全页 `publish` 仍推进纪元；
 *    区域快照只追加新号，旧 ref 继续可用。
 * 4. **revalidate 走 {@link RefRegistry.restore}，同号装回。** `resolve` 仍然严格报 stale；
 *    最近 K 个纪元的表连同文档 `loaderId` 留在归档里，恢复时先对文档身份再对节点。
 *
 * 于是旧 ref 只会落到「表里没有」，报 `BROWSER_STALE_REF`（有过 snapshot）或
 * `BROWSER_SNAPSHOT_REQUIRED`（从来没 snapshot 过）。恢复优先 `webpage_revalidate`，
 * 失败再重新观察。
 *
 * @module dsh-webops-plugin/browser-cdp/refs
 */

import { staleMint, type RefAnchor } from './execute-anchor.ts'
import { BrowserError } from '../browser/types.ts'
import type { BrowserRef, BrowserStaleRefReason } from '../browser/types.ts'

/**
 * ref 指向的页面元素。`backendNodeId` 只在**同一份文档内**稳定，用于后续
 * `DOM.resolveNode` / `DOM.getBoxModel`；换文档后它会重新编号（实测 22/22 解析失败），
 * **不能当跨导航锚点** —— 跨重启的锚点是 `semanticKey`。
 */
export interface RefTarget {
  readonly executeAnchor?: RefAnchor
  /** 快照 ref 的最近行容器上下文哈希；写前校验用，行内容变化即 stale。 */
  readonly rowContextHash?: string
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly backendNodeId: number
  /**
   * 只读锚点（项 3 补正，2026-10-08）：`true` = 这条 ref 只授予**读**权限
   * （区域快照 region_ref / locate / 截图 / revalidate），click / fill / press 拿它会被
   * `BROWSER_READ_ONLY_ANCHOR` 就地拒绝 —— 文本/标题锚点定位内容，但不能凭空增加点击权限。
   */
  readonly anchor?: boolean
  /**
   * 恢复锚点：`hash(role + name + 稳定祖先路径)`。只参与匹配，不生成 ref 号。
   * 不出现在模型可见的 `list()` 里。
   */
  readonly semanticKey: string
  /** 元素所在 frame。缺省表示主文档。不出现在模型看见的 ref 列表里。 */
  readonly frameId?: string
  /** 发布快照时该 frame 文档的 loaderId。对不上说明框已导航或被换掉。 */
  readonly frameLoaderId?: string
  /** 发布快照时该 frame 的地址。`pushState` 不改 loader，要靠它拦住。 */
  readonly frameUrl?: string
  /** 顶层文档里包住该元素的 iframe 元素，用来判断主页面浮层。 */
  readonly rootOwnerBackendNodeId?: number
  /** 独立进程 iframe 的扁平 CDP 会话。同源框没有这一项。 */
  readonly cdpSessionId?: string
}

/** `publish` 的输入行：祖先路径可选，缺省按空路径哈希。 */
export type RefPublishRow = Omit<RefTarget, 'ref' | 'semanticKey'> & {
  readonly ancestorPath?: string
}

/**
 * D-5（方案 §5.2）：一次 `adopt()` 把哪个 ref 的指针换到了**另一个 DOM 节点**上。
 *
 * 只在 `adopt()`（区域快照）里可能出现 —— `publish()` 一律发新号，不复用指针。
 */
export interface RefRebind {
  readonly ref: string
  readonly role: string
  readonly name: string
}

/** 一次 snapshot 产出的 ref 表。 */
export interface RefPublication {
  readonly epoch: number
  readonly refs: readonly RefTarget[]
  readonly truncated: boolean
  /**
   * 本次调用里**号没变、指向的节点变了**的那些 ref。`publish()` 恒为空数组。
   *
   * 为什么必须报出来：`adopt()` 不换表，所以从改指针那一刻起到模型下次用它之间，
   * 没有任何一处代码知道发生过什么（详见方案 §5.2 的七步链）。这里只**报**、**不作废** ——
   * 作废当前纪元会把「区域快照不失效其它 ref」这条契约推翻（D-5 选 C）。
   */
  readonly rebound: readonly RefRebind[]
}

/** 归档里的一条过期纪元：revalidate 用，`resolve` 不看这里。 */
export interface ArchivedEpoch {
  readonly epoch: number
  readonly loaderId: string | undefined
  readonly target: RefTarget
}

/** 保留最近几个过期纪元；再早的精确恢复直接放弃。 */
export const ARCHIVE_EPOCH_LIMIT = 3

/** 归档条目总数上限；超出时从最旧的纪元整表丢掉。 */
export const ARCHIVE_ENTRY_CAP = 2000

/** 当前纪元 live 表上限。超出时软淘汰：丢掉元素指针，保留 semanticKey 索引。 */
export const LIVE_BINDING_CAP = 2000

/** 可序列化的恢复锚点：只存 ref 号与 semanticKey，不存元素指针。 */
export interface SemanticBinding {
  readonly ref: string
  readonly semanticKey: string
}

interface EpochArchive {
  readonly epoch: number
  readonly loaderId: string | undefined
  readonly targets: Map<string, RefTarget>
}

/**
 * 同一个 provider 里的 ref 序号。各标签不再各自从 `e1` 起算，
 * 已经发给别的标签的号也不能装进这张表。
 */
export class RefAllocator {
  private next = 0
  private readonly owners = new Map<string, string>()

  /** 发一个还没人占用的号，并记在 `ownerId` 名下。 */
  allocate(ownerId: string): string {
    this.next += 1
    const ref = `e${this.next}`
    this.owners.set(ref, ownerId)
    return ref
  }

  /**
   * 把已有的号留给 `ownerId`。别的标签已经占了就返回 false，调用方必须另发新号，
   * 不能把那个号指到本标签的元素上。
   */
  claim(ownerId: string, ref: string): boolean {
    const owner = this.owners.get(ref)
    if (owner !== undefined && owner !== ownerId) return false
    this.owners.set(ref, ownerId)
    const serial = refSerial(ref)
    if (Number.isFinite(serial) && serial > this.next) this.next = serial
    return true
  }

  /** 本标签已经用过的最大序号。之后发号只能更大，避免把旧号再发给新元素。 */
  observe(serial: number): void {
    if (Number.isFinite(serial) && serial > this.next) this.next = serial
  }
}

let nextRegistryOwner = 0

/**
 * 一个会话的 ref 状态机。**不是**并发安全的写者：它被 provider 的会话对象独占，
 * provider 内部对同一会话的操作是串行的。
 */
export class RefRegistry {
  /**
   * P0 取数钩子（方案 §4，D-7=B）：`resolve` 拒绝一次就回调一次。
   *
   * 为什么挂在**这里**而不是 provider 的某个 catch：本类的拒绝理由只有它自己知道，
   * 而 `revalidateOne` 会把这条错误**吞掉**当「归档恢复失败」处理 —— 挂在调用方会漏掉那一路。
   * 不传就是完全无副作用的默认形态（`webpage_revalidate` 之外的所有既有用例都这么用）。
   */
  private readonly onStale: ((reason: BrowserStaleRefReason) => void) | undefined
  private readonly allocator: RefAllocator | undefined
  private readonly ownerId = `r${nextRegistryOwner += 1}`

  private epoch = 0
  // 动态目标不参加语义重绑、快照归档或跨纪元恢复。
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

  /**
   * @param options.onStale - 拒绝一条 ref 时的回调；只为 P0 计数存在，见 {@link onStale}。
   */
  constructor(options?: { onStale?: (reason: BrowserStaleRefReason) => void; allocator?: RefAllocator }) {
    this.onStale = options?.onStale
    this.allocator = options?.allocator
  }

  /**
   * 当前纪元的 ref 表。
   * - `undefined`：本次会话从未成功 snapshot。
   * - 空 Map：纪元被导航作废，但历史上观察过页面。
   */
  private targets: Map<string, RefTarget> | undefined

  /** 下一个可用的 ref 序号；跨 snapshot 单调递增。 */
  private sequence = 0

  /** 当前纪元记录的文档身份（主 frame `loaderId`）。 */
  private loaderId: string | undefined

  /**
   * 当前纪元**发布时刻**的页面地址，给写前门（粗门）比对用。
   *
   * 按纪元存一条，不加在每条 `RefTarget` 上（方案 §5.1.1 的 D-6=B）：`exportBindings` /
   * 软淘汰那条链已经够重，每条 ref 背一份长 url 不划算。
   *
   * ⚠️ 它是「**快照纪元的地址**」，不是「这个元素的地址」—— `adopt()` 不推进纪元
   * （方案 §5.2），所以区域快照装上的 ref 共享的是更早那次全量快照写进来的 url。
   */
  private epochUrl: string | undefined

  /** 最近几个过期纪元，最旧在前。 */
  private readonly archives: EpochArchive[] = []

  /**
   * 重启后第一次 `publish` 才消费：semanticKey → 唯一的旧 ref。
   * 多命中的 key 不进这张表，避免静默复活。
   */
  private pendingRebind: Map<string, string> | undefined

  /** 被软淘汰的 ref → semanticKey；唯一命中时可重新绑定同一号。 */
  private readonly evicted = new Map<string, string>()

  /** live ref → 最近一次写入的时钟，给 LRU 用。 */
  private readonly lastSeen = new Map<string, number>()

  private clock = 0

  /** 当前 ref 纪元。 */
  get currentEpoch(): number {
    return this.epoch
  }

  /** 是否曾经成功 snapshot 过（用于区分 `stale_ref` 与 `snapshot_required`）。 */
  get observed(): boolean {
    return this.targets !== undefined
  }
  private fullObservedEpoch: number | undefined

  get hasFullObservation(): boolean {
    return this.fullObservedEpoch === this.epoch
  }

  /**
   * 当前纪元的发布时刻地址；从未观察、或那次 `publish` 没读到地址时为 `undefined`。
   * revalidate 的 `restore()` 会把「恢复当下」的地址补给一个没有地址的纪元（见该方法）。
   *
   * 写前门对 `undefined` 的处理是**不判定**（放行），与 `revalidate` 拿不到 `loaderId`
   * 就宁可拒绝（`document_changed`）**相反**：这里是「门没证据不该让一次正常操作失败」，
   * 那里是「恢复旧 ref 是特权，没证据就不给」。两种保守方向各对一处。
   */
  get publishedUrl(): string | undefined {
    return this.epochUrl
  }

  /**
   * 把新一批 ref 装入新纪元。每次调用都会推进纪元 —— 上一次 snapshot 的 ref 立即作废。
   * @param rows - 本次 snapshot 里按出现顺序排列的元素（尚未分配 ref 名）。
   * @param truncated - 大纲是否因规模上限被截断。
   * @param loaderId - 主 frame 的文档身份；revalidate 先拿这个比对，对不上就拒绝精确恢复。
   * @param url - 发布时刻的页面地址，写前门（粗门）用；缺省表示「身份未知」，
   *   门对此不做判定（放行），见 {@link publishedUrl}。
   * @returns 带 ref 名的完整登记结果。
   */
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
    // 空串一律归一成 `undefined`：`epochUrl` 只有「有证据 / 没证据」两态，让 `''` 混进来会让
    // 粗门既比不出东西、又挡住 `restore()` 回填（判据是「没有地址才填」）。
    this.epochUrl = url === undefined || url === '' ? undefined : url
    this.epoch += 1
    this.dynamic.clear()
    this.retiredDynamic.clear()
    this.fullObservedEpoch = this.epoch
    this.trimLive()
    // `publish()` 的号是**发新的**（跨重启复用走 `pendingRebind`，那是另一个语义：
    // 上一进程的 `backendNodeId` 属于一个已经死掉的进程，拿它比对没有意义）。
    // 所以这里恒空 —— D-5 的「号没变、指针变了」只在 `adopt()` 里成立。
    return { epoch: this.epoch, refs, truncated, rebound: [] }
  }

  /**
   * 往**当前纪元**追加映射，不推进 epoch。
   *
   * `semanticKey` **唯一**命中当前表里的一条 → 复用该 ref 号，只更新节点指针。
   * 未命中或多命中 → 分配新号。同一次调用里同一 key 出现两次也算多命中
   * （否则第一条 mint 之后第二条会把这个号偷走，两个 backendNodeId 共用一个 ref）。
   */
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

  /**
   * 把已有的 ref 号装回**当前纪元**，不分配新号、不推进 epoch。
   *
   * `adopt` 会继续单调编号，不能拿来做 revalidate：模型手里拿的是旧号。
   * 序号只在装回的号大于当前序列时才上推，绝不回退。
   * @param observedUrl - 这次恢复**当下**读到的页面地址，只用来给没有地址的纪元补上
   *   粗门依据（写前门作废过纪元 → `epochUrl` 已清空，而 revalidate 恢复的 ref 重新可用，
   *   不回填就等于把粗门对这一纪元永久关掉）。已有值一律不覆盖 —— 全量快照那份才算「发布时刻」。
   *   ⚠️ 调用方**必须**传与写前门同源的值（renderer 的 `location.href`，出自 `readPageMeta`）：
   *   `Page.getFrameTree` 那份是浏览器进程镜像，两者差一拍就会把一次正常操作误判成导航。
   *   ⚠️ `targets` 可以为空 —— 那时这一步纯粹是给纪元续依据，与恢复哪条 ref 无关；
   *   补上的基线作用于**整个纪元**，包括这次没被恢复的其它 ref（方案 §5.1.1 认下的外溢代价）。
   */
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
      // restore 装回的是普通快照 ref：它可能曾作为动态 mint 被淘汰并留在 retiredDynamic 里。
      // 号被快照接管后，旧动态身份已失效，必须清掉记录，否则该号再次从当前表消失时
      // resolve 会把它误报成 BROWSER_EXECUTE_REF_STALE（动态失效），而不是普通过期。
      this.retiredDynamic.delete(target.ref)
      this.evicted.delete(target.ref)
      this.touch(target.ref)
      const serial = refSerial(target.ref)
      if (Number.isFinite(serial) && serial > this.sequence) this.sequence = serial
    }
    this.trimLive()
  }

  /**
   * 在过期纪元里查找一个 ref。当前表里的命中不走这里 —— `resolve` 才是当前表。
   * 从新到旧扫，所以同一号若出现在多个归档里（不该发生）取最近的。
   */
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

  /**
   * 作废当前纪元（导航、人工接管）。序号**不**回退，所以旧 ref 永远不会被新元素复用。
   * @returns 推进后的纪元。
   */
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

  /**
   * 解析一个 ref。
   * @param ref - 模型给出的 ref 字符串。
   * @returns 当前纪元里该 ref 指向的元素。
   * @throws `BROWSER_SNAPSHOT_REQUIRED`（从未观察）或 `BROWSER_STALE_REF`（属于旧纪元）。
   */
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

  /** 当前纪元里这个 backendNodeId 对应的 ref。没有就 undefined，不新造。 */
  findByBackend(backendNodeId: number, mainDocumentOnly = false): RefTarget | undefined {
    if (this.targets === undefined) return undefined
    for (const target of this.targets.values()) {
      if (target.backendNodeId === backendNodeId
        && (!mainDocumentOnly || (target.frameId === undefined && target.frameUrl === undefined && target.cdpSessionId === undefined))) return target
    }
    return undefined
  }

  /** 当前纪元的全部 ref（模型可见形态）。 */
  list(): readonly BrowserRef[] {
    if (this.targets === undefined) return []
    return [...this.targets.values()].map(({ ref, role, name, anchor }) => ({
      ref,
      role,
      name,
      ...(anchor === true ? { anchor: true } : {}),
    }))
  }

  /** 可持久化的 `ref → semanticKey` 映射，不含 backendNodeId。 */
  exportBindings(): readonly SemanticBinding[] {
    const bindings: SemanticBinding[] = []
    if (this.targets !== undefined) {
      for (const { ref, semanticKey } of this.targets.values()) bindings.push({ ref, semanticKey })
    }
    for (const [ref, semanticKey] of this.evicted) bindings.push({ ref, semanticKey })
    return bindings
  }

  /**
   * 载入上一进程留下的锚点。不把会话标成已观察：第一次 `publish` 之前
   * `resolve` 仍是 `BROWSER_SNAPSHOT_REQUIRED`。下一次全页 `publish` 对**唯一**
   * key 复用旧号；缺席或多命中的在 snapshot 之后才是 stale，不复活。
   */
  hydrate(bindings: readonly SemanticBinding[]): void {
    this.loaderId = undefined
    // 落盘锚点里没有 url（`SemanticBinding` 只有 ref + semanticKey），所以重启后的 ref
    // 天生没有粗门可比 —— 写前门对此按「身份未知」处理，不假绿也不误伤（方案 §5.1.1）。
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

  /**
   * 当前表里该 key 只有一条 → 复用其号；否则发新号。
   * 扫描当前 live 表，不看归档（跨 epoch 恢复走 restore / revalidate）。
   *
   * @returns `rebound` 为真表示**号没变、`backendNodeId` 变了**（D-5）—— 调用方要把它报进回执。
   */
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
      // 同一个节点被重新观察到（区域快照覆盖到它了）不是改绑；指针换了才是。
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
      // 软淘汰只留了 semanticKey、指针**已经丢掉**，所以这里重建出来的指针必然是新的 ——
      // 不需要比较（也没有可比的东西）。语义上它同样属于 D-5：一个原本 `resolve` 会报 stale
      // 的号，现在又「活」了并且指向一个插件从未核实过的节点。
      return { target: updated, rebound: true }
    }
    const entry = this.mint(row, semanticKey)
    live.set(entry.ref, entry)
    this.touch(entry.ref)
    return { target: entry, rebound: false }
  }

  private touch(ref: string): void {
    this.clock += 1
    this.lastSeen.set(ref, this.clock)
  }

  /** 软淘汰直到 live 表不超过 {@link LIVE_BINDING_CAP}。 */
  private trimLive(): void {
    const live = this.targets
    if (live === undefined) return
    while (live.size > LIVE_BINDING_CAP) {
      let oldestRef: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const ref of live.keys()) {
        const seen = this.lastSeen.get(ref) ?? 0
        if (seen < oldestAt) {
          oldestAt = seen
          oldestRef = ref
        }
      }
      if (oldestRef === undefined) break
      const target = live.get(oldestRef)
      live.delete(oldestRef)
      this.lastSeen.delete(oldestRef)
      if (target !== undefined) this.evicted.set(oldestRef, target.semanticKey)
    }
  }

  /** 没有共享发号器时一律收下（单测注册表各自从 e1 起算）。有发号器时，别的标签占着的号拒绝。 */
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

  /** 把当前非空表推进归档，按纪元数和条目数封顶。 */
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

/**
 * semanticKey：role + 可访问名 + 稳定祖先路径。只做匹配，不生成 ref。
 */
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
