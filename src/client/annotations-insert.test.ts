import { describe, expect, it, vi } from 'vitest'
import { insertAnnotationText } from './BrowserDock.tsx'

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

  it('appends at document end when caret is in the middle of existing draft', () => {
    const midCaret = vi.fn(() => ({ start: 2, end: 2, draftRev: 3 }))
    const insertText = vi.fn(() => true)
    expect(insertAnnotationText({ captureInsertion: midCaret, insertText }, '已有草稿', '批注文本')).toBe(true)
    expect(insertText).toHaveBeenCalledWith('\n\n批注文本', { start: 4, end: 4, draftRev: 3 })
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
})
