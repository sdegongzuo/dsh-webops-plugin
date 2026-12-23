import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  AI_MODE_FIND_QUERY,
  DEFAULT_QUESTION,
  DEFAULT_URL,
  GATE_ENV,
  PROMPT_FIND_QUERY,
  apply,
  googleDigest,
  lastRef,
  searchRef,
} from './index.ts'

function recordingContext(events: string[]): Context {
  return {
    on: (event: string) => {
      events.push(event)
    },
  } as unknown as Context
}

describe('apply 闸门（DSH_FAKE_LLM）', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not touch llm/stream when the gate is unset', () => {
    vi.stubEnv(GATE_ENV, '')
    const events: string[] = []
    apply(recordingContext(events))
    expect(events).toEqual([])
  })

  it('does not touch llm/stream for any value other than 1', () => {
    vi.stubEnv(GATE_ENV, 'true')
    const events: string[] = []
    apply(recordingContext(events))
    expect(events).toEqual([])
  })

  it('intercepts llm/stream once the gate is explicitly opened', () => {
    vi.stubEnv(GATE_ENV, '1')
    const events: string[] = []
    apply(recordingContext(events))
    expect(events).toEqual(['llm/stream'])
  })
})

describe('脚本回放工具名收口', () => {
  it('脚本各步骤只调用 7 工具集合，不再产出已删除的工具名', async () => {
    vi.stubEnv(GATE_ENV, '1')
    let handler: ((options: unknown, next: unknown) => AsyncIterable<{ type: string; block?: { name?: string; arguments?: string } }>) | undefined
    const ctx = {
      on: (event: string, fn: unknown) => {
        if (event === 'llm/stream') handler = fn as typeof handler
      },
    } as unknown as Context
    apply(ctx)
    const allowed = new Set(['webpage_snapshot', 'webpage_navigate', 'webpage_interact', 'webpage_execute', 'webpage_debug', 'webpage_tabs', 'webpage_file'])
    const seen: string[] = []
    const messages: unknown[] = []
    try {
      for (let step = 0; step < 11; step++) {
        const chunks = []
        for await (const chunk of handler!({ messages }, undefined)) chunks.push(chunk)
        const calls = chunks.filter(c => c.type === 'block-end' && c.block?.name).map(c => c.block!)
        expect(calls.length, `step ${String(step)}`).toBe(1)
        for (const call of calls) {
          expect(allowed.has(call.name!), call.name).toBe(true)
          seen.push(call.name!)
          messages.push({ role: 'tool', content: [{ type: 'text', text: `webpage_snapshot session_id=t1\n- combobox "搜索" [ref=e54]\n- [e12] button "AI 模式"\nhttps://www.google.com/search?q=x ${DEFAULT_QUESTION}` }] })
        }
      }
    } finally {
      vi.unstubAllEnvs()
    }
    expect(seen).not.toContain('webpage_mouse')
    expect(seen).not.toContain('webpage_input')
    expect(seen).not.toContain('webpage_find')
    expect(seen).not.toContain('webpage_wait')
  })
})

describe('AI 模式入口查询', () => {
  it('targets the Chinese AI Mode control, not a generic Mode button', () => {
    expect(AI_MODE_FIND_QUERY).toBe('AI 模式')
    expect('tab "图片"').not.toContain(AI_MODE_FIND_QUERY)
    expect('button "AI 模式"').toContain(AI_MODE_FIND_QUERY)
    expect(PROMPT_FIND_QUERY).toBe('搜索')
    expect(DEFAULT_URL).toContain('google.com')
    expect(DEFAULT_QUESTION).toContain('天空')
  })
})

describe('lastRef', () => {
  it('takes the find hit and does not fall back to a snapshot [ref=eN]', () => {
    const history = [
      '- button "AI 模式" [ref=e12]',
      '- textbox "搜索" [ref=e3]',
      'session_id=t1 — 1 match(es) in the cached outline of the last webpage_snapshot',
      '- [e12] button "AI 模式" — - button "AI 模式" [ref=e12]',
    ].join('\n')
    expect(lastRef(history)).toBe('e12')
  })

  it('returns undefined when find missed, so click will not use the last snapshot ref', () => {
    const history = '- button "图片" [ref=e22]\n(no outline line matches)'
    expect(lastRef(history)).toBeUndefined()
  })
})

describe('searchRef', () => {
  it('uses the current combo/textbox ref from the latest snapshot, ignoring old epoch refs', () => {
    const history = [
      'webpage_snapshot session_id=t1 [ref=e1] combobox "搜索"',
      'webpage_wait → ok [ref=e2] button "旧按钮"',
      'webpage_snapshot → ok',
      '- button "AI 模式" pressed=true [ref=e33]',
      '- combobox "搜索" haspopup=listbox [ref=e54]',
      'webpage_find → ok [e54]',
    ].join('\n')
    expect(searchRef(history)).toBe('e54')
    expect(searchRef('webpage_snapshot → ok\n- link "旧" [ref=e1]')).toBeUndefined()
  })
})

describe('googleDigest', () => {
  const QUESTION = DEFAULT_QUESTION

  function historyOf(outline: string): string {
    return [
      `webpage_open → ok url=https://www.google.com/?hl=zh-CN session_id=t1`,
      `webpage_fill value=${QUESTION}`,
      `webpage_snapshot session_id=t1`,
      outline,
    ].join('\n')
  }

  it('extracts google url / question / outline from a complete trajectory', () => {
    const result = googleDigest(historyOf('- heading "AI 概览"\n- paragraph "瑞利散射"'), QUESTION)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.digest.url).toContain('google.com')
    expect(result.digest.question).toBe(QUESTION)
    expect(result.digest.outline).toContain('瑞利散射')
  })

  it('fails with a located reason when google was never opened', () => {
    const result = googleDigest(`webpage_fill value=${QUESTION}\nwebpage_snapshot hello world outline`, QUESTION)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('url:')
  })

  it('fails with a located reason when the question was never filled', () => {
    const result = googleDigest('webpage_open https://www.google.com/\nwebpage_snapshot plenty of outline text here', QUESTION)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('question:')
  })
})
