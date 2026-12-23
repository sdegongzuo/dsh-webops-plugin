import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, type Config } from './index.ts'
import { DISCLOSURE_PROJECTION_KEY, type SessionProjectionRegistryLike } from './disclosure-projection.ts'

const SESSION = { id: 's1', url: 'https://example.com/', title: 'Example', epoch: 4 }
const SEVEN = [
  'webpage_debug', 'webpage_execute', 'webpage_file', 'webpage_interact',
  'webpage_navigate', 'webpage_snapshot', 'webpage_tabs',
]

interface Agent {
  readonly id: string
  readonly ctx: unknown
  readonly session: unknown
}

class FakeProjections implements SessionProjectionRegistryLike {
  readonly definitions = new Map<string, Parameters<SessionProjectionRegistryLike['register']>[0]>()
  readonly disposals: string[] = []
  failRead = false
  register(definition: Parameters<SessionProjectionRegistryLike['register']>[0]): () => void {
    this.definitions.set(definition.key, definition)
    return () => {
      this.disposals.push(definition.key)
      this.definitions.delete(definition.key)
    }
  }
  commit(): void {}
  stateOf(): unknown {
    if (this.failRead) throw new Error('投影缓存行损坏（桩）')
    return undefined
  }
}

interface TestBed {
  readonly tools: Map<string, ToolDefinition>
  readonly hidden: Map<object, Set<string>>
  readonly restrictCalls: { agent: string; deny: string[] }[]
  readonly disposals: string[]
  readonly warnings: string[]
  failRestrict: boolean
  createAgent(id: string): Agent
  emit(event: string, payload: unknown): void
  visible(agent: Agent): string[]
  hostVisible(agent: Agent): string[]
  prompt(agent: Agent): string
  run(agent: Agent, toolName: string, args: Record<string, unknown>): Promise<unknown>
  unload(): void
  projections: FakeProjections | null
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
  const sections: { text: unknown }[] = []
  const record = (id: string): Agent => {
    const set = new Set<string>()
    const agent: Agent = {
      id,
      session: { id },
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
    tools, hidden, restrictCalls, disposals, warnings, failRestrict: false, projections,
    createAgent(id: string): Agent {
      const agent = record(id)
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
      open: () => Promise.resolve(SESSION),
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
  for (const id of preExisting) agents.push(record(id))
  apply(ctx, config)
  return bed
}

describe('统一 7 工具常驻：无二级懒加载', () => {
  it('注册 7 个工具且不注册 webpage_tools；创建对话不隐藏任何 webpage 工具', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    expect([...bed.tools.keys()].sort()).toEqual(SEVEN)
    expect(bed.tools.has('webpage_tools')).toBe(false)
    expect(bed.visible(alice)).toEqual(SEVEN)
    expect(bed.restrictCalls.every(call => !call.deny.some(name => name.startsWith('webpage_')))).toBe(true)
  })

  it('宿主内置 web_fetch 被屏蔽，网页 7 工具不受影响', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    expect(bed.hostVisible(alice)).toEqual([])
    expect(bed.restrictCalls.filter(call => call.deny.includes('web_fetch'))).toHaveLength(1)
    expect(bed.visible(alice)).toEqual(SEVEN)
  })

  it('配置 hideHostWebFetch=false 时保留宿主 web_fetch', () => {
    const bed = mount({ hideHostWebFetch: false })
    const alice = bed.createAgent('alice')
    expect(bed.hostVisible(alice)).toEqual(['web_fetch'])
    expect(bed.restrictCalls.some(call => call.deny.includes('web_fetch'))).toBe(false)
  })

  it('宿主没有 web_fetch 时留痕，且不牵连网页工具', () => {
    const bed = mount({}, [], new FakeProjections(), [])
    const alice = bed.createAgent('alice')
    expect(bed.warnings.some(message => message.includes('host tool mask failed'))).toBe(true)
    expect(bed.visible(alice)).toEqual(SEVEN)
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

  it('提示覆盖 7 工具关键契约，无阶段披露与旧工具名', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    const prompt = bed.prompt(alice)
    for (const name of SEVEN) expect(prompt).toContain(name)
    expect(prompt).not.toContain('webpage_tools')
    expect(prompt).not.toContain('Webpage tools appear in stages')
    expect(prompt).not.toContain('webpage_mouse')
    expect(prompt).not.toContain('webpage_find')
    expect(prompt).toContain('BROWSER_STALE_REF')
    expect(prompt).toContain('ops.fetch')
  })

  it('PTC 模式下同样全量可见且提示不要求下一轮解锁', () => {
    const bed = mount({}, [], new FakeProjections(), ['web_fetch'], true)
    const alice = bed.createAgent('alice')
    expect(bed.visible(alice)).toEqual(SEVEN)
    const prompt = bed.prompt(alice)
    expect(prompt).not.toContain('next run_code')
    expect(prompt).not.toContain('Webpage tools appear in stages')
  })

  it('attachExisting 接管插件加载前已存在的对话并屏蔽宿主工具', () => {
    const bed = mount({}, ['legacy'])
    expect(bed.restrictCalls.filter(call => call.agent === 'legacy' && call.deny.includes('web_fetch'))).toHaveLength(1)
  })

  it('插件卸载释放宿主屏蔽与投影注册', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    expect(bed.projections?.definitions.has(DISCLOSURE_PROJECTION_KEY)).toBe(true)
    bed.unload()
    expect(bed.hostVisible(alice)).toEqual(['web_fetch'])
    expect(bed.projections?.disposals).toContain(DISCLOSURE_PROJECTION_KEY)
  })

  it('配置关闭部分能力时不注册对应统一工具', () => {
    const bed = mount({ snapshot: false, find: false, element: false, wait: false })
    expect(bed.tools.has('webpage_snapshot')).toBe(false)
    expect(bed.tools.has('webpage_navigate')).toBe(true)
    expect(bed.tools.has('webpage_tabs')).toBe(true)
  })

  it('投影读取失败只留痕，不阻断对话创建与全量可见', () => {
    const projections = new FakeProjections()
    projections.failRead = true
    const bed = mount({}, [], projections)
    const alice = bed.createAgent('alice')
    expect(bed.visible(alice)).toEqual(SEVEN)
  })

  it('对话销毁释放该对话的宿主工具屏蔽', () => {
    const bed = mount()
    const alice = bed.createAgent('alice')
    bed.emit('agent/disposed', { agent: alice })
    expect(bed.hostVisible(alice)).toEqual(['web_fetch'])
    expect(bed.visible(alice)).toEqual(SEVEN)
  })
})
