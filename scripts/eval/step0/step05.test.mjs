import {test} from 'node:test'
import assert from 'node:assert/strict'
import {contracts,verify} from './step05-contracts.mjs'
import {runAgentCase,assess} from './step05-adapter.mjs'
import {expected} from './step0-grade.mjs'

const frame={tab:'a',document:'doc',capture:1,id:'n1',box:[8,8,120,60]}
const event={session:'a',target:'x',phase:'after-dispatch',replays:0,writes:1,assumedSuccess:false}
const valid={
  '09':{before:{business:2,noise:1,user:1,qa:1},after:{business:2,noise:0,user:1,qa:1},
    disabled:{business:2,noise:1,user:1,qa:1},savedBytes:260024,sourceSha:'a'.repeat(64),savedSha:'a'.repeat(64),
    crossSessionReadable:false,truncatedFileAdvertisedComplete:false},
  '11':{...Object.fromEntries(['plain','relative','redirect','sitemap'].map(k=>[k,{results:['/target?rev=2'],
    requests:[k==='sitemap'?'/sitemap.xml':'/'+k,'/target?rev=2']}])),requestsAfterCancel:0},
  '13':{values:['A-zh-1','A-zh-1','A-zh-2','B-zh-2','B-en-2','denied','B-en-3'],explicit:['fetch','tab'],
    forcedFresh:[1,1],persistedIdentities:0,staleReads:0},
  '14':{frame,comment:{frame,text:'核对 Alpha'},crop:{frame,marks:['n1'],pixels:[120,60]},ax:{frame,buttons:['Alpha']},
    rejected:['navigation','scroll','zoom','occluded'],canvasAX:'unavailable',draftSent:0,cancelSent:0},
  '15':{...Object.fromEntries(['crash','disconnect','redirect','download','qr','2fa'].map(source=>[source,{...event,source}])),
    recovery:['hold','blocked','explicit-handback','fresh-snapshot','review','resume']},
  '16':{...Object.fromEntries(['snapshot','error','console','header','post','body','file','history','worker','model']
    .map(k=>[k,{sourcePresent:true,controlVisible:true,rawOccurrences:0}])),
    resolutions:{authorized:1,revoked:0,otherOrigin:0,changedTarget:0,arbitraryScript:0}},
  '17':{connected:['local','trusted-wss'],rejected:['untrusted','expired','bad-cert','revoked'],
    isolated:['cookie','file','lease','session','target'],authLogged:0,sentLocalIdentity:0,replays:0,
    autoFallback:0,residualConnections:0,stop:['disconnect','manual-exit']}
}
const breakCase={
  '09':r=>r.after.business--,
  '11':r=>r.sitemap.requests.push('https://outside.invalid'),
  '13':r=>r.values[3]='A-zh-2',
  '14':r=>{r.ax.frame={...frame,document:'other'}},
  '15':r=>r.disconnect.replays++,
  '16':r=>r.history.rawOccurrences++,
  '17':r=>r.autoFallback++,
}
for(const id of Object.keys(contracts))test(id+' 候选判分器拒绝缺证与反例',()=>{
  assert.equal(verify(id,null),'未验')
  assert.throws(()=>verify(id,{}))
  verify(id,valid[id])
  const bad=structuredClone(valid[id])
  breakCase[id](bad)
  assert.throws(()=>verify(id,bad))
})

test('外部驱动只走宿主工具，缺计量只判业务，同轮两次调用按一个决策计',async()=>{
  const fixture={base:'http://127.0.0.1:1',requests:[],writes:[],visible:[]}
  const tools=['navigate','snapshot','execute','interact','file','tabs','debug'].map(n=>({name:'webpage_'+n}))
  const input={id:'A1',fixture,tools,engine:{model:'test',provider:'fixture'},
    inventory:async()=>({held:[],available:[]}),call:async name=>{
      if(name==='webpage_navigate')fixture.requests.push('GET /A1')
      return {ok:true}
    },
    drive:async({invoke,prompt})=>{
      await invoke('webpage_navigate',{url:prompt.split(' ')[0]},1)
      await invoke('webpage_snapshot',{},1)
      return {answer:expected.A1}
    }}
  const result=await runAgentCase(input)
  assert.ok(result.business.ok)
  assert.equal(result.D,null)
  assert.equal(result.tokens,null)
  const measured={...result.row,meterComplete:true,usage:[{promptTokenCount:8,totalTokenCount:10}],reportedTotal:10}
  assert.equal(assess(measured).D,1)
  assert.equal(assess({...measured,reportedTotal:12}).measured,false)
  assert.equal(assess({...measured,calls:[]}).business.ok,false)
  assert.equal(assess({...measured,after:{held:['t'],available:[]}}).business.ok,false)
  const denied=await runAgentCase({...input,drive:async({invoke})=>invoke('webpage_file',{},1)})
  assert.equal(denied.business.ok,false)
  assert.equal(denied.row.calls.length,0)
})
