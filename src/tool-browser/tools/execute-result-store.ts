import { randomUUID } from 'node:crypto'
import { BrowserError } from '../../browser/index.ts'
import {
  EXECUTE_RESULT_MAX_CHARS,
  EXECUTE_RESULT_PAGE_MAX_CHARS,
} from '../../browser/execute-limits.ts'

export interface ExecuteResultPage {
  result_id: string
  offset: number
  total_chars: number
  chunk: string
  next_offset?: number
}

export interface ExecuteResultScope {
  readonly sessionId: string
  readonly ownerId: string
  readonly leaseGeneration: string
}

interface Entry<T> {
  readonly scope: ExecuteResultScope
  readonly text: string
  readonly metadata: T
  readonly expires: number
  readonly chars: number
  readonly indexKey?: string
}

function sameScope(a: ExecuteResultScope, b: ExecuteResultScope): boolean {
  return a.sessionId === b.sessionId && a.ownerId === b.ownerId && a.leaseGeneration === b.leaseGeneration
}

export const EXECUTE_RESULT_TTL_MS = 5 * 60_000
export const EXECUTE_RESULT_MAX_ENTRIES = 16
export const EXECUTE_RESULT_MAX_STORED_CHARS = 2_000_000

export class ExecuteResultStore<T> {
  private readonly entries = new Map<string, Entry<T>>()
  private totalChars = 0

  constructor(private readonly now: () => number = () => performance.now()) {}

  put(scope: ExecuteResultScope, text: string, metadata: T, key?: string): ExecuteResultPage {
    this.purge()
    const chars = text.length + JSON.stringify(metadata).length + (key?.length ?? 0)
    if (text.length > EXECUTE_RESULT_MAX_CHARS || chars > EXECUTE_RESULT_MAX_STORED_CHARS) {
      throw new BrowserError(
        'execute_state=result_unavailable. The JSON result exceeds the absolute limit; return fewer fields. The function body ran and side effects are not rolled back.',
        'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE',
      )
    }
    if (key !== undefined) {
      const hit = this.find(scope, key)
      if (hit && hit.text === text) return this.read(scope, hit.result_id, 0, EXECUTE_RESULT_PAGE_MAX_CHARS)
    }
    while (this.entries.size >= EXECUTE_RESULT_MAX_ENTRIES
      || this.totalChars + chars > EXECUTE_RESULT_MAX_STORED_CHARS) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    const resultId = randomUUID()
    const entry: Entry<T> = {
      scope,
      text,
      metadata,
      expires: this.now() + EXECUTE_RESULT_TTL_MS,
      chars,
      ...(key !== undefined ? { indexKey: key } : {}),
    }
    this.entries.set(resultId, entry)
    this.totalChars += chars
    return this.page(resultId, entry, 0, EXECUTE_RESULT_PAGE_MAX_CHARS)
  }

  find(scope: ExecuteResultScope, key: string) {
    this.purge()
    let hit
    for (const [result_id, entry] of this.entries) {
      if (entry.indexKey === key && sameScope(entry.scope, scope)) {
        hit = { result_id, text: entry.text, metadata: entry.metadata }
      }
    }
    return hit
  }

  read(scope: ExecuteResultScope, resultId: string, offset: number, limit: number): T & ExecuteResultPage {
    const entry = this.lookup(scope, resultId)
    return this.slicePage(resultId, entry, offset, limit)
  }

  /** Record LOD2 跨 Agent 续读入口：仅按 result_id 读取未过期的缓存分页，不执行页面代码。 */
  readUnscoped(resultId: string, offset: number, limit: number): T & ExecuteResultPage {
    this.purge()
    const entry = this.entries.get(resultId)
    if (entry === undefined) {
      throw new BrowserError(
        'execute_state=not_started. This result_id is unavailable (expired or evicted). No page code was dispatched.',
        'BROWSER_EXECUTE_RESULT_EXPIRED',
      )
    }
    return this.slicePage(resultId, entry, offset, limit)
  }

  lookup(scope: ExecuteResultScope, resultId: string): Readonly<Entry<T>> {
    this.purge()
    const entry = this.entries.get(resultId)
    if (entry === undefined || !sameScope(entry.scope, scope)) {
      throw new BrowserError(
        'execute_state=not_started. This result_id is unavailable in the current session and lease (expired, evicted or inaccessible). No page code was dispatched. Inspect the page before deciding whether to execute again.',
        'BROWSER_EXECUTE_RESULT_EXPIRED',
      )
    }
    return entry
  }

  private slicePage(resultId: string, entry: Entry<T>, offset: number, limit: number): T & ExecuteResultPage {
    if (offset < 0 || offset > entry.text.length || splitsSurrogatePair(entry.text, offset)) {
      throw new BrowserError(
        'execute_state=not_started. The result offset is out of range; use next_offset from the previous receipt. No page code was dispatched.',
        'BROWSER_INVALID_PARAMS',
        { actionSent: 'false', dispatchState: 'not_dispatched' },
      )
    }
    return { ...entry.metadata, ...this.page(resultId, entry, offset, limit) }
  }

  deleteSession(sessionId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.scope.sessionId === sessionId) this.delete(id)
    }
  }

  private page(resultId: string, entry: Entry<T>, offset: number, limit: number): ExecuteResultPage {
    let end = Math.min(entry.text.length, offset + limit)
    if (splitsSurrogatePair(entry.text, end)) end += end - offset === 1 ? 1 : -1
    return {
      result_id: resultId,
      offset,
      total_chars: entry.text.length,
      chunk: entry.text.slice(offset, end),
      ...(end < entry.text.length ? { next_offset: end } : {}),
    }
  }

  private purge(): void {
    const now = this.now()
    for (const [id, entry] of this.entries) {
      if (entry.expires <= now) this.delete(id)
    }
  }

  private delete(id: string): void {
    const entry = this.entries.get(id)
    if (entry === undefined) return
    this.totalChars -= entry.chars
    this.entries.delete(id)
  }
}

function splitsSurrogatePair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1)
  const after = text.charCodeAt(at)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}
