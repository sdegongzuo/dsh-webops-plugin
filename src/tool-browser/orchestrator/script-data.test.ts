import { existsSync, readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { BrowserError } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions } from './ops.ts'

function fixture() {
  const audit = new ExecuteAudit()
  const files = new ExecuteArtifacts()
  const blocked = new Set<string>()
  const row = {requestId:'new',method:'POST',url:'https://example.org/api',status:200,resourceType:'XHR',
    ts:200,headers:{Authorization:'secret',Cookie:'secret','Set-Cookie':'secret'}}
  const browser = {
    assertHeld(id:string) {
      if (id === 'foreign') throw new BrowserError('foreign','BROWSER_TAB_NOT_HELD')
      if (blocked.has(id)) throw new BrowserError('human','BROWSER_HUMAN_HOLDING')
      return id
    },
    network:vi.fn(async ({kind}:{kind:string})=>kind === 'body' ? {body:'{"ok":true}'} :
      {requests:[row,{...row,ts:100,requestId:'old'}]}),
    console:vi.fn(async ()=>({entries:[
      {timestamp:300,level:'log',text:'ignore'}, {timestamp:250,level:'error',text:'new'},
      {timestamp:200,level:'error',text:'next'}, {timestamp:100,level:'error',text:'old'}]})),
    tabs:vi.fn()
  }
  const sessions = new ScriptSessions({browser} as unknown as Context,new Map(),files,{})
  const run = (code:string, timeout=3000)=>sessions.run('main',{ownerId:'test'},code,timeout,40,audit)
  return {audit,files,blocked,browser,run}
}

it('网络白名单、时间过滤、JSON、等待免熔断与控制台筛选',async ()=>{
  const {run} = fixture()
  const result = await run(`
    const f={urlIncludes:'/api',sinceTs:150,method:'post',resourceType:'XHR',status:200}
    for(let i=0;i<6;i++) await ops.network.waitForResponse(f)
    const rows=await ops.network.recent(f)
    return [rows,await ops.network.getBody(rows[0].requestId,{parseJson:true}),
      await ops.console.recent({level:'error',sinceTs:150,limit:1}),
      await ops.console.recent({level:'error',sinceTs:150})]
  `)
  expect(JSON.parse(result.text!)).toEqual([
    [{requestId:'new',method:'POST',url:'https://example.org/api',status:200,resourceType:'XHR',ts:200}],
    {truncated:false,text:'{"ok":true}',json:{ok:true}},
    [{level:'error',text:'new',ts:250}],
    [{level:'error',text:'new',ts:250},{level:'error',text:'next',ts:200}]])
  await expect(run('await ops.network.recent({urlIncludes:/api/})')).rejects.toMatchObject({code:'BROWSER_INVALID_PARAMS'})
})

it('直写计费、文件名与租约清理',async ()=>{
  const {run,files,audit} = fixture()
  const save = (name:string)=>run("return ops.network.getBody('new',{saveAs:"+JSON.stringify(name)+"})")
  try {
    const {artifact} = JSON.parse((await save('ok.json')).text!)
    expect(readFileSync(artifact.path,'utf8')).toBe('{"ok":true}')
    for (const name of ['.','..','a..b','ok.json']) await expect(save(name)).rejects.toBeInstanceOf(BrowserError)
    expect(audit.bytes).toBe(11)
    files.release('main')
    expect(existsSync(artifact.path)).toBe(false)
  } finally { files.release('main') }
})

it('主标签和旧标签不能自动关闭，嵌套错误码穿过清理步骤',async ()=>{
  const {run,browser} = fixture()
  for (const id of ['main','existing'])
    await expect(run("await ops.withTab('"+id+"',async()=>1,{closeAfter:true})"))
      .rejects.toMatchObject({code:'BROWSER_INVALID_PARAMS'})
  expect(browser.tabs).not.toHaveBeenCalled()
  await expect(run("await ops.withTab('existing',t=>t.withTab('foreign',async()=>1))"))
    .rejects.toMatchObject({code:'BROWSER_TAB_NOT_HELD'})
})

it('子页等待期间接管中断并保留进度，退出子页后不再监听',async ()=>{
  const {run,browser,blocked} = fixture()
  const task = run("checkpoint('ready');await ops.withTab('child',t=>t.network.waitForResponse({status:404}))")
  const check = expect(task).rejects.toThrow(/human.*ready/s)
  await vi.waitFor(()=>expect(browser.network).toHaveBeenCalled())
  const start = performance.now()
  blocked.add('child')
  await check
  expect(performance.now()-start).toBeLessThan(500)
  blocked.clear()
  browser.network.mockImplementationOnce(async ()=>{blocked.add('child');return {requests:[]}})
  await expect(run("await ops.withTab('child',async()=>1);return ops.network.recent()")).resolves.toMatchObject({text:'[]'})
})

it('网络等待受总预算约束',async ()=>{
  const {run} = fixture()
  await expect(run("checkpoint('saved');await ops.network.waitForResponse({status:404},{timeoutMs:30000})",300))
    .rejects.toThrow(/Script timeout.*saved/s)
})
