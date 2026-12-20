/** 页面打开、导航、快照与截图：专用 schema、输出渲染及注册集中在此。 */

import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  SESSION_OUTPUT_SCHEMA,
  formatSessionOutput,
  toSessionOutput,
  SESSION_ID_PARAMETER,
} from '../common-output.ts'
import {
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_OBSERVE_TIMEOUT_MS,
} from '../config.ts'
import { BrowserError } from '../../browser/index.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import { type SnapshotCache } from '../snapshot-cache.ts'
import type { ToolDisclosure } from '../disclosure.ts'
import { MAX_SNAPSHOT_LINES, DEFAULT_SNAPSHOT_LIMITS } from '../../browser-cdp/snapshot.ts'
import { formatSnapshotOutput, SNAPSHOT_OUTPUT_SCHEMA, rememberBrowserSnapshot } from '../snapshot-output.ts'
export { formatSnapshotOutput, SNAPSHOT_OUTPUT_SCHEMA, toSnapshotOutput, rememberBrowserSnapshot, type SnapshotOutput } from '../snapshot-output.ts'

/** `webpage_screenshot` 的输出。 */
interface ScreenshotOutput {
  session_id: string
  epoch: number
  width: number
  height: number
  ref?: string
  marks?: { n: number; ref: string; role: string; name: string }[]
  marks_omitted?: number
  marks_discarded?: string
  attachment: { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string }
}

/** 截图的文本渲染；图片本身由 `render` 作为第二个内容块附上。 */
function formatScreenshotOutput(args: { session_id: string; full_page?: boolean }, value: ScreenshotOutput): string {
  const scope = value.ref !== undefined ? `element ref=${value.ref}` : args.full_page === true ? 'the full page' : 'the viewport'
  const lines = [`Captured ${scope} at ${value.width}x${value.height} px (session_id=${args.session_id}, ref epoch ${value.epoch}), saved as image attachment ${value.attachment.attachmentId}.`]
  if (value.marks_discarded !== undefined) lines.push(`marks discarded: ${value.marks_discarded}. The picture has no numbers.`)
  else if (value.marks !== undefined && value.marks.length > 0) {
    lines.push(value.marks.map(mark => `${mark.n}=${mark.ref} ${mark.role} ${mark.name}`).join('; '))
    lines.push('Numbers are not coordinates. Click the ref, and measure it again first. Read-only anchors are not numbered.')
  }
  if (value.marks_omitted !== undefined) lines.push(`marks omitted=${value.marks_omitted}`)
  return lines.join('\n')
}

/**
 * 把一次成功的 snapshot 放进缓存（容量封顶，淘汰最旧）。
 * @param cache - 会话缓存。
 * @param snapshot - 刚产出的快照输出（取会话号与 ref 表）。
 * @param searchOutline - find 的检索底稿：打印行 ∪ 被折叠的实例行（见 {@link SnapshotCacheEntry}）。
 */
function snapshotRegionFromArgs(args: {
  region_ref?: unknown
  region_viewport?: unknown
  region_box?: unknown
  region_tail?: unknown
  max_lines?: unknown
}): { ref?: string; viewport?: boolean; tail?: boolean; tailLines?: number; box?: { x: number; y: number; width: number; height: number } } | undefined {
  const ref = typeof args.region_ref === 'string' ? args.region_ref : undefined
  const viewport = args.region_viewport === true
  const tail = args.region_tail === true
  const box = parseRegionBox(args.region_box)
  const kinds = [ref !== undefined, viewport, tail, box !== undefined].filter(Boolean).length
  if (kinds > 1) {
    throw new Error('region_ref, region_viewport, region_tail and region_box are mutually exclusive; pass at most one')
  }
  if (ref !== undefined) return { ref }
  // `max_lines` 在 region_tail 下就是尾部行数预算（默认 200，上限 800 由 provider 夹住）。
  if (tail) return { tail: true, ...typeof args.max_lines === 'number' ? { tailLines: args.max_lines } : {} }
  if (viewport) return { viewport: true }
  if (box !== undefined) return { box }
  return undefined
}

function parseRegionBox(
  value: unknown,
): { x: number; y: number; width: number; height: number } | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('region_box must be an object {x, y, width, height} in CSS pixels')
  }
  const record = value as Record<string, unknown>
  const x = record['x']
  const y = record['y']
  const width = record['width']
  const height = record['height']
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new Error('region_box needs finite x, y, width, height')
  }
  if (width <= 0 || height <= 0) {
    throw new Error('region_box width and height must be positive')
  }
  return { x, y, width, height }
}

/** 截图的 attachment 引用 schema；放开额外字段，规范化过的图片会多带 originalDimensions。 */
const ATTACHMENT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    bytes: { type: 'number', required: true },
    width: { type: 'number', required: true },
    height: { type: 'number', required: true },
    name: { type: 'string' },
  },
} as const

/**
 * 注册 `webpage_navigate`：合并「打开/复用受控标签」与「已有标签导航/历史切换」。
 *
 * - 省略 `session_id`：打开或复用受控标签（可省略 `url` 打开空白页），成功后展开基础组（逐步披露）。
 * - 提供 `session_id`：在该标签上按 `url` 或 `history`（二选一）跳转。
 * - 成功即清空对应会话的本地大纲缓存（打开、复用、跳转均推进 ref 纪元）；失败不清理缓存，也不提升披露阶段。
 *
 * @param ctx - 上下文；其 `browser` 服务执行打开与跳转。
 * @param cache - find 的 snapshot 缓存；成功即删。
 * @param disclosure - 逐步披露控制器；缺省时不接线（单测与未启用披露的场景）。
 * @param enabled - 细粒度开关：保持原有 `open` / `navigate` 配置不扩大权限。
 */
export function registerNavigate(
  ctx: Context,
  cache: SnapshotCache,
  disclosure?: ToolDisclosure,
  enabled: { open: boolean; navigate: boolean } = { open: true, navigate: true },
  teach?: (owner?: string) => string | undefined,
): void {
  ctx.tools.register(defineTool({
    name: 'webpage_navigate',
    description:
      'Open or reuse a controlled tab (omit session_id; set new_tab=true to force a new tab without overwriting held tabs; omit url for a blank page) or navigate an existing tab with session_id and exactly one of url or history. '
      + 'Prefer history over history.back(); unavailable history fails BROWSER_NAVIGATION_FAILED. '
      + 'Invalidates refs: take a full webpage_snapshot before ref use to avoid BROWSER_STALE_REF.',
    parameters: {
      session_id: {
        type: 'string',
        description: 'Omit to open/reuse a tab; required for history.',
      },
      url: { type: 'string', description: 'Absolute http(s) URL; exclusive with history.' },
      history: {
        type: 'string',
        enum: ['back', 'forward', 'reload'],
        description: 'Exclusive with url.',
      },
      new_tab: {
        type: 'boolean',
        description: '省略 session_id 时强制新开。',
      },
    },
    output: {
      schema: SESSION_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatSessionOutput(value) }],
    },
    timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
    async execute(args, exec) {
      const sessionId = args.session_id === undefined ? undefined : String(args.session_id)
      const url = args.url === undefined ? undefined : String(args.url)
      const history = args.history === undefined ? undefined : String(args.history)
      const newTab = args.new_tab === true
      if (sessionId === undefined) {
        if (!enabled.open) {
          throw new BrowserError(
            'webpage_navigate 的打开新页能力（open）在当前配置中已关闭。未派发任何浏览器操作。',
            'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
          )
        }
        const session = await ctx.browser.open(
          {
            ...url !== undefined ? { url } : {},
            ...newTab ? { newTab: true } : {},
          },
          callerOf(exec),
          exec.signal,
        )
        const unlocked = disclosure?.markOpened(exec.agent)
        cache.delete(session.id)
        const card = teach?.(callerOf(exec)?.ownerId)
        return { ...toSessionOutput(session, unlocked), ...(card ? { quick_ref: card } : {}) }
      }
      if (!enabled.navigate) {
        throw new BrowserError(
          'webpage_navigate 的已有标签导航能力（navigate）在当前配置中已关闭。未派发任何浏览器操作。',
          'BROWSER_INVALID_PARAMS',
          { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
        )
      }
      const session = await ctx.browser.navigate({
        sessionId,
        ...url !== undefined ? { url } : {},
        ...history !== undefined ? { history: history as 'back' | 'forward' | 'reload' } : {},
      }, callerOf(exec), exec.signal)
      const unlocked = disclosure?.markOpened(exec.agent)
      cache.delete(session.id)
      return toSessionOutput(session, unlocked)
    },
    presentCall: args => {
      if (args.session_id === undefined) {
        return observeCall(
          args.url === undefined ? 'Open browser tab' : `Open browser tab: ${String(args.url)}`,
          'fetch',
          args.url === undefined ? undefined : String(args.url),
        )
      }
      return observeCall(
        args.history === undefined ? `Navigate to ${String(args.url)}` : `Navigate ${String(args.history)}`,
        'fetch',
        args.history === undefined ? String(args.url) : undefined,
      )
    },
  }))
}

/**
 * 注册 `webpage_snapshot`。
 * @param ctx - 上下文；其 `browser` 服务产出大纲。
 * @param cache - find 的 snapshot 缓存；成功即落表（旧纪元的大纲被覆盖）。
 */
export function registerSnapshot(ctx: Context, cache: SnapshotCache): void {
  ctx.tools.register(defineTool({
    name: 'webpage_snapshot',
    description:
      '全页使旧 ref 失效；regional does NOT invalidate other refs. known region_ref. region_viewport reads only the visible fragment. webpage_find。truncated=true 调高 max_lines。',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      max_lines: {
        type: 'integer',
        description: `1-${String(MAX_SNAPSHOT_LINES)}, default ${String(DEFAULT_SNAPSHOT_LIMITS.maxLines)}.`,
      },
      region_ref: {
        type: 'string',
        description: 'Section or anchor.',
      },
      region_viewport: {
        type: 'boolean',
        description: 'Visible fragment.',
      },
      region_tail: {
        type: 'boolean',
        description: 'Document tail. Preview, not verbatim.',
      },
      region_box: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'number', required: true },
          y: { type: 'number', required: true },
          width: { type: 'number', required: true },
          height: { type: 'number', required: true },
        },
        description: 'CSS px rectangle.',
      },
      incremental: { type: 'boolean', description: 'Changed lines only.' },
      full: { type: 'boolean', description: 'Full outline.' },
    },
    output: {
      schema: SNAPSHOT_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatSnapshotOutput(value) }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const region = snapshotRegionFromArgs(args)
      const observation = await ctx.browser.observe({
        kind: 'snapshot',
        sessionId: args.session_id,
        ...args.max_lines !== undefined ? { maxLines: args.max_lines } : {},
        ...region !== undefined ? { region } : {},
        ...args.incremental === true ? { incremental: true } : {},
        ...args.full === true ? { full: true } : {},
      }, callerOf(exec), exec.signal)
      if (observation.kind !== 'snapshot') {
        // 能力缝隙按 `kind` 分派，这里不可能拿到别的观察类型；真拿到就是缝隙有 bug。
        throw new Error(`webpage_snapshot received a "${observation.kind}" observation`)
      }
      // 落缓存给 webpage_find 用：它只查这份大纲，不再发任何 CDP 命令。
      // 底稿 = 打印行 ∪ 被折叠的实例行 —— 折叠标记承诺「用 find 拿全部实例的 ref」，缓存里少了实例，
      // 这句承诺就是假的（provider 不提供 fullOutline 时退回模型看到的那份，至少不更差）。
      // find 的契约是 LAST snapshot；区域新回复不能继续读旧全页缓存。
      // ⚠️ 范围优先取 provider 的**实际**范围：请求 region_tail 也可能因首次/导航/交还/新浮层
      // 被强制回退成全页，按请求参数记缓存会让 find 误以为只搜过尾部。provider 未给 scope
      // 的兼容夹具才按请求推导（真实 provider 一定给）。
      const requestedScope = region === undefined ? 'full'
        : region.ref !== undefined ? `ref:${region.ref}`
          : region.tail === true ? 'tail'
            : region.viewport === true ? 'viewport'
              : `box:${region.box!.x},${region.box!.y},${region.box!.width},${region.box!.height}`
      return rememberBrowserSnapshot(cache, observation, observation.scope ?? requestedScope)
    },
    presentCall: args => observeCall(`Snapshot ${args.session_id}`, 'read', args.session_id),
  }, cache))
}

/**
 * 注册 `webpage_screenshot`。
 * @param ctx - 上下文；其 `browser` 服务取图，`attachments` 服务落盘。
 */
export function registerScreenshot(ctx: Context, cache: SnapshotCache): void {
  ctx.tools.register(defineTool({
    name: 'webpage_screenshot',
    description:
      'PNG of the viewport, full_page, one ref, or marks. Stale refs fail BROWSER_STALE_REF.',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: {
        type: 'string',
        description: 'Capture just this element instead of the viewport.',
      },
      full_page: {
        type: 'boolean',
        description: 'Capture the whole scrollable page. Exclusive with ref.',
      },
      marks: { type: 'boolean', description: 'Number the viewport. Not with ref or full_page.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', required: true },
          epoch: { type: 'integer', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          ref: { type: 'string' },
          marks: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                n: { type: 'integer', required: true },
                ref: { type: 'string', required: true },
                role: { type: 'string', required: true },
                name: { type: 'string', required: true },
              },
            },
          },
          marks_omitted: { type: 'integer' },
          marks_discarded: { type: 'string' },
          attachment: { ...ATTACHMENT_SCHEMA, required: true },
        },
      },
      render: (args, value) => [
        { type: 'text', text: formatScreenshotOutput(args, value) },
        // schema DSL 表达不了 `attachmentId` 的品牌类型，而这里塞进去的就是
        // `ctx.attachments.saveImage` 的返回体本身，运行时一定成立。
        { type: 'image', attachment: value.attachment as unknown as ImageAttachmentRef },
      ],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      if (args.ref !== undefined && args.full_page === true) {
        throw new Error('ref and full_page are mutually exclusive; pass at most one')
      }
      const shot = () => ctx.browser.observe({
        kind: 'screenshot',
        sessionId: args.session_id,
        ...args.ref !== undefined ? { ref: args.ref } : {},
        ...args.full_page !== undefined ? { fullPage: args.full_page } : {},
        ...args.marks === true ? { marks: true } : {},
      }, callerOf(exec), exec.signal)
      let observation
      try {
        observation = await shot()
      } catch (error) {
        if (args.marks !== true || !(error instanceof BrowserError) || error.code !== 'BROWSER_SNAPSHOT_REQUIRED') throw error
        const fresh = await ctx.browser.observe({ kind: 'snapshot', sessionId: args.session_id }, callerOf(exec), exec.signal)
        if (fresh.kind === 'snapshot') rememberBrowserSnapshot(cache, fresh)
        observation = await shot()
      }
      const screenshot = observation
      if (screenshot.kind !== 'screenshot') {
        throw new Error(`webpage_screenshot received a "${observation.kind}" observation`)
      }
      const ref = await ctx.attachments.saveImage({
        data: screenshot.data,
        mediaType: screenshot.mediaType,
        name: 'browser-screenshot.png',
      })
      return {
        session_id: screenshot.sessionId,
        epoch: screenshot.epoch,
        width: screenshot.width,
        height: screenshot.height,
        ...screenshot.ref !== undefined ? { ref: screenshot.ref } : {},
        ...screenshot.marks !== undefined ? { marks: screenshot.marks.map(mark => ({ ...mark })) } : {},
        ...screenshot.marksOmitted !== undefined ? { marks_omitted: screenshot.marksOmitted } : {},
        ...screenshot.marksDiscarded !== undefined ? { marks_discarded: screenshot.marksDiscarded } : {},
        attachment: {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
        },
      }
    },
    presentCall: args => observeCall(
      args.ref === undefined ? `Screenshot ${args.session_id}` : `Screenshot ${args.session_id} ${args.ref}`,
      'read',
      args.ref,
    ),
  }, cache))
}
