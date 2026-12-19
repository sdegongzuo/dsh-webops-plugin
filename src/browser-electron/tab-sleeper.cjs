/**
 * 后台闲置标签休眠选择器（纯逻辑，不依赖 Electron）。
 *
 * 休眠语义：销毁后台标签的渲染实例（`webContents`），保留标签元数据（id/url/title），
 * 再次访问时重新创建视图并加载页面。
 *
 * 严格豁免：前台标签、人工接管标签、内置历史页、已休眠标签、正在输入/下载/弹框中的标签。
 *
 * @module dsh-webops-plugin/browser-electron/tab-sleeper
 */

/**
 * 判定单个标签是否满足休眠条件。
 *
 * @param {object} entry - 标签记录。
 * @param {object} context
 * @param {string | undefined} context.activeTabId
 * @param {number} context.now
 * @param {number} context.sleepAfterMs
 * @param {(tabId: string) => boolean} [context.isBusy] - 是否正在输入/下载/弹框等。
 */
function canSleepTab(entry, context) {
  if (!entry || entry.sleeping === true) return false
  if (entry.isHistoryTab === true) return false
  if (entry.id === context.activeTabId) return false
  if (entry.holder === 'human') return false
  if (typeof context.isBusy === 'function' && context.isBusy(entry.id)) return false
  const lastActiveAt = typeof entry.lastActiveAt === 'number' ? entry.lastActiveAt : 0
  if (lastActiveAt <= 0) return false
  return (context.now - lastActiveAt) >= context.sleepAfterMs
}

/**
 * 从标签集合中选出本轮应休眠的标签 id（按最久未使用排序）。
 *
 * @param {Iterable<object>} entries
 * @param {object} context
 * @param {string | undefined} context.activeTabId
 * @param {number} context.now
 * @param {number} context.sleepAfterMs
 * @param {(tabId: string) => boolean} [context.isBusy]
 * @returns {string[]}
 */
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
