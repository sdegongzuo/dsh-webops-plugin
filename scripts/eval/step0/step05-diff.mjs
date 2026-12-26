// 只测试观测可读性，保留 Provider 原始输出。不是桌面七工具端到端成绩。
import {visit,surface,change} from './step05-browser.mjs'
import {runModel,model} from './step0-model.mjs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {appendFileSync,mkdirSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'

const dest=join(tmpdir(),'s05-diff-'+Date.now())
mkdirSync(dest)
console.log(dest)
const prompt='按顺序获取初始和更新两次快照。找出改名的订单与移除的订单，返回 {old:原订单号,new:新订单号,removed:删除订单号,ref:新订单引用}，订单号为数字。不要点击。'
const tools=[{name:'webpage_snapshot',description:'按时间顺序返回受控本地测试页面的下一帧。每次调用获取一帧，共两帧。',
  inputSchema:{type:'object',properties:{},additionalProperties:false}}]
const sha=v=>createHash('sha256').update(v).digest('hex')
for(const pair of [1,2,3]){
  const frames=await visit(surface,async({snap,read})=>{
    const first=await snap({incremental:true})
    await read(change)
    const delta=await snap({incremental:true})
    const full=await snap({full:true})
    if(delta.incrementalMode!=='diff')throw Error('未形成差量')
    const project=s=>({outline:s.outline,refs:s.refs.map(({ref,name})=>({ref,name}))})
    return {first:project(first),A:project(full),B:project(delta)}
  })
  for(const arm of pair%2?['A','B']:['B','A']){
    const key=pair+'-'+arm
    const row={key,pair,arm,model,D:0,usage:[],promptHash:sha(prompt),build:JSON.parse(readFileSync('lib/build-manifest.json')).buildSha}
    const save=x=>appendFileSync(join(dest,key+'.jsonl'),JSON.stringify(x)+'\n')
    const selected=[frames.first,frames[arm]]
    save({selected,prompt,tools})
    let n=0
    const call=async name=>{
      if(name!=='webpage_snapshot')throw Error('意外工具')
      const frame=selected[n++]
      return {ok:!!frame,content:[{type:'text',text:frame?JSON.stringify(frame):'没有更多帧'}]}
    }
    const ref=frames[arm].refs.find(r=>r.name==='Order 71')?.ref
    if(!ref)throw Error('新目标缺少引用')
    const start=Date.now()
    row.answer=await runModel({call,tools,prompt,row,save,effort:'medium'})
    row.ms=Date.now()-start
    row.tokens=row.usage.reduce((t,u)=>t+u.totalTokenCount,0)
    row.calls=n
    row.ok=n===2&&isDeepStrictEqual(row.answer,{old:13,new:71,removed:17,ref})
    appendFileSync(join(dest,'rows.jsonl'),JSON.stringify(row)+'\n')
    console.log(key,row.ok,row.D,row.tokens)
  }
}
