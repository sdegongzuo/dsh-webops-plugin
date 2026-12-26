// 只在本地记录按钮触发的业务对象，不向真实业务系统提交请求。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { CdpBrowserProvider } from '../../lib/browser-cdp/index.js'
import { bootStep05, electron } from '../eval/step0/step05-runtime.mjs'

const endpoint = process.env.DSH_CDP_ENDPOINT
if (!electron && !endpoint) throw Error('请指定独立 Chrome 的 DSH_CDP_ENDPOINT')
const cases = [
  ['stable', ''],
  ['style', "b.className='primary'"],
  ['plain', "b.textContent='Save B'"],
  ['aria', "b.setAttribute('aria-label','Save B')"],
  ['list', "b.textContent='Save B'"],
  ['same-name-row', "b.parentElement.firstChild.textContent='B ';"],
  ['replaced', "b.outerHTML=b.outerHTML.replace('Save A','Save B')"],
  ['covered', `document.body.insertAdjacentHTML('beforeend','<div onclick="document.title=123" style="position:fixed;inset:0;background:red"></div>')`],
  ['navigation', ''],
]
const server = createServer((req, res) => {
  const button = `<button onclick="document.title=this.getAttribute('aria-label')||this.innerText">Save A</button>`
  res.setHeader('Content-Type', 'text/html')
  const rowButton = `<button onclick="document.title=this.parentElement.firstChild.textContent.trim()">Save A</button>`
  res.end(req.url === '/same-name-row' ? '<ul><li>A '+rowButton+'</li></ul>'
    : req.url === '/list' ? '<ul><li>'+button+'</li></ul>' : button)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const desktop = electron ? await bootStep05() : undefined
const provider = desktop?.provider ?? new CdpBrowserProvider({ endpoint })
const base = 'http://127.0.0.1:'+server.address().port
const tabs = async () => (await provider.tabs({kind:'list'})).tabs.map(t=>t.sessionId).sort()
const results = []
try {
  const before = await tabs()
  for (const [change, mutation] of cases) {
    const { id: sessionId } = await provider.open({ url: base+'/'+change })
    const read = async expression => (await provider.execute({
      sessionId, method:'Runtime.evaluate', params:{expression},
    })).value
    try {
      const snapshot = await provider.observe({sessionId,kind:'snapshot'})
      const ref = snapshot.refs.find(r=>r.name==='Save A')?.ref
      assert.ok(ref,snapshot.outline)
      const originalName = snapshot.refs.find(r=>r.ref===ref)?.name
      assert.equal(originalName,'Save A')
      if (mutation) await read(`(()=>{const b=document.querySelector('button');${mutation};return true})()`)
      if (change==='navigation') await provider.navigate({sessionId,url:base+'/next'})
      let outcome, reported
      try {
        const result = await provider.mutate({sessionId,kind:'click',ref})
        outcome='clicked'
        reported=result.target?.name
      } catch (e) {
        outcome=e.code
      }
      results.push({change,ref,originalName,outcome,reported,title:await read('document.title')})
    } finally {
      await provider.close(sessionId)
    }
  }
  assert.deepEqual(await tabs(),before)
} finally {
  await (desktop?.runtime ?? provider).dispose()
  server.closeAllConnections()
  server.close()
}
console.table(results)
// 先断言已有保护，再汇总待修复的误写，以免第一项失败掩盖其他反例。
const unsafe=[]
for (const r of results) {
  if (['plain','aria'].includes(r.change)) {
    if(r.title!==''||r.outcome!=='BROWSER_STALE_REF'||r.reported!==undefined) unsafe.push(r.change)
    continue
  }
  const stable = ['stable','style'].includes(r.change)
  assert.equal(r.title,stable?'Save A':'',r.change+' 实际触发对象错误')
  assert.equal(r.outcome,stable?'clicked':r.change==='covered'?'BROWSER_TARGET_OCCLUDED':'BROWSER_STALE_REF')
  if (stable) assert.equal(r.reported,r.originalName,r.change+' 回执名称错误')
  if (r.change==='same-name-row') {
    assert.equal(r.title,'','同名业务行变化后不应派发')
    assert.equal(r.reported,undefined,'拒绝后不应返回成功回执')
  }
}
assert.deepEqual(unsafe,[],'目标变化后旧引用仍可派发')
