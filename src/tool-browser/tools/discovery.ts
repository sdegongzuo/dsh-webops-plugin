import type { Context } from '@deepseek-ai/cordis'
import {
  type FindMatch,
  type SnapshotCache,
  normalizeWhitespace,
  normalizeFindLimit,
  searchOutline,
} from '../snapshot-cache.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE, BROWSER_OBSERVE_TIMEOUT_MS } from '../config.ts'
import { defineTool, callerOf, observeCall } from '../tool-runtime.ts'
import {
  type NoticeTracker,
  SESSION_ID_PARAMETER,
} from '../common-output.ts'
import { BrowserError } from '../../browser/index.ts'
import { pageFindText } from '../find-read.ts'

interface FindOutput {
  session_id: string
  observation_id: number
  scope: string
  matches: FindMatch[]
  truncated: boolean
  outline_truncated?: boolean
  cache_text_truncated?: boolean
  full_text?: boolean
  full_cache_available?: boolean
  used_retained_full?: boolean
  content_view?: boolean
  heading_count?: number
}

interface LocateOutput {
  session_id: string
  ref: string
  x: number
  y: number
  width: number
  height: number
  centered: boolean
  scroll_requested: boolean
  in_viewport?: boolean
  occluded?: boolean
}

function formatFindOutput(value: FindOutput): string {
  const rows = value.matches.length === 0
      ? [value.outline_truncated === true
      ? value.content_view === true
        ? '(no cached content matches) — the cached content view was TRUNCATED; this does not prove absence. '
          + ((value.heading_count ?? 0) > 1
            ? 'Use section="<heading>" when navigating/snapshotting that page to narrow the content view.'
            : 'Use webpage_execute (mode="page" DOM slices with top-level return, or mode="script" ops.fetch) to inspect the source text directly.')
        : '(no cached text matches) — the cached outline was TRUNCATED; this does not prove absence. '
          + 'Read a known relevant region_ref, or increase max_lines if the required area was omitted.'
      : '(no cached text matches)']
    : value.matches.map((match) => {
      const tag = match.ref.length > 0 ? `[${match.ref}] ${match.role} "${match.name}" — ` : ''
      const anchorNote = match.anchor === true ? ' [read-only anchor]' : ''
      const context = match.context === undefined ? '' : `  ← context: ${match.context}`
      const body = [`- ${tag}${match.line}${context}${anchorNote}`]
      if (match.excerpt !== undefined) body.push(`  matching excerpt: ${match.excerpt}`)
      const original = match.block ?? match.text
      if (original !== undefined) body.push(`  original_text_json: ${JSON.stringify(original)}`)
      if (match.text_complete !== undefined) body.push(`  original_complete=${String(match.text_complete)}; line_index=${String(match.line_index)}; text_offset=${String(match.text_offset)}; cached_chars=${String(match.text_length)}`)
      if (match.next_text_offset !== undefined) {
        const scopeHint = value.used_retained_full === true ? ', scope="full"' : ''
        body.push(`  Continue with full_text=true${scopeHint} and read={observation_id:${value.observation_id},line:${String(match.line_index)},offset:${match.next_text_offset}}; keep the query.`)
      }
      if (match.source_truncated) body.push('  The source exceeds the internal text cache. Its uncached tail is unavailable here; inspect a smaller source region before claiming complete text.')
      return body.join('\n')
    })
  const lines = [
    `session_id=${value.session_id} — ${value.matches.length} match(es) in the latest cached outline and text`,
    ...(value.scope !== undefined && value.observation_id !== undefined
      ? [`scope=${value.scope}; observation_id=${value.observation_id}. Searches cached text at observation time, not the live page.`]
      : []),
    ...(value.outline_truncated === true || value.cache_text_truncated === true
      ? ['CACHED_TEXT_TRUNCATED: the searched cache is only a truncated prefix of the source text. Matches above (if any) may be incomplete, and non-matches do NOT prove absence in the uncached tail. Do not treat this search as a full-source scan; scan full source with webpage_execute (mode="page" DOM slices with top-level return, or mode="script" ops.fetch + section slicing).']
      : []),
    ...rows,
  ]
  if (value.matches.some(match => match.anchor === true)) {
    lines.push('Read-only anchors support webpage_snapshot(region_ref=...), webpage_snapshot(inspect_ref=...), or webpage_debug(action="screenshot"); click/fill/press fail with BROWSER_READ_ONLY_ANCHOR.')
  }
  if (value.matches.length === 0 && value.scope !== undefined && value.scope !== 'full') {
    lines.push(value.full_cache_available === true
      ? 'No match in this cached REGION does not mean absent elsewhere. A cached FULL-page outline is still available (no new full snapshot needed) — retry webpage_snapshot(query=..., scope="full"), or read another known region_ref.'
      : 'No match in this cached REGION does not mean absent elsewhere. Read another known region_ref, or take a full snapshot if its location is unknown.')
  }
  if (value.truncated) lines.push('More matches exist; raise limit or narrow the query.')
  if (value.cache_text_truncated) lines.push('cache_text_truncated=true; some source text exceeds the cache budget. A zero match does not prove absence in uncached text. Read a smaller source region, or use a bounded live read when the source cannot be split.')
  if (value.full_text && value.matches.some(match => match.text !== undefined || match.block !== undefined)) lines.push('Decode original_text_json escapes and preserve all whitespace; outline whitespace is flattened. When original_complete=true and sufficient, use it directly without execute.')
  lines.push('', UNTRUSTED_PAGE_CONTENT_NOTICE)
  return lines.join('\n')
}

function formatLocateOutput(value: LocateOutput): string {
  const visibility = value.in_viewport === undefined
    ? ''
    : value.in_viewport
      ? ' It is inside the viewport right now.'
      : ' It is OUTSIDE the viewport right now (the coordinates can be negative or beyond the viewport size).'
  const scrollFact = value.scroll_requested
    ? value.centered
      ? 'scroll=true was requested and the fresh measurement confirms the element is now centred in the viewport.'
      : value.in_viewport === true
        ? 'scroll=true was requested; the element is inside the viewport, though not centred (likely bounded by the top/bottom of a short page or scroll container). No further scroll retry is needed if it is already usable.'
        : 'scroll=true was requested, but the fresh measurement does NOT show the element in the viewport (the centring did NOT take effect; the scroll did NOT take effect; a minimized window reports a zero viewport and nothing can be scrolled). Do not treat the scroll as done; restore/scroll explicitly or re-check.'
    : 'The box was measured fresh at call time, WITHOUT scrolling the viewport (pass scroll=true to centre it first).'
  const occlusion = value.occluded === undefined ? '' : value.occluded
    ? ' The element centre is currently covered by another element.'
    : ' The element centre is currently not covered by another element.'
  return [
    `ref=${value.ref} is at x=${value.x} y=${value.y}, ${value.width}x${value.height} px in viewport `
    + `coordinates on session_id=${value.session_id}.${visibility}`,
    scrollFact + occlusion + ' It reflects the page as it is NOW, not the snapshot, and it is how you verify webpage_interact(action="scroll").',
    UNTRUSTED_PAGE_CONTENT_NOTICE,
  ].join('\n')
}

const FIND_MATCH_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ref: { type: 'string', required: true },
    role: { type: 'string', required: true },
    name: { type: 'string', required: true },
    line: { type: 'string', required: true },
    anchor: { type: 'boolean' },
  },
} as const

const FIND_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    session_id: { type: 'string', required: true },
    observation_id: { type: 'integer', required: true },
    scope: { type: 'string', required: true },
    matches: { type: 'array', required: true, items: FIND_MATCH_SCHEMA },
    truncated: { type: 'boolean', required: true },
  },
} as const

const LOCATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    ref: { type: 'string', required: true },
    x: { type: 'number', required: true },
    y: { type: 'number', required: true },
    width: { type: 'number', required: true },
    height: { type: 'number', required: true },
    centered: { type: 'boolean', required: true },
    scroll_requested: { type: 'boolean', required: true },
    in_viewport: { type: 'boolean' },
    occluded: { type: 'boolean' },
  },
} as const

export function registerFind(ctx: Context, cache: SnapshotCache, noticeTracker?: NoticeTracker): void {
  ctx.tools.register(defineTool({
    name: 'webpage_find',
    description:
      'Search cached outline/text (snapshot or view="content" first): full_text returns original text, read continues; heading anchor=true read-only (use region_ref); no cache: BROWSER_SNAPSHOT_REQUIRED.',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      query: { type: 'string', required: true, description: '子串或正则。' },
      regex: { type: 'boolean', description: '正则（默认false）。' },
      limit: { type: 'integer', description: '1–100（默认20）。' },
      scope: { type: 'string', enum: ['current', 'full'], description: '检索范围：current(默认最新快照)或full(保留的整页缓存)。' },
      full_text: { type: 'boolean', description: '返原文/完整代码块（每项≤4000字）。' },
      read: {
        type: 'object',
        additionalProperties: false,
        description: '仅full_text续读：observation_id、line、offset。',
        properties: {
          observation_id: { type: 'integer', required: true },
          line: { type: 'integer', required: true },
          offset: { type: 'integer', required: true },
        },
      },
    },
    output: {
      schema: FIND_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatFindOutput(value as FindOutput) }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      ctx.browser.assertHeld(args.session_id, callerOf(exec))
      const cached = cache.get(args.session_id)
      if (cached === undefined) {
        throw new BrowserError(
          `no snapshot is cached for session "${args.session_id}"; run webpage_snapshot first `
          + 'or webpage_navigate(view="content"), then webpage_snapshot(query=...) searches its cached text. '
          + 'The cache is dropped by navigation or release; '
          + 'a successful snapshot establishes a new cache, and a regional snapshot replaces its search scope',
          'BROWSER_SNAPSHOT_REQUIRED',
        )
      }
      const requestedScope = args.scope === 'full' ? 'full' : 'current'
      const target = requestedScope === 'full'
        ? (cached.region === undefined ? cached : cached.fullSnapshot)
        : cached
      if (target === undefined) {
        throw new BrowserError(
          cached.contentView === true
            ? `the cached observation for session "${args.session_id}" is a section-scoped read-only content view (${cached.region ?? 'content'}) without refs; omit scope to search it, or take a full webpage_snapshot / webpage_navigate(view="content") for a full-page cache`
            : `no full-page snapshot is cached for session "${args.session_id}"; run a full webpage_snapshot first, or omit scope to search the current cached region`,
          'BROWSER_SNAPSHOT_REQUIRED',
        )
      }
      if (args.read !== undefined && args.read.observation_id !== target.observationId) {
        throw new BrowserError('Cached observation changed; discard the old continuation and find the text again in the current scope. A new snapshot is not required.', 'BROWSER_OBSERVATION_CHANGED')
      }
      let matcher: (line: string) => boolean
      let excerptOf: (text: string) => string
      const around = (text: string, index: number): string => {
        const start = Math.max(0, index - 60)
        return `${start > 0 ? '…' : ''}${text.slice(start, start + 190)}`
      }
      if (args.regex === true) {
        let pattern: RegExp
        try {
          pattern = new RegExp(args.query, 'i')
        } catch (error: unknown) {
          throw new Error(`query is not a valid regular expression: ${(error as Error).message}`)
        }
        matcher = line => pattern.test(line)
        excerptOf = text => around(text, pattern.exec(text)?.index ?? 0)
      } else {
        const needle = normalizeWhitespace(args.query).toLowerCase()
        matcher = line => normalizeWhitespace(line).toLowerCase().includes(needle)
        excerptOf = text => {
          const normalized = normalizeWhitespace(text)
          return around(normalized, normalized.toLowerCase().indexOf(needle))
        }
      }
      const limit = normalizeFindLimit(args.limit)
      const fullText = args.full_text === true
      const candidates = searchOutline(target, matcher, limit + 1, fullText, excerptOf, args.read?.line)
      if (args.read !== undefined && candidates.length === 0) throw new BrowserError('read.line does not match this query in the cached observation; find the target again.', 'BROWSER_INVALID_PARAMS')
      const matches = fullText ? pageFindText(candidates.slice(0, limit), args.read?.offset) : candidates.slice(0, limit)
      if (fullText && target.fullTexts === undefined) {
        const hasText = matches.some(match => match.text !== undefined || match.block !== undefined)
        if (!hasText) {
          throw new BrowserError(
            'full_text was requested, but the cached snapshot carries no full text — take a fresh '
            + 'webpage_snapshot, then find again with full_text=true',
            'BROWSER_SNAPSHOT_REQUIRED',
          )
        }
      }
      return {
        session_id: args.session_id,
        observation_id: target.observationId,
        scope: target.region ?? (target.contentView === true ? 'content' : 'full'),
        matches,
        truncated: candidates.length > limit,
        ...target.truncated ? { outline_truncated: true } : {},
        ...(target.fullTexts?.some(read => read.sourceTruncated === true) === true || target.textBlocks?.some(read => read.sourceTruncated === true) === true) ? { cache_text_truncated: true } : {},
        ...fullText ? { full_text: true } : {},
        ...(target.region !== undefined && cached.fullSnapshot !== undefined) ? { full_cache_available: true } : {},
        ...(requestedScope === 'full' && cached.region !== undefined && target === cached.fullSnapshot) ? { used_retained_full: true } : {},
        ...target.contentView === true ? { content_view: true } : {},
        ...(target.contentView === true && target.truncated && target.headings !== undefined ? { heading_count: target.headings.length } : {}),
      } as never
    },
    presentCall: args => observeCall(`Find "${args.query}" in ${args.session_id}`, 'read', args.query),
  }, undefined, noticeTracker))
}

export function registerElement(ctx: Context, cache: SnapshotCache, noticeTracker?: NoticeTracker): void {
  ctx.tools.register(defineTool({
    name: 'webpage_element',
    description:
      'Locate a ref live: viewport x/y/width/height & in_viewport; scroll=false keeps viewport, scroll=true centres (±16px); highlight local outline; stale refs need fresh snapshot.',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: { type: 'string', required: true, description: 'Element ref.' },
      highlight: { type: 'boolean', description: 'Draw/clear outline.' },
      scroll: { type: 'boolean', description: 'Centre first (default false).' },
    },
    output: {
      schema: LOCATE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatLocateOutput(value as LocateOutput) }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const result = await ctx.browser.locate({
        sessionId: args.session_id,
        ref: args.ref,
        ...args.highlight !== undefined ? { highlight: args.highlight } : {},
        ...args.scroll !== undefined ? { scroll: args.scroll } : {},
      }, callerOf(exec), exec.signal)
      return {
        session_id: result.sessionId,
        ref: result.ref,
        x: result.x,
        y: result.y,
        width: result.width,
        height: result.height,
        centered: result.centered,
        scroll_requested: result.scrollRequested,
        ...result.inViewport !== undefined ? { in_viewport: result.inViewport } : {},
        ...result.occluded !== undefined ? { occluded: result.occluded } : {},
      }
    },
    presentCall: args => observeCall(`Inspect element ${args.ref} in ${args.session_id}`, 'read', args.ref),
  }, cache, noticeTracker))
}
