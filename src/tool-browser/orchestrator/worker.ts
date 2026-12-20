import { Worker } from 'node:worker_threads'

// 脚本与桥接器分开编译。沙箱只接收字符串，不能拿到 parentPort、宿主函数或 Promise。
const bootstrap = String.raw`
(() => {
  const pending = new Map(), queue = []
  let id = 0, logs = [], progress, done
  const stringify = JSON.stringify, parse = JSON.parse
  const rpc = (op, ...args) => new Promise((resolve, reject) => {
    const request = stringify({ id: ++id, op, args })
    if (request.length > 10500000 || pending.size >= 100) throw Error('RPC budget exceeded')
    pending.set(id, { resolve, reject })
    queue.push(request)
  })
  const state = Object.freeze({
    get: key => rpc('state.get', key),
    set: (key,value) => rpc('state.set', key,value),
    delete: key => rpc('state.delete', key)
  })
  const ops = new Proxy(Object.freeze({
    query: (fn,arg,opts) => rpc('query',Function.prototype.toString.call(fn),arg,opts),
    click: (...args) => rpc('click',...args),
    fill: (...args) => rpc('fill',...args),
    press: (...args) => rpc('press',...args),
    scroll: opts => rpc('scroll',opts),
    snapshot: opts => rpc('snapshot',opts),
    wait: opts => rpc('wait',opts),
    saveArtifact: (...args) => rpc('saveArtifact',...args),
    state
  }), { get(target,key) {
    if (Object.hasOwn(target,key)) return target[key]
    throw Error('Unknown ops.'+String(key)+' (SDK v2.0). Available: '+Object.keys(target).join(', '))
  }})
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
  const saved = new Uint16Array(new SharedArrayBuffer(8003*2))
  const checkpoint = value => {
    const text = stringify(value)
    if (!text || text.length>4000) throw Error('checkpoint exceeds 4000 characters')
    progress = parse(text)
    const next = 1-Atomics.load(saved,0)
    const offset = 1+next*4001
    saved[offset] = text.length
    for(let i=0;i<text.length;i++)saved[offset+i+1] = text.charCodeAt(i)
    Atomics.store(saved,0,next)
  }
  const fail = e => { done = {error:String(e).slice(0,2000),code:e?.code} }
  const start = fn => {
    fn(ops,signal,log,checkpoint).then(value=>{
      const text = stringify(value)
      done = {text}
    }).catch(fail)
  }
  const pump = reply => {
    if (reply) {
      const {id,value,error,code} = parse(reply)
      const call = pending.get(id)
      pending.delete(id)
      if (error) call.reject(Object.assign(Error(error),{code}))
      else call.resolve(value)
    }
    return stringify({logs,checkpoint:progress,request:queue.shift(),done})
  }
  const abort = () => {
    aborted = true
    for(const fn of listeners) { try { fn({type:'abort'}) } catch {} }
    for(const call of pending.values())call.reject(Error('Aborted'))
    return stringify({checkpoint:progress,logs})
  }
  return {start,pump,abort,saved}
})()
`

const entry = String.raw`
const {workerData,parentPort} = require('node:worker_threads')
const vm = require('node:vm')
const context = vm.createContext(Object.create(null), {codeGeneration:{strings:false,wasm:false}})
try {
  const bridge = vm.runInContext(workerData.bootstrap,context)
  parentPort.postMessage(bridge.saved)
  const fn = vm.runInContext('(async function(ops,signal,log,checkpoint){"use strict";\n'+workerData.code+'\n})', context)
  bridge.start(fn)
  function tick(reply) {
    try {
      if(reply==='abort'){
        const last = bridge.abort()
        if(typeof last==='string' && last.length<10000)parentPort.postMessage(last)
        return
      }
      const text = bridge.pump(reply)
      if (typeof text !== 'string' || text.length>12000000) throw Error()
      const message = JSON.parse(text)
      if (message.request || message.done) parentPort.postMessage(text)
      else setTimeout(tick,10)
    } catch { parentPort.postMessage('null') }
  }
  parentPort.on('message',tick)
  setImmediate(tick)
} catch { parentPort.postMessage('null') }
`

export function scriptWorker(code: string) {
  return new Worker(entry, {
    eval: true, execArgv: [], workerData: { code, bootstrap },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  })
}
