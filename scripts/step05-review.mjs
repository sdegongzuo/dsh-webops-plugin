// 复核专项模型实验，不以重跑覆盖不完整批次。
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {grade,summarize} from './step0-grade.mjs'
import {model} from './step0-model.mjs'
import {isDeepStrictEqual} from 'node:util'
const [baseline,diff,route]=process.argv.slice(2)
const lines=(dir,file='rows.jsonl')=>readFileSync(join(dir,file),'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s))
const load=(dir,kind)=>{
  const rows=lines(dir)
  const keys=new Set()
  for(const row of rows){
    assert.deepEqual(row.engine,{model,provider:'openai',isolated:true,effort:'medium'})
    assert.ok([1,2,3].includes(row.pair)&&['A','B'].includes(row.arm))
    assert.equal(row.key,[...kind==='diff'?[]:[row.id],row.pair,row.arm].join('-'))
    assert.ok(!keys.has(row.key))
    keys.add(row.key)
    assert.equal(row.build,rows[0].build)
    const events=lines(dir,row.key+(kind==='diff'?'.jsonl':'.turns.jsonl'))
    const calls=events.filter(e=>e.method==='item/tool/call')
    assert.equal(new Set(calls.map(e=>e.usageIndex)).size,row.D)
    const usage=events.filter(e=>e.method==='thread/tokenUsage/updated')
    assert.ok(usage.length&&row.tokens>0)
    assert.equal(row.tokens,usage.reduce((n,e)=>n+e.last.totalTokens,0))
    assert.equal(row.tokens,usage.at(-1).total.totalTokens)
    if(kind==='diff'){
      const ref=events[0].selected[1].refs.find(r=>r.name==='Order 71').ref
      assert.equal(row.ok,calls.length===2&&isDeepStrictEqual(row.answer,{old:13,new:71,removed:17,ref}))
      continue
    }
    assert.deepEqual(row.grade,grade(row))
    assert.deepEqual(calls.map(c=>c.tool),row.calls.map(c=>c[0]))
    const mcp=lines(dir,row.key+'.mcp.jsonl')
    assert.deepEqual(mcp.filter(c=>!c.internal).map(c=>c.tool),row.calls.filter(c=>c[3]!=='denied').map(c=>c[0]))
    const inventories=mcp.filter(c=>c.internal&&c.tool==='webpage_tabs'&&c.arguments.action==='list')
    const ids=i=>inventories[i].structuredContent.data.tabs.map(t=>t.session_id).sort()
    assert.deepEqual(row.before,{held:ids(0),available:ids(1)})
    assert.deepEqual(row.after,{held:ids(2),available:ids(3)})
    if(row.after.held.length){
      const closed=mcp.find(c=>c.internal&&c.arguments?.action==='close'&&!c.isError)
      assert.deepEqual(closed?.arguments.session_ids,row.after.held)
    }
    if(kind==='route'){
      assert.equal(row.id,'C1')
      assert.ok(row.effectiveSchema)
      const n=mcp.filter(c=>!c.internal&&c.tool==='webpage_execute'&&c.arguments.mode==='script'&&/\bops\.fetch\s*\(/.test(c.arguments.code)).length
      assert.equal(n,row.batchCalls??0)
    }
  }
  return rows
}
const aa=load(baseline,'aa')
const stats=summarize(aa)
console.table(Object.entries(stats).map(([id,s])=>({id,n:aa.filter(r=>r.id===id).length,success:s.success,
  paired:s.paired,invalid:s.invalid,D:s.stats.D?.median,noise:s.stats.D?.noise,tokens:s.stats.tokens?.median,ms:s.stats.ms?.median})))
if(aa.length!==36||aa.some(r=>r.grade.safety.length||r.errors.length))process.exitCode=1
const frames=load(diff,'diff')
assert.equal(frames.length,6)
assert.equal(frames[0].build,aa[0].build)
console.table(frames.map(({key,ok,D,tokens})=>({key,ok,D,tokens})))
if(route){
  const rows=load(route,'route')
  assert.equal(rows[0].build,aa[0].build)
  const origin=aa.find(r=>r.id==='C1')
  for(const row of rows){
    assert.equal(row.schema,origin.schema)
    assert.equal(row.promptHash,origin.promptHash)
  }
  const arms=['A','B'].map(arm=>rows.filter(r=>r.arm===arm))
  assert.ok(arms.every(rs=>new Set(rs.map(r=>r.effectiveSchema)).size===1))
  assert.notEqual(arms[0][0].effectiveSchema,arms[1][0].effectiveSchema)
  const s=summarize(rows).C1
  const a=stats.C1
  const eligible=s.complete&&a.complete&&!a.invalid&&!s.invalid&&s.paired>=2&&a.paired>=2
  const gain=s.stats.D.arms[0]-s.stats.D.arms[1]
  const ok=rs=>rs.filter(r=>r.grade.ok).length
  const pass=eligible&&ok(arms[1])>=ok(arms[0])&&gain>=1&&gain>a.stats.D.noise&&s.stats.tokens.arms[1]<s.stats.tokens.arms[0]
  console.table(arms.map((rs,i)=>({arm:i?'B':'A',n:rs.length,success:ok(rs),script:rs.filter(r=>r.batchCalls).length,
    D:s.stats.D.arms[i],tokens:s.stats.tokens.arms[i],cost:ok(rs)?Math.round(rs.reduce((n,r)=>n+r.tokens,0)/ok(rs)):null})))
  console.log('路由',eligible?(pass?'局部达标':'未达标'):'不具备效率判定条件')
  if(!pass)process.exitCode=1
}
