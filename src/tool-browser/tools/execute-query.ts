import { Worker } from 'node:worker_threads'
import { BrowserError } from '../../browser/types.ts'
import { EXECUTE_EXPORT_MAX_CHARS, EXECUTE_RESULT_MAX_CHARS } from '../../browser/execute-limits.ts'

const QUERY_WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const vm = require('node:vm')
const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate'
})
try {
  const input = JSON.stringify(workerData.text)
  const head = '"use strict"; const data = JSON.parse(' + input + '); JSON.stringify('
  let script
  try {
    // 先只编译裸同步表达式（不执行）；能编译就不尝试函数体，避免副作用执行两次。
    script = new vm.Script(head + '(\n' + workerData.code + '\n))')
  } catch {
    // 仅在表达式编译失败时才回退为带 return 的函数体。
    script = new vm.Script(head + '(function(){\n' + workerData.code + '\n})())')
  }
  const text = script.runInContext(context, { timeout: 1000, displayErrors: false })
  parentPort.postMessage(typeof text !== 'string' ? null : text.length > workerData.limit ? false : text)
} catch {
  parentPort.postMessage(null)
}
`

export function queryResult(text: string, code: string, signal?: AbortSignal, exporting = false): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const worker = new Worker(QUERY_WORKER, {
      eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 32 },
      workerData: { text, code, limit: exporting ? EXECUTE_EXPORT_MAX_CHARS : EXECUTE_RESULT_MAX_CHARS },
    })
    const fail = () => {
      stop()
      reject(new BrowserError(
      'execute_state=not_started. Cache query failed. Use a synchronous expression or a function body with return, such as data.slice(0, 3) or return data.slice(0, 3), within 1000 ms.',
      'BROWSER_EXECUTE_SCRIPT_ERROR', { actionSent: 'false', retry: 'retry' },
      ))
    }
    const timer = setTimeout(fail, 1500)
    signal?.addEventListener('abort', fail, { once: true })
    worker.once('message', (result: unknown) => {
      stop()
      if (typeof result === 'string') resolve(result)
      else if (result === false) reject(tooLarge(false))
      else fail()
    })
    worker.once('error', fail)
    worker.once('exit', fail)
    function stop() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', fail)
      worker.off('exit', fail)
      void worker.terminate()
    }
  })
}

export function tooLarge(dispatched = true): BrowserError {
  return new BrowserError(
    'execute_state=result_unavailable. Result exceeds the size limit. Use export_as (up to 10 MB), filter or aggregate before returning; for long page text prefer webpage_snapshot(view="content") + read slices instead of returning the whole DOM.',
    'BROWSER_EXECUTE_RESULT_TOO_LARGE', dispatched ? undefined : { actionSent: 'false', retry: 'retry' },
  )
}

const SUMMARY_MAX_CHARS = 3_000
const SUMMARY_PREVIEW_KEYS = 12
const SUMMARY_STR_MAX = 80
const SUMMARY_OBJECT_INLINE_CHARS = 160
const SUMMARY_SAMPLE_INLINE_CHARS = 300

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function clipText(value: string, max: number): string {
  if (value.length <= max) return value
  let end = max
  if (end > 0 && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--
  return `${value.slice(0, end)}…(${value.length} chars)`
}

function trimSampleObject(value: Record<string, unknown>, keysOf: (v: unknown) => string[], depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keysOf(value)) {
    const field = value[key]
    if (field === null || typeof field === 'number' || typeof field === 'boolean') {
      out[key] = field
    } else if (typeof field === 'string') {
      out[key] = clipText(field, SUMMARY_STR_MAX)
    } else if (Array.isArray(field)) {
      out[key] = { length: field.length, item_keys: keysOf(field[0]) }
    } else if (isPlainObject(field)) {
      const text = JSON.stringify(field)
      if (text !== undefined && text.length <= 120) {
        out[key] = field
      } else if (depth < 2) {
        out[key] = trimSampleObject(field, keysOf, depth + 1)
      } else {
        out[key] = { keys: keysOf(field).slice(0, SUMMARY_PREVIEW_KEYS) }
      }
    }
  }
  return out
}

function trimSampleItem(item: unknown, keysOf: (v: unknown) => string[]): unknown {
  if (isPlainObject(item)) return trimSampleObject(item, keysOf, 0)
  const text = JSON.stringify(item)
  if (text === undefined) return item
  return text.length <= SUMMARY_SAMPLE_INLINE_CHARS ? item : text.slice(0, SUMMARY_SAMPLE_INLINE_CHARS) + '…'
}

export function summarize(value: unknown) {
  const kind = (v: unknown) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
  const keysOf = (v: unknown) => isPlainObject(v) ? Object.keys(v).slice(0, 40).filter(k => k.length <= 100) : []
  if (Array.isArray(value)) {
    const item_keys = keysOf(value[0])
    const sample = value.slice(0, 3).map((v: unknown) => {
      const text = JSON.stringify(v)
      return text.length <= 500 ? v : text.slice(0, 500) + '…'
    })
    const summary = { root_type: 'array', length: value.length, item_keys, sample }
    while (sample.length > 0 && JSON.stringify(summary).length > SUMMARY_MAX_CHARS) sample.pop()
    while (item_keys.length > 0 && JSON.stringify(summary).length > SUMMARY_MAX_CHARS) item_keys.pop()
    return summary
  }
  if (typeof value === 'string') return { root_type: 'string', length: value.length, head: value.slice(0, 500), tail: value.slice(-200) }
  const keys = keysOf(value)
  const field_types = Object.fromEntries(keys.map(k => [k, kind((value as Record<string, unknown>)[k])]))
  if (!isPlainObject(value)) return { root_type: 'object', keys, field_types }
  const preview: Record<string, unknown> = {}
  const summary: { root_type: 'object'; keys: string[]; field_types: Record<string, string>; preview: Record<string, unknown> } = {
    root_type: 'object',
    keys,
    field_types,
    preview,
  }
  while (JSON.stringify(summary).length > SUMMARY_MAX_CHARS && summary.keys.length > 0) {
    const dropped = summary.keys.pop()!
    delete summary.field_types[dropped]
  }
  for (const key of summary.keys.slice(0, SUMMARY_PREVIEW_KEYS)) {
    const field = value[key]
    let entry: unknown
    if (field === null || typeof field === 'number' || typeof field === 'boolean') {
      entry = field
    } else if (typeof field === 'string') {
      entry = clipText(field, SUMMARY_STR_MAX)
    } else if (Array.isArray(field)) {
      const item_keys = keysOf(field[0])
      const sample = field.slice(0, 2).map(item => trimSampleItem(item, keysOf))
      entry = { length: field.length, item_keys, sample }
    } else if (isPlainObject(field)) {
      const text = JSON.stringify(field)
      entry = text !== undefined && text.length <= SUMMARY_OBJECT_INLINE_CHARS
        ? field
        : { keys: keysOf(field).slice(0, SUMMARY_PREVIEW_KEYS) }
    } else {
      continue
    }
    preview[key] = entry
    if (JSON.stringify(summary).length > SUMMARY_MAX_CHARS) {
      if (Array.isArray(field)) {
        const arrPreview = entry as { length: number; item_keys: string[]; sample: unknown[] }
        while (arrPreview.sample.length > 0 && JSON.stringify(summary).length > SUMMARY_MAX_CHARS) {
          arrPreview.sample.pop()
        }
        if (JSON.stringify(summary).length > SUMMARY_MAX_CHARS) {
          preview[key] = { length: field.length, item_keys: arrPreview.item_keys }
        }
      }
      if (JSON.stringify(summary).length > SUMMARY_MAX_CHARS) {
        delete preview[key]
      }
    }
  }
  return summary
}
