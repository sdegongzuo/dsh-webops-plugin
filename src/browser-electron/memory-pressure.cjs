const os = require('node:os')

const MB = 1024 * 1024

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
