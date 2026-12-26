import type { Context } from '@deepseek-ai/cordis'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatCompletionOutput,
  formatMutationOutput,
  type CompletionOutput,
  type MutationOutput,
  type NoticeTracker,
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
  SNAPSHOT_BRIEF_SCHEMA,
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

const OPEN_OBJECT_SCHEMA = { type: 'object', additionalProperties: true } as const
const OPEN_ARRAY_SCHEMA = { type: 'array', items: OPEN_OBJECT_SCHEMA } as const

const MUTATION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    session_id: { type: 'string', required: true },
    action: { type: 'string', required: true },
    epoch: { type: 'integer', required: true },
    url: { type: 'string', required: true },
    title: { type: 'string', required: true },
    navigated: { type: 'boolean', required: true },
    opened_tabs: OPEN_ARRAY_SCHEMA,
    occluded_by: OPEN_OBJECT_SCHEMA,
    completion: OPEN_OBJECT_SCHEMA,
    snapshot: SNAPSHOT_BRIEF_SCHEMA,
    opened_tab_snapshot: SNAPSHOT_BRIEF_SCHEMA,
    network_requests: OPEN_ARRAY_SCHEMA,
    page_errors: OPEN_ARRAY_SCHEMA,
    failed_requests: OPEN_ARRAY_SCHEMA,
    composition: OPEN_OBJECT_SCHEMA,
  },
} as const

const WAIT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ...MUTATION_OUTPUT_SCHEMA.properties,
    satisfied: { type: 'boolean', required: true },
    snapshot: { ...SNAPSHOT_BRIEF_SCHEMA, required: true },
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
  region_ref: { type: 'string', description: '已知区域 ref（不是按钮ref）。' },
} as const

const REGION_TAIL_PARAMETER = {
  type: 'boolean',
  description: '传 true 读文档末尾（200行）；省略即可，勿传 false。',
} as const

function observationRegion(args: Record<string, unknown>): { observeRef?: string; observeRegion?: { tail: true; tailLines?: number } } {
  const ref = args['region_ref']
  const out: { observeRef?: string; observeRegion?: { tail: true; tailLines?: number } } = {}
  if (typeof ref === 'string') out.observeRef = ref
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

function registerMutationTool(
  ctx: Context,
  cache: SnapshotCache,
  spec: {
    name: string
    action: 'click' | 'hover' | 'drag' | 'hold' | 'touch' | 'fill' | 'compose' | 'press' | 'scroll' | 'wait'
    description: string
    parameters: ParameterSchemaSpec
    timeoutMs: number
    networkSummary?: boolean
    consoleSummary?: boolean
    build: (args: Record<string, unknown>, sessionId: string) => BrowserMutationRequest
    presentTitle: (args: Record<string, unknown>) => string
  },
  noticeTracker?: NoticeTracker,
): void {
  ctx.tools.register(defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: spec.action === 'wait' ? WAIT_OUTPUT_SCHEMA : MUTATION_OUTPUT_SCHEMA,
      render: (args, value) => {
        const mutation = value as unknown as MutationOutput & {
          snapshot?: SnapshotOutput
          opened_tab_snapshot?: SnapshotOutput
          network_requests?: NetworkRequestSummary[]
          page_errors?: PageErrorSummary[]
          failed_requests?: FailedRequestSummary[]
        }
        const rawArgs = args as Record<string, unknown>
        const ignoredTimeoutNote = spec.action === 'wait' && rawArgs['time_ms'] !== undefined && rawArgs['timeout_ms'] !== undefined
          ? 'Note: timeout_ms is ignored when time_ms is provided (fixed delay).\n'
          : ''
        const hasSnapshot = mutation.snapshot !== undefined
        const full = hasSnapshot && (mutation.snapshot?.scope === undefined || mutation.snapshot.scope === 'full')
        const text = formatMutationOutput(mutation, hasSnapshot, full)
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
          ? `${ignoredTimeoutNote}${completion}${text}${openedTabBlock}`
          : `${ignoredTimeoutNote}${completion}${text}${network}${errors}\n\n${spec.action === 'wait' ? 'Observation after wait' : 'Observation after action'}:\n${formatSnapshotOutput(mutation.snapshot, full)}${openedTabBlock}` }]
      },
    },
    timeoutMs: spec.timeoutMs,
    async execute(rawArgs, exec) {
      const args = rawArgs as Record<string, unknown>
      const sessionId = args['session_id'] as string
      const request = spec.build(args, sessionId)
      const shouldTrack = (request.kind === 'click' || request.kind === 'hover' || request.kind === 'drag'
        || request.kind === 'hold' || request.kind === 'touch' || request.kind === 'compose' || request.kind === 'press')
        && (request.observe === true || request.waitText !== undefined)
      const trackNetwork = spec.networkSummary === true && shouldTrack
      const trackConsole = spec.consoleSummary === true && shouldTrack
      const networkBaseline = trackNetwork
        ? await captureNetworkBaseline(ctx, sessionId, exec)
        : undefined
      const consoleBaseline = trackConsole
        ? await captureConsoleBaseline(ctx, sessionId, exec)
        : undefined
      const result = await ctx.browser.mutate(request, callerOf(exec), exec.signal)
      if (result.navigated) cache.delete(result.sessionId)
      let snapshot = result.snapshot === undefined ? undefined : rememberBrowserSnapshot(cache, result.snapshot)
      const openedTabSnapshot = result.openedTabSnapshot === undefined
        ? undefined
        : rememberBrowserSnapshot(cache, result.openedTabSnapshot)
      if (spec.action === 'wait' && snapshot === undefined) {
        throw new Error('webpage_wait completed without its required full snapshot')
      }
      const canDiff = snapshot !== undefined && result.observationError === undefined
      const networkDiff = trackNetwork && networkBaseline !== undefined && canDiff
        ? await observeActionNetwork(ctx, result.sessionId, exec, networkBaseline)
        : {}
      const pageErrors = trackConsole && consoleBaseline !== undefined && canDiff
        ? await observeActionPageErrors(ctx, result.sessionId, exec, consoleBaseline)
        : undefined
      const shouldExpandEmptyRegion = (request.kind === 'click' || request.kind === 'press')
        && request.observe === true
        && request.waitText === undefined
        && request.observeRef === undefined
        && request.observeRegion === undefined
        && snapshot !== undefined
        && result.observationError === undefined
        && snapshot.scope !== undefined
        && snapshot.scope.startsWith('ref:')
        && snapshot.refs.length === 0
        && (snapshot.outside_region ?? 0) > 0
      const shouldExpandSearchEnter = request.kind === 'press'
        && request.key === 'Enter'
        && request.observe === true
        && request.waitText === undefined
        && request.observeRef === undefined
        && request.observeRegion === undefined
        && snapshot !== undefined
        && result.observationError === undefined
        && snapshot.scope !== undefined
        && snapshot.scope.startsWith('ref:')
        && snapshot.refs.length <= 8
        && (snapshot.outside_region ?? 0) > 0
        && snapshot.refs.some(entry => entry.ref === request.ref && (entry.role === 'searchbox' || entry.role === 'combobox'))
        && (networkDiff.network_requests?.length ?? 0) > 0
      if (shouldExpandEmptyRegion || shouldExpandSearchEnter) {
        try {
          const fullObservation = await ctx.browser.observe(
            { kind: 'snapshot', sessionId: result.sessionId },
            callerOf(exec),
            exec.signal,
          )
          if (fullObservation.kind === 'snapshot') {
            snapshot = rememberBrowserSnapshot(cache, fullObservation)
          }
        } catch (error: unknown) {
          if (exec.signal?.aborted === true) throw error
        }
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
      const ownerId = callerOf(exec)?.ownerId ?? ''
      const stallHint = stallHintFor(ownerId, typeof args['ref'] === 'string' ? args['ref'] : '', result)
      const budgetHint = sessionLoopHintFor(ownerId, result)
      const combinedHint = [stallHint, budgetHint].filter((x): x is string => x !== undefined).join('\n') || undefined
      const displayAction = spec.name === 'webpage_input' && args['action'] === 'select' ? 'select' : result.action
      return {
        session_id: result.sessionId,
        action: displayAction,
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
        ...result.composition !== undefined
          ? { composition: { candidate_steps: result.composition.candidateSteps, outcome: result.composition.outcome } }
          : {},
        ...result.targetWarning !== undefined ? { target_warning: result.targetWarning } : {},
        ...result.unconfirmed === true ? { unconfirmed: true } : {},
        ...result.pointer !== undefined ? {
          pointer: {
            gesture: result.pointer.gesture,
            dispatched: result.pointer.dispatched,
            ...result.pointer.stopped !== undefined ? { stopped: result.pointer.stopped } : {},
            ...result.pointer.steps !== undefined ? { steps: result.pointer.steps } : {},
            ...result.pointer.buttonState !== undefined ? { button_state: result.pointer.buttonState } : {},
            ...result.pointer.pointerType !== undefined ? { pointer_type: result.pointer.pointerType } : {},
            ...result.pointer.durationMs !== undefined ? { duration_ms: result.pointer.durationMs } : {},
            ...result.pointer.touchState !== undefined ? { touch_state: result.pointer.touchState } : {},
          },
        } : {},
        ...result.scrollTop !== undefined ? { scroll_top: Math.round(result.scrollTop) } : {},
        ...result.scrollHeight !== undefined ? { scroll_height: Math.round(result.scrollHeight) } : {},
        ...completion !== undefined ? { completion } : {},
        ...combinedHint !== undefined ? { stall_hint: combinedHint } : {},
        ...result.frameHint !== undefined ? { frame_hint: result.frameHint } : {},
      } as never
    },
    presentCall: rawArgs => observeCall(
      spec.presentTitle(rawArgs as Record<string, unknown>),
      'edit',
      (rawArgs as Record<string, unknown>)['ref'],
    ),
  }, cache, noticeTracker))
}

const MAX_STALL_KEYS = 512
const stallCounts = new Map<string, number>()
const sessionMutationCounts = new Map<string, number>()

export function clearStallCountsForOwner(ownerId: string): void {
  const prefix = `${ownerId}\t`
  for (const key of stallCounts.keys()) {
    if (key.startsWith(prefix)) stallCounts.delete(key)
  }
  for (const key of sessionMutationCounts.keys()) {
    if (key.startsWith(prefix)) sessionMutationCounts.delete(key)
  }
}

function sessionLoopHintFor(owner: string, result: BrowserMutationResult): string | undefined {
  if (!owner) return undefined
  const key = `${owner}\t${result.sessionId}`
  if (result.navigated) {
    sessionMutationCounts.delete(key)
    return undefined
  }
  if (!sessionMutationCounts.has(key) && sessionMutationCounts.size >= MAX_STALL_KEYS) {
    const oldest = sessionMutationCounts.keys().next().value
    if (oldest !== undefined) sessionMutationCounts.delete(oldest)
  }
  const next = (sessionMutationCounts.get(key) ?? 0) + 1
  sessionMutationCounts.set(key, next)
  if (next === 40 || next === 80) {
    return `budget hint: ${String(next)} consecutive page actions on session_id=${result.sessionId} without navigation. Re-check whether the task goal is already satisfied and finalize instead of continuing exhaustive probing.`
  }
  return undefined
}

function recordStall(key: string, note: { progressed: boolean; evidence: 'sufficient' }): string | undefined {
  if (!note.progressed && !stallCounts.has(key) && stallCounts.size >= MAX_STALL_KEYS) {
    const oldest = stallCounts.keys().next().value
    if (oldest !== undefined) stallCounts.delete(oldest)
  }
  return noteStall(stallCounts, key, note)
}

function stallHintFor(owner: string, ref: string, result: BrowserMutationResult): string | undefined {
  const key = `${owner}\t${result.sessionId}\t${result.action}\t${ref}`
  const changed = result.navigated
    || (result.pageChanged?.navigated ?? 0) > 0
    || (result.pageChanged?.withinDocument ?? 0) > 0
    || (result.pageChanged?.addressDrift ?? 0) > 0
    || (result.pageChanged?.takeoverWindow ?? 0) > 0
    || result.satisfied === true
    || result.completion?.newContent === 'observed'
  if (changed) return recordStall(key, { progressed: true, evidence: 'sufficient' })
  if (result.action === 'scroll') {
    if (result.scrollMoved === undefined) return undefined
    return recordStall(key, { progressed: result.scrollMoved, evidence: 'sufficient' })
  }
  if (result.action === 'wait' && result.satisfied === false && result.completion?.newContent === 'not_observed') {
    return recordStall(key, { progressed: false, evidence: 'sufficient' })
  }
  return undefined
}
export function registerMutations(
  ctx: Context,
  cache: SnapshotCache,
  enabled: { click: boolean; hover: boolean; drag: boolean; hold?: boolean; touch?: boolean; fill: boolean; compose?: boolean; press: boolean; scroll: boolean; wait: boolean; networkSummary?: boolean; consoleSummary?: boolean },
  noticeTracker?: NoticeTracker,
): void {
  const STALE_NOTICE = 'BROWSER_STALE_REF: attached fresh snapshot first, else full.'

  if (enabled.click || enabled.hover || enabled.drag || enabled.hold === true || enabled.scroll) registerMutationTool(ctx, cache, {
    name: 'webpage_mouse',
    action: 'click',
    networkSummary: enabled.networkSummary === true,
    consoleSummary: enabled.consoleSummary === true,
    description:
      'Click/hover/drag/hold/scroll trusted mouse input (action required; no observe on scroll); hold duration_ms default 500, released on failure; opened_tabs lists new tabs. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: { type: 'string', required: true, enum: ['click', 'hover', 'drag', 'hold', 'scroll'] },
      ref: { type: 'string', description: '滚动可省略。' },
      button: { type: 'string', enum: ['left', 'right'], description: '点击默认左键。' },
      click_count: { type: 'integer', enum: [1, 2], description: '点击默认1次。' },
      duration_ms: { type: 'integer', description: 'hold 毫秒（默认500）。' },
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
      if (action === 'hold' && !enabled.hold) refuseDisabled('webpage_mouse', 'hold')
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
      if (action === 'hold') {
        return {
          kind: 'hold',
          sessionId,
          ref: args['ref'] as string,
          ...typeof args['duration_ms'] === 'number' ? { durationMs: args['duration_ms'] } : {},
          ...postActionOptions(args),
        }
      }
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
      if (args['action'] === 'hold') return `Hold ${String(args['ref'])} for ${String(args['duration_ms'] ?? 500)} ms`
      if (args['action'] === 'scroll') return args['ref'] === undefined ? 'Scroll at the viewport centre' : `Scroll at ${String(args['ref'])}`
      if (args['action'] === 'drag') {
        return args['to_ref'] !== undefined
          ? `Drag ${String(args['ref'])} to ${String(args['to_ref'])}`
          : `Drag ${String(args['ref'])} by ${String(args['delta_x'] ?? 0)},${String(args['delta_y'] ?? 0)}`
      }
      const verb = args['button'] === 'right' ? 'Right-click' : args['click_count'] === 2 ? 'Double-click' : 'Click'
      return `${verb} ${String(args['ref'])}`
    },
  }, noticeTracker)

  if (enabled.touch === true) registerMutationTool(ctx, cache, {
    name: 'webpage_touch',
    action: 'touch',
    networkSummary: enabled.networkSummary === true,
    consoleSummary: enabled.consoleSummary === true,
    description:
      'Trusted CDP touch (tap, long_press default 650ms, swipe to_ref or delta_x/y default 200ms; pointerType=touch); synthetic events untrusted; opened_tabs lists new tabs. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: { type: 'string', required: true, enum: ['tap', 'long_press', 'swipe'] },
      ref: { type: 'string', required: true, description: 'Touch target ref.' },
      duration_ms: { type: 'integer', description: 'long_press 默认650；swipe 默认200。' },
      to_ref: { type: 'string' },
      delta_x: { type: 'number' },
      delta_y: { type: 'number' },
      from_x: { type: 'number' },
      from_y: { type: 'number' },
      to_x: { type: 'number' },
      to_y: { type: 'number' },
      ...POST_ACTION_PARAMETERS,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => {
      const action = args['action']
      if (action !== 'tap' && action !== 'long_press' && action !== 'swipe') {
        throw new BrowserError(
          'webpage_touch action must be tap, long_press or swipe; no touch event was dispatched.',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      return {
        kind: 'touch',
        sessionId,
        action,
        ref: args['ref'] as string,
        ...typeof args['to_ref'] === 'string' ? { toRef: args['to_ref'] } : {},
        ...typeof args['delta_x'] === 'number' ? { deltaX: args['delta_x'] } : {},
        ...typeof args['delta_y'] === 'number' ? { deltaY: args['delta_y'] } : {},
        ...typeof args['from_x'] === 'number' ? { fromX: args['from_x'] } : {},
        ...typeof args['from_y'] === 'number' ? { fromY: args['from_y'] } : {},
        ...typeof args['to_x'] === 'number' ? { toX: args['to_x'] } : {},
        ...typeof args['to_y'] === 'number' ? { toY: args['to_y'] } : {},
        ...typeof args['duration_ms'] === 'number' ? { durationMs: args['duration_ms'] } : {},
        ...postActionOptions(args),
      }
    },
    presentTitle: args => {
      if (args['action'] === 'long_press') return `Long-press (touch) ${String(args['ref'])} for ${String(args['duration_ms'] ?? 650)} ms`
      if (args['action'] === 'swipe') {
        return args['to_ref'] !== undefined
          ? `Swipe (touch) ${String(args['ref'])} to ${String(args['to_ref'])}`
          : `Swipe (touch) ${String(args['ref'])} by ${String(args['delta_x'] ?? 0)},${String(args['delta_y'] ?? 0)}`
      }
      return `Tap (touch) ${String(args['ref'])}`
    },
  }, noticeTracker)

  if (enabled.fill || enabled.compose === true || enabled.press) registerMutationTool(ctx, cache, {
    name: 'webpage_input',
    action: 'fill',
    networkSummary: enabled.networkSummary === true,
    consoleSummary: enabled.consoleSummary === true,
    description:
      'Type/fill/select/press page forms (action required): fill/select/compose/press. fill replaces ("" clears, contenteditable); compose uses IME (isTrusted=false; steps[]<=32, cancel:true keeps text); press named key/ASCII. '
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: { type: 'string', required: true, enum: ['fill', 'compose', 'press', 'select'] },
      ref: { type: 'string', required: true, description: 'Target ref.' },
      value: { type: 'string', description: 'fill/select/compose text (compose commit non-empty; cancel with steps may omit).' },
      steps: { type: 'array', items: { type: 'string' }, description: 'compose 逐段组合候选（1–32 段非空字符串）。' },
      cancel: { type: 'boolean', description: 'compose 取消组合并保留原文本。' },
      key: { type: 'string', description: 'press key or 1 ASCII char.' },
      modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] }, description: 'press modifiers.' },
      ...POST_ACTION_PARAMETERS,
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    build: (args, sessionId) => {
      const action = args['action']
      if ((action === 'fill' || action === 'select') && !enabled.fill) refuseDisabled('webpage_input', String(action))
      if (action === 'compose' && !enabled.compose) refuseDisabled('webpage_input', 'compose')
      if (action === 'press' && !enabled.press) refuseDisabled('webpage_input', 'press')
      if (action === 'compose') {
        const steps = Array.isArray(args['steps']) ? args['steps'] as string[] : undefined
        const cancel = args['cancel'] === true
        if (typeof args['value'] !== 'string' && !(cancel && steps !== undefined && steps.length > 0)) {
          throw new BrowserError(
            'webpage_input action=compose requires a string value; nothing was focused or typed.',
            'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
          )
        }
        const fallback = cancel && steps !== undefined && steps.length > 0
          ? steps[steps.length - 1] ?? ''
          : typeof args['value'] === 'string' ? args['value'] : ''
        const value = typeof args['value'] === 'string' && args['value'].length > 0 ? args['value'] : fallback
        return {
          kind: 'compose',
          sessionId,
          ref: args['ref'] as string,
          value,
          ...steps !== undefined ? { steps } : {},
          ...cancel ? { cancel: true } : {},
          ...postActionOptions(args),
        }
      }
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
      return { kind: 'fill', sessionId, ref: args['ref'] as string, value: args['value'] as string, ...postActionOptions(args) }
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
      if (action === 'compose') return `Compose (IME) ${String(args['ref'])}`
      return `Fill ${String(args['ref'])}`
    },
  }, noticeTracker)

  if (enabled.wait) registerMutationTool(ctx, cache, {
    name: 'webpage_wait',
    action: 'wait',
    description:
      'Wait for 恰好一种条件 (time_ms/text/ref/url/until="stable"): text=本轮独有完成文本,一次等待可同时确认提交; timeout_ms默认10s上限30s, 超时satisfied=false. 始终附观察，不接受 observe（固定延时用 time_ms）。'
      + STALE_NOTICE,
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      time_ms: { type: 'integer' },
      text: { type: 'string' },
      frame_id: { type: 'string', description: '配text:iframe内等' },
      ref: { type: 'string' },
      ref_state: { type: 'string', enum: ['removed', 'hidden', 'visible', 'enabled'] },
      url: { type: 'string' },
      until: { type: 'string', enum: ['stable'] },
      timeout_ms: { type: 'integer' },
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
      ...typeof args['frame_id'] === 'string' && args['frame_id'].trim() !== '' ? { frameId: args['frame_id'].trim() } : {},
      ...typeof args['ref'] === 'string' ? { ref: args['ref'] } : {},
      ...args['ref_state'] === 'hidden' || args['ref_state'] === 'visible' || args['ref_state'] === 'enabled' || args['ref_state'] === 'removed'
        ? { refState: args['ref_state'] }
        : {},
      ...typeof args['url'] === 'string' && args['url'] !== '' ? { url: args['url'] } : {},
      ...args['until'] === 'stable' ? { until: 'stable' as const } : {},
      ...typeof args['timeout_ms'] === 'number' && typeof args['time_ms'] !== 'number' ? { timeoutMs: args['timeout_ms'] } : {},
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
  }, noticeTracker)
}
