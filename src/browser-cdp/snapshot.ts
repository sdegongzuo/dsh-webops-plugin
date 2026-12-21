/**
 * 可访问性树 → 紧凑大纲 + ref 候选。
 *
 * 这是 P0 里唯一「有算法」的部分：`Accessibility.getFullAXTree` 返回的是几千个节点的平面数组，
 * 直接喂给模型既超预算又没用。这里把它压成一份**带缩进的大纲**，只保留有语义的行，
 * 并且只给**可操作**的元素分配 ref。
 *
 * 设计取舍：
 * - 不做「视觉树 + 布局」反推（Minke 的 `cdp.ts` 走那条路，5219 行）。可访问性树已经带着
 *   角色与名称，是浏览器自己算好的语义，P0 直接用它，代码量少一个数量级。
 * - 透明节点（`none` / `generic` / `InlineTextBox` 等纯布局层）只下钻、不占行。
 * - ref 只给可操作角色：给 `heading` 发 ref 只会诱使模型去「点标题」。
 * - 本模块是**纯函数**，不碰 CDP、不碰网络；ref 名由 `RefRegistry` 分配，所以这里只产出
 *   「行 + 该行是否绑定一个可操作元素」，由调用方在 publish 之后拼上真实 ref。
 *
 * @module dsh-webops-plugin/browser-cdp/snapshot
 */

import type { RefPublishRow, RefTarget } from './refs.ts'

/** AX 树里的一个值包装（`{ type, value }`）。 */
interface AxValue {
  readonly type?: string
  readonly value?: unknown
}

/** AX 树里的一条属性。 */
interface AxProperty {
  readonly name?: string
  readonly value?: AxValue
}

/** `Accessibility.getFullAXTree` 返回的节点（只声明本模块用到的字段）。 */
export interface AxNode {
  readonly nodeId: string
  readonly parentId?: string
  readonly childIds?: readonly string[]
  readonly ignored?: boolean
  readonly role?: AxValue
  readonly name?: AxValue
  readonly value?: AxValue
  readonly description?: AxValue
  readonly properties?: readonly AxProperty[]
  readonly backendDOMNodeId?: number
}

/** 大纲规模上限。超限即截断，并在结果里如实标记。 */
export interface SnapshotLimits {
  /** 最多输出多少行。 */
  readonly maxLines: number
  /** 最大下钻深度。 */
  readonly maxDepth: number
  /** 单个名称/值最多保留多少字符。 */
  readonly maxTextLength: number
  /** 大纲总字符上限。 */
  readonly maxOutlineChars: number
  /**
   * 重复折叠阈值：同一 `(role, name)` 在本次输出里出现 **≥** 该次数才折叠。
   *
   * 缺省 {@link DEFAULT_FOLD_REPEAT_THRESHOLD}。**不做成插件配置项** —— 它是实现的安全阀，
   * 不是部署旋钮；测试会显式覆盖它，用来证明阈值真的在起作用（而不是「反正都能折」）。
   */
  readonly foldRepeatThreshold?: number
}

/**
 * 重复折叠的默认阈值。
 *
 * 为什么是「全局 (role, name) 计数」而不是「同父计数」：Google SERP 的重复按钮
 * （「翻译此页」「查看详细信息」）各自挂在**不同的 listitem** 下，按父分组一条都折不到；
 * 而 8~10 条结果的跨父计数又够不着「≥10」的旧阈值。SERP 是这个问题被提出来的原始场景，
 * 阈值必须能在它身上生效，否则等于没做。
 */
export const DEFAULT_FOLD_REPEAT_THRESHOLD = 4

/** 表格行内同名动作控件的默认折叠阈值：≤12 行首屏免折叠，≥13 行照常折叠。 */
export const DEFAULT_TABLE_ROW_FOLD_THRESHOLD = 13

/** 默认上限：够覆盖常见页面，又不会把预算烧光。 */
export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = {
  maxLines: 800,
  maxDepth: 40,
  maxTextLength: 120,
  maxOutlineChars: 40_000,
  foldRepeatThreshold: DEFAULT_FOLD_REPEAT_THRESHOLD,
}

/**
 * `maxLines` 的硬上限（`webpage_snapshot` 的 `max_lines` 参数封顶）。
 *
 * 为什么封顶而不是无限：大纲直接进上下文预算，5000 行已经是一屏长文页全量（≈250KB 文本），
 * 再大就不是「紧凑大纲」了。超限按上限夹住，不报错 —— 模型要的只是「多给点」。
 */
export const MAX_SNAPSHOT_LINES = 5_000

/**
 * 文档尾部有界读取的默认/最大行数。
 *
 * `region_tail` 解决的是「旧历史把整页预算吃满、当前轮被截在 800 行之外」：它按文档
 * 顺序只保留末尾若干行，与滚动位置无关。默认 200 行足以覆盖一轮长回复的 AX 大纲，
 * 上限 800 与全页默认行数预算同量级，不允许模型把 tail 悄悄扩成整页。
 */
export const DEFAULT_TAIL_LINES = 200
export const MAX_TAIL_LINES = 800

/** 单行平均字符数（缩进 + 角色 + 名称）的估计值，用来按行数缩放字符预算。 */
const OUTLINE_CHARS_PER_LINE = 60

/**
 * 按调用方给的 `maxLines` 调整一份限额。
 *
 * 关键点：**行数预算和字符预算必须一起动**。只抬 `maxLines` 而不抬 `maxOutlineChars`，
 * 字符预算会先耗尽，模型会看到「我把 max_lines 调大了，大纲还是截断」（2026-09-14 报告
 * 里长文页截断的修法）。所以字符预算取 `max(原值, 行数 × 60)`。
 *
 * @param base - provider 配置里的默认限额。
 * @param maxLines - 调用方要求的行数上限；非法值按默认处理。
 * @returns 调整后的限额。
 */
export function resolveSnapshotLimits(base: SnapshotLimits, maxLines?: number | undefined): SnapshotLimits {
  if (maxLines === undefined || !Number.isFinite(maxLines)) return base
  const clamped = Math.max(1, Math.min(Math.floor(maxLines), MAX_SNAPSHOT_LINES))
  return {
    ...base,
    maxLines: clamped,
    maxOutlineChars: Math.max(base.maxOutlineChars, clamped * OUTLINE_CHARS_PER_LINE),
  }
}

/** 纯布局层：只下钻，不占行。 */
const TRANSPARENT_ROLES = new Set([
  'rootwebarea',
  'webarea',
  'none',
  'generic',
  'genericcontainer',
  'presentation',
  'ignored',
  'inlinetextbox',
  'linebreak',
  'inlinebox',
  'inlineblock',
  'listmarker',
  'caret',
])

/**
 * 语义容器：即使没有名称也要占一行。
 *
 * 与 {@link TRANSPARENT_ROLES} 的区别是「有没有信息量」：`div` 是纯布局，删掉它不影响理解；
 * 而「这里是列表 / 表单 / 对话框 / iframe」本身就是结构信息，模型据此才知道自己在哪一层。
 * 这些角色**不会**拿到 ref —— 能读出结构不等于能操作它。
 */
const STRUCTURAL_ROLES = new Set([
  'article',
  'blockquote',
  'dialog',
  'figure',
  'form',
  'grid',
  'group',
  'iframe',
  'list',
  'listitem',
  'main',
  'menu',
  'navigation',
  'radiogroup',
  'region',
  'row',
  'status',
  'table',
  'tablist',
  'toolbar',
])

/**
 * 可操作角色 —— 只有这些角色会拿到 ref。
 * 表偏保守：加进来的每一个角色都在告诉模型「这个可以点/可以填」。
 */
const ACTIONABLE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'disclosure-triangle',
  'gridcell',
  'link',
  'listbox',
  'menu',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'scrollbar',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
])

/** 属性里值得回显给模型的键（其余是噪音）。 */
const REPORTED_PROPERTIES = [
  'checked',
  'expanded',
  'selected',
  'disabled',
  'required',
  'readonly',
  'level',
  'pressed',
  'haspopup',
  'invalid',
  'multiselectable',
  'url',
]

const TEXT_WIDGET_ROLES = new Set(['textbox', 'searchbox'])
const NON_HOST_TEXT_ROLES = new Set(['statictext', 'inlinetextbox', 'linebreak', 'caret'])

/** {@link buildOutline} 与 {@link countReferenceableRows} 的可选过滤选项。 */
export interface SnapshotBuildOptions {
  /** 被判定为隐藏/辅助代理的可编辑节点 `backendDOMNodeId`（整棵子树跳过）。 */
  readonly hiddenEditableIds?: ReadonlySet<number>
  /** 当前页面 URL（用于同源链接压缩为相对路径 `/...`；缺省时回退尝试 `RootWebArea.url`）。 */
  readonly pageUrl?: string
  /** DOM 节点 `backendDOMNodeId -> datetime` 映射（保留 `<time>`/`<relative-time>` 精确时间）。 */
  readonly datetimeByBackendId?: ReadonlyMap<number, string>
}

/** 从 `DOMSnapshot.captureSnapshot` 提取 `<time datetime>` / `[datetime]` 节点及后代（含 shadow）的 `backendDOMNodeId -> datetime`。 */
export function collectDatetimeByBackendId(captured: {
  readonly strings?: readonly string[]
  readonly documents?: readonly {
    readonly nodes?: {
      readonly backendNodeId?: readonly number[]
      readonly parentIndex?: readonly number[]
      readonly attributes?: readonly (readonly number[])[]
    }
  }[]
}): ReadonlyMap<number, string> {
  const result = new Map<number, string>()
  const strings = captured.strings
  if (strings === undefined || captured.documents === undefined) return result
  for (const doc of captured.documents) {
    const nodes = doc.nodes
    const attrs = nodes?.attributes
    const backendIds = nodes?.backendNodeId
    const parents = nodes?.parentIndex
    if (attrs === undefined || backendIds === undefined) continue
    const direct = new Map<number, string>()
    for (let i = 0; i < attrs.length; i += 1) {
      const pairs = attrs[i]
      if (pairs === undefined || pairs.length < 2) continue
      for (let j = 0; j + 1 < pairs.length; j += 2) {
        const name = strings[pairs[j]!]
        if (name === undefined || name.toLowerCase() !== 'datetime') continue
        const raw = strings[pairs[j + 1]!]
        const dt = raw?.trim()
        if (dt !== undefined && dt.length > 0 && dt.length <= 64 && !/[\r\n]/.test(dt)) {
          direct.set(i, dt)
        }
        break
      }
    }
    if (direct.size === 0) continue
    // 先登记命中节点自身，再沿 parentIndex 为其后代（含 #text / shadowRoot 节点）继承最近 datetime。
    const resolved = new Map<number, string | null>()
    const lookup = (index: number): string | null => {
      const cached = resolved.get(index)
      if (cached !== undefined) return cached
      const directDt = direct.get(index)
      if (directDt !== undefined) {
        resolved.set(index, directDt)
        return directDt
      }
      if (parents === undefined) {
        resolved.set(index, null)
        return null
      }
      const seen = new Set<number>()
      const chain: number[] = []
      let cur: number | undefined = index
      let found: string | null = null
      while (cur !== undefined && cur >= 0 && !seen.has(cur)) {
        seen.add(cur)
        const hit = resolved.get(cur)
        if (hit !== undefined) {
          found = hit
          break
        }
        const dt = direct.get(cur)
        if (dt !== undefined) {
          found = dt
          break
        }
        chain.push(cur)
        cur = parents[cur]
      }
      for (const idx of chain) resolved.set(idx, found)
      return found
    }
    for (let i = 0; i < backendIds.length; i += 1) {
      const backendId = backendIds[i]
      if (typeof backendId !== 'number') continue
      const dt = lookup(i)
      if (dt !== null && !result.has(backendId)) result.set(backendId, dt)
    }
  }
  return result
}

/** 大纲里的一行。`targetRow` 指向同一次构建产出的 `rows` 下标。 */
export interface OutlineLine {
  readonly depth: number
  readonly text: string
  /**
   * 内部行身份（buildOutline 的候选下标），只用于 {@link sliceOutlineTail} 在「打印行」
   * 与「find 底稿」之间对齐起点。不进模型回执。
   *
   * 不能靠对象引用：`normalizeDepths()` 分别对两份数组跑，缩进被改写时会产出副本，
   * 且两份数组的祖先栈不同（底稿含折叠实例行），同一条原始行在两侧未必是同一个对象。
   */
  readonly lineId?: number
  /** AX 节点的 DOM 身份。增量比较用它做主键；没有时才退到行文本。 */
  readonly backendNodeId?: number
  /** 该行绑定了一个可操作元素时，是它在 `rows` 里的下标。 */
  readonly targetRow?: number
  /**
   * 该行的**未裁切**可访问性名称（原始空白与换行保留，超长截断到 {@link MAX_TEXT_READ_CHARS}）。
   *
   * 项 3（2026-10-07）：大纲行默认裁到 120 字符，MDN 长段落与代码行尾部模型永远看不到，
   * 而抬 max_lines 只会重印整页、救不回同一行里被裁掉的部分。这里把裁掉的部分留在底稿行上，
   * 供 webpage_find(full_text=true) 只读取回 —— 不改大纲打印、不加模型上下文。
   */
  readonly full?: string
  /**
   * 该行所在**同级 statictext 组**的完整文本（各成员未裁切名称按序以 '\n' 连接，截断规则同上）。
   *
   * 代码块在 AX 里被高亮拆成一串 statictext 行，单行 full 拿不到整块；同一个容器的同级
   * statictext 合起来才是完整代码（换行与缩进保留）。 ≥2 个同级 statictext 才产出。
   */
  readonly block?: string
  /** 本次AX树中的正文组身份；同文不同组不能按字符串合并。 */
  readonly blockId?: string
  readonly fullLength?: number
  readonly blockLength?: number
}

/** 大纲构建结果。 */
export interface SnapshotOutline {
  /**
   * 打印出来的大纲行（重复项已折叠压成标记行）。ref 名尚未回填。
   *
   * 折叠掉的元素**仍然**在 {@link SnapshotOutline.rows} 里 —— 折叠只减少打印行数，
   * 不减少可寻址元素。这是本功能的第一原则：折叠是展示层的事，不是寻址层的事。
   */
  readonly lines: readonly OutlineLine[]
  /**
   * find 的检索底稿：**打印行 ∪ 被折叠掉的实例行**，按文档顺序。
   *
   * 为什么必须有它：折叠标记向模型承诺「用 webpage_find 拿全部实例的 ref」，而 find 查的
   * 就是交给它的那份大纲文本 —— 底稿里少了被折叠的实例，这句承诺立刻变成谎话，
   * 折叠就等于真的丢了寻址能力。它不进模型上下文（模型看到的是 `lines`）。
   *
   * 为什么**不是**「所有原始行」：同名标签行与去重掉的副本行是刻意隐藏的，进了底稿就会变成
   * 一条 ref 为空的幻影命中 —— 模型手里的大纲没有这行，find 却报出来（2026-09-18 真机实测）。
   * 换句话说底稿 = `lines`（去掉折叠标记）+ `foldedInstances`，两者之外的行都不该被搜到。
   */
  readonly unfoldedLines: readonly OutlineLine[]
  /** 可操作元素，按出现顺序；ref 名由 `RefRegistry.publish` 分配。 */
  readonly rows: readonly RefPublishRow[]
  readonly truncated: boolean
  /**
   * 因预算耗尽而**没有**输出的节点数（含因 `maxDepth` 被砍掉的子树根）。
   *
   * 存在的意义是让截断「可解释」：只说 `truncated: true` 时模型不知道是差几行还是差几千行，
   * 也就无从决定「抬预算」还是「换招」（`webpage_find` / `webpage_scroll`）。
   *
   * **不含**被折叠的行：它们没丢，只是没打印（折叠数看 {@link SnapshotOutline.foldedRepeats}）。
   * 两个计数混在一起会让「要不要抬 max_lines」这个判断直接失真。
   */
  readonly droppedElements: number
  /**
   * 被折叠而未打印的**重复实例**数（口径 = `Σ(标记里的 ×N − 1)`）。
   *
   * 口径只此一个：**本次输出集合**里，因 (role, name) 重复而被压掉的实例数
   * （区域快照下就是区域内，见任务 5）。它与「区域外还有几个」是两套互不相干的计数，
   * 回执必须分开报、各自注明口径 —— 与 P2 预算那次「`truncated` 与 `truncatedByBudget`
   * 不能混报」是同一类教训：给错口径比不给更糟。
   *
   * 每个实例下面那份**与它同名的标签行**（真实按钮会带一个）跟着一起收起，但**不**计入这个数
   * —— 它不是独立元素，只是那个控件的内部文本。所以「标记说 ×5」与「本数是 4 的整数倍」永远对得上。
   */
  readonly foldedRepeats: number
  /**
   * 因**与祖先链上的某行同名**而被跳过的行数（同一名字在一条祖先链上被重复印多遍，只留一条）。
   *
   * 与 `foldedRepeats` 是两回事：那个是「平级/跨父的重复实例」，这个是「一条链上的同名嵌套」
   * （真实树上结果标题长成 `heading "X" > link "X" > text "X"` 三行同文）。也不进
   * `droppedElements` —— 信息一个字没少，只是不再重复印。
   *
   * 口径副作用：被跳过的行会让它后面的子行在缩进上「跳层」（被隐藏的中间层不再占行）。
   * 缩进仍然是真的树深度，不是错乱 —— 底稿（`unfoldedLines`）里那一层还在，find 的
   * 「所属上下文」照样能报到被隐藏的 heading。
   */
  readonly dedupedLines: number
}

/** 折叠空白并裁剪到 `maxLength`，避免一个 `aria-label` 撑爆一行。 */
function clip(raw: string, maxLength: number): string {
  const text = raw.replace(/\s+/gu, ' ').trim()
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`
}

/** 只读正文在原预算内保留首尾；省略号明确中间缺失，原文缓存不经过此函数。 */
function previewText(raw: string, maxLength: number): string {
  // 超过单项原文缓存上限时仍只显示前缀，不把缓存外尾部拼成可续读的正文。
  if (raw.length > MAX_TEXT_READ_CHARS) return clip(raw, maxLength)
  const text = raw.replace(/\s+/gu, ' ').trim()
  if (text.length <= maxLength) return text
  if (maxLength < 3) return clip(raw, maxLength)
  const headLength = Math.floor((maxLength - 1) * 2 / 3)
  const tailLength = maxLength - 1 - headLength
  // UTF-16预算仍不增加；切口落在emoji代理对中间时舍去半个字符。
  const head = text.slice(0, headLength).replace(/[\uD800-\uDBFF]$/u, '')
  const tail = text.slice(-tailLength).replace(/^[\uDC00-\uDFFF]/u, '')
  return `${head}…${tail}`
}

/**
 * 正文读取（项 3）单条文本的硬上限。原始名称不进模型上下文、只经 find(full_text) 按需读取，
 * 但一个 10MB 的 text 节点照样能把缓存撑爆 —— 截断要带账目（少了多少字符），不静默丢尾。
 */
const MAX_TEXT_READ_CHARS = 40000

/** 内部缓存上限；源长度/截断另传元数据，原文中不插入人工截断标记。 */
function capTextRead(raw: string): string {
  if (raw.length <= MAX_TEXT_READ_CHARS) return raw
  const end = /[\uD800-\uDBFF]/u.test(raw[MAX_TEXT_READ_CHARS - 1]!) && /[\uDC00-\uDFFF]/u.test(raw[MAX_TEXT_READ_CHARS]!)
    ? MAX_TEXT_READ_CHARS - 1 : MAX_TEXT_READ_CHARS
  return raw.slice(0, end)
}

/** 读取 `{ type, value }` 包装里的可展示文本。 */
function stringValue(value: AxValue | undefined): string | undefined {
  const raw = value?.value
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return undefined
}

/** 从属性数组里取一个属性值，按小写名匹配。 */
function propertyValue(node: AxNode, name: string): unknown {
  for (const property of node.properties ?? []) {
    if (property.name?.toLowerCase() === name) return property.value?.value
  }
  return undefined
}

/** 解析 HTTP(S) 源站 origin（用于同源链接相对路径压缩）；非 HTTP(S) 或非法 URL 返回 undefined。 */
function httpOriginOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

/** 对同源链接剥离 origin 前缀，并压缩超长查询参数与 40 位 commit SHA；保留跨源链接与非 HTTP(S) 协议原样。 */
function compactLinkUrl(raw: string, pageOrigin: string | undefined): string {
  let out = raw
  if (pageOrigin !== undefined && raw.startsWith(pageOrigin)) {
    if (raw.length === pageOrigin.length) return '/'
    const next = raw[pageOrigin.length]
    if (next === '/' || next === '?' || next === '#') out = raw.slice(pageOrigin.length)
  }
  const qIdx = out.indexOf('?')
  if (qIdx >= 0) {
    const hashIdx = out.indexOf('#', qIdx)
    const queryLen = (hashIdx >= 0 ? hashIdx : out.length) - qIdx - 1
    if (queryLen > 40) {
      out = `${out.slice(0, qIdx)}?…${hashIdx >= 0 ? out.slice(hashIdx) : ''}`
    }
  }
  out = out.replace(/\/commit\/([0-9a-f]{7})[0-9a-f]{33}\b/giu, '/commit/$1…')
  return out
}

/** 把 `properties` 压成 `k=v` 片段；没有任何可报告属性时返回空数组。 */
function describeProperties(node: AxNode, maxLength: number, pageOrigin?: string, role?: string): string[] {
  const parts: string[] = []
  for (const name of REPORTED_PROPERTIES) {
    const value = propertyValue(node, name)
    if (value === undefined || value === false) continue
    // Chromium AXTree 对 invalid 发送 token 字符串 "false"，并非 boolean false。
    if (name === 'invalid' && typeof value === 'string' && value.toLowerCase() === 'false') continue
    // listitem 默认层级为 1，无信息增量；保留 heading level=1 与 nested listitem level>=2。
    if (name === 'level' && role === 'listitem' && value === 1) continue
    // 装饰性图片/头像的 url 对操作无价值，只保留图片 role 与 alt 文本。
    if (name === 'url' && role === 'image') continue
    if (value === true) {
      parts.push(name)
      continue
    }
    const rawText = name === 'url' && typeof value === 'string'
      ? compactLinkUrl(value, pageOrigin)
      : String(value)
    parts.push(`${name}=${clip(rawText, maxLength)}`)
  }
  return parts
}

/** 取节点角色，统一小写；缺失时视为透明。 */
function roleOf(node: AxNode): string {
  return (stringValue(node.role) ?? 'generic').toLowerCase()
}

/** 读取 Chromium AX 的 `editable` 属性（仅认 `richtext` / `plaintext`）。 */
function editableKindOf(node: AxNode): 'richtext' | 'plaintext' | undefined {
  const raw = propertyValue(node, 'editable')
  if (typeof raw !== 'string') return undefined
  const lower = raw.toLowerCase()
  return lower === 'richtext' || lower === 'plaintext' ? lower : undefined
}

/** 折叠空白，用于判断编辑器 value 与子文本是否重复。 */
function normalizeText(raw: string): string {
  return raw.replace(/\s+/gu, ' ').trim()
}

/**
 * 一条节点对应的行文本；返回 `undefined` 表示这行不值得占位。
 *
 * 占位条件：有名称、有值、是语义容器，或者**可操作**。最后一条不能少 ——
 * 一个没有可访问性名称的按钮恰恰最需要被看见并拿到 ref。
 */
function renderLine(
  node: AxNode,
  role: string,
  name: string,
  maxLength: number,
  actionable: boolean,
  implicitEditableKind?: 'richtext' | 'plaintext',
  pageOrigin?: string,
): string | undefined {
  const rawValue = stringValue(node.value)
  const clippedValue = rawValue !== undefined ? clip(rawValue, maxLength) : ''
  const hasValue = implicitEditableKind !== undefined
    ? clippedValue.length > 0
    : rawValue !== undefined && rawValue.length > 0
  const isStaticText = role === 'statictext'
  if (!isStaticText && !actionable && !STRUCTURAL_ROLES.has(role) && name.length === 0 && !hasValue) return undefined

  const effectiveRole = implicitEditableKind !== undefined ? 'textbox' : role
  const parts = [isStaticText ? 'text' : effectiveRole]
  if (name.length > 0) parts.push(`"${name}"`)
  if (!isStaticText && hasValue) parts.push(`value="${clippedValue}"`)
  if (implicitEditableKind !== undefined) parts.push(`editable=${implicitEditableKind}`)
  if (!isStaticText) parts.push(...describeProperties(node, maxLength, pageOrigin, effectiveRole))
  return parts.join(' ')
}

/**
 * 区域外计数用的可引用行数。
 *
 * 与 {@link buildOutline} 的 `rows.length` 同一套「谁发 ref」规则，但不拼行文本、不做折叠。
 * 大页面区块观察此前为了这个差集把整页大纲建两遍。
 */
export function countReferenceableRows(
  nodes: readonly AxNode[],
  limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  options?: SnapshotBuildOptions,
): number {
  const byId = new Map<string, AxNode>()
  for (const node of nodes) byId.set(node.nodeId, node)
  const referenced = new Set<string>()
  for (const node of nodes) {
    for (const childId of node.childIds ?? []) referenced.add(childId)
  }
  const detected = nodes.filter(node => !referenced.has(node.nodeId))
  const roots = detected.length > 0 ? detected : nodes.slice(0, 1)
  const hiddenEditableIds = options?.hiddenEditableIds
  const visited = new Set<string>()
  let count = 0
  const visit = (node: AxNode, depth: number, insideEditable: boolean): void => {
    if (visited.has(node.nodeId)) return
    visited.add(node.nodeId)
    const role = roleOf(node)
    const name = clip(stringValue(node.name) ?? '', limits.maxTextLength)
    const ignored = node.ignored === true
    const editableKind = editableKindOf(node)
    const isTextWidget = !ignored && TEXT_WIDGET_ROLES.has(role)
    const explicitActionable = !ignored && ACTIONABLE_ROLES.has(role)
    const implicitEditable = !ignored
      && !explicitActionable
      && !NON_HOST_TEXT_ROLES.has(role)
      && !insideEditable
      && editableKind !== undefined
      && propertyValue(node, 'focusable') === true
    if ((isTextWidget || implicitEditable)
      && typeof node.backendDOMNodeId === 'number'
      && hiddenEditableIds?.has(node.backendDOMNodeId) === true) {
      return
    }
    const transparent = ignored || (!implicitEditable && TRANSPARENT_ROLES.has(role))
    const actionable = !transparent && (explicitActionable || implicitEditable)
    const rawValue = stringValue(node.value)
    const hasValue = implicitEditable
      ? (rawValue !== undefined && clip(rawValue, limits.maxTextLength).length > 0)
      : (rawValue !== undefined && rawValue.length > 0)
    const occupies = !transparent && (role === 'statictext' || actionable || STRUCTURAL_ROLES.has(role) || name.length > 0 || hasValue)
    if (occupies && (actionable || role === 'heading') && typeof node.backendDOMNodeId === 'number') count += 1
    if (depth >= limits.maxDepth) return
    const childDepth = occupies ? depth + 1 : depth
    const childInsideEditable = editableKind !== undefined
      ? (insideEditable || implicitEditable || isTextWidget)
      : false
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId)
      if (child !== undefined) visit(child, childDepth, childInsideEditable)
    }
  }
  for (const root of roots) visit(root, 0, false)
  return count
}

/**
 * 折叠标记行的前缀。
 *
 * 单独导出的原因：标记行是**插件自己生成的注释**，不是页面上的元素。`webpage_find` 检索的
 * 底稿万一是折叠后的那份（provider 给不出 `fullOutline` 时），没有这条前缀就会把标记行
 * 当成一条命中返回给模型 —— 没有 ref、也无法点击的幻影命中。
 */
export const FOLD_MARKER_PREFIX = '(folded) '

/**
 * 折叠标记行的文本。
 *
 * 措辞必须同时说清三件事：这里**折叠了**、一共有几个、**怎么拿回**全部实例的 ref。
 * 少最后一条，模型只会看到一个不可点的行，然后回退到「重新 snapshot」把上下文再烧一遍 ——
 * 那正好是折叠要解决的问题本身。
 *
 * @param text - 被折叠下去的那一行（代表行）的完整行文本。
 * @param size - 本组**可折叠**实例的总数（含代表行）。
 */
function foldMarker(text: string, size: number): string {
  return `${FOLD_MARKER_PREFIX}${text} ×${String(size)} — use webpage_find`
}

/**
 * 把一棵可访问性树压成大纲。
 *
 * 分两遍：
 *
 * 1. **全量走树**，产出候选行，并记录「最近祖先」关系与 (role, name) 计数；
 * 2. **折叠 + 结算预算**：先按重复计数决定哪些行不打印，再按**折叠后**的集合累计行数与字符数。
 *
 * 第 2 步的顺序是关键：折叠若发生在预算之后，省下来的行额换不到任何正文
 * （SERP 里 36 行噪音压成 6 行，本该换来正文多 30 行），折叠就只剩「看着清爽」这个作用。
 * 代价是不能再像早期实现那样「超预算即停止下钻」—— 重复计数要看完才能定，所以走完整棵树
 * （AX 树本来就整棵在内存里，多走一遍是线性的）。
 *
 * @param nodes - `Accessibility.getFullAXTree` 的原始节点数组（平面）。
 * @param limits - 规模上限，默认 {@link DEFAULT_SNAPSHOT_LIMITS}。
 * @returns 打印行、折叠前的检索底稿、可操作元素候选行，以及三套互相区分的计数。
 */
export function buildOutline(
  nodes: readonly AxNode[],
  limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  options?: SnapshotBuildOptions,
): SnapshotOutline {
  const byId = new Map<string, AxNode>()
  for (const node of nodes) byId.set(node.nodeId, node)

  // 根 = 没有被任何已知节点列为子节点的节点（顺序保持输入顺序）。
  const referenced = new Set<string>()
  for (const node of nodes) {
    for (const childId of node.childIds ?? []) referenced.add(childId)
  }
  const detected = nodes.filter(node => !referenced.has(node.nodeId))
  // 兜底：整棵树互相引用（畸形负载）时至少从第一个节点开始走，不要静默产出空大纲。
  const roots = detected.length > 0 ? detected : nodes.slice(0, 1)

  const threshold = limits.foldRepeatThreshold ?? DEFAULT_FOLD_REPEAT_THRESHOLD
  const hiddenEditableIds = options?.hiddenEditableIds
  const datetimeByBackendId = options?.datetimeByBackendId
  let pageOrigin = httpOriginOf(options?.pageUrl)
  if (pageOrigin === undefined) {
    for (const root of roots) {
      if (roleOf(root) !== 'rootwebarea') continue
      const rootUrl = propertyValue(root, 'url')
      if (typeof rootUrl === 'string') {
        pageOrigin = httpOriginOf(rootUrl)
        if (pageOrigin !== undefined) break
      }
    }
  }

  // ---- 第一遍：全量走树，产出候选行（不结算预算）----
  const candidates: { depth: number; text: string; role: string; name: string; raw: string; backendNodeId?: number; parentAxId?: string | undefined; targetRow?: number; foldKey?: string }[] = []
  const rows: RefPublishRow[] = []
  const visited = new Set<string>()
  let truncated = false
  let droppedElements = 0

  const visit = (
    node: AxNode,
    depth: number,
    ancestors: readonly string[],
    parentAxId?: string,
    codeAxId?: string,
    insideEditable = false,
    suppressedEditableText?: string,
    parentDatetime?: string,
  ): void => {
    if (visited.has(node.nodeId)) return
    visited.add(node.nodeId)

    const role = roleOf(node)
    const raw = stringValue(node.name) ?? ''
    const name = clip(raw, limits.maxTextLength)
    const ignored = node.ignored === true
    const editableKind = editableKindOf(node)
    const isTextWidget = !ignored && TEXT_WIDGET_ROLES.has(role)
    const explicitActionable = !ignored && ACTIONABLE_ROLES.has(role)
    // Chromium 对无显式 role="textbox" 的 contenteditable（如 Quill 的 div.ql-editor）
    // 仍输出 ignored=false、focusable=true、editable="richtext"|"plaintext"，但角色是 generic。
    // 只在「尚未处于可编辑宿主内」时提升一次，避免把原生 input shadow DOM、直接嵌套子编辑器
    // 与内部 <p>/StaticText 重复暴露成多个 ref；contenteditable="false" 节点无 editable 属性，
    // 自然重置 insideEditable，使孤岛内的独立编辑器与按钮仍可被识别。
    const implicitEditable = !ignored
      && !explicitActionable
      && !NON_HOST_TEXT_ROLES.has(role)
      && !insideEditable
      && editableKind !== undefined
      && propertyValue(node, 'focusable') === true
    if ((isTextWidget || implicitEditable)
      && typeof node.backendDOMNodeId === 'number'
      && hiddenEditableIds?.has(node.backendDOMNodeId) === true) {
      // 隐藏/辅助代理输入框及其 shadow 子文本（如 "aaaaaaaa"）整体跳过，不占行也不发 ref。
      return
    }
    const transparent = ignored || (!implicitEditable && TRANSPARENT_ROLES.has(role))
    const actionable = !transparent && (explicitActionable || implicitEditable)
    const effectiveRole = implicitEditable ? 'textbox' : role
    // 隐式富文本宿主如果 value 已经完整表达单段正文，跳过内容完全相同的子节点 StaticText，
    // 防止快照重复打印两份正文；find 的 fullText 仍从宿主 value 上保留。
    const rawValue = implicitEditable ? (stringValue(node.value) ?? '') : ''
    const normalizedHostValue = implicitEditable ? normalizeText(rawValue) : ''
    const skipDuplicateText = role === 'statictext'
      && suppressedEditableText !== undefined
      && suppressedEditableText.length > 0
      && normalizeText(raw) === suppressedEditableText
    // 项 3 补正（2026-10-08）：heading 也发 ref，但标成**只读锚点**（anchor=true）——
    // 同名标题的正文块定位需要它：find 拿到两条同名标题各自的锚点，
    // webpage_snapshot(region_ref=锚点) 读的就是那一节的正文。锚点只授予读权限
    // （region/locate/截图），click/fill/press 在 provider 侧就拒绝 —— 文本定位
    // 不凭空增加点击权限。其余非可操作行仍不发：逐 statictext 发 ref 会撑爆 ref 表。
    const anchorRow = !actionable && role === 'heading' && typeof node.backendDOMNodeId === 'number'

    let childDepth = depth
    const baseText = transparent || skipDuplicateText ? undefined : renderLine(
      node,
      role,
      role === 'statictext' ? previewText(raw, limits.maxTextLength) : name,
      limits.maxTextLength,
      actionable,
      implicitEditable ? editableKind : undefined,
      pageOrigin,
    )
    const nodeDatetime = typeof node.backendDOMNodeId === 'number'
      ? datetimeByBackendId?.get(node.backendDOMNodeId)
      : undefined
    const appendDatetime = baseText !== undefined
      && nodeDatetime !== undefined
      && nodeDatetime !== parentDatetime
      && !baseText.includes(nodeDatetime)
    const text = appendDatetime ? `${baseText} [${nodeDatetime}]` : baseText
    if (text !== undefined) {
      const targetRow = (actionable || anchorRow) && typeof node.backendDOMNodeId === 'number'
        ? rows.push({
          role: effectiveRole,
          name,
          backendNodeId: node.backendDOMNodeId,
          ancestorPath: ancestors.join('>'),
          ...(anchorRow ? { anchor: true as const } : {}),
        }) - 1
        : undefined
      // 只有「可操作 + 有名字 + 不是 statictext」的行才可能被折叠：
      // - 可操作：折叠是给重复**控件**去噪的，正文与结构行不在此列；
      // - 有名字：无名控件彼此之间连「重复」都谈不上，折了就是纯粹的信息丢失；
      // - statictext 永不折叠：搜索结果标题/摘要正是区分两条结果的正文（任务 1 硬约束）。
      const foldKey = actionable && name.length > 0 && role !== 'statictext'
        ? `${effectiveRole}\u0000${name}`
        : undefined
      const candidateRaw = implicitEditable && raw.length === 0 && rawValue.length > 0
        ? rawValue
        : raw
      candidates.push({
        depth,
        text,
        role: effectiveRole,
        name,
        raw: candidateRaw,
        ...typeof node.backendDOMNodeId === 'number' ? { backendNodeId: node.backendDOMNodeId } : {},
        // 代码高亮可在某个 token 外再包 generic（真实 MDN 的 &amp; 如此）。
        // 同一 code 容器按 DFS 次序合并所有 statictext；普通正文仍按原 AX 父分组，
        // 避免透明布局层把独立段落或相邻代码块拼到一起。
        parentAxId: role === 'statictext' ? codeAxId ?? parentAxId : parentAxId,
        ...targetRow !== undefined ? { targetRow } : {},
        ...foldKey !== undefined ? { foldKey } : {},
      })
      childDepth = depth + 1
    }

    if (depth >= limits.maxDepth) {
      if ((node.childIds ?? []).length > 0) {
        truncated = true
        droppedElements += 1
      }
      return
    }
    const nextAncestors = (transparent || isUnstableAncestor(node, effectiveRole, name))
      ? ancestors
      : [...ancestors, name.length > 0 ? `${effectiveRole}:${name}` : effectiveRole]
    const childInsideEditable = editableKind !== undefined
      ? (insideEditable || implicitEditable || isTextWidget)
      : false
    const nextSuppressedText = implicitEditable && normalizedHostValue.length > 0
      ? normalizedHostValue
      : (childInsideEditable ? suppressedEditableText : undefined)
    const nextParentDatetime = appendDatetime ? nodeDatetime : parentDatetime
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId)
      if (child === undefined) continue
      visit(
        child,
        childDepth,
        nextAncestors,
        node.nodeId,
        role === 'code' ? node.nodeId : codeAxId,
        childInsideEditable,
        nextSuppressedText,
        nextParentDatetime,
      )
    }
  }

  for (const root of roots) visit(root, 0, [])

  // ---- 祖先 / 后代关系：DFS 前序里「最近一个深度更小的前驱」就是父行 ----
  const parentOf: (number | undefined)[] = []
  const childrenOf = new Map<number, number[]>()
  {
    const stack: number[] = []
    for (const [index, candidate] of candidates.entries()) {
      while (stack.length > 0) {
        const top = stack[stack.length - 1]
        if (top === undefined || (candidates[top] as { depth: number }).depth < candidate.depth) break
        stack.pop()
      }
      const parent = stack[stack.length - 1]
      parentOf[index] = parent
      if (parent !== undefined) {
        const siblings = childrenOf.get(parent)
        if (siblings === undefined) childrenOf.set(parent, [index])
        else siblings.push(index)
      }
      stack.push(index)
    }
  }

  /** 某个候选行的全部后代下标（多层）。 */
  const descendantsOf = (index: number): number[] => {
    const out: number[] = []
    const pending = [...childrenOf.get(index) ?? []]
    while (pending.length > 0) {
      const next = pending.pop()
      if (next === undefined) continue
      out.push(next)
      pending.push(...childrenOf.get(next) ?? [])
    }
    return out
  }

  // ---- 同名链去重：连续的「祖先-后代且同名」的行里只留一条 ----
  //
  // 真实树上一条结果标题会长成 `heading "X" > link "X" > text "X"` 三行同文（实测），
  // 每条结果白占两行。这**不是**折叠要处理的东西：折叠管的是平级/跨父的重复实例，
  // 这里管的是同一个名字在一条祖先链上被重复印三遍。
  //
  // 与「statictext 永不折叠」不冲突：那条禁的是**把区分结果的正文折掉**；这里被跳过的行
  // 名字已经由链上保留的那行印出来了，正文一个字没少（摘要这类只属于自己的文本，
  // 祖先链上找不到同名行，照旧打印）。
  const chainHead: number[] = []
  for (const [index, candidate] of candidates.entries()) {
    const parent = parentOf[index]
    const parentCandidate = parent === undefined ? undefined : candidates[parent]
    chainHead[index] = candidate.name.length > 0
      && parentCandidate !== undefined
      && (parentCandidate as { name: string }).name === candidate.name
      ? (chainHead[parent as number] as number)
      : index
  }

  const chains = new Map<number, number[]>()
  for (const index of candidates.keys()) {
    const head = chainHead[index] as number
    const members = chains.get(head)
    if (members === undefined) chains.set(head, [index])
    else members.push(index)
  }

  /**
   * 链上留哪一行：**可操作优先**（它的 ref 是寻址能力，绝不能为了去重丢掉），
   * 同级里再取「渲染文本最长」的那行 —— 文本越长带的信息越多（`level` / `url` / `disabled`…）。
   * 并列时保最靠前（最浅）的那行：成员按出现顺序排，只在**严格更长**时才替换。
   */
  const survivorOf = (members: readonly number[]): number => {
    const actionable = members.filter(index => (candidates[index] as { targetRow?: number }).targetRow !== undefined)
    const pool = actionable.length > 0 ? actionable : members
    let best = pool[0] as number
    for (const index of pool) {
      if ((candidates[index] as { text: string }).text.length > (candidates[best] as { text: string }).text.length) best = index
    }
    return best
  }

  /** 因与祖先同名而被跳过的行下标（信息已由链上保留的那行携带，不进 `foldedRepeats`）。 */
  const redundantRows = new Set<number>()
  for (const members of chains.values()) {
    if (members.length < 2) continue
    // 护栏：一条链上出现 2 个以上可操作行就不去重。去重要留谁都是猜，而丢掉的那行带着一个**可用
    // 的 ref** —— 去重的收益只是省一行，代价是少一个能点的元素，不划算。（真实树上罕见，
    // 但「折叠不丢寻址」这条承诺没理由在去重上破例。）
    if (members.filter(index => (candidates[index] as { targetRow?: number }).targetRow !== undefined).length > 1) continue
    const survivor = survivorOf(members)
    // 若保留行（如可操作父行）不含时间标签，而同链被去重子行带 `[ISO]`，迁移到保留行避免丢失。
    const survivorCandidate = candidates[survivor] as { text: string }
    const dtMember = datetimeByBackendId !== undefined
      ? members.find((index) => {
        if (index === survivor) return false
        const m = candidates[index] as { text: string; backendNodeId?: number }
        const dt = m.backendNodeId !== undefined ? datetimeByBackendId.get(m.backendNodeId) : undefined
        return dt !== undefined && m.text.includes(`[${dt}]`) && !survivorCandidate.text.includes(dt)
      })
      : undefined
    if (dtMember !== undefined) {
      const dt = datetimeByBackendId!.get((candidates[dtMember] as { backendNodeId: number }).backendNodeId)!
      survivorCandidate.text = `${survivorCandidate.text} [${dt}]`
    }
    for (const index of members) {
      if (index !== survivor) redundantRows.add(index)
    }
  }

  // 命名交互控件/标题下的冗余叶子文本（如 `button "Assets 3" > text "Assets" + text "3"`、
  // `link ".github, (Directory)" > text ".github"`、多锚点链下逃逸同名链去重的 `text "X"`）。
  // 跳过被裁切的文本（`normalizeText(raw) !== name`），避免丢失 `fullText` 缓存。
  for (const [index, candidate] of candidates.entries()) {
    if (redundantRows.has(index)) continue
    if (candidate.role !== 'statictext' || candidate.targetRow !== undefined) continue
    if ((childrenOf.get(index)?.length ?? 0) !== 0) continue
    if (candidate.name.length === 0 || normalizeText(candidate.raw) !== candidate.name) continue
    const parentIndex = parentOf[index]
    if (parentIndex === undefined) continue
    const parent = candidates[parentIndex]
    if (parent === undefined) continue
    if (!ACTIONABLE_ROLES.has(parent.role) && parent.role !== 'heading') continue
    if (parent.name.length > 0 && parent.name.includes(candidate.name)) redundantRows.add(index)
  }

  // ---- 折叠决策：同 (role, name) 的**可折叠**实例数 ≥ 阈值即折，只留首个 ----
  //
  // 折叠单元是「实例行 + 它下面与它同名的标签行」。这一条是**真机实测**逼出来的：Chrome 的
  // 可访问性树里 `<button aria-label="翻译此页">翻译此页</button>` 会给出
  // `button "翻译此页"` 加一个子节点 `text "翻译此页"`（按钮内部的文本是独立的 StaticText）。
  // 早期实现要求「有已打印子行就不折」，于是真实页面上的重复按钮一个都折不到 ——
  // 夹具里没有这个子节点，单测全绿也照样漏。(2026-09-18 无头 Chrome 实测)
  //
  // 同时立一条护栏：子树里只要夹带了**同名标签之外**的内容就不折。折一个带真内容的容器
  // 会把内容一起吞掉，那已经不是去噪而是删信息。
  const mirrorRowsOf = (index: number): number[] | undefined => {
    const self = candidates[index] as { role: string; name: string }
    const descendants = descendantsOf(index)
    const labels: number[] = []
    for (const descendant of descendants) {
      const child = candidates[descendant] as { role: string; name: string; raw: string }
      if (child.role !== 'statictext') return undefined
      const isWhitespace = child.name.length === 0
      const isSubstringLabel = child.name.length > 0
        && normalizeText(child.raw) === child.name
        && self.name.includes(child.name)
      if (!isWhitespace && !isSubstringLabel) return undefined
      labels.push(descendant)
    }
    return labels
  }

  const foldableByKey = new Map<string, number[]>()
  /** 可能被折的行 → 它连带的同名标签行（折它时跟着一起收起）。 */
  const labelRows = new Map<number, number[]>()
  for (const [index, candidate] of candidates.entries()) {
    const key = candidate.foldKey
    if (key === undefined) continue
    const labels = mirrorRowsOf(index)
    if (labels === undefined) continue
    labelRows.set(index, labels)
    const list = foldableByKey.get(key)
    if (list === undefined) foldableByKey.set(key, [index])
    else list.push(index)
  }

  /** 代表行下标 → 本组可折叠实例总数。 */
  const foldGroups = new Map<number, number>()
  /** 被折叠掉的**实例行**下标（计数口径：它们才是「重复了几个」）。 */
  const foldedInstances = new Set<number>()
  /** 连同同名标签行在内的、不打印的行下标（标签行不算进 `foldedRepeats` —— 它们不是元素）。 */
  const hiddenRows = new Set<number>()
  const distinctTableRows = (list: readonly number[]): boolean => {
    const rowAncestors = new Set<number>()
    for (const index of list) {
      let cursor = parentOf[index]
      let rowIndex: number | undefined
      while (cursor !== undefined) {
        if ((candidates[cursor] as { role: string }).role === 'row') {
          rowIndex = cursor
          break
        }
        cursor = parentOf[cursor]
      }
      if (rowIndex === undefined || rowAncestors.has(rowIndex)) return false
      rowAncestors.add(rowIndex)
    }
    return rowAncestors.size === list.length
  }

  for (const list of foldableByKey.values()) {
    if (list.length < threshold) continue
    if (threshold === DEFAULT_FOLD_REPEAT_THRESHOLD
      && list.length < DEFAULT_TABLE_ROW_FOLD_THRESHOLD
      && distinctTableRows(list)) continue
    const first = list[0]
    if (first === undefined) continue
    foldGroups.set(first, list.length)
    // 代表行的同名标签行也是同一份重复，一并收掉：行本身已经带着名字，那行不提供任何新信息。
    for (const label of labelRows.get(first) ?? []) hiddenRows.add(label)
    for (let index = 1; index < list.length; index += 1) {
      const instance = list[index]
      if (instance === undefined) continue
      foldedInstances.add(instance)
      hiddenRows.add(instance)
      for (const label of labelRows.get(instance) ?? []) hiddenRows.add(label)
    }
  }

  // ---- 顶部全局 Header/Nav 折叠：当页面含 main 地标且其前面（不含 main 祖先）非搜索行 ≥15 时折叠 ----
  // 折叠后的节点仍全部留在 unfoldedLines 中，webpage_find 照常命中所有导航链接与 ref。
  let leadingChromeMarker: string | undefined
  const mainCandidateIndex = candidates.findIndex(c => c.role === 'main')
  if (mainCandidateIndex > 0) {
    const isSearchControl = (d: number): boolean => {
      const c = candidates[d]
      if (c === undefined) return false
      if (c.role === 'searchbox') return true
      if (c.role === 'button' || c.role === 'link' || c.role === 'combobox') {
        return /search|搜索|find/i.test(c.name)
      }
      return false
    }
    const isAncestorOfMain = new Set<number>()
    let anc = parentOf[mainCandidateIndex]
    while (anc !== undefined) {
      isAncestorOfMain.add(anc)
      anc = parentOf[anc]
    }
    const leadingFoldable: number[] = []
    for (let i = 0; i < mainCandidateIndex; i += 1) {
      if (isAncestorOfMain.has(i)) continue
      const c = candidates[i]
      if (c === undefined) continue
      if (c.role === 'statictext' && c.name.length === 0) continue
      if (hiddenRows.has(i) || redundantRows.has(i)) continue
      if (isSearchControl(i)) continue
      leadingFoldable.push(i)
    }
    if (leadingFoldable.length >= 15) {
      leadingChromeMarker = `(folded) header/nav ×${String(leadingFoldable.length)} — use webpage_find`
      for (const i of leadingFoldable) {
        foldedInstances.add(i)
        hiddenRows.add(i)
      }
    }
  }

  // ---- 第二遍：按折叠 / 去重后的集合结算预算 ----
  const lines: OutlineLine[] = []
  const unfoldedLines: OutlineLine[] = []
  let chars = 0
  let foldedRepeats = 0
  let dedupedLines = 0

  // 正文读取（项 3，2026-10-07；MDN-B 2026-10-08 修正连接方式）：代码块在 AX 里被高亮拆成
  // 一串同级 statictext。Chromium 的 staticText 对应 DOM 文本节点——**空白/换行本身就是
  // 独立的 run**（MDN 实测：token 间夹着 " "、"\n  " 这样的空白节点），所以按序**原样连接**
  // （join('')）就是渲染出的原文。任何外加分隔符都是往原文里塞页面没有的字符：
  // 旧实现 join('\n') 把 `function checkData() {…}` 打成每 token 一行，模板字符串里也多出
  // 换行，代码格式与字符串语义都被改掉（证据 MDN-code-format-mismatch.json）。
  // 代码按最近 code 祖先分组，跨越高亮 token 的透明包装；普通正文按实际 AX 父节点。
  const staticByParent = new Map<string, string[]>()
  const blockTexts = new Map<string, string>()
  const blockLengths = new Map<string, number>()
  for (const candidate of candidates) {
    if (candidate.role !== 'statictext' || candidate.parentAxId === undefined) continue
    const list = staticByParent.get(candidate.parentAxId)
    if (list === undefined) staticByParent.set(candidate.parentAxId, [candidate.raw])
    else list.push(candidate.raw)
  }
  const blockTextOf = (index: number): string | undefined => {
    const self = candidates[index]
    if (self === undefined || self.role !== 'statictext' || self.parentAxId === undefined) return undefined
    const siblings = staticByParent.get(self.parentAxId)
    if (siblings === undefined || siblings.length < 2) return undefined
    const existing = blockTexts.get(self.parentAxId)
    if (existing !== undefined) return (blockLengths.get(self.parentAxId) ?? 0) > self.raw.length ? existing : undefined
    // 首尾缩进与换行也属于代码原文，不裁掉它们。
    const block = siblings.join('')
    blockTexts.set(self.parentAxId, capTextRead(block))
    blockLengths.set(self.parentAxId, block.length)
    return block.length > self.raw.length ? capTextRead(block) : undefined
  }

  if (leadingChromeMarker !== undefined && lines.length < limits.maxLines && chars < limits.maxOutlineChars) {
    lines.push({ depth: 0, text: leadingChromeMarker })
    chars += leadingChromeMarker.length + 3
  }
  for (const [index, candidate] of candidates.entries()) {
    // 纯空白 StaticText 已在上方 staticByParent 中保留原始空白供代码块还原，
    // 输出阶段直接跳过空 `- text` 行，不计入 droppedElements 或 dedupedLines。
    if (candidate.role === 'statictext' && candidate.name.length === 0) continue
    const full = candidate.raw.length > 0 && candidate.raw !== candidate.name
      ? capTextRead(candidate.raw)
      : undefined
    const block = blockTextOf(index)
    const line: OutlineLine = {
      depth: candidate.depth,
      text: candidate.text,
      lineId: index,
      ...candidate.backendNodeId !== undefined ? { backendNodeId: candidate.backendNodeId } : {},
      ...candidate.targetRow !== undefined ? { targetRow: candidate.targetRow } : {},
      ...full !== undefined ? { full } : {},
      ...full !== undefined ? { fullLength: candidate.raw.length } : {},
      ...block !== undefined ? { block } : {},
      ...block !== undefined && candidate.parentAxId !== undefined ? { blockId: candidate.parentAxId } : {},
      ...block !== undefined && candidate.parentAxId !== undefined ? { blockLength: blockLengths.get(candidate.parentAxId)! } : {},
    }
    const foldedAway = hiddenRows.has(index)
    if (foldedAway || redundantRows.has(index)) {
      // 被折叠 / 被去重的行不占行额、不占字符额，也不算 droppedElements —— 它们没丢，只是没打印。
      //
      // 但**底稿只收被折叠掉的实例行**，不收「同名标签行」和「被去重掉的副本行」：
      // 底稿存在的唯一理由是「让 webpage_find 拿回折叠实例的 ref」，凡是本来就不该被看见的副本，
      // 进了底稿就变成一条 ref 为空的幻影命中 —— 模型看到的大纲里没有这行，find 却报出来，
      // 看起来就是坏了。(2026-09-18 真机全链路实测：翻页按钮的同名标签行全成了幻影命中)
      if (foldedInstances.has(index)) {
        unfoldedLines.push(line)
        foldedRepeats += 1
      } else if (!foldedAway) {
        dedupedLines += 1
      }
      continue
    }
    if (lines.length >= limits.maxLines || chars >= limits.maxOutlineChars) {
      truncated = true
      droppedElements += 1
      continue
    }
    lines.push(line)
    unfoldedLines.push(line)
    chars += candidate.text.length + candidate.depth * 2 + 3
    const groupSize = foldGroups.get(index)
    if (groupSize === undefined) continue
    // 标记行也占一行预算；行额见底时优先保代表行（它有 ref，能直接点）。
    if (lines.length >= limits.maxLines || chars >= limits.maxOutlineChars) continue
    const marker = foldMarker(candidate.text, groupSize)
    lines.push({ depth: candidate.depth, text: marker })
    chars += marker.length + candidate.depth * 2 + 3
  }

  return {
    lines: normalizeDepths(lines),
    unfoldedLines: normalizeDepths(unfoldedLines),
    rows,
    truncated,
    droppedElements,
    foldedRepeats,
    dedupedLines,
  }
}

/**
 * 把一串行的缩进按**保留下来的行**重新归一：第 n 层 = 「它上面共有几个保留的祖先」。
 *
 * 为什么必须做：删掉中间层（去重、折叠）之后，照抄真实深度会出现「孙子行比它后面的叔叔行
 * 深两级」这种看着像 bug 的豁口（真实树上 `listitem > heading > link` 去掉 heading 后，
 * link 停在 depth 4，而同一张卡片里的兄弟 `text` 在 depth 3）。归一后每一行都恰好比它最近的
 * 保留祖先深一层 —— 这才是读大纲的人（模型）期望的结构。
 *
 * 两个视图各归一各的：底稿里被去重的行还在，所以它的归一结果与打印视图**本就不该相同**。
 * 各自内部自洽即可 —— 每个视图里「最近一个更浅的前驱就是父」这条性质都被保留
 * （归一是一致单调的重标号），`webpage_find` 的祖先反推照样成立。
 */
function isUnstableAncestor(node: AxNode, role: string, name: string): boolean {
  if (node.ignored === true) return true
  if (TRANSPARENT_ROLES.has(role)) return true
  const trimmed = name.trim()
  if (/^[0-9a-f]{8,}$/iu.test(trimmed)) return true
  if (/\d{10,}/u.test(trimmed)) return true
  return false
}

function normalizeDepths(rows: readonly OutlineLine[]): OutlineLine[] {
  const ancestors: number[] = []
  return rows.map((line) => {
    while (ancestors.length > 0 && (ancestors[ancestors.length - 1] as number) >= line.depth) ancestors.pop()
    ancestors.push(line.depth)
    const depth = ancestors.length - 1
    return depth === line.depth ? line : { ...line, depth }
  })
}

/** {@link renderOutline} 的可选项。 */
export interface RenderOutlineOptions {
  /**
   * 渲染折叠前的完整行序列（`webpage_find` 的检索底稿）而不是打印行。
   *
   * 缺省 false —— 模型看到的是折叠后的大纲。
   */
  readonly unfoldRepeats?: boolean
}

/**
 * 回填 ref 名，产出模型看到的大纲文本（一行一个元素，缩进表示可访问性树层级）。
 *
 * @param outline - {@link buildOutline} 的结果。
 * @param refs - 与 `outline.rows` 一一对应的、已分配 ref 名的元素。
 * @param options - `unfoldRepeats: true` 时渲染折叠前的检索底稿。
 * @returns 大纲文本。
 */
export function renderOutline(
  outline: SnapshotOutline,
  refs: readonly RefTarget[],
  options: RenderOutlineOptions = {},
): string {
  const source = options.unfoldRepeats === true ? outline.unfoldedLines : outline.lines
  return source
    .map((line) => {
      const indent = '  '.repeat(line.depth)
      const target = line.targetRow === undefined ? undefined : refs[line.targetRow]
      // 只读锚点显式写成 `[anchor=…]`：与可操作 ref 一眼可辨 —— 它定位内容，不能点击。
      if (target === undefined) return `${indent}- ${line.text}`
      return `${indent}- ${line.text} [${target.anchor === true ? 'anchor' : 'ref'}=${target.ref}]`
    })
    .join('\n')
}

/**
 * 大纲顶部的浮层提示行（B2-d）。
 *
 * 为什么要占大纲第一行：无 `role=dialog` 的浮层在 AX 里排在 `<body>` **末尾**，小 `max_lines`
 * 会把它整段截掉 —— 模型看到的第一屏于是「像是可以点正文」，而实际点击全落在遮罩上。
 * 放在最前面，是因为它是这次快照里唯一「模型不查就永远不知道」的事实（与 `opened_tabs`
 * 同一条理由）。
 *
 * 只提示、不处置：自动关弹窗会误关对话框（方案 §5）。
 */
export function renderOverlayNotice(overlay: { role: string; name: string; hint: string }, hiddenBackgroundRows?: number): string {
  const who = [
    overlay.role.length > 0 ? overlay.role : 'element',
    overlay.name.length > 0 ? `"${overlay.name}"` : '',
    overlay.hint.length > 0 ? overlay.hint : '',
  ].filter(part => part.length > 0).join(' ')
  if (hiddenBackgroundRows !== undefined && hiddenBackgroundRows > 0) {
    return `OVERLAY focused: ${who} — background hidden (${String(hiddenBackgroundRows)} control(s) outside); close overlay to inspect page.`
  }
  return `OVERLAY at viewport center: ${who} — this covers the page; actionable controls may be at the end `
    + 'of the outline. Raise max_lines if truncated.'
}

/** 文档坐标下的轴对齐矩形。 */
export interface BoxRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * 把 `DOMSnapshot` 的 bounds 收成 AABB。
 * 4 个数当 `[x, y, width, height]`；8 个数当四角 quad，取 min/max。
 */
export function boundsToBox(bounds: readonly number[]): BoxRect | undefined {
  if (bounds.length >= 8) {
    const xs = [bounds[0], bounds[2], bounds[4], bounds[6]].filter((value): value is number => typeof value === 'number')
    const ys = [bounds[1], bounds[3], bounds[5], bounds[7]].filter((value): value is number => typeof value === 'number')
    if (xs.length < 4 || ys.length < 4) return undefined
    const x = Math.min(...xs)
    const y = Math.min(...ys)
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
  }
  if (bounds.length >= 4) {
    const x = bounds[0]
    const y = bounds[1]
    const width = bounds[2]
    const height = bounds[3]
    if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
    return { x, y, width, height }
  }
  return undefined
}

/** 两个矩形有交集（含边贴边）即算可见；部分入屏的元素不该丢。 */
export function boxesIntersect(left: BoxRect, right: BoxRect): boolean {
  return left.x < right.x + right.width
    && left.x + left.width > right.x
    && left.y < right.y + right.height
    && left.y + left.height > right.y
}

/**
 * 只保留 backendNodeId 落在区域内的节点，以及它们的祖先（撑住大纲结构）。
 * 区域外的兄弟不进结果。
 */
export function filterAxTreeByBackendIds(
  nodes: readonly AxNode[],
  keepBackend: ReadonlySet<number>,
): AxNode[] {
  const byId = new Map<string, AxNode>()
  const parentOf = new Map<string, string>()
  for (const node of nodes) {
    byId.set(node.nodeId, node)
    for (const childId of node.childIds ?? []) parentOf.set(childId, node.nodeId)
  }
  const keep = new Set<string>()
  for (const node of nodes) {
    if (typeof node.backendDOMNodeId !== 'number' || !keepBackend.has(node.backendDOMNodeId)) continue
    let current: string | undefined = node.nodeId
    while (current !== undefined && !keep.has(current)) {
      keep.add(current)
      current = parentOf.get(current)
    }
  }
  return nodes
    .filter(node => keep.has(node.nodeId))
    .map((node) => {
      if (node.childIds === undefined) return node
      return { ...node, childIds: node.childIds.filter(id => keep.has(id)) }
    })
}

/**
 * 把一份大纲裁成**文档顺序的末尾若干行**（`region_tail` 的实现核心）。
 *
 * 为什么不是「先按尾部 AX 节点筛再 buildOutline」：`buildOutline` 的预算截断是**从头保留**，
 * 节点子集一旦超过行数预算，被丢掉的恰好是最新回复所在的尾部 —— 正是本功能要修的毛病。
 * 所以这里先用放大的预算建出完整大纲，再在**行**这一层取后缀。
 *
 * 三件必须一起处理的事：
 * 1. `rows` 只保留尾部行引用的可操作元素，并重映射 `targetRow`（区域观察不能发布模型
 *    从未见过的 ref，`adopt()` 拿到的就是这份裁剪过的 rows）。
 * 2. `unfoldedLines`（find 的检索底稿）包含折叠实例行，用**行身份 `lineId`** 定位起点，
 *    保证底稿与打印行同范围、行号仍然逐行对齐（两份数组各自 normalizeDepths 过，不能靠引用）。
 * 3. 折叠 / 去重计数是全页口径，对尾部子集无意义，置 0 让回执不输出这两项；
 *    前面主动省略的行数由 `omittedLines` 单独报告，与 `droppedElements` 不是一回事。
 */
export function sliceOutlineTail(
  outline: SnapshotOutline,
  tailLines: number,
): { outline: SnapshotOutline; omittedLines: number } {
  const keep = Math.max(1, Math.min(Math.floor(tailLines), MAX_TAIL_LINES))
  const start = Math.max(0, outline.lines.length - keep)
  const keptLines = outline.lines.slice(start)
  // 用 lineId 而不是对象引用：两份数组都经过 normalizeDepths，同一条原始行可能已是不同对象。
  const markerAtHead = keptLines[0]?.lineId === undefined
  // 尾部第一行若是折叠标记行（无 lineId），它的代表行在 start 之前、折叠实例紧跟代表行之后。
  // 底稿起点必须落在「代表行之后」，否则这个折叠组的实例会整段丢失 —— 而打印大纲里还留着
  // 「×N 个重复」，find 就再也拿不回那些 ref 了。
  const anchorId = markerAtHead
    ? [...outline.lines.slice(0, start)].reverse().find(line => line.lineId !== undefined)?.lineId
    : keptLines.find(line => line.lineId !== undefined)?.lineId
  const anchorIndex = anchorId === undefined
    ? -1
    : outline.unfoldedLines.findIndex(line => line.lineId === anchorId)
  const unfoldedStart = anchorIndex < 0
    ? outline.unfoldedLines.length
    : markerAtHead ? anchorIndex + 1 : anchorIndex
  const keptUnfolded = unfoldedStart < 0 ? [] : outline.unfoldedLines.slice(unfoldedStart)

  const usedRows = new Set<number>()
  for (const line of keptLines) {
    if (line.targetRow !== undefined) usedRows.add(line.targetRow)
  }
  for (const line of keptUnfolded) {
    if (line.targetRow !== undefined) usedRows.add(line.targetRow)
  }
  const remap = new Map<number, number>()
  const rows: RefPublishRow[] = []
  for (let index = 0; index < outline.rows.length; index += 1) {
    if (!usedRows.has(index)) continue
    remap.set(index, rows.length)
    rows.push(outline.rows[index] as RefPublishRow)
  }
  const project = (line: OutlineLine): OutlineLine => {
    if (line.targetRow === undefined) return line
    const mapped = remap.get(line.targetRow)
    if (mapped !== undefined) return { ...line, targetRow: mapped }
    const copy: OutlineLine & { targetRow?: number } = { ...line }
    delete copy.targetRow
    return copy
  }
  return {
    outline: {
      lines: keptLines.map(project),
      unfoldedLines: keptUnfolded.map(project),
      rows,
      // tail 内没有被预算裁掉；只有超过 MAX_SNAPSHOT_LINES 的源才如实报截断。
      truncated: outline.truncated,
      droppedElements: outline.droppedElements,
      foldedRepeats: 0,
      dedupedLines: 0,
    },
    omittedLines: start,
  }
}
