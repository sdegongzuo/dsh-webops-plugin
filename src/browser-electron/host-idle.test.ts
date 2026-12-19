import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const { IDLE_EXIT_MS, createHostIdleController } = nodeRequire('./host-idle.cjs') as {
  IDLE_EXIT_MS: number
  createHostIdleController: (options: {
    idleExitMs?: number
    resolveIdleExitMs?: () => { idleExitMs: number; reason?: string } | number
    hasActiveDownloads?: () => boolean
    onIdleExit: (reason: string) => void
    now?: () => number
    setTimer?: (fn: () => void, ms: number) => number
    clearTimer?: (handle: number) => void
  }) => {
    markWindowOpened: () => void
    markWindowClosed: () => void
    noteActivity: () => void
    syncDownloadState: () => void
    reevaluateDeadline: () => void
    cancel: () => void
    status: () => {
      standby: boolean
      hasWindow: boolean
      idleSince: number | undefined
      idleExitMs: number
      exitReason: string
      deferredByDownload: boolean
      exiting: boolean
    }
  }
}

function createClock() {
  let time = 1_000
  let nextId = 1
  const timers = new Map<number, { fn: () => void; at: number }>()
  return {
    now: () => time,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { fn, at: time + ms })
      return id
    },
    clearTimer: (id: number) => {
      timers.delete(id)
    },
    advance(ms: number) {
      time += ms
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= time) {
          timers.delete(id)
          entry.fn()
        }
      }
    },
    pendingCount: () => timers.size,
  }
}

describe('createHostIdleController', () => {
  it('默认空闲退出时长为 10 分钟', () => {
    expect(IDLE_EXIT_MS).toBe(10 * 60 * 1000)
  })

  it('关窗后进入待机，连续空闲满 10 分钟触发退出', () => {
    const clock = createClock()
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      hasActiveDownloads: () => false,
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowOpened()
    clock.advance(IDLE_EXIT_MS * 2)
    expect(onIdleExit).not.toHaveBeenCalled()

    controller.markWindowClosed()
    expect(controller.status().standby).toBe(true)
    expect(controller.status().idleSince).toBe(clock.now())

    clock.advance(IDLE_EXIT_MS - 1)
    expect(onIdleExit).not.toHaveBeenCalled()

    clock.advance(1)
    expect(onIdleExit).toHaveBeenCalledTimes(1)
    expect(onIdleExit).toHaveBeenCalledWith('idle-timeout')
    expect(controller.status().exiting).toBe(true)
  })

  it('10 分钟内重新开窗取消退出倒计时', () => {
    const clock = createClock()
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    clock.advance(5 * 60 * 1000)
    controller.markWindowOpened()
    expect(clock.pendingCount()).toBe(0)
    expect(controller.status().standby).toBe(false)

    clock.advance(IDLE_EXIT_MS * 2)
    expect(onIdleExit).not.toHaveBeenCalled()
  })

  it('真实操作重置空闲计时，但 status 查询不刷新计时', () => {
    const clock = createClock()
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    clock.advance(8 * 60 * 1000)
    const firstSince = controller.status().idleSince
    // 连续只读查询不得延长退出时间。
    controller.status()
    expect(controller.status().idleSince).toBe(firstSince)

    controller.noteActivity()
    expect(controller.status().idleSince).toBe(clock.now())

    clock.advance(8 * 60 * 1000)
    expect(onIdleExit).not.toHaveBeenCalled()

    clock.advance(2 * 60 * 1000)
    expect(onIdleExit).toHaveBeenCalledTimes(1)
  })

  it('存在进行中下载时暂缓退出，下载完成后重新计时 10 分钟', () => {
    const clock = createClock()
    let downloading = true
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      hasActiveDownloads: () => downloading,
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    expect(controller.status().deferredByDownload).toBe(true)
    clock.advance(IDLE_EXIT_MS * 3)
    expect(onIdleExit).not.toHaveBeenCalled()

    downloading = false
    controller.syncDownloadState()
    expect(controller.status().deferredByDownload).toBe(false)
    expect(controller.status().idleSince).toBe(clock.now())

    clock.advance(IDLE_EXIT_MS - 1)
    expect(onIdleExit).not.toHaveBeenCalled()
    clock.advance(1)
    expect(onIdleExit).toHaveBeenCalledTimes(1)
  })

  it('待机倒计时期间无下载状态变化不会重置已有计时', () => {
    const clock = createClock()
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      hasActiveDownloads: () => false,
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    const initialSince = controller.status().idleSince
    clock.advance(6 * 60 * 1000)
    controller.syncDownloadState()
    expect(controller.status().idleSince).toBe(initialSince)

    clock.advance(4 * 60 * 1000)
    expect(onIdleExit).toHaveBeenCalledTimes(1)
  })

  it('待机中开始下载会暂停退出，完成后重新计时', () => {
    const clock = createClock()
    let downloading = false
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      hasActiveDownloads: () => downloading,
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    clock.advance(9 * 60 * 1000)

    downloading = true
    controller.syncDownloadState()
    expect(controller.status().deferredByDownload).toBe(true)
    expect(clock.pendingCount()).toBe(0)

    clock.advance(5 * 60 * 1000)
    expect(onIdleExit).not.toHaveBeenCalled()

    downloading = false
    controller.syncDownloadState()
    clock.advance(9 * 60 * 1000)
    expect(onIdleExit).not.toHaveBeenCalled()
    clock.advance(1 * 60 * 1000)
    expect(onIdleExit).toHaveBeenCalledTimes(1)
  })

  it('cancel 停止倒计时', () => {
    const clock = createClock()
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    controller.cancel()
    clock.advance(IDLE_EXIT_MS * 2)
    expect(onIdleExit).not.toHaveBeenCalled()
  })

  it('reevaluateDeadline 仅收紧不延长已运行的待机倒计时', () => {
    const clock = createClock()
    let dynamicPolicy = { idleExitMs: 10 * 60 * 1000, reason: 'idle-timeout' }
    const onIdleExit = vi.fn()
    const controller = createHostIdleController({
      resolveIdleExitMs: () => dynamicPolicy,
      onIdleExit,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    controller.markWindowClosed()
    expect(controller.status().idleExitMs).toBe(10 * 60 * 1000)

    clock.advance(30 * 1000)
    // 待机内存偏高：收紧到 2 分钟（从 idleSince 起算）
    dynamicPolicy = { idleExitMs: 2 * 60 * 1000, reason: 'elevated-memory' }
    controller.reevaluateDeadline()
    expect(controller.status().idleExitMs).toBe(2 * 60 * 1000)
    expect(controller.status().exitReason).toBe('elevated-memory')

    // 即使之后内存回落，也不延长已收紧的倒计时
    dynamicPolicy = { idleExitMs: 10 * 60 * 1000, reason: 'idle-timeout' }
    controller.reevaluateDeadline()
    expect(controller.status().idleExitMs).toBe(2 * 60 * 1000)

    clock.advance(90 * 1000)
    expect(onIdleExit).toHaveBeenCalledTimes(1)
    expect(onIdleExit).toHaveBeenCalledWith('elevated-memory')
  })
})
