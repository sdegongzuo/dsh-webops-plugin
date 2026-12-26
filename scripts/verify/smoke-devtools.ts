import { fileURLToPath } from 'node:url'
import { ElectronBrowserProvider } from '../../src/browser-electron/provider.ts'
import { ElectronWindowTransport, tabHandle } from '../../src/browser-electron/transport.ts'
import { harnessElectronBin } from '../local-env.mjs'

const ROUNDS = 5

const electronPath = process.env.DSH_BROWSER_ELECTRON_PATH ?? harnessElectronBin()
const hostScript = fileURLToPath(new URL('../../src/browser-electron/host.cjs', import.meta.url))
const url = process.env.SMOKE_URL ?? 'https://www.baidu.com'

const transport = new ElectronWindowTransport({ electronPath, hostScript, keepAlive: false })
const provider = new ElectronBrowserProvider({}, transport, true)

let lastEpoch = 0

async function observe(sessionId: string, label: string): Promise<string> {
  const started = Date.now()
  const result = await provider.observe({ sessionId, kind: 'snapshot' })
  if (result.kind !== 'snapshot') throw new Error(`${label}: expected a snapshot`)
  if (result.epoch !== lastEpoch + 1) {
    throw new Error(
      `${label}: ref epoch jumped ${String(lastEpoch)} -> ${String(result.epoch)} instead of +1 — a `
      + 'non-snapshot path advanced it (opening/closing DevTools must not; see 8.1 回归②)',
    )
  }
  lastEpoch = result.epoch
  return `${label}: ok — epoch ${String(result.epoch)}, ${String(result.refs.length)} refs, ${String(Date.now() - started)}ms`
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function main(): Promise<void> {
  console.log(`smoke-devtools: electron=${electronPath}`)
  const session = await provider.open({ url })
  console.log(`smoke-devtools: open ${url} -> ${session.id}`)

  console.log(`smoke-devtools: ${await observe(session.id, 'baseline')}`)

  const takeovers: { tabId: string; active: boolean }[] = []
  const stopTakeover = await transport.onTakeover((tabId, active) => { takeovers.push({ tabId, active }) })

  const probe = await transport.connect(tabHandle(session.id))
  const detached: unknown[] = []
  probe.on('Inspector.detached', (params) => { detached.push(params) })

  for (let round = 1; round <= ROUNDS; round += 1) {
    const opened = await transport.toggleDevTools()
    console.log(`smoke-devtools: [${round}] toggle -> ${JSON.stringify(opened)}`)
    if (opened.action !== 'opened') throw new Error(`[${round}] expected action=opened, got ${opened.action}`)
    if (!opened.isOpen) {
      throw new Error(`[${round}] openDevTools 静默失败：宿主回报 isOpen=false —— 让位没生效（调试器还 attach 着？）`)
    }
    if (round === 1) {
      const reasons = detached.map(item => (item as { reason?: unknown } | undefined)?.reason)
      console.log(`smoke-devtools: Inspector.detached -> ${JSON.stringify(reasons)}`)
      if (reasons.length !== 1 || reasons[0] !== 'devtools-opened') {
        throw new Error(`expected exactly one Inspector.detached (reason=devtools-opened), got ${JSON.stringify(reasons)}`)
      }
    }

    console.log(`smoke-devtools: ${await observe(session.id, `[${round}] devtools-open`)}`)

    const closed = await transport.toggleDevTools()
    console.log(`smoke-devtools: [${round}] toggle -> ${JSON.stringify(closed)}`)
    if (closed.action !== 'closed') throw new Error(`[${round}] expected action=closed, got ${closed.action}`)
    if (closed.isOpen) throw new Error(`[${round}] DevTools 没关掉：宿主回报 isOpen=true`)

    console.log(`smoke-devtools: ${await observe(session.id, `[${round}] devtools-closed`)}`)
  }

  const expected = Array.from({ length: ROUNDS }, () => [true, false]).flat()
  await waitUntil(
    () => takeovers.length === expected.length,
    `takeover messages (${String(takeovers.length)}/${String(expected.length)})`,
  )
  const actives = takeovers.map(item => item.active)
  console.log(`smoke-devtools: takeover -> ${JSON.stringify(actives)}`)
  if (JSON.stringify(actives) !== JSON.stringify(expected)) {
    throw new Error(`expected takeover active sequence ${JSON.stringify(expected)}, got ${JSON.stringify(actives)}`)
  }
  if (takeovers.some(item => item.tabId !== session.id)) {
    throw new Error(`takeover carried the wrong tabId: ${JSON.stringify(takeovers)}`)
  }

  stopTakeover()
  probe.close()
}

try {
  await main()
  console.log(`smoke-devtools: PASS —— DevTools 开合 ${String(ROUNDS)} 轮期间 agent 依然可用，ref 纪元未被 detach 推进`)
} catch (error) {
  console.error('smoke-devtools: FAIL', error)
  process.exitCode = 1
} finally {
  await provider.dispose().catch(() => undefined)
}
