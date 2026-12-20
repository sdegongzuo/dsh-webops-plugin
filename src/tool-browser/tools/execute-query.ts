import { Worker } from 'node:worker_threads'
import { BrowserError } from '../../browser/types.ts'
import { EXECUTE_EXPORT_MAX_CHARS, EXECUTE_RESULT_MAX_CHARS } from '../../browser/execute-limits.ts'

// 只传字符串，解析和序列化都留在独立上下文。禁止将用户抛出的对象带回宿主。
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
    'execute_state=result_unavailable. Result exceeds the size limit. Use export_as (up to 10 MB), filter or aggregate before returning.',
    'BROWSER_EXECUTE_RESULT_TOO_LARGE', dispatched ? undefined : { actionSent: 'false', retry: 'retry' },
  )
}

export function summarize(value: unknown) {
  const kind = (v: unknown) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
  const keysOf = (v: unknown) => v && typeof v === 'object' ? Object.keys(v).slice(0, 40).filter(k => k.length <= 100) : []
  if (Array.isArray(value)) {
    const sample = value.slice(0, 3).map((v: unknown) => {
      const text = JSON.stringify(v)
      return text.length <= 500 ? v : text.slice(0, 500) + '…'
    })
    return { root_type: 'array', length: value.length, item_keys: keysOf(value[0]), sample }
  }
  if (typeof value === 'string') return { root_type: 'string', length: value.length, head: value.slice(0, 500), tail: value.slice(-200) }
  const keys = keysOf(value)
  return { root_type: 'object', keys, field_types: Object.fromEntries(keys.map(k => [k, kind((value as Record<string, unknown>)[k])])) }
}
