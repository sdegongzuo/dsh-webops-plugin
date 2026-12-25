const { contextBridge, ipcRenderer } = require('electron')


let latest = []

let latestNavState = { url: '', canGoBack: false, canForward: false }

let latestControlState = { tabId: '', holder: 'agent' }
let latestDownloadState = { open: false, status: 'idle' }
let latestHistoryState = { open: false, items: [], closedTabs: [], total: 0, closedCount: 0, search: '', actor: 'all', activeIsHuman: false }
let latestUrlSuggestState = { open: false, query: '', items: [], selectedIndex: -1 }
let latestGatewayState = { enabled: false, connected: false, bootId: '', seq: 0, running: 0, maxHistory: 500, truncated: false, updatedAt: 0, events: [], attribution: {} }
let latestAnnotateState = { tabId: '', mode: 'idle', count: 0, delivery: 'composer', disabled: false, toast: '' }

contextBridge.exposeInMainWorld('dshTabBar', {
  onTabs: (listener) => {
    const handler = (_event, tabs) => {
      latest = tabs
      listener(tabs)
    }
    ipcRenderer.on('dsh-tabs', handler)
    listener(latest)
    return () => { ipcRenderer.removeListener('dsh-tabs', handler) }
  },
  select: (id) => { ipcRenderer.send('dsh-tab-select', id) },
  close: (id) => { ipcRenderer.send('dsh-tab-close', id) },
  create: () => { ipcRenderer.send('dsh-tab-create') },
  nav: (action, url) => { ipcRenderer.send('dsh-nav', { action, url }) },
  videoDownload: (action, payload) => { ipcRenderer.send('dsh-video-download', action, payload) },
  onVideoDownloadState: (listener) => {
    const handler = (_event, state) => {
      latestDownloadState = state
      listener(state)
    }
    ipcRenderer.on('dsh-video-download-state', handler)
    listener(latestDownloadState)
    return () => { ipcRenderer.removeListener('dsh-video-download-state', handler) }
  },
  history: (action, payload) => { ipcRenderer.send('dsh-history', action, payload) },
  onHistoryState: (listener) => {
    const handler = (_event, state) => {
      latestHistoryState = state
      listener(state)
    }
    ipcRenderer.on('dsh-history-state', handler)
    listener(latestHistoryState)
    return () => { ipcRenderer.removeListener('dsh-history-state', handler) }
  },
  urlSuggest: (action, payload) => { ipcRenderer.send('dsh-url-suggest', action, payload) },
  onUrlSuggestState: (listener) => {
    const handler = (_event, state) => {
      latestUrlSuggestState = state
      listener(state)
    }
    ipcRenderer.on('dsh-url-suggest-state', handler)
    listener(latestUrlSuggestState)
    return () => { ipcRenderer.removeListener('dsh-url-suggest-state', handler) }
  },
  onNavState: (listener) => {
    const handler = (_event, state) => {
      latestNavState = state
      listener(state)
    }
    ipcRenderer.on('dsh-nav-state', handler)
    listener(latestNavState)
    return () => { ipcRenderer.removeListener('dsh-nav-state', handler) }
  },
  control: (action, tabId) => { ipcRenderer.send('dsh-control', { action, tabId }) },
  annotate: (action, tabId) => { ipcRenderer.send('dsh-annotate', { action, tabId }) },
  onAnnotateState: (listener) => {
    const handler = (_event, state) => {
      latestAnnotateState = state
      listener(state)
    }
    ipcRenderer.on('dsh-annotate-state', handler)
    listener(latestAnnotateState)
    return () => { ipcRenderer.removeListener('dsh-annotate-state', handler) }
  },
  onControlState: (listener) => {
    const handler = (_event, state) => {
      latestControlState = state
      listener(state)
    }
    ipcRenderer.on('dsh-control-state', handler)
    listener(latestControlState)
    return () => { ipcRenderer.removeListener('dsh-control-state', handler) }
  },
  gatewayOpen: () => { ipcRenderer.send('dsh-gateway-open') },
  gatewayBack: () => { ipcRenderer.send('dsh-gateway-back') },
  gatewaySelectTab: (tabId) => { ipcRenderer.send('dsh-gateway-select-tab', tabId) },
  gatewayToggle: (enabled) => { ipcRenderer.send('dsh-gateway-toggle', { enabled: enabled === true }) },
  gatewayRead: () => ipcRenderer.invoke('dsh-gateway-read'),
  onElicitation: (listener) => {
    const handler = (_event, prompt) => { listener(prompt ?? null) }
    ipcRenderer.on('dsh-elicitation-state', handler)
    return () => { ipcRenderer.removeListener('dsh-elicitation-state', handler) }
  },
  elicitationAction: (id, action) => { ipcRenderer.send('dsh-elicitation-action', { id, action }) },
  onGatewayState: (listener) => {
    const handler = (_event, state) => {
      latestGatewayState = state
      listener(state)
    }
    ipcRenderer.on('dsh-gateway-state', handler)
    listener(latestGatewayState)
    return () => { ipcRenderer.removeListener('dsh-gateway-state', handler) }
  },
})
