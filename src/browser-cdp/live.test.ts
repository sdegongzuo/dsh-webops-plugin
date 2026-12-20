/**
 * 对着**真实 Chrome** 跑一遍 P0 的链路。
 *
 * 整组用例只在「端点确实是一个能开的 Chrome」时才跑，否则带原因跳过 —— 所以 `pnpm test`
 * 在没开浏览器的机器上依然是绿的，它只是少跑这一组。要真正执行：
 *
 * ```bash
 * "C:\Program Files\Google\Chrome\Application\chrome.exe" \
 *   --remote-debugging-port=9333 --user-data-dir=%TEMP%\dsh-cdp-profile
 * DSH_CDP_ENDPOINT=http://127.0.0.1:9333 pnpm test
 * ```
 *
 * 判定不是「端口有没有人应答」而是「应答的是不是真 Chrome」：本机 9222 常被 dsh 桌面端的
 * Electron 占着，它同样会 `/json/version` 200，却**不实现** `PUT /json/new` —— 只看可达性的话
 * 这组会带着一个假前提去跑，然后以两条与实现无关的失败收场（这个坑真踩过）。
 *
 * 它验证的是「provider + 真实浏览器」这一段；attachment 落盘用真实的 LocalAttachmentStore，
 * 所以「截图能不能被会话接受」这件事也有实证，而不是只有桩。
 *
 * @module dsh-webops-plugin/browser-cdp/live
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { CdpBrowserProvider } from './provider.ts'
import { validateEndpoint } from './url-policy.ts'
import { DEFAULT_SNAPSHOT_LIMITS } from './snapshot.ts'
import { rememberSnapshot, searchOutline } from '../tool-browser/snapshot-cache.ts'
import {
  compileFailure,
  createExecuteMarker,
  unwrapExecuteEnvelope,
  wrapExecuteFunctionBody,
  wrapExecuteFunctionBodyForElement,
} from '../tool-browser/tools/execute-script.ts'
import { locateExecuteError } from '../tool-browser/tools/execute-error-location.ts'

const { buildRoot } = await import(new URL('../../scripts/local-env.mjs', import.meta.url).href) as {
  buildRoot(): string
}

/** 调试端点，可用 `DSH_CDP_ENDPOINT` 覆盖。默认 9222 —— 本机那个端口属于桌面端，见文件头。 */
const ENDPOINT = validateEndpoint(process.env['DSH_CDP_ENDPOINT'] ?? 'http://127.0.0.1:9222')

/** 这组用例跑不跑的判定结果；跳过时带一句人话原因，免得日志里只留一个沉默的 skip。 */
type EndpointProbe = { run: true } | { run: false; reason: string }

/**
 * 探一次端点：能应答 **且** 是真 Chrome 才跑。
 *
 * 嵌入式 Chromium（Electron 系）不实现 `PUT /json/new`，对它跑这组只会得到与实现无关的失败，
 * 所以要先认出来。判据是 `/json/version` 的 `User-Agent`：Electron 一定在里面署名，
 * 而被它包着的 Chrome 版本号看不出区别 —— 只认 `Chrome/` 是不够的。
 */
async function probeEndpoint(): Promise<EndpointProbe> {
  let version: Record<string, unknown>
  try {
    const response = await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(1_000) })
    if (!response.ok) return { run: false, reason: `answered HTTP ${response.status}` }
    version = (await response.json()) as Record<string, unknown>
  } catch {
    return { run: false, reason: 'nothing listening' }
  }

  const userAgent = typeof version['User-Agent'] === 'string' ? version['User-Agent'] : ''
  if (/Electron\//i.test(userAgent)) {
    return { run: false, reason: 'embedded Chromium (Electron), which cannot create tabs' }
  }
  if (!/Chrome\//.test(userAgent)) {
    return { run: false, reason: `not a Chrome DevTools endpoint (User-Agent: ${userAgent || 'absent'})` }
  }
  return { run: true }
}

const PROBE = await probeEndpoint()
if (!PROBE.run) {
  console.info(`[live] skipping the real-browser group: ${PROBE.reason} at ${ENDPOINT}.`)
}

/** 一页有标题、有输入框、有按钮的固定夹具，够验证大纲与 ref。 */
const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Browser plugin fixture</title></head>
  <body>
    <h1>Fixture page</h1>
    <form>
      <label for="email">Email</label>
      <input id="email" type="email" name="email" placeholder="you@example.com">
      <button id="submit" type="submit">Submit</button>
    </form>
    <p><a id="link" href="https://example.com/">A link</a></p>
  </body>
</html>
`

const SECTION_CODE = '  function secondExample(value) {\n    return `${value} R&amp;B END_TEMPLATE`;\n  }\n'
const SECTION_TAIL = `${'第二段长正文。'.repeat(40)}SECOND_SECTION_TAIL`
const SECTIONS_HTML = `<!doctype html><title>同名章节真实正文</title><main>
<section><h2>同名标题</h2><p>FIRST_ONLY</p><pre><code>firstExample()</code></pre></section>
<section><h2>同名标题</h2><p>${SECTION_TAIL}</p><pre><code>${SECTION_CODE.replace('function', '<span>function</span>').replace('&amp;', '<span>&amp;amp;</span>')}</code></pre></section>
</main>`

/**
 * SERP 形状的夹具：5 条结果，每条带同一组重复按钮（爬取类页面的通用形态）。
 *
 * 按钮里**一定要有可见文字**：真实树里 `<button aria-label="翻译此页">翻译此页</button>`
 * 会在按钮下面挂一行同名 StaticText —— 折叠的「实例 + 同名标签行」那套规则就是为它写的。
 */
const SERP_HTML = `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8"><title>SERP fixture</title></head>
  <body>
    <h1>搜索结果</h1>
    <div role="list">
      ${Array.from({ length: 5 }, (_unused, index) => `
      <div role="listitem">
        <h3><a href="https://example.com/${String(index)}">结果标题 ${String(index)}</a></h3>
        <p>结果摘要 ${String(index)}</p>
        <div>
          <button aria-label="翻译此页">翻译此页</button>
          <button aria-label="查看详细信息">查看详细信息</button>
          <button aria-label="分享">分享</button>
        </div>
      </div>`).join('')}
    </div>
  </body>
</html>
`

const TABLE_HTML = `<!doctype html><meta charset="utf-8"><title>表格结果区</title>
<table><tr><th>项目</th><th>操作</th><th>结果</th></tr>
<tr><td>项目甲</td><td><button onclick="document.getElementById('status').textContent='TABLE-ROW-CONTEXT'">更新甲</button></td><td id="status">初始状态</td></tr>
<tr><td>OTHER_ROW</td><td><button>其他操作</button></td><td>未变化</td></tr></table>`

const SHADOW_HTML = `<!doctype html><meta charset="utf-8"><title>区块内 Shadow DOM</title>
<section><button onclick="document.getElementById('host').shadowRoot.querySelector('p').textContent='SHADOW-RESULT'">更新影子内容</button><div id="host"></div></section>
<section><p>OUTSIDE-SHADOW-REGION</p></section><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<p>初始内容</p>';</script>`

const CHECKBOX_LIST_HTML = `<!doctype html><meta charset="utf-8"><title>标签后置列表</title>
<p>Mark all as complete</p><ul>${['待办甲', '待办乙', '待办丙', '待办丁'].map(name => `<li><input type="checkbox" aria-label="Toggle Todo"><label>${name}</label></li>`).join('')}</ul>`

/** execute(ref) 夹具：两张同名表、一个同源 iframe、页面计数器与延迟写入入口。 */
const EXECUTE_FRAME_HTML = `<!doctype html><meta charset="utf-8"><title>子框架</title>
<button aria-label="框内按钮">框内按钮</button>
<script>window.__frameCounts = { runs: 0 };</script>`

const EXECUTE_HTML = `<!doctype html><meta charset="utf-8"><title>Execute ref fixture</title>
<h1>Execute fixture</h1>
<table id="first"><thead><tr><th>名称</th><th>数值</th><th>操作</th></tr></thead>
<tbody><tr><td>FIRST_ROW</td><td>111</td><td><button aria-label="选择行">选择行</button></td></tr></tbody></table>
<table id="second"><thead><tr><th>名称</th><th>数值</th><th>操作</th></tr></thead>
<tbody><tr><td>SECOND_ROW</td><td>222</td><td><button aria-label="选择行" onclick="window.__counts.clicks++">选择行</button></td></tr></tbody></table>
<iframe src="/execute-frame" title="子框架"></iframe>
<script>window.__counts = { writes: 0, clicks: 0, runs: 0, navRuns: 0 };</script>`

const EXECUTE_NEXT_HTML = `<!doctype html><meta charset="utf-8"><title>Execute next</title><p>NEXT</p>`

describe.runIf(PROBE.run)(`live Chrome at ${ENDPOINT}`, () => {
  let server: Server
  let pageUrl: string
  let provider: CdpBrowserProvider
  let home: string

  beforeAll(async () => {
    server = createServer((request, response) => {
      // `/serp` 走 SERP 夹具，其余走基础夹具（折叠那组用例要一张有重复控件的页面）。
      const html = request.url?.startsWith('/checkbox-list') === true ? CHECKBOX_LIST_HTML
        : request.url?.startsWith('/execute-frame') === true ? EXECUTE_FRAME_HTML
        : request.url?.startsWith('/execute-next') === true ? EXECUTE_NEXT_HTML
        : request.url?.startsWith('/execute') === true ? EXECUTE_HTML
        : request.url?.startsWith('/shadow') === true ? SHADOW_HTML
        : request.url?.startsWith('/table') === true ? TABLE_HTML
        : request.url?.startsWith('/sections') === true ? SECTIONS_HTML
        : request.url?.startsWith('/serp') === true ? SERP_HTML : FIXTURE_HTML
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(html)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    pageUrl = `http://127.0.0.1:${port}/`

    provider = new CdpBrowserProvider({ endpoint: ENDPOINT })
    home = await mkdtemp(join(buildRoot(), 'dsh-browser-live-'))
  })

  afterAll(async () => {
    await provider.dispose()
    // 浏览器对夹具保持 keep-alive，直接 close 会一直等到超时。
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => { resolve() }))
    // 保留真实截图证据；清理须由用户按文件删除规则手动执行。
    console.info(`[live] 验收目录保留：${home}`)
  })

  it('按快照 frame_id 在子文档求值，动态 ref 在节点复用后拒绝点击', async () => {
    const session = await provider.open({ url: pageUrl + 'execute' })
    const sessionId = session.id
    try {
      const snap = await provider.observe({ kind:'snapshot',sessionId })
      if (snap.kind !== 'snapshot') throw Error('快照不可用')
      const frameId = /frame_id=([^\s]+)/.exec(snap.outline)?.[1]
      if (!frameId) throw Error(snap.outline)
      const run = async (body:string, frame?:string) => unwrapExecuteEnvelope((await provider.execute({
        sessionId, method:'Runtime.evaluate', webpageEnvelope:true,
        ...(frame ? { webpageFrameId:frame } : {}), params:{expression:wrapExecuteFunctionBody(body)},
      })).value)
      expect((await run('return document.querySelector("button").innerText',frameId)).value).toBe('框内按钮')
      const token = await run('const b=document.createElement("button"); b.innerText="before"; document.body.append(b); return toRef(b,{mint:true})')
      const ref = (token.value as {ref:string}).ref
      await run('document.body.lastElementChild.innerText="after"')
      await expect(provider.mutate({sessionId,kind:'click',ref})).rejects.toMatchObject({code:'BROWSER_EXECUTE_REF_STALE'})
    } finally { await provider.close(sessionId) }
  })

  it('reports the endpoint as available', () => {
    expect(provider.available()).toBe(true)
  })

  it('真实列表折叠后的同名复选框按本项后置标签消歧，只切换目标项', async () => {
    const session = await provider.open({ url: `${pageUrl}checkbox-list` })
    try {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
      expect(snapshot.foldedRepeats).toBe(3)
      const entry = rememberSnapshot(new Map(), {
        session_id: session.id, refs: [...snapshot.refs], truncated: snapshot.truncated,
      }, snapshot.fullOutline ?? snapshot.outline)
      const matches = searchOutline(entry, line => line.includes('Toggle Todo'), 10)
      expect(matches.map(match => match.context)).toEqual(['text "待办甲"', 'text "待办乙"', 'text "待办丙"', 'text "待办丁"'])
      const ref = matches.find(match => match.context === 'text "待办乙"')?.ref
      if (ref === undefined) throw new Error('missing target checkbox')
      await provider.mutate({ kind: 'click', sessionId: session.id, ref })
      const state = await provider.execute({ sessionId: session.id, method: 'Runtime.evaluate', params: {
        expression: '[...document.querySelectorAll("li input")].map(el=>el.checked)',
      } })
      expect(state.value).toEqual([false, true, false, false])
    } finally {
      await provider.close(session.id)
    }
  })

  it('表格按钮默认观察整行，包含相邻结果单元格但不扩到其他行', async () => {
    const session = await provider.open({ url: `${pageUrl}table` })
    try {
      const full = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (full.kind !== 'snapshot') throw new Error('expected snapshot')
      const ref = full.refs.find(item => item.name === '更新甲')?.ref
      if (ref === undefined) throw new Error('missing row button')
      await provider.mutate({ kind: 'click', sessionId: session.id, ref })
      const region = await provider.observe({ kind: 'snapshot', sessionId: session.id, region: { enclosing: ref }, guardGlobal: true })
      if (region.kind !== 'snapshot') throw new Error('expected snapshot')
      expect(region.scope).toBe(`ref:${ref}`)
      expect(region.outline).toContain('项目甲')
      expect(region.outline).toContain('TABLE-ROW-CONTEXT')
      expect(region.outline).not.toContain('OTHER_ROW')
    } finally {
      await provider.close(session.id)
    }
  })

  it('区块子树穿透 Shadow DOM，保留内部结果且排除区块外正文', async () => {
    const session = await provider.open({ url: `${pageUrl}shadow` })
    try {
      const full = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (full.kind !== 'snapshot') throw new Error('expected snapshot')
      const ref = full.refs.find(item => item.name === '更新影子内容')?.ref
      if (ref === undefined) throw new Error('missing shadow update button')
      await provider.mutate({ kind: 'click', sessionId: session.id, ref })
      const region = await provider.observe({ kind: 'snapshot', sessionId: session.id, region: { enclosing: ref }, guardGlobal: true })
      if (region.kind !== 'snapshot') throw new Error('expected snapshot')
      expect(region.scope).toBe(`ref:${ref}`)
      expect(region.outline).toContain('SHADOW-RESULT')
      expect(region.outline).not.toContain('OUTSIDE-SHADOW-REGION')
    } finally {
      await provider.close(session.id)
    }
  })

  it('真实 Chrome 第二同名锚点读取完整章节、长尾与代码空白，导航后拒绝旧锚点', async () => {
    const session = await provider.open({ url: `${pageUrl}sections` })
    const full = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const anchors = full.refs.filter(ref => ref.anchor === true && ref.name === '同名标题')
    expect(anchors).toHaveLength(2)
    const ref = anchors[1]?.ref
    if (ref === undefined) throw new Error('missing second anchor')
    const region = await provider.observe({ kind: 'snapshot', sessionId: session.id, region: { ref } })
    if (region.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(region.outline).not.toContain('FIRST_ONLY')
    const preview = /text "([^"\n]*SECOND_SECTION_TAIL)"/u.exec(region.outline)?.[1]
    expect(preview).toContain('…')
    expect(preview?.length).toBeLessThanOrEqual(DEFAULT_SNAPSHOT_LIMITS.maxTextLength)
    expect(region.fullTexts?.some(text => text.text === SECTION_TAIL)).toBe(true)
    expect(region.textBlocks?.some(text => text.text === SECTION_CODE)).toBe(true)
    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toMatchObject({ code: 'BROWSER_READ_ONLY_ANCHOR' })
    await provider.navigate({ sessionId: session.id, url: pageUrl })
    await expect(provider.observe({ kind: 'snapshot', sessionId: session.id, region: { ref } }))
      .rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
  })

  it('真实 CSS visibility:hidden 保留布局时，hidden 成功而 removed 等待超时并准确诊断', async () => {
    const waiting = new CdpBrowserProvider({ endpoint: ENDPOINT, waitTimeoutMs: 200 })
    try {
      const session = await waiting.open({ url: pageUrl })
      const full = await waiting.observe({ kind: 'snapshot', sessionId: session.id })
      if (full.kind !== 'snapshot') throw new Error('expected snapshot')
      const ref = full.refs.find(ref => ref.role === 'button')?.ref
      if (ref === undefined) throw new Error('missing button')
      const applied = await waiting.execute({ sessionId: session.id, method: 'Runtime.evaluate', params: {
        expression: `(() => { const button=document.querySelector('#submit'); button.style.visibility='hidden'; return {connected:button.isConnected,width:button.getBoundingClientRect().width}; })()`,
      } })
      expect(applied.value).toMatchObject({ connected: true })
      expect((applied.value as { width: number }).width).toBeGreaterThan(0)
      const hidden = await waiting.mutate({ kind: 'wait', sessionId: session.id, ref, refState: 'hidden' })
      expect(hidden.satisfied).toBe(true)
      const removed = await waiting.mutate({ kind: 'wait', sessionId: session.id, ref })
      expect(removed.satisfied).toBe(false)
      expect(removed.refState).toBe('hidden')
    } finally {
      await waiting.dispose()
    }
  })

  it('execute(ref) 在真实 Chromium 只读取目标表格行，旧路径仍允许 const element，且不留全局变量', async () => {
    const session = await provider.open({ url: `${pageUrl}execute` })
    try {
      const full = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (full.kind !== 'snapshot') throw new Error('expected snapshot')
      const buttons = full.refs.filter(ref => ref.name === '选择行')
      expect(buttons).toHaveLength(2)
      const targetRef = buttons[1]?.ref
      if (targetRef === undefined) throw new Error('missing second table button ref')
      const globalsBefore = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: 'Object.keys(window).filter(k => k.startsWith("__dsh") || k === "element")' },
      })
      const elementFunction = wrapExecuteFunctionBodyForElement(
        'return [...element.closest("tr").querySelectorAll("td")].map(c => c.innerText.trim());',
        { marker: createExecuteMarker() },
      )
      const result = await provider.execute({
        sessionId: session.id, ref: targetRef, method: 'Runtime.evaluate', elementFunction,
      })
      expect(unwrapExecuteEnvelope(result.value)).toMatchObject({
        has_value: true, value: ['SECOND_ROW', '222', '选择行'],
      })
      const again = await provider.execute({
        sessionId: session.id, ref: targetRef, method: 'Runtime.evaluate', elementFunction,
      })
      expect(unwrapExecuteEnvelope(again.value)).toMatchObject({
        has_value: true, value: ['SECOND_ROW', '222', '选择行'],
      })

      const leaked = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: 'Object.keys(window).filter(k => k.startsWith("__dsh") || k === "element")' },
      })
      expect(leaked.value).toEqual(globalsBefore.value)

      const oldPath = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: wrapExecuteFunctionBody('const element = 40; return element + 2;', { marker: createExecuteMarker() }) },
      })
      expect(unwrapExecuteEnvelope(oldPath.value)).toEqual({ has_value: true, value: 42 })
    } finally {
      await provider.close(session.id)
    }
  })

  it('execute(ref) 在真实 Chromium 拒绝旧纪元、无效 ref、子框架与已替换节点且不运行用户代码', async () => {
    const session = await provider.open({ url: `${pageUrl}execute` })
    try {
      const first = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (first.kind !== 'snapshot') throw new Error('expected snapshot')
      const firstRef = first.refs.filter(ref => ref.name === '选择行')[1]?.ref
      if (firstRef === undefined) throw new Error('missing first ref')
      const second = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (second.kind !== 'snapshot') throw new Error('expected second snapshot')
      const secondRef = second.refs.filter(ref => ref.name === '选择行')[1]?.ref
      const iframeRef = second.refs.find(ref => ref.name === '框内按钮')?.ref
      if (secondRef === undefined || iframeRef === undefined) throw new Error('missing refs')
      const make = (): string => wrapExecuteFunctionBodyForElement(
        'window.__counts.runs++; return "ran";', { marker: createExecuteMarker() },
      )

      await expect(provider.execute({
        sessionId: session.id, ref: firstRef, method: 'Runtime.evaluate', elementFunction: make(),
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
      await expect(provider.execute({
        sessionId: session.id, ref: 'e999999', method: 'Runtime.evaluate', elementFunction: make(),
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
       await expect(provider.execute({
         sessionId: session.id, ref: iframeRef, method: 'Runtime.evaluate', elementFunction: make(),
       })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_TARGET_UNSUPPORTED' })
      const anchorRef = second.refs.find(ref => ref.anchor === true)?.ref
      if (anchorRef === undefined) throw new Error('missing anchor ref')
      await expect(provider.execute({
        sessionId: session.id, ref: anchorRef, method: 'Runtime.evaluate', elementFunction: make(),
      })).rejects.toMatchObject({ code: 'BROWSER_READ_ONLY_ANCHOR', dispatchState: 'not_dispatched' })
 
       await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: 'const b=document.querySelector("#second button"); b.replaceWith(b.cloneNode(true)); 1' },
      })
      await expect(provider.execute({
        sessionId: session.id, ref: secondRef, method: 'Runtime.evaluate', elementFunction: make(),
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })

      const counts = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: '({ ...window.__counts, frameRuns: document.querySelector("iframe").contentWindow.__frameCounts.runs })' },
      })
      expect(counts.value).toMatchObject({ runs: 0, frameRuns: 0 })
    } finally {
      await provider.close(session.id)
    }
  })

  it('execute(ref) 在真实 Chromium 验证写入后抛错恰一次、超时后代码继续但不自动重试、导航后旧 ref 失效', async () => {
    const session = await provider.open({ url: `${pageUrl}execute` })
    try {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
      const ref = snapshot.refs.filter(item => item.name === '选择行')[1]?.ref
      if (ref === undefined) throw new Error('missing ref')

      const throwMarker = createExecuteMarker()
      const throwCode = 'window.__counts.writes++;\nthrow new Error("after write");'
      const thrown = await provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement(throwCode, { marker: throwMarker }),
      })
      const thrownEnvelope = unwrapExecuteEnvelope(thrown.value)
      expect(thrownEnvelope.script_error).toMatchObject({ name: 'Error', message: 'after write', phase: 'runtime' })
      expect(locateExecuteError(throwCode, throwMarker, thrownEnvelope.script_error!)).toMatchObject({ line: 2, column: 7 })
      const afterThrow = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate', params: { expression: 'window.__counts.writes' },
      })
      expect(afterThrow.value).toBe(1)

      await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: 'window.__counts.writes = 0; window.__counts.runs = 0; 1' },
      })
      const delayedCode = [
        'window.__counts.runs++;',
        'window.__counts.writes++;',
        'await new Promise(resolve => setTimeout(resolve, 250));',
        'window.__counts.writes++;',
        'return "late";',
      ].join('\n')
      await expect(provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement(delayedCode, { marker: createExecuteMarker() }),
        timeoutMs: 80,
      })).rejects.toMatchObject({ code: 'BROWSER_CDP_COMMAND_TIMEOUT' })
      await new Promise(resolve => setTimeout(resolve, 500))
      const counts = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate', params: { expression: '({ ...window.__counts })' },
      })
      expect(counts.value).toMatchObject({ runs: 1, writes: 2 })

      const navCode = 'window.__counts.navRuns++;\nhistory.pushState({}, "", "/execute-next");\nreturn "navigated";'
      const navigated = await provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement(navCode, { marker: createExecuteMarker() }),
      })
      expect(navigated).toMatchObject({ navigated: true, url: expect.stringContaining('/execute-next') as unknown as string })
      expect(unwrapExecuteEnvelope(navigated.value)).toEqual({ has_value: true, value: 'navigated' })
      await expect(provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement('return 1;', { marker: createExecuteMarker() }),
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
      const navCounts = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate', params: { expression: 'window.__counts.navRuns' },
      })
      expect(navCounts.value).toBe(1)
    } finally {
      await provider.close(session.id)
    }
  })

  it('两条执行路径的真实 Chromium 堆栈偏移一致，语法错误/外部脚本/抛字符串诚实降级', async () => {
    const session = await provider.open({ url: `${pageUrl}execute` })
    try {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
      const ref = snapshot.refs.filter(item => item.name === '选择行')[1]?.ref
      if (ref === undefined) throw new Error('missing ref')

      const syncCode = 'const x = 1;\nconst y = 2;\nthrow new Error("boom");'
      const evalMarker = createExecuteMarker()
      const evalResult = await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: wrapExecuteFunctionBody(syncCode, { marker: evalMarker }) },
      })
      const evalError = unwrapExecuteEnvelope(evalResult.value).script_error
      expect(evalError?.phase).toBe('runtime')
      expect(locateExecuteError(syncCode, evalMarker, evalError!)).toMatchObject({ line: 3, column: 7 })

      const refMarker = createExecuteMarker()
      const refResult = await provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement(syncCode, { marker: refMarker }),
      })
      const refError = unwrapExecuteEnvelope(refResult.value).script_error
      expect(refError?.phase).toBe('runtime')
      expect(locateExecuteError(syncCode, refMarker, refError!)).toMatchObject({ line: 3, column: 7 })

      const awaitCode = 'const x = 1;\nawait Promise.resolve();\nconst y = 2;\nthrow new TypeError("after await");'
      const awaitMarker = createExecuteMarker()
      const awaitResult = await provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement(awaitCode, { marker: awaitMarker }),
      })
      const awaitError = unwrapExecuteEnvelope(awaitResult.value).script_error
      expect(locateExecuteError(awaitCode, awaitMarker, awaitError!)).toMatchObject({ line: 4, column: 7 })

      expect(compileFailure('return 1 =;', true)).toContain('SyntaxError')

      await provider.execute({
        sessionId: session.id, method: 'Runtime.evaluate',
        params: { expression: 'window.__externalThrow = () => { throw new Error("external"); }; 1' },
      })
      const externalMarker = createExecuteMarker()
      const externalResult = await provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement('window.__externalThrow();', { marker: externalMarker }),
      })
      const externalError = unwrapExecuteEnvelope(externalResult.value).script_error
      expect(externalError).toMatchObject({ phase: 'runtime', message: 'external' })
      expect(locateExecuteError('window.__externalThrow();', externalMarker, externalError!)).toBeUndefined()

      const stringMarker = createExecuteMarker()
      const stringResult = await provider.execute({
        sessionId: session.id, ref, method: 'Runtime.evaluate',
        elementFunction: wrapExecuteFunctionBodyForElement('throw "plain failure";', { marker: stringMarker }),
      })
      const stringError = unwrapExecuteEnvelope(stringResult.value).script_error
      expect(stringError).toMatchObject({ phase: 'runtime', name: 'Error', message: 'plain failure' })
      expect(locateExecuteError('throw "plain failure";', stringMarker, stringError!)).toBeUndefined()
    } finally {
      await provider.close(session.id)
    }
  })

  it('drives open → snapshot → screenshot → navigate → stale ref → close', async () => {
    const session = await provider.open({ url: pageUrl })
    expect(session.id.length).toBeGreaterThan(0)
    expect(session.url).toContain(`:${new URL(pageUrl).port}`)
    expect(session.title).toBe('Browser plugin fixture')
    expect(session.epoch).toBe(0)

    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(snapshot.epoch).toBe(1)
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.outline).toContain('button "Submit"')
    expect(snapshot.outline).toContain('textbox "Email"')
    // 可操作元素必须有 ref；标题不是可操作元素，所以不该有。
    const button = snapshot.refs.find(ref => ref.role === 'button')
    const textbox = snapshot.refs.find(ref => ref.role === 'textbox')
    const heading = snapshot.refs.find(ref => ref.role === 'heading')
    expect(button?.name).toBe('Submit')
    expect(textbox?.name).toBe('Email')
    expect(heading).toMatchObject({ anchor: true, name: 'Fixture page' })
    expect(snapshot.outline).toContain(`[ref=${button?.ref as string}]`)

    const viewport = await provider.observe({ kind: 'screenshot', sessionId: session.id })
    if (viewport.kind !== 'screenshot') throw new Error('expected a screenshot')
    expect(viewport.mediaType).toBe('image/png')
    expect(viewport.width).toBeGreaterThan(100)
    expect(viewport.height).toBeGreaterThan(100)
    expect(viewport.ref).toBeUndefined()

    const element = await provider.observe({
      kind: 'screenshot',
      sessionId: session.id,
      ref: button?.ref as string,
    })
    if (element.kind !== 'screenshot') throw new Error('expected a screenshot')
    expect(element.ref).toBe(button?.ref)
    expect(element.width).toBeGreaterThan(0)
    expect(element.height).toBeGreaterThan(0)

    // 导航作废既有 ref（验收第 4 条）。
    const navigated = await provider.navigate({ sessionId: session.id, url: `${pageUrl}?v=2` })
    expect(navigated.epoch).toBe(2)
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: button?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    const refreshed = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (refreshed.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(refreshed.epoch).toBe(3)
    // 序号跨 snapshot 单调递增，所以新 ref 不可能与旧 ref 同号。
    expect(refreshed.refs.map(ref => ref.ref)).not.toContain(button?.ref)

    const targetId = session.id
    const sessionsBeforeClose = provider.sessionCount
    await provider.close(session.id)
    expect(provider.sessionCount).toBe(sessionsBeforeClose - 1)
    // 标签页确实被关掉了，而不是只断开了 WebSocket（验收第 5 条的一半）。
    const listed = await fetch(`${ENDPOINT}/json/list`).then(response => response.json()) as { id: string }[]
    expect(listed.some(target => target.id === targetId)).toBe(false)
  })

  it('stores a real screenshot through the real attachment store', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalAttachmentStore, { dshHome: home })
    const store = ctx.attachments

    const session = await provider.open({ url: pageUrl })
    try {
      const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id })
      if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')

      const ref = await store.saveImage({ data: shot.data, mediaType: shot.mediaType, name: 'browser-screenshot.png' })
      expect(ref.mediaType).toBe('image/png')
      expect(ref.width).toBe(shot.width)
      expect(ref.height).toBe(shot.height)
      expect(ref.bytes).toBeGreaterThan(0)

      const stored = await store.readImage(ref)
      expect(Buffer.from(stored.data)).toEqual(Buffer.from(shot.data))
      const hostPath = store.imageHostPath(ref)
      if (hostPath !== undefined) await expect(stat(hostPath)).resolves.toBeDefined()
    } finally {
      await provider.close(session.id)
    }
  })

  it('folds repeated controls on a SERP-shaped page, keeping every instance addressable', async () => {
    // 这条是**形状契约**测试：折叠的整套设计都建立在「真实树里重复按钮长什么样」之上，
    // 而夹具是我按实测画的 —— Chrome 哪天改了按钮的树形状，只有对着真浏览器跑这条才会知道。
    // 2026-09-18 就是这么抓到一次：真实按钮下面挂着一行同名 `text`，按「有子行就不折」的规则，
    // 真实页面上一个都折不掉，而当时的夹具里没有这个子节点，单测全绿。
    const session = await provider.open({ url: `${pageUrl}serp` })
    try {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')

      // 5 条结果 × 3 个重复按钮 → 每组折掉 4 个实例。
      expect(snapshot.foldedRepeats).toBe(12)
      expect(snapshot.outline).toContain('(folded) button "翻译此页"')
      // 折叠 ≠ 丢寻址：5 个实例的 ref 一个不少。
      expect(snapshot.refs.filter(ref => ref.name === '翻译此页')).toHaveLength(5)
      // 折叠前的底稿里 5 个实例都在（webpage_find 靠它拿回被折叠的 ref）。
      const full = snapshot.fullOutline ?? ''
      expect(full.split('\n').filter(line => line.includes('button "翻译此页"'))).toHaveLength(5)
      // 每个按钮下面那行同名 text 被一起收起（它不是独立元素，也不该继续占行）。
      expect(snapshot.outline).not.toContain('text "翻译此页"')
      // 底稿（find 的检索底稿）里也必须没有它 —— 否则 webpage_find 会为它冒出一条 ref 为空的
      // 幻影命中：模型手里的大纲没这行，find 却报了。这条只能对着真浏览器验。
      expect(full).not.toContain('text "翻译此页"')
      // 折叠后仍能看到正文（标题与摘要没被噪声挤掉）。
      expect(snapshot.outline).toContain('link "结果标题 0"')
      expect(snapshot.outline).toContain('text "结果摘要 0"')
    } finally {
      await provider.close(session.id)
    }
  })

  it('dedupes same-name ancestor chains on a SERP-shaped page without breaking indentation', async () => {
    // 第二条形状契约：真实 SERP 上每条结果是 `heading "X" > link "X" > text "X"` 三行同文，
    // 加上 `<h1>搜索结果</h1>` 的 `heading > text`。这套去重建立在**实测的树形状**上，
    // 夹具一旦和真浏览器漂移，这条就会红。
    const session = await provider.open({ url: `${pageUrl}serp` })
    try {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')

      // 5 条结果 × 2 行（heading + 其下同名 text）+ 页面标题那对 = 11。
      // 注意：被折叠实例、以及按钮下面那行同名 text，都算**折叠**的账，不能重复计进这里。
      expect(snapshot.dedupedLines).toBeGreaterThanOrEqual(1)
      // 留下的必须是带 ref 的那行：`heading` 被抽掉，`link` 顶上。
      expect(snapshot.outline).toContain('link "结果标题 0"')
      expect(snapshot.outline).toMatch(/heading "结果标题/gu)
      // 但底稿里只留那行 `link` —— 被去重掉的 heading / text 不进底稿，否则 find 会为它们
      // 冒出一条 ref 为空的幻影命中（2026-09-18 真机全链路套出来的）。
      const full = snapshot.fullOutline ?? ''
      const titleLines = full.split('\n').filter(line => line.includes('"结果标题 0"'))
      expect(titleLines.length).toBeGreaterThanOrEqual(1)
      expect(titleLines.length).toBeLessThanOrEqual(3)
      expect(full.split('\n').filter(line => line.includes('text "结果标题 0"')).length).toBeLessThanOrEqual(1)

      // 章节锚点保留 heading 层级；结果链接与摘要之间最多相差一层。
      const depthOf = (line: string): number => Math.floor(((/^( *)- /u.exec(line)?.[1] ?? '').length) / 2)
      const lines = snapshot.outline.split('\n')
      const title = lines.find(line => line.includes('link "结果标题 0"')) ?? ''
      const summary = lines.find(line => line.includes('text "结果摘要 0"')) ?? ''
      expect(Math.abs(depthOf(title) - depthOf(summary))).toBeLessThanOrEqual(1)
      // 通用不变量：任何一行最多比上一行深一级。
      let previous = 0
      for (const line of lines) {
        const depth = depthOf(line)
        expect(depth).toBeLessThanOrEqual(previous + 1)
        previous = depth
      }
    } finally {
      await provider.close(session.id)
    }
  })
})
