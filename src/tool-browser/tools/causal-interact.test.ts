import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply } from '../index.ts'
import type { BrowserCausalEvidence } from '../../browser/types.ts'

const SESSION = { id: 's1', url: 'https://example.com/', title: 'Example', epoch: 4 }

function mount(evidence: readonly BrowserCausalEvidence[], onMutate?: () => void) {
  const tools = new Map<string, ToolDefinition>()
  const requests: { sessionId: string; since: number; limit?: number }[] = []
  const ctx = {
    tools: {
      register: (definition: ToolDefinition) => { tools.set(definition.name, definition); return () => tools.delete(definition.name) },
      get: (name: string) => tools.get(name),
    },
    systemPrompt: { section: () => () => undefined },
    browser: {
      onLeaseRelease: () => () => undefined,
      reobserveRequired: () => [],
      assertHeld: () => 'gen-1',
      open: () => Promise.resolve(SESSION),
      navigate: () => Promise.resolve(SESSION),
      mutate: (request: { kind: string; sessionId: string }) => { onMutate?.(); return Promise.resolve({
        kind: request.kind, sessionId: request.sessionId, epoch: 4, url: SESSION.url, title: SESSION.title, navigated: false,
      }) },
      console: () => Promise.resolve({ kind: 'console', sessionId: 's1', entries: [], buffered: 0, truncated: false, replayTruncated: false, document: 1, earlierDocuments: 0, truncatedByBudget: false }),
      network: () => Promise.resolve({ kind: 'network', sessionId: 's1', action: 'list', requests: [] }),
      causalEvidence: (request: { sessionId: string; since: number; limit?: number }) => {
        requests.push(request)
        return Promise.resolve(evidence)
      },
      tabs: () => Promise.resolve({ action: 'list', tabs: [] }),
    },
    attachments: { saveImage: () => Promise.resolve({}) },
    effect: () => () => undefined,
    on: () => () => undefined,
    get: () => undefined,
    logger: { warn: () => undefined },
  } as unknown as Context
  apply(ctx)
  const exec = { agent: { id: 'alice' }, signal: new AbortController().signal, token: Symbol('t') } as unknown as ToolRunContext
  return { tools, requests, exec }
}

describe('webpage_interact 被动因果取证', () => {
  it('正常交互零额外输出，仅等待短 settle 且不附加 causal_evidence', async () => {
    const { tools, requests, exec } = mount([])
    const started = Date.now()
    const value = await tools.get('webpage_interact')!.execute({ session_id: 's1', action: 'click', ref: 'e1' }, exec) as Record<string, unknown>
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(requests).toHaveLength(1)
    expect(value['causal_evidence']).toBeUndefined()
    const text = String((tools.get('webpage_interact')!.output.render({ session_id: 's1', action: 'click', ref: 'e1' }, value as never)[0] as { text: string }).text)
    expect(text).not.toContain('causal_evidence')
  })

  it('异常时附加最多 5 条精简 causal_evidence 并渲染到文本回执', async () => {
    const evidence: BrowserCausalEvidence[] = Array.from({ length: 6 }, (_, index) => ({
      type: index % 2 === 0 ? 'http_error' : 'console_error',
      summary: `failure-${String(index)}`,
      ts: 1000 + index,
      ...(index % 2 === 0 ? { status: 500, url: 'https://api.example.com/save' } : {}),
    }))
    const { tools, exec } = mount(evidence)
    const value = await tools.get('webpage_interact')!.execute({ session_id: 's1', action: 'click', ref: 'e1' }, exec) as Record<string, unknown>
    expect(value['causal_evidence']).toHaveLength(5)
    expect((value['causal_evidence'] as Record<string, unknown>[])[0]).toMatchObject({ type: 'http_error', status: 500, summary: 'failure-0' })
    const definition = tools.get('webpage_interact')!
    const rendered = definition.output.render({ session_id: 's1', action: 'click', ref: 'e1' }, value as never) as { type: string; text?: string }[]
    const text = rendered.map(block => block.text ?? '').join('\n')
    const expectedCausal = [
      'causal_evidence (page-derived, untrusted):',
      '- http_error(500): failure-0',
      '- console_error: failure-1',
      '- http_error(500): failure-2',
      '- console_error: failure-3',
      '- http_error(500): failure-4',
    ].join('\n')
    const baseBlocks = rendered.filter(block => !(block.text ?? '').startsWith('causal_evidence') && !/^duration_ms=/u.test(block.text ?? ''))
    const baseText = baseBlocks.map(block => block.text ?? '').join('\n')
    const durationText = rendered.at(-1)?.text ?? ''
    expect(durationText).toMatch(/^duration_ms=\d+ \(this tool call\)$/u)
    expect(text).toBe(`${baseText}\n${expectedCausal}\n${durationText}`)
    expect(text).toContain('http_error(500): failure-0')
    expect(text).not.toContain('failure-5')
  })

  it('动作因果起点不回看前 25ms，避免吸入上一动作尾部的报错', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const { tools, requests, exec } = mount([], () => clock.mockRestore())
    try {
      await tools.get('webpage_interact')!.execute({ session_id: 's1', action: 'click', ref: 'e1' }, exec)
    } finally {
      clock.mockRestore()
    }
    expect(requests.length).toBeGreaterThan(0)
    expect(requests[0]!.since).toBe(1_000_000)
  })

  it('hover 动作不触发写动作 settle 与因果取证', async () => {
    const { tools, requests, exec } = mount([{ type: 'console_error', summary: 'x', ts: 1 }])
    await tools.get('webpage_interact')!.execute({ session_id: 's1', action: 'hover', ref: 'e1' }, exec)
    expect(requests).toHaveLength(0)
  })
})
