function createActionOverlay(BrowserWindow, parent, file, topInset) {
  const window = new BrowserWindow({
    parent, show: false, frame: false, transparent: true, focusable: false,
    skipTaskbar: true, hasShadow: false, resizable: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  window.setFocusable(false)
  window.setIgnoreMouseEvents(true)
  let ready = false
  let sequence = 0
  let timer
  let current
  let controlTab
  let picking = false
  let onPick
  let annotating = false
  let onAnnotate
  let annotateState
  const safeJson = (value) => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const hideOverlay = () => {
    if (window.isDestroyed()) return
    window.setIgnoreMouseEvents(true)
    window.hide()
  }
  const refreshControl = () => {
    if (window.isDestroyed()) return
    if ((typeof parent.isDestroyed === 'function' && parent.isDestroyed()) || !parent.isVisible() || parent.isMinimized()) {
      hideOverlay()
      return
    }
    if (annotating) {
      window.setFocusable(true)
      window.setIgnoreMouseEvents(false)
      layout()
      window.showInactive()
      if (ready && annotateState !== undefined) {
        void window.webContents.executeJavaScript(`window.setAnnotateState?.(${safeJson(annotateState)})`).catch(() => {})
      }
      return
    }
    if (!picking && (controlTab === undefined || !parent.isVisible() || parent.isMinimized())) {
      hideOverlay()
      return
    }
    window.setIgnoreMouseEvents(false)
    layout()
    window.showInactive()
    if (ready) void window.webContents.executeJavaScript('window.setAgentControl(true)').catch(() => {})
  }
  const clear = () => {
    sequence++
    current = undefined
    clearTimeout(timer)
    if (!window.isDestroyed()) {
      void window.webContents.executeJavaScript('window.clearAction?.()').catch(() => {})
      if (!picking && !annotating && (controlTab === undefined || !parent.isVisible() || parent.isMinimized())) window.hide()
    }
  }
  const layout = () => {
    if (window.isDestroyed() || parent.isDestroyed()) return
    if (!parent.isVisible() || parent.isMinimized()) {
      clear()
      hideOverlay()
      return
    }
    const bounds = parent.getContentBounds()
    const inset = typeof topInset === 'function' ? topInset() : topInset
    if (bounds.width <= 0 || bounds.height <= inset) return
    window.setBounds({ x: bounds.x, y: bounds.y + inset, width: bounds.width, height: bounds.height - inset })
  }
  window.webContents.on('did-finish-load', () => {
    ready = true
    refreshControl()
    if (picking) void window.webContents.executeJavaScript('window.armPick?.()').catch(() => {})
  })
  window.webContents.on('console-message', (event, level, message) => {
    const text = typeof message === 'string' ? message : (event?.message ?? level?.message)
    if (typeof text !== 'string') return
    if (text.startsWith('dsh-ann:') && onAnnotate !== undefined) {
      try {
        const payload = JSON.parse(text.slice('dsh-ann:'.length))
        if (payload && typeof payload === 'object') onAnnotate(payload)
      } catch {}
      return
    }
    if (onPick === undefined) return
    if (text === 'dsh-pick:cancel') {
      onPick({ cancelled: true, reason: 'cancel' })
      return
    }
    const match = /^dsh-pick:(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(text)
    if (match !== null) onPick({ x: Number(match[1]), y: Number(match[2]) })
  })
  void window.loadFile(file).catch(() => clear())
  for (const event of ['move', 'resize']) parent.on(event, layout)
  for (const event of ['restore', 'show']) parent.on(event, refreshControl)
  parent.on('blur', clear)
  const hideOnBackground = () => {
    clear()
    hideOverlay()
  }
  for (const event of ['hide', 'minimize']) parent.on(event, hideOnBackground)
  parent.on('focus', refreshControl)
  parent.on('closed', () => { clearTimeout(timer); if (!window.isDestroyed()) window.destroy() })
  return {
    clear, layout,
    setControl(tabId, holder) {
      controlTab = holder === 'agent' ? tabId : undefined
      clear()
      refreshControl()
    },
    project(tabId, point, phase, viewport) {
      if (!ready || !Number.isFinite(point.x) || !Number.isFinite(point.y)
        || viewport.width <= 0 || viewport.height <= 0) return
      layout()
      if (!parent.isVisible() || parent.isMinimized()) return
      const projection = {
        x: Math.max(0, Math.min(100, point.x / viewport.width * 100)),
        y: Math.max(0, Math.min(100, point.y / viewport.height * 100)),
        phase, sequence: ++sequence,
      }
      current = tabId
      void window.webContents.executeJavaScript('window.setAgentControl(true)').catch(() => {})
      window.showInactive()
      void window.webContents.executeJavaScript(`window.projectAction(${JSON.stringify(projection)})`).catch(() => clear())
      clearTimeout(timer)
      timer = setTimeout(clear, 1400)
    },
    get currentTab() { return current },
    armPick(deliver) {
      if (annotating) {
        onAnnotate = undefined
        annotateState = undefined
        annotating = false
        if (!window.isDestroyed() && ready) {
          void window.webContents.executeJavaScript('window.setAnnotateState?.(null)').catch(() => {})
        }
      }
      onPick = deliver
      picking = true
      if (window.isDestroyed()) return
      window.setFocusable(true)
      window.setIgnoreMouseEvents(false)
      layout()
      window.showInactive()
      window.focus()
      if (ready) void window.webContents.executeJavaScript('window.armPick?.()').catch(() => {})
    },
    disarmPick() {
      onPick = undefined
      picking = false
      if (!window.isDestroyed()) {
        if (!annotating) window.setFocusable(false)
        if (ready) void window.webContents.executeJavaScript('window.disarmPick?.()').catch(() => {})
      }
      refreshControl()
    },
    startAnnotate(state, deliver) {
      if (picking) {
        onPick = undefined
        picking = false
        if (!window.isDestroyed() && ready) {
          void window.webContents.executeJavaScript('window.disarmPick?.()').catch(() => {})
        }
      }
      onAnnotate = deliver
      annotateState = state
      annotating = true
      if (window.isDestroyed()) return
      window.setFocusable(true)
      window.setIgnoreMouseEvents(false)
      layout()
      window.showInactive()
      window.focus()
      if (ready) {
        void window.webContents.executeJavaScript(`window.setAnnotateState?.(${safeJson(state)})`).catch(() => {})
      }
    },
    updateAnnotate(state) {
      annotateState = state
      if (window.isDestroyed() || !annotating || !ready) return
      void window.webContents.executeJavaScript(`window.setAnnotateState?.(${safeJson(state)})`).catch(() => {})
    },
    setAnnotateHover(payload) {
      if (window.isDestroyed() || !annotating || !ready) return
      void window.webContents.executeJavaScript(`window.setAnnotateHover?.(${safeJson(payload)})`).catch(() => {})
    },
    openAnnotateCard(payload) {
      if (window.isDestroyed() || !annotating || !ready) return
      window.focus()
      void window.webContents.executeJavaScript(`window.openAnnotateCard?.(${safeJson(payload)})`).catch(() => {})
    },
    stopAnnotate() {
      onAnnotate = undefined
      annotateState = undefined
      annotating = false
      if (!window.isDestroyed()) {
        if (!picking) window.setFocusable(false)
        if (ready) void window.webContents.executeJavaScript('window.setAnnotateState?.(null)').catch(() => {})
      }
      refreshControl()
    },
  }
}
module.exports = { createActionOverlay }
