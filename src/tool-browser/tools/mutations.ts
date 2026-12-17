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
import type { BrowserMutationRequest, BrowserMutationResult } from '../../browser/index.ts'
import { noteStall } from '../stall-hint.ts'
import { SNAPSHOT_OUTPUT_SCHEMA, formatSnapshotOutput, rememberBrowserSnapshot, type SnapshotOutput } from './observation.ts'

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

const POST_ACTION_PARAMETERS = {
  observe: { type: 'boolean', description: 'true/false不加引号；附观察默认回操作元素所在区块，配timeout_ms只等安静，wait_text时忽略。' },
  wait_text: { type: 'string', description: '本轮独有完成原文；动作后等待并附观察。' },
  timeout_ms: { type: 'integer', description: '1–30000ms整数，默认10000；须配wait_text或observe=true。' },
  region_ref: { type: 'string', description: '同snapshot.region_ref，不是按钮ref；浮层/导航回退全页。' },
  observe_ref: { type: 'string', description: '旧名；优先region_ref，二者互斥。' },
} as const

/** 仅 wait 与 webpage_snapshot 暴露：文档尾部有界读取，不绑在被操作元素所在区块上。 */
const REGION_TAIL_PARAMETER = {
  type: 'boolean',
  description: 'true读文档末尾当前回复，有界200行。',
} as const

/** 非 ref 区域参数只映射一次；互斥与类型在统一参数边界验证。 */
function observationRegion(args: Record<string, unknown>): { observeRef?: string; observeRegion?: { tail: true; tailLines?: number } } {
  const ref = args['region_ref'] ?? args['observe_ref']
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
    action: 'click' | 'fill' | 'press' | 'scroll' | 'wait'
    description: string
    parameters: ParameterSchemaSpec
    timeoutMs: number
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
        const mutation = value as MutationOutput & { snapshot?: SnapshotOutput }
        const hasSnapshot = mutation.snapshot !== undefined
        const full = hasSnapshot && (mutation.snapshot?.scope === undefined || mutation.snapshot.scope === 'full')
        const text = formatMutationOutput(mutation, hasSnapshot, full)
        // 完成证据恒在最前：大纲正文可能几千行，塞到末尾等于没报（会话 07e69431 的教训）。
        const completion = mutation.completion === undefined ? '' : `${formatCompletionOutput(mutation.completion)}\n\n`
        return [{ type: 'text', text: mutation.snapshot === undefined
          ? `${completion}${text}`
          : `${completion}${text}\n\n${spec.action === 'wait' ? 'Observation after wait' : 'Observation after action'}:\n${formatSnapshotOutput(mutation.snapshot, full)}` }]
      },
    },
    timeoutMs: spec.timeoutMs,
    async execute(rawArgs, exec) {
      const args = rawArgs as Record<string, unknown>
      const sessionId = args['session_id'] as string
      const result = await ctx.browser.mutate(spec.build(args, sessionId), callerOf(exec), exec.signal)
      // 导航过的会话，其 ref 与 find 缓存里的旧大纲一起作废（理由同 registerExecute）。
      if (result.navigated) cache.delete(result.sessionId)
      const snapshot = result.snapshot === undefined ? undefined : rememberBrowserSnapshot(cache, result.snapshot)
      if (spec.action === 'wait' && snapshot === undefined) {
        throw new Error('webpage_wait completed without its required full snapshot')
      }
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
        ...result.openedTabs !== undefined ? { opened_tabs: result.openedTabs.map(toTabOutput) } : {},
        ...result.target !== undefined ? { target: result.target } : {},
        ...result.unconfirmed === true ? { unconfirmed: true } : {},
        ...result.scrollTop !== undefined ? { scroll_top: result.scrollTop } : {},
        ...result.scrollHeight !== undefined ? { scroll_height: result.scrollHeight } : {},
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
  enabled: { click: boolean; fill: boolean; press: boolean; scroll: boolean; wait: boolean },
): void {
  // 四个 ref 工具共用的失效提示。**刻意只留「判据 + 失败码 + 下一步」**：逐工具再重复
  // "from the latest webpage_snapshot" 是纯浪费（每个工具的 ref 参数描述里已经写了），
  // 而这段 ×4 是每一步都付的前缀成本（方案 §2.T-C2）。
  const STALE_NOTICE =
    'BROWSER_STALE_REF: attached fresh snapshot first, else full; never retry old refs.'

  if (enabled.click) registerMutationTool(ctx, cache, {
    name: 'webpage_click',
    action: 'click',
    description:
      'Click a ref with real mouse events, scrolling it into view. navigated=true invalidates earlier refs. '
      // 点击 target=_blank / window.open 链接会在**同一个窗口**里开出一个新的受控标签页
      // （宿主的「弹窗转标签」通报异步收编）。2026-09-17 真机：点热搜第 5 条开出 t2，
      // 模型 6 分钟里毫不知情 —— 于是 provider 侧按会话差集把新标签页写进回执的
      // `opened_tabs`，这里只需告诉模型「看到这个字段就换到那个 session_id 去干活」。
      + 'opened_tabs lists new session_id values. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: { type: 'string', required: true, description: 'Element ref, like e12.' },
      ...POST_ACTION_PARAMETERS,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => ({ kind: 'click', sessionId, ref: args['ref'] as string, ...postActionOptions(args) }),
    presentTitle: args => `Click ${String(args['ref'])}`,
  })

  if (enabled.fill) registerMutationTool(ctx, cache, {
    name: 'webpage_fill',
    action: 'fill',
    description:
      'Replace text by ref. Inputs/textarea use the native setter plus input/change; contenteditable uses real browser text input (beforeinput), updating editor state. Other elements replace textContent. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: { type: 'string', required: true, description: 'Element ref of the field.' },
      value: { type: 'string', required: true, description: '必填：替换字段的完整目标字符串；清空也必须显式传value:""。' },
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    build: (args, sessionId) => ({ kind: 'fill', sessionId, ref: args['ref'] as string, value: args['value'] as string }),
    presentTitle: args => `Fill ${String(args['ref'])}`,
  })

  if (enabled.press) registerMutationTool(ctx, cache, {
    name: 'webpage_press',
    action: 'press',
    description:
      'Focus a ref and press a named key or one ASCII character. Use webpage_fill for CJK/composed text. Enter may submit; navigated=true invalidates earlier refs. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: { type: 'string', required: true, description: 'Element ref to focus.' },
      key: { type: 'string', required: true, description: 'Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp/Down, Space, or one ASCII character.' },
      ...POST_ACTION_PARAMETERS,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => ({ kind: 'press', sessionId, ref: args['ref'] as string, key: args['key'] as string, ...postActionOptions(args) }),
    presentTitle: args => `Press ${String(args['key'])} on ${String(args['ref'])}`,
  })

  if (enabled.scroll) registerMutationTool(ctx, cache, {
    name: 'webpage_scroll',
    action: 'scroll',
    description:
      'Real wheel scroll: with ref, target its container; WITHOUT ref, target the viewport centre (no snapshot needed). Give delta_x and/or delta_y in pixels; positive = right/down. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: {
        type: 'string',
        description: 'Element to scroll at. Omit to scroll at the viewport centre (no snapshot required).',
      },
      delta_x: { type: 'number', description: 'Horizontal scroll amount in pixels; positive scrolls right.' },
      delta_y: { type: 'number', description: 'Vertical scroll amount in pixels; positive scrolls down.' },
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    build: (args, sessionId) => ({
      kind: 'scroll',
      sessionId,
      ...typeof args['ref'] === 'string' ? { ref: args['ref'] } : {},
      ...typeof args['delta_x'] === 'number' ? { deltaX: args['delta_x'] } : {},
      ...typeof args['delta_y'] === 'number' ? { deltaY: args['delta_y'] } : {},
    }),
    presentTitle: args => args['ref'] === undefined
      ? 'Scroll at the viewport centre'
      : `Scroll at ${String(args['ref'])}`,
  })

  if (enabled.wait) registerMutationTool(ctx, cache, {
    name: 'webpage_wait',
    action: 'wait',
    description:
      '等待恰好一种条件：time_ms、text、ref、url或until="stable"（安静不证明回复完成）。优先本轮独有完成文本，一次等待可同时确认提交。time_ms不与timeout_ms同用；其余默认10000，超时satisfied=false。url只认地址。'
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      // 「exactly one」只在顶层描述里说一次。四个参数各写一遍是纯重复（方案 §2.T-C2）。
      time_ms: { type: 'integer', description: '固定等待毫秒，1–30000。' },
      text: { type: 'string', description: '等待页面包含本轮独有完成原文。' },
      ref: { type: 'string', description: 'Element to wait for; see ref_state.' },
      ref_state: { type: 'string', enum: ['removed', 'hidden', 'visible', 'enabled'], description: 'removed, hidden, visible, or enabled. enabled is not unoccluded.' },
      url: { type: 'string' },
      until: { type: 'string', enum: ['stable'], description: 'Page quietness; timeout_ms sets the shared wait deadline.' },
      timeout_ms: { type: 'integer', description: 'Shared deadline for text/ref/stable (1-30000 ms; default 10000). Cannot combine with time_ms.' },
      region_ref: POST_ACTION_PARAMETERS.region_ref,
      region_tail: REGION_TAIL_PARAMETER,
      observe_ref: POST_ACTION_PARAMETERS.observe_ref,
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
