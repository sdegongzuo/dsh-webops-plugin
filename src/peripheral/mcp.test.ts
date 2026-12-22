import { describe, expect, it } from 'vitest'
import { normalizeToolCallArguments, singleFlight } from './mcp.ts'
import { toolMcpDescription } from './schema.ts'
import { STATIC_CATALOG } from '../gateway/static-catalog.ts'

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
})
