import {
  DISPATCH_NOT_REPLAYED,
  RECOVERY_ADVICE_PREFIX,
  RECOVERY_OBSERVATION_MISSING,
} from './error-markers.ts'
import {
  actionReceiptSentence,
  preparationSentence,
  receiptFor,
  type ActionSentFact,
  type RetryAdvice,
} from './action-receipt.ts'

import type { BrowserFetchPdfInfo } from './fetch-types.ts'

export type BrowserErrorCode =
  | 'BROWSER_DUPLICATE_PROVIDER'
  | 'BROWSER_PROVIDER_CONFIGURED_MISSING'
  | 'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE'
  | 'BROWSER_PROVIDER_UNAVAILABLE'
  | 'BROWSER_PROVIDER_AMBIGUOUS'
  | 'BROWSER_NOT_IMPLEMENTED'
  | 'BROWSER_TARGET_NOT_FOUND'
  | 'BROWSER_SNAPSHOT_REQUIRED'
  | 'BROWSER_OBSERVATION_UNREVIEWED'
  | 'BROWSER_STALE_REF'
  | 'BROWSER_OBSERVATION_CHANGED'
  | 'BROWSER_URL_BLOCKED'
  | 'BROWSER_ENDPOINT_UNREACHABLE'
  | 'BROWSER_NAVIGATION_FAILED'
  | 'BROWSER_CHALLENGE_UNRESOLVED'
  | 'BROWSER_PROTOCOL_ERROR'
  | 'BROWSER_NETWORK_BODY_UNAVAILABLE'
  | 'BROWSER_CDP_COMMAND_TIMEOUT'
  | 'BROWSER_INVALID_PARAMS'
  | 'BROWSER_CONNECTION_LOST'
  | 'BROWSER_DISPOSE_FAILED'
  | 'BROWSER_DEBUGGER_DETACHED'
  | 'BROWSER_STATE_CONTENDED'
  | 'BROWSER_EXECUTE_INTERRUPTED_BY_NAVIGATION'
  | 'BROWSER_EXECUTE_FOREGROUND_BUSY'
  | 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED'
  | 'BROWSER_EXECUTE_BUDGET_EXCEEDED'
  | 'BROWSER_EXECUTE_CIRCUIT_OPEN'
  | 'BROWSER_EXECUTE_POLICY_BLOCKED'
  | 'BROWSER_EXECUTE_REF_STALE'
  | 'BROWSER_EXECUTE_RESULT_TOO_LARGE'
  | 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE'
  | 'BROWSER_EXECUTE_RESULT_EXPIRED'
  | 'BROWSER_EXECUTE_OUTPUT_LIMIT'
  | 'BROWSER_EXECUTE_SCRIPT_ERROR'
  | 'BROWSER_EXECUTE_TARGET_UNSUPPORTED'
  | 'BROWSER_EXECUTE_TIMEOUT'
  | 'BROWSER_EXECUTE_NOT_ALLOWED'
  | 'BROWSER_HUMAN_HOLDING'
  | 'BROWSER_PICK_ACTIVE'
  | 'BROWSER_WINDOW_HUMAN_FOREGROUND'
  | 'BROWSER_CALLER_REQUIRED'
  | 'BROWSER_TAB_NOT_HELD'
  | 'BROWSER_TAB_OCCUPIED'
  | 'BROWSER_TAB_BUSY'
  | 'BROWSER_TAB_SLEEPING'
  | 'BROWSER_TOO_MANY_TABS'
  | 'BROWSER_HANDOFF_INVALID'
  | 'BROWSER_TARGET_OCCLUDED'
  | 'BROWSER_TARGET_DISABLED'
  | 'BROWSER_OPTION_NOT_FOUND'
  | 'BROWSER_FILL_REJECTED'
  | 'BROWSER_WINDOW_NOT_VISIBLE'
  | 'BROWSER_TAB_NOT_VISIBLE'
  | 'BROWSER_READ_ONLY_ANCHOR'
  | 'BROWSER_WINDOW_INPUT_TIMEOUT'
  | 'BROWSER_WINDOW_INPUT_REVOKED'
  | 'BROWSER_JAVASCRIPT_DIALOG'
  | 'BROWSER_RECORDS_UNAVAILABLE'

export type BrowserStaleRefReason =
  | 'obsolete_epoch'
  | 'node_gone'
  | 'detached'
  | 'stale_document'
  | 'identity_mismatch'
  | 'row_changed'
export class BrowserError extends Error {
  readonly executeState: 'not_started' | 'threw' | 'result_unavailable' | 'unknown' | undefined
  readonly resultState: 'execution_failed' | undefined
  readonly code: BrowserErrorCode
  readonly status: number | undefined
  readonly reason: BrowserStaleRefReason | undefined
  readonly timeoutMs: number | undefined
  readonly method: string | undefined
  readonly dispatchState: 'not_dispatched' | undefined
  readonly actionSent: ActionSentFact | undefined
  readonly retry: RetryAdvice | undefined
  recoverySnapshot?: BrowserSnapshot
  recoveryAttempted?: boolean

  constructor(
    message: string,
    code: BrowserErrorCode,
    options?: {
      cause?: unknown
      executeState?: NonNullable<BrowserError['executeState']>
      status?: number
      reason?: BrowserStaleRefReason
      timeoutMs?: number
      method?: string
      dispatchState?: 'not_dispatched'
      actionSent?: ActionSentFact
      retry?: RetryAdvice
    },
  ) {
    super(message, options)
    this.name = 'BrowserError'
    this.executeState = options?.executeState
    this.resultState = this.executeState && this.executeState !== 'not_started' ? 'execution_failed' : undefined
    this.code = code
    this.status = options?.status
    this.reason = options?.reason
    this.timeoutMs = options?.timeoutMs
    this.method = options?.method
    this.dispatchState = options?.dispatchState
    this.actionSent = options?.actionSent
    this.retry = options?.retry
  }
}

export function isBrowserError(value: unknown): value is BrowserError {
  return value instanceof BrowserError
}

const BROWSER_ERROR_RECOVERY: Readonly<Partial<Record<BrowserErrorCode, string>>> = {
  BROWSER_TARGET_NOT_FOUND: 'the session is gone; open the page again with webpage_navigate.',
  BROWSER_SNAPSHOT_REQUIRED: 'take a webpage_snapshot first, then act on the fresh refs.',
  BROWSER_OBSERVATION_UNREVIEWED: 'the post-handback full snapshot was already captured, but you have not reviewed it yet. Finish the current tool batch to inspect that snapshot before issuing any write on this tab; do not retry the write or re-snapshot in the same batch.',
  BROWSER_STALE_REF: 'this ref is obsolete — take a fresh webpage_snapshot and use the new refs; do not retry this ref.',
  BROWSER_OBSERVATION_CHANGED: 'discard the old read cursor and find the target in the current cached scope; do not re-snapshot only to resume old text.',
  BROWSER_URL_BLOCKED: 'use an http(s) URL without embedded credentials.',
  BROWSER_ENDPOINT_UNREACHABLE: 'check that the browser is running and its debugging port is reachable.',
  BROWSER_NAVIGATION_FAILED: 'check the URL and whether the server is reachable before retrying (do not loop retrying connection refused or DNS failures).',
  BROWSER_PROTOCOL_ERROR: 'the browser connection or protocol could not complete this command; inspect the current page and connection state, then retry only when the action is safe.',
  BROWSER_NETWORK_BODY_UNAVAILABLE: 'the browser did not retain or consume this response body; do not retry network_body for this requestId — inspect status, response headers, console errors, or server logs instead.',
  BROWSER_CDP_COMMAND_TIMEOUT: 'the CDP command did not return within its wait budget; the result is unknown, so inspect state before repeating any potentially mutating action.',
  BROWSER_INVALID_PARAMS: 'fix the tool arguments exactly as described in the message — this is a malformed tool call, not a page problem; no snapshot, retry or page inspection can fix it.',
  BROWSER_CONNECTION_LOST: 'the connection dropped; re-open the page with webpage_navigate.',
  BROWSER_DEBUGGER_DETACHED: 'the debugger briefly detached (e.g. DevTools opened); this recovers automatically — retry once after a moment.',
  BROWSER_STATE_CONTENDED: 'the state is held by someone else; do not retry the same write — coordinate or use force only if you mean to override.',
  BROWSER_EXECUTE_INTERRUPTED_BY_NAVIGATION: 'Observe the destination before continuing. Prior side effects may have occurred.',
  BROWSER_EXECUTE_FOREGROUND_BUSY: 'Wait for the user to release the foreground or return to this tab.',
  BROWSER_EXECUTE_STATIC_GUARD_BLOCKED: 'Use ops.click, ops.fill or ops.press for input.',
  BROWSER_EXECUTE_BUDGET_EXCEEDED: 'Split the script or aggregate in ops.query.',
  BROWSER_EXECUTE_CIRCUIT_OPEN: 'Inspect the trace and change the failing operation.',
  BROWSER_EXECUTE_POLICY_BLOCKED: 'Inspect the destination before continuing.',
  BROWSER_EXECUTE_REF_STALE: 'Refresh the snapshot or locate the element again with toRef(el, {mint:true}).',
  BROWSER_EXECUTE_RESULT_TOO_LARGE: 'Filter or aggregate the data before returning it.',
  BROWSER_EXECUTE_RESULT_UNSERIALIZABLE: 'the message shows which case this is: when it names a $ field path, fix that field or give it a fallback with ?? null; when it reports a DOM node, a function, an empty object or an unawaited Promise crossing the bridge, return a primitive or a JSON string of the fields you need instead.',
  BROWSER_EXECUTE_RESULT_EXPIRED: 'check result_id and session_id; an expired result cannot be recovered. Do not repeat potentially mutating code without inspecting current page state.',
  BROWSER_EXECUTE_OUTPUT_LIMIT: 'return only needed fields as compact JSON; use result_id+offset for large cached results, or mode="page" for single-page DOM reads.',
  BROWSER_EXECUTE_SCRIPT_ERROR: 'fix the reported JavaScript syntax or runtime error; the function body is not automatically retried.',
  BROWSER_EXECUTE_TARGET_UNSUPPORTED: 'if using ref, pass an Element from the current main document of the latest snapshot; if using frame_id, refresh webpage_snapshot and choose a listed frame_id (or open the frame URL in a tab).',
  BROWSER_EXECUTE_TIMEOUT: 'if the message confirms the function body was not dispatched, nothing ran and you may retry after checking the ref; otherwise inspect the page state before retrying because the result is unconfirmed and page code may still finish.',
  BROWSER_EXECUTE_NOT_ALLOWED: 'this internal CDP command is not exposed by webpage_execute; use its documented session_id, code, and optional timeout_ms interface.',
  BROWSER_HUMAN_HOLDING: '用户已接管。立即结束本轮，直接回复已确认的进度和未完成项。不要再调用工具继续此任务，包括轮询、重试、新标签、pwsh 或 HTTP 请求。用户交还并要求继续后，先用 webpage_snapshot 重新观察，旧 ref 已失效。',
  BROWSER_PICK_ACTIVE: 'an element pick is in progress — do not retry the write; wait for the pick to finish, then take a fresh webpage_snapshot.',
  BROWSER_WINDOW_HUMAN_FOREGROUND: '窗口前台由人工使用；不要自动切换或重试。等待人工交还或主动选择 agent 标签后再操作，目标标签的归属未因此改变。',
  BROWSER_CALLER_REQUIRED: 'the runtime did not pass a caller identity; report this as an environment problem.',
  BROWSER_TAB_NOT_HELD: 'if the tab is idle, claim it with webpage_tabs(action=claim); if another conversation holds it, wait for release or an explicit handover instead of trying to take it over. After acquiring it, take a fresh webpage_snapshot.',
  BROWSER_TAB_OCCUPIED: 'another conversation holds this tab — do not fight for it; use another tab or wait for release.',
  BROWSER_TAB_BUSY: 'a call is still running on this tab; wait for it to finish, then retry.',
  BROWSER_TAB_SLEEPING: 'this background tab was put to sleep to save memory — activate it with webpage_tabs(action=activate, session_id=...) to reload, then take a fresh webpage_snapshot (old refs are invalid).',
  BROWSER_TOO_MANY_TABS: 'you hold the maximum number of controlled tabs (see the receipt for which one to close) — close the tabs you no longer need with webpage_tabs(action=close, session_id=…), or navigate an existing one with webpage_navigate instead of opening another. Retrying the same open changes nothing.',
  BROWSER_HANDOFF_INVALID: 'this handoff code is used or expired — ask the previous holder for a fresh code.',
  BROWSER_TARGET_OCCLUDED: 'do not retry the same click — close the overlay or act on the element on top of the target first, then take a fresh webpage_snapshot and click the target again.',
  BROWSER_TARGET_DISABLED: 'the control is disabled — do not report a successful click and do not retry the same ref until the page enables it or you choose another control, then take a fresh webpage_snapshot.',
  BROWSER_OPTION_NOT_FOUND: 'no dropdown option matched that text. Read the options from the latest snapshot and fill one of those values or labels; the control was not changed.',
  BROWSER_FILL_REJECTED: 'the control rejected the text. Nothing was written and no input event was sent. Do not retry the same write; choose an editable field or change the page, then take a fresh webpage_snapshot.',
  BROWSER_WINDOW_NOT_VISIBLE: 'restore the browser window (un-minimize or show it), then retry; do not retry while the window stays hidden or minimized.',
  BROWSER_TAB_NOT_VISIBLE: 'real mouse/keyboard input only lands on a visible tab (visibilityState=hidden) — activate the tab with webpage_tabs(action=activate) and make sure the controlled "dsh网页窗口" window is shown (ask the user to click "打开网页窗口" if still hidden; never use desktop CUA to search other browsers or bypass with webpage_execute), then retry.',
  BROWSER_READ_ONLY_ANCHOR: 'this [anchor=eN] only locates content for reading. Click/fill/press need an actionable [ref=eN] control (button/link/textbox) from your latest observation; choose that control without re-snapshotting if it is already present.',
  BROWSER_WINDOW_INPUT_TIMEOUT: 'the shared browser window was busy with another action and the input lease was not granted in time — nothing was dispatched; retry once (input critical sections are bounded).',
  BROWSER_WINDOW_INPUT_REVOKED: '输入权已撤销；以回执中的派发阶段和已派发事实为准，不能假定页面没有副作用。不要自动重放，先重新观察。',
  BROWSER_JAVASCRIPT_DIALOG: 'a JavaScript dialog is open. Use webpage_debug(action="dialog", dialog_action="status") and then accept or dismiss that generation. Do not evaluate page script to close it, and do not replay the write that met the dialog.',
}

export function recoveryAdviceOf(code: string): string | undefined {
  return BROWSER_ERROR_RECOVERY[code as BrowserErrorCode]
}

export function presentBrowserError(error: unknown): unknown {
  if (!(error instanceof BrowserError) || error.message.startsWith(`[${error.code}]`)) return error
  const recovery = BROWSER_ERROR_RECOVERY[error.code]
  const dispatch = error.dispatchState === 'not_dispatched' ? DISPATCH_NOT_REPLAYED : ''
  const observation = error.recoveryAttempted && error.recoverySnapshot === undefined ? RECOVERY_OBSERVATION_MISSING : ''
  const fact = receiptFor(error.code, {
    actionSent: error.actionSent ?? (error.dispatchState === 'not_dispatched' ? 'false' : undefined),
    retry: error.retry,
  })
  const receipt = `${preparationSentence(error.code)}${actionReceiptSentence(fact)}`
  const message = `[${error.code}] ${error.message}${dispatch}${observation}${receipt}${recovery !== undefined ? ` ${RECOVERY_ADVICE_PREFIX}${recovery}` : ''}`
  const presented = new BrowserError(message, error.code, {
    ...error.cause !== undefined ? { cause: error.cause } : {},
    ...error.status !== undefined ? { status: error.status } : {},
    ...error.reason !== undefined ? { reason: error.reason } : {},
    ...error.timeoutMs !== undefined ? { timeoutMs: error.timeoutMs } : {},
    ...error.method !== undefined ? { method: error.method } : {},
    ...error.dispatchState !== undefined ? { dispatchState: error.dispatchState } : {},
    actionSent: fact.actionSent,
    retry: fact.retry,
  })
  if (error.recoverySnapshot !== undefined) presented.recoverySnapshot = error.recoverySnapshot
  if (error.recoveryAttempted !== undefined) presented.recoveryAttempted = error.recoveryAttempted
  return presented
}

export interface BrowserOpenRequest {
  readonly background?: boolean
  readonly url?: string
  readonly newTab?: boolean
  readonly egress?: string
  /** 仅用于新建空白标签后立即跳转的场景（如 L1 fetch 升级），供宿主按最终域名匹配默认 egress 规则。 */
  readonly egressTargetUrl?: string
  readonly onCreated?: (sessionId: string) => void
}

export interface BrowserNavigateRequest {
  readonly sessionId: string
  readonly url?: string
  readonly history?: 'back' | 'forward' | 'reload'
}

export interface BrowserSession {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly epoch: number
  readonly egress?: string
  readonly dialogGeneration?: number
  readonly dialogType?: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'unknown'
  readonly navigation?: BrowserNavigationResponse
}

export interface BrowserNavigationRedirect {
  readonly url: string
  readonly status: number
}

/** 浏览器底层统一的主文档导航响应；statusKnown=false 时必须显式按状态未知处理。 */
export interface BrowserNavigationResponse {
  readonly requestedUrl?: string
  readonly finalUrl?: string
  readonly status?: number
  readonly statusText?: string
  readonly statusKnown: boolean
  readonly networkError?: string
  readonly redirects?: readonly BrowserNavigationRedirect[]
  readonly source?: 'network' | 'performance' | 'unknown'
}

export interface BrowserRef {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly anchor?: boolean
}

export interface BrowserPageChanged {
  readonly navigated: number
  readonly withinDocument: number
  readonly addressDrift?: number
  readonly takeoverWindow?: number
  readonly route?: { readonly from: string; readonly to: string }
  readonly at?: number
}

export interface BrowserTextRead {
  readonly line: number
  readonly text: string
  readonly blockId?: string
  readonly sourceLength?: number
  readonly sourceTruncated?: boolean
}

export interface BrowserChallenge {
  readonly state: 'weak' | 'blocking' | 'insufficient' | 'cleared' | 'probe_failed'
  readonly resolved: boolean
  readonly kinds: readonly string[]
  readonly hint: string
}

export interface BrowserSnapshot {
  readonly scope?: string
  readonly scopeReason?: 'no_previous_region' | 'previous_region_expired' | 'previous_region_is_action_block'
    | 'anchor_unavailable' | 'empty_region' | 'global_overlay' | 'tail_empty' | 'tail_source_truncated'
    | 'default_reply_tail' | 'inherited_tail_recomputed' | 'inherited_viewport_recomputed'
    | 'inherited_box_recomputed' | 'inherited_ref'
  readonly kind: 'snapshot'
  readonly sessionId: string
  readonly epoch: number
  readonly url: string
  readonly title: string
  readonly outline: string
  readonly refs: readonly BrowserRef[]
  readonly truncated: boolean
  readonly outlineLines: number
  readonly droppedElements?: number
  readonly fullOutline?: string
  readonly fullTexts?: readonly BrowserTextRead[]
  readonly textBlocks?: readonly BrowserTextRead[]
  readonly foldedRepeats?: number
  readonly dedupedLines?: number
  readonly takeover?: boolean
  readonly challenge?: BrowserChallenge
  readonly outsideRegion?: number
  readonly tailOmittedLines?: number
  readonly tailLines?: number
  readonly scrollTop?: number
  readonly pageChanged?: BrowserPageChanged
  readonly reboundRefs?: readonly BrowserRef[]
  readonly view?: 'outline' | 'content'
  readonly headings?: readonly string[]
  readonly totalChars?: number
  readonly section?: string
  readonly sectionMatched?: boolean
  readonly rootTag?: 'main' | 'article' | 'body'
  readonly outsideMainNonNoiseChars?: number
  readonly outsideMainRegions?: readonly string[]
  readonly incrementalMode?: 'diff' | 'full'
  readonly incrementalReason?: string
  readonly unchangedLines?: number
  readonly changedLines?: number
  readonly droppedLines?: number
  readonly droppedRefs?: readonly string[]
  readonly updatedRefs?: readonly { readonly ref: string; readonly previousRef: string }[]
  readonly addedRefs?: readonly string[]
  readonly searchRefs?: readonly BrowserRef[]
  readonly geometry?: readonly BrowserGeometryEntry[]
}

export interface BrowserGeometryEntry {
  readonly ref: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ScriptDownload {
  result: Promise<{bytes: Buffer; mime: string; name: string}>
  close(): Promise<void>
}

export interface BrowserScreenshot {
  readonly kind: 'screenshot'
  readonly sessionId: string
  readonly epoch: number
  readonly data: Uint8Array
  readonly mediaType: 'image/png'
  readonly width: number
  readonly height: number
  readonly ref?: string
  readonly marks?: readonly { readonly n: number; readonly ref: string; readonly role: string; readonly name: string }[]
  readonly marksOmitted?: number
  readonly marksDiscarded?: string
}

export type BrowserObserveRequest =
  | {
    readonly kind: 'snapshot'
    readonly guardGlobal?: boolean
    readonly sessionId: string
    readonly view?: 'outline' | 'content'
    readonly section?: string
    readonly maxChars?: number
    readonly maxLines?: number
    readonly incremental?: boolean
    readonly full?: boolean
    readonly geometry?: boolean
    readonly region?: {
      readonly ref?: string
      readonly enclosing?: string
      readonly previous?: boolean
      readonly tail?: boolean
      readonly tailLines?: number
      readonly viewport?: boolean
      readonly box?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    }
  }
  | {
    readonly kind: 'screenshot'
    readonly sessionId: string
    readonly ref?: string
    readonly fullPage?: boolean
    readonly marks?: boolean
  }

export type BrowserObservation = BrowserSnapshot | BrowserScreenshot

export interface BrowserObserveRegion {
  readonly tail?: boolean
  readonly tailLines?: number
  readonly viewport?: boolean
}

export interface BrowserCompletionEvidence {
  readonly condition: 'time' | 'text' | 'ref' | 'url' | 'stable'
  readonly conditionMet: boolean
  readonly completion: 'verified' | 'unverified'
  readonly basis: 'exclusive_text_marker' | 'preexisting_marker' | 'quiet_only' | 'node_only'
    | 'fixed_delay' | 'address_only' | 'timeout' | 'baseline_unavailable' | 'wait_failed'
  readonly newContent: 'observed' | 'not_observed' | 'unknown'
  readonly outlineComplete: boolean
  readonly textComplete: false
  readonly scope: string
  readonly truncated: boolean
}

export type BrowserWaitEvidence = Pick<BrowserCompletionEvidence, 'condition' | 'conditionMet' | 'completion' | 'basis' | 'newContent'>

export interface BrowserTextBaseline {
  readonly length: number
  readonly textPresent: boolean
}

export type BrowserKeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift'

export type BrowserMutationRequest =
  | {
    readonly kind: 'click'
    readonly sessionId: string
    readonly ref: string
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
    readonly button?: 'left' | 'right'
    readonly clickCount?: 1 | 2
  }
  | {
    readonly kind: 'hover'
    readonly sessionId: string
    readonly ref: string
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'drag'
    readonly sessionId: string
    readonly ref: string
    readonly toRef?: string
    readonly deltaX?: number
    readonly deltaY?: number
    readonly fromX?: number
    readonly fromY?: number
    readonly toX?: number
    readonly toY?: number
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'fill'
    readonly sessionId: string
    readonly ref: string
    readonly value: string
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'compose'
    readonly sessionId: string
    readonly ref: string
    readonly value: string
    readonly steps?: readonly string[]
    readonly cancel?: boolean
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'hold'
    readonly sessionId: string
    readonly ref: string
    readonly durationMs?: number
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'touch'
    readonly sessionId: string
    readonly action: 'tap' | 'long_press' | 'swipe'
    readonly ref: string
    readonly toRef?: string
    readonly deltaX?: number
    readonly deltaY?: number
    readonly fromX?: number
    readonly fromY?: number
    readonly toX?: number
    readonly toY?: number
    readonly durationMs?: number
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'press'
    readonly sessionId: string
    readonly ref: string
    readonly key: string
    readonly modifiers?: readonly BrowserKeyModifier[]
    readonly observe?: boolean
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly waitText?: string
    readonly timeoutMs?: number
  }
  | {
    readonly kind: 'scroll'
    readonly sessionId: string
    readonly ref?: string
    readonly deltaX?: number
    readonly deltaY?: number
  }
  | {
    readonly kind: 'wait'
    readonly sessionId: string
    readonly observeRef?: string
    readonly observeRegion?: BrowserObserveRegion
    readonly observeView?: 'outline' | 'content'
    readonly observeSection?: string
    readonly timeMs?: number
    readonly text?: string
    readonly frameId?: string
    readonly sourceRef?: string
    readonly preactionBaseline?: BrowserTextBaseline
    readonly ref?: string
    readonly refState?: 'removed' | 'hidden' | 'visible' | 'enabled'
    readonly url?: string
    readonly until?: 'stable'
    readonly stableMs?: number
    readonly timeoutMs?: number
  }

export interface BrowserMutationTarget {
  readonly role: string
  readonly name: string
  readonly href?: string
}

export interface BrowserOcclusion {
  readonly role?: string
  readonly name?: string
  readonly ref?: string
  readonly hint?: string
}

export interface BrowserPointerFact {
  readonly gesture: 'move' | 'click' | 'double-click' | 'context-menu' | 'drag' | 'hold' | 'tap' | 'long-press' | 'swipe'
  readonly dispatched: boolean
  readonly stopped?: string
  readonly steps?: number
  readonly buttonState?: 'up' | 'unknown'
  readonly pointerType?: 'mouse' | 'touch'
  readonly durationMs?: number
  readonly touchState?: 'up' | 'unknown'
}

export type BrowserCompositionOutcome = 'committed' | 'cancelled'

export interface BrowserCompositionResult {
  readonly candidateSteps: number
  readonly outcome: BrowserCompositionOutcome
}

export interface BrowserMutationResult {
  readonly kind: 'mutation'
  readonly sessionId: string
  readonly action: 'click' | 'hover' | 'drag' | 'hold' | 'touch' | 'fill' | 'compose' | 'press' | 'scroll' | 'wait'
  readonly epoch: number
  readonly url: string
  readonly title: string
  readonly navigated: boolean
  readonly pageChanged?: BrowserPageChanged
  readonly satisfied?: boolean
  readonly completion?: BrowserCompletionEvidence
  readonly waitEvidence?: BrowserWaitEvidence
  readonly snapshot?: BrowserSnapshot
  readonly actionDispatched?: true
  readonly observationError?: { readonly code: BrowserErrorCode; readonly message: string }
  readonly refState?: 'hidden' | 'visible' | 'removed'
  readonly signals?: {
    readonly readyState: 'complete' | 'loading'
    readonly dom: 'quiet' | 'busy'
    readonly network: 'quiet' | 'busy'
  }
  readonly frameHint?: string
  readonly openedTabs?: readonly BrowserTabInfo[]
  readonly openedTabSnapshot?: BrowserSnapshot
  readonly target?: BrowserMutationTarget
  readonly inputKind?: 'value' | 'select' | 'contenteditable' | 'compose'
  readonly composition?: BrowserCompositionResult
  readonly targetWarning?: string
  readonly pointer?: BrowserPointerFact
  readonly occluded_by?: BrowserOcclusion
  readonly unconfirmed?: boolean
  readonly scrollTop?: number
  readonly scrollHeight?: number
  readonly scrollMoved?: boolean
}

export interface BrowserCaller {
  readonly ownerId: string
  readonly executionBatch?: symbol
}

export type BrowserTabLeaseState =
  | 'held'
  | 'available'
  | 'handoff'

export interface BrowserTabLease {
  readonly state: BrowserTabLeaseState
  readonly remainingMs?: number
}

export interface BrowserTabInfo {
  readonly sessionId: string
  readonly url?: string
  readonly title?: string
  readonly active?: boolean
  readonly holder?: 'agent' | 'human'
  readonly needsReobserve?: boolean
  readonly lease?: BrowserTabLease
}

export type BrowserTabsRequest =
  | {
    readonly kind: 'list'
    readonly scope?: 'held' | 'available'
  }
  | {
    readonly kind: 'claim'
    readonly sessionId: string
    readonly handoffCode?: string
  }
  | { readonly kind: 'release'; readonly sessionId: string }
  | { readonly kind: 'handoff'; readonly sessionId: string }
  | { readonly kind: 'activate'; readonly sessionId: string }
  | { readonly kind: 'close'; readonly sessionId: string }

export interface BrowserTabsResult {
  readonly action: 'list' | 'activate' | 'close' | 'claim' | 'release' | 'handoff'
  readonly sessionId?: string
  readonly tabs: readonly BrowserTabInfo[]
  readonly handoffCode?: string
  readonly affectedSessionIds?: readonly string[]
  readonly snapshot?: BrowserSnapshot
  readonly observationError?: { readonly code: BrowserErrorCode; readonly message: string }
  readonly writeReady?: boolean
  readonly reobservePendingSessionIds?: readonly string[]
}

export interface BrowserConsoleRequest {
  readonly sessionId: string
  readonly limit?: number
  readonly level?: string
  readonly text?: string
  readonly allDocuments?: boolean
  readonly redactionFingerprint?: boolean
}

export interface BrowserConsoleEntry {
  readonly level: string
  readonly text: string
  readonly timestamp: number
  readonly source: 'runtime' | 'log'
  readonly seq?: number
}

export interface BrowserConsoleResult {
  readonly kind: 'console'
  readonly sessionId: string
  readonly entries: readonly BrowserConsoleEntry[]
  readonly buffered: number
  readonly truncated: boolean
  readonly replayTruncated: boolean
  readonly document: number
  readonly earlierDocuments: number
  readonly truncatedByBudget: boolean
}

export type BrowserNetworkRequest =
  | {
    readonly kind: 'list'
    readonly sessionId: string
    readonly scriptWindow?: boolean
    readonly limit?: number
    readonly url?: string
    readonly allDocuments?: boolean
    readonly redactionFingerprint?: boolean
  }
  | { readonly kind: 'body'; readonly sessionId: string; readonly requestId: string; readonly scriptBody?: boolean; readonly redactionFingerprint?: boolean }
  | { readonly kind: 'mark'; readonly sessionId: string }
  | {
    readonly kind: 'wait'
    readonly sessionId: string
    readonly actionRef?: string
    readonly url?: string
    readonly method?: string
    readonly timeoutMs?: number
  }

export interface BrowserNetworkEntry {
  readonly ts?: number
  readonly resourceType?: string
  readonly phase?: string
  readonly requestId: string
  readonly method?: string
  readonly url: string
  readonly status?: number
  readonly mimeType?: string
  readonly fromDiskCache?: boolean
  readonly partial?: boolean
  readonly reason?: string
  readonly errorText?: string
  readonly hasPostData?: boolean
  readonly requestHeaders?: Readonly<Record<string, string>>
  readonly responseHeaders?: Readonly<Record<string, string>>
}

export interface BrowserNetworkResult {
  readonly kind: 'network'
  readonly sessionId: string
  readonly action: 'list' | 'body' | 'mark' | 'wait'
  readonly requests: readonly BrowserNetworkEntry[]
  readonly requestId?: string
  readonly body?: string
  readonly base64Encoded?: boolean
  readonly truncated?: boolean
  readonly requestMethod?: string
  readonly requestUrl?: string
  readonly requestHeaders?: Readonly<Record<string, string>>
  readonly responseHeaders?: Readonly<Record<string, string>>
  readonly requestPostData?: string
  readonly requestPostDataTruncated?: boolean
  readonly document?: number
  readonly earlierDocuments?: number
  readonly truncatedByBudget?: boolean
  readonly actionRef?: string
  readonly evidenceStatus?: 'none' | 'headers' | 'finished' | 'failed' | 'timeout' | 'insufficient'
  readonly httpStatus?: number
  readonly note?: string
}

export interface BrowserCausalRequest {
  readonly sessionId: string
  readonly since: number
  readonly limit?: number
}

export interface BrowserCausalEvidence {
  readonly type: 'http_error' | 'network_failed' | 'console_error' | 'exception'
  readonly summary: string
  readonly ts?: number
  readonly url?: string
  readonly status?: number
  readonly code?: string
}

export interface BrowserExecuteRequest {
  readonly sessionId: string
  readonly method: string
  readonly params?: Record<string, unknown>
  readonly ref?: string
  readonly elementFunction?: string
  readonly timeoutMs?: number
  readonly webpageFrameId?: string
  readonly webpageQuery?: boolean
  readonly webpageExport?: boolean
  readonly webpageEnvelope?: boolean
}

export interface BrowserExecuteResult {
  readonly kind: 'execute'
  readonly sessionId: string
  readonly method: string
  readonly epoch: number
  readonly url: string
  readonly title?: string
  readonly navigated: boolean
  readonly pageChanged?: BrowserPageChanged
  readonly value?: unknown
  readonly result?: unknown
  readonly truncated: boolean
  readonly leaseGeneration?: string
}

export interface BrowserFetchRequest {
  readonly onProgress?: (result: BrowserFetchResult) => void
  readonly onDispatch?: () => void
  readonly sessionId: string
  readonly urls: readonly string[]
  readonly headers?: Readonly<Record<string, string>>
  readonly maxBytes?: number
  readonly timeoutMs?: number
  readonly concurrency?: number
  readonly batchId?: string
  readonly transport?: 'auto' | 'fetch' | 'tab'
  readonly method?: 'GET' | 'HEAD'
  readonly cache?: 'default' | 'no-store' | 'reload'
  readonly egress?: string
  readonly readySelector?: string
  readonly readyText?: string
}

export interface BrowserFetchPage {
  readonly url: string
  readonly finalUrl?: string
  readonly status?: number
  readonly status_unknown?: boolean
  readonly ok: boolean
  readonly transport_used: 'fetch' | 'tab' | 'tab_escalated'
  readonly egress?: string
  readonly escalation_reason?: string
  readonly title?: string
  readonly contentType?: string
  readonly text?: string
  readonly main_text?: string
  readonly base64?: string
  readonly bytes?: number
  readonly retained_bytes?: number
  readonly truncated?: boolean
  readonly pdf?: BrowserFetchPdfInfo
  readonly headings?: readonly { readonly level: number; readonly text: string }[]
  readonly sections?: Readonly<Record<string, string>>
  readonly links?: readonly { readonly href: string; readonly text: string }[]
  readonly json?: unknown
  readonly content_len: number
  readonly diagnostic?: string
  readonly timings_ms: {
    readonly queue: number
    readonly fetch_or_nav: number
    readonly wait: number
    readonly parse: number
  }
  readonly error?: string
  readonly errorCode?: string
  readonly retryable?: boolean
  readonly headers?: Readonly<Record<string, string>>
}

export interface BrowserFetchResource {
  readonly url: string
  readonly finalUrl?: string
  readonly status?: number
  readonly status_unknown?: boolean
  readonly ok: boolean
  readonly egress?: string
  readonly contentType?: string
  readonly text?: string
  readonly base64?: string
  readonly bytes?: number
  readonly retained_bytes?: number
  readonly truncated?: boolean
  readonly error?: string
  readonly errorCode?: string
  readonly headers?: Readonly<Record<string, string>>
}

export interface BrowserFetchFailureSummary {
  readonly total: number
  readonly by_reason: Readonly<Record<string, number>>
  readonly short_escalated_content?: number
}

export interface BrowserFetchResult {
  readonly pages: readonly BrowserFetchPage[]
  readonly transport_used?: 'fetch' | 'tab' | 'mixed'
  readonly completed?: readonly string[]
  readonly remaining?: readonly string[]
  readonly succeeded?: readonly string[]
  readonly failed?: readonly string[]
  readonly not_started?: readonly string[]
  readonly batchId?: string
  readonly failure_summary?: BrowserFetchFailureSummary
}

export interface BrowserLocateRequest {
  readonly sessionId: string
  readonly ref: string
  readonly highlight?: boolean
  readonly scroll?: boolean
}

export interface BrowserDialogRequest {
  readonly sessionId: string
  readonly action: 'status' | 'accept' | 'dismiss'
  readonly generation?: number
  readonly promptText?: string
}

export interface BrowserUploadRequest {
  readonly sessionId: string
  readonly ref?: string
  readonly triggerText?: string
  readonly regionRef?: string
  readonly files: readonly string[]
}

export interface BrowserUploadResult {
  readonly stage: 'set' | 'transferring' | 'transfer_observed' | 'page_failed' | 'human' | 'unconfirmed'
  readonly reason?: string
  readonly names: readonly string[]
  readonly count: number
  readonly action_sent: 'true' | 'false' | 'unknown'
  readonly retry: 'never' | 'reobserve'
  readonly note?: string
}

export interface BrowserDownloadRequest {
  readonly sessionId: string
  readonly kind: 'listen' | 'status' | 'cancel' | 'reveal' | 'save_link'
  readonly ownerId: string
  readonly taskId?: string
  readonly url?: string
}

export interface BrowserDownloadResult {
  readonly kind: BrowserDownloadRequest['kind']
  readonly phase: string
  readonly task_id?: string
  readonly name?: string
  readonly reason?: string
  readonly size?: number
  readonly path?: string
  readonly action_sent: 'true' | 'false' | 'unknown'
  readonly retry: 'never' | 'reobserve'
}

export interface BrowserDialogResult {
  readonly action: 'status' | 'accept' | 'dismiss'
  readonly open: boolean
  readonly generation?: number
  readonly type?: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'unknown'
  readonly message?: string
  readonly nextOpen: boolean
  readonly nextGeneration?: number
  readonly nextType?: BrowserDialogResult['type']
}

export interface BrowserRevalidateRequest {
  readonly sessionId: string
  readonly refs: readonly string[]
}

export type BrowserRevalidateFailureReason =
  | 'not_archived'
  | 'document_changed'
  | 'document_identity_unknown'
  | 'node_gone'
  | 'identity_mismatch'

export interface BrowserRevalidateFailure {
  readonly ref: string
  readonly reason: BrowserRevalidateFailureReason
}

export interface BrowserRevalidateResult {
  readonly kind: 'revalidate'
  readonly sessionId: string
  readonly epoch: number
  readonly restored: readonly BrowserRef[]
  readonly failed: readonly BrowserRevalidateFailure[]
  readonly pageChanged?: BrowserPageChanged
}

export interface BrowserLocateResult {
  readonly occluded?: boolean
  readonly kind: 'locate'
  readonly sessionId: string
  readonly epoch: number
  readonly ref: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly centered: boolean
  readonly scrollRequested: boolean
  readonly inViewport?: boolean
}

export interface BrowserProvider {
  scriptDownload?(sessionId: string, signal: AbortSignal): Promise<ScriptDownload>
  scriptPopups?(parent: string, before: ReadonlySet<string> | undefined, signal: AbortSignal,
    check: () => void): Promise<string[]>
  watchScript?(sessionId: string): { check(): { url: string; epoch: number }; dispose(): void }
  readonly id: string
  refRecoveryState?(sessionId: string): number | undefined
  available(): boolean
  open(request: BrowserOpenRequest, signal?: AbortSignal): Promise<BrowserSession>
  navigate(request: BrowserNavigateRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserSession>
  observe(request: BrowserObserveRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserObservation>
  tabs(request: BrowserTabsRequest, signal?: AbortSignal): Promise<BrowserTabsResult>
  mutate(request: BrowserMutationRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserMutationResult>
  readWaitTextBaseline?(sessionId: string, text: string, signal?: AbortSignal, options?: { readonly ref?: string; readonly frameId?: string }): Promise<BrowserTextBaseline | undefined>
  console(request: BrowserConsoleRequest, signal?: AbortSignal): Promise<BrowserConsoleResult>
  network(request: BrowserNetworkRequest, signal?: AbortSignal): Promise<BrowserNetworkResult>
  causalEvidence?(request: BrowserCausalRequest, signal?: AbortSignal): Promise<readonly BrowserCausalEvidence[]>
  execute(request: BrowserExecuteRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserExecuteResult>
  fetchL0?(request: BrowserFetchRequest, signal?: AbortSignal): Promise<readonly BrowserFetchResource[]>
  locate(request: BrowserLocateRequest, signal?: AbortSignal): Promise<BrowserLocateResult>
  revalidate(request: BrowserRevalidateRequest, signal?: AbortSignal): Promise<BrowserRevalidateResult>
  dialog?(request: BrowserDialogRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserDialogResult>
  upload?(request: BrowserUploadRequest, signal?: AbortSignal, executionBatch?: symbol): Promise<BrowserUploadResult>
  download?(request: BrowserDownloadRequest, signal?: AbortSignal): Promise<BrowserDownloadResult>
  onSessionAdopted?(listener: (targetId: string, openerTargetId: string | undefined) => void): () => void
  onSessionCreated?(listener: (targetId: string, openerTargetId: string) => boolean): () => void
  onControlChanged?(listener: (targetId: string, holder: 'agent' | 'human') => void): () => void
  controlMeta?(targetId: string): { readonly url?: string; readonly title?: string; readonly epoch?: number } | undefined
  onTabGone?(listener: (targetId: string, reason: 'crashed' | 'closed') => void): () => void
  invalidateSession?(sessionId: string): void
  needsReobserve?(sessionId: string): boolean
  hasFullObservation?(sessionId: string): boolean
  /** 当前主文档最近一次导航响应；未接入响应采集的 provider 可省略。 */
  navigationResponse?(sessionId: string, signal?: AbortSignal): Promise<BrowserNavigationResponse | undefined>
  close(sessionId: string): Promise<void>
  dispose?(): Promise<void>
}
