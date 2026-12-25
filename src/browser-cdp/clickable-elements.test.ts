import { describe, expect, it } from 'vitest'
import { classifyImplicitClickableNodes } from './clickable-elements.ts'
import { EDITABLE_COMPUTED_STYLES } from './editable-visibility.ts'
import type { CaptureSnapshotResult } from './provider-session.ts'

interface MockNode {
  id: number
  parent: number
  tag: string
  attrs?: Record<string, string>
  bounds?: [number, number, number, number]
  styles?: Partial<Record<(typeof EDITABLE_COMPUTED_STYLES)[number], string>>
}

function makeSnapshot(nodes: readonly MockNode[]): CaptureSnapshotResult {
  const strings: string[] = []
  const intern = (value: string): number => {
    const idx = strings.indexOf(value)
    if (idx >= 0) return idx
    strings.push(value)
    return strings.length - 1
  }
  const backendNodeId: number[] = []
  const parentIndex: number[] = []
  const nodeName: number[] = []
  const attributes: number[][] = []
  const layoutNodeIndex: number[] = []
  const layoutBounds: number[][] = []
  const layoutStyles: number[][] = []

  nodes.forEach((entry, index) => {
    backendNodeId.push(entry.id)
    parentIndex.push(entry.parent)
    nodeName.push(intern(entry.tag))
    const pairs: number[] = []
    for (const [k, v] of Object.entries(entry.attrs ?? {})) pairs.push(intern(k), intern(v))
    attributes.push(pairs)
    if (entry.bounds !== undefined) {
      layoutNodeIndex.push(index)
      layoutBounds.push([...entry.bounds])
      const defaults: Record<(typeof EDITABLE_COMPUTED_STYLES)[number], string> = {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        clip: 'auto',
        'clip-path': 'none',
        position: 'static',
        overflow: 'visible',
        'pointer-events': 'auto',
        transform: 'none',
        'z-index': 'auto',
        cursor: 'auto',
      }
      layoutStyles.push(EDITABLE_COMPUTED_STYLES.map(key => intern(entry.styles?.[key] ?? defaults[key])))
    }
  })

  return {
    strings,
    documents: [{
      nodes: { backendNodeId, parentIndex, nodeName, attributes },
      layout: { nodeIndex: layoutNodeIndex, bounds: layoutBounds, styles: layoutStyles },
    }],
  }
}

describe('classifyImplicitClickableNodes', () => {
  it('识别 SKU 非语义边界并排除继承 cursor 的后代与 disabled 项', () => {
    const snap = makeSnapshot([
      { id: 1, parent: -1, tag: 'BODY', bounds: [0, 0, 1280, 720] },
      { id: 2, parent: 0, tag: 'DIV', bounds: [100, 100, 400, 100] },
      // SKU 1: outer div cursor:pointer, inner span inherits cursor:pointer
      { id: 3, parent: 1, tag: 'DIV', bounds: [100, 100, 120, 36], styles: { cursor: 'pointer' } },
      { id: 4, parent: 2, tag: 'SPAN', bounds: [110, 106, 60, 20], styles: { cursor: 'pointer' } },
      // SKU 2: disabled via data-disabled
      { id: 5, parent: 1, tag: 'DIV', attrs: { 'data-disabled': 'true' }, bounds: [240, 100, 120, 36], styles: { cursor: 'pointer' } },
      // SKU 3: disabled via cursor:not-allowed
      { id: 6, parent: 1, tag: 'DIV', bounds: [100, 150, 120, 36], styles: { cursor: 'not-allowed' } },
    ])
    const ids = classifyImplicitClickableNodes(snap, 1)
    expect([...ids]).toEqual([3])
  })

  it('将多按钮容器的 ref 下沉给各独立可点击兄弟（如 搜索 / 搜本店）', () => {
    const snap = makeSnapshot([
      { id: 1, parent: -1, tag: 'BODY', bounds: [0, 0, 1280, 720] },
      { id: 2, parent: 0, tag: 'DIV', bounds: [800, 50, 144, 36], styles: { cursor: 'pointer' } },
      { id: 3, parent: 1, tag: 'DIV', bounds: [800, 50, 72, 36], styles: { cursor: 'pointer' } },
      { id: 4, parent: 1, tag: 'DIV', bounds: [872, 50, 72, 36], styles: { cursor: 'pointer' } },
    ])
    const ids = classifyImplicitClickableNodes(snap, 1)
    expect([...ids]).toEqual([3, 4])
  })

  it('跳过原生交互元素内部或包含原生交互后代的包装节点', () => {
    const snap = makeSnapshot([
      { id: 1, parent: -1, tag: 'BODY', bounds: [0, 0, 1280, 720] },
      { id: 2, parent: 0, tag: 'A', attrs: { href: '/x' }, bounds: [10, 10, 100, 30], styles: { cursor: 'pointer' } },
      { id: 3, parent: 1, tag: 'DIV', bounds: [10, 10, 80, 24], styles: { cursor: 'pointer' } },
      { id: 4, parent: 0, tag: 'DIV', bounds: [200, 10, 140, 40], styles: { cursor: 'pointer' } },
      { id: 5, parent: 3, tag: 'BUTTON', bounds: [210, 15, 60, 28], styles: { cursor: 'pointer' } },
    ])
    const ids = classifyImplicitClickableNodes(snap, 1)
    expect([...ids]).toEqual([])
  })

  it('忽略超大卡片、过小装饰点与隐藏/不可点击节点', () => {
    const snap = makeSnapshot([
      { id: 1, parent: -1, tag: 'BODY', bounds: [0, 0, 1280, 720] },
      { id: 2, parent: 0, tag: 'DIV', bounds: [0, 0, 1000, 120], styles: { cursor: 'pointer' } },
      { id: 3, parent: 0, tag: 'DIV', bounds: [0, 0, 8, 8], styles: { cursor: 'pointer' } },
      { id: 4, parent: 0, tag: 'DIV', bounds: [20, 20, 80, 30], styles: { cursor: 'pointer', 'pointer-events': 'none' } },
      { id: 5, parent: 0, tag: 'DIV', bounds: [120, 20, 80, 30], styles: { cursor: 'pointer', opacity: '0' } },
    ])
    const ids = classifyImplicitClickableNodes(snap, 1)
    expect([...ids]).toEqual([])
  })
})
