import type { AxNode } from './snapshot.ts'
import { boundsToBox } from './snapshot.ts'
import type { CaptureSnapshotResult } from './provider-session.ts'

export const EDITABLE_COMPUTED_STYLES = [
  'display',
  'visibility',
  'opacity',
  'clip',
  'clip-path',
  'position',
  'overflow',
  'pointer-events',
  'transform',
  'z-index',
  'cursor',
] as const

const STYLE_DISPLAY = 0
const STYLE_VISIBILITY = 1
const STYLE_OPACITY = 2
const STYLE_CLIP = 3
const STYLE_CLIP_PATH = 4
const STYLE_POSITION = 5
const STYLE_OVERFLOW = 6
const STYLE_POINTER_EVENTS = 7
const STYLE_Z_INDEX = 9

const TEXT_WIDGET_ROLES = new Set(['textbox', 'searchbox'])
const NON_HOST_TEXT_ROLES = new Set(['statictext', 'inlinetextbox', 'linebreak', 'caret'])

function editableKindOf(node: AxNode): 'richtext' | 'plaintext' | undefined {
  for (const property of node.properties ?? []) {
    if (property.name?.toLowerCase() !== 'editable') continue
    const raw = property.value?.value
    if (typeof raw !== 'string') return undefined
    const lower = raw.toLowerCase()
    return lower === 'richtext' || lower === 'plaintext' ? lower : undefined
  }
  return undefined
}

function isFocusable(node: AxNode): boolean {
  for (const property of node.properties ?? []) {
    if (property.name?.toLowerCase() === 'focusable') return property.value?.value === true
  }
  return false
}

export function findEditableCandidateIds(nodes: readonly AxNode[]): Set<number> {
  const ids = new Set<number>()
  for (const node of nodes) {
    if (node.ignored === true || typeof node.backendDOMNodeId !== 'number') continue
    const role = (typeof node.role?.value === 'string' ? node.role.value : '').toLowerCase()
    if (TEXT_WIDGET_ROLES.has(role)) {
      ids.add(node.backendDOMNodeId)
      continue
    }
    if (!NON_HOST_TEXT_ROLES.has(role) && editableKindOf(node) !== undefined && isFocusable(node)) {
      ids.add(node.backendDOMNodeId)
    }
  }
  return ids
}

export function isCollapsedClip(raw: string): boolean {
  const match = /^rect\(\s*([^,\s)]+)\s*,?\s*([^,\s)]+)\s*,?\s*([^,\s)]+)\s*,?\s*([^,\s)]+)\s*\)$/iu.exec(raw.trim())
  if (match === null) return false
  const top = Number.parseFloat(match[1] ?? '')
  const right = Number.parseFloat(match[2] ?? '')
  const bottom = Number.parseFloat(match[3] ?? '')
  const left = Number.parseFloat(match[4] ?? '')
  if (![top, right, bottom, left].every(Number.isFinite)) return false
  return right - left <= 1 || bottom - top <= 1
}

export function isCollapsedClipPath(raw: string): boolean {
  const value = raw.trim().toLowerCase()
  if (value === '' || value === 'none') return false
  const inset = /^inset\(([^)]*)\)$/u.exec(value)
  if (inset !== null) {
    const tokens = (inset[1] ?? '').split(/\s+round\s+/u)[0]?.trim().split(/\s+/u) ?? []
    const pct = (token: string | undefined): number | undefined => {
      if (token === undefined) return undefined
      const match = /^(-?\d+(?:\.\d+)?)%$/u.exec(token)
      if (match !== null) return Number.parseFloat(match[1] ?? '')
      if (/^0(?:px|em|rem|vh|vw)?$/u.test(token)) return 0
      return undefined
    }
    if (tokens.length === 1) {
      const all = pct(tokens[0])
      if (all !== undefined && all >= 50) return true
    } else if (tokens.length === 2) {
      const v = pct(tokens[0])
      const h = pct(tokens[1])
      if ((v !== undefined && v >= 50) || (h !== undefined && h >= 50)) return true
    } else if (tokens.length === 3) {
      const t = pct(tokens[0])
      const h = pct(tokens[1])
      const b = pct(tokens[2])
      if ((h !== undefined && h >= 50) || (t !== undefined && b !== undefined && t + b >= 100)) return true
    } else if (tokens.length >= 4) {
      const t = pct(tokens[0])
      const r = pct(tokens[1])
      const b = pct(tokens[2])
      const l = pct(tokens[3])
      if ((t !== undefined && b !== undefined && t + b >= 100) || (l !== undefined && r !== undefined && l + r >= 100)) return true
    }
    return false
  }
  if (/^circle\(\s*0(?:px|%|em|rem)?(?:\s+at\b|\s*\))/u.test(value)) return true
  if (/^ellipse\(\s*0(?:px|%|em|rem)?\b/u.test(value) || /^ellipse\(\s*[^\s)]+\s+0(?:px|%|em|rem)?\b/u.test(value)) return true
  return false
}

interface CandidateFacts {
  readonly backendNodeId: number
  readonly domIndex: number
  readonly ancestors: readonly number[]
  readonly cssW: number
  readonly cssH: number
  readonly cssX: number
  readonly cssY: number
  readonly definiteHidden: boolean
  readonly effectiveOpacity: number
  readonly pointerEventsNone: boolean
  readonly positionedOutOfFlow: boolean
  readonly tabIndexNegative: boolean
  readonly ariaHidden: boolean
  readonly zIndexNegative: boolean
}

function readAttr(
  attributes: readonly (readonly number[])[] | undefined,
  strings: readonly string[],
  nodeIndex: number,
  targetName: string,
): string | undefined {
  const pairs = attributes?.[nodeIndex]
  if (pairs === undefined) return undefined
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const key = strings[pairs[i] ?? -1]?.toLowerCase()
    if (key === targetName) return strings[pairs[i + 1] ?? -1]
  }
  return undefined
}

function parseOpacity(raw: string): number {
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) ? value : 1
}

function parseZIndex(raw: string): number | undefined {
  if (raw === '' || raw === 'auto') return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) ? value : undefined
}

function isTinyBox(width: number, height: number): boolean {
  return (Math.min(width, height) <= 6 && Math.max(width, height) <= 12) || width * height <= 36
}

export function classifyHiddenEditableNodes(
  captured: CaptureSnapshotResult,
  candidateIds: ReadonlySet<number>,
  deviceScale = 1,
): Set<number> {
  const hidden = new Set<number>()
  if (candidateIds.size === 0) return hidden
  const strings = captured.strings ?? []
  const scale = Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1

  for (const doc of captured.documents ?? []) {
    const backendIds = doc.nodes?.backendNodeId ?? []
    const parentIndices = doc.nodes?.parentIndex ?? []
    const nodeNames = doc.nodes?.nodeName ?? []
    const attributes = doc.nodes?.attributes
    const layoutNodes = doc.layout?.nodeIndex ?? []
    const layoutBounds = doc.layout?.bounds ?? []
    const layoutStyles = doc.layout?.styles ?? []

    const layoutAt = new Map<number, number>()
    for (let li = 0; li < layoutNodes.length; li += 1) {
      const ni = layoutNodes[li]
      if (ni !== undefined) layoutAt.set(ni, li)
    }

    const styleOf = (nodeIndex: number, stylePos: number): string => {
      const li = layoutAt.get(nodeIndex)
      if (li === undefined) return ''
      const row = layoutStyles[li]
      if (row === undefined) return ''
      return strings[row[stylePos] ?? -1] ?? ''
    }

    const boundsOf = (nodeIndex: number): { x: number; y: number; width: number; height: number } | undefined => {
      const li = layoutAt.get(nodeIndex)
      if (li === undefined) return undefined
      const raw = layoutBounds[li]
      if (raw === undefined) return undefined
      const box = boundsToBox(raw)
      if (box === undefined) return undefined
      return {
        x: box.x / scale,
        y: box.y / scale,
        width: box.width / scale,
        height: box.height / scale,
      }
    }

    const factsList: CandidateFacts[] = []

    for (let domIndex = 0; domIndex < backendIds.length; domIndex += 1) {
      const backendNodeId = backendIds[domIndex]
      if (backendNodeId === undefined || !candidateIds.has(backendNodeId)) continue
      const tag = strings[nodeNames[domIndex] ?? -1]?.toUpperCase() ?? ''
      if (tag === 'INPUT') {
        const inputType = readAttr(attributes, strings, domIndex, 'type')?.toLowerCase() ?? 'text'
        if (inputType === 'file' || inputType === 'checkbox' || inputType === 'radio'
          || inputType === 'button' || inputType === 'submit' || inputType === 'reset'
          || inputType === 'image' || inputType === 'range' || inputType === 'color') {
          continue
        }
      }

      const box = boundsOf(domIndex)
      if (box === undefined || box.width <= 0 || box.height <= 0) {
        hidden.add(backendNodeId)
        continue
      }

      const ancestors: number[] = []
      const seen = new Set<number>()
      let cursor = domIndex
      while (cursor >= 0 && !seen.has(cursor) && ancestors.length < 40) {
        seen.add(cursor)
        ancestors.push(cursor)
        cursor = parentIndices[cursor] ?? -1
      }

      let definiteHidden = false
      let selfOpacity = parseOpacity(styleOf(domIndex, STYLE_OPACITY))
      let ancestorOpacityZero = false
      let effectiveOpacity = 1
      let pointerEventsNone = false
      let positionedOutOfFlow = false
      let ariaHidden = false
      let zIndexNegative = false

      for (let hop = 0; hop < ancestors.length; hop += 1) {
        const nodeIdx = ancestors[hop]!
        const display = styleOf(nodeIdx, STYLE_DISPLAY).toLowerCase()
        const visibility = styleOf(nodeIdx, STYLE_VISIBILITY).toLowerCase()
        const opacity = parseOpacity(styleOf(nodeIdx, STYLE_OPACITY))
        const clip = styleOf(nodeIdx, STYLE_CLIP)
        const clipPath = styleOf(nodeIdx, STYLE_CLIP_PATH)
        const position = styleOf(nodeIdx, STYLE_POSITION).toLowerCase()
        const overflow = styleOf(nodeIdx, STYLE_OVERFLOW).toLowerCase()
        const pointerEvents = styleOf(nodeIdx, STYLE_POINTER_EVENTS).toLowerCase()
        const zIndex = parseZIndex(styleOf(nodeIdx, STYLE_Z_INDEX))

        effectiveOpacity *= opacity
        if (hop > 0 && opacity <= 0.01) ancestorOpacityZero = true
        if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') {
          definiteHidden = true
          break
        }
        if (isCollapsedClip(clip) || isCollapsedClipPath(clipPath)) {
          definiteHidden = true
          break
        }
        if (pointerEvents === 'none') pointerEventsNone = true
        if (position === 'absolute' || position === 'fixed') {
          positionedOutOfFlow = true
          if (box.x + box.width <= -100 || box.y + box.height <= -100) {
            definiteHidden = true
            break
          }
        }
        if (hop > 0 && (overflow === 'hidden' || overflow === 'clip')) {
          const ancBox = boundsOf(nodeIdx)
          if (ancBox !== undefined && ancBox.width <= 1 && ancBox.height <= 1) {
            definiteHidden = true
            break
          }
        }
        if (readAttr(attributes, strings, nodeIdx, 'aria-hidden')?.toLowerCase() === 'true') {
          ariaHidden = true
        }
        if (hop === 0 && zIndex !== undefined && zIndex < 0) zIndexNegative = true
      }

      if (!definiteHidden && (ancestorOpacityZero || (selfOpacity <= 0.01 && (pointerEventsNone || box.width < 40 || box.height < 16)))) {
        definiteHidden = true
      }

      const tabRaw = readAttr(attributes, strings, domIndex, 'tabindex')
      const tabVal = tabRaw === undefined ? undefined : Number.parseInt(tabRaw, 10)
      const tabIndexNegative = tabVal !== undefined && Number.isFinite(tabVal) && tabVal < 0

      if (definiteHidden) {
        hidden.add(backendNodeId)
        continue
      }

      factsList.push({
        backendNodeId,
        domIndex,
        ancestors,
        cssW: box.width,
        cssH: box.height,
        cssX: box.x,
        cssY: box.y,
        definiteHidden: false,
        effectiveOpacity,
        pointerEventsNone,
        positionedOutOfFlow,
        tabIndexNegative,
        ariaHidden,
        zIndexNegative,
      })
    }

    const isDocumentRoot = (nodeIndex: number): boolean => {
      const tag = strings[nodeNames[nodeIndex] ?? -1]?.toUpperCase() ?? ''
      return tag === 'BODY' || tag === 'HTML' || tag === '#DOCUMENT'
    }
    const localContainerAncestors = (fact: CandidateFacts): number[] => {
      const out: number[] = []
      for (const idx of fact.ancestors.slice(1, 5)) {
        if (isDocumentRoot(idx)) break
        out.push(idx)
      }
      return out
    }
    const normalEditorAncestors = new Map<number, number[]>()
    for (const fact of factsList) {
      if (fact.cssW * fact.cssH >= 2_000 && Math.min(fact.cssW, fact.cssH) >= 24) {
        const local = localContainerAncestors(fact)
        if (local.length > 0) normalEditorAncestors.set(fact.backendNodeId, local)
      }
    }

    const sharesNearbyContainer = (fact: CandidateFacts): boolean => {
      const ownNearby = new Set(localContainerAncestors(fact))
      if (ownNearby.size === 0) return false
      for (const [otherId, otherAncestors] of normalEditorAncestors) {
        if (otherId === fact.backendNodeId) continue
        if (otherAncestors.some(idx => ownNearby.has(idx))) return true
      }
      return false
    }

    for (const fact of factsList) {
      const tiny = isTinyBox(fact.cssW, fact.cssH)
      const sliver = fact.cssW <= 2 || fact.cssH <= 2
      if (!tiny && !sliver) continue
      const hasAuxSignal = fact.effectiveOpacity <= 0.05
        || fact.pointerEventsNone
        || fact.positionedOutOfFlow
        || fact.tabIndexNegative
        || fact.ariaHidden
        || fact.zIndexNegative
        || sharesNearbyContainer(fact)
      if (hasAuxSignal) hidden.add(fact.backendNodeId)
    }
  }

  return hidden
}
