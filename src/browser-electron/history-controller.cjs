/**
 * 网页窗口的历史记录标签页与地址栏联想控制器。
 *
 * 历史记录以独立的人工标签页（`dsh://history`）打开，不被 Agent 的
 * `action-overlay` 遮挡，也不会进入 Agent 的会话台账；地址栏联想仍以
 * 轻量下拉 `WebContentsView` 呈现。
 *
 * @module dsh-webops-plugin/browser-electron/history-controller
 */

const path = require('node:path')

const HISTORY_PANEL_FILE = path.join(__dirname, 'history-panel.html')
const URL_SUGGEST_FILE = path.join(__dirname, 'url-suggest.html')
const PRELOAD_FILE = path.join(__dirname, 'tabbar-preload.cjs')
const HISTORY_TAB_URL = 'dsh://history'

/**
 * 创建历史标签页与地址栏联想控制器。
 *
 * @param {object} deps
 * @param {Function} deps.WebContentsView - Electron WebContentsView 构造函数。
 * @param {() => number} deps.tabBarHeight - 获取标签栏高度。
 * @param {() => any} deps.getShell - 获取壳窗口。
 * @param {() => any} deps.getTabBar - 获取标签栏 view。
 * @param {() => any} deps.getActiveTab - 获取当前活动标签 entry。
 * @param {() => any} deps.getHistoryTab - 获取已打开的历史记录标签 entry（若存在）。
 * @param {() => any} deps.openHistoryTab - 打开或切到独立的历史记录标签页。
 * @param {(url: string, options?: object) => any} deps.openTab - 新开普通标签页。
 * @param {(url: string) => void} deps.navigateActiveTab - 在当前活动标签导航。
 * @param {object} deps.history - `createBrowserHistory()` 实例。
 */
function createHistoryController(deps) {
  const {
    WebContentsView,
    tabBarHeight,
    getShell,
    getTabBar,
    getActiveTab,
    getHistoryTab,
    openHistoryTab,
    openTab,
    navigateActiveTab,
    history,
  } = deps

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
  }

  function sendHistoryState() {
    const tabBar = getTabBar()
    const active = getActiveTab()
    const historyTab = getHistoryTab()
    const isHistoryActive = Boolean(active?.isHistoryTab)
    const { total, closedCount } = history.stats()

    if (isViewAlive(tabBar)) {
      tabBar.webContents.send('dsh-history-state', {
        open: isHistoryActive,
        total,
        closedCount,
      })
    }
    if (historyTab && isViewAlive(historyTab.view)) {
      historyTab.view.webContents.send('dsh-history-state', {
        open: isHistoryActive,
        items: history.query({ search: historySearch, actor: historyActor, limit: 300 }),
        closedTabs: history.listClosedTabs(5),
        total,
        closedCount,
        search: historySearch,
        actor: historyActor,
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

  function openOrFocusHistoryTab() {
    closeSuggest()
    openHistoryTab()
    sendHistoryState()
  }

  function openUrlFromHistory(url) {
    if (typeof url !== 'string' || url.trim() === '') return
    closeSuggest()
    openTab(url, { announce: true, humanForeground: true })
  }

  function reopenClosedTab(id) {
    const record = history.popClosedTab(id)
    if (!record) return undefined
    closeSuggest()
    openTab(record.url, { announce: true, humanForeground: true })
    sendHistoryState()
    return record
  }

  function handleHistoryIpc(_event, action, payload) {
    if (action === 'toggle' || action === 'open-tab') {
      openOrFocusHistoryTab()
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
    sendHistoryState,
    sendSuggestState,
    openOrFocusHistoryTab,
    closeSuggest,
    reopenClosedTab,
    handleHistoryIpc,
    handleUrlSuggestIpc,
    isSuggestOpen: () => suggestOpen && suggestItems.length > 0,
  }
}

module.exports = {
  HISTORY_PANEL_FILE,
  HISTORY_TAB_URL,
  URL_SUGGEST_FILE,
  createHistoryController,
}
