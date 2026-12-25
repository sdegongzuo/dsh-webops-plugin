const path = require('node:path')
const { pathToFileURL } = require('node:url')

const GATEWAY_PANEL_FILE = path.join(__dirname, 'gateway-panel.html')
const GATEWAY_TAB_URL = 'dsh://gateway'
const DISCONNECT_AFTER_MS = 6000

function emptyState() {
  return {
    available: false,
    enabled: false,
    connected: false,
    lockedByEnv: false,
    busy: false,
    instanceId: '',
    bootId: '',
    seq: 0,
    running: 0,
    maxHistory: 500,
    truncated: false,
    updatedAt: 0,
    events: [],
    attribution: {},
    lastPushAt: 0,
  }
}

function text(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function optionalText(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : undefined
}

function sanitizeEvent(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const status = ['running', 'success', 'error', 'human_takeover', 'unknown'].includes(raw.status) ? raw.status : 'unknown'
  const dispatchState = ['not_dispatched', 'dispatched', 'unknown'].includes(raw.dispatchState) ? raw.dispatchState : undefined
  const event = {
    bootId: text(raw.bootId, 64),
    seq: Number.isFinite(raw.seq) ? Math.floor(raw.seq) : 0,
    requestId: text(raw.requestId, 128),
    source: text(raw.source, 32),
    sessionShort: text(raw.sessionShort, 8),
    tab: text(raw.tab, 16) || '-',
    tool: text(raw.tool, 48),
    time: Number.isFinite(raw.time) ? raw.time : 0,
    status,
  }
  if (Number.isFinite(raw.finishedAt)) event.finishedAt = raw.finishedAt
  if (Number.isFinite(raw.durationMs)) event.durationMs = raw.durationMs
  if (dispatchState !== undefined) event.dispatchState = dispatchState
  for (const key of ['summary', 'url', 'intent', 'errorCode', 'errorMessage', 'recovery', 'executeState']) {
    const value = optionalText(raw[key], 400)
    if (value !== undefined) event[key] = value
  }
  return event
}

function sanitizeState(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyState()
  const attribution = {}
  if (raw.attribution !== null && typeof raw.attribution === 'object' && !Array.isArray(raw.attribution)) {
    for (const [key, value] of Object.entries(raw.attribution).slice(0, 256)) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) continue
      if (value === null || typeof value !== 'object') continue
      attribution[key] = { source: text(value.source, 32), sessionShort: text(value.sessionShort, 8) }
    }
  }
  const events = Array.isArray(raw.events) ? raw.events.slice(0, 600).map(sanitizeEvent).filter(Boolean) : []
  const enabled = raw.enabled === true
  const available = typeof raw.available === 'boolean' ? raw.available : enabled
  const out = {
    available,
    enabled,
    connected: enabled,
    lockedByEnv: raw.lockedByEnv === true,
    busy: raw.busy === true,
    instanceId: text(raw.instanceId, 64),
    bootId: text(raw.bootId, 64),
    seq: Number.isFinite(raw.seq) ? Math.floor(raw.seq) : 0,
    running: Number.isFinite(raw.running) ? Math.max(0, Math.floor(raw.running)) : 0,
    maxHistory: Number.isFinite(raw.maxHistory) ? Math.max(0, Math.floor(raw.maxHistory)) : 500,
    truncated: raw.truncated === true,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    events,
    attribution,
    lastPushAt: Date.now(),
  }
  const err = optionalText(raw.error, 400)
  if (err !== undefined && err !== '') out.error = err
  return out
}

function createGatewayHost(deps) {
  const { ipcMain, getTabBar, getActiveTab, getGatewayTab, openGatewayTab, closeGatewayTab, returnFromGatewayTab, selectTab, onToggleGateway, controlState, onAttributionChanged } = deps
  let state = emptyState()
  let disconnectTimer

  function currentView() {
    const connected = state.enabled && state.connected && Date.now() - state.lastPushAt < DISCONNECT_AFTER_MS
    const out = {
      available: state.available,
      enabled: state.enabled,
      connected,
      lockedByEnv: state.lockedByEnv,
      busy: state.busy,
      instanceId: state.instanceId,
      bootId: state.bootId,
      seq: state.seq,
      running: state.running,
      maxHistory: state.maxHistory,
      truncated: state.truncated,
      updatedAt: state.updatedAt,
      events: state.events,
      attribution: state.attribution,
    }
    if (state.error !== undefined) out.error = state.error
    return out
  }

  function sendGatewayState() {
    const tab = getGatewayTab()
    const wc = tab?.view?.webContents
    if (wc && !wc.isDestroyed()) wc.send('dsh-gateway-state', currentView())
  }

  function broadcastTabBar() {
    const tabBar = getTabBar()
    if (!tabBar || !tabBar.webContents || tabBar.webContents.isDestroyed()) return
    tabBar.webContents.send('dsh-gateway-state', {
      available: state.available,
      enabled: state.enabled,
      running: state.running,
      open: Boolean(getActiveTab?.()?.isGatewayTab),
    })
    if (state.enabled) tabBar.webContents.send('dsh-control-state', controlState())
  }

  function stateSignature(view) {
    const first = view.events[0]
    const last = view.events[view.events.length - 1]
    return JSON.stringify([
      view.available,
      view.enabled,
      view.lockedByEnv,
      view.busy,
      view.instanceId,
      view.error ?? '',
      view.bootId,
      view.seq,
      view.running,
      view.truncated,
      view.events.length,
      first?.seq ?? 0,
      first?.status ?? '',
      last?.seq ?? 0,
      last?.status ?? '',
      view.attribution,
    ])
  }

  let lastSignature = stateSignature(state)

  function armDisconnectTimer() {
    if (disconnectTimer !== undefined) clearTimeout(disconnectTimer)
    disconnectTimer = undefined
    if (!state.enabled) return
    disconnectTimer = setTimeout(() => {
      disconnectTimer = undefined
      state.connected = false
      sendGatewayState()
    }, DISCONNECT_AFTER_MS)
    disconnectTimer.unref?.()
  }

  function setState(raw) {
    const wasConnected = state.connected
    const next = sanitizeState(raw)
    const nextSignature = stateSignature(next)
    const changed = nextSignature !== lastSignature || (next.enabled && !wasConnected)
    if (changed) {
      state = next
      lastSignature = nextSignature
    } else if (next.enabled) {
      state.connected = true
      state.lastPushAt = next.lastPushAt
    } else {
      state.lastPushAt = next.lastPushAt
    }
    armDisconnectTimer()
    if (!changed) return
    if (!state.available) closeGatewayTab()
    broadcastTabBar()
    onAttributionChanged?.()
    sendGatewayState()
  }

  function heartbeat() {
    if (!state.enabled) return
    const wasConnected = state.connected
    state.connected = true
    state.lastPushAt = Date.now()
    armDisconnectTimer()
    if (!wasConnected) sendGatewayState()
  }

  function trusted(event, file) {
    const frameUrl = event.senderFrame?.url ?? ''
    const expected = pathToFileURL(file).href
    return frameUrl === expected || frameUrl.startsWith(expected + '?')
  }

  function senderIsGatewayTab(event) {
    const tab = getGatewayTab()
    const wc = tab?.view?.webContents
    return Boolean(wc && !wc.isDestroyed() && event.sender === wc)
  }

  ipcMain.handle('dsh-gateway-read', (event) => {
    if (!senderIsGatewayTab(event) || !trusted(event, GATEWAY_PANEL_FILE)) return emptyState()
    return currentView()
  })
  ipcMain.on('dsh-gateway-open', (event) => {
    const tabBar = getTabBar()
    if (!tabBar || !tabBar.webContents || event.sender !== tabBar.webContents || !trusted(event, path.join(__dirname, 'tabbar.html'))) return
    if (!state.available) return
    openGatewayTab()
  })
  ipcMain.on('dsh-gateway-back', (event) => {
    if (!senderIsGatewayTab(event) || !trusted(event, GATEWAY_PANEL_FILE)) return
    returnFromGatewayTab()
  })
  ipcMain.on('dsh-gateway-select-tab', (event, rawTabId) => {
    if (!senderIsGatewayTab(event) || !trusted(event, GATEWAY_PANEL_FILE)) return
    if (typeof rawTabId !== 'string' || !/^t[0-9]+$/u.test(rawTabId)) return
    selectTab?.(rawTabId)
  })
  ipcMain.on('dsh-gateway-toggle', (event, payload) => {
    if (!senderIsGatewayTab(event) || !trusted(event, GATEWAY_PANEL_FILE)) return
    if (!state.available) return
    if (payload === null || typeof payload !== 'object' || typeof payload.enabled !== 'boolean') return
    onToggleGateway?.(payload.enabled)
  })

  return {
    setState,
    heartbeat,
    sendGatewayState,
    broadcastTabBar,
    getState: currentView,
    getAttribution: tabId => state.enabled && state.attribution[tabId] !== undefined ? state.attribution[tabId] : undefined,
    isEnabled: () => state.enabled,
    isAvailable: () => state.available,
  }
}

module.exports = { createGatewayHost, sanitizeState, GATEWAY_PANEL_FILE, GATEWAY_TAB_URL }
