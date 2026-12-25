import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'

const { createBrowserDownloadManager } = createRequire(import.meta.url)('./browser-download.cjs') as {
  createBrowserDownloadManager: (options: {
    directory: string
    mkdir?: (dir: string, options?: { recursive?: boolean }) => void
    exists?: (file: string) => boolean
    writeFile?: (file: string, data: Buffer) => void
  }) => {
    arm: (sessionId: string, ownerId: string) => { listening: boolean }
    receive: (event: Record<string, unknown>) => { claimed: boolean; id?: string; name?: string }
    status: (id: string, ownerId: string) => { phase: string; id?: string; name?: string; path?: string; reason?: string }
    latest: (sessionId: string, ownerId: string) => { phase: string; id?: string; reason?: string }
    cancel: (id: string, ownerId: string) => { phase: string }
    markUnknown: (sessionId: string) => void
    reveal: (id: string, ownerId: string) => { path?: string; phase: string }
    saveInline: (input: { sessionId: string; ownerId: string; url: string; fetch: (url: string) => Promise<{ body: Buffer; mime?: string; name?: string; expectedSize?: number }> }) => Promise<{ phase: string; name?: string; size?: number; reason?: string; path?: string }>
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
    expect(manager.status(claimed.id ?? '', 'agent-1').path).toContain('a.txt')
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
    expect(saved.path).toContain('report.txt')
    const existsDir = 'D:/downloads/dsh-pages'
    const existsTarget = path.join(existsDir, 'existing.sigstore.json')
    const existsManager = createBrowserDownloadManager({
      directory: existsDir,
      mkdir: () => {},
      exists: file => file === existsTarget,
      writeFile: () => { throw new Error('must not overwrite existing file') },
    })
    const existsResult = await existsManager.saveInline({
      sessionId: 's', ownerId: 'agent-1', url: 'https://lab/attestations/1/download',
      fetch: async () => ({ body: Buffer.from('{"ok":true}'), mime: 'application/json', name: 'existing.sigstore.json' }),
    })
    expect(existsResult).toMatchObject({ phase: 'failed', reason: 'exists', name: 'existing.sigstore.json', path: existsTarget })
    const rows = manager.panelRows()
    expect(rows.every(row => row.executor === 'file' && row.title !== '视频')).toBe(true)
  })

  it('clears armed listener on markUnknown and caps finished tasks at 100', async () => {
    const manager = createBrowserDownloadManager({
      directory: 'D:/downloads/dsh-pages',
      mkdir: () => {},
      exists: () => false,
      writeFile: () => {},
    })
    manager.arm('s-close', 'agent-1')
    expect(manager.latest('s-close', 'agent-1')).toMatchObject({ phase: 'listening' })
    manager.markUnknown('s-close')
    expect(manager.latest('s-close', 'agent-1')).toMatchObject({ phase: 'rejected', reason: 'missing' })

    manager.arm('s-active', 'agent-1')
    manager.receive({
      sessionId: 's-active',
      filename: 'active.bin',
      mime: 'application/octet-stream',
      total: 100,
      setSavePath: () => {},
      cancel: () => {},
    })

    for (let i = 1; i <= 110; i += 1) {
      await manager.saveInline({
        sessionId: 's-batch',
        ownerId: 'agent-1',
        url: `https://lab/file-${i}.txt`,
        fetch: async () => ({ body: Buffer.from(`data-${i}`), mime: 'text/plain', name: `file-${i}.txt` }),
      })
    }

    const rows = manager.panelRows()
    expect(rows.filter(r => r.status === 'downloading')).toHaveLength(1)
    expect(rows.filter(r => r.status === 'completed')).toHaveLength(100)
    expect(rows.some(r => r.title === 'file-1.txt')).toBe(false)
    expect(rows.some(r => r.title === 'file-110.txt')).toBe(true)
  })

  it('error_page 与 empty 失败早退分支同样触发已完成任务数量上限裁剪', () => {
    const manager = createBrowserDownloadManager({
      directory: 'D:/downloads/dsh-pages',
      mkdir: () => {},
      exists: () => false,
      writeFile: () => {},
    })
    for (let i = 1; i <= 105; i += 1) {
      let onDone: ((state: string, received: number) => void) | undefined
      manager.arm('s-fail', 'agent-1')
      manager.receive({
        sessionId: 's-fail',
        filename: `fail-${i}.bin`,
        mime: i % 2 === 0 ? 'text/html' : 'application/octet-stream',
        total: 10,
        setSavePath: () => {},
        cancel: () => {},
        listen: (_onProgress: unknown, done: (state: string, received: number) => void) => { onDone = done },
      })
      onDone?.('completed', 0)
    }
    expect(manager.panelRows()).toHaveLength(100)
  })

  it('fetchDownload 按 Content-Disposition 解析文件名（含 filename* 与路径穿越剥离）', async () => {
    const { readFileSync } = await import('node:fs')
    const pathMod = await import('node:path')
    const source = readFileSync(new URL('./host.cjs', import.meta.url), 'utf8')
    const fnMatch = source.match(/function filenameFromContentDisposition\(header\) \{[\s\S]*?\n\}/u)?.[0]
    if (fnMatch === undefined) throw new Error('missing filenameFromContentDisposition')
    const parse = new Function('path', `${fnMatch}; return filenameFromContentDisposition`)(pathMod) as (h: unknown) => string | undefined
    expect(parse("attachment; filename*=UTF-8''deepseek-ai%20attestation.sigstore.json")).toBe('deepseek-ai attestation.sigstore.json')
    expect(parse('attachment; filename="report.sigstore.json"')).toBe('report.sigstore.json')
    expect(parse('attachment; filename=plain.json')).toBe('plain.json')
    expect(parse('attachment; filename="../../evil.exe"')).toBe('evil.exe')
    expect(parse('attachment')).toBeUndefined()
    expect(parse(null)).toBeUndefined()
  })

  it('fetchDownload 逐跳跟随 http/https 302 重定向（含 Redirect was cancelled 回退）并拒绝 file:// 跳转', async () => {
    const { readFileSync } = await import('node:fs')
    const { EventEmitter } = await import('node:events')
    const pathMod = await import('node:path')
    const l0 = createRequire(import.meta.url)('./l0-fetch.cjs') as Record<string, unknown>
    const source = readFileSync(new URL('./host.cjs', import.meta.url), 'utf8')
    const cdMatch = source.match(/function filenameFromContentDisposition\(header\) \{[\s\S]*?\n\}/u)?.[0]
    const dlMatch = source.match(/async function fetchDownload\(webContents, url, deps = \{\}\) \{[\s\S]*?\n\}/u)?.[0]
    if (!cdMatch || !dlMatch) throw new Error('missing fetchDownload helpers')
    const runFetchDownload = new Function(
      'path', 'electronNet', 'MAX_FETCH_REDIRECTS', 'REDIRECT_STATUSES', 'assertFetchableUrl', 'cancelBodyQuietly', 'probeRedirectWithNetRequest',
      `${cdMatch}\n${dlMatch}\nreturn fetchDownload`,
    )(
      pathMod,
      undefined,
      l0['MAX_FETCH_REDIRECTS'],
      l0['REDIRECT_STATUSES'],
      l0['assertFetchableUrl'],
      l0['cancelBodyQuietly'],
      l0['probeRedirectWithNetRequest'],
    ) as (wc: unknown, url: string, deps?: unknown) => Promise<{ body: Buffer; mime: string; name: string; expectedSize?: number }>

    const fakeNet = {
      request: ({ url }: { url: string }) => {
        const req = new EventEmitter()
        return Object.assign(req, {
          setHeader: () => {},
          abort: () => {},
          end: () => {
            queueMicrotask(() => {
              if (url === 'https://github.com/start') req.emit('redirect', 302, 'GET', 'https://objects.githubusercontent.com/final.zip')
              else if (url === 'https://github.com/evil') req.emit('redirect', 302, 'GET', 'file:///etc/passwd')
            })
          },
        })
      },
    }
    const wc = {
      session: {
        fetch: async (url: string) => {
          if (url === 'https://github.com/start' || url === 'https://github.com/evil') {
            throw new Error('Redirect was cancelled')
          }
          return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/zip' }),
            arrayBuffer: async () => Buffer.from('PKTEST'),
          }
        },
      },
    }
    const ok = await runFetchDownload(wc, 'https://github.com/start', { netModule: fakeNet })
    expect(ok.name).toBe('final.zip')
    expect(ok.mime).toBe('application/zip')
    expect(ok.expectedSize).toBeUndefined()
    expect(ok.body.toString()).toBe('PKTEST')
    await expect(runFetchDownload(wc, 'https://github.com/evil', { netModule: fakeNet })).rejects.toThrow(/unsupported URL scheme: file:/i)
  })
})
