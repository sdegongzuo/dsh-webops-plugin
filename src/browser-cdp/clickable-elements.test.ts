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

  it('忽略隐藏下拉菜单与隐藏操作按钮中的语义后代，保留外层工具栏按钮与图库卡片', () => {
    const snap = makeSnapshot([
      { id: 1, parent: -1, tag: 'BODY', bounds: [0, 0, 1280, 720] },
      // 工具栏「图片」按钮内含 display:none 的下拉菜单及隐藏的 a/input
      { id: 2, parent: 0, tag: 'DIV', bounds: [100, 10, 64, 32], styles: { cursor: 'pointer' } },
      { id: 3, parent: 1, tag: 'DIV', bounds: [100, 42, 120, 80], styles: { display: 'none' } },
      { id: 4, parent: 2, tag: 'A', attrs: { href: 'javascript:;' }, bounds: [100, 42, 120, 30] },
      { id: 5, parent: 2, tag: 'INPUT', attrs: { type: 'file' }, bounds: [100, 72, 120, 30] },
      // 图库卡片内含 visibility:hidden 的悬浮删除按钮
      { id: 6, parent: 0, tag: 'LI', bounds: [200, 100, 118, 140], styles: { cursor: 'pointer' } },
      { id: 7, parent: 5, tag: 'BUTTON', bounds: [290, 104, 24, 24], styles: { visibility: 'hidden' } },
      // 真正覆盖在按钮上的透明 file input 仍应阻止外层 div 成为隐式可点击节点
      { id: 8, parent: 0, tag: 'DIV', bounds: [400, 100, 100, 36], styles: { cursor: 'pointer' } },
      { id: 9, parent: 7, tag: 'INPUT', attrs: { type: 'file' }, bounds: [400, 100, 100, 36], styles: { opacity: '0' } },
    ])
    const ids = classifyImplicitClickableNodes(snap, 1)
    expect([...ids]).toEqual([2, 6])
  })
})
