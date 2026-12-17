/**
 * 同一目标连续没有进展时的提示。只计数证据够用的观察，不保存输入内容，也不拦截下一次调用。
 */

export interface StallNote {
  readonly progressed: boolean
  readonly evidence: 'sufficient' | 'insufficient'
}

export function noteStall(counts: Map<string, number>, key: string, note: StallNote): string | undefined {
  if (note.progressed) {
    counts.delete(key)
    return undefined
  }
  if (note.evidence !== 'sufficient') return undefined
  const count = (counts.get(key) ?? 0) + 1
  counts.set(key, count)
  if (count >= 3) return 'stall: the same target showed no progress three times. Change strategy. This is a hint, not a block.'
  if (count === 2) return 'stall: the same target showed no progress twice. Check a different signal before repeating. This is a hint, not a block.'
  return undefined
}
