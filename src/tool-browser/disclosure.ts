import type { Context } from '@deepseek-ai/cordis'
import {
  registerDisclosureProjection,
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

export interface ToolDisclosure {
  readonly registered: readonly string[]
  programmatic(agent: unknown): boolean
  visible(agent: unknown): ReadonlySet<string>
  markOpened(agent: unknown): readonly string[]
  load(agent: unknown, names: readonly string[]): LoadResult
  attachExisting(): void
}

export function mountToolDisclosure(
  ctx: Context,
  registered: readonly string[],
  options: { readonly hideHostTools?: readonly string[] } = {},
): ToolDisclosure {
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

  const agentOf = (agent: unknown): DisclosureAgent | undefined =>
    agent !== null && typeof agent === 'object' ? agent as DisclosureAgent : undefined

  const isPtcAgent = (agent: object): boolean => {
    try {
      return ctx.tools.get('run_code', agent as Parameters<Context['tools']['get']>[1]) !== undefined
    } catch {
      return false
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
    applyHostMask(target)
  }

  const drop = (agent: unknown): void => {
    const target = agentOf(agent)
    if (target === undefined) return
    const hostMask = hostMasks.get(target)
    hostMasks.delete(target)
    hostMask?.()
  }

  ctx.on('agent/created', payload => { install(payload.agent); return undefined })
  ctx.on('agent/disposed', payload => { drop(payload.agent); return undefined })
  ctx.effect(() => () => {
    for (const mask of [...hostMasks.values()]) mask()
    hostMasks.clear()
    projection?.dispose()
    projection = undefined
  }, 'webpage-tools.disclosure')

  return {
    registered,
    programmatic(agent: unknown): boolean {
      const target = agentOf(agent)
      if (target !== undefined) return isPtcAgent(target)
      try {
        return ctx.tools.get('run_code') !== undefined
      } catch {
        return false
      }
    },
    visible(): ReadonlySet<string> {
      return new Set(registered)
    },
    markOpened(): readonly string[] {
      return []
    },
    load(_agent: unknown, names: readonly string[]): LoadResult {
      return { added: [], already: names.filter(name => registered.includes(name)) }
    },
    attachExisting(): void {
      for (const agent of ctx.get('agents')?.list() ?? []) install(agent)
    },
  }
}
