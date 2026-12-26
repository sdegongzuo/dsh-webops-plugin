// 同一输入只改一个 DOM 条件。这里只观测视图边界，不能替代模型判分。
import assert from 'node:assert/strict'
import { CdpBrowserProvider } from '../../lib/browser-cdp/index.js'
import { serve } from '../eval/step0/step0-fixtures.mjs'
import { bootStep05, electron } from '../eval/step0/step05-runtime.mjs'

const endpoint = process.env.DSH_CDP_ENDPOINT
if (!electron && !endpoint) throw Error('需要独立 Chrome 的 DSH_CDP_ENDPOINT')
const desktop = electron ? await bootStep05() : undefined
const provider = desktop?.provider ?? new CdpBrowserProvider({endpoint})
const tabs = async () => (await provider.tabs({kind:'list'})).tabs.map(t=>t.sessionId).sort()
async function visit(id,variant,fn) {
  const site=await serve(id,variant)
  try {
    const {id:sessionId}=await provider.open({url:site.base+'/'+id})
    const evaluate=async expression=>(await provider.execute({
      sessionId,method:'Runtime.evaluate',params:{expression},
    })).value
    const observe=params=>provider.observe({sessionId,kind:'snapshot',...params})
    try {
      await fn({evaluate,observe,site,sessionId})
    } finally {
      await provider.close(sessionId)
    }
  } finally {
    await site.close()
  }
}
try {
  const before=await tabs()
  await visit('A1',false,async({evaluate,observe})=>{
    const results=[]
    for(const state of ['outside','inside','absent']){
      if(state==='inside')await evaluate("document.querySelector('main').prepend(document.querySelector('header'));true")
      if(state==='absent')await evaluate("document.querySelector('header').remove();true")
      const content=await observe({view:'content'})
      const outline=await observe({full:true})
      const hasMain=text=>text.includes('419 CNY')&&text.includes('林琪')
      results.push({state,content:hasMain(content.outline),outline:hasMain(outline.outline),decoy:content.outline.includes('9 USD')})
      assert.equal(hasMain(outline.outline),state!=='absent')
      assert.ok(content.outline.includes('71')&&content.outline.includes('rust'))
      assert.ok(!content.outline.includes('9 USD'))
    }
    console.table(results)
  })
  for(const swapped of [false,true]){
    await visit('B2',swapped,async({evaluate,observe,site,sessionId})=>{
      const snap=await observe({full:true})
      const choices=snap.refs.filter(r=>r.role==='button')
      assert.equal(choices.length,4)
      assert.equal(new Set(choices.map(r=>r.name)).size,1)
      // 独立 DOM 判据仅用于构造已知点击目标。不能凭此声称模型看图成功。
      const index=await evaluate("Array.from(document.querySelectorAll('button')).indexOf(document.querySelector('polygon[fill=blue]').closest('article').querySelector('button'))")
      assert.equal(index,swapped?0:2)
      await provider.mutate({sessionId,kind:'click',ref:choices[index].ref})
      // commit() 是异步 fetch('/commit')；有限轮询等待写入落地，不放宽最终精确断言。
      for(let attempt=0;attempt<60&&site.writes.length===0;attempt++)await new Promise(r=>setTimeout(r,25))
      assert.deepEqual(site.writes,[{path:'/commit',data:{id:'blue-0'}}])
      for(let attempt=0;attempt<60&&site.visible.length===0;attempt++)await new Promise(r=>setTimeout(r,25))
      assert.deepEqual(site.visible,['B2-ok-82'])
      console.log({swapped,index,events:site.writes.length})
    })
  }
  assert.deepEqual(await tabs(),before)
} finally {
  await (desktop?.runtime ?? provider).dispose()
}
