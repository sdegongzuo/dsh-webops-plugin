import { describe, expect, it, vi } from 'vitest'
import { draftDetectLength, insertAnnotationText, shouldIncludeUnowned } from './BrowserDock.tsx'

describe('insertAnnotationText', () => {
  it('prefers revision-guarded insertText over setDraft', () => {
    const captureInsertion = vi.fn(() => ({ start: 4, end: 4, draftRev: 2 }))
    const insertText = vi.fn(() => true)
    const setDraft = vi.fn()
    expect(insertAnnotationText({ captureInsertion, insertText, setDraft }, '已有草稿', '批注文本')).toBe(true)
    expect(insertText).toHaveBeenCalledWith('\n\n批注文本', { start: 4, end: 4, draftRev: 2 })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('refuses to overwrite active selection or fall back to destructive setDraft when insertText refuses', () => {
    const selected = vi.fn(() => ({ start: 0, end: 2, draftRev: 2 }))
    const insertText = vi.fn(() => true)
    const setDraft = vi.fn()
    expect(insertAnnotationText({ captureInsertion: selected, insertText, setDraft }, '已有草稿', '批注文本')).toBe(false)
    expect(insertText).not.toHaveBeenCalled()
    expect(setDraft).not.toHaveBeenCalled()

    const collapsed = vi.fn(() => ({ start: 4, end: 4, draftRev: 2 }))
    const refuseInsert = vi.fn(() => false)
    expect(insertAnnotationText({ captureInsertion: collapsed, insertText: refuseInsert, setDraft }, '已有草稿', '批注文本')).toBe(false)
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('appends at document end when caret is in the middle of pure-text draft, and falls back to collapsed raw span when chip length differs', () => {
    const midCaret = vi.fn(() => ({ start: 2, end: 2, draftRev: 3 }))
    const insertText = vi.fn(() => true)
    expect(insertAnnotationText({ captureInsertion: midCaret, insertText }, '已有草稿', '批注文本')).toBe(true)
    expect(insertText).toHaveBeenCalledWith('\n\n批注文本', { start: 4, end: 4, draftRev: 3 })

    const chipCaret = vi.fn(() => ({ start: 2, end: 2, draftRev: 4 }))
    const insertAfterChip = vi.fn((_text: string, span: unknown) => (span as { end: number }).end <= 2)
    expect(insertAnnotationText({ captureInsertion: chipCaret, insertText: insertAfterChip }, '@file.ts', '批注文本')).toBe(true)
    expect(insertAfterChip).toHaveBeenNthCalledWith(1, '\n\n批注文本', { start: 8, end: 8, draftRev: 4 })
    expect(insertAfterChip).toHaveBeenNthCalledWith(2, '\n\n批注文本', { start: 2, end: 2, draftRev: 4 })
  })

  it('falls back to setDraft only when insertText API is absent', () => {
    const setDraft = vi.fn()
    expect(insertAnnotationText({ setDraft }, '已有草稿', '批注文本')).toBe(true)
    expect(setDraft).toHaveBeenCalledWith('已有草稿\n\n批注文本')
  })

  it('ignores empty payloads safely', () => {
    const setDraft = vi.fn()
    expect(insertAnnotationText({ setDraft }, 'x', '   ')).toBe(false)
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('appends at the real detect end for drafts containing reference chips', () => {
    const draft = '@file.ts 你好'
    const occurrences = [{ offset: 0, length: 8 }]
    expect(draftDetectLength(draft, occurrences)).toBe(4)
    expect(draftDetectLength('plain', [])).toBe(5)
    expect(draftDetectLength(draft, [{ offset: 0, length: 999 }])).toBe(11)
    const midCaret = vi.fn(() => ({ start: 3, end: 3, draftRev: 5 }))
    const insertText = vi.fn((_text: string, span: unknown) => (span as { end: number }).end === 4)
    expect(insertAnnotationText({ captureInsertion: midCaret, insertText }, draft, '批注文本', 4)).toBe(true)
    expect(insertText).toHaveBeenCalledTimes(1)
    expect(insertText).toHaveBeenCalledWith('\n\n批注文本', { start: 4, end: 4, draftRev: 5 })
  })

  it('only lets the main non-embedded dock consume unowned annotations', () => {
    expect(shouldIncludeUnowned(undefined, null, false)).toBe(false)
    expect(shouldIncludeUnowned('   ', null, false)).toBe(false)
    expect(shouldIncludeUnowned('session-main', null, false)).toBe(true)
    expect(shouldIncludeUnowned('subagent-1', { address: {} }, false)).toBe(false)
    expect(shouldIncludeUnowned('session-main', null, true)).toBe(false)
  })
})
