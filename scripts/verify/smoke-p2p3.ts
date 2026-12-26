import { fileURLToPath } from 'node:url'
import { ElectronBrowserProvider } from '../../src/browser-electron/provider.ts'
import { ElectronWindowTransport } from '../../src/browser-electron/transport.ts'
import { isBrowserError } from '../../src/browser/types.ts'
import { harnessElectronBin } from '../local-env.mjs'

const electronPath = process.env.DSH_BROWSER_ELECTRON_PATH ?? harnessElectronBin()
const hostScript = fileURLToPath(new URL('../../src/browser-electron/host.cjs', import.meta.url))
const url = process.env.SMOKE_URL ?? 'https://example.com'

const transport = new ElectronWindowTransport({ electronPath, hostScript, keepAlive: false })
const provider = new ElectronBrowserProvider({}, transport, true)

let failed = 0

function check(label: string, ok: boolean, detail: string): void {
  const mark = ok ? 'PASS' : 'FAIL'
  if (!ok) failed += 1
  console.log(`smoke-p2p3: [${mark}] ${label} — ${detail}`)
}

async function main(): Promise<void> {
  console.log(`smoke-p2p3: electron=${electronPath}`)
  const session = await provider.open({ url })
  console.log(`smoke-p2p3: open ${url} -> ${session.id}`)

  const snap = await provider.observe({ sessionId: session.id, kind: 'snapshot' })
  if (snap.kind !== 'snapshot') throw new Error('expected a snapshot')
  check('snapshot', snap.refs.length > 0, `epoch ${String(snap.epoch)}, ${String(snap.refs.length)} refs`)
  const heading = snap.refs[0]

  await provider.console({ sessionId: session.id, limit: 10 })
  await provider.execute({
    sessionId: session.id,
    method: 'Runtime.evaluate',
    params: { expression: `console.log('smoke-p2p3-marker-${session.id}')`, returnByValue: true },
  })
  const consoleRead = await provider.console({ sessionId: session.id, limit: 50 })
  const marker = consoleRead.entries.filter(entry => entry.text.includes(`smoke-p2p3-marker-${session.id}`))
  check('console 收到标记日志', marker.length === 1,
    `恰好 ${String(marker.length)} 条（0=漏、2+=重放去重失效），总条目 ${String(consoleRead.entries.length)}`)

  await provider.execute({
    sessionId: session.id,
    method: 'Runtime.evaluate',
    params: { expression: "fetch('/').then(r => r.status).catch(() => 'err')", returnByValue: true, awaitPromise: true },
  })
  const netList = await provider.network({ sessionId: session.id, kind: 'list', limit: 50 })
  const fetched = [...netList.requests].filter(entry => entry.url.replace(/\/$/, '') === 'https://example.com').at(-1)
  check('network 采到 fetch', fetched !== undefined,
    `共 ${String(netList.requests.length)} 条，目标请求 ${fetched === undefined ? '缺失' : `requestId=${fetched.requestId}`}`)
  if (fetched !== undefined) {
    const body = await provider.network({ sessionId: session.id, kind: 'body', requestId: fetched.requestId })
    check('network body 直取', typeof body.body === 'string' && body.body.includes('example'),
      `requestId=${fetched.requestId} bodyLength=${String(body.body?.length ?? 0)} base64=${String(body.base64Encoded)}`)
  }

  const arithmetic = await provider.execute({
    sessionId: session.id,
    method: 'Runtime.evaluate',
    params: { expression: '1 + 1', returnByValue: true },
  })
  check('evaluate 返回值', arithmetic.value === 2, `value=${String(arithmetic.value)}`)

  try {
    await provider.execute({
      sessionId: session.id,
      method: 'Runtime.evaluate',
      params: { expression: 'document.body', returnByValue: true },
    })
    check('document.body 三态识别', false, '没有抛错 —— 静默 {} 漏网')
  } catch (error) {
    const ok = isBrowserError(error) && error.code === 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE'
    check('document.body 三态识别', ok, ok ? 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' : String(error))
  }

  try {
    await provider.execute({
      sessionId: session.id,
      method: 'Emulation.setDeviceMetricsOverride',
      params: { width: 400, height: 300, deviceScaleFactor: 1, mobile: false },
    })
    check('白名单外拒绝', false, '没有抛错 —— 黑名单命令放行了')
  } catch (error) {
    const ok = isBrowserError(error)
      && error.code === 'BROWSER_EXECUTE_NOT_ALLOWED'
      && error.message.includes('Emulation.setDeviceMetricsOverride')
    check('白名单外拒绝', ok,
      ok ? 'BROWSER_EXECUTE_NOT_ALLOWED 且消息带 method 全文' : String(error))
  }

  const rect = await provider.locate({ sessionId: session.id, ref: heading.ref, highlight: true })
  check('locate 现算 rect',
    rect.width > 0 && rect.height > 0,
    `ref=${heading.ref} (${String(rect.x)},${String(rect.y)}) ${String(rect.width)}x${String(rect.height)} centered=${String(rect.centered)}`)

  const rectAgain = await provider.locate({ sessionId: session.id, ref: heading.ref })
  check('locate 二次调用（现算 + 不依赖上次几何）',
    rectAgain.width === rect.width && rectAgain.height === rect.height,
    `两次一致 ${String(rectAgain.width)}x${String(rectAgain.height)}`)
}

try {
  await main()
  if (failed > 0) {
    console.error(`smoke-p2p3: FAIL —— ${String(failed)} 条断言未过`)
    process.exitCode = 1
  } else {
    console.log('smoke-p2p3: PASS —— P2/P3 五类能力在真窗口上全部符合方案预期')
  }
} catch (error) {
  console.error('smoke-p2p3: FAIL', error)
  process.exitCode = 1
} finally {
  await provider.dispose().catch(() => undefined)
}
