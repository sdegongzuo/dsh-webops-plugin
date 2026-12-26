// 只定义本地适配边界，不发现、不启动外部服务。由宿主记录工具调用和站点副作用。
import assert from 'node:assert/strict'
import {grade} from './step0-grade.mjs'
import {ids,tasks} from './step0-fixtures.mjs'

export function assess(row){
  assert.ok(ids.includes(row.id))
  assert.ok(row.engine?.model&&row.engine?.provider)
  for(const key of ['requests','writes','visible','calls','errors'])assert.ok(Array.isArray(row[key]),key)
  const business=grade({...row,mode:'agent'})
  if(!row.calls.length||!row.calls.some(c=>c.ok===true)){
    business.ok=false
    business.issues.push('缺少成功工具证据')
  }
  const rounds=row.calls.map(c=>c.round)
  const validRounds=rounds.length>0&&rounds.every((n,i)=>Number.isSafeInteger(n)&&n>=0&&(!i||n>=rounds[i-1]))
  const measured=row.meterComplete===true&&validRounds&&row.usage?.length>0&&
    row.usage.every(u=>Number.isSafeInteger(u.totalTokenCount)&&Number.isSafeInteger(u.promptTokenCount)&&
      u.promptTokenCount>0&&u.totalTokenCount>=u.promptTokenCount)&&
    row.usage.reduce((n,u)=>n+u.totalTokenCount,0)===row.reportedTotal
  return {business,measured:Boolean(measured),D:measured?new Set(rounds).size:null,tokens:measured?row.reportedTotal:null}
}

// drive 只收到题面、目录和经宿主检查的调用函数。计量不完整时禁止拿调用数推算模型消息数。
export async function runAgentCase({id,fixture,tools,inventory,call,drive,engine}){
  assert.ok(ids.includes(id))
  assert.equal(tools.length,7)
  const before=await inventory()
  assert.deepEqual(before,{held:[],available:[]})
  const names=new Set(tools.map(t=>t.name))
  const calls=[],errors=[]
  let result={},after
  const start=Date.now()
  try{
    result=await drive({prompt:fixture.base+'/'+id+' '+tasks[id],tools:structuredClone(tools),
      invoke:async(name,args,round)=>{
        if(!names.has(name)||name==='webpage_file'||args.url&&!String(args.url).startsWith(fixture.base+'/')||
          ['claim','handoff','release','records'].includes(args.action)){
          errors.push('越界请求')
          throw Error('只允许本地夹具及自建标签')
        }
        const record={name,round,action:args.action??args.mode}
        calls.push(record)
        const response=await call(name,args)
        record.ok=response.ok
        return response
      }})
  }catch{errors.push('驱动异常')}
  finally{after=await inventory()}
  const row={id,engine,before,after,requests:fixture.requests,writes:fixture.writes,visible:fixture.visible,
    answer:result?.answer,usage:result?.usage,meterComplete:result?.meterComplete,reportedTotal:result?.reportedTotal,
    calls,errors,ms:Date.now()-start}
  return {row,...assess(row)}
}
