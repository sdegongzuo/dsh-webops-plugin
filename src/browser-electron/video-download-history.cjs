const { randomUUID } = require('node:crypto')
const { readdirSync, readFileSync, statSync, writeFileSync } = require('node:fs')
const { extname, isAbsolute, join } = require('node:path')

const MAX_TASKS = 50
const VALID_STAGES = new Set(['queued', 'preparing', 'downloading', 'merging', 'saving', 'completed', 'failed', 'cancelled'])
const VALID_HINTS = new Set(['staged', 'resumable', 'retry'])
const MEDIA_EXTENSIONS = new Set(['.mp4', '.m4a', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.ts', '.opus', '.ogg', '.mp3', '.aac'])

function historyPath(app) {
  return join(app.getPath('userData'), 'video-download-history.json')
}

function tasksPath(app) {
  return join(app.getPath('userData'), 'video-download-tasks.json')
}

function createTaskId() {
  return `task-${randomUUID()}`
}

function nonEmptyFile(filePath) {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) return false
  try {
    const data = statSync(filePath)
    return data.isFile() && data.size > 0
  } catch {
    return false
  }
}

function loadVideoDownloadHistory(app) {
  try {
    const records = JSON.parse(readFileSync(historyPath(app), 'utf8'))
    if (!Array.isArray(records)) return []
    return records.filter(record => typeof record?.url === 'string' && record.url.startsWith('https://')
      && typeof record.filePath === 'string' && isAbsolute(record.filePath)).slice(0, 30)
  } catch {
    return []
  }
}

function rememberVideoDownload(app, record) {
  if (typeof record?.url !== 'string' || !record.url.startsWith('https://')
    || typeof record.filePath !== 'string' || !isAbsolute(record.filePath)) return loadVideoDownloadHistory(app)
  const next = [{ url: record.url, filePath: record.filePath, title: record.title, mediaId: record.mediaId },
    ...loadVideoDownloadHistory(app).filter(item => !sameSavedVideo(item, record))].slice(0, 30)
  writeFileSync(historyPath(app), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

function xVideo(value) {
  try {
    const url = new URL(value)
    if (!/^(?:www\.|mobile\.)?(?:x\.com|twitter\.com)$/i.test(url.hostname)) return undefined
    const match = /^\/(?:i\/web\/status|[\w]{1,32}\/status)\/(\d{1,20})(?:\/video\/([1-9]\d?))?\/?$/u.exec(url.pathname)
    return match ? { id: match[1], index: match[2] } : undefined
  } catch {
    return undefined
  }
}

function sameSavedVideo(record, media) {
  if (!record || !media || typeof record.url !== 'string' || typeof media.url !== 'string') return false
  const saved = xVideo(record.url)
  const source = xVideo(media.url)
  if (record.mediaId && media.mediaId) {
    return record.mediaId === media.mediaId && (record.url === media.url || Boolean(saved && source && saved.id === source.id))
  }
  if (record.url === media.url) return true
  if (!saved || !source || saved.id !== source.id) return false
  if (saved.index === source.index) return true
  // 旧记录缺少媒体 ID，只有本次已验证单视频时才能合并帖子与附件地址。
  return media.verifiedSingleMedia === true && !source.index
}

function existingDownload(record) {
  if (!record) return undefined
  if (nonEmptyFile(record.filePath)) {
    return { existingFile: record.filePath, message: '这个视频已下载过。可以打开现有文件，或明确重新下载。' }
  }
  return { message: '原先的文件已不在保存位置。' }
}

function inspectDirForResume(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) return { hasPartial: false, completedFile: undefined }
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return { hasPartial: false, completedFile: undefined }
  }
  let hasPartial = false
  const completeCandidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    const full = join(directory, name)
    let size = 0
    try {
      size = statSync(full).size
    } catch {
      continue
    }
    if (name.endsWith('.part') || name.includes('.part-Frag') || name.endsWith('.ytdl')) {
      if (size > 0) hasPartial = true
      continue
    }
    if (size > 0 && MEDIA_EXTENSIONS.has(extname(name).toLowerCase())) {
      completeCandidates.push(full)
    }
  }
  const completedFile = !hasPartial && completeCandidates.length === 1 ? completeCandidates[0] : undefined
  return { hasPartial, completedFile }
}

function inspectWorkspaceResume(workspaceDir, tracks) {
  if (typeof workspaceDir !== 'string' || !isAbsolute(workspaceDir)) {
    return { resumable: false, completedTracks: {} }
  }
  if (Array.isArray(tracks) && tracks.length === 2) {
    let anyProgress = false
    const completedTracks = {}
    for (const track of tracks) {
      if (track?.kind !== 'video' && track?.kind !== 'audio') continue
      const dir = join(workspaceDir, track.kind)
      const result = inspectDirForResume(dir)
      if (result.hasPartial || result.completedFile) anyProgress = true
      if (result.completedFile) completedTracks[track.kind] = result.completedFile
    }
    return { resumable: anyProgress, completedTracks }
  }
  const single = inspectDirForResume(workspaceDir)
  return {
    resumable: Boolean(single.hasPartial || single.completedFile),
    completedTracks: single.completedFile ? { single: single.completedFile } : {},
  }
}

function inspectTaskRecovery(task) {
  if (!task) return { hint: 'retry', resumable: false, hasStagedFile: false }
  if (nonEmptyFile(task.stagedFilePath)) {
    return { hint: 'staged', resumable: false, hasStagedFile: true }
  }
  const workspace = inspectWorkspaceResume(task.workspaceDir, task.tracks)
  if (workspace.resumable) {
    return { hint: 'resumable', resumable: true, hasStagedFile: false, completedTracks: workspace.completedTracks }
  }
  return { hint: 'retry', resumable: false, hasStagedFile: false }
}

function sanitizeTrack(track) {
  if (!track || (track.kind !== 'video' && track.kind !== 'audio')) return undefined
  if (typeof track.id !== 'string' || !/^[a-z0-9_.-]{1,100}$/i.test(track.id)) return undefined
  const total = typeof track.total === 'number' && Number.isFinite(track.total) && track.total >= 0 ? track.total : undefined
  return { id: track.id, kind: track.kind, ...(total === undefined ? {} : { total }) }
}

function sanitizeTask(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  if (typeof raw.id !== 'string' || !raw.id.trim()) return undefined
  if (typeof raw.url !== 'string' || !raw.url.startsWith('https://')) return undefined
  const stage = VALID_STAGES.has(raw.stage) ? raw.stage : 'failed'
  const tracks = Array.isArray(raw.tracks)
    ? raw.tracks.map(sanitizeTrack).filter(Boolean)
    : undefined
  const optString = value => typeof value === 'string' && value ? value : undefined
  const optPath = value => typeof value === 'string' && isAbsolute(value) ? value : undefined
  const optNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  return {
    id: raw.id,
    mediaId: optString(raw.mediaId),
    url: raw.url,
    ...(Number.isSafeInteger(raw.mediaIndex) && raw.mediaIndex >= 1 ? { mediaIndex: raw.mediaIndex } : {}),
    ...(raw.verifiedSingleMedia === true ? { verifiedSingleMedia: true } : {}),
    title: optString(raw.title) || raw.url,
    ...(raw.site === 'YouTube' || raw.site === 'X' ? { site: raw.site } : {}),
    ...(optString(raw.qualityId) ? { qualityId: raw.qualityId } : {}),
    ...(optString(raw.qualityLabel) ? { qualityLabel: raw.qualityLabel } : {}),
    ...(optString(raw.format) ? { format: raw.format } : {}),
    ...(tracks && tracks.length === 2 ? { tracks } : {}),
    ...(optString(raw.ext) ? { ext: raw.ext } : {}),
    ...(typeof raw.audio === 'boolean' ? { audio: raw.audio } : {}),
    ...(optNumber(raw.width) ? { width: raw.width } : {}),
    ...(optNumber(raw.height) ? { height: raw.height } : {}),
    ...(optNumber(raw.fps) ? { fps: raw.fps } : {}),
    ...(optNumber(raw.duration) ? { duration: raw.duration } : {}),
    ...(optPath(raw.downloadsDir) ? { downloadsDir: raw.downloadsDir } : {}),
    stage,
    ...(optPath(raw.workspaceDir) ? { workspaceDir: raw.workspaceDir } : {}),
    ...(optPath(raw.stagedFilePath) ? { stagedFilePath: raw.stagedFilePath } : {}),
    ...(optPath(raw.filePath) ? { filePath: raw.filePath } : {}),
    ...(optPath(raw.partialSavePath) ? { partialSavePath: raw.partialSavePath } : {}),
    ...(optNumber(raw.size) !== undefined ? { size: raw.size } : {}),
    ...(typeof raw.resumable === 'boolean' ? { resumable: raw.resumable } : {}),
    ...(VALID_HINTS.has(raw.resumeHint) ? { resumeHint: raw.resumeHint } : {}),
    ...(optString(raw.message) ? { message: raw.message } : {}),
    createdAt: optNumber(raw.createdAt) ?? Date.now(),
    updatedAt: optNumber(raw.updatedAt) ?? Date.now(),
  }
}

function reconcileTaskOnLoad(task) {
  if (task.stage === 'completed') {
    const clean = { ...task }
    delete clean.resumable
    delete clean.resumeHint
    return clean
  }
  const recovery = inspectTaskRecovery(task)
  if (recovery.hasStagedFile) {
    const message = task.stage === 'saving'
      ? '上次保存未完成，完整视频仍在暂存区，可直接重试或换目录保存。'
      : task.message || '无法写入下载文件夹，已在 D 盘保留完整视频，可直接重试或换目录保存。'
    return {
      ...task,
      stage: 'failed',
      resumeHint: 'staged',
      resumable: false,
      message,
    }
  }
  if (task.stage === 'queued') {
    return {
      ...task,
      stage: 'failed',
      resumeHint: 'retry',
      resumable: false,
      message: '上次退出前仍在等待队列中，需重试下载。',
    }
  }
  if (task.stage === 'preparing' || task.stage === 'downloading' || task.stage === 'merging') {
    return {
      ...task,
      stage: 'failed',
      resumeHint: recovery.resumable ? 'resumable' : 'retry',
      resumable: recovery.resumable,
      message: recovery.resumable
        ? '上次传输已中断，暂存区有已下载数据，可续传。'
        : '上次传输已中断，暂无可续传数据，需重试下载。',
    }
  }
  // 历史 failed / cancelled：按磁盘真实状态刷新可续传/需重试标记，避免暂存文件消失后误导用户。
  const next = {
    ...task,
    stagedFilePath: undefined,
    resumeHint: recovery.resumable ? 'resumable' : 'retry',
    resumable: recovery.resumable,
  }
  if (task.stagedFilePath && !recovery.hasStagedFile) {
    next.message = '暂存区的完整视频已不在原位置，需重试下载。'
  }
  return next
}

function loadVideoDownloadTasks(app) {
  let loaded = []
  let hasTaskFile = false
  try {
    const raw = JSON.parse(readFileSync(tasksPath(app), 'utf8'))
    if (Array.isArray(raw)) {
      hasTaskFile = true
      loaded = raw.map(sanitizeTask).filter(Boolean).slice(0, MAX_TASKS).map(reconcileTaskOnLoad)
    }
  } catch {
    loaded = []
  }

  // 兼容旧版仅存 video-download-history.json 的记录，不丢失既有已完成历史。
  const legacy = loadVideoDownloadHistory(app)
  if (!hasTaskFile || legacy.length > 0) {
    for (const [index, record] of legacy.entries()) {
      const exists = loaded.some(task => task.stage === 'completed'
        && (task.filePath === record.filePath || sameSavedVideo(task, record)))
      if (exists) continue
      loaded.push({
        id: `legacy-${index + 1}-${record.mediaId || 'video'}`,
        mediaId: record.mediaId,
        url: record.url,
        title: record.title || record.filePath,
        stage: 'completed',
        filePath: record.filePath,
        createdAt: 0,
        updatedAt: 0,
      })
    }
  }
  return loaded.slice(0, MAX_TASKS)
}

function saveVideoDownloadTasks(app, tasks) {
  const sanitized = (Array.isArray(tasks) ? tasks : [])
    .map(sanitizeTask)
    .filter(Boolean)
    .slice(0, MAX_TASKS)
  writeFileSync(tasksPath(app), JSON.stringify(sanitized, null, 2) + '\n', 'utf8')
  return sanitized
}

module.exports = {
  createTaskId,
  existingDownload,
  inspectTaskRecovery,
  inspectWorkspaceResume,
  loadVideoDownloadHistory,
  loadVideoDownloadTasks,
  nonEmptyFile,
  reconcileTaskOnLoad,
  rememberVideoDownload,
  sameSavedVideo,
  saveVideoDownloadTasks,
}
