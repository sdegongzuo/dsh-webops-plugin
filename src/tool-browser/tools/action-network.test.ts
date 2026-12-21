import { expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { registerMutations } from './mutations.ts'
import { diffNetworkRequests } from './observation.ts'

const entry = (requestId: string) => ({ requestId, resourceType: 'Fetch', url: 'https://example.org/' + requestId })
const baseline = { sessionId: 's', document: 2, requestIds: new Set(['old']), truncated: true }
const listed = {
  kind: 'network', action: 'list', sessionId: 's', document: 2,
  requests: [entry('new'), entry('old'), entry('older')],
} as const

it('只返回锚点之前的新请求，截断失锚、跨标签、文档倒退或缺头时不猜测', () => {
  expect(diffNetworkRequests(baseline, listed)?.map(x => x.request_id)).toEqual(['new'])
  for (const changes of [
    { requests: [entry('unknown')] }, { sessionId: 'other' }, { document: 1 },
    { requests: [{ ...entry('partial'), partial: true }, entry('old')] },
  ]) expect(diffNetworkRequests(baseline, { ...listed, ...changes })).toBeUndefined()
  expect(diffNetworkRequests(baseline, { ...listed, document: 3, requests: [entry('next')] }))
    .toEqual([{ request_id: 'next', url: 'https://example.org/next' }])
})

function mount(
  networkSummary: boolean,
  failAt = 0,
  options: { observationError?: { code: string; message: string }; withCompletion?: boolean; withSnapshot?: boolean } = {},
) {
  const tools = new Map<string, ToolDefinition>()
  const calls: string[] = []
  let samples = 0
  const browser = {
    async network() {
      calls.push('list')
      if (++samples === failAt) throw Error('网络读取失败')
      return samples === 1 ? { ...listed, requests: [entry('old')] } : listed
    },
    async mutate(request: { kind: string }) {
      calls.push(request.kind)
      const page = { sessionId: 's', epoch: 2, url: 'https://example.org/', title: '内容' }
      return {
        ...page, action: request.kind, navigated: false, actionDispatched: true,
        ...options.withCompletion === true ? {
          completion: {
            condition: 'text', conditionMet: true, completion: 'verified', basis: 'exclusive_text_marker',
            newContent: 'observed', outlineComplete: true, textComplete: true, scope: 'full', truncated: false,
          },
        } : {},
        ...options.observationError !== undefined ? { observationError: options.observationError } : {},
        ...options.withSnapshot === false ? {} : {
          snapshot: { ...page, kind: 'snapshot', refs: [], outline: '内容', outlineLines: 1, truncated: false },
        },
      }
    },
  }
  registerMutations({ browser, tools: { register(d: ToolDefinition) { tools.set(d.name, d) } } } as unknown as Context, new Map(), {
    click: true, press: true, fill: false, hover: false, drag: false, scroll: false, wait: false, networkSummary,
  })
  return { calls, tools }
}

const exec = { agent: { id: 'owner' } } as unknown as ToolRunContext
const click = { session_id: 's', action: 'click', ref: 'e1', observe: true }

it.each(['click', 'press'])('%s 观察回执包含新请求并明确非因果关系', async action => {
  const { tools, calls } = mount(true)
  const tool = tools.get(action === 'click' ? 'webpage_mouse' : 'webpage_input')!
  const args = action === 'click' ? click : { ...click, action, key: 'Enter' }
  const value = await tool.execute(args, exec)
  expect(calls).toEqual(['list', action, 'list'])
  expect(value).toMatchObject({ network_requests: [{ request_id: 'new' }] })
  const text = JSON.stringify(tool.output.render?.(args, value as never))
  expect(text).toContain('timing correlation only')
  expect(text).not.toContain('request_id=old')
})

it.each([
  { action: 'click', mode: 'wait_text only', extra: { wait_text: '第 2 页' } },
  { action: 'click', mode: 'wait_text + observe=false', extra: { observe: false, wait_text: '第 2 页' } },
  { action: 'click', mode: 'wait_text + observe=true', extra: { observe: true, wait_text: '第 2 页' } },
  { action: 'press', mode: 'wait_text only', extra: { key: 'Enter', wait_text: '已提交' } },
  { action: 'press', mode: 'wait_text + observe=false', extra: { key: 'Enter', observe: false, wait_text: '已提交' } },
  { action: 'press', mode: 'wait_text + observe=true', extra: { key: 'Enter', observe: true, wait_text: '已提交' } },
] as const)('$action（$mode）采样基线并返回新增网络请求差集且渲染非因果说明', async ({ action, extra }) => {
  const { tools, calls } = mount(true, 0, { withCompletion: true })
  const tool = tools.get(action === 'click' ? 'webpage_mouse' : 'webpage_input')!
  const args = { session_id: 's', action, ref: 'e1', ...extra }
  const value = await tool.execute(args, exec)
  expect(calls).toEqual(['list', action, 'list'])
  expect(value).toMatchObject({ network_requests: [{ request_id: 'new' }] })
  const rendered = tool.output.render?.(args, value as never)
  const text = JSON.stringify(rendered)
  expect(text).toContain('timing correlation only')
  expect(text).toContain('COMPLETION VERIFIED')
  expect(text).not.toContain('request_id=old')
})

it('wait_text 返回 observation_error 时不返回 network_requests 且不丢回执', async () => {
  const observationError = { code: 'BROWSER_TIMEOUT', message: '等待超时' }
  const { tools, calls } = mount(true, 0, { observationError, withCompletion: true })
  const tool = tools.get('webpage_mouse')!
  const args = { session_id: 's', action: 'click', ref: 'e1', wait_text: '完成' }
  const value = await tool.execute(args, exec)
  expect(calls).toEqual(['list', 'click'])
  expect(value).toMatchObject({ action_dispatched: true, observation_error: observationError })
  expect(value).not.toHaveProperty('network_requests')
  const text = JSON.stringify(tool.output.render?.(args, value as never))
  expect(text).not.toContain('timing correlation only')
})

it('wait_text 采样失败时不丢回执且只派发一次动作，禁用网络时不采样', async () => {
  for (const [enabled, failAt] of [[false, 0], [true, 1], [true, 2]] as const) {
    const { tools, calls } = mount(enabled, failAt, { withCompletion: true })
    const value = await tools.get('webpage_mouse')!.execute(
      { session_id: 's', action: 'click', ref: 'e1', wait_text: '完成' },
      exec,
    )
    expect(value).toMatchObject({ action_dispatched: true })
    expect(value).not.toHaveProperty('network_requests')
    expect(calls.filter(x => x === 'click')).toHaveLength(1)
    expect(calls.filter(x => x === 'list')).toHaveLength(failAt)
  }
})

it('禁用网络或未要求观察时不采样，任一次采样失败也不重放或掩盖已派发动作', async () => {
  for (const [enabled, observe, failAt] of [[false,true,0],[true,false,0],[true,true,1],[true,true,2]] as const) {
    const { tools, calls } = mount(enabled, failAt)
    const value = await tools.get('webpage_mouse')!.execute({ ...click, observe }, exec)
    expect(value).toMatchObject({ action_dispatched: true })
    expect(value).not.toHaveProperty('network_requests')
    expect(calls.filter(x => x === 'click')).toHaveLength(1)
    expect(calls.filter(x => x === 'list')).toHaveLength(failAt)
  }
})

