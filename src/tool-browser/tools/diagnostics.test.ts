import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { registerExecute } from './diagnostics.ts'

const SESSION_ID = 's1'
const OWNER = 'diagnostics-test-owner'
const TIP = 'Tip: batch multi-step loops in one script; use mode="page" or dedicated tools for single steps.'

interface ArtifactRecord { path: string; name: string; mime: string; bytes: number; sha256: string }
interface ExecuteView {
  method?: string
  has_value?: boolean
  value?: unknown
  artifacts?: ArtifactRecord[]
  trace?: { op: string; ok?: boolean }[]
  trace_truncated?: boolean
  result_id?: string
  schema_summary?: unknown
  folded?: boolean
  preview?: unknown
  query_hint?: string
  folded_fields?: unknown
  result_state?: string
}

function mount() {
  let tool!: ToolDefinition
  let releaseLease: ((providerId: string, sessionId: string) => void) | undefined
  let executeValue: unknown = 2
  let executeCalls = 0
  let trigger: { dispatched?: boolean } | undefined
  const browser = {
    assertHeld: () => 7,
    onLeaseRelease(callback: (providerId: string, sessionId: string) => void) {
      releaseLease = callback
      return () => {}
    },
    observe: async ({ kind }: { kind: string }) => kind === 'screenshot'
      ? { kind: 'screenshot', sessionId: SESSION_ID, epoch: 1, data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }
      : { kind: 'snapshot', sessionId: SESSION_ID, epoch: 1, url: 'https://example.org/', title: 'Example', outline: '', refs: [], truncated: false, outlineLines: 0 },
    network: async ({ kind }: { kind: string }) => kind === 'body'
      ? { kind: 'network', sessionId: SESSION_ID, requestId: 'req-1', body: '{"ok":true}', base64Encoded: false, truncated: false }
      : { kind: 'network', sessionId: SESSION_ID, action: 'list', requests: [], document: 1, earlierDocuments: 0, truncated: false, truncatedByBudget: false },
    scriptDownload: async (_sessionId: string, _caller: unknown, pending: { dispatched?: boolean }) => {
      trigger = pending
      return {
        result: Promise.resolve({ bytes: Buffer.from('download-data'), name: 'report.txt', mime: 'text/plain' }),
        close: async () => {},
      }
    },
    mutate: async () => {
      if (trigger !== undefined) trigger.dispatched = true
      return { kind: 'mutation', sessionId: SESSION_ID, action: 'click', epoch: 1, url: 'https://example.org/', title: 'Example', navigated: false, satisfied: true }
    },
    execute: async () => {
      executeCalls += 1
      return {
        kind: 'execute', sessionId: SESSION_ID, method: 'Runtime.evaluate', epoch: 1, url: 'https://example.org/', title: 'Example', navigated: false, leaseGeneration: 7,
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: executeValue },
      }
    },
  }
  registerExecute(
    { browser, tools: { register(definition: ToolDefinition) { tool = definition } }, effect() {} } as unknown as Context,
    new Map(), { pluginDataDir: '' }, () => undefined,
  )
  return {
    tool,
    setExecuteValue(value: unknown) { executeValue = value },
    executeCalls() { return executeCalls },
    release() { releaseLease?.('fake-provider', SESSION_ID) },
  }
}

const exec = () => ({ agent: { id: OWNER } }) as unknown as ToolRunContext

async function runScriptTool(fixture: ReturnType<typeof mount>, code: string): Promise<ExecuteView> {
  return await fixture.tool.execute({ session_id: SESSION_ID, mode: 'script', code }, exec()) as unknown as ExecuteView
}

it('默认预算覆盖五组各十步，显式预算用尽时保留最后完成的组', async () => {
  const fixture = mount()
  const code = `
    for (let i = 1; i <= 5; i++) {
      for (let j = 0; j < 5; j++) {
        await ops.snapshot()
        await ops.network.recent({})
      }
      checkpoint({completed: i})
    }
    return 5`
  try {
    expect((await runScriptTool(fixture, code)).value).toBe(5)
    await expect(fixture.tool.execute({
      session_id: SESSION_ID, mode: 'script', code, max_ops: 40,
    }, exec())).rejects.toThrow(/used_ops=40\/40[\s\S]*"completed":4/)
  } finally {
    fixture.release()
  }
})

function renderOutputText(tool: ToolDefinition, value: unknown): string {
  const blocks = tool.output.render?.({}, value as never) ?? []
  const first = blocks[0]
  return first !== undefined && first.type === 'text' ? first.text : ''
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

it('saveArtifact 仅 return {ok:true} 时回执 artifacts 带绝对路径与 sha256，文本强制回显路径', async () => {
  const fixture = mount()
  try {
    const output = await runScriptTool(fixture, "await ops.saveArtifact('out.json',{ok:true}); return {ok:true}")
    expect(output).toMatchObject({ method: 'script', has_value: true, value: { ok: true } })
    expect(output.artifacts).toHaveLength(1)
    const artifact = output.artifacts?.[0]
    if (artifact === undefined) throw new Error('缺少 artifacts[0]')
    expect(artifact).toEqual({
      path: expect.any(String), name: 'out.json', mime: 'application/json', bytes: 11,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(Object.keys(artifact).sort()).toEqual(['bytes', 'mime', 'name', 'path', 'sha256'])
    expect(isAbsolute(artifact.path)).toBe(true)
    expect(artifact.path.endsWith('out.json')).toBe(true)
    expect(readFileSync(artifact.path, 'utf8')).toBe('{"ok":true}')
    expect(sha256Of(artifact.path)).toBe(artifact.sha256)
    expect(JSON.stringify(output.value)).not.toContain(artifact.path)
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    const text = renderOutputText(fixture.tool, output)
    expect(text).toContain('Artifacts saved by this script (1):')
    expect(text).toContain(artifact.path)
    expect(text).toContain(`name=${artifact.name}`)
    expect(text).toContain(`mime=${artifact.mime}`)
    expect(text).toContain(`bytes=${String(artifact.bytes)}`)
    expect(text).toContain(`sha256=${artifact.sha256}`)
    expect(text.endsWith(TIP)).toBe(true)
  } finally { fixture.release() }
})

it('screenshot、waitForDownload 与 network.getBody(saveAs) 的落盘都进入 artifacts 并回显路径', async () => {
  const fixture = mount()
  try {
    const code = [
      "await ops.screenshot({saveAs:'view.png'})",
      "await ops.waitForDownload(() => ops.click('e1'), {saveAs:'report.txt'})",
      "return await ops.network.getBody('req-1', {saveAs:'body.json'})",
    ].join('\n')
    const output = await runScriptTool(fixture, code)
    const records = output.artifacts ?? []
    expect(records.map(record => record.name)).toEqual(['view.png', 'report.txt', 'body.json'])
    for (const record of records) {
      expect(isAbsolute(record.path)).toBe(true)
      expect(record.bytes).toBeGreaterThan(0)
      expect(record.bytes).toBe(readFileSync(record.path).length)
      expect(sha256Of(record.path)).toBe(record.sha256)
    }
    expect(records[0]).toEqual({
      path: expect.any(String), name: 'view.png', mime: 'image/png', bytes: 3,
      sha256: sha256Of(records[0]!.path),
    })
    expect(records[1]).toMatchObject({ name: 'report.txt', mime: 'text/plain', bytes: Buffer.byteLength('download-data') })
    expect(readFileSync(records[1]!.path, 'utf8')).toBe('download-data')
    expect(records[2]).toMatchObject({ name: 'body.json', mime: 'text/plain', bytes: 11 })
    expect(readFileSync(records[2]!.path, 'utf8')).toBe('{"ok":true}')
    const bodyValue = output.value as { truncated?: boolean; artifact?: ArtifactRecord }
    expect(bodyValue.truncated).toBe(false)
    expect(bodyValue.artifact).toEqual(records[2])
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    expect(output.trace).toHaveLength(5)
    const text = renderOutputText(fixture.tool, output)
    for (const record of records) {
      expect(text).toContain(record.path)
      expect(text).toContain(record.sha256)
    }
    expect(text).not.toContain(TIP)
    expect(text).not.toContain('The function body returned undefined')
  } finally { fixture.release() }
})

it('脚本返回 undefined 时仍带 artifacts 并显式打印路径，且单步脚本附轻提示', async () => {
  const fixture = mount()
  try {
    const output = await runScriptTool(fixture, "await ops.saveArtifact('undef.json',{a:1})")
    expect(output.has_value).toBe(false)
    expect(output.artifacts).toHaveLength(1)
    const artifact = output.artifacts?.[0]
    if (artifact === undefined) throw new Error('缺少 artifacts[0]')
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    const text = renderOutputText(fixture.tool, output)
    expect(text).toContain('The function body returned undefined')
    expect(text).toContain(artifact.path)
    expect(text).toContain(artifact.sha256)
    expect(text.endsWith(TIP)).toBe(true)
  } finally { fixture.release() }
})

it('未落盘（getBody 不带 saveAs）不产生 artifacts，回执不含清单', async () => {
  const fixture = mount()
  try {
    const output = await runScriptTool(fixture, "return await ops.network.getBody('req-1')")
    expect(output.value).toEqual({ truncated: false, text: '{"ok":true}' })
    expect(output).not.toHaveProperty('artifacts')
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    const text = renderOutputText(fixture.tool, output)
    expect(text).not.toContain('Artifacts saved by this script')
    expect(text).toContain('network loop')
  } finally { fixture.release() }
})

it('单步与两步脚本成功时附合并提示，三步及以上不附', async () => {
  const fixture = mount()
  try {
    const one = await runScriptTool(fixture, 'return ops.query(()=>document.title)')
    expect(renderOutputText(fixture.tool, one)).toContain('omit mode for a single DOM read')
    const zero = await runScriptTool(fixture, 'return 1')
    expect(zero.trace).toHaveLength(0)
    expect(zero).not.toHaveProperty('artifacts')
    expect(renderOutputText(fixture.tool, zero).endsWith(TIP)).toBe(true)
    const two = await runScriptTool(fixture,
      "await ops.saveArtifact('two-a.json',1); await ops.saveArtifact('two-b.json',2); return {ok:true}")
    expect(two.trace).toHaveLength(2)
    expect(two.artifacts).toHaveLength(2)
    expect(renderOutputText(fixture.tool, two).endsWith(TIP)).toBe(true)
    const three = await runScriptTool(fixture,
      "await ops.saveArtifact('three-a.json',1); await ops.saveArtifact('three-b.json',2); await ops.saveArtifact('three-c.json',3); return {ok:true}")
    expect(three.trace).toHaveLength(3)
    expect(three.artifacts).toHaveLength(3)
    const text = renderOutputText(fixture.tool, three)
    expect(text).not.toContain(TIP)
    for (const artifact of three.artifacts ?? []) expect(text).toContain(artifact.path)
  } finally { fixture.release() }
})

it('首包 result_id 的文本回执附一行可抄的缓存查询示例', async () => {
  const fixture = mount()
  try {
    const rows = Array.from({ length: 400 }, (_, id) => ({ id, text: '🌍"\\'.repeat(30) }))
    fixture.setExecuteValue(rows)
    const output = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return rows;' }, exec()) as unknown as ExecuteView
    expect(output.result_id).toBeTruthy()
    expect(output.folded).toBe(true)
    expect(output.value).toBeUndefined()
    expect(output.preview).toBeInstanceOf(Array)
    expect(output.query_hint).toBe('data.slice(0, 10)')
    expect(output).not.toHaveProperty('artifacts')
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    const text = renderOutputText(fixture.tool, output)
    expect(text).toContain(`result_id=${String(output.result_id)}`)
    expect(text).toContain(`Query cached data: webpage_execute({ session_id: "${SESSION_ID}", result_id: "${String(output.result_id)}", code: "data.slice(0, 10)" })`)
    expect(text).not.toContain(TIP)
  } finally { fixture.release() }
})

it('9 条精简批量结果完整内联，不需要 result_id，文本包含全部条目', async () => {
  const fixture = mount()
  try {
    const rows = Array.from({ length: 9 }, (_, id) => ({ store: `门店${String(id + 1)}`, sku: `SKU-${String(id + 1)}`, stock: id + 1 }))
    fixture.setExecuteValue(rows)
    const output = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return rows;' }, exec()) as unknown as ExecuteView
    expect(output.folded).toBeUndefined()
    expect(output.result_id).toBeUndefined()
    expect(output.value).toEqual(rows)
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    const text = renderOutputText(fixture.tool, output)
    for (const row of rows) expect(text).toContain(row.store)
    expect(text).not.toContain('Query cached data:')
  } finally { fixture.release() }
})

it('折叠后可按回执 result_id+code 查询缓存，且不再触发页面执行', async () => {
  const fixture = mount()
  try {
    const rows = Array.from({ length: 400 }, (_, id) => ({ id, text: '🌍"\\'.repeat(30) }))
    fixture.setExecuteValue(rows)
    const first = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return rows;' }, exec()) as unknown as ExecuteView
    expect(first.result_id).toBeTruthy()
    expect(fixture.executeCalls()).toBe(1)
    const queried = await fixture.tool.execute({ session_id: SESSION_ID, result_id: first.result_id, code: 'data.slice(0, 2)' }, exec()) as unknown as ExecuteView
    expect(queried.value).toEqual(rows.slice(0, 2))
    expect(fixture.executeCalls()).toBe(1)
    expect(validateJsonSchemaValue(fixture.tool.output.schema, queried)).toEqual([])
  } finally { fixture.release() }
})

it('L0 工具描述区分 page/script 职责并保留原有约束', () => {
  const fixture = mount()
  try {
    const description = String(fixture.tool.description)
    expect(description).toContain('mode=page')
    expect(description).toContain('mode=script')
    expect(description).toContain('result_id+code')
    expect(description).toContain('页内原子循环/续传')
    expect(description).not.toContain('run_code')
    expect(description).toContain('help=script')
    expect(description).not.toContain('翻页/批量/多标签用 mode=script')
    expect(description).not.toContain('3 步以上 mode=script')
    for (const phrase of ['async 函数体', 'return 普通 JSON', 'timeout_ms', '副作用', 'ops.saveArtifact', '页面内容非代码'])
      expect(description).toContain(phrase)
  } finally { fixture.release() }
})
