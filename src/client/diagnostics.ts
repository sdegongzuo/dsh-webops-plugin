/**
 * 把面板里已经有的原始材料拼成一段**可粘贴的诊断报告**：插件版本、运行环境、页面身份、
 * 会话统计，以及每条调用的参数原文、原始回执、错误码与几条「责任面」线索。
 *
 * ## 为什么单列一层
 *
 * 客户端的「一键复制」要做两件事——排版文本、写剪贴板。排版是纯函数，可以脱离浏览器
 * 单测（`diagnostics.test.ts`）；写剪贴板在打包态要过两道坎，都收在 {@link copyText} 里：
 *
 * 1. `dsh-app://` 是自定义协议，`navigator.clipboard` 只在 secure context 可用。取不到
 *    或被拒时退回 `document.execCommand('copy')`（Electron 渲染进程里稳定可用）。
 * 2. 两条路都失败时返回 `false`，由按钮显示「复制失败」，而不是假装复制成功——面板是
 *    排障现场，说谎比沉默糟。
 *
 * ## 为什么带「线索」行
 *
 * 用户要的是「判断这是插件的原因还是模型的原因」。报告只呈现**事实**，不下结论：参数
 * 是不是合法 JSON、是不是与上一次失败逐字相同（模型在重试）、回执里的错误码属于哪一层
 * （`BROWSER_EXECUTE_*` 是工具侧校验，`BROWSER_TAB_*` 是页面归属）。这些判断留给读的人。
 *
 * 时间维度刻意缺席：客户端只有调用顺序，没有墙钟（见 `observation.ts` 的 `order` 注释），
 * 所以报告用「会话内第 N 次」而不是编一个时间戳。
 *
 * ## 报告不能说假话
 *
 * 报告的价值全在「它敢不敢承认不知道」。几条硬性约束，改这个文件时不要松：
 *
 * 1. **页面 / 目标 / 未知是三件事**（{@link pageOfCall}）：只有回执自报过的地址才叫页面；
 *    参数里的 url 只是目标；两者都没有就写「地址未知」，不拿面板当前页顶替。
 * 2. **单行事实值一律过 {@link inline}**：值来自模型参数与页面文本，带换行就能注入假的
 *    事实行，带 `## ` 就能改报告结构。
 * 3. **错误码只认首行行首**（{@link errorCodeOf}）：回执正文里出现 `[BROWSER_…]` 是正文，
 *    不是这次调用的错误码。判据**只有位置这一条**：首行行首（至多一个 `Error: ` 前缀）是码
 *    就取它，不再看首行后文里是否又出现一段「回执形状」—— 页面异常原文与那种形状同形，
 *    按它弃权会把真码连权威 Recovery 一起丢掉（理由与代价不对称见那个函数）。
 * 4. **空参数、`null`、写坏的 JSON 是三档**（{@link argsCheckOf}）：空串不参与重试判定。
 * 5. **标题数报告条数，统计数会话全量**：两个分母同时写清，别让读者以为报告漏了条目。
 * 6. **修复指引只摘原文，不自编动作**（{@link recoveryOf}）：恢复建议的唯一权威来源是
 *    `src/browser/types.ts` 的 `BROWSER_ERROR_RECOVERY`，由 `presentBrowserError` 追加进
 *    message。这里再从回执里抄一份，上游一改就变成第二条自相矛盾的指引。
 * 7. **只摘有出处的那一段**（{@link recoveryOf} / {@link dispatchStateOf}）：`Recovery:` 与
 *    `dispatch_state=` 都是**可被正文复现的普通文本** —— 回执正文里有模型参数（`webpage_find`
 *    会把 query 原样拼进 Error）与页面报错原文，同一行里再出现一次同形成分毫不奇怪。所以两者
 *    都只认工具自己的位置（message 末尾的整段后缀、或覆盖正文形态首行的类型标记
 *    `receipt=error_projection` 加第二行整行），不按「全文第一个命中」摘；`Recovery:` 还额外
 *    与该码在 `BROWSER_ERROR_RECOVERY` 里的条目逐字对账。判据放错一边的后果不对称：把正文
 *    抬成指引只是误导，把「已经执行」误报成「没有派发」会让人重发一次。
 *
 *    覆盖正文形态与折叠形态都会写 `dispatch_state=not_dispatched`，两者靠**首行类型标记**
 *    区分（{@link isProjectionReceipt}），不靠正文形状：`webpage_execute` 会把页面异常的
 *    `stack` 原样拼进 message，页面文本能自己凑出「第二行整行 + 一行 `Recovery observation:`」，
 *    靠形状猜就会把普通执行失败报成「没派发」并丢掉该码的权威 Recovery 段。
 *
 * 8. **`not_dispatched` 不是「可以照原样重发」**：它只说明原动作没发出去，重发还得满足该工具
 *    回执里给出的条件。报告文案与 prompt 都不许把它单列成安全重发条件（见 `locales.ts`）。
 * 9. **别的标签上的成功不算这条失败的后续**（{@link laterSuccessesOf}）：把 t2 的成功写成 t1 失败的
 *    「后续进展」，读者会以为这边已经做完了 —— 那是报告说了假话，比少给证据糟得多。判据只到
 *    「明确能排除」为止：两侧标签号都有值且不相等才排除，任一缺失一律保留（无法判定不等于不同）。
 *    成功侧的标签号按证据强度取（{@link successTabOf}）：先认回执自报，只有「`session_id` 必填
 *    且不会换标签」的白名单工具才回落参数，其余工具一律不回落 —— 否则又会把会换标签的工具
 *    按参数里的「打算去哪」判成「落在哪」。
 *
 * 这里**不 import 任何 dsh 客户端类型**，理由同 `observation.ts`：上游一次改名就会让 UI
 * 构建失败，而这段文本只依赖自己的 `BrowserCall`。
 */
import {
  ACTION_SENT_BLOCK,
  ACTION_UNCERTAIN_BLOCK,
  DISPATCH_NOT_REPLAYED,
  DISPATCH_NOT_REPLAYED_BLOCK,
  PROJECTION_INTERACTION_RULE,
  PROJECTION_RECEIPT,
  RECOVERY_ADVICE_PREFIX,
  RECOVERY_OBSERVATION_MISSING,
  SNAPSHOT_HEADING,
} from '../browser/error-markers.ts'
import { preparationSentence, receiptFromFolded, receiptFromHeader, type ActionReceiptFact } from '../browser/action-receipt.ts'
import { recoveryAdviceOf } from '../browser/types.ts'
import { isBrowserToolName, observedPage, parseBrowserUrl, type BrowserCall } from './observation.ts'

/** 报告里要交代的页面身份；字段缺失（或空串）就整行不写，不输出「未命名」之类的占位。 */
export interface DiagnosticPage {
  readonly url?: string | undefined
  readonly title?: string | undefined
  readonly sessionId?: string | undefined
}

/** 报告里的标签全部来自 locale，避免中英混排。 */
export interface DiagnosticLabels {
  /**
   * 标题模板。`{count}` 由 {@link renderHeader} 填：面板两个入口共用同一套模板，
   * 单条入口不必自己拼「1 条」。传进来的是已插值成品也不出错（没有占位就不动）。
   */
  readonly heading: string
  /** 回执**自报**的页面身份。 */
  readonly page: string
  /** 参数里的目标地址：回执没说到达过，不能叫「页面」。 */
  readonly target: string
  /** 本条没有任何地址证据时的说明：不伪造地址，也不复述报告头部的当前页。 */
  readonly pageUnknown: string
  readonly currentPage: string
  readonly pageTitle: string
  readonly tab: string
  readonly environment: string
  readonly plugin: string
  /** 会话统计模板：`{total}` `{running}` `{failed}` 三个占位都要填。 */
  readonly stats: string
  readonly failedTools: string
  readonly sequence: string
  readonly errorCode: string
  readonly argsCheck: string
  readonly argsJson: string
  readonly argsNotJson: string
  /** 参数是空串：模型没给参数，与「参数写坏了」是两回事。 */
  readonly argsMissing: string
  readonly retry: string
  readonly arguments: string
  readonly receipt: string
  readonly noReceipt: string
  readonly failure: string
  readonly succeeded: string
  readonly active: string
  /** 报告末尾「修复指引」段的标题。 */
  readonly remediationHeading: string
  /** 那一段的口径声明：只摘回执原文、不推断页面状态、不判责任。 */
  readonly remediationIntro: string
  /** 码缺失时的占位（指引条目里出现，避免留空或写「未知」）。 */
  readonly remediationCodeUnknown: string
  /** 摘录标签：Recovery 段与 dispatch_state 标记各一行，都是「这段原文是什么」。 */
  readonly remediationRecoveryLabel: string
  /** 回执末尾没有 Recovery 段时的说明：明确「本报告不代为编造」。 */
  readonly remediationNoRecovery: string
  readonly remediationDispatchLabel: string
  /** 没有 dispatch_state 标记时的说明：不把「没标记」写成「已作用到页面」。 */
  readonly remediationDispatchNone: string
  /** 该条失败之后同种工具又成功过的标签；`{count}` 与 `{sequences}` 由报告填。 */
  readonly remediationLaterLabel: string
  readonly remediationLaterSuccess: string
  readonly remediationDialogHandled: string
  /**
   * 下面那段「后续成功的参数与回执原文」的小标题。
   *
   * 只写摘要那一行不够：报告正文只收失败调用，那几次成功的参数与回执**不在报告里**，
   * 只拿到报告的人（或 agent）仍然核不出「这件事到底做成没有」，只能看到一个序号。
   */
  readonly remediationLaterHeading: string
  /** 「给 agent 的 prompt」小标题与其中两段固定文本。 */
  readonly remediationPromptHeading: string
  /** prompt 第一行的错误码清单模板：`{codes}` 由报告填去重后的码。 */
  readonly remediationPromptCodes: string
  readonly remediationPrompt: string
}

/** 渲染报告需要的全部输入。 */
export interface DiagnosticInput {
  readonly labels: DiagnosticLabels
  /** 面板当前观察到的页面；单条自身没有地址证据时用它兜底。 */
  readonly current: DiagnosticPage
  /** 渲染进程 UA，通常是 {@link clientEnvironment} 的返回值。 */
  readonly environment: string | undefined
  /** 插件版本，构建期注入；未注入时整行省略。 */
  readonly pluginVersion: string | undefined
  /**
   * 会话内**全部** `webpage_*` 调用（按时间顺序）。单条复制也传全量：
   * 序号与「上一次失败是什么」都要靠它，只看一条算不出来。
   */
  readonly sessionCalls: readonly BrowserCall[]
}

/** 一条调用的页面身份是哪来的：回执自报 / 只有参数里的目标地址 / 一条证据都没有。 */
export type PageSource = 'receipt' | 'target' | 'current'

/** {@link pageOfCall} 的结果；报告按 `source` 选标签，不靠猜。 */
export interface CallPage {
  /** 可用的页面身份；`source === 'current'` 时这里是面板当前页，只作兜底参考。 */
  readonly page: DiagnosticPage
  readonly source: PageSource
  /**
   * 本条没有任何地址证据（等价于 `source === 'current'`）。
   *
   * 报告**不能**拿兜底的当前页当本条的页面：那会把「这里没证据」写成一个地址，
   * 也会把头部已经写过的当前页在每条下面重复一遍。渲染层据此改打 `labels.pageUnknown`，
   * 而这个布尔值留给调用方做「这条到底有没有地址」的快速判断。
   */
  readonly fromCurrent: boolean
}

/** 参数里的 `url` 只有是 http(s) 绝对地址时才算页面身份（`ftp:`、`/api/q` 都不是页面）。 */
const HTTP_URL = /^https?:\/\/\S+$/

/**
 * 这次调用自身的页面身份，按证据强度分三档。
 *
 * 1. `receipt`：回执自报（execute 的 `(at …)`、动作族的 `(now at …)`、open/navigate/
 *    snapshot 首行）—— 只有这一档能叫「页面」，因为工具确实到过那里。
 * 2. `target`：只有参数里的 `url`。失败的 open/navigate 只有目标地址，**没有落地**，
 *    报告必须叫「目标」而不是「页面」，否则等于声称去过一个没去成的地方。
 *    非 http(s) 绝对地址（`ftp://…`、相对路径 `/api/q?eps=2`）不算地址证据：那是参数
 *    形状错误的现场，打印成页面只会更误导。
 * 3. `current`：一条证据都没有（失败的 execute、只带 ref 的 click…）。此时 `page` 是
 *    面板当前页，仅供调用方兜底，报告不得把它当本条的页面写出来。
 * @param call - 要诊断的调用。
 * @param current - 面板当前观察到的页面。
 */
export function pageOfCall(
  call: BrowserCall,
  current: DiagnosticPage,
): CallPage {
  const observed = observedPage(call)
  if (observed !== undefined) {
    return {
      page: { url: observed.url, title: observed.title, sessionId: observed.sessionId },
      source: 'receipt',
      fromCurrent: false,
    }
  }
  const url = parseBrowserUrl(call.argsRaw)
  if (url !== undefined && HTTP_URL.test(url)) {
    return { page: { url }, source: 'target', fromCurrent: false }
  }
  return { page: current, source: 'current', fromCurrent: true }
}

/**
 * 用比内容更长的反引号串围住代码块。
 *
 * 回执里可能带页面返回的文本，参数里也可能正好有 ```；固定三反引号会在那里被提前闭合，
 * 报告从此错位。取「内容里最长的连续反引号 + 1」，至少 3 个。
 * @param body - 代码块内容。
 * @param language - 围栏语言标记，空串表示纯文本。
 */
function fenced(body: string, language: string): string {
  let longest = 0
  for (const match of body.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return `${ticks}${language}\n${body}\n${ticks}`
}

/** 把模板里的 `{name}` 占位换掉；没有该占位时原样返回。 */
function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole)
}

/** 单行事实值的长度上限：一行被撑到几 KB 时，报告在对话里就读不出来了。 */
const MAX_INLINE = 300

/**
 * 单行事实值的清洗：折叠换行与控制字符、替换反引号、限制长度。
 *
 * 参数与回执都是模型/页面给的内容。把 `argsRaw` 里的 `url` 直接拼进 `- 页面: …` 时，
 * 值里带换行就会凭空多出事实行（实测注入过 `- 错误码: BROWSER_INVALID_PARAMS` 与
 * `- 会话内序号: 99`），带 `## ` 时更会变成真的 Markdown 标题；值里的反引号还会抢走
 * 行内代码的配对。所以**所有单行事实值**都过这里，一个都不能漏。
 *
 * 代码块（{@link fenced}）里的原文不动：那是证据，改了就变成伪造。
 * @param value - 待清洗的单行值。
 */
function inline(value: string): string {
  // 换行、回车、制表等控制字符一律折成单个空格；连续空白再收成一个，避免字段被拉空。
  const flattened = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  // 反引号换成同类引号：行内代码围栏与 `fenced` 的判定都靠它，不能让它从值里漏进来。
  const quoted = flattened.replace(/`/g, "'")
  return quoted.length > MAX_INLINE ? `${quoted.slice(0, MAX_INLINE)}…` : quoted
}

/**
 * {@link inline} 的**预算版**：先清洗、再按给定上限截断。
 *
 * 与 {@link inline} 同一套清洗规则（折叠控制字符、替换反引号），只是上限由调用方给。
 * 用途是「一条事实行里有两段，前一段不许把后一段挤掉」的地方（见 {@link laterSummaryLine}）：
 * 调用方先量出后一段的长度，再把剩下的预算交给这里 —— 后一段因此永远不受前一段影响。
 * @param value - 待清洗的单行值。
 * @param max - 截断上限（字符数），**含省略号**：返回值长度不会超过它。
 */
function fitInline(value: string, max: number): string {
  const quoted = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/`/g, "'")
  // **上限含省略号本身**：返回值无论截不截都不超过 max。inline 那边的 `slice(0, 300) + 省略号`
  // 会超出一个字符，而这里要拿结果去和别的段相加、再断言总长，差一个字符就守不住那条不变量。
  return quoted.length > max ? `${quoted.slice(0, max - 1)}…` : quoted
}

/** 回执第一行；没有换行时就是整段。 */
function firstLineOf(text: string): string {
  const end = text.indexOf('\n')
  return end === -1 ? text : text.slice(0, end)
}

/** 回执首行行首的码：`[CODE]`，上游最多再包一层 `Error: `。 */
const CODE_HEAD = /^(?:Error: )?\[([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\]/

/**
 * 回执第一行的方括号错误码。
 *
 * 工具回执由两处生成，形状都是「`[CODE] …` 打头、其后是理由与恢复建议」
 * （`src/browser/types.ts` 的 presentBrowserError 与 `src/tool-browser/tool-runtime.ts`）；
 * 上游 harness 再用 `Error: ${message}` 把它包一层，于是模型/回执里看到的第一行是
 * `Error: [CODE] …`。
 *
 * ## 判据只有「首行行首」这一条位置判据
 *
 * 只认**第一行**、方括号必须**打头**（前面至多一个 `Error: ` 前缀），是因为回执正文里
 * 可能夹着页面返回的不可信文本与工具自己的报错原文：实测
 * `Error: query is not a valid regular expression: … /BROWSER_TAB_OCCUPIED(/i: Unterminated
 * group` 会被更早的实现抓成 `BROWSER_TAB_OCCUPIED`（那个码只是模型 query 的一段），锚定行首
 * 后就取不到了。
 *
 * 2026-11-28 再修：删掉「首行后文里又拼进一段完整回执」那条额外判据（原
 * `NESTED_RECEIPT`）。它想挡的是两段材料被拼在同一行的 `[BROWSER_PAGE_TEXT] then Error:
 * [BROWSER_EXECUTE_TIMEOUT]`，但那个形状与**页面异常原文**完全同形，而后者在真实路径上
 * 极易出现（`webpage_execute` 把页面异常的 `message`/`stack` 原样带出，见
 * `src/tool-browser/tools/diagnostics.ts`）：
 *
 * ```
 * Error: [BROWSER_EXECUTE_SCRIPT_ERROR] webpage_execute ran the function body once and it threw
 * a JavaScript runtime error: Error: [ORDER_ID] missing Recovery: fix the reported …
 * ```
 *
 * 页面里一句 `Error: [ORDER_ID]` 就被判成「不可判定」，`errorCodeOf` 返回 `undefined`，于是
 * 该码的权威 Recovery 段（{@link recoveryOf}）与 dispatch_state（{@link dispatchStateOf}）一起
 * 消失 —— 而 Recovery 正是这份报告存在的理由。
 *
 * ## 为什么位置这一条就够（代价不对称）
 *
 * - 生产端写回执只有两处，message **模板**都以 `[CODE] ` 开头（`presentBrowserError` 与
 *   `tool-runtime` 的覆盖正文），页面文本只能排在 message **之后**，占不到首行行首；
 * - 反过来，首行里出现 `Error: [FOO_BAR]` 在真实路径上很容易（见上）；
 * - 判错的代价不对称：误取一个形似码，只让报告多写一行可疑错误码；误废真码，会让该码的
 *   **权威 Recovery 与 dispatch_state 一起消失**，读者据此重做已经做过的事。
 * - 放宽后仍造不出恢复动作：{@link recoveryOf} 要求摘到的建议与该码在
 *   `BROWSER_ERROR_RECOVERY` 里的条目**逐字相同**，对不上就是「没有可引用的 Recovery」。
 *
 * 精确正则：`/^(?:Error: )?\[([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\]/`。
 * - `^`：只匹配首行行首（调用前先切出第一行），正文里的方括号不算；
 * - `(?:Error: )?`：上游 harness 用 `Error: ${message}` 包一层（见
 *   `src/tool-browser/tool-runtime.ts`），工具自己的回执则以 `[CODE]` 直接打头（见
 *   `src/browser/types.ts` 的 presentBrowserError），两种形状都认，且只吞**一次**前缀；
 * - `[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+`：至少一个下划线分组，`[HELLO_WORLD]` 这种正文
 *   标记也挡不住（它形状相同），所以不靠形状排除伪造，而靠位置；
 * - 不复制 `BrowserErrorCode` 白名单：上游加码时报告会静默丢码，那比多一行更糟。
 * @param resultText - 原始回执正文。
 */
export function errorCodeOf(resultText: string): string | undefined {
  return CODE_HEAD.exec(firstLineOf(resultText))?.[1]
}

/** 参数检查的三种结论：空串（模型没给）、合法 JSON、不是合法 JSON。 */
type ArgsCheck = 'missing' | 'json' | 'notJson'

/**
 * 参数的检查结论。
 *
 * 三条口径都不能混：
 * 1. **空串是「没有参数」，不是「写坏了」**。模型完全没给参数时，报「不是合法 JSON」是
 *    在给读者指错方向；这种情况单独一档（`argsMissing`）。
 * 2. **`null` 是合法 JSON**：`JSON.parse('null')` 成功，只是解析结果不是对象。旧实现
 *    顺带要求「必须是对象」，把 `null` 判成不合法——检查的是语法，就不该偷偷多判类型。
 * 3. 解析抛错才是「不是合法 JSON」。
 * @param argsRaw - 模型发出的原始参数文本。
 */
function argsCheckOf(argsRaw: string): ArgsCheck {
  if (argsRaw === '') return 'missing'
  try {
    JSON.parse(argsRaw)
    return 'json'
  } catch {
    return 'notJson'
  }
}

/** 会话内该调用之前最近的一次失败调用；用于识别「模型原样重试」。 */
function previousFailure(sessionCalls: readonly BrowserCall[], call: BrowserCall): BrowserCall | undefined {
  const index = sessionCalls.indexOf(call)
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = sessionCalls[cursor]
    if (candidate !== undefined && candidate.settled && candidate.isError) return candidate
  }
  return undefined
}

/** 一条记录的标题行：报告内序号 + 工具名 + 状态。工具名同样过 {@link inline}。 */
function sectionTitle(call: BrowserCall, ordinal: number, labels: DiagnosticLabels): string {
  const status = !call.settled ? labels.active : call.isError ? labels.failure : labels.succeeded
  return `### ${String(ordinal)}. ${inline(call.toolName)} · ${status}`
}

/** 事实行里 `标签: 值` 的通用形状；值一律过 {@link inline}，见那个函数的理由。 */
function fact(label: string, value: string): string {
  return `- ${label}: ${inline(value)}`
}

/** 把一句标记文本当字面量用：标记里现在没有元字符，但拼进 RegExp 时不该靠这个巧合。 */
const escapeLiteral = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 工具自己写的那几句标记文本。
 *
 * 只从 `src/browser/error-markers.ts` 取，**不在这里抄字面量**：这些句子同时被写回执的一方
 * （`presentBrowserError`、`tool-runtime` 的覆盖正文）使用，两处各写一份就会在改字时静默失配。
 */
const SNAPSHOT_LINE = new RegExp(`^${escapeLiteral(SNAPSHOT_HEADING)}$`, 'm')

/**
 * 覆盖正文形态的首行：`[CODE] receipt=error_projection[ reason=…]`。
 *
 * 这是**唯一**能区分两种形态的结构判据，理由见 {@link isProjectionReceipt}。
 */
const PROJECTION_HEAD = new RegExp(
  `^(?:Error: )?\\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\\] ${escapeLiteral(PROJECTION_RECEIPT)} action_sent=(true|false|unknown) retry=(never|reobserve|retry)(?: reason=\\S+)?$`,
)

/**
 * 这条回执是不是工具**覆盖正文**的那一种形态（带观察快照）。
 *
 * ## 为什么必须靠结构，不能靠「第二行 + 末尾同时撞对」
 *
 * 两种形态都会写 `dispatch_state=not_dispatched`，判错的代价不对称：把投影认成折叠，只是少
 * 一句该码的其他提示；把折叠认成投影，会把**已经执行过的操作**报成「没有派发」，还会顺手
 * 丢掉该码的权威 Recovery 段（投影形态按约定整段不摘）。旧实现正是靠正文形状认投影
 * （第二行整行 + 全文出现 `Recovery observation:`），而 `webpage_execute` 的 message 会把页面
 * 的 `name`/`message`/`stack` 原样带出（`tools/diagnostics.ts` 里 stack 前还有硬换行），
 * 页面文本于是能自己凑出这两样，把一条普通执行失败说成「没派发」。
 *
 * 结构判据从何而来：`tool-runtime` 覆盖正文时首行写的是 {@link PROJECTION_RECEIPT} 这个**类型
 * 标记**；折叠形态的首行永远是 `presentBrowserError` 写的 `[CODE] <message>`，页面文本只能
 * 出现在 message **之后**，占不到首行行首。所以「首行整行等于 `[CODE] receipt=error_projection`」
 * 是页面伪造不出来的位置：写这个标记的只有一处生产代码，认它的也只有这里。
 *
 * 其余几行（未派发整行、交互约束说明、快照起始行）一并核对：它们由同一段模板紧邻写出，
 * 核对它们能挡住「首行对上了但后面不是工具排版」的残句，同时容不下中间插进页面文本。
 * @param body - 已去掉 `Error: ` 前缀的回执正文。
 */
export function isProjectionReceipt(body: string): boolean {
  const lines = body.split('\n')
  const header = lines[0] ?? ''
  const fact = receiptFromHeader(header)
  const actionLine = fact?.actionSent === 'false'
    ? DISPATCH_NOT_REPLAYED_BLOCK
    : fact?.actionSent === 'true'
      ? ACTION_SENT_BLOCK
      : ACTION_UNCERTAIN_BLOCK
  return PROJECTION_HEAD.test(header)
    && lines[1] === actionLine
    && lines.slice(2).includes(PROJECTION_INTERACTION_RULE)
    && SNAPSHOT_LINE.test(body)
}

/**
 * 回执里**可信**的那一段正文，没有就返回 `undefined`。
 *
 * 判据只有一条：首行是 `[CODE] …`（可带一个 `Error: ` 前缀），即这条回执确实经过了工具的
 * 错误呈现（{@link errorCodeOf} 已经把「首行行首的码」钉死）。裸 `Error: <正文>`
 * ——例如 find 的正则编译失败（`src/tool-browser/tools/discovery.ts`）——没有可信段，正文里
 * 回显的同形文字一律不算。
 * @param resultText - 原始回执正文。
 */
function presentedBody(resultText: string): string | undefined {
  if (errorCodeOf(resultText) === undefined) return undefined
  return resultText.startsWith('Error: ') ? resultText.slice('Error: '.length) : resultText
}

/**
 * 折叠回执里由工具追加的派发事实。投影形态只读首行。
 * 后缀对不上错误码表里的 Recovery，或同形句子出现两次，都返回未知。
 */
export function actionReceiptOf(resultText: string): ActionReceiptFact | undefined {
  const body = presentedBody(resultText)
  if (body === undefined) return undefined
  if (isProjectionReceipt(body)) return receiptFromHeader(body.split('\n')[0] ?? '')
  const code = errorCodeOf(resultText) ?? ''
  const advice = recoveryAdviceOf(code)
  const recoverySuffix = advice === undefined ? undefined : ` ${RECOVERY_ADVICE_PREFIX}${advice}`
  if (recoverySuffix !== undefined && !body.endsWith(recoverySuffix)) return undefined
  return receiptFromFolded(body, recoverySuffix)
}

/**
 * 回执里由工具追加的 `dispatch_state` 标记原文。
 *
 * 这是**唯一**能证明「原操作没有作用到页面」的字段（`BrowserError.dispatchState` 也只在
 * 输入派发前的守卫里设置）。抓不到就是 `undefined`：那意味着是否已作用到页面**未知**，
 * 不能反过来说成「已作用到页面」。`action_sent=true` 或 `unknown` 时即使正文里有未派发整句，
 * 也不把这次调用报成未派发。
 *
 * 同样只认位置，不认形状。
 * @param resultText - 原始回执正文。
 */
export function dispatchStateOf(resultText: string): string | undefined {
  const body = presentedBody(resultText)
  if (body === undefined) return undefined
  const receipt = actionReceiptOf(resultText)
  if (isProjectionReceipt(body)) return receipt?.actionSent === 'false' ? 'not_dispatched' : undefined
  if (receipt?.actionSent !== 'false') return undefined
  const occurrences = body.split(DISPATCH_NOT_REPLAYED).length - 1
  if (occurrences !== 1) return undefined
  const code = errorCodeOf(resultText) ?? ''
  const advice = recoveryAdviceOf(code)
  const withAdvice = advice !== undefined ? ` ${RECOVERY_ADVICE_PREFIX}${advice}` : ''
  const after = body.slice(body.lastIndexOf(DISPATCH_NOT_REPLAYED) + DISPATCH_NOT_REPLAYED.length)
  const receiptSentence = ` action_sent=false retry=${receipt.retry}.`
  const prep = preparationSentence(code)
  const tails = [
    prep + receiptSentence + withAdvice,
    RECOVERY_OBSERVATION_MISSING + prep + receiptSentence + withAdvice,
  ]
  return tails.includes(after) ? 'not_dispatched' : undefined
}

/**
 * 回执是否以「该码在 {@link BROWSER_ERROR_RECOVERY} 里的那句原文」**完整收尾**。
 *
 * 逐字比对整段后缀（含前导空格与该码表内原文），而不是「末尾出现一句 `Recovery:`」：
 * 后者挡不住正文在同一行更早的位置写一句同形的话（正则从第一个命中吃到行尾，抓出来的片段
 * 于是不等于表内原文），也挡不住正文把整句抄进自己末尾。
 *
 * 只比这一段就够：`presentBrowserError` 的追加顺序固定（message → 未派发整句 → 观察缺失 →
 * 建议），前面那两段无论在与不在，末尾都还是这一串。把它们逐项列出来是死代码 —— 每一项
 * 都是本式的后缀，恒真，反而显得判据比实际更严。
 * @param body - 已去掉 `Error: ` 前缀的回执正文。
 * @param advice - 该码的表内建议原文。
 */
function hasRecoverySuffix(body: string, advice: string): boolean {
  return body.endsWith(` ${RECOVERY_ADVICE_PREFIX}${advice}`)
}

/**
 * 回执里由工具追加的 `Recovery:` 原文。
 *
 * `presentBrowserError`（`src/browser/types.ts`）把恢复建议**追加在 message 最末尾**：
 * `[CODE] <message>[ dispatch_state=not_dispatched; …][ Recovery observation unavailable.][ Recovery: <动作>]`。
 * 抓不到就返回 `undefined` —— 本报告不按错误码自编一套动作，理由见文件头第 6 条。
 *
 * 为什么只认末尾、不全文搜：`<message>` 里有页面文本与模型参数，同一行里先出现一句
 * `Recovery: …` 完全可能（query 原样回显、页面报错原文回显）。按「第一个命中」摘，等于把
 * **不可信正文**抬成权威建议（此前的实现就是这么错的）。所以这里钉死三件事：回执必须经过
 * 错误呈现（{@link presentedBody}）、必须以该码表内原文**完整收尾**（{@link hasRecoverySuffix}）、
 * 投影形态整段不摘（`Recovery observation:` 之后都是页面文本，不能当指引）。
 *
 * 2026-11-28 修：旧实现用 `(?:^|[\s;])Recovery: ([^\n]*)$` 抓尾巴，再拿「抓到的片段」与表内
 * 条目比对。这个正则有两个窟窿，审阅用真回执复现了三种漏摘：正文在同一行更早的位置有
 * `Recovery:`（正则从**第一个**命中开始吃到行尾，片段因此不等于表内原文）、首行还有一个
 * `[ORDER_ID]` 形状的方括号（旧 `errorCodeOf` 的「唯一性」判定把真码一起废掉）、正文里自带
 * 一行 `Recovery observation:`（旧快照判定命中，整段跳过）。现在改为直接问「整段是否以表内
 * 原文收尾」，不再依赖抓片段；`errorCodeOf` 那边也不再按「首行里有没有第二段回执形状」弃权，
 * 只认首行行首（理由与代价不对称见那个函数）。
 *
 * 只取 `Recovery: `（冒号后带空格）这一种写法：`Recovery observation unavailable.` 是**另一件事**
 * （恢复观察没拿到，不是恢复动作），它的冒号位置不同，天然落不进这个后缀。
 *
 * 最后还与该码在 `BROWSER_ERROR_RECOVERY` 里的条目**逐字对账**（{@link recoveryAdviceOf}）：
 * 位置判据能挡住「正文里先出现一句」，挡不住「正文恰好以一句 `Recovery:` 收尾」——比如
 * `BROWSER_NOT_IMPLEMENTED` 会把模型给的方法名原样带出而本码没有条目，那种末尾句只可能
 * 来自正文。对账之后，摘出来的每一个字都确实来自工具那张表。
 * @param resultText - 原始回执正文。
 */
export function recoveryOf(resultText: string): string | undefined {
  const body = presentedBody(resultText)
  if (body === undefined) return undefined
  // 投影形态：`Recovery observation:` 之后是页面给的文本，整段都不摘（快照不是指引）。
  if (isProjectionReceipt(body)) return undefined
  const code = errorCodeOf(resultText) ?? ''
  const advice = recoveryAdviceOf(code)
  // 该码本来就没有条目 ⇒ 真回执不会追加 Recovery 段，末尾那类句子只可能来自正文。
  if (advice === undefined) return undefined
  return hasRecoverySuffix(body, advice) ? advice : undefined
}

/**
 * 本条的身份是不是**已经被报告头部交代过**（同址且同标签）。
 *
 * 两个字段都必须**两侧都有值**才比，缺一不可：
 *
 * 1. 同一地址在两个受控标签里打开过很常见，只比地址会把这条调用真正落在哪个标签一起吞掉
 *    （审阅实测：t1 导航失败，而当前页 t2 恰好停在同一地址，那条的目标地址整行消失）。
 * 2. **两个未知不是相等**（2026-11-28 修）：`target` 分支（{@link pageOfCall}）只从参数里
 *    读到 `url`，`sessionId` 恒为 `undefined`；当前页也可能没有标签号（地址来自参数兜底、
 *    或面板还没观察到标签）。旧实现直接比 `undefined === undefined`，于是「这边不知道标签、
 *    那边也不知道标签」被判成同一标签，同址的目标地址整行消失 —— 读者最后连这次要去的
 *    地址都看不到。所以这里要求 `sessionId !== undefined` 才算「同一标签」，否则一律按
 *    不同标签处理，照常写出「目标地址」/「页面」。
 * @param page - 本条调用自己的页面身份。
 * @param current - 面板当前观察到的页面。
 */
function coveredByHeader(page: DiagnosticPage, current: DiagnosticPage): boolean {
  if (page.url === undefined || page.sessionId === undefined) return false
  return page.url === current.url && page.sessionId === current.sessionId
}

/** 页面的地址行：标签按证据来源选，「页面」与「目标」不能混用（见 {@link pageOfCall}）。 */
function pageLines(page: CallPage, current: DiagnosticPage, labels: DiagnosticLabels): string[] {
  if (page.fromCurrent) {
    // 一条地址证据都没有：报告头部的「当前页面」已经交代过，这里不重复、也不伪造。
    return [`- ${labels.pageUnknown}`]
  }
  const lines: string[] = []
  const covered = coveredByHeader(page.page, current)
  if (page.page.url !== undefined && !covered) {
    // 只有回执自报才能叫「页面」；参数里的 url 是「目标」，那次调用并没有确认到达。
    lines.push(fact(page.source === 'receipt' ? labels.page : labels.target, page.page.url))
  }
  if (!covered && page.page.title !== undefined && page.page.title !== current.title) {
    lines.push(fact(labels.pageTitle, page.page.title))
  }
  // 标签号单独判：同一地址在两个受控标签里打开过是可能的，头部那个标签并不覆盖这一条。
  if (page.page.sessionId !== undefined && page.page.sessionId !== current.sessionId) {
    lines.push(fact(labels.tab, page.page.sessionId))
  }
  return lines
}

/** 每条记录自己的事实行：序号、标签、错误码、参数检查、重试线索。 */
function renderFacts(call: BrowserCall, input: DiagnosticInput): string[] {
  const { labels, sessionCalls, current } = input
  const lines: string[] = []
  const index = sessionCalls.indexOf(call)
  if (index >= 0) lines.push(fact(labels.sequence, String(index + 1) + batchSuffix(call)))
  lines.push(...pageLines(pageOfCall(call, current), current, labels))
  if (call.isError) {
    const code = errorCodeOf(call.resultText)
    if (code !== undefined) lines.push(fact(labels.errorCode, code))
    const check = argsCheckOf(call.argsRaw)
    lines.push(fact(labels.argsCheck, check === 'missing' ? labels.argsMissing : check === 'json' ? labels.argsJson : labels.argsNotJson))
    const previous = previousFailure(sessionCalls, call)
    // 重试必须两边都有参数：两个空串「相同」只说明两次都没给参数，不构成重试证据。
    if (
      previous !== undefined
      && previous.toolName === call.toolName
      && call.argsRaw !== ''
      && previous.argsRaw === call.argsRaw
    ) {
      lines.push(`- ${labels.retry}`)
    }
  }
  return lines
}

function batchSuffix(call: BrowserCall): string {
  return call.ptcBatchIndex === undefined ? '' : ` (PTC #${String(call.ptcBatchIndex)})`
}

/** 只裁展示用的成功回执，保留开头身份与末尾摘要。 */
function receiptText(call: BrowserCall, labels: DiagnosticLabels): string {
  const text = call.resultText
  if (text === '') return labels.noReceipt
  if (!call.settled || call.isError || text.length <= 2000) return text
  const marker = `\n[truncated: original ${String(text.length)} chars]\n`
  return text.slice(0, 1500) + marker + text.slice(-(500 - marker.length))
}

/** 渲染一条记录。页面行只在与报告头部不同时出现。 */
function renderCall(call: BrowserCall, ordinal: number, input: DiagnosticInput): string {
  const { labels } = input
  const facts = [sectionTitle(call, ordinal, labels), ...renderFacts(call, input)].join('\n')
  const args = call.argsRaw === '' ? '—' : call.argsRaw
  const argsBlock = `${labels.arguments}:\n${fenced(args, 'json')}`
  const receiptBlock = `${labels.receipt}:\n${fenced(receiptText(call, labels), 'text')}`
  // 列表行与「调用参数:」之间必须空行：紧贴着的话，Markdown 会把后者当成列表项的续行，
  // 粘进对话就缩进到项目符号下面，读起来像参数属于最后一条事实。
  return [facts, argsBlock, receiptBlock].join('\n\n')
}

/**
 * 会话统计：总调用数、其中还在跑的、失败数，以及失败的工具有哪些。
 *
 * 三个数都要写出来。报告标题数的是**报告里的条数**，这里数的是**会话全量**：单看
 * 「失败 1 次」与标题「（1 条）」看不出差别，实测 3 次调用里 2 条还在进行中时，读者会
 * 以为报告漏了 2 条。把 `{running}` 摆在明面上，两个分母就各就各位了。
 *
 * 失败工具明细回答「哪类工具反复失败」——同一种工具连挂几次更像工具侧问题。
 */
function renderStats(input: DiagnosticInput): string[] {
  const { labels, sessionCalls } = input
  if (sessionCalls.length === 0) return []
  const failed = sessionCalls.filter(call => call.settled && call.isError)
  const running = sessionCalls.filter(call => !call.settled)
  const stats = fill(labels.stats, {
    total: String(sessionCalls.length),
    running: String(running.length),
    failed: String(failed.length),
  })
  const lines = [`- ${inline(stats)}`]
  const byTool = new Map<string, number>()
  for (const call of failed) byTool.set(call.toolName, (byTool.get(call.toolName) ?? 0) + 1)
  if (byTool.size > 0) {
    const breakdown = [...byTool].map(([name, count]) => `${name}×${String(count)}`).join(', ')
    lines.push(fact(labels.failedTools, breakdown))
  }
  return lines
}

/**
 * 报告头部：条数标题、插件版本、环境、当前页、统计。
 *
 * 所有可选行都要求**非空串**才输出：`environment` 可能是空串（UA 取不到时面板也不拦），
 * 用 `!== undefined` 判断会渲出一行 `- 环境: `，看着像「环境是空的」这条事实。
 */
function renderHeader(count: number, input: DiagnosticInput): string {
  const { labels, current, environment, pluginVersion } = input
  const lines = [`## ${fill(labels.heading, { count: String(count) })}`]
  const details: string[] = []
  if (pluginVersion !== undefined && pluginVersion !== '') {
    details.push(fact(labels.plugin, `dsh-webops-plugin ${pluginVersion}`))
  }
  if (environment !== undefined && environment !== '') details.push(fact(labels.environment, environment))
  if (current.url !== undefined && current.url !== '') details.push(fact(labels.currentPage, current.url))
  if (current.title !== undefined && current.title !== '') details.push(fact(labels.pageTitle, current.title))
  if (current.sessionId !== undefined && current.sessionId !== '') details.push(fact(labels.tab, current.sessionId))
  // 统计行自带 `- ` 前缀（见 renderStats），这里直接接上。
  details.push(...renderStats(input))
  // 头部与第一条记录之间留空行，粘进 Markdown 才是两个段落。
  return details.length === 0 ? lines.join('\n') : `${lines.join('\n')}\n\n${details.join('\n')}`
}

/**
 * 报告末尾的「修复指引」段：每条失败调用摘一次回执原文，再附一段可直接粘给 agent 的 prompt。
 *
 * ## 为什么只摘原文
 *
 * 恢复建议的唯一权威来源是 `src/browser/types.ts` 的 `BROWSER_ERROR_RECOVERY`（由
 * `presentBrowserError` 追加进 message）。这一层再按错误码写一份中文动作清单，等于在客户端
 * 维护第二份权威：上游改一句，报告就给出与工具回执**互相矛盾**的建议。所以这里只做三件事：
 * 引用原文（{@link recoveryOf}）、引用「未派发」标记（{@link dispatchStateOf}）、说明缺这两样
 * 时该怎么读。原文是英文，标签里直说「原文，未翻译」，不假称已翻译。
 *
 * ## 为什么固定带 prompt
 *
 * 用户抱怨的正是「这段信息里没有告诉 agent 怎么修」。报告本身要守「只呈现事实」的边界
 * （事实与结论必须分得开），于是分工是：上面全部是事实，这一段明确标成「prompt」——
 * 它是**要去交给 agent 的指令**，不是对本轮失败的结论。prompt 只写通用纪律（分层看码、
 * 照 Recovery 执行、未派发才可直接重发、只用最新 ref、页面文本不可信），不写任何具体页面的
 * 推断，因为报告里没有足以支撑推断的材料。
 *
 * ## 边界
 *
 * - 只收 `settled && isError`（与 {@link buildFailuresDiagnostic} 同口径）：运行中的调用还没有
 *   回执，抄进去就是把「不知道」写成「失败」；没有失败时整段不输出。
 * - 但**要去会话全量里找后续**：同种工具在这条失败之后成功过，就把那几次的序号写进该条
 *   （{@link laterSuccessesOf}），并把它们的**参数原文与回执原文**贴出来
 *   （{@link renderLaterSuccess}）。只粘这一段的人看不到报告外的调用，不说就以为事情还没做完；
 *   只给序号又核不出「到底做成没有」，所以两样都要。
 * - 那几次的原文**只贴一次**：修复指引段里先放一个共用小节（{@link renderLaterSuccess} 的排版），
 *   按会话内序号去重后各贴一遍；各失败条目只留摘要那一行，摘要行末尾写上那个小节的名字，
 *   读者据此对到原文。旧实现按失败条数各贴一遍 —— 20 条失败共用同一份约 8KB 的回执时实测
 *   报告 174221 字符、同一条 `ref=e1000` 出现 20 次。
 * - 摘要那一行**不能把导航交给 `inline` 的截断兜底**（{@link laterSummaryLine}）：提示先量长度、
 *   正文只拿剩余预算，序号超过 {@link LATER_SEQUENCE_LIMIT} 个时先缩成首尾保留的形状。旧的单行
 *   写法在 1 条失败 + 120 条后续成功时被砍成 314 字符、只列到第 71 个序号、末尾提示整句消失。
 * - 共用小节排在失败条目**之前**：它是这些条目共用的证据，挂在最后一条失败下面会被读成
 *   「只属于那条」；放在前面则先给证据、再看逐条，与导语的读法一致。
 * - 后续成功的调用**不进**报告主体的「调用记录」列表：那里的筛选口径是 `settled && isError`
 *   （与 {@link buildFailuresDiagnostic} 同源），这些内容只出现在本段。
 * - 工具名与 Recovery 原文都进单行事实行，一律过 {@link inline}（页面能往回执里塞换行与 `## `）；
 *   错误码不必再过一遍：{@link errorCodeOf} 只可能返回 `[A-Z][A-Z0-9_]*`，形状里没有可注入字符。
 * - 序号沿用报告内的 `### N.`，不另起一套编号。
 */
/** 一条「之后的同种工具调用」：会话内序号（1 起，与报告内编号同源）加调用本身。 */
interface LaterSuccess {
  readonly handledDialog?: boolean
  readonly sequence: number
  readonly call: BrowserCall
}

/**
 * 参数里的 `session_id`：模型自己写的标签号，**解析失败或不是非空字符串即视为没有**。
 *
 * 与 `observation.ts` 的 `parseBrowserUrl` 同一套写法（同一个函数里也只认结构、不认类型）：
 * 模型给的参数不保证是合法 JSON，写坏了不能当成「标签是某个值」，只能当成「标签未知」。
 * @param argsRaw - 模型发出的原始参数 JSON。
 */
function tabOfArgs(argsRaw: string): string | undefined {
  return stringArg(argsRaw, 'session_id')
}

function argsObject(argsRaw: string): Record<string, unknown> | undefined {
  if (argsRaw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(argsRaw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

function stringArg(argsRaw: string, key: 'session_id' | 'action'): string | undefined {
  const value = argsObject(argsRaw)?.[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * 这两次调用是不是**明确落在不同标签**上。
 *
 * 判据只有一条：两侧标签号**都有值且不相等**才算不同。任一侧缺失一律按「无法判定」放行。
 * 方向与 {@link coveredByHeader} 相反，理由也不同：那里是「两个未知不许当成相等」（否则会把
 * 本条的地址行悄悄吞掉），这里是「两个未知不许当成不同」（否则会把一份**可能相关**的证据
 * 抹掉，读者据此以为失败后什么也没做成）。
 *
 * 为什么只拿标签号当粗判据：参数里没有稳定可比的对象标识（成功回执也不回显 url 参数），
 * 工具名之外唯一两边都能拿到、且由工具自己写的是标签号（失败侧 `argsRaw.session_id`，
 * 成功侧 {@link successTabOf} 按证据强度取到的那个）。只在这一条上做排除，其余一律保留。
 * @param failedTab - 失败调用的标签号；拿不到为 `undefined`。
 * @param successTab - 成功调用的标签号（{@link successTabOf}）；拿不到为 `undefined`。
 */
function sameTabOrUnknown(failedTab: string | undefined, successTab: string | undefined): boolean {
  if (failedTab === undefined || successTab === undefined) return true
  return failedTab === successTab
}

/**
 * 第 2 档标签号的**白名单**：`session_id` 参数就是「这次调用执行在哪个标签」的工具。
 *
 * 进这张表的工具必须同时满足三条：
 *
 * 1. `session_id` 是**必填参数**（`SESSION_ID_PARAMETER`，
 *    `src/tool-browser/common-output.ts:404`）—— 调用必须点名落在哪个标签上；
 * 2. **不会把调用换到别的标签**：find / locate / console / network / screenshot 都在点名的那
 *    个标签上原地读或原地截图，不导航、不弹新标签、不改归属；
 * 3. {@link observedPage} **不解析**它的回执。这一条是为了不把口子开大：已被覆盖的工具本来
 *    就拿到了真实落点（`webpage_click` 的回执甚至会写出弹开的新标签），再允许回落参数只会
 *    多一种出错的可能，没有任何收益。
 *
 * 于是本表**已纳入 5 个**：`webpage_find` / `webpage_locate` / `webpage_console` /
 * `webpage_network` / `webpage_screenshot`。**未纳入**及理由：
 *
 * - `webpage_tools`：`session_id` 是可选且被忽略的字段（`tools/loader.ts:91`），加载作用于
 *   整个对话而不是某个标签，参数里的标签号不指向任何执行目标；
 * - `webpage_open`：参数里根本没有 `session_id`（靠 url 开新标签，标签号由回执给出）；
 * - `webpage_tabs`：`action` 会改归属（claim / release / handoff / close），参数里的标签号
 *   是操作对象而非「这次调用执行在哪个标签」；
 * - `webpage_navigate` / `webpage_snapshot` / `webpage_execute` / `webpage_click` /
 *   `webpage_fill` / `webpage_press` / `webpage_scroll` / `webpage_wait`：{@link observedPage}
 *   已覆盖，按上面的第 3 条继续只认回执自报。
 *
 * **为什么需要这一档**：{@link observedPage}（`observation.ts:199`）的 switch 只覆盖 10 个
 * 工具，另有 6 个落在 `default: return undefined`：`webpage_console` / `webpage_find` /
 * `webpage_locate` / `webpage_network` / `webpage_screenshot` / `webpage_tools`。前 5 个三条全满足，
 * 进表；`webpage_tools` 第 1、2 条都不满足（`session_id` 可选且被忽略，也不指向执行目标）。这 5 个的回执
 * **确实回显**了 `session_id=`（find 见 `src/tool-browser/tools/discovery.ts:79` 的头部模板，
 * console / network 见 `src/tool-browser/tools/diagnostics.ts:91/158/185`，screenshot 见
 * `src/tool-browser/tools/observation.ts:35`），只是 `observedPage` 不解析这些形状。于是成功侧
 * 标签号恒为 `undefined`，「无法判定 → 保留」把跨标签回执照单全收 —— 读者会以为 t1 上的失败
 * 已经在 t2 上成功过。不修这一档的话，这 5 个工具逐个都会报同一个洞。
 *
 * **为什么这里可以用参数，而上一轮特意说「参数不算数」**：上一轮的顾虑原文是「参数里的
 * session_id 是『打算操作哪个』，不是『落在哪个』」，那针对的是**会换标签**的工具 ——
 * `webpage_navigate` 参数里写的 url 可能重定向或失败，`webpage_click` 可能弹开新标签。
 * 对表里这些工具，参数就是执行目标，工具没有能力把调用落到别处，回执回不回显都不改变事实。
 * 于是两条规则并不打架，它们的分界线是同一条：**会换标签的工具只认回执自报，不换标签的工具
 * 才允许回落参数**。这也是白名单必须按工具名逐项列出、而不是对所有工具无条件回落的原因 ——
 * 无条件回落会把 P2-b 刚修好的 navigate 跨标签问题重新打开。
 */
const SESSION_ID_IS_TARGET_TOOLS: ReadonlySet<string> = new Set([
  'webpage_find',
  'webpage_element',
  'webpage_locate',
  'webpage_debug',
  'webpage_console',
  'webpage_network',
  'webpage_screenshot',
  'webpage_dialog',
  'webpage_upload',
  'webpage_download',
])

/**
 * 一次**成功**调用落在哪个标签，按证据强度分两档取（白名单见 {@link SESSION_ID_IS_TARGET_TOOLS}）。
 *
 * 1. **优先**回执自报：`observedPage(call)?.sessionId` —— 工具自己写的「落在哪个」，最强；
 * 2. 回执拿不到（该工具的形状不被 `observedPage` 解析、或回执没有文本）时，只有白名单工具
 *    才回落到参数里的 `session_id`。
 *
 * 其余工具在第 2 档一律给 `undefined`：它们的参数只说「打算去哪」，而调用本身可能已经换标签，
 * 把参数当成落点会重新打开跨标签混入。
 *
 * 拿不到时返回 `undefined`，调用方按「无法判定 → 保留」处理（见 {@link sameTabOrUnknown}）。
 * @param call - 一次已结算且成功的调用。
 */
function successTabOf(call: BrowserCall): string | undefined {
  const observed = observedPage(call)?.sessionId
  if (observed !== undefined) return observed
  return SESSION_ID_IS_TARGET_TOOLS.has(call.toolName) ? tabOfArgs(call.argsRaw) : undefined
}

/**
 * 同工具排除明确不同的标签和合并工具动作，未知时保留证据，不推断目标相同。
 * 弹框处理另计，必须明确同标签，处理成功也不代表原动作完成。
 *
 * 返回的是**调用本身**（不只是序号）：调用方还要把它的参数与回执原文贴进指引段 —— 只给
 * 一个「会话内序号 2」，把报告粘到新会话后那边看不到那次的任何证据，仍然判不出事情做成没有。
 * @param call - 那条失败调用。
 * @param sessionCalls - 会话内全部 `webpage_*` 调用（按时间顺序）。
 */
function laterSuccessesOf(call: BrowserCall, sessionCalls: readonly BrowserCall[]): LaterSuccess[] {
  const start = sessionCalls.indexOf(call)
  if (start < 0) return []
  const failedTab = tabOfArgs(call.argsRaw)
  const action = ['webpage_mouse', 'webpage_input', 'webpage_debug', 'webpage_tabs'].includes(call.toolName)
    ? stringArg(call.argsRaw, 'action') : undefined
  const blocked = errorCodeOf(call.resultText) === 'BROWSER_JAVASCRIPT_DIALOG'
  const later: LaterSuccess[] = []
  for (let cursor = start + 1; cursor < sessionCalls.length; cursor += 1) {
    const candidate = sessionCalls[cursor]
    if (candidate === undefined || !candidate.settled || candidate.isError) continue
    if (blocked && candidate.toolName === 'webpage_dialog') {
      const resolution = stringArg(candidate.argsRaw, 'action')
      if (failedTab !== undefined && successTabOf(candidate) === failedTab
        && (resolution === 'accept' || resolution === 'dismiss')) {
        later.push({ sequence: cursor + 1, call: candidate, handledDialog: true })
      }
      continue
    }
    if (candidate.toolName !== call.toolName) continue
    if (action !== undefined) {
      const next = stringArg(candidate.argsRaw, 'action')
      if (next !== undefined && next !== action) continue
    }
    // 成功侧按证据强度取标签号（回执自报优先，只有不换标签的白名单工具才回落参数）：
    // 理由与「为什么不像上一轮那样一律不认参数」的区分见 {@link successTabOf}。
    if (!sameTabOrUnknown(failedTab, successTabOf(candidate))) continue
    later.push({ sequence: cursor + 1, call: candidate })
  }
  return later
}

/**
 * 一条后续成功调用的**参数原文**与**回执原文**，排版与 {@link renderCall} 一致。
 *
 * 为什么原样贴代码块：这两样是证据，读者要自己核对「那次调用做的到底是不是同一件事」。
 * 所以内容不过 {@link inline}（换行必须留着，折成一行就读不出来了），改用 {@link fenced}
 * 自适应围栏，免得正文里的三反引号把报告截断。
 *
 * 空值的口径与 {@link renderCall} 完全一致：空参数写 `—`（模型没给参数），空回执写
 * {@link DiagnosticLabels.noReceipt}（工具没写文本结果），都不是「没摘到」。
 * @param later - 一条后续成功调用。
 * @param labels - 文案。
 */
function renderLaterSuccess(later: LaterSuccess, labels: DiagnosticLabels): string {
  const args = later.call.argsRaw === '' ? '—' : later.call.argsRaw
  const resultText = receiptText(later.call, labels)
  // 序号进标题行，读者能对回摘要里那句「会话内序号 …」；工具名照旧过 inline。
  return [
    `##### ${String(later.sequence)}. ${inline(later.call.toolName + batchSuffix(later.call))}`,
    `${labels.arguments}:\n${fenced(args, 'json')}`,
    `${labels.receipt}:\n${fenced(resultText, 'text')}`,
  ].join('\n\n')
}

/**
 * 摘要里逐个列出的会话内序号上限：再多就改写成「首尾保留」的省略形状（{@link laterSequences}）。
 *
 * 取 8 的理由：常见情况（失败后重试一两次、最多几次）要能逐个列全，不能为了大数把常态写啰嗦；
 * 而超过 8 个序号时读者已经不会逐个数，列出来只是把行撑长。
 */
const LATER_SEQUENCE_LIMIT = 8

/**
 * 摘要里的序号列表：不超过 {@link LATER_SEQUENCE_LIMIT} 个就逐个列，超过就只留首两项与末两项。
 *
 * 为什么必须自己做省略，而不是交给 {@link inline} 的截断兜底：那条兜底是无差别砍断，会把**末尾**
 * 的内容一起吃掉（旧实现里指向共用小节的那句提示就是这么消失的）。这里的省略只发生在列表中间，
 * 且写死 `, … ,` 三个**语言中立**符号 —— 不新增语言键，也就不必把「共 N 次」这类字样拼进 en 报告；
 * 次数本身由 `remediationLaterSuccess` 的 `{count}` 写在同一条摘要里。
 *
 * 首项与末项都留着，是为了对得回共用小节的标题（`##### N. 工具名`）：开头那次与最后那次最容易
 * 被读者直接翻到，中间那截按序数在小节里也能找到。
 * @param later - 这条失败之后的同种工具成功调用（按会话顺序）。
 */
function laterSequences(later: readonly LaterSuccess[], keep = 2): string {
  const sequences = later.map(success => String(success.sequence))
  if (sequences.length <= LATER_SEQUENCE_LIMIT) return sequences.join(', ')
  const count = Math.max(1, keep)
  const head = sequences.slice(0, count).join(', ')
  const tail = sequences.slice(-count).join(', ')
  return `${head}, …, ${tail}`
}

/**
 * 一条失败条目的摘要事实行：次数 + 序号（可能省略）+ **完整**的小节提示。
 *
 * ## 旧实现丢过导航
 *
 * 旧实现把「已成功 N 次 + 全部序号 + 指向共用小节的提示」拼成一条值交给 {@link fact}，整条再过
 * {@link inline} —— 而 `inline` 有 `MAX_INLINE = 300` 的硬上限。后续成功一多，序号列表先撑满，
 * `slice(0, 300) + 省略号` 于是把序号中段**连同末尾那句提示**一起砍掉。lead 实测 1 条失败 + 120 条
 * 后续成功：摘要行 314 字符、以省略号结尾、不含小节提示、只列到第 71 个序号，而共用小节里 120 份
 * 回执一份不少 —— 证据齐全，导航断了。
 *
 * ## 现在的两条保证
 *
 * 1. **提示永远完整**：先把提示单独过 {@link inline} 量出长度，正文只拿剩下的预算（{@link fitInline}）。
 *    顺序不能反 —— 正文若先占满 300，提示就又被挤没了，那正是要修的形状。
 * 2. **序号自救**：超过 {@link LATER_SEQUENCE_LIMIT} 个时先按 {@link laterSequences} 缩成首尾保留的
 *    省略形状，长度与后续成功条数脱钩；`inline` 的截断因此只是兜底，不再是常态。
 *
 * 另：这条事实的正文本身不拼「共 N 次」之类新增字样，计数由语言键的 `{count}` 负责（理由见
 * {@link laterSequences}）。
 * @param later - 这条失败之后的同种工具成功调用（按会话顺序）。
 * @param labels - 文案。
 */
function laterSummaryLine(later: readonly LaterSuccess[], labels: DiagnosticLabels): string {
  // 提示也用**带预算**的清洗，不用 {@link inline}：`inline` 的 `slice(0, 300) + 省略号` 实际会返回
  // 301 个字符（上限不含省略号），拿它去参与「总长 <= 300」的加法则必然差 1；小标题被撑得离谱时
  // 还会差到 3（实测：400 字标题 ⇒ hint 301、budget 1、值 303）。
  // 给它留出与正文同样的余量，提示就不会成为破坏不变量的那一项。
  // 提示最多占 `MAX_INLINE - 2`：给它留出**分隔空格**与正文至少 1 个字符的位置，
  // 否则 hint 拿满 MAX_INLINE-1 时，再把 budget 下限抬到 1，两边相加就破 300（实测 1+1+299=301）。
  const hint = fitInline(`→ ${labels.remediationLaterHeading}`, MAX_INLINE - 2)
  // 预算 = 上限减去**分隔空格**与提示本身，于是「正文 + 1 + hint <= MAX_INLINE」恒成立，
  // 正文无论多长都挤不掉提示。
  //
  // 说明：小标题是常量文案，正常远小于上限，这种情况下 hint 逐字完整。只有标题被撑到接近上限时
  // 才会看到「被截过的标题」——那时被牺牲的是标题后缀，不是整句提示的消失（旧实现在同样的输入下
  // 是整段提示消失 + 值超限）。
  const budget = Math.max(1, MAX_INLINE - 1 - hint.length)
  const bodyOf = (sequences: string): string => fill(labels.remediationLaterSuccess, {
    count: String(later.length),
    sequences,
  })
  // 逐级收缩序号写法（先全列/首尾各两项，再各一项），第一个装得下的就是结果。这样即使语言键
  // 很长、300 的预算不多，被牺牲的是序号列表的细节，而不是次数或末尾的提示。
  let body = bodyOf(laterSequences(later))
  if (body.length > budget && later.length > LATER_SEQUENCE_LIMIT) body = bodyOf(laterSequences(later, 1))
  body = fitInline(body, budget)
  // 值总长 = 正文 + 空格 + 提示 <= MAX_INLINE，所以 inline 不会再动它：提示的完整性是算出来的，
  // 不是撞运气。标签前缀不算在值里（与 fact 一样，只有值过 inline）。
  return `- ${labels.remediationLaterLabel}: ${body} ${hint}`
}

function renderRemediation(calls: readonly BrowserCall[], input: DiagnosticInput): string[] {
  const { labels } = input
  const failed = calls.filter(call => call.settled && call.isError)
  if (failed.length === 0) return []
  const blocks: string[] = [`## ${labels.remediationHeading}`, labels.remediationIntro]
  const codes = new Set<string>()
  /** 各失败条目共用的后续成功调用，按会话内序号去重（同一次调用只贴一份）。 */
  const shared = new Map<number, LaterSuccess>()
  /** 每条失败自己的条目；共用小节要排在它们之前，所以先攒起来。 */
  const entries: string[] = []
  for (const [index, call] of failed.entries()) {
    const code = errorCodeOf(call.resultText)
    if (code !== undefined) codes.add(code)
    const recovery = recoveryOf(call.resultText)
    const dispatch = dispatchStateOf(call.resultText)
    const heading = `### ${String(index + 1)}. ${inline(call.toolName)} · ${code ?? labels.remediationCodeUnknown}`
    const factsOfCall: string[] = [heading]
    factsOfCall.push(recovery === undefined
      ? fact(labels.remediationRecoveryLabel, labels.remediationNoRecovery)
      : fact(labels.remediationRecoveryLabel, recovery))
    factsOfCall.push(dispatch === undefined
      ? fact(labels.remediationDispatchLabel, labels.remediationDispatchNone)
      : fact(labels.remediationDispatchLabel, `dispatch_state=${dispatch}`))
    // 报告只收失败调用，之后成功的那几次不在记录里。若不多说这一句，只把报告粘给 agent 时
    // 它看不到工作其实已经推进，容易把已经做完的事再做一遍。
    const later = laterSuccessesOf(call, input.sessionCalls)
    if (later.length > 0) {
      for (const success of later) shared.set(success.sequence, success)
      // 摘要只写次数与序号，原文统一收进那个共用小节（同一次调用只贴一次，见 renderRemediation 的
      // 注释）。序号过多时先缩成「首尾保留」的形状，末尾再拼上完整的小节提示 —— 这两件事都不能
      // 交给 inline 的 300 字符截断兜底，理由见 laterSummaryLine 与 laterSequences 的注释。
      const retries = later.filter(item => !item.handledDialog)
      const dialogs = later.filter(item => item.handledDialog)
      if (retries.length > 0) factsOfCall.push(laterSummaryLine(retries, labels))
      if (dialogs.length > 0) factsOfCall.push(laterSummaryLine(dialogs, {
        ...labels, remediationLaterSuccess: labels.remediationDialogHandled,
      }))
    }
    entries.push(factsOfCall.join('\n'))
  }
  // 共用小节排在全部失败条目**之前**（理由见 renderRemediation 的注释）：它是这些条目共用的
  // 证据，挂在最后一条失败下面会被读成「只属于那条」。
  if (shared.size > 0) {
    blocks.push([
      `#### ${labels.remediationLaterHeading}`,
      ...[...shared.values()].sort((left, right) => left.sequence - right.sequence)
        .map(success => renderLaterSuccess(success, labels)),
    ].join('\n\n'))
  }
  blocks.push(...entries)
  const promptLines = [`### ${labels.remediationPromptHeading}`]
  if (codes.size > 0) promptLines.push(fill(labels.remediationPromptCodes, { codes: [...codes].join(', ') }))
  promptLines.push(labels.remediationPrompt)
  blocks.push(promptLines.join('\n\n'))
  return [blocks.join('\n\n')]
}

/** 组装报告；`calls` 为空时返回空串，调用方据此决定要不要渲染按钮。 */
function renderReport(calls: readonly BrowserCall[], input: DiagnosticInput): string {
  if (calls.length === 0) return ''
  const sections = calls.map((call, index) => renderCall(call, index + 1, input))
  return [renderHeader(calls.length, input), ...sections, ...renderRemediation(calls, input)].join('\n\n').trimEnd()
}

/**
 * 单条记录的报告：用户点某一条的「复制详情」时用。
 * @param call - 该条调用。
 * @param input - 文案、当前页、环境与会话全量调用。
 */
export function buildCallDiagnostic(call: BrowserCall, input: DiagnosticInput): string {
  return renderReport([call], input)
}

/**
 * 全部**失败**调用的报告：用户点「复制失败详情」时用。
 *
 * 只收已结算且 `isError` 的调用：运行中的调用还没有回执，抄进去等于把「不知道」写成
 * 「失败」。没有失败时返回空串。顺序与会话一致（早的在前），读起来就是一次失败经过。
 * @param calls - 待筛的调用，通常就是会话全量。
 * @param input - 文案、当前页、环境与会话全量调用。
 */
export function buildFailuresDiagnostic(calls: readonly BrowserCall[], input: DiagnosticInput): string {
  const failed = calls.filter(call => call.settled && call.isError)
  return renderReport(failed, input)
}

/** 优先保留定位信息，避免大段输入把末尾的标签号和 ref 挤掉。 */
function traceArgs(raw: string): string {
  const args = argsObject(raw)
  if (args === undefined) return raw || '—'
  const keys = ['session_id', 'ref', 'target', 'key', 'x', 'y', 'url', 'query', 'text', 'value']
  const summary = keys.filter(key => Object.hasOwn(args, key))
    .map(key => key + '=' + fitInline(JSON.stringify(args[key]), 90))
  return summary.length === 0 ? raw : summary.join(' ')
}

/** 按会话原序号摘录最近调用，不受面板的失败筛选影响。 */
export function buildRecentTraceDiagnostic(calls: readonly BrowserCall[], input: DiagnosticInput, limit = 10): string {
  if (!Number.isFinite(limit) || limit < 1) return ''
  const recent = calls.filter(call => isBrowserToolName(call.toolName)).slice(-Math.floor(limit))
  if (recent.length === 0) return ''
  const { labels, sessionCalls } = input
  const rows = recent.map(call => {
    const index = sessionCalls.indexOf(call)
    const action = stringArg(call.argsRaw, 'action')
    const name = action === undefined ? call.toolName : `${call.toolName}(${action})`
    const status = !call.settled ? labels.active : call.isError ? labels.failure : labels.succeeded
    return [
      `### ${inline((index < 0 ? '—' : String(index + 1)) + batchSuffix(call))}. ${inline(name)} · ${status}`,
      fact(labels.arguments, traceArgs(call.argsRaw)),
      fact(labels.receipt, firstLineOf(call.resultText.slice(0, 400)) || labels.noReceipt),
    ].join('\n')
  })
  return [renderHeader(recent.length, input), ...rows].join('\n\n')
}

/** 渲染进程的 User-Agent：Electron / Chrome 版本都在这条串里，是排障时最省事的版本证据。 */
export function clientEnvironment(): string | undefined {
  const agent = globalThis.navigator?.userAgent
  return typeof agent === 'string' && agent !== '' ? agent : undefined
}

/**
 * 插件版本，构建期由 `tsdown` 的 define 注入（见 `tsdown.config.ts`）。
 *
 * 客户端 bundle 读不到 `package.json`，宿主也不下发插件版本，所以只能构建时写死成字面量。
 * 单测和开发态直接 import 时该标识符不存在——用 `typeof` 判定而不是直接引用，否则会抛
 * ReferenceError；取不到就让报告省略版本行，而不是写一个假的。
 */
declare const __DSH_WEBOPS_PLUGIN_VERSION__: string | undefined

/** 当前插件版本；未注入时为 `undefined`。 */
export const PLUGIN_VERSION: string | undefined =
  typeof __DSH_WEBOPS_PLUGIN_VERSION__ === 'string' ? __DSH_WEBOPS_PLUGIN_VERSION__ : undefined

/**
 * `clipboard.writeText` 的等待上限（毫秒）。
 *
 * 这个 promise 在打包态不保证 settle：渲染进程被切到后台、系统剪贴板被别的进程占着时，
 * 它会既不 resolve 也不 reject，按钮就永远停在「复制中」。等这么久还没结果就按「这条路
 * 失败」处理、继续走选区兜底——兜底是同步的，能成功照样算成功。
 */
const CLIPBOARD_WRITE_TIMEOUT_MS = 1500

/**
 * 异步剪贴板写入这一路的结果：成功、被拒、超时都归一成布尔值。
 *
 * 超时归为 `false` 而不是最终失败：调用方还要接着试选区兜底（见 {@link copyText}）。
 * 超时之后原 promise 可能仍在跑，但它的结果只会落进这个 race 的另一个分支，不再参与判定；
 * 两路的 rejection 都在 `.then` 里就地接住，所以也不会冒出未处理的 rejection。
 * @param clipboard - 渲染进程的 `navigator.clipboard`。
 * @param text - 要写入的文本。
 */
function writeViaClipboardApi(
  clipboard: { writeText(text: string): Promise<void> },
  text: string,
): Promise<boolean> {
  let written: Promise<boolean>
  try {
    // 直接调用，不额外插一层微任务：兜底路径要尽量贴近用户手势的瞬时激活窗口。
    // 同步抛出也算失败——个别宿主把 writeText 实现成会先抛的普通函数。
    written = Promise.resolve(clipboard.writeText(text)).then(() => true, () => false)
  } catch {
    return Promise.resolve(false)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { resolve(false) }, CLIPBOARD_WRITE_TIMEOUT_MS)
  })
  return Promise.race([written, timedOut]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/**
 * 文档当前是否持有焦点。
 *
 * 失焦时 `execCommand('copy')` 照样返回 `true`、`copy` 事件照样派发，但系统剪贴板没有
 * 被写入（实测 Electron 44.11.5 渲染进程），所以这条必须单独判，不能只信事件。
 * `hasFocus` 不存在时（非浏览器宿主、测试里的伪 document）无法判断，按「有焦点」放行，
 * 免得把「测不出来」写成「失败」。
 * @param document - 承载复制动作的文档。
 */
function hasDocumentFocus(document: Document): boolean {
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true
}

/**
 * 把焦点还给复制前的元素。
 *
 * 元素可能已经从文档里摘掉（`remove()` 之后再 focus 会抛），这不该让一次已经完成的复制
 * 变成异常，所以吞掉。只按「有没有 focus 方法」判断，不用 `instanceof HTMLElement`：
 * 测试里的伪元素不是真的 DOM 节点。
 * @param element - 复制前记录的 `document.activeElement`。
 */
function restoreFocus(element: Element | null): void {
  const focusable = element as (Element & { focus?: (options?: { preventScroll?: boolean }) => void }) | null
  if (typeof focusable?.focus !== 'function') return
  try {
    focusable.focus({ preventScroll: true })
  } catch {
    // 元素已不在文档里；复制本身已经做完，不为收尾动作抛错。
  }
}

/**
 * 兜底复制：隐藏 textarea + `execCommand('copy')`，用于 `navigator.clipboard` 缺席或被拒的场合。
 *
 * ## 为什么不能信 `execCommand` 的返回值
 *
 * 实测 Electron 44.11.5 渲染进程：文档失焦时（`document.hasFocus() === false`）它照样返回
 * `true`，而剪贴板里什么都没有——面板显示「已复制」，用户粘出来还是旧内容。所以成败改由
 * 两件事共同判定，缺一不可：
 *
 * 1. **收到了 `copy` 事件**：`execCommand('copy')` 真的走复制流程时会在 `document` 上同步
 *    派发它；没收到就说明它只是返回了个 `true`。参考 harness 侧那条路（`ui-primitives` 的
 *    `writeClipboard`）只用了 `execCommand` 的返回值，这一条是本仓库按上面实测补的。
 * 2. **文档有焦点**：失焦时事件照派发、返回值也照给 `true`，但系统没接收（同一次实测）。
 *
 * 监听窗口只有这一次同步调用：进来挂、`finally` 摘掉，窗口里不会混进用户的 Ctrl+C。
 *
 * ## 焦点要还回去
 *
 * `select()` 会把焦点挪到临时 textarea，摘掉之后浏览器把它丢给 `BODY`（实测：
 * `document.activeElement` 从按钮变成 body），键盘用户从此不在复制按钮上。参考实现
 * （`ui-primitives/src/clipboard.ts` 的 `writeClipboard`，打包版里是 `bo()`）在 `finally`
 * 里恢复 `activeElement`，这里照抄这一条。
 * @param text - 要复制的文本。
 * @returns 是否真的发生了复制（见上两条判据）。
 */
function copyWithSelection(text: string): boolean {
  const document = globalThis.document
  if (document === undefined || document.body === null) return false
  if (typeof document.execCommand !== 'function') return false
  // 焦点原位置：临时 textarea 会抢走它，退出前必须还回去（见「焦点要还回去」）。
  const focused = document.activeElement
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  // 固定定位把光标挪出视口：`select()` 会滚动到选中元素，留在原位会让面板跳一下。
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  // 成败的唯一证据：窗口内是否真的收到了 copy 事件。
  let sawCopy = false
  const onCopy = (): void => { sawCopy = true }
  try {
    // 监听只覆盖这一次同步调用：进来挂上、finally 摘掉，窗口里混不进用户的 Ctrl+C。
    document.addEventListener('copy', onCopy, { once: true, capture: true })
    document.body.appendChild(area)
    area.select()
    // 返回值只作参考，不参与判定：失焦时它同样是 true（见函数注释）。
    document.execCommand('copy')
    return sawCopy && hasDocumentFocus(document)
  } catch {
    // 这条路的接口可能整体缺失（宿主没实现 execCommand / addEventListener）：
    // 那就当这条路走不通，交给调用方判失败，而不是把异常抛给按钮。
    return false
  } finally {
    try {
      document.removeEventListener('copy', onCopy, { capture: true })
    } catch {
      // 摘不掉也不影响判定：监听带 once，事件到了会自行摘除。
    }
    area.remove()
    restoreFocus(focused)
  }
}

/**
 * 写剪贴板：优先异步 API，失败或超时再走选区兜底。
 *
 * 返回值语义是**「真的写进剪贴板了吗」，不是「试过了吗」**：面板据此显示「已复制」或
 * 「复制失败」，排障现场说谎比沉默糟。两条路都按这个标准判——异步 API 要真的 resolve；
 * 选区兜底要同时满足「收到 `copy` 事件」和「文档有焦点」（见 {@link copyWithSelection}）。
 * @param text - 要复制的文本；空串直接视为失败，避免覆盖用户剪贴板里的旧内容。
 * @returns 是否真的写进去了。
 */
export async function copyText(text: string): Promise<boolean> {
  if (text === '') return false
  const clipboard = globalThis.navigator?.clipboard
  if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
    if (await writeViaClipboardApi(clipboard, text)) return true
    // 自定义协议不是 secure context 时这里会拒，超时也落在这一边；
    // 两种都继续走下面的兜底，不当作最终失败。
  }
  return copyWithSelection(text)
}
