const { constants: fsConstants } = require('node:fs')
const { access, mkdir } = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

/**
 * 集中管理视频/文件下载浮层、工具配置向导与目录选择 IPC，降低 host.cjs 主文件体积与状态耦合。
 */
function createVideoDownloadPanelController(deps) {
  const {
    app,
    dialog,
    systemShell,
    getShell,
    getTabBar,
    getDownloadPanel,
    getHistoryController,
    getActiveDownloadPage,
    downloadManager,
    browserDownloads,
    idleController,
    getInputQueue,
    WRITE_HUMAN,
    TAB_BAR_HEIGHT,
    TAB_BAR_FILE,
    DOWNLOAD_PANEL_FILE,
    DRAFT_ID,
    setupPathTitles,
    downloadToolSites,
    classifyVideoPage,
    getVideoDownloadConfig,
    validateVideoDownloadTools,
    readToolSetup,
    configureVideoDownloadTools,
    rememberVideoDownloadDirectory,
    openTab,
    activateTab,
  } = deps

  let downloadPanelOpen = false
  let downloadPanelHeight
  let pickingDirectory = false
  let downloadSetup
  let downloadSetupNotice
  let checkingDownloadTools = false

  function mergedDownloadPanel() {
    const video = downloadManager.getPanelState(getActiveDownloadPage)
    const files = browserDownloads.panelRows()
    const activeFiles = files.filter(row => row.status === 'downloading').length
    return {
      ...video,
      items: [...files, ...video.items],
      activeCount: video.activeCount + activeFiles,
    }
  }

  function layout(bounds) {
    const downloadPanel = getDownloadPanel()
    if (!downloadPanel) return
    const width = Math.min(460, bounds.width - 16)
    const panelState = mergedDownloadPanel()
    const rows = panelState.items.length
    const topItem = panelState.items[0]
    const detailsHeight = topItem?.status === 'confirming' ? 180 : topItem?.status === 'downloading' ? 84 : topItem?.message ? 46 : 0
    const height = Math.min(560, downloadPanelHeight ?? Math.max(168, 68 + rows * 92 + detailsHeight), bounds.height - TAB_BAR_HEIGHT - 8)
    const visible = downloadPanelOpen && width > 0 && height > 0
    downloadPanel.setVisible(visible)
    if (visible) {
      const x = bounds.width - width - 8
      const currentBounds = downloadPanel.getBounds()
      if (currentBounds.x !== x || currentBounds.y !== TAB_BAR_HEIGHT || currentBounds.width !== width || currentBounds.height !== height) {
        downloadPanel.setBounds({ x, y: TAB_BAR_HEIGHT, width, height })
      }
    }
  }

  function sendState() {
    idleController.syncDownloadState()
    const tabBar = getTabBar()
    const downloadPanel = getDownloadPanel()
    const shell = getShell()
    const toolbar = downloadManager.getToolbarState()
    if (tabBar && !tabBar.webContents.isDestroyed()) {
      tabBar.webContents.send('dsh-video-download-state', {
        open: downloadPanelOpen,
        status: toolbar.status,
        activeCount: toolbar.activeCount + browserDownloads.panelRows().filter(row => row.status === 'downloading').length,
        queuedCount: toolbar.queuedCount,
      })
    }
    if (downloadPanel && !downloadPanel.webContents.isDestroyed()) {
      const panelState = mergedDownloadPanel()
      if (downloadPanelOpen && shell && !shell.isDestroyed()) layout(shell.getContentBounds())
      const setup = downloadSetup
      downloadPanel.webContents.send('dsh-video-download-state', {
        ...panelState,
        setup: setup && {
          values: setup.values, locked: setup.locked, pending: Boolean(setup.page),
          busy: setup.busy, message: setup.message, revision: setup.revision,
        },
        setupNotice: downloadSetupNotice,
      })
    }
  }

  function setOpen(open) {
    void getInputQueue().enqueueWindowWrite(() => {
      const shell = getShell()
      const downloadPanel = getDownloadPanel()
      if (shell === undefined || shell.isDestroyed()) return
      if (open) {
        getHistoryController()?.closeHistoryPopover()
        getHistoryController()?.closeSuggest()
      }
      if (downloadPanelOpen !== open) {
        downloadPanelOpen = open
        layout(shell.getContentBounds())
        if (open && downloadPanel) downloadPanel.webContents.focus()
      }
      sendState()
    }, { kind: WRITE_HUMAN })
  }

  function closeIfOpen() {
    if (!downloadPanelOpen) return
    downloadPanelOpen = false
    const shell = getShell()
    if (shell && !shell.isDestroyed()) layout(shell.getContentBounds())
    sendState()
  }

  function reset() {
    downloadPanelOpen = false
    downloadPanelHeight = undefined
    downloadSetup = undefined
    downloadSetupNotice = undefined
  }

  function isDownloadPageCurrent(page) {
    const active = getActiveDownloadPage()
    return Boolean(page && active && active.contents === page.contents && active.pageUrl === page.pageUrl)
  }

  function openVideoDownloadSetup(page, message) {
    if (downloadSetup) return
    downloadSetupNotice = undefined
    try {
      const { values, locked } = readToolSetup(app)
      const hasTools = Boolean(values.ytDlpBin || values.ffmpegBin || values.ffprobeBin || values.tempDir)
      downloadSetup = { values, locked, page, message: hasTools || locked.length ? message : undefined, revision: 0 }
    } catch (error) {
      downloadSetupNotice = `无法读取视频下载配置。请检查配置文件后重试。(${error.message})`
    }
    sendState()
  }

  async function startVideoDownload() {
    setOpen(true)
    if (downloadSetup || checkingDownloadTools) return
    downloadSetupNotice = undefined
    const page = getActiveDownloadPage()
    if (!classifyVideoPage(page?.pageUrl)) return downloadManager.startIdentify(getActiveDownloadPage)
    checkingDownloadTools = true
    try {
      await validateVideoDownloadTools(getVideoDownloadConfig(app))
    } catch (error) {
      if (isDownloadPageCurrent(page)) openVideoDownloadSetup(page, error.message)
      return
    } finally {
      checkingDownloadTools = false
    }
    if (!downloadSetup && isDownloadPageCurrent(page)) await downloadManager.startIdentify(getActiveDownloadPage)
  }

  function updateDownloadSetupValues(setup, values) {
    for (const field of Object.keys(setupPathTitles)) {
      if (!setup.locked.includes(field) && typeof values?.[field] === 'string') {
        setup.values[field] = values[field]
      }
    }
  }

  async function chooseVideoDownloadTool(payload) {
    const shell = getShell()
    const setup = downloadSetup
    const field = payload?.field
    if (!setup || setup.busy || pickingDirectory || typeof field !== 'string' || !Object.hasOwn(setupPathTitles, field)
      || setup.locked.includes(field) || !shell || shell.isDestroyed()) return
    updateDownloadSetupValues(setup, payload.values)
    setup.busy = true
    pickingDirectory = true
    sendState()
    try {
      const chosen = setup.values[field]
      const defaultPath = field === 'jsRuntime' ? /^node:(.+)$/u.exec(chosen)?.[1] : chosen
      const result = await dialog.showOpenDialog(shell, {
        title: setupPathTitles[field],
        defaultPath: defaultPath && path.isAbsolute(defaultPath) ? defaultPath : undefined,
        ...(field === 'tempDir'
          ? { properties: ['openDirectory', 'createDirectory'] }
          : { properties: ['openFile'], filters: [{ name: '可执行文件', extensions: ['exe'] }] }),
      })
      const location = result.filePaths[0]
      if (downloadSetup !== setup || result.canceled || !location || !path.isAbsolute(location)) return
      setup.values[field] = field === 'jsRuntime' ? `node:${location}` : location
      if (field === 'ffmpegBin' && !setup.values.ffprobeBin && !setup.locked.includes('ffprobeBin')) {
        setup.values.ffprobeBin = path.join(path.dirname(location), 'ffprobe.exe')
      }
      setup.message = undefined
    } catch {
      setup.message = '无法打开文件选择窗口，请重试或手动填写路径。'
    } finally {
      pickingDirectory = false
      setup.busy = false
      setup.revision++
      if (downloadSetup === setup && shell && !shell.isDestroyed()) setOpen(true)
    }
  }

  async function saveVideoDownloadSetup(values) {
    const setup = downloadSetup
    if (!setup || setup.busy || pickingDirectory) return
    updateDownloadSetupValues(setup, values)
    setup.busy = true
    setup.message = undefined
    setup.revision++
    sendState()
    try {
      await configureVideoDownloadTools(app, setup.values, async config => {
        await validateVideoDownloadTools(config)
        try {
          await mkdir(config.tempDir, { recursive: true })
          await access(config.tempDir, fsConstants.W_OK)
        } catch {
          throw Error('暂存目录不可写，请选择 D 盘上有写入权限的目录。')
        }
      })
    } catch (error) {
      setup.busy = false
      setup.message = error.message
      if (downloadSetup === setup) sendState()
      return
    }
    if (downloadSetup !== setup) return
    downloadSetup = undefined
    if (setup.page && !isDownloadPageCurrent(setup.page)) {
      downloadSetupNotice = '下载配置已保存。网页已切换，请在目标视频页重新点击下载。'
    }
    sendState()
    if (setup.page && isDownloadPageCurrent(setup.page)) await downloadManager.startIdentify(getActiveDownloadPage)
  }

  function openVideoSource(taskId) {
    const rawUrl = downloadManager.getTaskSourceUrl(taskId ?? DRAFT_ID)
    const page = classifyVideoPage(rawUrl)
    const sourceUrl = page?.site === 'youtube' ? page.url : page?.site === 'x' && page.post ? page.post.url : undefined
    if (!sourceUrl) return
    const entry = openTab(sourceUrl, undefined, { foreground: false, announce: true, holder: 'human', humanForeground: true })
    activateTab(entry.id)
  }

  async function chooseRecoveryDirectory(taskId) {
    const shell = getShell()
    if (pickingDirectory || typeof taskId !== 'string' || !shell || shell.isDestroyed()) return
    const task = downloadManager.findTask(taskId)
    if (!task || !task.stagedFilePath) return
    pickingDirectory = true
    downloadManager.setPickingTarget(taskId)
    try {
      const result = await dialog.showOpenDialog(shell, {
        title: '选择另一个目录保存视频',
        buttonLabel: '保存到这里',
        defaultPath: typeof task.downloadsDir === 'string' ? task.downloadsDir : undefined,
        properties: ['openDirectory', 'createDirectory'],
      })
      const directory = result.filePaths[0]
      if (result.canceled || !directory || !path.isAbsolute(directory)) return
      const normalized = path.normalize(directory)
      try { rememberVideoDownloadDirectory(app, normalized) } catch { }
      downloadManager.recoverTaskToDirectory(taskId, normalized)
    } catch {
      downloadManager.setTaskMessage(taskId, '无法打开文件夹选择窗口。完整视频仍在 D 盘。')
    } finally {
      pickingDirectory = false
      downloadManager.setPickingTarget(undefined)
      if (shell && !shell.isDestroyed()) setOpen(true)
    }
  }

  async function chooseVideoDownloadDirectory() {
    const shell = getShell()
    const currentDraft = downloadManager.getDraft()
    const prepared = currentDraft?.prepared
    if (!prepared || pickingDirectory || currentDraft.checking || !shell || shell.isDestroyed()) return
    pickingDirectory = true
    downloadManager.setPickingTarget(DRAFT_ID)
    try {
      const result = await dialog.showOpenDialog(shell, {
        title: '选择视频保存位置',
        buttonLabel: '选择文件夹',
        defaultPath: prepared.prepared.details.downloadsDir,
        properties: ['openDirectory', 'createDirectory'],
      })
      const directory = result.filePaths[0]
      if (downloadManager.getDraft() !== currentDraft || currentDraft.prepared !== prepared
        || result.canceled || !directory || !path.isAbsolute(directory)) return
      try {
        rememberVideoDownloadDirectory(app, directory)
        downloadManager.setDraftDirectory(directory, '')
      } catch {
        downloadManager.setDraftDirectory(directory, '保存位置已更改，本次下载有效。无法记住该目录。')
      }
    } catch {
      if (downloadManager.getDraft() === currentDraft) {
        downloadManager.setTaskMessage(DRAFT_ID, '无法打开文件夹选择窗口，请重试。')
      }
    } finally {
      pickingDirectory = false
      downloadManager.setPickingTarget(undefined)
      if (downloadManager.getDraft() === currentDraft && shell && !shell.isDestroyed()) setOpen(true)
    }
  }

  function reportOpenDownloadFailure(id) {
    downloadManager.setTaskMessage(id, '无法打开视频。请在所在文件夹中检查文件或系统播放器。')
  }

  function handleIpc(event, action, payload) {
    const toolbarAction = action === 'start' || action === 'toggle'
    const source = toolbarAction ? getTabBar() : getDownloadPanel()
    const file = toolbarAction ? TAB_BAR_FILE : DOWNLOAD_PANEL_FILE
    if (!source || event.sender !== source.webContents || event.senderFrame !== event.sender.mainFrame
      || event.senderFrame?.url !== pathToFileURL(file).href) return
    if (action === 'start') {
      void startVideoDownload()
    }
    else if (action === 'toggle') setOpen(!downloadPanelOpen)
    else if (action === 'hide') setOpen(false)
    else if (action === 'open-setup') openVideoDownloadSetup()
    else if (action === 'close-setup' && !downloadSetup?.busy) {
      downloadSetup = undefined
      sendState()
    }
    else if (action === 'choose-setup-path') void chooseVideoDownloadTool(payload)
    else if (action === 'save-setup') void saveVideoDownloadSetup(payload)
    else if (action === 'download-tool-site' && typeof payload === 'string' && Object.hasOwn(downloadToolSites, payload)) {
      void systemShell.openExternal(downloadToolSites[payload]).catch(() => {
        if (!downloadSetup) return
        downloadSetup.message = '无法打开工具下载页面，请检查默认浏览器。'
        sendState()
      })
    }
    else if (action === 'panel-size') {
      if (!Number.isInteger(payload) || payload < 50 || payload > 10000) return
      const height = Math.min(payload, 560)
      if (downloadPanelHeight === height) return
      downloadPanelHeight = height
      const shell = getShell()
      if (downloadPanelOpen && shell && !shell.isDestroyed()) layout(shell.getContentBounds())
    }
    else if (action === 'preview' && !pickingDirectory) {
      void downloadManager.previewDraftChoice(downloadManager.getDraft(), payload, getActiveDownloadPage)
    }
    else if (action === 'select-quality' && !pickingDirectory) {
      downloadManager.selectDraftQuality(payload)
    }
    else if (action === 'confirm') void downloadManager.confirmDraft(payload, getActiveDownloadPage)
    else if (action === 'open-existing') {
      const location = downloadManager.getTaskFileLocation(DRAFT_ID)
      if (typeof location === 'string' && path.isAbsolute(location)) {
        void systemShell.openPath(location).then(error => {
          if (error) reportOpenDownloadFailure(DRAFT_ID)
        }, () => reportOpenDownloadFailure(DRAFT_ID))
      }
    }
    else if (action === 'choose-directory') void chooseVideoDownloadDirectory()
    else if (action === 'choose-recovery-directory') void chooseRecoveryDirectory(payload)
    else if (action === 'open-source') openVideoSource(payload)
    else if (action === 'cancel') {
      if (typeof payload === 'string' && payload.startsWith('file-')) browserDownloads.cancelLocal(payload)
      else downloadManager.cancelTask(payload)
      sendState()
    }
    else if (action === 'retry') downloadManager.retryTask(payload, getActiveDownloadPage)
    else if (action === 'reveal' || action === 'open-file') {
      const fileLocation = typeof payload === 'string' && payload.startsWith('file-') ? browserDownloads.location(payload) : undefined
      const location = fileLocation ?? downloadManager.getTaskFileLocation(payload)
      if (action === 'open-file' && downloadManager.isPlayableFile(location)) {
        void systemShell.openPath(location).then(error => {
          if (error) reportOpenDownloadFailure(payload)
        }, () => reportOpenDownloadFailure(payload))
      } else if (action === 'reveal' && typeof location === 'string' && path.isAbsolute(location)) {
        systemShell.showItemInFolder(location)
      }
    }
  }

  return {
    isOpen: () => downloadPanelOpen,
    layout,
    sendState,
    setOpen,
    closeIfOpen,
    reset,
    handleIpc,
  }
}

module.exports = { createVideoDownloadPanelController }
