const { spawn } = require('node:child_process')
const { createReadStream } = require('node:fs')
const { lstat, mkdir, mkdtemp, open, stat } = require('node:fs/promises')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { pipeline } = require('node:stream/promises')

const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'])
const xHosts = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])
const isWindows = process.platform === 'win32'

function resolveTarget(rawUrl, mediaIndex) {
  const url = typeof rawUrl === 'string' ? URL.parse(rawUrl) : null
  if (url?.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new Error('请打开 YouTube 视频或 X 帖子后再下载。')
  }
  if (youtubeHosts.has(url.hostname)) {
    const id = url.hostname === 'youtu.be'
      ? url.pathname.slice(1)
      : url.pathname === '/watch'
        ? url.searchParams.get('v')
        : /^\/shorts\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
    if (id && /^[\w-]{11}$/.test(id)) return { url: `https://www.youtube.com/watch?v=${id}`, item: 1 }
  }
  if (xHosts.has(url.hostname)) {
    const status = /^\/(?:(?:i\/web|[\w]+)\/status|statuses)\/(\d+)(\/(?:video|photo)\/[1-9]\d*)?\/?$/.exec(url.pathname)
    if (status) {
      if (mediaIndex !== undefined && (!Number.isSafeInteger(mediaIndex) || mediaIndex < 1)) {
        throw new Error('无法确定要下载的是帖子中的哪一条视频。')
      }
      const suffix = mediaIndex === undefined ? status[2] ?? '' : ''
      return { url: `https://x.com/i/web/status/${status[1]}${suffix}`, item: mediaIndex ?? 1 }
    }
  }
  throw new Error('请打开 YouTube 视频或 X 帖子后再下载。')
}

async function requireBinary(file, name) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error(`请配置 ${name} 的绝对路径。`)
  if (!(await stat(file).catch(() => null))?.isFile()) throw new Error(`${name} 路径找不到可执行文件。`)
}

async function validateConfig(config) {
  const { ytDlpBin, ffmpegBin, ffprobeBin, tempDir, downloadsDir } = config
  await Promise.all([
    requireBinary(ytDlpBin, 'yt-dlp'),
    requireBinary(ffmpegBin, 'FFmpeg'),
    requireBinary(ffprobeBin, 'FFprobe'),
  ])
  const ffmpegDir = path.dirname(path.resolve(ffmpegBin))
  const ffprobeDir = path.dirname(path.resolve(ffprobeBin))
  const comparable = value => isWindows ? value.toLowerCase() : value
  const suffix = isWindows ? '.exe' : ''
  if (comparable(ffmpegDir) !== comparable(ffprobeDir)
    || comparable(path.basename(ffmpegBin)) !== `ffmpeg${suffix}`
    || comparable(path.basename(ffprobeBin)) !== `ffprobe${suffix}`) {
    throw new Error('请配置同一目录下的 FFmpeg 和 FFprobe 可执行文件。')
  }
  if (typeof tempDir !== 'string' || !path.isAbsolute(tempDir) || (isWindows && !/^d:[\\/]/i.test(tempDir))) {
    throw new Error('请配置 D 盘上的视频下载临时目录。')
  }
  if (typeof downloadsDir !== 'string' || !path.isAbsolute(downloadsDir)) {
    throw new Error('无法确定下载文件夹，请配置绝对路径。')
  }
  return ffmpegDir
}

function toolArgs(config, ffmpegDir) {
  const args = [
    '--ignore-config', '--no-plugin-dirs', '--no-cookies', '--no-cookies-from-browser', '--no-cache-dir',
    '--ffmpeg-location', ffmpegDir, '--encoding', 'utf-8', '--color', 'never', '--socket-timeout', '30',
  ]
  if (config.jsRuntime) args.push('--no-js-runtimes', '--js-runtimes', config.jsRuntime)
  return args
}

function downloadArgs(config, target, ffmpegDir, workspace) {
  return [
    ...toolArgs(config, ffmpegDir),
    '--no-playlist', '--playlist-items', String(target.item), '--concat-playlist', 'never',
    '--match-filters', '!is_live & !is_upcoming', '--abort-on-unavailable-fragments',
    '--windows-filenames', '--no-overwrites', '--keep-video', '--keep-fragments',
    '--paths', workspace, '--output', '%(title).120B [%(id).36B].%(ext)s',
    '--format', 'bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4][vcodec^=avc1]/bv*+ba/b',
    '--merge-output-format', 'mp4/mkv',
    '--newline', '--progress', '--progress-template', 'download:DSH_PROGRESS:%(progress._percent_str)s',
    '--progress-template', 'postprocess:DSH_POSTPROCESS:%(progress.status)s',
    '--print', 'after_move:DSH_FILE:%(filepath)j', '--no-simulate', '--', target.url,
  ]
}

function startChild(file, args, workspace, job) {
  const child = spawn(file, args, {
    cwd: workspace,
    env: { ...process.env, TEMP: workspace, TMP: workspace, TMPDIR: workspace },
    detached: !isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  job.child = child
  return child
}

function verifySingleMedia(config, target, ffmpegDir, workspace, job) {
  return new Promise((resolve, reject) => {
    const child = startChild(config.ytDlpBin, [
      ...toolArgs(config, ffmpegDir), '--yes-playlist', '--playlist-end', '2',
      '--flat-playlist', '--skip-download', '--dump-single-json', '--', target.url,
    ], workspace, job)
    let output = ''
    let diagnostic = ''
    let limitExceeded = false
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (limitExceeded) return
      if (output.length + chunk.length <= 2_000_000) output += chunk
      else {
        limitExceeded = true
        stopChild(child)
      }
    })
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-6000) })
    child.once('error', () => reject(new Error('无法启动 yt-dlp，请检查配置的可执行文件。')))
    child.once('close', code => {
      if (code !== 0 && !limitExceeded) return reject(new Error(downloadFailure(diagnostic)))
      let details
      try { details = JSON.parse(output) } catch { /* 交给下方的明确视频链接提示。 */ }
      const single = details?.entries === undefined
        ? details?.id && !['playlist', 'multi_video'].includes(details._type)
        : Array.isArray(details.entries) && details.entries.length === 1 && details.entries[0]
      if (!limitExceeded && single) resolve()
      else reject(new Error('无法确认帖子只含一条视频。请打开要下载的视频详情，再点击下载。'))
    })
  }).finally(() => { job.child = undefined })
}

function runDownload(config, args, workspace, job, onProgress) {
  return new Promise((resolve, reject) => {
    const child = startChild(config.ytDlpBin, args, workspace, job)
    const files = new Set()
    let diagnostic = ''
    const onLine = line => {
      const progress = /^DSH_PROGRESS:\s*([\d.]+)\s*%/.exec(line)
      if (progress) onProgress('downloading', Math.min(100, Number(progress[1])))
      else if (line.startsWith('DSH_PROGRESS:')) onProgress('downloading')
      else if (line.startsWith('DSH_POSTPROCESS:')) onProgress('merging')
      else if (line.startsWith('DSH_FILE:')) {
        try { files.add(JSON.parse(line.slice('DSH_FILE:'.length))) } catch { /* 缺少有效输出时统一报错。 */ }
      } else diagnostic = `${diagnostic}\n${line}`.slice(-6000)
    }
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input, crlfDelay: Infinity }).on('line', onLine)
    }
    child.once('error', () => reject(new Error('无法启动 yt-dlp，请检查配置的可执行文件。')))
    child.once('close', code => {
      if (code !== 0 || files.size !== 1) reject(new Error(downloadFailure(diagnostic)))
      else resolve(files.values().next().value)
    })
  }).finally(() => { job.child = undefined })
}

function downloadFailure(diagnostic) {
  if (/sign in|login.required|log ?in to|authentication|confirm you.re not a bot|not authorized/i.test(diagnostic)) {
    return '站点要求登录或验证，当前视频无法匿名下载。'
  }
  if (/javascript runtime|challenge solv|unsupported javascript/i.test(diagnostic)) {
    return 'YouTube 解析失败，请检查 yt-dlp 版本和配置的 JavaScript 运行时。'
  }
  if (/\bffmpeg\b.*not found|\bffprobe\b.*not found/i.test(diagnostic)) {
    return '找不到 FFmpeg 或 FFprobe，请检查它们的配置路径。'
  }
  if (/timed? ?out|network|HTTP Error|connection|certificate/i.test(diagnostic)) {
    return '下载请求失败，请检查网络或稍后重试。'
  }
  if (/permission denied|no space left|disk full/i.test(diagnostic)) {
    return '无法写入下载临时目录，请检查权限和磁盘空间。'
  }
  return '未能取得可保存的视频。请确认该条视频可以公开访问，并检查 yt-dlp 版本。'
}

async function verifiedOutput(ffprobeBin, workspace, result, job) {
  if (typeof result !== 'string') throw new Error('下载器没有返回有效的视频路径。')
  const fullPath = path.resolve(workspace, result)
  const file = path.relative(workspace, fullPath)
  if (!file || path.basename(file) !== file) throw new Error('下载器返回了临时目录之外的路径。')
  const data = await lstat(fullPath).catch(() => null)
  if (!data?.isFile() || data.size === 0) throw new Error('下载器没有生成有效的视频文件。')
  if (job.cancelled) return fullPath
  await new Promise((resolve, reject) => {
    const child = startChild(ffprobeBin, [
      '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', '-i', fullPath,
    ], workspace, job)
    let output = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-1024) })
    child.stderr.resume()
    const timeLimit = setTimeout(() => stopChild(child), 15_000)
    child.once('error', () => reject(new Error('无法启动 FFprobe，请检查配置的可执行文件。')))
    child.once('close', code => {
      clearTimeout(timeLimit)
      if (code === 0 && output.trim() === 'video') resolve()
      else reject(new Error('FFprobe 未能确认文件含有有效的视频轨道。'))
    })
  }).finally(() => { job.child = undefined })
  return fullPath
}

async function saveVideo(source, downloadsDir) {
  await mkdir(downloadsDir, { recursive: true })
  const { name, ext } = path.parse(source)
  for (let number = 0; ; number++) {
    const file = number ? `${name} (${number})${ext}` : `${name}${ext}`
    const destination = path.join(downloadsDir, file)
    let output
    try {
      // 独占创建，避免并发下载或其他程序写入同名文件后被覆盖。
      output = await open(destination, 'wx')
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    try {
      await pipeline(createReadStream(source), output.createWriteStream())
      return destination
    } catch (error) {
      // 跨盘保存可能已经写入目标。保留文件并记录确切路径供用户检查。
      throw Object.assign(new Error('保存目标未写完。', { cause: error }), { partialPath: destination })
    } finally {
      await output.close()
    }
  }
}

function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (isWindows) {
    // 仅终止本任务创建的进程及其 FFmpeg 等后代。
    const tool = path.join(process.env.SystemRoot || '', 'System32', 'taskkill.exe')
    const killer = spawn(tool, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    const fallback = () => { if (child.exitCode === null && child.signalCode === null) child.kill() }
    killer.once('error', fallback)
    killer.once('exit', code => { if (code !== 0) fallback() })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') child.kill() }
  }
}

function createVideoDownloadRunner({ getConfig, onUpdate }) {
  let active
  let state = { status: 'idle' }
  const publish = next => {
    state = next
    onUpdate({ ...next })
  }

  async function run({ url, mediaIndex, requireSingleMedia }, pendingSave) {
    if (active) return false
    const { promise, resolve } = Promise.withResolvers()
    const job = { cancelled: false, settled: promise }
    active = job
    let recoveryPath = pendingSave
    let finalState
    try {
      publish({ status: pendingSave ? 'saving' : 'identifying' })
      const config = await getConfig()
      if (!pendingSave) {
        const target = resolveTarget(url, mediaIndex)
        const ffmpegDir = await validateConfig(config)
        if (job.cancelled) return true
        await mkdir(config.tempDir, { recursive: true })
        const workspace = await mkdtemp(path.join(config.tempDir, 'video-'))
        if (job.cancelled) return true
        if (requireSingleMedia) await verifySingleMedia(config, target, ffmpegDir, workspace, job)
        if (job.cancelled) return true
        const result = await runDownload(config, downloadArgs(config, target, ffmpegDir, workspace), workspace, job,
          (status, progress) => { if (!job.cancelled) publish({ status, progress }) })
        if (job.cancelled) return true
        recoveryPath = await verifiedOutput(config.ffprobeBin, workspace, result, job)
        if (job.cancelled) return true
        publish({ status: 'saving' })
      }
      const filePath = await saveVideo(recoveryPath, config.downloadsDir)
      finalState = { status: 'completed', filePath, progress: 100 }
    } catch (error) {
      finalState = recoveryPath
        ? { status: 'failed', message: error.partialPath
          ? `保存未完成：${error.partialPath}。已在 D 盘保留完整视频。`
          : '无法写入下载文件夹，已在 D 盘保留完整视频。', recoveryPath }
        : { status: 'failed', message: error.message }
    } finally {
      active = undefined
      resolve()
      publish(job.cancelled ? { status: 'cancelled' } : finalState)
    }
    return true
  }

  function cancel() {
    if (!active || active.cancelled || state.status === 'saving') return false
    active.cancelled = true
    stopChild(active.child)
    return true
  }

  return {
    start: target => run(target),
    retrySave: () => state.recoveryPath ? run({}, state.recoveryPath) : Promise.resolve(false),
    cancel,
    getState: () => ({ ...state }),
    waitForIdle: () => active?.settled ?? Promise.resolve(),
  }
}

module.exports = { createVideoDownloadRunner }
