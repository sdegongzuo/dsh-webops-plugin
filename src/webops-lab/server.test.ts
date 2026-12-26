import { describe, expect, it, afterEach } from 'vitest'
import { LAB_EXPORT_BODY, LAB_SCENARIO_LIST, startLab, type LabServer } from './server.ts'

describe('webops-lab', () => {
  let lab: LabServer | undefined

  afterEach(async () => {
    await lab?.close()
    lab = undefined
  })

  it('提交只加一次，重置后回到零', async () => {
    lab = await startLab()
    const first = await fetch(`${lab.origin}/api/submit`, { method: 'POST' })
    expect(await first.json()).toMatchObject({ submit: 1 })
    await fetch(`${lab.origin}/api/submit`, { method: 'POST' })
    expect(lab.state().submit).toBe(2)
    await fetch(`${lab.origin}/api/reset?case=submit`, { method: 'POST' })
    expect(lab.state().submit).toBe(0)
    expect(lab.state().fast).toBe(0)
  })

  it('同名请求按查询分开计数，失败响应不是成功', async () => {
    lab = await startLab()
    await fetch(`${lab.origin}/api/named?op=save`)
    await fetch(`${lab.origin}/api/named?op=save&which=b`)
    await fetch(`${lab.origin}/api/named?op=other`)
    expect(lab.state().echo).toEqual({ save: 2, other: 1 })
    const failed = await fetch(`${lab.origin}/api/fail`)
    expect(failed.status).toBe(422)
    expect(await failed.json()).toEqual({ ok: false, error: 'business' })
  })

  it('导出正文固定，登录页不算文件', async () => {
    lab = await startLab()
    const file = await fetch(`${lab.origin}/api/export?name=report.txt`)
    expect(await file.text()).toBe(LAB_EXPORT_BODY)
    const login = await fetch(`${lab.origin}/api/export-login`)
    expect(await login.text()).toContain('sign in')
    expect(lab.state().exportCount).toBe(2)
    const page = await fetch(`${lab.origin}/`)
    expect(await page.text()).toContain('id="submit"')
  })

  it('暴露五大疑难场景索引、跨源副服与独立页面路由', async () => {
    lab = await startLab()
    expect(lab.crossOrigin).not.toBe(lab.origin)
    expect(LAB_SCENARIO_LIST.map(s => s.id)).toEqual([
      'virtual-list',
      'detached-portal',
      'cross-origin-iframe',
      'shadow-dom',
      'network-faults',
    ])
    const index = await fetch(`${lab.origin}/lab/scenarios`)
    expect(index.status).toBe(200)
    expect(await index.text()).toContain(lab.crossOrigin)
    const meta = await (await fetch(`${lab.origin}/lab/scenarios.json`)).json() as { crossOrigin: string; scenarios: unknown[] }
    expect(meta.crossOrigin).toBe(lab.crossOrigin)
    expect(meta.scenarios).toHaveLength(5)

    for (const s of LAB_SCENARIO_LIST) {
      const res = await fetch(`${lab.origin}${s.path}`)
      expect(res.status, s.path).toBe(200)
      const html = await res.text()
      expect(html, s.path).toContain(s.title)
    }

    // 冻结的 SPA 回落路由仍返回原版 page.html
    const spa = await fetch(`${lab.origin}/lab/next`)
    expect(await spa.text()).toContain('id="spa-view"')
  })

  it('跨源副服独立计数并汇总到主服 scenariosState', async () => {
    lab = await startLab()
    const frameHtml = await (await fetch(`${lab.crossOrigin}/frame`)).text()
    expect(frameHtml).toContain('id="frame-confirm"')
    await fetch(`${lab.crossOrigin}/api/frame-click`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: '确认', page: 'frame', isTrusted: true }),
    })
    await fetch(`${lab.origin}/api/scenarios/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scenario: 'cross-origin-iframe', action: 'parent-click', isTrusted: true }),
    })
    const state = await (await fetch(`${lab.origin}/api/scenarios/state`)).json() as ReturnType<LabServer['scenariosState']>
    expect(state.crossOrigin.frameLoads).toBe(1)
    expect(state.crossOrigin.parentClicks).toBe(1)
    expect(state.crossOrigin.frameClicks).toEqual([{ label: '确认', page: 'frame', isTrusted: true }])

    await fetch(`${lab.origin}/api/scenarios/reset?case=cross-origin-iframe`, { method: 'POST' })
    expect(lab.scenariosState().crossOrigin.frameLoads).toBe(0)
    expect(lab.scenariosState().crossOrigin.frameClicks).toEqual([])
  })

  it('虚拟列表、Detached Portal 与 Shadow DOM 事件按场景准确归档', async () => {
    lab = await startLab()
    for (const payload of [
      { scenario: 'virtual-list', action: 'confirm', itemId: 'A-item-0120', rowSlot: 0, isTrusted: true },
      { scenario: 'detached-portal', action: 'open', mountId: 1 },
      { scenario: 'detached-portal', action: 'confirm', channel: 'alpha', mountId: 1, isTrusted: true },
      { scenario: 'shadow-dom', action: 'click', source: 'closed-shadow', label: '封闭影子按钮', isTrusted: true },
      { scenario: 'shadow-dom', action: 'input', source: 'open-shadow', value: 'hi' },
    ]) {
      const r = await fetch(`${lab.origin}/api/scenarios/event`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(r.status).toBe(200)
    }
    const st = lab.scenariosState()
    expect(st.virtualList.confirms).toEqual([{ itemId: 'A-item-0120', rowSlot: 0, isTrusted: true }])
    expect(st.portal.opens).toBe(1)
    expect(st.portal.confirms).toEqual([{ channel: 'alpha', mountId: 1, isTrusted: true }])
    expect(st.shadowDom.clicks).toEqual([{ source: 'closed-shadow', label: '封闭影子按钮', isTrusted: true }])
    expect(st.shadowDom.inputs).toEqual([{ source: 'open-shadow', value: 'hi' }])

    lab.reset('shadow-dom')
    expect(lab.scenariosState().shadowDom.clicks).toEqual([])
    expect(lab.scenariosState().portal.opens).toBe(1)
  })

  it('慢网/断连端点覆盖延迟、半截断流、RST、503 抖动恢复、分块流、大响应与幂等去重', async () => {
    lab = await startLab()

    const slow = await (await fetch(`${lab.origin}/api/net/slow?ms=30`)).json() as { ms: number; slow: number }
    expect(slow).toMatchObject({ ms: 30, slow: 1 })

    const f1 = await fetch(`${lab.origin}/api/net/flaky?key=t1&fail=2`)
    const f2 = await fetch(`${lab.origin}/api/net/flaky?key=t1&fail=2`)
    const f3 = await fetch(`${lab.origin}/api/net/flaky?key=t1&fail=2`)
    expect([f1.status, f2.status, f3.status]).toEqual([503, 503, 200])

    const chunked = await (await fetch(`${lab.origin}/api/net/chunked?chunks=3&interval=0`)).text()
    expect(chunked).toBe('chunk-1;chunk-2;chunk-3;done')

    const large = await (await fetch(`${lab.origin}/api/net/large?bytes=4096`)).text()
    expect(large.length).toBe(4096)
    expect(large.endsWith('-END')).toBe(true)

    const i1 = await (await fetch(`${lab.origin}/api/net/idempotent`, { method: 'POST', headers: { 'idempotency-key': 'k1' } })).json() as { duplicate: boolean; hits: number }
    const i2 = await (await fetch(`${lab.origin}/api/net/idempotent`, { method: 'POST', headers: { 'idempotency-key': 'k1' } })).json() as { duplicate: boolean; hits: number }
    expect([i1.duplicate, i2.duplicate, i2.hits]).toEqual([false, true, 2])

    await expect(fetch(`${lab.origin}/api/net/drop`).then(r => r.text())).rejects.toThrow()
    await expect(fetch(`${lab.origin}/api/net/reset`).then(r => r.text())).rejects.toThrow()

    const st = lab.scenariosState().network
    expect(st.drops).toBe(1)
    expect(st.resets).toBe(1)
    expect(st.flakyFailures.t1).toBe(2)
    expect(st.flakySuccesses.t1).toBe(1)
    expect(st.idempotentByKey.k1).toBe(2)
  })
})
