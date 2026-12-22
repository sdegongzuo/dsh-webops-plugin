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
  }
}

export function formatSnapshotOutput(snapshot: SnapshotOutput, currentFullSnapshotAttached = false): string {
  if (snapshot.view === 'content') {
    const totalChars = snapshot.total_chars ?? snapshot.outline.length
    const headings = snapshot.headings ?? []
    const headerLines = [
      `${snapshot.url}`,
      snapshot.title.length > 0
        ? `title: ${snapshot.title}`
        : 'title: (empty — the document sets no <title>, or it is still loading)',
      `session_id=${snapshot.session_id} (view=content, ref epoch ${snapshot.epoch}, total_chars=${String(totalChars)}${snapshot.truncated ? ', truncated=true' : ''})`,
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
    if (snapshot.preview !== undefined) {
      notes.unshift(
        `First-screen preview: showing ${String(snapshot.preview.shown_chars)} of ${String(snapshot.preview.total_chars)} chars `
        + 'to keep this receipt small. The full content view is cached for webpage_find; use section="<heading>" when calling webpage_navigate or webpage_snapshot for a narrower full section.',
      )
    }
    if (snapshot.truncated && snapshot.preview === undefined) {
      notes.unshift(
        `Content was truncated (showing ${String(snapshot.outline.length)} of ${String(totalChars)} chars). `
        + 'Pass section="<heading>" to read a specific section without truncation.',
      )
    }
    if (snapshot.takeover === true) {
      notes.unshift('NOTE: a human has DevTools open on this page; content may change at any moment.')
    }
    const header = headerLines.join('\n')
    const head = warnings.length === 0 ? header : `${header}\n\n${warnings.join('\n\n')}`
    return `${head}\n\n${body}\n\n${notes.join('\n')}`
  }
  const controls = snapshot.refs.filter(entry => entry.anchor !== true).length
  const anchors = snapshot.refs.length - controls
  const header = [
    `${snapshot.url}`,
    snapshot.title.length > 0
      ? `title: ${snapshot.title}`
      : 'title: (empty — the document sets no <title>, or it is still loading)',
    `session_id=${snapshot.session_id} (ref epoch ${snapshot.epoch}, ${controls} actionable controls, ${anchors} read-only anchors)`,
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
  const refRule = controls === 0
    ? 'Actionable controls carry [ref=eN]; headings carry read-only [anchor=eN] (actions require a control ref, never a heading anchor; valid only for this epoch).'
    : currentFullSnapshotAttached
      ? `${String(controls)} control [ref=eN] are current; [anchor=eN] are read-only (actions require a control ref, never a heading anchor; valid only for this epoch). Use them directly.`
      : `${String(controls)} control [ref=eN]; [anchor=eN] are read-only (actions require a control ref, never a heading anchor; valid only for this epoch). Use known refs directly; raise max_lines (${String(DEFAULT_SNAPSHOT_LIMITS.maxLines)}) only if truncated.`
  const notes = [
    refRule,
    UNTRUSTED_PAGE_CONTENT_NOTICE,
  ]
  if (snapshot.preview !== undefined) {
    notes.unshift(
      `First-screen preview: showing ${String(snapshot.preview.shown_lines)} of ${String(snapshot.preview.total_lines)} outline lines `
      + `(${String(snapshot.preview.shown_chars)} of ${String(snapshot.preview.total_chars)} chars) to keep this receipt small. `
      + 'The full observation is cached: use webpage_find to search it, or webpage_snapshot(max_lines, region_ref) for more outline lines.'
      + (snapshot.preview.source_truncated === true ? ' The underlying snapshot also reached its outline limit.' : ''),
    )
  }
  if (snapshot.truncated) {
    if (snapshot.preview === undefined) {
      const lines = snapshot.outline_lines === undefined ? '' : ` after ${String(snapshot.outline_lines)} lines`
      const dropped = snapshot.dropped_elements === undefined
        ? ''
        : ` ${String(snapshot.dropped_elements)} further element(s) were not emitted`
      notes.unshift(
        `The outline was truncated${lines};${dropped === '' ? '' : dropped} — the refs above cover only the emitted part. `
        + `Re-run webpage_snapshot with a larger max_lines (up to ${String(MAX_SNAPSHOT_LINES)}) if you need the rest, `
        + 'or use webpage_find to search the part that was emitted.',
      )
    }
  }
  if (snapshot.outside_region !== undefined) {
    notes.unshift(
      `${String(snapshot.outside_region)} referenceable outline item(s), including controls and read-only anchors, sit outside this region. `
      + 'Other known region_refs remain usable; take a full snapshot only when the needed location is unknown.',
    )
  }
  if (snapshot.folded_repeats !== undefined) {
    notes.unshift(
      `${String(snapshot.folded_repeats)} repeated row(s) were folded. `
      + 'Nothing was lost; webpage_find lists every ref and section.',
    )
  }
  if (snapshot.deduped_lines !== undefined) {
    notes.unshift(
      `${String(snapshot.deduped_lines)} nested duplicate row(s) were not printed. `
      + 'Nothing was lost; the retained row keeps the name and any actionable ref.',
    )
  }
  if (controls === 0) {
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
      'VIEWPORT READ: CURRENT viewport (changes on scroll; may omit reply tail). Use region_tail=true or a result-area region_ref for the reply.',
    )
  }
  if (snapshot.incremental_mode === 'diff') {
    const dropped = snapshot.dropped_refs !== undefined && snapshot.dropped_refs.length > 0
      ? ` Dropped refs: ${snapshot.dropped_refs.join(', ')}.`
      : ''
    notes.unshift(
      `INCREMENTAL DIFF: changed=${String(snapshot.changed_lines ?? 0)}, dropped=${String(snapshot.dropped_lines ?? 0)}, `
      + `unchanged=${String(snapshot.unchanged_lines ?? 0)}. Unchanged lines are omitted and their refs stay valid for this epoch.`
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
      + 'Bounded preview, not verbatim or complete text (text_complete=false); use webpage_find(full_text=true) for exact text, or region_ref/full snapshot if absent.',
    )
    if (snapshot.truncated || snapshot.scope_reason === 'tail_source_truncated') {
      notes.unshift(
        'TAIL SOURCE TRUNCATED: the internal outline source still hit its depth/character budget, so the TRUE end of '
        + 'the document may be missing from this tail. dropped_elements here counts SOURCE nodes, not tail output rows; '
        + 'raising max_lines (the tail budget, 1-800) will NOT recover them. Read a known result area with region_ref '
        + 'or take a full snapshot with a larger max_lines, and report the reply as not verified.',
      )
    }
  }
  const head = warnings.length === 0 ? header : `${header}\n\n${warnings.join('\n\n')}`
  return `${head}\n\n${body}\n\n${notes.join('\n')}`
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
    unlocked_tools: { type: 'array', items: { type: 'string' } },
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
  if (existing !== undefined && existing.contentView !== true) return output
  const lines = observation.outline.length === 0 ? [] : observation.outline.split('\n')
  const fullTexts = lines.map((text, line) => ({ line, text }))
  const cached = rememberSnapshot(cache, {
    session_id: observation.sessionId,
    epoch: observation.epoch,
    refs: [],
    truncated: observation.truncated,
  }, observation.outline, observation.scope ?? 'content', fullTexts)
  cached.contentView = true
  return { ...output, observation_id: cached.observationId, scope: cached.region ?? 'content' }
}

export function previewSnapshotOutput(
  snapshot: SnapshotOutput,
  options: { readonly maxLines?: number; readonly maxChars: number },
): SnapshotOutput {
  if (snapshot.view === 'content') {
    if (snapshot.outline.length <= options.maxChars) return snapshot
    const shown = snapshot.outline.slice(0, options.maxChars)
    return {
      ...snapshot,
      outline: shown,
      truncated: true,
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
  const maxLines = options.maxLines ?? lines.length
  for (const line of lines) {
    if (shown.length >= maxLines || (shown.length > 0 && chars + line.length + 1 > options.maxChars)) break
    shown.push(line)
    chars += line.length + (shown.length > 1 ? 1 : 0)
    if (chars >= options.maxChars) break
  }
  if (shown.length === lines.length) return snapshot
  const outline = shown.join('\n')
  const refIds = new Set<string>()
  for (const line of shown) {
    for (const match of line.matchAll(/\[(?:ref|anchor)=(e\d+)\]/gu)) refIds.add(match[1]!)
  }
  return {
    ...snapshot,
    outline,
    refs: snapshot.refs.filter(entry => refIds.has(entry.ref)),
    truncated: true,
    outline_lines: shown.length,
    preview: {
      kind: 'outline',
      shown_lines: shown.length,
      total_lines: lines.length,
      shown_chars: outline.length,
      total_chars: snapshot.outline.length,
      ...snapshot.truncated ? { source_truncated: true } : {},
    },
  }
}
