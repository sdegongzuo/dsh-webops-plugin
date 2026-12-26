#!/usr/bin/env node
// 标准化疑难靶场统一回归入口：
//   pnpm verify:lab                                 # 用本机 Electron 跑全部 5 个场景
//   pnpm verify:lab -- --cdp http://127.0.0.1:9222  # 用外部 Chrome CDP 跑全部 5 个场景
//   pnpm verify:lab -- --scenario shadow-dom        # 单跑指定场景（可重复传）
//   pnpm lab:serve                                  # 常驻启动靶场并打印所有 URL
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { startLab, LAB_SCENARIO_LIST } from '../../src/webops-lab/server.ts'
import { BrowserRuntime } from '../../src/browser/index.ts'
import { CdpBrowserProvider } from '../../src/browser-cdp/provider.ts'
import { bootBrowser, e2ePaths } from '../../e2e/lib/boot.mjs'

function parseArgs(argv) {
  const scenarios = []
  let serve = false
  let cdp = process.env['DSH_CDP_ENDPOINT'] ?? ''
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--serve') serve = true
    else if (arg === '--cdp') cdp = argv[++i] ?? ''
    else if (arg === '--scenario') {
      const id = argv[++i]
      if (!id) throw new Error('--scenario 缺少场景名')
      scenarios.push(id)
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法: tsx scripts/verify/verify-lab.mjs [--serve] [--cdp <endpoint>] [--scenario <id>]...')
      console.log('可选场景:', LAB_SCENARIO_LIST.map(s => s.id).join(', '))
      process.exit(0)
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }
  const known = new Set(LAB_SCENARIO_LIST.map(s => s.id))
  for (const id of scenarios) {
    if (!known.has(id)) throw new Error(`未知场景: ${id}（可选: ${[...known].join(', ')}）`)
  }
  return { serve, cdp, selected: scenarios.length > 0 ? scenarios : LAB_SCENARIO_LIST.map(s => s.id) }
}

async function waitFor(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await delay(50)
  }
  throw new Error(`等待超时: ${label}`)
}

async function bootRuntime(cdpEndpoint) {
  if (cdpEndpoint) {
    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const provider = new CdpBrowserProvider({ endpoint: cdpEndpoint })
    ctx.browser.registerProvider(provider)
    return { runtime: ctx.browser, provider, mode: 'cdp' }
  }
  const paths = e2ePaths()
  const booted = await bootBrowser(paths)
  return { ...booted, mode: 'electron' }
}

async function runScenario(id, { lab, browser, provider, caller }) {
  lab.reset(id)
  const snap = async (sessionId, extra = {}) => browser.observe({ sessionId, kind: 'snapshot', full: true, ...extra }, caller)
  const click = async (sessionId, ref) => browser.mutate({ sessionId, kind: 'click', ref }, caller)
  const fill = async (sessionId, ref, value) => browser.mutate({ sessionId, kind: 'fill', ref, value }, caller)
  const evalExpr = async (sessionId, expression) => (await provider.execute({
    sessionId,
    method: 'Runtime.evaluate',
    params: { expression },
  })).value

  const path = LAB_SCENARIO_LIST.find(s => s.id === id).path
  const { id: sessionId } = await browser.open({ url: `${lab.origin}${path}` }, caller)
  try {
    if (id === 'virtual-list') {
      const s1 = await snap(sessionId)
      const oldBtn = s1.refs.find(r => r.name === '确认 A-item-0001')
      assert.ok(oldBtn, '未找到初始第 1 项按钮')
      const jump = s1.refs.find(r => r.name === '跳到第 120 项')
      assert.ok(jump, '未找到跳转按钮')
      await click(sessionId, jump.ref)
      // 虚拟列表原地复用槽位后，旧 ref 不得误写到新的 item-0120。
      await assert.rejects(click(sessionId, oldBtn.ref), { code: 'BROWSER_STALE_REF' })
      assert.equal(lab.scenariosState().virtualList.confirms.length, 0, '旧 ref 发生了误写')
      const s2 = await snap(sessionId)
      const target = s2.refs.find(r => r.name === '确认 A-item-0120')
      assert.ok(target, '跳转后未找到 A-item-0120 按钮')
      await click(sessionId, target.ref)
      await waitFor(() => lab.scenariosState().virtualList.confirms.length === 1, 'virtual-list confirm')
      const [hit] = lab.scenariosState().virtualList.confirms
      assert.equal(hit.itemId, 'A-item-0120')
      assert.equal(hit.isTrusted, true)
      return { confirms: 1, staleRefBlocked: true }
    }

    if (id === 'detached-portal') {
      const s1 = await snap(sessionId)
      await click(sessionId, s1.refs.find(r => r.name === '打开浮层').ref)
      const s2 = await snap(sessionId)
      const alpha = s2.refs.find(r => r.name === '确认 alpha')
      assert.ok(alpha, 'Portal 打开后未找到确认 alpha')
      await click(sessionId, alpha.ref)
      await waitFor(() => lab.scenariosState().portal.confirms.length === 1, 'portal confirm')
      assert.equal(lab.scenariosState().portal.confirms[0].channel, 'alpha')
      assert.equal(lab.scenariosState().portal.confirms[0].isTrusted, true)

      const s3 = await snap(sessionId)
      await click(sessionId, s3.refs.find(r => r.name === '打开浮层').ref)
      const s4 = await snap(sessionId)
      const staleItem = s4.refs.find(r => r.name === '确认 stable')
      assert.ok(staleItem, '未找到待替换的 portal 选项')
      await click(sessionId, s4.refs.find(r => r.name === '替换浮层').ref)
      await assert.rejects(click(sessionId, staleItem.ref), { code: 'BROWSER_STALE_REF' })

      await browser.navigate({ sessionId, url: `${lab.origin}/lab/detached-portal?ttl=300` }, caller)
      const s5 = await snap(sessionId)
      await click(sessionId, s5.refs.find(r => r.name === '打开浮层').ref)
      await waitFor(() => lab.scenariosState().portal.expires >= 1, 'portal expire', 2500)
      return { confirmed: 'alpha', staleBlocked: true, expires: lab.scenariosState().portal.expires }
    }

    if (id === 'cross-origin-iframe') {
      await waitFor(() => lab.scenariosState().crossOrigin.frameLoads >= 1, 'cross-origin frame load')
      const s1 = await waitFor(async () => {
        const s = await snap(sessionId)
        return s.refs.filter(r => r.name === '确认').length >= 2 ? s : null
      }, '两个同名确认按钮（父页 + 跨源框）')
      const confirms = s1.refs.filter(r => r.name === '确认')
      assert.equal(confirms.length, 2, `期望 2 个同名确认按钮，实际 ${confirms.length}`)
      for (const btn of confirms) {
        await click(sessionId, btn.ref)
      }
      await waitFor(
        () => lab.scenariosState().crossOrigin.parentClicks === 1 && lab.scenariosState().crossOrigin.frameClicks.length === 1,
        'parent + cross-origin frame click',
      )
      assert.equal(lab.scenariosState().crossOrigin.frameClicks[0].isTrusted, true)
      return {
        parentClicks: lab.scenariosState().crossOrigin.parentClicks,
        frameClicks: lab.scenariosState().crossOrigin.frameClicks.length,
      }
    }

    if (id === 'shadow-dom') {
      const s1 = await snap(sessionId)
      const submits = s1.refs.filter(r => r.name === '提交')
      assert.equal(submits.length, 2, `期望 light + open-shadow 共 2 个提交按钮，实际 ${submits.length}`)
      for (const btn of submits) await click(sessionId, btn.ref)
      const nested = s1.refs.find(r => r.name === '深层影子按钮')
      assert.ok(nested, '未找到 nested-open 按钮')
      await click(sessionId, nested.ref)
      const closed = s1.refs.find(r => r.name === '封闭影子按钮')
      assert.ok(closed, '未找到 closed-shadow 按钮')
      // 按既有契约 L12，封闭 Shadow 不暴露 shadowRoot，点击须被遮挡检查拒绝且零副作用。
      await assert.rejects(click(sessionId, closed.ref), { code: 'BROWSER_TARGET_OCCLUDED' })
      const shadowInput = s1.refs.find(r => r.name === '影子输入')
      assert.ok(shadowInput, '未找到 open-shadow 输入框')
      await fill(sessionId, shadowInput.ref, 'shadow-ok')
      await waitFor(() => lab.scenariosState().shadowDom.clicks.length === 3, '3 shadow-dom clicks')
      const sources = lab.scenariosState().shadowDom.clicks.map(c => c.source).sort()
      assert.deepEqual(sources, ['light', 'nested-open', 'open-shadow'])
      assert.ok(lab.scenariosState().shadowDom.clicks.every(c => c.isTrusted))
      assert.ok(lab.scenariosState().shadowDom.inputs.some(i => i.value === 'shadow-ok'))
      return { sources, closedRejected: true, inputVerified: true }
    }

    if (id === 'network-faults') {
      const s1 = await snap(sessionId)
      const byName = (name) => {
        const hit = s1.refs.find(r => r.name === name)
        assert.ok(hit, `未找到按钮: ${name}`)
        return hit.ref
      }
      await click(sessionId, byName('半截断流'))
      await waitFor(() => lab.scenariosState().network.drops >= 1, 'drop hit')
      await click(sessionId, byName('RST 断连'))
      await waitFor(() => lab.scenariosState().network.resets >= 1, 'reset hit')
      for (let i = 0; i < 3; i += 1) {
        await click(sessionId, byName('抖动接口 (前2次503)'))
        await delay(80)
      }
      await waitFor(() => (lab.scenariosState().network.flakySuccesses.ui ?? 0) >= 1, 'flaky recovered')
      await click(sessionId, byName('幂等提交'))
      await waitFor(() => lab.scenariosState().network.idempotentTotal >= 1, 'idempotent post')
      const out = await evalExpr(sessionId, 'document.getElementById("out").textContent')
      assert.match(String(out), /idem:hits=1/)
      const net = lab.scenariosState().network
      return { drops: net.drops, resets: net.resets, flakyFail: net.flakyFailures.ui, flakyOk: net.flakySuccesses.ui }
    }
  } finally {
    await browser.close(sessionId, caller)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const lab = await startLab()
  if (args.serve) {
    console.log(`webops-lab 主服: ${lab.origin}`)
    console.log(`webops-lab 跨源: ${lab.crossOrigin}`)
    console.log(`场景索引页:      ${lab.origin}/lab/scenarios`)
    for (const s of LAB_SCENARIO_LIST) console.log(`  - ${s.id.padEnd(20)} ${lab.origin}${s.path}`)
    const stop = async () => { await lab.close(); process.exit(0) }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    return
  }

  let booted
  const caller = { ownerId: 'verify-lab' }
  const results = []
  let failed = 0
  try {
    booted = await bootRuntime(args.cdp)
    const before = (await booted.provider.tabs({ kind: 'list' })).tabs.map(t => t.sessionId).sort()
    for (const id of args.selected) {
      const start = Date.now()
      try {
        const detail = await runScenario(id, { lab, browser: booted.runtime, provider: booted.provider, caller })
        results.push({ scenario: id, ok: true, ms: Date.now() - start, detail: JSON.stringify(detail) })
      } catch (error) {
        failed += 1
        results.push({ scenario: id, ok: false, ms: Date.now() - start, detail: error instanceof Error ? error.message : String(error) })
      }
    }
    const after = (await booted.provider.tabs({ kind: 'list' })).tabs.map(t => t.sessionId).sort()
    assert.deepEqual(after, before, '回归结束后存在未关闭标签页')
  } finally {
    if (booted) {
      booted.runtime.releaseCaller(caller)
      await booted.runtime.dispose()
    }
    await lab.close()
  }

  console.table(results)
  if (failed > 0) process.exit(1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
