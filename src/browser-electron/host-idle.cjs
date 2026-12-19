/**
 * 窗口宿主的空闲退出控制器。
 *
 * 规则：
 * - 窗口打开时正常活跃，不启动退出倒计时。
 * - 窗口最小化不视为关闭，不触发资源回收或退出倒计时。
 * - 用户关闭窗口后立即进入轻量待机，默认连续空闲 10 分钟后彻底退出宿主进程。
 * - 内部心跳、状态查询、后台轮询不得调用 `noteActivity()`，因此不会刷新空闲计时。
 * - 只有真实的用户操作、Agent 网页操作会调用 `noteActivity()` 重置空闲计时。
 * - 存在进行中或排队的下载任务时暂缓退出；任务结束后重新开始完整 10 分钟计时。
 *
 * 本模块不依赖 Electron，便于在 Node 下用假时钟直接单测。
 *
 * @module dsh-webops-plugin/browser-electron/host-idle
 */

/** 默认空闲退出时长：10 分钟。 */
const IDLE_EXIT_MS = 10 * 60 * 1000

/**
 * 创建空闲退出控制器。
 *
 * @param {object} options
 * @param {number} [options.idleExitMs] - 默认空闲多久后退出（毫秒），默认 10 分钟。
 * @param {() => ({ idleExitMs: number, reason?: string } | number)} [options.resolveIdleExitMs] - 动态计算当前允许的待机退出时长（内存压力/待机内存偏高/长跑重建）。
 * @param {() => boolean} [options.hasActiveDownloads] - 是否存在进行中/排队中的下载任务。
 * @param {(reason: string) => void} options.onIdleExit - 空闲到期回调。
 * @param {() => number} [options.now] - 时间源（单测注入）。
 * @param {(fn: () => void, ms: number) => any} [options.setTimer] - 定时器工厂（单测注入）。
 * @param {(handle: any) => void} [options.clearTimer] - 定时器清理（单测注入）。
 */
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
      // 策略评估失败时回退默认时长，不阻塞退出逻辑。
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

  /**
   * 仅收紧、不延长当前已运行的倒计时（用于关窗后 renderer 退出落定或压力升高后重评）。
   */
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

  /**
   * 记录一次真实的用户操作或 Agent 网页操作。
   * 内部心跳、状态查询、后台轮询不得调用此方法。
   */
  function noteActivity() {
    if (hasWindow || exiting) return
    if (hasActiveDownloads()) {
      stopTimer()
      deferredByDownload = true
      return
    }
    startTimer()
  }

  /**
   * 下载状态变化时同步倒计时。
   *
   * - 有进行中下载：暂停/暂缓退出。
   * - 无进行中下载且此前因下载暂缓（或尚未启动计时）：重新开始完整空闲倒计时。
   * - 无进行中下载且已在倒计时中：不重置已运行的计时，避免无关刷新饿死退出。
   */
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

  /** 只读状态快照；不会刷新空闲计时。 */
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
