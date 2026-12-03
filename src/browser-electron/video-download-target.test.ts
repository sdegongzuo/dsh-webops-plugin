import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const { classifyVideoPage, collectXVideoPosts, identifyVideoTarget, matchesPreparedVideo, resolveVideoTarget } =
  createRequire(import.meta.url)('./video-download-target.cjs')

describe('桌面视频下载目标识别', () => {
  it('YouTube 播放页去除列表参数，Shorts 转为同一条点播视频', () => {
    const target = { target: { url: 'https://www.youtube.com/watch?v=abcdefghijk' } }
    expect(resolveVideoTarget('https://www.youtube.com/watch?v=abcdefghijk&list=PL123&t=22')).toEqual(target)
    expect(resolveVideoTarget('https://www.youtube.com/shorts/abcdefghijk?feature=share')).toEqual(target)
    expect(resolveVideoTarget('https://youtu.be/abcdefghijk?si=abc')).toEqual(target)
  })

  it('拒绝相似域名、其他协议、带凭据地址和没有视频 ID 的页面', () => {
    expect(classifyVideoPage('https://youtube.com.invalid/watch?v=abcdefghijk')).toBeUndefined()
    expect(classifyVideoPage('file:///watch?v=abcdefghijk')).toBeUndefined()
    expect(classifyVideoPage('https://example@youtube.com/watch?v=abcdefghijk')).toBeUndefined()
    expect(classifyVideoPage('https://www.youtube.com/playlist?list=PL123')).toBeUndefined()
  })

  it('X 时间线把唯一正在播放的视频定位到帖子，排除其他帖子的暂停视频', () => {
    expect(resolveVideoTarget('https://x.com/home', [
      { href: 'https://x.com/user/status/100', videos: [{ playing: false }] },
      { href: 'https://twitter.com/another/status/200?t=123', videos: [
        { playing: false }, { playing: true, href: 'https://x.com/another/status/200/video/2' },
      ] },
    ])).toEqual({ target: { url: 'https://x.com/i/web/status/200/video/2' } })
  })

  it('X 时间线遇到多个正在播放的帖子或伪造外域快照时提示打开详情', () => {
    expect(resolveVideoTarget('https://x.com/home', [
      { href: 'https://x.com/user/status/100', videos: [{ playing: true }] },
      { href: 'https://x.com/another/status/200', videos: [{ playing: true }] },
    ])).toEqual({ message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。' })
    expect(resolveVideoTarget('https://x.com/home', [
      { href: 'https://third-party.test/user/status/100', videos: [{ playing: true }] },
    ])).toEqual({ message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。' })
  })

  it('X 帖子详情忽略不可见的回复，多个暂停视频的明确附件链接提供选择', () => {
    expect(resolveVideoTarget('https://x.com/user/status/100', [
      { href: 'https://x.com/user/status/100', videos: [
        { playing: false, href: 'https://x.com/user/status/100/video/2' },
        { playing: false, href: 'https://x.com/user/status/100/video/3' },
      ] },
      { href: 'https://x.com/reply/status/200', videos: [{ playing: false, visible: false }] },
    ])).toEqual({ choices: [
      { url: 'https://x.com/i/web/status/100/video/2' },
      { url: 'https://x.com/i/web/status/100/video/3' },
    ] })
  })

  it('X 地址仍是旧帖时，滚到屏幕中央的新视频优先于边缘播放的旧视频', () => {
    const url = 'https://x.com/user/status/100'
    expect(resolveVideoTarget(url, [
      { href: url, videos: [{ playing: true, visible: true, attention: 0.24 }] },
      { href: 'https://x.com/another/status/200', videos: [{ playing: false, visible: true, attention: 0.89 }] },
    ])).toEqual({ target: { url: 'https://x.com/i/web/status/200', requireSingleMedia: true } })
  })

  it('X 明确附件地址也要服从已经切到另一帖的播放器', () => {
    expect(resolveVideoTarget('https://x.com/user/status/100/video/1', [
      { href: 'https://x.com/user/status/100', videos: [{ visible: false }] },
      { href: 'https://x.com/another/status/200', videos: [{ playing: true, visible: true, attention: 0.95 }] },
    ])).toEqual({ target: { url: 'https://x.com/i/web/status/200', requireSingleMedia: true } })
  })

  it('地址栏停在原帖时，画面中的回复视频使用回复自己的附件', () => {
    const replyLink = { href: 'https://x.com/friend/status/300/video/1' }
    const reply = {}
    const parentLink = { href: 'https://x.com/user/status/100/video/1' }
    const parent = {}
    const make = (link: object, root: object, top: number) => ({
      paused: true,
      getBoundingClientRect: () => ({ left: 20, top, right: 400, bottom: top + 180, width: 380, height: 180 }),
      closest: (selector: string) => selector.includes('/video/') ? link : selector.startsWith('article') ? root : null,
      parentElement: null,
    })
    const snapshot = runInNewContext('(' + collectXVideoPosts.toString() + ')()', {
      document: { querySelectorAll: (selector: string) => selector === 'video'
        ? [make(parentLink, parent, -420), make(replyLink, reply, 160)] : [] },
      innerWidth: 1187,
      innerHeight: 723,
      URL,
    })
    expect(resolveVideoTarget('https://x.com/user/status/100', snapshot)).toEqual({
      target: { url: 'https://x.com/i/web/status/300/video/1' },
    })
  })

  it('同一帖子里的多个附件分别保留自己的视频链接', () => {
    const article = {}
    const make = (index: number, top: number) => {
      const link = { href: `https://x.com/user/status/100/video/${index}` }
      return {
        paused: true,
        getBoundingClientRect: () => ({ left: 20, top, right: 400, bottom: top + 160, width: 380, height: 160 }),
        closest: (selector: string) => selector.includes('/video/') ? link : selector.startsWith('article') ? article : null,
        parentElement: null,
      }
    }
    const snapshot = runInNewContext('(' + collectXVideoPosts.toString() + ')()', {
      document: { querySelectorAll: (selector: string) => selector === 'video' ? [make(1, 240), make(2, 400)] : [] },
      innerWidth: 1187,
      innerHeight: 800,
      URL,
    })
    expect(resolveVideoTarget('https://x.com/user/status/100', snapshot)).toEqual({ choices: [
      { url: 'https://x.com/i/web/status/100/video/1' },
      { url: 'https://x.com/i/web/status/100/video/2' },
    ] })
  })

  it('X 引用帖里的独立附件优先于已经滚出屏幕的原帖附件', () => {
    expect(resolveVideoTarget('https://x.com/MunTheShinobi/status/1600009574919962625', [
      { href: 'https://x.com/MunTheShinobi/status/1600009574919962625/video/1', videos: [
        { visible: false, attention: 0, href: 'https://x.com/MunTheShinobi/status/1600009574919962625/video/1' },
      ] },
      { href: 'https://x.com/quoted/status/1744600750422884383/video/1', videos: [
        { visible: true, attention: 0.9, href: 'https://x.com/quoted/status/1744600750422884383/video/1' },
      ] },
    ])).toEqual({ target: { url: 'https://x.com/i/web/status/1744600750422884383/video/1' } })
  })

  it('从真实引用帖的局部结构提取播放器附件，即使 article 没有 tweet 标记', () => {
    const attachment = { href: 'https://x.com/shared/status/1744600750422884383/video/1' }
    const quote = {}
    const video = {
      paused: true,
      getBoundingClientRect: () => ({ left: 212, top: 36, right: 728, bottom: 326, width: 516, height: 290 }),
      closest: (selector: string) => selector.startsWith('article') ? quote : null,
      parentElement: {
        querySelectorAll: (selector: string): object[] => selector === 'video' ? [video] : [attachment],
        parentElement: quote,
      },
    }
    const snapshot = runInNewContext('(' + collectXVideoPosts.toString() + ')()', {
      document: { querySelectorAll: (selector: string) => selector === 'video' ? [video] : [] },
      innerWidth: 1187,
      innerHeight: 723,
      URL,
    })
    expect(resolveVideoTarget('https://x.com/MunTheShinobi/status/1600009574919962625', snapshot)).toEqual({
      target: { url: 'https://x.com/i/web/status/1744600750422884383/video/1' },
    })
  })

  it('引用视频播放时附件链接消失，仍能从最近的文章定位引用帖', () => {
    const permalink = { href: 'https://x.com/shared/status/1744600750422884383', closest: () => quote }
    const quote = { querySelectorAll: (selector: string): object[] => selector.includes('/status/') ? [permalink] : [] }
    const video = {
      paused: false,
      readyState: 4,
      getBoundingClientRect: () => ({ left: 212, top: 229, right: 728, bottom: 519, width: 516, height: 290 }),
      closest: (selector: string) => selector.startsWith('article') ? quote : null,
      parentElement: {
        querySelectorAll: (selector: string): object[] => selector === 'video' ? [video] : [],
        parentElement: quote,
      },
    }
    const snapshot = runInNewContext('(' + collectXVideoPosts.toString() + ')()', {
      document: { querySelectorAll: (selector: string) => selector === 'video' ? [video] : [] },
      innerWidth: 1187,
      innerHeight: 749,
      URL,
    })
    expect(resolveVideoTarget('https://x.com/MunTheShinobi/status/1600009574919962625', snapshot)).toEqual({
      target: { url: 'https://x.com/i/web/status/1744600750422884383', requireSingleMedia: true },
    })
  })

  it('已确认单视频的帖子在附件链接重新出现时保持同一个确认目标', () => {
    const base = 'https://x.com/i/web/status/1744600750422884383'
    const attachment = { url: base + '/video/1' }
    expect(matchesPreparedVideo(attachment, { url: base, verifiedSingleMedia: true })).toBe(true)
    expect(matchesPreparedVideo(attachment, { url: base })).toBe(false)
    expect(matchesPreparedVideo({ url: base + '0/video/1' }, { url: base, verifiedSingleMedia: true })).toBe(false)
  })

  it('X 当前播放器的归属不明确时不会回退到屏幕外的旧帖', () => {
    expect(resolveVideoTarget('https://x.com/user/status/100', [
      { unresolved: true, videos: [{ visible: true, attention: 0.95 }] },
    ])).toEqual({ message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。' })
  })

  it('X 只挂载了一个播放器时要求下载器验证帖子只有一个视频', () => {
    expect(resolveVideoTarget('https://x.com/home', [
      { href: 'https://x.com/user/status/100', videos: [{ playing: true }] },
    ])).toEqual({ target: { url: 'https://x.com/i/web/status/100', requireSingleMedia: true } })
  })

  it('X 多个播放器缺少明确附件链接时不会按挂载顺序猜测，拒绝其他帖子的附件地址', () => {
    expect(resolveVideoTarget('https://x.com/user/status/100', [
      { href: 'https://x.com/user/status/100', videos: [
        { playing: true, href: 'https://x.com/quote/status/200/video/1' }, { playing: false },
      ] },
    ])).toEqual({ message: '这个帖子有多个视频。请打开目标视频详情，再点下载视频。' })
  })

  it('X 明确的视频序号保留在单条帖子链接中', () => {
    expect(resolveVideoTarget('https://x.com/user/status/100/video/2?s=20')).toEqual({
      target: { url: 'https://x.com/i/web/status/100/video/2' },
    })
  })

  it('X DOM 扫描失败时，普通帖子不会回退到地址栏，明确附件仍能定位', async () => {
    const contents = { executeJavaScriptInIsolatedWorld: async () => { throw Error('页面已销毁') } }
    await expect(identifyVideoTarget(contents, 'https://x.com/user/status/100')).resolves.toEqual({
      message: '当前屏幕里没有可识别的 X 视频。请把目标视频滚到画面中央，再点下载视频。',
    })
    await expect(identifyVideoTarget(contents, 'https://x.com/user/status/100/video/2')).resolves.toEqual({
      target: { url: 'https://x.com/i/web/status/100/video/2' },
    })
    await expect(identifyVideoTarget(contents, 'https://x.com/home')).resolves.toEqual({
      message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。',
    })
  })
})
