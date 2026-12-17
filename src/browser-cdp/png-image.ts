/** 在 PNG 副本上画编号。不改页面。只接受 8 位、非隔行的 RGB/RGBA。 */

import { deflateSync, inflateSync } from 'node:zlib'

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const DIGITS = [
  ['111', '101', '101', '101', '111'],
  ['010', '110', '010', '010', '111'],
  ['111', '001', '111', '100', '111'],
  ['111', '001', '111', '001', '111'],
  ['101', '101', '111', '001', '001'],
  ['111', '100', '111', '001', '111'],
  ['111', '100', '111', '101', '111'],
  ['111', '001', '001', '001', '001'],
  ['111', '101', '111', '101', '111'],
  ['111', '101', '111', '001', '111'],
]

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (~crc) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  const name = new TextEncoder().encode(type)
  out.set(name, 4)
  out.set(data, 8)
  const covered = out.subarray(4, 8 + data.length)
  view.setUint32(8 + data.length, crc32(covered))
  return out
}

export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4
  const raw = new Uint8Array((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1)
    raw[start] = 0
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), start + 1)
  }
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 6
  const body = chunk('IDAT', deflateSync(raw))
  const head = chunk('IHDR', ihdr)
  const end = chunk('IEND', new Uint8Array())
  const out = new Uint8Array(SIGNATURE.length + head.length + body.length + end.length)
  out.set(SIGNATURE, 0)
  out.set(head, SIGNATURE.length)
  out.set(body, SIGNATURE.length + head.length)
  out.set(end, SIGNATURE.length + head.length + body.length)
  return out
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft
  const dl = Math.abs(estimate - left)
  const du = Math.abs(estimate - up)
  const dlu = Math.abs(estimate - upLeft)
  if (dl <= du && dl <= dlu) return left
  return du <= dlu ? up : upLeft
}

export function decodeRgbaPng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (SIGNATURE.some((byte, index) => bytes[index] !== byte)) throw new Error('not a png')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let color = 0
  const idat: Uint8Array[] = []
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset)
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!)
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = view.getUint32(offset + 8)
      height = view.getUint32(offset + 12)
      if (bytes[offset + 16] !== 8 || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0) throw new Error('unsupported png')
      color = bytes[offset + 17]!
      if (color !== 2 && color !== 6) throw new Error('unsupported png')
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    offset += 12 + length
  }
  const channels = color === 6 ? 4 : 3
  const compressed = new Uint8Array(idat.reduce((sum, part) => sum + part.length, 0))
  let cursor = 0
  for (const part of idat) { compressed.set(part, cursor); cursor += part.length }
  const raw = inflateSync(compressed)
  const stride = width * channels
  const rgba = new Uint8Array(width * height * 4)
  let source = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[source]!
    source += 1
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? raw[source - channels]! : 0
      const upIndex = source - stride - 1
      const up = y > 0 ? raw[upIndex]! : 0
      const upLeft = y > 0 && x >= channels ? raw[upIndex - channels]! : 0
      const value = raw[source]!
      const decoded = filter === 1 ? (value + left) & 255
        : filter === 2 ? (value + up) & 255
          : filter === 3 ? (value + Math.floor((left + up) / 2)) & 255
            : filter === 4 ? (value + paeth(left, up, upLeft)) & 255
              : value
      raw[source] = decoded
      source += 1
    }
    const row = raw.subarray(source - stride, source)
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4
      if (channels === 4) rgba.set(row.subarray(x * 4, x * 4 + 4), at)
      else {
        rgba.set(row.subarray(x * 3, x * 3 + 3), at)
        rgba[at + 3] = 255
      }
    }
  }
  return { width, height, rgba }
}

function fill(rgba: Uint8Array, width: number, height: number, x: number, y: number, w: number, h: number, color: readonly [number, number, number, number]): void {
  for (let row = y; row < y + h; row += 1) {
    if (row < 0 || row >= height) continue
    for (let col = x; col < x + w; col += 1) {
      if (col < 0 || col >= width) continue
      rgba.set(color, (row * width + col) * 4)
    }
  }
}

export function paintMarkNumbers(png: Uint8Array, marks: readonly { n: number; x: number; y: number }[]): Uint8Array {
  const image = decodeRgbaPng(png)
  for (const mark of marks) {
    const text = String(mark.n)
    const badgeWidth = 4 + text.length * 8
    const originX = Math.max(0, Math.min(image.width - badgeWidth, Math.round(mark.x)))
    const originY = Math.max(0, Math.min(image.height - 12, Math.round(mark.y)))
    fill(image.rgba, image.width, image.height, originX, originY, badgeWidth, 12, [16, 42, 110, 255])
    for (let index = 0; index < text.length; index += 1) {
      const glyph = DIGITS[Number(text[index])] ?? DIGITS[0]!
      glyph.forEach((line, row) => {
        for (let col = 0; col < line.length; col += 1) {
          if (line[col] !== '1') continue
          fill(image.rgba, image.width, image.height, originX + 2 + index * 8 + col * 2, originY + 1 + row * 2, 2, 2, [255, 255, 255, 255])
        }
      })
    }
  }
  return encodeRgbaPng(image.width, image.height, image.rgba)
}
