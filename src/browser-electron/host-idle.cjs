const IDLE_EXIT_MS = 10 * 60 * 1000

function createHostIdleController(options = {}) {
  const defaultIdleExitMs = typeof options.idleExitMs === 'number' && Number.isFinite(options.idleExitMs) && options.idleExitMs > 0
    ? options.idleExitMs
    : IDLE_EXIT_MS
  const resolveIdleExitMs = typeof options.resolveIdleExitMs === 'function'
    ? options.resolveIdleExitMs
    : undefined
  const hasActiveDownloads = typeof options.hasActiveDownloads === 'function'
    ? options.hasActiveDownloads
    : () => false
  const onIdleExit = typeof options.onIdleExit === 'function'
    ? options.onIdleExit
    : () => {}
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout

  let hasWindow = false
  let exiting = false
  let timer
  let idleSince
  let activeIdleExitMs = defaultIdleExitMs
  let activeReason = 'idle-timeout'
  let deferredByDownload = false

  function computeEffective() {
    if (resolveIdleExitMs === undefined) {
      return { idleExitMs: defaultIdleExitMs, reason: 'idle-timeout' }
    }
    try {
      const resolved = resolveIdleExitMs()
      if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0) {
        return { idleExitMs: Math.min(defaultIdleExitMs, resolved), reason: 'idle-timeout' }
      }
      if (resolved && typeof resolved.idleExitMs === 'number' && Number.isFinite(resolved.idleExitMs) && resolved.idleExitMs > 0) {
        return {
          idleExitMs: Math.min(defaultIdleExitMs, resolved.idleExitMs),
          reason: typeof resolved.reason === 'string' && resolved.reason !== '' ? resolved.reason : 'idle-timeout',
        }
      }
    } catch {
    }
    return { idleExitMs: defaultIdleExitMs, reason: 'idle-timeout' }
  }

  function stopTimer() {
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    idleSince = undefined
    activeIdleExitMs = defaultIdleExitMs
    activeReason = 'idle-timeout'
  }

  function scheduleFrom(originMs, durationMs, reason) {
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    idleSince = originMs
    activeIdleExitMs = durationMs
    activeReason = reason
    const delayMs = Math.max(0, originMs + durationMs - now())
    timer = setTimer(() => {
      timer = undefined
      if (hasWindow || exiting) return
      if (hasActiveDownloads()) {
        idleSince = undefined
        deferredByDownload = true
        return
      }
      exiting = true
      idleSince = undefined
      onIdleExit(activeReason)
    }, delayMs)
  }

  function startTimer() {
    stopTimer()
    if (hasWindow || exiting) return
    deferredByDownload = false
    const effective = computeEffective()
    scheduleFrom(now(), effective.idleExitMs, effective.reason)
  }

  function reevaluateDeadline() {
    if (hasWindow || exiting || deferredByDownload || timer === undefined || idleSince === undefined) return
    const effective = computeEffective()
    if (effective.idleExitMs < activeIdleExitMs) {
      scheduleFrom(idleSince, effective.idleExitMs, effective.reason)
    }
  }

  function markWindowOpened() {
    if (exiting) return
    hasWindow = true
    deferredByDownload = false
    stopTimer()
  }

  function markWindowClosed() {
    if (exiting) return
    hasWindow = false
    stopTimer()
    if (hasActiveDownloads()) {
      deferredByDownload = true
      return
    }
    startTimer()
  }

  function noteActivity() {
    if (hasWindow || exiting) return
    if (hasActiveDownloads()) {
      stopTimer()
      deferredByDownload = true
      return
    }
    startTimer()
  }

  function syncDownloadState() {
    if (hasWindow || exiting) return
    if (hasActiveDownloads()) {
      stopTimer()
      deferredByDownload = true
      return
    }
    if (deferredByDownload || timer === undefined) {
      deferredByDownload = false
      startTimer()
    }
  }

  function cancel() {
    stopTimer()
    deferredByDownload = false
  }

  function status() {
    return {
      standby: !hasWindow && !exiting,
      hasWindow,
      idleSince,
      idleExitMs: activeIdleExitMs,
      exitReason: activeReason,
      deferredByDownload,
      exiting,
    }
  }

  return {
    markWindowOpened,
    markWindowClosed,
    noteActivity,
    syncDownloadState,
    reevaluateDeadline,
    cancel,
    status,
  }
}

module.exports = {
  IDLE_EXIT_MS,
  createHostIdleController,
}
