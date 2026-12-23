const { humanBlocksCommand, pickBlocksCommand } = require('./command-guard.cjs')
const { describePick } = require('./diagnose-probe.cjs')
const { resolveEgress } = require('./egress-proxy.cjs')
const { decodeFetchText } = require('./fetch-decode.cjs')
const { WRITE_BG_READ } = require('./window-input-queue.cjs')

function clampFetchLimit(value, fallback, max) {
  return Number.isFinite(value) ? Math.max(1, Math.min(max, Math.floor(value))) : fallback
}

/** 创建宿主协议命令路由器；状态仍由 host.cjs 单一持有，此处仅通过受限依赖操作。 */
function createHostCommandHandler(deps) {
  const {
    app,
    cdpCommandTimeoutMs,
    tabs,
    inFlightCdpCounts,
    scriptCaptures,
    browserDownloads,
    inputQueue,
    idleController,
    egressManager,
    send,
    prompts,
    ensureShell,
    openTab,
    closeTab,
    activateTab,
    attachDebugger,
    captureScreenshot,
    projectAction,
    endCapture,
    fetchDownload,
    sendVideoDownloadState,
    finishBlockedInput,
    toggleDevTools,
    setHolder,
    showElicitation,
    clearElicitation,
    isInternalTab,
    probeOpenTabs,
    windowFact,
    collectMemorySummary,
    stopBackgroundTimers,
    flushHistory,
    closePromptBridge,
    getShell,
    getTabBar,
    getActiveTabId,
    getActionOverlay,
    getConnection,
    setKeepAlive,
    isPickArmed,
    armPick,
    finishPick,
  } = deps

  return async function handle(command) {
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
        const activeTabId = getActiveTabId()
        const shell = getShell()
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
        try {
          const hit = await armPick(getActionOverlay())
          if (hit?.cancelled === true || getActiveTabId() !== tabId || tabs.get(tabId)?.holder === 'human') {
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
        if (command.keepAlive === true) setKeepAlive(true)
        let resolved
        try {
          resolved = egressManager.resolve({ explicit: command.egress, url: command.targetUrl || command.url })
          await egressManager.ensureSession(resolved)
        } catch (error) {
          send({
            type: 'opened',
            id: command.id,
            error: {
              message: String(error?.message ?? error),
              ...(error?.code === 'BROWSER_INVALID_PARAMS' ? { code: error.code } : {}),
            },
          })
          return
        }
        const entry = openTab(command.url, command.size, {
          foreground: command.foreground !== false,
          egress: resolved.name,
          ...(resolved.partition ? { partition: resolved.partition } : {}),
          ...(command.ticket === undefined || command.ticket === null ? {} : { ticket: command.ticket }),
        })
        await entry.ready
        await entry.foregroundReady
        send({
          type: 'opened',
          id: command.id,
          tabId: entry.id,
          url: entry.view.webContents.getURL(),
          title: entry.view.webContents.getTitle(),
          foreground: entry.foregrounded,
          egress: resolved.name,
        })
        return
      }
      case 'cdp': {
        idleController.noteActivity()
        const shell = getShell()
        const activeTabId = getActiveTabId()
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
        inFlightCdpCounts.set(entry.id, (inFlightCdpCounts.get(entry.id) ?? 0) + 1)
        try {
          await entry.ready
          if (entry.holder === 'human' && humanBlocksCommand(entry.holder, command.method)) {
            throw new Error(`BROWSER_HUMAN_HOLDING: tab ${entry.id} is under human control`)
          }
          if (isPickArmed() && pickBlocksCommand(command.method)) {
            throw new Error('BROWSER_PICK_ACTIVE: element pick is armed')
          }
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
          if (command.method === 'Dsh.captureBegin' || command.method === 'Dsh.captureEnd') {
            const { token, file } = command.params
            const current = scriptCaptures.get(entry.id)
            if (command.method === 'Dsh.captureBegin') {
              if (entry.holder === 'human') throw Error('BROWSER_HUMAN_HOLDING')
              if (current && (current.done || current.contents !== entry.view.webContents
                || current.contents.isDestroyed())) endCapture(entry.id)
              if (scriptCaptures.has(entry.id)) throw Error('BROWSER_TAB_BUSY')
              scriptCaptures.set(entry.id, { token, file, contents: entry.view.webContents })
            } else if (current?.token === token) endCapture(entry.id)
            send({ type: 'cdp', id: command.id, result: {} })
            return
          }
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
          let timer
          const timeout = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
              const timeoutError = new Error(`cdp command timed out after ${cdpCommandTimeoutMs}ms: ${command.method}`)
              timeoutError.code = 'CDP_COMMAND_TIMEOUT'
              timeoutError.timeoutMs = cdpCommandTimeoutMs
              timeoutError.method = command.method
              reject(timeoutError)
            }, cdpCommandTimeoutMs)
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
              void operation.then(() => {
                inputQueue.noteSettled(command.ticket.ticketId, command.method, command.params)
                void finishBlockedInput(command.ticket.ticketId)
              }, () => {
                inputQueue.noteSettled(command.ticket.ticketId)
                void finishBlockedInput(command.ticket.ticketId)
              })
            } else if (command.ticket !== undefined) {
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
        } finally {
          const nextCount = (inFlightCdpCounts.get(entry.id) ?? 1) - 1
          if (nextCount <= 0) inFlightCdpCounts.delete(entry.id)
          else inFlightCdpCounts.set(entry.id, nextCount)
        }
        return
      }
      case 'fetch': {
        idleController.noteActivity()
        let egressConfig
        try {
          egressConfig = egressManager.loadConfig()
          if (command.egress !== undefined) resolveEgress(egressConfig, { explicit: command.egress })
        } catch (error) {
          send({
            type: 'fetched',
            id: command.id,
            error: {
              message: String(error?.message ?? error),
              ...(error?.code === 'BROWSER_INVALID_PARAMS' ? { code: error.code } : {}),
            },
          })
          return
        }
        const urls = Array.isArray(command.urls) ? command.urls.filter(url => typeof url === 'string') : []
        const rawHeaders = command.headers && typeof command.headers === 'object' ? command.headers : {}
        const headers = {}
        for (const [key, value] of Object.entries(rawHeaders)) {
          if (typeof value === 'string' && !/^(cookie|authorization|host|content-length|connection)$/i.test(key)) headers[key] = value
        }
        const maxBytes = clampFetchLimit(command.maxBytes, 500000, 2000000)
        const timeoutMs = clampFetchLimit(command.timeoutMs, 15000, 30000)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        const results = await Promise.all(urls.map(async (url) => {
          let resolvedEgress
          try {
            const parsed = new URL(url)
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported URL scheme')
            const resolved = resolveEgress(egressConfig, { explicit: command.egress, url: parsed.href })
            resolvedEgress = resolved.name
            const targetSession = await egressManager.ensureSession(resolved)
            const response = await targetSession.fetch(parsed.href, {
              method: command.method === 'HEAD' ? 'HEAD' : 'GET',
              headers,
              redirect: 'follow',
              signal: controller.signal,
            })
            const contentType = response.headers.get('content-type') || ''
            const buffer = Buffer.from(await response.arrayBuffer())
            const truncated = buffer.length > maxBytes
            const body = truncated ? buffer.subarray(0, maxBytes) : buffer
            const textLike = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|xhtml\+xml)|image\/svg)/i.test(contentType)
            const selected = {}
            for (const name of ['content-type', 'content-length', 'location', 'last-modified', 'etag']) {
              const value = response.headers.get(name)
              if (value !== null) selected[name] = value
            }
            return {
              url, finalUrl: response.url, status: response.status, ok: response.ok, contentType,
              bytes: buffer.length, truncated, headers: selected, egress: resolvedEgress,
              ...(textLike ? { text: decodeFetchText(body, contentType) } : { base64: body.toString('base64') }),
            }
          } catch (error) {
            const message = String(error?.message ?? error)
            return {
              url, ok: false, error: message,
              ...(resolvedEgress !== undefined ? { egress: resolvedEgress } : {}),
              errorCode: error?.code === 'BROWSER_INVALID_PARAMS'
                ? 'BROWSER_INVALID_PARAMS'
                : /unsupported URL scheme/i.test(message) ? 'L0_FETCH_FAILED' : 'NETWORK_ERROR',
            }
          }
        }))
        clearTimeout(timer)
        send({ type: 'fetched', id: command.id, results })
        return
      }
      case 'activate': {
        idleController.noteActivity()
        const shell = getShell()
        if (tabs.get(command.tabId)?.holder === 'human') {
          send({ type: 'activated', id: command.id, error: { message: 'BROWSER_HUMAN_HOLDING: tab is under human control' } })
          return
        }
        if (tabs.get(command.tabId)?.displayRegistered === false) {
          send({ type: 'activated', id: command.id, error: { message: 'BROWSER_TAB_NOT_HELD: popup registration has not been confirmed' } })
          return
        }
        const verdict = inputQueue.verifyTicket(command.ticket, command.tabId)
        if (verdict !== 'ok') {
          send({
            type: 'activated',
            id: command.id,
            error: { message: `BROWSER_WINDOW_INPUT_${verdict.toUpperCase().replace(/-/g, '_')}: activation refused (${verdict})` },
          })
          return
        }
        if (shell !== undefined && !shell.isDestroyed()) {
          if (shell.isMinimized()) shell.restore()
          if (!shell.isVisible()) shell.showInactive()
        }
        const targetEntry = tabs.get(command.tabId)
        activateTab(command.tabId)
        if (targetEntry?.wakeReady !== undefined) await targetEntry.wakeReady
        send({ type: 'activated', id: command.id, tabId: command.tabId })
        return
      }
      case 'acquire-input': {
        idleController.noteActivity()
        const activeTabId = getActiveTabId()
        const tabId = typeof command.tabId === 'string' ? command.tabId : undefined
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
        const defer = command.deferHuman === true ? () => {
          if (tabId === activeTabId || tabs.get(activeTabId)?.holder !== 'human') return false
          send({ type: 'input-deferred', requestId })
          return true
        } : undefined
        const result = await inputQueue.acquire({ requestId, tabId, budgetMs, defer })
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
        const current = inputQueue.current
        if (command.evidence === 'endpoint-destroyed' && current?.view.ticketId === command.ticketId) {
          const entry = tabs.get(current.tabId)
          if (current.tabId !== '' && (entry === undefined || entry.view === undefined || entry.view.webContents.isDestroyed())) inputQueue.confirmEndpointDestroyed(current.tabId)
        }
        const ok = inputQueue.resolveBlocked(String(command.ticketId), String(command.evidence))
        send({ type: 'input-block-resolved', id: command.id, ok })
        return
      }
      case 'devtools': {
        idleController.noteActivity()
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
        const activeTabId = getActiveTabId()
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
      case 'elicitation-show': {
        idleController.noteActivity()
        showElicitation(command)
        return
      }
      case 'elicitation-clear': {
        idleController.noteActivity()
        clearElicitation(command)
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
        const activeTabId = getActiveTabId()
        send({
          type: 'list',
          id: command.id,
          tabs: [...tabs.values()].filter(entry => !isInternalTab(entry)).map(entry => ({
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
        const tabBar = getTabBar()
        const rendered = tabBar === undefined || !tabBar.webContents || tabBar.webContents.isDestroyed()
          ? -1
          : await tabBar.webContents.executeJavaScript('document.querySelectorAll(".tab").length').catch(() => -1)
        send({
          type: 'bar',
          id: command.id,
          tabs: tabs.size,
          rendered: typeof rendered === 'number' ? rendered : -1,
          active: getActiveTabId(),
        })
        return
      }
      case 'dispose': {
        idleController.cancel()
        stopBackgroundTimers()
        flushHistory()
        closePromptBridge()
        inputQueue.revokeAll('disposed')
        send({ type: 'disposed', id: command.id })
        for (const id of [...tabs.keys()]) closeTab(id)
        const shell = getShell()
        if (shell !== undefined && !shell.isDestroyed()) shell.destroy()
        const connection = getConnection()
        if (connection !== undefined) connection.end()
        setTimeout(() => { app.quit() }, 100)
        return
      }
      default:
        send({ type: 'error', id: command.id, message: `unknown op ${String(command.op)}` })
    }
  }
}

module.exports = { clampFetchLimit, createHostCommandHandler }
