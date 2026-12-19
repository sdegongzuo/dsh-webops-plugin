/**
 * 系统内存压力评估：同时参考「内存使用率」与「可用物理内存绝对值」，
 * 避免大内存机器（如 64 GB）在尚余大量空闲内存时过于激进地回收页面。
 *
 * 本模块不依赖 Electron，便于单测注入 totalBytes / freeBytes。
 *
 * @module dsh-webops-plugin/browser-electron/memory-pressure
 */

const os = require('node:os')

const MB = 1024 * 1024

/** 各压力档位对应的回收策略（毫秒）。 */
const PRESSURE_POLICIES = {
  normal: {
    level: 'normal',
    tabSleepMs: 15 * 60 * 1000,
    standbyExitMs: 10 * 60 * 1000,
  },
  elevated: {
    level: 'elevated',
    tabSleepMs: 5 * 60 * 1000,
    standbyExitMs: 3 * 60 * 1000,
  },
  high: {
    level: 'high',
    tabSleepMs: 2 * 60 * 1000,
    standbyExitMs: 60 * 1000,
  },
  critical: {
    level: 'critical',
    tabSleepMs: 30 * 1000,
    standbyExitMs: 15 * 1000,
  },
}

/**
 * 评估当前系统内存压力与建议回收阈值。
 *
 * @param {object} [sample]
 * @param {number} [sample.totalBytes]
 * @param {number} [sample.freeBytes]
 */
function evaluateMemoryPressure(sample = {}) {
  const totalBytes = typeof sample.totalBytes === 'number' && Number.isFinite(sample.totalBytes) && sample.totalBytes > 0
    ? sample.totalBytes
    : os.totalmem()
  const freeBytes = typeof sample.freeBytes === 'number' && Number.isFinite(sample.freeBytes) && sample.freeBytes >= 0
    ? sample.freeBytes
    : os.freemem()
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const usedPercent = Math.round((usedBytes / totalBytes) * 1000) / 10
  const freeMB = Math.round((freeBytes / MB) * 10) / 10
  const totalMB = Math.round((totalBytes / MB) * 10) / 10

  let policy = PRESSURE_POLICIES.normal
  if (usedPercent >= 90 && freeMB < 2048) {
    policy = PRESSURE_POLICIES.critical
  } else if (usedPercent >= 85 && freeMB < 4096) {
    policy = PRESSURE_POLICIES.high
  } else if (usedPercent >= 75 && freeMB < 6144) {
    policy = PRESSURE_POLICIES.elevated
  }

  return {
    ...policy,
    usedPercent,
    freeMB,
    totalMB,
  }
}

module.exports = {
  PRESSURE_POLICIES,
  evaluateMemoryPressure,
}
