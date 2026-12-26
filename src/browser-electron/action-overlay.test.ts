import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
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

describe('action-overlay.html 拖动框选与证据状态', () => {
  function mountOverlayHtml() {
    const html = readFileSync(new URL('./action-overlay.html', import.meta.url), 'utf8')
    expect(html).toContain('id="ann-drag"')
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
    if (!scriptMatch) throw new Error('missing <script> in action-overlay.html')

    class FakeClassList {
      private set = new Set<string>()
      add(...names: string[]) { for (const n of names) this.set.add(n) }
      remove(...names: string[]) { for (const n of names) this.set.delete(n) }
      contains(name: string) { return this.set.has(name) }
    }

    class FakeNode {
      id = ''
      className = ''
      tagName = 'DIV'
      type = ''
      textContent = ''
      title = ''
      value = ''
      hidden = false
      disabled = false
      offsetHeight = 180
      style: Record<string, string> = {}
      dataset: Record<string, string> = {}
      classList = new FakeClassList()
      children: FakeNode[] = []
      parentNode: FakeNode | null = null
      listeners = new Map<string, Array<(e: unknown) => void>>()
      appendChild(child: FakeNode) {
        child.parentNode = this
        this.children.push(child)
        return child
      }
      contains(target: unknown): boolean {
        if (target === this) return true
        return this.children.some(c => c.contains(target))
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      focus() {}
      setSelectionRange() {}
    }

    const elements = new Map<string, FakeNode>()
    const getEl = (id: string) => {
      let el = elements.get(id)
      if (!el) {
        el = new FakeNode()
        el.id = id
        elements.set(id, el)
      }
      return el
    }
    const ids = [
      'wash', 'cursor', 'ann-root', 'ann-hover', 'ann-hover-label', 'ann-drag', 'ann-drag-badge',
      'ann-pins', 'ann-card', 'ann-card-target', 'ann-card-hint', 'ann-card-input',
      'ann-card-delete', 'ann-card-cancel', 'ann-card-save',
      'ann-bar', 'ann-status-text', 'ann-pause', 'ann-clear', 'ann-copy', 'ann-submit', 'ann-exit',
    ]
    for (const id of ids) getEl(id)
    getEl('ann-drag').style.display = 'none'
    getEl('ann-hover').style.display = 'none'

    const winListeners = new Map<string, Array<(e: unknown) => void>>()
    const emitted: Array<Record<string, unknown>> = []
    const timers: Array<{ fn: () => void; cancelled: boolean }> = []
    const winObj: Record<string, unknown> = {
      innerWidth: 800,
      innerHeight: 600,
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = winListeners.get(type) ?? []
        list.push(fn)
        winListeners.set(type, list)
      },
    }
    const sandbox = {
      window: winObj,
      Node: FakeNode,
      document: {
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => {
          const n = new FakeNode()
          n.tagName = tag.toUpperCase()
          return n
        },
      },
      console: {
        log: (msg: string) => {
          if (typeof msg === 'string' && msg.startsWith('dsh-ann:')) {
            emitted.push(JSON.parse(msg.slice('dsh-ann:'.length)))
          }
        },
      },
      setTimeout: (fn: () => void) => {
        const t = { fn, cancelled: false }
        timers.push(t)
        return t
      },
      clearTimeout: (t: { cancelled: boolean } | undefined) => {
        if (t) t.cancelled = true
      },
      Math,
      JSON,
      Array,
      Date,
      String,
      Number,
      Boolean,
    }
    runInNewContext(scriptMatch[1]!, sandbox)
    const dispatch = (type: string, extra: Record<string, unknown> = {}) => {
      const event = {
        type,
        button: 0,
        clientX: 0,
        clientY: 0,
        target: getEl('ann-root'),
        preventDefault() {},
        stopImmediatePropagation() {},
        stopPropagation() {},
        ...extra,
      }
      for (const fn of winListeners.get(type) ?? []) fn(event)
    }
    const flushTimers = () => {
      while (timers.length > 0) {
        const t = timers.shift()!
        if (!t.cancelled) t.fn()
      }
    }
    return {
      window: winObj as {
        setAnnotateState: (s: unknown) => void
        setAnnotateHover: (p: unknown) => void
        openAnnotateCard: (p: unknown) => void
        armPick: () => void
      },
      getEl,
      emitted,
      dispatch,
      flushTimers,
    }
  }

  it('拖动 >=6px 且宽高 >=8px 时打开框选评论卡，支持任意方向拖选且显示编号与尺寸', () => {
    const h = mountOverlayHtml()
    h.window.setAnnotateState({ delivery: 'composer', url: 'https://a.test', title: '测试页', items: [{ id: 'old', url: 'https://a.test', target: { kind: 'element', tag: 'div', x: 1, y: 1 } }] })
    h.dispatch('pointerdown', { clientX: 220, clientY: 180 })
    h.dispatch('pointermove', { clientX: 120, clientY: 100 })
    h.flushTimers()
    expect(h.emitted.filter(e => e['type'] === 'hover')).toEqual([])
    expect(h.getEl('ann-drag').style.display).toBe('block')
    expect(h.getEl('ann-drag').style.left).toBe('120px')
    expect(h.getEl('ann-drag').style.top).toBe('100px')
    expect(h.getEl('ann-drag').style.width).toBe('100px')
    expect(h.getEl('ann-drag').style.height).toBe('80px')
    expect(h.getEl('ann-drag-badge').textContent).toContain('2')
    expect(h.getEl('ann-drag-badge').textContent).toContain('100×80')
    expect(h.getEl('ann-hover').style.display).toBe('none')

    h.dispatch('pointerup', { clientX: 120, clientY: 100 })
    expect(h.getEl('ann-drag').style.display).toBe('none')
    expect(h.getEl('ann-card').classList.contains('open')).toBe(true)
    expect(h.getEl('ann-card-target').textContent).toContain('框选区域 100×80')
    expect(h.emitted.filter(e => e['type'] === 'pick')).toEqual([])
    h.getEl('ann-card-input').value = '这里间距不对'
    const saveHandlers = h.getEl('ann-card-save').listeners.get('click') ?? []
    for (const fn of saveHandlers) fn({})
    const saved = h.emitted.find(e => e['type'] === 'save')
    expect(saved?.['item']).toMatchObject({
      comment: '这里间距不对',
      target: {
        kind: 'point',
        tag: 'region',
        selector: '',
        name: '框选区域 100×80',
        x: 170,
        y: 140,
        box: { x: 120, y: 100, width: 100, height: 80 },
      },
    })
  })

  it('拖动距离 <6px 仍走单击 pick；>=6px 但细条（宽或高 <8px）取消且不发 pick 不开卡', () => {
    const h = mountOverlayHtml()
    h.window.setAnnotateState({ delivery: 'composer', url: 'https://a.test', items: [] })
    h.dispatch('pointerdown', { clientX: 50, clientY: 60 })
    h.dispatch('pointermove', { clientX: 53, clientY: 62 })
    h.dispatch('pointerup', { clientX: 53, clientY: 62 })
    expect(h.emitted).toEqual([{ type: 'pick', x: 50, y: 60 }])
    expect(h.getEl('ann-card').classList.contains('open')).toBe(false)

    h.emitted.length = 0
    h.dispatch('pointerdown', { clientX: 50, clientY: 60 })
    h.dispatch('pointermove', { clientX: 90, clientY: 64 })
    expect(h.getEl('ann-drag').style.display).toBe('block')
    h.dispatch('pointerup', { clientX: 90, clientY: 64 })
    expect(h.getEl('ann-drag').style.display).toBe('none')
    expect(h.emitted).toEqual([])
    expect(h.getEl('ann-card').classList.contains('open')).toBe(false)
  })

  it('框选态按 Escape 只取消本次框选而不退出批注模式；失焦和关闭批注也会清理框选', () => {
    const h = mountOverlayHtml()
    h.window.setAnnotateState({ delivery: 'composer', url: 'https://a.test', items: [] })
    h.dispatch('pointerdown', { clientX: 20, clientY: 20 })
    h.dispatch('pointermove', { clientX: 120, clientY: 120 })
    expect(h.getEl('ann-drag').style.display).toBe('block')
    h.dispatch('keydown', { key: 'Escape' })
    expect(h.getEl('ann-drag').style.display).toBe('none')
    expect(h.emitted.filter(e => e['type'] === 'exit')).toEqual([])
    h.dispatch('pointerup', { clientX: 120, clientY: 120 })
    expect(h.getEl('ann-card').classList.contains('open')).toBe(false)

    h.dispatch('pointerdown', { clientX: 20, clientY: 20 })
    h.dispatch('pointermove', { clientX: 120, clientY: 120 })
    h.dispatch('blur')
    expect(h.getEl('ann-drag').style.display).toBe('none')

    h.dispatch('pointerdown', { clientX: 20, clientY: 20 })
    h.dispatch('pointermove', { clientX: 120, clientY: 120 })
    h.window.setAnnotateState(null)
    expect(h.getEl('ann-drag').style.display).toBe('none')
  })

  it('renderPins 对不可用或已拒收证据标出 title 与 data-evidence-status 且不含 base64', () => {
    const h = mountOverlayHtml()
    h.window.setAnnotateState({
      delivery: 'composer',
      url: 'https://a.test',
      items: [
        { id: 'c1', url: 'https://a.test', comment: '画布问题', target: { kind: 'canvas', tag: 'canvas', x: 30, y: 40 }, evidenceStatus: { status: 'unavailable', reason: 'canvas' } },
        { id: 'r1', url: 'https://a.test', comment: '滚动过期', target: { kind: 'element', tag: 'div', x: 80, y: 90 }, evidenceStatus: { status: 'rejected', reason: 'stale-scroll' } },
      ],
    })
    const pins = h.getEl('ann-pins').children.filter(c => c.tagName === 'BUTTON')
    expect(pins).toHaveLength(2)
    expect(pins[0]!.dataset['evidenceStatus']).toBe('unavailable')
    expect(pins[0]!.title).toContain('证据不可用：canvas')
    expect(pins[1]!.dataset['evidenceStatus']).toBe('rejected')
    expect(pins[1]!.title).toContain('已拒收证据：stale-scroll')
    expect(JSON.stringify(pins.map(p => [p.title, p.textContent]))).not.toContain('data:image')
  })
})
