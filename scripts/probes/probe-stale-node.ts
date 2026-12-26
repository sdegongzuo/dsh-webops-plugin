import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CdpBrowserProvider } from '../../src/browser-cdp/provider.ts'
import { validateEndpoint } from '../../src/browser-cdp/url-policy.ts'

const rawEndpoint = process.env['DSH_CDP_ENDPOINT']
if (rawEndpoint === undefined || rawEndpoint.length === 0) {
  console.error('缺 DSH_CDP_ENDPOINT：指向一台能开标签页的真 Chrome（见文件头跑法）')
  process.exit(1)
}
const ENDPOINT = validateEndpoint(rawEndpoint)

const EXPECT = (process.argv.find(arg => arg.startsWith('--expect='))?.slice('--expect='.length)) ?? 'current'
if (EXPECT !== 'current' && EXPECT !== 'fixed') {
  console.error(`--expect 只认 current / fixed，收到：${EXPECT}`)
  process.exit(1)
}

const FIXTURE_HTML = `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8"><title>stale-node fixture</title></head>
  <body>
    <h1>节点消失夹具</h1>
    <input id="field" type="text" value="">
    <script>
      window.__seq = 0;
      // 造一个新按钮当靶子。每轮的靶子都是新的 id —— 免得「旧 ref 指向的还是同一个节点」。
      window.__make = () => {
        const b = document.createElement('button');
        b.type = 'button';
        b.id = 'target-' + (++window.__seq);
        b.textContent = '目标按钮';
        document.body.appendChild(b);
        window.__target = b;
        return b.id;
      };
      // 软摘除：摘掉但**保住 JS 引用** —— 节点不销毁，probe-gate-live 走的就是这条。
      window.__detachSoft = () => { window.__target.remove(); };
      window.__make();
    </script>
  </body>
</html>
`

const results: { name: string; ok: boolean; detail: string }[] = []

function check(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} —— ${detail}`)
}

class SideChannel {
  private readonly socket: WebSocket

  private constructor(socket: WebSocket) {
    this.socket = socket
  }

  static async attach(targetUrl: string): Promise<SideChannel> {
    const list = (await fetch(`${ENDPOINT}/json/list`).then(r => r.json())) as {
      type: string
      url: string
      webSocketDebuggerUrl?: string
    }[]
    const target = list.find(entry => entry.type === 'page' && entry.url === targetUrl)
    if (target?.webSocketDebuggerUrl === undefined) {
      throw new Error(`找不到 target：${targetUrl}（当前列表：${list.map(e => e.url).join(', ')}）`)
    }
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true })
      socket.addEventListener('error', () => reject(new Error('旁路 WebSocket 连不上')), { once: true })
    })
    return new SideChannel(socket)
  }

  evaluate(expression: string): Promise<unknown> {
    return this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      .then(result => (result as { result?: { value?: unknown } }).result?.value)
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = Math.floor(Math.random() * 1e9)
    return await new Promise<unknown>((resolve, reject) => {
      const onMessage = (event: MessageEvent): void => {
        const msg = JSON.parse(String(event.data)) as {
          id?: number
          result?: unknown
          error?: { code?: number; message?: string }
        }
        if (msg.id !== id) return
        this.socket.removeEventListener('message', onMessage)
        if (msg.error !== undefined) {
          const error = new Error(msg.error.message ?? 'CDP 错误') as Error & { cdpCode?: number }
          error.cdpCode = msg.error.code
          reject(error)
        } else resolve(msg.result)
      }
      this.socket.addEventListener('message', onMessage)
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  close(): void {
    this.socket.close()
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

function shape(error: unknown): { code: string; message: string; cdpCode?: number } {
  const e = error as { code?: unknown; message?: unknown; cdpCode?: unknown } | undefined
  return {
    code: typeof e?.code === 'string' ? e.code : '',
    message: typeof e?.message === 'string' ? e.message : String(error ?? ''),
    ...typeof e?.cdpCode === 'number' ? { cdpCode: e.cdpCode } : {},
  }
}

function isRawNodeGoneError(shape_: { code: string; message: string }): boolean {
  return shape_.code === 'BROWSER_PROTOCOL_ERROR'
    && /No node with given id found|does not belong to the document/.test(shape_.message)
}

function isStaleRefNodeGone(shape_: { code: string; message: string }): boolean {
  return shape_.code === 'BROWSER_STALE_REF'
    && /(is gone from the document|no longer attached to the document)/.test(shape_.message)
    && /run webpage_snapshot again/.test(shape_.message)
}

async function main(): Promise<void> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(FIXTURE_HTML)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${String(port)}/`

  const provider = new CdpBrowserProvider({ endpoint: ENDPOINT })
  let side: SideChannel | undefined

  try {
    const session = await provider.open({ url: baseUrl })
    const pageUrl = session.url ?? baseUrl
    side = await SideChannel.attach(pageUrl)

    const bogus = await side.send('DOM.resolveNode', { backendNodeId: 999_999_999 })
      .then(result => ({ threw: false, result }))
      .catch((error: unknown) => ({ threw: true, error }))
    const bogusShape = shape(bogus.threw ? bogus.error : undefined)
    check('形态：DOM.resolveNode 对不存在的 node **抛协议错误**（而不是返回空 object）',
      bogus.threw,
      bogus.threw
        ? `抛出：${bogusShape.message}${bogusShape.cdpCode === undefined ? '' : ` (cdpCode ${String(bogusShape.cdpCode)})`}`
        : `**没抛**，返回了 ${JSON.stringify(bogus.result)} —— 那根因假设不成立，缺口另有解释`)

    const targetRef = async (): Promise<string> => {
      const shot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (shot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const found = shot.refs.find(entry => entry.role === 'button' && entry.name === '目标按钮')?.ref
      if (found === undefined) {
        throw new Error(`快照里没有目标按钮的 ref（拿到 ${shot.refs.map(e => `${e.role}/${e.name}`).join(', ')}）`)
      }
      return found
    }

    const ref = await targetRef()
    await provider.mutate({ kind: 'fill', sessionId: session.id, ref, value: '基线' })
    check('基线：未被拦的 fill 真的落到页面上', true, `ref=${ref} 填写成功`)

    await side.evaluate('window.__make()')
    const refSoft = await targetRef()
    await side.evaluate('window.__detachSoft()')
    const softError = await provider.mutate({ kind: 'fill', sessionId: session.id, ref: refSoft, value: 'x' })
      .then(() => undefined)
      .catch((error: unknown) => error)
    const softShape = shape(softError)
    check('对照：软摘除（保引用）走细门，报 `was removed from the document`',
      softShape.code === 'BROWSER_STALE_REF' && /was removed from the document/.test(softShape.message),
      `${softShape.code} / ${softShape.message}`)

    await side.evaluate('window.__make()')
    const refHard = await targetRef()
    const markerBefore = await side.evaluate('window.__seq')
    await side.send('Page.enable').catch(() => undefined)
    await side.send('Page.reload').catch(() => undefined)
    for (let i = 0; i < 60; i += 1) {
      const seq = await side.evaluate('window.__seq').catch(() => undefined)
      if (seq === 1 && markerBefore !== 1) break
      await delay(100)
    }
    const reloaded = await side.evaluate('window.__seq')
    console.log(`OBS  同 URL 刷新：刷新前 __seq=${String(markerBefore)}，刷新后 __seq=${String(reloaded)}`
      + '（=1 说明是新文档跑了一遍夹具脚本）')
    const hardError = await provider.mutate({ kind: 'fill', sessionId: session.id, ref: refHard, value: 'x' })
      .then(() => undefined)
      .catch((error: unknown) => error)
    const hardShape = shape(hardError)
    console.log(`OBS  同 URL 刷新后复用旧 ref（${refHard}）：${hardShape.code || '（没报错）'} / ${hardShape.message}`)
    if (EXPECT === 'current') {
      check('现状：同 URL 刷新后复用旧 ref 会露出**裸协议错误**（缺口成立）',
        isRawNodeGoneError(hardShape),
        `${hardShape.code} / ${hardShape.message}`)
    } else {
      check('修后：同 URL 刷新后复用旧 ref 报 `BROWSER_STALE_REF`(node_gone)（缺口已修）',
        isStaleRefNodeGone(hardShape) || (hardShape.code === 'BROWSER_STALE_REF' && /stale document/.test(hardShape.message)),
        `${hardShape.code} / ${hardShape.message}`)
    }
  } catch (error: unknown) {
    const crashed = shape(error)
    check('探针全程无异常', false, `${crashed.code} / ${crashed.message}`)
  }
  side?.close()
  {
    let disposeError: unknown
    try {
      await provider.dispose()
    } catch (error: unknown) {
      disposeError = error
    }
    const leftover = await fetch(`${ENDPOINT}/json/list`)
      .then(response => response.json())
      .then((body: unknown) => (body as { url?: string }[]).filter(entry => entry.url?.startsWith(baseUrl) === true))
      .catch(() => undefined)
    check('dispose 干净：不抛错且标签页已回收',
      disposeError === undefined && leftover !== undefined && leftover.length === 0,
      disposeError === undefined
        ? `无错 / 该夹具的 target 剩 ${String(leftover?.length ?? -1)} 个（应为 0）`
        : `${shape(disposeError).code} / ${shape(disposeError).message}`)
  }
  await server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => { resolve() }))

  const failed = results.filter(entry => !entry.ok)
  console.log(`\n（判据档位 --expect=${EXPECT}）合计 ${String(results.length)} 项，失败 ${String(failed.length)} 项`)
  process.exit(failed.length === 0 ? 0 : 1)
}

await main().catch((error: unknown) => {
  console.error('探针本身跑崩了：', error)
  process.exit(1)
})
