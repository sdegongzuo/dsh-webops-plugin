import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { BrowserError } from '../../browser/index.ts'
import { callerOf, defineTool } from '../tool-runtime.ts'
import { registerSnapshot, registerScreenshot, NAVIGATE_PREVIEW_OUTLINE_LINES, NAVIGATE_PREVIEW_OUTLINE_CHARS } from './observation.ts'
import { formatSnapshotOutput, previewSnapshotOutput, rememberBrowserSnapshot, resolveOutlinePreviewMaxChars, type SnapshotOutput } from '../snapshot-output.ts'
import { registerFind, registerElement } from './discovery.ts'
import { registerMutations } from './mutations.ts'
import { registerFiles } from './files.ts'
import { registerDialog } from './dialog.ts'
import { modalReader, targetInsideModal } from './modal-nodes.ts'
import { registerDebug } from './diagnostics.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import type { NoticeTracker } from '../common-output.ts'
import type { ExecuteOutput } from './diagnostics.ts'
import type { ExecuteResultStore } from './execute-result-store.ts'
import { BROWSER_OBSERVE_TIMEOUT_MS, BROWSER_WAIT_TIMEOUT_MS, BROWSER_NAVIGATION_TIMEOUT_MS } from '../config.ts'
import type { BrowserCausalEvidence } from '../../browser/types.ts'
import { attachCausalEvidence, collectCausalEvidence, formatCausalEvidence, settleAfterAction } from './causal-evidence.ts'
import { SNAPSHOT_WAIT_FIELDS } from '../wait-fields.ts'

type Def = ToolDefinition
type AnyArgs = Record<string, unknown>

function capture(ctx: Context, register: (captureCtx: Context) => void): Map<string, Def> {
  const defs = new Map<string, Def>()
  const tools = new Proxy(ctx.tools as object, {
    get(target, prop) {
      if (prop === 'register') {
        return (definition: Def) => { defs.set(definition.name, definition); return () => undefined }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const captureCtx = new Proxy(ctx as object, {
    get(target, prop) {
      if (prop === 'tools') return tools
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  register(captureCtx as unknown as Context)
  return defs
}

function need(defs: Map<string, Def>, name: string): Def {
  const def = defs.get(name)
  if (def === undefined) throw new Error('missing captured tool definition: ' + name)
  return def
}

function pick(args: AnyArgs, keys: readonly string[]): AnyArgs {
  const out: AnyArgs = {}
  for (const key of keys) {
    if (args[key] !== undefined) out[key] = args[key]
  }
  return out
}

function routeTo(def: Def, args: AnyArgs): AnyArgs {
  const properties = (def.parameters as { properties?: Record<string, unknown> }).properties
  return properties === undefined ? args : pick(args, Object.keys(properties))
}

async function run(def: Def, args: AnyArgs, exec: Parameters<Def['execute']>[1], publicName?: string): Promise<unknown> {
  try {
    return await def.execute(args as never, exec)
  } catch (error) {
    // 旧定义内部报错仍可能带旧工具名；模型可见层统一换成当前 7 工具名。
    if (publicName !== undefined && def.name !== publicName && error instanceof Error && error.message.includes(def.name)) {
      error.message = error.message.split(def.name).join(publicName)
    }
    throw error
  }
}

type RenderResult = ReturnType<NonNullable<Def['output']['render']>>

function render(def: Def, args: AnyArgs, value: unknown): RenderResult {
  const fn = def.output.render
  if (fn === undefined) return []
  const blocks = fn(args as never, value as never) as unknown as { type: string; text?: string }[]
  // 旧定义已由 defineTool 包装并追加一次 duration_ms；统一工具外层还会追加，这里去掉尾块避免重复。
  const last = blocks[blocks.length - 1]
  if (last !== undefined && last.type === 'text' && /^duration_ms=\d+ \(this tool call\)$/u.test(String(last.text ?? ''))) {
    return blocks.slice(0, -1) as unknown as RenderResult
  }
  return blocks as unknown as RenderResult
}

const GENERIC_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    session_id: { type: 'string' },
    observation_id: { type: 'integer' },
    truncated: { type: 'boolean' },
    opened_tabs: { type: 'array' },
    occluded_by: { type: 'object', additionalProperties: true },
    folded: { type: 'boolean' },
    result_id: { type: 'string' },
    result_state: { type: 'string' },
    completion: { type: 'object', additionalProperties: true },
    page_changed: { type: 'object', additionalProperties: true },
    rebound_refs: { type: 'array' },
    causal_evidence: { type: 'array' },
  },
} as const

export function registerUnifiedSnapshot(ctx: Context, cache: SnapshotCache, noticeTracker?: NoticeTracker): void {
  const defs = capture(ctx, c => {
    registerSnapshot(c, cache, noticeTracker)
    registerFind(c, cache, noticeTracker)
    registerElement(c, cache, noticeTracker)
    registerMutations(c, cache, {
      click: true, hover: true, drag: true, hold: true, touch: true,
      fill: true, compose: true, press: true, scroll: true, wait: true,
    }, noticeTracker)
  })
  const snapshot = need(defs, 'webpage_snapshot')
  const find = need(defs, 'webpage_find')
  const element = need(defs, 'webpage_element')
  const wait = need(defs, 'webpage_wait')

  const waitKeys = SNAPSHOT_WAIT_FIELDS
  const snapshotKeys = ['session_id', 'view', 'section', 'read'] as const
  const queryRegex = (query: string): { pattern: string; regex: boolean } | undefined => {
    const match = /^\/([\s\S]+)\/([a-z]*)$/u.exec(query)
    if (match === null) return undefined
    const flags = match[2] ?? ''
    if (flags !== '' && flags !== 'i') return undefined
    return { pattern: match[1]!, regex: true }
  }

  const toSnapshotArgs = (args: AnyArgs): AnyArgs => {
    const out = pick(args, snapshotKeys)
    if (args['region'] !== undefined) {
      const region = args['region']
      if (region === 'viewport') out['region_viewport'] = true
      else if (region === 'tail') out['region_tail'] = true
      else if (typeof region === 'string') out['region_ref'] = region
      else if (region !== null && typeof region === 'object') out['region_box'] = region
    }
    if (args['read'] !== undefined && typeof args['read'] === 'object') {
      const read = args['read'] as AnyArgs
      out['read'] = pick(read, ['observation_id', 'offset', 'limit', 'start_line', 'end_line'])
    }
    return out
  }

  const route = (args: AnyArgs): { def: Def; routed: AnyArgs } => {
    if (args['wait'] !== undefined) {
      const waitArgs = typeof args['wait'] === 'object' && args['wait'] !== null ? args['wait'] as AnyArgs : {}
      return { def: wait, routed: { session_id: args['session_id'], ...pick(waitArgs, waitKeys) } }
    }
    if (args['inspect_ref'] !== undefined) {
      return { def: element, routed: {
        session_id: args['session_id'], ref: args['inspect_ref'],
      } }
    }
    if (args['query'] !== undefined) {
      const rawQuery = typeof args['query'] === 'string' ? args['query'] : ''
      const parsed = queryRegex(rawQuery)
      const readArgs = args['read'] !== undefined && typeof args['read'] === 'object' ? args['read'] as AnyArgs : undefined
      const read = readArgs === undefined ? undefined : pick(readArgs, ['observation_id', 'line', 'offset'])
      return { def: find, routed: {
        session_id: args['session_id'],
        query: parsed?.pattern ?? rawQuery,
        ...(parsed?.regex === true ? { regex: true } : {}),
        ...(readArgs?.['limit'] !== undefined ? { limit: readArgs['limit'] } : {}),
        ...(args['scope'] !== undefined ? { scope: args['scope'] } : {}),
        ...(read !== undefined && read['line'] !== undefined ? { full_text: true, read } : {}),
      } }
    }
    return { def: snapshot, routed: toSnapshotArgs(args) }
  }

  ctx.tools.register(defineTool({
    name: 'webpage_snapshot',
    description:
      '统一只读观察与检索：默认首屏护栏（≤160行/8000字符，完整大纲已缓存）/区域快照；view="content" 读正文；read 分片或 start_line/end_line 跳读缓存；query 搜缓存（支持 /regex/i，无缓存自动懒拍再搜）；inspect_ref 查实时几何/可见性；wait 等待文本/ref/url/stable。truncated=true 或预览未完时用 read/region/query 继续；full=true 仅取全量大纲（不与 view="content" 等同用）。A regional snapshot does NOT invalidate other refs. BROWSER_SNAPSHOT_REQUIRED recovery may include a fresh full snapshot.',
    parameters: {
      session_id: { type: 'string', required: true },
      view: { type: 'string', enum: ['outline', 'content'], description: 'content 读正文（不加 full，截断后用 read 续读）；outline 读大纲。' },
      full: { type: 'boolean', description: 'true 返回全量大纲（不与 view="content"、read、query、region、section 同用）；默认应用首屏预览护栏（完整大纲可用 read/query 续读）。' },
      section: { type: 'string' },
      region: {
        description: '区域：已知区域 ref 字符串、viewport、tail，或 {x,y,width,height} 矩形对象。',
        oneOf: [
          { type: 'string' },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              x: { type: 'number', required: true }, y: { type: 'number', required: true },
              width: { type: 'number', required: true }, height: { type: 'number', required: true },
            },
          },
        ],
      },
      query: { type: 'string', description: '搜当前内存缓存片段（支持 /regex/i，只搜缓存里已有的文本而非未缓存的整页源文）；默认无缓存时静默懒拍再搜。缓存仅保留该标签最新一份快照/导航文本，会被覆盖。' },
      scope: { type: 'string', enum: ['current', 'full'], description: '仅与 query 同用：current(默认，搜最新缓存片段) 或 full(搜保留的整页缓存；区域/小节快照才有 fullSnapshot 时可用)。' },
      read: {
        type: 'object',
        additionalProperties: false,
        description: '缓存续读：observation_id?, offset?, limit?, start_line?, end_line?, line?。',
        properties: {
          observation_id: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
          line: { type: 'integer' },
        },
      },
      inspect_ref: { type: 'string', description: '查实时元素几何/可见性。' },
      wait: {
        type: 'object',
        additionalProperties: false,
        description: '前置等待：text/ref_state/url/until="stable"/time_ms/timeout_ms。',
        properties: {
          text: { type: 'string' }, frame_id: { type: 'string' },
          ref: { type: 'string', description: '仅接受快照 [ref=eN]（不接受 CSS 选择器）。' }, ref_state: { type: 'string', enum: ['removed', 'hidden', 'visible', 'enabled'] },
          url: { type: 'string' }, until: { type: 'string', enum: ['stable'] },
          time_ms: { type: 'integer' }, timeout_ms: { type: 'integer' },
          region_ref: { type: 'string' }, region_tail: { type: 'boolean' },
        },
      },
    },
    output: {
      schema: GENERIC_OUTPUT_SCHEMA,
      render: (args, value) => {
        const raw = args as AnyArgs
        const v = value !== null && typeof value === 'object' ? value as AnyArgs : {}
        // 旧工具名/直接调用可能只带结果形状；下列分支顺序必须与 route() 的参数路由保持一致。
        if (raw['wait'] !== undefined) return render(wait, route(raw).routed, value)
        if (raw['inspect_ref'] !== undefined) return render(element, route(raw).routed, value)
        if (raw['query'] !== undefined || Array.isArray(v['matches'])) return render(find, route({ ...raw, query: raw['query'] ?? '' }).routed, value)
        if (typeof v['ref'] === 'string' && typeof v['x'] === 'number' && v['outline'] === undefined && v['session_id'] !== undefined) return render(element, route({ ...raw, inspect_ref: raw['inspect_ref'] ?? v['ref'] }).routed, value)
        if (v['satisfied'] !== undefined && v['outline'] === undefined && v['matches'] === undefined) return render(wait, route({ ...raw, wait: raw['wait'] ?? {} }).routed, value)
        return render(snapshot, route(raw).routed, value)
      },
    },
    timeoutMs: Math.max(BROWSER_OBSERVE_TIMEOUT_MS, BROWSER_WAIT_TIMEOUT_MS),
    async execute(args, exec) {
      const raw = args as AnyArgs
      const parsedQuery = typeof raw['query'] === 'string' ? queryRegex(raw['query']) : undefined
      if (parsedQuery !== undefined) {
        try { new RegExp(parsedQuery.pattern, 'i') } catch (error) {
          throw new BrowserError(`webpage_snapshot 参数无效：query 不是合法的正则表达式：${(error as Error).message}。未派发任何页面操作。`, 'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
        }
      }
      if (raw['query'] !== undefined && raw['read'] === undefined && cache.get(raw['session_id'] as string) === undefined) {
        // 无缓存时静默懒拍再搜，避免 BROWSER_SNAPSHOT_REQUIRED。
        await run(snapshot, toSnapshotArgs({ session_id: raw['session_id'], ...(raw['view'] !== undefined ? { view: raw['view'] } : {}), ...(raw['section'] !== undefined ? { section: raw['section'] } : {}) }), exec)
      }
      const chosen = route(raw)
      const value = await run(chosen.def, chosen.routed, exec, 'webpage_snapshot')
      if (chosen.def === snapshot && raw['full'] !== true && raw['read'] === undefined && raw['region'] === undefined && raw['section'] === undefined) {
        const v = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
        if (v !== undefined && typeof v['outline'] === 'string' && v['read'] === undefined && Array.isArray(v['refs'])) {
          const maxChars = resolveOutlinePreviewMaxChars(exec, NAVIGATE_PREVIEW_OUTLINE_CHARS)
          return previewSnapshotOutput(v as unknown as Parameters<typeof previewSnapshotOutput>[0], { maxLines: NAVIGATE_PREVIEW_OUTLINE_LINES, maxChars }) as never
        }
      }
      return value as never
    },
    presentCall: args => {
      const chosen = route(args as AnyArgs)
      return chosen.def.presentCall?.(chosen.routed as never) ?? { card: 'generic', title: 'Snapshot', kind: 'read', rawInput: args }
    },
  }, cache, noticeTracker))
}

export function registerUnifiedInteract(
  ctx: Context,
  cache: SnapshotCache,
  enabled: { click: boolean; hover: boolean; drag: boolean; hold?: boolean; touch?: boolean; fill: boolean; compose?: boolean; press: boolean; scroll: boolean; wait: boolean; networkSummary?: boolean; consoleSummary?: boolean },
  noticeTracker?: NoticeTracker,
): void {
  const defs = capture(ctx, c => {
    registerMutations(c, cache, { ...enabled, hold: enabled.hold === true, touch: enabled.touch === true, compose: enabled.compose === true }, noticeTracker)
  })
  const mouse = defs.get('webpage_mouse')
  const touch = defs.get('webpage_touch')
  const input = defs.get('webpage_input')

  const route = (args: AnyArgs): { def: Def; routed: AnyArgs } | undefined => {
    const action = args['action']
    if (action === 'click' || action === 'hover' || action === 'drag' || action === 'hold' || action === 'scroll') {
      return mouse === undefined ? undefined : { def: mouse, routed: routeTo(mouse, args) }
    }
    if (action === 'tap' || action === 'long_press' || action === 'swipe') {
      return touch === undefined ? undefined : { def: touch, routed: routeTo(touch, args) }
    }
    if (action === 'fill' || action === 'compose' || action === 'press' || action === 'select') {
      return input === undefined ? undefined : { def: input, routed: routeTo(input, args) }
    }
    return undefined
  }

  ctx.tools.register(defineTool({
    name: 'webpage_interact',
    description:
      '统一页面交互：click/hover/drag/hold/scroll（鼠标）、fill/select/press/compose（输入/键盘）、tap/long_press/swipe（触摸）；steps 可传 1–5 个确定性动作对象（如 fill→fill→click，与顶层 action 互斥）一次顺序执行，遇弹窗、意外导航、新标签、失败或接管立即中止并返回已完成步数。动作后内置被动收敛等待；observe/wait_text/timeout_ms/region_ref 可按需附加观察。等待条件请用 webpage_snapshot.wait。BROWSER_STALE_REF may include an attached fresh snapshot; never replay obsolete refs. Hold duration_ms default 500; scroll does not accept observe.',
    parameters: {
      session_id: { type: 'string', required: true },
      action: {
        type: 'string',
        description: 'click/hover/drag/hold/scroll/fill/select/press/compose/tap/long_press/swipe',
        enum: ['click', 'hover', 'drag', 'hold', 'scroll', 'fill', 'select', 'press', 'compose', 'tap', 'long_press', 'swipe'],
      },
      ref: { type: 'string' },
      button: { type: 'string', enum: ['left', 'right'] },
      click_count: { type: 'integer', enum: [1, 2] },
      duration_ms: { type: 'integer' },
      to_ref: { type: 'string' },
      delta_x: { type: 'number' },
      delta_y: { type: 'number' },
      from_x: { type: 'number' },
      from_y: { type: 'number' },
      to_x: { type: 'number' },
      to_y: { type: 'number' },
      value: { type: 'string' },
      steps: {
        type: 'array',
        description: 'compose 时为字符串片段；批处理时为 1–5 个 {action,ref?,value?,...} 对象（press 必传 ref；与顶层 action 互斥）。',
        items: {
          oneOf: [
            { type: 'string' },
            { type: 'object', additionalProperties: true, properties: { action: { type: 'string' } } },
          ],
        },
      },
      cancel: { type: 'boolean' },
      key: { type: 'string' },
      modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
      observe: { type: 'boolean' },
      wait_text: { type: 'string' },
      timeout_ms: { type: 'integer' },
      region_ref: { type: 'string', description: '已知区域 ref（不是按钮ref）。' },
    },
    output: {
      schema: GENERIC_OUTPUT_SCHEMA,
      render: (args, value) => {
        const raw = args as AnyArgs
        const v = value !== null && typeof value === 'object' ? value as AnyArgs : {}
        if (v['batch'] === true) {
          const completed = typeof v['completed_steps'] === 'number' ? v['completed_steps'] : 0
          const total = typeof v['total_steps'] === 'number' ? v['total_steps'] : 0
          const aborted = v['aborted'] === true
          const lines = [
            aborted
              ? 'interact batch ABORTED on session_id=' + String(v['session_id'] ?? '') + ' (completed ' + String(completed) + '/' + String(total) + ' steps; do NOT replay completed steps)'
              : 'interact batch OK on session_id=' + String(v['session_id'] ?? '') + ' (' + String(completed) + '/' + String(total) + ' steps completed)',
            'reason: ' + String(v['reason'] ?? (aborted ? 'aborted' : 'all steps completed')) + ', url=' + String(v['url'] ?? '') + ', epoch=' + String(v['epoch'] ?? 0),
            ...(Array.isArray(v['results']) ? (v['results'] as AnyArgs[]).map(r => String(r['step']) + '. ' + String(r['action']) + (r['ok'] === true ? ' ok' : ' failed')) : []),
            ...(aborted ? [v['error_code'] === 'BATCH_MODAL_OPENED'
              ? 'Next: inspect the page with webpage_snapshot and verify the active modal before issuing only unfinished steps.'
              : 'Next: inspect current page/modal or handle dialog via webpage_debug(action="dialog"), then issue only the remaining steps.'] : []),
          ]
          const obsErr = v['observation_error'] as { code?: unknown; message?: unknown } | undefined
          if (obsErr !== undefined && typeof obsErr.message === 'string') {
            lines.push('observation_error: [' + String(obsErr.code ?? 'BROWSER_PROTOCOL_ERROR') + '] ' + obsErr.message)
          }
          const snap = v['snapshot'] as SnapshotOutput | undefined
          if (snap !== undefined && typeof snap.outline === 'string') {
            const full = snap.scope === undefined || snap.scope === 'full'
            lines.push('', 'Observation after batch:', formatSnapshotOutput(snap, full))
          }
          return [{ type: 'text', text: lines.join('\n') }] as unknown as RenderResult
        }
        let chosen = route(raw)
        if (chosen === undefined && typeof v['action'] === 'string') chosen = route({ ...raw, action: v['action'] })
        if (chosen === undefined && mouse !== undefined) chosen = { def: mouse, routed: { ...raw, action: typeof raw['action'] === 'string' ? raw['action'] : 'click' } }
        if (chosen === undefined) return []
        const blocks = render(chosen.def, chosen.routed, value)
        const evidence = v['causal_evidence']
        if (!Array.isArray(evidence) || evidence.length === 0) return blocks
        return [...blocks, { type: 'text', text: formatCausalEvidence(evidence as BrowserCausalEvidence[]) }]
      },
    },
    timeoutMs: BROWSER_WAIT_TIMEOUT_MS,
    async execute(args, exec) {
      const raw = args as AnyArgs
      const rawSteps = Array.isArray(raw['steps']) ? raw['steps'] as unknown[] : undefined
      const isStepBatch = rawSteps !== undefined && rawSteps.length > 0 && typeof rawSteps[0] === 'object' && rawSteps[0] !== null
      if (isStepBatch) {
        const invalidBatch = (msg: string): never => {
          throw new BrowserError('webpage_interact steps 参数无效：' + msg + '。未派发任何页面操作。', 'BROWSER_INVALID_PARAMS', { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
        }
        if (rawSteps.length > 5) invalidBatch('steps 最多 5 步（收到 ' + String(rawSteps.length) + ' 步）')
        if (raw['action'] !== undefined) invalidBatch('steps 批处理与顶层 action 互斥，请去掉顶层 action')
        const sid = typeof raw['session_id'] === 'string' && raw['session_id'].length > 0 ? raw['session_id'] : invalidBatch('缺少 session_id')
        const steps = rawSteps as AnyArgs[]
        const targets = steps.map((s) => {
          if (s === null || typeof s !== 'object' || Array.isArray(s) || typeof s['action'] !== 'string' || s['steps'] !== undefined) {
            return invalidBatch('每一步必须是含 action 的对象，且不支持嵌套 steps')
          }
          const t = route({ ...s, session_id: sid })
          if (t === undefined) return invalidBatch('不支持的动作 ' + String(s['action']))
          const routed: AnyArgs = { ...t.routed, session_id: sid }
          if (s['action'] !== 'scroll') routed['observe'] = raw['observe'] === true ? false : (routed['observe'] ?? false)
          return { def: t.def, routed, action: String(s['action']) }
        })
        const done: AnyArgs[] = []
        const total = steps.length
        let lastState = { session_id: sid, url: '', epoch: 0 }
        const makeReceipt = (completed: number, aborted: boolean, reason: string, errorCode?: string) => ({
          ok: !aborted, batch: true, aborted, completed_steps: completed,
          ...(aborted ? { remaining_steps: total - completed } : {}),
          total_steps: total, reason,
          ...(errorCode !== undefined ? { error_code: errorCode } : {}),
          ...lastState, results: done,
        })
        const readModal = modalReader(ctx.browser, sid, callerOf(exec), exec.signal)
        let initialModal: number | undefined
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i]!
          const caller = callerOf(exec)
          try {
            if (exec.signal?.aborted === true) return makeReceipt(i, true, 'caller abort signal', 'ABORTED') as never
            if (typeof (ctx.browser as { assertHeld?: unknown } | undefined)?.assertHeld === 'function') {
              ctx.browser.assertHeld(sid, caller as never)
            }
            if (targets.length > 1) {
              const current = await readModal()
              if (current === undefined) return makeReceipt(i, true, 'modal state could not be verified; inspect before dispatch', 'BATCH_MODAL_OPENED') as never
              initialModal ??= current
              if (current !== initialModal) {
                return makeReceipt(i, true, 'page modal changed after step ' + String(i) + '; inspect before remaining steps', 'BATCH_MODAL_OPENED') as never
              }
              if (current > 0 && !await targetInsideModal(ctx.browser, sid, t.routed['ref'], caller, exec.signal)) {
                return makeReceipt(i, true, 'target is outside the existing modal or could not be verified', 'BATCH_MODAL_OPENED') as never
              }
            }
            const res = await run(t.def, t.routed, exec, 'webpage_interact')
            const r = res !== null && typeof res === 'object' ? res as AnyArgs : {}
            lastState = {
              session_id: typeof r['session_id'] === 'string' ? r['session_id'] : sid,
              url: typeof r['url'] === 'string' ? r['url'] : lastState.url,
              epoch: typeof r['epoch'] === 'number' ? r['epoch'] : lastState.epoch,
            }
            done.push({
              step: i + 1, action: t.action, ok: true,
              ...(r['navigated'] !== undefined ? { navigated: r['navigated'] } : {}),
              ...(r['page_changed'] !== undefined && (r['page_changed'] as AnyArgs)['navigated'] !== undefined ? { navigated: true } : {}),
              ...(r['opened_tabs'] !== undefined ? { opened_tabs: r['opened_tabs'] } : {}),
            })
            if (r['navigated'] === true || (r['page_changed'] as AnyArgs | undefined)?.['navigated']) {
              return makeReceipt(i + 1, true, 'step navigated the page; remaining steps aborted before dispatch', 'BATCH_NAVIGATED') as never
            }
            if (Array.isArray(r['opened_tabs']) && r['opened_tabs'].length > 0) {
              return makeReceipt(i + 1, true, 'step opened a new tab; remaining steps aborted', 'BATCH_OPENED_TAB') as never
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            const code = error instanceof BrowserError ? error.code : 'BATCH_STEP_ERROR'
            return makeReceipt(i, true, 'step ' + String(i + 1) + ' (' + t.action + ') failed: ' + msg.slice(0, 500), code) as never
          }
        }
        if (raw['observe'] !== true) return makeReceipt(total, false, 'all steps completed') as never
        const caller = callerOf(exec)
        const regionRef = typeof raw['region_ref'] === 'string' && raw['region_ref'].length > 0 ? raw['region_ref'] : undefined
        const lastTarget = targets[targets.length - 1]
        const lastRef = typeof lastTarget?.routed['ref'] === 'string' && lastTarget.routed['ref'].length > 0
          ? lastTarget.routed['ref']
          : undefined
        let snapshot: SnapshotOutput | undefined
        let observationError: { code: string; message: string } | undefined
        try {
          const region = regionRef !== undefined
            ? { ref: regionRef }
            : lastRef !== undefined
              ? { enclosing: lastRef }
              : undefined
          const obs = await ctx.browser.observe({
            kind: 'snapshot',
            sessionId: sid,
            ...(region !== undefined ? { region, guardGlobal: true } : {}),
          }, caller, exec.signal)
          if (obs.kind !== 'snapshot') throw new BrowserError(`batch observe received a "${obs.kind}" observation`, 'BROWSER_PROTOCOL_ERROR')
          snapshot = rememberBrowserSnapshot(cache, obs)
          if (regionRef === undefined && snapshot.scope !== undefined && snapshot.scope.startsWith('ref:')
            && snapshot.refs.length === 0 && (snapshot.outside_region ?? 0) > 0) {
            try {
              const fullObs = await ctx.browser.observe({ kind: 'snapshot', sessionId: sid }, caller, exec.signal)
              if (fullObs.kind === 'snapshot') snapshot = rememberBrowserSnapshot(cache, fullObs)
            } catch (error) {
              if (exec.signal?.aborted === true) throw error
            }
          }
          lastState = {
            session_id: snapshot.session_id,
            url: snapshot.url,
            epoch: snapshot.epoch,
          }
        } catch (error) {
          if (exec.signal?.aborted === true) throw error
          observationError = {
            code: error instanceof BrowserError ? error.code : 'BROWSER_PROTOCOL_ERROR',
            message: error instanceof Error ? error.message : String(error),
          }
        }
        return {
          ...makeReceipt(total, false, 'all steps completed'),
          ...(snapshot !== undefined ? { snapshot } : {}),
          ...(observationError !== undefined ? { observation_error: observationError } : {}),
        } as never
      }
      const chosen = route(raw)
      if (chosen === undefined) {
        throw new BrowserError(
          'webpage_interact 参数无效：需要受支持的 action（click/hover/drag/hold/scroll/fill/select/press/compose/tap/long_press/swipe）或 1–5 个对象的 steps 批处理；未派发任何页面操作。',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      const action = typeof raw['action'] === 'string' ? raw['action'] : undefined
      const writeAction = action !== undefined && ['click', 'fill', 'select', 'press', 'compose', 'drag', 'hold', 'tap', 'long_press', 'swipe'].includes(action)
      const startedAt = Date.now()
      const result = await run(chosen.def, chosen.routed, exec, 'webpage_interact')
      if (!writeAction) return result as never
      const browser = ctx.browser as unknown as { causalEvidence?: unknown } | undefined
      if (typeof browser?.causalEvidence === 'function' && raw['observe'] !== true && raw['wait_text'] === undefined) {
        await settleAfterAction(exec.signal)
      }
      const evidence = await collectCausalEvidence(ctx as unknown as { browser?: unknown }, String(raw['session_id'] ?? ''), exec, startedAt, exec.signal)
      return attachCausalEvidence(result, evidence) as never
    },
    presentCall: args => {
      const raw = args as AnyArgs
      if (Array.isArray(raw['steps']) && raw['steps'].length > 0 && typeof raw['steps'][0] === 'object') {
        return { card: 'generic', title: 'Interact steps (' + String(raw['steps'].length) + ')', kind: 'edit', rawInput: raw }
      }
      const chosen = route(raw)
      return chosen?.def.presentCall?.(chosen.routed as never) ?? { card: 'generic', title: 'Interact', kind: 'edit', rawInput: args }
    },
  }, cache, noticeTracker))
}

export function registerUnifiedDebug(
  ctx: Context,
  cache: SnapshotCache,
  enabled: { console: boolean; network: boolean; screenshot?: boolean; dialog?: boolean; element?: boolean },
  results?: ExecuteResultStore<ExecuteOutput>,
  noticeTracker?: NoticeTracker,
): void {
  const defs = capture(ctx, c => {
    registerDebug(c, enabled, results, noticeTracker)
    registerScreenshot(c, cache)
    registerDialog(c, noticeTracker)
    registerElement(c, cache, noticeTracker)
  })
  const debug = need(defs, 'webpage_debug')
  const screenshot = need(defs, 'webpage_screenshot')
  const dialog = need(defs, 'webpage_dialog')
  const element = need(defs, 'webpage_element')

  const route = (args: AnyArgs): { def: Def; routed: AnyArgs } => {
    const action = args['action']
    if (action === 'screenshot') {
      return { def: screenshot, routed: { session_id: args['session_id'], ...pick(args, ['ref', 'full_page', 'marks']) } }
    }
    if (action === 'dialog') {
      const dialogAction = typeof args['dialog_action'] === 'string' ? args['dialog_action'] : 'status'
      return { def: dialog, routed: { session_id: args['session_id'], action: dialogAction, ...pick(args, ['generation', 'prompt_text']) } }
    }
    if (action === 'highlight') {
      return { def: element, routed: { session_id: args['session_id'], ref: args['ref'], highlight: true, ...pick(args, ['scroll']) } }
    }
    return { def: debug, routed: {
      session_id: args['session_id'], action,
      ...pick(args, ['limit', 'level', 'text', 'request_id', 'url', 'all_documents', 'method', 'timeout_ms', 'action_ref', 'redaction_fingerprint']),
    } }
  }

  ctx.tools.register(defineTool({
    name: 'webpage_debug',
    description:
      '统一调试与取证：console（replay_truncated 丢失）、network_list（含 mime_type）/network_body/network_mark/network_wait、screenshot（ref/full_page/marks）、dialog（dialog_action=status/accept/dismiss）、highlight（视觉高亮 ref）。BROWSER_NAVIGATION_FAILED 表示导航不可用。',
    parameters: {
      session_id: { type: 'string', required: true },
      action: {
        type: 'string',
        required: true,
        enum: ['console', 'network_list', 'network_body', 'network_mark', 'network_wait', 'screenshot', 'dialog', 'highlight'],
      },
      limit: { type: 'integer', description: '返回条数上限（1–150）。' },
      level: { type: 'string' },
      text: { type: 'string' },
      request_id: { type: 'string' },
      url: { type: 'string' },
      all_documents: { type: 'boolean' },
      method: { type: 'string' },
      timeout_ms: { type: 'integer', description: 'network_wait 等待上限（毫秒，1–60000）。' },
      action_ref: { type: 'string' },
      ref: { type: 'string' },
      full_page: { type: 'boolean' },
      marks: { type: 'boolean' },
      scroll: { type: 'boolean' },
      dialog_action: { type: 'string', enum: ['status', 'accept', 'dismiss'] },
      generation: { type: 'integer' },
      prompt_text: { type: 'string' },
      redaction_fingerprint: { type: 'boolean', description: '脱敏调试开关（默认 false）：true 输出会话随机盐短指纹 [REDACTED#xxxxxx]，同值一致、跨会话失效；不暴露原值或长度。仅支持 console/network_list/network_body。' },
    },
    output: {
      schema: GENERIC_OUTPUT_SCHEMA,
      render: (args, value) => {
        const raw = args as AnyArgs
        const v = value !== null && typeof value === 'object' ? value as AnyArgs : {}
        // 结果形状兜底只用于旧工具回执/缺省 action；与 execute() 的 action 路由保持一致。
        let chosen: { def: Def; routed: AnyArgs } | undefined
        if (v['attachment'] !== undefined) chosen = route({ ...raw, action: 'screenshot' })
        else if (v['open'] !== undefined || v['next_open'] !== undefined) chosen = route({ ...raw, action: 'dialog' })
        else chosen = route(raw)
        if (chosen === undefined) chosen = route({ ...raw, action: 'console' })
        return render(chosen.def, chosen.routed, value)
      },
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const raw = args as AnyArgs
      const action = raw['action']
      if (action === 'screenshot' && enabled.screenshot === false) {
        throw new BrowserError('webpage_debug 的 action=screenshot 在当前配置中已关闭。未派发任何页面操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      if (action === 'dialog' && enabled.dialog === false) {
        throw new BrowserError('webpage_debug 的 action=dialog 在当前配置中已关闭。未派发任何页面操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      if (action === 'highlight' && enabled.element === false) {
        throw new BrowserError('webpage_debug 的 action=highlight 在当前配置中已关闭。未派发任何页面操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      if (action === 'dialog' && raw['dialog_action'] !== undefined && !['status', 'accept', 'dismiss'].includes(String(raw['dialog_action']))) {
        throw new BrowserError('webpage_debug dialog_action 必须是 status、accept 或 dismiss。未派发任何页面操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      if ((action === 'highlight' || action === 'dialog') && raw['ref'] === undefined && action === 'highlight') {
        throw new BrowserError('webpage_debug action=highlight 需要 ref。未派发任何页面操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      const chosen = route(raw)
      return await run(chosen.def, chosen.routed, exec, 'webpage_debug') as never
    },
    presentCall: args => {
      const chosen = route(args as AnyArgs)
      return chosen.def.presentCall?.(chosen.routed as never) ?? { card: 'generic', title: 'Debug', kind: 'read', rawInput: args }
    },
  }, cache, noticeTracker))
}

export function registerUnifiedFile(ctx: Context, enabled: { upload: boolean; download: boolean }): void {
  const defs = capture(ctx, c => registerFiles(c, { upload: true, download: true }))
  const upload = need(defs, 'webpage_upload')
  const download = need(defs, 'webpage_download')

  const route = (args: AnyArgs): { def: Def; routed: AnyArgs } => {
    const action = args['action']
    if (action === 'upload' || (action === undefined && args['files'] !== undefined)) {
      return { def: upload, routed: pick(args, ['session_id', 'ref', 'trigger_text', 'region_ref', 'files']) }
    }
    return { def: download, routed: pick(args, ['session_id', 'action', 'task_id', 'url']) }
  }

  ctx.tools.register(defineTool({
    name: 'webpage_file',
    description:
      '统一文件操作：上传本机已有文件（files 为绝对路径数组；用 trigger_text/region_ref 或 ref 选择文件入口；只选择文件，不提交表单）；下载用 listen（监听新任务）、status（task_id 可省以查最近任务）、cancel/reveal（都需要 task_id）、save_link（需要 url，直接保存给定文件地址）。上传或下载需要对应功能启用及宿主授权。',
    parameters: {
      session_id: { type: 'string', required: true },
      action: { type: 'string', enum: ['upload', 'listen', 'status', 'cancel', 'reveal', 'save_link'] },
      ref: { type: 'string' },
      trigger_text: { type: 'string' },
      region_ref: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      task_id: { type: 'string' },
      url: { type: 'string' },
    },
    output: {
      schema: GENERIC_OUTPUT_SCHEMA,
      render: (args, value) => {
        const raw = args as AnyArgs
        const chosen = route(raw)
        return render(chosen.def, chosen.routed, value)
      },
    },
    timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
    async execute(args, exec) {
      const raw = args as AnyArgs
      const action = raw['action']
      if ((action === undefined || action === 'upload') && !enabled.upload) {
        throw new BrowserError('webpage_file 的 upload 在当前配置中已关闭。未派发任何文件操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      if (action !== undefined && action !== 'upload' && !enabled.download) {
        throw new BrowserError('webpage_file 的 download 在当前配置中已关闭。未派发任何文件操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      if ((action === undefined || action === 'upload') && raw['files'] === undefined) {
        throw new BrowserError('webpage_file 上传需要 files（绝对路径数组）。未派发任何文件操作。', 'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' })
      }
      const chosen = route(raw)
      return await run(chosen.def, chosen.routed, exec, 'webpage_file') as never
    },
    presentCall: args => {
      const chosen = route(args as AnyArgs)
      return chosen.def.presentCall?.(chosen.routed as never) ?? { card: 'generic', title: 'File', kind: 'edit', rawInput: args }
    },
  }))
}
