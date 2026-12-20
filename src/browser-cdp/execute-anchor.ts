import { BrowserError } from '../browser/types.ts'
import type { CallFunctionResult, SessionState } from './provider-session.ts'
import type { RefTarget } from './refs.ts'

export interface RefAnchor {
  tag: string
  role: string
  textHash: number
  idOrName: string
  /** 最近行容器前 80 字符的 FNV-1a 短哈希；原地换行号但按钮自身不变时靠它识别 stale。 */
  rowContextHash?: string
}

/** 最近行容器（tr / role=row / li / role=listitem / data-row-key）的文本哈希。 */
export const READ_ROW_CONTEXT_HASH = `function(){
  if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document) return '';
  const row = this.closest('tr, [role="row"], li, [role="listitem"], [data-row-key]');
  if (!row) return '';
  const text = (row.innerText || row.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, '0');
}`

export const READ_ANCHOR = `function(){
  if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document
    || !this.getClientRects().length || getComputedStyle(this).visibility !== 'visible') return null;
  const text = (this.getAttribute('aria-label') || this.innerText || this.textContent || '')
    .trim().replace(/\\s+/g, ' ').slice(0,64);
  let textHash = 2166136261;
  for (let i=0; i<text.length; i++) textHash = Math.imul(textHash ^ text.charCodeAt(i), 16777619);
  let rowContextHash;
  const row = this.closest('tr, [role="row"], li, [role="listitem"], [data-row-key]');
  if (row) {
    const rowText = (row.innerText || row.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    let rowHash = 2166136261;
    for (let i = 0; i < rowText.length; i++) rowHash = Math.imul(rowHash ^ rowText.charCodeAt(i), 16777619);
    rowContextHash = (rowHash >>> 0).toString(16).padStart(8, '0');
  }
  return {tag:this.localName, role:this.getAttribute('role') || '', textHash,
    idOrName:(this.id || this.getAttribute('name') || this.getAttribute('data-testid') || ''),
    ...(rowContextHash !== undefined ? {rowContextHash} : {})};
}`

export function staleMint(): BrowserError {
  return new BrowserError('Dynamic ref expired or changed. Locate again with toRef(el, {mint:true}).',
    'BROWSER_EXECUTE_REF_STALE', { dispatchState: 'not_dispatched' })
}

export function parseAnchor(raw: unknown): RefAnchor {
  const a = raw as RefAnchor | null
  if (!a || typeof a.tag !== 'string' || !a.tag || typeof a.role !== 'string'
    || !Number.isSafeInteger(a.textHash) || typeof a.idOrName !== 'string'
    || (a.rowContextHash !== undefined && (typeof a.rowContextHash !== 'string' || a.rowContextHash.length > 32))
    || a.tag.length + a.role.length + a.idOrName.length + (a.rowContextHash?.length ?? 0) > 2048) throw staleMint()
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
    before.rowContextHash !== after.rowContextHash ||
    (before.idOrName ? before.idOrName !== after.idOrName
      : before.role !== after.role || before.textHash !== after.textHash)) throw staleMint()
}
