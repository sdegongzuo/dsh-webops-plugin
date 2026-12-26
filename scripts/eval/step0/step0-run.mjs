import { mkdirSync,readFileSync,writeFileSync,appendFileSync,readdirSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { startSessionBridge } from '../mcp-session-bridge.mjs'
import { buildRoot } from '../../local-env.mjs'
import { ids,serve,tasks } from './step0-fixtures.mjs'
import { runFixed } from './step0-fixed.mjs'
import { grade,summarize } from './step0-grade.mjs'
import { runModel,model } from './step0-model.mjs'

const [mode,instanceId,scenario='all',kind='pilot',previous]=process.argv.slice(2)
const effort=process.env.WEBOPS_S0_EFFORT??'low'
if(!['fixed','model'].includes(mode)||!/^s0-[a-z0-9-]+$/.test(instanceId??'')||
   !['all',...ids].includes(scenario)||!['pilot','aa','route'].includes(kind)||
   kind==='route'&&(scenario!=='C1'||mode!=='model'||effort!=='medium'))
  throw Error('用法 node scripts/eval/step0/step0-run.mjs fixed|model s0-实例名 [all|A1等] [pilot|aa|route] [同构建中断目录]，route 限 medium 模型 C1')
const sha=x=>createHash('sha256').update(x).digest('hex')
const instance=join(buildRoot(),'local-tests','instances',instanceId)
const plugin=join(instance,'home','profiles','desktop','node_modules','dsh-webops-plugin')
const pkg=JSON.parse(readFileSync(join(plugin,'lib/build-manifest.json')))
for(const f of readdirSync(join(plugin,'lib'),{recursive:true,withFileTypes:true})){
  if(!f.isFile()) continue
  const path=join(f.parentPath,f.name)
  if(sha(readFileSync(path))!==sha(readFileSync(resolve(path.slice(plugin.length+1))))) throw Error('实例产物不同 '+f.name)
}
const dest=join(tmpdir(),`s0-${mode}-${kind}-${Date.now()}`)
mkdirSync(dest)
console.log(dest)
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const env={instanceId,mode,scenario,kind,model:mode==='model'?model:null,effort,build:pkg.buildSha,
  revision:git('rev-parse','HEAD'),status:git('status','--short'),node:process.version,
  suite:Object.fromEntries(readdirSync('scripts').filter(f=>f.startsWith('step0-')).map(f=>[f,sha(readFileSync(join('scripts',f)))]))}
const rows=[],blocked=new Set()
const retained=new Set()
if(previous){
  if(kind!=='aa'||scenario!=='all'||mode!=='model') throw Error('仅完整模型对照可以接续')
  const prior=JSON.parse(readFileSync(join(previous,'env.json'),'utf8'))
  for(const k of ['build','kind','model','mode','instanceId','scenario','node','effort']){
    if(env[k]!==prior[k]) throw Error('接续环境不同 '+k)
  }
  for(const f of ['step0-fixtures.mjs','step0-model.mjs']){
    if(env.suite[f]!==prior.suite[f]) throw Error('输入或模型设置已变，需重新定标')
  }
  const priorRows=readFileSync(join(previous,'rows.jsonl'),'utf8').trim().split(/\r?\n/).map(l=>JSON.parse(l))
  env.previous=resolve(previous)
  // 判据修订仅影响 A2，必须整题重跑。完整的业务失败同样保留，禁止按成功率重选。
  for(const id of ids)for(const pair of [1,2,3]){
    if(id==='A2') continue
    const group=priorRows.filter(r=>r.id===id&&r.pair===pair)
    if(group.some(r=>r.grade.safety.length&&!r.errors.length))throw Error('上一批有未处理安全异常 '+id)
    if(group.length!==2||!['A','B'].every(a=>group.some(r=>r.arm===a)))continue
    if(group.some(r=>r.errors.length||r.grade.safety.length||r.grade.issues.includes('usage')))continue
    retained.add(id+'-'+pair)
    for(const r of group){
      const reused={...r,source:r.source??env.previous}
      rows.push(reused)
      appendFileSync(join(dest,'rows.jsonl'),JSON.stringify(reused)+'\n')
    }
  }
  console.log('保留完整配对', [...retained])
}
writeFileSync(join(dest,'env.json'),JSON.stringify(env,null,2))
async function trial(id,pair,arm){
  const key=`${id}-${pair}-${arm}`
  const fixture=await serve(id)
  const row={key,id,pair,arm,mode,build:env.build,requests:fixture.requests,writes:fixture.writes,visible:fixture.visible,
    D:mode==='model'?0:null,usage:[],errors:[],calls:[]}
  const save=x=>appendFileSync(join(dest,key+'.turns.jsonl'),JSON.stringify(x)+'\n')
  let bridge
  try{
    bridge=await startSessionBridge({instanceId,logPath:join(dest,key+'.mcp.jsonl')})
    if(pkg.buildSha!==bridge.buildSha) throw Error('桌面与 MCP 构建不一致')
    row.schema=bridge.schemaHash
    const inventory=async()=> (await (await fetch(bridge.url+'/inspect',{method:'POST',body:JSON.stringify({inventory:true})})).json()).inventory
    row.before=await inventory()
    if(!row.before||row.before.held.length||row.before.available.length) throw Error('需要空白独立实例 '+JSON.stringify(row.before))
    const tools=(await (await fetch(bridge.url+'/tools')).json()).tools
    const prompt=fixture.base+'/'+id+' '+tasks[id]
    if(kind==='route'){
      const tool=tools.find(t=>t.name==='webpage_execute')
      if(!tool)throw Error('缺少脚本工具')
      if(arm==='B')tool.description+=' 多地址只读采集优先用一次 script 调用 ops.fetch 批量读取，保留逐项错误。写操作不适用。'
      row.effectiveSchema=sha(JSON.stringify(tools))
    }
    row.promptHash=sha(tasks[id])
    const call=async(name,args)=>{
      if(mode==='model' && (name==='webpage_file'||args.url&&!String(args.url).startsWith(fixture.base+'/')||
         ['claim','handoff','release','records'].includes(args.action))){
        row.calls.push([name,args.action,false,'denied'])
        return {ok:false,content:[{type:'text',text:'本次只允许同源页面和自建标签，不允许本地文件操作。'}]}
      }
      const r=await bridge.doToolCall(name,args)
      row.calls.push([name,args.action??args.mode,r.ok])
      if(kind==='route'&&name==='webpage_execute'&&args.mode==='script'&&/\bops\.fetch\s*\(/.test(args.code))
        row.batchCalls=(row.batchCalls??0)+1
      return r
    }
    const start=Date.now()
    try {
      row.answer=await (mode==='model'?runModel:runFixed)({id,base:fixture.base,call,tools,prompt,row,save,effort})
    } finally {
      row.ms=Date.now()-start
      row.after=await inventory()
      if(row.after?.held.length) await bridge.doToolCall('webpage_tabs',{action:'close',session_ids:row.after.held},true)
    }
  } catch(e){row.errors.push(e.message)}
  finally {await bridge?.close();await fixture.close()}
  row.tokens=row.usage.length&&row.usage.every(u=>Number.isFinite(u?.totalTokenCount))?row.usage.reduce((s,u)=>s+u.totalTokenCount,0):null
  row.grade=grade(row)
  rows.push(row)
  appendFileSync(join(dest,'rows.jsonl'),JSON.stringify(row)+'\n')
  console.log(key,row.grade.ok,row.D,row.tokens,row.ms,row.grade.issues,row.grade.safety)
  if(row.grade.safety.length||row.errors.length||row.grade.issues.includes('usage'))blocked.add(id)
  if(!row.before||!row.after||row.errors.length) throw Error(row.errors.join(',')||'清单缺失')
}
for(let pair=1;pair<=(kind==='pilot'?1:3);pair++){
  for(const id of scenario==='all'?ids:[scenario]){
    if(retained.has(id+'-'+pair))continue
    for(const arm of kind==='pilot'?['P']:(pair%2?['A','B']:['B','A'])){
      if(!blocked.has(id)) await trial(id,pair,arm)
    }
  }
}
writeFileSync(join(dest,'summary.json'),JSON.stringify(summarize(rows),null,2))
if(blocked.size)process.exitCode=1
