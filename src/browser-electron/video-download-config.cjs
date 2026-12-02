const { readFileSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')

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

// 便携启动器位于包根，真正执行浏览器宿主的桌面程序位于 app/。
function getVideoDownloadConfig(app, { env = process.env, execPath = process.execPath } = {}) {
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

  const value = key => (env[key] ?? portable[key])?.trim() || undefined
  const required = key => {
    const result = value(key)
    if (!result) throw Error(`请在 ${configPath ?? '项目根目录的 .env.local'} 配置 ${key}（参见 .env.local.example）`)
    return result
  }

  return {
    ytDlpBin: required('DSH_YTDLP_BIN'),
    ffmpegBin: required('DSH_FFMPEG_BIN'),
    ffprobeBin: required('DSH_FFPROBE_BIN'),
    tempDir: required('DSH_VIDEO_DOWNLOAD_TEMP_DIR'),
    jsRuntime: value('DSH_YTDLP_JS_RUNTIME'),
    downloadsDir: app.getPath('downloads'),
  }
}

module.exports = { getVideoDownloadConfig, parseLocalEnv }
