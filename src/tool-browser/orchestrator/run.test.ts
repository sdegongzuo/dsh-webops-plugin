import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { BrowserError } from '../../browser/types.ts'
import { scriptInput } from '../../browser/script-input.ts'
import { runScript } from './run.ts'

const options = { timeout: 2000, maxOps: 40, assertHeld() {}, async call() { return 1 } }

it('下载等待 timeoutMs 的 null 按默认处理，负数拒绝',async()=>{
  let awaited = false
  const result = await runScript({...options, code:"return ops.waitForDownload(()=>1,{timeoutMs:null})",
    async call(op) { if (op === 'download.await') awaited = true; return 1 },
  })
  expect(awaited).toBe(true)
  expect(result.text).toBe('1')
  await expect(runScript({...options, code:"return ops.waitForDownload(()=>1,{timeoutMs:-1})",
    async call() { return 1 },
  })).rejects.toMatchObject({code:'BROWSER_INVALID_PARAMS'})
})

it('轮询连续同错三次触发熔断，成功重复六次仍豁免',async ()=>{
  await expect(runScript({...options,
    code:"for(let i=0;i<3;i++){try{await ops.network.waitForResponse({urlIncludes:'/api'})}catch{}}",
    async call(op) {
      if (op === 'network.waitForResponse') throw new BrowserError('boom','BROWSER_INVALID_PARAMS')
      return 1
    },
  })).rejects.toMatchObject({code:'BROWSER_EXECUTE_CIRCUIT_OPEN'})
  const ok = await runScript({...options,
    code:"for(let i=0;i<6;i++)await ops.network.waitForResponse({urlIncludes:'/api'}); return 1",
    async call() { return 1 },
  })
  expect(ok.text).toBe('1')
})

it('timeoutMs 非正数报 BROWSER_INVALID_PARAMS，覆盖轮询与 ops.wait',async ()=>{
  const calls: string[] = []
  for (const code of [
    "await ops.network.waitForResponse({}, {timeoutMs:0})",
    "await ops.network.waitForResponse({}, {timeoutMs:-100})",
    "await ops.wait({text:'x', timeoutMs:0})",
    "await ops.wait({text:'x', timeoutMs:-100})",
  ]) {
    await expect(runScript({...options,code,async call(op){calls.push(op); return 1}}))
      .rejects.toMatchObject({code:'BROWSER_INVALID_PARAMS'})
  }
  expect(calls).toEqual([])
})

it('下载触发抛错时即使取消失败也保留原始异常',async()=>{
  const calls:string[] = []
  await expect(runScript({...options,code:"return ops.waitForDownload(()=>{throw Error('original')})",
    async call(op) {
      calls.push(op)
      if (op === 'download.cancel') throw new BrowserError('cleanup','BROWSER_INVALID_PARAMS')
      return 1
    },
  })).rejects.toThrow('original')
  expect(calls).toEqual(['download.begin','download.cancel'])
})

it('脚本已失败时不再派发未等待的动作，包括空字符串异常', async () => {
  const calls: string[] = []
  await expect(runScript({ ...options, code: "ops.click('e1'); throw ''",
    async call(op) { calls.push(op) },
  })).rejects.toMatchObject({code:'BROWSER_EXECUTE_SCRIPT_ERROR'})
  expect(calls).toEqual([])
})

it('抛错对象无法转字符串时仍按脚本错误处理', async () => {
  await expect(runScript({ ...options, code: 'throw Object.create(null)' }))
    .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
})

it('输入单步超时按前台预算收缩，人工占前台时报前台忙', async () => {
  const start = Date.now()
  await expect(runScript({ ...options, timeout: 5000, foregroundBudgetMs: 50,
    code: "await ops.click('e1')",
    call(_op, _args, signal) {
      scriptInput.get(signal!)!(true)
      return new Promise(() => {})
    },
  })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_FOREGROUND_BUSY' })
  expect(Date.now() - start).toBeLessThan(3000)
})

it('抛出后 finally 中 await 的点击不再派发', async () => {
  const clicks: string[] = []
  await expect(runScript({ ...options,
    code: "try { throw new Error('x') } finally { await ops.click('e1') }",
    async call(op) { clicks.push(op) },
  })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  expect(clicks).toEqual([])
})

it('catch 处理过的异常不阻断后续动作', async () => {
  const calls: string[] = []
  await runScript({ ...options,
    code: "try { throw new Error('x') } catch (e) { log('handled') } await ops.snapshot()",
    async call(op) { calls.push(op); return 1 },
  })
  expect(calls).toEqual(['snapshot'])
})

it('catch 后再抛出仍阻断后续点击', async () => {
  const clicks: string[] = []
  await expect(runScript({ ...options,
    code: "try { throw new Error('x') } catch (e) { throw e } finally { await ops.click('e1') }",
    async call(op) { clicks.push(op); return 1 },
  })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  expect(clicks).toEqual([])
})

it('条件 throw 不破坏 if/else 的单语句绑定', async () => {
  const calls: string[] = []
  await runScript({ ...options,
    code: "if (false) throw new Error('x'); else await ops.snapshot()",
    async call(op) { calls.push(op); return 1 },
  })
  expect(calls).toEqual(['snapshot'])
})

it('字符串与注释里的 throw 字样不触发插桩', async () => {
  const calls: string[] = []
  await runScript({ ...options,
    code: "log('throw catch'); /* throw */ await ops.snapshot()",
    async call(op) { calls.push(op); return 1 },
  })
  expect(calls).toEqual(['snapshot'])
})
it('同步空转仍能交回已保存进度', async () => {
  await expect(runScript({ ...options, code:'checkpoint("first"); while(true){}', timeout:600 }))
    .rejects.toThrow(/first/)
})

it('checkpoint 值未超 4000 字符时，同步死循环仍应带回进度', async () => {
  const value = '"\\'.repeat(1990) + 'MARK'
  await expect(runScript({ ...options, timeout: 600,
    code: `checkpoint(${JSON.stringify(value)}); while(true){}`,
  })).rejects.toThrow(/Untrusted progress:.*MARK/)
})

it('恰好 4000 字符的 checkpoint 应可回读', async () => {
  const value = 'A'.repeat(4000)
  await expect(runScript({ ...options, timeout: 600,
    code: `checkpoint(${JSON.stringify(value)}); while(true){}`,
  })).rejects.toThrow(/AAAAAAAAAAAAAAAAAAAA/)
})

it('脚本禁止动态编译和访问宿主', async () => {
  for (const code of ['eval("1")', 'new Function("return 1")', 'ops.click.constructor.constructor("return 1")()', 'process.cwd()']) {
    await expect(runScript({ ...options, code })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  }
})

it('强制终止空转脚本，区分超步和无进展', async () => {
  await expect(runScript({ ...options, code:'while(true){}', timeout:200 })).rejects.toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
  const code = 'for(let i=0;i<6;i++)await ops.snapshot()'
  const failure = await runScript({ ...options, code, maxOps:2 }).catch(error => error)
  expect(failure).toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
  expect(failure.message).toContain('used_ops=2/2')
  expect(failure.message).toContain('avoid long ops.wait')
  expect(failure.message).toContain('mode="page"')
  await expect(runScript({ ...options, code })).rejects.toMatchObject({code:'BROWSER_EXECUTE_CIRCUIT_OPEN'})
})

it('接管中断挂起等待并保留进度，不执行后续输入', async () => {
  let held = false, start = 0, cancelled = false
  const calls: string[] = []
  await expect(runScript({
    ...options,
    code: 'checkpoint("saved"); await ops.wait({ms:2000}); await ops.click("e1")',
    assertHeld() { if (held) throw new BrowserError('taken','BROWSER_HUMAN_HOLDING') },
    call(op,_,signal) {
      calls.push(op)
      start = performance.now()
      held = true
      return new Promise(resolve => signal.addEventListener('abort',()=>{cancelled=true;resolve(null)}))
    },
  })).rejects.toThrow(/human_takeover_aborted.*saved/)
  expect(performance.now()-start).toBeLessThan(500)
  expect(cancelled).toBe(true)
  expect(calls).toEqual(['wait'])
})

it('子标签共用预算、追踪及深度上限', async () => {
  const code = "return ops.withTab('child', t=>t.network.recent())"
  expect((await runScript({...options,code})).trace).toContainEqual(expect.objectContaining({tab:'child',op:'network.recent'}))
  await expect(runScript({...options,code,maxOps:1})).rejects.toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
  await expect(runScript({...options,code:"const f=()=>ops.withTab('child',f); await f()"}))
    .rejects.toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
})

function saved(name: string, extra: Record<string, unknown> = {}) {
  return {
    path: join(tmpdir(), 'webops-artifacts', 'fixture', name), name, mime: 'application/json',
    bytes: 11, sha256: 'a'.repeat(64), sample: '{"ok":true}', ...extra,
  }
}

it('saveArtifact 仅 return {ok:true} 时也记录落盘清单，且不含 sample', async () => {
  const file = saved('out.json')
  const result = await runScript({ ...options,
    code: "await ops.saveArtifact('out.json',{ok:true}); return {ok:true}",
    async call(op) { return op === 'saveArtifact' ? file : 1 },
  })
  expect(result.text).toBe('{"ok":true}')
  expect(result.artifacts).toEqual([{
    path: file.path, name: 'out.json', mime: 'application/json', bytes: 11, sha256: file.sha256,
  }])
  expect(result.artifacts?.[0]).not.toHaveProperty('sample')
})

it('脚本返回 undefined 仍带 artifacts；未落盘时结果不含 artifacts 字段', async () => {
  const savedOnly = await runScript({ ...options,
    code: "await ops.saveArtifact('only.json',{a:1})",
    async call(op) { return op === 'saveArtifact' ? saved('only.json') : 1 },
  })
  expect(savedOnly.text).toBeUndefined()
  expect(savedOnly.artifacts).toEqual([expect.objectContaining({ path: expect.any(String), name: 'only.json' })])
  const plain = await runScript({ ...options, code: 'return 1' })
  expect(plain).not.toHaveProperty('artifacts')
  const getBodyInline = await runScript({ ...options,
    code: "return await ops.network.getBody('req-1')",
    async call(op) { return op === 'network.getBody' ? { truncated: false, text: '{"ok":true}' } : 1 },
  })
  expect(JSON.parse(getBodyInline.text ?? 'null')).toEqual({ truncated: false, text: '{"ok":true}' })
  expect(getBodyInline).not.toHaveProperty('artifacts')
})

it('screenshot、waitForDownload 与 network.getBody(saveAs) 的落盘都记入 artifacts', async () => {
  const shot = saved('shot-1.png', { mime: 'image/png', bytes: 3, sample: 'iVBORw0KGgo=' })
  const download = saved('report.txt', { mime: 'text/plain', bytes: 4, sample: 'data' })
  const body = saved('body.json', { mime: 'text/plain', bytes: 11, sample: '{"ok":true}' })
  const result = await runScript({ ...options,
    code: `
      await ops.screenshot()
      await ops.waitForDownload(() => ops.click('e1'), { saveAs: 'report.txt' })
      await ops.network.getBody('req-1', { saveAs: 'body.json' })
      return { ok: true }
    `,
    async call(op) {
      if (op === 'screenshot') return shot
      if (op === 'download.begin') return 1
      if (op === 'download.await') return download
      if (op === 'network.getBody') return { truncated: false, artifact: {
        path: body.path, name: body.name, mime: body.mime, bytes: body.bytes, sha256: body.sha256,
      } }
      if (op === 'click') return { epoch: 1, navigated: false }
      return 1
    },
  })
  expect(result.artifacts?.map(item => item.name)).toEqual(['shot-1.png', 'report.txt', 'body.json'])
  for (const item of result.artifacts ?? [])
    expect(Object.keys(item).sort()).toEqual(['bytes', 'mime', 'name', 'path', 'sha256'])
  expect(result.artifacts?.[2]).toEqual({ path: body.path, name: 'body.json', mime: 'text/plain', bytes: 11, sha256: body.sha256 })
})

it('超过 50 步 trace 截断时 artifacts 仍完整保留', async () => {
  const result = await runScript({ ...options, timeout: 5000, maxOps: 60,
    code: "for (let i = 0; i < 51; i++) await ops.saveArtifact('f' + i + '.json', i); return {ok:true}",
    async call(_op, args) { return saved(String(args[0])) },
  })
  expect(result.trace_truncated).toBe(true)
  expect(result.trace).toHaveLength(50)
  expect(result.artifacts).toHaveLength(51)
  expect(result.artifacts?.map(item => item.name)).toEqual(Array.from({ length: 51 }, (_, i) => `f${i}.json`))
})
