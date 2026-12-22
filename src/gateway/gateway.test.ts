import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BrowserRuntime } from '../browser/index.ts'
import { GatewayArtifactStore } from './artifact-store.ts'
import { allowedExternalAuthorization, buildCatalogView, isExternallyAllowed, schemaHashOf } from './catalog.ts'
import { discoveryFilePath, publishDiscovery, readDiscoveryFile, resolveInstanceIdentity, tokensEqual, type InstanceIdentity } from './discovery.ts'
import { GATEWAY_HISTORY_LIMIT, GatewayEventStore, sanitizeErrorMessage, sanitizeSourceName, sanitizeSummary, sanitizeTabId, shortSessionId } from './events.ts'
import { GatewayServer } from './server.ts'
import { STATIC_CATALOG } from './static-catalog.ts'
import type { GatewayEventView, GatewayInvokeResponse } from './types.ts'

function makeDefinition(name: string, execute?: (args: Record<string, unknown>, exec: unknown) => unknown, render?: (args: unknown, value: unknown) => unknown): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object' },
    execute: execute ?? (async () => ({ tool: name })),
    output: { render: render ?? ((_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value ?? null) }]) },
  } as unknown as ToolDefinition
}

function allBusinessDefinitions(overrides: Record<string, ToolDefinition> = {}): Map<string, ToolDefinition> {
  const names = ['webpage_debug', 'webpage_dialog', 'webpage_download', 'webpage_element', 'webpage_execute', 'webpage_find', 'webpage_input', 'webpage_mouse', 'webpage_navigate', 'webpage_screenshot', 'webpage_snapshot', 'webpage_tabs', 'webpage_touch', 'webpage_upload', 'webpage_wait', 'webpage_tools']
  return new Map(names.map(name => [name, overrides[name] ?? makeDefinition(name)]))
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'webops-gw-test-'))
}

const cleanupDirs: string[] = []
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('gateway catalog', () => {
  it('defaults to builtins only and keeps sensitive/internal tools out', () => {
    const defs = allBusinessDefinitions()
    const view = buildCatalogView(defs, new Set())
    expect(view.tools.map(t => t.name)).not.toContain('webpage_execute')
    expect(view.tools.map(t => t.name)).not.toContain('webpage_tools')
    expect(view.tools).toHaveLength(11)
    expect(view.warnings).toHaveLength(4)
    expect(isExternallyAllowed('webpage_tools', defs, new Set(['all']))).toBe(false)
  })

  it('allows explicitly authorized sensitive capabilities by short or full name', () => {
    const defs = allBusinessDefinitions()
    const allow = allowedExternalAuthorization({ DSH_WEBOPS_EXTERNAL_ALLOW: 'execute, webpage_upload,debug' })
    expect([...allow].sort()).toEqual(['debug', 'execute', 'webpage_upload'])
    const view = buildCatalogView(defs, allow)
    expect(view.tools).toHaveLength(14)
    expect(view.warnings).toEqual(['webpage_download 未获得外部授权，未包含在目录中。'])
    expect(view.tools.find(t => t.name === 'webpage_execute')?.safety).toBeDefined()
  })

  it('keeps the generated static catalog hash consistent', () => {
    expect(STATIC_CATALOG.tools).toHaveLength(15)
    expect(STATIC_CATALOG.schemaHash).toBe(schemaHashOf(STATIC_CATALOG.tools, STATIC_CATALOG.guidance, STATIC_CATALOG.untrustedNotice))
  })
})

describe('gateway events', () => {
  it('sanitizes source, summaries and error messages', () => {
    expect(sanitizeSourceName('  Codex\n\u0000  QA  ')).toBe('Codex QA')
    expect(sanitizeSourceName('')).toBe('client')
    expect(sanitizeSourceName('x'.repeat(100))).toHaveLength(32)
    const summary = sanitizeSummary('webpage_input', { action: 'fill', ref: 'e12', value: 'secret', url: 'https://example.com/?token=abc' })
    expect(summary).toBe('webpage_input fill ref')
    expect(summary).not.toContain('secret')
    const error = sanitizeErrorMessage('open https://example.com/a?token=1 failed at C:\\Users\\me\\file.txt base64=QUJD')
    expect(error).toContain('[url]')
    expect(error).toContain('[path]')
    expect(error).toContain('base64=[redacted]')
    expect(error).not.toContain('QUJD')
    expect(sanitizeTabId('t12')).toBe('#12')
    expect(sanitizeTabId('../x')).toBe('#..x')
    expect(shortSessionId('session-a')).toBe(shortSessionId('session-a'))
    expect(shortSessionId('session-a')).toMatch(/^[0-9A-Z]{3}$/u)
  })

  it('keeps running records separate and trims finished history', () => {
    const store = new GatewayEventStore('boot')
    for (let i = 0; i < GATEWAY_HISTORY_LIMIT + 5; i++) {
      store.start({ requestId: `r${i}`, source: 'CLI', sessionShort: 'ABC', tab: '#1', tool: 'webpage_snapshot', time: i, summary: 'webpage_snapshot' })
      store.finish(`r${i}`, { status: 'success', finishedAt: i + 1, dispatchState: 'dispatched' })
    }
    store.start({ requestId: 'live', source: 'MCP', sessionShort: 'XYZ', tab: '#2', tool: 'webpage_wait', time: 9999, summary: 'webpage_wait' })
    const view = store.view(true, true)
    expect(view.running).toBe(1)
    expect(view.truncated).toBe(true)
    expect(view.events.filter(e => e.status !== 'running')).toHaveLength(GATEWAY_HISTORY_LIMIT)
    expect(view.events[0]?.requestId).toBe('live')
    store.cancelAllRunning()
    expect(store.view(true, true).running).toBe(0)
  })
})

describe('gateway artifacts', () => {
  it('saves private screenshots with digest and enforces size limit', () => {
    const root = tempDir(); cleanupDirs.push(root)
    const store = new GatewayArtifactStore({ root, maxImageBytes: 8 })
    const ref = store.saveImage(Uint8Array.from([1, 2, 3]), 'image/png')
    expect(existsSync(ref.path)).toBe(true)
    expect(ref.name).toMatch(/^shot-[a-f0-9]{16}\.png$/u)
    expect(ref.bytes).toBe(3)
    expect(statSync(ref.path).size).toBe(3)
    expect(() => store.saveImage(new Uint8Array(9), 'image/png')).toThrow(/上限/u)
    expect(() => store.saveImage(new Uint8Array(0), 'image/png')).toThrow(/为空/u)
  })

  it('sweeps only expired or excess generated files', () => {
    const root = tempDir(); cleanupDirs.push(root)
    const store = new GatewayArtifactStore({ root, ttlMs: 1000, capacityBytes: 8 })
    const a = store.saveImage(Uint8Array.from([1, 2, 3, 4]), 'image/png')
    const b = store.saveImage(Uint8Array.from([5, 6, 7, 8]), 'image/png')
    const c = store.saveImage(Uint8Array.from([9, 10, 11, 12]), 'image/png')
    const foreign = join(root, 'shots', 'notes.txt')
    writeFileSync(foreign, 'keep me')
    const now = Date.now() + 5000
    for (const [index, ref] of [a, b, c].entries()) utimesSync(ref.path, new Date(now - 2000), new Date(now - 2000))
    utimesSync(a.path, new Date(now - 3000), new Date(now - 3000))
    utimesSync(b.path, new Date(now - 2000), new Date(now - 2000))
    utimesSync(c.path, new Date(now - 1000), new Date(now - 1000))
    store.sweep(now)
    // a/b 已过期被删，c 保留；用户文件不动。
    expect(existsSync(a.path)).toBe(false)
    expect(existsSync(b.path)).toBe(false)
    expect(existsSync(c.path)).toBe(true)
    expect(readFileSync(foreign, 'utf8')).toBe('keep me')
  })
})

describe('gateway discovery', () => {
  it('resolves explicit, portable and home-derived instance ids', () => {
    expect(resolveInstanceIdentity({ DSH_WEBOPS_INSTANCE_ID: 'qa.one', DSH_WEBOPS_DATA_DIR: 'D:\\tmp\\data' })).toMatchObject({ instanceId: 'qa.one', dataRoot: 'D:\\tmp\\data' })
    expect(resolveInstanceIdentity({ DSH_PORTABLE_ROOT: 'D:\\dsh-build\\portable-test' }).instanceId).toBe('portable-test')
    expect(resolveInstanceIdentity({ DSH_HOME: 'D:\\dsh-build\\portable-test\\home' }).instanceId).toBe('portable-test')
    expect(() => resolveInstanceIdentity({ DSH_WEBOPS_INSTANCE_ID: '../escape' })).toThrow(/实例标识不合法/u)
    expect(() => resolveInstanceIdentity({})).toThrow(/无法确定/u)
  })

  it('validates token format and compares in constant time helper', () => {
    const token = 'A'.repeat(43)
    expect(tokensEqual(token, token)).toBe(true)
    expect(tokensEqual(token, 'B'.repeat(43))).toBe(false)
    expect(tokensEqual(token, 'short')).toBe(false)
  })

  it('publishes atomically, rejects alive conflicts and only cleans own generation', async () => {
    const root = tempDir(); cleanupDirs.push(root)
    const identity: InstanceIdentity = { instanceId: 'inst', dataRoot: root, discoveryRoot: join(root, 'gateways'), sessionRoot: join(root, 'sessions') }
    const token = 'T'.repeat(43)
    const lease = await publishDiscovery({ identity, pluginVersion: '0.2.36', schemaHash: 'h', bootId: 'boot-1', port: 12345, provider: 'electron', token })
    const path = discoveryFilePath(identity)
    expect(readDiscoveryFile(path)?.bootId).toBe('boot-1')
    expect(existsSync(lease.lockPath)).toBe(true)
    // 模拟新代记录写入后，旧代清理不能删除新记录。
    writeFileSync(path, JSON.stringify({ ...lease.file, bootId: 'boot-new', token: 'N'.repeat(43) }))
    lease.cleanup()
    expect(readDiscoveryFile(path)?.bootId).toBe('boot-new')
    rmSync(path, { force: true })
    // 同目录仍有存活 PID 记录时拒绝覆盖（端口不可达但进程存活 -> uncertain）。
    writeFileSync(path, JSON.stringify({ ...lease.file, bootId: 'boot-live', port: 12345, token: 'T'.repeat(43) }))
    await expect(publishDiscovery({ identity, pluginVersion: '0.2.36', schemaHash: 'h', bootId: 'boot-2', port: 12346, provider: 'electron', token })).rejects.toThrow(/存活或身份不确定/u)
    rmSync(path, { force: true })
  })
})

class FakeBrowser {
  readonly owned = new Map<string, string>()
  readonly busy = new Set<string>()
  releaseCallerDetailed(caller: { ownerId?: string }): { released: string[]; pending: { sessionId: string; reason: string }[]; failed: { sessionId: string; reason: string }[] } {
    const released: string[] = []
    const pending: { sessionId: string; reason: string }[] = []
    for (const [targetId, ownerId] of [...this.owned]) {
      if (ownerId !== caller.ownerId) continue
      if (this.busy.has(targetId)) pending.push({ sessionId: targetId, reason: 'busy' })
      else { this.owned.delete(targetId); released.push(targetId) }
    }
    return { released, pending, failed: [] }
  }
  ownershipSnapshot(): { providerId: string; targetId: string; ownerId: string; state: string }[] {
    return [...this.owned].map(([targetId, ownerId]) => ({ providerId: 'fake', targetId, ownerId, state: 'held' }))
  }
}

function httpCall(port: number, method: string, path: string, options: { token?: string; host?: string; origin?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = request({
      host: '127.0.0.1', port, path, method, agent: false,
      headers: {
        Host: options.host ?? `127.0.0.1:${String(port)}`,
        ...(options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` }),
        ...(options.origin === undefined ? {} : { Origin: options.origin }),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }),
        ...(options.headers ?? {}),
      },
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, body: text === '' ? {} : JSON.parse(text) as Record<string, unknown> }) }
        catch { reject(new Error(`bad json ${String(res.statusCode)}: ${text}`)) }
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

describe('gateway server protocol', () => {
  async function startServer(allow: string): Promise<{ server: GatewayServer; browser: FakeBrowser; identity: InstanceIdentity; token: string; port: number; states: GatewayEventView[]; calls: string[]; restoreEnv: () => void }> {
    const root = tempDir(); cleanupDirs.push(root)
    const identity: InstanceIdentity = { instanceId: 'inst', dataRoot: root, discoveryRoot: join(root, 'gateways'), sessionRoot: join(root, 'sessions') }
    const browser = new FakeBrowser()
    const calls: string[] = []
    const states: GatewayEventView[] = []
    const prev = process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
    process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = allow
    const definitions = allBusinessDefinitions({
      webpage_navigate: makeDefinition('webpage_navigate', async (args, exec) => {
        calls.push('navigate')
        const agent = (exec as { agent: { id: string } }).agent.id
        const sessionId = String(args['session_id'] ?? 't1')
        browser.owned.set(sessionId, agent)
        return { ok: true, session_id: sessionId, url: args['url'] }
      }),
      webpage_execute: makeDefinition('webpage_execute', async () => { calls.push('execute'); return { value: 42 } }),
      webpage_upload: makeDefinition('webpage_upload', async () => { calls.push('upload'); return { ok: true } }),
      webpage_screenshot: makeDefinition('webpage_screenshot', async (_args, exec) => {
        calls.push('screenshot')
        await (exec as { saveImage: (image: { data: Uint8Array; mediaType: string }) => Promise<unknown> }).saveImage({ data: Uint8Array.from([137, 80, 78, 71]), mediaType: 'image/png' })
        return { ok: true }
      }, () => [{ type: 'text', text: 'Captured screenshot' }, { type: 'image', attachment: { id: 'x' } }]),
    })
    const server = new GatewayServer({ identity, pluginVersion: '0.2.36', provider: 'electron', definitions, browser: browser as unknown as BrowserRuntime, onState: view => { states.push(view) } })
    await server.start()
    const restoreEnv = (): void => {
      if (prev === undefined) delete process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
      else process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = prev
    }
    const disc = readDiscoveryFile(discoveryFilePath(identity))
    if (disc === undefined) throw new Error('missing discovery')
    return { server, browser, identity, token: disc.token, port: disc.port, states, calls, restoreEnv }
  }

  it('enforces auth, Host, Origin, limits and catalog authorization', async () => {
    const ctx = await startServer('execute')
    try {
      expect((await httpCall(ctx.port, 'GET', '/health', { token: ctx.token })).status).toBe(200)
      expect((await httpCall(ctx.port, 'GET', '/health')).status).toBe(401)
      expect((await httpCall(ctx.port, 'GET', '/health', { token: 'A'.repeat(43) })).status).toBe(401)
      expect((await httpCall(ctx.port, 'GET', '/health', { token: ctx.token, host: 'evil:1' })).status).toBe(403)
      expect((await httpCall(ctx.port, 'GET', '/health', { token: ctx.token, origin: 'http://evil' })).status).toBe(403)
      const tools = await httpCall(ctx.port, 'GET', '/tools', { token: ctx.token })
      const names = (tools.body['tools'] as { name: string }[]).map(t => t.name)
      expect(names).toContain('webpage_execute')
      expect(names).not.toContain('webpage_upload')
      expect(names).not.toContain('webpage_tools')
      expect(tools.body['warnings']).toContain('webpage_upload 未获得外部授权，未包含在目录中。')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('creates sessions, deduplicates requests, records events and handles release draining', async () => {
    const ctx = await startServer('execute')
    try {
      const created = await httpCall(ctx.port, 'POST', '/sessions', { token: ctx.token, body: { clientType: 'cli', displayName: 'CLI\nQA' } })
      expect(created.status).toBe(200)
      const sessionToken = String(created.body['token'])
      const invoke = (requestId: string, tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
        httpCall(ctx.port, 'POST', '/invoke', { token: sessionToken, body: { requestId, tool, args, ...extra } })
      const nav1 = await invoke('req-1', 'webpage_navigate', { url: 'http://127.0.0.1:9781/' })
      expect(nav1.status).toBe(200)
      const response = nav1.body as unknown as GatewayInvokeResponse
      expect(response.ok).toBe(true)
      expect((response.data as { session_id: string }).session_id).toBe('t1')
      const nav2 = await invoke('req-1', 'webpage_navigate', { url: 'http://127.0.0.1:9781/' })
      expect(nav2.body).toEqual(nav1.body)
      expect(ctx.calls.filter(c => c === 'navigate')).toHaveLength(1)
      const forbidden = await invoke('req-2', 'webpage_upload', {})
      expect(forbidden.status).toBe(403)
      const exec = await invoke('req-3', 'webpage_execute', { code: 'return 42' })
      expect(exec.status).toBe(200)
      expect((exec.body as unknown as GatewayInvokeResponse).ok).toBe(true)
      const shot = await invoke('req-4', 'webpage_screenshot', {}, { screenshotPolicy: 'path' })
      const shotResponse = shot.body as unknown as GatewayInvokeResponse
      expect(shotResponse.ok).toBe(true)
      expect(shotResponse.artifacts).toHaveLength(1)
      expect(existsSync(shotResponse.artifacts![0]!.path)).toBe(true)
      expect(shotResponse.content?.some(block => block.type === 'image')).toBe(false)
      const shotImage = await invoke('req-5', 'webpage_screenshot', {}, { screenshotPolicy: 'image' })
      expect((shotImage.body as unknown as GatewayInvokeResponse).content?.some(block => block.type === 'image')).toBe(true)
      const attribution = ctx.states.at(-1)?.attribution['t1']
      expect(attribution?.source).toBe('CLIQA')
      expect(attribution?.sessionShort).toMatch(/^[0-9A-Z]{3}$/u)
      // 在途调用时释放先返回 draining，不误报已释放。
      ctx.browser.busy.add('t1')
      const draining = await httpCall(ctx.port, 'DELETE', '/sessions/current', { token: sessionToken })
      expect(draining.status).toBe(202)
      expect(draining.body['state']).toBe('pending')
      expect(draining.body['pending']).toEqual([{ sessionId: 't1', reason: 'busy' }])
      expect(ctx.browser.owned.has('t1')).toBe(true)
      ctx.browser.busy.delete('t1')
      const released = await httpCall(ctx.port, 'DELETE', '/sessions/current', { token: sessionToken })
      expect(released.status).toBe(200)
      expect(released.body['released']).toEqual(['t1'])
      expect(ctx.browser.owned.has('t1')).toBe(false)
      const again = await httpCall(ctx.port, 'DELETE', '/sessions/current', { token: sessionToken })
      expect(again.status).toBe(200)
      expect(again.body['released']).toEqual(['t1'])
      const afterRelease = await invoke('req-6', 'webpage_execute', { code: 'return 1' })
      expect(afterRelease.status).toBe(410)
      const events = ctx.states.at(-1)?.events ?? []
      expect(events.some(e => e.requestId === 'req-4' && e.status === 'success')).toBe(true)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('prunes old released sessions so repeated create/release stays usable', async () => {
    const ctx = await startServer('')
    try {
      let firstToken = ''
      for (let i = 0; i < 70; i++) {
        const created = await httpCall(ctx.port, 'POST', '/sessions', { token: ctx.token, body: { clientType: 'cli', displayName: 'CLI' } })
        expect(created.status).toBe(200)
        const token = String(created.body['token'])
        if (i === 0) firstToken = token
        const released = await httpCall(ctx.port, 'DELETE', '/sessions/current', { token })
        expect(released.status).toBe(200)
      }
      expect((await httpCall(ctx.port, 'POST', '/sessions/current/heartbeat', { token: firstToken, body: {} })).status).toBe(401)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })
})
