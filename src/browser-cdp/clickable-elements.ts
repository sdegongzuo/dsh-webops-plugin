import { boundsToBox } from './snapshot.ts'
import type { CaptureSnapshotResult } from './provider-session.ts'
import { EDITABLE_COMPUTED_STYLES } from './editable-visibility.ts'

const STYLE_DISPLAY = 0
const STYLE_VISIBILITY = 1
const STYLE_OPACITY = 2
const STYLE_POINTER_EVENTS = 7
const STYLE_CURSOR = EDITABLE_COMPUTED_STYLES.indexOf('cursor')

const MAX_IMPLICIT_CLICKABLE = 200
const MIN_CLICKABLE_SIDE = 12
const MAX_CLICKABLE_WIDTH = 900
const MAX_CLICKABLE_HEIGHT = 200

const NATIVE_INTERACTIVE_TAGS = new Set([
  'A',
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'SUMMARY',
  'LABEL',
  'OPTION',
])

const STRUCTURAL_CONTAINER_TAGS = new Set([
  'HTML',
  'BODY',
  'HEAD',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'MAIN',
  'HEADER',
  'FOOTER',
  'NAV',
  'FORM',
  'UL',
  'OL',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
])

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'combobox',
  'listbox',
  'textbox',
  'searchbox',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
])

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

function isEditableAttr(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const lower = raw.toLowerCase()
  return lower === '' || lower === 'true' || lower === 'plaintext-only'
}

function isSemanticInteractive(
  tag: string,
  attributes: readonly (readonly number[])[] | undefined,
  strings: readonly string[],
  nodeIndex: number,
): boolean {
  if (NATIVE_INTERACTIVE_TAGS.has(tag)) return true
  const role = readAttr(attributes, strings, nodeIndex, 'role')?.trim().toLowerCase()
  if (role !== undefined && INTERACTIVE_ROLES.has(role)) return true
  if (isEditableAttr(readAttr(attributes, strings, nodeIndex, 'contenteditable'))) return true
  const tabRaw = readAttr(attributes, strings, nodeIndex, 'tabindex')
  if (tabRaw !== undefined) {
    const tabVal = Number.parseInt(tabRaw, 10)
    if (Number.isFinite(tabVal) && tabVal >= 0) return true
  }
  return false
}

function isDisabledOrHidden(
  attributes: readonly (readonly number[])[] | undefined,
  strings: readonly string[],
  nodeIndex: number,
): boolean {
  if (readAttr(attributes, strings, nodeIndex, 'aria-disabled')?.toLowerCase() === 'true') return true
  if (readAttr(attributes, strings, nodeIndex, 'data-disabled')?.toLowerCase() === 'true') return true
  if (readAttr(attributes, strings, nodeIndex, 'aria-hidden')?.toLowerCase() === 'true') return true
  return false
}

/**
 * 从 DOMSnapshot 中识别非语义的可点击边界节点（如 div/span SKU 按钮、自定义搜索按钮），
 * 仅保留 cursor:pointer 边界切换或同排全为可点击兄弟的叶子控件，避免继承 cursor 导致全页爆炸。
 */
export function classifyImplicitClickableNodes(
  captured: CaptureSnapshotResult,
  deviceScale = 1,
): Set<number> {
  const result = new Set<number>()
  if (STYLE_CURSOR < 0) return result
  const strings = captured.strings ?? []
  const scale = Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1

  for (const doc of captured.documents ?? []) {
    if (result.size >= MAX_IMPLICIT_CLICKABLE) break
    const backendIds = doc.nodes?.backendNodeId ?? []
    const parentIndices = doc.nodes?.parentIndex ?? []
    const nodeNames = doc.nodes?.nodeName ?? []
    const attributes = doc.nodes?.attributes
    const layoutNodes = doc.layout?.nodeIndex ?? []
    const layoutBounds = doc.layout?.bounds ?? []
    const layoutStyles = doc.layout?.styles ?? []
    if (layoutStyles.length === 0) continue

    const layoutAt = new Map<number, number>()
    for (let li = 0; li < layoutNodes.length; li += 1) {
      const ni = layoutNodes[li]
      if (ni !== undefined) layoutAt.set(ni, li)
    }

    const styleOf = (nodeIndex: number, stylePos: number): string => {
      const li = layoutAt.get(nodeIndex)
      if (li === undefined) return ''
      const row = layoutStyles[li]
      if (row === undefined || row.length <= stylePos) return ''
      return strings[row[stylePos] ?? -1] ?? ''
    }

    const boundsOf = (nodeIndex: number): { width: number; height: number } | undefined => {
      const li = layoutAt.get(nodeIndex)
      if (li === undefined) return undefined
      const raw = layoutBounds[li]
      if (raw === undefined) return undefined
      const box = boundsToBox(raw)
      if (box === undefined) return undefined
      return { width: box.width / scale, height: box.height / scale }
    }

    const tagOf = (nodeIndex: number): string => strings[nodeNames[nodeIndex] ?? -1]?.toUpperCase() ?? ''

    // 预计算每个节点的直接子节点列表，用于识别多按钮容器与是否含原生交互后代。
    const childrenOf = new Map<number, number[]>()
    for (let i = 0; i < backendIds.length; i += 1) {
      const parent = parentIndices[i] ?? -1
      if (parent < 0) continue
      const list = childrenOf.get(parent)
      if (list === undefined) childrenOf.set(parent, [i])
      else list.push(i)
    }

    const semanticCache = new Map<number, boolean>()
    const isSemanticCached = (nodeIndex: number): boolean => {
      let cached = semanticCache.get(nodeIndex)
      if (cached === undefined) {
        cached = isSemanticInteractive(tagOf(nodeIndex), attributes, strings, nodeIndex)
        semanticCache.set(nodeIndex, cached)
      }
      return cached
    }

    const hasSemanticAncestor = (nodeIndex: number): boolean => {
      const seen = new Set<number>()
      let cursor = parentIndices[nodeIndex] ?? -1
      while (cursor >= 0 && !seen.has(cursor)) {
        seen.add(cursor)
        if (isSemanticCached(cursor)) return true
        cursor = parentIndices[cursor] ?? -1
      }
      return false
    }

    const isSubtreeHidden = (nodeIndex: number): boolean => {
      if (styleOf(nodeIndex, STYLE_DISPLAY).toLowerCase() === 'none') return true
      if (readAttr(attributes, strings, nodeIndex, 'aria-hidden')?.toLowerCase() === 'true') return true
      if (readAttr(attributes, strings, nodeIndex, 'hidden') !== undefined) return true
      return false
    }

    const isSemanticVisible = (nodeIndex: number): boolean => {
      const visibility = styleOf(nodeIndex, STYLE_VISIBILITY).toLowerCase()
      if (visibility === 'hidden' || visibility === 'collapse') return false
      const box = boundsOf(nodeIndex)
      if (box === undefined || box.width <= 0 || box.height <= 0) return false
      const opacity = parseOpacity(styleOf(nodeIndex, STYLE_OPACITY))
      if (opacity <= 0.05) {
        // 透明覆盖在按钮上的真实 file input 仍会拦截点击，视为可见交互节点。
        const isFileInput = tagOf(nodeIndex) === 'INPUT'
          && readAttr(attributes, strings, nodeIndex, 'type')?.toLowerCase() === 'file'
          && styleOf(nodeIndex, STYLE_POINTER_EVENTS).toLowerCase() !== 'none'
        if (!isFileInput) return false
      }
      return true
    }

    const hasSemanticDescendant = (nodeIndex: number): boolean => {
      const stack = [...(childrenOf.get(nodeIndex) ?? [])]
      const seen = new Set<number>()
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (seen.has(cur)) continue
        seen.add(cur)
        if (isSubtreeHidden(cur)) continue
        if (isSemanticCached(cur) && isSemanticVisible(cur)) return true
        const kids = childrenOf.get(cur)
        if (kids !== undefined) stack.push(...kids)
      }
      return false
    }

    const isVisiblePointer = (nodeIndex: number): boolean => {
      const cursor = styleOf(nodeIndex, STYLE_CURSOR).toLowerCase()
      if (cursor !== 'pointer') return false
      const display = styleOf(nodeIndex, STYLE_DISPLAY).toLowerCase()
      const visibility = styleOf(nodeIndex, STYLE_VISIBILITY).toLowerCase()
      const pointerEvents = styleOf(nodeIndex, STYLE_POINTER_EVENTS).toLowerCase()
      const opacity = parseOpacity(styleOf(nodeIndex, STYLE_OPACITY))
      if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return false
      if (pointerEvents === 'none' || opacity <= 0.05) return false
      const box = boundsOf(nodeIndex)
      if (box === undefined) return false
      return box.width >= MIN_CLICKABLE_SIDE
        && box.height >= MIN_CLICKABLE_SIDE
        && box.width <= MAX_CLICKABLE_WIDTH
        && box.height <= MAX_CLICKABLE_HEIGHT
    }

    const isMultiClickableContainer = (nodeIndex: number): boolean => {
      const kids = childrenOf.get(nodeIndex)
      if (kids === undefined || kids.length < 2) return false
      let visibleCount = 0
      for (const kid of kids) {
        const box = boundsOf(kid)
        if (box === undefined || box.width < MIN_CLICKABLE_SIDE || box.height < MIN_CLICKABLE_SIDE) continue
        if (styleOf(kid, STYLE_DISPLAY).toLowerCase() === 'none' || styleOf(kid, STYLE_VISIBILITY).toLowerCase() === 'hidden') continue
        if (!isVisiblePointer(kid)) return false
        visibleCount += 1
      }
      return visibleCount >= 2
    }

    const candidateIndices: number[] = []
    for (let i = 0; i < backendIds.length; i += 1) {
      const backendNodeId = backendIds[i]
      if (typeof backendNodeId !== 'number') continue
      const tag = tagOf(i)
      if (tag === '' || tag.startsWith('#') || STRUCTURAL_CONTAINER_TAGS.has(tag)) continue
      if (isSemanticCached(i) || isDisabledOrHidden(attributes, strings, i)) continue
      if (!isVisiblePointer(i)) continue
      if (hasSemanticAncestor(i) || hasSemanticDescendant(i)) continue

      const parent = parentIndices[i] ?? -1
      const parentCursor = parent >= 0 ? styleOf(parent, STYLE_CURSOR).toLowerCase() : 'auto'
      const isBoundary = parentCursor !== 'pointer' || (parent >= 0 && isMultiClickableContainer(parent))
      if (!isBoundary) continue
      candidateIndices.push(i)
    }

    const candidateSet = new Set(candidateIndices)
    for (const i of candidateIndices) {
      if (result.size >= MAX_IMPLICIT_CLICKABLE) break
      // 容器自身所有可见子节点都是独立可点击控件时，把 ref 下沉给各个子节点而非外层包装。
      if (isMultiClickableContainer(i)) {
        const kids = childrenOf.get(i) ?? []
        if (kids.some(kid => candidateSet.has(kid))) continue
      }
      // 跳过已被外层非多控件候选覆盖的后代。
      let coveredByAncestor = false
      let cursor = parentIndices[i] ?? -1
      const seen = new Set<number>()
      while (cursor >= 0 && !seen.has(cursor)) {
        seen.add(cursor)
        if (candidateSet.has(cursor) && !isMultiClickableContainer(cursor)) {
          coveredByAncestor = true
          break
        }
        cursor = parentIndices[cursor] ?? -1
      }
      if (coveredByAncestor) continue
      const backendNodeId = backendIds[i]
      if (typeof backendNodeId === 'number') result.add(backendNodeId)
    }
  }

  return result
}
