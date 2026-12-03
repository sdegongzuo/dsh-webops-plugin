const { readFileSync, statSync, writeFileSync } = require('node:fs')
const { isAbsolute, join } = require('node:path')

function historyPath(app) {
  return join(app.getPath('userData'), 'video-download-history.json')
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
  try {
    const data = statSync(record.filePath)
    if (data.isFile() && data.size > 0) {
      return { existingFile: record.filePath, message: '这个视频已下载过。可以打开现有文件，或明确重新下载。' }
    }
  } catch { /* 文件被移走或无法读取。 */ }
  return { message: '原先的文件已不在保存位置。' }
}

module.exports = { existingDownload, loadVideoDownloadHistory, rememberVideoDownload, sameSavedVideo }
