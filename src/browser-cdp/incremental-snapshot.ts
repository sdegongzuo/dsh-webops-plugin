import type { OutlineLine } from './snapshot.ts'

export const INCREMENTAL_MIN_SURVIVAL = 0.5

export const INCREMENTAL_FULL_EVERY = 8

export interface IncrementalUnit {
  readonly backendNodeId?: number
  readonly semanticKey: string
  readonly comparable: string
  readonly rendered: string
  readonly folded: boolean
  readonly ref?: string
  readonly role?: string
  readonly name?: string
}

export interface IncrementalBaseline {
  readonly controlGeneration: number
  readonly scope: string
  readonly maxLines: number
  readonly documentPath: string
  readonly step: number
  readonly truncated: boolean
  readonly units: readonly IncrementalUnit[]
}

export interface IncrementalUpdatedRef {
  readonly ref: string
  readonly previousRef: string
}

export interface IncrementalChange {
  readonly kind: 'updated' | 'added'
  readonly unit: IncrementalUnit
  readonly previousRef?: string
}

export interface IncrementalProjection {
  readonly baseline: IncrementalBaseline
  readonly outline: string
  readonly refs: readonly IncrementalRef[]
  readonly searchRefs?: readonly IncrementalRef[]
  readonly incrementalMode?: 'diff' | 'full'
  readonly incrementalReason?: IncrementalReason
  readonly unchangedLines?: number
  readonly changedLines?: number
  readonly droppedLines?: number
  readonly droppedRefs?: readonly string[]
  readonly updatedRefs?: readonly IncrementalUpdatedRef[]
  readonly addedRefs?: readonly string[]
}

export type IncrementalReason =
  | 'no_baseline'
  | 'forced_full'
  | 'handover'
  | 'navigation'
  | 'document_changed'
  | 'scope_changed'
  | 'budget_changed'
  | 'truncated'
  | 'step_limit'
  | 'low_survival'

interface IncrementalRef {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly anchor?: boolean
}

interface ProjectionInput {
  readonly requested: boolean
  readonly forceFull: boolean
  readonly controlGeneration: number
  readonly scope: string
  readonly maxLines: number
  readonly documentPath: string
  readonly navigated: boolean
  readonly needsReobserve: boolean
  readonly truncated: boolean
  readonly units: readonly IncrementalUnit[]
  readonly outline: string
  readonly overlayNotice?: string
  readonly refs: readonly IncrementalRef[]
}

export function unitsFromLines(
  lines: readonly OutlineLine[],
  refs: readonly IncrementalRef[],
  folded: boolean,
): IncrementalUnit[] {
  return lines.map(line => {
    const target = line.targetRow === undefined ? undefined : refs[line.targetRow]
    const indent = '  '.repeat(line.depth)
    const suffix = target === undefined ? '' : ` [${target.anchor === true ? 'anchor' : 'ref'}=${target.ref}]`
    const identity = `${String(line.depth)}\u0000${line.text}`
    return {
      ...line.backendNodeId !== undefined ? { backendNodeId: line.backendNodeId } : {},
      semanticKey: identity,
      comparable: `${identity}\u0000${folded ? 'folded' : 'printed'}`,
      rendered: `${indent}- ${line.text}${suffix}`,
      folded,
      ...target !== undefined ? { ref: target.ref, role: target.role, name: target.name } : {},
      ...target?.anchor === true ? { anchor: true } : {},
    }
  })
}

export function documentPathOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url
  }
}

export function projectIncremental(previous: IncrementalBaseline | undefined, input: ProjectionInput): IncrementalProjection {
  const stored = (step: number): IncrementalBaseline => ({
    controlGeneration: input.controlGeneration,
    scope: input.scope,
    maxLines: input.maxLines,
    documentPath: input.documentPath,
    step,
    truncated: input.truncated,
    units: input.units,
  })
  if (!input.requested && !input.forceFull) {
    return { baseline: stored(0), outline: input.outline, refs: input.refs }
  }
  const full = (reason: IncrementalReason): IncrementalProjection => ({
    baseline: stored(0),
    outline: input.outline,
    refs: input.refs,
    incrementalMode: 'full',
    incrementalReason: reason,
  })
  if (input.forceFull) return full('forced_full')
  if (previous === undefined) return full('no_baseline')
  if (input.needsReobserve || previous.controlGeneration !== input.controlGeneration) return full('handover')
  if (input.navigated) return full('navigation')
  if (previous.documentPath !== input.documentPath) return full('document_changed')
  if (previous.scope !== input.scope) return full('scope_changed')
  if (previous.maxLines !== input.maxLines) return full('budget_changed')
  if (previous.truncated || input.truncated) return full('truncated')
  if (previous.step + 1 >= INCREMENTAL_FULL_EVERY) return full('step_limit')

  const diff = diffUnits(previous.units, input.units)
  if (previous.units.length === 0 || diff.survival < INCREMENTAL_MIN_SURVIVAL) return full('low_survival')
  const changedRefs = new Set(diff.changed.flatMap(item => item.unit.ref === undefined ? [] : [item.unit.ref]))
  const updatedRefs = diff.changed.flatMap(item =>
    item.kind === 'updated' && item.unit.ref !== undefined && item.previousRef !== undefined
      ? [{ ref: item.unit.ref, previousRef: item.previousRef }]
      : []
  ).slice(0, 20)
  const addedRefs = diff.changed.flatMap(item =>
    item.kind === 'added' && item.unit.ref !== undefined ? [item.unit.ref] : []
  ).slice(0, 20)
  const droppedRefs = diff.dropped.flatMap(unit => unit.ref === undefined ? [] : [unit.ref]).slice(0, 20)
  const body = diff.changed.length === 0
    ? 'No outline line changes.'
    : diff.changed.map(renderChangeLine).join('\n')
  const droppedLine = diff.dropped.length === 0 ? '' : `\nDropped refs: ${droppedRefs.join(', ') || '(none listed)'}`
  return {
    baseline: stored(previous.step + 1),
    outline: `${input.overlayNotice !== undefined ? `${input.overlayNotice}\n` : ''}${body}${droppedLine}`,
    refs: input.refs.filter(ref => changedRefs.has(ref.ref)),
    searchRefs: input.refs,
    incrementalMode: 'diff',
    unchangedLines: diff.unchanged,
    changedLines: diff.changed.length,
    droppedLines: diff.dropped.length,
    ...droppedRefs.length > 0 ? { droppedRefs } : {},
    ...updatedRefs.length > 0 ? { updatedRefs } : {},
    ...addedRefs.length > 0 ? { addedRefs } : {},
  }
}

function renderChangeLine(change: IncrementalChange): string {
  const base = change.unit.folded ? `(folded change) ${change.unit.rendered}` : change.unit.rendered
  if (change.kind === 'added') return `${base} (added)`
  if (change.previousRef !== undefined && change.previousRef !== change.unit.ref) {
    return `${base} (updated from ref=${change.previousRef})`
  }
  return `${base} (updated)`
}

export function diffUnits(previous: readonly IncrementalUnit[], next: readonly IncrementalUnit[]): {
  changed: IncrementalChange[]
  dropped: IncrementalUnit[]
  unchanged: number
  survival: number
} {
  const nextById = new Map<number, number[]>()
  next.forEach((unit, index) => {
    if (unit.backendNodeId === undefined) return
    const hits = nextById.get(unit.backendNodeId) ?? []
    hits.push(index)
    nextById.set(unit.backendNodeId, hits)
  })
  const paired = new Map<number, IncrementalUnit>()
  const unmatchedPrev: number[] = []
  previous.forEach((unit, index) => {
    const hits = unit.backendNodeId === undefined ? undefined : nextById.get(unit.backendNodeId)
    const hit = hits?.length === 1 ? hits[0] : undefined
    if (hit === undefined || paired.has(hit)) {
      unmatchedPrev.push(index)
      return
    }
    paired.set(hit, unit)
  })
  const unmatchedNext = next.map((_unit, index) => index).filter(index => !paired.has(index))
  const prevByKey = group(unmatchedPrev, index => previous[index]?.semanticKey ?? '')
  const nextByKey = group(unmatchedNext, index => next[index]?.semanticKey ?? '')
  const dropped: IncrementalUnit[] = []
  const stillNext = new Set(unmatchedNext)
  for (const index of unmatchedPrev) {
    const key = previous[index]?.semanticKey ?? ''
    const prevHits = prevByKey.get(key) ?? []
    const nextHits = (nextByKey.get(key) ?? []).filter(hit => stillNext.has(hit))
    const hit = prevHits.length === 1 && nextHits.length === 1 ? nextHits[0] : undefined
    if (hit === undefined || previous[index] === undefined) {
      if (previous[index] !== undefined) dropped.push(previous[index])
      continue
    }
    stillNext.delete(hit)
    paired.set(hit, previous[index])
  }
  const changed: IncrementalChange[] = []
  let unchanged = 0
  next.forEach((unit, index) => {
    const prev = paired.get(index)
    if (prev === undefined) {
      changed.push({ kind: 'added', unit })
      return
    }
    if (prev.comparable === unit.comparable) unchanged += 1
    else changed.push({
      kind: 'updated',
      unit,
      ...prev.ref !== undefined ? { previousRef: prev.ref } : {},
    })
  })
  return {
    changed,
    dropped,
    unchanged,
    survival: previous.length === 0 ? 1 : paired.size / previous.length,
  }
}

function group(indexes: readonly number[], keyOf: (index: number) => string): Map<string, number[]> {
  const grouped = new Map<string, number[]>()
  for (const index of indexes) {
    const key = keyOf(index)
    const hits = grouped.get(key) ?? []
    hits.push(index)
    grouped.set(key, hits)
  }
  return grouped
}
