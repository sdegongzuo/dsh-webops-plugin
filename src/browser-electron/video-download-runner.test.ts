import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { createVideoDownloadRunner, describeMedia, parseMediaProbe, saveVideo } = createRequire(import.meta.url)('./video-download-runner.cjs')

describe('视频预检', () => {
  it('保留单条媒体的音视频轨道，拒绝把多条探测结果当成一条', () => {
    const video = { id: 'short', title: '标题\n第二行', vcodec: 'avc1.64001f' }
    const tracks = [{ format_id: '137', acodec: 'none' }, { format_id: '140', vcodec: 'none' }]
    const single = JSON.stringify({ media: video, requested_formats: tracks })
    expect(parseMediaProbe(single + '\r\n')).toEqual({ ...video, requested_formats: tracks })
    const another = JSON.stringify({ media: { id: 'other' }, requested_formats: [] })
    expect(() => parseMediaProbe(single + '\r\n' + another)).toThrow('无法确认具体视频')
    expect(() => parseMediaProbe(JSON.stringify({ media: { ...video, is_live: true } }))).toThrow('尚未形成点播视频')
  })
})

describe('视频保存与恢复', () => {
  it('确认信息使用选中视频的归属地址，同名保存保留原文件', async () => {
    const described = describeMedia(
      { id: '1744600643245899776', title: '引用视频', ext: 'mp4', acodec: 'mp4a.40.2' },
      { url: 'https://x.com/i/web/status/1744600750422884383/video/1' },
      'D:\\downloads',
    )
    expect(described.details.sourceUrl).toBe('https://x.com/i/web/status/1744600750422884383/video/1')
    expect(described.details.site).toBe('X')

    const root = mkdtempSync(join(tmpdir(), 'video-save-'))
    const source = join(root, 'clip.mp4')
    writeFileSync(source, 'complete-video')
    const directory = join(root, 'downloads')
    const first = await saveVideo(source, directory)
    const second = await saveVideo(source, directory)
    expect(first).not.toBe(second)
    expect(readFileSync(first, 'utf8')).toBe('complete-video')
    expect(readFileSync(second, 'utf8')).toBe('complete-video')
    expect(statSync(source).isFile()).toBe(true)
  })

  it('保存失败后换目录只复制 D 盘上的完整文件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'video-recover-'))
    const source = join(root, 'kept.mp4')
    writeFileSync(source, 'kept-on-d')
    const blocked = join(root, 'blocked')
    writeFileSync(blocked, 'not-a-directory')
    const updates: string[] = []
    const runner = createVideoDownloadRunner({
      getConfig: async () => ({
        ytDlpBin: join(root, 'missing-yt-dlp.exe'),
        ffmpegBin: join(root, 'missing-ffmpeg.exe'),
        ffprobeBin: join(root, 'missing-ffprobe.exe'),
        tempDir: root,
        downloadsDir: blocked,
      }),
      onUpdate: (state: { status: string }) => { updates.push(state.status) },
      recovered: { path: source, downloadsDir: blocked },
    })

    expect(await runner.retrySave(blocked)).toBe(true)
    expect(runner.getState()).toMatchObject({
      status: 'failed',
      recoveryPath: source,
      message: '无法写入下载文件夹，已在 D 盘保留完整视频。',
    })
    expect(statSync(source).isFile()).toBe(true)

    const other = join(root, 'other')
    expect(await runner.retrySave(other)).toBe(true)
    const saved = runner.getState()
    expect(saved.status).toBe('completed')
    expect(readFileSync(saved.filePath, 'utf8')).toBe('kept-on-d')
    expect(readFileSync(source, 'utf8')).toBe('kept-on-d')
    expect(updates).not.toContain('preparing')
    expect(updates).not.toContain('downloading')
    expect(updates).not.toContain('merging')
  })
})
