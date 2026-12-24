import { FOLD_MARKER_PREFIX } from '../browser-cdp/snapshot.ts'
import type { BrowserTextRead } from '../browser/types.ts'


export type SnapshotCache = Map<string, SnapshotCacheEntry>

interface SnapshotCacheEntry {
  session_id: string
  epoch?: number
  observationId: number
  region?: string
  contentView?: boolean
  url?: string
  title?: string
  view?: 'outline' | 'content'
  scope?: string
  scopeReason?: string
  headings?: readonly string[]
  section?: string
  sectionMatched?: boolean
  totalChars?: number
  outline: string
  refs: { ref: string; role: string; name: string }[]
  fullTexts?: readonly BrowserTextRead[]
  textBlocks?: readonly BrowserTextRead[]
  truncated: boolean
  fullSnapshot?: SnapshotCacheEntry
}

const SNAPSHOT_CACHE_CAPACITY = 32
export const SNAPSHOT_TEXT_CACHE_CHARS = 1_000_000

const observationSequences = new WeakMap<SnapshotCache, number>()

const DEFAULT_FIND_LIMIT = 20

export const MAX_FIND_LIMIT = 100
export const DEFAULT_SNAPSHOT_READ_CHARS = 8000
export const MAX_SNAPSHOT_READ_CHARS = 8000

const FIND_LINE_MAX_CHARS = 200

const FIND_CONTEXT_MAX_CHARS = 80

export interface FindMatch {
  ref: string
  role: string
  name: string
  line: string
  excerpt?: string
  line_index?: number
  text_offset?: number
  text_length?: number
  text_complete?: boolean
  next_text_offset?: number
  source_truncated?: boolean
  anchor?: boolean
  context?: string
  text?: string
  block?: string
}

export function rememberSnapshot(
  cache: SnapshotCache,
  snapshot: Pick<SnapshotCacheEntry, 'session_id' | 'refs' | 'truncated' | 'epoch'>
    & Partial<Pick<SnapshotCacheEntry, 'url' | 'title' | 'view' | 'scope' | 'scopeReason' | 'headings' | 'section' | 'sectionMatched' | 'totalChars'>>,
  searchOutline: string,
  region?: string,
  fullTexts?: readonly BrowserTextRead[],
  textBlocks?: readonly BrowserTextRead[],
): SnapshotCacheEntry {
  const observationId = (observationSequences.get(cache) ?? 0) + 1
  observationSequences.set(cache, observationId)
  let remainingText = SNAPSHOT_TEXT_CACHE_CHARS
  const blockCache = new Map<string, string>()
  const boundedReads = (reads: readonly BrowserTextRead[] | undefined): BrowserTextRead[] | undefined => reads?.map(read => {
    let text = read.blockId === undefined ? undefined : blockCache.get(read.blockId)
    if (text === undefined) {
      let end = Math.min(read.text.length, remainingText)
      if (end > 0 && end < read.text.length && /[\uD800-\uDBFF]/u.test(read.text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(read.text[end]!)) end -= 1
      text = read.text.slice(0, end)
      remainingText -= text.length
      if (read.blockId !== undefined) blockCache.set(read.blockId, text)
    }
    return { ...read, text, ...text.length < read.text.length ? { sourceTruncated: true, sourceLength: read.sourceLength ?? read.text.length } : {} }
  })
  const boundedBlocks = boundedReads(textBlocks)
  const boundedFullTexts = boundedReads(fullTexts)
  const prev = cache.get(snapshot.session_id)
  const candidateFull = region !== undefined && prev !== undefined
    ? (prev.region === undefined ? prev : prev.fullSnapshot)
    : undefined
  const retainedFull = candidateFull !== undefined
    && (snapshot.epoch === undefined || candidateFull.epoch === undefined || candidateFull.epoch === snapshot.epoch)
    ? candidateFull
    : undefined
  if (!cache.has(snapshot.session_id) && cache.size >= SNAPSHOT_CACHE_CAPACITY) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  const entry: SnapshotCacheEntry = {
    session_id: snapshot.session_id,
    ...snapshot.epoch !== undefined ? { epoch: snapshot.epoch } : {},
    observationId,
    outline: searchOutline,
    refs: snapshot.refs,
    truncated: snapshot.truncated,
    ...snapshot.url !== undefined ? { url: snapshot.url } : {},
    ...snapshot.title !== undefined ? { title: snapshot.title } : {},
    ...snapshot.view !== undefined ? { view: snapshot.view } : {},
    ...snapshot.scope !== undefined ? { scope: snapshot.scope } : {},
    ...snapshot.scopeReason !== undefined ? { scopeReason: snapshot.scopeReason } : {},
    ...snapshot.headings !== undefined ? { headings: snapshot.headings } : {},
    ...snapshot.section !== undefined ? { section: snapshot.section } : {},
    ...snapshot.sectionMatched !== undefined ? { sectionMatched: snapshot.sectionMatched } : {},
    ...snapshot.totalChars !== undefined ? { totalChars: snapshot.totalChars } : {},
    ...region !== undefined ? { region } : {},
    ...boundedFullTexts !== undefined ? { fullTexts: boundedFullTexts } : {},
    ...boundedBlocks !== undefined && boundedBlocks.length > 0 ? { textBlocks: boundedBlocks } : {},
    ...retainedFull !== undefined ? { fullSnapshot: retainedFull } : {},
  }
  cache.set(snapshot.session_id, entry)
  return entry
}

export function normalizeFindLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_FIND_LIMIT
  return Math.min(Math.floor(limit), MAX_FIND_LIMIT)
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ')
}

const OUTLINE_LINE = /^( *)- (.*)$/u

function outlineDepth(line: string): number {
  const match = OUTLINE_LINE.exec(line)
  return match === null ? 0 : Math.floor((match[1] ?? '').length / 2)
}

const ITEM_SCOPE_ROLE = /^(?:listitem|row)\b/u

const FIND_CONTEXT_SEPARATOR = ' | '

function formatItemContext(parts: readonly string[]): string | undefined {
  if (parts.length === 0) return undefined
  return clipFindText(parts.join(FIND_CONTEXT_SEPARATOR), FIND_CONTEXT_MAX_CHARS)
}

function outlineContexts(lines: readonly string[]): (string | undefined)[] {
  interface Scope {
    parent?: number
    anchor: number
    isItem: boolean
    label?: string
    lines: { index: number; depth: number; text?: string; isHeading?: boolean }[]
  }
  const scopes: Scope[] = [{ anchor: -1, isItem: false, lines: [] }]
  const stack: { depth: number; scope: number }[] = []
  const scopeOf: number[] = []
  const contexts: (string | undefined)[] = Array.from({ length: lines.length })
  for (const [index, line] of lines.entries()) {
    const depth = outlineDepth(line)
    while (stack.length > 0 && (stack[stack.length - 1]?.depth ?? 0) >= depth) stack.pop()
    const parentScope = stack[stack.length - 1]?.scope ?? 0
    const body = OUTLINE_LINE.exec(line)?.[2] ?? ''
    const clean = body.replace(/\s*\[(?:ref|anchor)=e\d+\]$/u, '')
    const isHeading = /^heading\b/u.test(body)
    const text = /^(?:heading|text|cell|rowheader|columnheader|caption)\b/u.test(body)
      && /"[^"\n]+"/u.test(body) ? clean : undefined
    scopes[parentScope]!.lines.push({
      index,
      depth,
      ...text !== undefined ? { text } : {},
      ...isHeading ? { isHeading: true } : {},
    })
    scopeOf[index] = parentScope
    let scope = parentScope
    if (/^(?:listitem|row|group|region|article|form|dialog|alertdialog|navigation|main)\b/u.test(body)) {
      scope = scopes.length
      scopes.push({ parent: parentScope, anchor: index, isItem: ITEM_SCOPE_ROLE.test(body), lines: [],
        .../"[^"\n]+"/u.test(body) ? { label: clean } : {} })
    }
    stack.push({ depth, scope })
  }
  const nearestHeadingBefore = (scope: Scope, anchorIndex: number): string | undefined => {
    for (let i = scope.lines.length - 1; i >= 0; i -= 1) {
      const row = scope.lines[i]!
      if (row.index >= anchorIndex) continue
      if (row.isHeading === true && row.text !== undefined) return row.text
    }
    return undefined
  }
  for (const scope of scopes) {
    if (scope.isItem) {
      const seenParts: string[] = []
      const seenSet = new Set<string>()
      let accumulatedLen = 0
      for (const row of scope.lines) {
        contexts[row.index] = formatItemContext(seenParts)
        if (row.text !== undefined && !seenSet.has(row.text) && accumulatedLen < FIND_CONTEXT_MAX_CHARS) {
          seenSet.add(row.text)
          accumulatedLen += (seenParts.length > 0 ? FIND_CONTEXT_SEPARATOR.length : 0) + row.text.length
          seenParts.push(row.text)
        }
      }
    } else {
      let previous: string | undefined
      for (const row of scope.lines) {
        contexts[row.index] = previous
        if (row.text !== undefined) previous = row.text
      }
    }
    const nextStack: { depth: number; text: string }[] = []
    for (let index = scope.lines.length - 1; index >= 0; index -= 1) {
      const row = scope.lines[index]!
      while (nextStack.length > 0 && nextStack[nextStack.length - 1]!.depth > row.depth) {
        nextStack.pop()
      }
      if (scope !== scopes[0] && row.text === undefined && nextStack.length > 0) {
        contexts[row.index] ??= nextStack[nextStack.length - 1]!.text
      }
      if (row.text !== undefined) nextStack.push({ depth: row.depth, text: row.text })
    }
  }
  for (const [index, scopeId] of scopeOf.entries()) {
    if (contexts[index] !== undefined) continue
    let current = scopeId
    while (current !== 0) {
      const scope = scopes[current]!
      if (scope.label !== undefined) {
        contexts[index] = scope.label
        break
      }
      if (scope.isItem) {
        break
      }
      const parentId = scope.parent ?? 0
      const parentScope = scopes[parentId]!
      const inherited = parentScope.isItem
        ? contexts[scope.anchor]
        : (parentScope.label ?? nearestHeadingBefore(parentScope, scope.anchor) ?? (parentId !== 0 ? contexts[scope.anchor] : undefined))
      if (inherited !== undefined) {
        contexts[index] = inherited
        break
      }
      current = parentId
    }
  }
  return contexts
}

function clipFindText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

export function searchOutline(
  snapshot: SnapshotCacheEntry,
  matcher: (line: string) => boolean,
  limit: number,
  withFullText = false,
  excerptOf?: (text: string) => string,
  onlyLine?: number,
): FindMatch[] {
  const byRef = new Map(snapshot.refs.map(item => [item.ref, item]))
  const lines = snapshot.outline.length === 0 ? [] : snapshot.outline.split('\n')
  const contexts = outlineContexts(lines)
  const fullTextByLine = new Map((snapshot.fullTexts ?? []).map(entry => [entry.line, entry.text]))
  const blockByLine = new Map((snapshot.textBlocks ?? []).map(entry => [entry.line, entry.text]))
  const blockIds = new Map((snapshot.textBlocks ?? []).map(entry => [entry.line, entry.blockId]))
  const emittedBlocks = new Set<string>()
  const fullReads = new Map((snapshot.fullTexts ?? []).map(entry => [entry.line, entry]))
  const blockReads = new Map((snapshot.textBlocks ?? []).map(entry => [entry.line, entry]))
  const matches: FindMatch[] = []
  for (const [index, line] of lines.entries()) {
    if (onlyLine !== undefined && index !== onlyLine) continue
    const body = OUTLINE_LINE.exec(line)?.[2]
    if (body?.startsWith(FOLD_MARKER_PREFIX) === true) continue
    const full = fullTextByLine.get(index)
    const block = blockByLine.get(index)
    const outlineMatched = matcher(line)
    const matchedBody = full !== undefined && matcher(full) ? full : block !== undefined && matcher(block) ? block : undefined
    if (!outlineMatched && matchedBody === undefined) continue
    const marked = /\[(ref|anchor)=(e\d+)\]/u.exec(line)
    const refId = marked?.[2]
    const isAnchor = marked?.[1] === 'anchor'
    const known = refId === undefined ? undefined : byRef.get(refId)
    const blockId = blockIds.get(index)
    if (withFullText && blockId !== undefined && refId === undefined) {
      if (emittedBlocks.has(blockId)) continue
      emittedBlocks.add(blockId)
    }
    const context = contexts[index]
    matches.push({
      ref: known?.ref ?? refId ?? '',
      role: known?.role ?? '',
      name: known?.name ?? '',
      ...(isAnchor ? { anchor: true } : {}),
      line: clipFindText(line, FIND_LINE_MAX_CHARS),
      ...!withFullText && !outlineMatched && matchedBody !== undefined
        ? { excerpt: clipFindText(excerptOf?.(matchedBody) ?? matchedBody, FIND_LINE_MAX_CHARS) } : {},
      ...context !== undefined ? { context: clipFindText(context, FIND_CONTEXT_MAX_CHARS) } : {},
      ...withFullText && full !== undefined ? { text: full } : {},
      ...withFullText && block !== undefined ? { block } : {},
      ...withFullText && (block !== undefined || full !== undefined)
        ? { line_index: index, source_truncated: (block !== undefined ? blockReads.get(index) : fullReads.get(index))?.sourceTruncated === true } : {},
    })
    if (matches.length >= limit) break
  }
  return matches
}
