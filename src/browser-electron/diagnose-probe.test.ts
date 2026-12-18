import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { resolvePick } from '../browser/pick-target.ts'

const { probeTab, describePick } = createRequire(import.meta.url)('./diagnose-probe.cjs') as {
  probeTab: (send?: (method: string, params: Record<string, unknown>) => Promise<unknown>) => Promise<{ caps: Record<string, string> }>
  describePick: (send: (method: string, params: Record<string, unknown>) => Promise<unknown>, x: number, y: number) => Promise<{ ok: boolean; reason?: string; backendNodeId?: number }>
}

describe('diagnose probe', () => {
  it('能力探测丢掉页面树和截图像素', async () => {
    const seen: string[] = []
    const probe = await probeTab(async (method) => {
      seen.push(method)
      if (method === 'Runtime.evaluate') return { result: { value: 1 } }
      if (method === 'Accessibility.getFullAXTree') return { nodes: [{ name: 'secret page', url: 'https://user:pw@example.com/a' }] }
      if (method === 'Page.captureScreenshot') return { data: 'PNGDATA-SECRET' }
      return {}
    })
    expect(probe.caps).toMatchObject({ cdp: 'ok', page: 'ok', ax: 'ok', screenshot: 'ok', network: 'ok' })
    expect(JSON.stringify(probe)).not.toContain('secret')
    expect(JSON.stringify(probe)).not.toContain('PNGDATA')
    expect(seen).toContain('Network.disable')
  })

  it('没有调试器时五项都保持未测', async () => {
    const probe = await probeTab(undefined)
    expect(probe.caps).toEqual({ cdp: '未测', page: '未测', ax: '未测', screenshot: '未测', network: '未测' })
  })

  it('点选遇到 iframe、shadow、canvas 时不返回节点号', async () => {
    const iframe = await describePick(async (method) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'iframe' } }
      throw new Error('should not ask for a node')
    }, 4, 5)
    expect(iframe).toEqual({ ok: false, reason: 'iframe' })
    const shadow = await describePick(async () => ({ result: { value: 'shadow' } }), 1, 1)
    expect(shadow.reason).toBe('shadow')
    expect(shadow.backendNodeId).toBeUndefined()
  })
})

describe('resolve pick', () => {
  const button = { ref: 'e2', role: 'button', name: 'Go', backendNodeId: 9 }

  it('只接受当前快照里的可操作 ref', () => {
    expect(resolvePick({ ok: true, backendNodeId: 9, nodeName: 'BUTTON' }, button)).toEqual({ ok: true, ref: 'e2', role: 'button', name: 'Go' })
    expect(resolvePick({ ok: true, backendNodeId: 7, nodeName: 'H1' }, { ...button, ref: 'e1', anchor: true, backendNodeId: 7 }).ok).toBe(false)
    expect(resolvePick({ ok: true, backendNodeId: 9, nodeName: 'BUTTON' }, undefined)).toEqual({ ok: false, reason: 'unmapped' })
    expect(resolvePick({ ok: false, reason: 'canvas' }, button)).toEqual({ ok: false, reason: 'canvas' })
  })
})
