import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { CdpConnection, CdpSocket, CdpTransport } from './protocol.ts'
import { CdpConnection as Connection } from './protocol.ts'
import { captureDownload } from './script-download.ts'

type Call = { method: string; params?: Record<string, unknown> | undefined }

class HubSocket implements CdpSocket {
  readonly calls: Call[] = []
  closed = false
  private readonly handlers = new Map<string, ((event: unknown) => void)[]>()
  send(data: string): void {
    const message = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> }
    this.calls.push({ method: message.method, params: message.params })
    this.respond({ id: message.id, result: {} })
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.dispatch('close', {})
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(listener)
    this.handlers.set(type, list)
  }
  emit(method: string, params: unknown): void {
    this.dispatch('message', { data: JSON.stringify({ method, params }) })
  }
  private respond(message: unknown): void {
    this.dispatch('message', { data: JSON.stringify(message) })
  }
  private dispatch(type: string, event: unknown): void {
    for (const listener of [...this.handlers.get(type) ?? []]) listener(event)
  }
}

class FakeTab {
  readonly calls: { method: string; params?: Record<string, unknown> | undefined }[] = []
  private readonly listeners = new Map<string, ((params: unknown) => void)[]>()
  constructor(private readonly frameId = 'main-frame') {}
  async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params })
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: this.frameId }, childFrames: [] } } as T
    }
    return {} as T
  }
  on(method: string, listener: (params: unknown) => void): () => void {
    const list = this.listeners.get(method) ?? []
    list.push(listener)
    this.listeners.set(method, list)
    return () => {
      const current = this.listeners.get(method)
      current?.splice(current.indexOf(listener), 1)
    }
  }
  emit(method: string, params: unknown): void {
    for (const listener of [...this.listeners.get(method) ?? []]) listener(params)
  }
}

function fakeTransport(socket: HubSocket): CdpTransport {
  const url = 'ws://test-' + randomUUID()
  return {
    version: async () => ({ browser: 'test', webSocketDebuggerUrl: url }),
    list: async () => [],
    newTab: async () => { throw new Error('unused') },
    closeTarget: async () => {},
    connect: async () => new Connection(socket),
  }
}

function cdpSetup() {
  const socket = new HubSocket()
  const tab = new FakeTab()
  return { socket, tab, transport: fakeTransport(socket) }
}

describe('script-download', () => {
  it('CDP 捕获只启动一次共享下载行为，完成后落盘并恢复默认', async () => {
    const { socket, tab, transport } = cdpSetup()
    const capture = await captureDownload(transport, tab as unknown as CdpConnection, false, new AbortController().signal)
    const begin = socket.calls.find(call => call.method === 'Browser.setDownloadBehavior')
    const dir = String(begin?.params?.['downloadPath'])
    try {
      expect(begin?.params).toMatchObject({ behavior: 'allowAndName', downloadPath: dir, eventsEnabled: true })
      const guid = randomUUID()
      writeFileSync(join(dir, guid), 'hello')
      socket.emit('Browser.downloadWillBegin', { frameId: 'main-frame', guid, suggestedFilename: 'report.txt' })
      socket.emit('Browser.downloadProgress', { guid, state: 'completed', totalBytes: 5, receivedBytes: 5 })
      await expect(capture.result).resolves.toEqual({ bytes: Buffer.from('hello'), name: 'report.txt', mime: 'application/octet-stream' })
      await capture.close()
      expect(socket.calls.some(call => call.method === 'Browser.setDownloadBehavior'
        && call.params?.['behavior'] === 'default')).toBe(true)
      expect(socket.closed).toBe(true)
      expect(existsSync(dir)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('两个捕获共享 hub，最后一个释放才恢复默认；未匹配与已完成后的下载立即取消并删除', async () => {
    const { socket, transport } = cdpSetup()
    const tabA = new FakeTab('frame-a')
    const tabB = new FakeTab('frame-b')
    const signal = new AbortController().signal
    const first = await captureDownload(transport, tabA as unknown as CdpConnection, false, signal)
    const second = await captureDownload(transport, tabB as unknown as CdpConnection, false, signal)
    const setCalls = () => socket.calls.filter(call => call.method === 'Browser.setDownloadBehavior')
    const dir = String(setCalls()[0]?.params?.['downloadPath'])
    try {
      expect(setCalls()).toHaveLength(1)
      const unknown = randomUUID()
      writeFileSync(join(dir, unknown), 'other')
      socket.emit('Browser.downloadWillBegin', { frameId: 'other-frame', guid: unknown, suggestedFilename: 'other.txt' })
      await vi.waitFor(() => expect(existsSync(join(dir, unknown))).toBe(false))
      expect(socket.calls.some(call => call.method === 'Browser.cancelDownload'
        && call.params?.['guid'] === unknown)).toBe(true)

      const guid = randomUUID()
      writeFileSync(join(dir, guid), 'one')
      socket.emit('Browser.downloadWillBegin', { frameId: 'frame-a', guid, suggestedFilename: 'one.txt' })
      socket.emit('Browser.downloadProgress', { guid, state: 'completed', totalBytes: 3, receivedBytes: 3 })
      await expect(first.result).resolves.toMatchObject({ name: 'one.txt' })

      const extra = randomUUID()
      writeFileSync(join(dir, extra), 'two')
      socket.emit('Browser.downloadWillBegin', { frameId: 'frame-a', guid: extra, suggestedFilename: 'two.txt' })
      await vi.waitFor(() => expect(existsSync(join(dir, extra))).toBe(false))
      expect(socket.calls.some(call => call.method === 'Browser.cancelDownload'
        && call.params?.['guid'] === extra)).toBe(true)

      await first.close()
      expect(setCalls()).toHaveLength(1)
      await second.close()
      expect(setCalls()).toHaveLength(2)
      expect(existsSync(dir)).toBe(false)
    } finally {
      await first.close()
      await second.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CDP 超限立即取消并清理 .crdownload', async () => {
    const { socket, tab, transport } = cdpSetup()
    const capture = await captureDownload(transport, tab as unknown as CdpConnection, false, new AbortController().signal)
    const dir = String(socket.calls.find(call => call.method === 'Browser.setDownloadBehavior')?.params?.['downloadPath'])
    try {
      const guid = randomUUID()
      writeFileSync(join(dir, guid + '.crdownload'), 'partial')
      socket.emit('Browser.downloadWillBegin', { frameId: 'main-frame', guid, suggestedFilename: 'big.bin' })
      socket.emit('Browser.downloadProgress', { guid, state: 'inProgress', totalBytes: 10_000_001, receivedBytes: 1 })
      await expect(capture.result).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_TOO_LARGE' })
      expect(socket.calls.some(call => call.method === 'Browser.cancelDownload'
        && call.params?.['guid'] === guid)).toBe(true)
      await capture.close()
      expect(existsSync(join(dir, guid + '.crdownload'))).toBe(false)
      expect(existsSync(dir)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('Electron 捕获对不合规下载名回退随机名，关闭时清理临时目录', async () => {
    const socket = new HubSocket()
    const tab = new FakeTab()
    const transport = fakeTransport(socket)
    const signal = new AbortController().signal
    const capture = await captureDownload(transport, tab as unknown as CdpConnection, true, signal)
    const begin = tab.calls.find(call => call.method === 'Dsh.captureBegin')
    const filePath = String(begin?.params?.['file'])
    const dir = dirname(filePath)
    const token = String(begin?.params?.['token'])
    try {
      writeFileSync(filePath, 'pdf')
      tab.emit('Dsh.captureDone', { token, state: 'completed', name: '报告 (1).pdf', mime: 'application/pdf' })
      const result = await capture.result
      expect(result.name).toMatch(/^download-[0-9a-f-]{36}\.bin$/)
      expect(result.bytes).toEqual(Buffer.from('pdf'))
      expect(result.mime).toBe('application/pdf')
      await capture.close()
      expect(tab.calls.some(call => call.method === 'Dsh.captureEnd'
        && call.params?.['token'] === token)).toBe(true)
      expect(existsSync(dir)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
