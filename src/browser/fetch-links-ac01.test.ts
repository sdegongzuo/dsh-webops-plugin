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

  it('HTML <base href="..."> 解析相对链接基准；忽略注释/script 与非 http(s) base；保留 ?rev=2/?rev=1（Step 0.5 #11）', () => {
    const html = '<html><head>'
      + '<!-- <base href="https://evil.test/comment/"> -->'
      + '<script>const fake = \'<base href="https://evil.test/script/">\'</script>'
      + '<base target="_blank">'
      + '<base href="https://example.test/docs/v2/">'
      + '</head><body>'
      + '<a href="guide">G</a>'
      + '<a href="page?rev=2">R2</a>'
      + '<a href="page?rev=1">R1</a>'
      + '</body></html>'
    const parsed = parseFetchBody(html, 'text/html', 'https://example.test/')
    expect(parsed.links.map(l => l.href)).toEqual([
      'https://example.test/docs/v2/guide',
      'https://example.test/docs/v2/page?rev=2',
      'https://example.test/docs/v2/page?rev=1',
    ])

    const jsBase = '<html><head><base href="javascript:alert(1)"></head><body><a href="guide">G</a></body></html>'
    expect(parseFetchBody(jsBase, 'text/html', 'https://example.test/').links.map(l => l.href))
      .toEqual(['https://example.test/guide'])
  })
})
