import { describe, expect, it } from 'vitest'
import { parseFetchBody, parseSnapshotFetchBody } from './fetch-parse.ts'

describe('AC-01 links 绝对 URL、实体解码与去重契约', () => {
  it('L0 HTML：相对路径、&amp; 实体、无引号 href、重复导航链接与非 http 链接全部正确处理', () => {
    const dupNav = '<a href="/cat/list?a=1&amp;b=2">导航列表</a>'.repeat(600)
    const html = '<html><body>' + dupNav
      + '<a href=/books/detail/7?from=nav&id=1&amp;u=2>无引号链接</a>'
      + "<a href='/books/detail/8?x=1&y=2'>单引号</a>"
      + '<a href="https://other.test/abs">外链</a>'
      + '<a href="javascript:void(0)">js</a><a href="mailto:a@b.c">mail</a><a href="#top">top</a>'
      + '<a href="/cat/list?a=1&amp;b=2">导航列表</a>'
      + '</body></html>'
    const parsed = parseFetchBody(html, 'text/html; charset=utf-8', 'https://example.test/dir/page')
    const hrefs = parsed.links.map(l => l.href)
    // 600 条相同导航链接只占 1 个名额，后面新增的唯一链接不被挤出 500 上限。
    expect(hrefs.filter(h => h === 'https://example.test/cat/list?a=1&b=2')).toHaveLength(1)
    expect(hrefs).toContain('https://example.test/books/detail/7?from=nav&id=1&u=2')
    expect(hrefs).toContain('https://example.test/books/detail/8?x=1&y=2')
    expect(hrefs).toContain('https://other.test/abs')
    expect(hrefs.some(h => h.startsWith('javascript:') || h.startsWith('mailto:') || h.endsWith('#top'))).toBe(false)
    expect(parsed.links.length).toBe(4)
  })

  it('去重发生在 500 截断之前：前 500 个原始链接大量重复时仍保留后面的唯一链接', () => {
    const items: string[] = []
    for (let i = 0; i < 600; i++) items.push('<a href="/same">同链接</a>')
    for (let i = 0; i < 60; i++) items.push('<a href="/u/' + String(i) + '">唯一' + String(i) + '</a>')
    const parsed = parseFetchBody('<html><body>' + items.join('') + '</body></html>', 'text/html', 'https://example.test/')
    expect(parsed.links.length).toBe(61)
    expect(parsed.links.at(-1)?.href).toBe('https://example.test/u/59')
  })

  it('parseSnapshotFetchBody 使用 finalUrl 作为 baseUrl 解析相对 markdown 链接并去重；无 baseUrl 只留绝对 URL', () => {
    const md = '[详情A](/item/9?a=1&amp;b=2) 和 [详情B](https://example.test:8443/item/9?a=1&b=2)'
    const withBase = parseSnapshotFetchBody(md, undefined, 'https://example.test:8443/chapters/1')
    // 不同文本对应 href+'\n'+text 键不同，但均为绝对 URL；相同 href+text 的重复项会去重。
    const dup = parseSnapshotFetchBody(md + ' [详情A](/item/9?a=1&amp;b=2)', undefined, 'https://example.test:8443/chapters/1')
    expect(dup.links.length).toBe(withBase.links.length)
    expect(withBase.links[0]?.href).toBe('https://example.test:8443/item/9?a=1&b=2')
    expect(withBase.links.every(l => l.href.startsWith('https://'))).toBe(true)
    const noBase = parseSnapshotFetchBody('[rel](/rel/path) [abs](https://example.test/abs)', undefined, undefined)
    expect(noBase.links.map(l => l.href)).toEqual(['https://example.test/abs'])
  })
})
