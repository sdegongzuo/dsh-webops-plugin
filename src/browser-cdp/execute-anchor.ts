import { BrowserError } from '../browser/types.ts'
import type { CallFunctionResult, SessionState } from './provider-session.ts'
import type { RefTarget } from './refs.ts'

export interface RefAnchor {
  tag: string
  role: string
  textHash: number
  idOrName: string
}

export const READ_ANCHOR = `function(){
  if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document
    || !this.getClientRects().length || getComputedStyle(this).visibility !== 'visible') return null;
  const text = (this.getAttribute('aria-label') || this.innerText || this.textContent || '')
    .trim().replace(/\\s+/g, ' ').slice(0,64);
  let textHash = 2166136261;
  for (let i=0; i<text.length; i++) textHash = Math.imul(textHash ^ text.charCodeAt(i), 16777619);
  return {tag:this.localName, role:this.getAttribute('role') || '', textHash,
    idOrName:(this.id || this.getAttribute('name') || this.getAttribute('data-testid') || '')};
}`

export function staleMint(): BrowserError {
  return new BrowserError('Dynamic ref expired or changed. Locate again with toRef(el, {mint:true}).',
    'BROWSER_EXECUTE_REF_STALE', { dispatchState: 'not_dispatched' })
}

export function parseAnchor(raw: unknown): RefAnchor {
  const a = raw as RefAnchor | null
  if (!a || typeof a.tag !== 'string' || !a.tag || typeof a.role !== 'string'
    || !Number.isSafeInteger(a.textHash) || typeof a.idOrName !== 'string'
    || a.tag.length + a.role.length + a.idOrName.length > 2048) throw staleMint()
  return a
}

export async function verifyAnchor(session: SessionState, target: RefTarget, objectId: string, signal?: AbortSignal) {
  const before = target.executeAnchor
  if (!before) return
  const response = await session.connection.send<CallFunctionResult>('Runtime.callFunctionOn',
    { objectId, functionDeclaration: READ_ANCHOR, returnByValue: true },
    { signal, ...(target.cdpSessionId ? { sessionId: target.cdpSessionId } : {}) })
  const after = parseAnchor(response.result?.value)
  if (session.refs.resolve(target.ref) !== target || before.tag !== after.tag ||
    (before.idOrName ? before.idOrName !== after.idOrName
      : before.role !== after.role || before.textHash !== after.textHash)) throw staleMint()
}
