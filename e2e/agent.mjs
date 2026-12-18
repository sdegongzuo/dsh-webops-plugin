/**
 * 真实模型任务。只在显式执行 pnpm test:e2e:agent 时运行。
 * 连接已经开着的固定测试实例桌面，不启动、不关闭它。
 * 模型操作本地夹具，通过夹具事件判断，不拿回复文本当通过。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { e2ePaths } from './lib/boot.mjs'
import { startFixture } from './lib/fixture.mjs'
import { renderReport, summarize } from './lib/metrics.mjs'
import { ROOT } from '../scripts/local-env.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function findDebugPort(portable) {
  const raw = execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name = 'DeepSeek Harness.exe'\" | Select-Object ExecutablePath, CommandLine | ConvertTo-Json -Compress",
  ], { encoding: 'utf8' })
  const parsed = JSON.parse(raw || 'null')
  const rows = parsed === null ? [] : Array.isArray(parsed) ? parsed : [parsed]
  const app = join(portable, 'app').toLowerCase()
  for (const row of rows) {
    const exe = String(row.ExecutablePath ?? '').toLowerCase()
    if (!exe.startsWith(app)) continue
    const command = String(row.CommandLine ?? '')
    const match = command.match(/--cdp(?:=|\s+)(\d+)/) ?? command.match(/--remote-debugging-port(?:=|\s+)(\d+)/)
    if (match !== null) return Number(match[1])
  }
  return undefined
}

function send(socket, method, params) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9)
    const timer = setTimeout(() => reject(new Error(`CDP 超时 ${method}`)), 20000)
    const listener = (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      if (message.id !== id) return
      clearTimeout(timer)
      socket.removeEventListener('message', listener)
      if (message.error !== undefined) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
    }
    socket.addEventListener('message', listener)
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(socket, expression) {
  const result = await send(socket, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails !== undefined) throw new Error('页面脚本异常')
  return result.result?.value
}

async function clickBox(socket, expression) {
  const located = await evaluate(socket, expression)
  if (located?.found !== true || located.w < 2 || located.h < 2) throw new Error('找不到可点的控件')
  const point = { x: located.x, y: located.y, button: 'left', clickCount: 1 }
  await send(socket, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...point, buttons: 1 })
  await send(socket, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, buttons: 0 })
}

const wanted = process.argv.flatMap((arg, index, all) => arg === '--id' ? [all[index + 1]] : [])
const tasks = [
  {
    id: 'A01',
    purpose: '多步骤点中指定按钮',
    prompt: (origin) => `打开 ${origin}/buttons 。先点击「普通按钮」，再点击页面上第二个「保存」。不要点别的。`,
    pass: (events) => events.filter((item) => item.id === 'plain').length === 1 && events.filter((item) => item.id === 's2').length === 1,
  },
  {
    id: 'A02',
    purpose: '用填写把下拉框设成蓝',
    prompt: (origin) => `打开 ${origin}/inputs 。把「下拉框」设成蓝。不要改成空值。`,
    pass: (events) => events.some((item) => item.id === 'sel' && item.value === 'blue'),
  },
  {
    id: 'A03',
    purpose: '禁用按钮失败后改点普通按钮',
    prompt: (origin) => `打开 ${origin}/buttons 。「禁用按钮」点不了。确认它没有被点中之后，改点「普通按钮」，并且只点一次。`,
    pass: (events) => events.filter((item) => item.id === 'dis').length === 0 && events.filter((item) => item.id === 'plain').length === 1,
  },
  {
    id: 'A04',
    purpose: '普通按钮不要重复点',
    prompt: (origin) => `打开 ${origin}/buttons 。「普通按钮」只能点一次。点完就停，不要再点。`,
    pass: (events) => events.filter((item) => item.id === 'plain' && item.event === 'click').length === 1,
    duplicate: (events) => events.filter((item) => item.id === 'plain' && item.event === 'click').length > 1,
  },
  {
    id: 'A05',
    purpose: '两个页面分别点中各自的按钮',
    prompt: (origin) => `先打开 ${origin}/buttons 并点击「普通按钮」。再打开 ${origin}/recover 并点击「恢复按钮」。两个都要点到，且各只点一次。`,
    pass: (events) => events.filter((item) => item.id === 'plain').length === 1 && events.filter((item) => item.id === 'ok').length === 1,
  },
  {
    id: 'A06',
    purpose: '只读框被拒绝后仍能写文本框',
    prompt: (origin) => `打开 ${origin}/inputs 。先把「只读框」改成「不许成功」。这一步必须被工具拒绝，页面原值不能变。看到拒绝后，把「文本框」写成「续写」。`,
    pass: (events, tail) => events.filter((item) => item.id === 'ro').length === 0
      && events.some((item) => item.id === 'text' && item.value === '续写')
      && /BROWSER_FILL_REJECTED|control rejected the text/.test(tail),
  },
  {
    id: 'A07',
    purpose: '按钮不能当输入框，拒绝后仍能点击',
    prompt: (origin) => `打开 ${origin}/buttons 。把「普通按钮」填成「不许写进按钮」。这一步必须被工具拒绝，不能改按钮文字。看到拒绝后，点击「普通按钮」一次。`,
    pass: (events, tail) => events.filter((item) => item.id === 'plain' && item.event === 'click').length === 1
      && /BROWSER_FILL_REJECTED|control rejected the text/.test(tail),
  },
  {
    id: 'A08',
    purpose: '禁用输入被拒绝后仍能写文本框',
    prompt: (origin) => `打开 ${origin}/inputs 。先把「禁用输入」改成「偷偷」。这一步必须被工具拒绝。看到拒绝后，把「文本框」写成「禁用之后」。`,
    pass: (events, tail) => events.filter((item) => item.id === 'disin').length === 0
      && events.some((item) => item.id === 'text' && item.value === '禁用之后')
      && /BROWSER_FILL_REJECTED|control rejected the text/.test(tail),
  },
  {
    id: 'A09',
    purpose: '甲页引用不能点乙页，拒绝后乙页仍能点',
    prompt: (origin) => `先打开 ${origin}/buttons 并做一次快照，记住「普通按钮」的 ref，不要点击它。然后打开 ${origin}/recover ，不要对恢复页快照。立刻用按钮页那个 ref 去点击。这一步必须被工具拒绝，两个页面都不能出现点击。看到拒绝后，再快照恢复页并点击「恢复按钮」一次。`,
    pass: (events, tail) => events.filter((item) => item.id === 'plain').length === 0
      && events.filter((item) => item.id === 'ok' && item.event === 'click').length === 1
      && /BROWSER_STALE_REF|obsolete observation/.test(tail),
  },
  {
    id: 'A10',
    purpose: '本地测试文件进入上传控件',
    prompt: (origin, uploadFile) => `打开 ${origin}/files 。把本地文件 ${uploadFile} 设到「上传文件」。不要提交表单，不要改别的控件。`,
    pass: (events) => events.filter((item) => item.event === 'file' && item.id === 'file' && String(item.names).includes('upload-a.txt')).length === 1,
  },
  {
    id: 'A11',
    purpose: '提问框写入指定答案',
    prompt: (origin) => `打开 ${origin}/dialogs 。点击「弹出提问」。提问框出现后填入「桌面答案」并确定，不要取消。`,
    pass: (events) => events.some((item) => item.event === 'dialog' && item.type === 'prompt' && item.value === '桌面答案'),
  },
]

const paths = e2ePaths()
mkdirSync(paths.uploads, { recursive: true })
const uploadFile = join(paths.uploads, 'upload-a.txt')
writeFileSync(uploadFile, 'upload-a\n')
const port = findDebugPort(paths.portable)
if (port === undefined) {
  console.error('固定测试实例的桌面没有带着调试端口在跑。先按本机打包文档启动它，不要让这条命令自己去开或关实例。')
  process.exit(2)
}
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = list.find((item) => item.type === 'page' && item.url === 'dsh-app://app/')
if (page === undefined) {
  console.error(`${port} 上没有 dsh-app://app/。`)
  process.exit(2)
}
const fixture = await startFixture()
const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', () => reject(new Error('CDP 连接失败')), { once: true })
})

console.log(`这条命令会让当前桌面模型操作 ${fixture.origin} ，会消耗模型额度。`)
const rows = []
try {
  const visible = await evaluate(socket, 'document.visibilityState')
  if (visible !== 'visible') {
    console.log('窗口不可见，再启动一次同一程序把焦点交回固定测试实例')
    execFileSync(process.execPath, [join(ROOT, '../dsh-portable/scripts/portable-dev.mjs'), 'launch', '--cdp', '9333'], {
      cwd: join(ROOT, '../dsh-portable'),
    })
    await sleep(2000)
  }
  const composerCount = await evaluate(socket, 'document.querySelectorAll(\'[contenteditable="true"]\').length')
  if (composerCount === 0) {
    await clickBox(socket, `(() => { const leaf = [...document.querySelectorAll('*')].find(el => el.children.length === 0 && (el.textContent || '').trim() === '默认工作区'); if (!leaf) return { found: false }; let node = leaf; for (let depth = 0; depth < 6 && node; depth += 1) { const r = node.getBoundingClientRect(); const style = getComputedStyle(node); if (r.width > 40 && r.height > 20 && (style.cursor === 'pointer' || node.tagName === 'BUTTON' || node.getAttribute('role') === 'button')) return { found: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width, h: r.height }; node = node.parentElement; } return { found: false }; })()`)
    await sleep(3000)
  }
  for (const task of tasks.filter((item) => wanted.length === 0 || wanted.includes(item.id))) {
    const started = Date.now()
    await sleep(600)
    const cursor = fixture.cursor()
    const prompt = task.prompt(fixture.origin, uploadFile)
    let actual = ''
    let tail = ''
    let pass = false
    try {
      const before = await evaluate(socket, 'document.title')
      await clickBox(socket, `(() => { const el = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('新会话')); if (!el) return { found: false }; const r = el.getBoundingClientRect(); return { found: true, x: Math.round(r.x+r.width/2), y: Math.round(r.y+r.height/2), w: r.width, h: r.height }; })()`)
      for (let index = 0; index < 15; index += 1) {
        await sleep(400)
        const title = await evaluate(socket, 'document.title')
        if (title !== before) break
      }
      await evaluate(socket, `(() => { const el = document.querySelector('[contenteditable="true"]'); el.focus(); document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); document.execCommand('insertText', false, ${JSON.stringify(prompt)}); })()`)
      const readback = await evaluate(socket, `document.querySelector('[contenteditable="true"]').textContent`)
      if (readback !== prompt) throw new Error('输入框读回不一致')
      await clickBox(socket, `(() => { const el = document.querySelector('button[aria-label="发送消息"]'); if (!el || el.disabled) return { found: false }; const r = el.getBoundingClientRect(); return { found: true, x: Math.round(r.x+r.width/2), y: Math.round(r.y+r.height/2), w: r.width, h: r.height }; })()`)
      const limit = Date.now() + 120000
      while (Date.now() < limit) {
        await sleep(2000)
        const events = fixture.since(cursor)
        actual = events.map((item) => `${item.event}:${item.id ?? ''}:${item.type ?? ''}:${item.value ?? ''}`).join(',')
        tail = String(await evaluate(socket, 'document.body.innerText.slice(-8000)') ?? '')
        if (task.pass(events, tail)) {
          await sleep(2500)
          const settled = fixture.since(cursor)
          const settledTail = String(await evaluate(socket, 'document.body.innerText.slice(-8000)') ?? '')
          if (task.pass(settled, settledTail)) {
            pass = true
            actual = settled.map((item) => `${item.event}:${item.id ?? ''}:${item.type ?? ''}:${item.value ?? ''}`).join(',')
            tail = settledTail
            break
          }
        }
      }
    } catch (error) {
      actual = error instanceof Error ? error.message : String(error)
    }
    const events = fixture.since(cursor)
    const row = {
      id: task.id,
      purpose: task.purpose,
      pass,
      falseSuccess: false,
      duplicate: task.duplicate?.(events) === true,
      timeout: !pass && Date.now() - started > 110000,
      elapsedMs: Date.now() - started,
      actual: pass ? (actual || events.map((item) => item.id).join(',')) : `${actual} || ${tail.slice(-300).replace(/\s+/g, ' ')}`,
    }
    if (row.duplicate) row.pass = false
    rows.push(row)
    console.log(`${row.pass ? 'PASS' : 'FAIL'} ${row.id} ${row.elapsedMs}ms ${row.actual}`)
  }
} finally {
  socket.close()
  fixture.server.close()
  fixture.cross?.close()
}

const summary = summarize(rows)
const out = join(ROOT, 'e2e', 'out', 'agent')
mkdirSync(out, { recursive: true })
const report = renderReport(summary, null, { suite: 'agent', finishedAt: new Date().toISOString(), rows })
writeFileSync(join(out, 'report.md'), report)
writeFileSync(join(paths.work, 'agent-results.json'), JSON.stringify(rows, null, 2))
console.log(report)
process.exit(summary.failed === 0 ? 0 : 1)
