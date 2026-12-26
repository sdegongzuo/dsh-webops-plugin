import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { BrowserError } from '../../browser/types.ts'
import { scriptInput } from '../../browser/script-input.ts'
import { resolveStepTimeoutMs, runScript, MAX_CONCURRENT_FETCH } from './run.ts'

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

it('各类操作步骤预算覆盖操作超时并留出清理余量', () => {
  expect(resolveStepTimeoutMs('fetch', undefined, 1000)).toBe(20_000)
  expect(resolveStepTimeoutMs('fetch', { timeoutMs: 20_000 }, 1000)).toBe(25_000)
  expect(resolveStepTimeoutMs('fetch', { timeoutMs: 60_000 }, 1000)).toBe(65_000)
  expect(resolveStepTimeoutMs('query', { timeoutMs: 12_000 }, 1000)).toBe(13_000)
  expect(resolveStepTimeoutMs('network.waitForResponse', { timeoutMs: 8_000 }, 1000)).toBe(9_000)
  expect(resolveStepTimeoutMs('wait', { timeoutMs: 200 }, 1000)).toBe(1_200)
  expect(resolveStepTimeoutMs('navigate', { timeoutMs: 30_000 }, 1000)).toBe(31_000)
  expect(resolveStepTimeoutMs('click', { timeoutMs: 4_000 }, 1000)).toBe(6_000)
})

it('ops.fetch 的 timeoutMs 取第二参并拒绝非正值', async () => {
  let fetched = false
  await expect(runScript({ ...options, code: "return ops.fetch(['https://example.com'], { timeoutMs: 0 })",
    async call() { fetched = true; return 1 },
  })).rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS' })
  expect(fetched).toBe(false)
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
  expect(failure.message).toContain('ops.fetch')
  expect(failure.message).toContain('1-50 URLs')
  expect(failure.message).toContain('max_ops defaults to 100')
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

it('ops.saveArtifact 覆盖同名文件时更新回执元数据而非保留首次写入', async () => {
  let count = 0
  const result = await runScript({ ...options,
    code: `
      await ops.saveArtifact('summary.json', { v: 1 })
      await ops.saveArtifact('summary.json', { v: 2, extra: true }, { overwrite: true })
      return { ok: true }
    `,
    async call(op) {
      if (op === 'saveArtifact') {
        count += 1
        return count === 1
          ? saved('summary.json', { bytes: 7, sha256: 'sha-v1', sample: '{"v":1}' })
          : saved('summary.json', { bytes: 20, sha256: 'sha-v2', sample: '{"v":2,"extra":true}' })
      }
      return 1
    },
  })
  expect(result.artifacts).toHaveLength(1)
  expect(result.artifacts?.[0]).toMatchObject({ name: 'summary.json', bytes: 20, sha256: 'sha-v2' })
})

it('用户代码可声明 const log，既有 log() 调用保持兼容', async () => {
  const local = await runScript({ ...options, code: "const log = []; log.push('local'); return log" })
  expect(local.text).toBe('["local"]')
  const hostLog = await runScript({ ...options, code: "log('host'); const log2 = 1; return log2" })
  expect(hostLog.logs).toEqual(['host'])
})

it('编译失败报告 compile_error、execute_state=not_started 且 action_sent=false', async () => {
  let called = false
  const failure = await runScript({ ...options, code: 'const =;', async call() { called = true } }).catch(error => error)
  expect(failure).toMatchObject({
    code: 'BROWSER_EXECUTE_SCRIPT_ERROR', executeState: 'not_started', actionSent: 'false', dispatchState: 'not_dispatched', retry: 'retry',
  })
  expect(String(failure.message)).toContain('execute_state=not_started')
  expect(String(failure.message)).toContain('error_kind=compile_error')
  expect(called).toBe(false)
})

it('顶层 DOM 全局误用在任何浏览器操作派发前以 compile_error 拦截', async () => {
  let called = false
  const failure = await runScript({
    ...options, code: "await ops.navigate('https://example.com'); return location.pathname",
    async call() { called = true; return 1 },
  }).catch(error => error)
  expect(failure).toMatchObject({
    code: 'BROWSER_EXECUTE_SCRIPT_ERROR', executeState: 'not_started', actionSent: 'false', dispatchState: 'not_dispatched', retry: 'retry',
  })
  expect(String(failure.message)).toContain('error_kind=compile_error')
  expect(String(failure.message)).toContain('Top-level script runs in a Worker without DOM global "location"; move page/location reads inside ops.query(() => ...).')
  expect(called).toBe(false)
})

it('运行错误消息含 compile_error 字样且已派发写动作时不误判为 compile', async () => {
  const failure = await runScript({
    ...options, code: "await ops.click('e1'); throw new Error('runtime compile_error from page script')",
    async call(_op, _args, _signal, _log, _tab, markDispatched) {
      markDispatched?.()
      return { ok: true }
    },
  }).catch(error => error)
  expect(String(failure.message)).toContain('error_kind=runtime_error')
  expect(String(failure.message)).not.toContain('execute_state=not_started. error_kind=compile_error')
  expect(failure.executeState).not.toBe('not_started')
})

it('输出超限归类 output_limit_exceeded 且未派发 action_sent=false', async () => {
  const failure = await runScript({ ...options, timeout: 10000, code: "return 'x'.repeat(13000000)" }).catch(error => error)
  expect(failure).toMatchObject({ code: 'BROWSER_EXECUTE_OUTPUT_LIMIT', actionSent: 'false', dispatchState: 'not_dispatched' })
  expect(String(failure.message)).toContain('error_kind=output_limit_exceeded')
  expect(String(failure.message)).toContain('result_state=execution_failed')
})

it('运行错误仅在真实派发后 action_sent=true', async () => {
  const notSent = await runScript({
    ...options, code: "await ops.click('e1'); throw new Error('boom')",
    async call() { throw new BrowserError('rejected before dispatch', 'BROWSER_INVALID_PARAMS') },
  }).catch(error => error)
  expect(notSent).toMatchObject({ actionSent: 'false', dispatchState: 'not_dispatched' })
  expect(String(notSent.message)).toContain('result_state=execution_failed')

  const sent = await runScript({
    ...options, code: "await ops.click('e1'); throw new Error('boom')",
    async call(_op, _args, _signal, _log, _tab, markDispatched) {
      markDispatched?.()
      throw new BrowserError('boom', 'BROWSER_EXECUTE_SCRIPT_ERROR')
    },
  }).catch(error => error)
  expect(sent).toMatchObject({ actionSent: 'true' })
})

it('单步 wait 超时可被 .catch() 捕获并继续后续步骤，整批预算仍不可绕过', async () => {
  const calls: string[] = []
  const result = await runScript({ ...options, timeout: 4000, code: `
    let caught
    try { await ops.wait({ text: 'x', timeoutMs: 200 }) } catch (error) {
      caught = { code: error.code, op: error.op, retryable: error.retryable, elapsed: error.elapsedMs }
    }
    const title = await ops.query(() => document.title)
    return { caught, title }
  `, async call(op, _args, signal) {
    calls.push(op)
    if (op === 'wait') return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    return 'ok'
  } })
  expect(calls).toEqual(['wait', 'query'])
  expect(JSON.parse(result.text!)).toEqual({ caught: { code: 'STEP_TIMEOUT', op: 'wait', retryable: true, elapsed: expect.any(Number) }, title: 'ok' })
  expect(result.trace).toContainEqual(expect.objectContaining({ op: 'wait', ok: false, err_code: 'STEP_TIMEOUT' }))

  const budgetFailure = await runScript({ ...options, timeout: 300, code: `
    try { await new Promise(() => {}) } catch {}
    return 1
  ` }).catch(error => error)
  expect(budgetFailure).toMatchObject({ code: 'BROWSER_EXECUTE_BUDGET_EXCEEDED' })
})

it('ops.wait 内层未满足抛出的 STEP_TIMEOUT 同样带 op/retryable/elapsedMs 且可捕获', async () => {
  const result = await runScript({ ...options, timeout: 4000, code: `
    let caught
    try { await ops.wait({ text: 'missing', timeoutMs: 100 }) } catch (error) {
      caught = { code: error.code, op: error.op, retryable: error.retryable, hasElapsed: typeof error.elapsedMs === 'number' }
    }
    return { caught }
  `, async call(op) {
    if (op === 'wait') throw new BrowserError('Step timeout: wait', 'STEP_TIMEOUT' as BrowserError['code'])
    return 'ok'
  } })
  expect(JSON.parse(result.text!)).toEqual({ caught: { code: 'STEP_TIMEOUT', op: 'wait', retryable: true, hasElapsed: true } })
  expect(result.trace).toContainEqual(expect.objectContaining({ op: 'wait', ok: false, err_code: 'STEP_TIMEOUT' }))
})

it('沙箱内可用纯 JS URL / URLSearchParams，且无法经 constructor.constructor 逃逸', async () => {
  const result = await runScript({ ...options, code: `
    const u = new URL('/items/42?a=1&b=two', 'https://example.com/dir/page');
    u.searchParams.set('c', '3');
    let escaped = false;
    try {
      escaped = Boolean(u.constructor.constructor('return typeof process')());
    } catch (e) {
      escaped = false;
    }
    return { href: u.toString(), path: u.pathname, host: u.hostname, a: u.searchParams.get('a'), c: u.searchParams.get('c'), escaped };
  ` })
  expect(JSON.parse(result.text!)).toEqual({
    href: 'https://example.com/items/42?a=1&b=two&c=3',
    path: '/items/42',
    host: 'example.com',
    a: '1',
    c: '3',
    escaped: false,
  })
})

it('Promise.all 中的只读 ops.fetch 真正并发且遵守并发上限', async () => {
  let active = 0
  let peak = 0
  const totalUrls = MAX_CONCURRENT_FETCH + 4
  const start = Date.now()
  const result = await runScript({
    ...options,
    timeout: 5000,
    code: `
      const urls = ${JSON.stringify(Array.from({ length: totalUrls }, (_, i) => `https://example.com/${i}`))}
      return await Promise.all(urls.map(u => ops.fetch([u])))
    `,
    async call(op, args) {
      expect(op).toBe('fetch')
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 40))
      active--
      return (args[0] as string[])[0]
    },
  })
  const elapsed = Date.now() - start
  expect(JSON.parse(result.text!)).toHaveLength(totalUrls)
  expect(peak).toBe(MAX_CONCURRENT_FETCH)
  // 10 个 40ms 请求串行需 ≥400ms，上限 6 并发只需 2 波约 80-180ms
  expect(elapsed).toBeLessThan(350)
})

it('ops.fetch 并发不越过有状态屏障，且兄弟并发失败不互相覆盖错误码', async () => {
  const events: string[] = []
  let activeFetch = 0
  let clickSawActiveFetch = false
  const result = await runScript({
    ...options,
    timeout: 5000,
    code: `
      const p1 = ops.fetch(['https://example.com/1'])
      const p2 = ops.fetch(['https://example.com/2'])
      const c = ops.click('e1')
      const p3 = ops.fetch(['https://example.com/3'])
      return await Promise.all([p1, p2, c, p3])
    `,
    async call(op, args) {
      const label = op === 'fetch' ? (args[0] as string[])[0]! : op
      events.push('start:' + label)
      if (op === 'fetch') {
        activeFetch++
        await new Promise(resolve => setTimeout(resolve, 35))
        activeFetch--
      } else {
        if (activeFetch > 0) clickSawActiveFetch = true
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      events.push('end:' + label)
      return label
    },
  })
  expect(clickSawActiveFetch).toBe(false)
  const clickStart = events.indexOf('start:click')
  const clickEnd = events.indexOf('end:click')
  expect(events.indexOf('end:https://example.com/1')).toBeLessThan(clickStart)
  expect(events.indexOf('end:https://example.com/2')).toBeLessThan(clickStart)
  expect(events.indexOf('start:https://example.com/3')).toBeGreaterThan(clickEnd)
  expect(JSON.parse(result.text!)).toEqual([
    'https://example.com/1',
    'https://example.com/2',
    'click',
    'https://example.com/3',
  ])

  const failure = await runScript({
    ...options,
    timeout: 5000,
    code: `
      return await Promise.all([
        ops.fetch(['https://example.com/fail']),
        ops.fetch(['https://example.com/ok']),
      ])
    `,
    async call(_op, args) {
      const url = (args[0] as string[])[0]
      if (url?.endsWith('/fail')) {
        await new Promise(resolve => setTimeout(resolve, 10))
        throw new BrowserError('bad egress', 'BROWSER_INVALID_PARAMS')
      }
      await new Promise(resolve => setTimeout(resolve, 30))
      return 'ok'
    },
  }).catch(error => error)
  expect(failure).toMatchObject({ code: 'BROWSER_INVALID_PARAMS' })
})

it('未捕获的 STEP_TIMEOUT 抛出时保留 STEP_TIMEOUT 错误码，不降级为 BROWSER_EXECUTE_SCRIPT_ERROR', async () => {
  await expect(runScript({
    ...options,
    timeout: 4000,
    code: "await ops.fetch(['https://example.com/slow'], { timeoutMs: 20 })",
    async call(op) {
      if (op === 'fetch') throw new BrowserError('Step timeout: fetch', 'STEP_TIMEOUT' as BrowserError['code'])
      return 'ok'
    },
  })).rejects.toMatchObject({ code: 'STEP_TIMEOUT', retry: 'retry' })
})

it('ops.withTab 误传 URL 与 Worker 内调用 atob 时返回清晰引导', async () => {
  await expect(runScript({
    ...options,
    code: "await ops.withTab('http://127.0.0.1:8080/csr/0', async () => 1)",
  })).rejects.toThrow(/expects a held session_id.*not a URL/i)

  await expect(runScript({
    ...options,
    code: "return atob('aGVsbG8=')",
  })).rejects.toThrow(/atob\/btoa are not available in script host/i)
})
