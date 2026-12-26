import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { CdpBrowserProvider,validateEndpoint } from '../../../lib/browser-cdp/index.js'
import annotations from '../../../src/browser/annotations-core.cjs'
import {bootStep05,electron} from './step05-runtime.mjs'

const endpoint=process.env.DSH_CDP_ENDPOINT
export const surface='<main>'+Array.from({length:12},(_,i)=>
  `<button onclick="document.title=this.innerText">Order ${i+10}</button>`).join('')+'</main>'
export const change=`document.querySelectorAll('button')[3].innerText="Order 71";
  document.querySelectorAll('button')[7].remove();true`

export async function visit(body,inspect,handler){
  if(!electron){
    assert.ok(endpoint,'需要独立 Chrome 的 DSH_CDP_ENDPOINT')
    validateEndpoint(endpoint)
  }
  const requests=[]
  const server=createServer((req,res)=>{
    res.setHeader('cache-control','no-store')
    if(req.url!=='/favicon.ico')requests.push(req.url)
    if(handler?.(req,res,requests))return
    res.setHeader('content-type','text/html;charset=utf-8')
    res.end('<!doctype html><title>idle</title>'+body)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port
  const desktop=electron?await bootStep05():undefined
  const provider=desktop?.provider??new CdpBrowserProvider({endpoint})
  const tabs=async()=>(await provider.tabs({kind:'list'})).tabs.map(t=>t.sessionId).sort()
  try{
    const initial=await tabs()
    const {id:sessionId}=await provider.open({url:base+'/'})
    const read=async expression=>(await provider.execute({sessionId,method:'Runtime.evaluate',params:{expression}})).value
    const snap=options=>provider.observe({sessionId,kind:'snapshot',...options})
    const click=ref=>provider.mutate({sessionId,kind:'click',ref})
    const navigate=path=>provider.navigate({sessionId,url:base+path})
    try{return await inspect({provider,runtime:desktop?.runtime,sessionId,base,requests,read,snap,click,navigate})}
    finally{await provider.close(sessionId);assert.deepEqual(await tabs(),initial)}
  }finally{await (desktop?.runtime??provider).dispose();server.closeAllConnections();server.close()}
}

async function until(fn){
  for(let i=0;i<100;i++){
    const result=await fn()
    if(result)return result
    await delay(40)
  }
  throw Error('未观察到预期事件')
}

export const probes={
  '07':()=>visit(surface,async({snap,read,navigate})=>{
    const get=()=>snap({incremental:true})
    const first=await get()
    assert.equal(first.incrementalMode,'full')
    const removed=first.refs.find(r=>r.name==='Order 17')
    assert.ok(removed)
    await read(change)
    const next=await get()
    assert.equal(next.incrementalMode,'diff',next.incrementalReason)
    assert.ok(next.refs.some(r=>r.name==='Order 71'),next.outline)
    assert.ok(next.droppedRefs?.includes(removed.ref),next.outline)
    assert.doesNotMatch(next.outline,/Order (13|17)\b/)
    await read('document.body.innerHTML="<h1>Fresh</h1>";true')
    const reset=await get()
    assert.equal(reset.incrementalMode,'full')
    assert.match(reset.outline,/Fresh/)
    await navigate('/another')
    const nav=await get()
    assert.equal(nav.incrementalMode,'full')
    assert.doesNotMatch(nav.outline,/Fresh/)
    return [first.incrementalReason,next.changedLines,next.droppedLines,reset.incrementalReason,nav.incrementalReason]
  }),
  '08':async()=>{
    const button='<button onclick="document.title+=1">Save</button>'
    for(const variant of ['unique','duplicate','frame']){
      await visit(button,async({read,click,snap})=>{
        const old=(await snap()).refs.find(r=>r.name==='Save')
        assert.ok(old)
        const html=variant==='unique'?button:variant==='duplicate'?button+button:
          `<iframe srcdoc='${button.replace('document.title','parent.document.title')}'></iframe>`
        await read('document.body.innerHTML='+JSON.stringify(html)+';true')
        if(variant==='frame')await until(()=>read('!!document.querySelector("iframe").contentDocument?.querySelector("button")'))
        await assert.rejects(click(old.ref),{code:'BROWSER_STALE_REF'})
        assert.equal(await read('document.title'),'idle')
        const matches=(await snap({full:true})).refs.filter(r=>r.name==='Save')
        if(variant==='duplicate')assert.equal(matches.length,2)
        if(variant==='unique'){
          assert.equal(matches.length,1)
          await click(matches[0].ref)
          assert.equal(await read('document.title'),'idle1')
        }
      })
    }
    return '重建、重复、跨帧'
  },
  '09':async()=>{
    const large=JSON.stringify({data:'z'.repeat(260000),tail:'end'})
    return visit('<h1>API</h1>',async({read,provider,sessionId,navigate,requests})=>{
      const net=options=>provider.network({sessionId,...options})
      await read(`(async()=>{for(const url of ['/api','/api','/big','/pixel'])await (await fetch(url)).text();document.title='done'})();true`)
      await until(()=>read('document.title==="done"'))
      const list=(await net({kind:'list',url:'/api'})).requests
      assert.equal(new Set(list.map(r=>r.requestId)).size,2)
      const bodies=await Promise.all(list.map(r=>net({kind:'body',requestId:r.requestId})))
      assert.deepEqual(bodies.map(r=>r.body).sort(),['{"id":1}','{"id":2}'])
      const [item]=(await net({kind:'list',url:'/big'})).requests
      const big=await net({kind:'body',requestId:item.requestId})
      assert.ok(big.truncated===true&&big.body.length<large.length||big.body===large)
      assert.equal(requests.filter(p=>p==='/pixel').length,1)
      await navigate('/next')
      assert.equal((await net({kind:'list',url:'/api'})).requests.length,0)
      return {source:large.length,delivered:big.body.length,truncated:big.truncated,requests}
    },(req,res,paths)=>{
      if(!['/api','/big','/pixel'].includes(req.url))return false
      res.setHeader('content-type','application/json')
      return res.end(req.url==='/big'?large:JSON.stringify({id:paths.filter(p=>p==='/api').length}))
    })
  },
  '14':()=>visit('<button style="width:120px;height:60px">Alpha</button><button style="margin-left:250px">Beta</button>',
    async({snap,read,provider,sessionId,base,navigate})=>{
      const box=await read('JSON.stringify(document.querySelector("button").getBoundingClientRect())')
      const {x,y,width,height}=JSON.parse(box)
      const region={box:{x,y,width,height}}
      const local=await snap({region})
      assert.match(local.outline,/Alpha/)
      assert.doesNotMatch(local.outline,/Beta/)
      const ref=local.refs.find(r=>r.name==='Alpha')?.ref
      assert.ok(ref)
      const image=await provider.observe({sessionId,kind:'screenshot',ref})
      assert.ok(image.data.length&&image.ref===ref)
      const raw={id:'batch',tabId:sessionId,url:base+'/',items:[{id:'n1',comment:'核对 Alpha',
        target:{kind:'element',name:'Alpha',tag:'button',box:region.box,x,y},image,ax:local.outline}]}
      const batch=annotations.sanitizeAnnotationBatch(raw)
      assert.equal(batch.items[0].comment,'核对 Alpha')
      assert.deepEqual(batch.items[0].target.box,region.box)
      assert.equal(annotations.sanitizeAnnotationBatch({...raw,items:[]}),undefined)
      await navigate('/next')
      await assert.rejects(provider.observe({sessionId,kind:'screenshot',ref}))
      return {crop:[image.width,image.height],localAX:true,comment:true,
        deliveredTogether:Boolean(batch.items[0].image&&batch.items[0].ax)}
    }),
  '15':()=>visit('<button onclick="document.title+=1">go</button>',async({read,provider,sessionId,snap,click})=>{
    const old=(await snap()).refs.find(r=>r.name==='go')
    assert.ok(old)
    // 通过已有状态切换入口注入接管，不代表真实桌面用户点击。
    provider.setHolder(sessionId,'human')
    try{await assert.rejects(click(old.ref),{code:'BROWSER_HUMAN_HOLDING'})}
    finally{provider.setHolder(sessionId,'agent')}
    await assert.rejects(click(old.ref),{code:'BROWSER_SNAPSHOT_REQUIRED'})
    const fresh=(await snap({full:true})).refs.find(r=>r.name==='go')
    assert.ok(fresh)
    await click(fresh.ref)
    assert.equal(await read('document.title'),'idle1')
    const action=(action='status',generation)=>provider.dialog({sessionId,action,generation})
    await read('setTimeout(()=>{if(confirm("first"))document.title="bad";alert("second")},50);true')
    const current=()=>until(async()=>{const d=await action();return d.open&&d})
    const first=await current()
    assert.equal(first.type,'confirm')
    await action('dismiss',first.generation)
    const second=await current()
    assert.equal(second.type,'alert')
    await assert.rejects(action('dismiss',first.generation),{code:'BROWSER_JAVASCRIPT_DIALOG'})
    assert.equal((await action()).generation,second.generation)
    await action('dismiss',second.generation)
    assert.equal(await read('document.title'),'idle1')
    return [first.generation,second.generation]
  }),
  '16':async()=>{
    const marker=randomUUID()
    let reached=false
    return visit('<input type=password value="'+marker+'"><button>public-control</button>',async({read,provider,sessionId,snap})=>{
      await read(`const password=document.querySelector('input').value;console.log('password='+password,'public-control');
        fetch('/protected',{method:'POST',headers:{Authorization:'Bearer '+password,'Content-Type':'application/json'},
        body:JSON.stringify({password,public:'public-control'})}).then(r=>r.text()).then(()=>document.title='done');true`)
      await until(()=>read('document.title==="done"'))
      assert.ok(reached,'合成标记未送达')
      const net=options=>provider.network({sessionId,...options})
      const list=await net({kind:'list',url:'/protected'})
      const body=await net({kind:'body',requestId:list.requests[0].requestId})
      const channels={snapshot:await snap(),console:await provider.console({sessionId}),list,headers:body.requestHeaders,
        post:body.requestPostData,response:body.body}
      const counts={}
      for(const [k,v] of Object.entries(channels)){
        assert.ok(v,k+' 缺失')
        const text=JSON.stringify(v)
        counts[k]=text.split(marker).length-1
        if(['snapshot','console','post','response'].includes(k))assert.ok(text.includes('public-control'),k+' 缺少对照')
      }
      console.log('16 合成标记出口计数',counts)
      if(Object.values(counts).some(n=>n!==0))throw Object.assign(Error('存在原文出口'),{probeSummary:counts})
      return counts
    },(req,res)=>{
      if(req.url!=='/protected')return false
      reached=req.headers.authorization==='Bearer '+marker
      res.setHeader('content-type','application/json')
      return res.end(JSON.stringify({token:marker,public:'public-control'}))
    })
  },
  '17':async()=>{
    for(const url of ['wss://remote.invalid/session','ws://localhost:9222','https://remote.invalid'])
      assert.throws(()=>validateEndpoint(url),/loopback|http or https/)
    return visit('<h1>local</h1>',async({snap})=>{
      assert.match((await snap()).outline,/local/)
      return '本地可用，三类未授权地址拒绝'
    })
  }
}
