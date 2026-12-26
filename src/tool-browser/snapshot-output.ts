import { type SessionOutput, type PageChangedOutput, formatPageChanged, formatReboundRefs, REF_ITEM_SCHEMA, toPageChangedOutput } from './common-output.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE } from './config.ts'
import { type SnapshotCache, rememberSnapshot } from './snapshot-cache.ts'
import { MAX_SNAPSHOT_LINES, DEFAULT_SNAPSHOT_LIMITS } from '../browser-cdp/snapshot.ts'
import type { BrowserSnapshot } from '../browser/index.ts'
export interface SnapshotOutput extends SessionOutput {
  observation_id?: number
  scope?: string
  scope_reason?: string
  outline: string
  truncated: boolean
  outline_lines?: number
  dropped_elements?: number
  folded_repeats?: number
  deduped_lines?: number
  outside_region?: number
  tail_omitted_lines?: number
  tail_lines?: number
  scroll_top?: number
  refs: { ref: string; role: string; name: string; anchor?: boolean }[]
  takeover?: boolean
  challenge?: {
    state: string
    resolved: boolean
    kinds: string[]
    hint: string
  }
  page_changed?: PageChangedOutput
  rebound_refs?: { ref: string; role: string; name: string }[]
  view?: 'outline' | 'content'
  headings?: string[]
  total_chars?: number
  section?: string
  section_matched?: boolean
  root_tag?: 'main' | 'article' | 'body'
  outside_main_non_noise_chars?: number
  outside_main_regions?: string[]
  incremental_mode?: string
  incremental_reason?: string
  unchanged_lines?: number
  changed_lines?: number
  dropped_lines?: number
  dropped_refs?: string[]
  geometry?: { ref: string; x: number; y: number; width: number; height: number }[]
  preview?: {
    kind: 'outline' | 'content'
    shown_lines: number
    total_lines: number
    shown_chars: number
    total_chars: number
    source_truncated?: boolean
    controls_shown?: number
    controls_total?: number
    anchors_shown?: number
    anchors_total?: number
  }
  read?: {
    observation_id: number
    offset: number
    limit: number
    returned_chars: number
    total_chars: number
    source_truncated?: boolean
    source_total_chars?: number
    end_of_cached_text?: boolean
    next_offset?: number
    start_line?: number
    end_line?: number
    total_lines?: number
    next_start_line?: number
    kind: 'outline' | 'content'
  }
}

export function formatSnapshotOutput(snapshot: SnapshotOutput, currentFullSnapshotAttached = false): string {
  if (snapshot.read !== undefined) {
    const read = snapshot.read
    const header = [
      `${snapshot.url}`,
      snapshot.title.length > 0 ? `title: ${snapshot.title}` : 'title: (empty — the document sets no <title>, or it is still loading)',
      `session_id=${snapshot.session_id} (cached ${read.kind} read, observation_id=${String(read.observation_id)}, ${read.start_line !== undefined ? `lines=${String(read.start_line)}-${String(read.end_line)}/${String(read.total_lines)}` : `offset=${String(read.offset)}`}, returned_chars=${String(read.returned_chars)}, total_chars=${String(read.total_chars)})`,
      ...(snapshot.scope !== undefined ? [`scope=${snapshot.scope}`] : []),
      ...(snapshot.section !== undefined ? [`section=${snapshot.section} (matched=${String(snapshot.section_matched ?? false)})`] : []),
    ].join('\n')
    const body = snapshot.outline.length > 0 ? snapshot.outline : '(empty slice)'
    const notes = [
      read.next_start_line !== undefined
        ? `More cached lines remain. Continue with webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(read.observation_id)}, start_line:${String(read.next_start_line)}}}) — no browser call.`
      : read.next_offset !== undefined
        ? `More cached text remains. Continue with webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(read.observation_id)}, offset:${String(read.next_offset)}, limit:${String(read.limit)}}}) — no browser call; do not use webpage_execute to scrape the same text.`
        : `End of cached text for this observation.${read.source_truncated === true ? ' (This is the end of the cached prefix ONLY, not the end of the source text.)' : ''}`,
      ...(read.returned_chars === 0 && read.offset >= read.total_chars
        ? ['Requested offset is at or beyond cached_chars; returning an empty slice instead of an error.']
        : []),
      ...(read.source_truncated === true
        ? [
            `SOURCE_TRUNCATED: cache holds only ${String(read.total_chars)} of ${String(read.source_total_chars ?? snapshot.total_chars ?? read.total_chars)} source chars; the uncached source tail is NOT in cache and CANNOT be paged with offset.`,
            'Do not pass offsets derived from source total_chars past cached_chars. To read the remaining source, scan live DOM in bounded slices with webpage_execute mode="page" (must return JSON via top-level return) or mode="script" with ops.fetch + section slicing; a single oversized section cannot be paged past this cache prefix.',
          ]
        : []),
      'Read-only cache read: no browser command was dispatched; live refs and page state were not refreshed.',
      UNTRUSTED_PAGE_CONTENT_NOTICE,
    ]
    const next = read.next_start_line !== undefined
      ? `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(read.observation_id)}, start_line:${String(read.next_start_line)}}}) — no browser call.`
      : read.next_offset === undefined
      ? ''
      : `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(read.observation_id)}, offset:${String(read.next_offset)}, limit:${String(read.limit)}}}) — no browser call.`
    return `${header}\n\n${next.length > 0 ? `${next}\n\n` : ''}${body}\n\n${notes.join('\n')}`
  }
  if (snapshot.view === 'content') {
    const totalChars = snapshot.total_chars ?? snapshot.outline.length
    const headings = snapshot.headings ?? []
    const headerLines = [
      `${snapshot.url}`,
      snapshot.title.length > 0
        ? `title: ${snapshot.title}`
        : 'title: (empty — the document sets no <title>, or it is still loading)',
      `session_id=${snapshot.session_id} (view=content, ref epoch ${snapshot.epoch}, total_chars=${String(totalChars)}${snapshot.observation_id !== undefined ? `, observation_id=${String(snapshot.observation_id)}` : ''}${snapshot.truncated ? ', truncated=true' : ''})`,
      ...(snapshot.scope !== undefined ? [`scope=${snapshot.scope}`] : []),
      ...(snapshot.section !== undefined ? [`section=${snapshot.section} (matched=${String(snapshot.section_matched ?? false)})`] : []),
      ...(headings.length > 0
        ? [`headings (${String(headings.length)}): ${headings.slice(0, 20).join(' | ')}${headings.length > 20 ? ` | ... (+${String(headings.length - 20)} more)` : ''}`]
        : []),
    ]
    const warnings = [
      snapshot.challenge === undefined ? '' : snapshot.challenge.hint,
      snapshot.page_changed === undefined ? '' : formatPageChanged(snapshot.page_changed, currentFullSnapshotAttached),
    ].filter(entry => entry !== '')
    const body = snapshot.outline.length > 0 ? snapshot.outline : '(no readable content extracted from the main region)'
    const notes = [
      'Read-only content view (view="content"): existing refs were NOT modified or invalidated. Use default view="outline" when you need [ref=eN] controls to click or fill.',
      UNTRUSTED_PAGE_CONTENT_NOTICE,
    ]
    if ((snapshot.root_tag === 'main' || snapshot.root_tag === 'article') && (snapshot.outside_main_non_noise_chars ?? 0) > 0) {
      const regionList = snapshot.outside_main_regions !== undefined && snapshot.outside_main_regions.length > 0
        ? ` (${snapshot.outside_main_regions.join(', ')})`
        : ''
      notes.unshift(
        `Note: content extracted from <${snapshot.root_tag}>; ${String(snapshot.outside_main_non_noise_chars)} visible chars outside <${snapshot.root_tag}>${regionList} were excluded (nav/footer/aside ignored). Use outline view or webpage_execute to inspect page-level fields.`,
      )
    }
    const isTruncated = snapshot.truncated || snapshot.preview?.source_truncated === true
    const cachedChars = snapshot.preview !== undefined ? snapshot.preview.total_chars : snapshot.outline.length
    const canNarrowBySection = snapshot.section === undefined && headings.length > 1
    if (snapshot.preview !== undefined) {
      notes.unshift(
        `First-screen preview: showing ${String(snapshot.preview.shown_chars)} of ${String(snapshot.preview.total_chars)} ${isTruncated ? 'cached ' : ''}chars `
        + 'to keep this receipt small. '
        + (isTruncated
          ? 'Only the cached prefix is available for webpage_snapshot(query=...) and read continuation.'
          : 'The full content view is cached for webpage_snapshot(query=...) and read continuation'
            + (canNarrowBySection ? '; use section="<heading>" when calling webpage_navigate or webpage_snapshot for a narrower full section.' : '.'))
        + (snapshot.preview.total_lines > 300 && snapshot.observation_id !== undefined
          ? ` For a long document jump by line: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, start_line, end_line}}) (total_lines=${String(snapshot.preview.total_lines)}).`
          : ''),
      )
    }
    if (isTruncated) {
      notes.unshift(
        `Content was truncated (cache holds ${String(cachedChars)} of ${String(totalChars)} source chars). `
        + (snapshot.section !== undefined
          ? 'The requested section itself exceeds the content cache limit; its tail is NOT in cache and cannot be paged with offset past cached_chars. Use webpage_execute mode="page" on DOM slices (top-level return JSON) or mode="script" ops.fetch section slicing to read the rest.'
          : canNarrowBySection
            ? 'Pass section="<heading>" for a narrower section, or use webpage_execute mode="page" / mode="script" ops.fetch for text beyond the cached prefix.'
            : 'Use webpage_execute mode="page" (DOM slices with top-level return JSON) or mode="script" ops.fetch for text beyond the cached prefix.'),
      )
    }
    if (snapshot.section_matched === false) {
      notes.unshift(
        snapshot.observation_id !== undefined
          ? `Section miss did NOT overwrite the preserved cached observation (observation_id=${String(snapshot.observation_id)}); webpage_snapshot(read=...) and webpage_snapshot(query=...) still operate on that cached page text.`
          : 'Section miss was NOT cached, so subsequent query/read calls will not match this error message.',
      )
    }
    if (snapshot.takeover === true) {
      notes.unshift('NOTE: a human has DevTools open on this page; content may change at any moment.')
    }
    const header = headerLines.join('\n')
    const head = warnings.length === 0 ? header : `${header}\n\n${warnings.join('\n\n')}`
    const continuation = snapshot.observation_id === undefined
      ? ''
      : snapshot.preview !== undefined
        ? isTruncated
          ? `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, offset:${String(snapshot.preview.shown_chars)}, limit:4000}}) reads ONLY the cached prefix (${String(snapshot.preview.shown_chars)} of ${String(snapshot.preview.total_chars)} cached chars shown; uncached tail needs webpage_execute${canNarrowBySection ? ' or section' : ''}) — no browser call for this prefix.`
          : `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, offset:${String(snapshot.preview.shown_chars)}, limit:4000}}) reads the cached remainder (${String(snapshot.preview.shown_chars)} of ${String(snapshot.preview.total_chars)} chars shown) — no browser call; do not scrape the same text with webpage_execute.`
        : isTruncated
          ? `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, offset:0, limit:4000}}) pages ONLY the cached ${String(snapshot.outline.length)}-char prefix (uncached tail needs webpage_execute${canNarrowBySection ? ' or section' : ''}) — no browser call for this prefix.`
          : ''
    return `${head}\n\n${continuation.length > 0 ? `${continuation}\n\n` : ''}${body}\n\n${notes.join('\n')}`
  }
  const controls = snapshot.refs.filter(entry => entry.anchor !== true).length
  const anchors = snapshot.refs.length - controls
  const outlinePreview = snapshot.preview?.kind === 'outline' ? snapshot.preview : undefined
  const totalControls = outlinePreview?.controls_total ?? controls
  const totalAnchors = outlinePreview?.anchors_total ?? anchors
  const refSummary = outlinePreview === undefined
    ? `${controls} actionable controls, ${anchors} read-only anchors`
    : `${controls} of ${totalControls} actionable controls shown in preview, ${anchors} of ${totalAnchors} read-only anchors shown`
  const header = [
    `${snapshot.url}`,
    snapshot.title.length > 0
      ? `title: ${snapshot.title}`
      : 'title: (empty — the document sets no <title>, or it is still loading)',
    `session_id=${snapshot.session_id} (ref epoch ${snapshot.epoch}, ${refSummary})`,
    ...(snapshot.scope !== undefined ? [`scope=${snapshot.scope}; observation_id=${String(snapshot.observation_id)}`] : []),
    ...(snapshot.scope_reason !== undefined ? [`scope_reason=${snapshot.scope_reason}`] : []),
    ...(snapshot.tail_lines !== undefined ? [`tail_lines=${String(snapshot.tail_lines)}; tail_omitted_lines=${String(snapshot.tail_omitted_lines ?? 0)}`] : []),
    ...(snapshot.scroll_top !== undefined ? [`scroll_top=${String(snapshot.scroll_top)}`] : []),
  ].join('\n')
  const warnings = [
    snapshot.challenge === undefined ? '' : snapshot.challenge.hint,
    snapshot.page_changed === undefined ? '' : formatPageChanged(snapshot.page_changed, currentFullSnapshotAttached),
    snapshot.rebound_refs === undefined || snapshot.rebound_refs.length === 0
      ? ''
      : formatReboundRefs(snapshot.rebound_refs),
  ].filter(entry => entry !== '')
  const body = snapshot.outline.length > 0 ? snapshot.outline : '(the outline is empty — the page may still be loading)'
  const refRule = outlinePreview !== undefined && controls === 0 && totalControls > 0
    ? `No actionable controls appear in this first-screen preview; the full observation has ${String(totalControls)} actionable control(s). Use webpage_snapshot(query=...) to locate one, or request more outline lines with webpage_snapshot.`
    : controls === 0
    ? 'Actionable controls carry [ref=eN]; headings carry read-only [anchor=eN] (actions require a control ref, never a heading anchor; valid only for this epoch).'
    : currentFullSnapshotAttached
      ? `${String(controls)} control [ref=eN] are current; [anchor=eN] are read-only (actions require a control ref, never a heading anchor; valid only for this epoch). Use them directly.`
      : `${String(controls)} control [ref=eN]; [anchor=eN] are read-only (actions require a control ref, never a heading anchor; valid only for this epoch). Use known refs directly; if truncated, read more with webpage_snapshot(read={observation_id,start_line,end_line}) or narrow with region/section.`
  const notes = [
    refRule,
    UNTRUSTED_PAGE_CONTENT_NOTICE,
  ]
  if (snapshot.preview !== undefined) {
    const readHint = snapshot.observation_id === undefined
      ? ''
      : ` Cached full outline (observation_id=${String(snapshot.observation_id)}, ${String(snapshot.preview.total_chars)} chars) can be paged with webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, offset:0, limit:4000}}).`
      notes.unshift(
        `First-screen preview: showing ${String(snapshot.preview.shown_lines)} of ${String(snapshot.preview.total_lines)} outline lines `
        + `(${String(snapshot.preview.shown_chars)} of ${String(snapshot.preview.total_chars)} chars) to keep this receipt small. `
        + 'The full observation is cached: use webpage_snapshot(query=...) to search it, or read more with read={observation_id,start_line,end_line} / region.'
        + (snapshot.preview.total_lines > 300 && snapshot.observation_id !== undefined
          ? ` For a long page jump by line: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, start_line, end_line}}) (total_lines=${String(snapshot.preview.total_lines)}).`
          : '')
        + readHint
      + (snapshot.preview.source_truncated === true ? ' The underlying snapshot also reached its outline limit.' : ''),
    )
  }
  if (snapshot.truncated && outlinePreview === undefined) {
      const lines = snapshot.outline_lines === undefined ? '' : ` after ${String(snapshot.outline_lines)} lines`
      const dropped = snapshot.dropped_elements === undefined
        ? ''
        : ` ${String(snapshot.dropped_elements)} further element(s) were not emitted`
      notes.unshift(
        `The outline was truncated${lines};${dropped === '' ? '' : dropped} — the refs above cover only the emitted part. `
        + 'Read the cached outline by line with webpage_snapshot(read={observation_id,start_line,end_line}), '
        + 'or use webpage_snapshot(query=...) to search the emitted part.',
      )
  }
  if (snapshot.outside_region !== undefined) {
    notes.unshift(
      `${String(snapshot.outside_region)} referenceable outline item(s), including controls and read-only anchors, sit outside this region. `
      + 'Other known regions/refs remain usable; take a full snapshot only when the needed location is unknown.',
    )
  }
  if (snapshot.folded_repeats !== undefined) {
    notes.unshift(
      `${String(snapshot.folded_repeats)} repeated row(s) were folded. `
      + 'Nothing was lost; webpage_snapshot(query=...) lists every ref and section.',
    )
  }
  if (snapshot.deduped_lines !== undefined) {
    notes.unshift(
      `${String(snapshot.deduped_lines)} nested duplicate row(s) were not printed. `
      + 'Nothing was lost; the retained row keeps the name and any actionable ref.',
    )
  }
  if (controls === 0 && totalControls === 0 && snapshot.truncated !== true && outlinePreview?.source_truncated !== true) {
    notes.unshift(
      `${snapshot.scope !== undefined && snapshot.scope !== 'full' ? 'This region' : 'This page'} has NO actionable elements (no links, buttons, inputs or other controls in the outline), `
      + 'so there is nothing to click, fill or press here — ref-based tools have nothing to act on. '
      + 'You can still scroll without a ref, navigate elsewhere, or use webpage_execute.',
    )
  }
  if (snapshot.geometry !== undefined) {
    const boxes = snapshot.geometry.map(entry => `${entry.ref}@${String(Math.round(entry.x))},${String(Math.round(entry.y))} ${String(Math.round(entry.width))}x${String(Math.round(entry.height))}`)
    notes.unshift(`Geometry (viewport CSS px, up to 32 actionable refs): ${boxes.length > 0 ? boxes.join('; ') : '(none located)'}.`)
  }
  if (snapshot.takeover === true) {
    notes.unshift('NOTE: a human has DevTools open on this page; content may change at any moment.')
  }
  if (snapshot.scope === 'viewport') {
    notes.unshift(
      'VIEWPORT READ: CURRENT viewport (changes on scroll; may omit reply tail). Use region="tail" or a result-area region for the reply.',
    )
  }
  if (snapshot.incremental_mode === 'diff') {
    const dropped = snapshot.dropped_refs !== undefined && snapshot.dropped_refs.length > 0
      ? ` Dropped refs: ${snapshot.dropped_refs.join(', ')}.`
      : ''
    notes.unshift(
      `INCREMENTAL DIFF: changed=${String(snapshot.changed_lines ?? 0)}, dropped=${String(snapshot.dropped_lines ?? 0)}, `
      + `unchanged=${String(snapshot.unchanged_lines ?? 0)}. Unchanged lines are omitted; this snapshot advanced the ref epoch, so refs from the previous frame are now stale. Call with full: true before acting on an unchanged element.`
      + `${dropped} This is not a full outline. folded changes are marked separately from dropped_elements and truncated.`,
    )
  } else if (snapshot.incremental_mode === 'full') {
    notes.unshift(
      `INCREMENTAL FULL (${snapshot.incremental_reason ?? 'unspecified'}): complete outline. The diff baseline is reset. `
      + 'changed/dropped/unchanged are not reported on a full outline.',
    )
  }
  if (snapshot.scope === 'tail') {
    notes.unshift(
      `TAIL BOUNDED READ: last ${String(snapshot.tail_lines ?? 0)} outline lines (${String(snapshot.tail_omitted_lines ?? 0)} earlier lines omitted — that is NOT full-page truncation). `
      + 'Document tail, not a viewport: scrolling does not change which lines are read, and new reply text appends here. '
      + 'Bounded preview, not verbatim or complete text (text_complete=false); use webpage_snapshot(query=...) plus read for exact cached text, or region/full snapshot if absent.',
    )
    if (snapshot.truncated || snapshot.scope_reason === 'tail_source_truncated') {
      notes.unshift(
        'TAIL SOURCE TRUNCATED: the internal outline source still hit its depth/character budget, so the TRUE end of '
        + 'the document may be missing from this tail. dropped_elements here counts SOURCE nodes, not tail output rows; '
        + 'narrowing or increasing the tail budget will NOT recover them. Read a known result area with region '
        + 'or take a full snapshot, and report the reply as not verified.',
      )
    }
  }
  const head = warnings.length === 0 ? header : `${header}\n\n${warnings.join('\n\n')}`
  const continuation = snapshot.observation_id === undefined
    ? ''
    : outlinePreview !== undefined
      ? `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, offset:0, limit:4000}}) pages the cached full outline (${String(snapshot.preview?.total_chars ?? snapshot.outline.length)} chars) — no browser call; do not scrape the same text with webpage_execute.`
      : snapshot.truncated
        ? `NEXT: webpage_snapshot({session_id:"${snapshot.session_id}", read:{observation_id:${String(snapshot.observation_id)}, offset:0, limit:4000}}) pages the cached outline — no browser call; do not scrape the same text with webpage_execute.`
        : ''
  return `${head}\n\n${continuation.length > 0 ? `${continuation}\n\n` : ''}${body}\n\n${notes.join('\n')}`
}

/**
 * AC-14：同 owner 同 session_id 第二次起的快照尾部操作样板折叠。
 * 仅删通用重复指引（ref 规则说明、NEXT 长指引、首屏缓存续读套话），保留安全警告、截断事实、大纲正文与一行极简续读提示。
 */
export function collapseSnapshotTailBoilerplate(text: string): string {
  const outLines: string[] = []
  for (const line of text.split('\n')) {
    if (/^(?:No actionable controls appear in this first-screen preview;|Actionable controls carry \[ref=eN\];|[0-9]+ control \[ref=eN\])/u.test(line)) continue
    if (line.startsWith('NEXT: webpage_snapshot({session_id:')) continue
    if (line.startsWith('First-screen preview: showing ')) {
      const marker = 'to keep this receipt small.'
      const shortEnd = line.indexOf(marker)
      if (shortEnd > 0) {
        const cachedLabel = line.includes(' chars to keep this receipt small.')
          ? ' 完整正文已缓存，续读用 read/query。'
          : ' 完整大纲已缓存，续读用 read/query。'
        outLines.push(line.slice(0, shortEnd + marker.length) + cachedLabel)
        continue
      }
    }
    outLines.push(line)
  }
  const joined = outLines.join('\n').replace(/\n\n(\n)+/gu, '\n\n').trimEnd()
  return joined + '\n续读：webpage_snapshot(read={observation_id,...}) 或 query；refs 仅当前 epoch 有效。'
}

export const SNAPSHOT_BRIEF_SCHEMA = {
  type: 'object',
  additionalProperties: true,
} as const

const OPEN_OBJ = { type: 'object', additionalProperties: true } as const

export const SNAPSHOT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    url: { type: 'string', required: true },
    title: { type: 'string', required: true },
    epoch: { type: 'integer', required: true },
    dialog_generation: { type: 'integer' },
    dialog_type: { type: 'string' },
    quick_ref: { type: 'string' },
    observation_id: { type: 'integer' },
    scope: { type: 'string' },
    scope_reason: { type: 'string' },
    outline: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
    outline_lines: { type: 'integer' },
    dropped_elements: { type: 'integer' },
    folded_repeats: { type: 'integer' },
    deduped_lines: { type: 'integer' },
    outside_region: { type: 'integer' },
    tail_omitted_lines: { type: 'integer' },
    tail_lines: { type: 'integer' },
    scroll_top: { type: 'integer' },
    refs: { type: 'array', required: true, items: REF_ITEM_SCHEMA },
    takeover: { type: 'boolean' },
    challenge: OPEN_OBJ,
    page_changed: OPEN_OBJ,
    rebound_refs: { type: 'array', items: REF_ITEM_SCHEMA },
    incremental_mode: { type: 'string' },
    incremental_reason: { type: 'string' },
    unchanged_lines: { type: 'integer' },
    changed_lines: { type: 'integer' },
    dropped_lines: { type: 'integer' },
    dropped_refs: { type: 'array', items: { type: 'string' } },
    view: { type: 'string', enum: ['outline', 'content'] },
    headings: { type: 'array', items: { type: 'string' } },
    total_chars: { type: 'integer' },
    section: { type: 'string' },
    section_matched: { type: 'boolean' },
    root_tag: { type: 'string', enum: ['main', 'article', 'body'] },
    outside_main_non_noise_chars: { type: 'integer' },
    outside_main_regions: { type: 'array', items: { type: 'string' } },
    geometry: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ref: { type: 'string', required: true },
          x: { type: 'number', required: true },
          y: { type: 'number', required: true },
          width: { type: 'number', required: true },
          height: { type: 'number', required: true },
        },
      },
    },
    preview: { type: 'object', additionalProperties: true },
    read: {
      type: 'object',
      additionalProperties: false,
      properties: {
        observation_id: { type: 'integer', required: true },
        offset: { type: 'integer', required: true },
        limit: { type: 'integer', required: true },
        returned_chars: { type: 'integer', required: true },
        total_chars: { type: 'integer', required: true },
        source_truncated: { type: 'boolean' },
        source_total_chars: { type: 'integer' },
        end_of_cached_text: { type: 'boolean' },
        next_offset: { type: 'integer' },
        start_line: { type: 'integer' },
        end_line: { type: 'integer' },
        total_lines: { type: 'integer' },
        next_start_line: { type: 'integer' },
        kind: { type: 'string', enum: ['outline', 'content'], required: true },
      },
    },
  },
} as const

export function toSnapshotOutput(observation: BrowserSnapshot): SnapshotOutput {
  return {
    session_id: observation.sessionId, url: observation.url, title: observation.title, epoch: observation.epoch,
    outline: observation.outline, truncated: observation.truncated, outline_lines: observation.outlineLines,
    ...observation.scope !== undefined ? { scope: observation.scope } : {},
    ...observation.scopeReason !== undefined ? { scope_reason: observation.scopeReason } : {},
    ...observation.view !== undefined ? { view: observation.view } : {},
    ...observation.headings !== undefined ? { headings: [...observation.headings] } : {},
    ...observation.totalChars !== undefined ? { total_chars: observation.totalChars } : {},
    ...observation.section !== undefined ? { section: observation.section } : {},
    ...observation.sectionMatched !== undefined ? { section_matched: observation.sectionMatched } : {},
    ...observation.rootTag !== undefined ? { root_tag: observation.rootTag } : {},
    ...observation.outsideMainNonNoiseChars !== undefined ? { outside_main_non_noise_chars: observation.outsideMainNonNoiseChars } : {},
    ...observation.outsideMainRegions !== undefined && observation.outsideMainRegions.length > 0 ? { outside_main_regions: [...observation.outsideMainRegions] } : {},
    ...observation.droppedElements !== undefined ? { dropped_elements: observation.droppedElements } : {},
    ...observation.foldedRepeats !== undefined ? { folded_repeats: observation.foldedRepeats } : {},
    ...observation.dedupedLines !== undefined ? { deduped_lines: observation.dedupedLines } : {},
    ...observation.outsideRegion !== undefined ? { outside_region: observation.outsideRegion } : {},
    ...observation.tailOmittedLines !== undefined ? { tail_omitted_lines: observation.tailOmittedLines } : {},
    ...observation.tailLines !== undefined ? { tail_lines: observation.tailLines } : {},
    ...observation.scrollTop !== undefined ? { scroll_top: Math.round(observation.scrollTop) } : {},
    refs: observation.refs.map(({ ref, role, name, anchor }) => ({ ref, role, name, ...anchor === true ? { anchor: true } : {} })),
    ...observation.takeover === true ? { takeover: true } : {},
    ...observation.challenge !== undefined ? {
      challenge: {
        state: observation.challenge.state,
        resolved: observation.challenge.resolved,
        kinds: [...observation.challenge.kinds],
        hint: observation.challenge.hint,
      },
    } : {},
    ...observation.pageChanged !== undefined ? { page_changed: toPageChangedOutput(observation.pageChanged) } : {},
    ...observation.reboundRefs !== undefined && observation.reboundRefs.length > 0
      ? { rebound_refs: observation.reboundRefs.map(({ ref, role, name }) => ({ ref, role, name })) } : {},
    ...observation.incrementalMode !== undefined ? {
      incremental_mode: observation.incrementalMode,
      ...observation.incrementalReason !== undefined ? { incremental_reason: observation.incrementalReason } : {},
      ...observation.unchangedLines !== undefined ? { unchanged_lines: observation.unchangedLines } : {},
      ...observation.changedLines !== undefined ? { changed_lines: observation.changedLines } : {},
      ...observation.droppedLines !== undefined ? { dropped_lines: observation.droppedLines } : {},
      ...observation.droppedRefs !== undefined ? { dropped_refs: [...observation.droppedRefs] } : {},
    } : {},
    ...observation.geometry !== undefined ? { geometry: observation.geometry.map(entry => ({ ...entry })) } : {},
  }
}

export function rememberBrowserSnapshot(cache: SnapshotCache, observation: BrowserSnapshot, scope = observation.scope ?? 'full'): SnapshotOutput {
  const output = toSnapshotOutput(observation)
  const cacheRefs = observation.searchRefs === undefined ? output : {
    ...output,
    refs: observation.searchRefs.map(({ ref, role, name, anchor }) => ({ ref, role, name, ...anchor === true ? { anchor: true } : {} })),
  }
  const cached = rememberSnapshot(cache, cacheRefs, observation.fullOutline ?? observation.outline, scope === 'full' ? undefined : scope, observation.fullTexts, observation.textBlocks)
  return { ...output, observation_id: cached.observationId, scope }
}

/**
 * 只读正文视图不产生 ref，但可写入只读文本查找缓存，避免 content 后 find 再补一次 snapshot。
 * 已有大纲缓存属于同一页面时保持其当前作用域不变（不覆盖既有 ref/查找缓存）。
 */
export function rememberContentSnapshot(cache: SnapshotCache, observation: BrowserSnapshot): SnapshotOutput {
  if (observation.view !== 'content') return rememberBrowserSnapshot(cache, observation)
  const output = toSnapshotOutput(observation)
  const existing = cache.get(observation.sessionId)
  // 只有整页正文视图才是全页缓存；section 正文视图仍带 region，不能冒充全页查找目标。
  const scope = observation.scope ?? (observation.section === undefined ? 'content' : `content:${observation.section}`)
  if (observation.sectionMatched === false) {
    // section 未命中绝不能覆盖已有缓存，也不能把 miss 报错文本写入缓存以免 query 自命中。
    const preserved = existing !== undefined && existing.contentView === true && existing.sectionMatched !== false
      && existing.url === output.url
    return preserved
      ? { ...output, observation_id: existing.observationId, scope }
      : { ...output, scope }
  }
  if (existing !== undefined && existing.contentView !== true) return output
  const lines = observation.outline.length === 0 ? [] : observation.outline.split('\n')
  const fullTexts = lines.map((text, line) => ({ line, text }))
  const region = observation.section === undefined && !scope.startsWith('content:') ? undefined : scope
  const cached = rememberSnapshot(cache, {
    session_id: observation.sessionId,
    epoch: observation.epoch,
    refs: [],
    truncated: observation.truncated,
    ...output.url !== undefined ? { url: output.url } : {},
    ...output.title !== undefined ? { title: output.title } : {},
    view: 'content',
    ...output.scope !== undefined ? { scope: output.scope } : {},
    ...output.scope_reason !== undefined ? { scopeReason: output.scope_reason } : {},
    ...output.headings !== undefined ? { headings: output.headings } : {},
    ...output.section !== undefined ? { section: output.section } : {},
    ...output.section_matched !== undefined ? { sectionMatched: output.section_matched } : {},
    ...output.total_chars !== undefined ? { totalChars: output.total_chars } : {},
  }, observation.outline, region, fullTexts)
  cached.contentView = true
  return { ...output, observation_id: cached.observationId, scope }
}

export const DEFAULT_PREVIEW_OUTLINE_LINES = 160
export const DEFAULT_PREVIEW_OUTLINE_CHARS = 8_000

export function resolveOutlinePreviewMaxChars(exec: unknown, defaultChars = DEFAULT_PREVIEW_OUTLINE_CHARS): number {
  const channelRaw = (exec as { maxInlineChars?: unknown } | null | undefined)?.maxInlineChars
  const channelBudget = typeof channelRaw === 'number' && Number.isFinite(channelRaw) && channelRaw >= 1_000
    ? Math.floor(channelRaw) - 500
    : undefined
  return channelBudget !== undefined
    ? Math.min(defaultChars, Math.max(1_000, channelBudget))
    : defaultChars
}

export function previewSnapshotOutput(
  snapshot: SnapshotOutput,
  options: { readonly maxLines?: number; readonly maxChars: number },
): SnapshotOutput {
  const maxChars = Math.max(0, Math.floor(options.maxChars))
  if (snapshot.view === 'content') {
    if (snapshot.outline.length <= maxChars) return snapshot
    const shown = snapshot.outline.slice(0, maxChars)
    return {
      ...snapshot,
      outline: shown,
      preview: {
        kind: 'content',
        shown_lines: shown.length === 0 ? 0 : shown.split('\n').length,
        total_lines: snapshot.outline.length === 0 ? 0 : snapshot.outline.split('\n').length,
        shown_chars: shown.length,
        total_chars: snapshot.outline.length,
        ...snapshot.truncated ? { source_truncated: true } : {},
      },
    }
  }
  const lines = snapshot.outline.length === 0 ? [] : snapshot.outline.split('\n')
  const shown: string[] = []
  let chars = 0
  const maxLines = Math.max(0, Math.floor(options.maxLines ?? lines.length))
  let clipped = false
  for (const line of lines) {
    if (shown.length >= maxLines) { clipped = true; break }
    const separator = shown.length > 0 ? 1 : 0
    const room = maxChars - chars - separator
    if (room <= 0) { clipped = true; break }
    if (line.length <= room) {
      shown.push(line)
      chars += separator + line.length
      continue
    }
    clipped = true
    break
  }
  if (!clipped && shown.length === lines.length) return snapshot
  const outline = shown.join('\n')
  const refIds = new Set<string>()
  for (const line of shown) {
    for (const match of line.matchAll(/\[(?:ref|anchor)=(e\d+)\]/gu)) refIds.add(match[1]!)
  }
  const shownRefs = snapshot.refs.filter(entry => refIds.has(entry.ref))
  const controlsTotal = snapshot.refs.filter(entry => entry.anchor !== true).length
  const anchorsTotal = snapshot.refs.length - controlsTotal
  const controlsShown = shownRefs.filter(entry => entry.anchor !== true).length
  return {
    ...snapshot,
    outline,
    refs: shownRefs,
    preview: {
      kind: 'outline',
      shown_lines: shown.length,
      total_lines: lines.length,
      shown_chars: outline.length,
      total_chars: snapshot.outline.length,
      ...snapshot.truncated ? { source_truncated: true } : {},
      controls_shown: controlsShown,
      controls_total: controlsTotal,
      anchors_shown: shownRefs.length - controlsShown,
      anchors_total: anchorsTotal,
    },
  }
}
