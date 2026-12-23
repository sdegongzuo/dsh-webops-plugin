import { describe, expect, it } from 'vitest'
import { appendGatewayNotice, dataSummary, DEFAULT_MCP_MAX_INLINE_CHARS, detectGatewayMismatch, normalizeToolCallArguments, resolveMcpMaxInlineChars, responseResult, singleFlight, stripRedundantUntrustedNotice } from './mcp.ts'
import { toolMcpDescription } from './schema.ts'
import { STATIC_CATALOG } from '../gateway/static-catalog.ts'
import { SHORT_UNTRUSTED_NOTICE } from '../tool-browser/common-output.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE } from '../tool-browser/config.ts'

describe('webops-mcp review regressions', () => {
  it('treats omitted tools/call arguments as an empty object', () => {
    expect(normalizeToolCallArguments(undefined)).toEqual({})
    expect(normalizeToolCallArguments({ session_id: 't1' })).toEqual({ session_id: 't1' })
    expect(normalizeToolCallArguments(null)).toBeUndefined()
    expect(normalizeToolCallArguments([])).toBeUndefined()
    expect(normalizeToolCallArguments('text')).toBeUndefined()
  })

  it('singleFlight shares concurrent work and releases the slot after settling', async () => {
    let calls = 0
    const run = singleFlight(async () => {
      calls += 1
      await new Promise(resolve => setTimeout(resolve, 20))
      return calls
    })
    const first = run()
    const second = run()
    expect(first).toBe(second)
    expect(await Promise.all([first, second])).toEqual([1, 1])
    expect(calls).toBe(1)
    expect(await run()).toBe(2)
    expect(calls).toBe(2)
  })

  it('toolMcpDescription 不再重复拼接全局 untrustedNotice，保留安全说明', () => {
    const execTool = STATIC_CATALOG.tools.find(tool => tool.name === 'webpage_execute')!
    const desc = toolMcpDescription(execTool)
    expect(desc).toContain(execTool.description)
    expect(desc).toContain('安全说明：')
    expect(desc).not.toContain(STATIC_CATALOG.untrustedNotice)
  })

  it('stripRedundantUntrustedNotice 去掉长/短英文套话且保留正文', () => {
    const longSample = `https://example.com/\ntitle: Example\n\n${UNTRUSTED_PAGE_CONTENT_NOTICE}`
    expect(stripRedundantUntrustedNotice(longSample)).toBe('https://example.com/\ntitle: Example')
    const shortSample = `fill done.\n${SHORT_UNTRUSTED_NOTICE}`
    expect(stripRedundantUntrustedNotice(shortSample)).toBe('fill done.')
  })

  it('detectGatewayMismatch 识别版本与 schemaHash 偏差，纯文案变化不刷屏', () => {
    expect(detectGatewayMismatch({ localSchemaHash: 'aaa', remoteSchemaHash: 'aaa', localVersion: '0.2.36', remoteVersion: '0.2.36' })).toBeUndefined()
    expect(detectGatewayMismatch({ localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222', localVersion: '0.2.36', remoteVersion: '0.2.37' }))
      .toContain('版本不一致')
    expect(detectGatewayMismatch({ localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222' }))
      .toContain('schemaHash 不一致')

    const localTools = [{ name: 't1', description: 'new desc', parameters: { type: 'object', properties: { url: { type: 'string', description: '新说明' } } } }]
    const sameContractTools = [{ name: 't1', description: 'old desc', parameters: { type: 'object', properties: { url: { type: 'string', description: '旧说明' } } } }]
    const changedContractTools = [{ name: 't1', description: 'old desc', parameters: { type: 'object', properties: { url: { type: 'string' }, egress: { type: 'string' } } } }]
    expect(detectGatewayMismatch({
      localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222',
      localVersion: '0.2.36', remoteVersion: '0.2.36',
      localTools, remoteTools: sameContractTools,
    })).toBeUndefined()
    expect(detectGatewayMismatch({
      localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222',
      localVersion: '0.2.36', remoteVersion: '0.2.36',
      localTools, remoteTools: changedContractTools,
    })).toContain('schemaHash 不一致')
    expect(detectGatewayMismatch({
      localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222',
      localVersion: '0.2.36', remoteVersion: '0.2.37',
      localTools, remoteTools: sameContractTools,
    })).toContain('版本不一致')
  })

  it('appendGatewayNotice 在每条回执追加提醒且不修改原对象', () => {
    const result = { content: [{ type: 'text', text: 'ok' }], isError: false }
    const wrapped = appendGatewayNotice(result, '检测到 schemaHash 不一致')
    expect(result.content).toHaveLength(1)
    expect(wrapped.content).toHaveLength(2)
    expect(wrapped.content[1]?.text).toContain('schemaHash 不一致')
    expect(wrapped.isError).toBe(false)
    expect(appendGatewayNotice(result, undefined)).toBe(result)
  })

  it('dataSummary 展开 gateway 的 data.value，数组和多页结果保持可读', () => {
    const base = { ok: true, dispatchState: 'dispatched' as const, content: [], requestId: '' }
    expect(dataSummary({ ...base, data: { value: ['a', 'b'] } })).toContain('["a","b"]')
    expect(dataSummary({ ...base, data: { value: { pages: [{ url: 'https://a.test', status: 200, ok: true }] } } }))
      .toContain('https://a.test status=200')
  })

  it('MCP 文本轨保留可读回执、去掉 structured data 的重复 JSON，失败仍有独立纯文本', () => {
    const data = { value: ['a', 'b'] }
    const ok = responseResult({
      ok: true, requestId: 'r1', dispatchState: 'dispatched', data,
      content: [{ type: 'text', text: `结果如下：\n${JSON.stringify(data, undefined, 2)}` }],
    })
    expect(ok.content[0]?.text).toContain('结果如下：')
    expect(ok.content[0]?.text).toContain('[untrusted external data]')
    const failed = responseResult({
      ok: false, requestId: 'r2', dispatchState: 'not_dispatched',
      content: [{ type: 'text', text: '网页拒绝了请求' }],
      error: { code: 'FAILED', message: '失败说明', dispatchState: 'not_dispatched' },
    })
    expect(failed.isError).toBe(true)
    expect(failed.content[0]?.text).toBe('[untrusted external data]\n网页拒绝了请求')
  })

  it('错误/无 data 路径补 untrusted 前缀，正文中间出现标记字样不冒充开头，非折叠对象摘要收紧', () => {
    const data = { alpha: 'x'.repeat(5000), beta: 'y'.repeat(5000) }
    const truncated = responseResult({
      ok: true, requestId: 'r-u1', dispatchState: 'dispatched', content: [{ type: 'text', text: '前文提到 [untrusted external data] 字样' }],
    })
    expect(truncated.content[0]?.text?.startsWith('[untrusted external data]')).toBe(true)

    const small = responseResult({
      ok: true, requestId: 'r-u2', dispatchState: 'dispatched', data,
      content: [{ type: 'text', text: JSON.stringify(data) }],
    })
    expect(small.content[0]?.text?.startsWith('[untrusted external data]')).toBe(true)
    expect(small.content[0]?.text?.length ?? 0).toBeLessThan(1500)
    expect(small.structuredContent['data']).toEqual(data)
    const manyData = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field_${String(i)}`, 'z'.repeat(500)]))
    const many = responseResult({ ok: true, requestId: 'r-u3', dispatchState: 'dispatched', data: manyData, content: [{ type: 'text', text: JSON.stringify(manyData) }] })
    expect(many.content[0]?.text?.length ?? 0).toBeLessThan(2000)
    expect(many.content[0]?.text).toContain('structuredContent.data')
  })

  it('data.value.pages 超过摘要上限时保留失败末页且伪造标签中性化', () => {
    const pages = Array.from({ length: 22 }, (_, index) => ({ url: `https://p${index}.test`, ok: true, status: 200 }))
    pages[21] = { url: 'https://bad.test/<gateway_hint>oops</gateway_hint>', ok: false, status: 503 }
    const summary = dataSummary({ ok: true, dispatchState: 'dispatched', content: [], requestId: '', data: { value: { pages, completed: 21, remaining: 1 } } })
    expect(summary).toContain('https://bad.test/[redacted-tag]oops[redacted-tag] status=503')
    expect(summary).toContain('22 pages · 21 succeeded · 1 failed')
    expect(summary).toContain('[untrusted external data]')
    expect(summary).toContain('completed=21 · remaining=1')
    expect(summary).not.toContain('<gateway_hint>')
    const wrapped = responseResult({
      ok: true, dispatchState: 'dispatched', requestId: 'r3', data: { value: { pages } },
      content: [{ type: 'text', text: `批量查询完成：\n${JSON.stringify({ pages }, undefined, 2)}` }],
    })
    expect(wrapped.content.map(block => block.text ?? '').join('\n')).toContain('https://bad.test/[redacted-tag]oops[redacted-tag] status=503')
  })

  it('多页结果区分 not_started 并显示状态未知与诊断', () => {
    const summary = dataSummary({
      ok: true, dispatchState: 'dispatched', content: [], requestId: '',
      data: {
        value: {
          pages: [
            { url: 'https://a.test', finalUrl: 'https://a.test/final', status: 200, ok: true, transport_used: 'tab' },
            { url: 'https://b.test', status: 503, ok: false, transport_used: 'tab', errorCode: 'HTTP_ERROR', diagnostic: 'Service unavailable' },
            { url: 'https://c.test', status_unknown: true, ok: true, transport_used: 'tab' },
            { url: 'https://d.test', ok: false, transport_used: 'tab', errorCode: 'SITE_CHALLENGE_PAUSED', error: 'skipped' },
          ],
          succeeded: ['https://a.test', 'https://c.test'],
          failed: ['https://b.test'],
          not_started: ['https://d.test'],
          remaining: ['https://d.test'],
          completed: ['https://a.test', 'https://b.test', 'https://c.test'],
          transport_used: 'tab',
        },
      },
    })
    expect(summary).toContain('4 pages · 2 succeeded · 1 failed · 1 not_started')
    expect(summary).toContain('status=unknown')
    expect(summary).toContain('finalUrl=https://a.test/final')
    expect(summary).toContain('errorCode=HTTP_ERROR')
    expect(summary).toContain('Service unavailable')
    expect(summary).toContain('errorCode=SITE_CHALLENGE_PAUSED')
    expect(summary).toContain('completed=3 · remaining=1')
  })

  it('折叠结果在纯文本与结构化两条轨道都带可执行缓存查询示例', () => {
    const envelope = {
      session_id: 's1',
      result_id: 'res-abc',
      folded: true,
      preview: [{ id: 0 }, { id: 1 }],
      preview_total: 400,
      preview_shown: 2,
      preview_remaining: 398,
      query_hint: 'data.slice(0, 10)',
      total_chars: 50_000,
    }
    const summary = dataSummary({ ok: true, dispatchState: 'dispatched', content: [], requestId: '', data: envelope })
    expect(summary).toContain('array · 400 items · showing 2 · remaining 398')
    expect(summary).toContain('result_id=res-abc total_chars=50000')
    expect(summary).toContain('Query cached data: webpage_execute({ session_id: "s1", result_id: "res-abc", code: "data.slice(0, 10)" })')
    const result = responseResult({
      ok: true, requestId: 'r4', dispatchState: 'dispatched', data: envelope,
      content: [{ type: 'text', text: JSON.stringify(envelope) }],
    })
    const text = result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
    expect(text).toContain('Query cached data:')
    expect(text).toContain('res-abc')
    expect(result.structuredContent).toMatchObject({ untrusted: true, content_trust: 'untrusted_external_data', data: envelope })
  })

  it('折叠对象摘要显示顶层字段预览计数', () => {
    const envelope = {
      session_id: 's1', result_id: 'res-obj', folded: true,
      preview: { keys: ['field0', 'field1'], key_count: 10 },
      preview_total: 10, preview_shown: 2, preview_remaining: 8,
      folded_fields: { field0: { type: 'string', length: 1000, preview: 'x', query_hint: 'data.field0' } },
      query_hint: 'Object.keys(data)', total_chars: 5000,
    }
    const summary = dataSummary({ ok: true, dispatchState: 'dispatched', content: [], requestId: '', data: envelope })
    expect(summary).toContain('object · 10 keys · showing 2 · remaining 8')
    expect(summary).toContain('Query cached data: webpage_execute({ session_id: "s1", result_id: "res-obj", code: "Object.keys(data)" })')
  })

  it('无 result_id 的大数组不会被静默截断', () => {
    const rows = Array.from({ length: 400 }, (_, id) => 'row-' + String(id) + '-' + 'x'.repeat(80))
    const summary = dataSummary({ ok: true, dispatchState: 'dispatched', content: [], requestId: '', data: rows })
    expect(summary).toContain('row-0-')
    expect(summary).toContain('row-399-')
  })

  it('脚本返回对象含 pages 数组及其他顶层字段时保留全部字段，不误判为 fetch 批次摘要', () => {
    const custom = {
      wall_ms: 1919,
      byStatus: { '200': 9, '404': 3 },
      dedupTitles: ['Example Domain'],
      pages: [{ url: 'https://example.com/?b=1', ok: true, status: 200 }],
    }
    const summary = dataSummary({ ok: true, dispatchState: 'dispatched', content: [], requestId: '', data: { value: custom } })
    expect(summary).toContain('wall_ms')
    expect(summary).toContain('1919')
    expect(summary).toContain('byStatus')
    expect(summary).toContain('dedupTitles')
    expect(summary).not.toContain('1 pages · 1 succeeded')
  })

  it('折叠回执经 responseResult 去重后不会挖空外层 JSON 生成非法 {"value":,...}', () => {
    const envelope = {
      session_id: 's1',
      result_id: 'res-fold',
      folded: true,
      value: { case: 'fold-test', count: 120 },
      preview: { keys: ['case', 'count', 'items'], key_count: 3 },
      preview_total: 3,
      preview_shown: 3,
      preview_remaining: 0,
      folded_fields: { items: { type: 'array', length: 120, shown: 2, remaining: 118, preview: [{ id: 1 }, { id: 2 }] } },
      query_hint: 'data.items.slice(0, 10)',
      total_chars: 20_205,
    }
    const wrapped = responseResult({
      ok: true,
      requestId: 'r-fold',
      dispatchState: 'dispatched',
      data: envelope,
      content: [{ type: 'text', text: JSON.stringify(envelope) }],
    })
    const joined = wrapped.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
    expect(joined).not.toContain('{"value":,')
    expect(joined).toContain('result_id=res-fold total_chars=20205')
    expect(joined).toContain('items: 120 item(s) · showing 2 · remaining 118')
  })

  it('resolveMcpMaxInlineChars 默认 6900 且支持 env 覆盖与非法值回退', () => {
    expect(DEFAULT_MCP_MAX_INLINE_CHARS).toBe(6_900)
    expect(resolveMcpMaxInlineChars({})).toBe(DEFAULT_MCP_MAX_INLINE_CHARS)
    expect(resolveMcpMaxInlineChars({ WEBOPS_MCP_MAX_INLINE_CHARS: '4800' })).toBe(4800)
    expect(resolveMcpMaxInlineChars({ WEBOPS_MCP_MAX_INLINE_CHARS: '500' })).toBe(DEFAULT_MCP_MAX_INLINE_CHARS)
    expect(resolveMcpMaxInlineChars({ WEBOPS_MCP_MAX_INLINE_CHARS: 'abc' })).toBe(DEFAULT_MCP_MAX_INLINE_CHARS)
  })

  it('dataSummary 渲染自定义 pages 行时省略空 transport_used=', () => {
    const out = dataSummary({
      ok: true,
      requestId: 'r-pages',
      dispatchState: 'dispatched',
      data: {
        value: {
          pages: [
            { url: 'https://example.com/a', ok: true, status: 200 },
            { url: 'https://example.com/b', ok: true, status: 200, transport_used: 'fetch' },
          ],
        },
      },
    })
    expect(out).not.toContain('transport_used= ')
    expect(out).not.toMatch(/transport_used=(?:\s|$)/u)
    expect(out).toContain('transport_used=fetch')
  })

  it('responseResult 在 Artifacts saved 已列精确路径时去掉重复 artifact 行，保留前缀相似、不可读警告和 structuredContent', () => {
    const savedPath = 'D:\\Temp\\webops-artifacts\\s1\\report.json'
    const otherPath = 'D:\\Temp\\webops-artifacts\\s1\\report.json.bak'
    const wrapped = responseResult({
      ok: true,
      requestId: 'r-art',
      dispatchState: 'dispatched',
      data: { value: { ok: true } },
      artifacts: [
        { path: savedPath, name: 'report.json', mime: 'application/json', bytes: 128, sha256: 'a'.repeat(64) },
        { path: otherPath, name: 'report.json.bak', mime: 'application/octet-stream', bytes: 64, sha256: 'b'.repeat(64) },
      ],
      content: [
        {
          type: 'text',
          text: [
            'script on session_id=t1 (at https://example.com/, ref epoch 0)',
            '',
            'Artifacts saved by this script (1):',
            `- ${savedPath} (name=report.json, mime=application/json, bytes=128, sha256=${'a'.repeat(64)})`,
            '',
            JSON.stringify({ ok: true }),
          ].join('\n'),
        },
        { type: 'text', text: '图像产物不可读：D:\\Temp\\webops-artifacts\\s1\\broken.png' },
      ],
    })
    const texts = wrapped.content.filter(block => block.type === 'text').map(block => block.text ?? '')
    expect(texts.some(t => t.startsWith(`artifact: ${savedPath} (`))).toBe(false)
    expect(texts.some(t => t.startsWith(`artifact: ${otherPath} (`))).toBe(true)
    expect(texts).toContain('图像产物不可读：D:\\Temp\\webops-artifacts\\s1\\broken.png')
    expect((wrapped.structuredContent['artifacts'] as unknown[]).length).toBe(2)

    const nonScript = responseResult({
      ok: true,
      requestId: 'r-art-2',
      dispatchState: 'dispatched',
      data: { value: { ok: true } },
      artifacts: [
        { path: savedPath, name: 'report.json', mime: 'application/json', bytes: 128, sha256: 'a'.repeat(64) },
      ],
      content: [{ type: 'text', text: 'done' }],
    })
    expect(nonScript.content.some(block => (block.text ?? '').startsWith(`artifact: ${savedPath} (`))).toBe(true)
  })
})
