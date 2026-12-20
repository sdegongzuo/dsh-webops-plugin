import { existsSync, readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { BrowserError } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions } from './ops.ts'

function fixture(config: { screenshot?: boolean; download?: boolean } = {}, hooks: { assertHeld?: (id: string) => void } = {}) {
  const audit = new ExecuteAudit()
  const files = new ExecuteArtifacts()
  const blocked = new Set<string>()
  let trigger: { dispatched?: boolean } | undefined
  const capture = {
    result: Promise.resolve({ bytes: Buffer.from('data'), name: 'a.txt', mime: 'text/plain' }),
    close: vi.fn(async () => {}),
  }
  const row = {requestId:'new',method:'POST',url:'https://example.org/api',status:200,resourceType:'XHR',
    ts:200,headers:{Authorization:'secret',Cookie:'secret','Set-Cookie':'secret'}}
  const browser = {
    assertHeld(id:string) {
      if (id === 'foreign') throw new BrowserError('foreign','BROWSER_TAB_NOT_HELD')
      if (blocked.has(id)) throw new BrowserError('human','BROWSER_HUMAN_HOLDING')
      hooks.assertHeld?.(id)
      return id
    },
    network:vi.fn(async ({kind}:{kind:string})=>kind === 'body' ? {body:'{"ok":true}'} :
      {requests:[row,{...row,ts:100,requestId:'old'}]}),
    console:vi.fn(async ()=>({entries:[
      {timestamp:300,level:'log',text:'ignore'}, {timestamp:250,level:'error',text:'new'},
      {timestamp:200,level:'error',text:'next'}, {timestamp:100,level:'error',text:'old'}]})),
    tabs:vi.fn(),
    observe:vi.fn(async ({kind}:{kind:string})=>kind === 'screenshot'
      ? {kind:'screenshot',data:new Uint8Array([1,2,3]),mediaType:'image/png'}
      : {kind:'snapshot',sessionId:'main',url:'https://example.org/',title:'t',epoch:1,outline:'',truncated:false,outlineLines:0,refs:[]}),
    execute:vi.fn(async ()=>({kind:'execute',sessionId:'main',method:'Runtime.evaluate',epoch:1,url:'https://example.org/',title:'t',navigated:false,
      value:{__dsh_webpage_execute_result_v1__:1,has_value:true,value:'ok'},truncated:false})),
    mutate:vi.fn(async ()=>{ if (trigger) trigger.dispatched = true
      return {epoch:1,url:'https://example.org/',navigated:false,satisfied:true} }),
    scriptDownload:vi.fn(async (_sessionId:string,_caller:unknown,t:{dispatched?:boolean})=>{
      trigger = t
      return capture
    }),
  }
  const sessions = new ScriptSessions({browser} as unknown as Context,new Map(),files,config)
  const run = (code:string, timeout=3000)=>sessions.run('main',{ownerId:'test'},code,timeout,40,audit)
  return {audit,files,blocked,browser,run,capture}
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

it('截图与下载落盘计费，只读触发被拒绝，释放租约后清理文件',async ()=>{
  const {run,files,audit,capture} = fixture()
  try {
    const shot = JSON.parse((await run("return ops.screenshot()")).text!)
    expect(shot).toMatchObject({name:'shot-1.png',mime:'image/png',bytes:3})
    expect(audit.bytes).toBe(3)
    const custom = JSON.parse((await run("return ops.screenshot({saveAs:'el.png'})")).text!)
    expect(custom.name).toBe('el.png')
    await expect(run("return ops.screenshot({saveAs:'.'})")).rejects.toBeInstanceOf(BrowserError)
    const file = JSON.parse((await run("return ops.waitForDownload(()=>ops.click('e1'),{saveAs:'d.txt'})")).text!)
    expect(file).toMatchObject({name:'d.txt',mime:'text/plain',bytes:4})
    expect(readFileSync(file.path,'utf8')).toBe('data')
    expect(audit.bytes).toBe(10)
    expect(capture.close).toHaveBeenCalled()
    await expect(run("return ops.waitForDownload(()=>ops.snapshot())")).rejects.toMatchObject({code:'BROWSER_INVALID_PARAMS'})
    expect(audit.bytes).toBe(10)
    files.release('main')
    for (const path of [shot.path,custom.path,file.path]) expect(existsSync(path)).toBe(false)
  } finally { files.release('main') }
})

it('下载等待超时关闭捕获并保留进度',async ()=>{
  const {run,browser} = fixture()
  const close = vi.fn(async ()=>{})
  browser.scriptDownload.mockImplementationOnce(async (_sessionId:unknown,_caller:unknown,t:{dispatched?:boolean})=>{
    if (t) t.dispatched = true
    return {result:new Promise(()=>{}),close}
  })
  await expect(run("checkpoint('saved');return ops.waitForDownload(()=>ops.click('e1'),{timeoutMs:200})"))
    .rejects.toThrow(/Step timeout: download\.await[\s\S]*saved/)
  expect(close).toHaveBeenCalled()
})

it('同一标签两次独立脚本默认截图不重名',async ()=>{
  const {run,files} = fixture()
  try {
    const first = JSON.parse((await run("return ops.screenshot()")).text!)
    const second = JSON.parse((await run("return ops.screenshot()")).text!)
    expect(first.name).toBe('shot-1.png')
    expect(second.name).toBe('shot-2.png')
  } finally { files.release('main') }
})

it('关闭截图或下载开关时在派发前拒绝',async ()=>{
  const {run,browser} = fixture({screenshot:false,download:false})
  await expect(run("return ops.screenshot()")).rejects.toMatchObject({code:'BROWSER_EXECUTE_POLICY_BLOCKED'})
  await expect(run("return ops.waitForDownload(()=>ops.click('e1'))")).rejects.toMatchObject({code:'BROWSER_EXECUTE_POLICY_BLOCKED'})
  expect(browser.observe).not.toHaveBeenCalled()
  expect(browser.scriptDownload).not.toHaveBeenCalled()
})

it('withTab 进入失败时回滚新建 scope，主标签后续 query 正常',async ()=>{
  let childHeld = 0
  const {run} = fixture({}, {assertHeld(id) {
    if (id === 'child' && ++childHeld >= 3) throw new BrowserError('bad-tab','BROWSER_TAB_NOT_HELD')
  }})
  const result = await run(`
    try { await ops.withTab('child', async () => 1) } catch {}
    return await ops.query(() => 'ok')
  `)
  expect(JSON.parse(result.text!)).toBe('ok')
  expect(childHeld).toBe(3)
})

it('二进制响应未传 saveAs 返回落盘提示，传 saveAs 按二进制落盘',async ()=>{
  const {run,browser,files} = fixture()
  const bytes = Buffer.from([0xff,0x00,0xfe])
  browser.network.mockImplementation(async ({kind}:{kind:string})=>kind === 'body'
    ? {body:bytes.toString('base64'),base64Encoded:true}
    : {requests:[]})
  try {
    const inline = JSON.parse((await run("return ops.network.getBody('bin')")).text!)
    expect(inline).toEqual({truncated:true,hint:'Binary response; use saveAs to save as artifact'})
    expect(inline).not.toHaveProperty('text')
    const saved = JSON.parse((await run("return ops.network.getBody('bin',{saveAs:'bin.dat'})")).text!)
    expect(saved).toMatchObject({truncated:false})
    expect(readFileSync(saved.artifact.path)).toEqual(bytes)
  } finally { files.release('main') }
})
