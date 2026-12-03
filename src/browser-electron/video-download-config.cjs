const { randomUUID } = require('node:crypto')
const { readFileSync, renameSync, writeFileSync } = require('node:fs')
const { basename, dirname, isAbsolute, join, normalize } = require('node:path')

const toolKeys = {
  ytDlpBin: 'DSH_YTDLP_BIN',
  ffmpegBin: 'DSH_FFMPEG_BIN',
  ffprobeBin: 'DSH_FFPROBE_BIN',
  tempDir: 'DSH_VIDEO_DOWNLOAD_TEMP_DIR',
  jsRuntime: 'DSH_YTDLP_JS_RUNTIME',
}

function videoDownloadPreferences(app) {
  return join(app.getPath('userData'), 'video-download-preferences.json')
}

function getVideoDownloadDirectory(app) {
  try {
    const directory = JSON.parse(readFileSync(videoDownloadPreferences(app), 'utf8')).directory
    if (typeof directory === 'string' && isAbsolute(directory)) return directory
  } catch { /* 首次使用、旧配置或损坏的配置均回到系统下载目录。 */ }
  return app.getPath('downloads')
}

function rememberVideoDownloadDirectory(app, directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw Error('请选择一个有效的保存目录。')
  writeFileSync(videoDownloadPreferences(app), JSON.stringify({ directory: normalize(directory) }) + '\n', 'utf8')
}

// 引号用于包裹值，Windows 路径中的反斜杠按原样保留。
function parseLocalEnv(text) {
  const entries = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const at = line.indexOf('=')
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    let value = line.slice(at + 1).trim()
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    if (quoted && value.length >= 2) value = value.slice(1, -1)
    entries.push([key, value])
  }
  return entries
}

function toolSettingsPath(app) {
  return join(app.getPath('userData'), 'video-download-tools.json')
}

function readToolSettings(app) {
  try {
    const saved = JSON.parse(readFileSync(toolSettingsPath(app), 'utf8'))
    return Object.fromEntries(Object.keys(toolKeys)
      .filter(field => typeof saved?.[field] === 'string')
      .map(field => [field, saved[field]]))
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return {}
    throw error
  }
}

// 便携启动器位于包根，真正执行浏览器宿主的桌面程序位于 app/。
function readToolSetup(app, { env = process.env, execPath = process.execPath } = {}) {
  const appDir = dirname(execPath)
  const configPath = env.DSH_BROWSER_ELECTRON_HOST && basename(appDir).toLowerCase() === 'app'
    ? join(dirname(appDir), '.env.local')
    : undefined
  let portable = {}
  if (configPath) {
    try {
      portable = Object.fromEntries(parseLocalEnv(readFileSync(configPath, 'utf8')))
    } catch (error) {
      if (error.code !== 'ENOENT') throw Error(`无法读取视频下载配置 ${configPath}：${error.message}`)
    }
  }

  const saved = readToolSettings(app)
  const locked = []
  const values = {}
  for (const [field, key] of Object.entries(toolKeys)) {
    if (env[key] !== undefined) locked.push(field)
    values[field] = (env[key] ?? saved[field] ?? portable[key])?.trim() ?? ''
  }
  return { values, locked, configPath }
}

function buildToolConfig(app, values) {
  return { ...values, jsRuntime: values.jsRuntime || undefined, downloadsDir: getVideoDownloadDirectory(app) }
}

function getVideoDownloadConfig(app, options) {
  const { values, configPath } = readToolSetup(app, options)
  for (const [field, key] of Object.entries(toolKeys)) {
    if (field !== 'jsRuntime' && !values[field]) {
      throw Error(`请打开下载配置，或在 ${configPath ?? '项目根目录的 .env.local'} 填写 ${key}。`)
    }
  }
  return buildToolConfig(app, values)
}

async function configureVideoDownloadTools(app, changes, validate, options) {
  const { values, locked } = readToolSetup(app, options)
  const updates = {}
  for (const field of Object.keys(toolKeys)) {
    if (!locked.includes(field) && typeof changes?.[field] === 'string') {
      const value = changes[field].trim()
      if (value !== values[field]) updates[field] = value
    }
  }
  const config = buildToolConfig(app, { ...values, ...updates })
  await validate(config)
  if (!Object.keys(updates).length) return config
  const target = toolSettingsPath(app)
  const pending = `${target}.${randomUUID()}.tmp`
  writeFileSync(pending, JSON.stringify({ ...readToolSettings(app), ...updates }, null, 2) + '\n', { flag: 'wx' })
  renameSync(pending, target)
  return config
}

module.exports = { configureVideoDownloadTools, getVideoDownloadConfig, parseLocalEnv, readToolSetup, rememberVideoDownloadDirectory }
