/**
 * 错误回执里那几句**由工具自己写**的标记文本。
 *
 * ## 为什么单独一个文件
 *
 * 这些句子有两个读者：写回执的一方（`presentBrowserError` 与 `tool-runtime` 的覆盖正文）
 * 和认回执的一方（`src/client/diagnostics.ts` 的修复指引段）。同一个句子在两处各抄一份，
 * 上游改一个字，摘录就会静默失效——报告退化成「没有 Recovery 段」，而回执里明明有。
 * 所以字面量只在这里出现一次，两边都 import 它。
 *
 * ## 为什么不是「看起来像就算」
 *
 * `dispatch_state=not_dispatched` 与 `Recovery: ` 都是**可被正文复现**的普通文本：回执正文里
 * 带着模型参数与页面报错原文，同一行里再出现一次同形成分毫不奇怪。只有整句（含标点与
 * 前导空格）才够当判据，半个形状不够。
 *
 * 本文件不 import 任何东西，两侧都能安全引用（浏览器半边也要用）。
 *
 * ## 覆盖正文形态的**类型标记**（2026-11-28 补）
 *
 * 上面两句仍是普通文本，页面文本理论上能复现一整行；所以覆盖正文形态另给首行一个类型标记
 * `[CODE] receipt=error_projection`（{@link PROJECTION_RECEIPT}）。首行行首由 `[CODE]` 占据，
 * 页面文本排在 message 之后，占不到这个位置；客户端据此区分「工具投影」与「折叠」两种形态，
 * 而不是靠第二行与末尾同时撞对。
 */

/**
 * `presentBrowserError` 折叠进 message 的「未派发」整句（前导空格是判据的一部分）。
 *
 * 它永远紧接在 message 之后、且整段回执里只出现一次。
 */
export const DISPATCH_NOT_REPLAYED =
  ' dispatch_state=not_dispatched; the original action was not replayed.'

/** 同一次折叠里的「恢复观察没拿到」：说的是没有观察，不是恢复动作。 */
export const RECOVERY_OBSERVATION_MISSING = ' Recovery observation unavailable.'

/** 恢复建议的前缀（冒号后带空格）；`Recovery observation` 因此天然落不进来。 */
export const RECOVERY_ADVICE_PREFIX = 'Recovery: '

/**
 * 覆盖正文形态（`tool-runtime` 把观察一起交给模型）里「未派发」那一整行。
 *
 * 与 {@link DISPATCH_NOT_REPLAYED} 不是同一串：这里用句号与句首大写，后面还接一句固定
 * 说明。逐字对上整行，才能把它与正文里回显的同形文字分开。
 */
export const DISPATCH_NOT_REPLAYED_BLOCK = 'dispatch_state=not_dispatched. The original action failed and was NOT replayed. '
  + 'Check the current page below, then use its NEW refs directly; another full snapshot is unnecessary unless details are missing.'

/** 覆盖正文形态里页面快照的起始行：这一行之后全是页面文本。 */
export const SNAPSHOT_HEADING = 'Recovery observation:'

/**
 * 覆盖正文形态首行的**回执类型标记**：只有 `tool-runtime` 在覆盖正文时写它。
 *
 * 客户端据此把「覆盖正文形态」与「折叠形态」分开：两种形态都会出现
 * `dispatch_state=not_dispatched`，但只有覆盖正文形态带这个类型标记。折叠形态的首行永远是
 * `[CODE] <message>`（`presentBrowserError` 先写码、紧跟 message），页面文本只能出现在 message
 * 之后，**占不到首行行首**；所以「首行整行等于 `[CODE] receipt=error_projection`」是页面伪造
 * 不出来的位置判据，而不是「看起来像就算」。
 */
export const PROJECTION_RECEIPT = 'receipt=error_projection'

/** 覆盖正文里「动作可能已经到达」那一整行。 */
export const ACTION_SENT_BLOCK = 'action_sent=true. The target action may have reached the page and was NOT replayed. '
  + 'Check the current page below; do not repeat it just because the follow-up observation failed.'

/** 覆盖正文里「派发阶段未知」那一整行。 */
export const ACTION_UNCERTAIN_BLOCK = 'action_sent=unknown. Whether the target action reached the page is unknown, and it was NOT replayed. '
  + 'Check the current page below before any further write.'
export const PROJECTION_INTERACTION_RULE =
  'Click/fill/press use [ref=eN] controls only; [anchor=eN] headings are read-only.'

/** 仅在 `reason=obsolete_epoch` 的恢复正文里附带：提示 PTC 连续操作时避免复用过期 ref。 */
export const OBSOLETE_EPOCH_PTC_HINT =
  'Hint: an earlier observe=true or full snapshot may have advanced the ref epoch. In run_code, omit observe on intermediate steps or read the new ref from the previous receipt before the next call.'

/**
 * 覆盖正文形态的首行：`[CODE] receipt=error_projection[ reason=<原因>]`。
 *
 * 写回执的一方（`tool-runtime`）与认回执的一方（`src/client/diagnostics.ts` 的 `isProjectionReceipt`）
 * 都从这里取，改一处即两边同步。
 * @param code - 错误码。
 * @param reason - 结构化原因（可选，`BrowserError.reason`）。
 * @param receipt - 这次失败的派发事实。缺省按「未派发、先重新观察」，只给还没传入事实的旧调用。
 */
export function projectionHeaderLine(
  code: string,
  reason: string | undefined,
  receipt?: { actionSent: string; retry: string },
): string {
  const sent = receipt?.actionSent ?? 'false'
  const retry = receipt?.retry ?? 'reobserve'
  return `[${code}] ${PROJECTION_RECEIPT} action_sent=${sent} retry=${retry}${reason === undefined ? '' : ` reason=${reason}`}`
}
