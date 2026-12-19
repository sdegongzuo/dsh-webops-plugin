/**
 * 可编辑节点的可见性与辅助输入综合判定（纯函数）。
 *
 * 结合编辑属性、计算样式可见性、CSS 几何尺寸、可交互性与同容器上下文，
 * 过滤隐藏的辅助输入框（如富文本编辑器的 4×4 隐藏输入代理、剪贴板代理、
 * 屏幕阅读器裁剪框、零尺寸或负坐标停放节点），不依赖任何网站或框架专用选择器，
 * 也不使用单一尺寸阈值误伤正常小控件、文件上传框、原生输入框或屏幕外可滚动编辑器。
 *
 * @module dsh-webops-plugin/browser-cdp/editable-visibility
 */

import type { AxNode } from './snapshot.ts'
import { boundsToBox } from './snapshot.ts'
import type { CaptureSnapshotResult } from './provider-session.ts'

/** 判定可编辑节点可见性时向 `DOMSnapshot.captureSnapshot` 请求的计算样式。 */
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

/** 从 AX 节点读取 `editable` 属性（仅认 Chromium 的 `richtext` / `plaintext`）。 */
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

/**
 * 收集 AX 树中需要做布局可见性核查的可编辑候选节点 `backendDOMNodeId`。
 * 没有任何候选时调用方可以跳过 `DOMSnapshot.captureSnapshot`，零额外 CDP 开销。
 */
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

/** 判断 CSS `clip: rect(...)` 是否把元素裁到 ≤ 1px。 */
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

/** 判断 CSS `clip-path` 是否把元素完全裁空（常见 `sr-only` 模式）。 */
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

/**
 * 基于 `DOMSnapshot.captureSnapshot` 判定哪些可编辑候选节点属于隐藏或辅助代理节点。
 * 返回应当从快照 ref 与大纲中过滤掉的 `backendDOMNodeId` 集合。
 */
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
        // 永不过滤文件上传框或其他非文本型 input。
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

      // 沿 parentIndex 向上追溯，记录自身 + 最多 40 层祖先。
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
          // 绝对/固定定位且被停放在远负坐标之外（如 Quill 的 ql-clipboard left:-100000px）。
          // 正坐标（视口下方可滚动区域）不会命中此条件。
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

      // 祖先完全透明（opacity:0）通常意味着整块隐藏；
      // 自身 opacity:0 但尺寸正常且 pointer-events 可交互（如透明覆盖代码编辑器）则保留。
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

    // 第二遍：结合「同局部容器（不含 BODY/HTML）存在更大的可见编辑宿主」上下文判定极小辅助输入框。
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
