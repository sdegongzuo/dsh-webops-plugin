import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CdpBrowserProvider } from '../../src/browser-cdp/provider.ts'
import { validateEndpoint } from '../../src/browser-cdp/url-policy.ts'
import type {
  BrowserPageChanged,
  BrowserSnapshot,
} from '../../src/browser/types.ts'

const rawEndpoint = process.env['DSH_CDP_ENDPOINT']
if (rawEndpoint === undefined || rawEndpoint.length === 0) {
  console.error('缺 DSH_CDP_ENDPOINT：指向一台能开标签页的真 Chrome（见文件头跑法）')
  process.exit(1)
}
const ENDPOINT = validateEndpoint(rawEndpoint)

const FIXTURE_HTML = `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8"><title>p2 dirty fixture</title></head>
  <body>
    <h1>P2 脏累加器夹具</h1>
    <button id="agent-drift">agent-drift</button>
    <button id="agent-nav">agent-nav</button>
    <button id="noop">noop</button>
    <p id="mark">就绪</p>
    <script>
      // 自己点击 → 页面脚本只换 query（D-19 的那一类：托底不该作废纪元）。
      // ⚠️ 用 location.pathname 拼，**不能**写死 '/'：探针中途会把页面停在别的 path 上
      // （A 走 /human-page），写死就成了「换文档」那一档，测的就不是 D-19 了
      // —— 第一版正是这么写的，真机直接撞出 BROWSER_STALE_REF(stale_document)。
      document.getElementById('agent-drift').addEventListener('click', () => {
        document.getElementById('mark').textContent = 'drifted';
        history.replaceState({ n: 1 }, '', location.pathname + '?sxsrf=AGENT');
      });
      // 自己点击 → 真导航（换文档）。
      document.getElementById('agent-nav').addEventListener('click', () => {
        location.href = '/from-click';
      });
      // 不产生任何变化的按钮：用来在「地址已经在外面变过」的状态下走一次 ref 动作。
      document.getElementById('noop').addEventListener('click', () => {
        document.getElementById('mark').textContent = 'noop';
      });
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
      socket.addEventListener('open', () => { resolve() }, { once: true })
      socket.addEventListener('error', () => { reject(new Error('旁路 WebSocket 连不上')) }, { once: true })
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

interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

function showChanged(changed: BrowserPageChanged | undefined): string {
  return changed === undefined ? '缺席' : JSON.stringify(changed)
}

function showEvents(events: readonly Wire[]): string {
  const navs = events
    .filter(event => event.method === 'Page.frameNavigated' || event.method === 'Page.navigatedWithinDocument')
    .map(event => `${event.method.replace('Page.', '')}:${event.params?.frame?.url ?? event.params?.url ?? '?'}`)
  return navs.length === 0 ? '（无导航事件）' : navs.join(' | ')
}

async function main(): Promise<void> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(FIXTURE_HTML)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${String(port)}/`

  const provider = new CdpBrowserProvider({ endpoint: ENDPOINT })
  const checks: Check[] = []
  let side: SideChannel | undefined

  const check = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail })
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}\n        ${detail}`)
  }

  try {
    const session = await provider.open({ url: baseUrl })
    const sessionId = session.id
    side = await SideChannel.attach(session.url ?? baseUrl)
    await side.send('Page.enable')
    await delay(300)
    side.drain()

    const snapshot = async (): Promise<BrowserSnapshot> => {
      const observed = await provider.observe({ kind: 'snapshot', sessionId })
      if (observed.kind !== 'snapshot') throw new Error('期望一份快照')
      return observed
    }

    const refNamed = (shot: BrowserSnapshot, name: string): string => {
      const found = shot.refs.find(entry => entry.name === name)
      if (found === undefined) {
        throw new Error(`夹具里没有名为 "${name}" 的元素；当前 ref 表：`
          + shot.refs.map(entry => `${entry.role}:"${entry.name}"`).join(', '))
      }
      return found.ref
    }

    const outside = async (expression: string, settleMs = 800): Promise<Wire[]> => {
      side?.drain()
      await side?.send('Runtime.evaluate', { expression, returnByValue: true })
      await delay(settleMs)
      return side?.drain() ?? []
    }

    console.log(`\n=== P2 脏累加器真机走查（${ENDPOINT}）===`)

    const first = await snapshot()
    console.log(`  锚点：epoch=${String(first.epoch)} url=${first.url}`)

    const aEvents = await outside('location.href = "/human-page"', 1200)
    const a = await snapshot()
    console.log(`  A 事件线：${showEvents(aEvents)}\n  A 回执：pageChanged=${showChanged(a.pageChanged)}`)
    check(
      'A 外部硬导航：回执报出 navigated ≥ 1，且 route.to 命中新地址',
      (a.pageChanged?.navigated ?? 0) >= 1 && (a.pageChanged?.route?.to ?? '').endsWith('/human-page'),
      `pageChanged=${showChanged(a.pageChanged)}`,
    )

    const b = await snapshot()
    check(
      'B 全量快照后锚点前移：紧接着再拍一次必须干净（同一笔账不许报两遍）',
      b.pageChanged === undefined,
      `pageChanged=${showChanged(b.pageChanged)}`,
    )

    const cEvents = await outside('location.hash = "#human"')
    const c = await snapshot()
    console.log(`  C 事件线：${showEvents(cEvents)}\n  C 回执：pageChanged=${showChanged(c.pageChanged)}`)
    check(
      'C 外部 hash 变更：进 withinDocument 桶，且不被当成换文档（navigated 仍为 0）',
      (c.pageChanged?.withinDocument ?? 0) >= 1 && (c.pageChanged?.navigated ?? 0) === 0,
      `pageChanged=${showChanged(c.pageChanged)}`,
    )

    const dEvents = await outside('history.replaceState({}, "", location.pathname + "?sxsrf=HUMAN")')
    const dRef = refNamed(c, 'noop')
    const d = await provider.mutate({ kind: 'click', sessionId, ref: dRef })
    console.log(`  D 事件线：${showEvents(dEvents)}\n  D 回执：navigated=${String(d.navigated)} pageChanged=${showChanged(d.pageChanged)}`)
    const dSawEvent = dEvents.some(event => event.method === 'Page.navigatedWithinDocument')
    check(
      'D 同一个变化只进一个桶：事件线报过的地址，轮询线（写前门）不再记一笔',
      dSawEvent && (d.pageChanged?.withinDocument ?? 0) >= 1 && d.pageChanged?.addressDrift === undefined,
      `事件线到过 withinDocument=${String(dSawEvent)}；pageChanged=${showChanged(d.pageChanged)}`
      + '（addressDrift 若出现，说明两条线各记了一笔）',
    )

    const d2Anchor = await snapshot()
    const d2Ref = refNamed(d2Anchor, 'noop')
    const d2Events = await outside('history.replaceState({}, "", location.pathname + "-elsewhere")')
    const d2 = await provider.mutate({ kind: 'click', sessionId, ref: d2Ref }).then(
      () => ({ threw: false, code: undefined as string | undefined, reason: undefined as string | undefined, message: '没有抛错 —— 门放行了' }),
      (error: unknown) => ({
        threw: true,
        code: (error as { code?: string }).code,
        reason: (error as { reason?: string }).reason,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    console.log(`  D2 事件线：${showEvents(d2Events)}\n  D2 结果：${d2.threw ? `${String(d2.code)}/${String(d2.reason)}` : d2.message}`)
    check(
      'D2 反向验证：同文档只换了 path 时门照旧作废并拒发（D-19 放宽不覆盖换文档）',
      d2.threw && d2.code === 'BROWSER_STALE_REF' && d2.reason === 'stale_document',
      `${String(d2.code)}/${String(d2.reason)} —— ${d2.message.slice(0, 140)}`,
    )

    const anchorE = await snapshot()
    const eRef = refNamed(anchorE, 'agent-drift')
    side.drain()
    const e = await provider.mutate({ kind: 'click', sessionId, ref: eRef })
    await delay(600)
    const eEvents = side.drain()
    const eSawEvent = eEvents.some(event => event.method === 'Page.navigatedWithinDocument')
    console.log(`  E 事件线：${showEvents(eEvents)}\n  E 回执：navigated=${String(e.navigated)} url=${e.url} pageChanged=${showChanged(e.pageChanged)}`)
    check(
      'E 自己点击引发的「仅 query 变」不许报成「本会话之外」：navigated=false 且 pageChanged 缺席',
      e.navigated === false && e.pageChanged === undefined,
      `navigated=${String(e.navigated)} pageChanged=${showChanged(e.pageChanged)}`,
    )
    check(
      'E′ 条件式：真 Chrome 若**没发**事件，则 addressDrift 必须补上（兜底桶是唯一的观测者）',
      eSawEvent ? e.pageChanged === undefined : (e.pageChanged?.addressDrift ?? 0) >= 1,
      `事件线到过 withinDocument=${String(eSawEvent)}（${showEvents(eEvents)}）`
      + `；pageChanged=${showChanged(e.pageChanged)}`,
    )
    check(
      'E″ D-19：仅 query 变不作废 ref 纪元（旧 ref 仍可用，模型不必白重拍）',
      e.url.includes('sxsrf=AGENT') && e.epoch === anchorE.epoch,
      `url=${e.url} epoch=${String(e.epoch)}（点击前 epoch=${String(anchorE.epoch)}）`,
    )

    const anchorF = await snapshot()
    const fRef = refNamed(anchorF, 'agent-nav')
    side.drain()
    const f = await provider.mutate({ kind: 'click', sessionId, ref: fRef })
    await delay(600)
    const fEvents = side.drain()
    console.log(`  F 事件线：${showEvents(fEvents)}\n  F 回执：navigated=${String(f.navigated)} url=${f.url} pageChanged=${showChanged(f.pageChanged)}`)
    check(
      'F 反向验证：自己点击引发真导航时形态必须与 E 不同（navigated=true，pageChanged 仍缺席）',
      f.navigated === true && f.pageChanged === undefined,
      `navigated=${String(f.navigated)} pageChanged=${showChanged(f.pageChanged)}`,
    )

    const receipts: { label: string; changed: BrowserPageChanged | undefined }[] = [
      { label: 'A 快照', changed: a.pageChanged },
      { label: 'C 快照', changed: c.pageChanged },
      { label: 'D 点击', changed: d.pageChanged },
      { label: 'E 点击', changed: e.pageChanged },
      { label: 'F 点击', changed: f.pageChanged },
    ]
    const withTakeover = receipts.filter(entry => entry.changed?.takeoverWindow !== undefined)
    check(
      'G 直连 cdp provider 没有接管通道：takeoverWindow 全程缺席（「观察不到」不许印成 0 次）',
      withTakeover.length === 0,
      withTakeover.length === 0
        ? `五条回执都没有该字段：${receipts.map(entry => entry.label).join(' / ')}`
        : `这些回执带了它：${withTakeover.map(entry => entry.label).join(' / ')}`,
    )
  } catch (error: unknown) {
    console.log(`\nFAIL 探针本身出错：${error instanceof Error ? error.message : String(error)}`)
  }

  side?.close()
  await provider.dispose().catch(() => undefined)
  await server.closeAllConnections()
  await new Promise<void>(resolve => { server.close(() => { resolve() }) })

  console.log('\n=== 总账 ===')
  for (const entry of checks) console.log(`${entry.ok ? 'PASS' : 'FAIL'} ${entry.name}`)
  const failed = checks.filter(entry => !entry.ok)
  console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} 通过`)
  if (failed.length > 0) {
    console.log('\n⚠️ 有判据没过。**别先怀疑探针** —— 先看那一行的「事件线」读数：'
      + '它是真 Chrome 实际发的，探针的期望写在文件头那张表里。两者不一致时，'
      + '要么是实现的判据（`dirty.ts` / provider 的接线）要改，要么是那张表写错了，'
      + '但**不许**为了让它变绿去改期望 —— 那等于把证据改成结论。')
  }
  process.exit(0)
}

await main().catch((error: unknown) => {
  console.error('探针本身跑崩了：', error)
  process.exit(1)
})
