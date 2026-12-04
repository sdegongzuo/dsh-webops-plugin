const path = require('node:path')
const {
  createTaskId,
  existingDownload,
  inspectTaskRecovery,
  loadVideoDownloadHistory,
  loadVideoDownloadTasks,
  nonEmptyFile,
  rememberVideoDownload,
  sameSavedVideo,
  saveVideoDownloadTasks,
} = require('./video-download-history.cjs')
const {
  applyQualityOption,
  createVideoDownloadRunner,
  prepareVideoDownload,
} = require('./video-download-runner.cjs')
const { matchesPreparedVideo } = require('./video-download-target.cjs')

const DRAFT_ID = '__draft__'
const ACTIVE_STAGES = new Set(['queued', 'preparing', 'downloading', 'merging', 'saving'])
const PLAYABLE_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.ts'])
const MAX_TASKS = 50

function isPlayableFile(filePath) {
  return typeof filePath === 'string' && path.isAbsolute(filePath)
    && PLAYABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

function buildPreparedPayload(task) {
  return {
    mediaId: task.mediaId,
    format: task.format,
    tracks: task.tracks,
    details: {
      title: task.title,
      site: task.site,
      duration: task.duration,
      width: task.width,
      height: task.height,
      fps: task.fps,
      ext: task.ext,
      audio: task.audio,
      downloadsDir: task.downloadsDir,
      sourceUrl: task.url,
      qualityId: task.qualityId,
      qualityLabel: task.qualityLabel,
    },
  }
}

function createVideoDownloadManager({
  app,
  getConfig,
  identifyTarget,
  prepareDownload = prepareVideoDownload,
  createRunner = createVideoDownloadRunner,
  onStateChange = () => {},
}) {
  let tasks = []
  let tasksLoaded = false
  const pendingQueue = []
  let activeTaskId
  let activeLive = {}
  let draft
  let pickingTargetId
  let pumpPromise

  function ensureTasksLoaded() {
    if (tasksLoaded) return
    tasksLoaded = true
    tasks = loadVideoDownloadTasks(app)
  }

  function persistTasks() {
    ensureTasksLoaded()
    tasks = tasks.slice(0, MAX_TASKS)
    try {
      saveVideoDownloadTasks(app, tasks)
    } catch { /* 磁盘写入异常时保持内存态，避免阻断界面更新。 */ }
  }

  function findTask(taskId) {
    ensureTasksLoaded()
    return tasks.find(task => task.id === taskId)
  }

  function findActiveOrQueuedDuplicate(media, excludeTaskId) {
    ensureTasksLoaded()
    return tasks.find(task => task.id !== excludeTaskId && ACTIVE_STAGES.has(task.stage) && sameSavedVideo(task, media))
  }

  function findCompletedMatch(media) {
    ensureTasksLoaded()
    const fromTasks = tasks.find(task => task.stage === 'completed' && sameSavedVideo(task, media))
    if (fromTasks) return fromTasks
    return loadVideoDownloadHistory(app).find(record => sameSavedVideo(record, media))
  }

  function notify() {
    onStateChange()
  }

  const runner = createRunner({
    getConfig,
    onUpdate: state => {
      if (!activeTaskId) return
      const task = findTask(activeTaskId)
      if (!task) return

      const previousStage = task.stage
      const previousWorkspace = task.workspaceDir
      const previousStaged = task.stagedFilePath
      const previousFile = task.filePath
      const previousHint = task.resumeHint

      task.stage = state.status === 'idle' ? task.stage : state.status
      task.updatedAt = Date.now()

      if (typeof state.workspaceDir === 'string' && path.isAbsolute(state.workspaceDir)) {
        task.workspaceDir = state.workspaceDir
      }
      const staged = state.stagedFilePath ?? state.recoveryPath
      if (typeof staged === 'string' && path.isAbsolute(staged)) {
        task.stagedFilePath = staged
      }
      if (typeof state.downloadsDir === 'string' && path.isAbsolute(state.downloadsDir)) {
        task.downloadsDir = state.downloadsDir
      }
      if (typeof state.filePath === 'string' && path.isAbsolute(state.filePath)) {
        task.filePath = state.filePath
      }
      if (typeof state.partialSavePath === 'string' && path.isAbsolute(state.partialSavePath)) {
        task.partialSavePath = state.partialSavePath
      }
      if (typeof state.size === 'number' && Number.isFinite(state.size)) {
        task.size = state.size
      }
      if (state.status === 'completed') {
        delete task.message
        delete task.resumable
        delete task.resumeHint
        delete task.partialSavePath
      } else {
        if (state.message !== undefined) task.message = state.message
        else if (['preparing', 'downloading', 'merging', 'saving'].includes(state.status)) delete task.message
        if (typeof state.resumable === 'boolean') task.resumable = state.resumable
        if (state.resumeHint) task.resumeHint = state.resumeHint
      }

      activeLive = ['preparing', 'downloading', 'merging', 'saving'].includes(state.status)
        ? {
          progress: state.progress,
          speed: state.speed,
          received: state.received,
          total: state.total,
          eta: state.eta,
          tracks: state.tracks,
        }
        : {}

      const shouldPersist = previousStage !== task.stage
        || previousWorkspace !== task.workspaceDir
        || previousStaged !== task.stagedFilePath
        || previousFile !== task.filePath
        || previousHint !== task.resumeHint
        || ['completed', 'failed', 'cancelled'].includes(task.stage)

      if (shouldPersist) persistTasks()

      if (state.status === 'completed' && task.filePath && task.url) {
        try {
          rememberVideoDownload(app, {
            url: task.url,
            filePath: task.filePath,
            title: task.title,
            mediaId: task.mediaId,
            verifiedSingleMedia: task.verifiedSingleMedia,
          })
        } catch { /* 兼容历史写入失败不影响已完成的任务。 */ }
      }
      notify()
    },
  })

  function pumpQueue() {
    if (pumpPromise) return pumpPromise
    pumpPromise = (async () => {
      while (pendingQueue.length > 0) {
        const nextId = pendingQueue.shift()
        const task = findTask(nextId)
        if (!task || task.stage !== 'queued') continue

        activeTaskId = task.id
        activeLive = {}
        const saveOnly = task._saveOnly === true
        const resumeWorkspace = task._resumeWorkspace
        delete task._saveOnly
        delete task._resumeWorkspace

        try {
          if (saveOnly) {
            if (!nonEmptyFile(task.stagedFilePath)) {
              const recovery = inspectTaskRecovery(task)
              task.stage = 'failed'
              task.stagedFilePath = undefined
              task.resumable = recovery.resumable
              task.resumeHint = recovery.hint
              task.message = '暂存区的完整视频已不在原位置，需重试下载。'
              task.updatedAt = Date.now()
              persistTasks()
              notify()
              continue
            }
            await runner.start({}, { path: task.stagedFilePath, downloadsDir: task.downloadsDir })
          } else {
            await runner.start({
              url: task.url,
              mediaIndex: task.mediaIndex,
              requireSingleMedia: false,
              resumeWorkspace,
              prepared: buildPreparedPayload(task),
            })
          }
        } catch (error) {
          const recovery = inspectTaskRecovery(task)
          task.stage = 'failed'
          task.resumable = recovery.resumable
          task.resumeHint = recovery.hint
          task.message = error instanceof Error ? error.message : '无法启动下载任务。'
          task.updatedAt = Date.now()
          persistTasks()
          notify()
        } finally {
          activeTaskId = undefined
          activeLive = {}
          notify()
        }
      }
    })().finally(() => {
      pumpPromise = undefined
      if (pendingQueue.length > 0) void pumpQueue()
    })
    return pumpPromise
  }

  function enqueueNewTask(preparedTarget) {
    ensureTasksLoaded()
    const prepared = applyQualityOption(preparedTarget.prepared, preparedTarget.prepared.selectedQualityId)
    const details = prepared.details
    const media = {
      url: details.sourceUrl,
      mediaId: prepared.mediaId,
      verifiedSingleMedia: preparedTarget.verifiedSingleMedia === true,
    }
    const existing = findActiveOrQueuedDuplicate(media)
    if (existing) {
      return { enqueued: false, duplicateTaskId: existing.id }
    }

    const now = Date.now()
    const task = {
      id: createTaskId(),
      mediaId: prepared.mediaId,
      url: details.sourceUrl,
      ...(preparedTarget.mediaIndex !== undefined ? { mediaIndex: preparedTarget.mediaIndex } : {}),
      ...(preparedTarget.verifiedSingleMedia === true ? { verifiedSingleMedia: true } : {}),
      title: details.title || details.sourceUrl,
      site: details.site,
      qualityId: prepared.selectedQualityId || 'auto',
      qualityLabel: details.qualityLabel,
      format: prepared.format,
      ...(prepared.tracks ? { tracks: prepared.tracks.map(track => ({ ...track })) } : {}),
      ext: details.ext,
      audio: details.audio,
      width: details.width,
      height: details.height,
      fps: details.fps,
      duration: details.duration,
      downloadsDir: details.downloadsDir,
      stage: 'queued',
      createdAt: now,
      updatedAt: now,
    }
    tasks.unshift(task)
    pendingQueue.push(task.id)
    persistTasks()
    notify()
    void pumpQueue()
    return { enqueued: true, taskId: task.id, task }
  }

  function isCurrentDraftPage(currentDraft, pageProvider) {
    if (!currentDraft || !pageProvider) return false
    const current = pageProvider()
    return Boolean(current && current.contents === currentDraft.contents && current.pageUrl === currentDraft.pageUrl)
  }

  async function previewDraftChoice(targetDraft, index, getActivePage) {
    const target = Number.isInteger(index) ? targetDraft?.choices?.[index - 1] : undefined
    if (!target || !isCurrentDraftPage(targetDraft, getActivePage)) return
    targetDraft.controller.abort()
    const controller = new AbortController()
    targetDraft.controller = controller
    targetDraft.selection = index
    targetDraft.checking = false
    targetDraft.prepared = undefined
    targetDraft.existingFile = undefined
    targetDraft.duplicateTaskId = undefined
    targetDraft.status = 'identifying'
    targetDraft.failedStage = undefined
    targetDraft.message = '正在读取视频信息…'
    notify()
    try {
      const prepared = await prepareDownload(await getConfig(), target, controller.signal)
      if (draft !== targetDraft || controller.signal.aborted) return
      if (!isCurrentDraftPage(targetDraft, getActivePage)) {
        throw new Error('网页已切换，请在目标页面重新识别视频。')
      }
      targetDraft.prepared = prepared
      targetDraft.title = prepared.prepared.details.title || targetDraft.pageTitle
      const media = {
        url: prepared.prepared.details.sourceUrl,
        mediaId: prepared.prepared.mediaId,
        verifiedSingleMedia: prepared.verifiedSingleMedia === true,
      }
      const activeDup = findActiveOrQueuedDuplicate(media)
      const known = findCompletedMatch(media)
      const existing = activeDup ? undefined : existingDownload(known)
      targetDraft.existingFile = existing?.existingFile
      targetDraft.duplicateTaskId = activeDup?.id
      const messages = [
        targetDraft.changed ? '当前视频已切换，请重新确认。' : undefined,
        activeDup ? '该视频已在下载队列中，重复确认不会再次入队。' : undefined,
        existing?.message,
      ].filter(Boolean)
      targetDraft.status = 'confirming'
      targetDraft.message = messages.join(' ') || undefined
      targetDraft.changed = false
    } catch (error) {
      if (draft !== targetDraft || controller.signal.aborted) return
      targetDraft.status = 'failed'
      targetDraft.failedStage = 'identify'
      targetDraft.message = error instanceof Error ? error.message : String(error)
    }
    notify()
  }

  async function applyDraftTargets(targetDraft, result, getActivePage) {
    if (draft !== targetDraft) return
    if (!isCurrentDraftPage(targetDraft, getActivePage)) {
      targetDraft.status = 'failed'
      targetDraft.failedStage = 'identify'
      targetDraft.message = '识别期间网页已切换，请在目标页面重新点击下载。'
      notify()
      return
    }
    if (result.target || result.choices) {
      targetDraft.choices = result.choices ?? [result.target]
      await previewDraftChoice(targetDraft, 1, getActivePage)
      return
    }
    targetDraft.status = 'failed'
    targetDraft.failedStage = 'identify'
    targetDraft.message = result.message
    notify()
  }

  async function startIdentify(getActivePage) {
    ensureTasksLoaded()
    if (pickingTargetId === DRAFT_ID) return
    const page = getActivePage()
    if (!page) return
    draft?.controller?.abort()
    const nextDraft = {
      contents: page.contents,
      pageUrl: page.pageUrl,
      pageTitle: page.pageTitle || page.pageUrl,
      title: page.pageTitle || page.pageUrl,
      controller: new AbortController(),
      status: 'identifying',
      message: '正在识别当前视频…',
    }
    draft = nextDraft
    notify()
    const result = await identifyTarget(page.contents, page.pageUrl)
    await applyDraftTargets(nextDraft, result, getActivePage)
  }

  function selectDraftQuality(qualityId) {
    if (!draft?.prepared || draft.checking || pickingTargetId === DRAFT_ID) return false
    if (typeof qualityId !== 'string') return false
    const updated = applyQualityOption(draft.prepared.prepared, qualityId)
    draft.prepared = { ...draft.prepared, prepared: updated }
    notify()
    return true
  }

  function setDraftDirectory(directory, note) {
    if (!draft?.prepared || typeof directory !== 'string' || !path.isAbsolute(directory)) return false
    const normalized = path.normalize(directory)
    draft.prepared = {
      ...draft.prepared,
      prepared: {
        ...draft.prepared.prepared,
        details: {
          ...draft.prepared.prepared.details,
          downloadsDir: normalized,
        },
      },
    }
    if (note !== undefined) draft.message = note || undefined
    notify()
    return true
  }

  async function confirmDraft(index, getActivePage) {
    const targetDraft = draft
    const prepared = targetDraft?.prepared
    if (!prepared || targetDraft.status !== 'confirming' || targetDraft.checking || pickingTargetId === DRAFT_ID) {
      return { enqueued: false }
    }
    if (index !== undefined && index !== targetDraft.selection) return { enqueued: false }
    if (!isCurrentDraftPage(targetDraft, getActivePage)) {
      await startIdentify(getActivePage)
      return { enqueued: false }
    }
    targetDraft.checking = true
    notify()
    const current = await identifyTarget(targetDraft.contents, targetDraft.pageUrl)
    if (draft !== targetDraft || targetDraft.prepared !== prepared) return { enqueued: false }
    targetDraft.checking = false
    if (!isCurrentDraftPage(targetDraft, getActivePage)) {
      await startIdentify(getActivePage)
      return { enqueued: false }
    }
    const choices = current.choices ?? (current.target ? [current.target] : [])
    if (!choices.some(target => matchesPreparedVideo(target, prepared))) {
      targetDraft.changed = true
      await applyDraftTargets(targetDraft, current, getActivePage)
      return { enqueued: false }
    }

    const result = enqueueNewTask(prepared)
    if (!result.enqueued) {
      targetDraft.duplicateTaskId = result.duplicateTaskId
      targetDraft.message = '该视频已在下载队列中，未重复入队。'
      notify()
      return result
    }
    draft = undefined
    notify()
    return result
  }

  function cancelTask(taskId) {
    ensureTasksLoaded()
    if (taskId === DRAFT_ID || (!taskId && draft)) {
      if (!draft) return false
      draft.controller?.abort()
      draft = undefined
      notify()
      return true
    }
    const task = findTask(taskId)
    if (!task) return false
    if (task.stage === 'queued') {
      const idx = pendingQueue.indexOf(task.id)
      if (idx >= 0) pendingQueue.splice(idx, 1)
      delete task._saveOnly
      delete task._resumeWorkspace
      const recovery = inspectTaskRecovery(task)
      task.stage = 'cancelled'
      task.resumable = recovery.resumable
      task.resumeHint = recovery.hint
      task.message = recovery.hasStagedFile
        ? '已取消排队，完整视频仍在暂存区，可直接保存或换目录保存。'
        : '已取消排队等待。'
      task.updatedAt = Date.now()
      persistTasks()
      notify()
      return true
    }
    if (task.id === activeTaskId) {
      return runner.cancel()
    }
    return false
  }

  function retryTask(taskId, getActivePage) {
    ensureTasksLoaded()
    if (taskId === DRAFT_ID) {
      if (!draft) return false
      if (draft.status === 'failed' && draft.failedStage === 'identify' && isCurrentDraftPage(draft, getActivePage)) {
        if (draft.selection && draft.choices?.length) void previewDraftChoice(draft, draft.selection, getActivePage)
        else void startIdentify(getActivePage)
        return true
      }
      return false
    }
    const task = findTask(taskId)
    if (!task || ACTIVE_STAGES.has(task.stage) || task.stage === 'completed') return false
    if (pickingTargetId === task.id) return false

    const recovery = inspectTaskRecovery(task)
    if (recovery.hasStagedFile) {
      task._saveOnly = true
      delete task._resumeWorkspace
      task.stage = 'queued'
      task.resumeHint = 'staged'
      task.resumable = false
      delete task.message
      task.updatedAt = Date.now()
      pendingQueue.push(task.id)
      persistTasks()
      notify()
      void pumpQueue()
      return true
    }

    const media = { url: task.url, mediaId: task.mediaId, verifiedSingleMedia: task.verifiedSingleMedia === true }
    const duplicate = findActiveOrQueuedDuplicate(media, task.id)
    if (duplicate) {
      task.message = '该视频已在下载队列中，未重复入队。'
      task.updatedAt = Date.now()
      persistTasks()
      notify()
      return false
    }

    if (recovery.resumable) {
      task._saveOnly = false
      task._resumeWorkspace = task.workspaceDir
      task.stage = 'queued'
      task.resumeHint = 'resumable'
      task.resumable = true
      task.message = '等待继续下载…'
    } else {
      task._saveOnly = false
      delete task._resumeWorkspace
      delete task.workspaceDir
      delete task.stagedFilePath
      task.stage = 'queued'
      task.resumeHint = 'retry'
      task.resumable = false
      delete task.message
    }
    task.updatedAt = Date.now()
    pendingQueue.push(task.id)
    persistTasks()
    notify()
    void pumpQueue()
    return true
  }

  function recoverTaskToDirectory(taskId, directory) {
    ensureTasksLoaded()
    const task = findTask(taskId)
    if (!task || ACTIVE_STAGES.has(task.stage)) return { ok: false, reason: 'invalid-state' }
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) return { ok: false, reason: 'invalid-directory' }
    if (!nonEmptyFile(task.stagedFilePath)) {
      const recovery = inspectTaskRecovery(task)
      task.stagedFilePath = undefined
      task.resumable = recovery.resumable
      task.resumeHint = recovery.hint
      task.message = '暂存区的完整视频已不在原位置，需重试下载。'
      task.updatedAt = Date.now()
      persistTasks()
      notify()
      return { ok: false, reason: 'missing-staged' }
    }
    task.downloadsDir = path.normalize(directory)
    task._saveOnly = true
    delete task._resumeWorkspace
    task.stage = 'queued'
    task.resumeHint = 'staged'
    task.resumable = false
    delete task.message
    task.updatedAt = Date.now()
    pendingQueue.push(task.id)
    persistTasks()
    notify()
    void pumpQueue()
    return { ok: true, taskId: task.id }
  }

  function setPickingTarget(targetId) {
    pickingTargetId = targetId
    notify()
  }

  function setTaskMessage(taskId, message) {
    if (taskId === DRAFT_ID) {
      if (!draft) return
      draft.message = message
      notify()
      return
    }
    const task = findTask(taskId)
    if (!task) return
    task.message = message
    task.updatedAt = Date.now()
    persistTasks()
    notify()
  }

  function getTaskRow(task, queuePosition) {
    const isRunning = task.id === activeTaskId
    const live = isRunning ? activeLive : {}
    const hasStaged = task.stage !== 'completed' && nonEmptyFile(task.stagedFilePath)
    const resumeHint = task.stage === 'completed'
      ? undefined
      : hasStaged
        ? 'staged'
        : task.resumeHint
    const resumable = task.stage === 'completed'
      ? false
      : hasStaged
        ? false
        : Boolean(task.resumable || resumeHint === 'resumable')
    const canRetry = !ACTIVE_STAGES.has(task.stage) && task.stage !== 'completed'
    const canRecover = !ACTIVE_STAGES.has(task.stage) && hasStaged
    const canCancel = task.stage === 'queued' || (isRunning && task.stage !== 'saving')
    const revealLocation = task.filePath || (hasStaged ? task.stagedFilePath : undefined)
    return {
      id: task.id,
      mediaId: task.mediaId,
      title: task.filePath ? path.basename(task.filePath) : task.title,
      status: task.stage,
      queuePosition,
      message: task.message,
      progress: live.progress,
      speed: live.speed,
      received: live.received,
      total: live.total,
      eta: live.eta,
      tracks: live.tracks,
      size: task.size,
      details: {
        site: task.site,
        duration: task.duration,
        width: task.width,
        height: task.height,
        isVertical: Boolean(task.width && task.height && task.height > task.width),
        resolutionLabel: task.width && task.height && task.height > task.width
          ? `${task.width}×${task.height}`
          : task.height ? `${task.height}p` : undefined,
        fps: task.fps,
        ext: task.ext,
        qualityLabel: task.qualityLabel,
        downloadsDir: task.downloadsDir,
        sourceUrl: task.url,
      },
      resumeHint,
      resumable,
      hasRecovery: hasStaged,
      pickingDirectory: pickingTargetId === task.id,
      canOpen: task.stage === 'completed' && isPlayableFile(task.filePath),
      canReveal: Boolean(revealLocation && path.isAbsolute(revealLocation)),
      canCancel,
      canRetry,
      canRecover,
      canOpenSource: Boolean(task.url),
    }
  }

  function getDraftRow(getActivePage) {
    if (!draft) return undefined
    const prepared = draft.prepared?.prepared
    const details = prepared?.details
    return {
      id: DRAFT_ID,
      isDraft: true,
      title: draft.title || '视频',
      status: draft.status,
      failedStage: draft.failedStage,
      message: draft.message,
      details,
      choices: draft.choices?.map((_, index) => index + 1),
      selection: draft.selection,
      qualityOptions: prepared?.qualityOptions?.map(option => ({
        id: option.id,
        label: option.label,
        isAuto: option.isAuto,
        width: option.width,
        height: option.height,
        isVertical: option.isVertical,
        resolutionLabel: option.resolutionLabel,
        ext: option.ext,
        size: option.size,
        estimatedSize: option.estimatedSize,
      })),
      selectedQualityId: prepared?.selectedQualityId || 'auto',
      checking: Boolean(draft.checking),
      pickingDirectory: pickingTargetId === DRAFT_ID,
      existingFile: Boolean(draft.existingFile),
      duplicateInQueue: Boolean(draft.duplicateTaskId),
      canDismiss: true,
      canCancel: true,
      canOpen: Boolean(draft.existingFile),
      canReveal: false,
      canRetry: draft.status === 'failed' && draft.failedStage === 'identify'
        && isCurrentDraftPage(draft, getActivePage),
      canRecover: false,
      canOpenSource: Boolean(details?.sourceUrl),
    }
  }

  function getPanelState(getActivePage) {
    ensureTasksLoaded()
    const items = []
    const draftRow = getDraftRow(getActivePage)
    if (draftRow) items.push(draftRow)

    const activeTask = activeTaskId ? findTask(activeTaskId) : undefined
    if (activeTask) items.push(getTaskRow(activeTask))

    const queuedIds = new Set()
    let position = 1
    for (const id of pendingQueue) {
      const task = findTask(id)
      if (!task || task.stage !== 'queued' || task.id === activeTaskId) continue
      queuedIds.add(task.id)
      items.push(getTaskRow(task, position++))
    }

    const history = tasks
      .filter(task => task.id !== activeTaskId && !queuedIds.has(task.id))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    for (const task of history) items.push(getTaskRow(task))

    return {
      items,
      activeCount: activeTask ? 1 : 0,
      queuedCount: queuedIds.size,
    }
  }

  function getToolbarState() {
    ensureTasksLoaded()
    const activeTask = activeTaskId ? findTask(activeTaskId) : undefined
    const queuedCount = pendingQueue.filter(id => findTask(id)?.stage === 'queued').length
    const status = draft?.status
      ?? activeTask?.stage
      ?? (queuedCount > 0 ? 'queued' : 'idle')
    return {
      status,
      activeCount: activeTask ? 1 : 0,
      queuedCount,
    }
  }

  function getTaskFileLocation(taskId) {
    if (taskId === DRAFT_ID) return draft?.existingFile
    const task = findTask(taskId)
    if (!task) return undefined
    if (task.filePath) return task.filePath
    if (nonEmptyFile(task.stagedFilePath)) return task.stagedFilePath
    return task.workspaceDir
  }

  function getTaskSourceUrl(taskId) {
    if (taskId === DRAFT_ID) return draft?.prepared?.prepared?.details?.sourceUrl
    return findTask(taskId)?.url
  }

  function getDraft() {
    return draft
  }

  function getTasks() {
    ensureTasksLoaded()
    return tasks.map(task => ({ ...task }))
  }

  async function shutdown() {
    draft?.controller?.abort()
    draft = undefined
    const waiting = pendingQueue.splice(0, pendingQueue.length)
    for (const id of waiting) {
      const task = findTask(id)
      if (!task || task.stage !== 'queued') continue
      delete task._saveOnly
      delete task._resumeWorkspace
      const recovery = inspectTaskRecovery(task)
      task.stage = 'failed'
      task.resumable = recovery.resumable
      task.resumeHint = recovery.hint
      task.message = recovery.hasStagedFile
        ? '退出前尚未完成保存，完整视频仍在暂存区，可直接重试或换目录保存。'
        : '退出前尚未开始下载，需重试下载。'
      task.updatedAt = Date.now()
    }
    runner.cancel()
    await runner.waitForIdle()
    if (pumpPromise) await pumpPromise.catch(() => {})
    persistTasks()
  }

  return {
    DRAFT_ID,
    cancelTask,
    confirmDraft,
    enqueueNewTask,
    findTask,
    getDraft,
    getPanelState,
    getTaskFileLocation,
    getTaskSourceUrl,
    getTasks,
    getToolbarState,
    isPlayableFile,
    previewDraftChoice,
    recoverTaskToDirectory,
    retryTask,
    selectDraftQuality,
    setDraftDirectory,
    setPickingTarget,
    setTaskMessage,
    shutdown,
    startIdentify,
    waitForIdle: async () => {
      await runner.waitForIdle()
      if (pumpPromise) await pumpPromise
    },
  }
}

module.exports = { DRAFT_ID, createVideoDownloadManager }
