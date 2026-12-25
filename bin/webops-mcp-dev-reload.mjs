#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync, watch } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ENTRY = resolve(HERE, './webops-mcp.mjs')
const DEFAULT_WATCH_DIR = resolve(HERE, '../peripheral/lib')
const INIT_REPLAY_ID = '__webops_dev_reload_init__'
const TOOLS_CHECK_ID = '__webops_dev_reload_tools__'
const DEFAULT_DEBOUNCE_MS = 400
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000
const DEFAULT_OLD_EXIT_TIMEOUT_MS = 3000

/** 对目录下所有 JS 产物生成指纹；目录暂缺（如构建清理瞬间）返回 undefined。 */
export function computeDirFingerprint(dir) {
  try {
    if (!existsSync(dir)) return undefined
    const entries = readdirSync(dir)
      .filter(name => name.endsWith('.js') || name.endsWith('.mjs'))
      .sort()
    if (entries.length === 0) return undefined
    const parts = []
    for (const name of entries) {
      const st = statSync(join(dir, name))
      parts.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs)}`)
    }
    return parts.join('|')
  } catch {
    return undefined
  }
}

function tryParseJson(line) {
  try {
    const parsed = JSON.parse(line)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function writeOut(stream, line) {
  stream.write(line + '\n')
}

function isClientRequest(frame) {
  return frame !== undefined
    && typeof frame.method === 'string'
    && (typeof frame.id === 'string' || typeof frame.id === 'number')
}

function isResponseFrame(frame) {
  return frame !== undefined
    && (typeof frame.id === 'string' || typeof frame.id === 'number')
    && frame.method === undefined
    && ('result' in frame || 'error' in frame)
}

function injectListChangedCapability(line) {
  const frame = tryParseJson(line)
  if (!isResponseFrame(frame) || frame.result === null || typeof frame.result !== 'object') return line
  const result = frame.result
  const capabilities = result.capabilities !== null && typeof result.capabilities === 'object'
    ? result.capabilities
    : {}
  const tools = capabilities.tools !== null && typeof capabilities.tools === 'object'
    ? capabilities.tools
    : {}
  return JSON.stringify({
    ...frame,
    result: {
      ...result,
      capabilities: {
        ...capabilities,
        tools: { ...tools, listChanged: true },
      },
    },
  })
}

export function createDevReloadController(options = {}) {
  const entryPath = options.entryPath ?? DEFAULT_ENTRY
  const watchDir = options.watchDir ?? (options.entryPath ? dirname(entryPath) : DEFAULT_WATCH_DIR)
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const log = options.log ?? (msg => { try { process.stderr.write(`[webops-mcp-dev] ${msg}\n`) } catch { } })
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const oldExitTimeoutMs = options.oldExitTimeoutMs ?? DEFAULT_OLD_EXIT_TIMEOUT_MS
  const env = options.env ?? process.env
  const spawnWorker = options.spawnWorker ?? (() => spawn(process.execPath, [entryPath], {
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
    env: { ...env, WEBOPS_MCP_DEV_RELOAD: '0', WEBOPS_MCP_DEV_RELOAD_IPC: '1' },
  }))

  let active = undefined
  let activeRl = undefined
  let activeIpcReady = false
  let candidateChild = undefined
  let candidateRl = undefined
  let candidateIpcReady = false
  let activeFingerprint = undefined
  let cachedInitFrame = undefined
  let cachedInitializedLine = undefined
  let lastToolsSignature = undefined
  let shuttingDown = false
  let reloadPending = false
  let reloadDeferred = false
  let deferredLogged = false
  let checkingHeld = false
  let swapping = false
  let waitingLogged = false
  let debounceTimer = undefined
  let ipcCheckSeq = 0
  let pendingIpcCheck = undefined
  let watcher = undefined
  let parentWatcher = undefined
  let inputRl = undefined
  const inFlightClientIds = new Set()
  const toolsListRequestIds = new Set()
  const toolsCallRequestIds = new Set()
  const bufferedHostLines = []

  const sendToChild = (child, line) => {
    try {
      if (child?.stdin?.writable) child.stdin.write(line + '\n')
    } catch { }
  }

  const closeChildGracefully = (child, rl) => {
    if (!child) return
    try { rl?.close() } catch { }
    try { child.stdin?.end() } catch { }
    const timer = setTimeout(() => {
      try { if (child.exitCode === null && !child.killed) child.kill('SIGTERM') } catch { }
    }, oldExitTimeoutMs)
    timer.unref?.()
    child.once('exit', () => clearTimeout(timer))
  }

  const clearPendingIpcCheck = (fallbackResult) => {
    if (!pendingIpcCheck) return
    const pending = pendingIpcCheck
    pendingIpcCheck = undefined
    clearTimeout(pending.timer)
    pending.resolve(fallbackResult)
  }

  const checkActiveHeldTabs = (child) => {
    if (!activeIpcReady || !child || !child.connected || typeof child.send !== 'function') {
      return Promise.resolve(0)
    }
    const id = ++ipcCheckSeq
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (pendingIpcCheck?.id === id) {
          pendingIpcCheck = undefined
          resolve(0)
        }
      }, 800)
      timer.unref?.()
      pendingIpcCheck = { id, resolve, timer }
      try {
        child.send({ type: 'webops-dev-reload-check', id })
      } catch {
        clearPendingIpcCheck(0)
      }
    })
  }

  const attachActiveHandlers = (child, rl) => {
    child.on('message', msg => {
      if (child !== active || !msg || typeof msg !== 'object') return
      if (msg.type === 'webops-dev-reload-ipc-ready') {
        activeIpcReady = true
        return
      }
      if (msg.type === 'webops-dev-reload-status') {
        const heldCount = typeof msg.heldCount === 'number' && Number.isFinite(msg.heldCount) ? Math.max(0, Math.floor(msg.heldCount)) : 0
        if (pendingIpcCheck && msg.id === pendingIpcCheck.id) {
          clearPendingIpcCheck(heldCount)
          return
        }
        if (heldCount === 0 && reloadDeferred && !swapping && inFlightClientIds.size === 0) {
          reloadDeferred = false
          deferredLogged = false
          reloadPending = true
          maybeSwap()
        }
      }
    })
    rl.on('line', line => {
      if (child !== active) return
      const frame = tryParseJson(line)
      let wasToolsCall = false
      if (isResponseFrame(frame)) {
        if (toolsListRequestIds.has(frame.id)) {
          toolsListRequestIds.delete(frame.id)
          if (Array.isArray(frame.result?.tools)) {
            lastToolsSignature = JSON.stringify(frame.result.tools)
          }
        }
        wasToolsCall = toolsCallRequestIds.delete(frame.id)
        inFlightClientIds.delete(frame.id)
        if (cachedInitFrame && frame.id === cachedInitFrame.id) {
          writeOut(output, injectListChangedCapability(line))
          if (inFlightClientIds.size === 0) maybeSwap()
          return
        }
      }
      writeOut(output, line)
      if (isResponseFrame(frame) && inFlightClientIds.size === 0) {
        if (reloadPending) {
          maybeSwap()
        } else if (reloadDeferred && wasToolsCall) {
          reloadPending = true
          maybeSwap()
        }
      }
    })
    child.once('exit', (code, signal) => {
      if (child !== active || shuttingDown) return
      log(`active worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`)
      clearPendingIpcCheck(0)
      active = undefined
      activeRl = undefined
      activeIpcReady = false
      reloadDeferred = false
      deferredLogged = false
      // active 意外退出时必须给宿主在途请求逐个回错误帧，否则宿主永久等待回包。
      for (const id of inFlightClientIds) {
        writeOut(output, JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: 'webops-mcp worker exited unexpectedly' },
        }))
      }
      inFlightClientIds.clear()
      toolsListRequestIds.clear()
      toolsCallRequestIds.clear()
      // 仅在非正常退出或产物确实更新时尝试拉起，避免入口误配导致 code=0 死循环。
      if (!swapping && existsSync(entryPath) && (code !== 0 || computeDirFingerprint(watchDir) !== activeFingerprint)) {
        scheduleReload(0)
      }
    })
  }

  const flushBufferedLines = () => {
    if (!active || swapping || reloadPending) return
    while (bufferedHostLines.length > 0) {
      const line = bufferedHostLines.shift()
      forwardHostLine(line)
    }
  }

  const forwardHostLine = line => {
    const frame = tryParseJson(line)
    if (frame?.method === 'initialize') {
      cachedInitFrame = frame
    } else if (frame?.method === 'notifications/initialized') {
      cachedInitializedLine = line
    }
    if (!active) {
      bufferedHostLines.push(line)
      return
    }
    if (isClientRequest(frame)) {
      inFlightClientIds.add(frame.id)
      if (frame.method === 'tools/list') toolsListRequestIds.add(frame.id)
      if (frame.method === 'tools/call') toolsCallRequestIds.add(frame.id)
    }
    sendToChild(active, line)
  }

  const clearCandidate = (child) => {
    if (candidateChild === child) {
      candidateChild = undefined
      candidateRl = undefined
    }
  }

  const spawnAndProbeCandidate = async () => {
    const child = spawnWorker()
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    candidateChild = child
    candidateRl = rl
    candidateIpcReady = false
    child.on('message', msg => {
      if (candidateChild === child && msg && typeof msg === 'object' && msg.type === 'webops-dev-reload-ipc-ready') {
        candidateIpcReady = true
      }
    })
    let initError = undefined
    let initDone = false
    let candidateToolsSig = undefined
    let resolveProbe
    let rejectProbe
    const probed = new Promise((resolve, reject) => {
      resolveProbe = resolve
      rejectProbe = reject
    })

    const onEarlyExit = (code, signal) => {
      if (!initDone) rejectProbe(new Error(`candidate exited early (code=${String(code)}, signal=${String(signal)})`))
    }
    const timer = cachedInitFrame ? setTimeout(() => {
      if (!initDone) rejectProbe(new Error(`candidate handshake timed out after ${handshakeTimeoutMs}ms`))
    }, handshakeTimeoutMs) : undefined
    timer?.unref?.()

    const onProbeLine = line => {
      const frame = tryParseJson(line)
      if (!isResponseFrame(frame)) return
      if (frame.id === INIT_REPLAY_ID) {
        if (frame.error !== undefined) {
          initError = new Error(`candidate initialize failed: ${JSON.stringify(frame.error)}`)
          rejectProbe(initError)
          return
        }
        sendToChild(child, JSON.stringify({ jsonrpc: '2.0', id: TOOLS_CHECK_ID, method: 'tools/list', params: {} }))
      } else if (frame.id === TOOLS_CHECK_ID) {
        if (Array.isArray(frame.result?.tools)) {
          candidateToolsSig = JSON.stringify(frame.result.tools)
        }
        initDone = true
        if (timer) clearTimeout(timer)
        resolveProbe(candidateToolsSig)
      }
    }

    child.once('exit', onEarlyExit)
    rl.on('line', onProbeLine)

    if (!cachedInitFrame) {
      // 尚未收到宿主 initialize 时直接切换，避免无意义的空握手。
      initDone = true
      if (timer) clearTimeout(timer)
      rl.off('line', onProbeLine)
      child.off('exit', onEarlyExit)
      clearCandidate(child)
      return { child, rl, candidateToolsSig: undefined }
    }

    sendToChild(child, JSON.stringify({ ...cachedInitFrame, id: INIT_REPLAY_ID }))
    try {
      const sig = await probed
      rl.off('line', onProbeLine)
      child.off('exit', onEarlyExit)
      clearCandidate(child)
      return { child, rl, candidateToolsSig: sig }
    } catch (error) {
      if (timer) clearTimeout(timer)
      rl.off('line', onProbeLine)
      child.off('exit', onEarlyExit)
      clearCandidate(child)
      closeChildGracefully(child, rl)
      throw error
    }
  }

  const maybeSwap = () => {
    if (shuttingDown || swapping || checkingHeld || !reloadPending) return
    if (inFlightClientIds.size > 0) {
      if (!waitingLogged) {
        waitingLogged = true
        log(`reload queued; waiting for ${inFlightClientIds.size} in-flight call(s) to finish`)
      }
      return
    }
    const nextFingerprint = computeDirFingerprint(watchDir)
    if (!existsSync(entryPath) || nextFingerprint === undefined) {
      log('entry missing during rebuild; waiting for build to finish')
      return
    }
    if (active && nextFingerprint === activeFingerprint) {
      reloadPending = false
      reloadDeferred = false
      deferredLogged = false
      waitingLogged = false
      flushBufferedLines()
      return
    }
    // 持有标签期间热切换会释放会话并导致 BROWSER_TAB_NOT_HELD；先询问 active worker 是否有在持标签。
    if (active && activeIpcReady) {
      checkingHeld = true
      const targetChild = active
      void checkActiveHeldTabs(targetChild).then(heldCount => {
        checkingHeld = false
        if (shuttingDown || targetChild !== active) return
        if (heldCount > 0) {
          reloadPending = false
          reloadDeferred = true
          waitingLogged = false
          if (!deferredLogged) {
            deferredLogged = true
            log(`reload deferred; waiting for ${heldCount} held tab(s) to be released`)
          }
          flushBufferedLines()
          return
        }
        reloadDeferred = false
        deferredLogged = false
        if (inFlightClientIds.size > 0) {
          reloadPending = true
          return
        }
        performSwap(nextFingerprint)
      })
      return
    }
    performSwap(nextFingerprint)
  }

  const performSwap = (nextFingerprint) => {
    if (shuttingDown || swapping) return
    swapping = true
    reloadPending = false
    reloadDeferred = false
    deferredLogged = false
    waitingLogged = false
    void (async () => {
      try {
        const { child, rl, candidateToolsSig } = await spawnAndProbeCandidate()
        if (shuttingDown) {
          closeChildGracefully(child, rl)
          return
        }
        if (cachedInitializedLine) sendToChild(child, cachedInitializedLine)
        const oldChild = active
        const oldRl = activeRl
        const previousToolsSig = lastToolsSignature
        active = child
        activeRl = rl
        activeIpcReady = candidateIpcReady
        candidateIpcReady = false
        activeFingerprint = nextFingerprint
        if (candidateToolsSig !== undefined) lastToolsSignature = candidateToolsSig
        attachActiveHandlers(child, rl)
        closeChildGracefully(oldChild, oldRl)
        const toolsChanged = previousToolsSig !== undefined
          && candidateToolsSig !== undefined
          && previousToolsSig !== candidateToolsSig
        if (toolsChanged) {
          writeOut(output, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }))
        }
        log(`reloaded MCP worker (tools_changed=${String(toolsChanged)})`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`reload failed; keeping previous worker: ${message}`)
      } finally {
        swapping = false
        if (reloadPending) {
          maybeSwap()
        } else {
          flushBufferedLines()
        }
      }
    })()
  }

  const runReloadCheck = () => {
    const fp = computeDirFingerprint(watchDir)
    if (!existsSync(entryPath) || fp === undefined) return
    if (active && fp === activeFingerprint) return
    reloadPending = true
    maybeSwap()
  }

  const scheduleReload = (delay = debounceMs) => {
    if (shuttingDown) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = undefined
    if (delay <= 0) {
      runReloadCheck()
      return
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      runReloadCheck()
    }, delay)
    debounceTimer.unref?.()
  }

  const closeDirWatcher = () => {
    try { watcher?.close() } catch { }
    watcher = undefined
  }

  const attachDirWatcher = () => {
    if (shuttingDown || watcher || !existsSync(watchDir)) return
    try {
      watcher = watch(watchDir, { persistent: false }, (_eventType, filename) => {
        if (filename && !String(filename).endsWith('.js') && !String(filename).endsWith('.mjs')) return
        scheduleReload()
      })
      watcher.on('error', error => {
        log(`watch error: ${error instanceof Error ? error.message : String(error)}`)
        closeDirWatcher()
      })
    } catch (error) {
      log(`watch unavailable on ${watchDir}: ${error instanceof Error ? error.message : String(error)}`)
      closeDirWatcher()
    }
  }

  const start = () => {
    activeFingerprint = computeDirFingerprint(watchDir)
    active = spawnWorker()
    activeRl = createInterface({ input: active.stdout, crlfDelay: Infinity })
    attachActiveHandlers(active, activeRl)

    inputRl = createInterface({ input, crlfDelay: Infinity })
    inputRl.on('line', line => {
      if (shuttingDown) return
      const frame = tryParseJson(line)
      if (swapping || reloadPending) {
        // 正在 drain 的旧请求仍需接收取消通知，避免宿主取消后死等超时。
        if (!swapping && active && frame?.method === 'notifications/cancelled' && inFlightClientIds.has(frame.params?.requestId)) {
          sendToChild(active, line)
          return
        }
        bufferedHostLines.push(line)
        return
      }
      // Windows 构建清理会重建目录使 fs.watch 偶发失灵；空闲收到调用前做一次轻量指纹复核兜底。
      if (!reloadDeferred && inFlightClientIds.size === 0 && (frame?.method === 'tools/call' || frame?.method === 'tools/list')) {
        const fp = computeDirFingerprint(watchDir)
        if (active && existsSync(entryPath) && fp !== undefined && fp !== activeFingerprint) {
          bufferedHostLines.push(line)
          reloadPending = true
          maybeSwap()
          return
        }
      }
      forwardHostLine(line)
    })
    inputRl.on('close', () => { void shutdown() })

    attachDirWatcher()
    const parentDir = dirname(watchDir)
    const watchBase = basename(watchDir).toLowerCase()
    if (parentDir && parentDir !== watchDir && existsSync(parentDir)) {
      try {
        parentWatcher = watch(parentDir, { persistent: false }, (eventType, filename) => {
          if (filename && String(filename).toLowerCase() !== watchBase) return
          if (!existsSync(watchDir)) {
            closeDirWatcher()
            return
          }
          // 目录被删除重建后旧目录 watcher 句柄会失效，rename 或句柄缺失时重新挂载。
          if (!watcher || eventType === 'rename') {
            closeDirWatcher()
            attachDirWatcher()
          }
          scheduleReload()
        })
        parentWatcher.on('error', error => {
          log(`parent watch error: ${error instanceof Error ? error.message : String(error)}`)
        })
      } catch (error) {
        log(`parent watch unavailable on ${parentDir}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    log(`watching ${watchDir} (debounce=${debounceMs}ms)`)
  }

  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    clearPendingIpcCheck(0)
    if (debounceTimer) clearTimeout(debounceTimer)
    closeDirWatcher()
    try { parentWatcher?.close() } catch { }
    parentWatcher = undefined
    try { inputRl?.close() } catch { }
    const child = active
    const rl = activeRl
    active = undefined
    activeRl = undefined
    const pendingCandidate = candidateChild
    const pendingCandidateRl = candidateRl
    candidateChild = undefined
    candidateRl = undefined
    closeChildGracefully(pendingCandidate, pendingCandidateRl)
    if (child) {
      const exited = new Promise(resolve => {
        if (child.exitCode !== null) resolve()
        else child.once('exit', () => resolve())
      })
      closeChildGracefully(child, rl)
      await Promise.race([exited, new Promise(resolve => { const t = setTimeout(resolve, oldExitTimeoutMs); t.unref?.() })])
    }
  }

  return {
    start,
    shutdown,
    triggerReload: () => scheduleReload(0),
    getState: () => ({
      active: active !== undefined,
      inFlight: inFlightClientIds.size,
      buffered: bufferedHostLines.length,
      reloadPending,
      reloadDeferred,
      swapping,
      toolsChangedSignature: lastToolsSignature,
    }),
  }
}

export async function runDevReloadMcp() {
  const controller = createDevReloadController()
  controller.start()
  const onSignal = () => {
    void controller.shutdown().then(() => process.exit(0))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
}
