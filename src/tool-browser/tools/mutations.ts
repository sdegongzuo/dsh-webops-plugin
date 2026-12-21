/** 点击、填充、按键、滚动与等待共用注册逻辑，保留各动作的参数和行为契约。 */

import type { Context } from '@deepseek-ai/cordis'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  PAGE_CHANGED_SCHEMA,
  TAB_ITEM_SCHEMA,
  formatCompletionOutput,
  formatMutationOutput,
  type CompletionOutput,
  type MutationOutput,
  toPageChangedOutput,
  toTabOutput,
  SESSION_ID_PARAMETER,
} from '../common-output.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import { BROWSER_OBSERVE_TIMEOUT_MS, BROWSER_WAIT_TIMEOUT_MS } from '../config.ts'
import { BrowserError, type BrowserKeyModifier, type BrowserMutationRequest, type BrowserMutationResult } from '../../browser/index.ts'
import { noteStall } from '../stall-hint.ts'
import {
  FAILED_REQUESTS_SCHEMA,
  NETWORK_REQUESTS_SCHEMA,
  PAGE_ERRORS_SCHEMA,
  SNAPSHOT_OUTPUT_SCHEMA,
  captureConsoleBaseline,
  captureNetworkBaseline,
  formatNetworkRequests,
  formatRuntimeErrors,
  formatSnapshotOutput,
  observeActionNetwork,
  observeActionPageErrors,
  rememberBrowserSnapshot,
  type FailedRequestSummary,
  type NetworkRequestSummary,
  type PageErrorSummary,
  type SnapshotOutput,
} from './observation.ts'

/** 五个 mutation 工具共用的输出契约。 */
const COMPLETION_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    condition: { type: 'string', required: true },
    condition_met: { type: 'boolean', required: true },
    completion: { type: 'string', required: true },
    basis: { type: 'string', required: true },
    new_content: { type: 'string', required: true },
    outline_complete: { type: 'boolean', required: true },
    text_complete: { type: 'boolean', required: true },
    scope: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
  },
} as const

const MUTATION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    action: { type: 'string', required: true },
    epoch: { type: 'integer', required: true },
    url: { type: 'string', required: true },
    title: { type: 'string', required: true },
    navigated: { type: 'boolean', required: true },
    // P2：页面在**本会话之外**变过的分类计数。脏时才出现（方案 §6.2 ②）——
    // 这是「人工操作落在两轮之间」唯一能被模型看见的地方（它下一轮常常是 click，不是 snapshot）。
    page_changed: PAGE_CHANGED_SCHEMA,
    // 页面自己弹出来的新受控标签页（target=_blank / window.open）。不是每次都有，
    // 所以不标 required；有就必须点名，否则模型不知道它存在。
    opened_tabs: { type: 'array', items: TAB_ITEM_SCHEMA },
    // 只有 click 才有：未导航回执要报「点的是谁 / 被谁挡了」。
    target: {
      type: 'object',
      additionalProperties: false,
      properties: {
        role: { type: 'string', required: true },
        name: { type: 'string', required: true },
        href: { type: 'string' },
      },
    },
    input_kind: { type: 'string' },
    target_warning: { type: 'string' },
    occluded_by: {
      type: 'object',
      additionalProperties: false,
      properties: {
        role: { type: 'string' },
        name: { type: 'string' },
        hint: { type: 'string' },
      },
    },
    // scroll 才有：滚轮已投递、浏览器没回话。
    unconfirmed: { type: 'boolean' },
    pointer: {
      type: 'object',
      additionalProperties: false,
      properties: {
        gesture: { type: 'string', required: true },
        dispatched: { type: 'boolean', required: true },
        stopped: { type: 'string' },
        steps: { type: 'integer' },
        button_state: { type: 'string' },
      },
    },
    scroll_top: { type: 'integer' },
    scroll_height: { type: 'integer' },
    stall_hint: { type: 'string' },
    satisfied: { type: 'boolean' },
    signals: {
      type: 'object', additionalProperties: false,
      properties: {
        readyState: { type: 'string', required: true },
        dom: { type: 'string', required: true },
        network: { type: 'string', required: true },
      },
    },
    snapshot: SNAPSHOT_OUTPUT_SCHEMA,
    opened_tab_snapshot: SNAPSHOT_OUTPUT_SCHEMA,
    // click / press 的 observe=true 或 wait_text 且观察成功时复用导航的近期 API 请求摘要结构。
    network_requests: NETWORK_REQUESTS_SCHEMA,
    page_errors: PAGE_ERRORS_SCHEMA,
    failed_requests: FAILED_REQUESTS_SCHEMA,
    action_dispatched: { type: 'boolean' },
    // 等待后的完成证据与附观察分开：前者严格区分页面安静/新内容/本轮完成，后者只是读取范围。
    completion: COMPLETION_OUTPUT_SCHEMA,
    observation_error: {
      type: 'object', additionalProperties: false,
      properties: { code: { type: 'string', required: true }, message: { type: 'string', required: true } },
    },
  },
} as const

/** `webpage_wait` 在共用契约上多一个 `satisfied`。 */
const WAIT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...MUTATION_OUTPUT_SCHEMA.properties,
    satisfied: { type: 'boolean', required: true },
    ref_state: { type: 'string' },
    snapshot: { ...SNAPSHOT_OUTPUT_SCHEMA, required: true },
  },
} as const

function refuseDisabled(toolName: string, action: string): never {
  throw new BrowserError(
    `${toolName} 的 action=${action} 在当前配置中已关闭。未派发任何浏览器操作。`,
    'BROWSER_INVALID_PARAMS',
    { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
  )
}

const POST_ACTION_PARAMETERS = {
  observe: { type: 'boolean', description: '附观察（默认操作区块）；wait_text时忽略。' },
  wait_text: { type: 'string', description: '本轮独有完成文本；等后附观察。' },
  timeout_ms: { type: 'integer', description: '1–30000ms（默认10000）；仅与wait_text或observe=true同用。' },
  region_ref: { type: 'string', description: '同snapshot.region_ref，不是按钮ref。' },
} as const

/** 仅 wait 与 webpage_snapshot 暴露：文档尾部有界读取，不绑在被操作元素所在区块上。 */
const REGION_TAIL_PARAMETER = {
  type: 'boolean',
  description: '读文档末尾（200行）。',
} as const

/** 非 ref 区域参数只映射一次；互斥与类型在统一参数边界验证。 */
function observationRegion(args: Record<string, unknown>): { observeRef?: string; observeRegion?: { tail: true; tailLines?: number } } {
  const ref = args['region_ref']
  const out: { observeRef?: string; observeRegion?: { tail: true; tailLines?: number } } = {}
  if (typeof ref === 'string') out.observeRef = ref
  // wait / click / press 的 tail 用固定 200 行预算；snapshot 侧可用 max_lines 调。
  if (args['region_tail'] === true) out.observeRegion = { tail: true }
  return out
}

function postActionOptions(args: Record<string, unknown>): Pick<Extract<BrowserMutationRequest, { kind: 'click' | 'press' }>, 'observe' | 'waitText' | 'timeoutMs' | 'observeRef' | 'observeRegion'> {
  const waitText = args['wait_text']
  const timeoutMs = args['timeout_ms']
  return {
    ...(typeof args['observe'] === 'boolean' ? { observe: args['observe'] } : {}),
    ...(typeof waitText === 'string' ? { waitText } : {}),
    ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
    ...observationRegion(args),
  }
}

/**
 * 五个 mutation 工具共用的注册壳：输出契约、渲染、错误语义完全一致，
 * 只有参数、描述与请求体不同。`build` 收到规范化后的参数（session_id 必有）。
 */
function registerMutationTool(
  ctx: Context,
  cache: SnapshotCache,
  spec: {
    name: string
    action: 'click' | 'hover' | 'drag' | 'fill' | 'press' | 'scroll' | 'wait'
    description: string
    parameters: ParameterSchemaSpec
    timeoutMs: number
    networkSummary?: boolean
    consoleSummary?: boolean
    build: (args: Record<string, unknown>, sessionId: string) => BrowserMutationRequest
    presentTitle: (args: Record<string, unknown>) => string
  },
): void {
  ctx.tools.register(defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: spec.action === 'wait' ? WAIT_OUTPUT_SCHEMA : MUTATION_OUTPUT_SCHEMA,
      render: (_args, value) => {
        const mutation = value as MutationOutput & {
          snapshot?: SnapshotOutput
          opened_tab_snapshot?: SnapshotOutput
          network_requests?: NetworkRequestSummary[]
          page_errors?: PageErrorSummary[]
          failed_requests?: FailedRequestSummary[]
        }
        const hasSnapshot = mutation.snapshot !== undefined
        const full = hasSnapshot && (mutation.snapshot?.scope === undefined || mutation.snapshot.scope === 'full')
        const text = formatMutationOutput(mutation, hasSnapshot, full)
        // 完成证据恒在最前：大纲正文可能几千行，塞到末尾等于没报（会话 07e69431 的教训）。
        const completion = mutation.completion === undefined ? '' : `${formatCompletionOutput(mutation.completion)}\n\n`
        const network = hasSnapshot && mutation.observation_error === undefined
          ? formatNetworkRequests(mutation.network_requests, 'action')
          : ''
        const errors = hasSnapshot && mutation.observation_error === undefined
          ? formatRuntimeErrors(mutation.page_errors, mutation.failed_requests)
          : ''
        const openedTabBlock = mutation.opened_tab_snapshot === undefined
          ? ''
          : `\n\nObservation of newly opened tab (session_id=${mutation.opened_tab_snapshot.session_id}):\n${formatSnapshotOutput(mutation.opened_tab_snapshot, true)}`
        return [{ type: 'text', text: mutation.snapshot === undefined
          ? `${completion}${text}${openedTabBlock}`
          : `${completion}${text}${network}${errors}\n\n${spec.action === 'wait' ? 'Observation after wait' : 'Observation after action'}:\n${formatSnapshotOutput(mutation.snapshot, full)}${openedTabBlock}` }]
      },
    },
    timeoutMs: spec.timeoutMs,
    async execute(rawArgs, exec) {
      const args = rawArgs as Record<string, unknown>
      const sessionId = args['session_id'] as string
      // 先构造请求并完成启用/禁用校验，确保被禁用的动作不会触碰网络采集接口。
      const request = spec.build(args, sessionId)
      const shouldTrack = (request.kind === 'click' || request.kind === 'press')
        && (request.observe === true || request.waitText !== undefined)
      const trackNetwork = spec.networkSummary === true && shouldTrack
      const trackConsole = spec.consoleSummary === true && shouldTrack
      // 派发前取可靠基线；不引入轮询或重复派发。
      const networkBaseline = trackNetwork
        ? await captureNetworkBaseline(ctx, sessionId, exec)
        : undefined
      const consoleBaseline = trackConsole
        ? await captureConsoleBaseline(ctx, sessionId, exec)
        : undefined
      const result = await ctx.browser.mutate(request, callerOf(exec), exec.signal)
      // 导航过的会话，其 ref 与 find 缓存里的旧大纲一起作废（理由同 registerExecute）。
      if (result.navigated) cache.delete(result.sessionId)
      const snapshot = result.snapshot === undefined ? undefined : rememberBrowserSnapshot(cache, result.snapshot)
      const openedTabSnapshot = result.openedTabSnapshot === undefined
        ? undefined
        : rememberBrowserSnapshot(cache, result.openedTabSnapshot)
      if (spec.action === 'wait' && snapshot === undefined) {
        throw new Error('webpage_wait completed without its required full snapshot')
      }
      // 仅在 observe=true 或 wait_text 且观察成功（有快照且无 observationError）时读取一次差集；失败不丢已派发回执。
      const canDiff = snapshot !== undefined && result.observationError === undefined
      const networkDiff = trackNetwork && networkBaseline !== undefined && canDiff
        ? await observeActionNetwork(ctx, result.sessionId, exec, networkBaseline)
        : {}
      const pageErrors = trackConsole && consoleBaseline !== undefined && canDiff
        ? await observeActionPageErrors(ctx, result.sessionId, exec, consoleBaseline)
        : undefined
      const completion: CompletionOutput | undefined = result.completion === undefined ? undefined : {
        condition: result.completion.condition,
        condition_met: result.completion.conditionMet,
        completion: result.completion.completion,
        basis: result.completion.basis,
        new_content: result.completion.newContent,
        outline_complete: result.completion.outlineComplete,
        text_complete: result.completion.textComplete,
        scope: result.completion.scope,
        truncated: result.completion.truncated,
      }
      const stallHint = stallHintFor(callerOf(exec)?.ownerId ?? '', typeof args['ref'] === 'string' ? args['ref'] : '', result)
      return {
        session_id: result.sessionId,
        action: result.action,
        epoch: result.snapshot?.epoch ?? result.epoch,
        url: result.snapshot?.url ?? result.url,
        title: result.snapshot?.title ?? result.title,
        navigated: result.navigated,
        ...result.pageChanged !== undefined ? { page_changed: toPageChangedOutput(result.pageChanged) } : {},
        ...result.satisfied !== undefined ? { satisfied: result.satisfied } : {},
        ...result.actionDispatched === true ? { action_dispatched: true } : {},
        ...result.observationError !== undefined ? { observation_error: result.observationError } : {},
        ...result.refState !== undefined ? { ref_state: result.refState } : {},
        ...result.signals !== undefined ? { signals: result.signals } : {},
        ...snapshot !== undefined ? { snapshot } : {},
        ...openedTabSnapshot !== undefined ? { opened_tab_snapshot: openedTabSnapshot } : {},
        ...networkDiff.network_requests !== undefined ? { network_requests: networkDiff.network_requests } : {},
        ...pageErrors !== undefined ? { page_errors: pageErrors } : {},
        ...networkDiff.failed_requests !== undefined ? { failed_requests: networkDiff.failed_requests } : {},
        ...result.openedTabs !== undefined ? { opened_tabs: result.openedTabs.map(toTabOutput) } : {},
        ...result.target !== undefined ? { target: result.target } : {},
        ...result.inputKind !== undefined ? { input_kind: result.inputKind } : {},
        ...result.targetWarning !== undefined ? { target_warning: result.targetWarning } : {},
        ...result.unconfirmed === true ? { unconfirmed: true } : {},
        ...result.pointer !== undefined ? {
          pointer: {
            gesture: result.pointer.gesture,
            dispatched: result.pointer.dispatched,
            ...result.pointer.stopped !== undefined ? { stopped: result.pointer.stopped } : {},
            ...result.pointer.steps !== undefined ? { steps: result.pointer.steps } : {},
            ...result.pointer.buttonState !== undefined ? { button_state: result.pointer.buttonState } : {},
          },
        } : {},
        ...result.scrollTop !== undefined ? { scroll_top: Math.round(result.scrollTop) } : {},
        ...result.scrollHeight !== undefined ? { scroll_height: Math.round(result.scrollHeight) } : {},
        ...completion !== undefined ? { completion } : {},
        ...stallHint !== undefined ? { stall_hint: stallHint } : {},
      }
    },
    presentCall: rawArgs => observeCall(
      spec.presentTitle(rawArgs as Record<string, unknown>),
      'edit',
      (rawArgs as Record<string, unknown>)['ref'],
    ),
  }, cache))
}

const stallCounts = new Map<string, number>()

function stallHintFor(owner: string, ref: string, result: BrowserMutationResult): string | undefined {
  const key = `${owner}\t${result.sessionId}\t${result.action}\t${ref}`
  const changed = result.navigated
    || (result.pageChanged?.navigated ?? 0) > 0
    || (result.pageChanged?.withinDocument ?? 0) > 0
    || (result.pageChanged?.addressDrift ?? 0) > 0
    || (result.pageChanged?.takeoverWindow ?? 0) > 0
    || result.satisfied === true
    || result.completion?.newContent === 'observed'
  if (changed) return noteStall(stallCounts, key, { progressed: true, evidence: 'sufficient' })
  if (result.action === 'scroll') {
    if (result.scrollMoved === undefined) return undefined
    return noteStall(stallCounts, key, { progressed: result.scrollMoved, evidence: 'sufficient' })
  }
  if (result.action === 'wait' && result.satisfied === false && result.completion?.newContent === 'not_observed') {
    return noteStall(stallCounts, key, { progressed: false, evidence: 'sufficient' })
  }
  return undefined
}
export function registerMutations(
  ctx: Context,
  cache: SnapshotCache,
  enabled: { click: boolean; hover: boolean; drag: boolean; fill: boolean; press: boolean; scroll: boolean; wait: boolean; networkSummary?: boolean; consoleSummary?: boolean },
): void {
  // 四个 ref 工具共用的失效提示。**刻意只留「判据 + 失败码 + 下一步」**：逐工具再重复
  // "from the latest webpage_snapshot" 是纯浪费（每个工具的 ref 参数描述里已经写了），
  // 而这段 ×4 是每一步都付的前缀成本（方案 §2.T-C2）。
  const STALE_NOTICE = 'BROWSER_STALE_REF: attached fresh snapshot first, else full.'

  if (enabled.click || enabled.hover || enabled.drag || enabled.scroll) registerMutationTool(ctx, cache, {
    name: 'webpage_mouse',
    action: 'click',
    networkSummary: enabled.networkSummary === true,
    consoleSummary: enabled.consoleSummary === true,
    description:
      'click/hover/drag/scroll (action required; no observe on scroll). opened_tabs lists new tabs. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: { type: 'string', required: true, enum: ['click', 'hover', 'drag', 'scroll'] },
      ref: { type: 'string', description: '滚动可省略。' },
      button: { type: 'string', enum: ['left', 'right'], description: '点击默认左键。' },
      click_count: { type: 'integer', enum: [1, 2], description: '点击默认1次。' },
      to_ref: { type: 'string', description: '拖放目标。' },
      delta_x: { type: 'number', description: 'drag/scroll px.' },
      delta_y: { type: 'number', description: 'drag/scroll px.' },
      from_x: { type: 'number', description: 'drag start X 0–1.' },
      from_y: { type: 'number', description: 'drag start Y 0–1.' },
      to_x: { type: 'number', description: 'drag end X 0–1.' },
      to_y: { type: 'number', description: 'drag end Y 0–1.' },
      ...POST_ACTION_PARAMETERS,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => {
      const action = args['action']
      if (action === 'click' && !enabled.click) refuseDisabled('webpage_mouse', 'click')
      if (action === 'hover' && !enabled.hover) refuseDisabled('webpage_mouse', 'hover')
      if (action === 'drag' && !enabled.drag) refuseDisabled('webpage_mouse', 'drag')
      if (action === 'scroll' && !enabled.scroll) refuseDisabled('webpage_mouse', 'scroll')
      if (action === 'scroll') {
        return {
          kind: 'scroll',
          sessionId,
          ...typeof args['ref'] === 'string' ? { ref: args['ref'] } : {},
          ...typeof args['delta_x'] === 'number' ? { deltaX: args['delta_x'] } : {},
          ...typeof args['delta_y'] === 'number' ? { deltaY: args['delta_y'] } : {},
        }
      }
      if (action === 'hover') return { kind: 'hover', sessionId, ref: args['ref'] as string, ...postActionOptions(args) }
      if (action === 'drag') {
        return {
          kind: 'drag',
          sessionId,
          ref: args['ref'] as string,
          ...typeof args['to_ref'] === 'string' ? { toRef: args['to_ref'] } : {},
          ...typeof args['delta_x'] === 'number' ? { deltaX: args['delta_x'] } : {},
          ...typeof args['delta_y'] === 'number' ? { deltaY: args['delta_y'] } : {},
          ...typeof args['from_x'] === 'number' ? { fromX: args['from_x'] } : {},
          ...typeof args['from_y'] === 'number' ? { fromY: args['from_y'] } : {},
          ...typeof args['to_x'] === 'number' ? { toX: args['to_x'] } : {},
          ...typeof args['to_y'] === 'number' ? { toY: args['to_y'] } : {},
          ...postActionOptions(args),
        }
      }
      return {
        kind: 'click',
        sessionId,
        ref: args['ref'] as string,
        ...args['button'] === 'left' || args['button'] === 'right' ? { button: args['button'] } : {},
        ...args['click_count'] === 1 || args['click_count'] === 2 ? { clickCount: args['click_count'] } : {},
        ...postActionOptions(args),
      }
    },
    presentTitle: args => {
      if (args['action'] === 'hover') return `Hover ${String(args['ref'])}`
      if (args['action'] === 'scroll') return args['ref'] === undefined ? 'Scroll at the viewport centre' : `Scroll at ${String(args['ref'])}`
      if (args['action'] === 'drag') {
        return args['to_ref'] !== undefined
          ? `Drag ${String(args['ref'])} to ${String(args['to_ref'])}`
          : `Drag ${String(args['ref'])} by ${String(args['delta_x'] ?? 0)},${String(args['delta_y'] ?? 0)}`
      }
      const verb = args['button'] === 'right' ? 'Right-click' : args['click_count'] === 2 ? 'Double-click' : 'Click'
      return `${verb} ${String(args['ref'])}`
    },
  })

  if (enabled.fill || enabled.press) registerMutationTool(ctx, cache, {
    name: 'webpage_input',
    action: 'fill',
    networkSummary: enabled.networkSummary === true,
    consoleSummary: enabled.consoleSummary === true,
    description:
      'fill/select/press (action required). fill replaces ("" clears, contenteditable); press: named key/ASCII (observe/wait press only). '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: { type: 'string', required: true, enum: ['fill', 'press', 'select'] },
      ref: { type: 'string', required: true, description: 'Target ref.' },
      value: { type: 'string', description: 'fill/select text ("" clears).' },
      key: { type: 'string', description: 'press key or 1 ASCII char.' },
      modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] }, description: 'press modifiers.' },
      ...POST_ACTION_PARAMETERS,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => {
      const action = args['action']
      if ((action === 'fill' || action === 'select') && !enabled.fill) refuseDisabled('webpage_input', String(action))
      if (action === 'press' && !enabled.press) refuseDisabled('webpage_input', 'press')
      if (action === 'press') {
        const modifiers = Array.isArray(args['modifiers']) && args['modifiers'].length > 0
          ? args['modifiers'] as BrowserKeyModifier[]
          : undefined
        return {
          kind: 'press',
          sessionId,
          ref: args['ref'] as string,
          key: args['key'] as string,
          ...modifiers !== undefined ? { modifiers } : {},
          ...postActionOptions(args),
        }
      }
      if (action === 'select') {
        return { kind: 'fill', sessionId, ref: args['ref'] as string, value: args['value'] as string, ...postActionOptions(args) }
      }
      return { kind: 'fill', sessionId, ref: args['ref'] as string, value: args['value'] as string }
    },
    presentTitle: args => {
      const action = args['action']
      if (action === 'press') {
        const mods = Array.isArray(args['modifiers'])
          ? args['modifiers'].filter((m): m is string => typeof m === 'string')
          : []
        const combo = mods.length > 0 ? `${mods.join('+')}+${String(args['key'])}` : String(args['key'])
        return `Press ${combo} on ${String(args['ref'])}`
      }
      if (action === 'select') return `Select ${String(args['ref'])}`
      return `Fill ${String(args['ref'])}`
    },
  })

  if (enabled.wait) registerMutationTool(ctx, cache, {
    name: 'webpage_wait',
    action: 'wait',
    description:
      '等恰好一种条件：time_ms、text（本轮独有完成文本，一次等待可同时确认提交）、ref、url或until="stable"。默认timeout_ms=10000上限30000，超时satisfied=false。附观察，勿重复snapshot。'
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      time_ms: { type: 'integer', description: '延时1–30000ms。' },
      text: { type: 'string', description: '本轮独有完成文本。' },
      ref: { type: 'string', description: '目标ref。' },
      ref_state: { type: 'string', enum: ['removed', 'hidden', 'visible', 'enabled'] },
      url: { type: 'string' },
      until: { type: 'string', enum: ['stable'] },
      timeout_ms: { type: 'integer', description: '超时1–30000ms(默认10000)。' },
      region_ref: POST_ACTION_PARAMETERS.region_ref,
      region_tail: REGION_TAIL_PARAMETER,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => ({
      kind: 'wait',
      sessionId,
      ...observationRegion(args),
      ...typeof args['time_ms'] === 'number' ? { timeMs: args['time_ms'] } : {},
      ...typeof args['text'] === 'string' && args['text'] !== '' ? { text: args['text'] } : {},
      ...typeof args['ref'] === 'string' ? { ref: args['ref'] } : {},
      ...args['ref_state'] === 'hidden' || args['ref_state'] === 'visible' || args['ref_state'] === 'enabled' || args['ref_state'] === 'removed'
        ? { refState: args['ref_state'] }
        : {},
      ...typeof args['url'] === 'string' && args['url'] !== '' ? { url: args['url'] } : {},
      ...args['until'] === 'stable' ? { until: 'stable' as const } : {},
      ...typeof args['timeout_ms'] === 'number' ? { timeoutMs: args['timeout_ms'] } : {},
    }),
    presentTitle: (args) => {
      const what = args['until'] === 'stable'
        ? 'stable'
        : args['time_ms'] !== undefined
          ? `${String(args['time_ms'])}ms`
          : args['text'] !== undefined
            ? `text "${String(args['text'])}"`
            : args['url'] !== undefined
              ? `url "${String(args['url'])}"`
              : args['ref_state'] === 'hidden' || args['ref_state'] === 'visible' || args['ref_state'] === 'enabled'
                ? `ref ${String(args['ref'])} ${String(args['ref_state'])}`
                : `ref ${String(args['ref'])}`
      return `Wait for ${what}`
    },
  })
}
