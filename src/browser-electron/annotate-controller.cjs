const { describeAnnotateTarget, refreshAnnotateBoxes } = require('./annotate-probe.cjs')
const { reconcileBatchEvidence } = require('./annotate-evidence.cjs')
const {
  formatAnnotationBatchText,
  redactText,
  redactUrl,
  sanitizeAnnotationItem,
} = require('../browser/annotations-core.cjs')

const MAX_ANNOTATIONS_PER_TAB = 50
const BATCH_ACK_TIMEOUT_MS = 3000

function sanitizeItem(raw, fallbackUrl, fallbackTitle) {
  return sanitizeAnnotationItem(raw, fallbackUrl, fallbackTitle)
}

function formatBatchForClipboard(items, fallbackUrl, fallbackTitle) {
  return formatAnnotationBatchText(items, fallbackUrl, fallbackTitle)
}

function createAnnotateController(deps) {
  const {
    tabs,
    isInternalTab,
    getActiveTabId,
    getActionOverlay,
    getTabBar,
    getAttribution,
    hasConnection,
    sendBridge,
    writeClipboard,
    noteActivity,
    onBeforeStart,
    captureEvidence,
    readFrameState,
  } = deps

  const tabItems = new Map()
  const pendingBatches = new Map()
  const itemVersions = new Map()
  const submittingTabs = new Set()
  let resetGen = 0
  let activeTabId
  let mode = 'idle' // 'idle' | 'active' | 'paused'
  let startSeq = 0
  let hoverSeq = 0
  let pickSeq = 0
  let hoverInFlight = false
  let pendingHover = null
  let layoutRefreshTimer
  let toast = ''
  let toastTimer

  function itemsFor(tabId) {
    return tabItems.get(tabId) ?? []
  }

  function deliveryFor(tabId) {
    const attr = typeof getAttribution === 'function' ? getAttribution(tabId) : undefined
    if (attr && typeof attr.source === 'string' && attr.source !== '' && attr.source !== 'DSH') {
      return 'copy'
    }
    if (!hasConnection?.()) return 'copy'
    return 'composer'
  }

  function currentPageMeta(entry) {
    if (!entry?.view?.webContents || entry.view.webContents.isDestroyed()) {
      return { url: '', title: '' }
    }
    return {
      url: entry.view.webContents.getURL() || '',
      title: entry.view.webContents.getTitle() || '',
    }
  }

  function showToast(message) {
    toast = message
    clearTimeout(toastTimer)
    sendTabBarState()
    toastTimer = setTimeout(() => {
      toast = ''
      sendTabBarState()
    }, 2800)
    toastTimer.unref?.()
  }

  function getTabBarState(tabIdOverride) {
    const curId = tabIdOverride ?? getActiveTabId()
    const entry = curId ? tabs.get(curId) : undefined
    const disabled = !entry || Boolean(entry.sleeping) || isInternalTab(entry)
    const isThisTab = curId !== undefined && curId === activeTabId
    return {
      tabId: curId ?? '',
      mode: isThisTab ? mode : 'idle',
      count: curId ? itemsFor(curId).length : 0,
      delivery: curId ? deliveryFor(curId) : 'composer',
      disabled,
      toast,
    }
  }

  function sendTabBarState() {
    const tabBar = getTabBar?.()
    if (!tabBar?.webContents || tabBar.webContents.isDestroyed()) return
    tabBar.webContents.send('dsh-annotate-state', getTabBarState())
  }

  function overlayPayload(entry) {
    const meta = currentPageMeta(entry)
    // 严禁把截图 base64 发往 overlay 渲染进程，仅保留轻量元数据。
    const items = itemsFor(entry.id).map((it) => {
      if (!it || it.image === undefined) return it
      const { image: _img, ...rest } = it
      return rest
    })
    return {
      delivery: deliveryFor(entry.id),
      url: meta.url,
      title: meta.title,
      items,
    }
  }

  function restoreItems(tabId, items) {
    if (!tabs.has(tabId) || !Array.isArray(items) || items.length === 0) return
    const existing = itemsFor(tabId)
    const seen = new Set(existing.map(it => it.id))
    // 恢复回执失败/超时批次时不截断，防止恢复期间新增条目把旧批注挤掉。
    const merged = [...items.filter(it => !seen.has(it.id)), ...existing]
    tabItems.set(tabId, merged)
    if (activeTabId === tabId && mode === 'active') {
      const entry = tabs.get(tabId)
      if (entry) getActionOverlay?.()?.updateAnnotate?.(overlayPayload(entry))
    }
    sendTabBarState()
  }

  function clearPendingForTab(tabId) {
    for (const [batchId, pending] of [...pendingBatches.entries()]) {
      if (pending.tabId === tabId) {
        clearTimeout(pending.timer)
        pendingBatches.delete(batchId)
      }
    }
  }

  async function refreshBoxes(entry) {
    const items = itemsFor(entry.id)
    const meta = currentPageMeta(entry)
    // 跳过非唯一选择器与 Shadow DOM 目标，避免刷新时错误跳到第一个同选择器节点或清空原坐标。
    const refreshable = []
    items.forEach((it) => {
      const safeMetaUrl = redactUrl(meta.url)
      const urlMatch = !meta.url || !it.url || it.url === meta.url || it.url === safeMetaUrl
      const canQuery = Boolean(it.target?.selector) && it.target?.selectorUnique !== false && it.target?.kind !== 'shadow'
      if (urlMatch && canQuery) refreshable.push({ id: it.id, selector: it.target.selector })
    })
    if (refreshable.length === 0 || !entry?.debugger?.sendCommand) return
    try {
      const boxes = await refreshAnnotateBoxes(
        (method, params) => entry.debugger.sendCommand(method, params),
        refreshable.map(r => r.selector),
      )
      if (!Array.isArray(boxes) || !tabs.has(entry.id)) return
      const current = itemsFor(entry.id)
      // 异步期间可能删除或恢复条目，回填必须按 id 对应，不能沿用旧下标。
      const boxById = new Map()
      refreshable.forEach((r, index) => {
        if (boxes[index]) boxById.set(r.id, boxes[index])
      })
      let changed = false
      const nextItems = current.map((it) => {
        const nextBox = boxById.get(it.id)
        if (!nextBox || typeof nextBox.x !== 'number') return it
        changed = true
        return { ...it, target: { ...it.target, box: nextBox } }
      })
      if (changed) tabItems.set(entry.id, nextItems)
    } catch {}
  }

  function scheduleHoverProbe(tabId, entry, overlay, x, y) {
    pendingHover = { tabId, x, y }
    if (hoverInFlight) return
    const runNext = () => {
      if (!pendingHover) return
      const job = pendingHover
      pendingHover = null
      if (activeTabId !== job.tabId || mode !== 'active') return
      const targetEntry = tabs.get(job.tabId)
      const targetOverlay = getActionOverlay?.()
      if (!targetEntry || !targetOverlay || !targetEntry?.debugger?.sendCommand) return
      const seq = ++hoverSeq
      hoverInFlight = true
      void describeAnnotateTarget((m, p) => targetEntry.debugger.sendCommand(m, p), job.x, job.y)
        .then(res => {
          if (seq !== hoverSeq || activeTabId !== job.tabId || mode !== 'active') return
          targetOverlay.setAnnotateHover?.(res && res.ok ? res : null)
        })
        .catch(() => {})
        .finally(() => {
          hoverInFlight = false
          if (pendingHover) runNext()
        })
    }
    runNext()
  }

  async function start(tabId) {
    const entry = tabs.get(tabId)
    const overlay = getActionOverlay?.()
    if (!entry || entry.sleeping || isInternalTab(entry) || !overlay) return
    onBeforeStart?.()
    const seq = ++startSeq
    activeTabId = tabId
    mode = 'active'
    await refreshBoxes(entry)
    if (seq !== startSeq || mode !== 'active' || activeTabId !== tabId || !tabs.has(tabId)) return
    overlay.startAnnotate?.(overlayPayload(entry), event => {
      void handleOverlayEvent(tabId, event)
    })
    sendTabBarState()
  }

  function pause() {
    if (mode !== 'active') return
    startSeq += 1
    hoverSeq += 1
    pickSeq += 1
    pendingHover = null
    clearTimeout(layoutRefreshTimer)
    mode = 'paused'
    getActionOverlay?.()?.stopAnnotate?.()
    sendTabBarState()
  }

  function stop() {
    startSeq += 1
    hoverSeq += 1
    pickSeq += 1
    pendingHover = null
    clearTimeout(layoutRefreshTimer)
    if (mode === 'idle' && activeTabId === undefined) return
    mode = 'idle'
    activeTabId = undefined
    getActionOverlay?.()?.stopAnnotate?.()
    sendTabBarState()
  }

  function bumpItemVersion(tabId, itemId) {
    const key = `${tabId}:${itemId}`
    const next = (itemVersions.get(key) ?? 0) + 1
    itemVersions.set(key, next)
    return next
  }

  function reset() {
    resetGen += 1
    for (const pending of pendingBatches.values()) clearTimeout(pending.timer)
    pendingBatches.clear()
    itemVersions.clear()
    submittingTabs.clear()
    tabItems.clear()
    stop()
  }

  function toggle(tabIdOverride) {
    noteActivity?.()
    const targetTabId = tabIdOverride ?? getActiveTabId()
    if (!targetTabId) return
    const entry = tabs.get(targetTabId)
    if (!entry || entry.sleeping || isInternalTab(entry)) return
    if (activeTabId === targetTabId && mode === 'active') {
      stop()
      return
    }
    void start(targetTabId)
  }

  function handleOverlayEvent(tabId, event) {
    noteActivity?.()
    if (activeTabId !== tabId || mode !== 'active') return
    const entry = tabs.get(tabId)
    const overlay = getActionOverlay?.()
    if (!entry || !overlay || !event || typeof event !== 'object') return

    if (event.type === 'hover') {
      const x = Number(event.x)
      const y = Number(event.y)
      if (!Number.isFinite(x) || !Number.isFinite(y) || !entry?.debugger?.sendCommand) return
      scheduleHoverProbe(tabId, entry, overlay, x, y)
      return
    }

    if (event.type === 'pick') {
      const x = Number(event.x)
      const y = Number(event.y)
      if (!Number.isFinite(x) || !Number.isFinite(y) || !entry?.debugger?.sendCommand) return
      const seq = ++pickSeq
      void describeAnnotateTarget((m, p) => entry.debugger.sendCommand(m, p), x, y)
        .then(res => {
          if (seq !== pickSeq || activeTabId !== tabId || mode !== 'active') return
          if (res && res.ok && res.target) {
            overlay.openAnnotateCard?.({ url: res.url, title: res.title, target: res.target, comment: '', editing: false })
          }
        })
        .catch(() => {})
      return
    }

    if (event.type === 'save' && event.item && typeof event.item === 'object') {
      const meta = currentPageMeta(entry)
      const sanitized = sanitizeItem(event.item, meta.url, meta.title)
      if (!sanitized) return
      const items = [...itemsFor(tabId)]
      const idx = items.findIndex(it => it.id === sanitized.id)
      if (idx >= 0) {
        items[idx] = sanitized
      } else if (items.length >= MAX_ANNOTATIONS_PER_TAB) {
        showToast(`单页最多暂存 ${MAX_ANNOTATIONS_PER_TAB} 条批注，请先发送或删除`)
        return
      } else {
        items.push(sanitized)
      }
      tabItems.set(tabId, items)
      const saveVer = bumpItemVersion(tabId, sanitized.id)
      const saveGen = resetGen
      const itemIndex = (idx >= 0 ? idx : items.length - 1) + 1
      overlay.updateAnnotate?.(overlayPayload(entry))
      sendTabBarState()
      if (typeof captureEvidence === 'function') {
        void Promise.resolve()
          .then(() => captureEvidence({ tabId, item: sanitized, index: itemIndex }))
          .then(evidence => {
            if (!evidence || typeof evidence !== 'object') return
            if (saveGen !== resetGen || !tabs.has(tabId)) return
            if (itemVersions.get(`${tabId}:${sanitized.id}`) !== saveVer) return
            const current = itemsFor(tabId)
            const curIdx = current.findIndex(it => it.id === sanitized.id)
            if (curIdx < 0) return
            const nextItem = {
              ...current[curIdx],
              ...(evidence.frame ? { frame: evidence.frame } : {}),
              ...(evidence.image ? { image: evidence.image } : {}),
              ...(evidence.ax ? { ax: evidence.ax } : {}),
              ...(evidence.evidenceStatus ? { evidenceStatus: evidence.evidenceStatus } : {}),
            }
            const nextItems = [...current]
            nextItems[curIdx] = nextItem
            tabItems.set(tabId, nextItems)
            if (activeTabId === tabId && mode === 'active') {
              const curEntry = tabs.get(tabId)
              if (curEntry) getActionOverlay?.()?.updateAnnotate?.(overlayPayload(curEntry))
            }
          })
          .catch(() => {})
      }
      return
    }

    if (event.type === 'delete' && typeof event.id === 'string') {
      bumpItemVersion(tabId, event.id)
      const items = itemsFor(tabId).filter(it => it.id !== event.id)
      if (items.length === 0) tabItems.delete(tabId)
      else tabItems.set(tabId, items)
      overlay.updateAnnotate?.(overlayPayload(entry))
      sendTabBarState()
      return
    }

    if (event.type === 'clear') {
      for (const it of itemsFor(tabId)) bumpItemVersion(tabId, it.id)
      tabItems.delete(tabId)
      overlay.updateAnnotate?.(overlayPayload(entry))
      sendTabBarState()
      return
    }

    if (event.type === 'pause') {
      pause()
      return
    }

    if (event.type === 'exit') {
      stop()
      return
    }

    if (event.type === 'submit') {
      const items = itemsFor(tabId)
      if (items.length === 0) return
      const meta = currentPageMeta(entry)
      const count = items.length
      const delivery = event.mode === 'copy' ? 'copy' : deliveryFor(tabId)
      if (delivery === 'copy') {
        const text = formatBatchForClipboard(items, meta.url, meta.title)
        let ok = false
        if (typeof writeClipboard === 'function') {
          try {
            ok = writeClipboard(text) !== false
          } catch {
            ok = false
          }
        }
        if (!ok) {
          showToast('复制失败，批注已保留，请重试')
          return
        }
        const attr = typeof getAttribution === 'function' ? getAttribution(tabId) : undefined
        const isExternal = Boolean(attr && typeof attr.source === 'string' && attr.source !== '' && attr.source !== 'DSH')
        if (isExternal && hasConnection?.() && typeof sendBridge === 'function') {
          const snapshotItems = [...items]
          const sendExternalBatch = (batchItems) => {
            sendBridge({
              type: 'annotation-batch',
              externalEvent: true,
              batch: {
                id: `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                tabId,
                url: meta.url,
                title: meta.title,
                items: [...batchItems],
                createdAt: Date.now(),
              },
            })
          }
          if (typeof readFrameState === 'function' && snapshotItems.some(it => it.frame || it.image || it.ax)) {
            const submitGen = resetGen
            void Promise.resolve()
              .then(() => readFrameState(tabId))
              .catch(() => null)
              .then(currentFrame => {
                if (submitGen !== resetGen || !tabs.has(tabId)) return
                const reconciled = currentFrame ? reconcileBatchEvidence(snapshotItems, currentFrame) : { items: snapshotItems }
                sendExternalBatch(reconciled.items)
              })
          } else {
            sendExternalBatch(snapshotItems)
          }
        }
        tabItems.delete(tabId)
        stop()
        showToast(`已复制 ${count} 条批注`)
        return
      }
      if (!hasConnection?.() || typeof sendBridge !== 'function') {
        showToast('未连接对话窗口，请改用「复制批注」')
        return
      }
      if (items.length > MAX_ANNOTATIONS_PER_TAB) {
        showToast(`单页最多发送 ${MAX_ANNOTATIONS_PER_TAB} 条批注，请先删除 ${items.length - MAX_ANNOTATIONS_PER_TAB} 条`)
        return
      }
      const dispatchBatch = (batchItems) => {
        const batch = {
          id: `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          tabId,
          url: meta.url,
          title: meta.title,
          items: [...batchItems],
          createdAt: Date.now(),
        }
        tabItems.delete(tabId)
        stop()
        const timer = setTimeout(() => {
          const pending = pendingBatches.get(batch.id)
          if (!pending) return
          pendingBatches.delete(batch.id)
          restoreItems(pending.tabId, pending.items)
          showToast('未确认写入草稿，批注已保留')
        }, BATCH_ACK_TIMEOUT_MS)
        timer.unref?.()
        pendingBatches.set(batch.id, { tabId, items: batch.items, count, timer })
        sendBridge({ type: 'annotation-batch', batch })
      }
      if (typeof readFrameState === 'function' && items.some(it => it.frame || it.image || it.ax)) {
        if (submittingTabs.has(tabId)) return
        submittingTabs.add(tabId)
        const submitGen = resetGen
        const snapshotItems = [...items]
        void Promise.resolve()
          .then(() => readFrameState(tabId))
          .catch(() => null)
          .then(currentFrame => {
            submittingTabs.delete(tabId)
            if (submitGen !== resetGen || !tabs.has(tabId)) return
            const reconciled = currentFrame ? reconcileBatchEvidence(snapshotItems, currentFrame) : { items: snapshotItems }
            dispatchBatch(reconciled.items)
          })
        return
      }
      dispatchBatch(items)
    }
  }

  function onBatchAck(ack) {
    if (!ack || typeof ack !== 'object' || typeof ack.id !== 'string') return
    const pending = pendingBatches.get(ack.id)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingBatches.delete(ack.id)
    if (ack.ok === true) {
      showToast(`已发送 ${pending.count} 条批注到对话草稿`)
      return
    }
    if (ack.reason === 'external-owner') {
      restoreItems(pending.tabId, pending.items)
      showToast('此标签归属外部 MCP，批注已保留，请用「复制批注」')
      return
    }
    if (ack.reason === 'no-consumer') {
      const entry = tabs.get(pending.tabId)
      const meta = currentPageMeta(entry)
      const text = formatBatchForClipboard(pending.items, meta.url, meta.title)
      let copied = false
      if (typeof writeClipboard === 'function') {
        try {
          copied = writeClipboard(text) !== false
        } catch {
          copied = false
        }
      }
      if (copied) {
        tabItems.delete(pending.tabId)
        if (activeTabId === pending.tabId) stop()
        else sendTabBarState()
        showToast(`未找到活跃对话，已复制 ${pending.count} 条批注`)
        return
      }
      restoreItems(pending.tabId, pending.items)
      showToast('未找到活跃对话且复制失败，批注已保留')
      return
    }
    restoreItems(pending.tabId, pending.items)
    if (ack.reason === 'too-many-items') {
      showToast(`单页最多发送 ${MAX_ANNOTATIONS_PER_TAB} 条批注，批注已保留`)
      return
    }
    showToast('未写入草稿，批注已保留')
  }

  function refreshActiveOverlay() {
    if (mode !== 'active' || activeTabId === undefined) return
    const targetTabId = activeTabId
    const entry = tabs.get(targetTabId)
    if (!entry) return
    void refreshBoxes(entry).then(() => {
      if (mode !== 'active' || activeTabId !== targetTabId) return
      const cur = tabs.get(targetTabId)
      if (cur) getActionOverlay?.()?.updateAnnotate?.(overlayPayload(cur))
    })
  }

  return {
    isCapturing: (tabId) => mode === 'active' && (tabId === undefined || tabId === activeTabId),
    toggle,
    stop,
    pause,
    reset,
    onBatchAck,
    onLayoutChanged() {
      if (mode !== 'active' || activeTabId === undefined) return
      clearTimeout(layoutRefreshTimer)
      layoutRefreshTimer = setTimeout(() => {
        layoutRefreshTimer = undefined
        refreshActiveOverlay()
      }, 120)
      layoutRefreshTimer.unref?.()
    },
    getTabBarState,
    sendTabBarState,
    onTabActivated(tabId) {
      if (activeTabId !== undefined && activeTabId !== tabId && mode === 'active') {
        pause()
        return
      }
      sendTabBarState()
    },
    onTabClosed(tabId) {
      clearPendingForTab(tabId)
      submittingTabs.delete(tabId)
      for (const it of itemsFor(tabId)) bumpItemVersion(tabId, it.id)
      tabItems.delete(tabId)
      if (activeTabId === tabId) stop()
      else sendTabBarState()
    },
    onTabNavigated(tabId) {
      if (activeTabId !== tabId || mode !== 'active') return
      const entry = tabs.get(tabId)
      if (!entry) return
      getActionOverlay?.()?.updateAnnotate?.(overlayPayload(entry))
      refreshActiveOverlay()
      sendTabBarState()
    },
    onAttributionChanged() {
      if (activeTabId !== undefined && mode === 'active') {
        const entry = tabs.get(activeTabId)
        if (entry) getActionOverlay?.()?.updateAnnotate?.(overlayPayload(entry))
      }
      sendTabBarState()
    },
  }
}

module.exports = { createAnnotateController, formatBatchForClipboard, redactUrl, redactText, sanitizeItem }
