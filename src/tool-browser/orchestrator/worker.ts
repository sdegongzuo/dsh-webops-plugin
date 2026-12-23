import { Worker } from 'node:worker_threads'
import { parse, type Node } from 'acorn'

export const CHECKPOINT_LIMIT = 24002
export const CHECKPOINT_STRIDE = CHECKPOINT_LIMIT + 1
const bootstrap = String.raw`
(() => {
  const pending = new Map(), queue = []
  let id = 0, logs = [], progress, done
  const stringify = JSON.stringify, parse = JSON.parse
  const makeOps = sessionId => {
    const rpc = (op, ...args) => new Promise((resolve, reject) => {
      const request = stringify({ id: ++id, op, args, sessionId })
      if (request.length > 10500000 || pending.size >= 100) throw Error('RPC budget exceeded')
      pending.set(id, { resolve, reject })
      queue.push(request)
    })
    const state = Object.freeze({
      get: key => rpc('state.get', key),
      set: (key,value) => rpc('state.set', key,value),
      delete: key => rpc('state.delete', key)
    })
    return new Proxy(Object.freeze({
      query: (fn,arg,opts) => rpc('query',Function.prototype.toString.call(fn),arg,opts),
      fetch: (urls,opts) => rpc('fetch',urls,opts),
      navigate: (...args) => rpc('navigate',...args),
      click: (...args) => rpc('click',...args),
      hover: (...args) => rpc('hover',...args),
      drag: (...args) => rpc('drag',...args),
      hold: (...args) => rpc('hold',...args),
      tap: (...args) => rpc('tap',...args),
      longPress: (...args) => rpc('longPress',...args),
      swipe: (...args) => rpc('swipe',...args),
      fill: (...args) => rpc('fill',...args),
      compose: (...args) => rpc('compose',...args),
      press: (...args) => rpc('press',...args),
      scroll: opts => rpc('scroll',opts),
      snapshot: opts => rpc('snapshot',opts),
      wait: opts => rpc('wait',opts),
      state,
      saveArtifact: (...args) => rpc('saveArtifact',...args),
      network: Object.freeze({
        recent: (...args) => rpc('network.recent',...args),
        waitForResponse: (...args) => rpc('network.waitForResponse',...args),
        getBody: (...args) => rpc('network.getBody',...args)
      }),
      console: Object.freeze({recent: opts => rpc('console.recent',opts)}),
      screenshot: opts => rpc('screenshot',opts),
      async waitForDownload(trigger, opts) {
        const token = await rpc('download.begin')
        try { await trigger() }
        catch (error) {
          try { await rpc('download.cancel',token) } catch {}
          throw error
        }
        return rpc('download.await',token,opts)
      },
      async waitForPopup(trigger, opts) {
        const token = await rpc('popup.begin')
        try { await trigger() }
        catch (error) {
          try { await rpc('popup.cancel',token) } catch {}
          throw error
        }
        return rpc('popup.await',token,opts)
      },
      async withTab(target, fn, opts) {
        const close = opts?.closeAfter === true
        await rpc('tab.enter',target,close)
        try { return await fn(makeOps(target)) }
        finally { await rpc(close ? 'tab.closeDerived' : 'tab.leave',target) }
      }
    }), { get(target,key) {
      if (Object.hasOwn(target,key)) return target[key]
      throw Error('Unknown ops.'+String(key)+' (SDK v2.4). Available: '+Object.keys(target).join(', '))
    }})
  }
  const ops = makeOps()
  let aborted = false
  const listeners = new Set()
  const signal = Object.freeze({
    get aborted(){ return aborted },
    addEventListener(type, fn){ if(type==='abort')listeners.add(fn) },
    removeEventListener(type, fn){ if(type==='abort')listeners.delete(fn) },
    throwIfAborted(){ if(aborted)throw Error('Aborted') }
  })
  const log = (...args) => {
    if (logs.length >= 20) return
    const line = args.map(v=>typeof v==='string'?v:stringify(v)).join(' ').slice(0,1000)
    if (stringify([...logs,line]).length<=4000) logs.push(line)
  }
  // 共享区由沙箱创建，宿主仅复制 UTF-16 数据。双缓冲确保被强杀时仍能读上一份完整进度。
  // 每槽 1 个长度字 + 24002 个数据字：4000 字符的值最坏被 JSON 转义成约 24002 字符。
  const saved = new Uint16Array(new SharedArrayBuffer(${(1 + CHECKPOINT_STRIDE * 2) * 2}))
  const checkpoint = value => {
    const text = stringify(value)
    if (!text || text.length>${CHECKPOINT_LIMIT}) throw Error('checkpoint exceeds ${CHECKPOINT_LIMIT} serialized characters')
    progress = parse(text)
    const next = 1-Atomics.load(saved,0)
    const offset = 1+next*${CHECKPOINT_STRIDE}
    saved[offset] = text.length
    for(let i=0;i<text.length;i++)saved[offset+i+1] = text.charCodeAt(i)
    Atomics.store(saved,0,next)
    if (notify) { try { notify(progress) } catch {} }
  }
  let notify
  const fail = e => {
    let message, code
    try { message = String(e).slice(0,2000) } catch { message = 'Script error' }
    // 部分 Node/vm 版本会把全局只读 getter 抛出的异常折叠成 ReferenceError；仍统一给出 DOM 引导文案。
    if (message === 'ReferenceError: document is not defined' || message === 'ReferenceError: window is not defined')
      message = 'document/window is not available in script host; run DOM code inside await ops.query(() => ...)'
    try { code = e?.code } catch { code = undefined }
    done = {error:message, code}
    if (notify) { try { notify(progress) } catch {} }
  }
  const start = (fn, notifyProgress) => {
    notify = notifyProgress
    fn(ops,signal,log,checkpoint).then(value=>{
      const text = stringify(value)
      done = {text}
    }).catch(fail)
  }
  const pump = reply => {
    if (reply) {
      const {id,value,error,code,details} = parse(reply)
      const call = pending.get(id)
      pending.delete(id)
      if (call) {
        if (error) {
          const failure = Object.assign(Error(typeof error === 'string' ? error : String(error)), code ? {code} : {},
            details && typeof details === 'object' ? { details, ...details } : {})
          call.reject(failure)
        }
        else call.resolve(value)
      }
    }
    const request = aborted || done !== undefined ? undefined : queue.shift()
    return stringify({logs,checkpoint:progress,request,done})
  }
  const abort = () => {
    aborted = true
    for(const fn of listeners) { try { fn({type:'abort'}) } catch {} }
    queue.length = 0
    for(const call of pending.values())call.reject(Error('Aborted'))
    pending.clear()
    return stringify({checkpoint:progress,logs})
  }
  return {start,pump,abort,saved}
})()
`

type SourceEdit = { start: number; end: number; text: string; order: number }

// ops.query 的回调会被 toString 后在页面上下文单独执行，不能携带宿主侧的 __thrown 插桩代码。
function isQueryCall(node: Node & Record<string, unknown>): boolean {
  if (node.type !== 'CallExpression') return false
  const callee = node['callee'] as (Node & Record<string, unknown>) | undefined
  if (!callee || callee.type !== 'MemberExpression' || callee['computed'] === true) return false
  const object = callee['object'] as (Node & Record<string, unknown>) | undefined
  const property = callee['property'] as (Node & Record<string, unknown>) | undefined
  return object?.type === 'Identifier' && object['name'] === 'ops'
    && property?.type === 'Identifier' && property['name'] === 'query'
}

function collectEdits(source: string, root: Node): SourceEdit[] {
  const edits: SourceEdit[] = []
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    const node = value as Node & Record<string, unknown>
    if (typeof node.start !== 'number' || typeof node.end !== 'number') return
    if (node.type === 'ThrowStatement') {
      edits.push({ start: node.start, end: node.start, text: '{ __markFailure(); ', order: 1 })
      edits.push({ start: node.end, end: node.end, text: ' }', order: 2 })
    } else if (node.type === 'TryStatement' && node['handler']) {
      const body = (node['handler'] as { body: Node }).body
      edits.push({ start: node.start, end: node.start, text: '{ const __priorFailure = __thrown; ', order: 1 })
      edits.push({ start: body.start + 1, end: body.start + 1, text: '\n__thrown = __priorFailure;', order: 0 })
      edits.push({ start: node.end, end: node.end, text: ' }', order: 0 })
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (let index = 0; index < child.length; index++) {
          if (key === 'arguments' && index === 0 && isQueryCall(node)) continue
          visit(child[index])
        }
      }
      else visit(child)
    }
  }
  visit(root)
  return edits.sort((a, b) => a.start - b.start || a.order - b.order)
}

export function instrumentScript(source: string): string {
  let tree: Node
  try {
    tree = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    })
  } catch {
    return source
  }
  const edits = collectEdits(source, tree)
  if (edits.length === 0) return source
  const out: string[] = []
  let cursor = 0
  for (const edit of edits) {
    if (edit.start < cursor) continue
    out.push(source.slice(cursor, edit.start), edit.text)
    cursor = edit.end
  }
  out.push(source.slice(cursor))
  return out.join('')
}

export const instrumentPrologue = String.raw`
let __thrown = false
const __markFailure = () => { __thrown = true }
const __guardOps = target => {
  const copy = {}
  for (const key of Object.keys(target)) {
    const value = target[key]
    if (typeof value === 'function') copy[key] = (...args) => {
      if (__thrown) throw new Error('Script aborted: an exception is propagating; actions after throw are not dispatched')
      if (key === 'withTab') {
        const callback = args[1]
        args[1] = child => callback(__guardOps(child))
      }
      return value.apply(target, args)
    }
    else copy[key] = value !== null && typeof value === 'object' ? __guardOps(value) : value
  }
  return new Proxy(copy, {get(obj,key) {
    return Object.hasOwn(obj,key) ? obj[key] : target[key]
  }})
}
const ops = __guardOps(__rawOps)
`
const entry = String.raw`
const {workerData,parentPort} = require('node:worker_threads')
const vm = require('node:vm')
// Node 22+ 的普通 contextify 全局会把 getter 抛错折叠成 ReferenceError（globalThis.document 甚至静默成 undefined）；
// 有 DONT_CONTEXTIFY 时用真正的普通全局对象，让只读 getter 按规格直接抛出引导。旧 Node 退回原行为（下方 fail 仍兜底）。
const context = vm.createContext(vm.constants?.DONT_CONTEXTIFY ?? Object.create(null), {codeGeneration:{strings:false,wasm:false}})
let compilePosted = false
try {
  // 脚本宿主没有 DOM：顶层访问 document/window 立即抛出明确引导，避免只得到 ReferenceError。
  vm.runInContext(
    'for (const name of ["document", "window"]) Object.defineProperty(globalThis, name, {' +
    'get() { throw new Error("document/window is not available in script host; run DOM code inside await ops.query(() => ...)") },' +
    'enumerable: false, configurable: false })',
    context,
  )
  const bridge = vm.runInContext(workerData.bootstrap,context)
  parentPort.postMessage(bridge.saved)
  let fn
  try {
    fn = vm.runInContext('(async function(__rawOps,signal,__dshLog,checkpoint){"use strict";\n'+workerData.prologue+'\nconst log = __dshLog;\nreturn await (async function(){\n'+workerData.code+'\n}).call(this)\n})', context)
  } catch (error) {
    compilePosted = true
    parentPort.postMessage(JSON.stringify({compile_error:String(error?.message ?? error)}))
    throw error
  }
  bridge.start(fn, value => {
    parentPort.postMessage(JSON.stringify({progress:true,checkpoint:value}))
  })
  function tick(reply) {
    try {
      if(reply==='abort'){
        const last = bridge.abort()
        if(typeof last==='string' && last.length<10000)parentPort.postMessage(last)
        return
      }
      const text = bridge.pump(reply)
      if (typeof text !== 'string' || text.length>12000000) {
        const limitError = Error('output limit exceeded')
        limitError.code = 'OUTPUT_LIMIT'
        throw limitError
      }
      const message = JSON.parse(text)
      if (message.request || message.done) parentPort.postMessage(text)
      else setTimeout(tick,10)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'OUTPUT_LIMIT')
        parentPort.postMessage(JSON.stringify({ output_limit: true }))
      else parentPort.postMessage('null')
    }
  }
  parentPort.on('message',tick)
  setImmediate(tick)
} catch { if (!compilePosted) parentPort.postMessage('null') }
`

export function scriptWorker(code: string) {
  return new Worker(entry, {
    eval: true, execArgv: [], workerData: { code: instrumentScript(code), prologue: instrumentPrologue, bootstrap },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  })
}
