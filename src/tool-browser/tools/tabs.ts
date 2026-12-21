/** 标签列表、占用、移交与关闭：回执和关联缓存失效。 */

import type { Context } from '@deepseek-ai/cordis'
import { type TabOutput, TAB_ITEM_SCHEMA, toTabOutput, formatUnlockedBaseTools, SHORT_UNTRUSTED_NOTICE } from '../common-output.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE, BROWSER_OBSERVE_TIMEOUT_MS } from '../config.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import { SNAPSHOT_BRIEF_SCHEMA, type SnapshotOutput, formatSnapshotOutput, rememberBrowserSnapshot } from '../snapshot-output.ts'
import type { BrowserTabsRequest } from '../../browser/index.ts'
import type { ToolDisclosure } from '../disclosure.ts'

/** `webpage_tabs` 的输出。 */
interface TabsOutput {
  action: 'list' | 'activate' | 'close' | 'claim' | 'release' | 'handoff'
  session_id?: string
  /** 批量关闭时成功关闭的标签 id。 */
  closed_session_ids?: string[]
  /** 批量关闭时部分失败的标签错误摘要。 */
  close_errors?: string[]
  tabs: TabOutput[]
  /** `handoff` 才有的一次性移交码。**只出现在这一条回执里**。 */
  handoff_code?: string
  /** 首次 claim 展开基础组时列出新可用工具名。 */
  unlocked_tools?: string[]
  /** activate 切回标签时，提示该标签已有可用快照缓存，可直接 webpage_find 或 region_ref。 */
  snapshot_cached?: boolean
  /** 缓存中是否包含整页大纲（true 时才提示 scope="full"）。 */
  full_snapshot_cached?: boolean
  /** 认领交还标签时自动采集的完整快照。 */
  snapshot?: SnapshotOutput
  /** 自动完整观察失败时的错误；租约已保留但写入仍受限。 */
  observation_error?: { code: string; message: string }
  /** 自动观察后的写就绪状态：失败或同 PTC 批次未审阅时为 false。 */
  write_ready?: boolean
  /** 弹窗家族中除目标外仍待重观察的子标签 id。 */
  reobserve_pending_session_ids?: string[]
}

/** 一条清单行的渲染：标签 id、前台标记、地址与标题、剩余租期。 */
function formatTabRow(tab: TabOutput): string {
  const where = tab.url === undefined
    ? ''
    : ` — ${tab.url}${tab.title !== undefined && tab.title.length > 0 ? ` (${tab.title})` : ''}`
  const lease = tab.lease === undefined
    ? ''
    : tab.lease.remaining_ms === undefined
      ? ` | ${tab.lease.state}`
      : ` | ${tab.lease.state}, releases in ${formatLeaseRemaining(tab.lease.remaining_ms)}`
  return `- session_id=${tab.session_id}${tab.active === true ? ' [foreground]' : ''}${where}${lease}`
}

/** 剩余租期的可读形态。秒级精度足够 —— 模型要的是「还早 / 快到了」。 */
function formatLeaseRemaining(remainingMs: number): string {
  const minutes = Math.round(remainingMs / 60_000)
  if (minutes >= 1) return `${String(minutes)}m`
  return `${String(Math.max(1, Math.round(remainingMs / 1000)))}s`
}

/**
 * 标签页清单的文本渲染。
 *
 * 两条分支的**差别是刻意的**（实施方案 §4）：
 * - 默认清单只列本对话占用的标签，带地址、标题与剩余租期；
 * - `scope=available` 只给标签 id —— 领取之前不披露别人页面上有什么。
 */
function formatTabsOutput(value: TabsOutput, scope?: 'held' | 'available'): string {
  if (scope === 'available') {
    const rows = value.tabs.length === 0
      ? ['(none — every controlled tab is held right now)']
      : value.tabs.map(formatTabRow)
    const hasDisclosed = value.tabs.some(tab => tab.url !== undefined)
    const header = hasDisclosed
      ? `${String(value.tabs.length)} idle controlled tab(s). Tabs handed over by the user show title/URL; other idle tabs withhold them until claimed:`
      : `${String(value.tabs.length)} idle controlled tab(s). Titles and URLs are withheld until you claim one:`
    return [
      header,
      ...rows,
      '',
      'Either open your own tab with webpage_navigate, or claim one with webpage_tabs(action=claim, session_id=...) — '
      + 'a successful claim invalidates every ref the previous owner held, so run a FULL webpage_snapshot before using any ref. '
      + 'An idle tab is first-come-first-served: if another conversation claims it first you get BROWSER_TAB_OCCUPIED, which is not retryable — pick another.',
      UNTRUSTED_PAGE_CONTENT_NOTICE,
    ].join('\n')
  }
  const header = ((): string => {
    switch (value.action) {
      case 'list':
        return `${String(value.tabs.length)} controlled tab(s) HELD BY THIS CONVERSATION:`
      case 'activate':
        return `Activated session_id=${value.session_id ?? ''}. Your held tab(s) now:`
      case 'close':
        return value.closed_session_ids !== undefined
          ? `Closed ${value.closed_session_ids.length > 0 ? value.closed_session_ids.join(', ') : '(none)'}. Your held tab(s) now:`
          : `Closed session_id=${value.session_id ?? ''}. Your held tab(s) now:`
      case 'claim':
        return `Claimed session_id=${value.session_id ?? ''}. You are its owner now: your held tab(s) are:`
      case 'release':
        return `Released session_id=${value.session_id ?? ''}. The page stays open and is now IDLE — any conversation may claim it:`
      case 'handoff':
        return `Handed off session_id=${value.session_id ?? ''}. You lost write access the moment it was issued:`
    }
  })()
  const rows = value.tabs.length === 0
    ? ['(none — open one with webpage_navigate)']
    : value.tabs.map(formatTabRow)
  const notes: string[] = []
  if (value.action === 'activate' && value.snapshot_cached === true) {
    const findHint = value.full_snapshot_cached === true
      ? 'webpage_find (scope="full" for the whole page)'
      : 'webpage_find'
    notes.push(`Cached snapshot exists on session_id=${value.session_id ?? ''} (if the page has not changed, use ${findHint} or webpage_snapshot(region_ref=...) instead of re-running a full webpage_snapshot).`)
  }
  if (value.action === 'claim') {
    if (value.snapshot !== undefined) {
      notes.push(
        value.write_ready === false
          ? 'Post-handback full snapshot was captured and cached, but write_ready=false in this call/batch: review the snapshot in a following call before writing (same-batch writes are rejected with BROWSER_OBSERVATION_UNREVIEWED).'
          : 'Post-handback full snapshot was captured and cached (write_ready=true). Use the fresh refs below directly after reviewing the page.',
        '',
        formatSnapshotOutput(value.snapshot, true),
      )
    } else if (value.observation_error !== undefined) {
      notes.push(
        `Tab claimed, but automatic post-handback observation failed (${value.observation_error.code}: ${value.observation_error.message}). `
        + 'Ownership is kept, write_ready=false, and writes stay blocked until you run a FULL webpage_snapshot.',
      )
    } else {
      notes.push('If you need refs on this tab, run a FULL webpage_snapshot before any ref-based call (previous owner refs are invalid).')
    }
    if (value.reobserve_pending_session_ids !== undefined && value.reobserve_pending_session_ids.length > 0) {
      notes.push(`Related popup tab(s) still require a full webpage_snapshot after handback: ${value.reobserve_pending_session_ids.join(', ')}.`)
    }
  }
  if (value.action === 'release' || value.action === 'handoff') {
    notes.push('Any ref you held on the released session is now invalid.')
  }
  if (value.handoff_code !== undefined) {
    notes.push(
      `ONE-TIME HANDOFF CODE (session ${value.session_id ?? ''}): ${value.handoff_code}`,
      'Give this code to the other conversation; it claims the tab with webpage_tabs(action=claim, session_id=..., handoff_code=<code>). '
      + 'The code works exactly once and expires on its own — if it expires first the tab simply becomes idle, and the page is kept. '
      + 'To open a tab up for anyone instead of one specific conversation, use action=release.',
    )
  }
  if (value.close_errors !== undefined && value.close_errors.length > 0) {
    notes.push(`Failed to close: ${value.close_errors.join('; ')}`)
  }
  const unlocked = formatUnlockedBaseTools(value.unlocked_tools)
  if (unlocked.length > 0) notes.push(unlocked)
  // close / release / handoff 不返回页面正文或标题；list 只含标签元信息，用短声明省重复噪声。
  if (value.action === 'list') {
    notes.push(SHORT_UNTRUSTED_NOTICE)
  } else if (value.action !== 'close' && value.action !== 'release' && value.action !== 'handoff') {
    notes.push(UNTRUSTED_PAGE_CONTENT_NOTICE)
  }
  return [header, ...rows, '', ...notes].join('\n')
}

/** `webpage_tabs` 的输出。 */
const TABS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    session_id: { type: 'string' },
    closed_session_ids: { type: 'array', items: { type: 'string' } },
    close_errors: { type: 'array', items: { type: 'string' } },
    tabs: { type: 'array', required: true, items: TAB_ITEM_SCHEMA },
    /** `handoff` 才有的一次性移交码。 */
    handoff_code: { type: 'string' },
    unlocked_tools: { type: 'array', items: { type: 'string' } },
    snapshot_cached: { type: 'boolean' },
    full_snapshot_cached: { type: 'boolean' },
    snapshot: SNAPSHOT_BRIEF_SCHEMA,
    observation_error: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', required: true },
        message: { type: 'string', required: true },
      },
    },
    write_ready: { type: 'boolean' },
    reobserve_pending_session_ids: { type: 'array', items: { type: 'string' } },
  },
} as const

/**
 * 注册 `webpage_tabs`：受控标签页的 list / activate / close。
 *
 * 所有权边界与 P0 一致 —— 清单里只有**本插件自己开**的标签页；用户的标签页
 * 既不出现也不会被关掉。
 *
 * 领取（claim）**成功**才把该对话提升到基础组（逐步披露）：claim 失败不提升。
 *
 * @param ctx - 上下文；其 `browser` 服务执行标签页操作。
 * @param cache - find 的 snapshot 缓存；close 成功即删对应会话的大纲。
 * @param disclosure - 逐步披露控制器；缺省时不接线。
 */
export function registerTabs(ctx: Context, cache: SnapshotCache, disclosure?: ToolDisclosure): void {
  ctx.tools.register(defineTool({
    name: 'webpage_tabs',
    description:
      'Manage controlled tabs (owned per conversation): list (scope held/available), claim (kills every ref — re-snapshot), release, handoff (one-time code, ends your access), activate, close.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'claim', 'release', 'handoff', 'activate', 'close'],
      },
      session_id: { type: 'string', description: 'Omit for list or batch close.' },
      session_ids: { type: 'array', items: { type: 'string' }, description: 'Batch close ids (action=close).' },
      scope: { type: 'string', enum: ['held', 'available'], description: 'list only (default held).' },
      handoff_code: { type: 'string', description: 'For handed-over claim.' },
    },
    output: {
      schema: TABS_OUTPUT_SCHEMA,
      // schema DSL 的 value 类型把 action 推成 string；这里收口成具体形态。
      render: (args, value) => [{
        type: 'text',
        text: formatTabsOutput(value as TabsOutput, args.scope === 'available' ? 'available' : undefined),
      }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const action = String(args.action)
      if (action === 'close' && Array.isArray(args.session_ids)) {
        const ids = [...new Set(args.session_ids.map(id => String(id)))]
        const closedIds: string[] = []
        const closeErrors: string[] = []
        let lastTabs: TabOutput[] = []
        let firstError: unknown
        for (const id of ids) {
          try {
            const res = await ctx.browser.tabs({ kind: 'close', sessionId: id }, callerOf(exec), exec.signal)
            cache.delete(id)
            closedIds.push(id)
            lastTabs = res.tabs.map(toTabOutput)
          } catch (error: unknown) {
            if (exec.signal?.aborted === true) throw error
            if (firstError === undefined) firstError = error
            closeErrors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (closedIds.length === 0 && firstError !== undefined) throw firstError
        if (closeErrors.length > 0 && lastTabs.length === 0) {
          const listed = await ctx.browser.tabs({ kind: 'list' }, callerOf(exec), exec.signal)
          lastTabs = listed.tabs.map(toTabOutput)
        }
        return {
          action: 'close',
          closed_session_ids: closedIds,
          ...(closeErrors.length > 0 ? { close_errors: closeErrors } : {}),
          tabs: lastTabs,
        }
      }
      const request: BrowserTabsRequest = action === 'list'
        ? { kind: 'list', ...args.scope === 'available' ? { scope: 'available' as const } : {} }
        : action === 'claim'
          ? {
            kind: 'claim',
            sessionId: args.session_id as string,
            ...args.handoff_code !== undefined ? { handoffCode: String(args.handoff_code) } : {},
          }
          : {
            kind: action as 'release' | 'handoff' | 'activate' | 'close',
            sessionId: args.session_id as string,
          }
      const result = await ctx.browser.tabs(request, callerOf(exec), exec.signal)
      // 归属一变，本地缓存的那份大纲就属于上一个主人了：claimed 的人不该看到它，
      // released / handed off 的人也不该留着它（门禁虽然拦得住，但留着只会误导）。
      // 逐个删 `affectedSessionIds`：迁移是整个弹窗家族一起做的，只删请求目标会把旧主人
      // 拍的子标签快照留给新主人 —— 它能跳过「先拍快照」这一步，直接检索别人的大纲（§3.2）。
      // `close` 不填这个字段（只摘目标一条记录），所以用 `sessionId` 兜底。
      if (result.action === 'close' || result.action === 'claim'
        || result.action === 'release' || result.action === 'handoff') {
        const affected = result.affectedSessionIds
          ?? (result.sessionId !== undefined ? [result.sessionId] : [])
        for (const id of affected) cache.delete(id)
      }
      const snapshot = result.action === 'claim' && result.snapshot !== undefined
        ? rememberBrowserSnapshot(cache, result.snapshot)
        : undefined
      // 领到标签等价于「进入网页任务」：基础组（含 snapshot）随之展开。
      const unlocked = result.action === 'claim' ? disclosure?.markOpened(exec.agent) : undefined
      const cachedEntry = result.action === 'activate' && result.sessionId !== undefined
        ? cache.get(result.sessionId)
        : undefined
      const snapshotCached = cachedEntry !== undefined
      const fullSnapshotCached = cachedEntry !== undefined && (cachedEntry.region === undefined || cachedEntry.fullSnapshot !== undefined)
      return {
        action: result.action,
        ...result.sessionId !== undefined ? { session_id: result.sessionId } : {},
        tabs: result.tabs.map(toTabOutput),
        ...result.handoffCode !== undefined ? { handoff_code: result.handoffCode } : {},
        ...unlocked !== undefined && unlocked.length > 0 ? { unlocked_tools: [...unlocked] } : {},
        ...snapshotCached ? { snapshot_cached: true } : {},
        ...fullSnapshotCached ? { full_snapshot_cached: true } : {},
        ...snapshot !== undefined ? { snapshot } : {},
        ...result.observationError !== undefined ? {
          observation_error: { code: result.observationError.code, message: result.observationError.message },
        } : {},
        ...result.writeReady !== undefined ? { write_ready: result.writeReady } : {},
        ...result.reobservePendingSessionIds !== undefined && result.reobservePendingSessionIds.length > 0
          ? { reobserve_pending_session_ids: [...result.reobservePendingSessionIds] } : {},
      } as never
    },
    presentCall: args => observeCall(
      args.action === 'list'
        ? (args.scope === 'available' ? 'List idle browser tabs' : 'List held browser tabs')
        : Array.isArray(args.session_ids) && args.action === 'close'
          ? `Close tabs ${args.session_ids.join(', ')}`
          : `${String(args.action).charAt(0).toUpperCase()}${String(args.action).slice(1)} tab ${args.session_id ?? ''}`,
      args.action === 'list' ? 'read' : 'execute',
      args.session_id ?? args.session_ids ?? args.action,
    ),
  }))
}
