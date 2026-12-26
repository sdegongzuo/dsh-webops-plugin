// 离线交叉核验运行器、MCP 调用、模型用量和独立判分，不从清场后的状态倒推。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { grade, summarize } from '../eval/step0/step0-grade.mjs'
import { ids, tasks } from '../eval/step0/step0-fixtures.mjs'
import { model } from '../eval/step0/step0-model.mjs'

const [fixed, economic, extraFixed] = process.argv.slice(2)
if (!fixed || !economic)
  throw Error('用法 node scripts/verify/check-upgrade-baseline.mjs 固定目录 模型目录 [A2 重测固定目录]')
const lines = file => readFileSync(file,'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s))
const sha = text => createHash('sha256').update(text).digest('hex')
let build, schema
function load(dir,mode,scope) {
  const meta=JSON.parse(readFileSync(join(dir,'env.json'),'utf8'))
  assert.equal(meta.mode,mode)
  assert.equal(meta.kind,'aa')
  assert.equal(meta.scenario,scope)
  if (mode==='model') assert.equal(meta.model,model)
  build??=meta.build
  assert.equal(build,meta.build)
  return lines(join(dir,'rows.jsonl')).map(row=>{
    assert.equal(row.mode,mode)
    assert.equal(row.build,build)
    assert.ok(ids.includes(row.id) && (scope==='all'||row.id===scope))
    assert.equal(row.key,`${row.id}-${row.pair}-${row.arm}`)
    assert.equal(row.promptHash,sha(tasks[row.id]))
    schema??=row.schema
    assert.equal(row.schema,schema)
    const evidenceDir=row.source??dir
    if(row.source) {
      const prior=JSON.parse(readFileSync(join(row.source,'env.json'),'utf8'))
      assert.equal(prior.build,meta.build)
      assert.equal(prior.model,meta.model)
      assert.equal(prior.instanceId,meta.instanceId)
      for(const f of ['step0-fixtures.mjs','step0-model.mjs'])assert.equal(prior.suite[f],meta.suite[f])
      const original=lines(join(row.source,'rows.jsonl')).filter(r=>r.key===row.key)
      assert.equal(original.length,1)
      assert.deepEqual({...original[0],source:row.source},row)
    }
    const log=lines(join(evidenceDir,row.key+'.mcp.jsonl'))
    const business=log.filter(c=>!c.internal)
    const evidence=log.filter(c=>c.internal && c.tool==='webpage_tabs' && c.arguments.action==='list')
    assert.ok(evidence.length>=4,row.key+' 缺少清场前清单')
    const inventory=i=>{
      const tabs=evidence[i].structuredContent?.data?.tabs
      assert.ok(Array.isArray(tabs) && !evidence[i].isError)
      return tabs.map(t=>t.session_id).sort()
    }
    assert.deepEqual(row.before,{held:inventory(0),available:inventory(1)})
    assert.deepEqual(row.after,{held:inventory(2),available:inventory(3)})
    assert.ok(business.every(c=>c.seq>evidence[1].seq&&c.seq<evidence[2].seq))
    assert.deepEqual(business.map(c=>c.tool),row.calls.filter(c=>c[3]!=='denied').map(c=>c[0]))
    if(mode==='model') {
      assert.ok(['low','medium'].includes(meta.effort??'low'))
      assert.deepEqual(row.engine,{model,provider:'openai',isolated:true,effort:meta.effort??'low'})
      const events=lines(join(evidenceDir,row.key+'.turns.jsonl'))
      const calls=events.filter(e=>e.method==='item/tool/call')
      const usage=events.filter(e=>e.method==='thread/tokenUsage/updated')
      assert.deepEqual(calls.map(c=>c.tool),row.calls.map(c=>c[0]))
      assert.equal(new Set(calls.map(c=>c.usageIndex)).size,row.D)
      assert.ok(calls.every(c=>c.usageIndex<usage.length))
      assert.equal(usage.length,row.usage.length)
      let grand=0
      for(const [i,event] of usage.entries()){
        const u=event.last
        grand+=u.totalTokens
        assert.ok(u.inputTokens>=u.cachedInputTokens)
        assert.equal(u.inputTokens+u.outputTokens,u.totalTokens)
        assert.equal(grand,event.total.totalTokens)
        assert.deepEqual(event.total,row.usage[i].total)
      }
      assert.equal(grand,row.tokens)
    } else {
      assert.equal(row.D,null)
      assert.equal(row.tokens,null)
    }
    if(mode!=='fixed'||!extraFixed||scope!=='all'||row.id!=='A2')assert.deepEqual(row.grade,grade(row))
    return row
  })
}
for(const [mode,dir,extra] of [['fixed',fixed,extraFixed],['model',economic,null]]){
  const original=load(dir,mode,'all')
  const rows=extra?[...original.filter(r=>r.id!=='A2'),...load(extra,mode,'A2')]:original
  const summary=summarize(rows)
  const sheet=[]
  for(const id of ids){
    const s=summary[id], group=rows.filter(r=>r.id===id)
    const costs=group.map(r=>r.tokens)
    const {D,tokens,ms}=s.stats
    const falseGain=s.paired>=2&&D&&[0,1].some(i=>
      D.arms[i]-D.arms[1-i]>=1 && D.arms[i]-D.arms[1-i]>D.noise && tokens.arms[i]>tokens.arms[1-i])
    const valid=s.complete&&!s.invalid&&(mode==='model'||s.stable)
    if(!valid)process.exitCode=1
    sheet.push({id,n:group.length,valid,ok:s.success,pairs:s.paired,D:D?.median??null,noise:D?.noise??null,
      tokens:tokens?.median??null,ms:ms?.median,costPerSuccess:tokens&&s.success?Math.round(costs.reduce((a,b)=>a+b,0)/s.success):null,
      efficiency:mode==='fixed'?'无模型':!valid||s.paired<2?'不可判':falseGain?'空检验误报':'可对照'})
  }
  console.table(sheet)
}
console.log({build,schema})
