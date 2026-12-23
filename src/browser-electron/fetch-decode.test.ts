import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { decodeFetchText, detectCharset } = createRequire(import.meta.url)('./fetch-decode.cjs') as {
  decodeFetchText: (buffer: Uint8Array, contentType: string) => string
  detectCharset: (contentType: string, buffer: Uint8Array) => string | undefined
}

describe('L0 fetch 字符集解码', () => {
  it('优先使用 Content-Type 中的 charset，gb2312/gbk 归一为超集 gb18030', () => {
    expect(detectCharset('text/html; charset=gbk', Buffer.from(''))).toBe('gb18030')
    expect(detectCharset('text/html; charset="GB2312"', Buffer.from(''))).toBe('gb18030')
    expect(detectCharset('application/json; charset=utf-8', Buffer.from(''))).toBe('utf-8')
  })

  it('响应头缺 charset 时从 HTML meta 标签嗅探（支持两种属性顺序）', () => {
    const html1 = Buffer.from('<head><meta charset="gbk"><title>x</title></head>', 'latin1')
    expect(detectCharset('text/html', html1)).toBe('gb18030')

    const html2 = Buffer.from('<head><meta http-equiv="Content-Type" content="text/html; charset=gb2312" /></head>', 'latin1')
    expect(detectCharset('text/html', html2)).toBe('gb18030')

    const html3 = Buffer.from('<head><meta content="text/html; charset=gbk" http-equiv="content-type"></head>', 'latin1')
    expect(detectCharset('text/html', html3)).toBe('gb18030')
  })

  it('实际正确解码 GBK 字节序列（不含替换符）且未知标签回退 UTF-8', () => {
    // 「顶点小说网」的 GBK/GB18030 字节编码
    const gbkBytes = Buffer.from([0xb6, 0xa5, 0xb5, 0xe3, 0xd0, 0xa1, 0xcb, 0xb5, 0xcd, 0xf8])
    const html = Buffer.concat([
      Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk"><title>', 'latin1'),
      gbkBytes,
      Buffer.from('</title>', 'latin1'),
    ])
    const decoded = decodeFetchText(html, 'text/html')
    expect(decoded).toContain('顶点小说网')
    expect(decoded).not.toContain('\uFFFD')

    const utf8Bytes = Buffer.from('顶点小说网', 'utf8')
    expect(decodeFetchText(utf8Bytes, 'text/html; charset=not-a-real-charset')).toBe('顶点小说网')
    expect(decodeFetchText(utf8Bytes, 'text/html')).toBe('顶点小说网')
  })
})
