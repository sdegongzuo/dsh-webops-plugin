const { app, BaseWindow, BrowserWindow, WebContentsView, dialog, ipcMain, Menu, nativeImage, session, shell: systemShell } = require('electron')
const { createActionOverlay } = require('./action-overlay.cjs')
const { configureVideoDownloadTools, getVideoDownloadConfig, readToolSetup, rememberVideoDownloadDirectory } = require('./video-download-config.cjs')
const { createVideoDownloadManager, DRAFT_ID } = require('./video-download-manager.cjs')
const { validateVideoDownloadTools } = require('./video-download-runner.cjs')
const { classifyVideoPage, identifyVideoTarget } = require('./video-download-target.cjs')
const { WindowInputQueue, WRITE_AGENT, WRITE_BG_READ, WRITE_HUMAN } = require('./window-input-queue.cjs')
const { humanBlocksCommand, pickBlocksCommand } = require('./command-guard.cjs')
const { probeTab, describePick } = require('./diagnose-probe.cjs')
const { createBrowserDownloadManager } = require('./browser-download.cjs')
const { createBrowserHistory } = require('./browser-history.cjs')
const { HISTORY_PANEL_FILE, HISTORY_TAB_URL, createHistoryController } = require('./history-controller.cjs')
const { createPromptBridge } = require('./prompt-bridge.cjs')
const { createGatewayHost, GATEWAY_PANEL_FILE, GATEWAY_TAB_URL } = require('./gateway-host.cjs')
const { createHostIdleController } = require('./host-idle.cjs')
const { evaluateMemoryPressure } = require('./memory-pressure.cjs')
const { selectTabsToSleep } = require('./tab-sleeper.cjs')
const net = require('node:net')
const path = require('node:path')
const { constants: fsConstants } = require('node:fs')
const { access, mkdir } = require('node:fs/promises')
const { pathToFileURL } = require('node:url')

let persistenceFlushStarted = false
let persistenceFlushComplete = false
app.on('before-quit', event => {
  idleController.cancel()
  stopBackgroundTimers()
  browserHistory?.flush()
  promptBridge?.close()
  if (persistenceFlushComplete) return
  event.preventDefault()
  if (persistenceFlushStarted) return
  persistenceFlushStarted = true
  void (async () => {
    const shutdownDownloads = downloadManager.shutdown()
    try {
      const defaultSession = session.defaultSession
      defaultSession.flushStorageData()
      await defaultSession.cookies.flushStore()
    } catch (error) {
      process.exitCode = 1
      process.stderr.write(`浏览器会话数据显式落盘失败：${error instanceof Error ? error.message : String(error)}\n`)
    } finally {
      await shutdownDownloads
      persistenceFlushComplete = true
      app.quit()
    }
  })()
})

async function captureScreenshot(entry, params, timeout) {
  if (params.fromSurface === false) return entry.debugger.sendCommand('Page.captureScreenshot', params)
  const background = entry.id !== activeTabId
  if (background) {
    return inputQueue.enqueueWindowWrite(async () => {
      if (tabs.get(entry.id) !== entry || entry.sleeping === true || !entry.view || entry.view.webContents.isDestroyed()) {
        throw Error('元素截图目标标签已关闭或休眠')
      }
      shell.contentView.addChildView(entry.view, 0)
      entry.view.setVisible(true)
      try {
        return await captureBackgroundBody(entry, params, timeout)
      } finally {
        if (entry.view && !entry.view.webContents.isDestroyed()) entry.view.setVisible(entry.id === activeTabId)
      }
    }, { kind: WRITE_BG_READ })
  }
  return captureBackgroundBody(entry, params, timeout)
}

async function captureBackgroundBody(entry, params, timeout) {
  await Promise.race([entry.view.webContents.capturePage(undefined, { stayHidden: false, stayAwake: true }), timeout])
  if (params.clip === undefined) return await Promise.race([entry.debugger.sendCommand('Page.captureScreenshot', params), timeout])
  const zoom = await Promise.race([entry.debugger.sendCommand('Runtime.evaluate', {
    expression: 'window.devicePixelRatio', returnByValue: true,
  }), timeout])
  const ratio = zoom.result?.value
  if (!(typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0)) throw Error('元素截图无法确认设备缩放')
  const { clip, ...fullParams } = params
  const captured = await Promise.race([entry.debugger.sendCommand('Page.captureScreenshot', {
    ...fullParams, captureBeyondViewport: true,
  }), timeout])
  const image = nativeImage.createFromBuffer(Buffer.from(captured.data, 'base64'), { scaleFactor: 1 })
  const size = image.getSize()
  const x = Math.max(0, Math.floor(clip.x * ratio))
  const y = Math.max(0, Math.floor(clip.y * ratio))
  const right = Math.min(size.width, Math.ceil((clip.x + clip.width) * ratio))
  const bottom = Math.min(size.height, Math.ceil((clip.y + clip.height) * ratio))
  if (!(right > x && bottom > y)) throw Error('元素截图范围在页面图像之外')
  return { data: image.crop({ x, y, width: right - x, height: bottom - y }).toPNG().toString('base64') }
}

if (process.platform === 'win32') {
  const disabled = app.commandLine.getSwitchValue('disable-features').split(',').filter(Boolean)
  if (!disabled.includes('CalculateNativeWinOcclusion')) disabled.push('CalculateNativeWinOcclusion')
  app.commandLine.appendSwitch('disable-features', disabled.join(','))
}

const diagnosticPort = process.env.DSH_BROWSER_WINDOW_CDP_PORT
if (diagnosticPort !== undefined) {
  if (!/^\d+$/.test(diagnosticPort) || Number(diagnosticPort) < 1 || Number(diagnosticPort) > 65535) {
    throw new Error('DSH_BROWSER_WINDOW_CDP_PORT 必须是 1–65535 的端口号')
  }
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  app.commandLine.appendSwitch('remote-debugging-port', diagnosticPort)
}

const TAB_STRIP_HEIGHT = 40
const ADDRESS_BAR_HEIGHT = 36
const TAB_BAR_HEIGHT = TAB_STRIP_HEIGHT + ADDRESS_BAR_HEIGHT
const TAB_BAR_FILE = path.join(__dirname, 'tabbar.html')
const DOWNLOAD_PANEL_FILE = path.join(__dirname, 'video-download-panel.html')
const DEVTOOLS_SETTLE_TIMEOUT_MS = 3000
const CDP_COMMAND_TIMEOUT_MS = 30000

function shouldBlockPageInput(holder, input) {
  return holder === 'agent' && (input?.type === 'keyDown' || input?.type === 'char')
}

function shouldBlockEditAction(holder, action) {
  return holder === 'agent' && ['undo', 'redo', 'cut', 'paste'].includes(action)
}

function announce(type) {
  if (process.type !== 'browser') return
  process.stdout.write(`${JSON.stringify({
    type,
    pid: process.pid,
    electron: process.versions.electron,
  })}\n`)
}

announce('host-loaded')

const tabs = new Map()
let shell
let lastSymptom
let pickArmed = false
let pickWait
let pickTimer
let tabBar
let actionOverlay
let gatewayHost
let actionRevision = 0

async function projectAction(entry, params, typing = false) {
  const revision = actionRevision
  if (entry.id !== activeTabId || entry.holder !== 'agent' || actionOverlay === undefined) return
  let timer
  try {
    const probe = typing
      ? entry.debugger.sendCommand('Runtime.callFunctionOn', {
        objectId: params.objectId, returnByValue: true,
        functionDeclaration: 'function(){const r=this.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:innerWidth,height:innerHeight}}',
      })
      : entry.debugger.sendCommand('Runtime.evaluate', {
        expression: '({width:innerWidth,height:innerHeight})', returnByValue: true,
      })
    const result = await Promise.race([probe, new Promise(resolve => { timer = setTimeout(resolve, 200) })])
    const geometry = result?.result?.value
    if (geometry === undefined || revision !== actionRevision || entry.id !== activeTabId || entry.holder !== 'agent') return
    actionOverlay.project(entry.id, typing ? geometry : params,
      typing ? 'typing' : params.type === 'mousePressed' ? 'clicking' : params.type === 'mouseWheel' ? 'scrolling' : 'moving', geometry)
  } catch {  }
  finally { clearTimeout(timer) }
}

function clearAction() {
  actionRevision++
  actionOverlay?.clear()
}
let activeTabId
let sequence = 0
let connection
let downloadPanelOpen = false
let downloadPanel
let downloadPanelHeight
let pickingDirectory = false
let downloadSetup
let downloadSetupNotice
let checkingDownloadTools = false
let selectTarget
let selectWriteActive = false
let startupBaselineMB
let standbySettleTimer
let tabSleepTimer

const LONG_RUN_RECYCLE_MS = 6 * 60 * 60 * 1000
const ELEVATED_STANDBY_EXIT_MS = 2 * 60 * 1000
const STANDBY_ABSOLUTE_HIGH_MB = 700
const STANDBY_DELTA_HIGH_MB = 250
const TAB_SLEEP_SWEEP_MS = 30 * 1000
const UNOWNED_TAB_SLEEP_MS = 2 * 60 * 1000
const WAKE_READY_TIMEOUT_MS = 5 * 1000
const STANDBY_SETTLE_CHECK_MS = 2 * 1000

function stopBackgroundTimers() {
  if (standbySettleTimer !== undefined) {
    clearTimeout(standbySettleTimer)
    standbySettleTimer = undefined
  }
  if (tabSleepTimer !== undefined) {
    clearInterval(tabSleepTimer)
    tabSleepTimer = undefined
  }
}

const inFlightCdpCounts = new Map()

function isTabBusy(tabId) {
  if (inputQueue.current?.tabId === tabId) return true
  if (typeof browserDownloads.hasActive === 'function' && browserDownloads.hasActive(tabId)) return true
  if (promptBridge?.hasPending(tabId) === true) return true
  if ((inFlightCdpCounts.get(tabId) ?? 0) > 0) return true
  return false
}

function sleepTab(entry) {
  if (!entry || entry.sleeping === true || isInternalTab(entry)) return false
  endCapture(entry.id)
  try {
    entry.savedUrl = !entry.view?.webContents?.isDestroyed() ? entry.view.webContents.getURL() : (entry.savedUrl ?? 'about:blank')
    entry.savedTitle = !entry.view?.webContents?.isDestroyed() ? entry.view.webContents.getTitle() : (entry.savedTitle ?? '')
  } catch {
    entry.savedUrl = entry.savedUrl ?? 'about:blank'
    entry.savedTitle = entry.savedTitle ?? ''
  }
  clearTimeout(entry.registrationTimer)
  prompts().cancel(entry.id)
  try {
    if (shell !== undefined && !shell.isDestroyed() && entry.view !== undefined) {
      shell.contentView.removeChildView(entry.view)
    }
  } catch {  }
  try {
    entry.debugger?.removeAllListeners?.()
    if (entry.debuggerAttached) {
      entry.debuggerAttached = false
      entry.debugger.detach()
    }
  } catch {  }
  destroyWebContentsNow(entry.view?.webContents)
  entry.view = undefined
  entry.debugger = undefined
  entry.ready = undefined
  entry.foregroundReady = Promise.resolve()
  entry.sleeping = true
  send({ type: 'event', tabId: entry.id, method: 'Inspector.detached', params: { reason: 'tab-sleeping' } })
  sendTabList()
  logLifecycleMemory('tab-slept', { tabId: entry.id })
  return true
}

function sweepSleepingTabs() {
  if (shell === undefined || shell.isDestroyed()) return 0
  const pressure = evaluateMemoryPressure()
  const gatewayLive = gatewayHost?.isEnabled() === true && gatewayHost.getState().connected === true
  const candidates = selectTabsToSleep(tabs.values(), {
    activeTabId,
    now: Date.now(),
    sleepAfterMs: pressure.tabSleepMs,
    isBusy: isTabBusy,
    ...(gatewayLive ? {
      unownedSleepAfterMs: UNOWNED_TAB_SLEEP_MS,
      isOwned: tabId => Boolean(gatewayHost?.getAttribution(tabId)),
    } : {}),
  })
  let slept = 0
  for (const tabId of candidates) {
    const entry = tabs.get(tabId)
    if (entry !== undefined && sleepTab(entry)) slept += 1
  }
  return slept
}

function startTabSleepSweep() {
  if (tabSleepTimer !== undefined) return
  tabSleepTimer = setInterval(() => { sweepSleepingTabs() }, TAB_SLEEP_SWEEP_MS)
  if (typeof tabSleepTimer.unref === 'function') tabSleepTimer.unref()
}

function resolveIdleExitPolicy() {
  const pressure = evaluateMemoryPressure()
  let bestMs = pressure.standbyExitMs
  let reason = pressure.level === 'normal' ? 'idle-timeout' : `memory-pressure-${pressure.level}`

  const uptimeMs = Math.round(process.uptime() * 1000)
  const needsRecycle = uptimeMs >= LONG_RUN_RECYCLE_MS
  if (needsRecycle && ELEVATED_STANDBY_EXIT_MS < bestMs) {
    bestMs = ELEVATED_STANDBY_EXIT_MS
    reason = 'long-running-recycle'
  }

  const memory = collectMemorySummary()
  const hasTabProcesses = (memory?.byType?.Tab ?? 0) > 0
  if (memory !== undefined && (shell === undefined || shell.isDestroyed()) && !hasTabProcesses) {
    const highAbs = memory.totalWorkingSetMB >= STANDBY_ABSOLUTE_HIGH_MB
    const highDelta = startupBaselineMB !== undefined && (memory.totalWorkingSetMB - startupBaselineMB) >= STANDBY_DELTA_HIGH_MB
    if ((highAbs || highDelta) && ELEVATED_STANDBY_EXIT_MS < bestMs) {
      bestMs = ELEVATED_STANDBY_EXIT_MS
      reason = 'elevated-memory'
    }
  }
  return { idleExitMs: bestMs, reason }
}

function hasActiveDownloads() {
  const toolbar = downloadManager.getToolbarState()
  if (toolbar.activeCount > 0 || toolbar.queuedCount > 0) return true
  return browserDownloads.panelRows().some(row => row.status === 'downloading')
}

function collectMemorySummary() {
  if (typeof app.getAppMetrics !== 'function') return undefined
  try {
    const metrics = app.getAppMetrics()
    const byType = {}
    let totalKB = 0
    for (const metric of metrics) {
      const type = String(metric?.type ?? 'unknown')
      const wsKB = Number(metric?.memory?.workingSetSize ?? 0)
      totalKB += wsKB
      byType[type] = (byType[type] ?? 0) + 1
    }
    return {
      processCount: metrics.length,
      totalWorkingSetMB: Math.round((totalKB / 1024) * 10) / 10,
      byType,
      uptimeMs: Math.round(process.uptime() * 1000),
      needsRecycle: Math.round(process.uptime() * 1000) >= LONG_RUN_RECYCLE_MS,
      ...(startupBaselineMB === undefined ? {} : { startupBaselineMB }),
      pressure: evaluateMemoryPressure(),
    }
  } catch {
    return undefined
  }
}

function logLifecycleMemory(phase, extra = {}) {
  if (process.type !== 'browser') return
  const memory = collectMemorySummary()
  process.stderr.write(`${JSON.stringify({
    type: 'browser-memory',
    phase,
    tabs: tabs.size,
    ...extra,
    ...(memory === undefined ? {} : { memory }),
  })}\n`)
}

const configuredIdleExitMs = Number(process.env.DSH_BROWSER_IDLE_EXIT_MS)
const idleController = createHostIdleController({
  ...(Number.isFinite(configuredIdleExitMs) && configuredIdleExitMs > 0 ? { idleExitMs: configuredIdleExitMs } : {}),
  resolveIdleExitMs: resolveIdleExitPolicy,
  hasActiveDownloads,
  onIdleExit: (reason) => {
    logLifecycleMemory('idle-exit', { reason })
    stopBackgroundTimers()
    browserHistory?.flush()
    inputQueue.revokeAll(reason || 'idle-exit')
    promptBridge?.close()
    if (connection !== undefined && !connection.destroyed) connection.end()
    setTimeout(() => { app.quit() }, 100)
  },
})

function destroyWebContentsNow(wc) {
  if (!wc) return
  try {
    if (!wc.isDestroyed()) {
      wc.removeAllListeners()
      wc.destroy()
    }
  } catch {
  }
}

function releaseWindowResources() {
  const closedTabs = tabs.size
  const before = collectMemorySummary()
  stopBackgroundTimers()
  cancelPick('window-closed')
  clearAction()
  actionOverlay = undefined
  if (tabBar !== undefined) {
    destroyWebContentsNow(tabBar.webContents)
    tabBar = undefined
  }
  if (downloadPanel !== undefined) {
    destroyWebContentsNow(downloadPanel.webContents)
    downloadPanel = undefined
  }
  downloadPanelOpen = false
  downloadPanelHeight = undefined
  downloadSetup = undefined
  downloadSetupNotice = undefined
  gatewayReturnTabId = undefined
  historyController?.detachViews()
  lastNormalContentSize = undefined
  shell = undefined
  activeTabId = undefined
  selectTarget = undefined
  selectWriteActive = false
  inputQueue.bumpWindowEpoch()
  for (const [id, entry] of [...tabs.entries()]) {
    endCapture(id)
    tabs.delete(id)
    clearTimeout(entry.registrationTimer)
    prompts().cancel(id)
    browserDownloads.markUnknown(id)
    try {
      entry.debugger?.removeAllListeners?.()
      if (entry.debuggerAttached) {
        entry.debuggerAttached = false
        entry.debugger.detach()
      }
    } catch {
    }
    destroyWebContentsNow(entry.view?.webContents)
    if (!isInternalTab(entry)) send({ type: 'closed', tabId: id })
  }
  browserHistory?.flush()
  idleController.markWindowClosed()
  if (standbySettleTimer !== undefined) clearTimeout(standbySettleTimer)
  standbySettleTimer = setTimeout(() => {
    standbySettleTimer = undefined
    const settled = collectMemorySummary()
    if (
      startupBaselineMB === undefined &&
      settled !== undefined &&
      (shell === undefined || shell.isDestroyed()) &&
      (settled.byType.Tab ?? 0) === 0 &&
      (settled.byType.GPU ?? 0) > 0
    ) {
      startupBaselineMB = settled.totalWorkingSetMB
    }
    idleController.reevaluateDeadline()
  }, STANDBY_SETTLE_CHECK_MS)
  if (typeof standbySettleTimer.unref === 'function') standbySettleTimer.unref()
  logLifecycleMemory('window-closed', {
    releasedTabs: closedTabs,
    ...(before === undefined ? {} : { beforeWorkingSetMB: before.totalWorkingSetMB, beforeProcessCount: before.processCount }),
  })
}

const setupPathTitles = {
  ytDlpBin: '选择 yt-dlp 可执行文件',
  ffmpegBin: '选择 FFmpeg 可执行文件',
  ffprobeBin: '选择 FFprobe 可执行文件',
  tempDir: '选择 D 盘下载暂存目录',
  jsRuntime: '选择 Node.js 可执行文件',
}
const downloadToolSites = {
  ytDlpBin: 'https://github.com/yt-dlp/yt-dlp/releases',
  ffmpegBin: 'https://ffmpeg.org/download.html',
}

function getActiveDownloadPage() {
  const entry = tabs.get(activeTabId)
  const contents = entry && !entry.sleeping ? entry.view?.webContents : undefined
  if (!contents || contents.isDestroyed()) return undefined
  const pageUrl = contents.getURL()
  return { contents, pageUrl, pageTitle: contents.getTitle() || pageUrl }
}

const downloadManager = createVideoDownloadManager({
  app,
  getConfig: () => getVideoDownloadConfig(app),
  identifyTarget: identifyVideoTarget,
  onStateChange: () => { sendVideoDownloadState() },
})
const browserDownloads = createBrowserDownloadManager({
  directory: () => path.join(app.getPath('downloads'), 'dsh-pages'),
})
const hookedDownloadSessions = new WeakSet()
let browserHistory
let historyController
let gatewayReturnTabId

function findHistoryTab() {
  for (const entry of tabs.values()) {
    if (entry.isHistoryTab) return entry
  }
  return undefined
}

function openHistoryTab() {
  if (downloadPanelOpen) {
    downloadPanelOpen = false
    if (shell && !shell.isDestroyed()) layoutDownloadPanel(shell.getContentBounds())
    sendVideoDownloadState()
  }
  const existing = findHistoryTab()
  if (existing !== undefined) {
    inputQueue.noteHumanSelect()
    void inputQueue.enqueueWindowWrite(() => {
      if (tabs.has(existing.id)) activateTab(existing.id)
      historyController?.sendHistoryState()
    }, { kind: WRITE_HUMAN })
    return existing
  }
  const window = ensureShell()
  const id = `tab-${++sequence}`
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'tabbar-preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  })
// 历史页挂着特权 preload：必须禁止外部导航与弹窗，避免任意页面获得 preload 能力。
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.webContents.on('will-navigate', (event) => { event.preventDefault() })
  window.contentView.addChildView(view)
  const entry = {
    id,
    view,
    debugger: view.webContents.debugger,
    debuggerAttached: false,
    lettingGo: false,
    holder: 'human',
    isHistoryTab: true,
    creationId: `${inputQueue.epoch}:${id}`,
    openerTabId: undefined,
    openerControlEpoch: inputQueue.controlEpoch,
    displayRegistered: true,
  }
  view.webContents.on('did-finish-load', () => {
    sendTabBar()
    historyController?.sendHistoryState()
  })
  tabs.set(id, entry)
  const bounds = window.getContentBounds()
  const topInset = tabBarHeight()
  if (bounds.width > 0 && bounds.height > topInset) {
    view.setBounds({ x: 0, y: topInset, width: bounds.width, height: bounds.height - topInset })
  }
  sendTabList()
  inputQueue.noteHumanSelect()
  void inputQueue.enqueueWindowWrite(() => {
    if (tabs.has(id)) activateTab(id)
  }, { kind: WRITE_HUMAN })
  void view.webContents.loadFile(HISTORY_PANEL_FILE).catch(() => undefined)
  return entry
}

function isInternalTab(entry) {
  return entry?.isHistoryTab === true || entry?.isGatewayTab === true
}

function findGatewayTab() {
  for (const entry of tabs.values()) {
    if (entry.isGatewayTab) return entry
  }
  return undefined
}

function openGatewayTab() {
  if (downloadPanelOpen) {
    downloadPanelOpen = false
    if (shell && !shell.isDestroyed()) layoutDownloadPanel(shell.getContentBounds())
    sendVideoDownloadState()
  }
  historyController?.closeHistoryPopover()
  const existing = findGatewayTab()
  if (existing !== undefined) {
    const active = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
    if (active !== undefined && !isInternalTab(active) && active.id !== existing.id) gatewayReturnTabId = active.id
    inputQueue.noteHumanSelect()
    void inputQueue.enqueueWindowWrite(() => {
      if (tabs.has(existing.id)) activateTab(existing.id)
      gatewayHost?.sendGatewayState()
    }, { kind: WRITE_HUMAN })
    return existing
  }
  const window = ensureShell()
  if (window === undefined) return undefined
  const active = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (active !== undefined && !isInternalTab(active)) gatewayReturnTabId = active.id
  const id = `tab-${++sequence}`
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'tabbar-preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  })
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.webContents.on('will-navigate', (event) => { event.preventDefault() })
  window.contentView.addChildView(view)
  const entry = {
    id,
    view,
    debugger: view.webContents.debugger,
    debuggerAttached: false,
    lettingGo: false,
    holder: 'human',
    isGatewayTab: true,
    creationId: `${inputQueue.epoch}:${id}`,
    openerTabId: undefined,
    openerControlEpoch: inputQueue.controlEpoch,
    displayRegistered: true,
  }
  view.webContents.on('did-finish-load', () => {
    sendTabBar()
    gatewayHost?.sendGatewayState()
  })
  tabs.set(id, entry)
  const bounds = window.getContentBounds()
  const topInset = tabBarHeight()
  if (bounds.width > 0 && bounds.height > topInset) {
    view.setBounds({ x: 0, y: topInset, width: bounds.width, height: bounds.height - topInset })
  }
  sendTabList()
  inputQueue.noteHumanSelect()
  void inputQueue.enqueueWindowWrite(() => {
    if (tabs.has(id)) activateTab(id)
  }, { kind: WRITE_HUMAN })
  void view.webContents.loadFile(GATEWAY_PANEL_FILE).catch(() => undefined)
  return entry
}

function closeGatewayTab() {
  const entry = findGatewayTab()
  if (entry !== undefined) closeTab(entry.id)
}

function returnFromGatewayTab() {
  const entry = findGatewayTab()
  if (entry === undefined) return
  const preferred = gatewayReturnTabId
  gatewayReturnTabId = undefined
  closeTab(entry.id, preferred)
}

function getHistoryController() {
  if (historyController) return historyController
  browserHistory = createBrowserHistory({
    app,
    onChange: () => { historyController?.sendHistoryState() },
  })
  historyController = createHistoryController({
    BrowserWindow,
    WebContentsView,
    tabBarHeight,
    getShell: () => shell,
    getTabBar: () => tabBar,
    getActiveTab: () => (activeTabId !== undefined ? tabs.get(activeTabId) : undefined),
    getHistoryTab: findHistoryTab,
    openHistoryTab,
    openTab: (url, options) => openTab(url, undefined, options),
    navigateActiveTab: (url) => handleNav('navigate', url),
    closeOtherPanels: () => {
      if (!downloadPanelOpen) return
      downloadPanelOpen = false
      if (shell && !shell.isDestroyed()) layoutDownloadPanel(shell.getContentBounds())
      sendVideoDownloadState()
    },
    history: browserHistory,
  })
  return historyController
}

function mergedDownloadPanel() {
  const video = downloadManager.getPanelState(getActiveDownloadPage)
  const files = browserDownloads.panelRows()
  const activeFiles = files.filter(row => row.status === 'downloading').length
  return {
    ...video,
    items: [...files, ...video.items],
    activeCount: video.activeCount + activeFiles,
  }
}

function tabBarHeight() {
  return TAB_BAR_HEIGHT
}

function sendVideoDownloadState() {
  idleController.syncDownloadState()
  const toolbar = downloadManager.getToolbarState()
  if (tabBar && !tabBar.webContents.isDestroyed()) {
    tabBar.webContents.send('dsh-video-download-state', {
      open: downloadPanelOpen,
      status: toolbar.status,
      activeCount: toolbar.activeCount + browserDownloads.panelRows().filter(row => row.status === 'downloading').length,
      queuedCount: toolbar.queuedCount,
    })
  }
  if (downloadPanel && !downloadPanel.webContents.isDestroyed()) {
    const panelState = mergedDownloadPanel()
    if (downloadPanelOpen && shell && !shell.isDestroyed()) layoutDownloadPanel(shell.getContentBounds())
    const setup = downloadSetup
    downloadPanel.webContents.send('dsh-video-download-state', {
      ...panelState,
      setup: setup && {
        values: setup.values, locked: setup.locked, pending: Boolean(setup.page),
        busy: setup.busy, message: setup.message, revision: setup.revision,
      },
      setupNotice: downloadSetupNotice,
    })
  }
}

function layoutDownloadPanel(bounds) {
  if (!downloadPanel) return
  const width = Math.min(460, bounds.width - 16)
  const panelState = mergedDownloadPanel()
  const rows = panelState.items.length
  const topItem = panelState.items[0]
  const detailsHeight = topItem?.status === 'confirming' ? 180 : topItem?.status === 'downloading' ? 84 : topItem?.message ? 46 : 0
  const height = Math.min(560, downloadPanelHeight ?? Math.max(168, 68 + rows * 92 + detailsHeight), bounds.height - TAB_BAR_HEIGHT - 8)
  const visible = downloadPanelOpen && width > 0 && height > 0
  downloadPanel.setVisible(visible)
  if (visible) {
    const x = bounds.width - width - 8
    const currentBounds = downloadPanel.getBounds()
    if (currentBounds.x !== x || currentBounds.y !== TAB_BAR_HEIGHT || currentBounds.width !== width || currentBounds.height !== height) {
      downloadPanel.setBounds({ x, y: TAB_BAR_HEIGHT, width, height })
    }
  }
}

function setDownloadPanel(open) {
  void inputQueue.enqueueWindowWrite(() => {
    if (shell === undefined || shell.isDestroyed()) return
    if (open) {
      historyController?.closeHistoryPopover()
      historyController?.closeSuggest()
    }
    if (downloadPanelOpen !== open) {
      downloadPanelOpen = open
      layoutDownloadPanel(shell.getContentBounds())
      if (open && downloadPanel) downloadPanel.webContents.focus()
    }
    sendVideoDownloadState()
  }, { kind: WRITE_HUMAN })
}

function isDownloadPageCurrent(page) {
  const active = getActiveDownloadPage()
  return Boolean(page && active && active.contents === page.contents && active.pageUrl === page.pageUrl)
}

function openVideoDownloadSetup(page, message) {
  if (downloadSetup) return
  downloadSetupNotice = undefined
  try {
    const { values, locked } = readToolSetup(app)
    const hasTools = Boolean(values.ytDlpBin || values.ffmpegBin || values.ffprobeBin || values.tempDir)
    downloadSetup = { values, locked, page, message: hasTools || locked.length ? message : undefined, revision: 0 }
  } catch (error) {
    downloadSetupNotice = `无法读取视频下载配置。请检查配置文件后重试。(${error.message})`
  }
  sendVideoDownloadState()
}

async function startVideoDownload() {
  setDownloadPanel(true)
  if (downloadSetup || checkingDownloadTools) return
  downloadSetupNotice = undefined
  const page = getActiveDownloadPage()
  if (!classifyVideoPage(page?.pageUrl)) return downloadManager.startIdentify(getActiveDownloadPage)
  checkingDownloadTools = true
  try {
    await validateVideoDownloadTools(getVideoDownloadConfig(app))
  } catch (error) {
    if (isDownloadPageCurrent(page)) openVideoDownloadSetup(page, error.message)
    return
  } finally {
    checkingDownloadTools = false
  }
  if (!downloadSetup && isDownloadPageCurrent(page)) await downloadManager.startIdentify(getActiveDownloadPage)
}

function updateDownloadSetupValues(setup, values) {
  for (const field of Object.keys(setupPathTitles)) {
    if (!setup.locked.includes(field) && typeof values?.[field] === 'string') {
      setup.values[field] = values[field]
    }
  }
}

async function chooseVideoDownloadTool(payload) {
  const setup = downloadSetup
  const field = payload?.field
  if (!setup || setup.busy || pickingDirectory || typeof field !== 'string' || !Object.hasOwn(setupPathTitles, field)
    || setup.locked.includes(field) || !shell || shell.isDestroyed()) return
  updateDownloadSetupValues(setup, payload.values)
  setup.busy = true
  pickingDirectory = true
  sendVideoDownloadState()
  try {
    const chosen = setup.values[field]
    const defaultPath = field === 'jsRuntime' ? /^node:(.+)$/u.exec(chosen)?.[1] : chosen
    const result = await dialog.showOpenDialog(shell, {
      title: setupPathTitles[field],
      defaultPath: defaultPath && path.isAbsolute(defaultPath) ? defaultPath : undefined,
      ...(field === 'tempDir'
        ? { properties: ['openDirectory', 'createDirectory'] }
        : { properties: ['openFile'], filters: [{ name: '可执行文件', extensions: ['exe'] }] }),
    })
    const location = result.filePaths[0]
    if (downloadSetup !== setup || result.canceled || !location || !path.isAbsolute(location)) return
    setup.values[field] = field === 'jsRuntime' ? `node:${location}` : location
    if (field === 'ffmpegBin' && !setup.values.ffprobeBin && !setup.locked.includes('ffprobeBin')) {
      setup.values.ffprobeBin = path.join(path.dirname(location), 'ffprobe.exe')
    }
    setup.message = undefined
  } catch {
    setup.message = '无法打开文件选择窗口，请重试或手动填写路径。'
  } finally {
    pickingDirectory = false
    setup.busy = false
    setup.revision++
    if (downloadSetup === setup && shell && !shell.isDestroyed()) setDownloadPanel(true)
  }
}

async function saveVideoDownloadSetup(values) {
  const setup = downloadSetup
  if (!setup || setup.busy || pickingDirectory) return
  updateDownloadSetupValues(setup, values)
  setup.busy = true
  setup.message = undefined
  setup.revision++
  sendVideoDownloadState()
  try {
    await configureVideoDownloadTools(app, setup.values, async config => {
      await validateVideoDownloadTools(config)
      try {
        await mkdir(config.tempDir, { recursive: true })
        await access(config.tempDir, fsConstants.W_OK)
      } catch {
        throw Error('暂存目录不可写，请选择 D 盘上有写入权限的目录。')
      }
    })
  } catch (error) {
    setup.busy = false
    setup.message = error.message
    if (downloadSetup === setup) sendVideoDownloadState()
    return
  }
  if (downloadSetup !== setup) return
  downloadSetup = undefined
  if (setup.page && !isDownloadPageCurrent(setup.page)) {
    downloadSetupNotice = '下载配置已保存。网页已切换，请在目标视频页重新点击下载。'
  }
  sendVideoDownloadState()
  if (setup.page && isDownloadPageCurrent(setup.page)) await downloadManager.startIdentify(getActiveDownloadPage)
}

function openVideoSource(taskId) {
  const rawUrl = downloadManager.getTaskSourceUrl(taskId ?? DRAFT_ID)
  const page = classifyVideoPage(rawUrl)
  const sourceUrl = page?.site === 'youtube' ? page.url : page?.site === 'x' && page.post ? page.post.url : undefined
  if (!sourceUrl) return
  const entry = openTab(sourceUrl, undefined, { foreground: false, announce: true })
  activateTab(entry.id)
}

async function chooseRecoveryDirectory(taskId) {
  if (pickingDirectory || typeof taskId !== 'string' || !shell || shell.isDestroyed()) return
  const task = downloadManager.findTask(taskId)
  if (!task || !task.stagedFilePath) return
  pickingDirectory = true
  downloadManager.setPickingTarget(taskId)
  try {
    const result = await dialog.showOpenDialog(shell, {
      title: '选择另一个目录保存视频',
      buttonLabel: '保存到这里',
      defaultPath: typeof task.downloadsDir === 'string' ? task.downloadsDir : undefined,
      properties: ['openDirectory', 'createDirectory'],
    })
    const directory = result.filePaths[0]
    if (result.canceled || !directory || !path.isAbsolute(directory)) return
    const normalized = path.normalize(directory)
    try { rememberVideoDownloadDirectory(app, normalized) } catch {  }
    downloadManager.recoverTaskToDirectory(taskId, normalized)
  } catch {
    downloadManager.setTaskMessage(taskId, '无法打开文件夹选择窗口。完整视频仍在 D 盘。')
  } finally {
    pickingDirectory = false
    downloadManager.setPickingTarget(undefined)
    if (shell && !shell.isDestroyed()) setDownloadPanel(true)
  }
}

async function chooseVideoDownloadDirectory() {
  const currentDraft = downloadManager.getDraft()
  const prepared = currentDraft?.prepared
  if (!prepared || pickingDirectory || currentDraft.checking || !shell || shell.isDestroyed()) return
  pickingDirectory = true
  downloadManager.setPickingTarget(DRAFT_ID)
  try {
    const result = await dialog.showOpenDialog(shell, {
      title: '选择视频保存位置',
      buttonLabel: '选择文件夹',
      defaultPath: prepared.prepared.details.downloadsDir,
      properties: ['openDirectory', 'createDirectory'],
    })
    const directory = result.filePaths[0]
    if (downloadManager.getDraft() !== currentDraft || currentDraft.prepared !== prepared
      || result.canceled || !directory || !path.isAbsolute(directory)) return
    try {
      rememberVideoDownloadDirectory(app, directory)
      downloadManager.setDraftDirectory(directory, '')
    } catch {
      downloadManager.setDraftDirectory(directory, '保存位置已更改，本次下载有效。无法记住该目录。')
    }
  } catch {
    if (downloadManager.getDraft() === currentDraft) {
      downloadManager.setTaskMessage(DRAFT_ID, '无法打开文件夹选择窗口，请重试。')
    }
  } finally {
    pickingDirectory = false
    downloadManager.setPickingTarget(undefined)
    if (downloadManager.getDraft() === currentDraft && shell && !shell.isDestroyed()) setDownloadPanel(true)
  }
}

function handleVideoDownload(event, action, payload) {
  const toolbarAction = action === 'start' || action === 'toggle'
  const source = toolbarAction ? tabBar : downloadPanel
  const file = toolbarAction ? TAB_BAR_FILE : DOWNLOAD_PANEL_FILE
  if (!source || event.sender !== source.webContents || event.senderFrame !== event.sender.mainFrame
    || event.senderFrame?.url !== pathToFileURL(file).href) return
  if (action === 'start') {
    void startVideoDownload()
  }
  else if (action === 'toggle') setDownloadPanel(!downloadPanelOpen)
  else if (action === 'hide') setDownloadPanel(false)
  else if (action === 'open-setup') openVideoDownloadSetup()
  else if (action === 'close-setup' && !downloadSetup?.busy) {
    downloadSetup = undefined
    sendVideoDownloadState()
  }
  else if (action === 'choose-setup-path') void chooseVideoDownloadTool(payload)
  else if (action === 'save-setup') void saveVideoDownloadSetup(payload)
  else if (action === 'download-tool-site' && typeof payload === 'string' && Object.hasOwn(downloadToolSites, payload)) {
    void systemShell.openExternal(downloadToolSites[payload]).catch(() => {
      if (!downloadSetup) return
      downloadSetup.message = '无法打开工具下载页面，请检查默认浏览器。'
      sendVideoDownloadState()
    })
  }
  else if (action === 'panel-size') {
    if (!Number.isInteger(payload) || payload < 50 || payload > 10000) return
    const height = Math.min(payload, 560)
    if (downloadPanelHeight === height) return
    downloadPanelHeight = height
    if (downloadPanelOpen && shell && !shell.isDestroyed()) layoutDownloadPanel(shell.getContentBounds())
  }
  else if (action === 'preview' && !pickingDirectory) {
    void downloadManager.previewDraftChoice(downloadManager.getDraft(), payload, getActiveDownloadPage)
  }
  else if (action === 'select-quality' && !pickingDirectory) {
    downloadManager.selectDraftQuality(payload)
  }
  else if (action === 'confirm') void downloadManager.confirmDraft(payload, getActiveDownloadPage)
  else if (action === 'open-existing') {
    const location = downloadManager.getTaskFileLocation(DRAFT_ID)
    if (typeof location === 'string' && path.isAbsolute(location)) {
      void systemShell.openPath(location).then(error => {
        if (error) reportOpenDownloadFailure(DRAFT_ID)
      }, () => reportOpenDownloadFailure(DRAFT_ID))
    }
  }
  else if (action === 'choose-directory') void chooseVideoDownloadDirectory()
  else if (action === 'choose-recovery-directory') void chooseRecoveryDirectory(payload)
  else if (action === 'open-source') openVideoSource(payload)
  else if (action === 'cancel') {
    if (typeof payload === 'string' && payload.startsWith('file-')) browserDownloads.cancelLocal(payload)
    else downloadManager.cancelTask(payload)
    sendVideoDownloadState()
  }
  else if (action === 'retry') downloadManager.retryTask(payload, getActiveDownloadPage)
  else if (action === 'reveal' || action === 'open-file') {
    const fileLocation = typeof payload === 'string' && payload.startsWith('file-') ? browserDownloads.location(payload) : undefined
    const location = fileLocation ?? downloadManager.getTaskFileLocation(payload)
    if (action === 'open-file' && downloadManager.isPlayableFile(location)) {
      void systemShell.openPath(location).then(error => {
        if (error) reportOpenDownloadFailure(payload)
      }, () => reportOpenDownloadFailure(payload))
    } else if (action === 'reveal' && typeof location === 'string' && path.isAbsolute(location)) {
      systemShell.showItemInFolder(location)
    }
  }
}

function reportOpenDownloadFailure(id) {
  downloadManager.setTaskMessage(id, '无法打开视频。请在所在文件夹中检查文件或系统播放器。')
}

const inputQueue = new WindowInputQueue({
  onStateChange: () => { sendControlState() },
  onRevoke: (snapshot) => {
    send({
      type: 'input-revoked',
      ticketId: snapshot.ticketId,
      tabId: snapshot.tabId,
      stage: snapshot.stage,
      dispatched: snapshot.dispatched,
      reason: snapshot.reason,
    })
  },
})

let keepAlive = process.env['DSH_BROWSER_WINDOW_KEEP_ALIVE'] === '1'
let activeElicitation = null

function sendElicitationState() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  tabBar.webContents.send('dsh-elicitation-state', activeElicitation)
}

function showElicitation(command) {
  const prompt = {
    id: String(command.id ?? ''),
    ...(typeof command.tabId === 'string' && command.tabId.length > 0 ? { tabId: command.tabId } : {}),
    kind: command.kind === 'tool_approval' ? 'tool_approval' : 'human_takeover',
    message: String(command.message ?? ''),
    label: typeof command.label === 'string' && command.label.length > 0 ? command.label : '完成后点击交还 Agent',
  }
  if (typeof command.tabId === 'string' && tabs.has(command.tabId)) activateTab(command.tabId)
  const window = ensureShell()
  if (window.isMinimized?.()) window.restore()
  if (typeof window.show === 'function') window.show()
  window.focus?.()
  activeElicitation = prompt
  sendElicitationState()
  send({ type: 'elicitation-shown', id: command.id, ok: true })
}

function clearElicitation(command) {
  if (activeElicitation !== null && (typeof command.id !== 'string' || activeElicitation.id === command.id)) {
    activeElicitation = null
    sendElicitationState()
  }
  send({ type: 'elicitation-cleared', id: command.id, ok: true })
}

function send(message) {
  if (connection === undefined || connection.destroyed) return
  connection.write(`${JSON.stringify(message)}\n`)
}

let promptBridge
function prompts() {
  if (promptBridge === undefined) {
    promptBridge = createPromptBridge((message) => {
      if (message?.type === 'event' && message.method === 'Page.javascriptDialogOpening' && typeof message.tabId === 'string') {
        inputQueue.noteDialogBlocked(message.tabId)
      }
      send(message)
    })
  }
  return promptBridge
}

function sendTabBar() {
  sendNavState()
  sendControlState()
  sendTabList()
  gatewayHost?.broadcastTabBar()
}

function sendTabList() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  tabBar.webContents.send('dsh-tabs', [...tabs.values()].map(tab => ({
    id: tab.id,
    title: tab.isHistoryTab ? '历史记录' : tab.isGatewayTab ? '外部调用' : tab.sleeping ? (tab.savedTitle || '休眠标签') : tab.view.webContents.getTitle(),
    url: tab.isHistoryTab ? HISTORY_TAB_URL : tab.isGatewayTab ? GATEWAY_TAB_URL : tab.sleeping ? (tab.savedUrl || 'about:blank') : tab.view.webContents.getURL(),
    active: tab.id === activeTabId,
    ...(tab.sleeping ? { sleeping: true } : {}),
  })))
}

function sendNavState() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (entry === undefined) {
    tabBar.webContents.send('dsh-nav-state', { url: '', canGoBack: false, canForward: false })
    return
  }
  if (isInternalTab(entry)) {
    tabBar.webContents.send('dsh-nav-state', {
      url: entry.isHistoryTab ? HISTORY_TAB_URL : GATEWAY_TAB_URL,
      canGoBack: false,
      canForward: false,
      canDownloadVideo: false,
    })
    return
  }
  const wc = entry.view.webContents
  const url = wc.getURL()
  tabBar.webContents.send('dsh-nav-state', {
    url,
    canGoBack: wc.canGoBack(),
    canForward: wc.canGoForward(),
    canDownloadVideo: Boolean(classifyVideoPage(url)),
  })
}


function controlStatePayload() {
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (isInternalTab(entry)) {
    return { tabId: '', holder: 'agent', inputBlocked: false }
  }
  const inputBlocked = inputQueue.status().blocked
  const attribution = entry === undefined ? undefined : gatewayHost?.getAttribution(entry.id)
  return {
    tabId: entry === undefined ? '' : entry.id,
    holder: entry === undefined ? 'agent' : entry.holder,
    inputBlocked,
    ...(attribution === undefined ? {} : { attribution }),
  }
}

function sendControlState() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (isInternalTab(entry)) {
    actionOverlay?.setControl(entry.id, 'human')
    tabBar.webContents.send('dsh-control-state', controlStatePayload())
    return
  }
  const inputBlocked = inputQueue.status().blocked
  actionOverlay?.setControl(entry?.id, inputBlocked ? 'agent' : entry?.holder)
  tabBar.webContents.send('dsh-control-state', controlStatePayload())
}

async function setHolder(tabId, holder) {
  const entry = tabs.get(tabId)
  if (entry === undefined || entry.holder === holder) return
  entry.holder = holder
  inputQueue.bumpControlEpoch()
  clearAction()
  send({ type: 'control', tabId, holder })
  sendControlState()
  historyController?.sendHistoryState()
  inputQueue.foregroundChanged()
  if (holder === 'agent') {
    const current = inputQueue.current
    if (current?.stage === 'blocked' && current.tabId === tabId) {
      await finishBlockedInput(current.view.ticketId)
    }
  }
}

function runEditAction(action) {
  const page = [...tabs.values()].find(tab => !tab.sleeping && tab.view?.webContents && !tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused())
  if (shouldBlockEditAction(inputQueue.status().blocked ? 'agent' : page?.holder, action)) return
  const target = page?.view?.webContents
    ?? (tabBar !== undefined && !tabBar.webContents.isDestroyed() && tabBar.webContents.isFocused()
      ? tabBar.webContents : undefined)
  target?.[action]?.()
}

function normalizeAddress(input) {
  const trimmed = String(input ?? '').trim()
  if (trimmed === '' || trimmed.includes('://')) return trimmed
  return `https://${trimmed}`
}

function handleNav(action, url) {
  if (action === 'navigate' && String(url ?? '').trim().toLowerCase() === HISTORY_TAB_URL) {
    getHistoryController().openOrFocusHistoryTab()
    return
  }
  if (action === 'navigate' && String(url ?? '').trim().toLowerCase() === GATEWAY_TAB_URL) {
    if (gatewayHost?.isEnabled()) openGatewayTab()
    return
  }
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (entry === undefined) return
  if (isInternalTab(entry)) {
    if (action === 'navigate') {
      const target = normalizeAddress(url)
      if (target !== '') openTab(target, undefined, { announce: true, humanForeground: true })
    }
    return
  }
  const wc = entry.view.webContents
  if (action === 'back') wc.goBack()
  else if (action === 'forward') wc.goForward()
  else if (action === 'reload') wc.reload()
  else if (action === 'navigate') {
    const target = normalizeAddress(url)
    if (target === '') return
    void wc.loadURL(target)
  } else return
  setTimeout(() => {
    if (!tabs.has(entry.id)) return
    sendTabBar()
  }, 0)
}

let lastNormalContentSize

function layout() {
  if (shell === undefined || shell.isDestroyed()) return
  const bounds = shell.getContentBounds()
  if (shell.isMinimized() || !shell.isVisible() || bounds.width <= 0 || bounds.height <= 0) return
  lastNormalContentSize = { width: bounds.width, height: bounds.height }
  const topInset = tabBarHeight()
  if (bounds.height <= topInset) return
  const contentHeight = bounds.height - topInset
  tabBar.setBounds({ x: 0, y: 0, width: bounds.width, height: topInset })
  const container = shell.contentView
  container.removeChildView(tabBar)
  container.addChildView(tabBar)
  if (downloadPanel) container.addChildView(downloadPanel)
  for (const tab of tabs.values()) {
    if (tab.sleeping || !tab.view) continue
    tab.view.setBounds({ x: 0, y: topInset, width: bounds.width, height: contentHeight })
    if (typeof tab.view.setVisible === 'function') tab.view.setVisible(tab.id === activeTabId)
  }
  actionOverlay?.layout()
  layoutDownloadPanel(bounds)
  historyController?.layout(bounds)
}

// 必须用 BaseWindow：BrowserWindow 的主 webContents 会盖住 contentView 子视图（Electron 44 / Windows 实测）。
function ensureShell(size) {
  if (shell !== undefined && !shell.isDestroyed()) {
    idleController.markWindowOpened()
    startTabSleepSweep()
    return shell
  }
  if (standbySettleTimer !== undefined) {
    clearTimeout(standbySettleTimer)
    standbySettleTimer = undefined
  }
  idleController.markWindowOpened()
  startTabSleepSweep()
  logLifecycleMemory('window-opened')
  shell = new BaseWindow({
    width: size?.width ?? 1200,
    height: size?.height ?? 860,
    show: true,
    title: 'dsh网页窗口',
    backgroundColor: '#f2f3f5',
  })
  tabBar = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'tabbar-preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  })
  actionOverlay = createActionOverlay(BrowserWindow, shell, path.join(__dirname, 'action-overlay.html'), tabBarHeight)
  shell.contentView.addChildView(tabBar)
  downloadPanel = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'tabbar-preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  })
  downloadPanel.setVisible(false)
  downloadPanel.setBackgroundColor('#00000000')
  shell.contentView.addChildView(downloadPanel)
  downloadPanel.webContents.on('did-finish-load', sendVideoDownloadState)
  void downloadPanel.webContents.loadFile(DOWNLOAD_PANEL_FILE)
  getHistoryController().attachViews(shell)
  layout()
  tabBar.webContents.on('did-finish-load', () => {
    sendTabBar()
    sendVideoDownloadState()
    historyController?.sendHistoryState()
    gatewayHost?.broadcastTabBar()
    sendElicitationState()
  })
  void tabBar.webContents.loadFile(TAB_BAR_FILE)
  shell.on('resize', () => {
    const bounds = shell !== undefined && !shell.isDestroyed() ? shell.getContentBounds() : undefined
    const sameSize = lastNormalContentSize !== undefined && bounds !== undefined
      && bounds.width === lastNormalContentSize.width && bounds.height === lastNormalContentSize.height
    if (!sameSize) inputQueue.revokeAll('window-resized')
    layout()
  })
  shell.on('minimize', () => { inputQueue.revokeAll('window-minimized') })
  shell.on('restore', layout)
  shell.on('show', layout)
  shell.on('move', () => { historyController?.layoutPopover() })
  shell.on('minimize', () => { historyController?.closeHistoryPopover() })
  shell.on('hide', () => { historyController?.closeHistoryPopover() })
  shell.on('closed', releaseWindowResources)
  return shell
}

const scriptCaptures = new Map()
function endCapture(id) {
  const capture = scriptCaptures.get(id)
  if (!capture) return
  scriptCaptures.delete(id)
  try {
    if (capture.item && !capture.done) capture.item.cancel()
  } catch {  }
}
function endAllCaptures() {
  for (const id of [...scriptCaptures.keys()]) endCapture(id)
}
function receiveCapture(tab, item) {
  const capture = scriptCaptures.get(tab.id)
  if (!capture || capture.done || capture.item || capture.contents !== tab.view.webContents) return false
  capture.item = item
  const finish = state => {
    if (capture.done) return
    capture.done = true
    const name = item.getFilename(), mime = item.getMimeType()
    capture.item = undefined
    send({type:'event',tabId:tab.id,method:'Dsh.captureDone',params:{token:capture.token,state,name,mime}})
  }
  const oversized = () => item.getTotalBytes() > 10000000 || item.getReceivedBytes() > 10000000
  const check = () => {
    if (capture.done || !oversized()) return
    finish('oversized')
    item.cancel()
  }
  item.on('updated',check)
  item.once('done',(_event,state) => finish(oversized() ? 'oversized' : state))
  item.setSavePath(capture.file)
  check()
  return true
}

function watchDownloads(webContents) {
  const ses = webContents.session
  if (ses === undefined || hookedDownloadSessions.has(ses)) return
  hookedDownloadSessions.add(ses)
  ses.on('will-download', (_event, item, contents) => {
    const tab = [...tabs.values()].find(entry => !entry.sleeping && entry.view?.webContents === contents)
    if (tab === undefined) return
    if (receiveCapture(tab,item)) return
    const claimed = browserDownloads.receive({
      sessionId: tab.id,
      filename: item.getFilename(),
      mime: item.getMimeType(),
      total: item.getTotalBytes(),
      setSavePath: (file) => { item.setSavePath(file) },
      cancel: () => { item.cancel() },
      listen: (onUpdate, onDone) => {
        item.on('updated', (_updateEvent, state) => {
          onUpdate(state, item.getReceivedBytes())
          sendVideoDownloadState()
        })
        item.on('done', (_doneEvent, state) => {
          onDone(state, item.getReceivedBytes())
          sendVideoDownloadState()
        })
      },
    })
    if (claimed.claimed) sendVideoDownloadState()
  })
}

async function fetchDownload(webContents, url) {
  const response = await webContents.session.fetch(url, { redirect: 'manual' })
  if (response.status >= 300 && response.status < 400) return { body: Buffer.from('<html>'), mime: 'text/html' }
  const mime = response.headers.get('content-type') ?? ''
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > 32 * 1024 * 1024) return { tooLarge: true, mime }
  const body = Buffer.from(await response.arrayBuffer())
  let name = 'download'
  try { name = path.basename(new URL(url).pathname) || name } catch {  }
  return { body, mime, ...Number.isFinite(declared) ? { expectedSize: declared } : {}, name }
}

function attachTabView(entry, window) {
  const id = entry.id
  const view = new WebContentsView({
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  view.setVisible(false)
  window.contentView.addChildView(view, 0)
  view.webContents.on('focus', () => { if (downloadPanelOpen) setDownloadPanel(false) })
  view.webContents.on('context-menu', (event) => { event.preventDefault() })
  entry.view = view
  entry.debugger = view.webContents.debugger
  entry.debuggerAttached = false
  entry.debugger.on('message', (_event, method, params) => {
    if (method === 'Page.javascriptDialogOpening') inputQueue.noteDialogBlocked(id)
    send({ type: 'event', tabId: id, method, params })
  })
  entry.debugger.on('detach', (_event, reason) => {
    entry.debuggerAttached = false
    if (entry.lettingGo) {
      entry.lettingGo = false
      return
    }
    send({ type: 'event', tabId: id, method: 'Inspector.detached', params: { reason } })
  })
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:/i.test(url ?? '')) return { action: 'deny' }
    try {
      openTab(url, undefined, { announce: true, openerTabId: id })
    } catch {
    }
    return { action: 'deny' }
  })
  view.webContents.on('before-input-event', (event, input) => {
    if (!shouldBlockPageInput(inputQueue.status().blocked ? 'agent' : entry.holder, input)) return
    event.preventDefault()
  })
  entry.ready = new Promise((resolveReady) => {
    view.webContents.once('dom-ready', () => {
      attachDebugger(entry)
      resolveReady()
    })
    view.webContents.once('render-process-gone', (_event, details) => {
      lastSymptom = 'renderer gone'
      send({ type: 'error', tabId: id, message: `renderer gone: ${JSON.stringify(details)}` })
      send({ type: 'tab-crashed', tabId: id, reason: String(details?.reason ?? 'crashed') })
    })
  })
  view.webContents.once('destroyed', () => {
    inputQueue.confirmEndpointDestroyed(id)
    browserDownloads.markUnknown(id)
    endCapture(id)
  })
  watchDownloads(view.webContents)
  view.webContents.on('devtools-closed', () => { attachDebugger(entry) })
  view.webContents.on('devtools-opened', () => { send({ type: 'takeover', tabId: id, active: true }) })
  view.webContents.on('devtools-closed', () => { send({ type: 'takeover', tabId: id, active: false }) })
  view.webContents.on('page-title-updated', (_event, title) => {
    sendTabBar()
    if (!view.webContents.isDestroyed()) browserHistory?.updateTitle(view.webContents.getURL(), title)
  })
  view.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame && id === activeTabId) clearAction() })
  view.webContents.on('did-navigate', (_event, url) => {
    sendTabBar()
    browserHistory?.recordVisit({ url, title: view.webContents.getTitle(), actor: entry.holder })
  })
  view.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    sendTabBar()
    if (isMainFrame) browserHistory?.recordVisit({ url, title: view.webContents.getTitle(), actor: entry.holder })
  })
  view.webContents.on('did-finish-load', () => {
    sendTabBar()
    if (!view.webContents.isDestroyed()) browserHistory?.updateTitle(view.webContents.getURL(), view.webContents.getTitle())
  })
  return view
}

function openTab(url, size, options) {
  const window = ensureShell(size)
  const id = `t${++sequence}`
  const entry = {
    id,
    view: undefined,
    debugger: undefined,
    ready: undefined,
    debuggerAttached: false,
    lettingGo: false,
    holder: options?.humanForeground === true ? 'human' : 'agent',
    creationId: `${inputQueue.epoch}:${id}`,
    openerTabId: options?.openerTabId,
    openerControlEpoch: inputQueue.controlEpoch,
    displayRegistered: options?.openerTabId === undefined,
    lastActiveAt: Date.now(),
    sleeping: false,
  }
  const view = attachTabView(entry, window)

  tabs.set(id, entry)
  const bounds = window.getContentBounds()
  const topInset = tabBarHeight()
  if (bounds.width > 0 && bounds.height > topInset) view.setBounds({ x: 0, y: topInset, width: bounds.width, height: bounds.height - topInset })
  sendTabList()

  const registrationReady = options?.openerTabId === undefined ? Promise.resolve(true) : new Promise(resolve => {
    entry.registerCreated = accepted => { clearTimeout(entry.registrationTimer); resolve(accepted) }
    entry.registrationTimer = setTimeout(() => entry.registerCreated(false), 15000)
    send({ type: 'created', tabId: id, openerTabId: options.openerTabId, creationId: entry.creationId })
  })

  const capturedSelectEpoch = inputQueue.selectEpoch
  const ticket = options?.ticket
  const humanOpen = options?.humanForeground === true
  if (humanOpen) inputQueue.noteHumanSelect()
  entry.foregrounded = false
  entry.foregroundReady = options?.foreground === false
    ? Promise.resolve()
    : registrationReady.then(accepted => accepted ? inputQueue.enqueueWindowWrite(() => {
      if (!humanOpen && !inputQueue.autoDisplayEpochAllowed(capturedSelectEpoch)) return
      if (entry.openerTabId !== undefined && (!tabs.has(entry.openerTabId) || entry.openerControlEpoch !== inputQueue.controlEpoch)) return
      activateTab(id)
      entry.foregrounded = true
    }, {
      kind: humanOpen ? WRITE_HUMAN : WRITE_AGENT,
      ...(ticket === undefined ? {} : { ticket }),
    }) : undefined)

  const requestedUrl = url === undefined || url === '' ? 'about:blank' : url
  void view.webContents.loadURL(options?.openerTabId === undefined ? requestedUrl : 'about:blank').catch(() => undefined)
  if (options?.announce === true) {
    entry.ready.then(async () => {
      if (options.openerTabId !== undefined && !await registrationReady) {
        void view.webContents.loadURL(requestedUrl).catch(() => undefined)
        return
      }
      send({
        type: 'opened',
        tabId: id,
        url: view.webContents.getURL(),
        title: view.webContents.getTitle(),
        ...options.openerTabId === undefined ? {} : { openerTabId: options.openerTabId },
      })
      if (options.openerTabId !== undefined) void view.webContents.loadURL(requestedUrl).catch(() => undefined)
    }).catch(() => undefined)
  }
  return entry
}

function wakeTab(entry) {
  if (!entry || entry.sleeping !== true || shell === undefined || shell.isDestroyed()) return Promise.resolve()
  const view = attachTabView(entry, shell)
  entry.sleeping = false
  entry.lastActiveAt = Date.now()
  const targetUrl = entry.savedUrl || 'about:blank'
  const wc = view.webContents
  const wakePromise = new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      wc.removeListener('did-finish-load', finish)
      wc.removeListener('did-fail-load', finish)
      wc.removeListener('destroyed', finish)
      if (entry.wakeReady === wakePromise) entry.wakeReady = undefined
      resolve()
    }
    wc.once('did-finish-load', finish)
    wc.once('did-fail-load', finish)
    wc.once('destroyed', finish)
    timer = setTimeout(finish, WAKE_READY_TIMEOUT_MS)
    timer.unref?.()
    void wc.loadURL(targetUrl).catch(finish)
  })
  entry.wakeReady = wakePromise
  send({ type: 'tab-woken', tabId: entry.id })
  logLifecycleMemory('tab-woke', { tabId: entry.id })
  return wakePromise
}

function activateTab(id) {
  const entry = tabs.get(id)
  if (entry === undefined) return
  if (entry.sleeping) wakeTab(entry)
  entry.lastActiveAt = Date.now()
  clearAction()
  historyController?.closeHistoryPopover()
  historyController?.closeSuggest()
  if (pickArmed && activeTabId !== id) cancelPick('switched')
  activeTabId = id
  layout()
  sendTabBar()
  historyController?.sendHistoryState()
  inputQueue.foregroundChanged()
}

function closeTab(id, preferredNextId) {
  const entry = tabs.get(id)
  if (entry === undefined) return
  if (!isInternalTab(entry) && !entry.sleeping && entry.view?.webContents && !entry.view.webContents.isDestroyed()) {
    browserHistory?.pushClosedTab({
      url: entry.view.webContents.getURL(),
      title: entry.view.webContents.getTitle(),
      actor: entry.holder,
    })
  } else if (!isInternalTab(entry) && entry.sleeping && entry.savedUrl) {
    browserHistory?.pushClosedTab({
      url: entry.savedUrl,
      title: entry.savedTitle || '',
      actor: entry.holder,
    })
  }
  browserDownloads.markUnknown(id)
  prompts().cancel(id)
  endCapture(id)
  const wasActive = id === activeTabId
  if (wasActive) clearAction()
  tabs.delete(id)
  let next
  if (wasActive) {
    const preferred = preferredNextId !== undefined && preferredNextId !== id ? tabs.get(preferredNextId) : undefined
    const normalIds = [...tabs.entries()].filter(([key, item]) => key !== id && !isInternalTab(item)).map(([key]) => key)
    if (preferred !== undefined && !isInternalTab(preferred)) next = preferredNextId
    else if (isInternalTab(entry)) next = normalIds.at(-1) ?? [...tabs.keys()].filter(key => key !== id).at(-1)
    else next = [...tabs.keys()].at(-1)
  }
  if (id === gatewayReturnTabId || entry.isGatewayTab) gatewayReturnTabId = undefined
  try {
    if (shell !== undefined && !shell.isDestroyed() && entry.view !== undefined) shell.contentView.removeChildView(entry.view)
  } catch {
  }
  if (entry.view?.webContents && !entry.view.webContents.isDestroyed()) entry.view.webContents.close()
  if (wasActive) {
    if (pickArmed) cancelPick('closed')
    activeTabId = undefined
    sendTabList()
    void inputQueue.enqueueWindowWrite(() => {
      if (next !== undefined && tabs.has(next)) activateTab(next)
      else {
        layout()
        sendTabBar()
      }
    }, { kind: WRITE_AGENT })
  } else {
    layout()
    sendTabBar()
  }
  if (!isInternalTab(entry)) send({ type: 'closed', tabId: id })
}

// re-attach 后之前 enable 的 domain 会失效，由父进程每次读取前重新 enable；宿主不维护 enable 清单。
function attachDebugger(entry) {
  if (entry.debuggerAttached) return
  try {
    entry.debugger.attach('1.3')
    entry.debuggerAttached = true
    void prompts().install(
      (method, params) => entry.debugger.sendCommand(method, params),
      entry.id,
      () => entry.view.webContents.isDestroyed() ? '' : entry.view.webContents.getURL(),
      () => entry.holder !== 'human',
    ).catch(() => undefined)
  } catch (error) {
    send({ type: 'error', tabId: entry.id, message: `debugger.attach failed: ${String(error?.message ?? error)}` })
  }
}

// openDevTools 静默失败时事件不会到来，等待必须带超时，否则命令永久挂起。
function waitForDevTools(wc, event) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, DEVTOOLS_SETTLE_TIMEOUT_MS)
    wc.once(event, () => { clearTimeout(timer); resolve() })
  })
}

// openDevTools 前必须临时 detach 调试器（否则静默失败且不抛错）；打开后立刻重挂，人工查看 DevTools 期间 agent 仍可操作。
async function toggleDevTools() {
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (entry === undefined) return undefined
  const wc = entry.view.webContents

  if (wc.isDevToolsOpened()) {
    const settled = waitForDevTools(wc, 'devtools-closed')
    wc.closeDevTools()
    await settled
    return { entry, action: 'closed', isOpen: wc.isDevToolsOpened() }
  }

  if (entry.debuggerAttached) {
    try {
      entry.lettingGo = true
      entry.debugger.detach()
      entry.debuggerAttached = false
      send({ type: 'event', tabId: entry.id, method: 'Inspector.detached', params: { reason: 'devtools-opened' } })
    } catch (error) {
      entry.lettingGo = false
      send({ type: 'error', tabId: entry.id, message: `debugger.detach failed: ${String(error?.message ?? error)}` })
    }
  }

  const settled = waitForDevTools(wc, 'devtools-opened')
  wc.openDevTools({ mode: 'undocked' })
  await settled

  if (wc.isDestroyed() || !wc.isDevToolsOpened()) {
    if (!wc.isDestroyed()) {
      send({
        type: 'error',
        tabId: entry.id,
        message: 'openDevTools did not open (the CDP debugger was probably still attached)',
      })
    }
    return { entry, action: 'opened', isOpen: false }
  }

  attachDebugger(entry)
  return { entry, action: 'opened', isOpen: true }
}

async function finishBlockedInput(ticketId) {
  const current = inputQueue.current
  if (!current || current.view.ticketId !== ticketId || current.stage !== 'blocked') return
  const releases = inputQueue.pendingReleases(ticketId)
  if (releases === undefined) return
  const entry = tabs.get(current.tabId)
  if (releases.length > 0) {
    if (!entry || entry.holder === 'human' || activeTabId !== entry.id || entry.view.webContents.isDestroyed()) return
    for (const held of releases) {
      const params = { ...held.params, type: held.method === 'Input.dispatchMouseEvent' ? 'mouseReleased' : 'keyUp' }
      inputQueue.noteDispatched(ticketId, held.method, params)
      inputQueue.blockCurrent()
      try {
        await entry.debugger.sendCommand(held.method, params)
        inputQueue.noteSettled(ticketId, held.method, params)
      } catch {
        inputQueue.noteSettled(ticketId)
        return
      }
    }
  }
  inputQueue.resolveBlocked(ticketId, 'settled')
}

function finishPick() {
  clearTimeout(pickTimer)
  pickArmed = false
  pickWait = undefined
  actionOverlay?.disarmPick?.()
}

function cancelPick(reason) {
  const wait = pickWait
  finishPick()
  if (typeof wait === 'function') wait({ cancelled: true, reason })
}

const PROBE_TAB_LIMIT = 6

async function probeOpenTabs() {
  const entries = [...tabs.values()]
  const probed = entries.slice(0, PROBE_TAB_LIMIT)
  const tabProbes = []
  let symptom
  for (const entry of probed) {
    if (entry?.sleeping) continue
    const send = entry?.debugger?.sendCommand === undefined
      ? undefined
      : (method, params) => entry.debugger.sendCommand(method, params)
    const probe = await probeTab(send)
    tabProbes.push(probe.caps)
    if (symptom === undefined && probe.symptom !== undefined) symptom = probe.symptom
  }
  const allOk = tabProbes.length > 0 && tabProbes.every(caps => caps.page === 'ok')
  if (allOk) lastSymptom = undefined
  return {
    tabProbes,
    tabProbeOmitted: Math.max(0, entries.length - probed.length),
    symptom: allOk ? undefined : (symptom ?? lastSymptom),
  }
}

function windowFact() {
  if (shell == null) return 'absent'
  if (shell.isDestroyed()) return 'destroyed'
  if (!shell.isVisible()) return 'hidden'
  if (shell.isMinimized()) return 'minimized'
  return 'visible'
}

async function handle(command) {
  switch (command.op) {
    case 'diagnose': {
      const queue = inputQueue.status()
      const humanHeld = [...tabs.values()].filter(entry => entry.holder === 'human').length
      const probe = await probeOpenTabs()
      const memory = collectMemorySummary()
      send({
        type: 'diagnosed',
        id: command.id,
        facts: {
          instance: 'electron',
          backend: 'electron',
          ownedTabs: tabs.size,
          humanHeld,
          window: windowFact(),
          queue: { queued: queue.queued, blocked: queue.blocked, activeWrite: queue.activeWrite === true },
          bridge: 'up',
          generation: queue.epoch,
          download: 'manager',
          idle: idleController.status(),
          ...(memory === undefined ? {} : { memory }),
          tabProbes: probe.tabProbes,
          ...(probe.tabProbeOmitted > 0 ? { tabProbeOmitted: probe.tabProbeOmitted } : {}),
          ...(probe.symptom === undefined ? {} : { symptom: probe.symptom }),
        },
      })
      return
    }
    case 'reattach': {
      idleController.noteActivity()
      let kept = 0
      for (const entry of tabs.values()) {
        if (entry?.view?.webContents === undefined || entry.view.webContents.isDestroyed()) continue
        attachDebugger(entry)
        kept += 1
      }
      send({ type: 'reattached', id: command.id, kept })
      return
    }
    case 'pick': {
      idleController.noteActivity()
      const entry = activeTabId === undefined ? undefined : tabs.get(activeTabId)
      if (entry === undefined || shell == null || shell.isDestroyed()) {
        send({ type: 'picked', id: command.id, ok: false, reason: 'no-target' })
        return
      }
      if (entry.holder === 'human') {
        send({ type: 'picked', id: command.id, ok: false, reason: 'human' })
        return
      }
      const tabId = entry.id
      pickArmed = true
      try {
        const hit = await new Promise(resolve => {
          pickWait = resolve
          actionOverlay?.armPick?.(value => {
            clearTimeout(pickTimer)
            const wait = pickWait
            pickWait = undefined
            if (typeof wait === 'function') wait(value)
          })
          pickTimer = setTimeout(() => {
            const wait = pickWait
            pickWait = undefined
            if (typeof wait === 'function') wait({ cancelled: true, reason: 'timeout' })
          }, 20000)
        })
        if (hit?.cancelled === true || activeTabId !== tabId || tabs.get(tabId)?.holder === 'human') {
          send({ type: 'picked', id: command.id, ok: false, reason: hit?.reason ?? 'cancelled' })
          return
        }
        const described = await describePick(
          (method, params) => entry.debugger.sendCommand(method, params),
          hit.x,
          hit.y,
        )
        send({ type: 'picked', id: command.id, tabId, ...described })
      } catch {
        send({ type: 'picked', id: command.id, ok: false, reason: 'miss' })
      } finally {
        finishPick()
      }
      return
    }
    case 'show-window': {
      idleController.noteActivity()
      try {
        const window = ensureShell(command.size)
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
        if (tabs.size === 0) {
          const entry = openTab('about:blank', command.size, { announce: true })
          await entry.ready
          await entry.foregroundReady
          if (window.isDestroyed() || !tabs.has(entry.id)) throw new Error('网页窗口已关闭')
        }
        send({ type: 'window-shown', id: command.id })
      } catch (error) {
        send({ type: 'window-shown', id: command.id, error: { message: String(error?.message ?? error) } })
      }
      return
    }
    case 'open': {
      idleController.noteActivity()
      if (command.keepAlive === true) keepAlive = true
      const entry = openTab(command.url, command.size, {
        foreground: command.foreground !== false,
        ...(command.ticket === undefined || command.ticket === null ? {} : { ticket: command.ticket }),
      })
      await entry.ready
      await entry.foregroundReady
      send({
        type: 'opened',
        id: command.id,
        tabId: entry.id,
        url: entry.view.webContents.getURL(),
        title: entry.view.webContents.getTitle(),
        foreground: entry.foregrounded,
      })
      return
    }
    case 'cdp': {
      idleController.noteActivity()
      const entry = tabs.get(command.tabId)
      if (entry === undefined) {
        send({ type: 'cdp', id: command.id, error: { message: `unknown tab ${String(command.tabId)}` } })
        return
      }
      if (entry.sleeping) {
        send({ type: 'cdp', id: command.id, error: { message: `BROWSER_TAB_SLEEPING: tab ${entry.id} is sleeping; activate it to reload` } })
        return
      }
      entry.lastActiveAt = Date.now()
      inFlightCdpCounts.set(entry.id, (inFlightCdpCounts.get(entry.id) ?? 0) + 1)
      try {
        await entry.ready
        if (entry.holder === 'human' && humanBlocksCommand(entry.holder, command.method)) {
          throw new Error(`BROWSER_HUMAN_HOLDING: tab ${entry.id} is under human control`)
        }
        if (pickArmed && pickBlocksCommand(command.method)) {
          throw new Error('BROWSER_PICK_ACTIVE: element pick is armed')
        }
        const needsTicket = command.method.startsWith('Input.') || command.method === 'Page.bringToFront'
        if (command.ticket !== undefined) {
          const verdict = inputQueue.verifyTicket(command.ticket, command.tabId)
          if (verdict !== 'ok') {
            throw new Error(`BROWSER_WINDOW_INPUT_${verdict.toUpperCase().replace(/-/g, '_')}: input dispatch refused (${verdict})`)
          }
        }
        if (needsTicket && command.ticket === undefined) throw new Error('BROWSER_WINDOW_INPUT_MISSING_TICKET: input dispatch refused')
        if (command.method.startsWith('Input.')) {
          if (entry.id !== activeTabId || shell?.isMinimized() || !shell?.isVisible()) {
            throw new Error('BROWSER_TAB_NOT_VISIBLE: input target is not the active visible tab')
          }
          inputQueue.noteDispatched(command.ticket.ticketId, command.method, command.params)
        }
        if (command.method === 'Dsh.captureBegin' || command.method === 'Dsh.captureEnd') {
          const {token,file} = command.params
          const current = scriptCaptures.get(entry.id)
          if (command.method === 'Dsh.captureBegin') {
            if (entry.holder === 'human') throw Error('BROWSER_HUMAN_HOLDING')
            if (current && (current.done || current.contents !== entry.view.webContents
              || current.contents.isDestroyed())) endCapture(entry.id)
            if (scriptCaptures.has(entry.id)) throw Error('BROWSER_TAB_BUSY')
            scriptCaptures.set(entry.id,{token,file,contents:entry.view.webContents})
          } else if (current?.token === token) endCapture(entry.id)
          send({type:'cdp',id:command.id,result:{}})
          return
        }
        if (command.method === 'Dsh.projectTyping') {
          await projectAction(entry, command.params ?? {}, true)
          send({ type: 'cdp', id: command.id, result: {} })
          return
        }
        if (command.method === 'Dsh.armDownload' || command.method === 'Dsh.cancelDownload' || command.method === 'Dsh.saveInline'
          || command.method === 'Dsh.downloadStatus' || command.method === 'Dsh.revealDownload') {
          const writing = command.method !== 'Dsh.downloadStatus' && command.method !== 'Dsh.revealDownload'
          if (writing && entry.holder === 'human') throw new Error('BROWSER_HUMAN_HOLDING: tab is under human control')
          const ownerId = String(command.params?.ownerId ?? '')
          const taskId = String(command.params?.taskId ?? '')
          let result
          if (command.method === 'Dsh.armDownload') result = browserDownloads.arm(entry.id, ownerId)
          else if (command.method === 'Dsh.downloadStatus') {
            result = taskId.length > 0
              ? browserDownloads.status(taskId, ownerId)
              : browserDownloads.latest(entry.id, ownerId)
          }
          else if (command.method === 'Dsh.cancelDownload') result = browserDownloads.cancel(taskId, ownerId)
          else if (command.method === 'Dsh.revealDownload') result = browserDownloads.reveal(taskId, ownerId)
          else result = await browserDownloads.saveInline({
            sessionId: entry.id,
            ownerId,
            url: command.params?.url,
            fetch: (target) => fetchDownload(entry.view.webContents, target),
          })
          send({ type: 'cdp', id: command.id, result })
          sendVideoDownloadState()
          return
        }
        if (command.method === 'Page.handleJavaScriptDialog' && prompts().answer(command.tabId, command.params ?? {})) {
          send({ type: 'cdp', id: command.id, result: {} })
          return
        }
        let timer
        const timeout = new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            const timeoutError = new Error(`cdp command timed out after ${CDP_COMMAND_TIMEOUT_MS}ms: ${command.method}`)
            timeoutError.code = 'CDP_COMMAND_TIMEOUT'
            timeoutError.timeoutMs = CDP_COMMAND_TIMEOUT_MS
            timeoutError.method = command.method
            reject(timeoutError)
          }, CDP_COMMAND_TIMEOUT_MS)
        })
        let result
        try {
          const cdpParams = command.params ?? {}
          const dispatchCdp = () => command.cdpSessionId
            ? entry.debugger.sendCommand(command.method, cdpParams, command.cdpSessionId)
            : entry.debugger.sendCommand(command.method, cdpParams)
          const operation = command.method === 'Page.captureScreenshot'
            ? captureScreenshot(entry, cdpParams, timeout)
            : command.ticket !== undefined && !command.method.startsWith('Input.')
              ? inputQueue.enqueueWindowWrite(dispatchCdp, { ticket: command.ticket, kind: WRITE_BG_READ })
              : dispatchCdp()
          if (command.method.startsWith('Input.')) {
            void operation.then(() => {
              inputQueue.noteSettled(command.ticket.ticketId, command.method, command.params)
              void finishBlockedInput(command.ticket.ticketId)
            }, () => {
              inputQueue.noteSettled(command.ticket.ticketId)
              void finishBlockedInput(command.ticket.ticketId)
            })
          } else if (command.ticket !== undefined) {
            void operation.then(() => finishBlockedInput(command.ticket.ticketId), () => finishBlockedInput(command.ticket.ticketId))
          }
          result = await Promise.race([operation, timeout])
        } finally {
          clearTimeout(timer)
        }
        send({ type: 'cdp', id: command.id, result: result === undefined ? {} : result })
        if (command.method === 'Input.dispatchMouseEvent' && command.params?.type !== 'mouseReleased') {
          void projectAction(entry, command.params ?? {})
        }
      } catch (error) {
        const message = String(error?.message ?? error)
        const hostTimeout = error?.code === 'CDP_COMMAND_TIMEOUT'
        send({ type: 'cdp', id: command.id, error: {
          message,
          ...(hostTimeout ? { code: error.code, timeoutMs: error.timeoutMs, method: error.method } : {}),
        } })
      } finally {
        const nextCount = (inFlightCdpCounts.get(entry.id) ?? 1) - 1
        if (nextCount <= 0) inFlightCdpCounts.delete(entry.id)
        else inFlightCdpCounts.set(entry.id, nextCount)
      }
      return
    }
    case 'activate': {
      idleController.noteActivity()
      if (tabs.get(command.tabId)?.holder === 'human') {
        send({ type: 'activated', id: command.id, error: { message: 'BROWSER_HUMAN_HOLDING: tab is under human control' } })
        return
      }
      if (tabs.get(command.tabId)?.displayRegistered === false) {
        send({ type: 'activated', id: command.id, error: { message: 'BROWSER_TAB_NOT_HELD: popup registration has not been confirmed' } })
        return
      }
      const verdict = inputQueue.verifyTicket(command.ticket, command.tabId)
      if (verdict !== 'ok') {
        send({
          type: 'activated',
          id: command.id,
          error: { message: `BROWSER_WINDOW_INPUT_${verdict.toUpperCase().replace(/-/g, '_')}: activation refused (${verdict})` },
        })
        return
      }
      if (shell !== undefined && !shell.isDestroyed()) {
        if (shell.isMinimized()) shell.restore()
        if (!shell.isVisible()) shell.showInactive()
      }
      const targetEntry = tabs.get(command.tabId)
      activateTab(command.tabId)
      if (targetEntry?.wakeReady !== undefined) await targetEntry.wakeReady
      send({ type: 'activated', id: command.id, tabId: command.tabId })
      return
    }
    case 'acquire-input': {
      idleController.noteActivity()
      const tabId = typeof command.tabId === 'string' ? command.tabId : undefined
      if (tabId === undefined || (tabId !== '' && !tabs.has(tabId))) {
        send({ type: 'input-denied', id: command.id, reason: 'unknown-tab' })
        return
      }
      const requestId = typeof command.requestId === 'string' && command.requestId.length > 0
        ? command.requestId
        : `host-${String(command.id)}`
      const budgetMs = typeof command.budgetMs === 'number' && Number.isFinite(command.budgetMs) && command.budgetMs > 0
        ? command.budgetMs
        : 15000
      const defer = command.deferHuman === true ? () => {
        if (tabId === activeTabId || tabs.get(activeTabId)?.holder !== 'human') return false
        send({ type: 'input-deferred', requestId })
        return true
      } : undefined
      const result = await inputQueue.acquire({ requestId, tabId, budgetMs, defer })
      if (result.status === 'acquired') {
        send({ type: 'input-ticket', id: command.id, ticket: result.ticket })
      } else {
        send({ type: 'input-denied', id: command.id, reason: result.status })
      }
      return
    }
    case 'register-created': {
      const entry = tabs.get(command.tabId)
      const accepted = entry !== undefined && entry.creationId === command.creationId
        && command.accepted === true && tabs.has(entry.openerTabId)
        && entry.openerControlEpoch === inputQueue.controlEpoch
      if (entry && entry.creationId === command.creationId) {
        entry.displayRegistered = accepted
        entry.registerCreated?.(accepted)
      }
      send({ type: 'created-registered', id: command.id, accepted })
      return
    }
    case 'release-input': {
      const outcome = inputQueue.release(String(command.ticketId))
      if (outcome.reason === 'blocked') await finishBlockedInput(String(command.ticketId))
      send({ type: 'input-released', id: command.id, ok: outcome.ok, ...(outcome.stage === undefined ? {} : { stage: outcome.stage }) })
      return
    }
    case 'cancel-input': {
      const result = await inputQueue.cancel(String(command.ticketId))
      if (result.status === 'blocked') await finishBlockedInput(inputQueue.current?.view.ticketId)
      send({ type: 'input-cancel-ack', id: command.id, status: result.status, stage: result.stage })
      return
    }
    case 'resolve-blocked': {
      const current = inputQueue.current
      if (command.evidence === 'endpoint-destroyed' && current?.view.ticketId === command.ticketId) {
        const entry = tabs.get(current.tabId)
        if (current.tabId !== '' && (entry === undefined || entry.view === undefined || entry.view.webContents.isDestroyed())) inputQueue.confirmEndpointDestroyed(current.tabId)
      }
      const ok = inputQueue.resolveBlocked(String(command.ticketId), String(command.evidence))
      send({ type: 'input-block-resolved', id: command.id, ok })
      return
    }
    case 'devtools': {
      idleController.noteActivity()
      const result = await inputQueue.enqueueWindowWrite(() => toggleDevTools(), { kind: WRITE_BG_READ })
      if (result === undefined) {
        send({ type: 'devtools', id: command.id, error: { message: 'no active tab to toggle devtools on' } })
        return
      }
      send({
        type: 'devtools',
        id: command.id,
        tabId: result.entry.id,
        action: result.action,
        isOpen: result.isOpen,
      })
      return
    }
    case 'control': {
      idleController.noteActivity()
      const tabId = typeof command.tabId === 'string' ? command.tabId : activeTabId
      if (tabId === undefined || !tabs.has(tabId)) {
        send({ type: 'control-ack', id: command.id, error: { message: `unknown tab ${String(tabId ?? '(none)')}` } })
        return
      }
      const holder = command.holder === 'human' ? 'human' : 'agent'
      await setHolder(tabId, holder)
      send({ type: 'control-ack', id: command.id, tabId, holder })
      return
    }
    case 'elicitation-show': {
      idleController.noteActivity()
      showElicitation(command)
      return
    }
    case 'elicitation-clear': {
      idleController.noteActivity()
      clearElicitation(command)
      return
    }
    case 'close': {
      idleController.noteActivity()
      if (tabs.get(command.tabId)?.holder === 'human') {
        send({ type: 'closed', id: command.id, error: { message: 'BROWSER_HUMAN_HOLDING: tab is under human control' } })
        return
      }
      closeTab(command.tabId)
      send({ type: 'closed', id: command.id, tabId: command.tabId })
      return
    }
    case 'list': {
      send({
        type: 'list',
        id: command.id,
        tabs: [...tabs.values()].filter(entry => !isInternalTab(entry)).map(entry => ({
          id: entry.id,
          url: entry.sleeping ? (entry.savedUrl || 'about:blank') : entry.view.webContents.getURL(),
          title: entry.sleeping ? (entry.savedTitle || '') : entry.view.webContents.getTitle(),
          active: entry.id === activeTabId,
          ...(entry.sleeping ? { sleeping: true } : {}),
        })),
      })
      return
    }
    case 'bar': {
      const rendered = tabBar === undefined || !tabBar.webContents || tabBar.webContents.isDestroyed()
        ? -1
        : await tabBar.webContents.executeJavaScript('document.querySelectorAll(".tab").length').catch(() => -1)
      send({
        type: 'bar',
        id: command.id,
        tabs: tabs.size,
        rendered: typeof rendered === 'number' ? rendered : -1,
        active: activeTabId,
      })
      return
    }
    case 'dispose': {
      idleController.cancel()
      stopBackgroundTimers()
      browserHistory?.flush()
      promptBridge?.close()
      inputQueue.revokeAll('disposed')
      send({ type: 'disposed', id: command.id })
      for (const id of [...tabs.keys()]) closeTab(id)
      if (shell !== undefined && !shell.isDestroyed()) shell.destroy()
      if (connection !== undefined) connection.end()
      setTimeout(() => { app.quit() }, 100)
      return
    }
    default:
      send({ type: 'error', id: command.id, message: `unknown op ${String(command.op)}` })
  }
}

app.on('window-all-closed', () => {
  if (connection === undefined) app.quit()
})

app.whenReady().then(() => {
  announce('host-ready')
  getHistoryController()
  gatewayHost = createGatewayHost({
    ipcMain,
    getTabBar: () => tabBar,
    getActiveTab: () => (activeTabId !== undefined ? tabs.get(activeTabId) : undefined),
    getGatewayTab: findGatewayTab,
    openGatewayTab,
    closeGatewayTab,
    returnFromGatewayTab,
    selectTab: (tabId) => {
      const target = tabs.get(tabId)
      if (!target || isInternalTab(target)) return
      idleController.noteActivity()
      inputQueue.noteHumanSelect()
      selectTarget = tabId
      if (selectWriteActive) return
      selectWriteActive = true
      void inputQueue.enqueueWindowWrite(() => {
        selectWriteActive = false
        const chosen = selectTarget
        selectTarget = undefined
        if (chosen !== undefined) {
          const entry = tabs.get(chosen)
          if (entry && !isInternalTab(entry)) activateTab(chosen)
        }
      }, { kind: WRITE_HUMAN })
    },
    controlState: () => controlStatePayload(),
  })
  ipcMain.on('dsh-video-download', (...args) => { idleController.noteActivity(); handleVideoDownload(...args) })
  ipcMain.on('dsh-history', (event, action, payload) => { idleController.noteActivity(); getHistoryController().handleHistoryIpc(event, action, payload) })
  ipcMain.on('dsh-url-suggest', (event, action, payload) => { idleController.noteActivity(); getHistoryController().handleUrlSuggestIpc(event, action, payload) })
  ipcMain.on('dsh-tab-select', (_event, id) => {
    idleController.noteActivity()
    if (!tabs.has(id)) return
    inputQueue.noteHumanSelect()
    selectTarget = id
    if (selectWriteActive) return
    selectWriteActive = true
    void inputQueue.enqueueWindowWrite(() => {
      selectWriteActive = false
      const target = selectTarget
      selectTarget = undefined
      if (target !== undefined && tabs.has(target)) activateTab(target)
    }, { kind: WRITE_HUMAN })
  })
  ipcMain.on('dsh-tab-close', (_event, id) => { idleController.noteActivity(); closeTab(id) })
  ipcMain.on('dsh-tab-create', () => { idleController.noteActivity(); void openTab('about:blank', undefined, { announce: true }) })
  ipcMain.on('dsh-nav', (_event, payload) => {
    idleController.noteActivity()
    const { action, url } = payload ?? {}
    handleNav(action, url)
  })
  ipcMain.on('dsh-control', (_event, payload) => {
    idleController.noteActivity()
    const { action, tabId } = payload ?? {}
    if (typeof tabId !== 'string' || !tabs.has(tabId) || (action !== 'take' && action !== 'hand')) return
    setHolder(tabId, action === 'take' ? 'human' : 'agent')
  })
  ipcMain.on('dsh-elicitation-action', (_event, payload) => {
    idleController.noteActivity()
    const id = typeof payload?.id === 'string' ? payload.id : ''
    const action = typeof payload?.action === 'string' && payload.action.length > 0 ? payload.action : 'released'
    if (id === '' || activeElicitation === null || activeElicitation.id !== id) return
    const prompt = activeElicitation
    const tabId = prompt.tabId
    activeElicitation = null
    sendElicitationState()
    if (prompt.kind === 'human_takeover' && typeof tabId === 'string' && tabs.has(tabId)) {
      void setHolder(tabId, 'agent')
    }
    send({ type: 'elicitation-action', id, action: prompt.kind === 'human_takeover' ? 'released' : action, ...(typeof tabId === 'string' ? { tabId } : {}) })
  })

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'fileMenu' },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', click: () => runEditAction('undo') },
        { label: '重做', accelerator: 'CmdOrCtrl+Shift+Z', click: () => runEditAction('redo') },
        { type: 'separator' },
        { label: '剪切', accelerator: 'CmdOrCtrl+X', click: () => runEditAction('cut') },
        { label: '复制', click: () => runEditAction('copy') },
        { label: '粘贴', accelerator: 'CmdOrCtrl+V', click: () => runEditAction('paste') },
        { label: '全选', click: () => runEditAction('selectAll') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'forceReload' },
        { label: '切换开发者工具', accelerator: 'Ctrl+Shift+I', click: () => { void toggleDevTools() } },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
    {
      label: '历史',
      submenu: [
        { label: '历史记录', accelerator: 'CmdOrCtrl+H', click: () => { getHistoryController().openOrFocusHistoryTab() } },
        { label: '重新打开关闭的标签页', accelerator: 'CmdOrCtrl+Shift+T', click: () => { getHistoryController().reopenClosedTab() } },
      ],
    },
    { role: 'windowMenu' },
  ]))

  const onConnection = (socket) => {
    if (connection !== undefined && !connection.destroyed) {
      socket.destroy()
      return
    }
    connection = socket
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.trim() === '') continue
        let command
        try {
          command = JSON.parse(line)
        } catch {
          send({ type: 'error', message: 'malformed command line' })
          continue
        }
        if (command?.type === 'gateway-state') {
          gatewayHost?.setState(command.state)
          continue
        }
        if (command?.type === 'gateway-heartbeat') {
          gatewayHost?.heartbeat()
          continue
        }
        void handle(command)
      }
    })
    socket.on('error', () => {
      if (connection === socket) connection = undefined
    })
    socket.on('close', () => {
      if (connection !== socket) return
      connection = undefined
      endAllCaptures()
      if (!keepAlive) app.quit()
    })
  }

  const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost']

  const listenOnLoopback = (index) => {
    if (index >= LOOPBACK_HOSTS.length) {
      process.stdout.write(`${JSON.stringify({ type: 'error', message: 'cannot listen on any loopback host' })}\n`)
      app.quit()
      return
    }
    const host = LOOPBACK_HOSTS[index]
    const server = net.createServer(onConnection)
    server.once('error', () => {
      try { server.close() } catch {  }
      listenOnLoopback(index + 1)
    })
    server.listen(0, host, () => {
      const address = server.address()
      process.stdout.write(`${JSON.stringify({ type: 'listening', port: address.port, host })}\n`)
    })
  }

  listenOnLoopback(0)
})

module.exports = { normalizeAddress, handleNav, shouldBlockPageInput, shouldBlockEditAction }
