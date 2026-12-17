/**
 * 视口标注的选择与漂移判断。编号只给可操作、可见、未被挡住的 ref。
 */

import { paintMarkNumbers } from './png-image.ts'

export const MARK_LIMIT = 12

export interface MarkCandidate {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly anchor: boolean
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly occluded: boolean
}

export interface MarkChoice {
  readonly n: number
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ViewStamp {
  readonly url: string
  readonly scrollX: number
  readonly scrollY: number
  readonly width: number
  readonly height: number
  readonly scale: number
}

export function selectMarks(
  candidates: readonly MarkCandidate[],
  viewport: { width: number; height: number },
): { marks: MarkChoice[]; omitted: number; anchorsSkipped: number } {
  let anchorsSkipped = 0
  const eligible: MarkCandidate[] = []
  for (const candidate of candidates) {
    if (candidate.anchor) { anchorsSkipped += 1; continue }
    if (candidate.occluded || candidate.width <= 0 || candidate.height <= 0) continue
    const intersects = candidate.x < viewport.width && candidate.y < viewport.height
      && candidate.x + candidate.width > 0 && candidate.y + candidate.height > 0
    if (!intersects) continue
    eligible.push(candidate)
  }
  const chosen = eligible.slice(0, MARK_LIMIT)
  return {
    marks: chosen.map((candidate, index) => ({
      n: index + 1,
      ref: candidate.ref,
      role: candidate.role,
      name: candidate.name,
      x: candidate.x,
      y: candidate.y,
      width: candidate.width,
      height: candidate.height,
    })),
    omitted: eligible.length - chosen.length,
    anchorsSkipped,
  }
}

function documentKey(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return url
  }
}

export function layoutDrift(
  before: ViewStamp,
  after: ViewStamp,
  beforeBoxes: readonly { ref: string; x: number; y: number; width: number; height: number }[],
  afterBoxes: readonly { ref: string; x: number; y: number; width: number; height: number }[],
): 'document' | 'scroll' | 'viewport' | 'layout' | undefined {
  if (documentKey(before.url) !== documentKey(after.url)) return 'document'
  if (Math.abs(before.scrollX - after.scrollX) > 1 || Math.abs(before.scrollY - after.scrollY) > 1) return 'scroll'
  if (Math.abs(before.width - after.width) > 1 || Math.abs(before.height - after.height) > 1 || Math.abs(before.scale - after.scale) > 0.01) {
    return 'viewport'
  }
  for (const box of beforeBoxes) {
    const next = afterBoxes.find(candidate => candidate.ref === box.ref)
    if (next === undefined) return 'layout'
    if (Math.abs(next.x - box.x) > 2 || Math.abs(next.y - box.y) > 2
      || Math.abs(next.width - box.width) > 2 || Math.abs(next.height - box.height) > 2) return 'layout'
  }
  return undefined
}

export function paintReadyMarks(png: Uint8Array, marks: readonly { n: number; x: number; y: number }[], scale: number): Uint8Array {
  return paintMarkNumbers(png, marks.map(mark => ({ n: mark.n, x: mark.x * scale, y: mark.y * scale })))
}

export function pixelScale(imageWidth: number, imageHeight: number, viewportWidth: number, viewportHeight: number, reportedScale: number): number | undefined {
  if (!(viewportWidth > 0) || !(viewportHeight > 0) || !(imageWidth > 0) || !(imageHeight > 0)) return undefined
  const widthScale = imageWidth / viewportWidth
  const heightScale = imageHeight / viewportHeight
  if (Math.abs(widthScale - heightScale) > 0.05) return undefined
  if (reportedScale > 0 && Math.abs(widthScale - reportedScale) > 0.05 && Math.abs(reportedScale - 1) > 0.05) return undefined
  return widthScale
}

export const MARK_BOX_FUNCTION = `function () {
  const mark = '__dshMarkBox';
  const rect = this.getBoundingClientRect();
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let top = null;
  try { top = document.elementFromPoint(Math.round(cx), Math.round(cy)); } catch (e) { top = null; }
  const occluded = top !== null && top !== this && !this.contains(top);
  return { mark, x: rect.x, y: rect.y, width: rect.width, height: rect.height, occluded,
    viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
}`

export function parseMarkBox(value: unknown): { x: number; y: number; width: number; height: number; occluded: boolean } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (record['mark'] !== '__dshMarkBox') return undefined
  const x = record['x']
  const y = record['y']
  const width = record['width']
  const height = record['height']
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return undefined
  return { x, y, width, height, occluded: record['occluded'] === true }
}
