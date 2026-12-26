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
        if (typeof target === 'string' && new RegExp('^https?://', 'i').test(target.trim())) {
          throw Error('ops.withTab expects a held session_id (e.g. from ops.waitForPopup), not a URL (' + target + '); use ops.navigate(url) or ops.fetch(url) instead.')
        }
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
    else if (message === 'ReferenceError: atob is not defined' || message === 'ReferenceError: btoa is not defined')
      message += ' (atob/btoa are not available in script host; for PDFs use extracted p.text / p.pdf, for downloads use ops.saveArtifact, or run inside ops.query(() => ...))'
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
    const requests = aborted || done !== undefined ? [] : queue.splice(0, queue.length)
    return stringify({logs,checkpoint:progress,requests,done})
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
    } else if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')
      && node['async'] === true && node['generator'] !== true) {
      // __thrown 不能跨 async 函数（Promise 边界）长期共享：每个 async 调用在独立闭包里保存并在出口 finally 恢复。
      // 这样 .catch() 或 Promise.all 分支捕获异常后不会误熔断后续 ops，而函数内部 finally 仍看到未清的传播标记。
      const body = node['body'] as Node
      if (body.type === 'BlockStatement') {
        edits.push({
          start: body.start + 1, end: body.start + 1,
          text: '\n{ let __scopeFailure = __thrown; try { return await (async () => {\n', order: -10,
        })
        edits.push({
          start: body.end - 1, end: body.end - 1,
          text: '\n})() } finally { __thrown = __scopeFailure } }\n', order: 10,
        })
      } else {
        edits.push({
          start: body.start, end: body.start,
          text: '{ let __scopeFailure = __thrown; try { return (', order: -10,
        })
        edits.push({
          start: body.end, end: body.end,
          text: '); } finally { __thrown = __scopeFailure } }', order: 10,
        })
      }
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
  // 在 VM 沙箱内用纯 JS 定义无 I/O 的 URL / URLSearchParams，绝不直接注入宿主构造器（防止经 constructor.constructor 逃逸）。
  vm.runInContext(
    '(() => {'
    + 'class SandboxURLSearchParams {'
    + '  #entries = [];'
    + '  constructor(init) {'
    + '    if (init == null) return;'
    + '    if (typeof init === "string") {'
    + '      const raw = init.startsWith("?") ? init.slice(1) : init;'
    + '      if (!raw) return;'
    + '      for (const part of raw.split("&")) {'
    + '        if (!part) continue;'
    + '        const eq = part.indexOf("=");'
    + '        const k = eq >= 0 ? part.slice(0, eq) : part;'
    + '        const v = eq >= 0 ? part.slice(eq + 1) : "";'
    + '        this.#entries.push([decodeURIComponent(k.replace(/\\+/g, " ")), decodeURIComponent(v.replace(/\\+/g, " "))]);'
    + '      }'
    + '    } else if (Array.isArray(init)) {'
    + '      for (const pair of init) if (pair && pair.length >= 2) this.#entries.push([String(pair[0]), String(pair[1])]);'
    + '    } else if (typeof init === "object") {'
    + '      for (const [k, v] of Object.entries(init)) this.#entries.push([k, String(v)]);'
    + '    }'
    + '  }'
    + '  get(name) { const hit = this.#entries.find(([k]) => k === String(name)); return hit ? hit[1] : null; }'
    + '  getAll(name) { const n = String(name); return this.#entries.filter(([k]) => k === n).map(([, v]) => v); }'
    + '  has(name) { const n = String(name); return this.#entries.some(([k]) => k === n); }'
    + '  set(name, value) {'
    + '    const n = String(name), v = String(value); let replaced = false;'
    + '    this.#entries = this.#entries.filter(([k]) => { if (k !== n) return true; if (!replaced) { replaced = true; return true; } return false; }).map(([k, old]) => k === n ? [k, v] : [k, old]);'
    + '    if (!replaced) this.#entries.push([n, v]);'
    + '  }'
    + '  append(name, value) { this.#entries.push([String(name), String(value)]); }'
    + '  delete(name) { const n = String(name); this.#entries = this.#entries.filter(([k]) => k !== n); }'
    + '  entries() { return this.#entries.map(p => [p[0], p[1]])[Symbol.iterator](); }'
    + '  keys() { return this.#entries.map(p => p[0])[Symbol.iterator](); }'
    + '  values() { return this.#entries.map(p => p[1])[Symbol.iterator](); }'
    + '  forEach(cb, thisArg) { for (const [k, v] of this.#entries) cb.call(thisArg, v, k, this); }'
    + '  [Symbol.iterator]() { return this.entries(); }'
    + '  toString() { return this.#entries.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&"); }'
    + '}'
    + 'class SandboxURL {'
    + '  constructor(input, base) {'
    + '    let raw = String(input);'
    + '    const re = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/;'
    + '    if (!re.exec(raw) && base !== undefined) {'
    + '      const b = base instanceof SandboxURL ? base : new SandboxURL(String(base));'
    + '      if (raw.startsWith("//")) raw = b.protocol + raw;'
    + '      else if (raw.startsWith("/")) raw = b.origin + raw;'
    + '      else if (raw.startsWith("?")) raw = b.origin + b.pathname + raw;'
    + '      else if (raw.startsWith("#")) raw = b.origin + b.pathname + b.search + raw;'
    + '      else { const dir = b.pathname.slice(0, b.pathname.lastIndexOf("/") + 1); raw = b.origin + dir + raw; }'
    + '    }'
    + '    const m = re.exec(raw);'
    + '    if (!m) throw new TypeError("Invalid URL: " + input);'
    + '    this.protocol = m[1].toLowerCase() + ":";'
    + '    const authority = m[2]; const at = authority.lastIndexOf("@"); const hostPart = at >= 0 ? authority.slice(at + 1) : authority;'
    + '    this.host = hostPart;'
    + '    const colon = hostPart.startsWith("[") ? hostPart.indexOf("]:") : hostPart.lastIndexOf(":");'
    + '    if (colon >= 0) {'
    + '      this.hostname = hostPart.startsWith("[") ? hostPart.slice(0, colon + 1) : hostPart.slice(0, colon);'
    + '      this.port = hostPart.startsWith("[") ? hostPart.slice(colon + 2) : hostPart.slice(colon + 1);'
    + '    } else { this.hostname = hostPart; this.port = ""; }'
    + '    this.origin = this.protocol + "//" + this.host;'
    + '    this.pathname = m[3] || "/"; this.search = m[4] || ""; this.hash = m[5] || "";'
    + '    this.searchParams = new SandboxURLSearchParams(this.search);'
    + '    this.href = this.origin + this.pathname + this.search + this.hash;'
    + '  }'
    + '  toString() { const qs = this.searchParams.toString(); return this.origin + this.pathname + (qs ? "?" + qs : "") + this.hash; }'
    + '  toJSON() { return this.toString(); }'
    + '}'
    + 'globalThis.URL = SandboxURL; globalThis.URLSearchParams = SandboxURLSearchParams;'
    + '})()',
    context,
  )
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
  let pollTimer = null
  let immediatePending = false
  let stopped = false
  function clearTimers() {
    if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null }
  }
  function schedulePoll() {
    if (stopped || pollTimer !== null) return
    pollTimer = setTimeout(() => { pollTimer = null; tick() }, 10)
  }
  function tick(reply) {
    try {
      if(reply==='abort'){
        stopped = true
        clearTimers()
        const last = bridge.abort()
        if(typeof last==='string' && last.length<10000)parentPort.postMessage(last)
        return
      }
      if (stopped) return
      const text = bridge.pump(reply)
      if (typeof text !== 'string' || text.length>12000000) {
        stopped = true
        clearTimers()
        const limitError = Error('output limit exceeded')
        limitError.code = 'OUTPUT_LIMIT'
        throw limitError
      }
      const message = JSON.parse(text)
      if (message.requests.length > 0 || message.done) parentPort.postMessage(text)
      if (message.done) {
        stopped = true
        clearTimers()
        return
      }
      if (reply && !immediatePending) {
        immediatePending = true
        setImmediate(() => { immediatePending = false; tick() })
      }
      schedulePoll()
    } catch (error) {
      stopped = true
      clearTimers()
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
