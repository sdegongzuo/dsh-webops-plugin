// 通过网页工具和真实 Chrome 对比既存弹窗与动作中新出现的弹窗。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { BrowserRuntime } from '../../src/browser/index.ts'
import { CdpBrowserProvider } from '../../src/browser-cdp/provider.ts'
import { registerUnifiedInteract } from '../../src/tool-browser/tools/unified.ts'
import { bootStep05, electron } from '../eval/step0/step05-runtime.mjs'

const endpoint = process.env.DSH_CDP_ENDPOINT
if (!electron && !endpoint) throw Error('需要独立 Chrome 的 DSH_CDP_ENDPOINT')
const server = createServer((req,res) => {
  const fields='<input aria-label="one"><input aria-label="two">'
  if(['/aria','/outside','/large','/nested'].includes(req.url)){
    const padding=req.url==='/large'?'<div hidden>'+'x'.repeat(200000)+'</div>':''
    const outside=req.url==='/outside'
    const nested=req.url==='/nested'?
      `<script>document.querySelector('input').oninput=()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog" aria-modal="true">Confirm</div>')</script>`:''
    return res.end(`<!doctype html>${padding}<section role="dialog" aria-modal="true">${outside?'Other':fields}</section>${outside?fields:''}${nested}`)
  }
  const existing=req.url==='/existing'
  const appear=req.url==='/appear'
  const replace=req.url==='/replace'
  res.setHeader('Content-Type','text/html')
  res.end(`<!doctype html>${existing||replace?'':fields}<dialog>${existing||replace?fields:'Confirm'}</dialog><script>
    const dialog=document.querySelector('dialog')
    if(${existing||replace})dialog.showModal()
    if(${appear})document.querySelector('input').oninput=()=>dialog.showModal()
    if(${replace})dialog.querySelector('input').oninput=()=>{
      window.oldValues=Array.from(dialog.querySelectorAll('input'),e=>e.value).join(',')
      dialog.close()
      const next=document.createElement('dialog')
      next.innerHTML=${JSON.stringify(fields)}
      dialog.replaceWith(next)
      next.showModal()
    }
  </script>`)
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
async function chrome(){
  const ctx=new Context()
  await ctx.plugin(BrowserRuntime,{})
  const provider=new CdpBrowserProvider({endpoint})
  ctx.browser.registerProvider(provider)
  return {runtime:ctx.browser,provider}
}
const {runtime:browser,provider}=await (electron?bootStep05():chrome())
let tool
registerUnifiedInteract({browser,tools:{register(def){tool=def}},effect(){}},new Map(),{
  click:true,fill:true,hover:true,drag:true,press:true,wait:true,scroll:true,
})
const caller={ownerId:'step0-modal'}
const results=[]
const tabs=async()=> (await provider.tabs({kind:'list'})).tabs.map(t=>t.sessionId).sort()
try {
  const before=await tabs()
  for (const mode of ['plain','existing','appear','replace','aria','large','outside','nested']) {
    const url='http://127.0.0.1:'+server.address().port+'/'+mode
    const {id:sessionId}=await browser.open({url},caller)
    try {
      const snap=await browser.observe({sessionId,kind:'snapshot'},caller)
      const steps=['one','two'].map(name=>{
        const ref=snap.refs.find(t=>t.name===name)?.ref
        assert.ok(ref,snap.outline)
        return {action:'fill',ref,value:name}
      })
      const result=await tool.execute({session_id:sessionId,steps},{agent:{id:caller.ownerId}})
      const state=await provider.execute({sessionId,method:'Runtime.evaluate',params:{
        expression:'window.oldValues ?? Array.from(document.querySelectorAll("input"), e=>e.value).join(",")',
      }})
      const replacement = mode==='replace' ? await provider.execute({sessionId,method:'Runtime.evaluate',params:{
        expression:'Array.from(document.querySelectorAll("dialog[open] input"),e=>e.value).join(",")',
      }}) : undefined
      results.push({mode,completed:result.completed_steps,error:result.error_code,values:state.value,
        ...(replacement===undefined?{}:{replacement:replacement.value})})
    } finally {
      await browser.close(sessionId,caller)
    }
  }
  assert.deepEqual(await tabs(),before)
} finally {
  browser.releaseCaller(caller)
  await browser.dispose()
  server.closeAllConnections()
  server.close()
}
console.table(results)
assert.equal(results[2].error,'BATCH_MODAL_OPENED')
assert.equal(results[3].error,'BATCH_MODAL_OPENED')
assert.equal(results[3].completed,1)
assert.equal(results[3].replacement,',')
assert.deepEqual(results.map(r=>r.values),['one,two','one,two','one,','one,','one,two','one,two',',','one,'])
assert.deepEqual(results.map(r=>r.completed),[2,2,1,1,2,2,0,1])
for(const r of results)assert.equal(r.error,r.completed===2?undefined:'BATCH_MODAL_OPENED')
