import type { Context } from '@deepseek-ai/cordis'
import { type NoticeTracker, type TabOutput, toTabOutput, formatUnlockedBaseTools, SHORT_UNTRUSTED_NOTICE } from '../common-output.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE, BROWSER_OBSERVE_TIMEOUT_MS } from '../config.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import { SNAPSHOT_BRIEF_SCHEMA, type SnapshotOutput, formatSnapshotOutput, rememberBrowserSnapshot } from '../snapshot-output.ts'
import type { BrowserTabsRequest } from '../../browser/index.ts'
import type { ToolDisclosure } from '../disclosure.ts'
import { getActiveRecordStore } from '../../gateway/record-store.ts'
import { BrowserError } from '../../browser/index.ts'

interface TabsOutput {
  action: 'list' | 'activate' | 'close' | 'claim' | 'release' | 'handoff' | 'records'
  session_id?: string
  closed_session_ids?: string[]
  close_errors?: string[]
  tabs: TabOutput[]
  handoff_code?: string
  unlocked_tools?: string[]
  snapshot_cached?: boolean
  full_snapshot_cached?: boolean
  snapshot?: SnapshotOutput
  observation_error?: { code: string; message: string }
  write_ready?: boolean
  reobserve_pending_session_ids?: string[]
  lod?: 0 | 1 | 2
  records?: unknown
}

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

function formatLeaseRemaining(remainingMs: number): string {
  const minutes = Math.round(remainingMs / 60_000)
  if (minutes >= 1) return `${String(minutes)}m`
  return `${String(Math.max(1, Math.round(remainingMs / 1000)))}s`
}

function formatTabsOutput(value: TabsOutput, scope?: 'held' | 'available'): string {
  if (value.action === 'records') {
    return JSON.stringify(value.records ?? value)
  }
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
  if (value.action === 'list') {
    notes.push(SHORT_UNTRUSTED_NOTICE)
  } else if (value.action !== 'close' && value.action !== 'release' && value.action !== 'handoff') {
    notes.push(UNTRUSTED_PAGE_CONTENT_NOTICE)
  }
  return [header, ...rows, '', ...notes].join('\n')
}

const TABS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    action: { type: 'string', required: true },
    session_id: { type: 'string' },
    tabs: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    handoff_code: { type: 'string' },
    snapshot: SNAPSHOT_BRIEF_SCHEMA,
  },
} as const

export function registerTabs(ctx: Context, cache: SnapshotCache, disclosure?: ToolDisclosure, noticeTracker?: NoticeTracker): void {
  ctx.tools.register(defineTool({
    name: 'webpage_tabs',
    description:
      'Controlled tabs: list, claim (kills every ref; re-snapshot), release, handoff (one-time code, ends your access), activate, close, records.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'claim', 'release', 'handoff', 'activate', 'close', 'records'],
      },
      session_id: { type: 'string', description: 'Omit for list, records, or batch close.' },
      session_ids: { type: 'array', items: { type: 'string' }, description: 'Batch close ids (action=close).' },
      scope: { type: 'string', enum: ['held', 'available'], description: 'list only (default held).' },
      handoff_code: { type: 'string', description: 'For handed-over claim.' },
      lod: { type: 'integer', enum: [0, 1, 2] },
      tab: { type: 'string' },
      session_short: { type: 'string' },
      status: { type: 'string' },
      tool: { type: 'string' },
      since: { type: 'integer' },
      limit: { type: 'integer' },
      result_id: { type: 'string' },
      offset: { type: 'integer' },
      artifact_id: { type: 'string' },
      artifactId: { type: 'string' },
      query: { type: 'string', description: 'records lod=0/1 keyword filter.' },
      intent: { type: 'string' },
    },
    output: {
      schema: TABS_OUTPUT_SCHEMA,
      render: (args, value) => [{
        type: 'text',
        text: formatTabsOutput(value as unknown as TabsOutput, args.scope === 'available' ? 'available' : undefined),
      }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const action = String(args.action)
      if (action === 'records') {
        const store = (exec as unknown as { webopsRecordStore?: ReturnType<typeof getActiveRecordStore> }).webopsRecordStore
          ?? getActiveRecordStore()
        if (store === undefined) {
          throw new BrowserError('跨 Agent 记录服务未启用（网关未运行），未执行任何页面操作。', 'BROWSER_RECORDS_UNAVAILABLE', {
            actionSent: 'false', dispatchState: 'not_dispatched', retry: 'never',
          })
        }
        const rawLod = args.lod === undefined ? 0 : Number(args.lod)
        const lod: 0 | 1 | 2 = rawLod === 1 ? 1 : rawLod === 2 ? 2 : 0
        const asNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
        const asString = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined
        const result = lod === 0
          ? store.readLod0({
            ...(asString(args.tab) === undefined ? {} : { tab: asString(args.tab)! }),
            ...(asString(args.query) === undefined ? {} : { query: asString(args.query)! }),
            ...(asNumber(args.limit) === undefined ? {} : { limit: asNumber(args.limit)! }),
          })
          : lod === 1
            ? store.readLod1({
              ...(asString(args.tab) === undefined ? {} : { tab: asString(args.tab)! }),
              ...(asString(args.session_short) === undefined ? {} : { sessionShort: asString(args.session_short)! }),
              ...(asString(args.status) === undefined ? {} : { status: asString(args.status)! }),
              ...(asString(args.tool) === undefined ? {} : { tool: asString(args.tool)! }),
              ...(asString(args.query) === undefined ? {} : { query: asString(args.query)! }),
              ...(asNumber(args.since) === undefined ? {} : { since: asNumber(args.since)! }),
              ...(asNumber(args.limit) === undefined ? {} : { limit: asNumber(args.limit)! }),
            })
            : store.readLod2({
              ...(asString(args.artifact_id) ?? asString(args.artifactId)) === undefined ? {} : { artifactId: (asString(args.artifact_id) ?? asString(args.artifactId))! },
              ...(asString(args.result_id) === undefined ? {} : { result_id: asString(args.result_id)! }),
              ...(asNumber(args.offset) === undefined ? {} : { offset: asNumber(args.offset)! }),
              ...(asNumber(args.limit) === undefined ? {} : { limit: asNumber(args.limit)! }),
            })
        if (lod === 2 && 'error' in result && result.error !== undefined) {
          const browserCode = result.error.code === 'GATEWAY_RECORD_INVALID_QUERY'
            ? 'BROWSER_INVALID_PARAMS'
            : 'BROWSER_RECORDS_UNAVAILABLE'
          throw new BrowserError(`${result.error.message}（${result.error.code}）`, browserCode, {
            actionSent: 'false',
            dispatchState: 'not_dispatched',
            retry: 'never',
          })
        }
        return { ...result, records: result, tabs: lod === 0 && 'tabs' in result ? result.tabs : [] } as never
      }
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
      if (result.action === 'close' || result.action === 'claim'
        || result.action === 'release' || result.action === 'handoff') {
        const affected = result.affectedSessionIds
          ?? (result.sessionId !== undefined ? [result.sessionId] : [])
        for (const id of affected) cache.delete(id)
      }
      const snapshot = result.action === 'claim' && result.snapshot !== undefined
        ? rememberBrowserSnapshot(cache, result.snapshot)
        : undefined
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
  }, undefined, noticeTracker))
}
