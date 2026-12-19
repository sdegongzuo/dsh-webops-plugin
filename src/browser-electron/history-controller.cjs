/**
 * 网页窗口的历史记录（图标小窗 + 独立标签页）与地址栏联想控制器。
 *
 * - 工具栏图标打开独立透明子 `BrowserWindow` 小窗（位于 `action-overlay` 之上，
 *   Agent 持有页面时也可正常点击/搜索，同时不削弱网页内容区的鼠标拦截）。
 * - 菜单「历史 → 历史记录」或 `Ctrl+H` / `dsh://history` 打开独立人工标签页。
 *
 * @module dsh-webops-plugin/browser-electron/history-controller
 */

const path = require('node:path')
const { pathToFileURL } = require('node:url')

const HISTORY_PANEL_FILE = path.join(__dirname, 'history-panel.html')
const URL_SUGGEST_FILE = path.join(__dirname, 'url-suggest.html')
const PRELOAD_FILE = path.join(__dirname, 'tabbar-preload.cjs')
const HISTORY_TAB_URL = 'dsh://history'
const POPOVER_WIDTH = 440
const POPOVER_HEIGHT = 540

/**
 * 创建历史记录与地址栏联想控制器。
 *
 * @param {object} deps
 * @param {Function} deps.BrowserWindow - Electron BrowserWindow 构造函数（用于独立可交互小窗）。
 * @param {Function} deps.WebContentsView - Electron WebContentsView 构造函数（用于地址栏联想）。
 * @param {() => number} deps.tabBarHeight - 获取标签栏高度。
 * @param {() => any} deps.getShell - 获取壳窗口。
 * @param {() => any} deps.getTabBar - 获取标签栏 view。
 * @param {() => any} deps.getActiveTab - 获取当前活动标签 entry。
 * @param {() => any} deps.getHistoryTab - 获取已打开的历史记录标签 entry（若存在）。
 * @param {() => any} deps.openHistoryTab - 打开或切到独立的历史记录标签页。
 * @param {(url: string, options?: object) => any} deps.openTab - 新开普通标签页。
 * @param {(url: string) => void} deps.navigateActiveTab - 在当前活动标签导航。
 * @param {() => void} [deps.closeOtherPanels] - 打开小窗时收起下载面板等浮层。
 * @param {object} deps.history - `createBrowserHistory()` 实例。
 */
function createHistoryController(deps) {
  const {
    BrowserWindow,
    WebContentsView,
    tabBarHeight,
    getShell,
    getTabBar,
    getActiveTab,
    getHistoryTab,
    openHistoryTab,
    openTab,
    navigateActiveTab,
    closeOtherPanels,
    history,
  } = deps

  let historySearch = ''
  let historyActor = 'all'

  let popoverWin
  let popoverOpen = false
  let lastPopoverBlurHideAt = 0

  let suggestPanel
  let suggestOpen = false
  let suggestHeight
  let suggestQuery = ''
  let suggestItems = []
  let suggestSelectedIndex = -1
  let suggestAnchor = { x: 100, width: 520 }

  function isViewAlive(view) {
    return Boolean(view && view.webContents && !view.webContents.isDestroyed())
  }

  function isPopoverAlive() {
    return Boolean(popoverWin && !popoverWin.isDestroyed() && popoverWin.webContents && !popoverWin.webContents.isDestroyed())
  }

  function layoutPopover() {
    if (!isPopoverAlive() || !popoverOpen) return
    const shell = getShell()
    if (!shell || shell.isDestroyed() || !shell.isVisible() || shell.isMinimized()) {
      closeHistoryPopover()
      return
    }
    const bounds = shell.getContentBounds()
    const topInset = tabBarHeight()
    const width = Math.min(POPOVER_WIDTH, Math.max(280, bounds.width - 16))
    const maxHeight = Math.max(0, bounds.height - topInset - 8)
    const height = Math.min(POPOVER_HEIGHT, maxHeight)
    if (width <= 0 || height <= 0) {
      closeHistoryPopover()
      return
    }
    const x = Math.round(bounds.x + bounds.width - width - 8)
    const y = Math.round(bounds.y + topInset)
    popoverWin.setBounds({ x, y, width, height })
  }

  function ensurePopover(shell) {
    if (isPopoverAlive()) return popoverWin
    if (typeof BrowserWindow !== 'function') return undefined
    popoverWin = new BrowserWindow({
      parent: shell,
      show: false,
      frame: false,
      transparent: true,
      focusable: true,
      skipTaskbar: true,
      hasShadow: false,
      resizable: false,
      webPreferences: {
        preload: PRELOAD_FILE,
        contextIsolation: true,
        sandbox: true,
      },
    })
    popoverWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    popoverWin.webContents.on('will-navigate', (event) => { event.preventDefault() })
    popoverWin.webContents.on('did-finish-load', sendHistoryState)
    popoverWin.on('blur', () => {
      if (!popoverOpen) return
      lastPopoverBlurHideAt = Date.now()
      closeHistoryPopover()
    })
    popoverWin.on('closed', () => {
      popoverWin = undefined
      popoverOpen = false
    })
    const popoverUrl = `${pathToFileURL(HISTORY_PANEL_FILE).href}?mode=popover`
    void popoverWin.loadURL(popoverUrl).catch(() => undefined)
    return popoverWin
  }

  function attachViews(shell) {
    suggestPanel = new WebContentsView({
      webPreferences: {
        preload: PRELOAD_FILE,
        contextIsolation: true,
        sandbox: true,
      },
    })
    suggestPanel.setVisible(false)
    suggestPanel.setBackgroundColor('#00000000')
    shell.contentView.addChildView(suggestPanel)
    suggestPanel.webContents.on('did-finish-load', sendSuggestState)
    void suggestPanel.webContents.loadFile(URL_SUGGEST_FILE)
  }

  function layoutSuggestPanel(bounds) {
    if (!suggestPanel) return
    const topInset = tabBarHeight()
    const maxWidth = Math.max(0, bounds.width - 16)
    const desiredWidth = Math.max(260, Math.min(suggestAnchor.width || 520, maxWidth))
    const width = Math.min(desiredWidth, maxWidth)
    const x = Math.max(8, Math.min(Math.round(suggestAnchor.x || 100), bounds.width - width - 8))
    const estimatedHeight = Math.min(320, suggestHeight ?? Math.max(44, suggestItems.length * 34 + 16))
    const maxHeight = Math.max(0, bounds.height - topInset - 8)
    const height = Math.min(estimatedHeight, maxHeight)
    const visible = suggestOpen && suggestItems.length > 0 && width > 0 && height > 0
    suggestPanel.setVisible(visible)
    if (visible) {
      const current = suggestPanel.getBounds()
      if (current.x !== x || current.y !== topInset || current.width !== width || current.height !== height) {
        suggestPanel.setBounds({ x, y: topInset, width, height })
      }
    }
  }

  function layout(bounds) {
    const shell = getShell()
    if (!shell || shell.isDestroyed()) return
    if (suggestPanel) shell.contentView.addChildView(suggestPanel)
    layoutSuggestPanel(bounds)
    layoutPopover()
  }

  function buildHistoryPayload(open) {
    const { total, closedCount } = history.stats()
    return {
      open,
      items: history.query({ search: historySearch, actor: historyActor, limit: 300 }),
      closedTabs: history.listClosedTabs(5),
      total,
      closedCount,
      search: historySearch,
      actor: historyActor,
    }
  }

  function sendHistoryState() {
    const tabBar = getTabBar()
    const active = getActiveTab()
    const historyTab = getHistoryTab()
    const isHistoryActive = Boolean(active?.isHistoryTab)
    const { total, closedCount } = history.stats()

    if (isViewAlive(tabBar)) {
      tabBar.webContents.send('dsh-history-state', {
        open: popoverOpen || isHistoryActive,
        total,
        closedCount,
      })
    }
    if (isPopoverAlive()) {
      popoverWin.webContents.send('dsh-history-state', buildHistoryPayload(popoverOpen))
    }
    if (historyTab && isViewAlive(historyTab.view)) {
      historyTab.view.webContents.send('dsh-history-state', buildHistoryPayload(isHistoryActive))
    }
  }

  function sendSuggestState() {
    const tabBar = getTabBar()
    const payload = {
      open: suggestOpen && suggestItems.length > 0,
      query: suggestQuery,
      items: suggestItems,
      selectedIndex: suggestSelectedIndex,
    }
    if (isViewAlive(tabBar)) {
      tabBar.webContents.send('dsh-url-suggest-state', payload)
    }
    if (isViewAlive(suggestPanel)) {
      const shell = getShell()
      if (shell && !shell.isDestroyed()) layoutSuggestPanel(shell.getContentBounds())
      suggestPanel.webContents.send('dsh-url-suggest-state', payload)
    }
  }

  function closeSuggest() {
    if (!suggestOpen && suggestItems.length === 0) return
    suggestOpen = false
    suggestItems = []
    suggestSelectedIndex = -1
    sendSuggestState()
  }

  function closeHistoryPopover() {
    if (!popoverOpen && !(isPopoverAlive() && popoverWin.isVisible())) return
    popoverOpen = false
    if (isPopoverAlive()) popoverWin.hide()
    sendHistoryState()
  }

  function destroyPopover() {
    popoverOpen = false
    if (popoverWin && !popoverWin.isDestroyed()) {
      popoverWin.destroy()
    }
    popoverWin = undefined
  }

  function detachViews() {
    suggestOpen = false
    suggestItems = []
    suggestSelectedIndex = -1
    suggestHeight = undefined
    if (suggestPanel) {
      try {
        if (suggestPanel.webContents && !suggestPanel.webContents.isDestroyed()) {
          suggestPanel.webContents.removeAllListeners()
          suggestPanel.webContents.destroy()
        }
      } catch {
        // 壳可能已经在关的过程中。
      }
      suggestPanel = undefined
    }
    destroyPopover()
  }

  function toggleHistoryPopover() {
    if (popoverOpen) {
      closeHistoryPopover()
      return
    }
    // 防止点击工具栏按钮时因小窗先 blur 隐藏又立刻被 toggle 重新打开的闪烁。
    if (Date.now() - lastPopoverBlurHideAt < 180) return
    const shell = getShell()
    if (!shell || shell.isDestroyed()) return
    closeSuggest()
    if (typeof closeOtherPanels === 'function') closeOtherPanels()
    const win = ensurePopover(shell)
    if (!win) {
      openOrFocusHistoryTab()
      return
    }
    popoverOpen = true
    layoutPopover()
    win.show()
    win.focus()
    sendHistoryState()
  }

  function openOrFocusHistoryTab() {
    closeSuggest()
    closeHistoryPopover()
    openHistoryTab()
    sendHistoryState()
  }

  function openUrlFromHistory(url) {
    if (typeof url !== 'string' || url.trim() === '') return
    closeSuggest()
    closeHistoryPopover()
    openTab(url, { announce: true, humanForeground: true })
  }

  function reopenClosedTab(id) {
    const record = history.popClosedTab(id)
    if (!record) return undefined
    closeSuggest()
    closeHistoryPopover()
    openTab(record.url, { announce: true, humanForeground: true })
    sendHistoryState()
    return record
  }

  function handleHistoryIpc(_event, action, payload) {
    if (action === 'toggle') {
      toggleHistoryPopover()
    } else if (action === 'open-tab') {
      openOrFocusHistoryTab()
    } else if (action === 'close-popover' || action === 'close') {
      closeHistoryPopover()
    } else if (action === 'ready') {
      sendHistoryState()
    } else if (action === 'query') {
      historySearch = typeof payload?.search === 'string' ? payload.search : ''
      historyActor = payload?.actor === 'human' || payload?.actor === 'agent' ? payload.actor : 'all'
      sendHistoryState()
    } else if (action === 'open') {
      openUrlFromHistory(payload?.url)
    } else if (action === 'delete') {
      history.remove(payload?.id)
      sendHistoryState()
    } else if (action === 'clear') {
      history.clear()
      sendHistoryState()
    } else if (action === 'reopen-closed') {
      reopenClosedTab(payload?.id)
    }
  }

  function handleUrlSuggestIpc(_event, action, payload) {
    if (action === 'query') {
      if (payload?.anchor && typeof payload.anchor.x === 'number' && typeof payload.anchor.width === 'number') {
        suggestAnchor = { x: payload.anchor.x, width: payload.anchor.width }
      }
      suggestQuery = typeof payload?.query === 'string' ? payload.query : ''
      const limit = suggestQuery.trim() === '' ? 6 : 8
      suggestItems = history.suggest(suggestQuery, limit)
      suggestSelectedIndex = -1
      suggestOpen = suggestItems.length > 0
      if (suggestOpen) closeHistoryPopover()
      sendSuggestState()
    } else if (action === 'move') {
      if (!suggestOpen || suggestItems.length === 0) return
      const delta = payload?.delta === -1 ? -1 : 1
      if (suggestSelectedIndex < 0) {
        suggestSelectedIndex = delta > 0 ? 0 : suggestItems.length - 1
      } else {
        suggestSelectedIndex = (suggestSelectedIndex + delta + suggestItems.length) % suggestItems.length
      }
      sendSuggestState()
    } else if (action === 'hover') {
      const index = Number(payload?.index)
      if (!Number.isInteger(index) || index < 0 || index >= suggestItems.length) return
      if (suggestSelectedIndex === index) return
      suggestSelectedIndex = index
      sendSuggestState()
    } else if (action === 'select') {
      const chosenUrl = typeof payload?.url === 'string' && payload.url.trim() !== ''
        ? payload.url.trim()
        : suggestSelectedIndex >= 0 ? suggestItems[suggestSelectedIndex]?.url : undefined
      closeSuggest()
      if (!chosenUrl) return
      const active = getActiveTab()
      if (active && !active.isHistoryTab) navigateActiveTab(chosenUrl)
      else openTab(chosenUrl, { announce: true, humanForeground: true })
    } else if (action === 'close') {
      closeSuggest()
    } else if (action === 'panel-size') {
      const height = Number(payload)
      if (!Number.isFinite(height) || height <= 0) return
      const rounded = Math.ceil(height)
      if (suggestHeight === rounded) return
      suggestHeight = rounded
      const shell = getShell()
      if (suggestOpen && shell && !shell.isDestroyed()) layoutSuggestPanel(shell.getContentBounds())
    }
  }

  return {
    attachViews,
    layout,
    layoutPopover,
    sendHistoryState,
    sendSuggestState,
    toggleHistoryPopover,
    closeHistoryPopover,
    destroyPopover,
    detachViews,
    openOrFocusHistoryTab,
    closeSuggest,
    reopenClosedTab,
    handleHistoryIpc,
    handleUrlSuggestIpc,
    isPopoverOpen: () => popoverOpen,
    isSuggestOpen: () => suggestOpen && suggestItems.length > 0,
  }
}

module.exports = {
  HISTORY_PANEL_FILE,
  HISTORY_TAB_URL,
  URL_SUGGEST_FILE,
  createHistoryController,
}
