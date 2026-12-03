import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const {
  applyQualityOption,
  createVideoDownloadRunner,
  describeMedia,
  parseMediaProbe,
  saveVideo,
} = createRequire(import.meta.url)('./video-download-runner.cjs')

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

  it('保留自动推荐并枚举真实画质与格式，切换档位即时更新体积，竖屏显示实际尺寸', () => {
    const ytInfo = {
      id: 'dQw4w9WgXcQ',
      title: '多画质样本',
      duration: 120,
      width: 1920,
      height: 1080,
      ext: 'mp4',
      requested_formats: [
        { format_id: '137', ext: 'mp4', width: 1920, height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', filesize: 20_000_000 },
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 2_000_000 },
      ],
      formats: [
        { format_id: 'sb0', ext: 'mhtml', protocol: 'mhtml', vcodec: 'none', acodec: 'none' },
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 2_000_000, protocol: 'https' },
        { format_id: '251', ext: 'webm', vcodec: 'none', acodec: 'opus', abr: 160, filesize: 2_400_000, protocol: 'https' },
        { format_id: '137', ext: 'mp4', width: 1920, height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', filesize: 20_000_000, protocol: 'https' },
        { format_id: '248', ext: 'webm', width: 1920, height: 1080, fps: 30, vcodec: 'vp9', acodec: 'none', filesize: 15_000_000, protocol: 'https' },
        { format_id: '136', ext: 'mp4', width: 1280, height: 720, fps: 30, vcodec: 'avc1.4d401f', acodec: 'none', filesize: 10_000_000, protocol: 'https' },
        { format_id: '18', ext: 'mp4', width: 640, height: 360, fps: 30, vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', filesize_approx: 5_000_000, protocol: 'https' },
      ],
    }

    const described = describeMedia(ytInfo, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, 'D:\\downloads')
    expect(described.selectedQualityId).toBe('auto')
    expect(described.qualityOptions[0]).toMatchObject({
      id: 'auto', isAuto: true, width: 1920, height: 1080, resolutionLabel: '1080p', ext: 'mp4', size: 22_000_000, estimatedSize: false,
    })
    expect(described.qualityOptions.map((o: { id: string }) => o.id)).toEqual(['auto', '248+251', '136+140', '18'])

    const picked720 = applyQualityOption(described, '136+140')
    expect(picked720.details).toMatchObject({
      width: 1280, height: 720, resolutionLabel: '720p', ext: 'mp4', size: 12_000_000, estimatedSize: false, parallel: true, audio: true,
    })
    expect(picked720.tracks).toEqual([
      { id: '136', kind: 'video', total: 10_000_000 },
      { id: '140', kind: 'audio', total: 2_000_000 },
    ])

    const picked360 = applyQualityOption(described, '18')
    expect(picked360.details).toMatchObject({
      width: 640, height: 360, resolutionLabel: '360p', ext: 'mp4', size: 5_000_000, estimatedSize: true, parallel: false, audio: true,
    })
    expect(picked360.tracks).toBeUndefined()
    expect(picked360.format).toBe('18')

    // 竖屏 Shorts 显示实际宽×高（如 1080×1920），而非 1920p
    const shortsInfo = {
      id: '-62C9R_41Sc',
      title: '竖屏 Shorts',
      duration: 39,
      width: 1080,
      height: 1920,
      ext: 'mp4',
      requested_formats: [
        { format_id: '137', ext: 'mp4', width: 1080, height: 1920, fps: 30, vcodec: 'avc1.640028', acodec: 'none', filesize: 16_000_000 },
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 700_000 },
      ],
      formats: [
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 700_000, protocol: 'https' },
        { format_id: '137', ext: 'mp4', width: 1080, height: 1920, fps: 30, vcodec: 'avc1.640028', acodec: 'none', filesize: 16_000_000, protocol: 'https' },
        { format_id: '136', ext: 'mp4', width: 720, height: 1280, fps: 30, vcodec: 'avc1.4d401f', acodec: 'none', filesize: 8_000_000, protocol: 'https' },
      ],
    }
    const shorts = describeMedia(shortsInfo, { url: 'https://www.youtube.com/watch?v=-62C9R_41Sc' }, 'D:\\downloads')
    expect(shorts.details).toMatchObject({ isVertical: true, width: 1080, height: 1920, resolutionLabel: '1080×1920' })
    expect(shorts.qualityOptions[0].label).toContain('1080×1920')
    expect(shorts.qualityOptions[0].label).not.toContain('1920p')
    const shorts720 = applyQualityOption(shorts, '136+140')
    expect(shorts720.details).toMatchObject({ isVertical: true, width: 720, height: 1280, resolutionLabel: '720×1280', size: 8_700_000 })

    // 只有一档可用画质的 X 视频直接保留自动推荐单档，可直接确认
    const xSingleInfo = {
      id: '1744600643245899776',
      title: '单档 X 视频',
      duration: 20,
      width: 1280,
      height: 720,
      ext: 'mp4',
      format_id: 'http-2176',
      filesize_approx: 5_440_000,
      requested_formats: [],
      formats: [
        { format_id: 'http-2176', ext: 'mp4', width: 1280, height: 720, filesize_approx: 5_440_000, tbr: 2176, protocol: 'https' },
      ],
    }
    const xSingle = describeMedia(xSingleInfo, { url: 'https://x.com/i/web/status/1744600750422884383/video/1' }, 'D:\\downloads')
    expect(xSingle.qualityOptions).toHaveLength(1)
    expect(xSingle.qualityOptions[0]).toMatchObject({ id: 'auto', isAuto: true, resolutionLabel: '720p', format: 'http-2176' })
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
