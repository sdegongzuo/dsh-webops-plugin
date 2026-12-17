import { describe, expect, it } from 'vitest'
import { noteStall } from './stall-hint.ts'

describe('stall hint', () => {
  it('证据不足不计数，两次无进展才提示，进展会清零', () => {
    const counts = new Map<string, number>()
    expect(noteStall(counts, 'scroll', { progressed: false, evidence: 'insufficient' })).toBeUndefined()
    expect(noteStall(counts, 'scroll', { progressed: false, evidence: 'sufficient' })).toBeUndefined()
    expect(noteStall(counts, 'scroll', { progressed: false, evidence: 'sufficient' })).toContain('twice')
    expect(noteStall(counts, 'scroll', { progressed: true, evidence: 'sufficient' })).toBeUndefined()
    expect(noteStall(counts, 'scroll', { progressed: false, evidence: 'sufficient' })).toBeUndefined()
    expect(noteStall(counts, 'scroll', { progressed: false, evidence: 'sufficient' })).toContain('twice')
    expect(noteStall(counts, 'scroll', { progressed: false, evidence: 'sufficient' })).toContain('three times')
  })
})
