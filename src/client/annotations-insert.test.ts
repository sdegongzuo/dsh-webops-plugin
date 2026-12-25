import { describe, expect, it, vi } from 'vitest'
import { insertAnnotationText } from './BrowserDock.tsx'

describe('insertAnnotationText', () => {
  it('prefers revision-guarded insertText over setDraft', () => {
    const captureInsertion = vi.fn(() => ({ start: 0, end: 0, draftRev: 2 }))
    const insertText = vi.fn(() => true)
    const setDraft = vi.fn()
    expect(insertAnnotationText({ captureInsertion, insertText, setDraft }, '已有草稿', '批注文本')).toBe(true)
    expect(insertText).toHaveBeenCalledWith('\n\n批注文本', { start: 0, end: 0, draftRev: 2 })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('falls back to appending via setDraft when insertText refuses', () => {
    const captureInsertion = vi.fn(() => ({ start: 0, end: 0, draftRev: 2 }))
    const insertText = vi.fn(() => false)
    const setDraft = vi.fn()
    expect(insertAnnotationText({ captureInsertion, insertText, setDraft }, '已有草稿', '批注文本')).toBe(true)
    expect(setDraft).toHaveBeenCalledWith('已有草稿\n\n批注文本')
  })

  it('ignores empty payloads safely', () => {
    const setDraft = vi.fn()
    expect(insertAnnotationText({ setDraft }, 'x', '   ')).toBe(false)
    expect(setDraft).not.toHaveBeenCalled()
  })
})
