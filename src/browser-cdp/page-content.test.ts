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
  shadowRoot?: { textContent: string; nodeType?: number; host?: FakeNode; childNodes?: FakeNode[]; children?: FakeNode[] }
  assignedNodes?: (options?: { flatten?: boolean }) => FakeNode[]
  contentDocument?: { body?: FakeNode; documentElement?: FakeNode; title?: string; location?: { href: string } } | null
  contentWindow?: { location?: { href: string } }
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
  extra: Partial<Pick<FakeNode, 'style' | 'readOnly' | 'value' | 'open' | 'shadowRoot' | 'assignedNodes' | 'contentDocument' | 'contentWindow'>> = {},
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

  it('穿透开放 Shadow DOM（含嵌套与 <slot> 投影/默认内容），不重复遍历 light DOM 且尊重宿主隐藏（AC-32）', () => {
    const slotted = el('span', {}, ['投影文字'])
    const lightExtra = el('span', {}, ['未投影 light DOM'])
    const innerHost = el('inner-card', {}, [])
    const innerShadow = {
      nodeType: 11,
      host: innerHost,
      textContent: '嵌套阴影内容',
      childNodes: [el('p', {}, ['嵌套阴影内容'])],
      children: [] as FakeNode[],
    }
    innerShadow.children = innerShadow.childNodes
    for (const c of innerShadow.childNodes) c.parentNode = innerShadow as unknown as FakeNode
    innerHost.shadowRoot = innerShadow

    const usedSlot = el('slot', { name: 'body' }, [txt('默认被覆盖')], {
      assignedNodes: () => [slotted],
    })
    const fallbackSlot = el('slot', { name: 'empty' }, [el('p', {}, ['插槽默认内容'])], {
      assignedNodes: () => [],
    })
    const host = el('my-card', {}, [slotted, lightExtra])
    const shadow = {
      nodeType: 11,
      host,
      textContent: '',
      childNodes: [
        el('h2', {}, ['阴影标题']),
        usedSlot,
        fallbackSlot,
        innerHost,
      ],
      children: [] as FakeNode[],
    }
    shadow.children = shadow.childNodes
    for (const c of shadow.childNodes) c.parentNode = shadow as unknown as FakeNode
    host.shadowRoot = shadow

    const hiddenHost = el('hidden-card', {}, [], { style: { display: 'none' } })
    const hiddenShadow = {
      nodeType: 11,
      host: hiddenHost,
      textContent: '不应出现的隐藏阴影',
      childNodes: [el('textarea', { readonly: '' }, [], { readOnly: true, value: 'hidden shadow code longer than twenty characters' })],
      children: [] as FakeNode[],
    }
    hiddenShadow.children = hiddenShadow.childNodes
    for (const c of hiddenShadow.childNodes) c.parentNode = hiddenShadow as unknown as FakeNode
    hiddenHost.shadowRoot = hiddenShadow

    const body = el('body', {}, [el('main', {}, [host, hiddenHost])])
    const result = runDistill(body)
    expect(result.headings).toEqual(['## 阴影标题'])
    expect(result.text).toContain('投影文字')
    expect(result.text).toContain('插槽默认内容')
    expect(result.text).toContain('嵌套阴影内容')
    expect(result.text).not.toContain('默认被覆盖')
    expect(result.text).not.toContain('未投影 light DOM')
    expect(result.text).not.toContain('hidden shadow code')
    expect(result.text.split('投影文字').length - 1).toBe(1)
  })

  it('提取同源 iframe 正文（按 iframe origin 解析链接、跳过空 iframe、标记跨源 iframe、限制深度 3）（AC-32）', () => {
    const sameOriginDoc = {
      title: '内嵌文档',
      location: { href: 'https://example.org/sub/page.html' },
      body: el('body', {}, [
        el('h2', {}, ['框架标题']),
        el('p', {}, [el('a', { href: 'detail.html' }, ['相对链接'])]),
      ]),
    }
    const emptyDoc = {
      title: '空框架',
      location: { href: 'https://example.org/empty.html' },
      body: el('body', {}, [el('div', {}, ['   '])]),
    }
    const crossOriginFrame = el('iframe', { src: 'https://other.example/widget' })
    Object.defineProperty(crossOriginFrame, 'contentDocument', {
      get(): never { throw new Error('SecurityError') },
    })
    const blankFrame = el('iframe', { src: 'about:blank' }, [], { contentDocument: null })
    const jsFrame = el('iframe', { src: 'javascript:void(0)' }, [], { contentDocument: null })

    const deep4Doc = { body: el('body', {}, [el('p', {}, ['太深的内容'])]) }
    const deep3Doc = { body: el('body', {}, [el('p', {}, ['第三层内容']), el('iframe', { src: '/d4' }, [], { contentDocument: deep4Doc })]) }
    const deep2Doc = { body: el('body', {}, [el('p', {}, ['第二层内容']), el('iframe', { src: '/d3' }, [], { contentDocument: deep3Doc })]) }
    const deep1Doc = { body: el('body', {}, [el('p', {}, ['第一层内容']), el('iframe', { src: '/d2' }, [], { contentDocument: deep2Doc })]) }

    const body = el('body', {}, [
      el('main', {}, [
        el('iframe', { src: '/sub/page.html', title: '子面板' }, [], { contentDocument: sameOriginDoc }),
        el('iframe', { src: '/empty.html', title: '应静默' }, [], { contentDocument: emptyDoc }),
        crossOriginFrame,
        blankFrame,
        jsFrame,
        el('iframe', { src: '/d1', title: '嵌套测试' }, [], { contentDocument: deep1Doc }),
      ]),
    ])
    const result = runDistill(body)
    expect(result.text).toContain('[iframe: 子面板]')
    expect(result.text).toContain('## 框架标题')
    expect(result.text).toContain('[相对链接](/sub/detail.html)')
    expect(result.text).not.toContain('应静默')
    expect(result.text).toContain('[cross-origin iframe: https://other.example/widget]')
    expect(result.text).not.toContain('about:blank')
    expect(result.text).not.toContain('javascript:')
    expect(result.text).toContain('第一层内容')
    expect(result.text).toContain('第二层内容')
    expect(result.text).toContain('第三层内容')
    expect(result.text).not.toContain('太深的内容')
  })

  it('about:srcdoc iframe 继承父页 origin 解析相对链接，且 iframe 内标题不劫持后续父文档章节（AC-32）', () => {
    const srcdoc = {
      title: '内联预览',
      location: { href: 'about:srcdoc' },
      body: el('body', {}, [
        el('h2', {}, ['子框标题']),
        el('p', {}, [el('a', { href: '/docs/guide' }, ['指南链接'])]),
      ]),
    }
    const body = el('body', {}, [
      el('main', {}, [
        el('h1', {}, ['主章节']),
        el('iframe', { title: '内联预览' }, [], { contentDocument: srcdoc }),
        el('p', {}, ['父文档后续正文']),
        el('h1', {}, ['第二章节']),
        el('p', {}, ['第二章正文']),
      ]),
    ])
    const full = runDistill(body)
    expect(full.text).toContain('[指南链接](/docs/guide)')
    expect(full.text).not.toContain('null/docs/guide')
    const sec = runDistill(body, { section: '主章节' })
    expect(sec.sectionMatched).toBe(true)
    expect(sec.text).toContain('父文档后续正文')
    expect(sec.text).not.toContain('第二章正文')
  })

  it('section 未命中标题时兜底匹配 <dt> 定义项，并附带未命中提示', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('h2', {}, ['客户端错误响应']),
        el('dl', {}, [
          el('dt', {}, ['422 Unprocessable Entity']),
          el('dd', {}, ['请求格式正确，但语义错误。']),
          el('dt', {}, ['429 Too Many Requests']),
          el('dd', {}, ['发送了太多请求。']),
        ]),
      ]),
    ])
    const matched = runDistill(body, { section: '422' })
    expect(matched.sectionMatched).toBe(true)
    expect(matched.text).toContain('422 Unprocessable Entity')
    expect(matched.text).toContain('请求格式正确，但语义错误。')
    expect(matched.text).not.toContain('429 Too Many Requests')

    const missed = runDistill(body, { section: 'does-not-exist' })
    expect(missed.sectionMatched).toBe(false)
    expect(missed.text).toContain('Tip: omit section to read full content')
  })

  it('剥离代码块 Copy/复制 按钮并将前置语言标识或 class 合并进围栏', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('div', {}, [
          el('span', {}, ['js']),
          el('button', {}, ['复制']),
          el('pre', {}, [el('code', {}, ['Promise.all(iterable)'])])]),
        el('div', {}, [
          el('button', { 'aria-label': 'Copy code' }, ['Copy']),
          el('pre', {}, [el('code', { class: 'language-http' }, ['Cache-Control: no-cache'])])]),
      ]),
    ])
    const result = runDistill(body)
    expect(result.text).toContain('```js\nPromise.all(iterable)\n```')
    expect(result.text).toContain('```http\nCache-Control: no-cache\n```')
    expect(result.text).not.toMatch(/^复制$/m)
    expect(result.text).not.toMatch(/^Copy$/m)
  })

  it('剥离代码块前置 Shadow DOM / 独立 Copy 行并合并前置语言标签', () => {
    const body = el('body', {}, [
      el('main', {}, [
        el('div', {}, [
          el('span', {}, ['http']),
          el('div', {}, ['Copy']),
          el('pre', {}, ['Cache-Control: no-store']),
        ]),
      ]),
    ])
    const result = runDistill(body)
    expect(result.text).toContain('```http\nCache-Control: no-store\n```')
    expect(result.text).not.toMatch(/^Copy$/m)
  })

  it('报告正文根节点与 <main> 外可见非噪声区域元数据，不污染正文且排除 nav/footer/aside/隐藏节点', () => {
    const outside = el('body', {}, [
      el('header', {}, ['商品 Z9 ', el('b', {}, ['419 CNY']), ' 作者 林琪']),
      el('main', {}, [
        el('h1', {}, ['Z9 技术文章']),
        el('p', {}, ['北区 2026: 71']),
      ]),
      el('aside', {}, ['推荐商品 Z9 9 USD 作者 张平 审稿人 李林']),
    ])
    const outsideRes = runDistill(outside)
    expect(outsideRes.rootTag).toBe('main')
    expect(outsideRes.outsideMainNonNoiseChars).toBe('商品 Z9 419 CNY 作者 林琪'.length)
    expect(outsideRes.outsideMainRegions).toContain('header')
    expect(outsideRes.text).toContain('北区 2026: 71')
    expect(outsideRes.text).not.toContain('419 CNY')
    expect(outsideRes.text).not.toContain('9 USD')

    const inside = el('body', {}, [
      el('main', {}, [
        el('header', {}, ['商品 Z9 ', el('b', {}, ['419 CNY']), ' 作者 林琪']),
        el('h1', {}, ['Z9 技术文章']),
        el('p', {}, ['北区 2026: 71']),
      ]),
      el('aside', {}, ['推荐商品 Z9 9 USD 作者 张平 审稿人 李林']),
    ])
    const insideRes = runDistill(inside)
    expect(insideRes.rootTag).toBe('main')
    expect(insideRes.outsideMainNonNoiseChars).toBe(0)
    expect(insideRes.outsideMainRegions).toBeUndefined()
    expect(insideRes.text).toContain('419 CNY')
    expect(insideRes.text).not.toContain('9 USD')

    const absent = el('body', {}, [
      el('nav', {}, ['全局导航']),
      el('main', {}, [
        el('h1', {}, ['Z9 技术文章']),
        el('p', {}, ['北区 2026: 71']),
      ]),
      el('aside', {}, ['推荐商品 Z9 9 USD 作者 张平 审稿人 李林']),
      el('footer', {}, ['全局页脚']),
    ])
    const absentRes = runDistill(absent)
    expect(absentRes.rootTag).toBe('main')
    expect(absentRes.outsideMainNonNoiseChars).toBe(0)
    expect(absentRes.outsideMainRegions).toBeUndefined()
    expect(absentRes.text).not.toContain('9 USD')
    expect(absentRes.text).not.toContain('419 CNY')

    const noiseOnlyHeader = el('body', {}, [
      el('header', {}, [
        el('nav', {}, ['顶部导航']),
        el('span', { hidden: '' }, ['隐藏促销']),
        el('span', { 'aria-hidden': 'true' }, ['装饰文字']),
        el('span', {}, ['不可见文字'], { style: { display: 'none' } }),
      ]),
      el('main', {}, [el('p', {}, ['主区内容'])]),
    ])
    const noiseOnlyRes = runDistill(noiseOnlyHeader)
    expect(noiseOnlyRes.rootTag).toBe('main')
    expect(noiseOnlyRes.outsideMainNonNoiseChars).toBe(0)
    expect(noiseOnlyRes.outsideMainRegions).toBeUndefined()

    const mixedHeader = el('body', {}, [
      el('header', {}, [
        el('span', {}, ['顶部价格 419']),
        el('aside', {}, ['推荐栏 9 USD 张平 李林']),
      ]),
      el('main', {}, [el('p', {}, ['主区内容'])]),
    ])
    const mixedRes = runDistill(mixedHeader)
    expect(mixedRes.rootTag).toBe('main')
    expect(mixedRes.outsideMainNonNoiseChars).toBe('顶部价格 419'.length)
    expect(mixedRes.outsideMainRegions).toEqual(['header'])
    expect(mixedRes.text).not.toContain('9 USD')
    expect(mixedRes.text).not.toContain('张平')

    const fallbackBody = el('body', {}, [el('p', {}, ['无 main/article 回落 body'])])
    const bodyRes = runDistill(fallbackBody)
    expect(bodyRes.rootTag).toBe('body')
    expect(bodyRes.outsideMainNonNoiseChars).toBeUndefined()
    expect(bodyRes.outsideMainRegions).toBeUndefined()
  })

  it('对 Markdown 链接中的敏感 query/hash/userinfo 脱敏，并保留 page_token 与普通链接原样', () => {
    const marker = 'SYNTH_abc123def456'
    const body = el('body', {}, [
      el('main', {}, [
        el('p', {}, [
          el('a', { href: `/secret/api?token=${marker}&page_token=pg_next_7` }, ['接口链接']),
          ' ',
          el('a', { href: `https://user:${marker}@other.example/cb?api_key=${marker}&rev=2#/auth?access_token=${marker}&tab=1` }, ['外站链接']),
          ' ',
          el('a', { href: '/docs/list?page=1&page_token=pg_next_7&sort=asc' }, ['普通链接']),
          ' ',
          el('a', { href: `https://other.example/item?session_id=${marker}#id_token=${marker}` }, ['会话链接']),
        ]),
        el('iframe', { src: `https://cross.example/embed?token=${marker}&page_token=pg_next_7` }),
      ]),
    ])

    const res = runDistill(body)
    expect(res.text).not.toContain(marker)
    expect(res.text).toContain('[接口链接](/secret/api?token=%5Bredacted%5D&page_token=pg_next_7)')
    expect(res.text).toContain('[外站链接](https://user:redacted@other.example/cb?api_key=%5Bredacted%5D&rev=2#/auth?access_token=%5Bredacted%5D&tab=1)')
    expect(res.text).toContain('[普通链接](/docs/list?page=1&page_token=pg_next_7&sort=asc)')
    expect(res.text).toContain('[会话链接](https://other.example/item?session_id=%5Bredacted%5D#id_token=%5Bredacted%5D)')
    expect(res.text).toContain('cross.example/embed?token=%5Bredacted%5D&page_token=pg_next_7')
  })

  it('超长页面在截断边界前完成链接脱敏，避免泄露敏感值前缀', () => {
    const marker = 'SYNTH_998877665544'
    const body = el('body', {}, [
      el('main', {}, [
        el('p', {}, ['a'.repeat(190)]),
        el('p', {}, [el('a', { href: `/api?token=${marker}` }, ['link'])]),
      ]),
    ])
    const res = runDistill(body, { maxChars: 205 })
    expect(res.truncated).toBe(true)
    expect(res.text).not.toContain(marker)
    expect(res.text).not.toContain(marker.slice(0, 8))
  })
})
