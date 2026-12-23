import type { BrowserErrorCode } from './types.ts'

export type ActionSentFact = 'true' | 'false' | 'unknown'
export type RetryAdvice = 'never' | 'reobserve' | 'retry'

export interface ActionReceiptFact {
  readonly actionSent: ActionSentFact
  readonly retry: RetryAdvice
}

const TABLE: Record<BrowserErrorCode, ActionReceiptFact> = {
  BROWSER_DUPLICATE_PROVIDER: { actionSent: 'false', retry: 'never' },
  BROWSER_PROVIDER_CONFIGURED_MISSING: { actionSent: 'false', retry: 'never' },
  BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE: { actionSent: 'false', retry: 'never' },
  BROWSER_PROVIDER_UNAVAILABLE: { actionSent: 'false', retry: 'never' },
  BROWSER_PROVIDER_AMBIGUOUS: { actionSent: 'false', retry: 'never' },
  BROWSER_NOT_IMPLEMENTED: { actionSent: 'false', retry: 'never' },
  BROWSER_TARGET_NOT_FOUND: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_SNAPSHOT_REQUIRED: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_OBSERVATION_UNREVIEWED: { actionSent: 'false', retry: 'never' },
  BROWSER_EXECUTE_INTERRUPTED_BY_NAVIGATION: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_FOREGROUND_BUSY: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_EXECUTE_STATIC_GUARD_BLOCKED: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_BUDGET_EXCEEDED: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_CIRCUIT_OPEN: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_POLICY_BLOCKED: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_REF_STALE: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_STALE_REF: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_OBSERVATION_CHANGED: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_URL_BLOCKED: { actionSent: 'false', retry: 'never' },
  BROWSER_ENDPOINT_UNREACHABLE: { actionSent: 'false', retry: 'retry' },
  BROWSER_NAVIGATION_FAILED: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_CHALLENGE_UNRESOLVED: { actionSent: 'true', retry: 'reobserve' },
  BROWSER_PROTOCOL_ERROR: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_NETWORK_BODY_UNAVAILABLE: { actionSent: 'false', retry: 'never' },
  BROWSER_CDP_COMMAND_TIMEOUT: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_INVALID_PARAMS: { actionSent: 'false', retry: 'never' },
  BROWSER_CONNECTION_LOST: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_DISPOSE_FAILED: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_DEBUGGER_DETACHED: { actionSent: 'false', retry: 'retry' },
  BROWSER_STATE_CONTENDED: { actionSent: 'false', retry: 'never' },
  BROWSER_EXECUTE_RESULT_TOO_LARGE: { actionSent: 'true', retry: 'reobserve' },
  BROWSER_EXECUTE_RESULT_UNSERIALIZABLE: { actionSent: 'true', retry: 'reobserve' },
  BROWSER_EXECUTE_RESULT_EXPIRED: { actionSent: 'false', retry: 'never' },
  BROWSER_EXECUTE_OUTPUT_LIMIT: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_SCRIPT_ERROR: { actionSent: 'true', retry: 'reobserve' },
  BROWSER_EXECUTE_TARGET_UNSUPPORTED: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_EXECUTE_TIMEOUT: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_EXECUTE_NOT_ALLOWED: { actionSent: 'false', retry: 'never' },
  BROWSER_HUMAN_HOLDING: { actionSent: 'false', retry: 'never' },
  BROWSER_PICK_ACTIVE: { actionSent: 'false', retry: 'never' },
  BROWSER_WINDOW_HUMAN_FOREGROUND: { actionSent: 'false', retry: 'never' },
  BROWSER_CALLER_REQUIRED: { actionSent: 'false', retry: 'never' },
  BROWSER_TAB_NOT_HELD: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_TAB_OCCUPIED: { actionSent: 'false', retry: 'never' },
  BROWSER_TAB_BUSY: { actionSent: 'false', retry: 'retry' },
  BROWSER_TAB_SLEEPING: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_TOO_MANY_TABS: { actionSent: 'false', retry: 'never' },
  BROWSER_HANDOFF_INVALID: { actionSent: 'false', retry: 'never' },
  BROWSER_TARGET_OCCLUDED: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_TARGET_DISABLED: { actionSent: 'false', retry: 'never' },
  BROWSER_OPTION_NOT_FOUND: { actionSent: 'false', retry: 'reobserve' },
  BROWSER_FILL_REJECTED: { actionSent: 'false', retry: 'never' },
  BROWSER_WINDOW_NOT_VISIBLE: { actionSent: 'false', retry: 'retry' },
  BROWSER_TAB_NOT_VISIBLE: { actionSent: 'false', retry: 'retry' },
  BROWSER_READ_ONLY_ANCHOR: { actionSent: 'false', retry: 'never' },
  BROWSER_WINDOW_INPUT_TIMEOUT: { actionSent: 'false', retry: 'retry' },
  BROWSER_WINDOW_INPUT_REVOKED: { actionSent: 'unknown', retry: 'reobserve' },
  BROWSER_JAVASCRIPT_DIALOG: { actionSent: 'unknown', retry: 'never' },
  BROWSER_RECORDS_UNAVAILABLE: { actionSent: 'false', retry: 'never' },
}

export function receiptFor(
  code: string,
  override?: { actionSent?: ActionSentFact | undefined; retry?: RetryAdvice | undefined },
): ActionReceiptFact {
  const base = TABLE[code as BrowserErrorCode] ?? { actionSent: 'unknown' as const, retry: 'reobserve' as const }
  return {
    actionSent: override?.actionSent ?? base.actionSent,
    retry: override?.retry ?? base.retry,
  }
}

export function preparationSentence(code: string): string {
  return code === 'BROWSER_TARGET_OCCLUDED' ? ' preparation=scrolled_not_clicked.' : ''
}

export function actionReceiptSentence(fact: ActionReceiptFact): string {
  return ` action_sent=${fact.actionSent} retry=${fact.retry}.`
}

const RECEIPT_TAIL = / action_sent=(true|false|unknown) retry=(never|reobserve|retry)\.$/

export function receiptFromHeader(header: string): ActionReceiptFact | undefined {
  const matched = / action_sent=(true|false|unknown) retry=(never|reobserve|retry)(?: |$)/.exec(header)
  if (matched?.[1] === undefined || matched[2] === undefined) return undefined
  return { actionSent: matched[1] as ActionSentFact, retry: matched[2] as RetryAdvice }
}

export function receiptFromFolded(body: string, recoverySuffix: string | undefined): ActionReceiptFact | undefined {
  const occurrences = body.match(/ action_sent=(?:true|false|unknown) retry=(?:never|reobserve|retry)\./g)
  if (occurrences?.length !== 1) return undefined
  const stripped = recoverySuffix !== undefined && body.endsWith(recoverySuffix)
    ? body.slice(0, -recoverySuffix.length)
    : recoverySuffix === undefined ? body : undefined
  if (stripped === undefined) return undefined
  const matched = RECEIPT_TAIL.exec(stripped)
  if (matched?.[1] === undefined || matched[2] === undefined) return undefined
  return { actionSent: matched[1] as ActionSentFact, retry: matched[2] as RetryAdvice }
}
