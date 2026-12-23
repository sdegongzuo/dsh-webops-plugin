import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXECUTE_EXPORT_MAX_CHARS } from '../../browser/execute-limits.ts'
import { BrowserError } from '../../browser/types.ts'

const mimeTypes = {
  json: 'application/json', csv: 'text/csv', text: 'text/plain', binary: 'application/octet-stream',
}
type Format = keyof typeof mimeTypes

function invalid(message: string): never {
  throw new BrowserError('execute_state=result_unavailable. ' + message, 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
}

function csv(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return invalid('CSV requires rows or CSV text.')
  if (!value.length) return ''
  const cell = (v: unknown) => {
    const text = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
    return '"' + text.replaceAll('"', '""') + '"'
  }
  if (value.every(Array.isArray)) return value.map(row => row.map(cell).join(',')).join('\r\n')
  if (!value.every(row => row && typeof row === 'object' && !Array.isArray(row))) return invalid('CSV rows must be objects.')
  const keys = [...new Set(value.flatMap(row => Object.keys(row)))]
  if (keys.length * value.length > 1_000_000) return invalid('Too many CSV cells.')
  return [keys.map(cell).join(','), ...value.map(row =>
    keys.map(key => cell(Object.hasOwn(row, key) ? row[key] : null)).join(','))].join('\r\n')
}

function encode(value: unknown, format: Format): Buffer {
  if (format === 'json') return Buffer.from(JSON.stringify(value))
  if (format === 'csv') return Buffer.from(csv(value))
  if (typeof value !== 'string') return invalid('Use a string for text or a base64 string for binary.')
  if (format === 'text') return Buffer.from(value)
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) return invalid('Expected canonical base64 data.')
  return bytes
}

interface Bucket {
  dir: string
  bytes: number
  files: string[]
}

export class ExecuteArtifacts {
  private readonly sessions = new Map<string, Bucket>()

  saveBytes(session: string, bytes: Uint8Array, mime: string, filename: string) {
    const {path,name,sha256} = this.save(session,'binary',Buffer.from(bytes),filename)
    return {path,name,sha256,mime,bytes:bytes.length}
  }

  save(session: string, format: Format, value: unknown, filename?: string, options: { overwrite?: boolean; exclusive?: boolean } = {}) {
    if (filename !== undefined && (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(filename) ||
      filename.includes('..') || filename.endsWith('.') ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(filename))) return invalid('Invalid artifact name')
    const bytes = format === 'binary' && Buffer.isBuffer(value) ? value : encode(value, format)
    let bucket = this.sessions.get(session)
    if (bytes.length > EXECUTE_EXPORT_MAX_CHARS)
      return invalid('Artifact quota exceeded (10 MB per file, 50 MB per session).')
    if (!bucket) {
      const root = join(tmpdir(), 'webops-artifacts')
      mkdirSync(root, { recursive: true, mode: 0o700 })
      if (lstatSync(root).isSymbolicLink()) return invalid('Invalid artifact directory.')
      const prefix = createHash('sha256').update(session).digest('hex').slice(0, 16)
      bucket = { dir: mkdtempSync(join(root, prefix + '-')), bytes: 0, files: [] }
      this.sessions.set(session, bucket)
    }
    if (lstatSync(bucket.dir).isSymbolicLink()) return invalid('Invalid session directory.')
    const name = filename ?? randomUUID() + '.' + ({ json: 'json', csv: 'csv', text: 'txt', binary: 'bin' })[format]
    const path = join(bucket.dir, name)
    let priorSize: number | undefined
    try { priorSize = statSync(path).size } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const result = (data: Buffer) => ({
      path, name, mime: mimeTypes[format], bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      sample: format === 'binary' ? data.subarray(0, 48).toString('base64')
        : data.subarray(0, 2000).toString().split(/\r?\n/).slice(0, 20).join('\n'),
    })
    if (options.overwrite === true) {
      if (bucket.bytes - (priorSize ?? 0) + bytes.length > 50_000_000)
        return invalid('Artifact quota exceeded (10 MB per file, 50 MB per session).')
      writeFileSync(path, bytes, { mode: 0o600 })
      if (!bucket.files.includes(path)) {
        bucket.files.push(path)
        bucket.bytes += bytes.length
      } else {
        bucket.bytes += bytes.length - (priorSize ?? 0)
      }
      return result(bytes)
    }
    if (priorSize === undefined && bucket.bytes + bytes.length > 50_000_000)
      return invalid('Artifact quota exceeded (10 MB per file, 50 MB per session).')
    try {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (options.exclusive) return invalid('文件名已存在，请用新文件名保存网络响应。')
        const existing = readFileSync(path)
        if (existing.equals(bytes)) return result(existing)
        throw new BrowserError(`文件名 ${name} 已存在，请换一个名字。同名且内容相同会直接复用；内容不同请换名，或传 {overwrite:true} 覆盖。`, 'BROWSER_INVALID_PARAMS')
      }
      throw error
    }
    bucket.files.push(path)
    bucket.bytes += bytes.length
    return result(bytes)
  }

  release(session: string) {
    const bucket = this.sessions.get(session)
    if (!bucket) return
    this.sessions.delete(session)
    try {
      if (lstatSync(join(bucket.dir, '..')).isSymbolicLink() || lstatSync(bucket.dir).isSymbolicLink()) return
      for (const file of bucket.files) {
        try { unlinkSync(file) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      rmdirSync(bucket.dir)
    } catch (error) {
      console.warn('网页执行导出清理失败', error)
    }
  }
}
