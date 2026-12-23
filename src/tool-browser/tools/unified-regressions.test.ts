import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { rememberSnapshot, type SnapshotCache } from '../snapshot-cache.ts'
import { registerUnifiedSnapshot } from './unified.ts'

describe('webpage_snapshot 统一路由回归', () => {
  it('query + read({observation_id, line, offset}) 自动按 full_text 续读而不触发内部校验报错', async () => {
    const tools = new Map<string, ToolDefinition>()
    const ctx = {
      tools: {
        register: (definition: ToolDefinition) => { tools.set(definition.name, definition); return () => tools.delete(definition.name) },
        get: (name: string) => tools.get(name),
      },
      browser: { assertHeld: () => 'gen-1', observe: async () => ({}) },
    } as unknown as Context
    const cache: SnapshotCache = new Map()
    const longText = 'needle ' + 'x'.repeat(5000)
    const cached = rememberSnapshot(cache, { session_id: 's1', refs: [], truncated: false }, '- text "needle"\n', undefined, [{ line: 0, text: longText }])
    registerUnifiedSnapshot(ctx, cache)
    const snapshotTool = tools.get('webpage_snapshot')!
    const exec = { token: Symbol('t'), signal: new AbortController().signal } as never

    const first = await snapshotTool.execute({ session_id: 's1', query: 'needle', read: { observation_id: cached.observationId, line: 0, offset: 0 } }, exec) as {
      matches: { text?: string; next_text_offset?: number }[]
      full_text?: boolean
    }
    expect(first.full_text).toBe(true)
    expect(first.matches[0]?.next_text_offset).toBe(4000)

    const continued = await snapshotTool.execute({
      session_id: 's1', query: 'needle',
      read: { observation_id: cached.observationId, line: 0, offset: first.matches[0]!.next_text_offset! },
    }, exec) as { matches: { text?: string; text_offset?: number; text_complete?: boolean }[] }
    expect(continued.matches[0]?.text).toBe(longText.slice(4000))
    expect(continued.matches[0]).toMatchObject({ text_offset: 4000, text_complete: true })
  })
})
