/**
 * 网页窗口的浏览历史与最近关闭标签页管理。
 *
 * 持久化到 `app.getPath('userData')/browser-history.json`，跟随便携版浏览器
 * profile 目录隔离与保留，不读写 Chromium 自身的 SQLite History 文件。
 *
 * @module dsh-webops-plugin/browser-electron/browser-history
 */

const { randomUUID } = require('node:crypto')
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')

const HISTORY_FILENAME = 'browser-history.json'
const MAX_ENTRIES = 2000
const MAX_CLOSED_TABS = 20
const DEDUPE_WINDOW_MS = 5 * 60 * 1000
const DEFAULT_SAVE_DEBOUNCE_MS = 300

function isRecordableUrl(url) {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  if (trimmed === '') return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function normalizeActor(actor) {
  return actor === 'human' ? 'human' : 'agent'
}

function normalizeTitle(title, url) {
  const trimmed = typeof title === 'string' ? title.trim() : ''
  return trimmed === '' ? url : trimmed
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  if (!isRecordableUrl(raw.url)) return undefined
  const url = raw.url.trim()
  const visitedAt = typeof raw.visitedAt === 'number' && Number.isFinite(raw.visitedAt) && raw.visitedAt > 0
    ? raw.visitedAt
    : Date.now()
  const visitCount = typeof raw.visitCount === 'number' && Number.isInteger(raw.visitCount) && raw.visitCount > 0
    ? raw.visitCount
    : 1
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id : `hist-${randomUUID()}`
  return {
    id,
    url,
    title: normalizeTitle(raw.title, url),
    visitedAt,
    visitCount,
    actor: normalizeActor(raw.actor),
  }
}

function historyFilePath(app, customDir) {
  const dir = customDir ?? app.getPath('userData')
  return join(dir, HISTORY_FILENAME)
}

function loadEntries(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!Array.isArray(parsed)) return []
    const valid = []
    for (const item of parsed) {
      const entry = sanitizeEntry(item)
      if (entry) valid.push(entry)
    }
    valid.sort((a, b) => b.visitedAt - a.visitedAt)
    return valid.slice(0, MAX_ENTRIES)
  } catch {
    return []
  }
}

function writeEntriesAtomic(filePath, entries) {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload = JSON.stringify(entries, null, 2) + '\n'
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tempPath, payload, 'utf8')
    renameSync(tempPath, filePath)
  } catch {
    writeFileSync(filePath, payload, 'utf8')
  }
}

function stripUrlScheme(url) {
  return url.replace(/^https?:\/\/(?:www\.)?/i, '')
}

function scoreSuggestion(item, tokens, rawQuery, now) {
  const urlLower = item.url.toLowerCase()
  const bareUrlLower = stripUrlScheme(urlLower)
  const titleLower = item.title.toLowerCase()
  let hostname = ''
  try {
    hostname = new URL(item.url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    hostname = ''
  }

  for (const token of tokens) {
    if (!urlLower.includes(token) && !titleLower.includes(token)) return -1
  }

  let score = 0
  if (rawQuery !== '') {
    if (hostname.startsWith(rawQuery)) score += 120
    else if (bareUrlLower.startsWith(rawQuery) || urlLower.startsWith(rawQuery)) score += 100
    else if (titleLower.startsWith(rawQuery)) score += 80
    else if (hostname.includes(rawQuery)) score += 60
    else if (titleLower.includes(rawQuery)) score += 45
    else score += 30
  }

  const ageHours = Math.max(0, (now - item.visitedAt) / (60 * 60 * 1000))
  const recencyBonus = Math.max(0, 24 - Math.min(24, Math.log2(ageHours + 1) * 4))
  const freqBonus = Math.min(15, Math.log2(item.visitCount + 1) * 4)
  return score + recencyBonus + freqBonus
}

/**
 * 创建浏览历史管理器。
 *
 * @param {object} options
 * @param {object} [options.app] - Electron app 对象（提供 getPath('userData')）。
 * @param {string} [options.storageDir] - 显式指定存储目录（测试用）。
 * @param {number} [options.maxEntries] - 最大保留条数，默认 2000。
 * @param {number} [options.maxClosedTabs] - 最近关闭标签最大条数，默认 20。
 * @param {number} [options.saveDebounceMs] - 防抖落盘延迟，默认 300ms。
 * @param {() => number} [options.now] - 时间源（测试用）。
 * @param {() => void} [options.onChange] - 历史或最近关闭栈变化时的回调。
 */
function createBrowserHistory(options = {}) {
  const filePath = historyFilePath(options.app, options.storageDir)
  const maxEntries = options.maxEntries ?? MAX_ENTRIES
  const maxClosedTabs = options.maxClosedTabs ?? MAX_CLOSED_TABS
  const saveDebounceMs = options.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS
  const nowFn = options.now ?? (() => Date.now())
  const onChange = options.onChange

  let entries = loadEntries(filePath).slice(0, maxEntries)
  let closedTabs = []
  let dirty = false
  let saveTimer

  function notify() {
    if (typeof onChange === 'function') onChange()
  }

  function flush() {
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer)
      saveTimer = undefined
    }
    if (!dirty) return
    dirty = false
    try {
      writeEntriesAtomic(filePath, entries)
    } catch {
      // 磁盘写入失败时不崩宿主进程。
    }
  }

  function scheduleSave() {
    dirty = true
    if (saveDebounceMs <= 0) {
      flush()
      return
    }
    if (saveTimer !== undefined) return
    saveTimer = setTimeout(() => {
      saveTimer = undefined
      flush()
    }, saveDebounceMs)
  }

  /**
   * 记录一次导航访问。
   * 仅记录 http(s) 地址；若最近一条相同 URL 在去重窗口内，合并为同一条。
   */
  function recordVisit({ url, title, actor }) {
    if (!isRecordableUrl(url)) return undefined
    const cleanUrl = url.trim()
    const cleanActor = normalizeActor(actor)
    const timestamp = nowFn()
    const cleanTitle = typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined

    const latest = entries[0]
    if (latest && latest.url === cleanUrl && Math.abs(timestamp - latest.visitedAt) <= DEDUPE_WINDOW_MS) {
      latest.visitedAt = timestamp
      latest.visitCount += 1
      latest.actor = cleanActor
      if (cleanTitle && cleanTitle !== cleanUrl) latest.title = cleanTitle
      scheduleSave()
      notify()
      return latest
    }

    const entry = {
      id: `hist-${randomUUID()}`,
      url: cleanUrl,
      title: cleanTitle ?? cleanUrl,
      visitedAt: timestamp,
      visitCount: 1,
      actor: cleanActor,
    }
    entries.unshift(entry)
    if (entries.length > maxEntries) entries.length = maxEntries
    scheduleSave()
    notify()
    return entry
  }

  /**
   * 页面标题延迟到达时，回填最近一条匹配该 URL 的记录。
   */
  function updateTitle(url, title) {
    if (!isRecordableUrl(url)) return false
    const cleanUrl = url.trim()
    const cleanTitle = typeof title === 'string' ? title.trim() : ''
    if (cleanTitle === '') return false
    const target = entries.find(item => item.url === cleanUrl)
    if (!target || target.title === cleanTitle) return false
    target.title = cleanTitle
    scheduleSave()
    notify()
    return true
  }

  /**
   * 按关键词与来源查询历史列表（倒序）。
   */
  function query({ search = '', actor = 'all', limit = 300 } = {}) {
    const needle = String(search ?? '').trim().toLowerCase()
    const tokens = needle === '' ? [] : needle.split(/\s+/).filter(Boolean)
    const filterActor = actor === 'human' || actor === 'agent' ? actor : 'all'
    const result = []
    for (const item of entries) {
      if (filterActor !== 'all' && item.actor !== filterActor) continue
      if (tokens.length > 0) {
        const haystack = `${item.title}\n${item.url}`.toLowerCase()
        if (!tokens.every(token => haystack.includes(token))) continue
      }
      result.push(item)
      if (result.length >= limit) break
    }
    return result
  }

  /**
   * 地址栏联想建议：按 URL 去重（汇总访问次数），结合匹配位置、时效与频次排序。
   */
  function suggest(rawInput = '', limit = 8) {
    const rawQuery = String(rawInput ?? '').trim().toLowerCase()
    const tokens = rawQuery === '' ? [] : rawQuery.split(/\s+/).filter(Boolean)
    const now = nowFn()

    const byUrl = new Map()
    for (const item of entries) {
      const existing = byUrl.get(item.url)
      if (!existing) {
        byUrl.set(item.url, { ...item })
      } else {
        existing.visitCount += item.visitCount
        if (existing.title === existing.url && item.title !== item.url) existing.title = item.title
      }
    }

    const scored = []
    for (const item of byUrl.values()) {
      const score = scoreSuggestion(item, tokens, rawQuery, now)
      if (score < 0) continue
      scored.push({ item, score })
    }
    scored.sort((a, b) => b.score - a.score || b.item.visitedAt - a.item.visitedAt)
    return scored.slice(0, limit).map(entry => ({
      url: entry.item.url,
      title: entry.item.title,
      actor: entry.item.actor,
      visitedAt: entry.item.visitedAt,
    }))
  }

  function remove(id) {
    if (typeof id !== 'string' || id === '') return false
    const index = entries.findIndex(item => item.id === id)
    if (index < 0) return false
    entries.splice(index, 1)
    dirty = true
    flush()
    notify()
    return true
  }

  function clear() {
    if (entries.length === 0) return false
    entries = []
    dirty = true
    flush()
    notify()
    return true
  }

  function pushClosedTab({ url, title, actor }) {
    if (!isRecordableUrl(url)) return undefined
    const cleanUrl = url.trim()
    const record = {
      id: `closed-${randomUUID()}`,
      url: cleanUrl,
      title: normalizeTitle(title, cleanUrl),
      actor: normalizeActor(actor),
      closedAt: nowFn(),
    }
    closedTabs.unshift(record)
    if (closedTabs.length > maxClosedTabs) closedTabs.length = maxClosedTabs
    notify()
    return record
  }

  function popClosedTab(id) {
    if (closedTabs.length === 0) return undefined
    if (typeof id === 'string' && id !== '') {
      const index = closedTabs.findIndex(item => item.id === id)
      if (index < 0) return undefined
      const [removed] = closedTabs.splice(index, 1)
      notify()
      return removed
    }
    const removed = closedTabs.shift()
    notify()
    return removed
  }

  function listClosedTabs(limit = 5) {
    return closedTabs.slice(0, limit)
  }

  function stats() {
    return { total: entries.length, closedCount: closedTabs.length }
  }

  return {
    filePath,
    recordVisit,
    updateTitle,
    query,
    suggest,
    remove,
    clear,
    pushClosedTab,
    popClosedTab,
    listClosedTabs,
    stats,
    flush,
  }
}

module.exports = {
  HISTORY_FILENAME,
  MAX_ENTRIES,
  MAX_CLOSED_TABS,
  isRecordableUrl,
  createBrowserHistory,
}
