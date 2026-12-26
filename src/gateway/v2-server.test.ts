import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BrowserRuntime } from '../browser/index.ts'
import { BrowserError } from '../browser/types.ts'
import { GatewayClient } from './client.ts'
import { discoveryFilePath, readDiscoveryFile, type InstanceIdentity } from './discovery.ts'
import { GatewayServer } from './server.ts'
import { GatewayTaskStore } from './task-store.ts'
import type { GatewayEdgeEvent, GatewayInvokeResponse, GatewayTaskHandle } from './types.ts'

type Definition = ToolDefinition

function makeDefinition(name: string, execute?: (args: Record<string, unknown>, exec: unknown) => unknown): Definition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object' },
    execute: execute ?? (async () => ({ tool: name })),
    output: { render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value ?? null) }] },
  } as unknown as Definition
}

function allBusinessDefinitions(overrides: Record<string, Definition> = {}): Map<string, Definition> {
  const names = ['webpage_debug', 'webpage_dialog', 'webpage_download', 'webpage_element', 'webpage_execute', 'webpage_find', 'webpage_input', 'webpage_mouse', 'webpage_navigate', 'webpage_screenshot', 'webpage_snapshot', 'webpage_tabs', 'webpage_touch', 'webpage_upload', 'webpage_wait', 'webpage_tools']
  return new Map(names.map(name => [name, overrides[name] ?? makeDefinition(name)]))
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'webops-v2-server-'))
}

const cleanupDirs: string[] = []
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class FakeBrowser {
  readonly owned = new Map<string, string>()
  readonly controlListeners = new Set<(event: { providerId: string; targetId: string; holder: 'agent' | 'human'; url?: string; title?: string; epoch?: number }) => void>()
  readonly tabGoneListeners = new Set<(event: { providerId: string; targetId: string; reason: 'crashed' | 'closed' }) => void>()
  releaseCallerDetailed(caller: { ownerId?: string }): { released: string[]; pending: never[]; failed: never[] } {
    const released: string[] = []
    for (const [targetId, ownerId] of [...this.owned]) {
      if (ownerId !== caller.ownerId) continue
      this.owned.delete(targetId)
      released.push(targetId)
    }
    return { released, pending: [], failed: [] }
  }
  ownershipSnapshot(): { providerId: string; targetId: string; ownerId: string; state: string }[] {
    return [...this.owned].map(([targetId, ownerId]) => ({ providerId: 'fake', targetId, ownerId, state: 'held' }))
  }
  onControlChanged(listener: (event: { providerId: string; targetId: string; holder: 'agent' | 'human'; url?: string; title?: string; epoch?: number }) => void): () => void {
    this.controlListeners.add(listener)
    return () => { this.controlListeners.delete(listener) }
  }
  onTabGone(listener: (event: { providerId: string; targetId: string; reason: 'crashed' | 'closed' }) => void): () => void {
    this.tabGoneListeners.add(listener)
    return () => { this.tabGoneListeners.delete(listener) }
  }
  fireControl(event: {targetId: string; holder: 'agent' | 'human'; url?: string; title?: string; epoch?: number}): void {
    for (const listener of [...this.controlListeners]) listener({ providerId: 'fake', ...event })
  }
  fireTabGone(event: {targetId: string; reason: 'crashed' | 'closed'}): void {
    for (const listener of [...this.tabGoneListeners]) listener({ providerId: 'fake', ...event })
  }
}

function httpCall(port: number, method: string, path: string, options: { token?: string; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = request({
      host: '127.0.0.1', port, path, method, agent: false,
      headers: {
        Host: `127.0.0.1:${String(port)}`,
        ...(options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` }),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }),
      },
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { text += chunk })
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

interface Harness {
  server: GatewayServer
  browser: FakeBrowser
  client: GatewayClient
  identity: InstanceIdentity
  port: number
  token: string
  state: { humanHolding: boolean; uploadCalls: number; mouseCalls: number; slowAborts: number; slowUpload: boolean; downloadPath: string }
  restoreEnv: () => void
}

async function startServer(options: {
  allow?: string
  cliIdleMs?: number
  taskFastWindowMs?: number
  slowUpload?: boolean
} = {}): Promise<Harness> {
  const root = tempDir()
  cleanupDirs.push(root)
  const identity: InstanceIdentity = { instanceId: 'inst', dataRoot: root, discoveryRoot: join(root, 'gateways'), sessionRoot: join(root, 'sessions') }
  const browser = new FakeBrowser()
  const state = { humanHolding: false, uploadCalls: 0, mouseCalls: 0, slowAborts: 0, slowUpload: options.slowUpload === true, downloadPath: join(root, 'download.txt') }
  writeFileSync(state.downloadPath, 'abc')
  const prev = process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
  process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = options.allow ?? 'all'
  const definitions = allBusinessDefinitions({
    webpage_navigate: makeDefinition('webpage_navigate', async (args, exec) => {
      const agent = (exec as { agent: { id: string } }).agent.id
      const sessionId = String(args['session_id'] ?? 'tab-1')
      browser.owned.set(sessionId, agent)
      return { ok: true, session_id: sessionId, url: String(args['url'] ?? 'https://example.com/'), title: 'Example' }
    }),
    webpage_wait: makeDefinition('webpage_wait', async (_args, exec) => {
      const signal = (exec as { signal?: AbortSignal }).signal
      if (_args['progress_probe'] === true) {
        ;(exec as { onProgress?: (value: { checkpoint?: unknown }) => void }).onProgress?.({ checkpoint: {
          checkpoint: { cursor: 9 }, fetch: { batchId: 'probe-1', completed: ['https://example.com/a'], remaining: ['https://example.com/b'],
            pages: [{ url: 'https://example.com/a', ok: true, transport_used: 'fetch', text: 'sensitive page text' }] },
        } })
        await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 240)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          state.slowAborts += 1
          reject(new Error('aborted'))
        }, { once: true })
      })
      return { ok: true, session_id: 'tab-1', done: true }
    }),
    webpage_mouse: makeDefinition('webpage_mouse', async (args) => {
      if (state.humanHolding) throw new BrowserError('用户已接管页面', 'BROWSER_HUMAN_HOLDING', { dispatchState: 'not_dispatched' })
      state.mouseCalls += 1
      return { ok: true, session_id: args['session_id'], action: args['action'] }
    }),
    webpage_upload: makeDefinition('webpage_upload', async (_args, exec) => {
      if (state.slowUpload) {
        const signal = (exec as { signal?: AbortSignal }).signal
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 180)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      state.uploadCalls += 1
      return { ok: true, uploaded: 1 }
    }),
    webpage_download: makeDefinition('webpage_download', async () => ({
      ok: true,
      phase: 'complete',
      action: 'listen',
      name: 'download.txt',
      size: 3,
      path: state.downloadPath,
    })),
  })
  const server = new GatewayServer({
    identity,
    pluginVersion: '0.2.36',
    provider: 'electron',
    definitions,
    browser: browser as unknown as BrowserRuntime,
    ...(options.cliIdleMs === undefined ? {} : { cliIdleMs: options.cliIdleMs }),
    ...(options.taskFastWindowMs === undefined ? {} : { taskFastWindowMs: options.taskFastWindowMs }),
  })
  await server.start()
  const restoreEnv = (): void => {
    if (prev === undefined) delete process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
    else process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = prev
  }
  const disc = readDiscoveryFile(discoveryFilePath(identity))
  if (disc === undefined) throw new Error('missing discovery')
  const client = new GatewayClient({ instanceId: 'inst', file: disc })
  return { server, browser, client, identity, port: disc.port, token: disc.token, state, restoreEnv }
}

async function createSession(port: number, token: string, capabilities?: Record<string, unknown>, clientType: 'cli' | 'mcp' = 'cli'): Promise<string> {
  const res = await httpCall(port, 'POST', '/sessions', {
    token,
    body: { clientType, displayName: clientType === 'mcp' ? 'MCP' : 'CLI', ...(capabilities === undefined ? {} : { clientCapabilities: capabilities }) },
  })
  expect(res.status).toBe(200)
  return String(res.body['token'])
}

async function openEvents(ctx: Harness, token: string, query: { since?: number; names?: string[]; sessionId?: string } = {}): Promise<{
  events: GatewayEdgeEvent[]
  stop: () => Promise<void>
  closed: () => boolean
}> {
  const controller = new AbortController()
  const events: GatewayEdgeEvent[] = []
  let opened = false
  let closed = false
  const done = ctx.client.streamEvents({
    token,
    ...(query.since === undefined ? {} : { since: query.since }),
    ...(query.names === undefined ? {} : { names: query.names }),
    ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
    signal: controller.signal,
    onOpen: () => { opened = true },
    onEvent: event => { events.push(event) },
  }).then(() => { closed = true }, () => { closed = true })
  await waitFor(() => opened)
  return {
    events,
    stop: async () => {
      controller.abort()
      await done
    },
    closed: () => closed,
  }
}

describe('网关 v2 原生协议集成', () => {
  it('tasks: 慢调用 3s 内返回 taskId，完成可查并推事件；取消上报 dispatchState；同步客户端拿完整结果', async () => {
    const ctx = await startServer({ taskFastWindowMs: 50 })
    try {
      const token = await createSession(ctx.port, ctx.token, { tasks: true, events: true }, 'mcp')
      const sessionInfo = await httpCall(ctx.port, 'GET', '/health', { token: ctx.token })
      expect(sessionInfo.status).toBe(200)
      const sse = await openEvents(ctx, token, { names: ['task.completed', 'task.failed'] })
      const started = Date.now()
      const slow = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'slow-auto-1', tool: 'webpage_wait', args: { session_id: 'tab-1' }, asyncMode: 'auto' },
      })
      expect(slow.status).toBe(200)
      expect(Date.now() - started).toBeLessThan(2000)
      const handle = slow.body as unknown as GatewayTaskHandle
      expect(typeof handle.taskId).toBe('string')
      expect(handle.status).toBe('working')
      expect(handle.tool).toBe('webpage_wait')
      let view = await httpCall(ctx.port, 'GET', `/v1/tasks/${handle.taskId}`, { token })
      expect(view.status).toBe(200)
      const deadline = Date.now() + 3000
      while (view.body['status'] === 'working' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30))
        view = await httpCall(ctx.port, 'GET', `/v1/tasks/${handle.taskId}`, { token })
      }
      expect(view.body['status']).toBe('completed')
      expect((view.body['result'] as GatewayInvokeResponse).ok).toBe(true)
      expect(view.body['dispatchState']).toBe('dispatched')
      await waitFor(() => sse.events.some(e => e.name === 'task.completed' && e.data['taskId'] === handle.taskId))
      expect(sse.events.find(e => e.name === 'task.completed')?.data).toMatchObject({ taskId: handle.taskId, status: 'completed', tool: 'webpage_wait' })

      const cancelSlow = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'slow-auto-cancel', tool: 'webpage_wait', args: { session_id: 'tab-1' }, asyncMode: 'auto' },
      })
      const cancelHandle = cancelSlow.body as unknown as GatewayTaskHandle
      const cancelled = await httpCall(ctx.port, 'POST', `/v1/tasks/${cancelHandle.taskId}/cancel`, { token, body: {} })
      expect(cancelled.status).toBe(200)
      expect(cancelled.body['status']).toBe('cancelled')
      expect(cancelled.body['errorCode']).toBe('GATEWAY_ABORTED')
      expect(['dispatched', 'unknown', 'not_dispatched']).toContain(cancelled.body['dispatchState'])
      await waitFor(() => ctx.state.slowAborts >= 1)
      await waitFor(() => sse.events.some(e => e.name === 'task.failed' && e.data['taskId'] === cancelHandle.taskId))
      expect(sse.events.find(e => e.name === 'task.failed' && e.data['taskId'] === cancelHandle.taskId)?.data['status']).toBe('cancelled')

      const progressStart = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token, body: { requestId: 'progress-cancel', tool: 'webpage_wait', args: { session_id: 'tab-1', progress_probe: true }, asyncMode: 'auto' },
      })
      const progressHandle = progressStart.body as unknown as GatewayTaskHandle
      await new Promise(resolve => setTimeout(resolve, 80))
      const progressCancelled = await httpCall(ctx.port, 'POST', `/v1/tasks/${progressHandle.taskId}/cancel`, { token, body: {} })
      expect(progressCancelled.body['progress']).toMatchObject({ checkpoint: {
        checkpoint: { cursor: 9 }, fetch: { batchId: 'probe-1', completed: ['https://example.com/a'], remaining: ['https://example.com/b'],
          pages: [{ url: 'https://example.com/a', ok: true, transport_used: 'fetch' }] },
      } })
      expect(JSON.stringify(progressCancelled.body['progress'])).not.toContain('sensitive page text')
      await sse.stop()

      // 快速工具在 auto 下仍直接返回普通回执
      const quick = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'quick-auto', tool: 'webpage_navigate', args: { session_id: 'tab-1', url: 'https://example.com/' }, asyncMode: 'auto' },
      })
      expect(quick.body['taskId']).toBeUndefined()
      expect(quick.body['ok']).toBe(true)

      // 未声明 tasks 的客户端按 sync 同步拿完整结果，不返回任务句柄
      const syncToken = await createSession(ctx.port, ctx.token, undefined, 'cli')
      const sync = await httpCall(ctx.port, 'POST', '/invoke', {
        token: syncToken,
        body: { requestId: 'slow-sync', tool: 'webpage_wait', args: { session_id: 'tab-1' } },
      })
      expect(sync.status).toBe(200)
      expect(sync.body['taskId']).toBeUndefined()
      expect(sync.body['ok']).toBe(true)
      expect((sync.body['data'] as Record<string, unknown>)['done']).toBe(true)
      // 任务归属当前会话，其他会话不可查
      const otherToken = await createSession(ctx.port, ctx.token, { tasks: true }, 'cli')
      const foreign = await httpCall(ctx.port, 'GET', `/v1/tasks/${handle.taskId}`, { token: otherToken })
      expect(foreign.status).toBe(404)
      // 其他会话取消任务必须在动作前拒绝，不能中止当前会话仍在运行的任务
      const protectedSlow = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'slow-auto-foreign-cancel', tool: 'webpage_wait', args: { session_id: 'tab-1' }, asyncMode: 'auto' },
      })
      const protectedHandle = protectedSlow.body as unknown as GatewayTaskHandle
      expect(typeof protectedHandle.taskId).toBe('string')
      const abortsBefore = ctx.state.slowAborts
      const foreignCancel = await httpCall(ctx.port, 'POST', `/v1/tasks/${protectedHandle.taskId}/cancel`, { token: otherToken, body: {} })
      expect(foreignCancel.status).toBe(404)
      expect(ctx.state.slowAborts).toBe(abortsBefore)
      let protectedView = await httpCall(ctx.port, 'GET', `/v1/tasks/${protectedHandle.taskId}`, { token })
      const protectedDeadline = Date.now() + 3000
      while (protectedView.body['status'] === 'working' && Date.now() < protectedDeadline) {
        await new Promise(resolve => setTimeout(resolve, 30))
        protectedView = await httpCall(ctx.port, 'GET', `/v1/tasks/${protectedHandle.taskId}`, { token })
      }
      expect(protectedView.body['status']).toBe('completed')
      expect((protectedView.body['result'] as GatewayInvokeResponse).ok).toBe(true)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('elicitation approval: allow_once/allow_session/deny 生效；无 elicitation 时回退 403', async () => {
    const ctx = await startServer({ allow: '' })
    try {
      const token = await createSession(ctx.port, ctx.token, { elicitation: { form: {} } })
      const invokeUpload = (requestId: string) => httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId, tool: 'webpage_upload', args: { session_id: 'tab-1', intent: '上传附件' } },
      })
      const first = await invokeUpload('appr-1')
      expect(first.status).toBe(200)
      expect(first.body['status']).toBe('elicitation_required')
      expect(first.body['ok']).toBe(false)
      const req = first.body['elicitation'] as { id: string; kind: string; modes: string[]; message: string }
      expect(req.kind).toBe('tool_approval')
      expect(req.modes).toEqual(['form'])
      expect(req).not.toHaveProperty('url')
      expect(req.message).toContain('webpage_upload')
      const pending = await httpCall(ctx.port, 'GET', `/v1/elicitations/${req.id}`, { token })
      expect(pending.body['status']).toBe('pending')
      const deniedElic = await httpCall(ctx.port, 'GET', `/v1/elicitations/${req.id}`, { token: 'B'.repeat(43) })
      expect(deniedElic.status).toBe(401)
      ctx.state.uploadCalls = 0
      const once = await httpCall(ctx.port, 'POST', `/v1/elicitations/${req.id}/respond`, { token, body: { action: 'allow_once' } })
      expect(once.status).toBe(200)
      expect(once.body['status']).toBe('completed')
      expect((once.body['request'] as GatewayInvokeResponse).ok).toBe(true)
      expect(ctx.state.uploadCalls).toBe(1)
      // allow_once 不缓存授权，下一次仍需审批；拒绝不派发并记账
      const second = await invokeUpload('appr-2')
      const req2 = (second.body['elicitation'] as { id: string }).id
      const deny = await httpCall(ctx.port, 'POST', `/v1/elicitations/${req2}/respond`, { token, body: { action: 'deny' } })
      expect(deny.body['status']).toBe('declined')
      expect(deny.body['errorCode']).toBe('GATEWAY_TOOL_DENIED')
      expect((deny.body['request'] as GatewayInvokeResponse).dispatchState).toBe('not_dispatched')
      expect(ctx.state.uploadCalls).toBe(1)
      const replayDenied = await invokeUpload('appr-2')
      expect(replayDenied.body['status']).toBeUndefined()
      expect((replayDenied.body['error'] as { code?: string }).code).toBe('GATEWAY_TOOL_DENIED')
      expect(ctx.state.uploadCalls).toBe(1)
      const ledger = readFileSync(join(ctx.identity.dataRoot, 'records', 'inst', 'ledger.jsonl'), 'utf8')
      expect(ledger).toContain('GATEWAY_TOOL_DENIED')
      // cancel 与 deny 区分状态与提示语，不再误报为用户拒绝
      const cancelledAppr = await invokeUpload('appr-cancel')
      const reqCancel = (cancelledAppr.body['elicitation'] as { id: string }).id
      const cancelResp = await httpCall(ctx.port, 'POST', `/v1/elicitations/${reqCancel}/respond`, { token, body: { action: 'cancel' } })
      expect(cancelResp.body['status']).toBe('cancelled')
      expect(String((cancelResp.body['request'] as GatewayInvokeResponse).error?.message ?? '')).toContain('取消')
      expect(String((cancelResp.body['request'] as GatewayInvokeResponse).error?.message ?? '')).not.toContain('用户拒绝')
      expect(ctx.state.uploadCalls).toBe(1)
      const third = await invokeUpload('appr-3')
      const req3 = (third.body['elicitation'] as { id: string }).id
      const sessionAllow = await httpCall(ctx.port, 'POST', `/v1/elicitations/${req3}/respond`, { token, body: { action: 'allow_session' } })
      expect(sessionAllow.body['status']).toBe('completed')
      expect(ctx.state.uploadCalls).toBe(2)
      const fourth = await invokeUpload('appr-4')
      expect(fourth.body['ok']).toBe(true)
      expect(ctx.state.uploadCalls).toBe(3)

      // 无 elicitation 能力会话退回 403
      const plain = await createSession(ctx.port, ctx.token, undefined, 'cli')
      const forbidden = await httpCall(ctx.port, 'POST', '/invoke', {
        token: plain,
        body: { requestId: 'plain-upload', tool: 'webpage_upload', args: {} },
      })
      expect(forbidden.status).toBe(403)
      expect((forbidden.body['error'] as { code?: string }).code).toBe('GATEWAY_TOOL_FORBIDDEN')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('elicitation 放行后的慢调用遵守 asyncMode:auto 并升级为后台任务', async () => {
    const ctx = await startServer({ allow: '', taskFastWindowMs: 50, slowUpload: true })
    try {
      const token = await createSession(ctx.port, ctx.token, { elicitation: { form: {} }, tasks: true })
      const first = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'approval-auto-1', tool: 'webpage_upload', args: { session_id: 'tab-1' }, asyncMode: 'auto' },
      })
      expect(first.body['status']).toBe('elicitation_required')
      const id = (first.body['elicitation'] as { id: string }).id
      const approved = await httpCall(ctx.port, 'POST', `/v1/elicitations/${id}/respond`, { token, body: { action: 'allow_once' } })
      expect(approved.status).toBe(200)
      expect(approved.body['status']).toBe('completed')
      const handle = approved.body['request'] as GatewayTaskHandle
      expect(typeof handle.taskId).toBe('string')
      expect(handle.status).toBe('working')
      let view = await httpCall(ctx.port, 'GET', `/v1/tasks/${handle.taskId}`, { token })
      const deadline = Date.now() + 3000
      while (view.body['status'] === 'working' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30))
        view = await httpCall(ctx.port, 'GET', `/v1/tasks/${handle.taskId}`, { token })
      }
      expect(view.body['status']).toBe('completed')
      expect((view.body['result'] as GatewayInvokeResponse).ok).toBe(true)
      expect(ctx.state.uploadCalls).toBe(1)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('human takeover: 支持 elicitation 原位挂起、控制权交还后续跑并推事件；不支持时回退 BROWSER_HUMAN_HOLDING', async () => {
    const ctx = await startServer()
    try {
      const token = await createSession(ctx.port, ctx.token, { elicitation: { form: {} }, events: true })
      const nav = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'human-nav', tool: 'webpage_navigate', args: { session_id: 'tab-1', url: 'https://example.com/' } },
      })
      expect(nav.body['ok']).toBe(true)
      ctx.state.humanHolding = true
      const paused = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'human-1', tool: 'webpage_mouse', args: { session_id: 'tab-1', action: 'click', ref: 'e1' } },
      })
      expect(paused.status).toBe(200)
      expect(paused.body['status']).toBe('elicitation_required')
      const pending = paused.body['elicitation'] as { id: string; kind: string; tab: string }
      expect(pending.kind).toBe('human_takeover')
      expect(pending.tab).toBe('#ab-1')
      expect(ctx.state.mouseCalls).toBe(0)
      // 通过 respond 以 accept 续跑
      ctx.state.humanHolding = false
      const accepted = await ctx.client.respondElicitation(token, pending.id, { action: 'accept' })
      expect(accepted.status).toBe('completed')
      expect((accepted.request as GatewayInvokeResponse).ok).toBe(true)
      expect(ctx.state.mouseCalls).toBe(1)

      // 通过控制权事件 human -> agent 自动续跑并推 human.takeover_released
      const sse = await openEvents(ctx, token, { names: ['human.takeover_released'] })
      ctx.state.humanHolding = true
      const second = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'human-2', tool: 'webpage_mouse', args: { session_id: 'tab-1', action: 'click', ref: 'e1' } },
      })
      const pending2 = second.body['elicitation'] as { id: string }
      ctx.state.humanHolding = false
      ctx.browser.fireControl({ targetId: 'tab-1', holder: 'human' })
      ctx.browser.fireControl({ targetId: 'tab-1', holder: 'agent', url: 'https://example.com/page', title: '页面', epoch: 3 })
      await waitFor(() => ctx.state.mouseCalls === 2)
      const final = await ctx.client.getElicitation(token, pending2.id)
      expect(final.status).toBe('completed')
      await waitFor(() => sse.events.some(e => e.name === 'human.takeover_released'))
      expect(sse.events.find(e => e.name === 'human.takeover_released')).toMatchObject({
        name: 'human.takeover_released',
        tab: '#ab-1',
      })
      expect(typeof sse.events.find(e => e.name === 'human.takeover_released')?.data['sessionShort']).toBe('string')
      await sse.stop()

      // 不支持 elicitation：直接返回 BROWSER_HUMAN_HOLDING 回执，不创建挂起
      const plain = await createSession(ctx.port, ctx.token, undefined, 'cli')
      ctx.state.humanHolding = true
      const fallback = await httpCall(ctx.port, 'POST', '/invoke', {
        token: plain,
        body: { requestId: 'human-plain', tool: 'webpage_mouse', args: { session_id: 'tab-1', action: 'click' } },
      })
      expect(fallback.status).toBe(200)
      expect(fallback.body['status']).toBeUndefined()
      expect(fallback.body['ok']).toBe(false)
      expect((fallback.body['error'] as { code?: string }).code).toBe('BROWSER_HUMAN_HOLDING')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('events: SSE 回放/去重/过滤/sessionId 绑定，并覆盖下载、标签崩溃、任务与会话到期事件', async () => {
    const ctx = await startServer({ cliIdleMs: 3000, taskFastWindowMs: 50 })
    try {
      const token = await createSession(ctx.port, ctx.token, { events: true, tasks: true }, 'cli')
      const health = await httpCall(ctx.port, 'GET', '/health', { token: ctx.token })
      expect(health.status).toBe(200)
      const mismatch = await httpCall(ctx.port, 'GET', '/v1/events/stream?sessionId=wrong-session', { token })
      expect(mismatch.status).toBe(403)
      const unauthorized = await httpCall(ctx.port, 'GET', '/v1/events/stream', { token: 'C'.repeat(43) })
      expect(unauthorized.status).toBe(401)

      const sse = await openEvents(ctx, token, { names: ['download.completed', 'tab.crashed', 'task.completed', 'session.expiring'] })
      const nav = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'nav-events', tool: 'webpage_navigate', args: { session_id: 'tab-1', url: 'https://example.com/?token=SECRET' } },
      })
      expect(nav.body['ok']).toBe(true)
      const dl = await httpCall(ctx.port, 'POST', '/invoke', {
        token,
        body: { requestId: 'dl-1', tool: 'webpage_download', args: { session_id: 'tab-1', action: 'listen' } },
      })
      expect(dl.body['ok']).toBe(true)
      await waitFor(() => sse.events.some(e => e.name === 'download.completed'))
      const downloadEvent = sse.events.find(e => e.name === 'download.completed')!
      expect(downloadEvent.data).toMatchObject({ tab: '#ab-1', action: 'listen', name: 'download.txt', bytes: 3, path: ctx.state.downloadPath })
      expect(downloadEvent.data['sha256']).toMatch(/^[a-f0-9]{64}$/u)

      ctx.browser.fireTabGone({ targetId: 'tab-1', reason: 'crashed' })
      await waitFor(() => sse.events.some(e => e.name === 'tab.crashed'))
      expect(sse.events.find(e => e.name === 'tab.crashed')?.data).toMatchObject({ tab: '#ab-1', reason: 'crashed' })
      ctx.browser.fireTabGone({ targetId: 'tab-1', reason: 'closed' })
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(sse.events.filter(e => e.name === 'tab.crashed')).toHaveLength(2)
      expect(sse.events.filter(e => e.name === 'tab.crashed')[1]?.data).toMatchObject({ reason: 'closed' })
      expect(typeof sse.events[0]?.timestamp).toBe('number')

      // 任务完成事件（慢工具）
      const slow = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'task-event-1', tool: 'webpage_wait', args: { session_id: 'tab-1' }, asyncMode: 'auto' },
      })
      const taskId = String((slow.body as unknown as GatewayTaskHandle).taskId)
      await waitFor(() => sse.events.some(e => e.name === 'task.completed' && e.data['taskId'] === taskId), 5000)

      // 会话到期事件（1.5s idle）
      await waitFor(() => sse.events.some(e => e.name === 'session.expiring'), 4000)
      const expiring = sse.events.find(e => e.name === 'session.expiring')!
      expect(expiring.data['source']).toBe('CLI')
      await sse.stop()

      // since 回放加去重：用最后 cursor 再订阅不应收到旧事件
      const replay = await openEvents(ctx, token, { since: 0, names: ['download.completed'] })
      await waitFor(() => replay.events.length > 0)
      const cursor = replay.events[0]!.cursor
      await replay.stop()
      const dedup = await openEvents(ctx, token, { since: cursor, names: ['download.completed'] })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(dedup.events).toEqual([])
      await dedup.stop()
      const closingToken = await createSession(ctx.port, ctx.token, { events: true }, 'cli')
      const closing = await openEvents(ctx, closingToken)
      const released = await httpCall(ctx.port, 'DELETE', '/sessions/current', { token: closingToken })
      expect(released.status).toBe(200)
      await waitFor(() => closing.closed())
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('tasks: dispose 立即将运行中任务置为 cancelled 并通知终态', async () => {
    const terminal: string[] = []
    const store = new GatewayTaskStore({ onTerminal: info => { terminal.push(info.task.status) } })
    const controller = new AbortController()
    const started = store.start({
      sessionId: 'sess',
      requestId: 'req',
      tool: 'webpage_wait',
      summary: 'webpage_wait',
      controller,
      run: signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }),
    })
    store.dispose()
    expect(store.get(started.taskId)?.status).toBe('cancelled')
    expect(terminal).toContain('cancelled')
  })

  it('HTTP 提交中途断连会触发 abort、记录 unknown 且不重放，后续调用保持可用', async () => {
    const ctx = await startServer({ taskFastWindowMs: 5000 })
    try {
      const token = await createSession(ctx.port, ctx.token, {}, 'cli')
      await new Promise<void>((resolve) => {
        const payload = JSON.stringify({
          requestId: 'drop-mid-flight',
          tool: 'webpage_wait',
          args: { session_id: 'tab-1' },
        })
        const req = request({
          host: '127.0.0.1',
          port: ctx.port,
          path: '/v1/invoke',
          method: 'POST',
          agent: false,
          headers: {
            Host: `127.0.0.1:${String(ctx.port)}`,
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(payload)),
          },
        })
        req.on('error', () => { resolve() })
        req.write(payload)
        req.end()
        setTimeout(() => { req.destroy(); resolve() }, 50)
      })
      await waitFor(() => ctx.state.slowAborts === 1)
      await waitFor(() => {
        const events = (ctx.server as unknown as { events: { view(): { events: { requestId: string; status: string; dispatchState?: string; errorCode?: string }[] } } }).events.view().events
        return events.some(e => e.requestId === 'drop-mid-flight' && e.status === 'unknown')
      })
      const events = (ctx.server as unknown as { events: { view(): { events: { requestId: string; status: string; dispatchState?: string; errorCode?: string }[] } } }).events.view().events
      const dropped = events.find(e => e.requestId === 'drop-mid-flight')!
      expect(dropped.dispatchState).toBe('unknown')
      expect(['GATEWAY_ABORTED', 'GATEWAY_TOOL_ERROR']).toContain(dropped.errorCode)
      // 同一会话后续调用正常成功，且未触发重放
      const next = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'after-drop', tool: 'webpage_navigate', args: { session_id: 'tab-1', url: 'https://example.com/' } },
      })
      expect(next.status).toBe(200)
      expect(next.body['ok']).toBe(true)
      expect(ctx.state.slowAborts).toBe(1)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('releaseCallerDetailed 抛错不阻断 periodic 回收，故障恢复后收敛为 released 且不强关标签', async () => {
    const ctx = await startServer({ cliIdleMs: 1000 })
    try {
      const token = await createSession(ctx.port, ctx.token, {}, 'cli')
      const opened = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'own-tab', tool: 'webpage_navigate', args: { session_id: 'tab-r', url: 'https://example.com/' } },
      })
      expect(opened.body['ok']).toBe(true)
      expect(ctx.browser.owned.has('tab-r')).toBe(true)
      const originalRelease = ctx.browser.releaseCallerDetailed.bind(ctx.browser)
      let failOnce = true
      ctx.browser.releaseCallerDetailed = (caller) => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient provider error')
        }
        return originalRelease(caller)
      }
      await waitFor(() => !ctx.browser.owned.has('tab-r'), 5000)
      const after = await httpCall(ctx.port, 'POST', '/v1/invoke', {
        token,
        body: { requestId: 'after-expire', tool: 'webpage_navigate', args: { session_id: 'tab-r', url: 'https://example.com/' } },
      })
      expect(after.status).toBe(410)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })
})
