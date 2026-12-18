import { describe, expect, it } from 'vitest'
import { ElectronBrowserProvider } from './provider.ts'
import { ElectronWindowTransport } from './transport.ts'
import type { TabHostChannel } from './bridge.ts'

describe('runtime diagnose', () => {
  it('桥还没启动时检查不启动窗口宿主', async () => {
    let started = 0
    const transport = new ElectronWindowTransport(
      { electronPath: 'unused', hostScript: 'unused', appMode: false, windowSize: { width: 800, height: 600 } },
      async () => {
        started += 1
        throw new Error('started')
      },
    )
    await expect(transport.diagnoseKnown()).resolves.toBeUndefined()
    expect(started).toBe(0)
    const provider = new ElectronBrowserProvider({}, transport, true)
    const report = await provider.diagnoseRuntime()
    expect(started).toBe(1)
    await provider.diagnoseRuntime()
    expect(started).toBe(1)
    expect(report.kind).toBe('runtime-check')
    expect(report.facts.bridge).toBe('down')
    expect(report.facts.visibility).toBe('未测')
    expect(report.recovery.join('\n')).toContain('没有启动浏览器')
  })

  it('桥已经在时只读取检查，不显示窗口', async () => {
    let shown = 0
    const channel = {
      isClosed: false,
      async diagnose() {
        return {
          instance: 'electron',
          backend: 'electron',
          bridge: 'up',
          window: 'hidden',
          ownedTabs: 1,
          humanHeld: 0,
          generation: 4,
          queue: { queued: 0, blocked: true, activeWrite: false },
          download: 'manager',
          capabilities: { cdp: 'ok', page: 'ok', ax: '未测', screenshot: '未测', network: '未测' },
          url: 'https://secret.example/path',
        }
      },
      async showWindow() { shown += 1 },
      onClose(listener: () => void): () => void {
        void listener
        return () => undefined
      },
    }
    const transport = new ElectronWindowTransport(
      { electronPath: 'unused', hostScript: 'unused', appMode: false, windowSize: { width: 800, height: 600 } },
      async () => channel as unknown as TabHostChannel,
    )
    await transport.version()
    const provider = new ElectronBrowserProvider({}, transport, true)
    const report = await provider.diagnoseRuntime()
    expect(shown).toBe(0)
    expect(report.facts.visibility).toBe('hidden')
    expect(report.facts.queue).toContain('blocked=yes')
    expect(report.facts.cdp).toBe('ok')
    expect(JSON.stringify(report)).not.toContain('secret.example')
  })

  it('点选和重接在桥未启动时不启动宿主', async () => {
    let started = 0
    const transport = new ElectronWindowTransport(
      { electronPath: 'unused', hostScript: 'unused', appMode: false, windowSize: { width: 800, height: 600 } },
      async () => {
        started += 1
        throw new Error('started')
      },
    )
    await expect(transport.pickElement()).resolves.toEqual({ ok: false, reason: 'no-target' })
    await expect(transport.reattachKnown()).resolves.toBe(0)
    expect(started).toBe(0)
  })

  it('桥已在时点选不显示窗口，解析失败也不带坐标', async () => {
    let shown = 0
    let reattached = 0
    const channel = {
      isClosed: false,
      async diagnose() { return {} },
      async showWindow() { shown += 1 },
      async reattach() { reattached += 1; return 1 },
      async pick() { return { ok: true, tabId: 't1', backendNodeId: 9, nodeName: 'BUTTON', x: 12, y: 34 } },
      onClose() { return () => undefined },
      onInputRevoked() { return () => undefined },
    }
    const transport = new ElectronWindowTransport(
      { electronPath: 'unused', hostScript: 'unused', appMode: false, windowSize: { width: 800, height: 600 } },
      async () => channel as unknown as TabHostChannel,
    )
    const provider = new ElectronBrowserProvider({}, transport, true)
    const picked = await provider.pickElement()
    expect(picked).toEqual({ ok: false, reason: 'unmapped' })
    expect(JSON.stringify(picked)).not.toContain('12')
    expect(shown).toBe(0)
    await expect(transport.reattachKnown()).resolves.toBe(1)
    expect(reattached).toBe(1)
    expect(shown).toBe(0)
  })
})
