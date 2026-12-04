import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { createVideoDownloadManager } = createRequire(import.meta.url)('./video-download-manager.cjs')
const { describeMedia, saveVideo } = createRequire(import.meta.url)('./video-download-runner.cjs')

function sha256(filePath: string) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function makePrepared(id: string, title: string, downloadsDir: string, extraFormats?: object[]) {
  const url = `https://www.youtube.com/watch?v=${id}`
  const info = {
    id,
    title,
    duration: 60,
    width: 1920,
    height: 1080,
    ext: 'mp4',
    requested_formats: [
      { format_id: '137', ext: 'mp4', width: 1920, height: 1080, vcodec: 'avc1', acodec: 'none', filesize: 10_000_000 },
      { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 1_000_000 },
    ],
    formats: extraFormats ?? [
      { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 1_000_000, protocol: 'https' },
      { format_id: '137', ext: 'mp4', width: 1920, height: 1080, vcodec: 'avc1', acodec: 'none', filesize: 10_000_000, protocol: 'https' },
      { format_id: '136', ext: 'mp4', width: 1280, height: 720, vcodec: 'avc1', acodec: 'none', filesize: 5_000_000, protocol: 'https' },
    ],
  }
  return {
    url,
    requireSingleMedia: false,
    verifiedSingleMedia: false,
    prepared: describeMedia(info, { url }, downloadsDir),
  }
}

describe('视频下载任务管理器（P0/P1/P2）', () => {
  it('P0：制造 A 保存失败、再完成 B，重启后从 A 换目录保存且无新下载请求、A 哈希一致、B 完好', async () => {
    const root = mkdtempSync(join(tmpdir(), 'video-p0-'))
    const app = { getPath: () => root }
    const stagingDir = join(root, 'staging')
    mkdirSync(stagingDir, { recursive: true })
    const blockedDir = join(root, 'blocked-a')
    writeFileSync(blockedDir, 'file-blocks-mkdir')
    const dirB = join(root, 'dir-b')
    const dirA2 = join(root, 'dir-a-recovered')

    let downloadRequests = 0
    const makeRunnerFactory = () => ({ onUpdate }: { onUpdate: (state: Record<string, unknown>) => void }) => {
      let settled = Promise.resolve()
      return {
        start: (target: { prepared?: { mediaId: string; details: { downloadsDir: string } } }, pendingSave?: { path: string; downloadsDir: string }) => {
          settled = (async () => {
            if (pendingSave) {
              onUpdate({ status: 'saving', stagedFilePath: pendingSave.path, downloadsDir: pendingSave.downloadsDir })
              try {
                const filePath = await saveVideo(pendingSave.path, pendingSave.downloadsDir)
                onUpdate({ status: 'completed', filePath, stagedFilePath: pendingSave.path, downloadsDir: pendingSave.downloadsDir, size: readFileSync(filePath).length })
              } catch {
                onUpdate({ status: 'failed', stagedFilePath: pendingSave.path, downloadsDir: pendingSave.downloadsDir, resumeHint: 'staged', message: '无法写入下载文件夹，已在 D 盘保留完整视频。' })
              }
              return
            }
            downloadRequests++
            const mediaId = target.prepared!.mediaId
            const downloadsDir = target.prepared!.details.downloadsDir
            const staged = join(stagingDir, `${mediaId}.mp4`)
            writeFileSync(staged, `payload-bytes-for-${mediaId}`)
            onUpdate({ status: 'downloading', workspaceDir: stagingDir, downloadsDir, progress: 50 })
            onUpdate({ status: 'saving', workspaceDir: stagingDir, stagedFilePath: staged, downloadsDir })
            try {
              const filePath = await saveVideo(staged, downloadsDir)
              onUpdate({ status: 'completed', filePath, workspaceDir: stagingDir, stagedFilePath: staged, downloadsDir, size: readFileSync(filePath).length })
            } catch {
              onUpdate({ status: 'failed', workspaceDir: stagingDir, stagedFilePath: staged, downloadsDir, resumeHint: 'staged', message: '无法写入下载文件夹，已在 D 盘保留完整视频。' })
            }
          })()
          return settled
        },
        cancel: () => false,
        getState: () => ({ status: 'idle' }),
        waitForIdle: () => settled,
      }
    }

    // 首次会话：A 保存失败，B 正常完成
    const first = createVideoDownloadManager({
      app,
      getConfig: async () => ({ downloadsDir: dirB }),
      identifyTarget: async () => ({}),
      createRunner: makeRunnerFactory(),
    })

    const resA = first.enqueueNewTask(makePrepared('aaaaaaaaaaa', '视频 A', blockedDir))
    await first.waitForIdle()
    const resB = first.enqueueNewTask(makePrepared('bbbbbbbbbbb', '视频 B', dirB))
    await first.waitForIdle()

    expect(downloadRequests).toBe(2)
    const taskABefore = first.findTask(resA.taskId)
    const taskBBefore = first.findTask(resB.taskId)
    expect(taskABefore.stage).toBe('failed')
    expect(taskABefore.resumeHint).toBe('staged')
    expect(taskBBefore.stage).toBe('completed')
    const hashAStaged = sha256(taskABefore.stagedFilePath)
    const hashBFile = sha256(taskBBefore.filePath)

    // 模拟重启：全新管理器从持久化文件加载
    downloadRequests = 0
    const restarted = createVideoDownloadManager({
      app,
      getConfig: async () => ({ downloadsDir: dirB }),
      identifyTarget: async () => ({}),
      createRunner: makeRunnerFactory(),
    })

    const panelBeforeRecover = restarted.getPanelState(() => undefined)
    const rowA = panelBeforeRecover.items.find((item: { id: string }) => item.id === resA.taskId)
    const rowB = panelBeforeRecover.items.find((item: { id: string }) => item.id === resB.taskId)
    expect(rowA).toMatchObject({ status: 'failed', hasRecovery: true, canRecover: true, resumeHint: 'staged' })
    expect(rowB).toMatchObject({ status: 'completed', canOpen: true })

    // 从 A 的历史记录换目录保存
    expect(restarted.recoverTaskToDirectory(resA.taskId, dirA2)).toEqual({ ok: true, taskId: resA.taskId })
    await restarted.waitForIdle()

    // 验收核心断言：零新下载请求、A 哈希完全一致、B 记录与文件完好无损
    expect(downloadRequests).toBe(0)
    const taskAAfter = restarted.findTask(resA.taskId)
    const taskBAfter = restarted.findTask(resB.taskId)
    expect(taskAAfter.stage).toBe('completed')
    expect(taskAAfter.downloadsDir).toBe(dirA2)
    expect(sha256(taskAAfter.filePath)).toBe(hashAStaged)
    expect(taskBAfter).toMatchObject({ id: resB.taskId, mediaId: 'bbbbbbbbbbb', stage: 'completed', filePath: taskBBefore.filePath })
    expect(sha256(taskBAfter.filePath)).toBe(hashBFile)
  })

  it('P0：中断传输按暂存区状态明确区分可续传与需重试，续传复用原暂存目录', async () => {
    const root = mkdtempSync(join(tmpdir(), 'video-p0-resume-'))
    const app = { getPath: () => root }
    const wsResumable = join(root, 'ws-partial')
    mkdirSync(join(wsResumable, 'video'), { recursive: true })
    writeFileSync(join(wsResumable, 'video', 'clip.mp4.part'), 'half-downloaded')
    const wsEmpty = join(root, 'ws-empty')
    mkdirSync(wsEmpty, { recursive: true })

    const startedArgs: Array<{ resumeWorkspace: string | undefined; mediaId: string | undefined }> = []
    let failNext = true
    const manager = createVideoDownloadManager({
      app,
      getConfig: async () => ({ downloadsDir: join(root, 'out') }),
      identifyTarget: async () => ({}),
      createRunner: ({ onUpdate }: { onUpdate: (state: Record<string, unknown>) => void }) => ({
        start: async (target: { resumeWorkspace?: string; prepared?: { mediaId?: string } }) => {
          startedArgs.push({ resumeWorkspace: target.resumeWorkspace, mediaId: target.prepared?.mediaId })
          const isResumableTask = target.prepared?.mediaId === 'ccccccccccc'
          if (failNext) {
            onUpdate({
              status: 'failed',
              workspaceDir: isResumableTask ? wsResumable : wsEmpty,
              resumable: isResumableTask,
              resumeHint: isResumableTask ? 'resumable' : 'retry',
              message: isResumableTask ? '传输中断，可续传。' : '下载请求失败，需重试。',
            })
            return
          }
          const outFile = join(root, 'out', `${target.prepared?.mediaId}.mp4`)
          mkdirSync(join(root, 'out'), { recursive: true })
          writeFileSync(outFile, 'completed')
          onUpdate({ status: 'completed', filePath: outFile, size: 9 })
        },
        cancel: () => false,
        getState: () => ({ status: 'idle' }),
        waitForIdle: () => Promise.resolve(),
      }),
    })

    const r1 = manager.enqueueNewTask(makePrepared('ccccccccccc', '可续传视频', join(root, 'out')))
    await manager.waitForIdle()
    const r2 = manager.enqueueNewTask(makePrepared('ddddddddddd', '需重试视频', join(root, 'out')))
    await manager.waitForIdle()

    const items = manager.getPanelState(() => undefined).items
    expect(items.find((i: { id: string }) => i.id === r1.taskId)).toMatchObject({ resumable: true, resumeHint: 'resumable', canRetry: true })
    expect(items.find((i: { id: string }) => i.id === r2.taskId)).toMatchObject({ resumable: false, resumeHint: 'retry', canRetry: true })

    failNext = false
    startedArgs.length = 0
    expect(manager.retryTask(r1.taskId)).toBe(true)
    expect(manager.retryTask(r2.taskId)).toBe(true)
    await manager.waitForIdle()

    expect(startedArgs).toEqual([
      { resumeWorkspace: wsResumable, mediaId: 'ccccccccccc' },
      { resumeWorkspace: undefined, mediaId: 'ddddddddddd' },
    ])
  })

  it('P1 + P2：确认卡即时切换画质，连续确认三条（重复确认同一媒体只入队一次），取消第二条后第一和第三条分别保存到各自目录', async () => {
    const root = mkdtempSync(join(tmpdir(), 'video-p2-'))
    const app = { getPath: () => root }
    const dir1 = join(root, 'dir-1')
    const dir2 = join(root, 'dir-2')
    const dir3 = join(root, 'dir-3')

    let activeUrl = 'https://www.youtube.com/watch?v=11111111111'
    const pageToken = {}
    const getActivePage = () => ({ contents: pageToken, pageUrl: activeUrl, pageTitle: activeUrl })

    const prepareCalls: string[] = []
    let concurrent = 0
    let maxConcurrent = 0
    const executed: Array<{ mediaId: string; qualityId: string; format: string; downloadsDir: string }> = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })

    const manager = createVideoDownloadManager({
      app,
      getConfig: async () => ({ downloadsDir: dir1 }),
      identifyTarget: async (_contents: unknown, url: string) => ({ target: { url } }),
      prepareDownload: async (config: { downloadsDir: string }, target: { url: string }) => {
        prepareCalls.push(target.url)
        const id = new URL(target.url).searchParams.get('v')!
        return makePrepared(id, `视频 ${id}`, config.downloadsDir)
      },
      createRunner: ({ onUpdate }: { onUpdate: (state: Record<string, unknown>) => void }) => {
        let settled = Promise.resolve()
        return {
          start: (target: { prepared: { mediaId: string; format: string; details: { qualityId: string; downloadsDir: string } } }) => {
            settled = (async () => {
              concurrent++
              maxConcurrent = Math.max(maxConcurrent, concurrent)
              const { mediaId, format, details } = target.prepared
              executed.push({ mediaId, qualityId: details.qualityId, format, downloadsDir: details.downloadsDir })
              onUpdate({ status: 'downloading', progress: 25, downloadsDir: details.downloadsDir })
              if (mediaId === '11111111111') await firstGate
              const staged = join(root, `staged-${mediaId}.mp4`)
              writeFileSync(staged, `content-${mediaId}-${format}`)
              const saved = await saveVideo(staged, details.downloadsDir)
              onUpdate({ status: 'completed', filePath: saved, stagedFilePath: staged, downloadsDir: details.downloadsDir, size: readFileSync(saved).length })
              concurrent--
            })()
            return settled
          },
          cancel: () => false,
          getState: () => ({ status: 'idle' }),
          waitForIdle: () => settled,
        }
      },
    })

    // 1. 识别视频 1，切换画质到 720p（不重新探测），设置 dir1 并确认
    await manager.startIdentify(getActivePage)
    expect(prepareCalls).toHaveLength(1)
    expect(manager.selectDraftQuality('136+140')).toBe(true)
    expect(prepareCalls).toHaveLength(1)
    expect(manager.getPanelState(getActivePage).items[0].details).toMatchObject({ resolutionLabel: '720p', size: 6_000_000 })
    manager.setDraftDirectory(dir1)
    const c1 = await manager.confirmDraft(1, getActivePage)
    expect(c1.enqueued).toBe(true)

    // 重复确认视频 1（正在下载中）不应重复入队
    await manager.startIdentify(getActivePage)
    expect(manager.getPanelState(getActivePage).items[0].duplicateInQueue).toBe(true)
    const dup1 = await manager.confirmDraft(1, getActivePage)
    expect(dup1).toEqual({ enqueued: false, duplicateTaskId: c1.taskId })

    // 2. 识别视频 2，设置 dir2 并确认入队
    activeUrl = 'https://www.youtube.com/watch?v=22222222222'
    await manager.startIdentify(getActivePage)
    manager.setDraftDirectory(dir2)
    const c2 = await manager.confirmDraft(1, getActivePage)
    expect(c2.enqueued).toBe(true)

    // 重复确认视频 2（排队中）不应重复入队
    await manager.startIdentify(getActivePage)
    const dup2 = await manager.confirmDraft(1, getActivePage)
    expect(dup2).toEqual({ enqueued: false, duplicateTaskId: c2.taskId })

    // 3. 识别视频 3，设置 dir3 并确认入队
    activeUrl = 'https://www.youtube.com/watch?v=33333333333'
    await manager.startIdentify(getActivePage)
    manager.setDraftDirectory(dir3)
    const c3 = await manager.confirmDraft(1, getActivePage)
    expect(c3.enqueued).toBe(true)

    // 此时队列中有 1 个运行中 + 2 个等待中（2 和 3）
    const beforeCancel = manager.getPanelState(getActivePage)
    expect(beforeCancel.activeCount).toBe(1)
    expect(beforeCancel.queuedCount).toBe(2)

    // 取消等待中的第 2 条
    expect(manager.cancelTask(c2.taskId)).toBe(true)
    const afterCancel = manager.getPanelState(getActivePage)
    expect(afterCancel.queuedCount).toBe(1)
    expect(afterCancel.items.find((i: { id: string }) => i.id === c3.taskId)?.queuePosition).toBe(1)

    // 放行第 1 条，等待全部完成
    releaseFirst()
    await manager.waitForIdle()

    // 严格串行、未下载第 2 条、第 1 和第 3 条分别保存到 dir1 和 dir3
    expect(maxConcurrent).toBe(1)
    expect(executed).toEqual([
      { mediaId: '11111111111', qualityId: '136+140', format: '136+140', downloadsDir: dir1 },
      { mediaId: '33333333333', qualityId: 'auto', format: '137+140', downloadsDir: dir3 },
    ])
    expect(manager.findTask(c1.taskId)).toMatchObject({ stage: 'completed', downloadsDir: dir1 })
    expect(manager.findTask(c2.taskId)).toMatchObject({ stage: 'cancelled' })
    expect(manager.findTask(c3.taskId)).toMatchObject({ stage: 'completed', downloadsDir: dir3 })
    expect(manager.findTask(c1.taskId).filePath.startsWith(dir1)).toBe(true)
    expect(manager.findTask(c3.taskId).filePath.startsWith(dir3)).toBe(true)
  })
})
