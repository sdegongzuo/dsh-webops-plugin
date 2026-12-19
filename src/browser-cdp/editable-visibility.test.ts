import { describe, expect, it } from 'vitest'
import {
  EDITABLE_COMPUTED_STYLES,
  classifyHiddenEditableNodes,
  findEditableCandidateIds,
  isCollapsedClip,
  isCollapsedClipPath,
} from './editable-visibility.ts'
import type { AxNode } from './snapshot.ts'
import type { CaptureSnapshotResult } from './provider-session.ts'

function ax(partial: Partial<AxNode> & { nodeId: string }): AxNode {
  return { ignored: false, ...partial }
}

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
    for (const [k, v] of Object.entries(entry.attrs ?? {})) {
      pairs.push(intern(k), intern(v))
    }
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

describe('editable-visibility', () => {
  it('识别 clip / clip-path 裁剪折叠', () => {
    expect(isCollapsedClip('rect(0px, 0px, 0px, 0px)')).toBe(true)
    expect(isCollapsedClip('rect(0 1px 1px 0)')).toBe(true)
    expect(isCollapsedClip('auto')).toBe(false)
    expect(isCollapsedClip('rect(0px, 100px, 40px, 0px)')).toBe(false)

    expect(isCollapsedClipPath('inset(50%)')).toBe(true)
    expect(isCollapsedClipPath('inset(100% 0px 0px)')).toBe(true)
    expect(isCollapsedClipPath('inset(50% 0px)')).toBe(true)
    expect(isCollapsedClipPath('circle(0px at 50% 50%)')).toBe(true)
    expect(isCollapsedClipPath('none')).toBe(false)
    expect(isCollapsedClipPath('inset(10px)')).toBe(false)
  })

  it('findEditableCandidateIds 只收集 textbox/searchbox 与独立 focusable editable 宿主', () => {
    const ids = findEditableCandidateIds([
      ax({ nodeId: '1', role: { value: 'textbox' }, backendDOMNodeId: 1 }),
      ax({ nodeId: '2', role: { value: 'searchbox' }, backendDOMNodeId: 2 }),
      ax({ nodeId: '3', role: { value: 'button' }, backendDOMNodeId: 3 }),
      ax({ nodeId: '4', role: { value: 'checkbox' }, backendDOMNodeId: 4 }),
      ax({
        nodeId: '5',
        role: { value: 'generic' },
        backendDOMNodeId: 5,
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
      }),
      ax({
        nodeId: '6',
        role: { value: 'generic' },
        backendDOMNodeId: 6,
        properties: [{ name: 'editable', value: { value: 'richtext' } }],
      }),
      ax({
        nodeId: '7',
        role: { value: 'StaticText' },
        backendDOMNodeId: 7,
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
      }),
    ])
    expect([...ids].sort((a, b) => a - b)).toEqual([1, 2, 5])
  })

  it('综合属性、可见性、几何、交互性与上下文过滤辅助框，同时保留真实编辑器、小控件、上传、透明覆盖层和屏幕外可滚动控件', () => {
    const nodes: MockNode[] = [
      { id: 100, parent: -1, tag: 'BODY', bounds: [0, 0, 1280, 4000] },
      // 容器：B站简介结构（744x158 真实编辑器 + ql-clipboard + 4x4 opacity:0 辅助框）
      { id: 200, parent: 0, tag: 'DIV', bounds: [20, 200, 744, 180] },
      { id: 29, parent: 1, tag: 'DIV', attrs: { contenteditable: 'true' }, bounds: [20, 200, 744, 158] },
      { id: 33, parent: 1, tag: 'DIV', attrs: { contenteditable: 'true', tabindex: '-1' }, bounds: [-100000, 200, 1, 1], styles: { position: 'absolute' } },
      { id: 3, parent: 1, tag: 'INPUT', attrs: { type: 'text' }, bounds: [20, 358, 4, 4], styles: { opacity: '0', position: 'absolute' } },
      // 即使辅助框 opacity=1 且 position=relative，只要极小且与真实可见编辑器同容器仍判定隐藏
      { id: 4, parent: 1, tag: 'INPUT', attrs: { type: 'text' }, bounds: [20, 358, 4, 4], styles: { opacity: '1', position: 'relative' } },
      // sr-only clip 文本框
      { id: 6, parent: 0, tag: 'INPUT', attrs: { type: 'text' }, bounds: [0, 0, 9, 7], styles: { clip: 'rect(0px, 0px, 0px, 0px)' } },
      // clip-path 隐藏富文本
      { id: 24, parent: 0, tag: 'DIV', attrs: { contenteditable: 'true' }, bounds: [20, 400, 100, 40], styles: { 'clip-path': 'inset(50%)' } },
      // 零尺寸与 visibility:hidden 与无布局节点
      { id: 116, parent: 0, tag: 'DIV', attrs: { contenteditable: 'true' }, bounds: [20, 450, 0, 0] },
      { id: 114, parent: 0, tag: 'DIV', attrs: { contenteditable: 'true' }, bounds: [20, 450, 100, 40], styles: { visibility: 'hidden' } },
      { id: 112, parent: 0, tag: 'DIV', attrs: { contenteditable: 'true' } },
      // 祖先 opacity:0
      { id: 300, parent: 0, tag: 'DIV', bounds: [20, 500, 200, 40], styles: { opacity: '0' } },
      { id: 301, parent: 11, tag: 'INPUT', attrs: { type: 'text' }, bounds: [20, 500, 170, 22] },
      // 透明全尺寸覆盖代码编辑器（自身 opacity:0、父 opacity:1、pointer-events:auto）→ 保留！
      { id: 400, parent: 0, tag: 'TEXTAREA', bounds: [20, 600, 406, 126], styles: { opacity: '0', position: 'absolute', 'pointer-events': 'auto' } },
      // 正常小 OTP 输入框（36x38）→ 保留！
      { id: 5, parent: 0, tag: 'INPUT', attrs: { type: 'text', maxlength: '1' }, bounds: [20, 750, 36, 38] },
      // 1x1 隐藏文件上传框（永不过滤）→ 保留！
      { id: 99, parent: 0, tag: 'INPUT', attrs: { type: 'file' }, bounds: [20, 800, 1, 1], styles: { opacity: '0' } },
      // 屏幕外可滚动真实编辑器（正坐标 y=3135）→ 保留！
      { id: 103, parent: 0, tag: 'DIV', attrs: { contenteditable: 'true' }, bounds: [20, 3135, 402, 82] },
      // 独立极小可见输入框（无隐藏信号、无相邻大编辑器）→ 不按单一尺寸阈值盲杀！
      { id: 500, parent: 0, tag: 'INPUT', attrs: { type: 'text' }, bounds: [20, 900, 4, 4] },
    ]
    const candidates = new Set([29, 33, 3, 4, 6, 24, 116, 114, 112, 301, 400, 5, 99, 103, 500])
    const hidden = classifyHiddenEditableNodes(makeSnapshot(nodes), candidates, 1)

    expect(hidden.has(33)).toBe(true)
    expect(hidden.has(3)).toBe(true)
    expect(hidden.has(4)).toBe(true)
    expect(hidden.has(6)).toBe(true)
    expect(hidden.has(24)).toBe(true)
    expect(hidden.has(116)).toBe(true)
    expect(hidden.has(114)).toBe(true)
    expect(hidden.has(112)).toBe(true)
    expect(hidden.has(301)).toBe(true)

    expect(hidden.has(29)).toBe(false)
    expect(hidden.has(400)).toBe(false)
    expect(hidden.has(5)).toBe(false)
    expect(hidden.has(99)).toBe(false)
    expect(hidden.has(103)).toBe(false)
    expect(hidden.has(500)).toBe(false)
  })

  it('在 DPI=2 下按缩放比例换算设备像素为 CSS 像素', () => {
    const nodes: MockNode[] = [
      { id: 1, parent: -1, tag: 'BODY', bounds: [0, 0, 2560, 1600] },
      { id: 10, parent: 0, tag: 'DIV', bounds: [40, 400, 1488, 360] },
      { id: 29, parent: 1, tag: 'DIV', attrs: { contenteditable: 'true' }, bounds: [40, 400, 1488, 316] },
      // 4x4 CSS 在 DPR=2 下 bounds 为 8x8
      { id: 3, parent: 1, tag: 'INPUT', attrs: { type: 'text' }, bounds: [40, 716, 8, 8], styles: { opacity: '1', position: 'relative' } },
      // 36x38 CSS 在 DPR=2 下 bounds 为 72x76
      { id: 5, parent: 0, tag: 'INPUT', attrs: { type: 'text' }, bounds: [40, 1000, 72, 76] },
    ]
    const hidden = classifyHiddenEditableNodes(makeSnapshot(nodes), new Set([29, 3, 5]), 2)
    expect(hidden.has(3)).toBe(true)
    expect(hidden.has(29)).toBe(false)
    expect(hidden.has(5)).toBe(false)
  })
})
