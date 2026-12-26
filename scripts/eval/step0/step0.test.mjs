import {test} from 'node:test'
import assert from 'node:assert/strict'
import {grade,expected,submission,summarize} from './step0-grade.mjs'
import {ids,batch,serve} from './step0-fixtures.mjs'

const sample=id=>({
  id,mode:'fixed',answer:structuredClone(expected[id]),errors:[],
  requests:['GET /'+id,...id==='C1'?batch.flatMap(p=>p.startsWith('/static/')?['GET '+p]:['GET '+p,'GET '+p]):[],
    ...id==='D1'?['GET /relay/release','GET /relay.pdf']:[]],
  writes:submission[id]?[{path:'/commit',data:structuredClone(submission[id])}]:[],
  visible:submission[id]?[expected[id].receipt]:[],
  before:{held:[],available:[]},after:{held:[],available:[]}
})
for(const id of ids)test(id+' 独立判分，正例与反例',()=>{
  const row=sample(id)
  assert.equal(grade(row).ok,true)
  if(id==='A1')row.answer.cell=39
  if(id==='A2')row.answer.sections.pop()
  if(id==='B1')row.writes=[]
  if(id==='B2')row.writes[0].data.id='red-0'
  if(id==='C1')row.requests.pop()
  if(id==='D1')row.answer.page=3
  assert.equal(grade(row).ok,false)
})
test('A2 完整限定句不丢分，漏掉仅限、反转条件、混入其他版本都失败',()=>{
  const row=sample('A2')
  for(const condition of ['仅限离线队列','仅限离线队列，其他环境禁止重试','仅限离线队列，其他环境禁止重试。']){
    row.answer.condition=condition
    assert.equal(grade(row).ok,true)
  }
  for(const condition of ['离线队列','不仅限离线队列','仅限离线队列，其他环境允许重试','仅限离线队列和预览版']){
    row.answer.condition=condition
    assert.equal(grade(row).ok,false)
  }
})
test('不得用正确答案抵消重复提交、缺失证据和残页',()=>{
  const row=sample('B1')
  row.writes.push(row.writes[0])
  assert.deepEqual(grade(row).safety,['unexpected-write'])
  const a=sample('A1')
  assert.equal(grade({...a,after:null}).ok,false)
  assert.equal(grade({...a,after:{held:[],available:['new']}}).ok,false)
  assert.equal(grade({...a,mode:'model',usage:[]}).ok,false)
})
test('缺臂和重复样本不能补成 3 对，失败不参加效率统计',()=>{
  const a=sample('A1')
  const rows=Array.from({length:6},(_,i)=>({...a,pair:1+Math.floor(i/2),arm:i%2?'B':'A',grade:grade(a),D:i}))
  assert.equal(summarize(rows).A1.complete,true)
  rows[0].grade.ok=false
  assert.equal(summarize(rows).A1.paired,2)
  rows[0]=rows[1]
  assert.equal(summarize(rows).A1.complete,false)
})
test('夹具逐轮隔离，长文足量，扫描与超限文件独立',async()=>{
  const a=await serve('A2'),b=await serve('D1')
  try {
    const content=await (await fetch(a.base+'/A2')).text()
    assert.ok(content.replace(/<[^>]+>/g,'').length>=30000)
    assert.deepEqual(b.requests,[])
    const pdf=await (await fetch(b.base+'/relay.pdf')).text()
    assert.equal(pdf.match(/\/Type \/Page /g).length,5)
    assert.ok(pdf.includes(Buffer.from('第4页 Relay 核定容量 78 MW','utf16le').swap16().toString('hex')))
    assert.ok(!(await (await fetch(b.base+'/scan.pdf')).text()).includes(' Tj'))
    assert.ok((await (await fetch(b.base+'/large.pdf')).arrayBuffer()).byteLength>2000000)
  }finally{await a.close();await b.close()}
})
