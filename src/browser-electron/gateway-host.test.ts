import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const hostDir = path.resolve(process.cwd(), 'src', 'browser-electron')
const { createGatewayHost, sanitizeState } = require(path.join(hostDir, 'gateway-host.cjs')) as {
  createGatewayHost: (deps: Record<string, unknown>) => {
    setState: (raw: unknown) => void
    sendGatewayState: () => void
    getState: () => { available: boolean; connected: boolean; enabled: boolean; lockedByEnv: boolean; busy: boolean; instanceId: string; error?: string; updatedAt: number; events: unknown[]; attribution: Record<string, unknown>; seq: number; running: number }
    isAvailable: () => boolean
    isEnabled: () => boolean
  }
  sanitizeState: (raw: unknown) => { enabled: boolean; connected: boolean; events: Record<string, unknown>[]; attribution: Record<string, { source: string; sessionShort: string }>; updatedAt: number }
}

function harness() {
  const handlers = new Map<string, (event: Record<string, unknown>) => unknown>()
  const listeners = new Map<string, (event: Record<string, unknown>) => void>()
  const sent: { ch: string; payload: Record<string, unknown> }[] = []
  const tabBarWc = { isDestroyed: () => false, send: (ch: string, payload: Record<string, unknown>) => sent.push({ ch, payload }) }
  const gatewayWc = { isDestroyed: () => false, send: (ch: string, payload: Record<string, unknown>) => sent.push({ ch, payload }) }
  let gatewayOpen = false
  let returns = 0
  const selectedTabs: string[] = []
  const toggles: boolean[] = []
  const host = createGatewayHost({
    ipcMain: {
      handle: (ch: string, fn: (event: Record<string, unknown>) => unknown) => handlers.set(ch, fn),
      on: (ch: string, fn: (...args: any[]) => void) => listeners.set(ch, fn as (event: Record<string, unknown>) => void),
    },
    getTabBar: () => ({ webContents: tabBarWc }),
    getActiveTab: () => ({ isGatewayTab: gatewayOpen }),
    getGatewayTab: () => gatewayOpen ? { view: { webContents: gatewayWc } } : undefined,
    openGatewayTab: () => { gatewayOpen = true },
    closeGatewayTab: () => { gatewayOpen = false },
    returnFromGatewayTab: () => { returns += 1 },
    selectTab: (tabId: string) => { selectedTabs.push(tabId) },
    onToggleGateway: (enabled: boolean) => { toggles.push(enabled) },
    controlState: () => ({ holder: 'agent' }),
  })
  return { host, handlers, listeners, sent, tabBarWc, gatewayWc, isGatewayOpen: () => gatewayOpen, returns: () => returns, selectedTabs, toggles, setGatewayOpen: (value: boolean) => { gatewayOpen = value } }
}

const sample = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  bootId: 'boot-1',
  seq: 3,
  running: 1,
  maxHistory: 500,
  truncated: false,
  updatedAt: 1_700_000_000_000,
  events: [
    { bootId: 'boot-1', seq: 1, requestId: 'req-1', source: 'CLI', sessionShort: 'ABC', tab: 't3', tool: 'webpage_execute', intent: '批量采集表格', time: 100, status: 'success', durationMs: 42, token: 'must-not-leak' },
    { bootId: 'boot-1', seq: 2, requestId: 'req-2', source: 'MCP', sessionShort: 'XYZ', tab: '-', tool: 'webpage_wait', time: 200, status: 'running' },
  ],
  attribution: { t3: { source: 'CLI', sessionShort: 'ABC' }, '../bad': { source: 'evil', sessionShort: 'X' }, t4: null },
  token: 'discovery-secret',
  ...overrides,
})

afterEach(() => { vi.useRealTimers() })

describe('gateway host bridge', () => {
  it('sanitizes state, keeps events, and flips to disconnected after 6s without pushing', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const h = harness()
    h.setGatewayOpen(true)
    h.host.setState(sample())
    let view = h.host.getState()
    expect(view.enabled).toBe(true)
    expect(view.connected).toBe(true)
    expect(view.events).toHaveLength(2)
    expect(view.events[0]).not.toHaveProperty('token')
    expect(view.events[0]).toMatchObject({ intent: '批量采集表格' })
    expect(view.attribution).toEqual({ t3: { source: 'CLI', sessionShort: 'ABC' } })
    const last = h.sent.filter(x => x.ch === 'dsh-gateway-state').at(-1)
    expect(last?.payload.connected).toBe(true)
    expect(last?.payload).not.toHaveProperty('token')
    vi.advanceTimersByTime(5_999)
    expect(h.host.getState().connected).toBe(true)
    vi.advanceTimersByTime(1)
    view = h.host.getState()
    expect(view.connected).toBe(false)
    expect(view.updatedAt).toBe(1_700_000_000_000)
    expect(view.events).toHaveLength(2)
    const offline = h.sent.filter(x => x.ch === 'dsh-gateway-state').at(-1)
    expect(offline?.payload.connected).toBe(false)
    // 新推送恢复连接并重新计时。
    h.host.setState(sample({ seq: 4, updatedAt: 1_700_000_010_000 }))
    expect(h.host.getState().connected).toBe(true)
    vi.advanceTimersByTime(5_000)
    expect(h.host.getState().connected).toBe(true)
  })

  it('closes the internal tab when disabled and limits untrusted IPC access', () => {
    const h = harness()
    h.setGatewayOpen(true)
    h.host.setState(sample({ enabled: false }))
    expect(h.isGatewayOpen()).toBe(false)
    expect(h.host.getState().enabled).toBe(false)
    h.setGatewayOpen(true)
    h.host.setState(sample())
    const read = h.handlers.get('dsh-gateway-read')!
    const trustedFrame = { url: pathToFileURL(path.join(hostDir, 'gateway-panel.html')).href }
    // 普通网页/其他 webContents 读不到记录。
    expect(read({ sender: h.tabBarWc, senderFrame: { url: 'https://example.com/' } })).toMatchObject({ enabled: false, events: [] })
    expect(read({ sender: h.gatewayWc, senderFrame: { url: 'file:///evil.html' } })).toMatchObject({ enabled: false, events: [] })
    expect(read({ sender: h.gatewayWc, senderFrame: trustedFrame })).toMatchObject({ enabled: true, seq: 3 })
    // 只有可信工具栏能打开，只有可信内部页能返回。
    const open = h.listeners.get('dsh-gateway-open')!
    const back = h.listeners.get('dsh-gateway-back')!
    h.setGatewayOpen(false)
    open({ sender: h.gatewayWc, senderFrame: { url: 'https://example.com/' } })
    expect(h.isGatewayOpen()).toBe(false)
    open({ sender: h.tabBarWc, senderFrame: { url: pathToFileURL(path.join(hostDir, 'tabbar.html')).href } })
    expect(h.isGatewayOpen()).toBe(true)
    back({ sender: h.gatewayWc, senderFrame: { url: 'https://example.com/' } })
    expect(h.returns()).toBe(0)
    back({ sender: h.gatewayWc, senderFrame: trustedFrame })
    expect(h.returns()).toBe(1)
    // 只有可信内部页且 tabId 符合 /^t[0-9]+$/ 才能跳转标签。
    const select = h.listeners.get('dsh-gateway-select-tab') as (event: Record<string, unknown>, tabId: unknown) => void
    select({ sender: h.gatewayWc, senderFrame: { url: 'https://example.com/' } }, 't3')
    select({ sender: h.gatewayWc, senderFrame: trustedFrame }, '../bad')
    select({ sender: h.gatewayWc, senderFrame: trustedFrame }, 't-1')
    select({ sender: h.gatewayWc, senderFrame: trustedFrame }, 't3')
    expect(h.selectedTabs).toEqual(['t3'])
  })

  it('normalizes malformed raw state without throwing', () => {
    const cleaned = sanitizeState({ enabled: 'yes', events: 'bad', attribution: [] })
    expect(cleaned.enabled).toBe(false)
    expect(cleaned.connected).toBe(false)
    expect(cleaned.events).toEqual([])
    expect(cleaned.attribution).toEqual({})
  })

  it('skips redundant IPC broadcasts when state signature is unchanged while resetting watchdog', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const h = harness()
    h.setGatewayOpen(true)
    h.host.setState(sample())
    const initialCount = h.sent.length
    expect(initialCount).toBeGreaterThan(0)
    // 连续推送相同内容仅续期看门狗，不重复广播 IPC。
    vi.advanceTimersByTime(3_000)
    h.host.setState(sample({ updatedAt: 1_700_000_003_000 }))
    expect(h.sent.length).toBe(initialCount)
    vi.advanceTimersByTime(5_999)
    expect(h.host.getState().connected).toBe(true)
    // 一旦发生断连，即使后续恢复推送相同内容也要立即重新广播 connected=true。
    vi.advanceTimersByTime(1)
    expect(h.host.getState().connected).toBe(false)
    const offlineCount = h.sent.length
    h.host.setState(sample({ updatedAt: 1_700_000_009_000 }))
    expect(h.sent.length).toBeGreaterThan(offlineCount)
    expect(h.host.getState().connected).toBe(true)
  })

  it('keeps the panel open when available but paused and gates dsh-gateway-toggle IPC', () => {
    const h = harness()
    const trustedFrame = { url: pathToFileURL(path.join(hostDir, 'gateway-panel.html')).href }
    const tabBarFrame = { url: pathToFileURL(path.join(hostDir, 'tabbar.html')).href }
    h.setGatewayOpen(true)
    h.host.setState(sample({ available: true, enabled: false, running: 0, instanceId: 'portable-test', attribution: {} }))
    expect(h.isGatewayOpen()).toBe(true)
    expect(h.host.isAvailable()).toBe(true)
    expect(h.host.isEnabled()).toBe(false)
    expect(h.host.getState()).toMatchObject({ available: true, enabled: false, connected: false, instanceId: 'portable-test' })

    const open = h.listeners.get('dsh-gateway-open')!
    h.setGatewayOpen(false)
    open({ sender: h.tabBarWc, senderFrame: tabBarFrame })
    expect(h.isGatewayOpen()).toBe(true)

    const toggle = h.listeners.get('dsh-gateway-toggle') as (event: Record<string, unknown>, payload: unknown) => void
    toggle({ sender: h.gatewayWc, senderFrame: { url: 'https://example.com/' } }, { enabled: true })
    toggle({ sender: h.tabBarWc, senderFrame: tabBarFrame }, { enabled: true })
    toggle({ sender: h.gatewayWc, senderFrame: trustedFrame }, { enabled: 'yes' })
    toggle({ sender: h.gatewayWc, senderFrame: trustedFrame }, { enabled: true })
    expect(h.toggles).toEqual([true])

    // 不可用时禁止切换并关闭内部页。
    h.host.setState(sample({ available: false, enabled: false }))
    expect(h.isGatewayOpen()).toBe(false)
    h.setGatewayOpen(true)
    toggle({ sender: h.gatewayWc, senderFrame: trustedFrame }, { enabled: true })
    expect(h.toggles).toEqual([true])
  })
})
