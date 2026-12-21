import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  buildContentDistillExpression,
  DEFAULT_CONTENT_MAX_CHARS,
  MAX_CONTENT_MAX_CHARS,
  parseContentDistillResult,
  resolveContentMaxChars,
  type ContentDistillOptions,
} from './page-content.ts'

interface FakeNode {
  nodeType: number
  tagName?: string
  nodeValue?: string
  attrs?: Record<string, string>
  childNodes: FakeNode[]
  children: FakeNode[]
  parentElement: FakeNode | null
  parentNode: FakeNode | null
  style?: { display?: string; visibility?: string; opacity?: string }
  readOnly?: boolean
  value?: string
  open?: boolean
  shadowRoot?: { textContent: string }
  textContent: string
  getAttribute?: (name: string) => string | null
  hasAttribute?: (name: string) => boolean
}

function txt(value: string): FakeNode {
  return {
    nodeType: 3,
    nodeValue: value,
    childNodes: [],
    children: [],
    parentElement: null,
    parentNode: null,
    get textContent() { return value },
  }
}

function el(
  tag: string,
  attrs: Record<string, string> = {},
  kids: (FakeNode | string)[] = [],
  extra: Partial<Pick<FakeNode, 'style' | 'readOnly' | 'value' | 'open' | 'shadowRoot'>> = {},
): FakeNode {
  const childNodes = kids.map(k => (typeof k === 'string' ? txt(k) : k))
  const children = childNodes.filter(c => c.nodeType === 1)
  const node: FakeNode = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    childNodes,
    children,
    parentElement: null,
    parentNode: null,
    ...extra,
    get textContent() {
      return childNodes.map(c => c.textContent).join('')
    },
    getAttribute(name: string) {
      return Object.hasOwn(attrs, name) ? attrs[name]! : null
    },
    hasAttribute(name: string) {
      return Object.hasOwn(attrs, name)
    },
  }
  for (const child of childNodes) {
    child.parentElement = node
    child.parentNode = node
  }
  return node
}

function runDistill(
  body: FakeNode,
  options?: ContentDistillOptions,
  url = 'https://example.org/org/repo',
) {
  const expr = buildContentDistillExpression(options)
  const raw = runInNewContext(expr, {
    document: { body, documentElement: body },
    location: { href: url },
    URL,
    getComputedStyle: (node: FakeNode) => ({
      display: node.style?.display ?? 'block',
      visibility: node.style?.visibility ?? 'visible',
      opacity: node.style?.opacity ?? '1',
    }),
  })
  return parseContentDistillResult(raw, options?.section)
}

describe('page-content 通用只读正文提取', () => {
  it('resolveContentMaxChars 夹紧默认值与上限', () => {
    expect(resolveContentMaxChars()).toBe(DEFAULT_CONTENT_MAX_CHARS)
    expect(resolveContentMaxChars(50)).toBe(200)
    expect(resolveContentMaxChars(999_999)).toBe(MAX_CONTENT_MAX_CHARS)
  })

  it('优先选 <main> 并剔除 <nav>/<footer>/<aside>/隐藏元素与空锚点', () => {
    const body = el('body', {}, [
      el('nav', {}, [el('a', { href: '/home' }, ['全局导航'])]),
      el('main', {}, [
        el('h1', {}, ['项目文档', el('a', { href: '#top', 'aria-label': 'Permalink' }, ['#'])]),
        el('p', {}, ['正文第一段。']),
        el('p', { hidden: '' }, ['隐藏段落']),
        el('p', { style: '' }, ['display none 段落'], { style: { display: 'none' } }),
        el('p', { 'aria-hidden': 'true' }, ['aria 隐藏段落']),
        el('script', {}, ['window.secret = 1']),
        el('aside', {}, ['侧栏噪声']),
        el('div', {}, ['主区普通 div 保留']),
        el('footer', {}, ['主区页脚噪声']),
      ]),
      el('footer', {}, ['全局页脚']),
    ])

    const result = runDistill(body)
    expect(result.text).toContain('# 项目文档')
    expect(result.text).toContain('正文第一段。')
    expect(result.text).toContain('主区普通 div 保留')
    expect(result.text).not.toContain('全局导航')
    expect(result.text).not.toContain('全局页脚')
    expect(result.text).not.toContain('主区页脚噪声')
    expect(result.text).not.toContain('侧栏噪声')
    expect(result.text).not.toContain('隐藏段落')
    expect(result.text).not.toContain('display none 段落')
    expect(result.text).not.toContain('aria 隐藏段落')
    expect(result.text).not.toContain('secret')
    expect(result.text).not.toContain('#top')
    expect(result.headings).toEqual(['# 项目文档'])
    expect(result.truncated).toBe(false)
  })

  it('保留 <time datetime> 与自定义时间元素（含 shadowRoot）的语义时间', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('p', {}, [
          '发布于 ',
          el('time', { datetime: '2026-12-17T11:51:53Z' }, ['5 days ago']),
        ]),
        el('p', {}, [
          '更新于 ',
          el('relative-time', { datetime: '2026-12-18T00:00:00Z' }, [], { shadowRoot: { textContent: '4 days ago' } }),
        ]),
        el('p', {}, [
          '仅属性 ',
          el('local-time', { datetime: '2026-12-19' }, []),
        ]),
      ]),
    ])

    const result = runDistill(body)
    expect(result.text).toContain('5 days ago [2026-12-17T11:51:53Z]')
    expect(result.text).toContain('4 days ago [2026-12-18T00:00:00Z]')
    expect(result.text).toContain('[2026-12-19]')
  })

  it('<pre><code> 完整保留换行与缩进，内联 <code> 用反引号包裹', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('p', {}, ['运行 ', el('code', {}, ['pnpm build']), ' 构建。']),
        el('pre', {}, [
          el('code', {}, ['function add(a, b) {\n  return a + b;\n}\n']),
        ]),
      ]),
    ])

    const result = runDistill(body)
    expect(result.text).toContain('`pnpm build`')
    expect(result.text).toContain('```\nfunction add(a, b) {\n  return a + b;\n}\n```')
  })

  it('提取只读代码编辑器 textarea[readonly]（忽略 opacity:0/sr-only）并去重虚拟化代码行容器', () => {
    const source = 'export function greet(name) {\n  const message = `Hello, ${name}!`;\n  return message;\n}\n'
    const body = el('body', {}, [
      el('main', {}, [
        el('div', { class: 'editor' }, [
          el('div', { class: 'sr-only', 'aria-hidden': 'true' }, [
            el('textarea', { readonly: '', class: 'sr-only' }, [], {
              readOnly: true,
              value: source,
              style: { opacity: '0' },
            }),
          ]),
          el('div', { class: 'virtual-lines' }, [
            el('div', {}, ['export function greet(name) {\n']),
            el('div', {}, ['  const message = `Hello, ${name}!`;\n']),
            el('div', {}, ['  return message;\n']),
            el('div', {}, ['}\n']),
          ]),
        ]),
        el('p', {}, ['文件下方说明保留。']),
      ]),
    ])

    const result = runDistill(body)
    const occurrences = result.text.split('export function greet(name)').length - 1
    expect(occurrences).toBe(1)
    expect(result.text).toContain('```\nexport function greet(name) {\n  const message = `Hello, ${name}!`;\n  return message;\n}\n```')
    expect(result.text).toContain('文件下方说明保留。')
  })

  it('display:none 祖先下的只读 textarea 不被提取', () => {
    const source = 'hidden source code that is longer than twenty chars\nline 2 here\n'
    const body = el('body', {}, [
      el('main', {}, [
        el('div', {}, [
          el('textarea', { readonly: '' }, [], { readOnly: true, value: source }),
        ], { style: { display: 'none' } }),
        el('p', {}, ['可见内容']),
      ]),
    ])
    const result = runDistill(body)
    expect(result.text).not.toContain('hidden source code')
    expect(result.text).toContain('可见内容')
  })

  it('<table> 渲染为紧凑 Markdown 行、保留同源相对链接与跨源完整 URL，并去重相邻重复列', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('table', {}, [
          el('tr', {}, [
            el('td', {}, ['']),
            el('td', {}, [el('a', { href: 'https://example.org/org/repo/blob/main/README.md' }, ['README.md'])]),
            el('td', {}, [el('a', { href: 'https://example.org/org/repo/blob/main/README.md' }, ['README.md'])]),
            el('td', {}, [el('a', { href: 'https://other.example/doc' }, ['外站'])]),
            el('td', {}, [el('time', { datetime: '2026-12-01' }, ['2 weeks ago'])]),
          ]),
        ]),
      ]),
    ])

    const result = runDistill(body)
    expect(result.text).toBe('| [README.md](/org/repo/blob/main/README.md) | [外站](https://other.example/doc) | 2 weeks ago [2026-12-01] |')
  })

  it('<details> 区分展开与折叠态：展开态输出子内容，折叠态只输出 summary', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('details', { open: '' }, [
          el('summary', {}, ['展开项']),
          el('ul', {}, [
            el('li', {}, [el('a', { href: '/dl/file.zip' }, ['file.zip'])]),
          ]),
        ], { open: true }),
        el('details', {}, [
          el('summary', {}, ['折叠项']),
          el('p', {}, ['不应倾倒的隐藏内容']),
        ], { open: false }),
      ]),
    ])

    const result = runDistill(body)
    expect(result.text).toContain('▾ [open] 展开项')
    expect(result.text).toContain('- [file.zip](/dl/file.zip)')
    expect(result.text).toContain('▸ [closed] 折叠项')
    expect(result.text).not.toContain('不应倾倒的隐藏内容')
  })

  it('section 筛选：命中提取至下一同级/更高级标题，未命中返回 sectionMatched=false 与全部标题', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('h1', {}, ['总标题']),
        el('p', {}, ['导言']),
        el('h2', {}, ['安装']),
        el('p', {}, ['安装步骤']),
        el('h2', {}, ['运行']),
        el('p', {}, ['运行说明']),
        el('h3', {}, ['调试']),
        el('p', {}, ['调试细节']),
        el('h2', {}, ['常见问题']),
        el('p', {}, ['FAQ 内容']),
      ]),
    ])

    const matched = runDistill(body, { section: '运行' })
    expect(matched.sectionMatched).toBe(true)
    expect(matched.section).toBe('运行')
    expect(matched.text).toContain('## 运行')
    expect(matched.text).toContain('### 调试')
    expect(matched.text).toContain('调试细节')
    expect(matched.text).not.toContain('安装步骤')
    expect(matched.text).not.toContain('FAQ 内容')
    expect(matched.headings).toEqual(['# 总标题', '## 安装', '## 运行', '### 调试', '## 常见问题'])

    const missed = runDistill(body, { section: '不存在的章节' })
    expect(missed.sectionMatched).toBe(false)
    expect(missed.text).toContain('did not match any heading')
    expect(missed.text).toContain('## 运行')
    expect(missed.text).toContain('## 常见问题')
  })

  it('超过 maxChars 时在换行边界截断并如实回报 totalChars 与 truncated', () => {
    const lines = Array.from({ length: 30 }, (_, i) => el('p', {}, [`这是第 ${String(i + 1)} 行长文本内容，用于验证截断边界与统计。`]))
    const body = el('body', {}, [el('main', {}, lines)])

    const full = runDistill(body)
    const truncated = runDistill(body, { maxChars: 260 })
    expect(truncated.truncated).toBe(true)
    expect(truncated.totalChars).toBe(full.totalChars)
    expect(truncated.totalChars).toBeGreaterThan(260)
    expect(truncated.text.length).toBeLessThanOrEqual(260)
  })

  it('自定义元素容器（如 <react-app>/<turbo-frame>）保留内部标题、表格、代码块与 section，并过滤旁置 permalink 锚点', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('turbo-frame', {}, [
          el('react-app', {}, [
            el('div', {}, [
              el('h2', {}, ['运行']),
              el('a', { href: '#运行', 'aria-label': 'Permalink: 运行' }, [el('svg', {}, ['icon'])]),
            ]),
            el('h3', {}, ['通过 npm 运行']),
            el('pre', {}, [el('code', {}, ['npx demo-cli web\n'])]),
            el('table', {}, [
              el('tbody', {}, [
                el('tr', {}, [
                  el('td', {}, [el('a', { href: '/org/repo/tree/main/pkg-a' }, ['pkg-a'])]),
                  el('td', {}, ['Directory']),
                ]),
              ]),
            ]),
            el('h2', {}, ['其他']),
            el('p', {}, ['无关段落']),
          ]),
        ]),
      ]),
    ])

    const full = runDistill(body)
    expect(full.headings).toEqual(['## 运行', '### 通过 npm 运行', '## 其他'])
    expect(full.text).toContain('## 运行')
    expect(full.text).toContain('```\nnpx demo-cli web\n```')
    expect(full.text).toContain('| [pkg-a](/org/repo/tree/main/pkg-a) | Directory |')
    expect(full.text).not.toContain('Permalink:')

    const sec = runDistill(body, { section: '运行' })
    expect(sec.sectionMatched).toBe(true)
    expect(sec.text).toContain('npx demo-cli web')
    expect(sec.text).not.toContain('无关段落')
  })
})
