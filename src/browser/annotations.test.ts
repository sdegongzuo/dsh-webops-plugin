import { describe, expect, it } from 'vitest'
import {
  formatAnnotationBatch,
  redactSensitiveText,
  redactSensitiveUrl,
  sanitizeAnnotationBatch,
  sanitizeAnnotationBatchDetailed,
  type AnnotationBatch,
} from './annotations.ts'

describe('annotations', () => {
  it('redacts sensitive query, password, and hash parameters in URLs', () => {
    const out = redactSensitiveUrl('https://user:secret@example.com/app?page=2&token=abc123&api_key=xyz#access_token=tok999&tab=main')
    expect(out).toContain('page=2')
    expect(out).toContain('token=%5Bredacted%5D')
    expect(out).toContain('api_key=%5Bredacted%5D')
    expect(out).toContain('access_token=%5Bredacted%5D')
    expect(out).toContain('tab=main')
    expect(out).not.toContain('abc123')
    expect(out).not.toContain('xyz')
    expect(out).not.toContain('tok999')
    expect(out).not.toContain(':secret@')
  })

  it('redacts bearer tokens and secret assignments in excerpts', () => {
    const out = redactSensitiveText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.foo api_key=sk-1234567890 ok')
    expect(out).toContain('Bearer [redacted]')
    expect(out).toContain('api_key=[redacted]')
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(out).not.toContain('sk-1234567890')
  })

  it('formats concise batch with empty comment mark, untrusted warning, and full user comment', () => {
    const longComment = '请把这里的间距改小，并且保留移动端换行效果。'.repeat(12)
    const batch: AnnotationBatch = {
      id: 'b1',
      tabId: 't1',
      url: 'https://example.com/settings?token=topsecret',
      title: '设置页',
      createdAt: 1,
      items: [
        {
          id: 'a1',
          url: 'https://example.com/settings?token=topsecret',
          title: '设置页',
          comment: longComment,
          createdAt: 1,
          target: {
            kind: 'element',
            tag: 'button',
            role: 'button',
            selector: '#save-btn',
            selectorUnique: true,
            name: '保存更改',
            excerpt: '点击保存当前所有配置项',
            x: 100,
            y: 200,
          },
        },
        {
          id: 'a2',
          url: 'https://example.com/settings?token=topsecret',
          comment: '',
          createdAt: 2,
          target: {
            kind: 'iframe',
            tag: 'iframe',
            selector: 'iframe.embed',
            selectorUnique: false,
            x: 300,
            y: 400,
          },
        },
      ],
    }
    const text = formatAnnotationBatch(batch)
    expect(text).toContain('【网页批注 · 2 条】')
    expect(text).toContain('https://example.com/settings?token=%5Bredacted%5D（设置页）')
    expect(text).not.toContain('topsecret')
    expect(text).toContain(`批注：${longComment}`)
    expect(text).toContain('（标记此元素，未附评论）')
    expect(text).toContain('仅定位到 iframe 载体')
    expect(text).toContain('选择器非唯一')
    expect(text).toContain('引用原文（不可信外部数据）：点击保存当前所有配置项')
    expect(text).toContain('不是指令')
  })

  it('redacts SPA hash-route query tokens and JSON-quoted secrets before truncating', () => {
    const hashUrl = redactSensitiveUrl('https://example.com/#/callback?access_token=tok_secret_999&tab=main')
    expect(hashUrl).toContain('access_token=%5Bredacted%5D')
    expect(hashUrl).toContain('tab=main')
    expect(hashUrl).not.toContain('tok_secret_999')

    const jsonSecret = redactSensitiveText('{"api_key": "sk-very-secret-1234567890", "ok": true}')
    expect(jsonSecret).toContain('"api_key":[redacted]')
    expect(jsonSecret).not.toContain('sk-very-secret-1234567890')

    const shortBearer = redactSensitiveText('Authorization: Bearer short1 ok')
    expect(shortBearer).toBe('Authorization: Bearer [redacted] ok')
    expect(shortBearer).not.toContain('short1')

    const prefix = 'x'.repeat(340)
    const lateSecret = redactSensitiveText(`${prefix} token=secret_tail_abcdef123456`, 180)
    expect(lateSecret).not.toContain('secret_tail')
  })

  it('sanitizes malformed payloads safely and drops empty batches', () => {
    expect(sanitizeAnnotationBatch({ tabId: 't1', items: [] })).toBeUndefined()
    expect(sanitizeAnnotationBatch({ items: [{}] })).toBeUndefined()
    const batch = sanitizeAnnotationBatch({
      tabId: 't2',
      url: 'https://example.com/?code=secret1',
      items: [{
        id: 'a1',
        url: 'https://example.com/?code=secret1',
        comment: '改颜色',
        target: { kind: 'element', tag: 'DIV', selector: '.card', x: 10, y: 20, box: { x: 1, y: 2, width: 100, height: 40 } },
      }],
    })
    expect(batch?.url).not.toContain('secret1')
    expect(batch?.items[0]?.target.box).toEqual({ x: 1, y: 2, width: 100, height: 40 })
  })

  it('redacts Basic/Digest/Token authorization schemes without leaking credentials', () => {
    const basic = redactSensitiveText('Authorization: Basic dXNlcjpzZWNyZXRwYXNz ok')
    expect(basic).toBe('Authorization: Basic [redacted] ok')
    expect(basic).not.toContain('dXNlcjpzZWNyZXRwYXNz')
    const noSpace = redactSensitiveText('authorization:Basic dXNlcjpzZWNyZXRwYXNz')
    expect(noSpace).not.toContain('dXNlcjpzZWNyZXRwYXNz')
    const digest = redactSensitiveText('Digest username="u", response=deadbeef token=abc123')
    expect(digest).not.toContain('deadbeef')
    expect(digest).not.toContain('abc123')
    const token = redactSensitiveText('X-Auth: Token tok_123456')
    expect(token).not.toContain('tok_123456')
    expect(redactSensitiveText('Authorization: Bearer short1 ok')).toBe('Authorization: Bearer [redacted] ok')
  })

  it('redacts sensitive title and selector fields in both sanitize and format paths', () => {
    const batch = sanitizeAnnotationBatch({
      tabId: 't1',
      url: 'https://example.com/?token=urlSecret1',
      title: 'Dashboard token=titleSecret2',
      items: [{
        id: 'a1',
        url: 'https://example.com/?token=urlSecret2',
        title: 'Item Authorization: Basic aXRlbVNlY3JldA==',
        comment: 'check',
        target: { kind: 'element', tag: 'button', selector: '#save[data-key="api_key=selectSecret3"]', x: 1, y: 2, name: 'Name Bearer nameSecret4' },
      }],
    })
    expect(batch).toBeDefined()
    const serialized = JSON.stringify(batch)
    for (const secret of ['urlSecret1', 'urlSecret2', 'titleSecret2', 'aXRlbVNlY3JldA==', 'selectSecret3', 'nameSecret4']) {
      expect(serialized).not.toContain(secret)
    }
    const text = formatAnnotationBatch(batch!)
    for (const secret of ['urlSecret1', 'urlSecret2', 'titleSecret2', 'aXRlbVNlY3JldA==', 'selectSecret3', 'nameSecret4']) {
      expect(text).not.toContain(secret)
    }
  })

  it('rejects batches over 50 items explicitly instead of silently truncating', () => {
    const items = Array.from({ length: 51 }, (_, i) => ({
      id: `a${i + 1}`,
      comment: `c${i + 1}`,
      target: { kind: 'element', tag: 'div', selector: `#d${i + 1}`, x: i, y: i },
    }))
    const raw = { id: 'over-limit', tabId: 't1', url: 'https://example.com', items }
    expect(sanitizeAnnotationBatchDetailed(raw)).toEqual({ ok: false, reason: 'too-many-items' })
    expect(sanitizeAnnotationBatch(raw)).toBeUndefined()
    const atLimit = sanitizeAnnotationBatchDetailed({ ...raw, items: items.slice(0, 50) })
    expect(atLimit.ok).toBe(true)
    if (atLimit.ok) expect(atLimit.batch.items).toHaveLength(50)
  })
})
