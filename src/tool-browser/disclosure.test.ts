import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, type Config } from './index.ts'
import { WEBPAGE_LOADABLE_TOOLS } from './disclosure.ts'
import {
  DISCLOSURE_PROJECTION_KEY,
  type SessionProjectionRegistryLike,
} from './disclosure-projection.ts'

const SESSION = { id: 's1', url: 'https://example.com/', title: 'Example', epoch: 4 }

interface Agent {
  readonly id: string
  readonly ctx: unknown
  readonly session: unknown
}

class FakeProjections implements SessionProjectionRegistryLike {
  readonly definitions = new Map<string, Parameters<SessionProjectionRegistryLike['register']>[0]>()
  readonly disposals: string[] = []
  readonly logs = new Map<unknown, { type: string; data: unknown }[]>()
  failRead = false

  register(definition: Parameters<SessionProjectionRegistryLike['register']>[0]): () => void {
    this.definitions.set(definition.key, definition)
    return () => {
      this.disposals.push(definition.key)
      this.definitions.delete(definition.key)
    }
  }

  commit(session: unknown, event: { type: string; data: unknown }): void {
    const log = this.logs.get(session) ?? []
    log.push(event)
    this.logs.set(session, log)
  }

  stateOf(session: unknown, key: string): unknown {
    if (this.failRead) throw new Error('投影缓存行损坏（桩）')
    const definition = this.definitions.get(key)
    if (definition === undefined) return undefined
    let state = definition.init({}, 0)
    for (const event of this.logs.get(session) ?? []) state = definition.apply(state, event)
    return state
  }
}

function toolCall(callId: string, name: string, args: unknown): { type: 'tool/call'; data: unknown } {
  return { type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } }
}

function toolResult(callId: string, isError = false): { type: 'tool/result'; data: unknown } {
  return { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: callId, isError } } }
}

interface TestBed {
  readonly tools: Map<string, ToolDefinition>
  readonly hidden: Map<object, Set<string>>
  readonly restrictCalls: { agent: string; deny: string[] }[]
  readonly disposals: string[]
  readonly warnings: string[]
  failRestrict: boolean
  createAgent(id: string): Agent
  createRestoredAgent(id: string, session: unknown): Agent
  emit(event: string, payload: unknown): void
  visible(agent: Agent): string[]
  hostVisible(agent: Agent): string[]
  prompt(agent: Agent): string
  run(agent: Agent, toolName: string, args: Record<string, unknown>): Promise<unknown>
  failOpen: boolean
  existing: Agent[]
  projections: FakeProjections | null
  unload(): void
}

function mount(
  config: Config = {},
  preExisting: readonly string[] = [],
  projections: FakeProjections | null = new FakeProjections(),
  hostTools: readonly string[] = ['web_fetch'],
  ptcMode = false,
): TestBed {
  const tools = new Map<string, ToolDefinition>()
  const builtin = new Set<string>(hostTools)
  const hidden = new Map<object, Set<string>>()
  const restrictCalls: { agent: string; deny: string[] }[] = []
  const disposals: string[] = []
  const warnings: string[] = []
  const listeners = new Map<string, ((payload: unknown) => unknown)[]>()
  const cleanups: (() => void)[] = []
  const agents: Agent[] = []
  let sections: { text: unknown }[] = []
  const record = (id: string, session: unknown = { id }): Agent => {
    const set = new Set<string>()
    const agent: Agent = {
      id,
      session,
      ctx: {
        tools: {
          restrict: ({ deny }: { deny?: readonly string[] }) => {
            if (bed.failRestrict) throw new Error('restrict 不可用（桩）')
            const names = [...deny ?? []]
            const unknown = names.filter(name => !tools.has(name) && !builtin.has(name))
            if (unknown.length > 0) throw new Error(`unknown tool: ${unknown.join(', ')}`)
            restrictCalls.push({ agent: id, deny: names })
            for (const name of names) set.add(name)
            return () => {
              disposals.push(id)
              for (const name of names) set.delete(name)
            }
          },
        },
      },
    }
    hidden.set(agent, set)
    return agent
  }
  const bed: TestBed = {
    tools,
    hidden,
    restrictCalls,
    disposals,
    warnings,
    failOpen: false,
    failRestrict: false,
    existing: [],
    projections,
    createAgent(id: string): Agent {
      const agent = record(id)
      agents.push(agent)
      bed.emit('agent/created', { agent })
      return agent
    },
    createRestoredAgent(id: string, session: unknown): Agent {
      const agent = record(id, session)
      agents.push(agent)
      bed.emit('agent/created', { agent })
      return agent
    },
    emit(event: string, payload: unknown): void {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    visible(agent: Agent): string[] {
      const set = hidden.get(agent) ?? new Set<string>()
      return [...tools.keys()].filter(name => !set.has(name)).sort()
    },
    hostVisible(agent: Agent): string[] {
      const set = hidden.get(agent) ?? new Set<string>()
      return [...builtin].filter(name => !set.has(name)).sort()
    },
    prompt(agent: Agent): string {
      const section = sections[0]
      return (section?.text as (context: { scope: unknown }) => string)({ scope: agent })
    },
    run(agent: Agent, toolName: string, args: Record<string, unknown>): Promise<unknown> {
      const definition = tools.get(toolName)
      if (definition === undefined) throw new Error(`${toolName} 未注册`)
      const exec = { signal: new AbortController().signal, agent, token: Symbol(toolName) } as unknown as ToolRunContext
      return definition.execute(args, exec)
    },
    unload(): void {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
  }
  const ctx = {
    tools: {
      register: (definition: ToolDefinition) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      get: (name: string, scope?: unknown) => {
        if (ptcMode) return name === 'run_code' ? { name: 'run_code' } as ToolDefinition : undefined
        const set = scope === undefined ? undefined : hidden.get(scope as object)
        if (set !== undefined && set.has(name)) return undefined
        return tools.get(name) ?? (builtin.has(name) ? { name } as ToolDefinition : undefined)
      },
    },
    systemPrompt: {
      section: (section: { name: string; order: number; text: unknown }) => {
        sections.push(section)
        return () => undefined
      },
    },
    browser: {
      onLeaseRelease: () => () => undefined,
      reobserveRequired: () => [],
      open: () => bed.failOpen ? Promise.reject(new Error('BROWSER_NAVIGATION_FAILED')) : Promise.resolve(SESSION),
      navigate: () => Promise.resolve(SESSION),
      tabs: (request: { kind: string; sessionId?: string }) => Promise.resolve({
        action: request.kind,
        ...request.sessionId !== undefined ? { sessionId: request.sessionId } : {},
        tabs: [],
      }),
    },
    attachments: { saveImage: () => Promise.resolve({}) },
    effect: (factory: () => unknown) => {
      const produced = factory()
      const cleanup = typeof produced === 'function'
        ? produced as () => void
        : () => {
          if (produced !== null && typeof produced === 'object' && Symbol.iterator in produced) {
            for (const dispose of produced as Iterable<(() => void) | undefined>) dispose?.()
          }
        }
      cleanups.push(cleanup)
      return cleanup
    },
    on: (event: string, listener: (payload: unknown) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => undefined
    },
    get: (key: string) => {
      if (key === 'agents') return { list: () => agents }
      if (key === 'sessionProjections') return projections ?? undefined
      return undefined
    },
    logger: { warn: (message: string) => { warnings.push(message) } },
  } as unknown as Context
  sections = []
  const existing = preExisting.map(id => {
    const agent = record(id)
    agents.push(agent)
    return agent
  })
  apply(ctx, config)
  bed.existing = existing
  return bed
}

const INITIAL_STAGE = ['webpage_navigate', 'webpage_tabs', 'webpage_tools']

describe('逐步披露：工具按对话分阶段可见', () => {
  it('新建对话只看到初始四项，加载入口始终可见', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
    expect(bed.restrictCalls).toHaveLength(2)
    expect(bed.restrictCalls[0]?.deny).not.toContain('webpage_tools')
  })

  it('宿主内置的 web_fetch 一起被屏蔽，网页工具清单不受影响', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    expect(bed.hostVisible(alice)).toEqual([])
    expect(bed.restrictCalls.filter(call => call.deny.includes('web_fetch'))).toHaveLength(1)
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
  })

  it('配置 hideHostWebFetch=false 时保留宿主 web_fetch', () => {
    const bed = mount({ hideHostWebFetch: false })
    const alice = bed.createAgent('alice')
    expect(bed.hostVisible(alice)).toEqual(['web_fetch'])
    expect(bed.restrictCalls.some(call => call.deny.includes('web_fetch'))).toBe(false)
  })

  it('宿主没有 web_fetch 时留痕，且不牵连网页工具的屏蔽', () => {
    const bed = mount({}, [], new FakeProjections(), [])
    const alice = bed.createAgent('alice')
    expect(bed.warnings.some(message => message.includes('host tool mask failed'))).toBe(true)
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
    expect(bed.restrictCalls.every(call => !call.deny.includes('web_fetch'))).toBe(true)
  })

  it('提示只在 web_fetch 真的看不见时说它不可用', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    expect(bed.prompt(alice)).toContain('web_fetch is unavailable here')
    bed.failRestrict = true
    const bob = bed.createAgent('bob')
    expect(bed.prompt(bob)).not.toContain('web_fetch is unavailable')
  })

  it('navigate 打开页成功展开基础组；只装一次屏蔽，旧屏蔽先释放', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' })
    expect(bed.visible(alice)).toEqual([
      'webpage_execute', 'webpage_input', 'webpage_mouse', 'webpage_navigate',
      'webpage_snapshot', 'webpage_tabs', 'webpage_tools', 'webpage_touch', 'webpage_wait',
    ])
    expect(bed.restrictCalls).toHaveLength(3)
    expect(bed.disposals).toEqual(['alice'])
  })

  it('navigate 打开失败不提升：模型仍停在初始四项', async () => {
    const bed = mount()
    bed.failOpen = true
    const alice = bed.createAgent('alice')
    await expect(bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' })).rejects.toThrow()
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
    expect(bed.restrictCalls).toHaveLength(2)
  })

  it('claim 成功才提升，list 不算进入网页任务', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const bob = bed.createAgent('bob')
    await bed.run(alice, 'webpage_tabs', { action: 'list' })
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
    await bed.run(bob, 'webpage_tabs', { action: 'claim', session_id: 's1' })
    expect(bed.visible(bob)).toContain('webpage_snapshot')
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
  })

  it('加载入口只展开请求到的工具，且不会顺带展开基础组', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const value = await bed.run(alice, 'webpage_tools', { tools: ['webpage_find'] }) as { loaded: string[]; visible: string[] }
    expect(value.loaded).toEqual(['webpage_find'])
    expect(bed.visible(alice)).toEqual(['webpage_find', 'webpage_navigate', 'webpage_tabs', 'webpage_tools'])
    expect(value.visible).not.toContain('webpage_snapshot')
  })

  it('一次可以列出多项，debug 与 screenshot 互不捆绑', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    await bed.run(alice, 'webpage_tools', { tools: ['webpage_debug', 'webpage_screenshot'] })
    expect(bed.visible(alice)).toEqual([
      'webpage_debug', 'webpage_navigate', 'webpage_screenshot', 'webpage_tabs', 'webpage_tools',
    ])
  })

  it('重复加载幂等，回执区分新增与此前已可见', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const first = await bed.run(alice, 'webpage_tools', { tools: ['webpage_find'] }) as { loaded: string[]; already_visible: string[] }
    const second = await bed.run(alice, 'webpage_tools', { tools: ['webpage_find', 'webpage_element'] }) as { loaded: string[]; already_visible: string[] }
    expect(first.loaded).toEqual(['webpage_find'])
    expect(second.loaded).toEqual(['webpage_element'])
    expect(second.already_visible).toEqual(['webpage_find'])
  })

  it('未知名整次拒绝，且不加载任何工具', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    await expect(bed.run(alice, 'webpage_tools', { tools: ['webpage_find', 'webpage_snapshot'] }))
      .rejects.toThrow(/BROWSER_INVALID_PARAMS/)
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
    await expect(bed.run(alice, 'webpage_tools', { tools: [] })).rejects.toThrow(/BROWSER_INVALID_PARAMS/)
  })

  it('照其他工具的样子带上 session_id 不被拒绝，仍然只展开请求到的工具', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const value = await bed.run(alice, 'webpage_tools', { tools: ['webpage_find'], session_id: 's1' }) as { loaded: string[] }
    expect(value.loaded).toEqual(['webpage_find'])
    expect(bed.visible(alice)).toContain('webpage_find')
    await expect(bed.run(alice, 'webpage_tools', { tools: ['webpage_element'], tab: 't1' }))
      .rejects.toThrow(/BROWSER_INVALID_PARAMS/)
    expect(bed.visible(alice)).not.toContain('webpage_element')
  })

  it('配置关掉的工具不谎报成已加载', async () => {
    const bed = mount({ find: false })
    const alice = bed.createAgent('alice')
    const value = await bed.run(alice, 'webpage_tools', { tools: ['webpage_find'] }) as { loaded: string[]; visible: string[] }
    expect(value.loaded).toEqual([])
    expect(bed.visible(alice)).not.toContain('webpage_find')
  })

  it('加载过的工具不回缩：同一对话后续请求仍然可见', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    await bed.run(alice, 'webpage_tools', { tools: ['webpage_element'] })
    await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' })
    expect(bed.visible(alice)).toContain('webpage_element')
    expect(bed.visible(alice)).toContain('webpage_snapshot')
  })

  it('两个对话互不影响：一个加载不影响另一个的可见集', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const bob = bed.createAgent('bob')
    await bed.run(alice, 'webpage_tools', { tools: ['webpage_debug'] })
    expect(bed.visible(alice)).toContain('webpage_debug')
    expect(bed.visible(bob)).toEqual(INITIAL_STAGE)
    expect(bed.restrictCalls.map(call => call.agent)).toEqual(['alice', 'alice', 'bob', 'bob', 'alice'])
  })

  it('对话销毁释放屏蔽，不留下别人的限制', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    bed.emit('agent/disposed', { agent: alice })
    expect(bed.disposals).toEqual(['alice', 'alice'])
    expect(bed.hidden.get(alice)?.size).toBe(0)
    expect(bed.hostVisible(alice)).toEqual(['web_fetch'])
  })

  it('插件加载前就存在的对话由 attachExisting 接管（热加载也只看到初始组）', () => {
    const bed = mount({}, ['older'])
    const older = bed.existing[0]
    expect(older).toBeDefined()
    expect(bed.restrictCalls.map(call => call.agent)).toEqual(['older', 'older'])
    expect(bed.visible(older!)).toEqual(INITIAL_STAGE)
    expect(bed.hostVisible(older!)).toEqual([])
  })

  it('装不上屏蔽时不静默：留痕并退化为全可见，不阻断插件', () => {
    const bed = mount()
    bed.failRestrict = true
    const alice = bed.createAgent('alice')
    expect(bed.warnings.some(message => message.includes('disclosure mask failed'))).toBe(true)
    expect(bed.visible(alice)).toContain('webpage_snapshot')
  })

  it('提示只讲当前可见的工具，初始阶段给出加载办法', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const initial = bed.prompt(alice)
    expect(initial).toContain('Webpage tools appear in stages')
    expect(initial).toContain('webpage_tools(tools=["webpage_find"])')
    expect(initial).not.toContain('webpage_snapshot gives a compact accessibility outline')
    expect(initial).not.toContain('run_code 勿逐页调用')
    expect(initial).not.toContain('PTC 模式：')
    expect(initial).toContain('收到 BROWSER_HUMAN_HOLDING 时立即停止所有浏览器操作')
    await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' })
    const upgraded = bed.prompt(alice)
    expect(upgraded).toContain('webpage_snapshot gives a compact accessibility outline')
    expect(upgraded).toContain('大步工作流：先一次探全页面结构')
    expect(upgraded).toContain('直接组合工具')
    expect(upgraded).not.toContain('非 PTC')
    expect(upgraded).not.toContain('PTC 硬规则')
    expect(upgraded).not.toContain('run_code 勿逐页调用')
    expect(upgraded).not.toContain('PTC 模式：')
    expect(upgraded).not.toContain('Webpage tools appear in stages')
  })
  it('可加载清单与加载入口说明一致，且已可见基础工具名归入 already_visible 而不整批报错', async () => {
    const bed = mount()
    const parameters = bed.tools.get('webpage_tools')?.parameters as { properties: { tools: { description?: string } } }
    for (const name of WEBPAGE_LOADABLE_TOOLS) {
      expect(parameters.properties.tools.description).toContain(name)
    }

    const alice = bed.createAgent('alice')
    await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' })
    const res = await bed.run(alice, 'webpage_tools', { tools: ['webpage_snapshot', 'webpage_find'] }) as {
      loaded: string[]
      already_visible: string[]
    }
    expect(res.loaded).toEqual(['webpage_find'])
    expect(res.already_visible).toEqual(['webpage_snapshot'])

    await expect(bed.run(alice, 'webpage_tools', { tools: ['bash'] })).rejects.toThrow(/BROWSER_INVALID_PARAMS/)

    const bob = bed.createAgent('bob')
    await expect(bed.run(bob, 'webpage_tools', { tools: ['webpage_snapshot'] })).rejects.toThrow(/BROWSER_INVALID_PARAMS/)
  })

  it('help=true 按需返回任意 webpage_* 工具的精简参数提示且不改变可见集', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const before = bed.visible(alice)
    const value = await bed.run(alice, 'webpage_tools', {
      tools: ['webpage_navigate', 'webpage_find', 'webpage_snapshot'],
      help: true,
    }) as { loaded: string[]; already_visible: string[]; help?: string[]; visible: string[] }
    expect(value.loaded).toEqual([])
    expect(value.already_visible).toEqual([])
    expect(value.help).toHaveLength(3)
    expect(value.help?.join('\n')).toContain('webpage_navigate:')
    expect(value.help?.join('\n')).toContain('read?:{observation_id?,offset?,limit?}')
    expect(value.help?.join('\n')).toContain('webpage_find:')
    expect(bed.visible(alice)).toEqual(before)
    const blocks = bed.tools.get('webpage_tools')!.output.render?.({ tools: ['webpage_find'], help: true } as never, value as never) ?? []
    const rendered = String((blocks[0] as { text?: string } | undefined)?.text ?? '')
    expect(rendered).toContain('Compact parameter help (nothing was loaded)')
    await expect(bed.run(alice, 'webpage_tools', { tools: ['bash'], help: true }))
      .rejects.toThrow(/BROWSER_INVALID_PARAMS/)
    expect(bed.visible(alice)).toEqual(before)
  })
})

describe('逐步披露：投影恢复（重启 / fork / 重载）', () => {
  it('注册了投影：key 与版本随插件装载落到宿主注册表', () => {
    const bed = mount()
    expect(bed.projections?.definitions.has(DISCLOSURE_PROJECTION_KEY)).toBe(true)
  })

  it('重启后恢复：新对话从投影拿回已展开的状态，不用重新加载', () => {
    const projections = new FakeProjections()
    const bed = mount({}, [], projections)
    const session = { id: 'restarted' }
    projections.commit(session, toolCall('c1', 'webpage_navigate', { url: 'https://example.com/' }))
    projections.commit(session, toolResult('c1'))
    projections.commit(session, toolCall('c2', 'webpage_tools', { tools: ['webpage_find'] }))
    projections.commit(session, toolResult('c2'))
    const agent = bed.createRestoredAgent('restarted', session)
    expect(bed.visible(agent)).toContain('webpage_snapshot')
    expect(bed.visible(agent)).toContain('webpage_find')
    expect(bed.visible(agent)).not.toContain('webpage_debug')
  })

  it('fork 出的对话只拿到继承前缀里的提升：加载过 find 但没 open 就没有基础组', () => {
    const projections = new FakeProjections()
    const bed = mount({}, [], projections)
    const session = { id: 'forked' }
    projections.commit(session, toolCall('c1', 'webpage_tools', { tools: ['webpage_find'] }))
    projections.commit(session, toolResult('c1'))
    const agent = bed.createRestoredAgent('forked', session)
    expect(bed.visible(agent)).toContain('webpage_find')
    expect(bed.visible(agent)).not.toContain('webpage_snapshot')
  })

  it('失败调用不进投影：重启后不会恢复未成功的提升', () => {
    const projections = new FakeProjections()
    const bed = mount({}, [], projections)
    const session = { id: 'failed' }
    projections.commit(session, toolCall('c1', 'webpage_open', { url: 'https://example.com/' }))
    projections.commit(session, toolResult('c1', true))
    const agent = bed.createRestoredAgent('failed', session)
    expect(bed.visible(agent)).toEqual(INITIAL_STAGE)
  })

  it('播种只发生一次：投影后来的事件不覆盖内存里已展开的状态', async () => {
    const projections = new FakeProjections()
    const bed = mount({}, [], projections)
    const alice = bed.createAgent('alice')
    await bed.run(alice, 'webpage_tools', { tools: ['webpage_debug'] })
    projections.commit(alice.session, toolCall('c9', 'webpage_open', { url: 'https://example.com/' }))
    projections.commit(alice.session, toolResult('c9'))
    expect(bed.visible(alice)).not.toContain('webpage_snapshot')
    expect(bed.visible(alice)).toContain('webpage_debug')
  })

  it('投影缺位时退化为纯内存披露：navigate 仍然展开，不报错', async () => {
    const bed = mount({}, [], null)
    expect(bed.projections).toBeNull()
    const alice = bed.createAgent('alice')
    await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' })
    expect(bed.visible(alice)).toContain('webpage_snapshot')
  })

  it('投影读失败留痕并退化，不把异常抛给 agent 创建流程', () => {
    const projections = new FakeProjections()
    projections.failRead = true
    const bed = mount({}, [], projections)
    const alice = bed.createAgent('alice')
    expect(bed.warnings.some(message => message.includes('disclosure restore failed'))).toBe(true)
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
  })

  it('插件卸载释放投影注册、屏蔽与内存状态', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    bed.unload()
    expect(bed.projections?.disposals).toContain(DISCLOSURE_PROJECTION_KEY)
    expect(bed.projections?.definitions.has(DISCLOSURE_PROJECTION_KEY)).toBe(false)
    expect(bed.disposals).toEqual(['alice', 'alice'])
    expect(bed.hidden.get(alice)?.size).toBe(0)
    expect(bed.hostVisible(alice)).toEqual(['web_fetch'])
  })

  it('PTC 模式下同样按阶段披露：首轮只放行初始工具，navigate 解锁基础组，下一次 run_code 才可调用', async () => {
    const bed = mount({}, [], new FakeProjections(), ['web_fetch'], true)
    const alice = bed.createAgent('alice')
    expect(bed.visible(alice)).toEqual(INITIAL_STAGE)
    expect(bed.restrictCalls.filter(call => call.agent === 'alice')).toHaveLength(2)
    expect(bed.prompt(alice)).toContain('web_fetch is unavailable here')
    const initial = bed.prompt(alice)
    expect(initial).toContain('Webpage tools appear in stages')
    expect(initial).toContain('next run_code')
    expect(initial).not.toContain('webpage_execute 在当前页面运行一次 async 函数体')
    expect(initial).not.toContain('webpage_wait({session_id, text:"...", timeout_ms:15000})')
    expect(initial).not.toContain('webpage_mouse action=click confirms the pointer')
    expect(initial).not.toContain('webpage_snapshot gives a compact accessibility outline')
    expect(initial.length).toBeLessThanOrEqual(3_500)

    const first = await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' }) as { unlocked_tools?: string[] }
    expect(first.unlocked_tools).toEqual(expect.arrayContaining([
      'webpage_snapshot', 'webpage_mouse', 'webpage_input', 'webpage_wait', 'webpage_execute',
    ]))
    expect(bed.visible(alice)).toEqual([
      'webpage_execute', 'webpage_input', 'webpage_mouse', 'webpage_navigate',
      'webpage_snapshot', 'webpage_tabs', 'webpage_tools', 'webpage_touch', 'webpage_wait',
    ])
    const afterOpen = bed.prompt(alice)
    expect(afterOpen).not.toContain('Webpage tools appear in stages')
    expect(afterOpen).toContain('next run_code')
    expect(afterOpen).toContain('webpage_navigate without session_id')
    expect(afterOpen).toContain('webpage_execute 在当前页面运行一次 async 函数体')
    expect(afterOpen).toContain('大步工作流：先一次探全页面结构')
    expect(afterOpen).toContain('收到 BROWSER_HUMAN_HOLDING 时立即停止所有浏览器操作并回报已完成进度，严禁新建标签页或重试绕过')
    expect(afterOpen).not.toContain('webpage_debug console/network_list')
    expect(afterOpen).not.toContain('webpage_screenshot stores its PNG as an attachment')
    expect(afterOpen.length).toBeLessThanOrEqual(8_000)

    const loaded = await bed.run(alice, 'webpage_tools', { tools: ['webpage_debug'] }) as {
      loaded: string[]
      already_visible: string[]
    }
    expect(loaded.loaded).toEqual(['webpage_debug'])
    expect(loaded.already_visible).toEqual([])
    expect(bed.visible(alice)).toContain('webpage_debug')
    expect(bed.prompt(alice)).toContain('webpage_debug console/network_list')

    const second = await bed.run(alice, 'webpage_tools', { tools: ['webpage_debug', 'webpage_snapshot'] }) as {
      loaded: string[]
      already_visible: string[]
    }
    expect(second.loaded).toEqual([])
    expect(second.already_visible).toEqual(['webpage_debug', 'webpage_snapshot'])
    expect(bed.prompt(alice)).not.toContain('run_code 勿逐页调用')
    expect(bed.prompt(alice)).not.toContain('PTC 硬规则')
    expect(bed.prompt(alice)).not.toContain('非 PTC')
  })

  it('首次 navigate 与 webpage_tools 回执附紧凑参数签名，二次 navigate 不重复输出', async () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const navDef = bed.tools.get('webpage_navigate')!
    const first = await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' }) as { unlocked_tools?: string[] }
    expect(first.unlocked_tools).toEqual(expect.arrayContaining(['webpage_snapshot', 'webpage_mouse', 'webpage_input', 'webpage_wait', 'webpage_execute']))
    const firstText = (navDef.output.render({ url: 'https://example.com/' }, first) as { text: string }[])[0]!.text
    expect(firstText).toContain('Basic webpage tools unlocked')
    expect(firstText).toContain('webpage_wait({session_id, text?|time_ms?')
    expect(firstText).toContain('webpage_input({session_id, action:"fill"|"compose"|"press"|"select"')

    const second = await bed.run(alice, 'webpage_navigate', { session_id: 's1', url: 'https://example.com/2' }) as { unlocked_tools?: string[] }
    expect(second.unlocked_tools).toBeUndefined()
    const secondText = (navDef.output.render({ session_id: 's1', url: 'https://example.com/2' }, second) as { text: string }[])[0]!.text
    expect(secondText).not.toContain('Basic webpage tools unlocked')

    const loaderDef = bed.tools.get('webpage_tools')!
    const loaded = await bed.run(alice, 'webpage_tools', { tools: ['webpage_find', 'webpage_element'] }) as never
    const loadedText = (loaderDef.output.render({ tools: ['webpage_find', 'webpage_element'] }, loaded) as { text: string }[])[0]!.text
    expect(loadedText).toContain('webpage_find: ({session_id, query, regex?, full_text?, limit?, read?:{observation_id,line,offset}, scope?})')
    expect(loadedText).toContain('webpage_element: ({session_id, ref, scroll?, highlight?})')
  })

  it('progressiveDisclosure=false 时不对 webpage_* 安装掩码，独立保留 web_fetch 屏蔽，并输出完整 tool:browser 提示', async () => {
    for (const ptcMode of [false, true]) {
      const bed = mount({ progressiveDisclosure: false }, [], new FakeProjections(), ['web_fetch'], ptcMode)
      const alice = bed.createAgent('alice')

      expect(bed.visible(alice)).toEqual([...bed.tools.keys()].sort())
      expect(bed.hostVisible(alice)).toEqual([])
      expect(bed.restrictCalls.filter(call => call.agent === 'alice').map(call => call.deny)).toEqual([['web_fetch']])

      const prompt = bed.prompt(alice)
      expect(prompt).not.toContain('Webpage tools appear in stages')
      expect(prompt).not.toContain('next run_code')
      expect(prompt).toContain('web_fetch is unavailable here')
      expect(prompt).toContain('webpage_snapshot gives a compact accessibility outline')
      expect(prompt).toContain('webpage_debug console/network_list')

      const first = await bed.run(alice, 'webpage_navigate', { url: 'https://example.com/' }) as { unlocked_tools?: string[] }
      expect(first.unlocked_tools).toBeUndefined()
      const loaded = await bed.run(alice, 'webpage_tools', { tools: ['webpage_debug'] }) as {
        loaded: string[]
        already_visible: string[]
      }
      expect(loaded.loaded).toEqual([])
      expect(loaded.already_visible).toEqual(['webpage_debug'])
      expect(bed.restrictCalls.filter(call => call.agent === 'alice')).toHaveLength(1)
    }
  })
})
