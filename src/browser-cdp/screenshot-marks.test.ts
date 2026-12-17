import { describe, expect, it } from 'vitest'
import { decodeRgbaPng, encodeRgbaPng, paintMarkNumbers } from './png-image.ts'
import { layoutDrift, pixelScale, selectMarks, type MarkCandidate } from './screenshot-marks.ts'

const view = { width: 200, height: 100 }
const button = (patch: Partial<MarkCandidate> = {}): MarkCandidate => ({
  ref: 'e1', role: 'button', name: 'Go', anchor: false, x: 10, y: 10, width: 40, height: 20, occluded: false, ...patch,
})

describe('screenshot marks', () => {
  it('skips read-only anchors, occluded and offscreen controls, and caps the rest', () => {
    const many = Array.from({ length: 14 }, (_, index) => button({ ref: `e${index + 1}`, x: 4 }))
    const selected = selectMarks([
      button({ ref: 'h1', role: 'heading', name: 'Title', anchor: true }),
      button({ ref: 'hidden', occluded: true }),
      button({ ref: 'away', x: 400 }),
      ...many,
    ], view)
    expect(selected.anchorsSkipped).toBe(1)
    expect(selected.marks).toHaveLength(12)
    expect(selected.marks.some(mark => mark.ref === 'h1' || mark.ref === 'hidden' || mark.ref === 'away')).toBe(false)
    expect(selected.omitted).toBe(2)
    expect(selected.marks[0]).toMatchObject({ n: 1, ref: 'e1' })
  })

  it('discards the map when the document, scroll, viewport or boxes move', () => {
    const stamp = { url: 'https://lab/page?q=1', scrollX: 0, scrollY: 0, width: 800, height: 600, scale: 1 }
    const box = [{ ref: 'e1', x: 10, y: 10, width: 20, height: 20 }]
    expect(layoutDrift(stamp, { ...stamp, url: 'https://lab/page?q=2' }, box, box)).toBeUndefined()
    expect(layoutDrift(stamp, { ...stamp, url: 'https://lab/other' }, box, box)).toBe('document')
    expect(layoutDrift(stamp, { ...stamp, scrollY: 40 }, box, box)).toBe('scroll')
    expect(layoutDrift(stamp, { ...stamp, scale: 1.25 }, box, box)).toBe('viewport')
    expect(layoutDrift(stamp, stamp, box, [{ ...box[0]!, y: 30 }])).toBe('layout')
    expect(pixelScale(1000, 750, 800, 600, 1.25)).toBeCloseTo(1.25)
    expect(pixelScale(1600, 900, 800, 450, 1)).toBeCloseTo(2)
    expect(pixelScale(640, 480, 1280, 720, 1)).toBeUndefined()
  })

  it('paints numbers on a copy and leaves the source bytes unchanged', () => {
    const rgba = new Uint8Array(20 * 16 * 4).fill(240)
    const source = encodeRgbaPng(20, 16, rgba)
    const copy = Uint8Array.from(source)
    const painted = paintMarkNumbers(source, [{ n: 1, x: 1, y: 1 }])
    expect(source).toEqual(copy)
    const image = decodeRgbaPng(painted)
    expect(image.rgba[0]).toBe(240)
    expect(image.rgba[(1 * 20 + 1) * 4]).toBe(16)
  })
})
