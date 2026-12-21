import { describe, expect, it } from 'vitest'
import { formatMutationOutput, type MutationOutput } from './common-output.ts'

function base(overrides: Partial<MutationOutput>): MutationOutput {
  return {
    session_id: 's1', action: 'hold', epoch: 4, url: 'https://example.com/', title: 'Example', navigated: false,
    ...overrides,
  }
}

describe('新增输入原语的回执文案', () => {
  it('hold/tap/long-press/swipe 文案带时长与信任说明', () => {
    const hold = formatMutationOutput(base({ action: 'hold', pointer: { gesture: 'hold', dispatched: true, pointer_type: 'mouse', duration_ms: 500, button_state: 'up' } }))
    expect(hold).toContain('Mouse button was held for 500 ms')
    const tap = formatMutationOutput(base({ action: 'touch', pointer: { gesture: 'tap', dispatched: true, pointer_type: 'touch', touch_state: 'up' } }))
    expect(tap).toContain('Touch tap was sent')
    const longPress = formatMutationOutput(base({ action: 'touch', pointer: { gesture: 'long-press', dispatched: true, pointer_type: 'touch', duration_ms: 650, touch_state: 'up' } }))
    expect(longPress).toContain('Touch long-press was held for 650 ms')
    const swipe = formatMutationOutput(base({ action: 'touch', pointer: { gesture: 'swipe', dispatched: true, pointer_type: 'touch', steps: 9, duration_ms: 200, touch_state: 'up' } }))
    expect(swipe).toContain('Touch swipe path was sent in 9 steps over 200 ms')
  })

  it('未知触摸状态给出 STOP 提示；compose 说明 IME 信任边界', () => {
    const unknown = formatMutationOutput(base({ action: 'touch', pointer: { gesture: 'tap', dispatched: true, touch_state: 'unknown', stopped: 'interrupted' } }))
    expect(unknown).toContain('STOPPED: interrupted')
    expect(unknown).toContain('Touch point state is UNKNOWN')
    const compose = formatMutationOutput(base({ action: 'compose', input_kind: 'compose', composition: { candidate_steps: 3, outcome: 'committed' } }))
    expect(compose).toContain('compositionend is isTrusted=false')
    expect(compose).toContain('3 candidate step(s)')
    expect(compose).toContain('Verify the visible text')
    const cancelled = formatMutationOutput(base({ action: 'compose', input_kind: 'compose', composition: { candidate_steps: 2, outcome: 'cancelled' } }))
    expect(cancelled).toContain('cancelled after 2 candidate step(s)')
    expect(cancelled).toContain('target text was preserved')
    expect(cancelled).toContain('compositionend is isTrusted=false')
  })
})
