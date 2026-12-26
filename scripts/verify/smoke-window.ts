import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElectronBrowserProvider } from '../../src/browser-electron/provider.ts'
import { ElectronWindowTransport } from '../../src/browser-electron/transport.ts'
import { harnessElectronBin } from '../local-env.mjs'

const electronPath = process.env.DSH_BROWSER_ELECTRON_PATH ?? harnessElectronBin()
const hostScript = fileURLToPath(new URL('../../src/browser-electron/host.cjs', import.meta.url))
const urls = (process.env.SMOKE_URLS ?? 'https://www.baidu.com,https://cn.bing.com')
  .split(',')
  .map(item => item.trim())
  .filter(item => item !== '')
const shouldClose = process.env.SMOKE_CLOSE === '1'
const SHOT_OUT = resolve(process.env.SMOKE_SHOT_OUT ?? '.smoke-window.png')

const transport = new ElectronWindowTransport({ electronPath, hostScript, keepAlive: !shouldClose })
const provider = new ElectronBrowserProvider({}, transport, true)

async function main(): Promise<void> {
  console.log(`smoke-window: electron=${electronPath}`)
  console.log(`smoke-window: available=${String(provider.available())}`)

  const sessions: { id: string; url: string; title: string }[] = []
  for (const url of urls) {
    const session = await provider.open({ url })
    sessions.push({ id: session.id, url: session.url, title: session.title })
    console.log(`smoke-window: open ${url} -> ${JSON.stringify(session)}`)
  }
  console.log(`smoke-window: ${String(sessions.length)} 个标签页开好了 —— 去看那个窗口的标签条。`)

  const targets = await transport.list()
  console.log(`smoke-window: list -> ${JSON.stringify(targets.map(item => ({ id: item.id, url: item.url })))}`)

  const first = sessions[0]
  if (first !== undefined && sessions.length > 1) {
    await provider.activate(first.id)
    console.log(`smoke-window: activate ${String(first.id)}`)
  }
  if (first === undefined) throw new Error('no tab was opened')

  const bar = await transport.barState()
  if (bar.tabs !== sessions.length) {
    throw new Error(`tab bar mismatch: host holds ${String(bar.tabs)} tabs, opened ${String(sessions.length)}`)
  }
  if (bar.rendered !== sessions.length) {
    throw new Error(`tab bar not rendered: expected ${String(sessions.length)} .tab nodes, got ${String(bar.rendered)}`)
  }
  if (sessions.length > 1 && bar.active !== first.id) {
    throw new Error(`tab bar active mismatch: expected ${String(first.id)}, got ${String(bar.active)}`)
  }
  console.log(`smoke-window: bar -> ${JSON.stringify(bar)}`)

  const snapshot = await provider.observe({ sessionId: first.id, kind: 'snapshot' })
  if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
  console.log(`smoke-window: snapshot(${String(first.id)}) -> epoch ${String(snapshot.epoch)}, `
    + `${String(snapshot.refs.length)} refs, ${String(snapshot.outline.length)} chars`)
  console.log(snapshot.outline.split('\n').slice(0, 6).map(line => `  ${line}`).join('\n'))

  const shot = await provider.observe({ sessionId: first.id, kind: 'screenshot' })
  if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')
  writeFileSync(SHOT_OUT, shot.data)
  console.log(`smoke-window: screenshot -> ${String(shot.data.byteLength)} bytes, 写出 ${SHOT_OUT}`)

  if (shouldClose) {
    for (const session of sessions) await provider.close(session.id)
    console.log('smoke-window: 全部标签已关')
    return
  }

  const holdMs = Number(process.env.SMOKE_HOLD_MS ?? 600_000)
  console.log(`smoke-window: 窗口与标签都留着 —— 现在就能去看。本进程挂 ${String(holdMs)} ms（Ctrl-C 结束）。`)
  await new Promise(resolvePromise => setTimeout(resolvePromise, holdMs))
}

try {
  await main()
} finally {
  if (shouldClose) await provider.dispose().catch(() => undefined)
}
