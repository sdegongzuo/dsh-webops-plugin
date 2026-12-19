/**
 * 从中性的「已观测记录」里派生出面板要显示的状态。
 *
 * 这里刻意**不 import 任何 dsh 客户端类型**：面板要读的对话快照（`ChatSnapshot`）与
 * 工具调用切片（`ToolCallBlock`）属于别的插件，形状会随上游演化；插件一旦写死它们的
 * 类型，上游一次改名就会让整个 UI 构建失败。所以本模块只认结构、不认类型别名，
 * 输入声明为 `unknown` 并逐层防御性收窄——拿不到就退化成「没有浏览器活动」，
 * 而不是让面板崩掉。
 *
 * 好处是这一层可以完全用固定数据单测（见 `observation.test.ts`），不需要跑客户端运行时。
 */

/** wire 之后仍然保持结构不变、可直接喂给授权加载器的图片附件引用。 */
export interface WireImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name: string | undefined
}

/** 会话里的一次 `webpage_*` 调用，运行中与已结算统一成同一个形状。 */
export interface BrowserCall {
  /** 按会话中的 run_code 遍历顺序从 1 编号，直调不填。 */
  readonly ptcBatchIndex?: number
  readonly callId: string
  readonly toolName: string
  /** 已拿到结果（`tool-result` 节点）为 true；仍在跑为 false。 */
  readonly settled: boolean
  readonly isError: boolean
  /** 模型发出的原始参数 JSON。 */
  readonly argsRaw: string
  /** 已结算结果里 `text` 块拼接出的正文。 */
  readonly resultText: string
  /** 结果里的第一张图（`webpage_screenshot` 用）。 */
  readonly image: WireImageRef | undefined
}

/** 面板渲染所需的全部状态，由 {@link observeBrowser} 从调用列表一次性算出。 */
export interface BrowserObservation {
  /** 最近一次调用；整个会话没有浏览器活动时为 `undefined`。 */
  readonly latest: BrowserCall | undefined
  /** 是否有调用仍在运行。 */
  readonly running: boolean
  /** 最新有效页面观察的自报地址（L8：click 导航、历史后退、execute 都能更新）。 */
  readonly url: string | undefined
  /** 最新有效页面观察的自报标题；只有参数兜底或无回执标题时为 `undefined`。 */
  readonly title: string | undefined
  /**
   * 当前地址所属的受控标签（回执 `session_id=t9` 里的 `t9`）。
   * 地址来自参数兜底（而非回执观察）时为 `undefined` —— 那次调用还没带回「这是哪个标签」。
   */
  readonly sessionId: string | undefined
  readonly calls: number
  readonly snapshots: number
  readonly screenshots: number
  readonly failures: number
}

/** 本插件认领的工具名前缀。 */
export const BROWSER_TOOL_PREFIX = 'webpage_'

/**
 * 「页面没有 <title>」时工具层回执里的占位文案前缀。
 *
 * 逐字取自 `src/tool-browser/common-output.ts` 的 formatSessionOutput 与
 * `snapshot-output.ts` 的 formatSnapshotOutput（两处完全相同）：
 * `(empty — the document sets no <title>, or it is still loading)`。
 * 这里只取独特片段，不取全句：既不会把 `(empty) cart` 这类真实标题误判掉，也能容忍
 * 上游在句尾增删标点。判据是**显示层的**——它只决定面板要不要把这句解释当页面标题。
 */
const EMPTY_TITLE_PREFIX = '(empty — the document sets no <title>'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value as readonly unknown[] : []
}

/** 该工具名是不是本插件的。 */
export function isBrowserToolName(name: unknown): name is string {
  return typeof name === 'string' && name.startsWith(BROWSER_TOOL_PREFIX)
}

/** 拼接结果里的文本块；非文本块（图片等）留给 {@link imageOf}。 */
function textOf(content: unknown): string {
  const parts: string[] = []
  for (const part of asArray(content)) {
    const block = asRecord(part)
    if (block === undefined || block.type !== 'text') continue
    const text = asString(block.text)
    if (text !== undefined && text !== '') parts.push(text)
  }
  return parts.join('\n')
}

/** 取结果里的第一张图；`ImageBlock.attachment` 的字段在 wire 前后是同一组。 */
function imageOf(content: unknown): WireImageRef | undefined {
  for (const part of asArray(content)) {
    const block = asRecord(part)
    if (block === undefined || block.type !== 'image') continue
    const ref = asRecord(block.attachment)
    if (ref === undefined) continue
    const attachmentId = asString(ref.attachmentId)
    const mediaType = asString(ref.mediaType)
    if (attachmentId === undefined || mediaType === undefined) continue
    return {
      attachmentId,
      mediaType,
      bytes: asNumber(ref.bytes),
      width: asNumber(ref.width),
      height: asNumber(ref.height),
      name: asString(ref.name),
    }
  }
  return undefined
}

/** 从参数 JSON 里取 `url`；模型写的参数不保证是合法 JSON，解析失败即视为没有。 */
export function parseBrowserUrl(argsRaw: string): string | undefined {
  if (argsRaw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(argsRaw)
  } catch {
    return undefined
  }
  const record = asRecord(parsed)
  const url = record === undefined ? undefined : asString(record.url)
  return url === undefined || url === '' ? undefined : url
}

/** 一次「页面此刻在哪」的观测：实际地址 + 标题 + 它属于哪个受控标签。 */
export interface PageObservation {
  readonly url: string
  readonly title: string | undefined
  readonly sessionId: string | undefined
  /**
   * 回执头部自报的 ref epoch（页面身份的单调序号，同一标签内只增不减）。
   * 用它识别「晚到旧结果」：同标签内 epoch 更小的回执是过时观察，不得覆盖新状态。
   * tabs 行不带 epoch，按宿主保证的模型调用顺序应用。
   */
  readonly epoch: number | undefined
}

/** 回执头部里的受控标签号（`session_id=t9 (ref epoch …)` → `t9`）。 */
const SESSION_ID_PATTERN = /session_id=([^\s),]+)/

/** 尾部「`, ref epoch 4)` / `, ref epoch 4).`」——epoch 序号紧贴行尾。 */
const EPOCH_TAIL = /, ref epoch (\d+)\)?\.?$/

/**
 * 把 `(now at …)` / `(at …)` 括号内的载荷拆成地址、标题与 epoch。
 *
 * 边界按「最后一个 `, ref epoch N`」与行尾定位，**不**把地址自身的逗号、括号当分隔符
 * （独立验收：`/chapter?x=a,b(c)` 被旧正则截断到 `a`）。剥掉 epoch 段后：
 * `URL — 标题`（动作族带标题）或裸 `URL`（execute 不带标题）。
 */
function parseAtPayload(payload: string): { url: string; title: string | undefined; epoch: number | undefined } | undefined {
  const epochMatch = EPOCH_TAIL.exec(payload)
  const epoch = epochMatch === null ? undefined : Number(epochMatch[1])
  const body = epochMatch === null ? payload : payload.slice(0, epochMatch.index)
  // 地址不含空白；首个「 — 」之后的都是标题（标题里再出现「 — 」属于标题本身）。
  const dash = body.indexOf(' — ')
  const url = dash === -1 ? body : body.slice(0, dash)
  const title = dash === -1 ? undefined : body.slice(dash + ' — '.length)
  if (!/^https?:\/\/\S+$/.test(url)) return undefined
  return { url, title, epoch }
}

/**
 * 从成功回执里取出工具**自报**的页面身份（地址/标题/标签/epoch）（L8-20261008 独立验收）。
 *
 * 面板地址不能只看参数里的 `url`：click 引发的导航、真实历史后退（`history=back`）、
 * 重定向都不带 url 参数，旧实现让地址永远停在最后一次 open/navigate 的参数值上。
 * 各回执的**首行头部是工具自己生成的**（页面内容只能出现在头部之后、且大纲行都以
 * `- ` 开头），所以只解析与工具族匹配的头部形状，回执正文里的不可信文本伪造不出观察；
 * execute 的参数 expression 与回执正文（如 `{"href":…}`、站点里的 `/event`、
 * `batchexecute` 链接）都不参与页面身份推断：
 *
 * - open / navigate / snapshot：首行就是地址，`title:` 行与 session 行在前三行；
 * - click / fill / press / scroll / wait：`… done on session_id=t9 (now at URL — 标题, ref epoch N).`；
 * - execute：`Runtime.evaluate on session_id=t9 (at URL, ref epoch N)`；工具调用只接受 async 函数体字段；
 * - tabs：只认 `[foreground]` 行 —— 那是「当前页」的权威观察（无 epoch）。
 *
 * 失败与运行中的调用不算观察（动作没落地或没回话，页面状态未知）。
 */
export function observedPage(call: BrowserCall): PageObservation | undefined {
  if (!call.settled || call.isError || call.resultText === '') return undefined
  const firstLine = call.resultText.slice(0, call.resultText.indexOf('\n') === -1 ? undefined : call.resultText.indexOf('\n'))
  switch (call.toolName) {
    case 'webpage_open':
    case 'webpage_navigate':
    case 'webpage_snapshot': {
      // 首行必须是**纯**地址；会话头按行首锚定，页面标题里伪造的 `session_id=` 认不出。
      const lines = call.resultText.split('\n', 3)
      const url = lines[0] ?? ''
      if (!/^https?:\/\/\S+$/.test(url)) return undefined
      // title 行与 session 行都在前三行内；二者都按整行锚定，不扫正文。
      let title: string | undefined
      let sessionId: string | undefined
      let epoch: number | undefined
      for (const line of lines.slice(1)) {
        const titleMatch = /^title: (.*)$/.exec(line)
        if (titleMatch !== null) {
          // 「没有标题」在回执里**不是空串**，而是工具层的一句占位文案
          // （`common-output.ts` 的 formatSessionOutput 与 `snapshot-output.ts` 的
          // formatSnapshotOutput 逐字相同：`(empty — the document sets no <title>, …)`）。
          // 只把空串当「没标题」的话，这句面向模型的解释会被当成页面标题显示在面板上，
          // 还会顺路流进本会话访问列表的 PageVisit.title —— 一轮真实会话里 9 次确认访问
          // 有 8 次被记成这句文案，面板等于在报「页面叫这个名字」。
          //
          // 判据要足够窄，否则会误伤真实标题：页面把标题写成「(empty) cart」或
          // 「(empty results)」时，用 `startsWith('(empty')` 会把这类真实标题丢掉。
          // 占位文案有独特片段 `'(empty — the document sets no <title>'`，真实标题几乎
          // 不可能撞上它；用 `startsWith` 到这个片段为止，上游在句尾改标点也不会让判据
          // 静默失效（比整串比较稳），又不会波及 `(empty) xxx`。它也不会被页面伪造：
          // 只解析工具自己生成的 `title:` 行（行首锚定、限前三行），页面正文拿不到这个位置。
          const raw = titleMatch[1]
          title = raw === undefined || raw === '' || raw.startsWith(EMPTY_TITLE_PREFIX) ? undefined : raw
          continue
        }
        const sessionMatch = /^session_id=(\S+)/.exec(line)
        if (sessionMatch !== null) {
          sessionId = sessionMatch[1]
          const epochMatch = /ref epoch (\d+)/.exec(line)
          epoch = epochMatch === null ? undefined : Number(epochMatch[1])
        }
      }
      return { url, title, sessionId, epoch }
    }
    case 'webpage_click':
    case 'webpage_hover':
    case 'webpage_drag':
    case 'webpage_fill':
    case 'webpage_press':
    case 'webpage_scroll':
    case 'webpage_mouse':
    case 'webpage_input':
    case 'webpage_wait': {
      if (!/^\S+ done on session_id=/.test(firstLine)) return undefined
      const at = firstLine.indexOf('(now at ')
      if (at === -1) return undefined
      // 载荷终止于行尾最后一个 `)`（可带句点）；地址后跟 ` — 标题` 或直接接 `, ref epoch`。
      const payload = parseAtPayload(firstLine.slice(at + '(now at '.length).replace(/\)\.?$/, ''))
      if (payload === undefined) return undefined
      return { url: payload.url, title: payload.title, sessionId: SESSION_ID_PATTERN.exec(firstLine)?.[1], epoch: payload.epoch }
    }
    case 'webpage_execute': {
      const at = firstLine.indexOf('(at ')
      if (at === -1) return undefined
      // 同上：按「最后的 `, ref epoch N`」取边界，地址里的逗号/括号（`?x=a,b(c)`）不截断。
      const payload = parseAtPayload(firstLine.slice(at + '(at '.length).replace(/\)$/, ''))
      if (payload === undefined) return undefined
      return { url: payload.url, title: payload.title, sessionId: SESSION_ID_PATTERN.exec(firstLine)?.[1], epoch: payload.epoch }
    }
    case 'webpage_tabs': {
      // 标签清单里「当前页」只认前台行；后台行的地址与标签号都不是这个面板要显示的状态。
      // 只接受本对话持有清单；available/release/handoff 不代表当前页面归属。
      if (!/HELD BY THIS CONVERSATION|Your held tab\(s\) now:|your held tab\(s\) are:/.test(firstLine)) return undefined
      const row = /^- session_id=(\S+) \[foreground\] — (https?:\/\/\S+?)(?: \((.*?)\))?(?: \| .*)?$/m.exec(call.resultText)
      if (row === null || row[1] === undefined || row[2] === undefined) return undefined
      return { url: row[2], title: row[3] === '' ? undefined : row[3], sessionId: row[1], epoch: undefined }
    }
    default:
      return undefined
  }
}

/**
 * 把一个工具调用切片（运行中或已结算）收窄成 {@link BrowserCall}。
 * @param block - `ToolCallBlock`：有 `kind` 为已结算，否则为运行中。
 * @param toolName - 分发用的 wire 工具名。
 */
export function callFromBlock(block: unknown, toolName: string): BrowserCall {
  const record = asRecord(block) ?? {}
  const settled = record.kind === 'tool-result'
  const call = asRecord(record.call)
  return {
    callId: asString(record.callId) ?? '',
    toolName,
    settled,
    isError: record.isError === true,
    argsRaw: (settled ? asString(call?.argsRaw) : asString(record.argsRaw)) ?? '',
    resultText: settled ? textOf(record.content) : '',
    image: settled ? imageOf(record.content) : undefined,
  }
}

/**
 * 从对话快照里抽出全部 `webpage_*` 调用。
 *
 * 保留 `legacy.nodes` 与 `legacy.runningCalls` 的根调用顺序，再按宿主提供的 `subCalls`
 * 顺序逐层展开。子调用各自判断状态，运行中的根也可能已有结算的子调用。
 * 截断的历史节点若缺少 `call`，仍继续查看它的子调用。
 * @param chatSnapshot - `ui-chat` 的 `ChatSnapshot`；形状不符时返回空列表。
 */
export function browserCallsFrom(chatSnapshot: unknown): readonly BrowserCall[] {
  const legacy = asRecord(asRecord(chatSnapshot)?.legacy)
  if (legacy === undefined) return []
  const calls: BrowserCall[] = []
  const visited = new WeakSet<object>()
  const callIndices = new Map<string, number>()

  let batchCount = 0
  const batches = new Map<string, number>()
  function visit(node: unknown, ptcBatchIndex?: number): void {
    const record = asRecord(node)
    if (record === undefined || visited.has(record)) return
    visited.add(record)

    const name = record.kind === 'tool-result' ? asRecord(record.call)?.name : record.name
    if (name === 'run_code') {
      const id = typeof record.callId === 'string' ? record.callId : ''
      ptcBatchIndex = batches.get(id) ?? ++batchCount
      if (id !== '') batches.set(id, ptcBatchIndex)
    }
    if (isBrowserToolName(name)) {
      const raw = callFromBlock(record, name)
      const call = ptcBatchIndex === undefined ? raw : { ...raw, ptcBatchIndex }
      const index = callIndices.get(call.callId)
      if (index === undefined) {
        if (call.callId !== '') callIndices.set(call.callId, calls.length)
        calls.push(call)
      } else {
        const previous = calls[index]
        if (previous !== undefined) {
          const best = call.settled && !previous.settled ? call : previous
          const batch = previous.ptcBatchIndex ?? ptcBatchIndex
          calls[index] = batch === undefined ? best : { ...best, ptcBatchIndex: batch }
        }
      }
    }

    for (const child of asArray(record.subCalls)) visit(child, ptcBatchIndex)
  }

  for (const node of asArray(legacy.nodes)) {
    if (asRecord(node)?.kind === 'tool-result') visit(node)
  }
  for (const node of asArray(legacy.runningCalls)) visit(node)
  return calls
}

/**
 * 汇总整个会话的浏览器活动。
 *
 * 地址语义（L8-20261008 独立验收）：**最新有效的页面观察优先** —— 成功的回执观察
 * （含 click 导航、真实历史后退、execute 自报地址、tabs 前台行）优先于参数兜底，且
 * 失败的调用不产生任何观察（导航失败的 url 参数不得把地址改到一个没去成的地方）。
 * 运行中的调用同样不算观察，等回话落地再更新。
 *
 * 宿主按模型调用顺序提交结果；后来的 tabs 观察可以更新当前状态。
 * 同标签回执的 ref epoch 单调递增，低 epoch 结果额外按过时观察丢弃。
 * 多标签时地址跟随最新有效观察所在的标签（{@link BrowserObservation.sessionId} 同步跟走）。
 * @param calls - 按时间顺序排列的调用列表（{@link browserCallsFrom} 的输出）。
 */
export function observeBrowser(calls: readonly BrowserCall[]): BrowserObservation {
  let url: string | undefined
  let title: string | undefined
  let sessionId: string | undefined
  /** 每个受控标签已见过的最大 ref epoch；晚到旧结果的判据。 */
  const sessionEpochs = new Map<string, number>()
  let running = false
  let snapshots = 0
  let screenshots = 0
  let failures = 0
  for (const call of calls) {
    if (!call.settled) running = true
    if (call.settled && call.isError) failures += 1
    if (call.toolName === 'webpage_snapshot') snapshots += 1
    if (call.toolName === 'webpage_screenshot') screenshots += 1
    const observed = observedPage(call)
    if (observed !== undefined) {
      if (observed.sessionId !== undefined) {
        const prevEpoch = sessionEpochs.get(observed.sessionId)
        if (observed.epoch === undefined) {
          // tabs 按调用顺序观察本对话持有页；旧版动作缺 epoch 时保持保守。
          if (prevEpoch !== undefined && call.toolName !== 'webpage_tabs') continue
        } else {
          if (prevEpoch !== undefined && observed.epoch < prevEpoch) continue
          sessionEpochs.set(observed.sessionId, Math.max(prevEpoch ?? observed.epoch, observed.epoch))
        }
      }
      const samePage = sessionId === observed.sessionId && url === observed.url
      title = observed.title ?? (samePage ? title : undefined)
      url = observed.url
      sessionId = observed.sessionId
      continue
    }
    // 仅 open/navigate 的成功旧版回执可退回 url 参数，其他工具参数不是页面身份。
    if (call.settled && !call.isError && (call.toolName === 'webpage_open' || call.toolName === 'webpage_navigate')) {
      const argUrl = parseBrowserUrl(call.argsRaw)
      if (argUrl !== undefined) {
        url = argUrl
        title = undefined
        sessionId = undefined
      }
    }
  }
  return {
    latest: calls.at(-1),
    running,
    url,
    title,
    sessionId,
    calls: calls.length,
    snapshots,
    screenshots,
    failures,
  }
}

/**
 * 本会话「访问过的一个页面」—— 面板要多列的第二种视图。
 *
 * 与 {@link BrowserObservation} 的区别是**回放 vs 快照**：观察对象只回答「现在在哪一页」，
 * 而模型这轮会话常常已经翻过好几页（点进章节、真实后退、开新标签），用户想知道的是
 * 「它到底去了哪些页面」。所以这里按调用顺序累积，而不是取最新一次。
 */
export interface PageVisit {
  /** 确认访问的地址（来自成功回执头部，或 open/navigate 成功时的参数兜底）。 */
  readonly url: string
  readonly title: string | undefined
  /** 该次访问所属的受控标签；拿不到为 undefined。 */
  readonly sessionId: string | undefined
  /** 首次出现的调用序号（calls 数组下标），用于排序；客户端拿不到墙钟时间。 */
  readonly order: number
  /** 这次访问是否失败（失败只保留目标地址，见下）。 */
  readonly ok: boolean
}

/**
 * 把整个会话的调用列表聚合成「访问列表」。
 *
 * 三条口径，都直接决定面板会不会说谎：
 *
 * 1. **只算成功且带页面身份的调用**。地址优先取 {@link observedPage} 的回执自报值
 *    （click 导航、真实后退、execute 的 `(at …)`、tabs 前台行都算），这样翻页留下的
 *    痕迹不会因为参数里没有 url 而丢失。open/navigate 成功但回执没有头部时，退回
 *    {@link parseBrowserUrl} 的 url 参数 —— 与 {@link observeBrowser} 的兜底同一口径，
 *    只是这两族工具的 url 参数才表示「页面身份」。
 * 2. **失败调用的 url 只是目标，不是访问**。这一点最容易写错：`webpage_navigate` 失败时
 *    参数里照样有一个完全正常的 url，把它当访问记进去，面板就会声称「本会话访问过
 *    /dead」，而实际上那次导航根本没落地（TLS 失败、404、被取消、截断的旧节点都这样）。
 *    失败调用因此单独记 `ok:false`，并把 `title` / `sessionId` 留空 —— 没落地就没有页面
 *    可观察，编一个标题等于伪造证据。它也不与同址的成功记录合并：同一地址先失败后成功
 *    是两次不同的事实（失败一次 + 成功一次），合并成一条会抹掉「这里失败过」。
 * 3. **按地址去重**。成功项同一 url 只留一条，标题/标签取第一个拿到的非空值，`order`
 *    保持首次出现 —— 列表是「去过哪些页」的索引而不是时序回放，重复访问不该让同一页
 *    占三行。失败项同理，同一目标反复失败仍是一条（保留首次 order）。重复失败往往是
 *    模型重试，逐条列出来只会把列表撑成噪声。
 *
 * 运行中的调用不算访问：还没回话，页面状态未知 —— 与 {@link observeBrowser} 一致。
 * 形状不符的调用（工具名不认识、参数不是合法 JSON、回执头部对不上）逐条跳过，不抛错。
 * @param calls - 按时间顺序排列的调用列表（{@link browserCallsFrom} 的输出）。
 */
export function visitedPages(calls: readonly BrowserCall[]): readonly PageVisit[] {
  /** 成功项：`url → 首次 order + 目前最好的标题/标签`。 */
  const visited = new Map<string, { title: string | undefined; sessionId: string | undefined; order: number }>()
  /** 失败项：`目标 url → 首次 order`。只存目标，不存任何页面身份。 */
  const failed = new Map<string, number>()
  for (const [order, call] of calls.entries()) {
    if (!call.settled) continue
    if (call.isError) {
      const target = parseBrowserUrl(call.argsRaw)
      // 连目标地址都解析不出来（例如失败的 click 只带 ref）就不记：面板列不出一条
      // 没有任何地址的行，那只会变成一行没法点也没法读的噪声。
      if (target !== undefined && !failed.has(target)) failed.set(target, order)
      continue
    }
    const observed = observedPage(call)
    const fallback = observed === undefined && (call.toolName === 'webpage_open' || call.toolName === 'webpage_navigate')
      ? parseBrowserUrl(call.argsRaw)
      : undefined
    const url = observed?.url ?? fallback
    if (url === undefined) continue
    const existing = visited.get(url)
    if (existing === undefined) {
      visited.set(url, { title: observed?.title, sessionId: observed?.sessionId, order })
      continue
    }
    // 后一次观察缺字段（execute/tabs 不带标题、参数兜底拿不到标签）时不抹掉已确认的身份。
    if (existing.title === undefined && observed?.title !== undefined) existing.title = observed.title
    if (existing.sessionId === undefined && observed?.sessionId !== undefined) existing.sessionId = observed.sessionId
  }
  const visits: PageVisit[] = []
  for (const [url, entry] of visited) {
    visits.push({ url, title: entry.title, sessionId: entry.sessionId, order: entry.order, ok: true })
  }
  for (const [url, order] of failed) {
    visits.push({ url, title: undefined, sessionId: undefined, order, ok: false })
  }
  // 成功项与失败项各自由 Map 的插入顺序给出，合并后必须显式按首次出现排序。
  return visits.sort((left, right) => left.order - right.order)
}
