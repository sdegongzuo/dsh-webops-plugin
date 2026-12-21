import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { apply } from '../index.ts'
import { ExecuteResultStore, EXECUTE_RESULT_TTL_MS } from './execute-result-store.ts'

function mount(execute = true) {
  const tools = new Map<string, ToolDefinition>()
  let reads = 0
  let generation = '1'
  let release!: (session: string) => void
  const browser = {
    onLeaseRelease: () => () => {},
    onLeaseEnd(fn: typeof release) { release = fn; return () => {} },
    assertHeld: () => generation,
    async network({ sessionId, requestId }: { sessionId: string; requestId: string }) {
      reads++
      if (requestId === 'fail') throw new Error('读取失败')
      if (requestId === 'rotate') generation += 'x'
      return { sessionId, requestId, base64Encoded: requestId === 'binary', truncated: requestId === 'short',
        body: requestId === 'invalid' ? '{' : JSON.stringify({ rows: [requestId] }) }
    },
  }
  apply({ browser, tools: { register: (tool: ToolDefinition) => tools.set(tool.name, tool), get: () => undefined },
    systemPrompt: { section() {} }, effect() {}, on() {}, get() {}, logger: { warn() {} },
  } as unknown as Context, { execute })
  async function invoke(name: string, params: Record<string, unknown>, owner = 'a') {
    const tool = tools.get(name)!
    const args = { session_id: 's', ...params }
    const out = await tool.execute(args, { agent: { id: owner } } as unknown as ToolRunContext)
    expect(validateJsonSchemaValue(tool.output.schema, out)).toEqual([])
    const block = tool.output.render?.(args, out as never)[0]
    return { ...out as { result_id?: string; artifact?: { path: string } }, text: block?.type === 'text' ? block.text : '' }
  }
  return {
    body: (request_id: string) => invoke('webpage_debug', { action: 'network_body', request_id }),
    query: (args: Record<string, unknown>, owner?: string) => invoke('webpage_execute', args, owner),
    reads: () => reads, end: () => release('s'),
  }
}

it('9 个请求读取 14 次仅派发 9 次，单条查询和倒序导出共用缓存', async () => {
  const h = mount()
  try {
    const ids = Array.from({ length: 9 }, (_, i) => String(i))
    const initial = await Promise.all(ids.map(h.body))
    for (const [i, id] of ids.slice(0, 5).entries()) {
      const result_id = initial[i]!.result_id
      expect(result_id).toBeTruthy()
      const hit = await h.body(id)
      expect(hit).toMatchObject({ cached: true, result_id, body: JSON.stringify({ rows: [id] }) })
      expect(hit.text).toContain('request_id=' + id + ' (cached), result_id=' + result_id)
    }
    expect(await h.query({ result_id: initial[0]!.result_id, code: 'data.rows' })).toMatchObject({ value: ['0'] })
    const result_ids = initial.map(r => r.result_id).reverse()
    const out = await h.query({ result_ids, code: 'data.flatMap(p=>p.rows)', export_as: 'json' })
    expect(JSON.parse(readFileSync(out.artifact!.path, 'utf8'))).toEqual(ids.reverse())
    expect(out.text).toContain('Reused 9 cached result(s) as data[]; no browser code or refetch ran.')
    expect(h.reads()).toBe(9)
  } finally { h.end() }
})

it('并发完成保留原 ID，跨持有者、会话、租约和失效批次均拒绝', async () => {
  const h = mount()
  const [a, b] = await Promise.all([h.body('x'), h.body('x')])
  expect(a.result_id).toBeTruthy()
  expect(a.result_id).toBe(b.result_id)
  const q = { result_ids: [a.result_id], code: 'data' }
  await expect(h.query(q, 'b')).rejects.toThrow(/unavailable/)
  await expect(h.query({ ...q, session_id: 'other' })).rejects.toThrow(/unavailable/)
  await expect(h.query({ ...q, result_ids: [a.result_id, 'missing'], export_as: 'json' })).rejects.toThrow(/unavailable/)
  expect(await h.body('rotate')).not.toHaveProperty('result_id')
  await expect(h.query(q)).rejects.toThrow(/unavailable/)
  const c = await h.body('x')
  expect(c.result_id).not.toBe(a.result_id)
  h.end()
  await expect(h.query({ result_id: c.result_id })).rejects.toThrow(/unavailable/)
})

it('禁用执行工具或正文不可用时不缓存，读取失败可重试', async () => {
  expect(await mount(false).body('ok')).not.toHaveProperty('result_id')
  const h = mount()
  for (let n = 0; n < 2; n++) {
    for (const id of ['short', 'binary', 'invalid']) expect(await h.body(id)).not.toHaveProperty('result_id')
    await expect(h.body('fail')).rejects.toThrow(/读取失败/)
  }
  expect(h.reads()).toBe(8)
})

it('复用不延长有效期，淘汰的条目不能再按键取回', () => {
  let now = 0
  const store = new ExecuteResultStore(() => now)
  const scope = { sessionId: 's', ownerId: 'o', leaseGeneration: '1' }
  store.put(scope, '{}', {}, 'k')
  now = EXECUTE_RESULT_TTL_MS - 1
  expect(store.find(scope, 'k')).toBeDefined()
  now++
  expect(store.find(scope, 'k')).toBeUndefined()
  store.put(scope, '{}', {}, 'k')
  for (let i = 0; i < 16; i++) store.put(scope, '{}', {})
  expect(store.find(scope, 'k')).toBeUndefined()
})

it('批量查询遇到无效列表或冲突参数时在派发前拒绝', async () => {
  const h = mount()
  for (const params of [{ result_ids: [] }, { result_ids: [' '] }, { result_ids: Array(17).fill('a') },
    { result_id: 'a' }, { code: undefined }, { offset: 1 }, { mode: 'page' }]) {
    await expect(h.query({ result_ids: ['a'], code: 'data', ...params })).rejects.toThrow()
  }
  expect(h.reads()).toBe(0)
})
