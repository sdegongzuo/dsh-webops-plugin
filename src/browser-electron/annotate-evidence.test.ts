import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const {
  computeClipCropRect,
  maskSensitiveRectsInBitmap,
  compareFrames,
  captureAnnotationEvidence,
  reconcileBatchEvidence,
} = nodeRequire('./annotate-evidence.cjs') as {
  computeClipCropRect: (
    clip: { x: number; y: number; width: number; height: number },
    scrollX: number,
    scrollY: number,
    ratio: number,
    imageSize: { width: number; height: number },
  ) => { ok: true; rect: { x: number; y: number; width: number; height: number } } | { ok: false; reason: string }
  maskSensitiveRectsInBitmap: (
    bitmap: Buffer,
    width: number,
    height: number,
    rects: { x: number; y: number; width: number; height: number }[],
    clip: { x: number; y: number; width: number; height: number },
    ratio: number,
  ) => { bitmap: Buffer; maskedCount: number }
  compareFrames: (
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ) => 'stale-navigation' | 'stale-scroll' | 'stale-zoom' | null
  captureAnnotationEvidence: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  reconcileBatchEvidence: (
    items: Record<string, unknown>[],
    currentFrame: Record<string, unknown> | null,
  ) => { items: Record<string, unknown>[]; rejectedCount: number; reasons: string[] }
}

function makeFakeNativeImage(width: number, height: number, initialRgba = [0x11, 0x22, 0x33, 0xff]) {
  const bytes = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    bytes[i * 4] = initialRgba[0]!
    bytes[i * 4 + 1] = initialRgba[1]!
    bytes[i * 4 + 2] = initialRgba[2]!
    bytes[i * 4 + 3] = initialRgba[3]!
  }
  const makeImage = (buf: Buffer) => ({
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.from(buf),
    toPNG: () => Buffer.from(`png:${buf.subarray(0, 8).toString('hex')}`),
  })
  return {
    createFromBuffer: vi.fn(() => makeImage(bytes)),
    createFromBitmap: vi.fn((buf: Buffer) => makeImage(buf)),
  }
}

describe('annotate-evidence', () => {
  it('maps scrolled viewport clip into document pixel coordinates with dpr=2 and rejects out-of-bounds', () => {
    const ok = computeClipCropRect(
      { x: 10, y: 20, width: 50, height: 30 },
      120,
      400,
      2,
      { width: 2000, height: 2000 },
    )
    expect(ok).toEqual({ ok: true, rect: { x: 260, y: 840, width: 100, height: 60 } })

    const outOfBounds = computeClipCropRect(
      { x: 10, y: 900, width: 50, height: 30 },
      120,
      400,
      2,
      { width: 2000, height: 2000 },
    )
    expect(outOfBounds.ok).toBe(false)

    const badRatio = computeClipCropRect(
      { x: 0, y: 0, width: 10, height: 10 },
      0,
      0,
      0,
      { width: 100, height: 100 },
    )
    expect(badRatio.ok).toBe(false)
  })

  it('masks sensitive rect pixels to opaque dark gray BGRA and preserves outside pixels', () => {
    const width = 10
    const height = 10
    const bitmap = Buffer.alloc(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      bitmap[i * 4] = 0xaa // B
      bitmap[i * 4 + 1] = 0xbb // G
      bitmap[i * 4 + 2] = 0xcc // R
      bitmap[i * 4 + 3] = 0xff // A
    }
    const { bitmap: masked, maskedCount } = maskSensitiveRectsInBitmap(
      bitmap,
      width,
      height,
      [{ x: 12, y: 22, width: 2, height: 2 }],
      { x: 10, y: 20, width: 5, height: 5 },
      2,
    )
    expect(maskedCount).toBe(1)
    // Inside sensitive rect: CSS [2,4)x[2,4) -> px [4,8)x[4,8)
    const insideOff = (5 * width + 5) * 4
    expect([masked[insideOff], masked[insideOff + 1], masked[insideOff + 2], masked[insideOff + 3]]).toEqual([0x30, 0x30, 0x30, 0xff])
    // Outside sensitive rect: px (0, 0) untouched
    expect([masked[0], masked[1], masked[2], masked[3]]).toEqual([0xaa, 0xbb, 0xcc, 0xff])
    // Original buffer not mutated
    expect([bitmap[insideOff], bitmap[insideOff + 1], bitmap[insideOff + 2], bitmap[insideOff + 3]]).toEqual([0xaa, 0xbb, 0xcc, 0xff])
  })

  it('captures same-frame evidence with masking, marks, and local AX', async () => {
    const frame = {
      url: 'https://example.com/form?token=secret1',
      scrollX: 0,
      scrollY: 120,
      dpr: 2,
      timeOrigin: 1000,
    }
    let evalCount = 0
    const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        evalCount += 1
        const expr = String(params?.expression ?? '')
        if (expr.includes('sensitiveRects')) {
          return {
            result: {
              value: {
                box: { x: 10, y: 20, width: 100, height: 40 },
                viewport: { width: 1280, height: 720 },
                sensitiveRects: [{ x: 15, y: 25, width: 20, height: 10 }],
                isCanvas: false,
                isCrossOriginIframe: false,
                occluded: false,
              },
            },
          }
        }
        return { result: { value: frame } }
      }
      if (method === 'DOM.getNodeForLocation') {
        return { backendNodeId: 101 }
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', backendDOMNodeId: 101, role: { value: 'button' }, name: { value: 'Submit Bearer tok123' }, childIds: ['2'] },
            { nodeId: '2', backendDOMNodeId: 102, role: { value: 'StaticText' }, name: { value: 'Confirm' }, childIds: [] },
            { nodeId: '3', backendDOMNodeId: 999, role: { value: 'button' }, name: { value: 'FarAway' }, childIds: [] },
          ],
        }
      }
      throw new Error(`unexpected CDP: ${method}`)
    })
    const fakeImg = makeFakeNativeImage(200, 80)
    const captureScreenshot = vi.fn(async () => ({ data: Buffer.from('raw-png').toString('base64'), width: 200, height: 80 }))

    const result = await captureAnnotationEvidence({
      tabId: 't1',
      index: 3,
      navigationSeq: 2,
      item: {
        id: 'ann-1',
        comment: 'check submit',
        target: { kind: 'element', tag: 'button', selector: '#submit', box: { x: 10, y: 20, width: 100, height: 40 }, x: 60, y: 40 },
      },
      captureScreenshot,
      debugger: { sendCommand },
      nativeImage: fakeImg,
    })

    expect(evalCount).toBeGreaterThanOrEqual(3)
    expect(result.evidenceStatus).toEqual({ status: 'ok' })
    expect(fakeImg.createFromBitmap).toHaveBeenCalledTimes(1)
    const image = result.image as { marks: unknown[]; frame: Record<string, unknown>; width: number; height: number; data: string }
    expect(image.marks).toEqual([{ id: 'ann-1', index: 3, box: { x: 10, y: 20, width: 100, height: 40 } }])
    expect(image.width).toBe(200)
    expect(image.height).toBe(80)
    expect(String(image.frame.url)).not.toContain('secret1')
    expect(String(result.ax)).toContain('Submit Bearer [redacted]')
    expect(String(result.ax)).toContain('Confirm')
    expect(String(result.ax)).not.toContain('FarAway')
    expect(String(result.ax)).not.toContain('tok123')
  })

  it('reports unavailable for canvas and cross-origin-iframe without fabricating AX', async () => {
    for (const kind of ['canvas', 'cross-origin-iframe'] as const) {
      const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '')
          if (expr.includes('sensitiveRects')) {
            return {
              result: {
                value: {
                  box: { x: 0, y: 0, width: 100, height: 100 },
                  viewport: { width: 800, height: 600 },
                  sensitiveRects: [],
                  isCanvas: kind === 'canvas',
                  isCrossOriginIframe: kind === 'cross-origin-iframe',
                  occluded: false,
                },
              },
            }
          }
          return { result: { value: { url: 'https://example.com/', scrollX: 0, scrollY: 0, dpr: 1, timeOrigin: 100 } } }
        }
        throw new Error(`should not call ${method} for ${kind}`)
      })
      const captureScreenshot = vi.fn()
      const res = await captureAnnotationEvidence({
        tabId: 't1',
        index: 1,
        item: {
          id: `ann-${kind}`,
          target: { kind: kind === 'canvas' ? 'canvas' : 'iframe', tag: kind === 'canvas' ? 'canvas' : 'iframe', selector: '#x', box: { x: 0, y: 0, width: 100, height: 100 }, x: 10, y: 10 },
        },
        captureScreenshot,
        debugger: { sendCommand },
        nativeImage: makeFakeNativeImage(100, 100),
      })
      expect(res.image).toBeUndefined()
      expect(res.ax).toBeUndefined()
      expect(res.evidenceStatus).toEqual({ status: 'unavailable', reason: kind })
      expect(captureScreenshot).not.toHaveBeenCalled()
    }
  })

  it('discards captured evidence when navigation, scroll, or zoom changes mid-capture', async () => {
    const base = { url: 'https://example.com/a', scrollX: 0, scrollY: 100, dpr: 1, timeOrigin: 500 }
    const cases = [
      { after: { ...base, url: 'https://example.com/b', timeOrigin: 600 }, reason: 'stale-navigation' },
      { after: { ...base, scrollY: 220 }, reason: 'stale-scroll' },
      { after: { ...base, dpr: 2 }, reason: 'stale-zoom' },
    ] as const
    for (const c of cases) {
      let frameRead = 0
      const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '')
          if (expr.includes('sensitiveRects')) {
            return {
              result: {
                value: {
                  box: { x: 10, y: 20, width: 50, height: 30 },
                  viewport: { width: 800, height: 600 },
                  sensitiveRects: [],
                  isCanvas: false,
                  isCrossOriginIframe: false,
                  occluded: false,
                },
              },
            }
          }
          frameRead += 1
          return { result: { value: frameRead === 1 ? base : c.after } }
        }
        return {}
      })
      const res = await captureAnnotationEvidence({
        tabId: 't1',
        index: 1,
        item: { id: 'a1', target: { kind: 'element', tag: 'div', selector: '#d', box: { x: 10, y: 20, width: 50, height: 30 }, x: 20, y: 30 } },
        captureScreenshot: vi.fn(async () => ({ data: Buffer.from('x').toString('base64'), width: 50, height: 30 })),
        debugger: { sendCommand },
        nativeImage: makeFakeNativeImage(50, 30),
      })
      expect(res.image, c.reason).toBeUndefined()
      expect(res.ax, c.reason).toBeUndefined()
      expect(res.evidenceStatus, c.reason).toEqual({ status: 'rejected', reason: c.reason })
    }
  })

  it('reconciles batch evidence before submit and rejects stale items cleanly', () => {
    const baseFrame = { tabId: 't1', documentId: 'n1:500:abc', url: 'https://example.com/a', scrollX: 0, scrollY: 100, dpr: 1 }
    expect(compareFrames(baseFrame, baseFrame)).toBeNull()
    expect(compareFrames(baseFrame, { ...baseFrame, documentId: 'n2:600:def' })).toBe('stale-navigation')
    expect(compareFrames(baseFrame, { ...baseFrame, scrollY: 300 })).toBe('stale-scroll')
    expect(compareFrames(baseFrame, { ...baseFrame, dpr: 1.5 })).toBe('stale-zoom')

    const items = [
      { id: 'fresh', comment: 'ok', frame: baseFrame, image: { data: 'QUJD' }, ax: 'button "A"', evidenceStatus: { status: 'ok' } },
      { id: 'nav', comment: 'old nav', frame: { ...baseFrame, documentId: 'n0:100:old' }, image: { data: 'QUJD' }, ax: 'old', evidenceStatus: { status: 'ok' } },
      { id: 'scr', comment: 'old scroll', frame: { ...baseFrame, scrollY: 0 }, image: { data: 'QUJD' }, ax: 'old', evidenceStatus: { status: 'ok' } },
      { id: 'plain', comment: 'no frame' },
    ]
    const out = reconcileBatchEvidence(items, baseFrame)
    expect(out.rejectedCount).toBe(2)
    expect(out.items[0]?.image).toBeDefined()
    expect(out.items[1]?.image).toBeUndefined()
    expect(out.items[1]?.ax).toBeUndefined()
    expect(out.items[1]?.evidenceStatus).toEqual({ status: 'rejected', reason: 'stale-navigation' })
    expect(out.items[2]?.image).toBeUndefined()
    expect(out.items[2]?.evidenceStatus).toEqual({ status: 'rejected', reason: 'stale-scroll' })
    expect(out.items[3]).toEqual({ id: 'plain', comment: 'no frame' })
  })
})
