import { describe, expect, it } from 'vitest'
import { classifyFault, createProbeGate, decideRebind, formatRuntimeCheck, presentFacts } from './runtime-check.ts'

describe('runtime check', () => {
  it('只留下已知事实，未知标未测，并且不带地址、正文、截图或本机路径', () => {
    const report = presentFacts({
      instance: 'electron',
      backend: 'electron',
      ownedTabs: 2,
      humanHeld: 1,
      window: 'hidden',
      queue: { queued: 1, blocked: false, activeWrite: false },
      bridge: 'up',
      download: 'manager',
      capabilities: { cdp: 'ok', page: 'ok' },
      url: 'https://user:secret@example.com/private?token=1',
      title: 'inbox',
      body: 'page body',
      screenshot: 'png-bytes',
      path: 'C:\\Users\\me\\secret.txt',
    })
    const text = formatRuntimeCheck(report)
    expect(report.kind).toBe('runtime-check')
    expect(report.facts.instance).toBe('electron')
    expect(report.facts.ownership).toBe('owned=2')
    expect(report.facts.humanHold).toBe('human=1')
    expect(report.facts.visibility).toBe('hidden')
    expect(report.facts.queue).toBe('queued=1 blocked=no write=no')
    expect(report.facts.cdp).toBe('ok')
    expect(report.facts.ax).toBe('未测')
    expect(report.facts.screenshot).toBe('未测')
    expect(report.facts.network).toBe('未测')
    expect(text).not.toContain('secret')
    expect(text).not.toContain('example.com')
    expect(text).not.toContain('page body')
    expect(text).not.toContain('png-bytes')
    expect(text).not.toContain('Users')
    expect(text).toContain('不自动关闭标签')
    expect(text).toContain('不重放写操作')
  })

  it('按症状词区分故障，认不出的词不升成故障', () => {
    expect(classifyFault('renderer gone')).toBe('renderer_crash')
    expect(classifyFault('main thread unresponsive')).toBe('main_thread')
    expect(classifyFault('javascript dialog')).toBe('js_dialog')
    expect(classifyFault('slow load')).toBe('slow_load')
    expect(classifyFault('unknown tab')).toBe('target_destroyed')
    expect(classifyFault('debugger detached')).toBe('disconnected')
    expect(classifyFault('host exit')).toBe('host_exit')
    expect(classifyFault('C:\\Users\\me\\page timed out')).toBe('slow_load')
    expect(classifyFault('something else')).toBeUndefined()
    expect(presentFacts({ window: 'destroyed' }).fault).toBe('host_exit')
    expect(presentFacts({ symptom: 'renderer gone' }).recovery).toContain('重连后作废不可信引用')
    const mixed = presentFacts({
      tabProbes: [{ cdp: 'failed', page: 'failed', ax: '未测', screenshot: '未测', network: '未测' }, { cdp: 'ok', page: 'ok', ax: 'ok', screenshot: 'ok', network: 'ok' }],
      symptom: 'renderer gone',
      url: 'https://secret.example/a',
    })
    expect(mixed.facts.page).toBe('ok=1 stuck=1')
    expect(mixed.facts.targets).toBe('ok=1 stuck=1')
    expect(mixed.fault).toBeUndefined()
    expect(JSON.stringify(mixed)).not.toContain('secret')
  })

  it('没有受管启动器时不重绑，Electron 和远端地址都不探测本机', () => {
    expect(decideRebind({ backend: 'electron', remote: false, endpoint: 'a', originalEndpoint: 'a' })).toEqual({ action: 'refuse', reason: 'electron-no-rebind' })
    expect(decideRebind({ backend: 'chrome', remote: true, endpoint: 'http://10.0.0.8:9222', originalEndpoint: 'http://10.0.0.8:9222' })).toEqual({ action: 'verify-original', endpoint: 'http://10.0.0.8:9222' })
    expect(decideRebind({ backend: 'chrome', remote: true, endpoint: 'http://127.0.0.1:9222', originalEndpoint: 'http://10.0.0.8:9222' })).toEqual({ action: 'refuse', reason: 'remote-no-local-probe' })
    expect(decideRebind({ backend: 'chrome', remote: false, endpoint: 'http://127.0.0.1:9333', originalEndpoint: 'http://127.0.0.1:9222' })).toEqual({ action: 'refuse', reason: 'explicit-endpoint-keeps-original' })
    expect(decideRebind({ backend: 'chrome', remote: false, endpoint: 'http://localhost:9222', originalEndpoint: 'http://127.0.0.1:9222' })).toEqual({ action: 'verify-original', endpoint: 'http://127.0.0.1:9222' })
    expect(decideRebind({ backend: 'chrome', remote: false, endpoint: 'http://127.0.0.1:9222', originalEndpoint: 'http://127.0.0.1:9222' })).toEqual({ action: 'verify-original', endpoint: 'http://127.0.0.1:9222' })
  })

  it('同一次检查合并，旧代次不覆盖新结果，取消一个调用者不取消探测', async () => {
    let clock = 0
    let started = 0
    let release: (() => void) | undefined
    const gate = createProbeGate({ minIntervalMs: 1000, now: () => clock })
    const request = { instance: 'electron', target: 'host', generation: 2, scope: 'read' as const }
    const work = () => {
      started += 1
      return new Promise<string>(resolve => { release = () => resolve('fresh') })
    }
    const first = gate.run(request, work)
    const second = gate.run(request, work)
    const aborted = new AbortController()
    const third = gate.run(request, work, aborted.signal)
    aborted.abort()
    await expect(third).rejects.toThrow('aborted')
    expect(started).toBe(1)
    release?.()
    await expect(first).resolves.toBe('fresh')
    await expect(second).resolves.toBe('fresh')
    clock = 10
    await expect(gate.run(request, async () => 'again')).resolves.toBe('fresh')
    await expect(gate.run({ ...request, generation: 1 }, async () => 'old')).rejects.toThrow('stale check')
    await expect(gate.run({ ...request, scope: 'write' }, async () => 'write')).resolves.toBe('write')
    await expect(gate.run({ ...request, scope: 'snapshot' }, async () => 'snapshot')).resolves.toBe('snapshot')
    clock = 2000
    await expect(gate.run({ ...request, generation: 3 }, async () => 'newer')).resolves.toBe('newer')
    await expect(gate.run(request, async () => 'late')).rejects.toThrow('stale check')
  })
})
