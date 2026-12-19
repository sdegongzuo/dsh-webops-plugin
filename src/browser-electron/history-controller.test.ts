import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createBrowserHistory } = require('./browser-history.cjs')
const { createHistoryController } = require('./history-controller.cjs')

const tempDirs: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-history-ctrl-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class FakeWebContents {
  sent: Array<{ channel: string, payload: any }> = []
  listeners = new Map<string, Array<(...args: any[]) => void>>()
  focused = false
  destroyed = false
  loadedFile = ''
  loadedUrl = ''

  isDestroyed() { return this.destroyed }
  send(channel: string, payload: any) { this.sent.push({ channel, payload }) }
  on(event: string, fn: (...args: any[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }
  setWindowOpenHandler(_fn: any) {}
  focus() { this.focused = true }
  async loadFile(file: string) { this.loadedFile = file }
  async loadURL(url: string) { this.loadedUrl = url }
}

class FakeWebContentsView {
  webContents = new FakeWebContents()
  visible = false
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  bgColor = ''

  setVisible(v: boolean) { this.visible = v }
  setBackgroundColor(c: string) { this.bgColor = c }
  getBounds() { return this.bounds }
  setBounds(b: { x: number, y: number, width: number, height: number }) { this.bounds = b }
}

class FakeBrowserWindow {
  webContents = new FakeWebContents()
  listeners = new Map<string, Array<(...args: any[]) => void>>()
  visible = false
  focused = false
  destroyed = false
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  options: any

  constructor(options: any) { this.options = options }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  show() { this.visible = true }
  hide() { this.visible = false }
  focus() { this.focused = true }
  destroy() { this.destroyed = true; this.visible = false }
  setBounds(b: { x: number, y: number, width: number, height: number }) { this.bounds = b }
  on(event: string, fn: (...args: any[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }
  async loadURL(url: string) { await this.webContents.loadURL(url) }
}

function setupController(activeTabInit: any = { id: 'tab-1', holder: 'agent' }) {
  const dir = makeTempDir()
  const history = createBrowserHistory({ storageDir: dir, saveDebounceMs: 0 })
  const tabBar = new FakeWebContentsView()
  const historyTabView = new FakeWebContentsView()
  const childViews: any[] = []
  const createdPopovers: FakeBrowserWindow[] = []
  const shell = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getContentBounds: () => ({ x: 100, y: 50, width: 1200, height: 800 }),
    contentView: { addChildView: (v: any) => childViews.push(v) },
  }
  let activeTab: any = activeTabInit
  let historyTab: any = undefined
  const openTab = vi.fn()
  const navigateActiveTab = vi.fn()
  const closeOtherPanels = vi.fn()
  const openHistoryTab = vi.fn(() => {
    if (!historyTab) historyTab = { id: 'tab-hist', holder: 'human', isHistoryTab: true, view: historyTabView }
    activeTab = historyTab
    return historyTab
  })

  class TrackedBrowserWindow extends FakeBrowserWindow {
    constructor(options: any) {
      super(options)
      createdPopovers.push(this)
    }
  }

  const controller = createHistoryController({
    BrowserWindow: TrackedBrowserWindow,
    WebContentsView: FakeWebContentsView,
    tabBarHeight: () => 76,
    getShell: () => shell,
    getTabBar: () => tabBar,
    getActiveTab: () => activeTab,
    getHistoryTab: () => historyTab,
    openHistoryTab,
    openTab,
    navigateActiveTab,
    closeOtherPanels,
    history,
  })
  controller.attachViews(shell)

  return {
    history,
    controller,
    tabBar,
    historyTabView,
    createdPopovers,
    openHistoryTab,
    openTab,
    navigateActiveTab,
    closeOtherPanels,
    setActiveTab: (tab: any) => { activeTab = tab },
  }
}

describe('history-controller', () => {
  it('点击工具栏图标打开独立可交互历史小窗，与下载面板和联想互斥', () => {
    const { history, controller, createdPopovers, closeOtherPanels, openHistoryTab } = setupController()
    history.recordVisit({ url: 'https://example.com', title: 'Example', actor: 'human' })

    controller.handleUrlSuggestIpc(null, 'query', { query: 'ex', anchor: { x: 120, width: 480 } })
    expect(controller.isSuggestOpen()).toBe(true)

    controller.handleHistoryIpc(null, 'toggle')
    expect(controller.isPopoverOpen()).toBe(true)
    expect(controller.isSuggestOpen()).toBe(false)
    expect(closeOtherPanels).toHaveBeenCalledTimes(1)
    expect(openHistoryTab).not.toHaveBeenCalled()
    expect(createdPopovers).toHaveLength(1)
    const popover = createdPopovers[0]!
    expect(popover.visible).toBe(true)
    expect(popover.options.focusable).toBe(true)
    expect(popover.webContents.loadedUrl).toContain('?mode=popover')

    controller.handleHistoryIpc(null, 'toggle')
    expect(controller.isPopoverOpen()).toBe(false)
    expect(popover.visible).toBe(false)
  })

  it('从菜单或小窗内「新标签打开」关闭小窗并打开独立历史标签页', () => {
    const { history, controller, openHistoryTab, historyTabView } = setupController()
    history.recordVisit({ url: 'https://example.com', title: 'Example', actor: 'human' })

    controller.handleHistoryIpc(null, 'toggle')
    expect(controller.isPopoverOpen()).toBe(true)

    controller.handleHistoryIpc(null, 'open-tab')
    expect(controller.isPopoverOpen()).toBe(false)
    expect(openHistoryTab).toHaveBeenCalledTimes(1)
    const lastPush = historyTabView.webContents.sent.filter(m => m.channel === 'dsh-history-state').at(-1)
    expect(lastPush?.payload.items).toHaveLength(1)
  })

  it('在小窗或历史标签页点击记录时关闭小窗并以人工前台新开标签页', () => {
    const { controller, openTab, navigateActiveTab } = setupController()
    controller.handleHistoryIpc(null, 'toggle')
    expect(controller.isPopoverOpen()).toBe(true)

    controller.handleHistoryIpc(null, 'open', { url: 'https://example.com' })
    expect(controller.isPopoverOpen()).toBe(false)
    expect(navigateActiveTab).not.toHaveBeenCalled()
    expect(openTab).toHaveBeenCalledWith('https://example.com', { announce: true, humanForeground: true })
  })

  it('地址栏联想支持键盘上下移动与回车选中导航（在历史标签页时新开普通标签）', () => {
    const { history, controller, navigateActiveTab, openTab, tabBar, setActiveTab } = setupController({ id: 'tab-1', holder: 'human' })
    history.recordVisit({ url: 'https://alpha.example.com', title: 'Alpha', actor: 'human' })
    history.recordVisit({ url: 'https://beta.example.com', title: 'Beta', actor: 'agent' })

    controller.handleUrlSuggestIpc(null, 'query', { query: 'example', anchor: { x: 100, width: 500 } })
    expect(controller.isSuggestOpen()).toBe(true)

    controller.handleUrlSuggestIpc(null, 'move', { delta: 1 })
    const lastSent = tabBar.webContents.sent.filter(m => m.channel === 'dsh-url-suggest-state').at(-1)
    expect(lastSent?.payload.selectedIndex).toBe(0)
    const firstUrl = lastSent?.payload.items[0].url

    controller.handleUrlSuggestIpc(null, 'select')
    expect(navigateActiveTab).toHaveBeenCalledWith(firstUrl)
    expect(controller.isSuggestOpen()).toBe(false)

    setActiveTab({ id: 'tab-hist', holder: 'human', isHistoryTab: true })
    controller.handleUrlSuggestIpc(null, 'select', { url: 'https://alpha.example.com' })
    expect(openTab).toHaveBeenCalledWith('https://alpha.example.com', { announce: true, humanForeground: true })
  })

  it('Ctrl+Shift+T 恢复最近关闭的标签页', () => {
    const { history, controller, openTab } = setupController()
    history.pushClosedTab({ url: 'https://closed.example.com', title: 'Closed', actor: 'human' })

    const reopened = controller.reopenClosedTab()
    expect(reopened?.url).toBe('https://closed.example.com')
    expect(openTab).toHaveBeenCalledWith('https://closed.example.com', { announce: true, humanForeground: true })
    expect(controller.reopenClosedTab()).toBeUndefined()
  })
})
