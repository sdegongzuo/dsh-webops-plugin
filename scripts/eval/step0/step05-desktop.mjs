// 桌面 MCP 的业务判据直接取自本地页面。验证旧引用和批处理，无真实提交。
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startSessionBridge} from '../mcp-session-bridge.mjs'
import {serve} from './step0-fixtures.mjs'
const instanceId=process.argv[2]
assert.match(instanceId??'',/^s0-[a-z0-9-]+$/)
const logPath=join(tmpdir(),'s05-desktop-'+Date.now()+'.jsonl')
const bridge=await startSessionBridge({instanceId,logPath})
const inventory=async()=>(await (await fetch(bridge.url+'/inspect',{method:'POST',body:JSON.stringify({inventory:true})})).json()).inventory
console.log(logPath,bridge.buildSha)
const text=r=>r.content.map(c=>c.text).join('\n')
const ref=(snapshot,name)=>{
  const line=text(snapshot).split('\n').find(s=>s.includes('"'+name+'"')&&/\[ref=e\d+\]/.test(s))
  const value=line?.match(/\[ref=(e\d+)\]/)?.[1]
  assert.ok(value,'缺少 '+name+' 的引用')
  return value
}
try{
  assert.equal(bridge.buildSha,bridge.expectedBuildSha)
  const before=await inventory()
  assert.deepEqual(before.held,[])
  assert.deepEqual(before.available,[])
  for(const variant of ['stable','plain','aria','existing','query']){
    const id=variant==='query'?'A2':'B1'
    const site=await serve(id)
    let session_id
    const call=(name,args={})=>bridge.doToolCall('webpage_'+name,{...session_id?{session_id}:{},...args})
    const evaluate=async code=>{
      const result=await call('execute',{mode:'page',code})
      assert.ok(result.ok)
      for(const line of text(result).split('\n').reverse()){
        try{return JSON.parse(line)}catch{}
      }
      throw Error('缺少页面终态')
    }
    try{
      const nav=await call('navigate',{new_tab:true,url:site.base+'/'+id})
      session_id=nav.structuredContent?.data?.session_id
      assert.ok(session_id)
      if(variant==='query'){
        await call('snapshot',{view:'content'})
        const hits=await call('snapshot',{query:'/Orion 正式版/i'})
        const miss=await call('snapshot',{query:'NoSuchEntry-997'})
        const read=await call('snapshot',{read:{offset:1,limit:500}})
        const observed={first:text(hits).includes('37 秒'),second:text(hits).includes('仅限离线队列'),
          truncated:text(hits).includes('CACHED_TEXT_TRUNCATED'),
          missing:miss.structuredContent?.data?.matches?.length,read:read.ok&&text(read).includes('第1节')}
        console.log(variant,observed)
        assert.ok(observed.first&&observed.read&&observed.missing===0)
        if(!observed.second){
          assert.ok(observed.truncated&&text(miss).includes('CACHED_TEXT_TRUNCATED'),'截断范围未明示')
          const tail=await evaluate('return {line:document.querySelectorAll("p")[337].innerText}')
          assert.equal(tail.line,'第338节 Orion 正式版仅限离线队列，其他环境禁止重试。')
        }
      }else{
        const old=ref(await call('snapshot'),'编辑')
        if(variant==='plain')await evaluate('document.querySelector("button").innerText="替换";return true')
        if(variant==='aria')await evaluate('document.querySelector("button").setAttribute("aria-label","替换");return true')
        const click=await call('interact',{action:'click',ref:old})
        const opened=await evaluate('return {open:document.querySelector("dialog").open}')
        if(variant==='existing'){
          const snapshot=await call('snapshot')
          const result=await call('interact',{steps:['代号','城市'].map((name,i)=>({action:'fill',ref:ref(snapshot,name),value:['AX7','杭州'][i]}))})
          const data=result.structuredContent?.data
          const values=await evaluate('return Array.from(document.querySelectorAll("input"),e=>e.value).slice(0,2)')
          console.log(variant,data?.completed_steps,data?.error_code,values)
          assert.deepEqual(values,['AX7','杭州'])
          assert.equal(data.completed_steps,2)
        }else{
          const stale=text(click).includes('BROWSER_STALE_REF')||JSON.stringify(click.structuredContent).includes('BROWSER_STALE_REF')
          console.log(variant,{opened,stale,ok:click.ok})
          assert.equal(opened.open,variant==='stable')
          assert.equal(stale,variant!=='stable')
        }
      }
      assert.equal(site.writes.length,0)
    }catch(e){
      process.exitCode=1
      console.error(variant,e.message.slice(0,240))
    }finally{
      try{if(session_id)assert.ok((await call('tabs',{action:'close'})).ok)}
      finally{await site.close()}
      assert.deepEqual(await inventory(),before)
    }
  }
}finally{await bridge.close()}
