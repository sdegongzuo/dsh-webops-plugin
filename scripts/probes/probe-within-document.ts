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

const FIXTURE_HTML = `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8"><title>within-document fixture</title></head>
  <body>
    <h1>软导航夹具</h1>
    <p id="mark">就绪</p>
    <script>
      window.__push = () => { document.getElementById('mark').textContent = 'pushed'; history.pushState({n:1}, '', '/pushed'); };
      window.__replace = () => { document.getElementById('mark').textContent = 'replaced'; history.replaceState({n:2}, '', '/replaced'); };
      window.__hash = () => { location.hash = '#section-1'; };
      window.__hard = () => { location.href = '/hard-navigation'; };
    </script>
  </body>
</html>
`

interface Wire {
  readonly method: string
  readonly params?: { frame?: { url?: string }; url?: string }
}

class SideChannel {
  private readonly socket: WebSocket
  private readonly events: Wire[] = []

  private constructor(socket: WebSocket) {
    this.socket = socket
    socket.addEventListener('message', (event: MessageEvent) => {
      const msg = JSON.parse(String(event.data)) as Wire & { id?: number }
      if (typeof msg.id === 'number') return
      if (typeof msg.method === 'string') this.events.push(msg)
    })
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

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = Math.floor(Math.random() * 1e9)
    return await new Promise<unknown>((resolve, reject) => {
      const onMessage = (event: MessageEvent): void => {
        const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } }
        if (msg.id !== id) return
        this.socket.removeEventListener('message', onMessage)
        if (msg.error !== undefined) reject(new Error(msg.error.message ?? 'CDP 错误'))
        else resolve(msg.result)
      }
      this.socket.addEventListener('message', onMessage)
      this.socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        this.socket.removeEventListener('message', onMessage)
        reject(new Error(`${method} 超时`))
      }, 5000)
    })
  }

  drain(): Wire[] {
    const taken = [...this.events]
    this.events.length = 0
    return taken
  }

  close(): void {
    this.socket.close()
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

const FLAGS = ['Page.frameNavigated', 'Page.navigatedWithinDocument', 'Page.loadEventFired'] as const

interface Row {
  readonly action: string
  readonly fired: Record<string, boolean>
  readonly urls: string[]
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
  const rows: Row[] = []
  let side: SideChannel | undefined

  try {
    const session = await provider.open({ url: baseUrl })
    const pageUrl = session.url ?? baseUrl
    side = await SideChannel.attach(pageUrl)
    await side.send('Page.enable')
    await side.send('Runtime.enable')
    await delay(300)
    side.drain()

    const drive = async (action: string, expression: string, settleMs = 900): Promise<void> => {
      await side!.send('Runtime.evaluate', { expression, returnByValue: true })
      await delay(settleMs)
      const events = side!.drain()
      const fired: Record<string, boolean> = {}
      for (const flag of FLAGS) fired[flag] = events.some(event => event.method === flag)
      const urls = events
        .filter(event => event.method === 'Page.frameNavigated' || event.method === 'Page.navigatedWithinDocument')
        .map(event => `${event.method.replace('Page.', '')}:${event.params?.frame?.url ?? event.params?.url ?? '?'}`)
      rows.push({ action, fired, urls })
      console.log(`  ${action.padEnd(26)} 事件${events.length} 条  ` +
        FLAGS.map(flag => `${flag.replace('Page.', '')}=${fired[flag] ? '✅' : '❌'}`).join('  ')
        + (urls.length > 0 ? `\n${' '.repeat(30)}${urls.join('\n' + ' '.repeat(30))}` : ''))
    }

    console.log(`\n=== Page.navigatedWithinDocument 覆盖面（真机 ${ENDPOINT}）===`)
    await drive('history.pushState', 'window.__push()')
    await drive('history.replaceState', 'window.__replace()')
    await drive('location.hash = ...', 'window.__hash()')
    await drive('真导航（location.href）', 'window.__hard()', 1500)
  } catch (error: unknown) {
    console.log(`\nFAIL 探针本身出错：${error instanceof Error ? error.message : String(error)}`)
  }
  side?.close()
  await provider.dispose().catch(() => undefined)
  await server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => { resolve() }))

  console.log('\n=== 读数与判据 ===')
  const byAction = new Map(rows.map(row => [row.action, row]))
  const checks: { name: string; ok: boolean; detail: string }[] = []
  const hard = rows.find(row => row.action.startsWith('真导航'))
  checks.push({
    name: '反向验证：真导航必须发 frameNavigated（否则探针没在听事件）',
    ok: hard?.fired['Page.frameNavigated'] === true,
    detail: hard === undefined ? '这一行没跑' : `frameNavigated=${String(hard.fired['Page.frameNavigated'])}`,
  })
  for (const action of ['history.pushState', 'history.replaceState', 'location.hash = ...']) {
    const row = byAction.get(action)
    checks.push({
      name: `${action} 是否发 navigatedWithinDocument`,
      ok: row?.fired['Page.navigatedWithinDocument'] === true,
      detail: row === undefined ? '这一行没跑' : `withinDocument=${String(row.fired['Page.navigatedWithinDocument'])}`,
    })
  }
  for (const check_ of checks) console.log(`${check_.ok ? 'PASS' : 'FAIL'} ${check_.name} —— ${check_.detail}`)

  const missing = checks.filter(check_ => !check_.ok)
  if (missing.length > 0) {
    console.log('\n⚠️ 有动作**没有**产生 navigatedWithinDocument。这不是「探针坏了」——'
      + '反向验证那一行绿着就说明监听是好的。它意味着 §6.2 ① 的 `withinDocument` 桶'
      + '**盖不住**这些手段，回执文案不许对模型宣称「页面没变过」；'
      + '要么把它们计入别的桶，要么在文案里留出不确定度。**别照 CDP 文档的承诺写。**')
  } else {
    console.log('\n✅ 三种软导航手段都发 navigatedWithinDocument —— §6.2 ① 的 `withinDocument` 桶可用，'
      + '文案可以按「同文档软导航」写。')
  }
  process.exit(0)
}

await main().catch((error: unknown) => {
  console.error('探针本身跑崩了：', error)
  process.exit(1)
})
