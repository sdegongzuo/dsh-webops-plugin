const { spawn } = require('node:child_process')
const { createReadStream } = require('node:fs')
const { lstat, mkdir, mkdtemp, open, stat } = require('node:fs/promises')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { pipeline } = require('node:stream/promises')

const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'])
const xHosts = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])
const isWindows = process.platform === 'win32'
const preferredFormat = 'bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4][vcodec^=avc1]/bv*+ba/b'
// 每条媒体只回传确认卡和下载需要的字段，避免把 DASH/HLS 分片清单也送进宿主。
const probeTemplate = '{"media":%(.{id,title,format_id,ext,duration,height,fps,filesize,filesize_approx,tbr,acodec,vcodec,is_live,is_upcoming,live_status})j,'
  + '"requested_formats":%(requested_formats.:.{format_id,ext,height,fps,filesize,filesize_approx,vbr,tbr,abr,acodec,vcodec}|[])j}'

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

function downloadArgs(config, target, ffmpegDir, workspace, format = preferredFormat) {
  return [
    ...toolArgs(config, ffmpegDir),
    '--no-playlist', '--playlist-items', String(target.item), '--concat-playlist', 'never',
    '--match-filters', '!is_live & !is_upcoming', '--abort-on-unavailable-fragments',
    '--windows-filenames', '--no-overwrites', '--keep-video', '--keep-fragments',
    '--paths', workspace, '--output', '%(title).120B [%(id).36B].%(ext)s',
    '--format', format,
    '--merge-output-format', 'mp4/mkv',
    '--newline', '--progress', '--progress-template',
    'download:DSH_PROGRESS:%(progress._percent_str)s|%(progress.speed)j|%(progress.downloaded_bytes)j|%(progress.total_bytes)j|%(progress.total_bytes_estimate)j|%(progress.eta)j',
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
  job.children.add(child)
  child.once('close', () => job.children.delete(child))
  return child
}

function probeMedia(config, target, ffmpegDir, workspace, job, requireSingleMedia) {
  return new Promise((resolve, reject) => {
    const child = startChild(config.ytDlpBin, [
      ...toolArgs(config, ffmpegDir),
      ...(requireSingleMedia ? ['--yes-playlist', '--playlist-end', '2'] : ['--no-playlist', '--playlist-items', String(target.item)]),
      '--format', preferredFormat, '--merge-output-format', 'mp4/mkv',
      '--abort-on-error', '--skip-download', '--print', probeTemplate, '--', target.url,
    ], workspace, job)
    let output = ''
    let diagnostic = ''
    let limitExceeded = false
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (limitExceeded) return
      if (output.length + chunk.length <= 8_000_000) output += chunk
      else {
        limitExceeded = true
        stopChild(child)
      }
    })
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-6000) })
    child.once('error', () => reject(new Error('无法启动 yt-dlp，请检查配置的可执行文件。')))
    child.once('close', code => {
      if (code !== 0 && !limitExceeded) return reject(new Error(downloadFailure(diagnostic)))
      if (limitExceeded) return reject(new Error('视频格式信息过多，请尝试打开具体的视频详情。'))
      try {
        resolve(parseMediaProbe(output))
      } catch (error) {
        reject(error)
      }
    })
  })
}

function parseMediaProbe(output) {
  const entries = output.trim().split(/\r?\n/)
  if (entries.length !== 1) throw new Error('无法确认具体视频。请打开要下载的视频详情，再点击下载。')
  let result
  try { result = JSON.parse(entries[0]) } catch {
    throw new Error('未能读取视频信息，请重试。')
  }
  const info = result?.media
  if (!info?.id || info.vcodec === 'none') throw new Error('当前链接没有可下载的视频。')
  if (info.is_live || info.is_upcoming || info.live_status === 'is_upcoming') {
    throw new Error('当前内容尚未形成点播视频。')
  }
  return { ...info, requested_formats: result.requested_formats }
}

function mediaNumber(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function mediaSize(format) {
  return mediaNumber(format.filesize) || mediaNumber(format.filesize_approx)
}

function safeFormatId(value) {
  return typeof value === 'string' && /^[a-z0-9_.-]{1,100}$/i.test(value) ? value : undefined
}

function describeMedia(info, normalized, downloadsDir) {
  const streams = Array.isArray(info.requested_formats) ? info.requested_formats : []
  const video = streams.find(stream => stream.acodec === 'none' && stream.vcodec !== 'none' && (stream.vcodec || stream.height))
  // HLS 的独立音轨可能没有声明编码，按没有画面且未明确标为无音轨识别。
  const audio = streams.find(stream => stream.vcodec === 'none' && stream.acodec !== 'none')
  const videoId = safeFormatId(video?.format_id)
  const audioId = safeFormatId(audio?.format_id)
  const parallel = streams.length === 2 && videoId && audioId && videoId !== audioId
  const tracks = parallel ? [
    { id: videoId, kind: 'video', total: mediaSize(video) },
    { id: audioId, kind: 'audio', total: mediaSize(audio) },
  ] : undefined
  const ext = parallel
    ? (video.ext === 'mp4' && ['m4a', 'mp4'].includes(audio.ext) ? 'mp4' : 'mkv')
    : typeof info.ext === 'string' && /^[a-z0-9]{2,8}$/i.test(info.ext) ? info.ext : undefined
  const duration = mediaNumber(info.duration)
  const videoRate = mediaNumber(video?.vbr ?? video?.tbr)
  const audioRate = mediaNumber(audio?.abr ?? audio?.tbr)
  const bitrate = parallel ? (videoRate && audioRate ? videoRate + audioRate : undefined) : mediaNumber(info.tbr)
  const size = mediaSize(info)
    || (tracks?.every(track => track.total) ? tracks.reduce((sum, track) => sum + track.total, 0) : undefined)
    || (duration && bitrate ? duration * bitrate * 125 : undefined)
  return {
    mediaId: String(info.id),
    format: safeFormatId(info.format_id),
    tracks,
    details: {
      title: typeof info.title === 'string' ? info.title : undefined,
      site: normalized.url.startsWith('https://www.youtube.com/') ? 'YouTube' : 'X',
      duration,
      height: mediaNumber(video?.height ?? info.height),
      fps: mediaNumber(video?.fps ?? info.fps),
      ext, size, estimatedSize: Boolean(size && !info.filesize),
      audio: audio ? true : info.acodec === 'none' ? false : Boolean(info.acodec) || undefined,
      parallel: Boolean(parallel),
      downloadsDir,
      sourceUrl: normalized.url,
    },
  }
}

function runDownload(config, args, workspace, job, onProgress) {
  return new Promise((resolve, reject) => {
    const child = startChild(config.ytDlpBin, args, workspace, job)
    const files = new Set()
    let diagnostic = ''
    const onLine = line => {
      if (line.startsWith('DSH_PROGRESS:')) {
        const [percent, rate, received, total, estimate, eta] = line.slice('DSH_PROGRESS:'.length).split('|')
        const progress = /^\s*(\d+(?:\.\d+)?)\s*%/.exec(percent)
        onProgress({
          status: 'downloading', progress: progress ? Math.min(100, Number(progress[1])) : undefined,
          speed: mediaNumber(rate), received: mediaNumber(received),
          total: mediaNumber(total) || mediaNumber(estimate), eta: mediaNumber(eta),
        })
      }
      else if (line.startsWith('DSH_POSTPROCESS:')) onProgress({ status: 'merging' })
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
  })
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

async function localOutput(workspace, result) {
  if (typeof result !== 'string') throw new Error('下载器没有返回有效的视频路径。')
  const fullPath = path.resolve(workspace, result)
  const file = path.relative(workspace, fullPath)
  if (!file || path.basename(file) !== file) throw new Error('下载器返回了临时目录之外的路径。')
  const data = await lstat(fullPath).catch(() => null)
  if (!data?.isFile() || data.size === 0) throw new Error('下载器没有生成有效的视频文件。')
  return { fullPath, size: data.size }
}

async function verifiedOutput(ffprobeBin, workspace, result, job, expectAudio) {
  const { fullPath } = await localOutput(workspace, result)
  if (job.cancelled) return fullPath
  await new Promise((resolve, reject) => {
    const child = startChild(ffprobeBin, [
      '-v', 'error', '-protocol_whitelist', 'file',
      '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', '-i', fullPath,
    ], workspace, job)
    let output = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-1024) })
    child.stderr.resume()
    const timeLimit = setTimeout(() => stopChild(child), 15_000)
    child.once('error', () => reject(new Error('无法启动 FFprobe，请检查配置的可执行文件。')))
    child.once('close', code => {
      clearTimeout(timeLimit)
      const types = output.trim().split(/\r?\n/u)
      if (code === 0 && types.includes('video') && (!expectAudio || types.includes('audio'))) resolve()
      else reject(new Error('FFprobe 未能确认文件含有所需的音视频轨道。'))
    })
  })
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

function stopJob(job) {
  for (const child of job.children) stopChild(child)
}

function mergeTracks(config, workspace, video, audio, extension, job) {
  const destination = path.join(workspace, path.parse(video).name + '.' + extension)
  return new Promise((resolve, reject) => {
    const child = startChild(config.ffmpegBin, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-n',
      '-protocol_whitelist', 'file', '-i', video, '-protocol_whitelist', 'file', '-i', audio,
      '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', destination,
    ], workspace, job)
    child.stdout.resume()
    child.stderr.resume()
    child.once('error', () => reject(new Error('无法启动 FFmpeg，请检查配置的可执行文件。')))
    child.once('close', code => {
      if (code === 0) resolve(destination)
      else reject(new Error('音视频合并失败。'))
    })
  })
}

function combinedTransfer(tracks) {
  const active = tracks.filter(track => !track.done)
  const received = tracks.reduce((sum, track) => sum + (track.received || 0), 0)
  const total = tracks.every(track => track.total) ? tracks.reduce((sum, track) => sum + track.total, 0) : undefined
  const rates = active.map(track => track.speed).filter(Number.isFinite)
  return {
    status: 'downloading',
    progress: total ? Math.min(100, received / total * 100) : undefined,
    received,
    total,
    speed: rates.length ? rates.reduce((sum, rate) => sum + rate, 0) : undefined,
    eta: active.length && active.every(track => Number.isFinite(track.eta)) ? Math.max(...active.map(track => track.eta)) : undefined,
    tracks: tracks.map(({ kind, progress, done }) => ({ kind, progress, done })),
  }
}

async function downloadTracks(config, target, ffmpegDir, workspace, job, prepared, publish) {
  const tracks = prepared.tracks.map(track => ({ ...track, done: false }))
  const directories = tracks.map(track => path.join(workspace, track.kind))
  await Promise.all(directories.map(directory => mkdir(directory)))
  if (job.cancelled) return
  publish(combinedTransfer(tracks))
  const downloads = tracks.map(async (track, index) => {
    const directory = directories[index]
    const result = await runDownload(config, downloadArgs(config, target, ffmpegDir, directory, track.id), directory, job, update => {
      if (update.status !== 'downloading' || job.cancelled) return
      Object.assign(track, { ...update, total: update.total || track.total })
      publish(combinedTransfer(tracks))
    })
    const { fullPath, size } = await localOutput(directory, result)
    Object.assign(track, { done: true, progress: 100, received: size, total: size })
    if (!job.cancelled) publish(combinedTransfer(tracks))
    return fullPath
  })
  let files
  try {
    files = await Promise.all(downloads)
  } catch (error) {
    stopJob(job)
    await Promise.allSettled(downloads)
    throw error
  }
  if (job.cancelled) return
  publish({ status: 'merging' })
  return mergeTracks(config, workspace, files[0], files[1], prepared.details.ext, job)
}

async function prepareVideoDownload(config, target, signal) {
  signal.throwIfAborted()
  const normalized = resolveTarget(target.url, target.mediaIndex)
  const ffmpegDir = await validateConfig(config)
  signal.throwIfAborted()
  await mkdir(config.tempDir, { recursive: true })
  const workspace = await mkdtemp(path.join(config.tempDir, 'video-identify-'))
  signal.throwIfAborted()
  const job = { children: new Set() }
  const cancel = () => stopJob(job)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const info = await probeMedia(config, normalized, ffmpegDir, workspace, job, target.requireSingleMedia)
    signal.throwIfAborted()
    return {
      ...target,
      requireSingleMedia: false,
      verifiedSingleMedia: target.requireSingleMedia === true,
      prepared: describeMedia(info, normalized, config.downloadsDir),
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function createVideoDownloadRunner({ getConfig, onUpdate, recovered }) {
  let active
  let state = typeof recovered?.path === 'string'
    ? {
      status: 'failed',
      recoveryPath: recovered.path,
      downloadsDir: recovered.downloadsDir,
      message: '无法写入下载文件夹，已在 D 盘保留完整视频。',
    }
    : { status: 'idle' }
  const publish = next => {
    state = next
    onUpdate({ ...next })
  }

  async function run({ url, mediaIndex, requireSingleMedia, prepared }, pendingSave) {
    if (active) return false
    const { promise, resolve } = Promise.withResolvers()
    const job = { cancelled: false, settled: promise, children: new Set() }
    active = job
    let recoveryPath = pendingSave?.path
    let downloadsDir = pendingSave?.downloadsDir ?? prepared?.details.downloadsDir
    let finalState
    try {
      publish({ status: pendingSave ? 'saving' : 'preparing' })
      const config = await getConfig()
      downloadsDir ??= config.downloadsDir
      if (typeof downloadsDir !== 'string' || !path.isAbsolute(downloadsDir)) throw new Error('保存目录无效，请重新选择。')
      if (!pendingSave) {
        const target = resolveTarget(url, mediaIndex)
        const ffmpegDir = await validateConfig(config)
        if (job.cancelled) return true
        await mkdir(config.tempDir, { recursive: true })
        const workspace = await mkdtemp(path.join(config.tempDir, 'video-'))
        if (job.cancelled) return true
        if (requireSingleMedia) await probeMedia(config, target, ffmpegDir, workspace, job, true)
        if (job.cancelled) return true
        const report = update => { if (!job.cancelled) publish(update) }
        const result = prepared?.tracks
          ? await downloadTracks(config, target, ffmpegDir, workspace, job, prepared, report)
          : await runDownload(config, downloadArgs(config, target, ffmpegDir, workspace, prepared?.format), workspace, job, report)
        if (job.cancelled) return true
        recoveryPath = await verifiedOutput(config.ffprobeBin, workspace, result, job, prepared?.details.audio)
        if (job.cancelled) return true
        publish({ status: 'saving' })
      }
      const filePath = await saveVideo(recoveryPath, downloadsDir)
      finalState = { status: 'completed', filePath, progress: 100, size: (await stat(filePath).catch(() => null))?.size }
    } catch (error) {
      finalState = recoveryPath
        ? { status: 'failed', message: error.partialPath
          ? `保存未完成：${error.partialPath}。已在 D 盘保留完整视频。`
          : '无法写入下载文件夹，已在 D 盘保留完整视频。', recoveryPath, downloadsDir }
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
    stopJob(active)
    return true
  }

  return {
    start: target => run(target),
    retrySave: downloadsDir => {
      if (typeof state.recoveryPath !== 'string') return Promise.resolve(false)
      const directory = downloadsDir ?? state.downloadsDir
      if (typeof directory !== 'string' || !path.isAbsolute(directory)) return Promise.resolve(false)
      return run({}, { path: state.recoveryPath, downloadsDir: directory })
    },
    cancel,
    getState: () => ({ ...state }),
    waitForIdle: () => active?.settled ?? Promise.resolve(),
  }
}

module.exports = { describeMedia, parseMediaProbe, prepareVideoDownload, createVideoDownloadRunner, saveVideo }
