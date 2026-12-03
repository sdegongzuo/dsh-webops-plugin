const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'])
const X_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])

function parseWebUrl(value) {
  try {
    const url = new URL(value)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.port) return url
  } catch { /* 地址可能是空白页、未加载或站点返回的坏链接。 */ }
  return undefined
}

function xPost(url) {
  if (!url || !X_HOSTS.has(url.hostname)) return undefined
  const match = /^\/(?:i\/web\/status|[\w]{1,32}\/status)\/(\d{1,20})(?:\/video\/([1-9]\d?))?\/?$/u.exec(url.pathname)
  if (!match) return undefined
  return { id: match[1], url: `https://x.com/i/web/status/${match[1]}${match[2] ? `/video/${match[2]}` : ''}`, explicit: Boolean(match[2]) }
}

function classifyVideoPage(value) {
  const url = parseWebUrl(value)
  if (!url) return undefined
  if (YOUTUBE_HOSTS.has(url.hostname)) {
    const id = url.hostname === 'youtu.be'
      ? url.pathname.slice(1)
      : url.pathname === '/watch' ? url.searchParams.get('v') : /^\/shorts\/([^/]+)\/?$/u.exec(url.pathname)?.[1]
    if (typeof id === 'string' && /^[\w-]{11}$/u.test(id)) return { site: 'youtube', url: `https://www.youtube.com/watch?v=${id}` }
  }
  if (X_HOSTS.has(url.hostname)) return { site: 'x', post: xPost(url) }
  return undefined
}

// 此函数在网页的隔离世界运行。只读取播放器与帖子链接，主进程随后独立校验地址。
function collectXVideoPosts() {
  const postRoots = 'article, [data-testid="tweet"]'
  const mediaLinks = 'a[href*="/status/"][href*="/video/"]'

  function postLink(anchor) {
    if (!anchor) return undefined
    try {
      const url = new URL(anchor.href)
      if (!/^(?:www\.|mobile\.)?(?:x\.com|twitter\.com)$/i.test(url.hostname)) return undefined
      const match = url.pathname.match(/\/status\/(\d+)(?:\/video\/([1-9]\d?))?\/?$/)
      return match ? { id: match[1], index: match[2], href: url.origin + url.pathname } : undefined
    } catch { return undefined }
  }

  function attachedVideo(video, root) {
    const wrapping = postLink(video.closest(mediaLinks))
    if (wrapping?.index) return wrapping
    // 引用帖和媒体查看器的播放器可能没有 tweet 标记。只在该播放器附近找独立附件链接。
    let parent = video.parentElement
    for (let depth = 0; parent && parent !== root && depth < 6; depth++, parent = parent.parentElement) {
      if (parent.querySelectorAll('video').length !== 1) break
      const links = new Map()
      for (const anchor of parent.querySelectorAll(mediaLinks)) {
        const item = postLink(anchor)
        if (item?.index) links.set(item.id + '/' + item.index, item)
      }
      if (links.size === 1) return links.values().next().value
      if (links.size > 1) break
    }
    return undefined
  }

  function owningPost(root) {
    if (!root) return undefined
    const links = new Map()
    for (const anchor of root.querySelectorAll('a[href*="/status/"]')) {
      if (anchor.closest(postRoots) !== root) continue
      const post = postLink(anchor)
      if (post && !post.index) links.set(post.id, post)
    }
    // 播放时 X 会移除播放器里的附件链接。此时只采信最近文章里唯一的帖子地址。
    return links.size === 1 ? links.values().next().value : undefined
  }

  const rows = new Map()
  const unresolved = []
  for (const video of document.querySelectorAll('video')) {
    const root = video.closest(postRoots)
    const attachment = attachedVideo(video, root ?? video.closest('[role="dialog"]'))
    const timestamp = !attachment && root && [...root.querySelectorAll('a[href] time')].find(time =>
      time.closest(postRoots) === root && !time.closest('[data-testid="quoteTweet"], [data-testid="quotedTweet"]'))
    const post = attachment ?? postLink(timestamp?.closest('a')) ?? owningPost(root)
    const rect = video.getBoundingClientRect()
    const width = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0))
    const height = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0))
    const area = Math.min(rect.width, innerWidth) * Math.min(rect.height, innerHeight)
    const fraction = area > 0 ? width * height / area : 0
    const visible = fraction >= 0.1 && video.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false
    const center = Math.max(rect.top, 0) + height / 2
    const attention = visible ? fraction * 0.7 + (1 - Math.abs(center - innerHeight / 2) / (innerHeight / 2)) * 0.3 : 0
    const playing = visible && !video.paused && !video.ended && video.readyState >= 2
    const evidence = { playing, visible, attention, href: attachment?.href }
    if (!post) {
      if (visible) unresolved.push(evidence)
      continue
    }
    const group = rows.get(post.id) ?? { href: post.href, videos: new Map() }
    const key = attachment?.index ?? video.closest('[data-testid="videoPlayer"]') ?? video
    const previous = group.videos.get(key)
    if (!previous || attention + Number(playing) * 0.18 > previous.attention + Number(previous.playing) * 0.18) {
      group.videos.set(key, evidence)
    }
    rows.set(post.id, group)
  }
  return [
    ...[...rows.values()].map(row => ({ href: row.href, videos: [...row.videos.values()] })),
    ...(unresolved.length ? [{ unresolved: true, videos: unresolved }] : []),
  ]
}

function priority(video) {
  return (video.attention ?? 0) + (video.playing ? 0.18 : 0)
}

function focusedPost(posts) {
  const ranked = []
  for (const entry of posts) {
    const visible = entry.videos.filter(video => video.visible !== false && (video.playing || video.visible === true))
    if (visible.length) ranked.push({ entry, score: Math.max(...visible.map(priority)) })
  }
  ranked.sort((a, b) => b.score - a.score)
  const first = ranked[0]
  const ambiguous = ranked.length > 1 && first.score - ranked[1].score < 0.16
  return { entry: ambiguous ? undefined : first?.entry, ambiguous, score: first?.score ?? 0 }
}

function resolveVideoTarget(pageUrl, snapshot = []) {
  const page = classifyVideoPage(pageUrl)
  if (!page) return { message: '请打开 YouTube 视频或 X 视频帖子。' }
  if (page.site === 'youtube') return { target: { url: page.url } }

  const posts = new Map()
  let unresolvedScore = 0
  for (const row of Array.isArray(snapshot) ? snapshot : []) {
    if (row?.unresolved === true && Array.isArray(row.videos)) {
      for (const video of row.videos) {
        if (video?.visible === true && Number.isFinite(video.attention)) {
          unresolvedScore = Math.max(unresolvedScore, priority(video))
        }
      }
      continue
    }
    const post = xPost(parseWebUrl(row?.href))
    if (!post || !Array.isArray(row?.videos) || row.videos.length === 0 || row.videos.length > 20) continue
    const videos = row.videos.map(video => {
      const attachment = xPost(parseWebUrl(video?.href))
      return {
        playing: video?.playing === true,
        visible: typeof video?.visible === 'boolean' ? video.visible : undefined,
        attention: Number.isFinite(video?.attention) ? Math.max(0, Math.min(1, video.attention)) : undefined,
        target: attachment?.explicit && attachment.id === post.id ? { url: attachment.url } : undefined,
      }
    })
    const previous = posts.get(post.id)
    if (!previous || Math.max(...videos.map(priority)) > Math.max(...previous.videos.map(priority))) {
      posts.set(post.id, { post, videos })
    }
  }

  const { entry: focused, ambiguous, score } = focusedPost(posts.values())
  if (ambiguous || (unresolvedScore > 0 && unresolvedScore >= score - 0.16)) {
    return { message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。' }
  }
  if (page.post?.explicit && (posts.size === 0 || focused?.post.id === page.post.id)) {
    const activeAttachments = focused?.videos.filter(video => video.playing && video.target) ?? []
    return { target: activeAttachments.length === 1 ? activeAttachments[0].target : { url: page.post.url } }
  }
  const detail = posts.get(page.post?.id)
  const entry = focused ?? (detail?.videos.some(video => video.visible !== false) ? detail : undefined)
  if (!entry) return {
    message: page.post
      ? '当前屏幕里没有可识别的 X 视频。请把目标视频滚到画面中央，再点下载视频。'
      : '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。',
  }

  // X 可能只挂载一个播放器，页面中的顺序无法证明附件序号。无明确附件地址时，请下载器确认帖子只有一个视频。
  const ranked = entry.videos.filter(video => video.visible !== false && (video.playing || video.visible))
    .sort((a, b) => priority(b) - priority(a))
  if (ranked[0]?.target && (ranked.length === 1 || priority(ranked[0]) - priority(ranked[1]) >= 0.16)) {
    return { target: ranked[0].target }
  }
  if (entry.videos.length === 1) return {
    target: entry.videos[0].target ?? { url: entry.post.url, requireSingleMedia: true },
  }
  const choices = entry.videos.map(video => video.target).filter(Boolean)
  if (new Set(choices.map(choice => choice.url)).size === entry.videos.length) return { choices }
  return { message: '这个帖子有多个视频。请打开目标视频详情，再点下载视频。' }
}

function matchesPreparedVideo(target, prepared) {
  if (target.mediaIndex !== prepared.mediaIndex) return false
  if (target.url === prepared.url) return true
  // 原帖已经由下载器核实仅有一个视频。播放器显隐附件链接时仍然是已确认的目标。
  return prepared.verifiedSingleMedia === true && /^https:\/\/x\.com\/i\/web\/status\/\d+$/.test(prepared.url)
    && target.url.replace(/\/video\/[1-9]\d?$/, '') === prepared.url
}

async function identifyVideoTarget(contents, pageUrl) {
  const page = classifyVideoPage(pageUrl)
  if (page?.site !== 'x') return resolveVideoTarget(pageUrl)
  let timer
  try {
    const snapshot = await Promise.race([
      contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(${collectXVideoPosts.toString()})()` }]),
      new Promise(resolve => { timer = setTimeout(resolve, 2500) }),
    ])
    return resolveVideoTarget(pageUrl, snapshot)
  } catch {
    return resolveVideoTarget(pageUrl)
  } finally {
    clearTimeout(timer)
  }
}

module.exports = { classifyVideoPage, collectXVideoPosts, identifyVideoTarget, matchesPreparedVideo, resolveVideoTarget }
