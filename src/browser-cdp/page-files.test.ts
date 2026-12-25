import { describe, expect, it } from 'vitest'
import { BrowserError } from '../browser/types.ts'
import { sendDownload, setPageFiles, type PageFileCommand } from './page-files.ts'

function page(facts: Record<string, unknown>, options?: { nodeName?: string; length?: number; fail?: string; entries?: PageFileCommand['entries'] extends () => infer T ? T : never }): {
  command: PageFileCommand
  methods: string[]
  files: unknown
  addressed: unknown
} {
  const methods: string[] = []
  let files: unknown
  let addressed: unknown
  const command: PageFileCommand = {
    async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      methods.push(method)
      if (options?.fail !== undefined && method === 'DOM.setFileInputFiles') throw new Error(options.fail)
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params?.['functionDeclaration'] ?? '')
        if (fn.includes('__dshFileTarget')) return { result: { value: { mark: '__dshFileTarget', ...facts } } } as T
        if (fn.includes('this.files')) return { result: { value: options?.length ?? 1 } } as T
        return { result: { objectId: 'input-1' } } as T
      }
      if (method === 'DOM.describeNode') return { node: { nodeId: 7, backendNodeId: 42, nodeName: options?.nodeName ?? 'INPUT' } } as T
      if (method === 'DOM.requestNode') return { nodeId: 11 } as T
      if (method === 'DOM.setFileInputFiles') {
        files = params?.['files']
        addressed = params?.['backendNodeId'] ?? params?.['nodeId']
        return {} as T
      }
      if (method === 'Dsh.downloadStatus') return { phase: 'complete', id: 'file-1', name: 'a.txt', path: 'D:\\secret\\a.txt' } as T
      throw new Error(`unexpected ${method}`)
    },
    async resolveObjectId() { return 'ref-1' },
    async releaseObject() { return undefined },
    mark: () => ({ seq: 3, document: 1 }),
    entries: () => options?.entries ?? [],
    evictedThrough: () => 0,
    stat: () => ({ isFile: true }),
  }
  return { command, methods, get files() { return files }, get addressed() { return addressed } }
}

describe('setPageFiles', () => {
  it.each(['cancel', 'ambiguous_trigger', 'trigger_occluded', 'unsafe_trigger'])('入口拒绝或取消后撤掉拦截：%s', async reason => {
    const fake = page({ kind: 'input' })
    const abort = new AbortController()
    const calls: unknown[] = []
    const command: PageFileCommand = {
      ...fake.command,
      onChooser() { return () => { calls.push('off') } },
      async send<T>(method: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal | undefined }): Promise<T> {
        if (method === 'Page.setInterceptFileChooserDialog') {
          options?.signal?.throwIfAborted()
          calls.push(params?.['enabled'])
          if (reason === 'cancel') abort.abort(new Error('取消上传'))
          return {} as T
        }
        if (method === 'Runtime.evaluate') return { result: { value: reason } } as T
        throw new Error(method)
      },
    }
    const result = setPageFiles(command, { triggerText: '上传视频', files: ['C:\\docs\\a.txt'] }, abort.signal)
    if (reason === 'cancel') await expect(result).rejects.toThrow('取消上传')
    else await expect(result).resolves.toMatchObject({ stage: 'human', action_sent: 'false', reason })
    expect(calls).toEqual([true, 'off', false])
  })

  it.each([42, 43, undefined])('只向本次点击且与选择事件一致的控件发送文件：%s', async backendNodeId => {
    const fake = page({ kind: 'input', hidden: true })
    const intercept: unknown[] = []
    let listener: ((event: unknown) => void) | undefined
    const command: PageFileCommand = {
      ...fake.command,
      onChooser(cb) { listener = cb; return () => { listener = undefined } },
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Page.setInterceptFileChooserDialog') {
          intercept.push(params?.['enabled'])
          return {} as T
        }
        if (method === 'Runtime.evaluate') {
          expect(JSON.stringify(params)).not.toContain('a.txt')
          if (backendNodeId) listener?.({ backendNodeId })
          return { result: { objectId: 'input-1' } } as T
        }
        return fake.command.send<T>(method, params)
      },
    }
    const result = await setPageFiles(command, { triggerText: '上传视频', files: ['C:\\docs\\a.txt'] })
    expect(intercept).toEqual([true, false])
    expect(listener).toBeUndefined()
    expect(fake.addressed).toBe(backendNodeId === 42 ? 42 : undefined)
    expect(result.stage).toBe(backendNodeId === 42 ? 'set' : 'human')
  })

  it('regionRef 与 triggerText 联用时限定在容器内搜索并释放容器引用', async () => {
    const fake = page({ kind: 'input', hidden: true })
    const resolved: string[] = []
    const released: string[] = []
    const intercept: unknown[] = []
    let listener: ((event: unknown) => void) | undefined
    const command: PageFileCommand = {
      ...fake.command,
      onChooser(cb) { listener = cb; return () => { listener = undefined } },
      async resolveObjectId(ref) { resolved.push(ref); return `region-${ref}` },
      async releaseObject(objectId) { released.push(objectId) },
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Page.setInterceptFileChooserDialog') {
          intercept.push(params?.['enabled'])
          return {} as T
        }
        if (method === 'Runtime.evaluate') throw new Error('不应走全页 Runtime.evaluate')
        if (method === 'Runtime.callFunctionOn' && params?.['objectId'] === 'region-e285') {
          expect(params?.['arguments']).toEqual([{ value: '拖拽图片或点击上传' }])
          expect(String(params?.['functionDeclaration'])).toContain('region_not_found')
          listener?.({ backendNodeId: 42 })
          return { result: { objectId: 'input-1' } } as T
        }
        return fake.command.send<T>(method, params)
      },
    }
    const result = await setPageFiles(command, {
      regionRef: 'e285',
      triggerText: '  拖拽图片或点击上传  ',
      files: ['C:\\docs\\cover_small.jpg'],
    })
    expect(result).toMatchObject({ stage: 'set', names: ['cover_small.jpg'], count: 1, action_sent: 'true' })
    expect(resolved).toEqual(['e285'])
    expect(released).toContain('region-e285')
    expect(intercept).toEqual([true, false])
    expect(fake.addressed).toBe(42)
  })

  it.each(['region_not_found', 'ambiguous_trigger', 'trigger_not_visible'])(
    'regionRef 范围内 %s 时拒绝上传且恢复拦截', async reason => {
      const fake = page({ kind: 'input', hidden: true })
      const calls: unknown[] = []
      const command: PageFileCommand = {
        ...fake.command,
        onChooser() { return () => { calls.push('off') } },
        async resolveObjectId() { return 'region-e285' },
        async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
          if (method === 'Page.setInterceptFileChooserDialog') {
            calls.push(params?.['enabled'])
            return {} as T
          }
          if (method === 'Runtime.callFunctionOn') return { result: { value: reason } } as T
          throw new Error(method)
        },
      }
      const result = await setPageFiles(command, {
        regionRef: 'e285',
        triggerText: '拖拽图片或点击上传',
        files: ['C:\\docs\\cover_small.jpg'],
      })
      expect(result).toMatchObject({ stage: 'human', reason, action_sent: 'false' })
      expect(calls).toEqual([true, 'off', false])
      expect(fake.addressed).toBeUndefined()
    },
  )

  it('regionRef 不能与 ref 混用，空白 regionRef 直接拒绝', async () => {
    const fake = page({ kind: 'input' })
    const mixed = await setPageFiles(fake.command, { ref: 'e1', regionRef: 'e285', files: ['C:\\docs\\a.txt'] })
    expect(mixed).toMatchObject({ stage: 'human', reason: 'ambiguous', action_sent: 'false' })
    const empty = await setPageFiles(fake.command, { triggerText: '上传', regionRef: ' ', files: ['C:\\docs\\a.txt'] })
    expect(empty).toMatchObject({ stage: 'human', reason: 'region_not_found', action_sent: 'false' })
    expect(fake.methods).toEqual([])
  })

  it('相对路径提示本机绝对路径，不发送命令', async () => {
    const fake = page({ kind: 'input' })
    const result = await setPageFiles(fake.command, { ref: 'e1', files: ['Bright.mp4'] })
    expect(result).toMatchObject({ reason: 'absolute_path_required', action_sent: 'false' })
    expect(fake.methods).toEqual([])
  })

  it.each([[0, 'input_empty'], [-2, 'input_detached'], [2, 'count_mismatch']] as const)(
    '发送后控件状态 %s（无 change 凭据）不等于上传失败，也不能自动重试', async (length, reason) => {
      const fake = page({ kind: 'input' }, {
        length, entries: [{ seq: 4, document: 1, requestId: 'r1', url: 'https://example.org/preupload', phase: 'headers' }],
      })
      const result = await setPageFiles(fake.command, { ref: 'e1', files: ['C:\\docs\\a.txt'] })
      expect(result).toMatchObject({ stage: 'unconfirmed', reason, count: 0, action_sent: 'true', retry: 'never' })
      expect(result.note).toBe('Network observation: headers. Check page progress, filename or errors before closing. Do not upload again.')
      expect(fake.methods.filter(m => m === 'DOM.setFileInputFiles')).toHaveLength(1)
    })

  it('SPA 在 change 后清空 input.value 时凭捕获到的 changeCount 确认已投递', async () => {
    const released: string[] = []
    const command: PageFileCommand = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.['functionDeclaration'] ?? '')
          if (fn.includes('__dshFileTarget')) return { result: { value: { mark: '__dshFileTarget', kind: 'input', multiple: false, hidden: true } } } as T
          if (fn.includes('addEventListener')) return { result: { objectId: 'probe-1' } } as T
          if (fn.includes('changeCount')) {
            expect(params?.['arguments']).toEqual([{ objectId: 'probe-1' }])
            return { result: { value: { count: 0, fired: true, changeCount: 1 } } } as T
          }
          return { result: { objectId: 'input-1' } } as T
        }
        if (method === 'DOM.describeNode') return { node: { nodeId: 7, backendNodeId: 42, nodeName: 'INPUT' } } as T
        if (method === 'DOM.setFileInputFiles') return {} as T
        throw new Error(`unexpected ${method}`)
      },
      async resolveObjectId() { return 'ref-1' },
      async releaseObject(id) { released.push(id) },
      mark: () => ({ seq: 3, document: 1 }),
      entries: () => [{ seq: 4, document: 1, requestId: 'r1', url: 'https://mp.weixin.qq.com/cgi-bin/filetransfer', phase: 'headers' }],
      evictedThrough: () => 0,
      stat: () => ({ isFile: true }),
    }
    const result = await setPageFiles(command, { ref: 'e1', files: ['C:\\docs\\cover.jpg'] })
    expect(result).toMatchObject({
      stage: 'transferring',
      reason: 'input_cleared',
      names: ['cover.jpg'],
      count: 1,
      action_sent: 'true',
      retry: 'never',
    })
    expect(result.note).toContain('cleared the file input value')
    expect(released).toContain('probe-1')
  })

  it('change 事件已触发但页面提前清空（changeCount=0）且有网络请求时同样确认已投递', async () => {
    const command: PageFileCommand = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.['functionDeclaration'] ?? '')
          if (fn.includes('__dshFileTarget')) return { result: { value: { mark: '__dshFileTarget', kind: 'input', multiple: false, hidden: true } } } as T
          if (fn.includes('addEventListener')) return { result: { objectId: 'probe-2' } } as T
          if (fn.includes('changeCount')) return { result: { value: { count: 0, fired: true, changeCount: 0 } } } as T
          return { result: { objectId: 'input-1' } } as T
        }
        if (method === 'DOM.describeNode') return { node: { nodeId: 7, backendNodeId: 42, nodeName: 'INPUT' } } as T
        if (method === 'DOM.setFileInputFiles') return {} as T
        throw new Error(`unexpected ${method}`)
      },
      async resolveObjectId() { return 'ref-1' },
      async releaseObject() { return undefined },
      mark: () => ({ seq: 3, document: 1 }),
      entries: () => [{ seq: 4, document: 1, requestId: 'r1', url: 'https://mp.weixin.qq.com/cgi-bin/filetransfer', phase: 'finished', status: 200 }],
      evictedThrough: () => 0,
      stat: () => ({ isFile: true }),
    }
    const result = await setPageFiles(command, { ref: 'e1', files: ['C:\\docs\\cover.jpg'] })
    expect(result).toMatchObject({ stage: 'transfer_observed', reason: 'input_cleared', count: 1, action_sent: 'true' })
  })

  it('ref 指向无内嵌 file input 的按钮/链接时退回文件选择框拦截路径', async () => {
    let listener: ((event: unknown) => void) | undefined
    const intercept: unknown[] = []
    let setFilesTarget: unknown
    const command: PageFileCommand = {
      onChooser(cb) { listener = cb; return () => { listener = undefined } },
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Page.setInterceptFileChooserDialog') {
          intercept.push(params?.['enabled'])
          return {} as T
        }
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.['functionDeclaration'] ?? '')
          if (fn.includes('__dshFileTarget')) {
            const oid = params?.['objectId']
            if (oid === 'btn-ref') return { result: { value: { mark: '__dshFileTarget', kind: 'other', fileInputs: 0 } } } as T
            return { result: { value: { mark: '__dshFileTarget', kind: 'input', multiple: false, hidden: true } } } as T
          }
          if (fn.includes('no_unique_file_input')) {
            // 验证脚本同时兼容透明兄弟 input 覆盖层与 javascript:/# 伪链接
            expect(fn).toContain('isFileOverlay')
            expect(fn).toContain('javascript:')
            listener?.({ backendNodeId: 88 })
            return { result: { objectId: 'captured-input' } } as T
          }
          if (fn.includes('addEventListener')) return { result: { objectId: 'probe-3' } } as T
          if (fn.includes('changeCount')) return { result: { value: { count: 1, fired: true, changeCount: 1 } } } as T
          return { result: { objectId: 'captured-input' } } as T
        }
        if (method === 'DOM.describeNode') return { node: { nodeId: 9, backendNodeId: 88, nodeName: 'INPUT' } } as T
        if (method === 'DOM.setFileInputFiles') {
          setFilesTarget = params?.['backendNodeId']
          return {} as T
        }
        throw new Error(`unexpected ${method}`)
      },
      async resolveObjectId() { return 'btn-ref' },
      async releaseObject() { return undefined },
      mark: () => ({ seq: 1, document: 1 }),
      entries: () => [],
      evictedThrough: () => 0,
      stat: () => ({ isFile: true }),
    }
    const result = await setPageFiles(command, { ref: 'e888', files: ['C:\\docs\\img.png'] })
    expect(result).toMatchObject({ stage: 'set', names: ['img.png'], count: 1, action_sent: 'true' })
    expect(intercept).toEqual([true, false])
    expect(setFilesTarget).toBe(88)
    expect(listener).toBeUndefined()
  })

  it('setFileInputFiles 返回 dialog_open 时仍清理已挂载的 change 探针监听', async () => {
    let cleaned = false
    const released: string[] = []
    const command: PageFileCommand = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.['functionDeclaration'] ?? '')
          if (fn.includes('__dshFileTarget')) return { result: { value: { mark: '__dshFileTarget', kind: 'input', multiple: false, hidden: true } } } as T
          if (fn.includes('addEventListener')) return { result: { objectId: 'probe-leak-check' } } as T
          if (fn.includes('removeEventListener')) {
            expect(params?.['arguments']).toEqual([{ objectId: 'probe-leak-check' }])
            cleaned = true
            return { result: { value: undefined } } as T
          }
          return { result: { objectId: 'input-1' } } as T
        }
        if (method === 'DOM.describeNode') return { node: { nodeId: 7, backendNodeId: 42, nodeName: 'INPUT' } } as T
        if (method === 'DOM.setFileInputFiles') throw new Error('File chooser dialog is already open')
        throw new Error(`unexpected ${method}`)
      },
      async resolveObjectId() { return 'ref-1' },
      async releaseObject(id) { released.push(id) },
      mark: () => ({ seq: 3, document: 1 }),
      entries: () => [],
      evictedThrough: () => 0,
      stat: () => ({ isFile: true }),
    }
    const result = await setPageFiles(command, { ref: 'e1', files: ['C:\\docs\\a.txt'] })
    expect(result).toMatchObject({ stage: 'human', reason: 'dialog_open', action_sent: 'unknown' })
    expect(cleaned).toBe(true)
    expect(released).toContain('probe-leak-check')
  })

  it('ref 指向未绑定 input 的空 label 时也回退文件选择框拦截路径', async () => {
    let listener: ((event: unknown) => void) | undefined
    const command: PageFileCommand = {
      onChooser(cb) { listener = cb; return () => { listener = undefined } },
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Page.setInterceptFileChooserDialog') return {} as T
        if (method === 'Runtime.callFunctionOn') {
          const fn = String(params?.['functionDeclaration'] ?? '')
          if (fn.includes('__dshFileTarget')) {
            if (params?.['objectId'] === 'empty-label') return { result: { value: { mark: '__dshFileTarget', kind: 'label', labeledInputs: 0 } } } as T
            return { result: { value: { mark: '__dshFileTarget', kind: 'input', multiple: false, hidden: true } } } as T
          }
          if (fn.includes('no_unique_file_input')) {
            listener?.({ backendNodeId: 99 })
            return { result: { objectId: 'label-input' } } as T
          }
          if (fn.includes('addEventListener')) return { result: { objectId: 'probe-lbl' } } as T
          if (fn.includes('changeCount')) return { result: { value: { count: 1, fired: true, changeCount: 1 } } } as T
          return { result: { objectId: 'label-input' } } as T
        }
        if (method === 'DOM.describeNode') return { node: { nodeId: 12, backendNodeId: 99, nodeName: 'INPUT' } } as T
        if (method === 'DOM.setFileInputFiles') return {} as T
        throw new Error(`unexpected ${method}`)
      },
      async resolveObjectId() { return 'empty-label' },
      async releaseObject() { return undefined },
      mark: () => ({ seq: 1, document: 1 }),
      entries: () => [],
      evictedThrough: () => 0,
      stat: () => ({ isFile: true }),
    }
    const result = await setPageFiles(command, { ref: 'e99', files: ['C:\\docs\\a.png'] })
    expect(result).toMatchObject({ stage: 'set', names: ['a.png'], count: 1, action_sent: 'true' })
  })
  it('只设置点名的文件控件，不提交，回执不含路径', async () => {
    const fake = page({ kind: 'input', multiple: false, hidden: true })
    const result = await setPageFiles(fake.command, { ref: 'e1', files: ['C:\\docs\\报告.txt'] })
    expect(result).toMatchObject({ stage: 'set', names: ['报告.txt'], count: 1, action_sent: 'true' })
    expect(JSON.stringify(result)).not.toContain('C:\\docs')
    expect(fake.methods).toContain('DOM.setFileInputFiles')
    expect(fake.methods).not.toContain('DOM.requestNode')
    expect(fake.methods).not.toContain('Input.dispatchMouseEvent')
    expect(fake.files).toEqual(['C:\\docs\\报告.txt'])
    expect(fake.addressed).toBe(42)
  })

  it('两个隐藏控件不挑第一个', async () => {
    const fake = page({ kind: 'other', fileInputs: 2, hidden: true })
    const result = await setPageFiles(fake.command, { ref: 'e9', files: ['C:\\docs\\a.txt'] })
    expect(result).toMatchObject({ stage: 'human', reason: 'ambiguous', action_sent: 'false' })
    expect(fake.methods).not.toContain('DOM.setFileInputFiles')
  })

  it('节点被换成别的元素时不设置文件', async () => {
    const fake = page({ kind: 'input', multiple: true, hidden: false }, { nodeName: 'DIV' })
    await expect(setPageFiles(fake.command, { ref: 'e1', files: ['C:\\docs\\a.txt'] })).rejects.toMatchObject({
      code: 'BROWSER_STALE_REF', actionSent: 'false',
    })
    expect(fake.methods).not.toContain('DOM.setFileInputFiles')
  })

  it('系统文件框已经开着时不把失败说成已设置', async () => {
    const fake = page({ kind: 'input', multiple: false, hidden: false }, { fail: 'File chooser dialog is already open' })
    const result = await setPageFiles(fake.command, { ref: 'e1', files: ['C:\\docs\\a.txt'] })
    expect(result).toMatchObject({ stage: 'human', reason: 'dialog_open', action_sent: 'unknown' })
  })

  it('完成后的状态查询带回路径；外部浏览器没有宿主方法时拒绝', async () => {
    const fake = page({ kind: 'input' })
    const status = await sendDownload(fake.command, { kind: 'status', ownerId: 'a', taskId: 'file-1', sessionId: 's' })
    expect(status.path).toBe('D:\\secret\\a.txt')
    expect(status.name).toBe('a.txt')
    await expect(sendDownload({
      async send() { throw new Error("method wasn't found") },
    }, { kind: 'listen', ownerId: 'a', sessionId: 's' })).rejects.toBeInstanceOf(BrowserError)
  })

  it('trigger_text 失败且 finally 关闭文件框拦截也断连时保留原始错误', async () => {
    const { clickPicker } = await import('./upload-trigger.ts')
    const fakeCommand = {
      mark: () => ({ document: 1, url: 'https://example.com' }),
      onChooser: () => () => {},
      async send(method: string, params?: Record<string, unknown>) {
        if (method === 'Page.setInterceptFileChooserDialog' && params?.['enabled'] === true) return {}
        if (method === 'Runtime.evaluate') throw new BrowserError('primary boom', 'BROWSER_CONNECTION_LOST')
        if (method === 'Page.setInterceptFileChooserDialog' && params?.['enabled'] === false) {
          throw new Error('socket already closed')
        }
        return {}
      },
    }
    await expect(clickPicker(fakeCommand as never, '上传文件', [])).rejects.toThrow('primary boom')
  })
})
