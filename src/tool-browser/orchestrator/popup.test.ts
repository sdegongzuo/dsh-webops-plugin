import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { BrowserError, BrowserRuntime } from '../../browser/index.ts'
import type { BrowserMutationRequest, BrowserProvider } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions } from './ops.ts'
import { runScript } from './run.ts'

/** 使用真实租约、标签队列及 Worker。只替换浏览器端，逐次记录实际派发。 */
async function fixture() {
  const ctx = new Context()
  await ctx.plugin(BrowserRuntime,{})
  const browser = ctx.browser
  const caller = {ownerId:'popup-test'}
  const page = {url:'https://example.org/',epoch:1,title:'page'}
  let next = 0
  let adopt!: (child:string, parent:string)=>void
  const children = new Set<string>()
  const calls: string[] = []
  const closed: string[] = []
  const provider = {
    id:'test', available:()=>true,
    open:async ()=>({...page,id:String(++next)}),
    onSessionAdopted(fn:typeof adopt) { adopt=fn; return ()=>{} },
    async mutate(req:BrowserMutationRequest) {
      if (req.kind !== 'click') throw Error('非预期动作')
      calls.push(req.ref)
      if (req.ref.startsWith('open')) {
        children.add(req.ref)
        adopt(req.ref,req.sessionId)
      }
      return {...page,kind:'mutation',action:req.kind,sessionId:req.sessionId,navigated:false}
    },
    async tabs(req:{kind:string;sessionId:string}) {
      if (req.kind==='close') {
        closed.push(req.sessionId)
        children.delete(req.sessionId)
      }
      return {action:req.kind,tabs:[...children].map(sessionId=>({...page,sessionId}))}
    },
    async dispose() {},
  }
  browser.registerProvider(provider as unknown as BrowserProvider)
  const main = (await browser.open({newTab:true},caller)).id
  const other = (await browser.open({newTab:true},caller)).id
  const scripts = new ScriptSessions(ctx,new Map(),new ExecuteArtifacts(),{})
  const run = (code:string,session=main,signal?:AbortSignal)=>
    scripts.run(session,caller,code,4000,40,new ExecuteAudit(),signal)
  return {run,main,other,calls,closed,children,browser,caller}
}

it('只读触发者不能认领其他脚本的弹窗',async ()=>{
  const {run,children,closed}=await fixture()
  const reader = run(`
    const c=await ops.waitForPopup(()=>ops.state.get('key'),{timeoutMs:1500})
    await ops.withTab(c.sessionId,async()=>1,{closeAfter:true})
  `)
  const rejected = expect(reader).rejects.toMatchObject({code:'BROWSER_INVALID_PARAMS'})
  await expect(run("return (await ops.waitForPopup(()=>ops.click('open1'))).sessionId"))
    .resolves.toMatchObject({text:'"open1"'})
  await rejected
  expect(closed).toEqual([])
  expect([...children]).toEqual(['open1'])
})

it('同父页竞争输入在派发前拒绝，不阻断其他父页，取消后可重试',async ()=>{
  const {run,main,other,calls,closed,browser,caller}=await fixture()
  const cancel=new AbortController()
  const first=run("await ops.waitForPopup(()=>ops.click('no-popup'))",main,cancel.signal)
  const aborted=expect(first).rejects.toMatchObject({code:'BROWSER_EXECUTE_TIMEOUT'})
  await vi.waitFor(()=>expect(calls).toEqual(['no-popup']))
  const code="const c=await ops.waitForPopup(()=>ops.click('open2')); await ops.withTab(c.sessionId,async()=>1,{closeAfter:true})"
  await expect(run(code)).rejects.toMatchObject({code:'BROWSER_TAB_BUSY'})
  await expect(browser.mutate({kind:'click',sessionId:main,ref:'plain'},caller))
    .rejects.toMatchObject({code:'BROWSER_TAB_BUSY',actionSent:'false'})
  await expect(browser.execute({sessionId:main,method:'Runtime.evaluate',webpageQuery:true,
    params:{expression:'document.querySelector("button").click()'}},caller))
    .rejects.toMatchObject({code:'BROWSER_TAB_BUSY',actionSent:'false'})
  expect(calls).toEqual(['no-popup'])
  await run(code,other)
  expect(closed).toEqual(['open2'])
  cancel.abort()
  await aborted
  await run("await ops.click('retry')")
  expect(calls).toEqual(['no-popup','open2','retry'])
})

it('触发异常在同一脚本内释放，等待超时后其他脚本可继续',async ()=>{
  const {run,calls}=await fixture()
  await expect(run(`
    try { await ops.waitForPopup(async()=>{await ops.click('first');throw Error('cancel')}) }
    catch { return (await ops.waitForPopup(()=>ops.click('open3'))).sessionId }
  `)).resolves.toMatchObject({text:'"open3"'})
  await expect(run("await ops.waitForPopup(()=>ops.click('timeout'),{timeoutMs:70})"))
    .rejects.toMatchObject({code:'BROWSER_EXECUTE_BUDGET_EXCEEDED'})
  await run("await ops.click('retry')")
  expect(calls).toEqual(['first','open3','timeout','retry'])
})

it('弹窗触发抛错时即使取消失败也保留原始错误码与消息',async ()=>{
  const calls: string[] = []
  const result = await runScript({
    timeout: 2000, maxOps: 20, assertHeld() {},
    code: `
      try { await ops.waitForPopup(() => { throw Object.assign(Error('original'), {code: 'TRIGGER_FAILED'}) }) }
      catch (error) { return {code: error.code, message: error.message} }
    `,
    async call(op) {
      calls.push(op)
      if (op === 'popup.cancel') throw new BrowserError('cleanup','BROWSER_INVALID_PARAMS')
      return 1
    },
  })
  expect(JSON.parse(result.text!)).toEqual({code:'TRIGGER_FAILED',message:'original'})
  expect(calls).toEqual(['popup.begin','popup.cancel'])
})
