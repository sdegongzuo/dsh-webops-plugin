/**
 * 网页窗口的历史面板与地址栏联想控制器。
 *
 * 将两个浮层 `WebContentsView`（历史面板、地址栏联想下拉）的创建、布局、
 * 面板互斥、IPC 处理与已关闭标签恢复集中在此，避免继续膨胀 `host.cjs`。
 *
 * @module dsh-webops-plugin/browser-electron/history-controller
 */

const path = require('node:path')

const HISTORY_PANEL_FILE = path.join(__dirname, 'history-panel.html')
const URL_SUGGEST_FILE = path.join(__dirname, 'url-suggest.html')
const PRELOAD_FILE = path.join(__dirname, 'tabbar-preload.cjs')

/**
 * 创建历史面板与地址栏联想控制器。
 *
 * @param {object} deps
 * @param {Function} deps.WebContentsView - Electron WebContentsView 构造函数。
 * @param {() => number} deps.tabBarHeight - 获取标签栏高度。
 * @param {() => any} deps.getShell - 获取壳窗口。
 * @param {() => any} deps.getTabBar - 获取标签栏 view。
 * @param {() => any} deps.getActiveTab - 获取当前活动标签 entry。
 * @param {(url: string, options?: object) => any} deps.openTab - 新开标签页。
 * @param {(url: string) => void} deps.navigateActiveTab - 在当前活动标签导航。
 * @param {(fn: () => void) => void} deps.enqueueHumanWrite - 将窗口写操作排入人工写队列。
 * @param {() => void} deps.closeOtherPanels - 打开历史面板前关闭下载面板等其他浮层。
 * @param {object} deps.history - `createBrowserHistory()` 实例。
 */
function createHistoryController(deps) {
  const {
    WebContentsView,
    tabBarHeight,
    getShell,
    getTabBar,
    getActiveTab,
    openTab,
    navigateActiveTab,
    enqueueHumanWrite,
    closeOtherPanels,
    history,
  } = deps

  let historyPanel
  let historyPanelOpen = false
  let historyPanelHeight
  let historySearch = ''
  let historyActor = 'all'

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

  function attachViews(shell) {
    historyPanel = new WebContentsView({
      webPreferences: {
        preload: PRELOAD_FILE,
        contextIsolation: true,
        sandbox: true,
      },
    })
    historyPanel.setVisible(false)
    historyPanel.setBackgroundColor('#00000000')
    shell.contentView.addChildView(historyPanel)
    historyPanel.webContents.on('did-finish-load', sendHistoryState)
    void historyPanel.webContents.loadFile(HISTORY_PANEL_FILE)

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

  function layoutHistoryPanel(bounds) {
    if (!historyPanel) return
    const topInset = tabBarHeight()
    const width = Math.min(440, bounds.width - 16)
    const maxHeight = Math.max(0, bounds.height - topInset - 8)
    const height = Math.min(560, historyPanelHeight ?? 420, maxHeight)
    const visible = historyPanelOpen && width > 0 && height > 0
    historyPanel.setVisible(visible)
    if (visible) {
      const x = Math.max(8, bounds.width - width - 8)
      const current = historyPanel.getBounds()
      if (current.x !== x || current.y !== topInset || current.width !== width || current.height !== height) {
        historyPanel.setBounds({ x, y: topInset, width, height })
      }
    }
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
    const container = shell.contentView
    if (historyPanel) container.addChildView(historyPanel)
    if (suggestPanel) container.addChildView(suggestPanel)
    layoutHistoryPanel(bounds)
    layoutSuggestPanel(bounds)
  }

  function sendHistoryState() {
    const tabBar = getTabBar()
    const active = getActiveTab()
    const { total, closedCount } = history.stats()
    if (isViewAlive(tabBar)) {
      tabBar.webContents.send('dsh-history-state', {
        open: historyPanelOpen,
        total,
        closedCount,
      })
    }
    if (isViewAlive(historyPanel)) {
      const shell = getShell()
      if (historyPanelOpen && shell && !shell.isDestroyed()) {
        layoutHistoryPanel(shell.getContentBounds())
      }
      historyPanel.webContents.send('dsh-history-state', {
        open: historyPanelOpen,
        items: history.query({ search: historySearch, actor: historyActor, limit: 300 }),
        closedTabs: history.listClosedTabs(5),
        total,
        closedCount,
        search: historySearch,
        actor: historyActor,
        activeIsHuman: active?.holder === 'human',
      })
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

  function setHistoryPanel(open) {
    enqueueHumanWrite(() => {
      const shell = getShell()
      if (!shell || shell.isDestroyed()) return
      if (open) {
        closeSuggest()
        closeOtherPanels()
      }
      if (historyPanelOpen !== open) {
        historyPanelOpen = open
        layoutHistoryPanel(shell.getContentBounds())
        if (open && isViewAlive(historyPanel)) historyPanel.webContents.focus()
      }
      sendHistoryState()
    })
  }

  function closeHistoryPanel() {
    if (!historyPanelOpen) return
    historyPanelOpen = false
    const shell = getShell()
    if (shell && !shell.isDestroyed()) layoutHistoryPanel(shell.getContentBounds())
    sendHistoryState()
  }

  function openUrlFromHistory(url, mode = 'new-tab') {
    if (typeof url !== 'string' || url.trim() === '') return
    closeHistoryPanel()
    closeSuggest()
    const active = getActiveTab()
    // 只有当前标签明确由人工持有且请求当前页打开时，才在当前页导航；其余一律新开标签页，避免打扰 Agent。
    if (mode === 'current' && active?.holder === 'human') {
      navigateActiveTab(url)
    } else {
      openTab(url, { announce: true })
    }
  }

  function reopenClosedTab(id) {
    const record = history.popClosedTab(id)
    if (!record) return undefined
    closeHistoryPanel()
    closeSuggest()
    openTab(record.url, { announce: true })
    sendHistoryState()
    return record
  }

  function handleHistoryIpc(_event, action, payload) {
    if (action === 'toggle') {
      setHistoryPanel(!historyPanelOpen)
    } else if (action === 'close') {
      setHistoryPanel(false)
    } else if (action === 'query') {
      historySearch = typeof payload?.search === 'string' ? payload.search : ''
      historyActor = payload?.actor === 'human' || payload?.actor === 'agent' ? payload.actor : 'all'
      sendHistoryState()
    } else if (action === 'open') {
      openUrlFromHistory(payload?.url, payload?.mode)
    } else if (action === 'delete') {
      history.remove(payload?.id)
      sendHistoryState()
    } else if (action === 'clear') {
      history.clear()
      sendHistoryState()
    } else if (action === 'reopen-closed') {
      reopenClosedTab(payload?.id)
    } else if (action === 'panel-size') {
      const height = Number(payload)
      if (!Number.isFinite(height) || height <= 0) return
      const rounded = Math.ceil(height)
      if (historyPanelHeight === rounded) return
      historyPanelHeight = rounded
      const shell = getShell()
      if (historyPanelOpen && shell && !shell.isDestroyed()) layoutHistoryPanel(shell.getContentBounds())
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
      if (suggestOpen) closeHistoryPanel()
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
      if (active) navigateActiveTab(chosenUrl)
      else openTab(chosenUrl, { announce: true })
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
    sendHistoryState,
    sendSuggestState,
    setHistoryPanel,
    closeHistoryPanel,
    closeSuggest,
    toggleHistoryPanel: () => setHistoryPanel(!historyPanelOpen),
    reopenClosedTab,
    handleHistoryIpc,
    handleUrlSuggestIpc,
    isHistoryPanelOpen: () => historyPanelOpen,
    isSuggestOpen: () => suggestOpen && suggestItems.length > 0,
  }
}

module.exports = {
  HISTORY_PANEL_FILE,
  URL_SUGGEST_FILE,
  createHistoryController,
}
