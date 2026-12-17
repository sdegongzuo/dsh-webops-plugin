import { describe, expect, it } from 'vitest'
import { decideUpload, inspectUploadPath, judgeSavedBytes, saverFor, type UploadFileFact } from './file-transfer.ts'

const one = (name: string): UploadFileFact => ({ index: 0, name, kind: 'file' })

describe('file transfer', () => {
  it('直接文件控件和唯一 label 可以设置，歧义和无关联隐藏控件交给人', () => {
    expect(decideUpload({ kind: 'input', multiple: false, hidden: true }, [one('a.txt')])).toEqual({ action: 'set', names: ['a.txt'] })
    expect(decideUpload({ kind: 'label', multiple: true, labeledInputs: 1 }, [one('a.txt'), { index: 1, name: 'b.txt', kind: 'file' }]).action).toBe('set')
    const ambiguous = decideUpload({ kind: 'other', fileInputs: 2, hidden: true }, [one('a.txt')])
    const hidden = decideUpload({ kind: 'other', fileInputs: 1, hidden: true, labeledInputs: 0 }, [one('a.txt')])
    const tooMany = decideUpload({ kind: 'input', multiple: false }, [one('a.txt'), { index: 1, name: 'b.txt', kind: 'file' }])
    expect(ambiguous.action === 'human' && ambiguous.reason).toBe('ambiguous')
    expect(hidden.action === 'human' && hidden.reason).toBe('hidden_unassociated')
    expect(tooMany.action === 'human' && tooMany.reason).toBe('too_many')
  })

  it('只回文件名，相对路径和 UNC 不接受，页面不能提供路径', () => {
    expect(inspectUploadPath('C:\\docs\\报告.txt')).toEqual({ ok: true, name: '报告.txt' })
    expect(inspectUploadPath('docs\\a.txt').ok).toBe(false)
    expect(inspectUploadPath('\\\\server\\share\\a.txt').ok).toBe(false)
    const missing = decideUpload({ kind: 'input', multiple: false }, [{ index: 1, name: 'a.txt', kind: 'missing' }])
    const directory = decideUpload({ kind: 'input', multiple: false }, [{ index: 0, name: 'a.txt', kind: 'directory' }])
    expect(missing.action === 'human' && missing.reason).toBe('missing')
    expect(directory.action === 'human' && directory.reason).toBe('not_regular')
  })

  it('普通文件走浏览器保存，视频页不进这条通道', () => {
    expect(saverFor('https://lab/api/export?name=report.txt')).toBe('browser')
    expect(saverFor('https://lab/files/a.pdf')).toBe('browser')
    expect(saverFor('https://www.youtube.com/watch?v=abcdefghijk')).toBe('video')
    expect(saverFor('https://user:pass@lab/a.pdf')).toBe('reject')
  })

  it('空文件、缺失、登录页和长度不符都不是成功', () => {
    expect(judgeSavedBytes({ exists: false, size: 0 })).toBe('missing')
    expect(judgeSavedBytes({ exists: true, size: 0 })).toBe('empty')
    expect(judgeSavedBytes({ exists: true, size: 20, mime: 'text/html' })).toBe('error_page')
    expect(judgeSavedBytes({ exists: true, size: 4, expectedSize: 12 })).toBe('partial')
    expect(judgeSavedBytes({ exists: true, size: 12, expectedSize: 12, mime: 'text/plain' })).toBe('complete')
    expect(judgeSavedBytes({ exists: true, size: 12, mime: 'application/pdf' })).toBe('complete')
  })
})
