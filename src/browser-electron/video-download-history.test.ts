import { mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { existingDownload, loadVideoDownloadHistory, rememberVideoDownload, sameSavedVideo } =
  createRequire(import.meta.url)('./video-download-history.cjs')

describe('视频下载记录', () => {
  it('记住完成后的文件，移走后提示，重启后仍能读回', () => {
    const root = mkdtempSync(join(tmpdir(), 'video-history-'))
    const app = { getPath: () => root }
    const file = join(root, 'clip.mp4')
    writeFileSync(file, 'video')
    const url = 'https://x.com/i/web/status/1744600750422884383/video/1'
    rememberVideoDownload(app, { url, filePath: file, title: '引用视频' })
    expect(existingDownload(loadVideoDownloadHistory(app)[0])).toEqual({
      existingFile: file,
      message: '这个视频已下载过。可以打开现有文件，或明确重新下载。',
    })
    const moved = join(root, 'moved.mp4')
    renameSync(file, moved)
    expect(existingDownload({ url, filePath: file })).toEqual({ message: '原先的文件已不在保存位置。' })
    expect(loadVideoDownloadHistory(app)).toEqual([{ url, filePath: file, title: '引用视频' }])
  })

  it('按媒体 ID 区分附件，旧记录只在 URL 一致或已核实单视频时匹配', () => {
    const saved = 'https://x.com/i/web/status/1744600750422884383/video/1'
    const post = 'https://x.com/i/web/status/1744600750422884383'
    const media = { url: post, mediaId: '1744600643245899776' }
    expect(sameSavedVideo({ url: saved, mediaId: media.mediaId }, media)).toBe(true)
    expect(sameSavedVideo({ url: post, mediaId: 'other' }, media)).toBe(false)
    expect(sameSavedVideo({ url: saved }, media)).toBe(false)
    expect(sameSavedVideo({ url: saved }, { ...media, verifiedSingleMedia: true })).toBe(true)
    expect(sameSavedVideo({ url: post }, { ...media, url: saved })).toBe(false)
    expect(sameSavedVideo({ url: saved }, { ...media, url: saved })).toBe(true)
    expect(sameSavedVideo({ url: saved, mediaId: media.mediaId }, { ...media, url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' })).toBe(false)
  })
})
