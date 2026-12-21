/**
 * 网页工具的逐步披露：分阶段可见性。
 *
 * 三条不变式（定案见 docs/快照与上下文.md）：
 * 1. 状态属于**对话**（宿主 agent scope），不属于窗口或插件全局；同一对话只展开、不回缩。
 * 2. 本插件自己注册的网页工具按阶段屏蔽；**另外**屏蔽与它们重复的宿主内置抓取工具
 *    （见 `HOST_WEB_FETCH_TOOLS`），不碰其他插件，也不用 allow 列表。
 * 3. 屏蔽变更在工具返回前完成 —— 下一次模型请求必须看到新工具集合。
 *
 * 重启 / 重载 / fork 后的恢复走宿主的会话投影（`disclosure-projection.ts`）：
 * 内存状态机仍是当前生效的权威，投影只是首次触达时的播种源。
 *
 * 对话身份按结构化取值，不 import `@deepseek-ai/dsh-agent`：该包是上游运行时类型，
 * 本仓只依赖它的字段语义（与 `tool-runtime.ts` 的 `callerOf` 同一口径）。
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  registerDisclosureProjection,
  restoreDisclosureState,
  type DisclosureProjection,
  type SessionProjectionRegistryLike,
} from './disclosure-projection.ts'

/** 加载入口工具名：初始就可见，用来展开其余按需工具。 */
export const WEBPAGE_LOADER_TOOL = 'webpage_tools'

/** 首次进入网页任务就可见的工具（不含加载入口）。 */
export const WEBPAGE_INITIAL_KEYS = ['navigate', 'tabs'] as const

/** navigate 或 claim **成功**之后自动展开的基础操作。 */
export const WEBPAGE_BASE_KEYS = ['snapshot', 'mouse', 'input', 'wait', 'execute'] as const

/** 只能逐项加载的工具：搜索、元素检查、视觉、诊断、弹窗与文件。 */
export const WEBPAGE_LOADABLE_KEYS = ['find', 'element', 'screenshot', 'debug', 'dialog', 'upload', 'download'] as const

/**
 * 与网页工具重复的**宿主内置**工具：装了网页能力的对话里一律屏蔽。
 *
 * `web_fetch` 是宿主自带的「给个 URL 换回正文」，和 `webpage_navigate` + `webpage_snapshot`
 * 干的是同一件事。两个都在清单里时模型会先试那个便宜的，等于绕开了标签归属、
 * 租约和不可信内容边界 —— 抓回来的正文没有 ref，下一步还是得开网页。
 *
 * **必须单独一次 `restrict`**：`restrict` 只认继承面上的工具名，名单里有一个
 * 宿主不认的名字整次调用就失败；和网页工具的屏蔽混在一次调用里，
 * 宿主版本没有 `web_fetch` 时会连带把网页工具的屏蔽一起打掉（退化成 16 项全可见）。
 */
export const HOST_WEB_FETCH_TOOLS: readonly string[] = ['web_fetch']

/** 加载入口接受的工具名（顺序即文档顺序）。 */
export const WEBPAGE_LOADABLE_TOOLS: readonly string[] =
  WEBPAGE_LOADABLE_KEYS.map(key => webpageToolName(key))

/** 配置键 → 工具名。 */
export function webpageToolName(key: string): string {
  return `webpage_${key}`
}

/** 对话身份的最小形状：只要对象同一性（WeakMap 键）与 scoped ctx。 */
export interface DisclosureAgent {
  readonly id?: unknown
  readonly ctx?: Context
  /** 宿主 Session；恢复持久化披露状态用（宿主 agent 上确有这个字段）。 */
  readonly session?: unknown
}

/** 一次加载的结果：本次真正新增的、以及此前已可见的。 */
export interface LoadResult {
  readonly added: readonly string[]
  readonly already: readonly string[]
}

/** 每个对话的披露状态。 */
interface AgentState {
  coreOpened: boolean
  readonly loaded: Set<string>
}

/** 已知（已注册）工具名在该状态下的可见集合。 */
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

/** 已注册但当前不可见的工具 —— 屏蔽清单（restrict 的 deny）。 */
export function deniedToolNames(registered: readonly string[], visible: ReadonlySet<string>): string[] {
  return registered.filter(name => !visible.has(name))
}

/**
 * 加载请求里不被接受的名字；调用方以此回绝整次加载。
 *
 * 当传入该对话当前已可见的网页工具集合 `visible` 时，已经可见的基础/初始/加载器工具名
 * 不再触发整批拒绝，而交由 `load()` 幂等归入 `already_visible`；未解锁的基础工具或
 * 非本插件工具名仍严格拒绝。
 */
export function rejectedLoadNames(
  names: readonly string[],
  visible?: ReadonlySet<string>,
): string[] {
  return names.filter(name => !WEBPAGE_LOADABLE_TOOLS.includes(name) && !(visible?.has(name) ?? false))
}

/** 每个对话可见的网页工具集合；加载入口与 open / claim 的展开都经它。 */
export interface ToolDisclosure {
  /** 本插件本次实际注册的网页工具名（受配置影响）。 */
  readonly registered: readonly string[]
  /** 是否启用插件内的分阶段逐步披露（false 时由外层如 `dsh-lazy-tools` 统一管理）。 */
  readonly progressive: boolean
  /** 该对话是否由程序化编排宿主（只暴露 `run_code` 根）驱动；仅用于可见性判定。 */
  programmatic(agent: unknown): boolean
  /** 该对话当前可见的工具名集合。 */
  visible(agent: unknown): ReadonlySet<string>
  /** open / claim 成功：展开基础组；返回本次首次新展开的工具名列表。只有实际成功才调用。 */
  markOpened(agent: unknown): readonly string[]
  /** 加载入口：只展开请求到的工具；返回本次新增与此前已可见。 */
  load(agent: unknown, names: readonly string[]): LoadResult
  /**
   * 给**已经存在**的对话补装屏蔽。
   *
   * 必须在网页工具全部注册**之后**调用：`restrict` 只接受已经可见的全局工具名，
   * 在注册完成前调用会拿不到名字而失败（那时屏蔽会整体失效、退化成全可见）。
   * 之后新建的对话由 `agent/created` 自动接管。
   */
  attachExisting(): void
}

/**
 * 安装逐步披露：给每个对话装 scoped 屏蔽，并接住宿主的 agent 生命周期。
 *
 * 屏蔽用 `agent.ctx.tools.restrict({ deny })` —— 它只过滤该 scope **继承**的工具，
 * 本插件自己注册在 host 层的网页工具都在继承面上，因此可被屏蔽，而其他插件不受影响。
 * 宿主内置工具（如 `web_fetch`）也在继承面上，但走**独立的一次**调用，理由见常量注释。
 *
 * @param ctx - 插件上下文。
 * @param registered - 本次实际注册的网页工具名（配置关掉的不要传）。
 * @param options.hideHostTools - 要屏蔽的宿主内置工具名；不给就只管网页工具。
 * @returns 供 open / claim / 加载入口调用的披露控制器。
 */
export function mountToolDisclosure(
  ctx: Context,
  registered: readonly string[],
  options: { readonly hideHostTools?: readonly string[]; readonly progressive?: boolean } = {},
): ToolDisclosure {
  const progressive = options.progressive !== false
  const states = new Map<object, AgentState>()
  /** 当前生效的屏蔽 disposer；变更时先释放旧的，再装新的。 */
  const masks = new Map<object, () => void>()
  /** 宿主内置工具的屏蔽：与披露阶段无关，每个对话只装一次、只随对话消亡释放。 */
  const hostMasks = new Map<object, () => void>()
  const hostDenied = [...options.hideHostTools ?? []]

  // 持久化恢复：注册表缺位（部署未组装投影）时只丢恢复能力，内存状态机照常工作。
  // 弱取用走 `ctx.get(name)` 的字符串重载 —— 上游把这个服务声明成必填，
  // 我们不能再用同名 module 增补（会撞 TS2687），也不注入它。
  // 那次显式转换是必要的：上游 .d.ts 把 `register()` 的返回声明成 Promise，
  // 运行时却是「disposer + thenable」的合体，本仓按运行时形状取用。
  const registry = ctx.get('sessionProjections') as unknown as SessionProjectionRegistryLike | undefined
  let projection: DisclosureProjection | undefined
  if (registry !== undefined) {
    try {
      projection = registerDisclosureProjection(registry, message => {
        ctx.logger?.warn?.(message)
      })
    } catch (error: unknown) {
      // 注册冲突（同名不同版本）等：留痕并退化为纯内存披露，不阻断插件。
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`webpage-tools: disclosure projection not registered: ${reason}`)
    }
  }

  const stateOf = (agent: object): AgentState => {
    const existing = states.get(agent)
    if (existing !== undefined) return existing
    // 首次触达即从投影播种：重启 / 重载 / fork 的对话从这里拿回已展开的状态。
    // 播种只发生一次（之后由本插件的 markOpened / load 直接推进内存状态），
    // 因此不存在「投影后来居上」把已展开状态覆盖回去的路径。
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

  /**
   * 程序化编排根只向模型暴露 `run_code`；本轮新解锁的工具要到下一次模型步才进入冻结的
   * 声明与 SDK 绑定，不可能在同一次编排里调用。这里仍按阶段屏蔽，并在系统提示中如实
   * 说明「下一个 run_code 才可调用」；否则首轮会把全部网页工具文案与签名一次性带进上下文。
   */
  const isPtcAgent = (agent: object): boolean => {
    try {
      return ctx.tools.get('run_code', agent as Parameters<Context['tools']['get']>[1]) !== undefined
    } catch {
      return false
    }
  }

  /** 该对话实际可见的网页工具：关闭逐步披露时全部已注册项可见，否则按阶段状态计算。 */
  const visibleFor = (agent: object): Set<string> =>
    progressive ? visibleToolNames(registered, stateOf(agent)) : new Set(registered)

  /** 重新计算并安装该对话的屏蔽；空 deny 只释放不安装（restrict({}) 是错误用法）。 */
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
      // 不静默：屏蔽装不上意味着该对话可见全部网页工具（退化为旧行为），必须留痕。
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`webpage-tools: disclosure mask failed for one conversation: ${reason}`)
    }
  }

  /**
   * 装宿主内置工具的屏蔽。它不随披露阶段变化，因此只在对话出现时装一次；
   * 失败只影响这一个名字（宿主没有它），绝不能影响网页工具的屏蔽。
   */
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
  // 插件卸载：释放全部屏蔽、内存状态与投影注册（注册表活在根 ctx，不随我们消亡）。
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
      // scope 缺省（如全局预算测量/无 agent 的提示渲染）时按根注册表探测，与 visible() 的全可见兜底一致。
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
        if (!registered.includes(name)) continue // 配置关掉的工具：不加载也不报成功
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
