import { describe, expect, it } from 'vitest'
import { appendGatewayNotice, detectGatewayMismatch, normalizeToolCallArguments, singleFlight, stripRedundantUntrustedNotice } from './mcp.ts'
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
})
