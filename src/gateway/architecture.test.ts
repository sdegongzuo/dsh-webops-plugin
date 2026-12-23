import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createCatalogCache } from './catalog.ts'
import { GatewayEventStore } from './events.ts'
import { collectArtifactRefs, resolveInvocationStatus, resolveInvocationUrl, resolveRawInvocationTab } from './event-projector.ts'
import {
  capabilitySignature,
  isTaskHandle,
  mapClientElicitationAction,
  mergeClientCapabilities,
  normalizeElicitationAction,
  parseClientCapabilities,
} from './protocol-shared.ts'
import { GatewayRecordStore } from './record-store.ts'
import { loadStoredSession, saveStoredSession, updateStoredLastTabAsync } from './session-store.ts'
import { GatewayTaskStore } from './task-store.ts'
import { toJsonSchema, toolInputSchema } from '../peripheral/schema.ts'
import { STATIC_CATALOG } from './static-catalog.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'webops-arch-'))
  dirs.push(dir)
  return dir
}

describe('architecture modules & root-cause fixes', () => {
  it('shares capability, task handle, and elicitation normalization between gateway and MCP', () => {
    const caps = parseClientCapabilities({
      extensions: { 'io.modelcontextprotocol/tasks': {}, 'io.modelcontextprotocol/edge': {} },
      elicitation: { url: {}, form: {} },
    })
    expect(caps).toEqual({
      tasks: true,
      events: true,
      elicitation: true,
      elicitationModes: { url: true, form: true },
    })
    expect(capabilitySignature(caps)).toBe('[true,true,true,true,true]')
    expect(mergeClientCapabilities(caps, { tasks: false }).tasks).toBe(false)
    expect(isTaskHandle({ taskId: 't1', status: 'working', startedAt: 1, tool: 'x', summary: 'x' })).toBe(true)
    expect(isTaskHandle({ ok: true, taskId: 't1', status: 'working' })).toBe(false)
    expect(normalizeElicitationAction('tool_approval', 'allow')).toBe('allow_once')
    expect(normalizeElicitationAction('human_takeover', 'allow_session')).toBe('accept')
    expect(mapClientElicitationAction({ content: { decision: 'allow_session' } }, 'tool_approval', false))
      .toEqual({ action: 'allow_session', content: { decision: 'allow_session' } })
    expect(mapClientElicitationAction({ action: 'released' }, 'human_takeover', false))
      .toEqual({ action: 'accept' })
    expect(mapClientElicitationAction({}, 'tool_approval', true)).toEqual({ action: 'cancel' })
  })

  it('projects tab, url, status, and artifacts consistently', () => {
    expect(resolveRawInvocationTab({ session_ids: ['t9'] })).toBe('t9')
    expect(resolveRawInvocationTab({ session_ids: ['t1', 't2'] })).toBeUndefined()
    expect(resolveRawInvocationTab({}, { session_id: 't4' })).toBe('t4')
    expect(resolveInvocationUrl({ url: 'https://example.com/a?q=1' }, undefined, '#1')).toBe('https://example.com/a')
    expect(resolveInvocationUrl({}, undefined, '#1', { '#1': { origin: 'https://cached.example/' } })).toBe('https://cached.example/')
    expect(resolveInvocationStatus({ ok: false, dispatchState: 'dispatched', error: { code: 'ERR', message: 'x', execute_state: 'unknown' } }))
      .toBe('unknown')
    expect(resolveInvocationStatus({ ok: false, dispatchState: 'not_dispatched', error: { code: 'BROWSER_HUMAN_HOLDING', message: 'x' } }))
      .toBe('human_takeover')
    expect(collectArtifactRefs({ artifact: { path: '/a', name: 'a.png', mime: 'image/png', bytes: 1, sha256: 'x' } }))
      .toHaveLength(1)
  })

  it('caches catalog view until allow env or definitions change', () => {
    const prev = process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
    try {
      process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = 'all'
      const defs = new Map<string, ToolDefinition>([
        ['webpage_execute', { name: 'webpage_execute', description: 'd1', parameters: {}, output: { schema: {} }, execute: async () => null } as unknown as ToolDefinition],
      ])
      const cache = createCatalogCache(defs)
      const first = cache.get()
      expect(cache.get()).toBe(first)
      expect(cache.digest()).toBeTruthy()
      process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = ''
      const afterEnv = cache.get()
      expect(afterEnv).not.toBe(first)
      expect(afterEnv.warnings).toHaveLength(1)
      defs.set('webpage_navigate', { name: 'webpage_navigate', description: 'n', parameters: {}, output: { schema: {} }, execute: async () => null } as unknown as ToolDefinition)
      expect(cache.get().tools.map(t => t.name)).toContain('webpage_navigate')
    } finally {
      if (prev === undefined) delete process.env['DSH_WEBOPS_EXTERNAL_ALLOW']
      else process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] = prev
    }
  })

  it('tracks GatewayEventStore version only on real mutations or attribution changes', () => {
    const store = new GatewayEventStore('boot-1')
    const v0 = store.currentVersion()
    store.setAttribution(new Map())
    expect(store.currentVersion()).toBe(v0)
    store.setAttribution(new Map([['t1', { source: 'MCP', sessionShort: 'AAA' }]]))
    const v1 = store.currentVersion()
    expect(v1).toBeGreaterThan(v0)
    store.setAttribution(new Map([['t1', { source: 'MCP', sessionShort: 'AAA' }]]))
    expect(store.currentVersion()).toBe(v1)
    store.start({ requestId: 'r1', source: 'MCP', sessionShort: 'AAA', tab: '#1', tool: 'webpage_navigate', time: 1, summary: 'webpage_navigate' })
    expect(store.currentVersion()).toBeGreaterThan(v1)
  })

  it('supports instance-scoped resultReader and asyncHead flush on GatewayRecordStore', () => {
    const root = tempDir()
    const store = new GatewayRecordStore({
      dataRoot: root,
      instanceId: 'inst',
      asyncHead: true,
      resultReader: { read: (resultId, offset) => ({ result_id: resultId, offset, total_chars: 3, chunk: 'abc' }) },
    })
    store.recordAction({ tool: 'webpage_navigate', tabId: 't1', status: 'success', origin: 'https://example.com/' })
    expect(store.readLod2({ result_id: 'res-1', offset: 0, limit: 10 }).chunk).toBe('abc')
    store.flush()
    const head = JSON.parse(readFileSync(join(root, 'records', 'inst', 'head.json'), 'utf8')) as { tabs: Record<string, { origin?: string }> }
    expect(head.tabs['#1']?.origin).toBe('https://example.com/')
  })

  it('flushes head.json synchronously while an async head write is still in flight', async () => {
    const root = tempDir()
    const store = new GatewayRecordStore({ dataRoot: root, instanceId: 'inst', asyncHead: true })
    const internal = store as unknown as { writeHeadAsync(payload: string, gen: number): Promise<void> }
    const original = internal.writeHeadAsync.bind(store)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let writeStarted = false
    internal.writeHeadAsync = async (payload, gen) => {
      writeStarted = true
      await gate
      return original(payload, gen)
    }
    store.recordAction({ tool: 'webpage_navigate', tabId: 't1', status: 'success', origin: 'https://example.com/one' })
    const deadline = Date.now() + 2000
    while (!writeStarted && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    expect(writeStarted).toBe(true)
    store.flush()
    const headPath = join(root, 'records', 'inst', 'head.json')
    const flushed = JSON.parse(readFileSync(headPath, 'utf8')) as { tabs: Record<string, { origin?: string }> }
    expect(flushed.tabs['#1']?.origin).toBe('https://example.com/one')
    release()
    await new Promise(resolve => setTimeout(resolve, 20))
    const after = JSON.parse(readFileSync(headPath, 'utf8')) as { tabs: Record<string, { origin?: string }> }
    expect(after.tabs['#1']?.origin).toBe('https://example.com/one')
  })

  it('records lateOutcome when cancelled task settles after cancel timeout', async () => {
    const terminals: string[] = []
    const store = new GatewayTaskStore({ onTerminal: info => terminals.push(info.task.status) })
    let release!: () => void
    const started = store.start({
      sessionId: 's1',
      requestId: 'r1',
      tool: 'webpage_execute',
      summary: 'slow',
      controller: new AbortController(),
      run: () => new Promise(resolve => {
        release = () => resolve({ ok: true, requestId: 'r1', dispatchState: 'dispatched' })
      }),
    })
    const cancelled = await store.cancel(started.taskId)
    expect(cancelled?.status).toBe('cancelled')
    expect(terminals).toEqual(['cancelled'])
    release()
    await started.settled
    expect(store.get(started.taskId)?.lateOutcome).toBe('completed')
    expect(terminals).toEqual(['cancelled'])
  })

  it('保留取消中的结构化批次进度并移除网页正文', async () => {
    const store = new GatewayTaskStore()
    const started = store.start({
      sessionId: 's1', requestId: 'r-progress', tool: 'webpage_execute', summary: 'batch',
      controller: new AbortController(),
      run: () => new Promise(() => {}),
    })
    store.updateProgress(started.taskId, { checkpoint: {
      checkpoint: { cursor: 4 }, fetch: { batchId: 'b1', completed: ['https://example.com/a'], remaining: ['https://example.com/b'],
        pages: [{ url: 'https://example.com/a', ok: true, transport_used: 'fetch', text: 'secret page body' }] },
    } })
    const task = store.get(started.taskId)
    expect(task?.progress?.checkpoint).toMatchObject({
      checkpoint: { cursor: 4 }, fetch: { batchId: 'b1', completed: ['https://example.com/a'], remaining: ['https://example.com/b'],
        pages: [{ url: 'https://example.com/a', ok: true, transport_used: 'fetch' }] },
    })
    expect(JSON.stringify(task?.progress)).not.toContain('secret page body')
    const cancelled = await store.cancel(started.taskId)
    expect(cancelled?.progress).toEqual(task?.progress)
  })

  it('updates CLI lastTab under alias lock without resurrecting deleted sessions', async () => {
    const root = tempDir()
    const env = { ...process.env, DSH_WEBOPS_SESSION_DIR: root }
    saveStoredSession('inst', {
      alias: 'a1',
      bootId: 'boot-1',
      sessionId: 's1',
      token: 'T'.repeat(43),
      expiresAt: 999999,
      source: 'CLI',
    }, env)
    await updateStoredLastTabAsync('inst', 'a1', 't7', env)
    expect(loadStoredSession('inst', 'a1', env)?.lastTab).toBe('t7')
  })

  it('forwards numeric/string constraint metadata in toJsonSchema', () => {
    const schema = toJsonSchema({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 150, default: 50 },
        name: { type: 'string', minLength: 1, maxLength: 64 },
      },
    }) as { properties: Record<string, Record<string, unknown>> }
    expect(schema.properties['limit']).toEqual({ type: 'integer', minimum: 1, maximum: 150, default: 50 })
    expect(schema.properties['name']).toEqual({ type: 'string', minLength: 1, maxLength: 64 })
  })

  it('toJsonSchema 合并对象级 required 数组并递归转换 oneOf/anyOf', () => {
    const schema = toJsonSchema({
      type: 'object',
      required: ['a', 'b'],
      properties: {
        a: { type: 'string', required: true },
        b: { type: 'string' },
        c: { type: 'string' },
        box: {
          type: 'object',
          required: ['x'],
          properties: { x: { type: 'number' }, y: { type: 'number' } },
        },
      },
      oneOf: [{ type: 'string' }, { type: 'object', required: ['k'], properties: { k: { type: 'integer', required: true } } }],
      anyOf: [{ type: 'null' }, { type: 'number' }],
    }) as { required: string[]; properties: Record<string, Record<string, unknown>>; oneOf: Record<string, unknown>[]; anyOf: unknown[] }
    expect(schema.required).toEqual(['a', 'b'])
    expect((schema.properties['box'] as { required: string[] }).required).toEqual(['x'])
    expect(schema.oneOf[0]).toEqual({ type: 'string' })
    expect((schema.oneOf[1] as { required: string[] }).required).toEqual(['k'])
    expect(schema.anyOf).toEqual([{ type: 'null' }, { type: 'number' }])
  })

  it('MCP toolInputSchema 不丢失 STATIC_CATALOG 中各工具的顶层 required 与 region oneOf', () => {
    for (const tool of STATIC_CATALOG.tools) {
      const params = tool.parameters as Record<string, unknown>
      const inputSchema = toolInputSchema(tool)
      if (Array.isArray(params['required'])) {
        expect(inputSchema['required'], tool.name).toEqual(params['required'])
      }
    }
    const snapshot = STATIC_CATALOG.tools.find(tool => tool.name === 'webpage_snapshot')!
    const snapshotSchema = toolInputSchema(snapshot) as { properties: Record<string, { oneOf?: unknown[] }> }
    expect(snapshotSchema.properties['region']?.oneOf).toHaveLength(2)
    for (const name of ['webpage_snapshot', 'webpage_interact', 'webpage_tabs', 'webpage_debug', 'webpage_file']) {
      const tool = STATIC_CATALOG.tools.find(item => item.name === name)!
      expect(Array.isArray(toolInputSchema(tool)['required']), name).toBe(true)
    }
  })
})
