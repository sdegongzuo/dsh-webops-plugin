import { BrowserError } from '../browser/types.ts'

export const BROWSER_EXECUTE_ALLOWED: readonly string[] = Object.freeze([
  'Runtime.evaluate',
  'Runtime.getProperties',
  'DOM.getDocument',
  'DOM.querySelector',
  'Page.navigate',
  'Page.reload',
  'Page.captureScreenshot',
  'Accessibility.getFullAXTree',
  'Network.enable',
  'Network.getResponseBody',
  'Log.enable',
])

const DENIED_PREFIXES: readonly { readonly prefix: string; readonly reason: string }[] = [
  { prefix: 'Target.', reason: 'Target.attachToTarget can obtain a session for a different tab, escaping this session boundary' },
  { prefix: 'Browser.', reason: 'Browser.close would close the whole browser' },
  { prefix: 'Emulation.', reason: 'Emulation.* writes target-level state shared across clients [V6][V9]' },
  { prefix: 'Fetch.', reason: 'Fetch.enable intercepts and can rewrite requests across clients' },
  { prefix: 'Overlay.', reason: 'Overlay.* is a visible side effect for the human eye: it pollutes screenshots and the human DevTools highlight, and highlightRect tints the whole viewport [V32]' },
  { prefix: 'Input.', reason: 'Input.* bypasses the P1 read/mutate capability grading; to simulate keys, typing, scrolling, hover, clicks, or drags, use webpage_mouse or webpage_input instead' },
]

const DENIED_METHODS: ReadonlyMap<string, string> = new Map([
  [
    'Network.emulateNetworkConditions',
    'Network.emulateNetworkConditions is shared across clients and last-write-wins [V25], so it would pollute the human session',
  ],
  [
    'Network.setExtraHTTPHeaders',
    'Network.setExtraHTTPHeaders is shared across clients and last-write-wins [V26], so it would pollute the human session',
  ],
  [
    'Network.setCacheDisabled',
    'the scope of Network.setCacheDisabled is undecidable in this environment [V27], so it is rejected under the worst-case assumption',
  ],
  [
    'Page.addScriptToEvaluateOnNewDocument',
    'the Page.addScriptToEvaluateOnNewDocument registry is target-level shared: a script registered here is injected into navigations triggered by ANY client [V35]',
  ],
  [
    'Page.removeScriptToEvaluateOnNewDocument',
    'Page.removeScriptToEvaluateOnNewDocument manipulates a target-level shared registry [V35]',
  ],
])

export function assertExecuteAllowed(method: string): void {
  for (const { prefix, reason } of DENIED_PREFIXES) {
    if (method.startsWith(prefix)) {
      throw notAllowed(method, reason)
    }
  }
  const denied = DENIED_METHODS.get(method)
  if (denied !== undefined) {
    throw notAllowed(method, denied)
  }
  if (!BROWSER_EXECUTE_ALLOWED.includes(method)) {
    throw notAllowed(
      method,
      'it is not on the webpage_execute allow-list, and every command is denied by default — a new command '
      + 'must be reviewed and added to the allow-list explicitly, never admitted by omission',
    )
  }
}

function notAllowed(method: string, reason: string): BrowserError {
  return new BrowserError(
    `webpage_execute refused the CDP command "${method}": ${reason}. `
    + 'Only the read-only / session-private commands on its allow-list may run through this escape hatch.',
    'BROWSER_EXECUTE_NOT_ALLOWED',
  )
}

interface RemoteObject {
  readonly type?: unknown
  readonly subtype?: unknown
  readonly value?: unknown
  readonly description?: unknown
}

function isEmptyObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0
}

interface ExceptionDetails {
  readonly text?: unknown
  readonly exception?: { readonly description?: unknown; readonly value?: unknown; readonly preview?: unknown }
}

export function extractEvaluateException(result: unknown): string | undefined {
  const details = (result as { exceptionDetails?: ExceptionDetails } | null | undefined)?.exceptionDetails
  if (details === undefined || details === null) return undefined
  const description = details.exception?.description
  if (typeof description === 'string' && description.length > 0) return description
  const value = details.exception?.value
  if (typeof value === 'string' && value.length > 0) return value
  const text = details.text
  return typeof text === 'string' && text.length > 0 ? text : 'the evaluated expression threw an unknown error'
}

export function extractEvaluateValue(result: unknown): unknown {
  const remote = (result as { result?: RemoteObject } | null | undefined)?.result
  if (remote === undefined || typeof remote !== 'object' || remote === null) {
    throw unserializable('CDP returned no value object for this expression')
  }
  const type = typeof remote.type === 'string' ? remote.type : 'undefined'
  const subtype = typeof remote.subtype === 'string' ? remote.subtype : undefined
  const value = remote.value
  if (type === 'function') {
    throw unserializable('the expression returned a function, which CDP hands back as an empty object')
  }
  if (type === 'object') {
    if (subtype === 'promise') {
      throw unserializable(
        'the expression returned a Promise and it was not awaited, so there is no value to return '
        + '(the expression itself has already run and may have had side effects)',
      )
    }
    if (subtype === 'node') {
      throw unserializable(
        'the expression returned a DOM node, which CDP serializes to an empty object; return a JSON string '
        + 'of the fields you need instead (for example JSON.stringify({ text: el.textContent, href: el.href }))',
      )
    }
    if (value === undefined || isEmptyObject(value)) {
      throw emptyObjectValue()
    }
  } else if (type !== 'undefined' && (value === undefined || isEmptyObject(value))) {
    throw unserializable(`the expression returned a ${type} value that cannot cross the CDP boundary`)
  }
  return value
}

export function translateEvaluateError(error: unknown): unknown {
  if (!(error instanceof BrowserError) || error.code !== 'BROWSER_PROTOCOL_ERROR') return error
  const { message } = error
  if (
    message.includes('Object reference chain is too long')
    || message.includes("Object couldn't be returned by value")
  ) {
    return unserializable(message)
  }
  if (message.includes('CBOR: stack limit exceeded')) {
    return unserializable(
      `${message} (the object graph is too deep for CDP to serialize; return the few fields you need as a `
      + 'JSON string of primitives, or walk the object in slices, instead of the whole deep object)',
    )
  }
  return error
}

function unserializable(detail: string): BrowserError {
  return new BrowserError(
    `the expression's value could not be serialized by CDP: ${detail}. `
    + 'The expression itself has already run in the page, so any side effect it had is NOT rolled back. '
    + 'Return a primitive value or a JSON string (for example JSON.stringify(...)) instead of a DOM node, '
    + 'a cyclic object, a function, a Symbol, or an unawaited Promise.',
    'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE',
  )
}

function emptyObjectValue(): BrowserError {
  return new BrowserError(
    'the expression returned an object that serialized to an empty value ({}), which is what CDP does with '
    + 'DOM nodes and some host objects — so this is most likely not the value you meant. '
    + 'Return a JSON string of the fields you need instead (for example JSON.stringify({ text: el.textContent })); '
    + 'if you really want an empty object, return JSON.stringify({}). '
    + 'The expression itself has already run in the page, so any side effect it had is NOT rolled back.',
    'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE',
  )
}
