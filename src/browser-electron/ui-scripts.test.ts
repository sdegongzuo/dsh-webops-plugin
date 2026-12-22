import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const hostDir = path.resolve(process.cwd(), 'src', 'browser-electron')
const { createGatewayHost } = require(path.join(hostDir, 'gateway-host.cjs')) as {
  createGatewayHost: (deps: Record<string, unknown>) => {
    setState: (raw: unknown) => void
    heartbeat: () => void
    getState: () => { connected: boolean; enabled: boolean }
  }
}

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = []
  const pattern = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/giu
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) !== null) {
    const body = match[1]?.trim() ?? ''
    if (body.length > 0) scripts.push(body)
  }
  return scripts
}

afterEach(() => { vi.useRealTimers() })

describe('browser-electron UI scripts & lightweight heartbeat', () => {
  it('parses all inline scripts in gateway-panel.html and tabbar.html without syntax errors', () => {
    for (const file of ['gateway-panel.html', 'tabbar.html']) {
      const html = readFileSync(path.join(hostDir, file), 'utf8')
      const scripts = extractInlineScripts(html)
      expect(scripts.length).toBeGreaterThan(0)
      scripts.forEach((code, index) => {
        expect(() => new vm.Script(code, { filename: `${file}#script-${String(index)}` })).not.toThrow()
      })
    }
    const panelHtml = readFileSync(path.join(hostDir, 'gateway-panel.html'), 'utf8')
    expect(panelHtml).toContain('dsh-gateway-panel-prefs-v1')
    expect(panelHtml).toContain('gatewaySelectTab')
    expect(panelHtml).not.toMatch(/innerHTML\s*=\s*.*event\./u)
  })

  it('resets disconnect watchdog via lightweight heartbeat without redundant IPC broadcasts', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const sent: { ch: string; payload: Record<string, unknown> }[] = []
    const wc = { isDestroyed: () => false, send: (ch: string, payload: Record<string, unknown>) => sent.push({ ch, payload }) }
    const host = createGatewayHost({
      ipcMain: { handle: () => undefined, on: () => undefined },
      getTabBar: () => ({ webContents: wc }),
      getActiveTab: () => ({ isGatewayTab: true }),
      getGatewayTab: () => ({ view: { webContents: wc } }),
      openGatewayTab: () => undefined,
      closeGatewayTab: () => undefined,
      returnFromGatewayTab: () => undefined,
      selectTab: () => undefined,
      controlState: () => ({ holder: 'agent' }),
    })
    host.setState({ enabled: true, bootId: 'b1', seq: 1, running: 0, maxHistory: 500, truncated: false, updatedAt: 1, events: [], attribution: {} })
    const afterInitial = sent.length
    vi.advanceTimersByTime(4_000)
    host.heartbeat()
    expect(sent.length).toBe(afterInitial)
    vi.advanceTimersByTime(5_999)
    expect(host.getState().connected).toBe(true)
    vi.advanceTimersByTime(1)
    expect(host.getState().connected).toBe(false)
    const afterOffline = sent.length
    host.heartbeat()
    expect(host.getState().connected).toBe(true)
    expect(sent.length).toBeGreaterThan(afterOffline)
  })
})
