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

  isDestroyed() { return this.destroyed }
  send(channel: string, payload: any) { this.sent.push({ channel, payload }) }
  on(event: string, fn: (...args: any[]) => void) {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }
  focus() { this.focused = true }
  async loadFile(file: string) { this.loadedFile = file }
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

function setupController(activeHolder: 'agent' | 'human' = 'agent') {
  const dir = makeTempDir()
  const history = createBrowserHistory({ storageDir: dir, saveDebounceMs: 0 })
  const tabBar = new FakeWebContentsView()
  const childViews: any[] = []
  const shell = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: { addChildView: (v: any) => childViews.push(v) },
  }
  let activeTab: any = { id: 'tab-1', holder: activeHolder }
  const openTab = vi.fn()
  const navigateActiveTab = vi.fn()
  const closeOtherPanels = vi.fn()

  const controller = createHistoryController({
    WebContentsView: FakeWebContentsView,
    tabBarHeight: () => 76,
    getShell: () => shell,
    getTabBar: () => tabBar,
    getActiveTab: () => activeTab,
    openTab,
    navigateActiveTab,
    enqueueHumanWrite: (fn: () => void) => fn(),
    closeOtherPanels,
    history,
  })
  controller.attachViews(shell)

  return {
    history,
    controller,
    tabBar,
    openTab,
    navigateActiveTab,
    closeOtherPanels,
    setActiveTab: (tab: any) => { activeTab = tab },
  }
}

describe('history-controller', () => {
  it('打开历史面板时会互斥关闭下载面板与联想下拉', () => {
    const { history, controller, closeOtherPanels } = setupController()
    history.recordVisit({ url: 'https://example.com', title: 'Example', actor: 'human' })

    controller.handleUrlSuggestIpc(null, 'query', { query: 'ex', anchor: { x: 120, width: 480 } })
    expect(controller.isSuggestOpen()).toBe(true)

    controller.toggleHistoryPanel()
    expect(controller.isHistoryPanelOpen()).toBe(true)
    expect(controller.isSuggestOpen()).toBe(false)
    expect(closeOtherPanels).toHaveBeenCalledTimes(1)
  })

  it('点击历史打开页面时遵守控制权：agent 持有强制新开标签，human 持有才允许当前页打开', () => {
    const { controller, openTab, navigateActiveTab, setActiveTab } = setupController('agent')

    controller.handleHistoryIpc(null, 'open', { url: 'https://example.com', mode: 'current' })
    expect(navigateActiveTab).not.toHaveBeenCalled()
    expect(openTab).toHaveBeenCalledWith('https://example.com', { announce: true })

    openTab.mockClear()
    setActiveTab({ id: 'tab-1', holder: 'human' })
    controller.handleHistoryIpc(null, 'open', { url: 'https://example.com/2', mode: 'current' })
    expect(navigateActiveTab).toHaveBeenCalledWith('https://example.com/2')
    expect(openTab).not.toHaveBeenCalled()
  })

  it('地址栏联想支持键盘上下移动与回车选中导航', () => {
    const { history, controller, navigateActiveTab, tabBar } = setupController('human')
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
  })

  it('Ctrl+Shift+T 恢复最近关闭的标签页', () => {
    const { history, controller, openTab } = setupController('human')
    history.pushClosedTab({ url: 'https://closed.example.com', title: 'Closed', actor: 'human' })

    const reopened = controller.reopenClosedTab()
    expect(reopened?.url).toBe('https://closed.example.com')
    expect(openTab).toHaveBeenCalledWith('https://closed.example.com', { announce: true })
    expect(controller.reopenClosedTab()).toBeUndefined()
  })
})
