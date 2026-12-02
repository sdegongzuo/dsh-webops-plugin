const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'])
const X_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])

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
  const rows = []
  for (const tweet of document.querySelectorAll('[data-testid="tweet"]')) {
    const timestamp = [...tweet.querySelectorAll('a[href] time')].find(time =>
      time.closest('[data-testid="tweet"]') === tweet && !time.closest('[data-testid="quoteTweet"], [data-testid="quotedTweet"]'))
    if (!timestamp) continue
    const players = new Map()
    for (const video of tweet.querySelectorAll('video')) {
      if (video.closest('[data-testid="tweet"]') !== tweet || video.closest('[data-testid="quoteTweet"], [data-testid="quotedTweet"]')) continue
      const player = video.closest('[data-testid="videoPlayer"]') ?? video
      const rect = video.getBoundingClientRect()
      const visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
      const playing = visible && !video.paused && !video.ended && video.readyState >= 2
      const previous = players.get(player)
      const link = video.closest('a[href]') ?? player.querySelector('a[href*="/video/"]')
      players.set(player, { playing: playing || previous?.playing === true, href: link?.href ?? previous?.href })
    }
    if (players.size > 0) rows.push({ href: timestamp.closest('a').href, videos: [...players.values()] })
  }
  return rows
}

function resolveVideoTarget(pageUrl, snapshot = []) {
  const page = classifyVideoPage(pageUrl)
  if (!page) return { message: '请打开 YouTube 视频或 X 视频帖子。' }
  if (page.site === 'youtube') return { target: { url: page.url } }
  if (page.post?.explicit) return { target: { url: page.post.url } }

  const posts = new Map()
  for (const row of Array.isArray(snapshot) ? snapshot : []) {
    const post = xPost(parseWebUrl(row?.href))
    if (!post || !Array.isArray(row?.videos) || row.videos.length === 0 || row.videos.length > 20) continue
    const videos = row.videos.map(video => {
      const attachment = xPost(parseWebUrl(video?.href))
      return {
        playing: video?.playing === true,
        target: attachment?.explicit && attachment.id === post.id ? { url: attachment.url } : undefined,
      }
    })
    const previous = posts.get(post.id)
    if (!previous || (!previous.videos.some(video => video.playing) && videos.some(video => video.playing))) {
      posts.set(post.id, { post, videos })
    }
  }

  const detail = posts.get(page.post?.id)
  const playingPosts = [...posts.values()].filter(entry => entry.videos.some(video => video.playing))
  const entry = page.post ? detail : playingPosts.length === 1 ? playingPosts[0] : undefined
  if (!entry) return page.post
    ? { target: { url: page.post.url, requireSingleMedia: true } }
    : { message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。' }

  // X 可能只挂载一个播放器，页面中的顺序无法证明附件序号。无明确附件地址时，请下载器确认帖子只有一个视频。
  const active = entry.videos.filter(video => video.playing)
  if (active.length === 1 && active[0].target) return { target: active[0].target }
  if (entry.videos.length === 1) return {
    target: entry.videos[0].target ?? { url: entry.post.url, requireSingleMedia: true },
  }
  const choices = entry.videos.map(video => video.target).filter(Boolean)
  if (new Set(choices.map(choice => choice.url)).size === entry.videos.length) return { choices }
  return { message: '这个帖子有多个视频。请打开目标视频详情，再点下载视频。' }
}

async function identifyVideoTarget(contents, pageUrl) {
  const page = classifyVideoPage(pageUrl)
  if (page?.site !== 'x' || page.post?.explicit) return resolveVideoTarget(pageUrl)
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

module.exports = { classifyVideoPage, identifyVideoTarget, resolveVideoTarget }
