import { expect, it } from 'vitest'
import { BrowserError } from '../../browser/types.ts'
import { runScript } from './run.ts'

const options = { timeout: 2000, maxOps: 40, assertHeld() {}, async call() { return 1 } }

it('脚本已失败时不再派发未等待的动作，包括空字符串异常', async () => {
  const calls: string[] = []
  await expect(runScript({ ...options, code: "ops.click('e1'); throw ''",
    async call(op) { calls.push(op) },
  })).rejects.toMatchObject({code:'BROWSER_EXECUTE_SCRIPT_ERROR'})
  expect(calls).toEqual([])
})

it('同步空转仍能交回已保存进度', async () => {
  await expect(runScript({ ...options, code:'checkpoint("first"); while(true){}', timeout:600 }))
    .rejects.toThrow(/first/)
})

it('脚本禁止动态编译和访问宿主', async () => {
  for (const code of ['eval("1")', 'new Function("return 1")', 'ops.click.constructor.constructor("return 1")()', 'process.cwd()']) {
    await expect(runScript({ ...options, code })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  }
})

it('强制终止空转脚本，区分超步和无进展', async () => {
  await expect(runScript({ ...options, code:'while(true){}', timeout:200 })).rejects.toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
  const code = 'for(let i=0;i<6;i++)await ops.snapshot()'
  await expect(runScript({ ...options, code, maxOps:2 })).rejects.toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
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
