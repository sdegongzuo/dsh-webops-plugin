const { spawn } = require('node:child_process')
const { createReadStream, existsSync } = require('node:fs')
const { lstat, mkdir, mkdtemp, open, stat } = require('node:fs/promises')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { pipeline } = require('node:stream/promises')
const { inspectWorkspaceResume } = require('./video-download-history.cjs')
const { completeChildEnvironment } = require('./child-environment.cjs')

const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'])
const xHosts = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])
const isWindows = process.platform === 'win32'
const preferredFormat = 'bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4][vcodec^=avc1]/bv*+ba/b'
// 每条媒体只回传确认卡、画质选择和下载需要的精简字段，避免把 DASH/HLS 分片清单送进宿主。
const probeTemplate = '{"media":%(.{id,title,format_id,ext,duration,width,height,fps,filesize,filesize_approx,tbr,acodec,vcodec,is_live,is_upcoming,live_status})j,'
  + '"requested_formats":%(requested_formats.:.{format_id,ext,width,height,fps,filesize,filesize_approx,vbr,tbr,abr,acodec,vcodec,protocol,format_note}|[])j,'
  + '"formats":%(formats.:.{format_id,ext,width,height,fps,filesize,filesize_approx,vbr,tbr,abr,acodec,vcodec,protocol,format_note}|[])j}'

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
    '--windows-filenames', '--continue', '--no-overwrites', '--keep-video', '--keep-fragments',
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
  // yt-dlp 是 Python 系 exe，缺 SystemDrive/ProgramData 时 Win32 会把注册表里的 %SystemDrive%\ProgramData
  // 当相对路径落到 cwd；浏览器宿主若从 run_code 这类被白名单裁剪的父进程起，继承到的 env 就没有它们。
  // TEMP→workspace 的语义保留，系统变量只补缺不覆盖。
  const environment = completeChildEnvironment({ ...process.env, TEMP: workspace, TMP: workspace, TMPDIR: workspace })
  const child = spawn(file, args, {
    cwd: workspace,
    env: environment,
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
  return {
    ...info,
    requested_formats: result.requested_formats,
    ...(Array.isArray(result.formats) ? { formats: result.formats } : {}),
  }
}

function mediaNumber(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function positiveNumber(value) {
  const number = mediaNumber(value)
  return number && number > 0 ? number : undefined
}

function mediaSize(format) {
  return positiveNumber(format?.filesize) || positiveNumber(format?.filesize_approx)
}

function safeFormatId(value) {
  return typeof value === 'string' && /^[a-z0-9_.-]{1,100}$/i.test(value) ? value : undefined
}

function safeExt(value) {
  return typeof value === 'string' && /^[a-z0-9]{2,8}$/i.test(value) ? value.toLowerCase() : undefined
}

function resolutionDisplay(width, height) {
  const w = positiveNumber(width)
  const h = positiveNumber(height)
  const isVertical = Boolean(w && h && h > w)
  if (isVertical) return { width: w, height: h, isVertical: true, resolutionLabel: `${w}×${h}` }
  if (h) return { width: w, height: h, isVertical: false, resolutionLabel: `${h}p` }
  if (w) return { width: w, height: undefined, isVertical: false, resolutionLabel: `${w}px` }
  return { width: undefined, height: undefined, isVertical: false, resolutionLabel: undefined }
}

function formatOptionLabel(option, isAuto) {
  const parts = [
    option.resolutionLabel,
    option.fps > 30 ? `${Math.round(option.fps)} fps` : undefined,
    option.ext?.toUpperCase(),
    option.audio === false ? '无音轨' : undefined,
  ].filter(Boolean)
  const summary = parts.join(' · ')
  if (isAuto) return summary ? `自动推荐（${summary}）` : '自动推荐'
  return summary || option.id
}

function optionBucketKey(option) {
  const highFps = option.fps && option.fps > 30 ? Math.round(option.fps) : 0
  return [
    option.width ?? 0,
    option.height ?? 0,
    highFps,
    option.ext ?? '',
    option.audio === false ? 'noa' : 'a',
  ].join('|')
}

function optionSignature(option) {
  if (option.tracks?.length === 2) return `tracks:${option.tracks[0].id}+${option.tracks[1].id}`
  return `fmt:${option.format ?? ''}`
}

function codecRank(vcodec, ext) {
  const codec = typeof vcodec === 'string' ? vcodec.toLowerCase() : ''
  if (ext === 'mp4') {
    if (codec.startsWith('avc1') || codec.startsWith('h264')) return 3
    if (codec.startsWith('hev1') || codec.startsWith('hvc1')) return 2
    if (codec.startsWith('av01')) return 1
  }
  return 0
}

function protocolRank(protocol) {
  const p = typeof protocol === 'string' ? protocol.toLowerCase() : ''
  if (p === 'https' || p === 'http') return 2
  if (p.includes('dash')) return 1
  return 0
}

function pickBestAudio(streams, preferredExts) {
  const pool = preferredExts
    ? streams.filter(stream => preferredExts.includes(safeExt(stream.ext)))
    : streams
  if (pool.length === 0) return undefined
  return [...pool].sort((a, b) => {
    const pDiff = protocolRank(b.protocol) - protocolRank(a.protocol)
    if (pDiff !== 0) return pDiff
    const aRate = positiveNumber(a.abr ?? a.tbr) ?? 0
    const bRate = positiveNumber(b.abr ?? b.tbr) ?? 0
    if (bRate !== aRate) return bRate - aRate
    return (mediaSize(b) ?? 0) - (mediaSize(a) ?? 0)
  })[0]
}

function computeSize(streams, fallbackInfo, duration) {
  if (streams && streams.length === 2) {
    const [video, audio] = streams
    const exactV = positiveNumber(video?.filesize)
    const exactA = positiveNumber(audio?.filesize)
    if (exactV && exactA) return { size: exactV + exactA, estimatedSize: false }
    const approxV = mediaSize(video)
    const approxA = mediaSize(audio)
    if (approxV && approxA) return { size: approxV + approxA, estimatedSize: true }
    const videoRate = positiveNumber(video?.vbr ?? video?.tbr)
    const audioRate = positiveNumber(audio?.abr ?? audio?.tbr)
    if (duration && videoRate && audioRate) {
      return { size: Math.round(duration * (videoRate + audioRate) * 125), estimatedSize: true }
    }
    return { size: undefined, estimatedSize: false }
  }
  const source = fallbackInfo
  const exact = positiveNumber(source?.filesize)
  if (exact) return { size: exact, estimatedSize: false }
  const approx = positiveNumber(source?.filesize_approx)
  if (approx) return { size: approx, estimatedSize: true }
  const bitrate = positiveNumber(source?.tbr ?? source?.vbr)
  if (duration && bitrate) return { size: Math.round(duration * bitrate * 125), estimatedSize: true }
  return { size: undefined, estimatedSize: false }
}

function buildAutoOption(info, duration) {
  const streams = Array.isArray(info.requested_formats) ? info.requested_formats : []
  const video = streams.find(stream => stream.acodec === 'none' && stream.vcodec !== 'none' && (stream.vcodec || stream.height || stream.width))
  // HLS 的独立音轨可能没有声明编码，按没有画面且未明确标为无音轨识别。
  const audio = streams.find(stream => stream.vcodec === 'none' && stream.acodec !== 'none')
  const videoId = safeFormatId(video?.format_id)
  const audioId = safeFormatId(audio?.format_id)
  const parallel = streams.length === 2 && Boolean(videoId && audioId && videoId !== audioId)
  const tracks = parallel ? [
    { id: videoId, kind: 'video', total: mediaSize(video) },
    { id: audioId, kind: 'audio', total: mediaSize(audio) },
  ] : undefined
  const ext = parallel
    ? (safeExt(video.ext) === 'mp4' && ['m4a', 'mp4'].includes(safeExt(audio.ext)) ? 'mp4' : 'mkv')
    : safeExt(info.ext)
  const dims = resolutionDisplay(video?.width ?? info.width, video?.height ?? info.height)
  const fps = positiveNumber(video?.fps ?? info.fps)
  const sizeInfo = parallel
    ? computeSize([video, audio], info, duration)
    : computeSize(undefined, info, duration)
  const audioFlag = audio ? true : info.acodec === 'none' ? false : Boolean(info.acodec) || undefined
  const option = {
    id: 'auto',
    isAuto: true,
    format: parallel ? `${videoId}+${audioId}` : safeFormatId(info.format_id),
    tracks,
    width: dims.width,
    height: dims.height,
    isVertical: dims.isVertical,
    resolutionLabel: dims.resolutionLabel,
    fps,
    ext,
    size: sizeInfo.size,
    estimatedSize: sizeInfo.estimatedSize,
    audio: audioFlag,
    parallel,
  }
  option.label = formatOptionLabel(option, true)
  return option
}

function buildQualityOptions(info, duration, autoOption) {
  const formats = Array.isArray(info.formats) ? info.formats : []
  if (formats.length === 0) return [autoOption]

  const audioStreams = []
  const videoOnlyStreams = []
  const muxedStreams = []

  for (const item of formats) {
    if (!item || typeof item !== 'object') continue
    const id = safeFormatId(item.format_id)
    const ext = safeExt(item.ext)
    if (!id || ext === 'mhtml' || item.protocol === 'mhtml') continue
    if (item.vcodec === 'none' && item.acodec === 'none') continue
    if (item.vcodec === 'none' && item.acodec !== 'none') {
      audioStreams.push(item)
      continue
    }
    const hasDims = Boolean(positiveNumber(item.height) || positiveNumber(item.width))
    if (item.acodec === 'none' && item.vcodec !== 'none') {
      if (hasDims || item.vcodec) videoOnlyStreams.push(item)
      continue
    }
    if (hasDims) muxedStreams.push(item)
  }

  const bestM4a = pickBestAudio(audioStreams, ['m4a', 'mp4'])
  const bestWebm = pickBestAudio(audioStreams, ['webm'])
  const bestAny = pickBestAudio(audioStreams)

  const rawCandidates = []
  for (const video of videoOnlyStreams) {
    const vExt = safeExt(video.ext)
    const audio = vExt === 'mp4'
      ? (bestM4a ?? bestAny)
      : vExt === 'webm'
        ? (bestWebm ?? bestAny)
        : bestAny
    const dims = resolutionDisplay(video.width, video.height)
    const fps = positiveNumber(video.fps)
    const parallel = Boolean(audio)
    const ext = parallel
      ? (vExt === 'mp4' && ['m4a', 'mp4'].includes(safeExt(audio.ext)) ? 'mp4' : 'mkv')
      : vExt
    const tracks = parallel ? [
      { id: video.format_id, kind: 'video', total: mediaSize(video) },
      { id: audio.format_id, kind: 'audio', total: mediaSize(audio) },
    ] : undefined
    const sizeInfo = parallel
      ? computeSize([video, audio], video, duration)
      : computeSize(undefined, video, duration)
    const candidate = {
      id: parallel ? `${video.format_id}+${audio.format_id}` : video.format_id,
      isAuto: false,
      format: parallel ? `${video.format_id}+${audio.format_id}` : video.format_id,
      tracks,
      width: dims.width,
      height: dims.height,
      isVertical: dims.isVertical,
      resolutionLabel: dims.resolutionLabel,
      fps,
      ext,
      size: sizeInfo.size,
      estimatedSize: sizeInfo.estimatedSize,
      audio: parallel ? true : false,
      parallel,
      _codecRank: codecRank(video.vcodec, ext),
      _protoRank: protocolRank(video.protocol),
      _bitrate: (positiveNumber(video.vbr ?? video.tbr) ?? 0) + (audio ? (positiveNumber(audio.abr ?? audio.tbr) ?? 0) : 0),
    }
    candidate.label = formatOptionLabel(candidate, false)
    rawCandidates.push(candidate)
  }

  for (const muxed of muxedStreams) {
    const ext = safeExt(muxed.ext)
    const dims = resolutionDisplay(muxed.width, muxed.height)
    const fps = positiveNumber(muxed.fps)
    const sizeInfo = computeSize(undefined, muxed, duration)
    const audioFlag = muxed.acodec === 'none' ? false : Boolean(muxed.acodec) || undefined
    const candidate = {
      id: muxed.format_id,
      isAuto: false,
      format: muxed.format_id,
      tracks: undefined,
      width: dims.width,
      height: dims.height,
      isVertical: dims.isVertical,
      resolutionLabel: dims.resolutionLabel,
      fps,
      ext,
      size: sizeInfo.size,
      estimatedSize: sizeInfo.estimatedSize,
      audio: audioFlag,
      parallel: false,
      _codecRank: codecRank(muxed.vcodec, ext),
      _protoRank: protocolRank(muxed.protocol),
      _bitrate: positiveNumber(muxed.tbr ?? muxed.vbr) ?? 0,
    }
    candidate.label = formatOptionLabel(candidate, false)
    rawCandidates.push(candidate)
  }

  const buckets = new Map()
  for (const candidate of rawCandidates) {
    const key = optionBucketKey(candidate)
    const existing = buckets.get(key)
    if (!existing || compareQualityCandidate(candidate, existing) < 0) {
      buckets.set(key, candidate)
    }
  }

  const autoSig = optionSignature(autoOption)
  const autoBucket = optionBucketKey(autoOption)
  const concrete = [...buckets.values()]
    .filter(option => optionSignature(option) !== autoSig && optionBucketKey(option) !== autoBucket)
    .sort((a, b) => {
      const aShort = Math.min(a.width ?? a.height ?? 0, a.height ?? a.width ?? 0)
      const bShort = Math.min(b.width ?? b.height ?? 0, b.height ?? b.width ?? 0)
      if (bShort !== aShort) return bShort - aShort
      const aArea = (a.width ?? a.height ?? 0) * (a.height ?? a.width ?? 0)
      const bArea = (b.width ?? b.height ?? 0) * (b.height ?? b.width ?? 0)
      if (bArea !== aArea) return bArea - aArea
      if ((b.fps ?? 0) !== (a.fps ?? 0)) return (b.fps ?? 0) - (a.fps ?? 0)
      const aMp4 = a.ext === 'mp4' ? 1 : 0
      const bMp4 = b.ext === 'mp4' ? 1 : 0
      if (bMp4 !== aMp4) return bMp4 - aMp4
      return (b._bitrate ?? 0) - (a._bitrate ?? 0)
    })
    .slice(0, 11)
    .map(({ _codecRank, _protoRank, _bitrate, ...clean }) => clean)

  return [autoOption, ...concrete]
}

function compareQualityCandidate(a, b) {
  if (b._codecRank !== a._codecRank) return b._codecRank - a._codecRank
  if (b._protoRank !== a._protoRank) return b._protoRank - a._protoRank
  const aExact = a.size && !a.estimatedSize ? 1 : 0
  const bExact = b.size && !b.estimatedSize ? 1 : 0
  if (bExact !== aExact) return bExact - aExact
  return (b._bitrate ?? 0) - (a._bitrate ?? 0)
}

function applyQualityOption(prepared, qualityId = 'auto') {
  const options = Array.isArray(prepared?.qualityOptions) && prepared.qualityOptions.length > 0
    ? prepared.qualityOptions
    : []
  const selected = options.find(item => item.id === qualityId) ?? options[0]
  if (!selected) return prepared
  const nextDetails = {
    ...prepared.details,
    width: selected.width,
    height: selected.height,
    isVertical: selected.isVertical,
    resolutionLabel: selected.resolutionLabel,
    fps: selected.fps,
    ext: selected.ext,
    size: selected.size,
    estimatedSize: selected.estimatedSize,
    audio: selected.audio,
    parallel: selected.parallel,
    qualityId: selected.id,
    qualityLabel: selected.label,
  }
  return {
    ...prepared,
    selectedQualityId: selected.id,
    format: selected.format,
    tracks: selected.tracks,
    details: nextDetails,
  }
}

function describeMedia(info, normalized, downloadsDir) {
  const duration = mediaNumber(info.duration)
  const autoOption = buildAutoOption(info, duration)
  const qualityOptions = buildQualityOptions(info, duration, autoOption)
  const prepared = {
    mediaId: String(info.id),
    format: autoOption.format,
    tracks: autoOption.tracks,
    selectedQualityId: autoOption.id,
    qualityOptions,
    details: {
      title: typeof info.title === 'string' ? info.title : undefined,
      site: normalized.url.startsWith('https://www.youtube.com/') ? 'YouTube' : 'X',
      duration,
      width: autoOption.width,
      height: autoOption.height,
      isVertical: autoOption.isVertical,
      resolutionLabel: autoOption.resolutionLabel,
      fps: autoOption.fps,
      ext: autoOption.ext,
      size: autoOption.size,
      estimatedSize: autoOption.estimatedSize,
      audio: autoOption.audio,
      parallel: autoOption.parallel,
      qualityId: autoOption.id,
      qualityLabel: autoOption.label,
      downloadsDir,
      sourceUrl: normalized.url,
    },
  }
  return prepared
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
  const root = path.resolve(workspace)
  const fullPath = path.resolve(root, result)
  const rel = path.relative(root, fullPath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('下载器返回了临时目录之外的路径。')
  }
  const data = await lstat(fullPath).catch(() => null)
  if (!data?.isFile() || data.size === 0) throw new Error('下载器没有生成有效的视频文件。')
  return { fullPath, size: data.size }
}

async function probeStreamTypes(ffprobeBin, workspace, fullPath, job) {
  return new Promise((resolve, reject) => {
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
      if (code !== 0) return reject(new Error('FFprobe 校验失败。'))
      resolve(output.trim().split(/\r?\n/u).filter(Boolean))
    })
  })
}

async function verifiedOutput(ffprobeBin, workspace, result, job, expectAudio) {
  const { fullPath } = await localOutput(workspace, result)
  if (job.cancelled) return fullPath
  const types = await probeStreamTypes(ffprobeBin, workspace, fullPath, job).catch(() => [])
  if (types.includes('video') && (!expectAudio || types.includes('audio'))) return fullPath
  throw new Error('FFprobe 未能确认文件含有所需的音视频轨道。')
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

async function mergeTracks(config, workspace, video, audio, extension, job) {
  const baseName = `${path.parse(video).name}.${extension || 'mp4'}`
  let destination = path.join(workspace, baseName)
  if (existsSync(destination)) {
    // 续传遇到上次中断遗留的半成品合并文件时，换独立子目录输出，保持文件名干净且不删除旧文件。
    for (let attempt = 1; ; attempt++) {
      const subDir = path.join(workspace, `merged-${attempt}`)
      const candidate = path.join(subDir, baseName)
      if (!existsSync(candidate)) {
        await mkdir(subDir, { recursive: true })
        destination = candidate
        break
      }
    }
  }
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

async function downloadTracks(config, target, ffmpegDir, workspace, job, prepared, publish, resumeCompletedTracks = {}) {
  const tracks = prepared.tracks.map(track => ({ ...track, done: false }))
  const directories = tracks.map(track => path.join(workspace, track.kind))
  await Promise.all(directories.map(directory => mkdir(directory, { recursive: true })))
  if (job.cancelled) return
  publish(combinedTransfer(tracks))
  const downloads = tracks.map(async (track, index) => {
    const directory = directories[index]
    const existingFile = resumeCompletedTracks[track.kind]
    if (existingFile) {
      const types = await probeStreamTypes(config.ffprobeBin, directory, existingFile, job).catch(() => [])
      if (types.includes(track.kind)) {
        const { fullPath, size } = await localOutput(directory, existingFile)
        Object.assign(track, { done: true, progress: 100, received: size, total: size })
        if (!job.cancelled) publish(combinedTransfer(tracks))
        return fullPath
      }
    }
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
      stagedFilePath: recovered.path,
      downloadsDir: recovered.downloadsDir,
      resumeHint: 'staged',
      message: '无法写入下载文件夹，已在 D 盘保留完整视频。',
    }
    : { status: 'idle' }
  const publish = next => {
    state = next
    onUpdate({ ...next })
  }

  async function run({ url, mediaIndex, requireSingleMedia, prepared, resumeWorkspace }, pendingSave) {
    if (active) return false
    const { promise, resolve } = Promise.withResolvers()
    const job = { cancelled: false, settled: promise, children: new Set() }
    active = job
    let recoveryPath = pendingSave?.path
    let downloadsDir = pendingSave?.downloadsDir ?? prepared?.details?.downloadsDir
    let workspace = typeof resumeWorkspace === 'string' && path.isAbsolute(resumeWorkspace) && existsSync(resumeWorkspace)
      ? resumeWorkspace
      : undefined
    let finalState
    try {
      publish({
        status: pendingSave ? 'saving' : 'preparing',
        ...(workspace ? { workspaceDir: workspace } : {}),
        ...(recoveryPath ? { recoveryPath, stagedFilePath: recoveryPath } : {}),
        ...(downloadsDir ? { downloadsDir } : {}),
      })
      const config = await getConfig()
      downloadsDir ??= config.downloadsDir
      if (typeof downloadsDir !== 'string' || !path.isAbsolute(downloadsDir)) throw new Error('保存目录无效，请重新选择。')
      if (!pendingSave) {
        const target = resolveTarget(url, mediaIndex)
        const ffmpegDir = await validateConfig(config)
        if (job.cancelled) return true
        await mkdir(config.tempDir, { recursive: true })
        let resumeCompletedTracks = {}
        if (workspace) {
          resumeCompletedTracks = inspectWorkspaceResume(workspace, prepared?.tracks).completedTracks
        } else {
          workspace = await mkdtemp(path.join(config.tempDir, 'video-'))
        }
        publish({ status: 'preparing', workspaceDir: workspace, downloadsDir })
        if (job.cancelled) return true
        if (requireSingleMedia) await probeMedia(config, target, ffmpegDir, workspace, job, true)
        if (job.cancelled) return true
        const report = update => { if (!job.cancelled) publish({ ...update, workspaceDir: workspace, downloadsDir }) }
        let result
        if (prepared?.tracks) {
          result = await downloadTracks(config, target, ffmpegDir, workspace, job, prepared, report, resumeCompletedTracks)
        } else if (resumeCompletedTracks.single) {
          const validSingle = await verifiedOutput(config.ffprobeBin, workspace, resumeCompletedTracks.single, job, prepared?.details?.audio)
            .catch(() => undefined)
          result = validSingle ?? await runDownload(config, downloadArgs(config, target, ffmpegDir, workspace, prepared?.format), workspace, job, report)
        } else {
          result = await runDownload(config, downloadArgs(config, target, ffmpegDir, workspace, prepared?.format), workspace, job, report)
        }
        if (job.cancelled) return true
        recoveryPath = await verifiedOutput(config.ffprobeBin, workspace, result, job, prepared?.details?.audio)
        if (job.cancelled) return true
        publish({ status: 'saving', workspaceDir: workspace, recoveryPath, stagedFilePath: recoveryPath, downloadsDir })
      }
      const filePath = await saveVideo(recoveryPath, downloadsDir)
      finalState = {
        status: 'completed',
        filePath,
        workspaceDir: workspace,
        recoveryPath,
        stagedFilePath: recoveryPath,
        downloadsDir,
        progress: 100,
        size: (await stat(filePath).catch(() => null))?.size,
      }
    } catch (error) {
      if (recoveryPath) {
        finalState = {
          status: 'failed',
          message: error.partialPath
            ? `保存未完成：${error.partialPath}。已在 D 盘保留完整视频。`
            : '无法写入下载文件夹，已在 D 盘保留完整视频。',
          recoveryPath,
          stagedFilePath: recoveryPath,
          partialSavePath: error.partialPath,
          workspaceDir: workspace,
          downloadsDir,
          resumeHint: 'staged',
          resumable: false,
        }
      } else {
        const resume = inspectWorkspaceResume(workspace, prepared?.tracks)
        finalState = {
          status: 'failed',
          message: error.message,
          workspaceDir: workspace,
          downloadsDir,
          resumable: resume.resumable,
          resumeHint: resume.resumable ? 'resumable' : 'retry',
        }
      }
    } finally {
      active = undefined
      resolve()
      if (job.cancelled) {
        if (recoveryPath) {
          publish({
            status: 'failed',
            message: '已取消保存，完整视频仍在 D 盘暂存区，可直接重试或换目录保存。',
            recoveryPath,
            stagedFilePath: recoveryPath,
            workspaceDir: workspace,
            downloadsDir,
            resumeHint: 'staged',
            resumable: false,
          })
        } else {
          const resume = inspectWorkspaceResume(workspace, prepared?.tracks)
          publish({
            status: 'cancelled',
            workspaceDir: workspace,
            downloadsDir,
            resumable: resume.resumable,
            resumeHint: resume.resumable ? 'resumable' : 'retry',
            message: resume.resumable ? '已取消传输，暂存区有已下载数据，可续传。' : '已取消下载，需重试下载。',
          })
        }
      } else {
        publish(finalState)
      }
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
    start: (target, pendingSave) => run(target, pendingSave),
    retrySave: (downloadsDir, explicitPath) => {
      const staged = explicitPath ?? state.recoveryPath
      if (typeof staged !== 'string') return Promise.resolve(false)
      const directory = downloadsDir ?? state.downloadsDir
      if (typeof directory !== 'string' || !path.isAbsolute(directory)) return Promise.resolve(false)
      return run({}, { path: staged, downloadsDir: directory })
    },
    cancel,
    getState: () => ({ ...state }),
    waitForIdle: () => active?.settled ?? Promise.resolve(),
  }
}

module.exports = {
  applyQualityOption,
  buildQualityOptions,
  createVideoDownloadRunner,
  describeMedia,
  parseMediaProbe,
  prepareVideoDownload,
  saveVideo,
  validateVideoDownloadTools: validateConfig,
}
