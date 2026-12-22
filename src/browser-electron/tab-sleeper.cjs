function canSleepTab(entry, context) {
  if (!entry || entry.sleeping === true) return false
  if (entry.isHistoryTab === true || entry.isGatewayTab === true) return false
  if (entry.id === context.activeTabId) return false
  if (entry.holder === 'human') return false
  if (typeof context.isBusy === 'function' && context.isBusy(entry.id)) return false
  const lastActiveAt = typeof entry.lastActiveAt === 'number' ? entry.lastActiveAt : 0
  if (lastActiveAt <= 0) return false
  const isUnowned = typeof context.isOwned === 'function' && !context.isOwned(entry.id)
  const thresholdMs = isUnowned && typeof context.unownedSleepAfterMs === 'number'
    ? Math.min(context.sleepAfterMs, context.unownedSleepAfterMs)
    : context.sleepAfterMs
  return (context.now - lastActiveAt) >= thresholdMs
}

function selectTabsToSleep(entries, context) {
  const candidates = []
  for (const entry of entries) {
    if (canSleepTab(entry, context)) candidates.push(entry)
  }
  candidates.sort((a, b) => (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0))
  return candidates.map(entry => entry.id)
}

module.exports = {
  canSleepTab,
  selectTabsToSleep,
}
