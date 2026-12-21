import type { Context } from '@deepseek-ai/cordis'
import {
  registerDisclosureProjection,
  restoreDisclosureState,
  type DisclosureProjection,
  type SessionProjectionRegistryLike,
} from './disclosure-projection.ts'

export const WEBPAGE_LOADER_TOOL = 'webpage_tools'

export const WEBPAGE_INITIAL_KEYS = ['navigate', 'tabs'] as const

export const WEBPAGE_BASE_KEYS = ['snapshot', 'mouse', 'touch', 'input', 'wait', 'execute'] as const

export const WEBPAGE_LOADABLE_KEYS = ['find', 'element', 'screenshot', 'debug', 'dialog', 'upload', 'download'] as const

export const HOST_WEB_FETCH_TOOLS: readonly string[] = ['web_fetch']

export const WEBPAGE_LOADABLE_TOOLS: readonly string[] =
  WEBPAGE_LOADABLE_KEYS.map(key => webpageToolName(key))

export function webpageToolName(key: string): string {
  return `webpage_${key}`
}

export interface DisclosureAgent {
  readonly id?: unknown
  readonly ctx?: Context
  readonly session?: unknown
}

export interface LoadResult {
  readonly added: readonly string[]
  readonly already: readonly string[]
}

interface AgentState {
  coreOpened: boolean
  readonly loaded: Set<string>
}

export function visibleToolNames(
  registered: readonly string[],
  state: Pick<AgentState, 'coreOpened' | 'loaded'>,
): Set<string> {
  const visible = new Set<string>()
  for (const key of WEBPAGE_INITIAL_KEYS) {
    const name = webpageToolName(key)
    if (registered.includes(name)) visible.add(name)
  }
  if (state.coreOpened) {
    for (const key of WEBPAGE_BASE_KEYS) {
      const name = webpageToolName(key)
      if (registered.includes(name)) visible.add(name)
    }
  }
  for (const name of state.loaded) {
    if (registered.includes(name)) visible.add(name)
  }
  visible.add(WEBPAGE_LOADER_TOOL)
  return visible
}

export function deniedToolNames(registered: readonly string[], visible: ReadonlySet<string>): string[] {
  return registered.filter(name => !visible.has(name))
}

export function rejectedLoadNames(
  names: readonly string[],
  visible?: ReadonlySet<string>,
): string[] {
  return names.filter(name => !WEBPAGE_LOADABLE_TOOLS.includes(name) && !(visible?.has(name) ?? false))
}

export interface ToolDisclosure {
  readonly registered: readonly string[]
  readonly progressive: boolean
  programmatic(agent: unknown): boolean
  visible(agent: unknown): ReadonlySet<string>
  markOpened(agent: unknown): readonly string[]
  load(agent: unknown, names: readonly string[]): LoadResult
  attachExisting(): void
}

export function mountToolDisclosure(
  ctx: Context,
  registered: readonly string[],
  options: { readonly hideHostTools?: readonly string[]; readonly progressive?: boolean } = {},
): ToolDisclosure {
  const progressive = options.progressive !== false
  const states = new Map<object, AgentState>()
  const masks = new Map<object, () => void>()
  const hostMasks = new Map<object, () => void>()
  const hostDenied = [...options.hideHostTools ?? []]

  const registry = ctx.get('sessionProjections') as unknown as SessionProjectionRegistryLike | undefined
  let projection: DisclosureProjection | undefined
  if (registry !== undefined) {
    try {
      projection = registerDisclosureProjection(registry, message => {
        ctx.logger?.warn?.(message)
      })
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`webpage-tools: disclosure projection not registered: ${reason}`)
    }
  }

  const stateOf = (agent: object): AgentState => {
    const existing = states.get(agent)
    if (existing !== undefined) return existing
    const restored = restoreDisclosureState(projection, (agent as DisclosureAgent).session, message => {
      ctx.logger?.warn?.(message)
    })
    const fresh: AgentState = {
      coreOpened: restored?.coreOpened ?? false,
      loaded: new Set(restored?.loaded ?? []),
    }
    states.set(agent, fresh)
    return fresh
  }

  const agentOf = (agent: unknown): DisclosureAgent | undefined =>
    agent !== null && typeof agent === 'object' ? agent as DisclosureAgent : undefined

  const isPtcAgent = (agent: object): boolean => {
    try {
      return ctx.tools.get('run_code', agent as Parameters<Context['tools']['get']>[1]) !== undefined
    } catch {
      return false
    }
  }

  const visibleFor = (agent: object): Set<string> =>
    progressive ? visibleToolNames(registered, stateOf(agent)) : new Set(registered)

  const applyMask = (agent: object): void => {
    const previous = masks.get(agent)
    masks.delete(agent)
    previous?.()
    if (!progressive) return
    const deny = deniedToolNames(registered, visibleFor(agent))
    if (deny.length === 0) return
    const scopeCtx = (agent as DisclosureAgent).ctx
    if (scopeCtx === undefined) return
    try {
      masks.set(agent, scopeCtx.tools.restrict({ deny }))
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`webpage-tools: disclosure mask failed for one conversation: ${reason}`)
    }
  }

  const applyHostMask = (agent: object): void => {
    if (hostDenied.length === 0) return
    hostMasks.get(agent)?.()
    hostMasks.delete(agent)
    const scopeCtx = (agent as DisclosureAgent).ctx
    if (scopeCtx === undefined) return
    try {
      hostMasks.set(agent, scopeCtx.tools.restrict({ deny: hostDenied }))
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`webpage-tools: host tool mask failed for one conversation: ${reason}`)
    }
  }

  const install = (agent: unknown): void => {
    const target = agentOf(agent)
    if (target === undefined) return
    applyMask(target)
    applyHostMask(target)
  }

  const drop = (agent: unknown): void => {
    const target = agentOf(agent)
    if (target === undefined) return
    states.delete(target)
    const mask = masks.get(target)
    masks.delete(target)
    mask?.()
    const hostMask = hostMasks.get(target)
    hostMasks.delete(target)
    hostMask?.()
  }

  ctx.on('agent/created', payload => { install(payload.agent); return undefined })
  ctx.on('agent/disposed', payload => { drop(payload.agent); return undefined })
  ctx.effect(() => () => {
    for (const mask of [...masks.values()]) mask()
    masks.clear()
    for (const mask of [...hostMasks.values()]) mask()
    hostMasks.clear()
    states.clear()
    projection?.dispose()
    projection = undefined
  }, 'webpage-tools.disclosure')

  return {
    registered,
    progressive,
    programmatic(agent: unknown): boolean {
      const target = agentOf(agent)
      if (target !== undefined) return isPtcAgent(target)
      try {
        return ctx.tools.get('run_code') !== undefined
      } catch {
        return false
      }
    },
    visible(agent: unknown): ReadonlySet<string> {
      const target = agentOf(agent)
      if (target === undefined) return new Set(registered)
      return visibleFor(target)
    },
    markOpened(agent: unknown): readonly string[] {
      if (!progressive) return []
      const target = agentOf(agent)
      if (target === undefined) return []
      const state = stateOf(target)
      if (state.coreOpened) return []
      const before = visibleFor(target)
      state.coreOpened = true
      applyMask(target)
      const after = visibleFor(target)
      return [...after].filter(name => !before.has(name))
    },
    load(agent: unknown, names: readonly string[]): LoadResult {
      const target = agentOf(agent)
      if (target === undefined) return { added: [], already: [] }
      if (!progressive) {
        return { added: [], already: names.filter(name => registered.includes(name)) }
      }
      const state = stateOf(target)
      const before = visibleFor(target)
      const added: string[] = []
      const already: string[] = []
      for (const name of names) {
        if (!registered.includes(name)) continue
        if (before.has(name)) { already.push(name); continue }
        if (state.loaded.has(name)) { already.push(name); continue }
        state.loaded.add(name)
        added.push(name)
      }
      if (added.length > 0) applyMask(target)
      return { added, already }
    },
    attachExisting(): void {
      for (const agent of ctx.get('agents')?.list() ?? []) install(agent)
    },
  }
}
