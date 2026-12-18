import { describe, expect, it } from 'vitest'
import {
  INCREMENTAL_FULL_EVERY,
  INCREMENTAL_MIN_SURVIVAL,
  type IncrementalUnit,
  projectIncremental,
  type IncrementalBaseline,
} from './incremental-snapshot.ts'

function unit(id: number, text: string, folded = false): IncrementalUnit {
  return {
    backendNodeId: id,
    semanticKey: `0\u0000${text}`,
    comparable: `0\u0000${text}\u0000${folded ? 'folded' : 'printed'}`,
    rendered: `- ${text} [ref=e${String(id)}]`,
    folded,
    ref: `e${String(id)}`,
    role: 'button',
    name: text,
  }
}

function input(units: readonly IncrementalUnit[], overrides: Record<string, unknown> = {}) {
  return {
    requested: true,
    forceFull: false,
    controlGeneration: 1,
    scope: 'full',
    maxLines: 800,
    documentPath: 'https://example.com/app',
    navigated: false,
    needsReobserve: false,
    truncated: false,
    units,
    outline: units.map(item => item.rendered).join('\n'),
    refs: units.map(item => ({ ref: item.ref ?? '', role: 'button', name: item.name ?? '' })),
    ...overrides,
  }
}

describe('projectIncremental', () => {
  it('值或属性变化算 changed，同名不足以判成未变', () => {
    const before = [unit(1, 'button "Save"'), unit(2, 'button "Save" value="1"')]
    const after = [unit(1, 'button "Save"'), unit(2, 'button "Save" value="2"')]
    const first = projectIncremental(undefined, input(before))
    expect(first.incrementalReason).toBe('no_baseline')
    const second = projectIncremental(first.baseline, input(after))
    expect(second.incrementalMode).toBe('diff')
    expect(second.changedLines).toBe(1)
    expect(second.unchangedLines).toBe(1)
    expect(second.outline).toContain('value="2"')
    expect(second.outline).not.toContain('value="1"')
    expect(second.refs.map(item => item.ref)).toEqual(['e2'])
    expect(second.searchRefs?.map(item => item.ref)).toEqual(['e1', 'e2'])
  })

  it('存活率低于 50% 时退回全量，不把重建说成小 diff', () => {
    expect(INCREMENTAL_MIN_SURVIVAL).toBe(0.5)
    const before = [unit(1, 'a'), unit(2, 'b'), unit(3, 'c'), unit(4, 'd')]
    const after = [unit(1, 'a'), unit(9, 'x'), unit(10, 'y'), unit(11, 'z')]
    const baseline = projectIncremental(undefined, input(before)).baseline
    const next = projectIncremental(baseline, input(after))
    expect(next.incrementalMode).toBe('full')
    expect(next.incrementalReason).toBe('low_survival')
    expect(next.outline).toContain('[ref=e9]')
    expect(next.searchRefs).toBeUndefined()
  })

  it('每 8 次增量请求强制再给全量', () => {
    expect(INCREMENTAL_FULL_EVERY).toBe(8)
    let baseline: IncrementalBaseline | undefined
    let diffs = 0
    const units = [unit(1, 'stable')]
    for (let step = 0; step < 8; step += 1) {
      const projected = projectIncremental(baseline, input(units))
      baseline = projected.baseline
      if (projected.incrementalMode === 'diff') diffs += 1
    }
    expect(diffs).toBe(7)
    const forced = projectIncremental(baseline, input(units))
    expect(forced.incrementalReason).toBe('step_limit')
    expect(forced.incrementalMode).toBe('full')
  })

  it('full:true 重置基线；不请求增量时不给模型加字段', () => {
    const units = [unit(1, 'a')]
    const armed = projectIncremental(undefined, input(units)).baseline
    const forced = projectIncremental(armed, input(units, { forceFull: true }))
    expect(forced.incrementalReason).toBe('forced_full')
    const quiet = projectIncremental(forced.baseline, input(units, { requested: false, forceFull: false }))
    expect(quiet.incrementalMode).toBeUndefined()
    expect(quiet.outline).toBe(units[0]?.rendered)
  })

  it('折叠状态变化单独出现，不并进 dropped', () => {
    const before = [unit(1, 'button "More"', true)]
    const after = [unit(1, 'button "More"', false)]
    const baseline = projectIncremental(undefined, input(before)).baseline
    const next = projectIncremental(baseline, input(after))
    expect(next.incrementalMode).toBe('diff')
    expect(next.droppedLines).toBe(0)
    expect(next.changedLines).toBe(1)
    expect(next.outline).not.toContain('(folded change)')
  })
})
