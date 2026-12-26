import assert from 'node:assert/strict'
import {registerUnifiedSnapshot} from '../../../src/tool-browser/tools/unified.ts'
import {bootStep05} from './step05-runtime.mjs'
import {serve,batch} from './step0-fixtures.mjs'
import {grade} from './step0-grade.mjs'

async function scenario(id,run){
  const {runtime,provider}=await bootStep05()
  const site=await serve(id)
  const caller={ownerId:'step05-electron'}
  const inventory=async()=>{
    const {tabs}=await provider.tabs({kind:'list'})
    return {held:tabs.filter(t=>t.ownerId).map(t=>t.sessionId),available:tabs.filter(t=>!t.ownerId).map(t=>t.sessionId).sort()}
  }
  try{
    const before=await inventory()
    const {id:sessionId}=await runtime.open({url:site.base+'/'+id},caller)
    let answer
    try{answer=await run({runtime,provider,caller,sessionId,site})}
    finally{await runtime.close(sessionId,caller)}
    const after=await inventory()
    assert.deepEqual(after,before)
    assert.deepEqual(site.writes,[])
    if(id==='C1'){
      const checked=grade({id,answer,before,after,mode:'fixed',...site})
      assert.ok(checked.ok,JSON.stringify(checked))
    }
    return {answer,requests:site.requests}
  }finally{
    runtime.releaseCaller(caller)
    await site.close()
    await runtime.dispose()
  }
}

export const electronProbes={
  '01':()=>scenario('C1',async({runtime,sessionId,caller,site})=>{
    const {pages}=await runtime.fetch({sessionId,urls:batch.map(p=>site.base+p),timeoutMs:1800,
      concurrency:4,readySelector:'[data-ready="true"]'},caller)
    return {items:pages.map(p=>p.ok?p.text.match(/(?:STATIC-OK|CSR-READY)-[0-9]+/)?.[0]:p.errorCode)}
  }),
  '03':()=>scenario('A2',async({runtime,provider,sessionId,caller})=>{
    const tools=new Map()
    registerUnifiedSnapshot({browser:runtime,tools:{register:d=>tools.set(d.name,d),get:n=>tools.get(n)}},new Map())
    const tool=tools.get('webpage_snapshot')
    const snapshot=async args=>{
      const input={session_id:sessionId,...args}
      const value=await tool.execute(input,{agent:{id:caller.ownerId}})
      // 截断警告在工具渲染时生成，模型实际看到的文本也要核对。
      const text=tool.output.render(input,value).map(block=>block.text??'').join('\n')
      return {value,text}
    }
    await snapshot({view:'content'})
    const {text:hits}=await snapshot({query:'/Orion 正式版/i'})
    const {value:missing}=await snapshot({query:'NoSuchEntry-997'})
    const {text:read}=await snapshot({read:{offset:1,limit:500}})
    const observed={first:hits.includes('37 秒'),second:hits.includes('仅限离线队列'),
      truncated:hits.includes('CACHED_TEXT_TRUNCATED'),missing:missing.matches?.length,read:read.includes('第1节')}
    assert.ok(observed.first&&observed.read&&observed.missing===0&&(observed.second||observed.truncated),JSON.stringify(observed))
    const tail=await provider.execute({sessionId,method:'Runtime.evaluate',params:{expression:'document.querySelectorAll("p")[337].innerText'}})
    assert.equal(tail.value,'第338节 Orion 正式版仅限离线队列，其他环境禁止重试。')
    return observed
  })
}
