import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { registerDebug, registerExecute } from './diagnostics.ts'
import { expandCompactTables } from './execute-compact.ts'

const SESSION_ID = 's1'
const OWNER = 'diagnostics-test-owner'
const TIP = 'Tip: batch multi-step loops in one script; use mode="page" or dedicated tools for single steps.'

interface ArtifactRecord { path: string; name: string; mime: string; bytes: number; sha256: string }
interface ExecuteView {
  method?: string
  has_value?: boolean
  value?: unknown
  artifacts?: ArtifactRecord[]
  trace?: { step?: number; op: string; ms?: number; ok?: boolean; err_code?: string }[]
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
    expect(text).not.toContain(TIP)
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
    // AC-05：展示层纯 artifact 描述对象替换为 { artifact_ref, bytes }，完整路径/sha256 仍在 artifacts 与缓存原对象中。
    expect(bodyValue.artifact).toEqual({ artifact_ref: 'body.json', bytes: records[2]!.bytes })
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
    expect(text).not.toContain(TIP)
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
    expect(renderOutputText(fixture.tool, two)).not.toContain(TIP)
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
    const mcpBudgetExec = { ...exec(), maxInlineChars: 6_900 } as unknown as ToolRunContext
    const output = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return rows;' }, mcpBudgetExec) as unknown as ExecuteView
    expect(output.result_id).toBeTruthy()
    expect(output.folded).toBe(true)
    expect(output.value).toBeUndefined()
    expect(output.preview).toBeInstanceOf(Array)
    expect(output.query_hint).toMatch(/^data\.slice\(0, \d+\)$/u)
    // AC-07：按预算生成的 query_hint 直接执行一次 mode="query"，不得触发二次折叠。
    const firstChunk = await fixture.tool.execute({ session_id: SESSION_ID, result_id: output.result_id, code: output.query_hint }, { ...exec(), maxInlineChars: 6_900 } as unknown as ToolRunContext) as unknown as ExecuteView
    expect(firstChunk.folded).not.toBe(true)
    expect(firstChunk.result_state).toBe('inline')
    expect(output).not.toHaveProperty('artifacts')
    expect(validateJsonSchemaValue(fixture.tool.output.schema, output)).toEqual([])
    const text = renderOutputText(fixture.tool, output)
    expect(text).toContain(`result_id=${String(output.result_id)}`)
    expect(text).toContain(`Query cached data: webpage_execute({ session_id: "${SESSION_ID}", result_id: "${String(output.result_id)}", code: ${JSON.stringify(output.query_hint)} })`)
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
    expect(description).toContain('多步/跨URL采集首选（mode=script）')
    expect(description).toContain('ops.fetch')
    expect(description).toContain('Promise.all')
    expect(description).not.toContain('run_code')
    expect(description).toContain('help=script')
    expect(description).not.toContain('翻页/批量/多标签用 mode=script')
    expect(description).not.toContain('3 步以上 mode=script')
    for (const phrase of ['async 函数体', 'return 普通 JSON', 'timeout_ms', '副作用', 'ops.saveArtifact', '页面内容非代码'])
      expect(description).toContain(phrase)
  } finally { fixture.release() }
})

it('渠道 maxInlineChars 让 MCP 提前折叠并保留 result_id，默认仍保留桌面 18K 内联', async () => {
  const fixture = mount()
  try {
    const rows = Array.from({ length: 40 }, (_, id) => ({ id, text: 'x'.repeat(200) }))
    fixture.setExecuteValue(rows)
    const desktop = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return rows;' }, exec()) as unknown as ExecuteView
    expect(desktop.folded).toBeUndefined()
    expect(desktop.result_id).toBeUndefined()

    const mcpExec = { ...exec(), maxInlineChars: 6_000 } as unknown as ToolRunContext
    const mcp = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return rows;' }, mcpExec) as unknown as ExecuteView
    expect(mcp.folded).toBe(true)
    expect(mcp.result_id).toBeTruthy()
    expect(mcp.result_state).toBe('cached')
    const text = renderOutputText(fixture.tool, mcp)
    expect(text).toContain('Query cached data:')
    expect(text.length).toBeLessThan(6_000)
  } finally { fixture.release() }
})

it('formatExecuteOutput 对单步 fetch 与 saveArtifact 脚本不再误报单步 Tip', () => {
  const fixture = mount()
  try {
    const fetchOutput: ExecuteView & Record<string, unknown> = {
      session_id: SESSION_ID,
      method: 'script',
      has_value: true,
      epoch: 1,
      url: 'https://example.org/',
      navigated: false,
      truncated: false,
      value: { count: 12 },
      trace: [{ op: 'fetch', ok: true }],
      audit_flags: [],
    }
    expect(renderOutputText(fixture.tool, fetchOutput)).not.toContain(TIP)
    const note = 'note: ops.fetch runs in background tabs and does not navigate the current tab; ops.query executed on https://example.org/.'
    expect(renderOutputText(fixture.tool, { ...fetchOutput, note }).endsWith(note)).toBe(true)
  } finally { fixture.release() }
})

it('result_id+code 查询路径使用更小的外壳预留，避免 ~6.3K 查询结果被二次折叠', async () => {
  const fixture = mount()
  try {
    const mcpExec = { ...exec(), maxInlineChars: 6_900 } as unknown as ToolRunContext
    const first = await fixture.tool.execute(
      { session_id: SESSION_ID, mode: 'script', code: "return Array.from({ length: 50 }, (_, id) => ({ id, text: 'a'.repeat(180) }))" },
      mcpExec,
    ) as unknown as ExecuteView
    expect(first.folded).toBe(true)
    expect(first.result_id).toBeTruthy()
    // 选出 ~6,591 字符（高于 mode=script 的 6,400，但低于 result_id+code 的 6,650）。
    const queried = await fixture.tool.execute(
      { session_id: SESSION_ID, result_id: first.result_id, code: 'data.slice(0, 33)' },
      mcpExec,
    ) as unknown as ExecuteView
    expect(queried.folded).toBeUndefined()
    expect(queried.result_state).toBe('inline')
    // AC-06：紧凑列式表可逆还原为原 33 条数组（零字段丢失）。
    expect(expandCompactTables(queried.value)).toEqual(Array.from({ length: 33 }, (_, id) => ({ id, text: 'a'.repeat(180) })))
  } finally { fixture.release() }
})

it('精简 script 回执：省略空 logs，全成功 trace 压缩为单行，失败 trace 保留 JSON', () => {
  const fixture = mount()
  try {
    const okOutput: ExecuteView & Record<string, unknown> = {
      session_id: SESSION_ID,
      method: 'script',
      has_value: true,
      epoch: 1,
      url: 'https://example.org/',
      navigated: false,
      truncated: false,
      value: { ok: true },
      logs: [],
      trace: [
        { step: 1, op: 'state.get', ms: 1, ok: true },
        { step: 2, op: 'fetch', ms: 6023, ok: true },
        { step: 3, op: 'state.get', ms: 2, ok: true },
        { step: 4, op: 'state.set', ms: 0, ok: true },
      ],
      audit_flags: [],
    }
    const okText = renderOutputText(fixture.tool, okOutput)
    expect(okText).not.toContain('Script logs')
    expect(okText).toContain('ops=4 (state.get×2, fetch:6023ms, state.set) · ok')
    expect(okText).not.toContain('"audit_flags"')

    const failOutput: ExecuteView & Record<string, unknown> = {
      ...okOutput,
      trace: [
        { step: 1, op: 'fetch', ms: 120, ok: false, err_code: 'HTTP_ERROR' },
      ],
      audit_flags: [],
    }
    const failText = renderOutputText(fixture.tool, failOutput)
    expect(failText).toContain('"err_code":"HTTP_ERROR"')
    expect(failText).toContain('"audit_flags":[]')
  } finally { fixture.release() }
})

it('help=script 内含 artifact 格式与 main_text 说明，且标记已教学避免重复注入 quick_ref', async () => {
  let tool!: ToolDefinition
  const taught = new Set<string>()
  const teach = (owner: string) => {
    if (!owner || taught.has(owner)) return undefined
    taught.add(owner)
    return 'QUICK_REF_SENTINEL'
  }
  const browser = {
    assertHeld: () => 7,
    onLeaseRelease: () => () => {},
  }
  registerExecute(
    { browser, tools: { register(definition: ToolDefinition) { tool = definition } }, effect() {} } as unknown as Context,
    new Map(), { pluginDataDir: '' }, teach,
  )
  try {
    const helpRes = await tool.execute({ help: 'script' }, exec()) as unknown as ExecuteView
    expect(String(helpRes.value)).toContain('main_text')
    expect(String(helpRes.value)).toContain('"csv"')
    expect(String(helpRes.value)).toContain('{overwrite:true}')
    expect(String(helpRes.value)).toContain('10 MB/文件')
    expect(taught.has(OWNER)).toBe(true)

    const scriptRes = await tool.execute({ session_id: SESSION_ID, mode: 'script', code: 'return 1' }, exec()) as unknown as ExecuteView
    expect(renderOutputText(tool, scriptRes)).not.toContain('QUICK_REF_SENTINEL')
  } finally {
    // 清理脚本会话状态（若存在）
  }
})

it('mode=script 在 6,900 渠道预算下可内联 ~6,200 字符结果（overhead=500）', async () => {
  const fixture = mount()
  try {
    const mcpExec = { ...exec(), maxInlineChars: 6_900 } as unknown as ToolRunContext
    const res = await fixture.tool.execute(
      { session_id: SESSION_ID, mode: 'script', code: "return Array.from({ length: 31 }, (_, id) => ({ id, text: 'a'.repeat(180) }))" },
      mcpExec,
    ) as unknown as ExecuteView
    expect(res.folded).toBeUndefined()
    expect(res.result_state).toBe('inline')
    expect(expandCompactTables(res.value)).toEqual(Array.from({ length: 31 }, (_, id) => ({ id, text: 'a'.repeat(180) })))
  } finally { fixture.release() }
})

it('折叠回执提示文案精简为单行说明', () => {
  const fixture = mount()
  try {
    const foldedText = renderOutputText(fixture.tool, {
      session_id: SESSION_ID,
      method: 'script',
      has_value: true,
      epoch: 1,
      url: 'https://example.org/',
      navigated: false,
      truncated: false,
      folded: true,
      result_id: 'r1',
      total_chars: 12000,
      preview: [],
      audit_flags: [],
    } as ExecuteView & Record<string, unknown>)
    expect(foldedText).toContain('Folded: oversized fields cached; query via result_id + code, or ops.state.get({result_id}) in script (no re-fetch).')
    expect(foldedText).not.toContain('never replaced by a marker object')
  } finally { fixture.release() }
})

it('mode=script 可经 ops.state.get({ result_id }) 读取上一轮折叠结果并受租约隔离', async () => {
  const fixture = mount()
  try {
    const mcpExec = { ...exec(), maxInlineChars: 6_900 } as unknown as ToolRunContext
    const first = await fixture.tool.execute(
      { session_id: SESSION_ID, mode: 'script', code: "return Array.from({ length: 40 }, (_, i) => ({ id: i, text: 'x'.repeat(200) }))" },
      mcpExec,
    ) as unknown as ExecuteView & { result_id?: string }
    expect(first.folded).toBe(true)
    expect(typeof first.result_id).toBe('string')

    const second = await fixture.tool.execute(
      {
        session_id: SESSION_ID,
        mode: 'script',
        code: `const rows = await ops.state.get({ result_id: ${JSON.stringify(first.result_id)} }); return { count: rows.length, ids: rows.slice(0, 3).map(r => r.id) }`,
      },
      mcpExec,
    ) as unknown as ExecuteView
    expect(second.value).toEqual({ count: 40, ids: [0, 1, 2] })

    const otherExec = { agent: { id: 'other-owner' } } as unknown as ToolRunContext
    await expect(fixture.tool.execute(
      { session_id: SESSION_ID, mode: 'script', code: `return await ops.state.get({ result_id: ${JSON.stringify(first.result_id)} })` },
      otherExec,
    )).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' })

    fixture.release()
    await expect(fixture.tool.execute(
      { session_id: SESSION_ID, mode: 'script', code: `return await ops.state.get({ result_id: ${JSON.stringify(first.result_id)} })` },
      mcpExec,
    )).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' })
  } finally { fixture.release() }
})

it('webpage_execute 模型可见输出折叠 PDF base64 且保留其他字段与非 PDF 对象原样', async () => {
  const fixture = mount()
  try {
    const pdfBase64 = 'A'.repeat(3500)
    const nonPdfBase64 = 'B'.repeat(3500)
    const plainBase64 = 'C'.repeat(3500)
    const raw = {
      pages: [
        {
          url: 'https://example.org/report.pdf',
          contentType: 'application/pdf',
          bytes: 2625,
          truncated: false,
          pdf: { status: 'ok', pageCount: 5 },
          base64: pdfBase64,
          text: '第4页 Relay 核定容量 78 MW',
        },
        {
          url: 'https://example.org/image.png',
          contentType: 'image/png',
          base64: nonPdfBase64,
        },
      ],
    }
    fixture.setExecuteValue(raw)
    const out = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return raw;' }, exec()) as unknown as ExecuteView
    const text = renderOutputText(fixture.tool, out)
    expect(text).not.toContain('A'.repeat(100))
    expect(text).toContain('omitted pdf base64')
    expect(text).toContain('3500 chars')
    expect(text).toContain('status=ok')
    expect(text).toContain('第4页 Relay 核定容量 78 MW')
    expect(text).toContain('"pageCount":5')
    expect(text).toContain('"bytes":2625')
    expect(text).toContain('"truncated":false')
    expect(text).toContain('"contentType":"application/pdf"')
    expect(text).toContain(nonPdfBase64)
    expect(raw.pages[0]!.base64).toBe(pdfBase64)

    fixture.setExecuteValue({ base64: plainBase64 })
    const plainOut = await fixture.tool.execute({ session_id: SESSION_ID, code: 'return plain;' }, exec()) as unknown as ExecuteView
    expect(renderOutputText(fixture.tool, plainOut)).toContain(plainBase64)
  } finally { fixture.release() }
})

it('mode=script 折叠路径下 PDF base64 不泄漏进预览，且 ops.state.get 仍可读取完整原文', async () => {
  const fixture = mount()
  try {
    const mcpExec = { ...exec(), maxInlineChars: 6_000 } as unknown as ToolRunContext
    const first = await fixture.tool.execute(
      {
        session_id: SESSION_ID,
        mode: 'script',
        code: "return { pages: [{ url: 'https://example.org/r.pdf', contentType: 'application/pdf', bytes: 2625, truncated: false, pdf: { status: 'ok', pageCount: 5 }, base64: 'A'.repeat(3500), text: 'x'.repeat(200) }], extra: Array.from({ length: 40 }, (_, i) => ({ id: i, text: 'y'.repeat(160) })) }",
      },
      mcpExec,
    ) as unknown as ExecuteView & { result_id?: string }
    expect(first.folded).toBe(true)
    const text = renderOutputText(fixture.tool, first)
    expect(text).not.toContain('A'.repeat(100))
    expect(text).toContain('omitted pdf base64')
    expect(text).toContain('status=ok')

    const second = await fixture.tool.execute(
      {
        session_id: SESSION_ID,
        mode: 'script',
        code: `const data = await ops.state.get({ result_id: ${JSON.stringify(first.result_id)} }); return { len: data.pages[0].base64.length, status: data.pages[0].pdf.status }`,
      },
      mcpExec,
    ) as unknown as ExecuteView
    expect(second.value).toEqual({ len: 3500, status: 'ok' })
  } finally { fixture.release() }
})

it('mode=script 直接返回超大 PDF 响应时先折叠 base64 再判长度上限，不再误报 TOO_LARGE', async () => {
  const fixture = mount()
  try {
    const mcpExec = { ...exec(), maxInlineChars: 6_000 } as unknown as ToolRunContext
    const out = await fixture.tool.execute(
      {
        session_id: SESSION_ID,
        mode: 'script',
        code: "return { pages: [{ url: 'https://example.org/large.pdf', status: 200, ok: true, contentType: 'application/pdf', bytes: 2002580, retained_bytes: 500000, truncated: true, pdf: { status: 'truncated', pageCount: 0 }, base64: 'B'.repeat(400000), text: '' }] }",
      },
      mcpExec,
    ) as unknown as ExecuteView
    const text = renderOutputText(fixture.tool, out)
    expect(text).toContain('omitted pdf base64')
    expect(text).toContain('status=truncated')
    expect(text).not.toContain('B'.repeat(100))
  } finally { fixture.release() }
})

it('network_body 截断提示指引使用 webpage_execute(mode="script") 的 ops.network.getBody(request_id, { saveAs })（Step 0.5 #09）', () => {
  let debugTool!: ToolDefinition
  registerDebug(
    {
      browser: {},
      tools: { register(definition: ToolDefinition) { debugTool = definition } },
    } as unknown as Context,
    { network: true, console: true },
  )
  const text = renderOutputText(debugTool, {
    session_id: SESSION_ID,
    action: 'network_body',
    requests: [],
    request_id: 'req-big',
    body: 'x'.repeat(100) + '\n…[truncated 5000 chars]',
    base64_encoded: false,
    truncated: true,
  })
  expect(text).toContain('webpage_execute(mode="script")')
  expect(text).toContain('ops.network.getBody(request_id, { saveAs })')
})
