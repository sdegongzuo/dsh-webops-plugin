import type { Context } from '@deepseek-ai/cordis'

export const HOST_WEB_FETCH_TOOLS: readonly string[] = ['web_fetch']

export interface DisclosureAgent {
  readonly id?: unknown
  readonly ctx?: Context
  readonly session?: unknown
}

export interface ToolDisclosure {
  readonly registered: readonly string[]
  programmatic(agent: unknown): boolean
  visible(agent: unknown): ReadonlySet<string>
  attachExisting(): void
}

export function mountToolDisclosure(
  ctx: Context,
  registered: readonly string[],
  options: { readonly hideHostTools?: readonly string[] } = {},
): ToolDisclosure {
  const hostMasks = new Map<object, () => void>()
  const hostDenied = [...options.hideHostTools ?? []]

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
    attachExisting(): void {
      for (const agent of ctx.get('agents')?.list() ?? []) install(agent)
    },
  }
}
