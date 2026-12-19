import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const { evaluateMemoryPressure } = nodeRequire('./memory-pressure.cjs') as {
  evaluateMemoryPressure: (sample?: { totalBytes?: number; freeBytes?: number }) => {
    level: string
    tabSleepMs: number
    standbyExitMs: number
    usedPercent: number
    freeMB: number
    totalMB: number
  }
}

const GB = 1024 * 1024 * 1024

describe('evaluateMemoryPressure', () => {
  it('低使用率返回 normal 档位（15 分钟休眠 / 10 分钟待机退出）', () => {
    const result = evaluateMemoryPressure({ totalBytes: 16 * GB, freeBytes: 8 * GB })
    expect(result.level).toBe('normal')
    expect(result.tabSleepMs).toBe(15 * 60 * 1000)
    expect(result.standbyExitMs).toBe(10 * 60 * 1000)
  })

  it('大内存机器即使占比 80% 但仍有 12.8 GB 可用，保持 normal', () => {
    const result = evaluateMemoryPressure({ totalBytes: 64 * GB, freeBytes: 12.8 * GB })
    expect(result.usedPercent).toBe(80)
    expect(result.level).toBe('normal')
  })

  it('16 GB 机器在 75%-85% 且可用低于 6 GB 时返回 elevated', () => {
    const result = evaluateMemoryPressure({ totalBytes: 16 * GB, freeBytes: 3.5 * GB })
    expect(result.level).toBe('elevated')
    expect(result.tabSleepMs).toBe(5 * 60 * 1000)
    expect(result.standbyExitMs).toBe(3 * 60 * 1000)
  })

  it('16 GB 机器在 85%-90% 且可用低于 4 GB 时返回 high', () => {
    const result = evaluateMemoryPressure({ totalBytes: 16 * GB, freeBytes: 2.1 * GB })
    expect(result.level).toBe('high')
    expect(result.tabSleepMs).toBe(2 * 60 * 1000)
    expect(result.standbyExitMs).toBe(60 * 1000)
  })

  it('使用率 >= 90% 且可用低于 2 GB 时返回 critical', () => {
    const result = evaluateMemoryPressure({ totalBytes: 16 * GB, freeBytes: 1.2 * GB })
    expect(result.level).toBe('critical')
    expect(result.tabSleepMs).toBe(30 * 1000)
    expect(result.standbyExitMs).toBe(15 * 1000)
  })
})
