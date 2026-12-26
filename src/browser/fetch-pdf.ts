import { Buffer } from 'node:buffer'
import { inflateRawSync, inflateSync } from 'node:zlib'
import type { BrowserFetchPdfInfo, BrowserFetchPdfPage } from './fetch-types.ts'

const DEFAULT_MAX_STREAM_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_TOTAL_INFLATED_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_OBJECTS = 10_000
const DEFAULT_MAX_PAGES = 500
const DEFAULT_MAX_DEPTH = 32
const MAX_STACK_SIZE = 1024
const MAX_CMAP_ARRAY_ITEMS = 65_536

export interface ExtractPdfOptions {
  readonly truncated?: boolean | undefined
  readonly signal?: AbortSignal | undefined
  readonly maxStreamBytes?: number | undefined
  readonly maxTotalInflatedBytes?: number | undefined
  readonly maxObjects?: number | undefined
  readonly maxPages?: number | undefined
  readonly maxDepth?: number | undefined
}

type PdfRef = { readonly kind: 'ref'; readonly num: number; readonly gen: number }
type PdfName = { readonly kind: 'name'; readonly value: string }
type PdfStr = { readonly kind: 'string'; readonly bytes: Uint8Array }
type PdfDict = { readonly kind: 'dict'; readonly map: Map<string, PdfValue> }
type PdfArr = { readonly kind: 'array'; readonly items: PdfValue[] }
type PdfValue = null | boolean | number | PdfRef | PdfName | PdfStr | PdfDict | PdfArr

interface PdfObject {
  readonly num: number
  readonly gen: number
  readonly value: PdfValue
  readonly stream?: { readonly start: number; readonly end: number }
}

interface CMapRange {
  readonly byteLen: number
  readonly start: number
  readonly end: number
  readonly dst: Uint8Array
}

interface CMapTable {
  readonly codeLengths: readonly number[]
  readonly bfchar: ReadonlyMap<string, string>
  readonly bfrange: readonly CMapRange[]
}

interface FontDecoder {
  readonly cmap?: CMapTable
  readonly utf16be: boolean
}

type PdfFail = { readonly status: 'encrypted' | 'corrupted' | 'unsupported'; readonly reason: string }
type PdfRes<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly fail: PdfFail }

// WinAnsi / PDFDocEncoding 0x80–0x9F 常见标点映射，其余 0xA0–0xFF 走 Latin-1。
const WIN_ANSI_80_9F: Readonly<Record<number, string>> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡',
  0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž',
  0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
  0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
}

export function isPdfContentType(contentType: string | undefined): boolean {
  if (typeof contentType !== 'string') return false
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase()
  return mime === 'application/pdf'
}

export function formatPdfText(info: BrowserFetchPdfInfo): string | undefined {
  if (info.status !== 'ok' || !info.pages?.length) return undefined
  const parts = info.pages
    .filter(p => p.text.trim().length > 0)
    .map(p => `--- Page ${p.page} ---\n${p.text}`)
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('PDF extraction aborted'), { name: 'AbortError' })
  }
}

function isWs(b: number): boolean {
  return b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20
}

function isDelim(b: number): boolean {
  return b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e || b === 0x5b || b === 0x5d
    || b === 0x7b || b === 0x7d || b === 0x2f || b === 0x25
}

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39
}

function hexVal(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30
  if (b >= 0x41 && b <= 0x46) return b - 0x37
  if (b >= 0x61 && b <= 0x66) return b - 0x57
  return -1
}

function skipWsAndComments(buf: Uint8Array, pos: number, end = buf.length): number {
  while (pos < end) {
    const b = buf[pos]!
    if (isWs(b)) {
      pos++
    } else if (b === 0x25) {
      while (pos < end && buf[pos] !== 0x0a && buf[pos] !== 0x0d) pos++
    } else {
      break
    }
  }
  return pos
}

function matchKeyword(buf: Uint8Array, pos: number, kw: string, end = buf.length): boolean {
  if (pos + kw.length > end) return false
  for (let i = 0; i < kw.length; i++) {
    if (buf[pos + i] !== kw.charCodeAt(i)) return false
  }
  if (pos + kw.length < end) {
    const next = buf[pos + kw.length]!
    if (!isWs(next) && !isDelim(next)) return false
  }
  return true
}

function readToken(buf: Uint8Array, pos: number, end = buf.length): { token: string; next: number } {
  const start = pos
  while (pos < end && !isWs(buf[pos]!) && !isDelim(buf[pos]!)) pos++
  return { token: Buffer.from(buf.subarray(start, pos)).toString('latin1'), next: pos }
}

function readName(buf: Uint8Array, pos: number, end = buf.length): { value: PdfName; next: number } {
  pos++ // skip '/'
  const bytes: number[] = []
  while (pos < end && !isWs(buf[pos]!) && !isDelim(buf[pos]!)) {
    const b = buf[pos]!
    if (b === 0x23 && pos + 2 < end) {
      const hi = hexVal(buf[pos + 1]!)
      const lo = hexVal(buf[pos + 2]!)
      if (hi >= 0 && lo >= 0) {
        bytes.push((hi << 4) | lo)
        pos += 3
        continue
      }
    }
    bytes.push(b)
    pos++
  }
  return { value: { kind: 'name', value: Buffer.from(bytes).toString('latin1') }, next: pos }
}

function readLiteralString(buf: Uint8Array, pos: number, end = buf.length): { value: PdfStr; next: number } {
  pos++ // skip '('
  const out: number[] = []
  let depth = 1
  while (pos < end && depth > 0) {
    const b = buf[pos++]!
    if (b === 0x5c) { // '\'
      if (pos >= end) break
      const esc = buf[pos++]!
      if (esc === 0x6e) out.push(0x0a)
      else if (esc === 0x72) out.push(0x0d)
      else if (esc === 0x74) out.push(0x09)
      else if (esc === 0x62) out.push(0x08)
      else if (esc === 0x66) out.push(0x0c)
      else if (esc === 0x0d) {
        if (pos < end && buf[pos] === 0x0a) pos++
      } else if (esc === 0x0a) {
        // 续行符忽略
      } else if (esc >= 0x30 && esc <= 0x37) {
        let oct = esc - 0x30
        for (let k = 0; k < 2 && pos < end; k++) {
          const d = buf[pos]!
          if (d >= 0x30 && d <= 0x37) {
            oct = (oct << 3) + (d - 0x30)
            pos++
          } else {
            break
          }
        }
        out.push(oct & 0xff)
      } else {
        out.push(esc)
      }
    } else if (b === 0x28) {
      depth++
      out.push(b)
    } else if (b === 0x29) {
      depth--
      if (depth > 0) out.push(b)
    } else if (b === 0x0d) {
      if (pos < end && buf[pos] === 0x0a) pos++
      out.push(0x0a)
    } else {
      out.push(b)
    }
  }
  return { value: { kind: 'string', bytes: Uint8Array.from(out) }, next: pos }
}

function readHexString(buf: Uint8Array, pos: number, end = buf.length): { value: PdfStr; next: number } {
  pos++ // skip '<'
  const nibbles: number[] = []
  while (pos < end) {
    const b = buf[pos++]!
    if (b === 0x3e) break // '>'
    if (isWs(b)) continue
    const v = hexVal(b)
    if (v >= 0) nibbles.push(v)
  }
  if (nibbles.length % 2 === 1) nibbles.push(0)
  const out = new Uint8Array(nibbles.length >> 1)
  for (let i = 0; i < out.length; i++) {
    out[i] = (nibbles[i * 2]! << 4) | nibbles[i * 2 + 1]!
  }
  return { value: { kind: 'string', bytes: out }, next: pos }
}

function parseValue(
  buf: Uint8Array,
  pos: number,
  end: number,
  depth: number,
  maxDepth: number,
  allowRefs = true,
): { value: PdfValue; next: number } | undefined {
  if (depth > maxDepth) return undefined
  pos = skipWsAndComments(buf, pos, end)
  if (pos >= end) return undefined
  const b = buf[pos]!
  if (b === 0x2f) return readName(buf, pos, end)
  if (b === 0x28) return readLiteralString(buf, pos, end)
  if (b === 0x3c) {
    if (pos + 1 < end && buf[pos + 1] === 0x3c) {
      pos += 2
      const map = new Map<string, PdfValue>()
      for (;;) {
        pos = skipWsAndComments(buf, pos, end)
        if (pos >= end) return undefined
        if (buf[pos] === 0x3e && pos + 1 < end && buf[pos + 1] === 0x3e) {
          return { value: { kind: 'dict', map }, next: pos + 2 }
        }
        if (buf[pos] !== 0x2f) return undefined
        const key = readName(buf, pos, end)
        const val = parseValue(buf, key.next, end, depth + 1, maxDepth, allowRefs)
        if (!val) return undefined
        map.set(key.value.value, val.value)
        pos = val.next
      }
    }
    return readHexString(buf, pos, end)
  }
  if (b === 0x5b) {
    pos++
    const items: PdfValue[] = []
    for (;;) {
      pos = skipWsAndComments(buf, pos, end)
      if (pos >= end) return undefined
      if (buf[pos] === 0x5d) return { value: { kind: 'array', items }, next: pos + 1 }
      const item = parseValue(buf, pos, end, depth + 1, maxDepth, allowRefs)
      if (!item) return undefined
      items.push(item.value)
      pos = item.next
    }
  }
  if (isDelim(b)) return undefined
  const { token, next } = readToken(buf, pos, end)
  if (token === 'true') return { value: true, next }
  if (token === 'false') return { value: false, next }
  if (token === 'null') return { value: null, next }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
    const num = Number(token)
    if (allowRefs && /^\d+$/.test(token)) {
      const p2 = skipWsAndComments(buf, next, end)
      const t2 = readToken(buf, p2, end)
      if (/^\d+$/.test(t2.token)) {
        const p3 = skipWsAndComments(buf, t2.next, end)
        if (matchKeyword(buf, p3, 'R', end)) {
          return { value: { kind: 'ref', num, gen: Number(t2.token) }, next: p3 + 1 }
        }
      }
    }
    return { value: num, next }
  }
  return undefined
}

function asDict(v: PdfValue | undefined): Map<string, PdfValue> | undefined {
  return v !== null && typeof v === 'object' && v.kind === 'dict' ? v.map : undefined
}

function asName(v: PdfValue | undefined): string | undefined {
  return v !== null && typeof v === 'object' && v.kind === 'name' ? v.value : undefined
}

function asRef(v: PdfValue | undefined): PdfRef | undefined {
  return v !== null && typeof v === 'object' && v.kind === 'ref' ? v : undefined
}

function asArray(v: PdfValue | undefined): readonly PdfValue[] | undefined {
  return v !== null && typeof v === 'object' && v.kind === 'array' ? v.items : undefined
}

function findBytes(buf: Uint8Array, needle: Uint8Array, from: number, to = buf.length): number {
  const limit = to - needle.length
  outer: for (let i = from; i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) continue outer
    }
    return i
  }
  return -1
}

const PDF_HEADER = Buffer.from('%PDF-', 'latin1')
const ENDSTREAM_BYTES = Buffer.from('endstream', 'latin1')
const ENDOBJ_BYTES = Buffer.from('endobj', 'latin1')

function scanDocument(
  buf: Uint8Array,
  maxObjects: number,
  maxDepth: number,
  signal: AbortSignal | undefined,
): PdfRes<{ objects: Map<number, PdfObject>; trailers: Map<string, PdfValue>[] }> {
  const headerLimit = Math.min(buf.length, 1024)
  if (findBytes(buf, PDF_HEADER, 0, headerLimit) < 0) {
    return { ok: false, fail: { status: 'corrupted', reason: '缺少 %PDF- 文件头' } }
  }

  const objects = new Map<number, PdfObject>()
  const trailers: Map<string, PdfValue>[] = []
  let pos = 0

  while (pos < buf.length) {
    checkAbort(signal)
    pos = skipWsAndComments(buf, pos)
    if (pos >= buf.length) break

    if (matchKeyword(buf, pos, 'trailer')) {
      const parsed = parseValue(buf, pos + 7, buf.length, 0, maxDepth)
      const dict = asDict(parsed?.value)
      if (dict && parsed) {
        trailers.push(dict)
        pos = parsed.next
        continue
      }
      pos += 7
      continue
    }

    if (isDigit(buf[pos]!)) {
      const t1 = readToken(buf, pos)
      if (/^\d+$/.test(t1.token)) {
        const p2 = skipWsAndComments(buf, t1.next)
        const t2 = readToken(buf, p2)
        if (/^\d+$/.test(t2.token)) {
          const p3 = skipWsAndComments(buf, t2.next)
          if (matchKeyword(buf, p3, 'obj')) {
            if (objects.size >= maxObjects) {
              return { ok: false, fail: { status: 'unsupported', reason: `PDF 对象数超过安全上限 (${maxObjects})` } }
            }
            const num = Number(t1.token)
            const gen = Number(t2.token)
            const bodyStart = skipWsAndComments(buf, p3 + 3)
            const parsed = parseValue(buf, bodyStart, buf.length, 0, maxDepth)
            if (!parsed) {
              return { ok: false, fail: { status: 'corrupted', reason: `对象 ${num} 语法损坏` } }
            }
            let nextPos = skipWsAndComments(buf, parsed.next)
            let stream: { start: number; end: number } | undefined
            if (matchKeyword(buf, nextPos, 'stream')) {
              const dict = asDict(parsed.value)
              if (!dict) {
                return { ok: false, fail: { status: 'corrupted', reason: `对象 ${num} 流缺少字典头` } }
              }
              let dataStart = nextPos + 6
              if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2
              else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1
              else {
                return { ok: false, fail: { status: 'corrupted', reason: `对象 ${num} stream 关键字后缺少换行` } }
              }
              const lenVal = dict.get('Length')
              let dataEnd = -1
              let afterEndstream = -1
              if (typeof lenVal === 'number' && Number.isInteger(lenVal) && lenVal >= 0 && dataStart + lenVal <= buf.length) {
                const probe = skipWsAndComments(buf, dataStart + lenVal)
                if (matchKeyword(buf, probe, 'endstream')) {
                  dataEnd = dataStart + lenVal
                  afterEndstream = probe + ENDSTREAM_BYTES.length
                }
              }
              if (dataEnd < 0) {
                const idx = findBytes(buf, ENDSTREAM_BYTES, dataStart)
                if (idx < 0) {
                  return { ok: false, fail: { status: 'corrupted', reason: `对象 ${num} 缺少 endstream` } }
                }
                dataEnd = idx
                if (dataEnd >= dataStart + 2 && buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2
                else if (dataEnd >= dataStart + 1 && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) dataEnd -= 1
                afterEndstream = idx + ENDSTREAM_BYTES.length
              }
              stream = { start: dataStart, end: dataEnd }
              nextPos = skipWsAndComments(buf, afterEndstream)
            }
            if (matchKeyword(buf, nextPos, 'endobj')) {
              nextPos += ENDOBJ_BYTES.length
            }
            objects.set(num, { num, gen, value: parsed.value, ...(stream !== undefined ? { stream } : {}) })
            pos = nextPos
            continue
          }
        }
      }
    }

    // 跳过无法识别的非对象行/字节（如 xref 表、startxref）
    while (pos < buf.length && buf[pos] !== 0x0a && buf[pos] !== 0x0d) pos++
  }

  if (objects.size === 0) {
    return { ok: false, fail: { status: 'corrupted', reason: '未找到有效的 PDF 对象表' } }
  }
  return { ok: true, value: { objects, trailers } }
}

function resolveObj(objects: ReadonlyMap<number, PdfObject>, val: PdfValue | undefined, maxDepth: number): PdfObject | undefined {
  let current = val
  for (let i = 0; i < maxDepth; i++) {
    const ref = asRef(current)
    if (!ref) return undefined
    const obj = objects.get(ref.num)
    if (!obj) return undefined
    if (asRef(obj.value)) {
      current = obj.value
      continue
    }
    return obj
  }
  return undefined
}

function resolveValue(objects: ReadonlyMap<number, PdfObject>, val: PdfValue | undefined, maxDepth: number): PdfValue | undefined {
  let current = val
  for (let i = 0; i < maxDepth; i++) {
    const ref = asRef(current)
    if (!ref) return current
    const obj = objects.get(ref.num)
    if (!obj) return undefined
    current = obj.value
  }
  return undefined
}

function decodeStreamData(
  buf: Uint8Array,
  obj: PdfObject,
  objects: ReadonlyMap<number, PdfObject>,
  state: { totalInflated: number; maxStreamBytes: number; maxTotalInflatedBytes: number; maxDepth: number },
): PdfRes<Uint8Array> {
  if (!obj.stream) return { ok: false, fail: { status: 'corrupted', reason: `对象 ${obj.num} 不是流` } }
  const dict = asDict(obj.value)
  if (!dict) return { ok: false, fail: { status: 'corrupted', reason: `对象 ${obj.num} 流字典缺失` } }

  const decodeParmsVal = resolveValue(objects, dict.get('DecodeParms'), state.maxDepth)
  const parmsList = asArray(decodeParmsVal) ?? (decodeParmsVal !== undefined ? [decodeParmsVal] : [])
  for (const p of parmsList) {
    const pDict = asDict(resolveValue(objects, p, state.maxDepth))
    const predictor = pDict?.get('Predictor')
    if (typeof predictor === 'number' && predictor > 1) {
      return { ok: false, fail: { status: 'unsupported', reason: '不支持带 /DecodeParms /Predictor 的流' } }
    }
  }

  let data = buf.subarray(obj.stream.start, obj.stream.end)
  const filterVal = resolveValue(objects, dict.get('Filter'), state.maxDepth)
  const filters: string[] = []
  if (filterVal !== undefined && filterVal !== null) {
    const single = asName(filterVal)
    const arr = asArray(filterVal)
    if (single !== undefined) filters.push(single)
    else if (arr) {
      for (const item of arr) {
        const name = asName(resolveValue(objects, item, state.maxDepth))
        if (name === undefined) return { ok: false, fail: { status: 'corrupted', reason: '无效的 /Filter 数组项' } }
        filters.push(name)
      }
    } else {
      return { ok: false, fail: { status: 'corrupted', reason: '无效的 /Filter 字段' } }
    }
  }

  for (const filter of filters) {
    if (filter !== 'FlateDecode' && filter !== 'Fl') {
      return { ok: false, fail: { status: 'unsupported', reason: `不支持的流过滤器: /${filter}` } }
    }
    const allowed = Math.min(state.maxStreamBytes, state.maxTotalInflatedBytes - state.totalInflated)
    if (allowed <= 0) {
      return { ok: false, fail: { status: 'unsupported', reason: 'PDF 解压总输出超过安全上限' } }
    }
    let inflated: Buffer
    try {
      inflated = inflateSync(data, { maxOutputLength: allowed })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
        return { ok: false, fail: { status: 'unsupported', reason: 'PDF 单流解压输出超过安全上限' } }
      }
      try {
        inflated = inflateRawSync(data, { maxOutputLength: allowed })
      } catch (rawErr) {
        if ((rawErr as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
          return { ok: false, fail: { status: 'unsupported', reason: 'PDF 单流解压输出超过安全上限' } }
        }
        return { ok: false, fail: { status: 'corrupted', reason: `对象 ${obj.num} FlateDecode 解压失败` } }
      }
    }
    state.totalInflated += inflated.length
    data = inflated
  }
  return { ok: true, value: data }
}

function decodeUtf16Be(bytes: Uint8Array): string {
  const even = bytes.length & ~1
  let out = ''
  for (let i = 0; i < even; i += 2) {
    out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!)
  }
  return out
}

function decodeSingleByte(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    if (b >= 0x80 && b <= 0x9f) out += WIN_ANSI_80_9F[b] ?? ''
    else if (b === 0xa0) out += ' '
    else out += String.fromCharCode(b)
  }
  return out
}

function bytesToInt(bytes: Uint8Array): number {
  let v = 0
  for (let i = 0; i < bytes.length; i++) v = (v * 256) + bytes[i]!
  return v
}

function parseHexLiteral(s: string): Uint8Array | undefined {
  const clean = s.replace(/\s+/g, '')
  if (clean.length === 0 || !/^[0-9a-fA-F]+$/.test(clean)) return undefined
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean
  return Buffer.from(padded, 'hex')
}

function parseToUnicodeCMap(raw: Uint8Array): CMapTable {
  const text = Buffer.from(raw).toString('latin1')
  const lengths = new Set<number>()
  for (const m of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const pair of m[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g)) {
      const a = parseHexLiteral(pair[1]!)
      if (a && a.length > 0) lengths.add(a.length)
    }
  }

  const bfchar = new Map<string, string>()
  for (const m of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of m[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g)) {
      const src = parseHexLiteral(pair[1]!)
      const dst = parseHexLiteral(pair[2]!)
      if (src && dst) {
        bfchar.set(`${src.length}:${bytesToInt(src)}`, decodeUtf16Be(dst))
        lengths.add(src.length)
      }
    }
  }

  const bfrange: CMapRange[] = []
  for (const m of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = m[1]!
    const re = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:\[([\s\S]*?)\]|<([0-9a-fA-F\s]+)>)/g
    for (const entry of body.matchAll(re)) {
      const startBytes = parseHexLiteral(entry[1]!)
      const endBytes = parseHexLiteral(entry[2]!)
      if (!startBytes || !endBytes || startBytes.length !== endBytes.length) continue
      const byteLen = startBytes.length
      const start = bytesToInt(startBytes)
      const end = bytesToInt(endBytes)
      if (end < start) continue
      lengths.add(byteLen)
      if (entry[3] !== undefined) {
        let idx = 0
        for (const item of entry[3].matchAll(/<([0-9a-fA-F\s]+)>/g)) {
          if (idx >= MAX_CMAP_ARRAY_ITEMS || start + idx > end) break
          const dst = parseHexLiteral(item[1]!)
          if (dst) bfchar.set(`${byteLen}:${start + idx}`, decodeUtf16Be(dst))
          idx++
        }
      } else if (entry[4] !== undefined) {
        const dst = parseHexLiteral(entry[4])
        if (dst && dst.length >= 2) bfrange.push({ byteLen, start, end, dst })
      }
    }
  }

  const codeLengths = [...lengths].sort((a, b) => b - a)
  return { codeLengths: codeLengths.length > 0 ? codeLengths : [1], bfchar, bfrange }
}

function mapRangeValue(dst: Uint8Array, delta: number): string {
  if (dst.length === 2) {
    const unit = ((dst[0]! << 8) | dst[1]!) + delta
    return String.fromCharCode(unit & 0xffff)
  }
  if (dst.length === 4) {
    const hi = (dst[0]! << 8) | dst[1]!
    const lo = (dst[2]! << 8) | dst[3]!
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      const cp = ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000 + delta
      return String.fromCodePoint(cp)
    }
    return String.fromCharCode(hi, (lo + delta) & 0xffff)
  }
  const s = decodeUtf16Be(dst)
  if (!s || delta === 0) return s
  const last = s.codePointAt(s.length - 1)!
  return s.slice(0, s.length - (last > 0xffff ? 2 : 1)) + String.fromCodePoint(last + delta)
}

function decodeWithFont(bytes: Uint8Array, font: FontDecoder | undefined): string {
  if (font?.cmap) {
    const { codeLengths, bfchar, bfrange } = font.cmap
    let out = ''
    let pos = 0
    while (pos < bytes.length) {
      let matched = false
      for (const len of codeLengths) {
        if (pos + len > bytes.length) continue
        const code = bytesToInt(bytes.subarray(pos, pos + len))
        const hit = bfchar.get(`${len}:${code}`)
        if (hit !== undefined) {
          out += hit
          pos += len
          matched = true
          break
        }
        for (const r of bfrange) {
          if (r.byteLen === len && code >= r.start && code <= r.end) {
            out += mapRangeValue(r.dst, code - r.start)
            pos += len
            matched = true
            break
          }
        }
        if (matched) break
      }
      if (!matched) {
        const step = codeLengths[codeLengths.length - 1] ?? 1
        pos += Math.min(step, bytes.length - pos)
      }
    }
    return out
  }
  if (font?.utf16be) return decodeUtf16Be(bytes)
  return decodeSingleByte(bytes)
}

function skipInlineImage(buf: Uint8Array, pos: number): number {
  const end = buf.length
  while (pos < end) {
    pos = skipWsAndComments(buf, pos, end)
    if (matchKeyword(buf, pos, 'ID', end)) {
      pos += 2
      if (pos < end && isWs(buf[pos]!)) pos++
      while (pos + 2 <= end) {
        if (buf[pos] === 0x45 && buf[pos + 1] === 0x49 && isWs(buf[pos - 1] ?? 0x20)
          && (pos + 2 >= end || isWs(buf[pos + 2]!) || isDelim(buf[pos + 2]!))) {
          return pos + 2
        }
        pos++
      }
      return end
    }
    if (buf[pos] === 0x2f) pos = readName(buf, pos, end).next
    else if (buf[pos] === 0x28) pos = readLiteralString(buf, pos, end).next
    else if (buf[pos] === 0x3c) pos = (buf[pos + 1] === 0x3c ? pos + 2 : readHexString(buf, pos, end).next)
    else if (isDelim(buf[pos]!)) pos++
    else pos = readToken(buf, pos, end).next
  }
  return end
}

function extractStreamText(
  stream: Uint8Array,
  fonts: ReadonlyMap<string, FontDecoder>,
  maxDepth: number,
  signal: AbortSignal | undefined,
): string {
  const stack: (PdfValue | string)[] = []
  let out = ''
  let font: FontDecoder | undefined
  let leading = 0
  let tlm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0]
  let tm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0]
  let lastY: number | undefined
  let pendingNewline = false
  let hasContent = false

  const emit = (s: string) => {
    if (!s) return
    if (pendingNewline && hasContent && !out.endsWith('\n')) out += '\n'
    pendingNewline = false
    out += s
    hasContent = true
    lastY = tm[5]
  }

  const moveTd = (tx: number, ty: number) => {
    const [a, b, c, d, e, f] = tlm
    tlm = [a, b, c, d, tx * a + ty * c + e, tx * b + ty * d + f]
    tm = [...tlm]
    if (hasContent && lastY !== undefined && Math.abs(tm[5] - lastY) > 0.5) pendingNewline = true
  }

  let pos = 0
  while (pos < stream.length) {
    checkAbort(signal)
    pos = skipWsAndComments(stream, pos)
    if (pos >= stream.length) break
    const b = stream[pos]!
    if (b === 0x2f || b === 0x28 || b === 0x3c || b === 0x5b) {
      const parsed = parseValue(stream, pos, stream.length, 0, maxDepth, false)
      if (!parsed) { pos++; continue }
      if (stack.length < MAX_STACK_SIZE) stack.push(parsed.value)
      pos = parsed.next
      continue
    }
    if (isDelim(b)) { pos++; continue }
    const { token, next } = readToken(stream, pos)
    pos = next
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      if (stack.length < MAX_STACK_SIZE) stack.push(Number(token))
      continue
    }
    if (token === 'BI') {
      pos = skipInlineImage(stream, pos)
      stack.length = 0
      continue
    }
    if (token === 'BT') {
      tlm = [1, 0, 0, 1, 0, 0]
      tm = [1, 0, 0, 1, 0, 0]
    } else if (token === 'ET') {
      if (hasContent && lastY !== undefined) lastY = tm[5]
    } else if (token === 'Tf') {
      const nameObj = stack.length >= 2 ? stack[stack.length - 2] : undefined
      if (nameObj !== null && typeof nameObj === 'object' && nameObj.kind === 'name') {
        font = fonts.get(nameObj.value)
      }
    } else if (token === 'TL') {
      const v = stack[stack.length - 1]
      if (typeof v === 'number') leading = v
    } else if (token === 'Td' || token === 'TD') {
      const tx = stack[stack.length - 2]
      const ty = stack[stack.length - 1]
      if (typeof tx === 'number' && typeof ty === 'number') {
        if (token === 'TD') leading = -ty
        moveTd(tx, ty)
      }
    } else if (token === 'T*') {
      moveTd(0, -leading)
    } else if (token === 'Tm' && stack.length >= 6) {
      const vals = stack.slice(-6)
      if (vals.every((v): v is number => typeof v === 'number')) {
        tlm = [vals[0]!, vals[1]!, vals[2]!, vals[3]!, vals[4]!, vals[5]!]
        tm = [...tlm]
        if (hasContent && lastY !== undefined && Math.abs(tm[5] - lastY) > 0.5) pendingNewline = true
      }
    } else if (token === 'Tj') {
      const s = stack[stack.length - 1]
      if (s !== null && typeof s === 'object' && s.kind === 'string') emit(decodeWithFont(s.bytes, font))
    } else if (token === 'TJ') {
      const arr = stack[stack.length - 1]
      if (arr !== null && typeof arr === 'object' && arr.kind === 'array') {
        for (const item of arr.items) {
          if (item !== null && typeof item === 'object' && item.kind === 'string') {
            emit(decodeWithFont(item.bytes, font))
          } else if (typeof item === 'number' && item <= -120 && hasContent && !out.endsWith(' ') && !out.endsWith('\n')) {
            out += ' '
          }
        }
      }
    } else if (token === "'") {
      moveTd(0, -leading)
      const s = stack[stack.length - 1]
      if (s !== null && typeof s === 'object' && s.kind === 'string') emit(decodeWithFont(s.bytes, font))
    } else if (token === '"') {
      moveTd(0, -leading)
      const s = stack[stack.length - 1]
      if (s !== null && typeof s === 'object' && s.kind === 'string') emit(decodeWithFont(s.bytes, font))
    }
    stack.length = 0
  }
  return out.split('\n').map(line => line.trimEnd()).join('\n').trim()
}

function mergeFonts(
  objects: ReadonlyMap<number, PdfObject>,
  nodeDict: ReadonlyMap<string, PdfValue>,
  inherited: ReadonlyMap<string, PdfValue>,
  maxDepth: number,
): Map<string, PdfValue> {
  const merged = new Map(inherited)
  const resources = asDict(resolveValue(objects, nodeDict.get('Resources'), maxDepth))
  const fontDict = asDict(resolveValue(objects, resources?.get('Font'), maxDepth))
  if (fontDict) {
    for (const [k, v] of fontDict) merged.set(k, v)
  }
  return merged
}

export function extractPdfText(input: Buffer | Uint8Array | string, options?: ExtractPdfOptions): BrowserFetchPdfInfo {
  checkAbort(options?.signal)
  // 截断响应即便前缀是合法 PDF，也严禁解析正文。
  if (options?.truncated === true) {
    return { status: 'truncated', reason: 'PDF 响应已截断，跳过解析' }
  }
  const buf = typeof input === 'string' ? Buffer.from(input, 'base64') : input
  if (buf.length === 0) return { status: 'corrupted', reason: 'PDF 内容为空' }

  const maxStreamBytes = options?.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES
  const maxTotalInflatedBytes = options?.maxTotalInflatedBytes ?? DEFAULT_MAX_TOTAL_INFLATED_BYTES
  const maxObjects = options?.maxObjects ?? DEFAULT_MAX_OBJECTS
  const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH

  const scanned = scanDocument(buf, maxObjects, maxDepth, options?.signal)
  if (!scanned.ok) return scanned.fail
  const { objects, trailers } = scanned.value

  let hasObjStm = false
  let hasXRefStream = false
  let rootRef: PdfRef | undefined
  for (const trailer of trailers) {
    const enc = trailer.get('Encrypt')
    if (enc !== undefined && enc !== null) {
      return { status: 'encrypted', reason: 'PDF 已加密，不支持解析' }
    }
    const r = asRef(trailer.get('Root'))
    if (r) rootRef = r
  }
  for (const obj of objects.values()) {
    const dict = asDict(obj.value)
    const typeName = asName(dict?.get('Type'))
    if (typeName === 'ObjStm') hasObjStm = true
    if (typeName === 'XRef') {
      hasXRefStream = true
      const enc = dict?.get('Encrypt')
      if (enc !== undefined && enc !== null) {
        return { status: 'encrypted', reason: 'PDF 已加密，不支持解析' }
      }
      if (!rootRef) rootRef = asRef(dict?.get('Root'))
    }
    if (!rootRef && typeName === 'Catalog') rootRef = { kind: 'ref', num: obj.num, gen: obj.gen }
  }
  if (hasObjStm) {
    return { status: 'unsupported', reason: '不支持压缩对象流 (/ObjStm)' }
  }

  const catalog = rootRef ? asDict(resolveValue(objects, rootRef, maxDepth)) : undefined
  const pagesRef = catalog?.get('Pages')
  if (!pagesRef || !resolveObj(objects, pagesRef, maxDepth)) {
    return hasXRefStream
      ? { status: 'unsupported', reason: '缺少可读的 /Pages 树（含 /Type /XRef）' }
      : { status: 'corrupted', reason: '缺少有效的文档目录 (/Catalog) 或页面树 (/Pages)' }
  }

  const collected: { dict: ReadonlyMap<string, PdfValue>; fonts: ReadonlyMap<string, PdfValue> }[] = []
  const visited = new Set<number>()
  const walkPages = (refVal: PdfValue, inheritedFonts: ReadonlyMap<string, PdfValue>, depth: number): PdfFail | undefined => {
    checkAbort(options?.signal)
    if (depth > maxDepth) return { status: 'corrupted', reason: '/Pages 树嵌套超过安全上限' }
    const ref = asRef(refVal)
    if (!ref) return { status: 'corrupted', reason: '/Pages 节点引用无效' }
    if (visited.has(ref.num)) return { status: 'corrupted', reason: '检测到循环的 /Pages 页面树' }
    const obj = objects.get(ref.num)
    const dict = asDict(obj?.value)
    if (!obj || !dict) return { status: 'corrupted', reason: `缺失页面树对象 ${ref.num}` }
    visited.add(ref.num)
    const fonts = mergeFonts(objects, dict, inheritedFonts, maxDepth)
    const kids = asArray(resolveValue(objects, dict.get('Kids'), maxDepth))
    const typeName = asName(dict.get('Type'))
    if (kids && (typeName === 'Pages' || typeName !== 'Page')) {
      for (const kid of kids) {
        const fail = walkPages(kid, fonts, depth + 1)
        if (fail) return fail
      }
      return undefined
    }
    if (collected.length >= maxPages) {
      return { status: 'unsupported', reason: `PDF 页数超过安全上限 (${maxPages})` }
    }
    collected.push({ dict, fonts })
    return undefined
  }

  const walkFail = walkPages(pagesRef, new Map(), 0)
  if (walkFail) return walkFail
  if (collected.length === 0) return { status: 'corrupted', reason: 'PDF 页面树为空' }

  const streamState = { totalInflated: 0, maxStreamBytes, maxTotalInflatedBytes, maxDepth }
  const fontCache = new Map<number, FontDecoder>()
  const getFontDecoder = (val: PdfValue): PdfRes<FontDecoder> => {
    const ref = asRef(val)
    if (ref && fontCache.has(ref.num)) return { ok: true, value: fontCache.get(ref.num)! }
    const fDict = asDict(resolveValue(objects, val, maxDepth))
    if (!fDict) return { ok: true, value: { utf16be: false } }
    let cmap: CMapTable | undefined
    const toUniRef = fDict.get('ToUnicode')
    if (toUniRef !== undefined) {
      const toUniObj = resolveObj(objects, toUniRef, maxDepth)
      if (toUniObj?.stream) {
        const decoded = decodeStreamData(buf, toUniObj, objects, streamState)
        if (!decoded.ok) return decoded
        cmap = parseToUnicodeCMap(decoded.value)
      }
    }
    const encName = asName(resolveValue(objects, fDict.get('Encoding'), maxDepth))
    const utf16be = encName === 'Identity-H' || encName === 'Identity-V'
      || (encName !== undefined && /UCS2/i.test(encName))
    const decoder: FontDecoder = { ...(cmap !== undefined ? { cmap } : {}), utf16be }
    if (ref) fontCache.set(ref.num, decoder)
    return { ok: true, value: decoder }
  }

  const pages: BrowserFetchPdfPage[] = []
  let hasAnyText = false
  for (let i = 0; i < collected.length; i++) {
    checkAbort(options?.signal)
    const entry = collected[i]!
    const decoders = new Map<string, FontDecoder>()
    for (const [name, fVal] of entry.fonts) {
      const res = getFontDecoder(fVal)
      if (!res.ok) return res.fail
      decoders.set(name, res.value)
    }
    const contentsVal = entry.dict.get('Contents')
    const streamRefs: PdfValue[] = []
    if (contentsVal !== undefined && contentsVal !== null) {
      const resolved = resolveValue(objects, contentsVal, maxDepth)
      const arr = asArray(resolved)
      if (arr) streamRefs.push(...arr)
      else streamRefs.push(contentsVal)
    }
    const parts: string[] = []
    for (const sRef of streamRefs) {
      const sObj = resolveObj(objects, sRef, maxDepth)
      if (!sObj?.stream) return { status: 'corrupted', reason: `第 ${i + 1} 页缺失内容流` }
      const decoded = decodeStreamData(buf, sObj, objects, streamState)
      if (!decoded.ok) return decoded.fail
      const text = extractStreamText(decoded.value, decoders, maxDepth, options?.signal)
      if (text) parts.push(text)
    }
    const pageText = parts.join('\n').trim()
    if (pageText.length > 0) hasAnyText = true
    pages.push({ page: i + 1, text: pageText })
  }

  return hasAnyText
    ? { status: 'ok', pageCount: pages.length, pages }
    : { status: 'no_text', pageCount: pages.length, reason: 'PDF 不含可提取文本层（可能为扫描件）' }
}
