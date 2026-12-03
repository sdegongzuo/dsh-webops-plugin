import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const {
  createTaskId,
  existingDownload,
  inspectTaskRecovery,
  loadVideoDownloadHistory,
  loadVideoDownloadTasks,
  rememberVideoDownload,
  sameSavedVideo,
  saveVideoDownloadTasks,
} = createRequire(import.meta.url)('./video-download-history.cjs')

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

  it('持久化每条任务的 ID、媒体 ID、阶段和文件位置，并在重启后区分暂存可保存、可续传与需重试', () => {
    const root = mkdtempSync(join(tmpdir(), 'video-tasks-'))
    const app = { getPath: () => root }

    // 1. 完整文件留在暂存区的任务 A
    const stagedA = join(root, 'staged-a.mp4')
    writeFileSync(stagedA, 'complete-video-a')
    // 2. 已完成的任务 B
    const savedB = join(root, 'saved-b.mp4')
    writeFileSync(savedB, 'complete-video-b')
    // 3. 中断且暂存区有 .part 分片的任务 C（可续传）
    const wsC = join(root, 'ws-c')
    mkdirSync(join(wsC, 'video'), { recursive: true })
    writeFileSync(join(wsC, 'video', 'clip.mp4.part'), 'partial-bytes')
    // 4. 中断且暂存区为空的任务 D（需重试）
    const wsD = join(root, 'ws-d')
    mkdirSync(wsD, { recursive: true })

    const idA = createTaskId()
    const idB = createTaskId()
    const idC = createTaskId()
    const idD = createTaskId()

    saveVideoDownloadTasks(app, [
      {
        id: idB, mediaId: 'media-b', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
        title: '视频 B', stage: 'completed', filePath: savedB, downloadsDir: root, size: 16,
      },
      {
        id: idA, mediaId: 'media-a', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
        title: '视频 A', stage: 'saving', stagedFilePath: stagedA, downloadsDir: join(root, 'bad'),
      },
      {
        id: idC, mediaId: 'media-c', url: 'https://www.youtube.com/watch?v=ccccccccccc',
        title: '视频 C', stage: 'downloading', workspaceDir: wsC,
        tracks: [{ id: '137', kind: 'video' }, { id: '140', kind: 'audio' }],
      },
      {
        id: idD, mediaId: 'media-d', url: 'https://www.youtube.com/watch?v=ddddddddddd',
        title: '视频 D', stage: 'downloading', workspaceDir: wsD,
      },
    ])

    const reloaded = loadVideoDownloadTasks(app)
    const byId = new Map(reloaded.map((t: { id: string }) => [t.id, t]))

    expect(byId.get(idB)).toMatchObject({ id: idB, mediaId: 'media-b', stage: 'completed', filePath: savedB })
    expect(byId.get(idA)).toMatchObject({
      id: idA, mediaId: 'media-a', stage: 'failed', stagedFilePath: stagedA, resumeHint: 'staged', resumable: false,
    })
    expect(byId.get(idC)).toMatchObject({
      id: idC, mediaId: 'media-c', stage: 'failed', workspaceDir: wsC, resumeHint: 'resumable', resumable: true,
    })
    expect(byId.get(idD)).toMatchObject({
      id: idD, mediaId: 'media-d', stage: 'failed', workspaceDir: wsD, resumeHint: 'retry', resumable: false,
    })

    // 若暂存文件被移走，恢复检查应立即降级为需重试
    renameSync(stagedA, join(root, 'staged-a-moved.mp4'))
    expect(inspectTaskRecovery(byId.get(idA))).toMatchObject({ hint: 'retry', hasStagedFile: false, resumable: false })
  })
})
