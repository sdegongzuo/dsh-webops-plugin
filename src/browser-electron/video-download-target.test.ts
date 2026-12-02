import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { classifyVideoPage, identifyVideoTarget, resolveVideoTarget } = createRequire(import.meta.url)('./video-download-target.cjs')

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

  it('X 帖子详情只考虑对应帖子，多个暂停视频的明确附件链接提供选择', () => {
    expect(resolveVideoTarget('https://x.com/user/status/100', [
      { href: 'https://x.com/user/status/100', videos: [
        { playing: false, href: 'https://x.com/user/status/100/video/2' },
        { playing: false, href: 'https://x.com/user/status/100/video/3' },
      ] },
      { href: 'https://x.com/reply/status/200', videos: [{ playing: true }] },
    ])).toEqual({ choices: [
      { url: 'https://x.com/i/web/status/100/video/2' },
      { url: 'https://x.com/i/web/status/100/video/3' },
    ] })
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

  it('X DOM 扫描失败时，详情可按明确的单视频限制解析，时间线要求打开详情', async () => {
    const contents = { executeJavaScriptInIsolatedWorld: async () => { throw Error('页面已销毁') } }
    await expect(identifyVideoTarget(contents, 'https://x.com/user/status/100')).resolves.toEqual({
      target: { url: 'https://x.com/i/web/status/100', requireSingleMedia: true },
    })
    await expect(identifyVideoTarget(contents, 'https://x.com/home')).resolves.toEqual({
      message: '暂时无法确定时间线上的视频。请打开对应的 X 帖子详情，再点下载视频。',
    })
  })
})
