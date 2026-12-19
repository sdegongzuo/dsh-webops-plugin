/**
 * Electron 窗口宿主：开**一个真正的窗口**，里面承载多个标签页。
 *
 * ## 为什么要有这么一个子进程
 *
 * dsh 桌面端的 host 平面跑在**纯 Node** 子进程里（`node.exe .../dsh-desktop-host/lib/index.js`），
 * 它拿不到 Electron 的 `BrowserWindow`，所以插件无法在 host 进程里直接开窗口。
 * 这个文件由插件在需要时 `spawn` 成 **Electron 应用**，窗口由它创建，
 * 每个标签页的 `webContents.debugger`（就是 CDP）让插件继续用同一套 CDP 命令驱动页面 ——
 * `Page.navigate` / `Runtime.evaluate` / `Accessibility.getFullAXTree` / `Page.captureScreenshot`
 * 一个都不用改。
 *
 * ## 窗口结构：`BaseWindow` + 两个 `WebContentsView`
 *
 * ```
 * ┌─ BaseWindow（壳）──────────────────────────────┐
 * │ WebContentsView #1：tabbar.html（顶部 76px 标签条）│
 * │  ├ 标签行 40px（+ 号、标签、hint）                 │
 * │  └ 地址栏行 36px（←/→/⟳ + URL 输入框）            │
 * │ WebContentsView #2：当前标签（z 序在标签条之下）    │
 * │  └ 页面内容，attach 了 debugger                  │
 * └─────────────────────────────────────────────────┘
 * ```
 *
 * Electron 没有原生标签页，所以标签条自己画。**为什么用 `BaseWindow` 而不是
 * `BrowserWindow`**：`BrowserWindow` 自带的主 `webContents` 是一块全窗口的合成层，
 * 实测（Electron 44 / Windows）它会盖住 `contentView.addChildView` 加进来的子视图 ——
 * 表现是「标签条画出来了、页面内容永远灰屏」。`BaseWindow` 没有主 webContents，
 * 标签条和页面内容都是显式定界的 `WebContentsView`，层级只由插入顺序决定：
 * 标签条永远最后插入（最顶层）。点击通过 preload 的 IPC 回到主进程。
 * 标签内容用 `WebContentsView` —— 它是被 embed 的 `webContents`，
 * 因此和单窗口时代一样能 attach debugger。
 *
 * ## 主进程 ↔ tabbar 页的 IPC 约定
 *
 * - 主进程 `webContents.send('dsh-tabs', tabs)` → tabbar 页重画标签行；
 *   tabbar 页 `window.dshTabBar.{select,close,create}` → `ipcMain.on('dsh-tab-*')`。
 * - 主进程 `webContents.send('dsh-nav-state', state)` → tabbar 页同步地址栏
 *   （`{ url, canGoBack, canForward }`）；tabbar 页 `window.dshTabBar.nav(action, url?)`
 *   → `ipcMain.on('dsh-nav')`，`action ∈ 'back' | 'forward' | 'reload' | 'navigate'`。
 * - 主进程 `webContents.send('dsh-control-state', { tabId, holder })` → tabbar 页同步
 *   控制权按钮与状态条；tabbar 页 `window.dshTabBar.control(action)` →
 *   `ipcMain.on('dsh-control')`，`action ∈ 'take' | 'hand'`（§6.5）。
 *
 * ## 通道：TCP，不是 stdio
 *
 * 踩过的坑：Electron（Windows）主进程的 `process.stdin` **会立刻 EOF**，
 * 一旦 `on('end')` 里收尾就把 app 关了，表现是「窗口刚建好就自己没了」。
 * stdout 是通的，所以反向来：子进程监听回环（优先 `127.0.0.1`，失败退 `localhost`，
 * 见下面的 `listenOnLoopback`），把**端口与实际用的主机名**从 stdout 宣布出来 ——
 * 只宣布端口的话，父进程连错名字就是「本机连本机也连不上」。
 *
 * ## 另三个必须踩准的时机（都表现为「命令发出去永远不回」或窗口自己消失）
 *
 * - 窗口 `new` 出来就 `debugger.attach()` → 命令挂住。要等 `dom-ready`。
 * - 建页面后不显式 `loadURL()` → 不发起导航，`dom-ready` 永远不来。哪怕加载 `about:blank`。
 * - 父进程一断连就 `app.quit()` → 演示时窗口根本留不下来。见 `keepAlive`。
 *
 * ## 协议（一条 TCP 连接，JSON Lines）
 *
 * 父 → 子：
 * - `{ op: 'open', id, url, size?, keepAlive?, foreground?, ticket? }`
 * - `{ op: 'cdp', id, tabId, method, params, ticket? }`
 * - `{ op: 'activate', id, tabId, ticket? }`
 * - `{ op: 'acquire-input', id, requestId, tabId, budgetMs }`
 * - `{ op: 'release-input', id, ticketId }`
 * - `{ op: 'cancel-input', id, ticketId }`（候补按 requestId、当前票按 ticketId）
 * - `{ op: 'resolve-blocked', id, ticketId, evidence }`（`settled` / `endpoint-destroyed`）
 * - `{ op: 'devtools', id }`（切换活动标签的开发者工具；等状态落定才回）
 * - `{ op: 'control', id, tabId?, holder }`（§6.5 切控制权；`tabId` 省略时用前台标签）
 * - `{ op: 'close', id, tabId }`
 * - `{ op: 'list', id }`
 * - `{ op: 'bar', id }`
 * - `{ op: 'dispose', id }`
 *
 * 子 → 父：
 * - `{ type: 'listening', port, host }`（`host` 是**实际**监听的回环名，父进程照它连）
 * - `{ type: 'opened', id, tabId, url, title, foreground }`（无 `id` = 宿主自己开的标签通报；
 *   `foreground` 表示展示段是否真的落了前台）
 * - `{ type: 'cdp', id, result | error }`
 * - `{ type: 'activated', id, tabId | error }`
 * - `{ type: 'input-ticket', id, ticket }` / `{ type: 'input-denied', id, reason }`
 * - `{ type: 'input-released', id, ok, stage? }`
 * - `{ type: 'input-cancel-ack', id, status, stage }`
 * - `{ type: 'input-block-resolved', id, ok }`
 * - `{ type: 'devtools', id, tabId, action, isOpen }`（`isOpen` 是**真实**状态，用来把
 *   `openDevTools` 的静默失败暴露给调用方）
 * - `{ type: 'input-revoked', ticketId, tabId, stage, dispatched, reason }`（无 `id` 的通知：
 *   人工接管 / 控制代次变化 / 窗口销毁撤销了输入权；`dispatched=true` 表示已派发、
 *   结果未知，父进程不得自动重放）
 * - `{ type: 'closed', id?, tabId }`（无 `id` 表示用户自己关的）
 * - `{ type: 'list', id, tabs }`
 * - `{ type: 'bar', id, tabs, rendered, active }`（`rendered` 是标签条 DOM 里的 `.tab` 数，`-1` = 没画出来）
 * - `{ type: 'event', tabId, method, params }`（其中 `Inspector.detached` 是**宿主合成**的让位
 *   信号，`reason` 为 `'devtools-opened'`，与 Electron 原生恒为 `'target closed'` 的 reason 区分；
 *   父进程不得据此推进会话失效）
 * - `{ type: 'takeover', tabId, active }`（人工**或** agent 开合 DevTools；`active` 是**幂等状态位**，
 *   不是计数器 —— agent 自己 toggle 也会收到，父进程无需去重。见方案 4.1.1）
 * - `{ type: 'control', tabId, holder }`（§6.5 控制权变化：人在标签条上按了接管 / 交还。
 *   `holder` 是**幂等状态位**。与上一条 `takeover` 是**两条独立的线** —— 那条说「有人开着
 *   DevTools」，这条说「有人明说现在换他操作」；两条各有各的撤销，互不覆盖）
 * - `{ type: 'control-ack', id, tabId, holder }`（`op: 'control'` 的应答；type 与上面的通知
 *   刻意不同名，同名会让应答被通知分支截胡 —— 见 `handle` 里 `case 'control'` 的注释）
 * - `{ type: 'error', id?, message }`
 *
 * @module dsh-webops-plugin/browser-electron/host
 */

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
const { createHostIdleController } = require('./host-idle.cjs')
const { evaluateMemoryPressure } = require('./memory-pressure.cjs')
const { selectTabsToSleep } = require('./tab-sleeper.cjs')
const net = require('node:net')
const path = require('node:path')
const { constants: fsConstants } = require('node:fs')
const { access, mkdir } = require('node:fs/promises')
const { pathToFileURL } = require('node:url')

// Electron 默认会在退出时落盘，但关闭宿主后父进程可能立刻重启它。先显式完成
// Chromium 的会话存储写入，再允许 app.quit() 继续，避免近期 Cookie/Storage 丢失。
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

/**
 * 后台页面暂时在活动页面下面参与合成；不切换活动标签、不抢焦点。
 *
 * 后台路径的「临时可见性 + 合成层级变更」属于**共享窗口写入**（方案 §3 截图行）：
 * 排进窗口写队列，与输入派发互斥；有界由父进程的命令超时兜底。`WRITE_BG_READ` 让它在
 * 人工接管期间也继续 —— 后台读取不受人工前台保护限制。
 */
async function captureScreenshot(entry, params, timeout) {
  if (params.fromSurface === false) return entry.debugger.sendCommand('Page.captureScreenshot', params)
  const background = entry.id !== activeTabId
  if (background) {
    // 任务的结果（截图数据）原样带回；可见性恢复在 finally 里，不覆盖返回值。
    return inputQueue.enqueueWindowWrite(async () => {
      // 排队期间标签可能已被关掉 / 掉出视图树：没了就直接失败，别动一个不存在的视图。
      if (tabs.get(entry.id) !== entry) throw Error('元素截图目标标签已关闭')
      shell.contentView.addChildView(entry.view, 0)
      entry.view.setVisible(true)
      try {
        return await captureBackgroundBody(entry, params, timeout)
      } finally {
        // 用户可能在截图期间切标签，按当前活动状态恢复，不能覆盖用户选择。
        if (!entry.view.webContents.isDestroyed()) entry.view.setVisible(entry.id === activeTabId)
      }
    }, { kind: WRITE_BG_READ })
  }
  return captureBackgroundBody(entry, params, timeout)
}

/** 前台 / 已临时置可见的后台标签共用的捕获本体（超时与原语义不变）。 */
async function captureBackgroundBody(entry, params, timeout) {
  // 完整页面捕获会重配 surface；先等新帧就绪，避免沿用已释放的旧 surface。
  await Promise.race([entry.view.webContents.capturePage(undefined, { stayHidden: false, stayAwake: true }), timeout])
  if (params.clip === undefined) return await Promise.race([entry.debugger.sendCommand('Page.captureScreenshot', params), timeout])
  // Electron 的后台 clip 路径可能不出帧，整页路径则可以完成；只在宿主内裁剪。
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

// Windows 原生遮挡会把仍可操作的前台标签变成 hidden，真实输入准备门因此误拒。
// 只关闭遮挡计算：后台标签准备、最小化拒写与人工控制门保持原有行为。
// 保留启动方已有的 disable-features，且必须在 app ready 前配置。
if (process.platform === 'win32') {
  const disabled = app.commandLine.getSwitchValue('disable-features').split(',').filter(Boolean)
  if (!disabled.includes('CalculateNativeWinOcclusion')) disabled.push('CalculateNativeWinOcclusion')
  app.commandLine.appendSwitch('disable-features', disabled.join(','))
}

// 实测按需启用独立网页窗口的 CDP；默认关闭，仅监听本机，不改变工具通道。
const diagnosticPort = process.env.DSH_BROWSER_WINDOW_CDP_PORT
if (diagnosticPort !== undefined) {
  if (!/^\d+$/.test(diagnosticPort) || Number(diagnosticPort) < 1 || Number(diagnosticPort) > 65535) {
    throw new Error('DSH_BROWSER_WINDOW_CDP_PORT 必须是 1–65535 的端口号')
  }
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  app.commandLine.appendSwitch('remote-debugging-port', diagnosticPort)
}

/** 标签行高度（像素）。 */
const TAB_STRIP_HEIGHT = 40
/** 地址栏行高度（像素）。 */
const ADDRESS_BAR_HEIGHT = 36
/** 顶部两行（标签行 + 地址栏）合计高度；标签内容区从这条线开始。 */
const TAB_BAR_HEIGHT = TAB_STRIP_HEIGHT + ADDRESS_BAR_HEIGHT
const TAB_BAR_FILE = path.join(__dirname, 'tabbar.html')
const DOWNLOAD_PANEL_FILE = path.join(__dirname, 'video-download-panel.html')
/** 等 `devtools-opened` / `devtools-closed` 落定的上限；超时一律按「没开成」处理。 */
const DEVTOOLS_SETTLE_TIMEOUT_MS = 3000
/**
 * 单条 CDP 命令的等待上限（与父进程 bridge 的默认 `commandTimeoutMs` 对齐）。
 * 超时照样回错误，别让宿主里的 await 永远悬着（`[V33]` 的挂死形态：`Page.captureScreenshot`
 * 在异常路径可能永久不返回；父进程超时后 pending 已删，宿主侧必须自己有终点）。
 */
const CDP_COMMAND_TIMEOUT_MS = 30000

/** 仅拦人工的按下/字符事件；Electron 44 下 CDP press 在此钩子只产生 keyUp。 */
function shouldBlockPageInput(holder, input) {
  return holder === 'agent' && (input?.type === 'keyDown' || input?.type === 'char')
}

/** 页面由 agent 持有时，拒绝会改页面内容或历史状态的原生编辑菜单命令。 */
function shouldBlockEditAction(holder, action) {
  return holder === 'agent' && ['undo', 'redo', 'cut', 'paste'].includes(action)
}

/**
 * 往 stdout 宣布一条**诊断**行。父进程只认 `type === 'listening'`，其它行原样忽略
 * （见 `bridge.ts` 的 `parseAnnouncedAddress`），所以加它不动协议。
 *
 * 为什么必须有（2026-09-24 加）：CI 上 `verify-browser-host` 连着两次**整 20s 超时、
 * 宿主一个字节都没输出**，而同一份产物在本机 843ms 就宣布了端口。父进程那句
 * `the host never announced a port` 分不出三种机制 —— 卡在 shell 的模块加载、
 * 卡在 `app.whenReady()`、还是只是冷启动慢 —— 修法完全不同。这三条线把三段切开：
 *
 *   `host-loaded`  → 脚本已被 require（即 shell 的模块图已加载完、窗口宿主分支走到了）
 *   `host-ready`   → `app.whenReady()` 落定
 *   `listening`    → 回环已监听（真正的对外契约）
 */
function announce(type) {
  // 只在**真的跑在 Electron 主进程里**时宣布：这个文件也被单测 require 进来测内联逻辑
  // （`地址栏（host.cjs 内联逻辑）`），那时往 stdout 写一行会把测试输出弄脏。
  // `process.type === 'browser'` 正是「我是 Electron 主进程」。
  if (process.type !== 'browser') return
  process.stdout.write(`${JSON.stringify({
    type,
    pid: process.pid,
    electron: process.versions.electron,
  })}\n`)
}

announce('host-loaded')

/** 标签页；`debugger` 在 `dom-ready` 之后才有。 */
const tabs = new Map()
let shell
/** 只记我们自己的症状词，不记页面地址或崩溃详情。 */
let lastSymptom
/** 点选等待。写操作在此期间不发到页面。 */
let pickArmed = false
let pickWait
let pickTimer
/** 标签条视图：独立 `WebContentsView`，永远保持最顶层。 */
let tabBar
let actionOverlay
let actionRevision = 0

/** 视觉反馈最多等 200ms，不改变输入命令的结果，也不读取或传输输入内容。 */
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
  } catch { /* 效果失败不影响工具动作。 */ }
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

function isTabBusy(tabId) {
  if (inputQueue.current?.tabId === tabId) return true
  if (typeof browserDownloads.hasActive === 'function' && browserDownloads.hasActive(tabId)) return true
  return false
}

function sleepTab(entry) {
  if (!entry || entry.sleeping === true || entry.isHistoryTab === true) return false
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
  } catch { /* 壳可能已在关闭中 */ }
  try {
    entry.debugger?.removeAllListeners?.()
    if (entry.debuggerAttached) {
      entry.debuggerAttached = false
      entry.debugger.detach()
    }
  } catch { /* 调试器可能已分离 */ }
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
  const candidates = selectTabsToSleep(tabs.values(), {
    activeTabId,
    now: Date.now(),
    sleepAfterMs: pressure.tabSleepMs,
    isBusy: isTabBusy,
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
    // 窗口/渲染进程可能已在销毁途中。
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
  historyController?.detachViews()
  lastNormalContentSize = undefined
  shell = undefined
  activeTabId = undefined
  selectTarget = undefined
  selectWriteActive = false
  // 壳没了 = 窗口重建代次：任何在途输入票都不可能再落地，全部撤销。
  inputQueue.bumpWindowEpoch()
  // 壳没了，立即销毁全部页面及关联监听、定时器和调试器会话（内置历史页不通报）。
  for (const [id, entry] of [...tabs.entries()]) {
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
      // 调试器可能已随视图关闭而分离。
    }
    destroyWebContentsNow(entry.view?.webContents)
    if (!entry.isHistoryTab) send({ type: 'closed', tabId: id })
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
  // 内置历史页挂了 tabbar-preload：严禁导航到外部地址或弹窗，避免特权 preload 泄漏。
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
    try { rememberVideoDownloadDirectory(app, normalized) } catch { /* 记住失败不影响本次复制。 */ }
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

/**
 * 窗口输入权调度器（并发网页操作方案 §4）。
 *
 * 宿主是**唯一**的窗口调度权威：一个窗口同时最多一个有效输入票；所有 agent 引起的
 * 前台变更（激活、真实输入、open 展示、关闭替补）与截图的临时可见性都经过它或它的
 * 写队列。撤销（人工接管 / 控制代次变化 / 窗口销毁）立刻通知父进程，父进程放弃派发，
 * 已派发或状态未知的一律不自动重放。
 */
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
  // 接管粒度为标签页：不因当前前台为人工标签而阻塞其他 agent 标签的打开或输入；
  // 目标标签本身的 holder === 'human' 仍由 cdp / activate 与 BrowserRuntime 严格拦截。
})

/** 父进程断连后是否继续活着（演示用：让窗口留在屏幕上）。 */
let keepAlive = process.env['DSH_BROWSER_WINDOW_KEEP_ALIVE'] === '1'

/** 往父进程写一条消息（连接已断时静默丢弃）。 */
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

/** 往标签条页面推当前标签列表；顺带把地址栏状态一并推过去。 */
function sendTabBar() {
  sendNavState()
  sendControlState()
  sendTabList()
}

/** 只推标签清单（不等地址栏 / 控制权状态 —— 关闭前台标签时那两项要等替补落定）。 */
function sendTabList() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  tabBar.webContents.send('dsh-tabs', [...tabs.values()].map(tab => ({
    id: tab.id,
    title: tab.isHistoryTab ? '历史记录' : tab.sleeping ? (tab.savedTitle || '休眠标签') : tab.view.webContents.getTitle(),
    url: tab.isHistoryTab ? HISTORY_TAB_URL : tab.sleeping ? (tab.savedUrl || 'about:blank') : tab.view.webContents.getURL(),
    active: tab.id === activeTabId,
    ...(tab.sleeping ? { sleeping: true } : {}),
  })))
}

/**
 * 往标签条页面推地址栏状态（只看活动标签）。
 *
 * 没有活动标签时推一份空快照，让输入框清空、前进/后退按钮置灰。
 */
function sendNavState() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (entry === undefined) {
    tabBar.webContents.send('dsh-nav-state', { url: '', canGoBack: false, canForward: false })
    return
  }
  if (entry.isHistoryTab) {
    tabBar.webContents.send('dsh-nav-state', {
      url: HISTORY_TAB_URL,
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

/**
 * 地址栏输入的最小规范化：`trim()` 后若不含 `://` 就补 `https://` 前缀。
 * 空串原样返回（调用方按「忽略」处理）。
 */

/**
 * 往标签条页面推当前标签的**控制权**（§6.5）。
 *
 * 只推活动标签的 —— 按钮管的就是「现在这个页面上归谁」，非活动标签的归属没有展示面。
 * 没有活动标签时推一份空快照（按钮置灰），与 `sendNavState` 同一套兜底。
 */
function sendControlState() {
  if (tabBar === undefined || tabBar.webContents.isDestroyed()) return
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (entry?.isHistoryTab) {
    actionOverlay?.setControl(entry.id, 'human')
    tabBar.webContents.send('dsh-control-state', {
      tabId: '',
      holder: 'human',
      inputBlocked: false,
    })
    return
  }
  const inputBlocked = inputQueue.status().blocked
  // 旧输入未结束时仍消费人工输入，避免与旧按下状态混合；归属本身立即切换。
  actionOverlay?.setControl(entry?.id, inputBlocked ? 'agent' : entry?.holder)
  tabBar.webContents.send('dsh-control-state', {
    tabId: entry === undefined ? '' : entry.id,
    holder: entry === undefined ? 'agent' : entry.holder,
    inputBlocked,
  })
}

/**
 * 切某个标签的持有者（§6.5）。
 *
 * **幂等**：同值重复设置直接返回 —— 标签条上那颗按钮会被连点，不判等就会刷屏上报。
 * 标签不存在时静默忽略（通知可能晚于标签关闭，与 `setTakeover` 同一种容错）。
 *
 * 上报给父进程的那条 `{ type: 'control' }` 是**无 id 的通知**，不是命令应答 ——
 * 父进程据此作废 ref 纪元并拒写（切 human），或只解除封锁、**不恢复**任何 ref（切 agent）。
 *
 * @param tabId - 标签 id。
 * @param holder - `'agent'` 或 `'human'`。
 */
async function setHolder(tabId, holder) {
  const entry = tabs.get(tabId)
  if (entry === undefined || entry.holder === holder) return
  entry.holder = holder
  // 控制代次变化：旧输入票全部失效（方案 §4 内部控制代次；人工接管立即撤销）。
  inputQueue.bumpControlEpoch()
  clearAction()
  send({ type: 'control', tabId, holder })
  sendControlState()
  historyController?.sendHistoryState()
  inputQueue.foregroundChanged()
  // 交还 agent 时，把拖拽留下的按下状态在原标签上抬起，再放开窗口。
  // 人工持有期间不抬起，避免把一次放下打进人工正在操作的页面。
  if (holder === 'agent') {
    const current = inputQueue.current
    if (current?.stage === 'blocked' && current.tabId === tabId) {
      await finishBlockedInput(current.view.ticketId)
    }
  }
}

/** 原生编辑菜单不保证经过页面的 before-input-event；agent 持有时禁止向页面派发菜单编辑。 */
function runEditAction(action) {
  const page = [...tabs.values()].find(tab => !tab.sleeping && tab.view?.webContents && !tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused())
  if (shouldBlockEditAction(inputQueue.status().blocked ? 'agent' : page?.holder, action)) return
  const target = page?.view?.webContents
    ?? (tabBar !== undefined && !tabBar.webContents.isDestroyed() && tabBar.webContents.isFocused()
      ? tabBar.webContents : undefined)
  target?.[action]?.()
}

/**
 * 地址栏输入的最小规范化：`trim()` 后若不含 `://` 就补 `https://` 前缀。
 * 空串原样返回（调用方按「忽略」处理）。
 */
function normalizeAddress(input) {
  const trimmed = String(input ?? '').trim()
  if (trimmed === '' || trimmed.includes('://')) return trimmed
  return `https://${trimmed}`
}

/**
 * 处理地址栏的导航指令；没有活动标签时忽略。
 *
 * 导航是异步的：committed 后 `did-navigate` 会再推一次状态，这里在动作之后
 * `setTimeout(0)` 补一次 —— 让输入框 / 按钮先动起来，两道保险。
 */
function handleNav(action, url) {
  if (action === 'navigate' && String(url ?? '').trim().toLowerCase() === HISTORY_TAB_URL) {
    getHistoryController().openOrFocusHistoryTab()
    return
  }
  const entry = activeTabId !== undefined ? tabs.get(activeTabId) : undefined
  if (entry === undefined) return
  if (entry.isHistoryTab) {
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

/**
 * 重算所有视图的位置：网页内容区从标签条和下载面板下方开始，只有活动标签可见。
 *
 * 用 `setVisible` 而不是把非活动标签从视图树上摘下来 —— 摘下来的 `webContents`
 * 尺寸会变成 0，之后再对它 `Page.captureScreenshot` 会拿到空白或报错。
 *
 * 标签条每次都重新插入到末尾（最顶层）：`addChildView` 是「追加到顶」语义，
 * 新开的标签视图会盖住它，不重排的话标签条就被页面盖住了。
 *
 * ⚠ **退化读数一律不采信**（2026-09-17 真机事故）：窗口最小化 / 隐藏时
 * `shell.getContentBounds()` 返回 `{x:-16000, y:-16000, width:0, height:0}`，
 * 而这条路径上的尺寸**全部**来自它。真机表现是「窗口内容整片变白、只剩壳的
 * backgroundColor，但 CDP 一切正常」—— 因为视图被 `setBounds` 成 0×0 之后
 * **webContents 就不再出帧，把尺寸改回来也救不回**（实测：之后手动补跑一次
 * `layout()` 能把 bounds 修对，画面依旧空白）。所以宁可不跑，也不能跑错。
 *
 * 真机那次是怎么触发的：窗口被最小化期间，插件收到了 `activate`（切标签）→ 跑了一次
 * `layout()` → 视图全成 0 宽 → 用户把窗口恢复回来时**没有任何代码会再跑 layout**
 * （当时只挂了 `'resize'`），于是永远白着。
 */
let lastNormalContentSize

function layout() {
  if (shell === undefined || shell.isDestroyed()) return
  const bounds = shell.getContentBounds()
  if (shell.isMinimized() || !shell.isVisible() || bounds.width <= 0 || bounds.height <= 0) return
  lastNormalContentSize = { width: bounds.width, height: bounds.height }
  const topInset = tabBarHeight()
  // 面板打开时窗口可能很矮。保留原布局，避免给网页视图 0 高度。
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

/**
 * 建壳窗口（只建一次）。
 * @param size - 首次开窗的尺寸。
 * @returns 壳窗口。
 */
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
    // 窗口名给用户看的，所以用中文、且**不看页面标题**：宿主是 `BaseWindow`，
    // 标题只认这一处（页面标题变不会改窗口名）。这么定是为了在任务栏 / Alt-Tab
    // 里一眼认出「这是 dsh 开的网页窗口」，而不是一串网页标题里找哪个是它。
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
  // 恢复 / 重新显示时补跑一次。两道保险各管一类：
  //   - `layout()` 的最小化守卫会跳过「窗口不可见期间的 layout」，那期间新开的标签
  //     视图还没拿到过尺寸，靠这里补；
  //   - 反过来，任何来源的过期几何（用户手动改尺寸、切显示器、DPI 变化）也在这里归位。
  // 只要守卫生效，这些回调在正常路径上是幂等的。
  shell.on('restore', layout)
  shell.on('show', layout)
  shell.on('move', () => { historyController?.layoutPopover() })
  shell.on('minimize', () => { historyController?.closeHistoryPopover() })
  shell.on('hide', () => { historyController?.closeHistoryPopover() })
  shell.on('closed', releaseWindowResources)
  return shell
}

/**
 * 开一个标签页。
 * @param url - 初始地址；空值按 `about:blank` 处理。
 * @param size - 首次开窗的尺寸。
 * @param options - `announce: true` 时在 dom-ready 后向父进程通报 `{ type: 'opened' }`。
 *   **只有非命令创建的标签需要通报**（页面弹窗、标签条「+」）：父进程的会话注册表
 *   只认识 `open` 命令的应答，不通报的话这些标签对 `provider.tabs(list)` 永远不可见。
 *   `foreground: false` 时只建后台标签、不展示（open 的「准备」段，方案 §3）。
 *   `ticket` 是 `open` 命令带来的输入票：展示段由它覆盖，与 Input 派发互斥，
 *   迟到 / 失效即不展示（保留后台标签）。
 * @returns 描述这个标签的记录；`foregroundReady` 等展示段落定（总有终点）。
 */
function watchDownloads(webContents) {
  const ses = webContents.session
  if (ses === undefined || hookedDownloadSessions.has(ses)) return
  hookedDownloadSessions.add(ses)
  ses.on('will-download', (_event, item, contents) => {
    const tab = [...tabs.values()].find(entry => !entry.sleeping && entry.view?.webContents === contents)
    if (tab === undefined) return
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
  try { name = path.basename(new URL(url).pathname) || name } catch { /* 地址没有文件名时用 download。 */ }
  return { body, mime, ...Number.isFinite(declared) ? { expectedSize: declared } : {}, name }
}

function openTab(url, size, options) {
  const window = ensureShell(size)
  const id = `t${++sequence}`
  const view = new WebContentsView({
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  view.setVisible(false)
  window.contentView.addChildView(view, 0)
  view.webContents.on('focus', () => { if (downloadPanelOpen) setDownloadPanel(false) })
  // 网页自己的 contextmenu 仍在页面里触发。这里只挡住 Electron 的原生菜单，
  // 避免右键之后菜单占住窗口，后续工具一直等不到输入。
  view.webContents.on('context-menu', (event) => { event.preventDefault() })

  const entry = {
    id,
    view,
    debugger: view.webContents.debugger,
    ready: undefined,
    debuggerAttached: false,
    // 「这次 detach 是我们自己为了开 DevTools 让位」—— 见下面的监听器与 `toggleDevTools`。
    // 用状态位区分，不靠 reason（Electron 给的 reason 恒为 `target closed`）。
    lettingGo: false,
    // §6.5 控制权：谁在操作这个页面。agent 时原生 overlay 拦鼠标且输入钩子拦键盘；
    // human 时放开，并且父进程侧会作废 ref 纪元、拒掉 agent 的写操作。
    // 与 `lettingGo` 一样是**幂等状态位**，不是计数器。
    holder: options?.humanForeground === true ? 'human' : 'agent',
    creationId: `${inputQueue.epoch}:${id}`,
    openerTabId: options?.openerTabId,
    openerControlEpoch: inputQueue.controlEpoch,
    displayRegistered: options?.openerTabId === undefined,
    lastActiveAt: Date.now(),
    sleeping: false,
  }
  // 调试器的监听只注册一次（对象与 view 同生命周期），attach/detach 可反复。
  entry.debugger.on('message', (_event, method, params) => {
    if (method === 'Page.javascriptDialogOpening') inputQueue.noteDialogBlocked(id)
    send({ type: 'event', tabId: id, method, params })
  })
  entry.debugger.on('detach', (_event, reason) => {
    entry.debuggerAttached = false
    // 人为让位时由 `toggleDevTools` 补发一条 reason 更准的事件 —— 两条都发只会互相矛盾。
    if (entry.lettingGo) {
      entry.lettingGo = false
      return
    }
    send({ type: 'event', tabId: id, method: 'Inspector.detached', params: { reason } })
  })
  // 页面发起的弹窗（window.open / target=_blank）：Electron 默认放行成原生新窗口，
  // 这里拦下并转成我们标签系统里的**新标签页**——与真浏览器行为一致。
  // 只放行 http(s)；about:blank 与自定义 scheme 一律拒绝（防 javascript: 注入）。
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:/i.test(url ?? '')) return { action: 'deny' }
    try {
      // 带上 `openerTabId`：父进程据此把**标签占用**从父标签继承到子标签（实施方案 §5.2）。
      // 不带的话弹窗会变成一个无主的标签 —— 既不在任何对话的清单里、也领不走，
      // 只能靠人重新开一个。
      openTab(url, undefined, { announce: true, openerTabId: id })
    } catch {
      // 开不出来就只拒绝：页面侧表现为 window.open 返回 null，与弹窗拦截一致。
    }
    return { action: 'deny' }
  })
  // §6.5 控制权：键盘在 Chromium 输入边界拦截，鼠标由独立原生 overlay 消费。
  // 不豁免 Ctrl/Alt/Meta：否则 Ctrl+V、Shift+Insert 和浏览器快捷键仍能改变 agent 页面。
  // 只拦 keyDown / char，保留 keyUp；Electron 44 实测 CDP 注入只触发此钩子的 keyUp，
  // 所以 agent 的 webpage_press 仍可用。char 拦截同时覆盖经键盘事件提交的输入法字符。
  view.webContents.on('before-input-event', (event, input) => {
    // 拦截快捷键（含粘贴）、Shift+Insert、普通按键及字符输入；放行 keyUp 以保持 CDP 按键完整。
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
    })
  })
  view.webContents.once('destroyed', () => {
    inputQueue.confirmEndpointDestroyed(id)
    browserDownloads.markUnknown(id)
  })
  watchDownloads(view.webContents)
  // 兜底：正常情况下 `toggleDevTools` 在 `devtools-opened` 时就把调试器接回来了，
  // 这一条只保证「关掉 DevTools 之后一定还连着」（`attachDebugger` 是幂等的）。
  view.webContents.on('devtools-closed', () => { attachDebugger(entry) })

  // 「观察失效」的通知通道（方案 4.1.1）。这两个事件对「agent 触发」与「人工走菜单 / 快捷键 触发」
  // 一视同仁 —— 正是 `toggleDevTools()` 返回值覆盖不到的缺口。必须是**持久**的 `on`（不是 `once`）：
  // 每次开 / 关都要报，`active` 是幂等状态位而非计数器。
  // 与 `waitForDevTools` 里那两个 `once` 并存不冲突 —— `once` 只消费它自己那一次。
  view.webContents.on('devtools-opened', () => { send({ type: 'takeover', tabId: id, active: true }) })
  view.webContents.on('devtools-closed', () => { send({ type: 'takeover', tabId: id, active: false }) })

  // 标题与地址随时会变，标签条与历史记录都要跟着变。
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

  tabs.set(id, entry)
  // 新后台视图只设置自己的尺寸，不在 A 测量/派发期间重排所有已有视图。
  const bounds = window.getContentBounds()
  const topInset = tabBarHeight()
  if (bounds.width > 0 && bounds.height > topInset) view.setBounds({ x: 0, y: topInset, width: bounds.width, height: bounds.height - topInset })
  sendTabList()

  const registrationReady = options?.openerTabId === undefined ? Promise.resolve(true) : new Promise(resolve => {
    entry.registerCreated = accepted => { clearTimeout(entry.registrationTimer); resolve(accepted) }
    entry.registrationTimer = setTimeout(() => entry.registerCreated(false), 15000)
    // 在 debugger-ready 和页面加载之前发送。父进程先同步登记家族，再确认展示。
    send({ type: 'created', tabId: id, openerTabId: options.openerTabId, creationId: entry.creationId })
  })

  // 展示段（方案 §3 open 行）：创建不改变前台，**进入前台**才走调度。
  // - 命令 open 带 ticket：展示由票覆盖，与 Input 派发互斥；票迟到 / 失效即不展示。
  // - 宿主自己开的标签（弹窗 / 「+」）无票：按 agent 自动展示排写队列，等当前输入权
  //   释放；期间人工切了标签（选择代次变化）就取消自动展示，保留后台标签。
  const capturedSelectEpoch = inputQueue.selectEpoch
  const ticket = options?.ticket
  const humanOpen = options?.humanForeground === true
  if (humanOpen) inputQueue.noteHumanSelect()
  entry.foregrounded = false
  entry.foregroundReady = options?.foreground === false
    ? Promise.resolve()
    : registrationReady.then(accepted => accepted ? inputQueue.enqueueWindowWrite(() => {
      // 迟到的人工选择优先：创建后人工切走了，就不抢前台（方案 §6）。
      if (!humanOpen && !inputQueue.autoDisplayEpochAllowed(capturedSelectEpoch)) return
      if (entry.openerTabId !== undefined && (!tabs.has(entry.openerTabId) || entry.openerControlEpoch !== inputQueue.controlEpoch)) return
      activateTab(id)
      entry.foregrounded = true
    }, {
      kind: humanOpen ? WRITE_HUMAN : WRITE_AGENT,
      ...(ticket === undefined ? {} : { ticket }),
    }) : undefined)

  // 必须显式加载：不加载就没有导航，`dom-ready` 不会来，`entry.ready` 永远挂起。
  const requestedUrl = url === undefined || url === '' ? 'about:blank' : url
  // 弹窗先建可 attach 的空白端点，慢/失败页面不推迟 created 登记与 debugger-ready。
  void view.webContents.loadURL(options?.openerTabId === undefined ? requestedUrl : 'about:blank').catch(() => undefined)
  if (options?.announce === true) {
    // 通报放在 dom-ready 之后：此刻调试器已接上（dom-ready 处理器先 attach 再 resolve），
    // 父进程立刻收编会话时 CDP 通道就是可用的；url/title 也已是真实值而非 about:blank。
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
        // 只有页面弹窗知道自己是谁弹的；标签条「+」开的标签不带这个字段 —— 人工新建的
        // 页面不猜主人，父进程会把它留在台账之外（实施方案 §5.2）。
        ...options.openerTabId === undefined ? {} : { openerTabId: options.openerTabId },
      })
      if (options.openerTabId !== undefined) void view.webContents.loadURL(requestedUrl).catch(() => undefined)
    }).catch(() => undefined)
  }
  return entry
}

/**
 * 切到某个标签页。
 * @param id - 标签 id。
 */
function wakeTab(entry) {
  if (!entry || entry.sleeping !== true || shell === undefined || shell.isDestroyed()) return
  const view = new WebContentsView({
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  view.setVisible(false)
  shell.contentView.addChildView(view, 0)
  view.webContents.on('focus', () => { if (downloadPanelOpen) setDownloadPanel(false) })
  view.webContents.on('context-menu', (event) => { event.preventDefault() })
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:/i.test(url ?? '')) return { action: 'deny' }
    try { openTab(url, undefined, { announce: true, openerTabId: entry.id }) } catch { /* ignore */ }
    return { action: 'deny' }
  })
  view.webContents.on('before-input-event', (event, input) => {
    if (!shouldBlockPageInput(inputQueue.status().blocked ? 'agent' : entry.holder, input)) return
    event.preventDefault()
  })
  entry.view = view
  entry.debugger = view.webContents.debugger
  entry.debuggerAttached = false
  entry.sleeping = false
  entry.lastActiveAt = Date.now()
  entry.debugger.on('message', (_event, method, params) => {
    if (method === 'Page.javascriptDialogOpening') inputQueue.noteDialogBlocked(entry.id)
    send({ type: 'event', tabId: entry.id, method, params })
  })
  entry.debugger.on('detach', (_event, reason) => {
    entry.debuggerAttached = false
    if (entry.lettingGo) { entry.lettingGo = false; return }
    send({ type: 'event', tabId: entry.id, method: 'Inspector.detached', params: { reason } })
  })
  entry.ready = new Promise((resolveReady) => {
    view.webContents.once('dom-ready', () => {
      attachDebugger(entry)
      resolveReady()
    })
    view.webContents.once('render-process-gone', (_event, details) => {
      lastSymptom = 'renderer gone'
      send({ type: 'error', tabId: entry.id, message: `renderer gone: ${JSON.stringify(details)}` })
    })
  })
  view.webContents.once('destroyed', () => {
    inputQueue.confirmEndpointDestroyed(entry.id)
    browserDownloads.markUnknown(entry.id)
  })
  watchDownloads(view.webContents)
  view.webContents.on('devtools-closed', () => { attachDebugger(entry) })
  view.webContents.on('devtools-opened', () => { send({ type: 'takeover', tabId: entry.id, active: true }) })
  view.webContents.on('devtools-closed', () => { send({ type: 'takeover', tabId: entry.id, active: false }) })
  view.webContents.on('page-title-updated', (_event, title) => {
    sendTabBar()
    if (!view.webContents.isDestroyed()) browserHistory?.updateTitle(view.webContents.getURL(), title)
  })
  view.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame && entry.id === activeTabId) clearAction() })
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
  const targetUrl = entry.savedUrl || 'about:blank'
  void view.webContents.loadURL(targetUrl).catch(() => undefined)
  logLifecycleMemory('tab-woke', { tabId: entry.id })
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

/**
 * 关掉一个标签页。
 *
 * 关掉的是前台标签时，**替补激活**属于共享窗口写入（方案 §3 close 行）：排进写队列，
 * 不与 Input 派发交叉。等待期间内容区短暂空白（原行为也是先摘视图再重排）。
 * @param id - 标签 id。
 */
function closeTab(id) {
  const entry = tabs.get(id)
  if (entry === undefined) return
  if (!entry.isHistoryTab && !entry.sleeping && entry.view?.webContents && !entry.view.webContents.isDestroyed()) {
    browserHistory?.pushClosedTab({
      url: entry.view.webContents.getURL(),
      title: entry.view.webContents.getTitle(),
      actor: entry.holder,
    })
  } else if (!entry.isHistoryTab && entry.sleeping && entry.savedUrl) {
    browserHistory?.pushClosedTab({
      url: entry.savedUrl,
      title: entry.savedTitle || '',
      actor: entry.holder,
    })
  }
  browserDownloads.markUnknown(id)
  prompts().cancel(id)
  const wasActive = id === activeTabId
  if (wasActive) clearAction()
  tabs.delete(id)
  const next = wasActive ? [...tabs.keys()].at(-1) : undefined
  try {
    if (shell !== undefined && !shell.isDestroyed() && entry.view !== undefined) shell.contentView.removeChildView(entry.view)
  } catch {
    // 壳可能已经在关的过程中。
  }
  // `close()` 走的是「页面请求关闭」的路径，比直接 destroy 温和；关不掉再强杀。
  if (entry.view?.webContents && !entry.view.webContents.isDestroyed()) entry.view.webContents.close()
  if (wasActive) {
    // 先摘掉活动位：等待替补期间没有活动标签，别让旧 id 继续当前台。
    if (pickArmed) cancelPick('closed')
    activeTabId = undefined
    // 清单立即更新（标签数变了）；地址栏 / 控制权状态等替补落定再推。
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
  if (!entry.isHistoryTab) send({ type: 'closed', tabId: id })
}

/**
 * 给标签接上 CDP 调试器（幂等）。
 *
 * 消息/分离监听在 `openTab` 里注册一次 —— `debugger` 对象与 view 同生命周期，
 * detach 后再 attach 不需要重复注册。
 *
 * 与 DevTools 的关系**不是互斥**：只在「打开 DevTools 那一瞬」让位，随后立刻接回，
 * 详见 `toggleDevTools`。
 *
 * ⚠ **re-attach 不保证之前 enable 过的 domain 还在**（实测：每次 attach 后要重新
 * `Runtime.enable` 才能收到 console 事件）。P2 的 console / network 采集器上线后，
 * 这个缺口**没有**在宿主侧补：缓解落在父进程侧 —— 采集器每次 read 前都重新
 * `enable`（见 `browser-cdp/provider.ts` 的 `console()` 与 `NetworkCollector.refresh`），
 * 这比 host 侧维护 enable 清单更稳。detach 窗口内已完成的事件仍然永久丢失，
 * 那是文档写明接受的能力边界（`browser-cdp/network.ts` 文件头），宿主侧不再处理。
 */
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

/**
 * 等一次 DevTools 状态事件。
 *
 * 必须带超时：`openDevTools` 静默失败时不抛错、事件也不来，没有超时就会永远挂住
 * （`[V3]` 那个坑在调用方一侧的形态）。
 *
 * @param wc - 目标标签的 webContents。
 * @param event - `devtools-opened` 或 `devtools-closed`。
 */
function waitForDevTools(wc, event) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, DEVTOOLS_SETTLE_TIMEOUT_MS)
    wc.once(event, () => { clearTimeout(timer); resolve() })
  })
}

/**
 * 切换活动标签的开发者工具，等状态落定才返回。
 *
 * 实测（Electron 44）拿到两条硬结论：
 *
 * 1. **打开前必须先 detach**：插件调试器还 attach 着时调 `openDevTools` 会**静默失败**
 *    —— 不抛错，但 `isDevToolsOpened()` 保持 false。所以让位这一步不可省，而且**只能靠
 *    校验 `isDevToolsOpened()` 判成败**，`try/catch` 什么也抓不到。
 * 2. **打开后可以立刻接回**：DevTools 打开之后，这个 target 就不再排斥第二个调试
 *    客户端了，`devtools-opened` 一落定就 `attach` 即成功（连延迟都不需要）；此后人工
 *    在 DevTools 里操作期间，agent 的 snapshot / 截图 / evaluate 全部照常返回。
 *
 * 所以「让位」只发生在打开那一瞬，不是整个查看期。这推翻了本文件早先版本
 * （`6a0dc8b`）的写法 —— 那里要等到 `devtools-closed` 才接回，等于人工看 DevTools
 * 的全程 agent 都是瞎的。
 *
 * @returns `{ entry, action, isOpen }`；没有活动标签时 `undefined`。
 *   `isOpen` 是宿主的**真实**状态 —— `action: 'opened'` 却带 `isOpen: false` 就是
 *   「让位没成功」，调用方据此报警，而不是当成成功。
 */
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

  // 让位。失败必须报出来 —— 吞掉它就等于让随后的 `openDevTools` 静默失败且无从查起。
  if (entry.debuggerAttached) {
    try {
      entry.lettingGo = true
      entry.debugger.detach()
      entry.debuggerAttached = false
      // reason 实测恒为 `target closed`（主动 detach 也是），区分不出「人为让位」，
      // 所以由这边补一条语义明确的事件；`openTab` 里的监听器会因为 `lettingGo` 让路。
      send({ type: 'event', tabId: entry.id, method: 'Inspector.detached', params: { reason: 'devtools-opened' } })
    } catch (error) {
      entry.lettingGo = false
      send({ type: 'error', tabId: entry.id, message: `debugger.detach failed: ${String(error?.message ?? error)}` })
    }
  }

  // 先把等待挂上再触发动作，否则事件可能在我们开始等之前就过去了。
  const settled = waitForDevTools(wc, 'devtools-opened')
  wc.openDevTools({ mode: 'undocked' })
  await settled

  if (wc.isDestroyed() || !wc.isDevToolsOpened()) {
    // 静默失败：不抛错、也没打开。窗口已经关了的话就不用再报。
    if (!wc.isDestroyed()) {
      send({
        type: 'error',
        tabId: entry.id,
        message: 'openDevTools did not open (the CDP debugger was probably still attached)',
      })
    }
    return { entry, action: 'opened', isOpen: false }
  }

  // 接回来：DevTools 打开之后 target 不再排斥第二个 client。
  attachDebugger(entry)
  return { entry, action: 'opened', isOpen: true }
}

/** 仅释放原动作确实按下的按钮/按键；底层未结束或人工页面不安全时保持 blocked。 */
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
      // 收尾可触发业务事件；不补发按下，不重放原动作。仍用原票记底层占用。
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

/** 处理一条来自父进程的命令。 */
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
      // 展示段也等落定：回执的 foreground 表示这个标签是否真的落在了前台。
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
      try {
        await entry.ready
        // 在最后投递边界裁决，防止父进程检查后、异步准备期间发生接管。
        if (entry.holder === 'human' && humanBlocksCommand(entry.holder, command.method)) {
          throw new Error(`BROWSER_HUMAN_HOLDING: tab ${entry.id} is under human control`)
        }
        if (pickArmed && pickBlocksCommand(command.method)) {
          throw new Error('BROWSER_PICK_ACTIVE: element pick is armed')
        }
        // 真实输入与 bringToFront 是窗口级前台写入：必须带有效输入票（方案 §4）。
        // 票在「测量 → 派发」之间被撤销 / 代次变化时，这里拒绝派发：保证的是**这条命令没发出去**，
        // 不是页面没变过 —— 父进程在这之前（量落点）已经做过 scrollIntoView。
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
        // 私有宿主方法不发送给 Chromium；仅按已解析的节点投影输入位置。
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
        // 给命令包一层超时：超时与真正的命令失败走同一个 catch，复用 cdp 错误消息。
        // timer 必须在 promise settle 后 clearTimeout，别留悬挂的 setTimeout；
        // 否则 [V33]（命令永久挂起）会让宿主里的 await 永远悬着，父进程侧 pending 已删也没用。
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
            // 仅底层 promise 真正结束才核销；外层超时不会结束 Chromium 输入。
            void operation.then(() => {
              inputQueue.noteSettled(command.ticket.ticketId, command.method, command.params)
              void finishBlockedInput(command.ticket.ticketId)
            }, () => {
              inputQueue.noteSettled(command.ticket.ticketId)
              void finishBlockedInput(command.ticket.ticketId)
            })
          } else if (command.ticket !== undefined) {
            // 节点释放等准备收尾也可能晚于 release；实际写完成后再解除占用。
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
      // 激活是 agent 引起的前台变更：必须带有效票（方案 §3 activate 行）。
      const verdict = inputQueue.verifyTicket(command.ticket, command.tabId)
      if (verdict !== 'ok') {
        send({
          type: 'activated',
          id: command.id,
          error: { message: `BROWSER_WINDOW_INPUT_${verdict.toUpperCase().replace(/-/g, '_')}: activation refused (${verdict})` },
        })
        return
      }
      // 窗口被最小化或隐藏时，带有效票的激活先将「dsh网页窗口」恢复可见再切标签与重排，
      // 避免真实输入卡在 BROWSER_TAB_NOT_VISIBLE 或诱发模型误用 CUA 翻找外部浏览器。
      if (shell !== undefined && !shell.isDestroyed()) {
        if (shell.isMinimized()) shell.restore()
        if (!shell.isVisible()) shell.showInactive()
      }
      activateTab(command.tabId)
      send({ type: 'activated', id: command.id, tabId: command.tabId })
      return
    }
    case 'acquire-input': {
      idleController.noteActivity()
      // 窗口输入权申请（方案 §4）。候补至 budgetMs 到期，取消 / 超时明确返回。
      const tabId = typeof command.tabId === 'string' ? command.tabId : undefined
      // 空串 = 窗口级申请（open 的展示段：标签还没建，票覆盖「创建后进入前台」，
      // 方案 §3 open 行）。只有非空且不存在才是 unknown-tab —— 把空串当不存在，
      // open 的票就永远拿不到，只能静默回退无票路径。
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
      const result = await inputQueue.acquire({ requestId, tabId, budgetMs })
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
      // 只有带证据的恢复命令能解除 blocked（方案 §4）：settled 或 endpoint-destroyed。
      const current = inputQueue.current
      if (command.evidence === 'endpoint-destroyed' && current?.view.ticketId === command.ticketId) {
        const entry = tabs.get(current.tabId)
        if (current.tabId !== '' && (entry === undefined || entry.view.webContents.isDestroyed())) inputQueue.confirmEndpointDestroyed(current.tabId)
      }
      const ok = inputQueue.resolveBlocked(String(command.ticketId), String(command.evidence))
      send({ type: 'input-block-resolved', id: command.id, ok })
      return
    }
    case 'devtools': {
      idleController.noteActivity()
      // 切换活动标签的开发者工具。
      //
      // 存在意义有二：让端到端脚本能验证「DevTools 打开后 agent 仍可用」，以及 P3 的
      // 人工接管需要这条通道 —— 菜单里那条只能靠模拟按键触发，验证不了。
      //
      // `toggleDevTools` 落定才回，并把**真实**的 `isOpen` 一起带回：`openDevTools` 会
      // 静默失败（不抛错、`isDevToolsOpened()` 保持 false），回一个说谎的 ack 就是把这个
      // 坑盖住。detach / attach 会动调试器，排进写队列防与 Input 派发交叉。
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
      // §6.5 控制权切换。给端到端脚本与单测用：按钮画在另一个 `WebContentsView` 里，
      // 脚本点不到它 —— 与 `devtools` 那条命令存在的理由同源（菜单里那条只能靠模拟按键）。
      //
      // ⚠ 应答的 type 是 `'control-ack'` 而**不是** `'control'`：`'control'` 是宿主主动
      // 上报的通知类型，父进程的 dispatch 按 type 精确匹配，两者同名会让应答被通知分支
      // 截胡、永远落不到 pending 上（命令挂死到超时）。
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
        tabs: [...tabs.values()].filter(entry => !entry.isHistoryTab).map(entry => ({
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
      // 「标签条到底画出来没有」必须可断言：它是这个宿主唯一一块自己写的 UI，
      // 而宿主没有 stdout 之外的人能看见它。数一下 DOM 里的 `.tab` 节点即可。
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
      // 窗口销毁：旧票全部失效（宿主退出后它们不可能再落地）。
      idleController.cancel()
      stopBackgroundTimers()
      browserHistory?.flush()
      promptBridge?.close()
      inputQueue.revokeAll('disposed')
      send({ type: 'disposed', id: command.id })
      for (const id of [...tabs.keys()]) closeTab(id)
      if (shell !== undefined && !shell.isDestroyed()) shell.destroy()
      // 先让响应出网卡再退；立刻 quit 会把还没 flush 的字节一起带走。
      if (connection !== undefined) connection.end()
      setTimeout(() => { app.quit() }, 100)
      return
    }
    default:
      send({ type: 'error', id: command.id, message: `unknown op ${String(command.op)}` })
  }
}

app.on('window-all-closed', () => {
  // 父进程仍连接时保留轻量宿主并进入空闲退出倒计时；仅父进程已断开时随窗口关闭退出。
  if (connection === undefined) app.quit()
})

app.whenReady().then(() => {
  announce('host-ready')
  getHistoryController()
  ipcMain.on('dsh-video-download', (...args) => { idleController.noteActivity(); handleVideoDownload(...args) })
  ipcMain.on('dsh-history', (event, action, payload) => { idleController.noteActivity(); getHistoryController().handleHistoryIpc(event, action, payload) })
  ipcMain.on('dsh-url-suggest', (event, action, payload) => { idleController.noteActivity(); getHistoryController().handleUrlSuggestIpc(event, action, payload) })
  // 人工切标签：更新选择代次（迟到自动展示据此取消），切换本身进写队列 ——
  // 在输入临界区结束后应用，且连续多次只保留最后一次明确选择（方案 §6）。
  ipcMain.on('dsh-tab-select', (_event, id) => {
    idleController.noteActivity()
    if (!tabs.has(id)) return
    inputQueue.noteHumanSelect()
    selectTarget = id
    // 队列里已有未执行的 select 任务：它会读到最新的 selectTarget，不必再排一个。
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
  // §6.5 控制权按钮。`action: 'take'` = 接管（设 human），其余（含 `'hand'`）= 交还（设 agent）。
  // 只作用于**当前前台标签** —— 按钮画在标签条上，语义就是「这个页面现在归我」。
  // 注意这里**不校验**发起方是谁：标签条是插件自己的 view（`sandbox: true` + 只开
  // `dshTabBar` 一个口子），页面内容拿不到这个通道。
  ipcMain.on('dsh-control', (_event, payload) => {
    idleController.noteActivity()
    const { action, tabId } = payload ?? {}
    if (typeof tabId !== 'string' || !tabs.has(tabId) || (action !== 'take' && action !== 'hand')) return
    setHolder(tabId, action === 'take' ? 'human' : 'agent')
  })

  // BaseWindow 没有 webContents，默认菜单的「切换开发者工具」打在空处。
  // 这里显式接管：指向活动标签的 webContents。与插件 CDP 调试器**不是互斥** ——
  // 只在打开那一瞬让位，见 `toggleDevTools`。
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

  // 连接处理单独抽出来：回环兜底要在 `bind` 失败时**换一个名字重建** server，
  // 回调得像这样能复用（见下面的 `listenOnLoopback`）。
  const onConnection = (socket) => {
    // 只认第一个连接（父进程）。第二个连接一律拒绝：本机任意进程探测一下端口
    // 就能顶掉真父进程、甚至「连上再断开」直接触发下面的 app.quit() 杀死宿主。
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
        void handle(command)
      }
    })
    socket.on('error', () => {
      if (connection === socket) connection = undefined
    })
    socket.on('close', () => {
      if (connection !== socket) return
      connection = undefined
      // 父进程走了。keepAlive 时把窗口留给用户，否则这个宿主没有存在意义了。
      if (!keepAlive) app.quit()
    })
  }

  /**
   * 回环兜底：有的企业策略只放通 `localhost` 这个名字（或反过来只认字面 IP，而机器上
   * 只剩 IPv6 回环），写死 127.0.0.1 就会出现「本机连本机也连不上」。`bind` 失败就换
   * 下一个名字重建 server；**实际**用上的那个名字要随端口一起宣布 ——
   * 父进程照它连，两边对不上就是白试（约定见 `bridge.ts` 的 `readAnnouncedAddress`）。
   */
  const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost']

  const listenOnLoopback = (index) => {
    if (index >= LOOPBACK_HOSTS.length) {
      // 一个都听不了就没什么可等的了：报出去，让父进程的握手超时给出完整诊断。
      process.stdout.write(`${JSON.stringify({ type: 'error', message: 'cannot listen on any loopback host' })}\n`)
      app.quit()
      return
    }
    const host = LOOPBACK_HOSTS[index]
    const server = net.createServer(onConnection)
    server.once('error', () => {
      try { server.close() } catch { /* 已经关了 */ }
      listenOnLoopback(index + 1)
    })
    server.listen(0, host, () => {
      const address = server.address()
      // 端口只能从 stdout 出去 —— 这条路是通的，stdin 不是。
      process.stdout.write(`${JSON.stringify({ type: 'listening', port: address.port, host })}\n`)
    })
  }

  listenOnLoopback(0)
})

// 供单测使用：地址规范化与导航处理不依赖 Electron 运行时，导出后单测可以直接钉住
// 「规范化补 https://」与「无活动标签时忽略」；作为 Electron 入口运行时无副作用。
module.exports = { normalizeAddress, handleNav, shouldBlockPageInput, shouldBlockEditAction }
