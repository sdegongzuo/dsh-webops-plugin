import type { RefPublishRow, RefTarget } from './refs.ts'

interface AxValue {
  readonly type?: string
  readonly value?: unknown
}

interface AxProperty {
  readonly name?: string
  readonly value?: AxValue
}

export interface AxNode {
  readonly nodeId: string
  readonly parentId?: string
  readonly childIds?: readonly string[]
  readonly ignored?: boolean
  readonly role?: AxValue
  readonly name?: AxValue
  readonly value?: AxValue
  readonly description?: AxValue
  readonly properties?: readonly AxProperty[]
  readonly backendDOMNodeId?: number
}

export interface SnapshotLimits {
  readonly maxLines: number
  readonly maxDepth: number
  readonly maxTextLength: number
  readonly maxOutlineChars: number
  readonly foldRepeatThreshold?: number
}

export const DEFAULT_FOLD_REPEAT_THRESHOLD = 4

export const DEFAULT_TABLE_ROW_FOLD_THRESHOLD = 13

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = {
  maxLines: 800,
  maxDepth: 40,
  maxTextLength: 120,
  maxOutlineChars: 40_000,
  foldRepeatThreshold: DEFAULT_FOLD_REPEAT_THRESHOLD,
}

export const MAX_SNAPSHOT_LINES = 5_000

export const DEFAULT_TAIL_LINES = 200
export const MAX_TAIL_LINES = 800

const OUTLINE_CHARS_PER_LINE = 60

// 行数预算必须与字符预算同步调整，否则调大 maxLines 仍会被 maxOutlineChars 截断。
export function resolveSnapshotLimits(base: SnapshotLimits, maxLines?: number | undefined): SnapshotLimits {
  if (maxLines === undefined || !Number.isFinite(maxLines)) return base
  const clamped = Math.max(1, Math.min(Math.floor(maxLines), MAX_SNAPSHOT_LINES))
  return {
    ...base,
    maxLines: clamped,
    maxOutlineChars: Math.max(base.maxOutlineChars, clamped * OUTLINE_CHARS_PER_LINE),
  }
}

const TRANSPARENT_ROLES = new Set([
  'rootwebarea',
  'webarea',
  'none',
  'generic',
  'genericcontainer',
  'presentation',
  'ignored',
  'inlinetextbox',
  'linebreak',
  'inlinebox',
  'inlineblock',
  'listmarker',
  'caret',
])

const STRUCTURAL_ROLES = new Set([
  'alert',
  'article',
  'blockquote',
  'dialog',
  'figure',
  'form',
  'grid',
  'group',
  'iframe',
  'list',
  'listitem',
  'log',
  'main',
  'menu',
  'navigation',
  'radiogroup',
  'region',
  'row',
  'status',
  'table',
  'tablist',
  'toolbar',
])

const ACTIONABLE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'disclosure-triangle',
  'gridcell',
  'link',
  'listbox',
  'menu',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'scrollbar',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
])

const REPORTED_PROPERTIES = [
  'checked',
  'expanded',
  'selected',
  'disabled',
  'required',
  'readonly',
  'level',
  'pressed',
  'haspopup',
  'invalid',
  'multiselectable',
  'url',
]

const TEXT_WIDGET_ROLES = new Set(['textbox', 'searchbox'])
const NON_HOST_TEXT_ROLES = new Set(['statictext', 'inlinetextbox', 'linebreak', 'caret'])

export interface SnapshotBuildOptions {
  readonly hiddenEditableIds?: ReadonlySet<number>
  readonly implicitClickableIds?: ReadonlySet<number>
  readonly pageUrl?: string
  readonly datetimeByBackendId?: ReadonlyMap<number, string>
}

export function collectDatetimeByBackendId(captured: {
  readonly strings?: readonly string[]
  readonly documents?: readonly {
    readonly nodes?: {
      readonly backendNodeId?: readonly number[]
      readonly parentIndex?: readonly number[]
      readonly attributes?: readonly (readonly number[])[]
    }
  }[]
}): ReadonlyMap<number, string> {
  const result = new Map<number, string>()
  const strings = captured.strings
  if (strings === undefined || captured.documents === undefined) return result
  for (const doc of captured.documents) {
    const nodes = doc.nodes
    const attrs = nodes?.attributes
    const backendIds = nodes?.backendNodeId
    const parents = nodes?.parentIndex
    if (attrs === undefined || backendIds === undefined) continue
    const direct = new Map<number, string>()
    for (let i = 0; i < attrs.length; i += 1) {
      const pairs = attrs[i]
      if (pairs === undefined || pairs.length < 2) continue
      for (let j = 0; j + 1 < pairs.length; j += 2) {
        const name = strings[pairs[j]!]
        if (name === undefined || name.toLowerCase() !== 'datetime') continue
        const raw = strings[pairs[j + 1]!]
        const dt = raw?.trim()
        if (dt !== undefined && dt.length > 0 && dt.length <= 64 && !/[\r\n]/.test(dt)) {
          direct.set(i, dt)
        }
        break
      }
    }
    if (direct.size === 0) continue
    const resolved = new Map<number, string | null>()
    const lookup = (index: number): string | null => {
      const cached = resolved.get(index)
      if (cached !== undefined) return cached
      const directDt = direct.get(index)
      if (directDt !== undefined) {
        resolved.set(index, directDt)
        return directDt
      }
      if (parents === undefined) {
        resolved.set(index, null)
        return null
      }
      const seen = new Set<number>()
      const chain: number[] = []
      let cur: number | undefined = index
      let found: string | null = null
      while (cur !== undefined && cur >= 0 && !seen.has(cur)) {
        seen.add(cur)
        const hit = resolved.get(cur)
        if (hit !== undefined) {
          found = hit
          break
        }
        const dt = direct.get(cur)
        if (dt !== undefined) {
          found = dt
          break
        }
        chain.push(cur)
        cur = parents[cur]
      }
      for (const idx of chain) resolved.set(idx, found)
      return found
    }
    for (let i = 0; i < backendIds.length; i += 1) {
      const backendId = backendIds[i]
      if (typeof backendId !== 'number') continue
      const dt = lookup(i)
      if (dt !== null && !result.has(backendId)) result.set(backendId, dt)
    }
  }
  return result
}

export interface OutlineLine {
  readonly depth: number
  readonly text: string
  readonly lineId?: number
  readonly backendNodeId?: number
  readonly targetRow?: number
  readonly full?: string
  readonly block?: string
  readonly blockId?: string
  readonly fullLength?: number
  readonly blockLength?: number
}

export interface SnapshotOutline {
  readonly lines: readonly OutlineLine[]
  readonly unfoldedLines: readonly OutlineLine[]
  readonly rows: readonly RefPublishRow[]
  readonly truncated: boolean
  readonly droppedElements: number
  readonly foldedRepeats: number
  readonly dedupedLines: number
}

function clip(raw: string, maxLength: number): string {
  const text = raw.replace(/\s+/gu, ' ').trim()
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`
}

function previewText(raw: string, maxLength: number): string {
  if (raw.length > MAX_TEXT_READ_CHARS) return clip(raw, maxLength)
  const text = raw.replace(/\s+/gu, ' ').trim()
  if (text.length <= maxLength) return text
  if (maxLength < 3) return clip(raw, maxLength)
  const headLength = Math.floor((maxLength - 1) * 2 / 3)
  const tailLength = maxLength - 1 - headLength
  const head = text.slice(0, headLength).replace(/[\uD800-\uDBFF]$/u, '')
  const tail = text.slice(-tailLength).replace(/^[\uDC00-\uDFFF]/u, '')
  return `${head}…${tail}`
}

const MAX_TEXT_READ_CHARS = 40000

function capTextRead(raw: string): string {
  if (raw.length <= MAX_TEXT_READ_CHARS) return raw
  const end = /[\uD800-\uDBFF]/u.test(raw[MAX_TEXT_READ_CHARS - 1]!) && /[\uDC00-\uDFFF]/u.test(raw[MAX_TEXT_READ_CHARS]!)
    ? MAX_TEXT_READ_CHARS - 1 : MAX_TEXT_READ_CHARS
  return raw.slice(0, end)
}

function stringValue(value: AxValue | undefined): string | undefined {
  const raw = value?.value
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return undefined
}

function propertyValue(node: AxNode, name: string): unknown {
  for (const property of node.properties ?? []) {
    if (property.name?.toLowerCase() === name) return property.value?.value
  }
  return undefined
}

function httpOriginOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

function compactLinkUrl(raw: string, pageOrigin: string | undefined): string {
  let out = raw
  if (pageOrigin !== undefined && raw.startsWith(pageOrigin)) {
    if (raw.length === pageOrigin.length) return '/'
    const next = raw[pageOrigin.length]
    if (next === '/' || next === '?' || next === '#') out = raw.slice(pageOrigin.length)
  }
  const qIdx = out.indexOf('?')
  if (qIdx >= 0) {
    const hashIdx = out.indexOf('#', qIdx)
    const queryLen = (hashIdx >= 0 ? hashIdx : out.length) - qIdx - 1
    if (queryLen > 40) {
      out = `${out.slice(0, qIdx)}?…${hashIdx >= 0 ? out.slice(hashIdx) : ''}`
    }
  }
  out = out.replace(/\/commit\/([0-9a-f]{7})[0-9a-f]{33}\b/giu, '/commit/$1…')
  return out
}

function describeProperties(node: AxNode, maxLength: number, pageOrigin?: string, role?: string, originalRole?: string): string[] {
  const parts: string[] = []
  for (const name of REPORTED_PROPERTIES) {
    const value = propertyValue(node, name)
    if (value === undefined || value === false) continue
    if (name === 'invalid' && typeof value === 'string' && value.toLowerCase() === 'false') continue
    if (name === 'level' && role === 'listitem' && value === 1) continue
    if (name === 'level' && originalRole === 'listitem' && role !== 'listitem') continue
    if (name === 'url' && role === 'image') continue
    if (value === true) {
      parts.push(name)
      continue
    }
    const rawText = name === 'url' && typeof value === 'string'
      ? compactLinkUrl(value, pageOrigin)
      : String(value)
    parts.push(`${name}=${clip(rawText, maxLength)}`)
  }
  return parts
}

function roleOf(node: AxNode): string {
  return (stringValue(node.role) ?? 'generic').toLowerCase()
}

function editableKindOf(node: AxNode): 'richtext' | 'plaintext' | undefined {
  const raw = propertyValue(node, 'editable')
  if (typeof raw !== 'string') return undefined
  const lower = raw.toLowerCase()
  return lower === 'richtext' || lower === 'plaintext' ? lower : undefined
}

function stripZeroWidth(raw: string): string {
  return raw.replace(/[\u200B-\u200D\uFEFF]/gu, '')
}

function normalizeText(raw: string): string {
  return stripZeroWidth(raw).replace(/\s+/gu, ' ').trim()
}

function collectSubtreeText(
  root: AxNode,
  byId: ReadonlyMap<string, AxNode>,
  maxChars: number,
): string {
  const parts: string[] = []
  let length = 0
  const visited = new Set<string>()
  const walk = (node: AxNode): void => {
    if (length >= maxChars || visited.has(node.nodeId)) return
    visited.add(node.nodeId)
    const role = roleOf(node)
    if (role === 'statictext' && node.ignored !== true) {
      const piece = stripZeroWidth(stringValue(node.name) ?? '')
      if (piece.length > 0) {
        parts.push(piece)
        length += piece.length
      }
      return
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId)
      if (child !== undefined) walk(child)
      if (length >= maxChars) return
    }
  }
  walk(root)
  return normalizeText(parts.join(' '))
}

function isMaskedPasswordValue(node: AxNode, role: string, rawValue: string | undefined): boolean {
  // 密码框 AX 树会回传与真实密码等长的圆点串；统一换成定长占位符并抑制同名圆点子节点，避免泄露长度。
  return role === 'textbox' && rawValue !== undefined && rawValue.length > 0
    && (propertyValue(node, 'protected') === true || /^\u2022+$/u.test(rawValue))
}

function renderLine(
  node: AxNode,
  role: string,
  name: string,
  maxLength: number,
  actionable: boolean,
  implicitEditableKind?: 'richtext' | 'plaintext',
  pageOrigin?: string,
): string | undefined {
  const rawValue = stringValue(node.value)
  const effectiveRole = implicitEditableKind !== undefined ? 'textbox' : role
  const clippedValue = isMaskedPasswordValue(node, effectiveRole, rawValue)
    ? '[REDACTED]'
    : (rawValue !== undefined ? clip(rawValue, maxLength) : '')
  const hasValue = implicitEditableKind !== undefined
    ? clippedValue.length > 0
    : rawValue !== undefined && rawValue.length > 0
  const isStaticText = role === 'statictext'
  if (!isStaticText && !actionable && !STRUCTURAL_ROLES.has(role) && name.length === 0 && !hasValue) return undefined

  const parts = [isStaticText ? 'text' : effectiveRole]
  if (name.length > 0) parts.push(`"${name}"`)
  if (!isStaticText && hasValue) parts.push(`value="${clippedValue}"`)
  if (implicitEditableKind !== undefined) parts.push(`editable=${implicitEditableKind}`)
  if (!isStaticText) parts.push(...describeProperties(node, maxLength, pageOrigin, effectiveRole, roleOf(node)))
  return parts.join(' ')
}

export function countReferenceableRows(
  nodes: readonly AxNode[],
  limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  options?: SnapshotBuildOptions,
): number {
  const byId = new Map<string, AxNode>()
  for (const node of nodes) byId.set(node.nodeId, node)
  const referenced = new Set<string>()
  for (const node of nodes) {
    for (const childId of node.childIds ?? []) referenced.add(childId)
  }
  const detected = nodes.filter(node => !referenced.has(node.nodeId))
  const roots = detected.length > 0 ? detected : nodes.slice(0, 1)
  const hiddenEditableIds = options?.hiddenEditableIds
  const implicitClickableIds = options?.implicitClickableIds
  const visited = new Set<string>()
  let count = 0
  const visit = (node: AxNode, depth: number, insideEditable: boolean, insideActionable: boolean): void => {
    if (visited.has(node.nodeId)) return
    visited.add(node.nodeId)
    const role = roleOf(node)
    const name = clip(stringValue(node.name) ?? '', limits.maxTextLength)
    const ignored = node.ignored === true
    const editableKind = editableKindOf(node)
    const isTextWidget = !ignored && TEXT_WIDGET_ROLES.has(role)
    const explicitActionable = !ignored && ACTIONABLE_ROLES.has(role)
    const implicitEditable = !ignored
      && !explicitActionable
      && !NON_HOST_TEXT_ROLES.has(role)
      && !insideEditable
      && editableKind !== undefined
      && propertyValue(node, 'focusable') === true
    if ((isTextWidget || implicitEditable)
      && typeof node.backendDOMNodeId === 'number'
      && hiddenEditableIds?.has(node.backendDOMNodeId) === true) {
      return
    }
    // Chromium 会把无 ARIA role 的普通可点击 div 包装标为 ignored=true，可见性已由 DOMSnapshot 判定。
    const implicitClickable = !explicitActionable
      && !implicitEditable
      && !insideEditable
      && !insideActionable
      && !NON_HOST_TEXT_ROLES.has(role)
      && (TRANSPARENT_ROLES.has(role) || role === 'listitem')
      && typeof node.backendDOMNodeId === 'number'
      && implicitClickableIds?.has(node.backendDOMNodeId) === true
      && (name.length > 0 || collectSubtreeText(node, byId, limits.maxTextLength * 2).length > 0)
    const transparent = !implicitClickable && (ignored || (!implicitEditable && TRANSPARENT_ROLES.has(role)))
    const actionable = !transparent && (explicitActionable || implicitEditable || implicitClickable)
    const rawValue = stringValue(node.value)
    const hasValue = implicitEditable
      ? (rawValue !== undefined && clip(rawValue, limits.maxTextLength).length > 0)
      : (rawValue !== undefined && rawValue.length > 0)
    const occupies = !transparent && (role === 'statictext' || actionable || STRUCTURAL_ROLES.has(role) || name.length > 0 || hasValue)
    if (occupies && (actionable || role === 'heading') && typeof node.backendDOMNodeId === 'number') count += 1
    if (depth >= limits.maxDepth) return
    const childDepth = occupies ? depth + 1 : depth
    const childInsideEditable = editableKind !== undefined
      ? (insideEditable || implicitEditable || isTextWidget)
      : false
    const childInsideActionable = insideActionable || explicitActionable || implicitClickable
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId)
      if (child !== undefined) visit(child, childDepth, childInsideEditable, childInsideActionable)
    }
  }
  for (const root of roots) visit(root, 0, false, false)
  return count
}

export const FOLD_MARKER_PREFIX = '(folded) '

function foldMarker(text: string, size: number): string {
  return `${FOLD_MARKER_PREFIX}${text} ×${String(size)} — use webpage_snapshot(query=...)`
}

export function buildOutline(
  nodes: readonly AxNode[],
  limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  options?: SnapshotBuildOptions,
): SnapshotOutline {
  const byId = new Map<string, AxNode>()
  for (const node of nodes) byId.set(node.nodeId, node)

  const referenced = new Set<string>()
  for (const node of nodes) {
    for (const childId of node.childIds ?? []) referenced.add(childId)
  }
  const detected = nodes.filter(node => !referenced.has(node.nodeId))
  const roots = detected.length > 0 ? detected : nodes.slice(0, 1)

  const threshold = limits.foldRepeatThreshold ?? DEFAULT_FOLD_REPEAT_THRESHOLD
  const hiddenEditableIds = options?.hiddenEditableIds
  const implicitClickableIds = options?.implicitClickableIds
  const datetimeByBackendId = options?.datetimeByBackendId
  let pageOrigin = httpOriginOf(options?.pageUrl)
  if (pageOrigin === undefined) {
    for (const root of roots) {
      if (roleOf(root) !== 'rootwebarea') continue
      const rootUrl = propertyValue(root, 'url')
      if (typeof rootUrl === 'string') {
        pageOrigin = httpOriginOf(rootUrl)
        if (pageOrigin !== undefined) break
      }
    }
  }

  const candidates: { depth: number; text: string; role: string; name: string; raw: string; backendNodeId?: number; parentAxId?: string | undefined; targetRow?: number; foldKey?: string; hasDatetime?: boolean }[] = []
  const rows: RefPublishRow[] = []
  const visited = new Set<string>()
  let truncated = false
  let droppedElements = 0

  const visit = (
    node: AxNode,
    depth: number,
    ancestors: readonly string[],
    parentAxId?: string,
    codeAxId?: string,
    insideEditable = false,
    suppressedEditableText?: string,
    parentDatetime?: string,
    insideActionable = false,
  ): void => {
    if (visited.has(node.nodeId)) return
    visited.add(node.nodeId)

    const role = roleOf(node)
    const raw = stringValue(node.name) ?? ''
    const baseName = clip(raw, limits.maxTextLength)
    const ignored = node.ignored === true
    const editableKind = editableKindOf(node)
    const isTextWidget = !ignored && TEXT_WIDGET_ROLES.has(role)
    const explicitActionable = !ignored && ACTIONABLE_ROLES.has(role)
    const implicitEditable = !ignored
      && !explicitActionable
      && !NON_HOST_TEXT_ROLES.has(role)
      && !insideEditable
      && editableKind !== undefined
      && propertyValue(node, 'focusable') === true
    if ((isTextWidget || implicitEditable)
      && typeof node.backendDOMNodeId === 'number'
      && hiddenEditableIds?.has(node.backendDOMNodeId) === true) {
      return
    }
    // Chromium 会把无 ARIA role 的普通可点击 div 包装标为 ignored=true，可见性已由 DOMSnapshot 判定。
    const implicitClickableRaw = !explicitActionable
      && !implicitEditable
      && !insideEditable
      && !insideActionable
      && !NON_HOST_TEXT_ROLES.has(role)
      && (TRANSPARENT_ROLES.has(role) || role === 'listitem')
      && typeof node.backendDOMNodeId === 'number'
      && implicitClickableIds?.has(node.backendDOMNodeId) === true
      ? (raw.length > 0 ? normalizeText(raw) : collectSubtreeText(node, byId, limits.maxTextLength * 2))
      : undefined
    const implicitClickable = implicitClickableRaw !== undefined && implicitClickableRaw.length > 0
    const name = implicitClickable ? clip(implicitClickableRaw, limits.maxTextLength) : baseName
    const transparent = !implicitClickable && (ignored || (!implicitEditable && TRANSPARENT_ROLES.has(role)))
    const actionable = !transparent && (explicitActionable || implicitEditable || implicitClickable)
    const effectiveRole = implicitEditable ? 'textbox' : implicitClickable ? 'button' : role
    const hostRawValue = stringValue(node.value)
    const isMaskedPassword = isMaskedPasswordValue(node, effectiveRole, hostRawValue)
    const rawValue = (implicitEditable || isMaskedPassword) ? (hostRawValue ?? '') : ''
    const normalizedHostValue = (implicitEditable || isMaskedPassword) ? normalizeText(rawValue) : ''
    const skipDuplicateText = role === 'statictext'
      && suppressedEditableText !== undefined
      && suppressedEditableText.length > 0
      && (normalizeText(raw) === suppressedEditableText || /^\u2022+$/u.test(normalizeText(raw)))
    const anchorRow = !actionable && role === 'heading' && typeof node.backendDOMNodeId === 'number'

    let childDepth = depth
    const baseText = transparent || skipDuplicateText ? undefined : renderLine(
      node,
      implicitClickable ? 'button' : role,
      role === 'statictext' ? previewText(stripZeroWidth(raw), limits.maxTextLength) : name,
      limits.maxTextLength,
      actionable,
      implicitEditable ? editableKind : undefined,
      pageOrigin,
    )
    const nodeDatetime = typeof node.backendDOMNodeId === 'number'
      ? datetimeByBackendId?.get(node.backendDOMNodeId)
      : undefined
    const appendDatetime = baseText !== undefined
      && nodeDatetime !== undefined
      && nodeDatetime !== parentDatetime
      && !baseText.includes(nodeDatetime)
    const text = appendDatetime ? `${baseText} [${nodeDatetime}]` : baseText
    if (text !== undefined) {
      const targetRow = (actionable || anchorRow) && typeof node.backendDOMNodeId === 'number'
        ? rows.push({
          role: effectiveRole,
          name,
          backendNodeId: node.backendDOMNodeId,
          ancestorPath: ancestors.join('>'),
          ...(anchorRow ? { anchor: true as const } : {}),
        }) - 1
        : undefined
      const foldKey = actionable && name.length > 0 && role !== 'statictext'
        ? `${effectiveRole}\u0000${name}`
        : undefined
      const candidateRaw = implicitEditable && raw.length === 0 && rawValue.length > 0
        ? rawValue
        : implicitClickable
          ? implicitClickableRaw
          : raw
      candidates.push({
        depth,
        text,
        role: effectiveRole,
        name,
        raw: candidateRaw,
        ...typeof node.backendDOMNodeId === 'number' ? { backendNodeId: node.backendDOMNodeId } : {},
        parentAxId: role === 'statictext' ? codeAxId ?? parentAxId : parentAxId,
        ...targetRow !== undefined ? { targetRow } : {},
        ...foldKey !== undefined ? { foldKey } : {},
        ...appendDatetime ? { hasDatetime: true } : {},
      })
      childDepth = depth + 1
    }

    if (depth >= limits.maxDepth) {
      if ((node.childIds ?? []).length > 0) {
        truncated = true
        droppedElements += 1
      }
      return
    }
    const nextAncestors = (transparent || isUnstableAncestor(node, effectiveRole, name))
      ? ancestors
      : [...ancestors, name.length > 0 ? `${effectiveRole}:${name}` : effectiveRole]
    const childInsideEditable = isMaskedPassword || (editableKind !== undefined
      ? (insideEditable || implicitEditable || isTextWidget)
      : false)
    const nextSuppressedText = (implicitEditable || isMaskedPassword) && normalizedHostValue.length > 0
      ? normalizedHostValue
      : (childInsideEditable ? suppressedEditableText : undefined)
    const nextParentDatetime = appendDatetime ? nodeDatetime : parentDatetime
    const childInsideActionable = insideActionable || explicitActionable || implicitClickable
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId)
      if (child === undefined) continue
      visit(
        child,
        childDepth,
        nextAncestors,
        node.nodeId,
        role === 'code' ? node.nodeId : codeAxId,
        childInsideEditable,
        nextSuppressedText,
        nextParentDatetime,
        childInsideActionable,
      )
    }
  }

  for (const root of roots) visit(root, 0, [])

  const parentOf: (number | undefined)[] = []
  const childrenOf = new Map<number, number[]>()
  {
    const stack: number[] = []
    for (const [index, candidate] of candidates.entries()) {
      while (stack.length > 0) {
        const top = stack[stack.length - 1]
        if (top === undefined || (candidates[top] as { depth: number }).depth < candidate.depth) break
        stack.pop()
      }
      const parent = stack[stack.length - 1]
      parentOf[index] = parent
      if (parent !== undefined) {
        const siblings = childrenOf.get(parent)
        if (siblings === undefined) childrenOf.set(parent, [index])
        else siblings.push(index)
      }
      stack.push(index)
    }
  }

  const descendantsOf = (index: number): number[] => {
    const out: number[] = []
    const pending = [...childrenOf.get(index) ?? []]
    while (pending.length > 0) {
      const next = pending.pop()
      if (next === undefined) continue
      out.push(next)
      pending.push(...childrenOf.get(next) ?? [])
    }
    return out
  }

  const chainHead: number[] = []
  for (const [index, candidate] of candidates.entries()) {
    const parent = parentOf[index]
    const parentCandidate = parent === undefined ? undefined : candidates[parent]
    chainHead[index] = candidate.name.length > 0
      && parentCandidate !== undefined
      && (parentCandidate as { name: string }).name === candidate.name
      ? (chainHead[parent as number] as number)
      : index
  }

  const chains = new Map<number, number[]>()
  for (const index of candidates.keys()) {
    const head = chainHead[index] as number
    const members = chains.get(head)
    if (members === undefined) chains.set(head, [index])
    else members.push(index)
  }

  const survivorOf = (members: readonly number[]): number => {
    const actionable = members.filter(index => (candidates[index] as { targetRow?: number }).targetRow !== undefined)
    const pool = actionable.length > 0 ? actionable : members
    let best = pool[0] as number
    for (const index of pool) {
      if ((candidates[index] as { text: string }).text.length > (candidates[best] as { text: string }).text.length) best = index
    }
    return best
  }

  const redundantRows = new Set<number>()
  for (const members of chains.values()) {
    if (members.length < 2) continue
    if (members.filter(index => (candidates[index] as { targetRow?: number }).targetRow !== undefined).length > 1) continue
    const survivor = survivorOf(members)
    const survivorCandidate = candidates[survivor] as { text: string }
    const dtMember = datetimeByBackendId !== undefined
      ? members.find((index) => {
        if (index === survivor) return false
        const m = candidates[index] as { text: string; backendNodeId?: number }
        const dt = m.backendNodeId !== undefined ? datetimeByBackendId.get(m.backendNodeId) : undefined
        return dt !== undefined && m.text.includes(`[${dt}]`) && !survivorCandidate.text.includes(dt)
      })
      : undefined
    if (dtMember !== undefined) {
      const dt = datetimeByBackendId!.get((candidates[dtMember] as { backendNodeId: number }).backendNodeId)!
      survivorCandidate.text = `${survivorCandidate.text} [${dt}]`
    }
    for (const index of members) {
      if (index !== survivor) redundantRows.add(index)
    }
  }

  for (const [index, candidate] of candidates.entries()) {
    if (redundantRows.has(index)) continue
    if (candidate.role !== 'statictext' || candidate.targetRow !== undefined) continue
    if ((childrenOf.get(index)?.length ?? 0) !== 0) continue
    if (candidate.name.length === 0 || normalizeText(candidate.raw) !== candidate.name) continue
    const parentIndex = parentOf[index]
    if (parentIndex === undefined) continue
    const parent = candidates[parentIndex]
    if (parent === undefined) continue
    if (!ACTIONABLE_ROLES.has(parent.role) && parent.role !== 'heading') continue
    if (parent.name.length > 0 && parent.name.includes(candidate.name)) redundantRows.add(index)
  }

  const mirrorRowsOf = (index: number): number[] | undefined => {
    const self = candidates[index] as { role: string; name: string }
    const descendants = descendantsOf(index)
    const labels: number[] = []
    for (const descendant of descendants) {
      const child = candidates[descendant] as { role: string; name: string; raw: string }
      if (child.role !== 'statictext') return undefined
      const isWhitespace = child.name.length === 0
      const isSubstringLabel = child.name.length > 0
        && normalizeText(child.raw) === child.name
        && self.name.includes(child.name)
      if (!isWhitespace && !isSubstringLabel) return undefined
      labels.push(descendant)
    }
    return labels
  }

  const foldableByKey = new Map<string, number[]>()
  const labelRows = new Map<number, number[]>()
  for (const [index, candidate] of candidates.entries()) {
    const key = candidate.foldKey
    if (key === undefined) continue
    const labels = mirrorRowsOf(index)
    if (labels === undefined) continue
    labelRows.set(index, labels)
    const list = foldableByKey.get(key)
    if (list === undefined) foldableByKey.set(key, [index])
    else list.push(index)
  }

  const foldGroups = new Map<number, number>()
  const foldedInstances = new Set<number>()
  const hiddenRows = new Set<number>()
  const distinctTableRows = (list: readonly number[]): boolean => {
    const rowAncestors = new Set<number>()
    for (const index of list) {
      let cursor = parentOf[index]
      let rowIndex: number | undefined
      while (cursor !== undefined) {
        if ((candidates[cursor] as { role: string }).role === 'row') {
          rowIndex = cursor
          break
        }
        cursor = parentOf[cursor]
      }
      if (rowIndex === undefined || rowAncestors.has(rowIndex)) return false
      rowAncestors.add(rowIndex)
    }
    return rowAncestors.size === list.length
  }

  for (const list of foldableByKey.values()) {
    if (list.length < threshold) continue
    if (threshold === DEFAULT_FOLD_REPEAT_THRESHOLD
      && list.length < DEFAULT_TABLE_ROW_FOLD_THRESHOLD
      && distinctTableRows(list)) continue
    const first = list[0]
    if (first === undefined) continue
    foldGroups.set(first, list.length)
    for (const label of labelRows.get(first) ?? []) hiddenRows.add(label)
    for (let index = 1; index < list.length; index += 1) {
      const instance = list[index]
      if (instance === undefined) continue
      foldedInstances.add(instance)
      hiddenRows.add(instance)
      for (const label of labelRows.get(instance) ?? []) hiddenRows.add(label)
    }
  }

  let leadingChromeMarker: string | undefined
  const mainCandidateIndex = candidates.findIndex(c => c.role === 'main')
  if (mainCandidateIndex > 0) {
    const isSearchControl = (d: number): boolean => {
      const c = candidates[d]
      if (c === undefined) return false
      if (c.role === 'searchbox') return true
      if (c.role === 'button' || c.role === 'link' || c.role === 'combobox') {
        return /search|搜索|find/i.test(c.name)
      }
      return false
    }
    const isAncestorOfMain = new Set<number>()
    let anc = parentOf[mainCandidateIndex]
    while (anc !== undefined) {
      isAncestorOfMain.add(anc)
      anc = parentOf[anc]
    }
    const leadingFoldable: number[] = []
    for (let i = 0; i < mainCandidateIndex; i += 1) {
      if (isAncestorOfMain.has(i)) continue
      const c = candidates[i]
      if (c === undefined) continue
      if (c.role === 'statictext' && c.name.length === 0) continue
      if (hiddenRows.has(i) || redundantRows.has(i)) continue
      if (isSearchControl(i)) continue
      leadingFoldable.push(i)
    }
    if (leadingFoldable.length >= 15) {
      leadingChromeMarker = `(folded) header/nav ×${String(leadingFoldable.length)} — use webpage_snapshot(query=...)`
      for (const i of leadingFoldable) {
        foldedInstances.add(i)
        hiddenRows.add(i)
      }
    }
  }

  const lines: OutlineLine[] = []
  const unfoldedLines: OutlineLine[] = []
  let chars = 0
  let foldedRepeats = 0
  let dedupedLines = 0

  const staticByParent = new Map<string, string[]>()
  const blockTexts = new Map<string, string>()
  const blockLengths = new Map<string, number>()
  for (const candidate of candidates) {
    if (candidate.role !== 'statictext' || candidate.parentAxId === undefined) continue
    const list = staticByParent.get(candidate.parentAxId)
    if (list === undefined) staticByParent.set(candidate.parentAxId, [candidate.raw])
    else list.push(candidate.raw)
  }
  const blockTextOf = (index: number): string | undefined => {
    const self = candidates[index]
    if (self === undefined || self.role !== 'statictext' || self.parentAxId === undefined) return undefined
    const siblings = staticByParent.get(self.parentAxId)
    if (siblings === undefined || siblings.length < 2) return undefined
    const existing = blockTexts.get(self.parentAxId)
    if (existing !== undefined) return (blockLengths.get(self.parentAxId) ?? 0) > self.raw.length ? existing : undefined
    const block = siblings.join('')
    blockTexts.set(self.parentAxId, capTextRead(block))
    blockLengths.set(self.parentAxId, block.length)
    return block.length > self.raw.length ? capTextRead(block) : undefined
  }

  if (leadingChromeMarker !== undefined && lines.length < limits.maxLines && chars < limits.maxOutlineChars) {
    lines.push({ depth: 0, text: leadingChromeMarker })
    chars += leadingChromeMarker.length + 3
  }

  let pendingTextRun: {
    depth: number
    parentAxId: string
    firstIndex: number
    parts: string[]
    count: number
    backendNodeId?: number
  } | undefined

  const flushTextRun = (): void => {
    if (pendingTextRun === undefined) return
    const run = pendingTextRun
    pendingTextRun = undefined
    if (run.count === 1) {
      const candidate = candidates[run.firstIndex]!
      const full = candidate.raw.length > 0 && candidate.raw !== candidate.name
        ? capTextRead(candidate.raw)
        : undefined
      const block = blockTextOf(run.firstIndex)
      const line: OutlineLine = {
        depth: candidate.depth,
        text: candidate.text,
        lineId: run.firstIndex,
        ...candidate.backendNodeId !== undefined ? { backendNodeId: candidate.backendNodeId } : {},
        ...full !== undefined ? { full } : {},
        ...full !== undefined ? { fullLength: candidate.raw.length } : {},
        ...block !== undefined ? { block } : {},
        ...block !== undefined && candidate.parentAxId !== undefined ? { blockId: candidate.parentAxId } : {},
        ...block !== undefined && candidate.parentAxId !== undefined ? { blockLength: blockLengths.get(candidate.parentAxId)! } : {},
      }
      if (lines.length >= limits.maxLines || chars >= limits.maxOutlineChars) {
        truncated = true
        droppedElements += 1
        return
      }
      lines.push(line)
      unfoldedLines.push(line)
      chars += line.text.length + line.depth * 2 + 3
      return
    }
    const mergedRaw = run.parts.join('')
    const preview = previewText(mergedRaw, limits.maxTextLength)
    if (preview.length === 0) return
    const text = `text "${preview}"`
    const full = mergedRaw.length > 0 && mergedRaw !== preview ? capTextRead(mergedRaw) : undefined
    const block = blockTextOf(run.firstIndex)
    const line: OutlineLine = {
      depth: run.depth,
      text,
      lineId: run.firstIndex,
      ...run.backendNodeId !== undefined ? { backendNodeId: run.backendNodeId } : {},
      ...full !== undefined ? { full } : {},
      ...full !== undefined ? { fullLength: mergedRaw.length } : {},
      ...block !== undefined ? { block } : {},
      ...block !== undefined ? { blockId: run.parentAxId } : {},
      ...block !== undefined ? { blockLength: blockLengths.get(run.parentAxId)! } : {},
    }
    dedupedLines += run.count - 1
    if (lines.length >= limits.maxLines || chars >= limits.maxOutlineChars) {
      truncated = true
      droppedElements += 1
      return
    }
    lines.push(line)
    unfoldedLines.push(line)
    chars += text.length + run.depth * 2 + 3
  }

  for (const [index, candidate] of candidates.entries()) {
    const cleanRaw = candidate.role === 'statictext' ? stripZeroWidth(candidate.raw) : candidate.raw
    if (candidate.role === 'statictext' && cleanRaw.replace(/\s+/gu, '').length === 0) {
      // 纯空白 Text 节点可能作为词边界（如代码块内 "const" "  " "x = 1;"），必须切分连续合并。
      if (cleanRaw.length > 0) flushTextRun()
      continue
    }
    const foldedAway = hiddenRows.has(index)
    if (foldedAway || redundantRows.has(index)) {
      flushTextRun()
      if (foldedInstances.has(index)) {
        const full = candidate.raw.length > 0 && candidate.raw !== candidate.name
          ? capTextRead(candidate.raw)
          : undefined
        const block = blockTextOf(index)
        unfoldedLines.push({
          depth: candidate.depth,
          text: candidate.text,
          lineId: index,
          ...candidate.backendNodeId !== undefined ? { backendNodeId: candidate.backendNodeId } : {},
          ...candidate.targetRow !== undefined ? { targetRow: candidate.targetRow } : {},
          ...full !== undefined ? { full } : {},
          ...full !== undefined ? { fullLength: candidate.raw.length } : {},
          ...block !== undefined ? { block } : {},
          ...block !== undefined && candidate.parentAxId !== undefined ? { blockId: candidate.parentAxId } : {},
          ...block !== undefined && candidate.parentAxId !== undefined ? { blockLength: blockLengths.get(candidate.parentAxId)! } : {},
        })
        foldedRepeats += 1
      } else if (!foldedAway) {
        dedupedLines += 1
      }
      continue
    }
    // 合并同一父节点下连续的碎片化 StaticText（如防爬 HTML 注释拆字），避免大纲爆炸。
    if (candidate.role === 'statictext'
      && candidate.targetRow === undefined
      && candidate.parentAxId !== undefined
      && candidate.hasDatetime !== true
      && (childrenOf.get(index)?.length ?? 0) === 0) {
      if (pendingTextRun !== undefined
        && pendingTextRun.depth === candidate.depth
        && pendingTextRun.parentAxId === candidate.parentAxId) {
        pendingTextRun.parts.push(cleanRaw)
        pendingTextRun.count += 1
        continue
      }
      flushTextRun()
      pendingTextRun = {
        depth: candidate.depth,
        parentAxId: candidate.parentAxId,
        firstIndex: index,
        parts: [cleanRaw],
        count: 1,
        ...candidate.backendNodeId !== undefined ? { backendNodeId: candidate.backendNodeId } : {},
      }
      continue
    }
    flushTextRun()
    const full = candidate.raw.length > 0 && candidate.raw !== candidate.name
      ? capTextRead(candidate.raw)
      : undefined
    const block = blockTextOf(index)
    const line: OutlineLine = {
      depth: candidate.depth,
      text: candidate.text,
      lineId: index,
      ...candidate.backendNodeId !== undefined ? { backendNodeId: candidate.backendNodeId } : {},
      ...candidate.targetRow !== undefined ? { targetRow: candidate.targetRow } : {},
      ...full !== undefined ? { full } : {},
      ...full !== undefined ? { fullLength: candidate.raw.length } : {},
      ...block !== undefined ? { block } : {},
      ...block !== undefined && candidate.parentAxId !== undefined ? { blockId: candidate.parentAxId } : {},
      ...block !== undefined && candidate.parentAxId !== undefined ? { blockLength: blockLengths.get(candidate.parentAxId)! } : {},
    }
    if (lines.length >= limits.maxLines || chars >= limits.maxOutlineChars) {
      truncated = true
      droppedElements += 1
      continue
    }
    lines.push(line)
    unfoldedLines.push(line)
    chars += candidate.text.length + candidate.depth * 2 + 3
    const groupSize = foldGroups.get(index)
    if (groupSize === undefined) continue
    if (lines.length >= limits.maxLines || chars >= limits.maxOutlineChars) continue
    const marker = foldMarker(candidate.text, groupSize)
    lines.push({ depth: candidate.depth, text: marker })
    chars += marker.length + candidate.depth * 2 + 3
  }
  flushTextRun()

  return {
    lines: normalizeDepths(lines),
    unfoldedLines: normalizeDepths(unfoldedLines),
    rows,
    truncated,
    droppedElements,
    foldedRepeats,
    dedupedLines,
  }
}

function isUnstableAncestor(node: AxNode, role: string, name: string): boolean {
  if (node.ignored === true) return true
  if (TRANSPARENT_ROLES.has(role)) return true
  const trimmed = name.trim()
  if (/^[0-9a-f]{8,}$/iu.test(trimmed)) return true
  if (/\d{10,}/u.test(trimmed)) return true
  return false
}

function normalizeDepths(rows: readonly OutlineLine[]): OutlineLine[] {
  const ancestors: number[] = []
  return rows.map((line) => {
    while (ancestors.length > 0 && (ancestors[ancestors.length - 1] as number) >= line.depth) ancestors.pop()
    ancestors.push(line.depth)
    const depth = ancestors.length - 1
    return depth === line.depth ? line : { ...line, depth }
  })
}

export interface RenderOutlineOptions {
  readonly unfoldRepeats?: boolean
}

export function renderOutline(
  outline: SnapshotOutline,
  refs: readonly RefTarget[],
  options: RenderOutlineOptions = {},
): string {
  const source = options.unfoldRepeats === true ? outline.unfoldedLines : outline.lines
  return source
    .map((line) => {
      const indent = '  '.repeat(line.depth)
      const target = line.targetRow === undefined ? undefined : refs[line.targetRow]
      if (target === undefined) return `${indent}- ${line.text}`
      return `${indent}- ${line.text} [${target.anchor === true ? 'anchor' : 'ref'}=${target.ref}]`
    })
    .join('\n')
}

export function renderOverlayNotice(overlay: { role: string; name: string; hint: string }, hiddenBackgroundRows?: number): string {
  const who = [
    overlay.role.length > 0 ? overlay.role : 'element',
    overlay.name.length > 0 ? `"${overlay.name}"` : '',
    overlay.hint.length > 0 ? overlay.hint : '',
  ].filter(part => part.length > 0).join(' ')
  if (hiddenBackgroundRows !== undefined && hiddenBackgroundRows > 0) {
    return `OVERLAY focused: ${who} — background hidden (${String(hiddenBackgroundRows)} control(s) outside); close overlay to inspect page.`
  }
  return `OVERLAY at viewport center: ${who} — this covers the page; actionable controls may be at the end `
    + 'of the outline. Raise max_lines if truncated.'
}

export interface BoxRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export function boundsToBox(bounds: readonly number[]): BoxRect | undefined {
  if (bounds.length >= 8) {
    const xs = [bounds[0], bounds[2], bounds[4], bounds[6]].filter((value): value is number => typeof value === 'number')
    const ys = [bounds[1], bounds[3], bounds[5], bounds[7]].filter((value): value is number => typeof value === 'number')
    if (xs.length < 4 || ys.length < 4) return undefined
    const x = Math.min(...xs)
    const y = Math.min(...ys)
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
  }
  if (bounds.length >= 4) {
    const x = bounds[0]
    const y = bounds[1]
    const width = bounds[2]
    const height = bounds[3]
    if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
    return { x, y, width, height }
  }
  return undefined
}

export function boxesIntersect(left: BoxRect, right: BoxRect): boolean {
  return left.x < right.x + right.width
    && left.x + left.width > right.x
    && left.y < right.y + right.height
    && left.y + left.height > right.y
}

export function filterAxTreeByBackendIds(
  nodes: readonly AxNode[],
  keepBackend: ReadonlySet<number>,
): AxNode[] {
  const byId = new Map<string, AxNode>()
  const parentOf = new Map<string, string>()
  for (const node of nodes) {
    byId.set(node.nodeId, node)
    for (const childId of node.childIds ?? []) parentOf.set(childId, node.nodeId)
  }
  const keep = new Set<string>()
  for (const node of nodes) {
    if (typeof node.backendDOMNodeId !== 'number' || !keepBackend.has(node.backendDOMNodeId)) continue
    let current: string | undefined = node.nodeId
    while (current !== undefined && !keep.has(current)) {
      keep.add(current)
      current = parentOf.get(current)
    }
  }
  return nodes
    .filter(node => keep.has(node.nodeId))
    .map((node) => {
      if (node.childIds === undefined) return node
      return { ...node, childIds: node.childIds.filter(id => keep.has(id)) }
    })
}

export function sliceOutlineTail(
  outline: SnapshotOutline,
  tailLines: number,
): { outline: SnapshotOutline; omittedLines: number } {
  const keep = Math.max(1, Math.min(Math.floor(tailLines), MAX_TAIL_LINES))
  const start = Math.max(0, outline.lines.length - keep)
  const keptLines = outline.lines.slice(start)
  const markerAtHead = keptLines[0]?.lineId === undefined
  const anchorId = markerAtHead
    ? [...outline.lines.slice(0, start)].reverse().find(line => line.lineId !== undefined)?.lineId
    : keptLines.find(line => line.lineId !== undefined)?.lineId
  const anchorIndex = anchorId === undefined
    ? -1
    : outline.unfoldedLines.findIndex(line => line.lineId === anchorId)
  const unfoldedStart = anchorIndex < 0
    ? outline.unfoldedLines.length
    : markerAtHead ? anchorIndex + 1 : anchorIndex
  const keptUnfolded = unfoldedStart < 0 ? [] : outline.unfoldedLines.slice(unfoldedStart)

  const usedRows = new Set<number>()
  for (const line of keptLines) {
    if (line.targetRow !== undefined) usedRows.add(line.targetRow)
  }
  for (const line of keptUnfolded) {
    if (line.targetRow !== undefined) usedRows.add(line.targetRow)
  }
  const remap = new Map<number, number>()
  const rows: RefPublishRow[] = []
  for (let index = 0; index < outline.rows.length; index += 1) {
    if (!usedRows.has(index)) continue
    remap.set(index, rows.length)
    rows.push(outline.rows[index] as RefPublishRow)
  }
  const project = (line: OutlineLine): OutlineLine => {
    if (line.targetRow === undefined) return line
    const mapped = remap.get(line.targetRow)
    if (mapped !== undefined) return { ...line, targetRow: mapped }
    const copy: OutlineLine & { targetRow?: number } = { ...line }
    delete copy.targetRow
    return copy
  }
  return {
    outline: {
      lines: keptLines.map(project),
      unfoldedLines: keptUnfolded.map(project),
      rows,
      truncated: outline.truncated,
      droppedElements: outline.droppedElements,
      foldedRepeats: 0,
      dedupedLines: 0,
    },
    omittedLines: start,
  }
}
