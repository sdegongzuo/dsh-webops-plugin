import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'

const { createBrowserDownloadManager } = createRequire(import.meta.url)('./browser-download.cjs') as {
  createBrowserDownloadManager: (options: { directory: string }) => {
    arm: (sessionId: string, ownerId: string) => { listening: boolean }
    receive: (event: Record<string, unknown>) => { claimed: boolean; id?: string; name?: string }
    status: (id: string, ownerId: string) => { phase: string; id?: string; name?: string; path?: string; reason?: string }
    latest: (sessionId: string, ownerId: string) => { phase: string; id?: string; reason?: string }
    cancel: (id: string, ownerId: string) => { phase: string }
    markUnknown: (sessionId: string) => void
    reveal: (id: string, ownerId: string) => { path?: string; phase: string }
    saveInline: (input: { sessionId: string; ownerId: string; url: string; fetch: (url: string) => Promise<{ body: Buffer; mime?: string; name?: string; expectedSize?: number }> }) => Promise<{ phase: string; name?: string; size?: number; reason?: string }>
    panelRows: () => Array<{ title: string; executor: string; status: string }>
    location: (id: string) => string | undefined
  }
}

const roots: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-file-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function download(manager: ReturnType<typeof createBrowserDownloadManager>, sessionId: string, filename: string, bytes: number, mime = 'text/plain') {
  let done: (state: string, received: number) => void = () => {}
  const received = manager.receive({
    sessionId,
    filename,
    mime,
    total: bytes,
    setSavePath: () => {},
    cancel: () => {},
    listen: (_update: unknown, finished: (state: string, received: number) => void) => { done = finished },
  })
  done('completed', bytes)
  return received
}

describe('browser download', () => {
  it('先监听再认领，人工下载和未监听的不认领', () => {
    const manager = createBrowserDownloadManager({ directory: tempDir() })
    expect(manager.receive({ sessionId: 's', filename: 'a.txt', setSavePath: () => {}, manual: true }).claimed).toBe(false)
    manager.arm('s', 'agent-1')
    const claimed = download(manager, 's', 'a.txt', 4)
    expect(claimed.claimed).toBe(true)
    expect(manager.receive({ sessionId: 's', filename: 'b.txt', setSavePath: () => {} }).claimed).toBe(false)
    expect(manager.status(claimed.id ?? '', 'other')).toMatchObject({ phase: 'rejected', reason: 'owner' })
    expect(manager.status('file-missing', 'agent-1')).toMatchObject({ phase: 'rejected', reason: 'missing' })
    expect(manager.latest('s', 'agent-1').id).toBe(claimed.id)
    expect(manager.latest('s', 'other')).toMatchObject({ phase: 'rejected', reason: 'missing' })
    manager.arm('s', 'other')
    expect(manager.latest('s', 'agent-1').id).toBe(claimed.id)
    expect(manager.latest('s', 'other').phase).toBe('listening')
    manager.arm('s', 'agent-1')
    expect(manager.latest('s', 'agent-1').phase).toBe('listening')
    expect(manager.status(claimed.id ?? '', 'agent-1').phase).toBe('complete')
    expect(manager.status(claimed.id ?? '', 'agent-1').path).toBeUndefined()
    expect(manager.reveal(claimed.id ?? '', 'agent-1').path).toContain('a.txt')
  })

  it('同名不覆盖，取消、断连和登录页都不是成功', () => {
    const dir = tempDir()
    const manager = createBrowserDownloadManager({ directory: dir })
    manager.arm('s', 'agent-1')
    download(manager, 's', 'report.txt', 12)
    manager.arm('s', 'agent-1')
    const second = download(manager, 's', 'report.txt', 12)
    expect(second.name).toBe('report (2).txt')
    manager.arm('s', 'agent-1')
    const html = download(manager, 's', 'report.txt', 20, 'text/html')
    expect(manager.status(html.id ?? '', 'agent-1').phase).toBe('failed')
    manager.arm('s', 'agent-1')
    let finish: (state: string, received: number) => void = () => {}
    const live = manager.receive({
      sessionId: 's', filename: 'slow.txt', total: 10, setSavePath: () => {}, cancel: () => {},
      listen: (_u: unknown, done: (state: string, received: number) => void) => { finish = done },
    })
    expect(manager.cancel(live.id ?? '', 'agent-1').phase).toBe('cancelled')
    finish('cancelled', 0)
    expect(manager.status(live.id ?? '', 'agent-1').phase).toBe('cancelled')
    manager.arm('t', 'agent-1')
    const pending = manager.receive({ sessionId: 't', filename: 'late.txt', total: 8, setSavePath: () => {}, listen: () => {} })
    manager.markUnknown('t')
    expect(manager.status(pending.id ?? '', 'agent-1').phase).toBe('unknown')
  })

  it('内联只请求一次，HTML 和视频页不落成普通文件', async () => {
    const manager = createBrowserDownloadManager({ directory: tempDir() })
    let calls = 0
    const html = await manager.saveInline({
      sessionId: 's', ownerId: 'agent-1', url: 'https://lab/api/export-login',
      fetch: async () => { calls += 1; return { body: Buffer.from('<html>sign in</html>'), mime: 'text/html' } },
    })
    expect(html).toMatchObject({ phase: 'failed', reason: 'error_page' })
    expect(calls).toBe(1)
    const video = await manager.saveInline({
      sessionId: 's', ownerId: 'agent-1', url: 'https://www.youtube.com/watch?v=abcdefghijk',
      fetch: async () => { throw new Error('yt-dlp must not run') },
    })
    expect(video.reason).toBe('video')
    const saved = await manager.saveInline({
      sessionId: 's', ownerId: 'agent-1', url: 'https://lab/api/export?name=report.txt',
      fetch: async () => ({ body: Buffer.from('LAB-EXPORT-1\n'), mime: 'text/plain', name: 'report.txt', expectedSize: 13 }),
    })
    expect(saved).toMatchObject({ phase: 'complete', name: 'report.txt', size: 13 })
    const rows = manager.panelRows()
    expect(rows.every(row => row.executor === 'file' && row.title !== '视频')).toBe(true)
  })
})
