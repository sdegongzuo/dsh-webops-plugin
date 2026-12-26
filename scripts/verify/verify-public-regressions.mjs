import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ElectronBrowserProvider } from '../../src/browser-electron/provider.ts'
import { ElectronWindowTransport, tabHandle } from '../../src/browser-electron/transport.ts'
import { portableTestDir, ROOT } from '../local-env.mjs'
import { createPublicRegressionsFixtureServer } from '../eval/eval-v2-public-regressions-fixture.mjs'

const home = mkdtempSync(join(tmpdir(), 'webops-public-'))
process.env.DSH_BROWSER_USER_DATA_DIR = home
delete process.env.ELECTRON_RUN_AS_NODE
const transport = new ElectronWindowTransport({
  electronPath: join(portableTestDir(), 'app', 'DeepSeek Harness.exe'),
  hostScript: join(ROOT, 'src', 'browser-electron', 'host.cjs'),
  appMode: true,
  keepAlive: false,
})
const provider = new ElectronBrowserProvider({}, transport, true)
const { server, state } = createPublicRegressionsFixtureServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port
const results = {}

function refOf(snapshot, role, name) {
  const refs = snapshot.refs.filter(r => r.role === role && r.name === name)
  assert.equal(refs.length, 1, '未唯一定位 ' + name)
  return refs[0].ref
}

// 只轮询落地页，重新点击会掩盖漏派发或引入重复提交。
async function clickOnce(sessionId, ref, path) {
  await provider.mutate({ kind: 'click', sessionId, ref })
  const deadline = Date.now() + 5000
  do {
    const page = await provider.observe({ kind: 'snapshot', sessionId })
    if (page.url === base + path) return page
    await delay(50)
  } while (Date.now() < deadline)
  throw new Error('未到达 ' + path)
}

async function check(name, path, verify) {
  let session
  try {
    session = await provider.open({ url: base + path })
    results[name] = { passed: true, ...await verify(session.id) }
  } catch (error) {
    results[name] = { passed: false, error: String(error) }
    process.exitCode = 1
  } finally {
    if (session) await provider.close(session.id)
  }
}

try {
  await check('邮编', '/checkout-postal-code', async sessionId => {
    const page = await provider.observe({ kind: 'snapshot', sessionId })
    assert.equal(page.challenge, undefined)
    for (const [name, value] of [['First Name', 'WebOps'], ['Last Name', 'QA'], ['Zip/Postal Code', '10001']]) {
      await provider.mutate({ kind: 'fill', sessionId, ref: refOf(page, 'textbox', name), value })
    }
    const done = await clickOnce(sessionId, refOf(page, 'button', 'Continue'), '/checkout-submit')
    assert.match(done.outline, /Thank you for your order!/)
    assert.deepEqual(state.checkoutSubmissions, [{ firstName: 'WebOps', lastName: 'QA', postalCode: '10001' }])
    return { title: done.title, submissions: state.checkoutSubmissions }
  })

  await check('折行链接', '/card-wrapped-link', async sessionId => {
    const page = await provider.observe({ kind: 'snapshot', sessionId })
    const { value } = await provider.execute({
      sessionId, method: 'Runtime.evaluate',
      params: { returnByValue: true, expression: `(() => {
        const a = document.querySelector('a.hrefch')
        const box = a.getBoundingClientRect()
        const hit = document.elementFromPoint(Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2))
        return { lines: a.getClientRects().length, center: hit.tagName }
      })()` },
    })
    assert.ok(value.lines > 1 && value.center === 'H4', '靶场未形成行间空隙')
    const done = await clickOnce(sessionId, refOf(page, 'link', 'Samsung galaxy s6'), '/product/s6')
    assert.equal(state.cardLinkClicks, 1)
    return { ...value, title: done.title, requests: state.cardLinkClicks }
  })

  await check('重复锚点', '/docs-hash#server-proxy', async sessionId => {
    const url = base + '/docs-hash#server-proxy'
    const before = await provider.observe({ kind: 'snapshot', sessionId })
    assert.equal(before.url, url)
    const start = performance.now()
    const after = await provider.navigate({ sessionId, url })
    const elapsedMs = Math.round(performance.now() - start)
    assert.equal(after.url, url)
    assert.equal(state.docsVisits, 1)
    assert.ok(elapsedMs < 3000, '重复导航耗时 ' + elapsedMs + ' ms')
    return { elapsedMs, requests: state.docsVisits }
  })

  await check('后台输入', '/checkout-postal-code', async tabId => {
    const page = await provider.observe({ kind: 'snapshot', sessionId: tabId })
    const ref = refOf(page, 'textbox', 'First Name')
    const front = await provider.open({ url: base + '/docs-hash' })
    try {
      await provider.activate(front.id)
      assert.equal(await transport.activeTargetId(), front.id)
      const conn = await transport.connect(tabHandle(tabId))
      const expected = {
        code: 'BROWSER_TAB_NOT_VISIBLE', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'retry',
      }
      let ticket
      try {
        ticket = await transport.windowInput.acquire({ tabId, requestId: 'probe', budgetMs: 2000 })
        assert.ok(ticket)
        conn.setWindowTicket(ticket)
        await assert.rejects(conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 }), expected)
      } finally {
        conn.close()
        if (ticket) await transport.windowInput.release(ticket.ticketId)
      }
      const evaluate = async expression => (await provider.execute({
        sessionId: tabId, method: 'Runtime.evaluate', params: { expression, returnByValue: true },
      })).value
      const backgroundVisibility = await evaluate('document.visibilityState')
      assert.equal(await transport.activeTargetId(), front.id)
      await provider.mutate({ kind: 'click', sessionId: tabId, ref })
      assert.equal(await transport.activeTargetId(), tabId)
      const focused = await evaluate('document.activeElement.id')
      assert.equal(focused, 'first-name')
      return { ...expected, backgroundVisibility, focused }
    } finally {
      await provider.close(front.id)
    }
  })
} finally {
  server.close()
  try {
    await provider.dispose()
  } finally {
    await transport.dispose()
    console.log(JSON.stringify({ home, results, state }, null, 2))
  }
}
