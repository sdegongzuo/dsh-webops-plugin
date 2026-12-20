import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { BrowserRuntime } from '../../browser/index.ts'
import { CdpBrowserProvider } from '../../browser-cdp/provider.ts'
import { ElectronBrowserProvider } from '../../browser-electron/provider.ts'
import { ElectronWindowTransport } from '../../browser-electron/transport.ts'
import { registerExecute } from '../tools/diagnostics.ts'

// 仅在指定隔离浏览器与测试数据目录的情况下运行。
const endpoint = process.env['DSH_CDP_ENDPOINT']
const electronPath = process.env['DSH_BROWSER_ELECTRON_PATH']
const root = process.env['DSH_EXECUTE_TEST_DIR']
for (const kind of ['cdp','electron']) {
  const ready = root && (kind === 'cdp' ? endpoint : electronPath && process.env['DSH_BROWSER_USER_DATA_DIR'])
  it.runIf(!!ready)(kind + ' 严格 CSP 页面一次脚本翻三页并导出', async () => {
    const server = createServer((req,res) => {
      if (req.url === '/api') { res.end(JSON.stringify({data:'x'.repeat(70000)})); return }
      if (req.url === '/app.js') {
        res.setHeader('Content-Type','text/javascript')
        res.end(`document.querySelector('#api').onclick=()=>{console.error('api-click'); fetch('/api')}
          document.querySelector('#popup').onclick=()=>window.open('/child')
          let n=1; document.querySelector('button').onclick=()=>{
          document.querySelector('td').innerText=String(++n);document.querySelector('details').open=false
        }`)
        return
      }
      res.setHeader('Content-Security-Policy',"script-src 'self'")
      if (req.url === '/child') { res.end('<button>inside</button>'); return }
      if (req.url === '/outer') { res.end('<iframe src="http://localhost:'+addrForFrame+'/child"></iframe>'); return }
      res.end('<!doctype html><meta charset=utf-8><table><tr><td>1</td></tr></table><details><summary>more</summary><span>detail</span></details><button>next</button><button id="api">api</button><button id="popup">popup</button><script src="/app.js"></script>')
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('测试服务未启动')
    const addrForFrame = addr.port
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime,{})
    const browser = ctx.browser
    const transport = kind === 'electron' ? new ElectronWindowTransport({electronPath:electronPath!,
      hostScript:fileURLToPath(new URL('../../browser-electron/host.cjs', import.meta.url)),keepAlive:false}) : undefined
    const provider = transport ? new ElectronBrowserProvider({},transport,true) : new CdpBrowserProvider({endpoint:endpoint!})
    browser.registerProvider(provider)
    let tool!: ToolDefinition
    registerExecute({browser,tools:{register(def:ToolDefinition){tool=def}},effect() {}} as unknown as Context,
      new Map(),{pluginDataDir:root!})
    const caller = {ownerId:'execute-live'}
    const exec = {agent:{id:caller.ownerId}} as unknown as ToolRunContext
    try {
      const {id} = await browser.open({url:'http://127.0.0.1:'+addr.port+'/'},caller)
      await browser.observe({kind:'snapshot',sessionId:id},caller)
      if (kind === 'cdp') {
        // 模拟登记会话后、通报租约前失去父页。断连后原弹窗仍应可重新接入。
        const signal = new AbortController().signal
        const before = new Set(await provider.scriptPopups(id,undefined,signal,()=>{}))
        await tool.execute({session_id:id,mode:'script',code:`
          const {refs}=await ops.snapshot()
          await ops.click(refs.find(r=>r.name==='popup').ref)
        `},exec)
        let checks = 0
        await expect(provider.scriptPopups(id,before,signal,()=>{
          if (++checks === 2) throw Error('父租约变化')
        })).rejects.toThrow('父租约变化')
        expect((await provider.tabs({kind:'list'})).tabs.map(t=>t.sessionId)).toEqual([id])
        const [retry] = await browser.scriptPopups(id,caller,before,signal)
        if (!retry) throw Error('取消接入后原弹窗丢失')
        await browser.tabs({kind:'close',sessionId:retry},caller,signal)
        console.info('取消接入后释放连接、原弹窗重新接入通过')
      }
      // 同一个父页、两个独立 Worker。只读等待者即使设置了 closeAfter 也不能认领另一方的弹窗。
      const reader = tool.execute({session_id:id,mode:'script',code:`
        const child=await ops.waitForPopup(()=>ops.query(()=>document.title),{timeoutMs:4500})
        return ops.withTab(child.sessionId,async t=>{
          await t.wait({ms:1700})
          return child.sessionId
        },{closeAfter:true})
      `},exec)
      // 若点击先取得归属，竞争查询会直接报忙；只读回调先完成则拒绝认领。
      const rejected = expect(reader).rejects.toMatchObject({
        code:expect.stringMatching(/^BROWSER_(INVALID_PARAMS|TAB_BUSY)$/),
      })
      const opening = tool.execute({session_id:id,mode:'script',code:`
        const {refs}=await ops.snapshot()
        const child=await ops.waitForPopup(()=>ops.click(refs.find(r=>r.name==='popup').ref))
        return child.sessionId
      `},exec)
      const [opener] = await Promise.all([opening as Promise<{value:string}>, rejected])
      expect((await browser.tabs({kind:'list'},caller)).tabs.map(t=>t.sessionId)).toContain(opener.value)
      await browser.tabs({kind:'close',sessionId:opener.value},caller)
      console.info(kind,'并发只读等待者未认领或误关弹窗')
      const probe = await tool.execute({session_id:id,mode:'script',timeout_ms:30000,code:`
        const {refs}=await ops.snapshot()
        const sinceTs=Date.now()
        await ops.click(refs.find(r=>r.name==='api').ref)
        const row=await ops.network.waitForResponse({urlIncludes:'/api',sinceTs,resourceType:'Fetch',method:'get'})
        const errors=await ops.console.recent({level:'error',sinceTs})
        const small=await ops.network.getBody(row.requestId)
        const {artifact}=await ops.network.getBody(row.requestId,{saveAs:'response.json'})
        const button=await ops.query((_,{toRef})=>toRef(document.querySelector('#popup'),{mint:true}))
        const child=await ops.waitForPopup(()=>ops.click(button))
        const text=await ops.withTab(child.sessionId,t=>t.query(()=>document.querySelector('button').innerText),{closeAfter:true})
        return {child,text,errors,status:row.status,artifact,size:small.text.length,truncated:small.truncated,
          parent:await ops.query(()=>document.querySelector('td').innerText)}
      `},exec) as {value:{artifact:{path:string};child:{sessionId:string}};trace:unknown[]}
      expect(probe.value).toMatchObject({status:200,text:'inside',parent:'1',size:64000,truncated:true,
        errors:expect.arrayContaining([expect.objectContaining({text:expect.stringContaining('api-click')})])})
      expect(probe.trace).toContainEqual(expect.objectContaining({tab:probe.value.child.sessionId,op:'query'}))
      expect(JSON.parse(readFileSync(probe.value.artifact.path,'utf8')).data.length).toBe(70000)
      expect((await browser.tabs({kind:'list'},caller)).tabs.map(t=>t.sessionId)).toEqual([id])
      console.info(kind,'接口落盘、控制台、弹窗提取与关闭通过',probe.value.artifact)
      const stored = await tool.execute({session_id:id,code:`
        const host = document.createElement('div')
        document.body.appendChild(host)
        host.attachShadow({mode:'open'}).innerHTML='<p class="probe">inside</p>'
        const title=queryDeep('.probe')[0].textContent
        return Array.from({length:2000},(_,n)=>({n,title,text:'a'.repeat(30)}))
      `},exec) as {result_id:string;total_chars:number}
      expect(stored.total_chars).toBeGreaterThan(100000)
      await expect(tool.execute({session_id:id,result_id:stored.result_id,code:'data[1999].title'},exec))
        .resolves.toMatchObject({value:'inside'})
      const large = await tool.execute({session_id:id,export_as:'text',code:'return "x".repeat(1200000)'},exec) as {artifact:{path:string}}
      expect(readFileSync(large.artifact.path).length).toBe(1200000)
      const output = await tool.execute({session_id:id,mode:'script',export_as:'json',code:`
        const rows=[]
        for(let i=1;i<=3;i++){
          const {refs}=await ops.snapshot()
          const summary=await ops.query((_,{toRef})=>toRef(document.querySelector('summary'),{mint:true}))
          await ops.click(summary)
          rows.push(await ops.query(()=>document.querySelector('details').open ? document.querySelector('td').innerText : null))
          checkpoint(i)
          if(i<3)await ops.click(refs.find(r=>r.name==='next').ref)
        }
        await ops.saveArtifact('rows.csv',rows.map(id=>({id})),'csv')
        return rows
      `},exec) as {artifact:{path:string};checkpoint:number}
      expect(output.checkpoint).toBe(3)
      expect(JSON.parse(readFileSync(output.artifact.path,'utf8'))).toEqual(['1','2','3'])
      if (transport) {
        const snap = await browser.observe({kind:'snapshot',sessionId:id},caller)
        const next = snap.kind === 'snapshot' && snap.refs.find(r=>r.name==='next')?.ref
        if (!next) throw Error('缺少翻页按钮')
        const other = await provider.open({url:'http://127.0.0.1:'+addr.port+'/child'})
        await transport.setControl(other.id,'human')
        try {
          await expect(tool.execute({session_id:id, mode:'script', timeout_ms:1500,
            code:'await ops.click('+JSON.stringify(next)+')'},exec))
            .rejects.toMatchObject({code:'BROWSER_EXECUTE_FOREGROUND_BUSY'})
        } finally {
          await transport.setControl(other.id,'agent')
        }
        await expect(tool.execute({session_id:id,code:'return document.querySelector("td").innerText'},exec))
          .resolves.toMatchObject({value:'3'})
        await provider.close(other.id)
      }
      browser.releaseCaller(caller)
      expect(existsSync(probe.value.artifact.path)).toBe(false)
      expect(existsSync(output.artifact.path)).toBe(false)
      expect(existsSync(large.artifact.path)).toBe(false)
      await provider.close(id)
      const frameTab = await browser.open({url:'http://127.0.0.1:'+addr.port+'/outer'},caller)
      const session_id = frameTab.id
      const snapshot = await browser.observe({kind:'snapshot',sessionId:session_id},caller)
      if (snapshot.kind !== 'snapshot') throw Error('快照不可用')
      const frame_id = /frame_id=([^\s]+)/.exec(snapshot.outline)?.[1]
      if (!frame_id) throw Error(snapshot.outline)
      const frameResult = await tool.execute({session_id,frame_id,
        code:'return toRef(document.querySelector("button"))'},exec) as {value:{ref:string}}
      expect(frameResult.value.ref).toBeTruthy()
      await expect(tool.execute({session_id, frame_id,ref:frameResult.value.ref,code:'return element.innerText'},exec))
        .resolves.toMatchObject({value:'inside'})
      const actions = vi.spyOn(browser,'mutate')
      const pending = tool.execute({session_id,mode:'script',code:`
        checkpoint('beforeWait')
        await ops.wait({ms:5000})
        await ops.click('e1')
      `},exec)
      await vi.waitFor(()=>expect(actions).toHaveBeenCalled(),{timeout:3000})
      const start = performance.now()
      // 在真实 provider 的接管入口注入通知，不模拟用户点桌面按钮。
      Reflect.apply(Reflect.get(provider,'setHolder'),provider,[session_id,'human'])
      await expect(pending).rejects.toThrow(/human_takeover_aborted.*beforeWait/)
      const elapsed = performance.now()-start
      console.info(kind,'接管通知至脚本停止',Math.round(elapsed),'ms')
      expect(elapsed).toBeLessThan(500)
      expect(actions).toHaveBeenCalledTimes(1)
      actions.mockRestore()
      Reflect.apply(Reflect.get(provider,'setHolder'),provider,[session_id,'agent'])
      await provider.close(session_id)
    } finally {
      browser.releaseCaller(caller)
      await provider.dispose()
      server.closeAllConnections()
      server.close()
    }
  },45000)
}
