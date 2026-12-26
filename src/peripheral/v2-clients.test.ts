import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BrowserRuntime } from '../browser/index.ts'
import { BrowserError } from '../browser/types.ts'
import { discoveryFilePath, readDiscoveryFile, type InstanceIdentity } from '../gateway/discovery.ts'
import { GatewayServer } from '../gateway/server.ts'

function makeDefinition(name: string, execute?: (args: Record<string, unknown>, exec: unknown) => unknown): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object' },
    execute: execute ?? (async () => ({ tool: name })),
    output: { render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value ?? null) }] },
  } as unknown as ToolDefinition
}

function allBusinessDefinitions(overrides: Record<string, ToolDefinition> = {}): Map<string, ToolDefinition> {
  const names = ['webpage_debug', 'webpage_execute', 'webpage_file', 'webpage_interact', 'webpage_navigate', 'webpage_snapshot', 'webpage_tabs']
  return new Map(names.map(name => [name, overrides[name] ?? makeDefinition(name)]))
}

class FakeBrowser {
  readonly owned = new Map<string, string>()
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
}

interface Harness {
  server: GatewayServer
  identity: InstanceIdentity
  state: { humanHolding: boolean; uploadCalls: number; mouseCalls: number; slowAborts: number }
  env: NodeJS.ProcessEnv
  restoreEnv: () => void
}

const dirs: string[] = []
const children: ChildProcessWithoutNullStreams[] = []
afterEach(() => {
  for (const child of children.splice(0)) {
    try { child.kill() } catch { }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function startServer(allow: string, overrides: Record<string, ToolDefinition> = {}, identityOverride?: InstanceIdentity): Promise<Harness> {
  let identity: InstanceIdentity
  if (identityOverride === undefined) {
    const root = mkdtempSync(join(tmpdir(), 'webops-v2-clients-'))
    dirs.push(root)
    identity = { instanceId: 'inst', dataRoot: root, discoveryRoot: join(root, 'gateways'), sessionRoot: join(root, 'sessions') }
  } else {
    identity = identityOverride
  }
  const root = identity.dataRoot
  const browser = new FakeBrowser()
  const state = { humanHolding: false, uploadCalls: 0, mouseCalls: 0, slowAborts: 0 }
  const downloadPath = join(root, 'download.txt')
  writeFileSync(downloadPath, 'abc')
  const prev = process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
  process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = allow
  const definitions = allBusinessDefinitions({
    webpage_navigate: makeDefinition('webpage_navigate', async (args, exec) => {
      const agent = (exec as { agent: { id: string } }).agent.id
      const sessionId = String(args['session_id'] ?? 'tab-1')
      browser.owned.set(sessionId, agent)
      return { ok: true, session_id: sessionId, url: String(args['url'] ?? 'https://example.com/'), title: 'Example' }
    }),
    webpage_snapshot: makeDefinition('webpage_snapshot', async (_args, exec) => {
      const signal = (exec as { signal?: AbortSignal }).signal
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 280)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          state.slowAborts += 1
          reject(new Error('aborted'))
        }, { once: true })
      })
      return { ok: true, session_id: 'tab-1', done: true }
    }),
    webpage_interact: makeDefinition('webpage_interact', async (args) => {
      if (state.humanHolding) throw new BrowserError('用户已接管页面', 'BROWSER_HUMAN_HOLDING', { dispatchState: 'not_dispatched' })
      state.mouseCalls += 1
      return { ok: true, session_id: args['session_id'], action: args['action'] }
    }),
    webpage_file: makeDefinition('webpage_file', async (args) => {
      if (args['action'] === 'upload') {
        state.uploadCalls += 1
        return { ok: true, uploaded: 1 }
      }
      return { ok: true, phase: 'complete', action: 'listen', name: 'download.txt', size: 3, path: downloadPath }
    }),
    ...overrides,
  })
  const server = new GatewayServer({
    identity,
    pluginVersion: '0.2.36',
    provider: 'electron',
    definitions,
    browser: browser as unknown as BrowserRuntime,
    taskFastWindowMs: 60,
  })
  await server.start()
  const restoreEnv = (): void => {
    if (prev === undefined) delete process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
    else process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = prev
  }
  const disc = readDiscoveryFile(discoveryFilePath(identity))
  if (disc === undefined) throw new Error('missing discovery')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_WEBOPS_GATEWAY_DIR: identity.discoveryRoot,
    DSH_WEBOPS_SESSION_DIR: identity.sessionRoot,
    DSH_WEBOPS_DATA_DIR: identity.dataRoot,
    WEBOPS_INSTANCE: 'inst',
  }
  return { server, identity, state, env, restoreEnv }
}

interface RpcMessage {
  readonly jsonrpc?: string
  readonly id?: string | number
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: Record<string, unknown>
  readonly error?: unknown
}

class McpProc {
  readonly child: ChildProcessWithoutNullStreams
  readonly messages: RpcMessage[] = []
  stderr = ''
  private buffer = ''
  private seq = 0
  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "import('./src/peripheral/mcp.ts').then(m => m.runMcp())"], {
      cwd: process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.push(this.child)
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const nl = this.buffer.indexOf('\n')
        if (nl === -1) break
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (line === '') continue
        try { this.messages.push(JSON.parse(line) as RpcMessage) } catch { }
      }
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => { this.stderr += chunk })
  }
  send(message: Record<string, unknown>): void {
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
  async waitFor(predicate: (message: RpcMessage) => boolean, timeoutMs = 8000): Promise<RpcMessage> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.messages.find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) throw new Error(`MCP 等待超时；stderr=${this.stderr}；messages=${JSON.stringify(this.messages).slice(-1200)}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  async request(method: string, params: Record<string, unknown> = {}): Promise<RpcMessage> {
    this.seq += 1
    const id = this.seq
    this.send({ jsonrpc: '2.0', id, method, params })
    return await this.waitFor(message => message.id === id && (message.result !== undefined || message.error !== undefined))
  }
  respond(id: string | number, result: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', id, result })
  }
}

function textOf(result: Record<string, unknown> | undefined): string {
  const content = result?.['content']
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => block !== null && typeof block === 'object' ? String((block as Record<string, unknown>)['text'] ?? '') : '')
    .join('\n')
}

describe('MCP 外围 v2 协议', () => {
  it('能力协商、静态 7 工具无 list_changed、Tasks 通知/查询/取消、原位审批与人工接管', async () => {
    const ctx = await startServer('')
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'test-client', version: '1.0' },
        capabilities: { tasks: {}, elicitation: { form: {} } },
      })
      expect(init.error).toBeUndefined()
      const capabilities = init.result?.['capabilities'] as Record<string, unknown>
      expect(capabilities['tools']).toEqual({})
      expect(capabilities['tasks']).toEqual({ list: {}, cancel: {} })
      expect(JSON.stringify(capabilities)).not.toMatch(/list_changed|listChanged/iu)
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const list1 = await proc.request('tools/list', {})
      const tools1 = list1.result?.['tools'] as { name: string }[]
      expect(tools1).toHaveLength(7)
      expect(tools1.map(t => t.name)).toContain('webpage_execute')
      expect(tools1.map(t => t.name)).not.toContain('webpage_tools')
      const list2 = await proc.request('tools/list', {})
      expect(JSON.stringify(list2.result)).toBe(JSON.stringify(list1.result))

      // 慢调用返回任务句柄，完成推 notifications/tasks，可 tasks/get 与 tasks/result
      const call1 = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const taskId = String(call1.result?.['taskId'] ?? '')
      expect(taskId, JSON.stringify(call1)).not.toBe('')
      expect(call1.result?.['status']).toBe('working')
      expect((call1.result?.['task'] as Record<string, unknown>)['taskId']).toBe(taskId)
      expect(textOf(call1.result)).toContain(taskId)
      const done = await proc.waitFor(m => m.method === 'notifications/tasks' && m.params?.['taskId'] === taskId)
      expect(done.params?.['name']).toBe('task.completed')
      expect(done.params?.['status']).toBe('completed')
      const getTask = await proc.request('tasks/get', { taskId })
      expect(getTask.result?.['status']).toBe('completed')
      expect((getTask.result?.['result'] as Record<string, unknown>)['ok']).toBe(true)
      const taskResult = await proc.request('tasks/result', { taskId })
      expect(taskResult.result?.['status']).toBe('completed')
      expect(textOf(taskResult.result)).toContain('done: true')
      expect(taskResult.result?.['structuredContent']).toMatchObject({
        ok: true, untrusted: true, content_trust: 'untrusted_external_data',
        task_id: taskId, task_status: 'completed', data: { done: true },
      })

      // 取消任务并推 task.failed
      const call2 = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const cancelId = String(call2.result?.['taskId'] ?? '')
      const cancelled = await proc.request('tasks/cancel', { taskId: cancelId })
      expect(cancelled.result?.['status']).toBe('cancelled')
      expect(['dispatched', 'unknown', 'not_dispatched']).toContain(cancelled.result?.['dispatchState'])
      const failed = await proc.waitFor(m => m.method === 'notifications/tasks' && m.params?.['taskId'] === cancelId)
      expect(failed.params?.['name']).toBe('task.failed')
      expect(failed.params?.['status']).toBe('cancelled')
      expect(ctx.state.slowAborts).toBe(1)

      // 敏感工具原位审批：allow_once 生效
      const uploadPromise = proc.request('tools/call', { name: 'webpage_file', arguments: { action: 'upload' } })
      const elic = await proc.waitFor(m => m.method === 'elicitation/create')
      const elicParams = elic.params as Record<string, unknown>
      expect(elicParams['mode']).toBe('form')
      expect(String(elicParams['message'])).toContain('webpage_file')
      expect(String(JSON.stringify(elicParams['requestedSchema']))).toContain('allow_once')
      proc.respond(elic.id!, { action: 'accept', content: { decision: 'allow_once' } })
      const uploadResponse = await uploadPromise
      expect(uploadResponse.result?.['isError']).toBe(false)
      expect(textOf(uploadResponse.result)).toContain('uploaded: 1')
      expect(uploadResponse.result?.['structuredContent']).toMatchObject({ ok: true, untrusted: true, data: { uploaded: 1 } })
      expect(ctx.state.uploadCalls).toBe(1)

      // 拒绝不派发
      const deniedPromise = proc.request('tools/call', { name: 'webpage_file', arguments: { action: 'upload' } })
      const elic2 = await proc.waitFor(m => m.method === 'elicitation/create' && m.id !== elic.id)
      proc.respond(elic2.id!, { action: 'accept', content: { decision: 'deny' } })
      const deniedResponse = await deniedPromise
      expect(deniedResponse.result?.['isError']).toBe(true)
      expect(textOf(deniedResponse.result)).toContain('拒绝')
      expect(ctx.state.uploadCalls).toBe(1)

      // 人工接管原位挂起，accept 后继续执行
      ctx.state.humanHolding = true
      const mousePromise = proc.request('tools/call', { name: 'webpage_interact', arguments: { session_id: 'tab-1', action: 'click', ref: 'e1' } })
      const elic3 = await proc.waitFor(m => m.method === 'elicitation/create' && m.id !== elic.id && m.id !== elic2.id)
      ctx.state.humanHolding = false
      proc.respond(elic3.id!, { action: 'accept' })
      const mouseResponse = await mousePromise
      expect(mouseResponse.result?.['isError']).toBe(false)
      expect(ctx.state.mouseCalls).toBe(1)
      expect(proc.messages.some(m => m.method === 'notifications/tools/list_changed')).toBe(false)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('events 能力走 SSE 并推送 notifications/events，task.completed 后仍可 tasks/result', async () => {
    const ctx = await startServer('all')
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'events-client', version: '1.0' },
        capabilities: { tasks: {}, extensions: { 'io.modelcontextprotocol/events': {} } },
      })
      expect(init.error).toBeUndefined()
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const nav = await proc.request('tools/call', { name: 'webpage_navigate', arguments: { session_id: 'tab-1', url: 'https://example.com/' } })
      expect(nav.result?.['isError']).toBe(false)
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const taskId = String(call.result?.['taskId'] ?? '')
      expect(taskId).not.toBe('')
      const event = await proc.waitFor(m => m.method === 'notifications/events' && (m.params?.['name'] === 'task.completed') && ((m.params?.['data'] as Record<string, unknown> | undefined)?.['taskId'] === taskId))
      expect(typeof event.params?.['sessionId']).toBe('string')
      expect(event.params?.['cursor']).toBeTypeOf('number')
      expect(proc.messages.some(m => m.method === 'notifications/tasks')).toBe(false)
      const result = await proc.request('tasks/result', { taskId })
      expect(textOf(result.result)).toContain('done: true')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('未声明 tasks 的客户端同步拿完整结果，不返回任务句柄', async () => {
    const ctx = await startServer('all')
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'plain-client', version: '1.0' },
        capabilities: {},
      })
      expect(init.error).toBeUndefined()
      expect(init.result?.['capabilities']).toEqual({ tools: {}, resources: { subscribe: true } })
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      expect(call.result?.['taskId']).toBeUndefined()
      expect(call.result?.['isError']).toBe(false)
      expect(textOf(call.result)).toContain('done: true')
      expect(call.result?.['structuredContent']).toMatchObject({ ok: true, untrusted: true, data: { done: true } })
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('大结果文本只留极简摘要，structuredContent 提供逐项状态且标注不可信', async () => {
    const bigText = 'PAGE-CONTENT-'.repeat(800)
    const ctx = await startServer('all', {
      webpage_snapshot: makeDefinition('webpage_snapshot', async () => ({
        transport_used: 'mixed',
        completed: ['https://a.example/'],
        remaining: [],
        pages: [
          { url: 'https://a.example/', status: 200, transport_used: 'fetch', ok: true, source: 'L0', text: bigText, content_len: bigText.length },
          { url: 'https://b.example/', status: 403, transport_used: 'tab_escalated', ok: false, source: 'L1', error: 'forbidden', errorCode: 'HTTP_403' },
        ],
      })),
    })
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18', clientInfo: { name: 'plain-client', version: '1.0' }, capabilities: {},
      })
      expect(init.error).toBeUndefined()
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const text = textOf(call.result)
      expect(text).toContain('https://a.example/')
      expect(text).toContain('transport_used=fetch')
      expect(text).toContain('status=403')
      expect(text).toContain('errorCode=HTTP_403')
      expect(text).toContain('preview="PAGE-CONTENT-')
      expect(text).not.toContain('PAGE-CONTENT-'.repeat(20))
      expect(text.length).toBeLessThan(2000)
      const structured = call.result?.['structuredContent'] as Record<string, unknown>
      expect(structured).toMatchObject({ ok: true, untrusted: true, content_trust: 'untrusted_external_data' })
      expect((structured['data'] as { pages: unknown[] }).pages).toHaveLength(2)
      expect((structured['data'] as { transport_used: string }).transport_used).toBe('mixed')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('快照的人类可读文本保留 outline 与 refs，structuredContent 按 AC-08 保留控制面', async () => {
    const outline = '- button "提交" [ref=e1]\n- text "正文内容，不能被摘要截断"'
    const refs = [{ ref: 'e1', role: 'button', name: '提交' }]
    const data = {
      session_id: 'tab-1', url: 'https://example.com/', title: 'Example', epoch: 1,
      outline, refs, truncated: false, outline_lines: 2,
    }
    const definition = {
      ...makeDefinition('webpage_snapshot', async () => data),
      output: {
        render: () => [{ type: 'text', text: `Snapshot of https://example.com/\n${outline}\n1 actionable control [ref=eN]` }],
      },
    } as unknown as ToolDefinition
    const ctx = await startServer('all', { webpage_snapshot: definition })
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18', clientInfo: { name: 'plain-client', version: '1.0' }, capabilities: {},
      })
      expect(init.error).toBeUndefined()
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const text = textOf(call.result)
      expect(text).toContain(outline)
      expect(text).toContain('[ref=e1]')
      expect(text).toContain('1 actionable control')
      expect(text).not.toContain('[2 items]')
      const structured = call.result?.['structuredContent'] as Record<string, unknown>
      // AC-08：文本轨已完整携带 outline/refs，structuredContent.data 保留控制面与 counts，剔除重复大字段。
      const slim = structured['data'] as Record<string, unknown>
      expect(slim['session_id']).toBe('tab-1')
      expect(slim['url']).toBe(data.url)
      expect(slim['epoch']).toBe(1)
      expect(slim).not.toHaveProperty('outline')
      expect(slim).not.toHaveProperty('refs')
      expect(slim['counts']).toMatchObject({ refs: data.refs.length })
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('常驻 MCP 进程在网关重启（bootId 变化）后停止旧轮询并清空任务缓存，tasks/result 不返回旧结果', async () => {
    const ctx = await startServer('all')
    const proc = new McpProc(ctx.env)
    let restarted: Awaited<ReturnType<typeof startServer>> | undefined
    try {
      await proc.request('initialize', {
        protocolVersion: '2025-06-18', clientInfo: { name: 'restart-cache', version: '1.0' },
        capabilities: { tasks: {}, extensions: { 'io.modelcontextprotocol/events': {} } },
      })
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const taskId = String(call.result?.['taskId'] ?? '')
      expect(taskId).not.toBe('')
      const completeDeadline = Date.now() + 6_000
      let completed = false
      while (Date.now() < completeDeadline) {
        const poll = await proc.request('tasks/result', { taskId })
        if (textOf(poll.result).includes('done: true')) { completed = true; break }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(completed).toBe(true)

      const identity = ctx.identity
      await ctx.server.dispose()
      restarted = await startServer('all', {}, identity)

      const deadline = Date.now() + 18_000
      let invalidated = false
      let lastAfter: RpcMessage | undefined
      while (Date.now() < deadline) {
        const after = await proc.request('tasks/result', { taskId })
        lastAfter = after
        if (after.error !== undefined || after.result?.['status'] === 'failed') { invalidated = true; break }
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      expect(invalidated, JSON.stringify({ lastAfter, stderr: proc.stderr.slice(-800) })).toBe(true)
    } finally {
      proc.child.kill()
      ctx.restoreEnv()
      if (restarted !== undefined) {
        restarted.restoreEnv()
        try { await restarted.server.dispose() } catch {}
      }
      try { await ctx.server.dispose() } catch {}
    }
  }, 25_000)

  it('工具异常且派发状态未知时文本轨保留 unknown 警示与错误信息', async () => {
    const ctx = await startServer('all', {
      webpage_snapshot: makeDefinition('webpage_snapshot', async () => { throw new Error('连接中断') }),
    })
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18', clientInfo: { name: 'plain-client', version: '1.0' }, capabilities: {},
      })
      expect(init.error).toBeUndefined()
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const text = textOf(call.result)
      expect(text).toContain('派发状态：unknown')
      expect(text).toContain('连接中断')
      const structured = call.result?.['structuredContent'] as Record<string, unknown>
      expect(structured['dispatch_state']).toBe('unknown')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('任务句柄跨会话隔离，且网关重启后旧句柄失效不重放', async () => {
    const ctx = await startServer('all')
    const proc = new McpProc(ctx.env)
    try {
      await proc.request('initialize', {
        protocolVersion: '2025-06-18', clientInfo: { name: 'tasks-client', version: '1.0' }, capabilities: { tasks: {} },
      })
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const call = await proc.request('tools/call', { name: 'webpage_snapshot', arguments: { session_id: 'tab-1' } })
      const taskId = String(call.result?.['taskId'] ?? '')
      expect(taskId).not.toBe('')
      await proc.waitFor(m => m.method === 'notifications/tasks' && m.params?.['taskId'] === taskId && m.params?.['status'] === 'completed')

      const other = new McpProc(ctx.env)
      try {
        await other.request('initialize', {
          protocolVersion: '2025-06-18', clientInfo: { name: 'other-session', version: '1.0' }, capabilities: { tasks: {} },
        })
        other.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
        const foreign = await other.request('tasks/get', { taskId })
        expect(JSON.stringify(foreign.error ?? foreign.result)).toMatch(/任务不存在或已过期|GATEWAY_TASK_NOT_FOUND/u)
      } finally {
        other.child.kill()
      }

      const identity = ctx.identity
      await ctx.server.dispose()
      const restarted = await startServer('all', {}, identity)
      const after = new McpProc(restarted.env)
      try {
        await after.request('initialize', {
          protocolVersion: '2025-06-18', clientInfo: { name: 'after-restart', version: '1.0' }, capabilities: { tasks: {} },
        })
        after.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
        const stale = await after.request('tasks/result', { taskId })
        expect(JSON.stringify(stale.error ?? stale.result)).toMatch(/任务不存在或已过期|GATEWAY_TASK_NOT_FOUND/u)
      } finally {
        after.child.kill()
        restarted.restoreEnv()
        await restarted.server.dispose()
      }
    } finally {
      proc.child.kill()
      ctx.restoreEnv()
      try { await ctx.server.dispose() } catch {}
    }
  })

  it('仅声明 url elicitation 的 MCP 客户端不会收到 dsh:// 死链，直接取消且不派发操作', async () => {
    const ctx = await startServer('navigate,snapshot,interact,tabs')
    try {
      const proc = new McpProc(ctx.env)
      const init = await proc.request('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'url-only-client', version: '1.0' },
        capabilities: { elicitation: { url: {} } },
      })
      expect(init.error).toBeUndefined()
      proc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const uploadResponse = await proc.request('tools/call', { name: 'webpage_file', arguments: { action: 'upload' } })
      expect(uploadResponse.result?.['isError']).toBe(true)
      expect(textOf(uploadResponse.result)).toContain('取消')
      expect(proc.messages.some(m => m.method === 'elicitation/create')).toBe(false)
      expect(JSON.stringify(proc.messages)).not.toContain('dsh://webops/elicitation/')
      expect(ctx.state.uploadCalls).toBe(0)
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })
})

describe('CLI 帮助与目录一致性', () => {
  it('默认 session_id 的例外工具列表来自同一来源且不提及不存在的工具', async () => {
    const child = spawn(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e',
      "import('./src/peripheral/cli.ts').then(async m => { process.exitCode = await m.main(['--help']) })",
    ], { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    let stdoutText = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdoutText += chunk })
    const code = await new Promise<number | null>(resolve => { child.on('exit', code => resolve(code)) })
    expect(code).toBe(0)
    expect(stdoutText).toContain('（webpage_navigate/webpage_tabs 除外）')
    expect(stdoutText).not.toContain('webpage_tools')
  })
})

describe('CLI events 命令', () => {
  it('支持 --since/--wait 命中事件返回 0，--timeout 超时返回 1', async () => {
    const ctx = await startServer('all')
    try {
      const runCli = (args: string[]): ChildProcessWithoutNullStreams & { stdoutText: () => string; stderrText: () => string; done: Promise<number | null> } => {
        const child = spawn(process.execPath, [
          '--import', 'tsx', '--input-type=module', '-e',
          "import('./src/peripheral/cli.ts').then(async m => { process.exitCode = await m.main(process.argv.slice(1)) })",
          '--', ...args,
        ], { cwd: process.cwd(), env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'] })
        children.push(child)
        let stdoutText = ''
        let stderrText = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => { stdoutText += chunk })
        child.stderr.on('data', (chunk: string) => { stderrText += chunk })
        const done = new Promise<number | null>(resolve => { child.on('exit', code => resolve(code)) })
        return Object.assign(child, { stdoutText: () => stdoutText, stderrText: () => stderrText, done })
      }
      const alias = 'cli-events-alias'
      const sessionFile = join(ctx.identity.sessionRoot, 'inst', `${alias}.json`)
      const listener = runCli(['--instance', 'inst', '--session', alias, 'events', '--since', '0', '--wait', 'download.completed', '--timeout', '4000'])
      const deadline = Date.now() + 3000
      while (!existsSync(sessionFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30))
      expect(existsSync(sessionFile)).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 250))
      const trigger = runCli(['--instance', 'inst', '--session', alias, '--json', 'call', 'webpage_file', JSON.stringify({ session_id: 'tab-1', action: 'listen' })])
      expect(await trigger.done).toBe(0)
      expect(await listener.done).toBe(0)
      const lines = listener.stdoutText().trim().split(/\r?\n/u).filter(line => line.trim() !== '')
      const event = JSON.parse(lines.at(-1)!) as Record<string, unknown>
      expect(event['name']).toBe('download.completed')
      expect(event['sessionId']).toBeTypeOf('string')
      expect(event['data']).toMatchObject({ tab: '#ab-1', name: 'download.txt', bytes: 3 })

      const timedOut = runCli(['--instance', 'inst', '--session', alias, 'events', '--since', '0', '--wait', 'tab.crashed', '--timeout', '150'])
      expect(await timedOut.done).toBe(1)
      expect(timedOut.stderrText()).toContain('超时')
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })

  it('execute 与 call 支持 --file/stdin（剥离 UTF-8 BOM）、--timeout-ms 及编排范式帮助', async () => {
    const received: Record<string, unknown>[] = []
    const debugReceived: Record<string, unknown>[] = []
    const ctx = await startServer('all', {
      webpage_execute: makeDefinition('webpage_execute', async (args) => {
        received.push(args)
        return { ok: true, got: args }
      }),
      webpage_debug: makeDefinition('webpage_debug', async (args) => {
        debugReceived.push(args)
        return { ok: true, got: args }
      }),
    })
    try {
      const root = ctx.identity.dataRoot
      const scriptFile = join(root, 'batch.js')
      const argsFile = join(root, 'args.json')
      writeFileSync(scriptFile, '\uFEFFawait ops.navigate("https://example.com"); return 1')
      writeFileSync(argsFile, '\uFEFF{"session_id":"tab-1","code":"return 2"}')
      const runCli = (args: string[], stdinText?: string) => {
        const child = spawn(process.execPath, [
          '--import', 'tsx', '--input-type=module', '-e',
          "import('./src/peripheral/cli.ts').then(async m => { process.exitCode = await m.main(process.argv.slice(1)) })",
          '--', ...args,
        ], { cwd: process.cwd(), env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'] })
        children.push(child)
        let stdoutText = ''
        let stderrText = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => { stdoutText += chunk })
        child.stderr.on('data', (chunk: string) => { stderrText += chunk })
        if (stdinText !== undefined) {
          child.stdin.write(stdinText)
          child.stdin.end()
        }
        const done = new Promise<number | null>(resolve => { child.on('exit', code => resolve(code)) })
        return { stdoutText: () => stdoutText, stderrText: () => stderrText, done }
      }

      const help = runCli(['--help'])
      expect(await help.done).toBe(0)
      expect(help.stdoutText()).toContain('编排范式')
      expect(help.stdoutText()).toContain('--file')
      expect(help.stdoutText()).toContain('高敏，按策略授权')

      const tools = runCli(['--instance', 'inst', 'tools'])
      expect(await tools.done).toBe(0)
      expect(tools.stdoutText()).toContain('webpage_execute（高敏·已放行）')
      expect(tools.stdoutText()).not.toContain('需外部授权')

      const alias = 'cli-file-alias'
      const fromFile = runCli(['--instance', 'inst', '--session', alias, '--tab', 'tab-1', '--json', 'execute', '--file', scriptFile, '--mode', 'script', '--timeout-ms', '45000'])
      expect(await fromFile.done).toBe(0)
      expect(received.at(-1)).toEqual({
        session_id: 'tab-1',
        code: 'await ops.navigate("https://example.com"); return 1',
        mode: 'script',
        timeout_ms: 45000,
      })

      const fromStdin = runCli(['--instance', 'inst', '--session', alias, '--tab', 'tab-1', '--json', 'execute', '-', '--mode', 'script'], '\uFEFFreturn 3')
      expect(await fromStdin.done).toBe(0)
      expect(received.at(-1)).toEqual({ session_id: 'tab-1', code: 'return 3', mode: 'script' })

      const conflict = runCli(['--instance', 'inst', '--session', alias, '--tab', 'tab-1', 'execute', '--file', scriptFile, 'return 1'])
      expect(await conflict.done).toBe(1)
      expect(conflict.stderrText()).toContain('互斥')

      const callFromFile = runCli(['--instance', 'inst', '--session', alias, '--json', 'call', 'webpage_execute', '--file', argsFile])
      expect(await callFromFile.done).toBe(0)
      expect(received.at(-1)).toEqual({ session_id: 'tab-1', code: 'return 2' })

      const mouseAlias = 'cli-mouse-alias'
      const opened = runCli(['--instance', 'inst', '--session', mouseAlias, 'open', 'https://example.com/'])
      expect(await opened.done).toBe(0)
      const mouse = runCli(['--instance', 'inst', '--session', mouseAlias, '--json', 'call', 'webpage_interact', JSON.stringify({ action: 'click', ref: 'e1' })])
      expect(await mouse.done).toBe(0)
      expect(ctx.state.mouseCalls).toBe(1)
      expect(mouse.stdoutText()).toContain('tab-1')

      const missing = runCli(['--instance', 'inst', '--session', 'cli-no-tab', 'call', 'webpage_interact', JSON.stringify({ action: 'click', ref: 'e1' })])
      expect(await missing.done).toBe(1)
      expect(missing.stderrText()).toContain('需要 session_id')

      const shot = runCli(['--instance', 'inst', '--session', alias, '--tab', 'tab-1', '--json', 'screenshot', '--ref', 'e1', '--full-page'])
      expect(await shot.done).toBe(0)
      expect(debugReceived.at(-1)).toEqual({ session_id: 'tab-1', action: 'screenshot', ref: 'e1', full_page: true })
    } finally {
      ctx.restoreEnv()
      await ctx.server.dispose()
    }
  })
})
