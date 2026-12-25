const path = require('node:path')
const fs = require('node:fs')

const MAX_INLINE_BYTES = 32 * 1024 * 1024
const MAX_FINISHED_TASKS = 100
const FINISHED_PHASES = new Set(['complete', 'failed', 'cancelled', 'unknown', 'partial'])

function sanitizeName(suggested) {
  const base = path.basename(String(suggested ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')).trim()
  const cleaned = base.replace(/^\.+/, '')
  const limited = (cleaned.length > 0 ? cleaned : 'download').slice(0, 120)
  return limited
}

function uniqueName(suggested, taken) {
  const clean = sanitizeName(suggested)
  if (!taken.has(clean)) return clean
  const ext = path.extname(clean)
  const stem = ext.length > 0 ? clean.slice(0, -ext.length) : clean
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${stem} (${index})${ext}`
    if (!taken.has(candidate)) return candidate
  }
  return `${stem}-${Date.now()}${ext}`
}

function acceptUrl(value) {
  try {
    const url = new URL(value)
    if (url.username || url.password) return 'reject'
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'reject'
    const host = url.hostname.toLowerCase()
    if (host === 'youtu.be' || host.endsWith('youtube.com') || ((host === 'x.com' || host.endsWith('twitter.com')) && url.pathname.includes('/status/'))) {
      return 'video'
    }
    return 'ok'
  } catch {
    return 'reject'
  }
}

function looksLikeHtml(mime, body) {
  if (typeof mime === 'string' && mime.toLowerCase().includes('text/html')) return true
  const head = body.subarray(0, 64).toString('utf8').trim().toLowerCase()
  return head.startsWith('<!doctype html') || head.startsWith('<html')
}

function createBrowserDownloadManager({ directory, writeFile = fs.writeFileSync, mkdir = fs.mkdirSync, exists = fs.existsSync }) {
  let seq = 0
  const arms = new Map()
  const tasks = new Map()
  const names = new Set()

  function dir() {
    const value = typeof directory === 'function' ? directory() : directory
    return typeof value === 'string' && path.isAbsolute(value) ? value : undefined
  }

  function pruneFinished() {
    let finishedCount = 0
    for (const task of tasks.values()) {
      if (FINISHED_PHASES.has(task.phase)) finishedCount += 1
    }
    if (finishedCount <= MAX_FINISHED_TASKS) return
    let excess = finishedCount - MAX_FINISHED_TASKS
    for (const [id, task] of [...tasks.entries()]) {
      if (excess <= 0) break
      if (!FINISHED_PHASES.has(task.phase)) continue
      tasks.delete(id)
      excess -= 1
    }
    const stillUsed = new Set()
    for (const task of tasks.values()) stillUsed.add(task.name)
    for (const name of [...names]) {
      if (!stillUsed.has(name)) names.delete(name)
    }
  }

  function arm(sessionId, ownerId) {
    arms.set(sessionId, { ownerId, at: Date.now() })
    return { listening: true, sessionId }
  }

  function receive(event) {
    const armed = arms.get(event.sessionId)
    if (armed === undefined || event.manual === true) return { claimed: false }
    arms.delete(event.sessionId)
    const id = `file-${++seq}`
    const folder = dir()
    const task = {
      id,
      ownerId: armed.ownerId,
      sessionId: event.sessionId,
      name: uniqueName(event.filename, names),
      phase: 'downloading',
      received: 0,
      total: typeof event.total === 'number' ? event.total : undefined,
      cancel: event.cancel,
    }
    if (folder === undefined) {
      task.phase = 'failed'
      task.reason = 'directory'
      event.cancel?.()
      tasks.set(id, task)
      return { claimed: true, id, phase: task.phase }
    }
    try { mkdir(folder, { recursive: true }) } catch {
      task.phase = 'failed'
      task.reason = 'directory'
      event.cancel?.()
      tasks.set(id, task)
      return { claimed: true, id, phase: task.phase }
    }
    const file = path.join(folder, task.name)
    names.add(task.name)
    task.file = file
    try { event.setSavePath(file) } catch {
      task.phase = 'failed'
      task.reason = 'directory'
      tasks.set(id, task)
      return { claimed: true, id, phase: task.phase }
    }
    event.listen?.(
      (state, received) => {
        task.received = received
        if (state === 'interrupted') task.phase = 'interrupted'
      },
      (state, received) => {
        if (task.phase === 'cancelled' || task.phase === 'unknown') return
        task.received = received
        if (state === 'cancelled') { task.phase = 'cancelled'; return }
        if (state === 'interrupted') { task.phase = 'interrupted'; return }
        if ((event.mime ?? '').toLowerCase().includes('text/html')) { task.phase = 'failed'; task.reason = 'error_page'; pruneFinished(); return }
        if (received === 0) { task.phase = 'failed'; task.reason = 'empty'; pruneFinished(); return }
        if (task.total !== undefined && received !== task.total) { task.phase = 'partial'; pruneFinished(); return }
        task.phase = 'complete'
        pruneFinished()
      },
    )
    tasks.set(id, task)
    pruneFinished()
    return { claimed: true, id, phase: task.phase, name: task.name }
  }

  function rejectUnlessOwned(task, ownerId) {
    if (task === undefined) return { phase: 'rejected', reason: 'missing' }
    if (task.ownerId !== ownerId) return { phase: 'rejected', reason: 'owner' }
    return undefined
  }

  function status(taskId, ownerId) {
    const task = tasks.get(taskId)
    const rejected = rejectUnlessOwned(task, ownerId)
    if (rejected !== undefined) return rejected
    return publicTask(task, false)
  }

  function latest(sessionId, ownerId) {
    const armed = arms.get(sessionId)
    if (armed !== undefined && armed.ownerId === ownerId) return { phase: 'listening' }
    let found
    for (const task of tasks.values()) {
      if (task.sessionId === sessionId && task.ownerId === ownerId) found = task
    }
    if (found !== undefined) return publicTask(found, false)
    return { phase: 'rejected', reason: 'missing' }
  }

  function cancel(taskId, ownerId) {
    const task = tasks.get(taskId)
    const rejected = rejectUnlessOwned(task, ownerId)
    if (rejected !== undefined) return rejected
    if (task.phase === 'downloading' || task.phase === 'interrupted') {
      try { task.cancel?.() } catch {  }
      task.phase = 'cancelled'
    }
    return publicTask(task, false)
  }

  function markUnknown(sessionId) {
    arms.delete(sessionId)
    for (const task of tasks.values()) {
      if (task.sessionId === sessionId && (task.phase === 'downloading' || task.phase === 'interrupted')) {
        task.phase = 'unknown'
      }
    }
    pruneFinished()
  }

  function publicTask(task, reveal) {
    return {
      id: task.id,
      phase: task.phase,
      name: task.name,
      ...task.reason !== undefined ? { reason: task.reason } : {},
      ...task.received !== undefined ? { received: task.received } : {},
      ...task.total !== undefined ? { total: task.total } : {},
      ...(reveal || task.phase === 'complete' || task.phase === 'partial') && task.file !== undefined ? { path: task.file } : {},
    }
  }

  function reveal(taskId, ownerId) {
    const task = tasks.get(taskId)
    const rejected = rejectUnlessOwned(task, ownerId)
    if (rejected !== undefined) return rejected
    return publicTask(task, true)
  }

  async function saveInline({ sessionId, ownerId, url, fetch }) {
    const gate = acceptUrl(url)
    if (gate === 'video') return { phase: 'rejected', reason: 'video' }
    if (gate !== 'ok') return { phase: 'rejected', reason: 'url' }
    let response
    try { response = await fetch(url) } catch { return { phase: 'failed', reason: 'unverifiable' } }
    const mime = typeof response?.mime === 'string' ? response.mime : ''
    const body = Buffer.isBuffer(response?.body) ? response.body : Buffer.from(response?.body ?? '')
    if (response?.tooLarge === true) return { phase: 'human', reason: 'too_large' }
    if (looksLikeHtml(mime, body)) return { phase: 'failed', reason: 'error_page' }
    if (body.length === 0) return { phase: 'failed', reason: 'empty' }
    if (body.length > MAX_INLINE_BYTES) return { phase: 'human', reason: 'too_large' }
    const folder = dir()
    if (folder === undefined) return { phase: 'failed', reason: 'directory' }
    try { mkdir(folder, { recursive: true }) } catch { return { phase: 'failed', reason: 'directory' } }
    const name = uniqueName(response.name ?? 'download', names)
    const file = path.join(folder, name)
    if (exists(file)) return { phase: 'failed', reason: 'exists', name, path: file }
    try { writeFile(file, body) } catch { return { phase: 'failed', reason: 'directory' } }
    names.add(name)
    const id = `file-${++seq}`
    const expected = typeof response.expectedSize === 'number' ? response.expectedSize : undefined
    const phase = expected !== undefined && expected !== body.length ? 'partial' : 'complete'
    tasks.set(id, { id, ownerId, sessionId, name, phase, file, received: body.length, total: expected ?? body.length })
    pruneFinished()
    return { id, phase, name, size: body.length, path: file }
  }

  function panelRows() {
    return [...tasks.values()].map(task => ({
      id: task.id,
      executor: 'file',
      title: task.name,
      status: task.phase === 'complete' ? 'completed' : task.phase === 'partial' ? 'failed' : task.phase,
      message: task.phase === 'unknown' ? '连接中断，结果未知，不会自动重下。' : task.reason === 'error_page' ? '保存到的是错误页面，不是目标文件。' : '',
      canCancel: task.phase === 'downloading',
      canReveal: task.phase === 'complete',
      canOpen: false,
      progress: task.total > 0 ? Math.min(100, (task.received / task.total) * 100) : undefined,
      received: task.received,
      total: task.total,
    }))
  }

  function location(taskId) {
    return tasks.get(taskId)?.file
  }

  function cancelLocal(taskId) {
    const task = tasks.get(taskId)
    if (task === undefined) return
    if (task.phase === 'downloading' || task.phase === 'interrupted') {
      try { task.cancel?.() } catch {  }
      task.phase = 'cancelled'
    }
  }

  function hasActive(sessionId) {
    for (const task of tasks.values()) {
      if (task.sessionId === sessionId && (task.phase === 'downloading' || task.phase === 'interrupted')) return true
    }
    return false
  }

  return { arm, receive, status, latest, cancel, cancelLocal, markUnknown, reveal, saveInline, panelRows, location, acceptUrl, hasActive }
}

module.exports = { createBrowserDownloadManager }
