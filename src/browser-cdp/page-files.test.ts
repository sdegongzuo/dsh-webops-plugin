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

  it('状态查询不带回路径；外部浏览器没有宿主方法时拒绝', async () => {
    const fake = page({ kind: 'input' })
    const status = await sendDownload(fake.command, { kind: 'status', ownerId: 'a', taskId: 'file-1', sessionId: 's' })
    expect(status.path).toBeUndefined()
    expect(status.name).toBe('a.txt')
    await expect(sendDownload({
      async send() { throw new Error("method wasn't found") },
    }, { kind: 'listen', ownerId: 'a', sessionId: 's' })).rejects.toBeInstanceOf(BrowserError)
  })
})
