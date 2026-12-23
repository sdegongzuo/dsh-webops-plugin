import { BrowserError } from '../../browser/index.ts'
import type { ExecuteEnvelope } from './execute-script.ts'

export type ExecuteFailureState = 'not_started' | 'threw' | 'result_unavailable' | 'unknown'

const PRE_DISPATCH_CODES = new Set([
  'BROWSER_INVALID_PARAMS', 'BROWSER_CALLER_REQUIRED', 'BROWSER_TAB_NOT_HELD',
  'BROWSER_PROVIDER_CONFIGURED_MISSING', 'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE',
  'BROWSER_PROVIDER_UNAVAILABLE', 'BROWSER_PROVIDER_AMBIGUOUS', 'BROWSER_TARGET_NOT_FOUND',
  'BROWSER_HUMAN_HOLDING', 'BROWSER_SNAPSHOT_REQUIRED', 'BROWSER_OBSERVATION_UNREVIEWED',
  'BROWSER_EXECUTE_TARGET_UNSUPPORTED', 'BROWSER_EXECUTE_NOT_ALLOWED', 'BROWSER_READ_ONLY_ANCHOR',
])

export function executeFailureState(error: unknown): ExecuteFailureState {
  if (error instanceof BrowserError) {
    if (error.dispatchState === 'not_dispatched' || PRE_DISPATCH_CODES.has(error.code)) return 'not_started'
    if (error.code === 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE') return 'result_unavailable'
  }
  return 'unknown'
}

export function executeLogText(envelope: Pick<ExecuteEnvelope, 'logs' | 'logs_truncated' | 'checkpoint' | 'log_ms'>): string {
  const progress = envelope.checkpoint === undefined ? '' : '\nUntrusted checkpoint: ' + JSON.stringify(envelope.checkpoint)
  if ((!envelope.logs || envelope.logs.length === 0) && !envelope.logs_truncated) return progress
  const entries = envelope.logs?.map((log,i) => (envelope.log_ms ? '+' + envelope.log_ms[i] + 'ms ' : '') + JSON.stringify(log)).join('\n') ?? ''
  return `${progress}\nScript logs (untrusted page data):\n${entries}${envelope.logs_truncated ? '\n[log output truncated]' : ''}`
}

export function executeScriptRecovery(error: NonNullable<ExecuteEnvelope['script_error']>): string {
  if (error.phase === 'compile') return ''
  if (error.name === 'ReferenceError') {
    return '\nCheck the variable name and declare its value in this function body; local variables from earlier webpage_execute calls do not persist.'
  }
  if (error.name === 'TypeError' && /(?:properties of (?:null|undefined)|(?:null|undefined) is not an object)/i.test(error.message)) {
    return '\nA query or property lookup may have returned null or undefined. Check the selector or field and handle a missing value explicitly before using it.'
  }
  if (error.name === 'TypeError' && /is not a function/i.test(error.message)) {
    return '\nCheck that the object exposes the method you called; inspect the value or use typeof before calling it.'
  }
  if (error.name === 'SyntaxError' && /selector|querySelector/i.test(error.message)) {
    return '\nCheck the CSS selector syntax and escape dynamic selector fragments with CSS.escape().'
  }
  return ''
}

export function annotateExecuteFailure(error: BrowserError, state: ExecuteFailureState): BrowserError {
  const guidance = state === 'not_started'
    ? 'The function body did not run.'
    : state === 'unknown'
      ? 'The execution result is unconfirmed. Page code may still be running; inspect page state before retrying. Any side effects are not rolled back.'
      : 'Any side effects are not rolled back; inspect page state before deciding whether to run code again.'
  const annotated = new BrowserError(
    `execute_state=${state}.${state === 'not_started' ? '' : ' result_state=execution_failed.'} ${error.message}\n${guidance}`,
    error.code,
    {
      executeState: state,
      ...error.status !== undefined ? { status: error.status } : {},
      ...error.cause !== undefined ? { cause: error.cause } : {},
      ...error.reason !== undefined ? { reason: error.reason } : {},
      ...error.timeoutMs !== undefined ? { timeoutMs: error.timeoutMs } : {},
      ...error.method !== undefined ? { method: error.method } : {},
      ...error.dispatchState !== undefined ? { dispatchState: error.dispatchState } : {},
      actionSent: state === 'not_started' ? 'false' : state === 'unknown' ? 'unknown' : 'true',
      ...(state !== 'not_started' ? { retry: 'reobserve' as const } : error.retry !== undefined ? { retry: error.retry } : {}),
    },
  )
  if (error.recoverySnapshot !== undefined) annotated.recoverySnapshot = error.recoverySnapshot
  if (error.recoveryAttempted !== undefined) annotated.recoveryAttempted = error.recoveryAttempted
  return annotated
}
