import { describe, expect, it } from 'vitest'
import { frameAddress, graftFrames, type CollectedFrame } from './frame-snapshot.ts'
import { buildOutline, DEFAULT_SNAPSHOT_LIMITS, type AxNode } from './snapshot.ts'

function ax(nodes: AxNode[]): AxNode[] {
  return nodes
}

describe('frameAddress', () => {
  it('保留 hash，因为框内 pushState 经常只改它', () => {
    expect(frameAddress('http://127.0.0.1:9/iframe/push-inner')).not.toBe(frameAddress('http://127.0.0.1:9/iframe/push-inner#next'))
    expect(frameAddress('http://127.0.0.1:9/a')).toBe(frameAddress('http://127.0.0.1:9/a'))
  })
})

describe('graftFrames', () => {
  it('把子 frame 的按钮插到对应 iframe 下面，并带上 frame 身份', () => {
    const parent = buildOutline(ax([
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'] },
      { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: '保存' }, backendDOMNodeId: 8, childIds: [] },
      { nodeId: '3', parentId: '1', role: { value: 'Iframe' }, name: { value: '甲框' }, backendDOMNodeId: 9, childIds: [] },
    ]))
    const frame: CollectedFrame = {
      id: 'frame-a',
      parentId: 'main',
      loaderId: 'loader-a',
      url: 'http://127.0.0.1/a',
      depth: 1,
      ownerBackendNodeId: 9,
      rootOwnerBackendNodeId: 9,
      nodes: [
        { nodeId: 'c1', role: { value: 'RootWebArea' }, childIds: ['c2'] },
        { nodeId: 'c2', parentId: 'c1', role: { value: 'button' }, name: { value: '保存' }, backendDOMNodeId: 40, childIds: [] },
      ],
    }
    const grafted = graftFrames(parent, [frame], DEFAULT_SNAPSHOT_LIMITS, 2)
    const button = grafted.rows.find(row => row.backendNodeId === 40)
    expect(button?.frameId).toBe('frame-a')
    expect(button?.frameLoaderId).toBe('loader-a')
    expect(button?.frameUrl).toBe('http://127.0.0.1/a')
    expect(button?.rootOwnerBackendNodeId).toBe(9)
    expect(button?.ancestorPath?.startsWith('frame:frame-a>')).toBe(true)
    const iframeAt = grafted.lines.findIndex(line => line.backendNodeId === 9)
    const childAt = grafted.lines.findIndex(line => line.text.includes('保存') && line.backendNodeId === 40)
    expect(iframeAt).toBeGreaterThanOrEqual(0)
    expect(grafted.lines[iframeAt]?.text).toBe('iframe "甲框" frame_id=frame-a http://127.0.0.1/a')
    expect(grafted.lines.filter(line => line.text.includes('frame_id=frame-a'))).toHaveLength(1)
    expect(grafted.lines.filter(line => line.text.startsWith('iframe'))).toHaveLength(1)
    expect(childAt).toBeGreaterThan(iframeAt)
    expect(grafted.lines.at(-1)?.text).toContain('未展开')
  })

  it('找不到父 iframe 行时仍补充独立 frame_id 行', () => {
    const parent = buildOutline(ax([
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
      { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: '关闭' }, backendDOMNodeId: 8, childIds: [] },
    ]))
    const frame: CollectedFrame = {
      id: 'frame-orphan',
      parentId: 'main',
      loaderId: 'loader-o',
      url: 'http://127.0.0.1/orphan',
      depth: 1,
      nodes: [
        { nodeId: 'c1', role: { value: 'RootWebArea' }, childIds: ['c2'] },
        { nodeId: 'c2', parentId: 'c1', role: { value: 'heading' }, name: { value: '只读审计' }, backendDOMNodeId: 41, childIds: [] },
      ],
    }
    const grafted = graftFrames(parent, [frame], DEFAULT_SNAPSHOT_LIMITS, 0)
    expect(grafted.lines.some(line => line.text === 'iframe frame_id=frame-orphan http://127.0.0.1/orphan')).toBe(true)
  })
})
