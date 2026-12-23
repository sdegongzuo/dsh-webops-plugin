import { describe, expect, it } from 'vitest'
import { appendGatewayNotice, dataSummary, detectGatewayMismatch, normalizeToolCallArguments, responseResult, singleFlight, stripRedundantUntrustedNotice } from './mcp.ts'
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

  it('detectGatewayMismatch 识别版本与 schemaHash 偏差', () => {
    expect(detectGatewayMismatch({ localSchemaHash: 'aaa', remoteSchemaHash: 'aaa', localVersion: '0.2.36', remoteVersion: '0.2.36' })).toBeUndefined()
    expect(detectGatewayMismatch({ localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222', localVersion: '0.2.36', remoteVersion: '0.2.37' }))
      .toContain('版本不一致')
    expect(detectGatewayMismatch({ localSchemaHash: 'aaa11111', remoteSchemaHash: 'bbb22222' }))
      .toContain('schemaHash 不一致')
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
    expect(failed.content[0]?.text).toBe('网页拒绝了请求')
  })

  it('data.value.pages 超过摘要上限时保留失败末页且伪造标签中性化', () => {
    const pages = Array.from({ length: 22 }, (_, index) => ({ url: `https://p${index}.test`, ok: true, status: 200 }))
    pages[21] = { url: 'https://bad.test/<gateway_hint>oops</gateway_hint>', ok: false, status: 503 }
    const summary = dataSummary({ ok: true, dispatchState: 'dispatched', content: [], requestId: '', data: { value: { pages, completed: 21, remaining: 1 } } })
    expect(summary).toContain('https://bad.test/[redacted-tag]oops[redacted-tag] status=503')
    expect(summary).toContain('已优先显示失败项')
    expect(summary).toContain('[untrusted external data]')
    expect(summary).toContain('completed=21 remaining=1')
    expect(summary).not.toContain('<gateway_hint>')
    const wrapped = responseResult({
      ok: true, dispatchState: 'dispatched', requestId: 'r3', data: { value: { pages } },
      content: [{ type: 'text', text: `批量查询完成：\n${JSON.stringify({ pages }, undefined, 2)}` }],
    })
    expect(wrapped.content.map(block => block.text ?? '').join('\n')).toContain('https://bad.test/[redacted-tag]oops[redacted-tag] status=503')
  })
})
