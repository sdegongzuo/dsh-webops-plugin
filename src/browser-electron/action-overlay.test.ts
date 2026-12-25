import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
const { createActionOverlay } = createRequire(import.meta.url)('./action-overlay.cjs')

describe('独立操作效果层', () => {
  function fixture() {
    const handlers = new Map<string, () => void>()
    const scripts: string[] = []
    let consoleHandler: ((event: unknown, level: unknown, message: unknown) => void) | undefined
    let visible = false
    let focused = true
    let parentVisible = true
    let minimized = false
    let ignored = false
    let focusable = true
    let failScripts = false
    let bounds: unknown
    class Window {
      webContents = {
        on: (event: string, handler: (...args: unknown[]) => void) => {
          if (event === 'console-message') consoleHandler = handler as (event: unknown, level: unknown, message: unknown) => void
          if (event === 'did-finish-load') handler()
        },
        executeJavaScript: async (script: string) => {
          scripts.push(script)
          if (failScripts) throw new Error('renderer unavailable')
        },
      }
      setIgnoreMouseEvents(value: boolean) { ignored = value }
      setFocusable(value: boolean) { focusable = value }
      isDestroyed() { return false }
      hide() { visible = false }
      showInactive() { visible = true }
      focus() {}
      setBounds(value: unknown) { bounds = value }
      loadFile() { return Promise.resolve() }
      destroy() {}
    }
    const parent = {
      on: (event: string, handler: () => void) => handlers.set(event, handler),
      isDestroyed: () => false, isVisible: () => parentVisible, isMinimized: () => minimized,
      isFocused: () => focused,
      getContentBounds: () => ({ x: 20, y: 30, width: 800, height: 676 }),
    }
    const overlay = createActionOverlay(Window, parent, '效果.html', 76)
    return { overlay, handlers, scripts, failScripts: () => { failScripts = true }, blur: () => { focused = false },
      show: (value: boolean) => { parentVisible = value; handlers.get(value ? 'show' : 'hide')?.() },
      setMinimized: (value: boolean) => { minimized = value },
      state: () => ({ visible, ignored, focusable, bounds }),
      emitConsole: (message: string) => consoleHandler?.({}, 0, message),
    }
  }
  it('agent 控制时拦截鼠标且不抢焦点；接管时恢复鼠标穿透', () => {
    const f = fixture()
    f.overlay.setControl('t1', 'agent')
    f.overlay.project('t1', { x: 200, y: 150 }, 'clicking', { width: 400, height: 300 })
    expect(f.scripts.join('\n')).toContain('"x":50,"y":50')
    expect(f.state()).toEqual({ visible: true, ignored: false, focusable: false, bounds: { x: 20, y: 106, width: 800, height: 600 } })
    f.overlay.setControl('t1', 'human')
    expect(f.state()).toMatchObject({ visible: false, ignored: true, focusable: false })
    expect(f.overlay.currentTab).toBeUndefined()
  })
  it('切到其他 app 后保留 agent 控制光晕，不抢回焦点', () => {
    const f = fixture()
    f.overlay.setControl('t1', 'agent')
    f.overlay.project('t1', { x: 10, y: 10 }, 'typing', { width: 400, height: 300 })
    f.blur()
    f.handlers.get('blur')?.()
    f.overlay.project('t1', { x: 20, y: 20 }, 'typing', { width: 400, height: 300 })
    expect(f.state().visible).toBe(true)
    expect(f.state().ignored).toBe(false)
    expect(f.scripts.filter(script => script.includes('window.projectAction'))).toHaveLength(2)
    f.overlay.clear()
  })
  it('agent 控制光晕不受窗口焦点影响，人工接管才隐藏', () => {
    const f = fixture()
    f.overlay.setControl('t1', 'agent')
    f.overlay.clear()
    expect(f.state().visible).toBe(true)
    expect(f.state().ignored).toBe(false)
    f.blur(); f.handlers.get('blur')?.()
    expect(f.state().visible).toBe(true)
    f.overlay.setControl('t1', 'human')
    expect(f.state()).toMatchObject({ visible: false, ignored: true })
  })
  it('效果层脚本失败时仍保持原生鼠标拦截窗可见', async () => {
    const f = fixture()
    f.failScripts()
    f.overlay.setControl('t1', 'agent')
    await Promise.resolve()
    expect(f.state()).toMatchObject({ visible: true, ignored: false, focusable: false })
  })
  it('后台隐藏后再次显示和恢复，无需新工具调用也恢复光晕', () => {
    const f = fixture()
    f.overlay.setControl('t1', 'agent')
    f.blur()
    f.show(false)
    expect(f.state().visible).toBe(false)
    f.show(true)
    expect(f.state().visible).toBe(true)
    f.show(false)
    f.show(true)
    f.handlers.get('restore')?.()
    expect(f.state().visible).toBe(true)
    f.overlay.setControl('t1', 'human')
    f.show(false); f.show(true)
    expect(f.state().visible).toBe(false)
  })
  it('点选时收下坐标，失焦不收起，结束后不再接收', () => {
    const f = fixture()
    const hits: unknown[] = []
    f.overlay.armPick((value: unknown) => { hits.push(value) })
    expect(f.state()).toMatchObject({ visible: true, ignored: false, focusable: true })
    expect(f.scripts).toContain('window.armPick?.()')
    f.handlers.get('blur')?.()
    expect(f.state().visible).toBe(true)
    f.emitConsole('dsh-pick:12,34')
    f.emitConsole('dsh-pick:cancel')
    expect(hits).toEqual([{ x: 12, y: 34 }, { cancelled: true, reason: 'cancel' }])
    f.overlay.disarmPick()
    f.emitConsole('dsh-pick:1,2')
    expect(hits).toHaveLength(2)
    expect(f.state().focusable).toBe(false)
  })
  it('批注模式拦截鼠标并接收 dsh-ann 事件，退出后恢复 agent 光晕与穿透设置', () => {
    const f = fixture()
    const events: unknown[] = []
    f.overlay.setControl('t1', 'agent')
    f.overlay.startAnnotate({ delivery: 'composer', url: 'https://a.test', items: [] }, (event: unknown) => { events.push(event) })
    expect(f.state()).toMatchObject({ visible: true, ignored: false, focusable: true })
    f.emitConsole('dsh-ann:{"type":"pick","x":10,"y":20}')
    expect(events).toEqual([{ type: 'pick', x: 10, y: 20 }])
    f.handlers.get('blur')?.()
    expect(f.state().visible).toBe(true)
    f.overlay.stopAnnotate()
    f.emitConsole('dsh-ann:{"type":"pick","x":30,"y":40}')
    expect(events).toHaveLength(1)
    expect(f.state()).toMatchObject({ visible: true, ignored: false, focusable: false })
    f.overlay.setControl('t1', 'human')
    expect(f.state()).toMatchObject({ visible: false, ignored: true, focusable: false })
  })
  it('armPick 与 startAnnotate 互斥切换，不会同时接收两种事件', () => {
    const f = fixture()
    const annEvents: unknown[] = []
    const pickEvents: unknown[] = []
    f.overlay.startAnnotate({ delivery: 'composer', url: 'https://a.test', items: [] }, (e: unknown) => annEvents.push(e))
    f.overlay.armPick((e: unknown) => pickEvents.push(e))
    f.emitConsole('dsh-ann:{"type":"pick","x":1,"y":2}')
    expect(annEvents).toEqual([])
    f.emitConsole('dsh-pick:5,6')
    expect(pickEvents).toEqual([{ x: 5, y: 6 }])
    f.overlay.startAnnotate({ delivery: 'composer', url: 'https://a.test', items: [] }, (e: unknown) => annEvents.push(e))
    f.emitConsole('dsh-pick:7,8')
    expect(pickEvents).toHaveLength(1)
    f.emitConsole('dsh-ann:{"type":"pick","x":3,"y":4}')
    expect(annEvents).toEqual([{ type: 'pick', x: 3, y: 4 }])
  })

  it('批注态下 blur 不隐藏，hide/minimize 无条件隐藏并在恢复可见后重新显示', () => {
    const f = fixture()
    const events: unknown[] = []
    f.overlay.startAnnotate({ delivery: 'composer', url: 'https://a.test', items: [] }, (event: unknown) => { events.push(event) })
    expect(f.state().visible).toBe(true)
    f.blur()
    f.handlers.get('blur')?.()
    expect(f.state().visible).toBe(true)
    f.show(false)
    expect(f.state().visible).toBe(false)
    f.show(true)
    expect(f.state().visible).toBe(true)
    f.setMinimized(true)
    f.handlers.get('minimize')?.()
    expect(f.state().visible).toBe(false)
    f.handlers.get('restore')?.()
    expect(f.state().visible).toBe(false)
    f.setMinimized(false)
    f.handlers.get('restore')?.()
    expect(f.state().visible).toBe(true)
    f.emitConsole('dsh-ann:{"type":"pick","x":7,"y":8}')
    expect(events).toEqual([{ type: 'pick', x: 7, y: 8 }])
  })
})
