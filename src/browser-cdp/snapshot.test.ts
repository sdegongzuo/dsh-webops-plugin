import { describe, expect, it } from 'vitest'
import { boundsToBox, boxesIntersect, buildOutline, collectDatetimeByBackendId, countReferenceableRows, DEFAULT_SNAPSHOT_LIMITS, DEFAULT_TABLE_ROW_FOLD_THRESHOLD, DEFAULT_TAIL_LINES, filterAxTreeByBackendIds, MAX_SNAPSHOT_LINES, MAX_TAIL_LINES, renderOutline, resolveSnapshotLimits, sliceOutlineTail } from './snapshot.ts'
import type { AxNode, OutlineLine, SnapshotOutline } from './snapshot.ts'
import { RefRegistry } from './refs.ts'

function node(partial: Partial<AxNode> & { nodeId: string }): AxNode {
  return {
    ignored: false,
    ...partial,
  }
}

const PAGE: AxNode[] = [
  node({
    nodeId: '1',
    role: { value: 'RootWebArea' },
    name: { value: 'Sign in' },
    childIds: ['2'],
    backendDOMNodeId: 1,
  }),
  node({ nodeId: '2', role: { value: 'generic' }, childIds: ['3', '4', '5'], backendDOMNodeId: 2 }),
  node({ nodeId: '3', role: { value: 'heading' }, name: { value: 'Welcome back' }, properties: [{ name: 'level', value: { value: 1 } }], backendDOMNodeId: 3 }),
  node({ nodeId: '4', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 4 }),
  node({ nodeId: '5', role: { value: 'button' }, name: { value: 'Sign in' }, properties: [{ name: 'disabled', value: { value: true } }], backendDOMNodeId: 5 }),
]

describe('buildOutline', () => {
  it('drops transparent layout layers from the line budget but keeps their children', () => {
    const outline = buildOutline(PAGE)
    const text = outline.lines.map(line => line.text).join('\n')

    expect(text).toContain('heading "Welcome back" level=1')
    expect(text).toContain('textbox "Email"')
    expect(text).toContain('button "Sign in" disabled')
    expect(text).not.toContain('RootWebArea')
    expect(text).not.toContain('generic')
    expect(outline.lines.every(line => line.depth === 0)).toBe(true)
  })

  it('assigns fixed-length [REDACTED] placeholder to password textbox bullet masks and protected fields', () => {
    const outline = buildOutline([
      node({ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' }, childIds: ['2', '3'] }),
      node({ nodeId: '2', role: { value: 'textbox' }, name: { value: '密码' }, value: { value: '•'.repeat(18) }, childIds: ['2c'], backendDOMNodeId: 2 }),
      node({ nodeId: '2c', role: { value: 'StaticText' }, name: { value: '•'.repeat(18) } }),
      node({ nodeId: '3', role: { value: 'textbox' }, name: { value: 'Token' }, value: { value: 'abc' }, properties: [{ name: 'protected', value: { value: true } }], childIds: ['3c'], backendDOMNodeId: 3 }),
      node({ nodeId: '3c', role: { value: 'StaticText' }, name: { value: 'abc' } }),
    ])
    const text = outline.lines.map(line => line.text).join('\n')
    expect(text).toContain('textbox "密码" value="[REDACTED]"')
    expect(text).toContain('textbox "Token" value="[REDACTED]"')
    expect(text).not.toContain('•')
    expect(text).not.toContain('abc')
  })

  it('skips transparent and timestamp-like ancestors on the semanticKey path', () => {
    const outline = buildOutline([
      node({ nodeId: 'g', role: { value: 'generic' }, childIds: ['dyn'] }),
      node({ nodeId: 'dyn', role: { value: 'group' }, name: { value: '1710000000abc' }, childIds: ['b'] }),
      node({ nodeId: 'b', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 1 }),
    ])
    expect(outline.rows).toEqual([{ role: 'button', name: 'Go', backendNodeId: 1, ancestorPath: '' }])
  })

  it('分配交互 ref 与明确标记的只读标题锚点', () => {
    const outline = buildOutline(PAGE)
    expect(outline.rows).toEqual([
      { role: 'heading', name: 'Welcome back', backendNodeId: 3, ancestorPath: '', anchor: true },
      { role: 'textbox', name: 'Email', backendNodeId: 4, ancestorPath: '' },
      { role: 'button', name: 'Sign in', backendNodeId: 5, ancestorPath: '' },
    ])
  })

  it('skips an actionable element without a backend node id, because it is not addressable', () => {
    const outline = buildOutline([
      node({ nodeId: '1', role: { value: 'button' }, name: { value: 'Ghost' } }),
    ])
    expect(outline.rows).toEqual([])
    expect(outline.lines[0]?.text).toBe('button "Ghost"')
    expect(outline.lines[0]?.targetRow).toBeUndefined()
  })

  it('renders an unnamed actionable element without a name segment', () => {
    const outline = buildOutline([node({ nodeId: '1', role: { value: 'button' }, backendDOMNodeId: 9 })])
    expect(outline.lines[0]?.text).toBe('button')
  })

  it('将 implicitClickableIds 命中的透明节点提升为可点 button 并推导子树文本', () => {
    const tree: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['sku1', 'sku2'] }),
      node({ nodeId: 'sku1', role: { value: 'generic' }, backendDOMNodeId: 201, childIds: ['t1'] }),
      node({ nodeId: 't1', role: { value: 'StaticText' }, name: { value: '473.0ml' } }),
      node({ nodeId: 'sku2', role: { value: 'generic' }, backendDOMNodeId: 202, childIds: ['t2'] }),
      node({ nodeId: 't2', role: { value: 'StaticText' }, name: { value: '236.0ml' } }),
    ]
    const options = { implicitClickableIds: new Set([201]) }
    const outline = buildOutline(tree, DEFAULT_SNAPSHOT_LIMITS, options)
    expect(outline.rows).toEqual([
      { role: 'button', name: '473.0ml', backendNodeId: 201, ancestorPath: '' },
    ])
    expect(countReferenceableRows(tree, DEFAULT_SNAPSHOT_LIMITS, options)).toBe(1)
    expect(outline.lines.map(line => line.text)).toEqual([
      'button "473.0ml"',
      'text "236.0ml"',
    ])
  })

  it('允许提升 Chromium 标为 ignored=true 的无语义可点击 div 包装并穿透 ignored 中间层收集文字', () => {
    const tree: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['add'] }),
      node({ nodeId: 'add', ignored: true, role: { value: 'none' }, backendDOMNodeId: 301, childIds: ['mid'] }),
      node({ nodeId: 'mid', ignored: true, role: { value: 'generic' }, childIds: ['label'] }),
      node({ nodeId: 'label', role: { value: 'StaticText' }, name: { value: '加入购物车' } }),
    ]
    const options = { implicitClickableIds: new Set([301]) }
    const outline = buildOutline(tree, DEFAULT_SNAPSHOT_LIMITS, options)
    expect(outline.rows).toEqual([
      { role: 'button', name: '加入购物车', backendNodeId: 301, ancestorPath: '' },
    ])
    expect(countReferenceableRows(tree, DEFAULT_SNAPSHOT_LIMITS, options)).toBe(1)
    expect(outline.lines.map(line => line.text)).toEqual(['button "加入购物车"'])
  })

  it('将 implicitClickableIds 命中的图库卡片 listitem 提升为可点 button', () => {
    const tree: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['list'] }),
      node({ nodeId: 'list', role: { value: 'list' }, childIds: ['item1', 'item2'] }),
      node({
        nodeId: 'item1',
        role: { value: 'listitem' },
        backendDOMNodeId: 401,
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['t1'],
      }),
      node({ nodeId: 't1', role: { value: 'StaticText' }, name: { value: '图库素材 1' } }),
      node({ nodeId: 'item2', role: { value: 'listitem' }, backendDOMNodeId: 402, childIds: ['t2'] }),
      node({ nodeId: 't2', role: { value: 'StaticText' }, name: { value: '图库素材 2' } }),
    ]
    const options = { implicitClickableIds: new Set([401]) }
    const outline = buildOutline(tree, DEFAULT_SNAPSHOT_LIMITS, options)
    expect(outline.rows).toEqual([
      { role: 'button', name: '图库素材 1', backendNodeId: 401, ancestorPath: 'list' },
    ])
    expect(countReferenceableRows(tree, DEFAULT_SNAPSHOT_LIMITS, options)).toBe(1)
    expect(outline.lines.map(line => line.text)).toContain('button "图库素材 1"')
    expect(outline.lines.map(line => line.text).some(line => line.includes('level='))).toBe(false)
  })

  it('合并同父节点连续碎片化 StaticText 并过滤纯零宽字符噪声', () => {
    const tree: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['card', 'link1', 'after'] }),
      node({ nodeId: 'card', role: { value: 'generic' }, childIds: ['zw', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6'] }),
      node({ nodeId: 'zw', role: { value: 'StaticText' }, name: { value: '\u200b\u200b\u200b' } }),
      node({ nodeId: 'c1', role: { value: 'StaticText' }, name: { value: 'C' } }),
      node({ nodeId: 'c2', role: { value: 'StaticText' }, name: { value: 'e' } }),
      node({ nodeId: 'c3', role: { value: 'StaticText' }, name: { value: 'r' } }),
      node({ nodeId: 'c4', role: { value: 'StaticText' }, name: { value: 'a' } }),
      node({ nodeId: 'c5', role: { value: 'StaticText' }, name: { value: 'V' } }),
      node({ nodeId: 'c6', role: { value: 'StaticText' }, name: { value: 'e' } }),
      node({ nodeId: 'link1', role: { value: 'link' }, name: { value: 'Buy' }, backendDOMNodeId: 30 }),
      node({ nodeId: 'after', role: { value: 'StaticText' }, name: { value: '!' } }),
    ]
    const outline = buildOutline(tree)
    expect(outline.lines.map(line => line.text)).toEqual([
      'text "CeraVe"',
      'link "Buy"',
      'text "!"',
    ])
    expect(outline.dedupedLines).toBe(5)
  })

  it('renders a textbox value and drops structural nodes that carry nothing', () => {
    const outline = buildOutline([
      node({ nodeId: '1', role: { value: 'paragraph' } }),
      node({ nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'a@b.c' }, backendDOMNodeId: 3 }),
      node({ nodeId: '3', role: { value: 'StaticText' }, name: { value: 'Hello   world' } }),
    ])
    expect(outline.lines.map(line => line.text)).toEqual([
      'textbox "Email" value="a@b.c"',
      'text "Hello world"',
    ])
  })

  it('keeps a link URL, which is otherwise invisible in the outline', () => {
    const outline = buildOutline([
      node({
        nodeId: '1',
        role: { value: 'link' },
        name: { value: 'Docs' },
        properties: [{ name: 'url', value: { value: 'https://example.com/docs' } }],
        backendDOMNodeId: 1,
      }),
    ])
    expect(outline.lines[0]?.text).toBe('link "Docs" url=https://example.com/docs')
  })

  it('clips a runaway name instead of letting one aria-label blow up a line', () => {
    const outline = buildOutline(
      [node({ nodeId: '1', role: { value: 'button' }, name: { value: 'x'.repeat(500) }, backendDOMNodeId: 1 })],
      { ...DEFAULT_SNAPSHOT_LIMITS, maxTextLength: 10 },
    )
    expect(outline.lines[0]?.text).toBe('button "xxxxxxxxx…"')
  })

  it('stops at maxLines and flags the truncation', () => {
    const nodes: AxNode[] = Array.from({ length: 20 }, (_unused, index) =>
      node({ nodeId: String(index), role: { value: 'button' }, name: { value: `b${index}` }, backendDOMNodeId: index }))
    const outline = buildOutline(nodes, { ...DEFAULT_SNAPSHOT_LIMITS, maxLines: 3 })

    expect(outline.lines).toHaveLength(3)
    expect(outline.truncated).toBe(true)
    expect(outline.droppedElements).toBe(17)
  })

  it('stops descending at maxDepth and flags the truncation', () => {
    const nodes: AxNode[] = [
      node({ nodeId: '1', role: { value: 'list' }, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'list' }, childIds: ['3'] }),
      node({ nodeId: '3', role: { value: 'button' }, name: { value: 'deep' }, backendDOMNodeId: 3 }),
    ]
    const outline = buildOutline(nodes, { ...DEFAULT_SNAPSHOT_LIMITS, maxDepth: 0 })
    expect(outline.truncated).toBe(true)
  })

  it('does not loop forever on a cyclic tree', () => {
    const nodes: AxNode[] = [
      node({ nodeId: '1', role: { value: 'list' }, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'list' }, childIds: ['1'] }),
    ]
    expect(buildOutline(nodes).lines).toHaveLength(2)
  })

  it('keeps a semantic container even when it has no name', () => {
    const nodes: AxNode[] = [
      node({ nodeId: '1', role: { value: 'list' }, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'listitem' }, childIds: ['3'] }),
      node({ nodeId: '3', role: { value: 'StaticText' }, name: { value: 'One' } }),
    ]
    const outline = buildOutline(nodes)
    expect(outline.lines.map(line => `${'  '.repeat(line.depth)}${line.text}`)).toEqual([
      'list',
      '  listitem',
      '    text "One"',
    ])
    expect(outline.rows).toEqual([])
  })

  it('ignores child ids that are missing from the payload', () => {
    const nodes: AxNode[] = [node({ nodeId: '1', role: { value: 'list' }, childIds: ['nope'] })]
    expect(buildOutline(nodes).lines.map(line => line.text)).toEqual(['list'])
  })

  it('treats an ignored subtree as transparent rather than dropping it', () => {
    const nodes: AxNode[] = [
      node({ nodeId: '1', role: { value: 'generic' }, ignored: true, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'button' }, name: { value: 'Keep me' }, backendDOMNodeId: 2 }),
    ]
    const outline = buildOutline(nodes)
    expect(outline.lines.map(line => line.text)).toEqual(['button "Keep me"'])
    expect(outline.rows).toHaveLength(1)
  })

  it('produces nothing for an empty tree', () => {
    expect(buildOutline([])).toEqual({
      lines: [],
      unfoldedLines: [],
      rows: [],
      truncated: false,
      droppedElements: 0,
      foldedRepeats: 0,
      dedupedLines: 0,
    })
  })

  it('resolveSnapshotLimits: raises the character budget with the line budget, and clamps', () => {
    const raised = resolveSnapshotLimits(DEFAULT_SNAPSHOT_LIMITS, 2_000)
    expect(raised.maxLines).toBe(2_000)
    expect(raised.maxOutlineChars).toBeGreaterThanOrEqual(2_000 * 60)
    expect(raised.maxTextLength).toBe(DEFAULT_SNAPSHOT_LIMITS.maxTextLength)

    expect(resolveSnapshotLimits(DEFAULT_SNAPSHOT_LIMITS, 1e9).maxLines).toBe(MAX_SNAPSHOT_LINES)
    expect(resolveSnapshotLimits(DEFAULT_SNAPSHOT_LIMITS, 0).maxLines).toBe(1)
    expect(resolveSnapshotLimits(DEFAULT_SNAPSHOT_LIMITS, Number.NaN)).toBe(DEFAULT_SNAPSHOT_LIMITS)
    expect(resolveSnapshotLimits(DEFAULT_SNAPSHOT_LIMITS, undefined)).toBe(DEFAULT_SNAPSHOT_LIMITS)
  })

  it('resolveSnapshotLimits: 2000 lines of a long page really do come out', () => {
    const nodes: AxNode[] = Array.from({ length: 1_500 }, (_unused, index) =>
      node({ nodeId: String(index), role: { value: 'link' }, name: { value: `l${index}` }, backendDOMNodeId: index }))

    expect(buildOutline(nodes, DEFAULT_SNAPSHOT_LIMITS).truncated).toBe(true)
    const raised = buildOutline(nodes, resolveSnapshotLimits(DEFAULT_SNAPSHOT_LIMITS, 2_000))
    expect(raised.truncated).toBe(false)
    expect(raised.lines).toHaveLength(1_500)
  })
})

describe('renderOutline', () => {
  it('backfills the ref names assigned by the registry and indents by tree depth', () => {
    const outline = buildOutline([
      node({ nodeId: '1', role: { value: 'navigation' }, name: { value: 'Main' }, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'link' }, name: { value: 'Home' }, backendDOMNodeId: 2 }),
    ])
    const registry = new RefRegistry()
    const publication = registry.publish(outline.rows, outline.truncated)

    expect(renderOutline(outline, publication.refs)).toBe([
      '- navigation "Main"',
      '  - link "Home" [ref=e1]',
    ].join('\n'))
  })
})


function serp(results: number): AxNode[] {
  const nodes: AxNode[] = [
    node({
      nodeId: 'list',
      role: { value: 'list' },
      childIds: Array.from({ length: results }, (_unused, index) => `li${index}`),
    }),
  ]
  const buttons = (index: number): [string, string, string][] => [
    [`a${index}`, '翻译此页', 'a'],
    [`b${index}`, '查看详细信息', 'b'],
    [`c${index}`, '分享', 'c'],
  ]
  for (let index = 0; index < results; index += 1) {
    nodes.push(node({
      nodeId: `li${index}`,
      role: { value: 'listitem' },
      childIds: [`t${index}`, `s${index}`, `a${index}`, `b${index}`, `c${index}`],
    }))
    nodes.push(node({ nodeId: `t${index}`, role: { value: 'link' }, name: { value: `结果 ${index}` }, backendDOMNodeId: 1_000 + index }))
    nodes.push(node({ nodeId: `s${index}`, role: { value: 'StaticText' }, name: { value: `摘要 ${index}` } }))
    for (const [id, label, slot] of buttons(index)) {
      nodes.push(node({
        nodeId: id,
        role: { value: 'button' },
        name: { value: label },
        childIds: [`${id}-label`],
        backendDOMNodeId: 2_000 + index * 3 + (slot.charCodeAt(0) - 97),
      }))
      nodes.push(node({ nodeId: `${id}-label`, role: { value: 'StaticText' }, name: { value: label } }))
    }
  }
  return nodes
}

describe('buildOutline：重复折叠（2026-09-18 任务 1）', () => {
  it('folds a (role, name) group of 12 into one line plus one marker', () => {
    const outline = buildOutline(serp(12))
    const text = outline.lines.map(line => line.text).join('\n')

    expect(text).toContain('(folded) button "翻译此页" ×12 — use webpage_snapshot(query=...)')
    expect(text.match(/button "翻译此页"/gu)).toHaveLength(2)
    expect(outline.foldedRepeats).toBe(33)
    expect(outline.truncated).toBe(false)
    expect(outline.droppedElements).toBe(0)
  })

  it('keeps a ref for every folded instance — folding is a display concern only', () => {
    const outline = buildOutline(serp(12))
    expect(outline.rows.filter(row => row.name === '翻译此页')).toHaveLength(12)
    expect(outline.rows).toHaveLength(12 + 36)
    expect(outline.unfoldedLines.map(line => line.text).filter(t => t.startsWith('button "翻译此页"'))).toHaveLength(12)
  })

  it('semanticKey match-rate is 1.0 on two publishes of the same SERP tree (Step 1, write-only)', () => {
    const outline = buildOutline(serp(5))
    const keysA = new RefRegistry().publish(outline.rows, false).refs.map(row => row.semanticKey)
    const keysB = new RefRegistry().publish(outline.rows, false).refs.map(row => row.semanticKey)
    expect(keysA).toEqual(keysB)
    expect(keysA.length).toBeGreaterThan(0)
    const unique = new Set(keysA).size
    expect(unique).toBeGreaterThan(0)
    expect(unique).toBeLessThan(keysA.length)
  })

  it('never folds statictext, even when the text repeats verbatim', () => {
    const nodes: AxNode[] = Array.from({ length: 8 }, (_unused, index) =>
      node({ nodeId: String(index), role: { value: 'StaticText' }, name: { value: '重复正文' } }))
    const outline = buildOutline(nodes)
    expect(outline.foldedRepeats).toBe(0)
    expect(outline.lines).toHaveLength(8)
  })

  it('never folds unnamed structural rows, and never folds a row that has printed children', () => {
    const stacked: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'list' }, childIds: ['a', 'b', 'c', 'd', 'e'] }),
    ]
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      stacked.push(node({ nodeId: id, role: { value: 'listitem' }, childIds: [`${id}-text`] }))
      stacked.push(node({ nodeId: `${id}-text`, role: { value: 'StaticText' }, name: { value: '一行' } }))
    }
    const outline = buildOutline(stacked)
    expect(outline.foldedRepeats).toBe(0)
    expect(outline.lines.map(line => line.text).filter(t => t === 'listitem')).toHaveLength(5)
  })

  it('folds a button together with the same-named label text Chrome nests under it', () => {
    const outline = buildOutline(serp(12))
    const text = outline.lines.map(line => line.text).join('\n')

    expect(text).not.toContain('text "翻译此页"')
    expect(outline.foldedRepeats).toBe(33)
    expect(outline.unfoldedLines.map(line => line.text).filter(t => t.startsWith('button "翻译此页"'))).toHaveLength(12)
    expect(outline.unfoldedLines.map(line => line.text).filter(t => t === 'text "翻译此页"')).toHaveLength(0)
  })

  it('never folds a line whose subtree carries content other than its own label, so nothing is swallowed', () => {
    const nodes: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'list' }, childIds: ['0', '1', '2', '3', '4'] }),
    ]
    for (let index = 0; index < 5; index += 1) {
      nodes.push(node({
        nodeId: `panel${index}`,
        role: { value: 'button' },
        name: { value: '展开' },
        childIds: [`p${index}`],
        backendDOMNodeId: 700 + index,
      }))
      nodes.push(node({ nodeId: `p${index}`, role: { value: 'StaticText' }, name: { value: `内容 ${index}` } }))
    }
    const outline = buildOutline(nodes)

    expect(outline.foldedRepeats).toBe(0)
    expect(outline.lines.map(line => line.text).filter(text => text === 'button "展开"')).toHaveLength(5)
    expect(outline.rows.filter(row => row.name === '展开')).toHaveLength(5)
  })

  it('does not fold a group that is below the threshold', () => {
    const outline = buildOutline(serp(3))
    expect(outline.foldedRepeats).toBe(0)
    expect(outline.lines.map(line => line.text).join('\n')).not.toContain('(folded)')
  })

  it('compares the group size against the configured threshold, not a hard-coded 4', () => {
    expect(buildOutline(serp(12), { ...DEFAULT_SNAPSHOT_LIMITS, foldRepeatThreshold: 13 }).foldedRepeats).toBe(0)
    expect(buildOutline(serp(12), { ...DEFAULT_SNAPSHOT_LIMITS, foldRepeatThreshold: 12 }).foldedRepeats).toBe(33)
    expect(buildOutline(serp(3), { ...DEFAULT_SNAPSHOT_LIMITS, foldRepeatThreshold: 2 }).foldedRepeats).toBe(6)
  })

  it('unfolds back to the full sequence for the find cache', () => {
    const outline = buildOutline(serp(12))
    const registry = new RefRegistry()
    const publication = registry.publish(outline.rows, outline.truncated)

    const folded = renderOutline(outline, publication.refs)
    const full = renderOutline(outline, publication.refs, { unfoldRepeats: true })

    expect(folded).toContain('(folded) button "翻译此页" ×12')
    expect(full).not.toContain('(folded)')
    expect(full.match(/\[ref=e\d+\]/gu)).toHaveLength(48)
    expect(full.length).toBeGreaterThan(folded.length)
  })

  it('spends the budget AFTER folding, so the freed lines buy real content', () => {
    const nodes: AxNode[] = [
      ...serp(12),
      ...Array.from({ length: 40 }, (_unused, index) =>
        node({ nodeId: `tail${index}`, role: { value: 'link' }, name: { value: `尾部 ${index}` }, backendDOMNodeId: 5_000 + index })),
    ]
    const outline = buildOutline(nodes, { ...DEFAULT_SNAPSHOT_LIMITS, maxLines: 60 })
    const text = outline.lines.map(line => line.text).join('\n')

    expect(outline.lines).toHaveLength(60)
    expect(outline.truncated).toBe(true)
    expect(outline.foldedRepeats).toBe(33)
    expect(text).toContain('link "尾部 16"')
    expect(text).not.toContain('link "尾部 17"')
  })
})

describe('buildOutline：小规模表格行内动作控件免折叠（AC-18）', () => {
  function tableWithRowButtons(rowCount: number, buttonsPerRow = 1): AxNode[] {
    const nodes: AxNode[] = [
      node({
        nodeId: 'tbl',
        role: { value: 'table' },
        childIds: Array.from({ length: rowCount }, (_unused, r) => `row-${r}`),
      }),
    ]
    let nextBackendId = 3_000
    for (let r = 0; r < rowCount; r += 1) {
      const btnIds: string[] = []
      for (let b = 0; b < buttonsPerRow; b += 1) {
        const id = `r${r}-b${b}`
        btnIds.push(id)
        nodes.push(node({
          nodeId: id,
          role: { value: 'button' },
          name: { value: '详情' },
          childIds: [`${id}-label`],
          backendDOMNodeId: nextBackendId++,
        }))
        nodes.push(node({ nodeId: `${id}-label`, role: { value: 'StaticText' }, name: { value: '详情' } }))
      }
      nodes.push(node({
        nodeId: `row-${r}`,
        role: { value: 'row' },
        childIds: [`r${r}-cell-name`, `r${r}-cell-act`],
      }))
      nodes.push(node({
        nodeId: `r${r}-cell-name`,
        role: { value: 'cell' },
        childIds: [`r${r}-name-txt`],
      }))
      nodes.push(node({ nodeId: `r${r}-name-txt`, role: { value: 'StaticText' }, name: { value: `行 ${r}` } }))
      nodes.push(node({
        nodeId: `r${r}-cell-act`,
        role: { value: 'cell' },
        childIds: btnIds,
      }))
    }
    return nodes
  }

  it('8 行与 12 行表格每行 1 个同名按钮首屏免折叠，保留全部 ref 且去重同名子标签', () => {
    expect(DEFAULT_TABLE_ROW_FOLD_THRESHOLD).toBe(13)
    for (const count of [8, 12]) {
      const outline = buildOutline(tableWithRowButtons(count))
      const refs = new RefRegistry().publish(outline.rows, outline.truncated).refs
      const rendered = renderOutline(outline, refs)
      expect(outline.foldedRepeats).toBe(0)
      expect(rendered).not.toContain('(folded)')
      expect(rendered.match(/button "详情" \[ref=e\d+\]/gu)).toHaveLength(count)
      expect(rendered).not.toContain('text "详情"')
      expect(outline.rows.filter(row => row.name === '详情')).toHaveLength(count)
    }
  })

  it('13 行表格照常折叠，unfoldedLines 与 rows 完整保留全部 13 项', () => {
    const outline = buildOutline(tableWithRowButtons(13))
    const text = outline.lines.map(line => line.text).join('\n')
    expect(outline.foldedRepeats).toBe(12)
    expect(text).toContain('(folded) button "详情" ×13 — use webpage_snapshot(query=...)')
    expect(outline.unfoldedLines.filter(line => line.text === 'button "详情"')).toHaveLength(13)
    expect(outline.rows.filter(row => row.name === '详情')).toHaveLength(13)
  })

  it('同一行内出现 4 个同名按钮时不免折叠', () => {
    const outline = buildOutline(tableWithRowButtons(1, 4))
    expect(outline.foldedRepeats).toBe(3)
    expect(outline.lines.map(line => line.text).join('\n')).toContain('(folded) button "详情" ×4')
  })

  it('显式指定 foldRepeatThreshold: 2 时对小表同样生效', () => {
    const outline = buildOutline(tableWithRowButtons(8), { ...DEFAULT_SNAPSHOT_LIMITS, foldRepeatThreshold: 2 })
    expect(outline.foldedRepeats).toBe(7)
    expect(outline.lines.map(line => line.text).join('\n')).toContain('(folded) button "详情" ×8')
  })
})


describe('buildOutline：同名链去重（2026-09-18）', () => {
  function titleChain(name: string): AxNode[] {
    return [
      node({ nodeId: 'li', role: { value: 'listitem' }, childIds: ['h'] }),
      node({
        nodeId: 'h',
        role: { value: 'heading' },
        name: { value: name },
        childIds: ['a'],
        properties: [{ name: 'level', value: { value: 3 } }],
      }),
      node({
        nodeId: 'a',
        role: { value: 'link' },
        name: { value: name },
        childIds: ['t'],
        backendDOMNodeId: 7,
      }),
      node({ nodeId: 't', role: { value: 'StaticText' }, name: { value: name } }),
    ]
  }

  it('keeps exactly one row of a same-name ancestor chain, and it is the actionable one', () => {
    const outline = buildOutline(titleChain('Rust 官方文档'))
    const text = outline.lines.map(line => line.text).join('\n')

    expect(outline.lines.map(line => line.text)).toEqual(['listitem', 'link "Rust 官方文档"'])
    expect(outline.lines[1]?.targetRow).toBe(0)
    expect(outline.dedupedLines).toBe(2)
    expect(outline.truncated).toBe(false)
    expect(outline.droppedElements).toBe(0)
    expect(outline.foldedRepeats).toBe(0)
    expect(outline.rows).toEqual([{
      role: 'link',
      name: 'Rust 官方文档',
      backendNodeId: 7,
      ancestorPath: 'listitem>heading:Rust 官方文档',
    }])
  })

  it('keeps every folded instance in the find outline, and nothing else', () => {
    const outline = buildOutline(titleChain('Rust 官方文档'))
    const registry = new RefRegistry()
    const publication = registry.publish(outline.rows, outline.truncated)

    const full = renderOutline(outline, publication.refs, { unfoldRepeats: true })
    expect(full.split('\n')).toHaveLength(2)
    expect(full).not.toContain('(folded)')
    expect(full).toContain('link "Rust 官方文档" [ref=e1]')
    expect(full).not.toContain('heading "Rust 官方文档"')
    expect(full).not.toContain('text "Rust 官方文档"')
  })

  it('prefers the richer non-actionable row when no row in the chain is actionable', () => {
    const outline = buildOutline([
      node({
        nodeId: 'h',
        role: { value: 'heading' },
        name: { value: '搜索结果' },
        childIds: ['t'],
        properties: [{ name: 'level', value: { value: 1 } }],
      }),
      node({ nodeId: 't', role: { value: 'StaticText' }, name: { value: '搜索结果' } }),
    ])
    expect(outline.lines.map(line => line.text)).toEqual(['heading "搜索结果" level=1'])
    expect(outline.dedupedLines).toBe(1)
  })

  it('never dedupes siblings or unrelated duplicates — only a real ancestor chain', () => {
    const outline = buildOutline([
      node({ nodeId: 'root', role: { value: 'list' }, childIds: ['a', 'b'] }),
      node({ nodeId: 'a', role: { value: 'listitem' }, childIds: ['a1'] }),
      node({ nodeId: 'a1', role: { value: 'StaticText' }, name: { value: '同一句' } }),
      node({ nodeId: 'b', role: { value: 'listitem' }, childIds: ['b1'] }),
      node({ nodeId: 'b1', role: { value: 'StaticText' }, name: { value: '同一句' } }),
    ])
    expect(outline.lines.map(line => line.text).filter(text => text === 'text "同一句"')).toHaveLength(2)
    expect(outline.dedupedLines).toBe(0)
  })

  it('never eats text that belongs to a single result, even under a same-name wrapper', () => {
    const outline = buildOutline([
      node({ nodeId: 'li', role: { value: 'listitem' }, childIds: ['a', 's'] }),
      node({ nodeId: 'a', role: { value: 'link' }, name: { value: '结果 A' }, childIds: ['t'], backendDOMNodeId: 1 }),
      node({ nodeId: 't', role: { value: 'StaticText' }, name: { value: '结果 A' } }),
      node({ nodeId: 's', role: { value: 'StaticText' }, name: { value: '这是 A 的摘要' } }),
    ])
    expect(outline.lines.map(line => line.text)).toEqual([
      'listitem',
      'link "结果 A"',
      'text "这是 A 的摘要"',
    ])
    expect(outline.dedupedLines).toBe(1)
  })

  it('survives a chain of 4 identical rows and still leaves one', () => {
    const outline = buildOutline([
      node({ nodeId: '1', role: { value: 'listitem' }, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'heading' }, name: { value: 'X' }, childIds: ['3'] }),
      node({ nodeId: '3', role: { value: 'link' }, name: { value: 'X' }, childIds: ['4'], backendDOMNodeId: 3 }),
      node({ nodeId: '4', role: { value: 'StaticText' }, name: { value: 'X' }, childIds: ['5'] }),
      node({ nodeId: '5', role: { value: 'StaticText' }, name: { value: 'X' } }),
    ])
    expect(outline.lines.map(line => line.text).filter(text => text.includes('"X"'))).toHaveLength(1)
    expect(outline.dedupedLines).toBe(3)
    expect(outline.rows).toHaveLength(1)
  })

  it('re-normalizes indentation after removing a middle layer, so siblings stay aligned', () => {
    const outline = buildOutline([
      node({ nodeId: 'li', role: { value: 'listitem' }, childIds: ['h', 's'] }),
      node({
        nodeId: 'h',
        role: { value: 'heading' },
        name: { value: '结果 A' },
        childIds: ['a'],
        properties: [{ name: 'level', value: { value: 3 } }],
      }),
      node({
        nodeId: 'a',
        role: { value: 'link' },
        name: { value: '结果 A' },
        childIds: ['t'],
        backendDOMNodeId: 1,
      }),
      node({ nodeId: 't', role: { value: 'StaticText' }, name: { value: '结果 A' } }),
      node({ nodeId: 's', role: { value: 'StaticText' }, name: { value: '结果 A 的摘要' } }),
    ])

    expect(outline.lines.map(line => [line.depth, line.text])).toEqual([
      [0, 'listitem'],
      [1, 'link "结果 A"'],
      [1, 'text "结果 A 的摘要"'],
    ])
    outline.lines.forEach((line, index) => {
      if (index === 0) return
      const previous = outline.lines[index - 1] as OutlineLine
      expect(line.depth).toBeLessThanOrEqual(previous.depth + 1)
    })
    expect(outline.unfoldedLines.map(line => [line.depth, line.text])).toEqual([
      [0, 'listitem'],
      [1, 'link "结果 A"'],
      [1, 'text "结果 A 的摘要"'],
    ])
  })

  it('never dedupes a chain that carries more than one actionable row', () => {
    const outline = buildOutline([
      node({ nodeId: 'li', role: { value: 'listitem' }, childIds: ['a'] }),
      node({ nodeId: 'a', role: { value: 'link' }, name: { value: '同名' }, childIds: ['b'], backendDOMNodeId: 1 }),
      node({ nodeId: 'b', role: { value: 'link' }, name: { value: '同名' }, backendDOMNodeId: 2 }),
    ])

    expect(outline.lines.map(line => line.text)).toEqual(['listitem', 'link "同名"', 'link "同名"'])
    expect(outline.dedupedLines).toBe(0)
    expect(outline.rows).toHaveLength(2)
  })
})

describe('geometry region helpers', () => {
  it('turns a width/height bounds array and a quad into the same AABB', () => {
    expect(boundsToBox([10, 20, 30, 40])).toEqual({ x: 10, y: 20, width: 30, height: 40 })
    expect(boundsToBox([10, 20, 40, 20, 40, 60, 10, 60])).toEqual({ x: 10, y: 20, width: 30, height: 40 })
  })

  it('treats partial overlap as intersection and separated boxes as outside', () => {
    const viewport = { x: 0, y: 0, width: 100, height: 100 }
    expect(boxesIntersect(viewport, { x: 90, y: 90, width: 20, height: 20 })).toBe(true)
    expect(boxesIntersect(viewport, { x: 100, y: 0, width: 10, height: 10 })).toBe(false)
    expect(boxesIntersect(viewport, { x: -10, y: 40, width: 20, height: 20 })).toBe(true)
  })

  it('keeps in-region nodes and their ancestors, dropping out-of-region siblings', () => {
    const tree: AxNode[] = [
      node({ nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] }),
      node({ nodeId: '2', role: { value: 'generic' }, childIds: ['3', '4'], backendDOMNodeId: 2 }),
      node({ nodeId: '3', role: { value: 'button' }, name: { value: 'In' }, backendDOMNodeId: 8 }),
      node({ nodeId: '4', role: { value: 'button' }, name: { value: 'Out' }, backendDOMNodeId: 9 }),
    ]
    const filtered = filterAxTreeByBackendIds(tree, new Set([8]))
    expect(filtered.map(item => item.nodeId)).toEqual(['1', '2', '3'])
    expect(filtered.find(item => item.nodeId === '2')?.childIds).toEqual(['3'])
    const outline = buildOutline(filtered)
    expect(outline.rows.map(row => row.name)).toEqual(['In'])
  })
})

describe('buildOutline：正文读取（项 3 · 2026-10-07）', () => {
  const LONG_PARAGRAPH = 'This is a very long paragraph whose tail carries a unique marker: '
    + 'x'.repeat(140) + ' TAIL_MARKER_9F2.'
  const READ_PAGE: AxNode[] = [
    node({ nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 1 }),
    node({ nodeId: '2', role: { value: 'generic' }, childIds: ['3', '4'], backendDOMNodeId: 2 }),
    node({ nodeId: '3', role: { value: 'heading' }, name: { value: 'Example' }, backendDOMNodeId: 3 }),
    node({ nodeId: '4', role: { value: 'statictext' }, name: { value: LONG_PARAGRAPH }, backendDOMNodeId: 4 }),
  ]

  it('正文预览在原字符预算内保留首尾，完整原文仍独立保存', () => {
    const outline = buildOutline(READ_PAGE)
    const preview = outline.lines.find(line => line.text.startsWith('text '))?.text
    expect(preview).toContain('This is a very long paragraph')
    expect(preview).toContain('…')
    expect(preview).toContain('TAIL_MARKER_9F2.')
    expect(preview?.length).toBeLessThanOrEqual(DEFAULT_SNAPSHOT_LIMITS.maxTextLength + 'text ""'.length)
    const full = outline.unfoldedLines.find(line => line.full?.includes('TAIL_MARKER_9F2'))
    expect(full?.full).toBe(LONG_PARAGRAPH)
  })

  it('首尾预览不输出半个代理对，极小预算仍有界', () => {
    const raw = '😀'.repeat(30)
    for (const maxTextLength of [2, 3, 8, 10, 13]) {
      const outline = buildOutline([node({ nodeId: '1', role: { value: 'statictext' }, name: { value: raw } })], { ...DEFAULT_SNAPSHOT_LIMITS, maxTextLength })
      const preview = outline.lines[0]!.text.slice(6, -1)
      expect(preview.length).toBeLessThanOrEqual(maxTextLength)
      if (maxTextLength >= 3) expect(preview).not.toMatch(/[\uD800-\uDFFF]/u)
      expect(outline.unfoldedLines[0]?.full).toBe(raw)
    }
  })

  it('concatenates sibling statictext runs verbatim: runs already carry the whitespace', () => {
    const tree: AxNode[] = [
      node({ nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 1 }),
      node({ nodeId: '2', role: { value: 'generic' }, childIds: ['3'], backendDOMNodeId: 2 }),
      node({ nodeId: '3', role: { value: 'generic' }, childIds: ['4', '5', '6'], backendDOMNodeId: 3 }),
      node({ nodeId: '4', role: { value: 'statictext' }, name: { value: 'function countSelected() {' }, backendDOMNodeId: 4 }),
      node({ nodeId: '5', role: { value: 'statictext' }, name: { value: '\n  return 1;\n' }, backendDOMNodeId: 5 }),
      node({ nodeId: '6', role: { value: 'statictext' }, name: { value: '}' }, backendDOMNodeId: 6 }),
    ]
    const outline = buildOutline(tree)
    const block = outline.unfoldedLines.find(line => line.block !== undefined)?.block
    expect(block).toBe('function countSelected() {\n  return 1;\n}')
  })

  it('保留 code 内 generic 包装的实体 token，且不串联相邻代码块和普通段落', () => {
    const tree: AxNode[] = [
      node({ nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '9', '12'] }),
      node({ nodeId: '2', role: { value: 'code' }, childIds: ['3', '4', '6'] }),
      node({ nodeId: '3', role: { value: 'StaticText' }, name: { value: '<option>R' } }),
      node({ nodeId: '4', role: { value: 'generic' }, childIds: ['5'] }),
      node({ nodeId: '5', role: { value: 'StaticText' }, name: { value: '&amp;' } }),
      node({ nodeId: '6', role: { value: 'StaticText' }, name: { value: 'B</option>\n' } }),
      node({ nodeId: '9', role: { value: 'code' }, childIds: ['10', '11'] }),
      node({ nodeId: '10', role: { value: 'StaticText' }, name: { value: 'return ' } }),
      node({ nodeId: '11', role: { value: 'StaticText' }, name: { value: '42;\n' } }),
      node({ nodeId: '12', role: { value: 'paragraph' }, childIds: ['13', '14'] }),
      node({ nodeId: '13', role: { value: 'StaticText' }, name: { value: '普通正文' } }),
      node({ nodeId: '14', role: { value: 'generic' }, childIds: ['15'] }),
      node({ nodeId: '15', role: { value: 'StaticText' }, name: { value: '独立包装' } }),
    ]
    const outline = buildOutline(tree)
    const blocks = new Set(outline.unfoldedLines.flatMap(line => line.block === undefined ? [] : [line.block]))
    expect(blocks).toEqual(new Set(['<option>R&amp;B</option>\n', 'return 42;\n']))
    expect(outline.unfoldedLines.find(line => line.text.includes('普通正文'))?.block).toBeUndefined()
  })

  it('MDN-B（2026-10-08 独立验收）：token 级高亮 run 拼回的是原始连续代码，不是逐 token 换行', () => {
    const tokens = [
      'function', ' ', 'checkData', '(', ')', ' ', '{', '\n  ',
      'if', ' ', '(', 'document', '.', 'form1', '.', 'threeChar', '.', 'value', '.', 'length',
      ' ', '===', ' ', '3', ')', ' ', '{', '\n    ',
      'return', ' ', 'true', ';', '\n  ',
      '}', '\n  ',
      'alert', '(', '\n    ',
      '`', '\nEnter exactly three characters. ', '${', 'document', '.', 'form1', '.', 'threeChar', '.', 'value', '}',
      ' is not valid.', '`', ',', '\n  ',
      ')', ';', '\n  ',
      'return', ' ', 'false', ';', '\n',
      '}',
    ]
    const original = tokens.join('')
    expect(original).toBe(
      'function checkData() {\n'
      + '  if (document.form1.threeChar.value.length === 3) {\n'
      + '    return true;\n'
      + '  }\n'
      + '  alert(\n'
      + '    `\nEnter exactly three characters. ${document.form1.threeChar.value} is not valid.`,\n'
      + '  );\n'
      + '  return false;\n'
      + '}',
    )
    const tree: AxNode[] = [
      node({ nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 1 }),
      node({ nodeId: '2', role: { value: 'generic' }, childIds: ['3'], backendDOMNodeId: 2 }),
      node({ nodeId: '3', role: { value: 'generic' }, childIds: tokens.map((_, i) => String(10 + i)), backendDOMNodeId: 3 }),
      ...tokens.map((token, i) => node({
        nodeId: String(10 + i),
        role: { value: 'statictext' },
        name: { value: token },
        backendDOMNodeId: 10 + i,
      })),
    ]
    const outline = buildOutline(tree)
    const block = outline.unfoldedLines.find(line => line.block !== undefined)?.block
    expect(block).toBe(original)
  })

  it('内部正文缓存有界，源长度单独记录，原文不混入人工截断标记', () => {
    const tree: AxNode[] = [
      node({ nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'], backendDOMNodeId: 1 }),
      node({ nodeId: '2', role: { value: 'generic' }, childIds: ['3'], backendDOMNodeId: 2 }),
      node({ nodeId: '3', role: { value: 'statictext' }, name: { value: 'y'.repeat(49992) + 'TAIL-739' }, backendDOMNodeId: 3 }),
    ]
    const outline = buildOutline(tree)
    const full = outline.unfoldedLines.find(line => line.full !== undefined)?.full ?? ''
    expect(full.length).toBe(40000)
    expect(outline.unfoldedLines.find(line => line.full !== undefined)?.fullLength).toBe(50000)
    expect(full).not.toContain('truncated')
    expect(outline.lines[0]?.text).not.toContain('TAIL-739')
  })
})

function longConversationPage(rounds: number): AxNode[] {
  const ids = Array.from({ length: rounds * 2 + 1 }, (_, index) => `n${String(index)}`)
  return [
    node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['wrap'] }),
    node({ nodeId: 'wrap', role: { value: 'generic' }, childIds: ids }),
    ...Array.from({ length: rounds * 2 }, (_, index) => node({
      nodeId: `n${String(index)}`,
      role: { value: index % 2 === 0 ? 'heading' : 'statictext' },
      name: { value: index % 2 === 0 ? `第 ${String(index / 2 + 1)} 轮回答` : `回答正文 ${String(index)}` },
      ...index % 2 === 0 ? { backendDOMNodeId: 100 + index } : {},
    })),
    node({ nodeId: `n${String(rounds * 2)}`, role: { value: 'button' }, name: { value: '发送' }, backendDOMNodeId: 999 }),
  ]
}

describe('sliceOutlineTail（文档尾部有界读取 · 会话 07e69431）', () => {
  it('保留文档末尾 N 行而不是从头截断，头部省略行数与全页截断分开报告', () => {
    const source = buildOutline(longConversationPage(10))
    expect(source.lines.length).toBeGreaterThan(10)
    const { outline, omittedLines } = sliceOutlineTail(source, 4)

    const texts = outline.lines.map(line => line.text)
    expect(texts).toEqual(source.lines.slice(-4).map(line => line.text))
    expect(texts.join('\n')).toContain('第 10 轮回答')
    expect(texts.join('\n')).toContain('button "发送"')
    expect(texts.join('\n')).not.toContain('第 1 轮回答')
    expect(omittedLines).toBe(source.lines.length - 4)
    expect(outline.truncated).toBe(source.truncated)
    expect(outline.droppedElements).toBe(source.droppedElements)
    expect(outline.foldedRepeats).toBe(0)
    expect(outline.dedupedLines).toBe(0)
  })

  it('只发布尾部真实见过的 ref：rows 裁剪后 targetRow 全部重映射且不越界', () => {
    const source = buildOutline(longConversationPage(10))
    const { outline } = sliceOutlineTail(source, 4)
    for (const line of [...outline.lines, ...outline.unfoldedLines]) {
      if (line.targetRow === undefined) continue
      expect(line.targetRow).toBeGreaterThanOrEqual(0)
      expect(line.targetRow).toBeLessThan(outline.rows.length)
    }
    expect(outline.rows.length).toBeGreaterThan(0)
    expect(outline.rows.length).toBeLessThan(source.rows.length)
    expect(outline.rows.map(row => row.name)).toContain('发送')
    expect(outline.rows.map(row => row.name)).not.toContain('第 1 轮回答')
  })

  it('find 底稿按行身份对齐，不依赖两份数组的对象引用', () => {
    const mk = (lineId: number, text: string, extra = false): OutlineLine =>
      ({ depth: 0, text, lineId, ...extra ? { full: `${text} 的完整原文` } : {} })
    const source: SnapshotOutline = {
      lines: [mk(0, '旧轮 1'), mk(1, '旧轮 2'), { depth: 0, text: '×3 个重复' }, mk(3, '本轮回答')],
      unfoldedLines: [mk(0, '旧轮 1'), mk(1, '旧轮 2'), mk(2, '折叠实例', true), mk(3, '本轮回答', true)],
      rows: [], truncated: false, droppedElements: 0, foldedRepeats: 1, dedupedLines: 0,
    }
    const { outline, omittedLines } = sliceOutlineTail(source, 2)
    expect(omittedLines).toBe(2)
    expect(outline.lines.map(line => line.text)).toEqual(['×3 个重复', '本轮回答'])
    expect(outline.unfoldedLines.map(line => line.text)).toEqual(['折叠实例', '本轮回答'])
    expect(outline.unfoldedLines[0]?.full).toBe('折叠实例 的完整原文')
  })

  it('尾部行数预算被夹到 1–MAX_TAIL_LINES，缺省常量是 200', () => {
    const source = buildOutline(longConversationPage(3))
    expect(DEFAULT_TAIL_LINES).toBe(200)
    expect(sliceOutlineTail(source, 0).outline.lines).toHaveLength(1)
    const clamped = sliceOutlineTail(source, MAX_TAIL_LINES + 1000).outline
    expect(clamped.lines.length).toBeLessThanOrEqual(MAX_TAIL_LINES)
    expect(clamped.lines.length).toBe(source.lines.length)
  })
})

describe('countReferenceableRows', () => {
  it('与 buildOutline 的可引用行数一致，包括深度截断', () => {
    const wide: AxNode[] = [node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: [], backendDOMNodeId: 1 })]
    const children: string[] = []
    for (let index = 0; index < 40; index += 1) {
      const id = `n${String(index)}`
      children.push(id)
      wide.push(node({
        nodeId: id,
        role: { value: index % 5 === 0 ? 'heading' : 'button' },
        name: { value: `项 ${String(index)}` },
        backendDOMNodeId: 100 + index,
        ...index % 7 === 0 ? { childIds: [`t${String(index)}`] } : {},
      }))
      if (index % 7 === 0) {
        wide.push(node({
          nodeId: `t${String(index)}`,
          role: { value: 'statictext' },
          name: { value: `正文 ${String(index)}` },
          backendDOMNodeId: 500 + index,
        }))
      }
    }
    wide[0] = node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: children, backendDOMNodeId: 1 })
    expect(countReferenceableRows(wide)).toBe(buildOutline(wide).rows.length)
    expect(countReferenceableRows(wide, { ...DEFAULT_SNAPSHOT_LIMITS, maxDepth: 0 })).toBe(
      buildOutline(wide, { ...DEFAULT_SNAPSHOT_LIMITS, maxDepth: 0 }).rows.length,
    )
    expect(countReferenceableRows(PAGE)).toBe(buildOutline(PAGE).rows.length)
  })
})

describe('buildOutline：通用 contenteditable 宿主识别与辅助输入过滤（真实 Chrome AX 形状）', () => {
  it('提升无显式 textbox role 的空/非空 contenteditable、plaintext-only 及语义容器宿主，避免子文本重复与嵌套重复暴露', () => {
    const tree: AxNode[] = [
      node({
        nodeId: 'root',
        role: { value: 'RootWebArea' },
        childIds: ['desc-wrap', 'filled-wrap', 'plain', 'region-ed', 'fans-wrap', 'native', 'nested'],
        backendDOMNodeId: 1,
      }),
      node({ nodeId: 'desc-wrap', role: { value: 'generic' }, childIds: ['desc-h', 'desc-ed', 'desc-clip', 'desc-aux'] }),
      node({ nodeId: 'desc-h', role: { value: 'heading' }, name: { value: '简介' }, backendDOMNodeId: 10 }),
      node({
        nodeId: 'desc-ed',
        role: { value: 'generic' },
        name: { value: '' },
        value: { value: '\n' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        childIds: ['desc-ed-p'],
        backendDOMNodeId: 29,
      }),
      node({ nodeId: 'desc-ed-p', role: { value: 'paragraph' }, properties: [{ name: 'editable', value: { value: 'richtext' } }] }),
      node({
        nodeId: 'desc-clip',
        role: { value: 'generic' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        backendDOMNodeId: 33,
      }),
      node({
        nodeId: 'desc-aux',
        role: { value: 'textbox' },
        name: { value: '' },
        value: { value: 'aaaaaaaa' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'plaintext' } }],
        childIds: ['desc-aux-txt'],
        backendDOMNodeId: 3,
      }),
      node({ nodeId: 'desc-aux-txt', role: { value: 'StaticText' }, name: { value: 'aaaaaaaa' }, properties: [{ name: 'editable', value: { value: 'plaintext' } }] }),
      node({ nodeId: 'filled-wrap', role: { value: 'generic' }, childIds: ['filled-ed'] }),
      node({
        nodeId: 'filled-ed',
        role: { value: 'generic' },
        name: { value: '' },
        value: { value: '已有简介内容' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        childIds: ['filled-p'],
        backendDOMNodeId: 49,
      }),
      node({ nodeId: 'filled-p', role: { value: 'paragraph' }, childIds: ['filled-txt'], properties: [{ name: 'editable', value: { value: 'richtext' } }] }),
      node({ nodeId: 'filled-txt', role: { value: 'StaticText' }, name: { value: '已有简介内容' }, properties: [{ name: 'editable', value: { value: 'richtext' } }] }),
      node({
        nodeId: 'plain',
        role: { value: 'generic' },
        name: { value: '纯文本编辑' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'plaintext' } }],
        backendDOMNodeId: 80,
      }),
      node({
        nodeId: 'region-ed',
        role: { value: 'region' },
        name: { value: '区域可编辑' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        backendDOMNodeId: 13,
      }),
      node({ nodeId: 'fans-wrap', role: { value: 'generic' }, childIds: ['fans-h', 'fans-ed'] }),
      node({ nodeId: 'fans-h', role: { value: 'heading' }, name: { value: '粉丝动态' }, backendDOMNodeId: 58 }),
      node({
        nodeId: 'fans-ed',
        role: { value: 'generic' },
        value: { value: '\n' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        backendDOMNodeId: 59,
      }),
      node({
        nodeId: 'native',
        role: { value: 'textbox' },
        name: { value: '标题' },
        value: { value: 'Test' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'plaintext' } }],
        childIds: ['native-inner'],
        backendDOMNodeId: 101,
      }),
      node({
        nodeId: 'native-inner',
        role: { value: 'generic' },
        properties: [{ name: 'editable', value: { value: 'plaintext' } }],
        childIds: ['native-txt'],
        backendDOMNodeId: 102,
      }),
      node({ nodeId: 'native-txt', role: { value: 'StaticText' }, name: { value: 'Test' }, properties: [{ name: 'editable', value: { value: 'plaintext' } }] }),
      node({
        nodeId: 'nested',
        role: { value: 'generic' },
        name: { value: '外层编辑器' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        childIds: ['nested-child', 'nested-island'],
        backendDOMNodeId: 87,
      }),
      node({
        nodeId: 'nested-child',
        role: { value: 'generic' },
        name: { value: '内嵌可编辑子节点' },
        properties: [{ name: 'editable', value: { value: 'richtext' } }],
        backendDOMNodeId: 88,
      }),
      node({
        nodeId: 'nested-island',
        role: { value: 'generic' },
        childIds: ['island-ed', 'island-btn'],
        backendDOMNodeId: 89,
      }),
      node({
        nodeId: 'island-ed',
        role: { value: 'generic' },
        name: { value: '孤岛内编辑器' },
        properties: [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }],
        backendDOMNodeId: 90,
      }),
      node({ nodeId: 'island-btn', role: { value: 'button' }, name: { value: '岛内按钮' }, backendDOMNodeId: 91 }),
    ]

    const hiddenEditableIds = new Set([3, 33])
    const outline = buildOutline(tree, DEFAULT_SNAPSHOT_LIMITS, { hiddenEditableIds })
    const rendered = outline.lines.map(line => `${'  '.repeat(line.depth)}${line.text}`).join('\n')

    const ids = outline.rows.map(row => row.backendNodeId)
    expect(ids).toContain(29)
    expect(ids).toContain(49)
    expect(ids).toContain(80)
    expect(ids).toContain(13)
    expect(ids).toContain(59)
    expect(ids).toContain(101)
    expect(ids).toContain(87)
    expect(ids).toContain(90)
    expect(ids).toContain(91)

    expect(ids).not.toContain(3)
    expect(ids).not.toContain(33)
    expect(ids).not.toContain(102)
    expect(ids).not.toContain(88)

    expect(rendered).not.toContain('aaaaaaaa')
    expect(rendered).not.toContain('value=""')
    expect(rendered).toContain('textbox value="已有简介内容" editable=richtext')
    expect(rendered.match(/已有简介内容/gu)).toHaveLength(1)
    expect(rendered).toContain('textbox "区域可编辑" editable=richtext')
    expect(rendered).toContain('textbox "纯文本编辑" editable=plaintext')

    expect(countReferenceableRows(tree, DEFAULT_SNAPSHOT_LIMITS, { hiddenEditableIds })).toBe(outline.rows.length)
  })
})

describe('buildOutline：真实网页快照无损压缩（AC-24）', () => {
  it('过滤 Chromium AX 的字符串 invalid="false"，保留非默认 invalid 及字符串布尔状态属性', () => {
    const outline = buildOutline([
      node({
        nodeId: '1',
        role: { value: 'textbox' },
        name: { value: '普通输入' },
        properties: [
          { name: 'invalid', value: { value: 'false' } },
          { name: 'expanded', value: { value: 'false' } },
          { name: 'checked', value: { value: 'false' } },
          { name: 'pressed', value: { value: 'false' } },
        ],
        backendDOMNodeId: 1,
      }),
      node({
        nodeId: '2',
        role: { value: 'textbox' },
        name: { value: '错误输入' },
        properties: [{ name: 'invalid', value: { value: 'true' } }],
        backendDOMNodeId: 2,
      }),
      node({
        nodeId: '3',
        role: { value: 'textbox' },
        name: { value: '语法错误' },
        properties: [{ name: 'invalid', value: { value: 'grammar' } }],
        backendDOMNodeId: 3,
      }),
      node({
        nodeId: '4',
        role: { value: 'textbox' },
        name: { value: '拼写错误' },
        properties: [{ name: 'invalid', value: { value: 'spelling' } }],
        backendDOMNodeId: 4,
      }),
    ])
    const texts = outline.lines.map(line => line.text)
    expect(texts[0]).toBe('textbox "普通输入" checked=false expanded=false pressed=false')
    expect(texts[1]).toBe('textbox "错误输入" invalid=true')
    expect(texts[2]).toBe('textbox "语法错误" invalid=grammar')
    expect(texts[3]).toBe('textbox "拼写错误" invalid=spelling')
  })

  it('同源链接剥离 origin 为相对路径（先剥离再裁切），保留跨源与非 HTTP(S) 链接；无页源时保持兼容', () => {
    const longSuffix = `/org/repo/releases/tag/${'v'.repeat(30)}`
    const nodes: AxNode[] = [
      node({ nodeId: 'a', role: { value: 'link' }, name: { value: 'Home' }, properties: [{ name: 'url', value: { value: 'https://github.com' } }], backendDOMNodeId: 1 }),
      node({ nodeId: 'b', role: { value: 'link' }, name: { value: 'Repo' }, properties: [{ name: 'url', value: { value: 'https://github.com/deepseek-ai/deepseek-harness' } }], backendDOMNodeId: 2 }),
      node({ nodeId: 'c', role: { value: 'link' }, name: { value: 'Query' }, properties: [{ name: 'url', value: { value: 'https://github.com?tab=stars' } }], backendDOMNodeId: 3 }),
      node({ nodeId: 'd', role: { value: 'link' }, name: { value: 'Hash' }, properties: [{ name: 'url', value: { value: 'https://github.com#readme' } }], backendDOMNodeId: 4 }),
      node({ nodeId: 'e', role: { value: 'link' }, name: { value: 'Long' }, properties: [{ name: 'url', value: { value: `https://github.com${longSuffix}` } }], backendDOMNodeId: 5 }),
      node({ nodeId: 'f', role: { value: 'link' }, name: { value: 'Avatar' }, properties: [{ name: 'url', value: { value: 'https://avatars.githubusercontent.com/u/1' } }], backendDOMNodeId: 6 }),
      node({ nodeId: 'g', role: { value: 'link' }, name: { value: 'Lookalike' }, properties: [{ name: 'url', value: { value: 'https://github.com.evil.test/x' } }], backendDOMNodeId: 7 }),
      node({ nodeId: 'h', role: { value: 'link' }, name: { value: 'Mail' }, properties: [{ name: 'url', value: { value: 'mailto:a@b.com' } }], backendDOMNodeId: 8 }),
    ]
    const limits = { ...DEFAULT_SNAPSHOT_LIMITS, maxTextLength: 48 }
    const withPageUrl = buildOutline(nodes, limits, { pageUrl: 'https://github.com/deepseek-ai/deepseek-harness' })
    expect(withPageUrl.lines.map(line => line.text)).toEqual([
      'link "Home" url=/',
      'link "Repo" url=/deepseek-ai/deepseek-harness',
      'link "Query" url=?tab=stars',
      'link "Hash" url=#readme',
      `link "Long" url=${longSuffix.slice(0, 47)}…`,
      'link "Avatar" url=https://avatars.githubusercontent.com/u/1',
      'link "Lookalike" url=https://github.com.evil.test/x',
      'link "Mail" url=mailto:a@b.com',
    ])

    const withRootUrl = buildOutline([
      node({
        nodeId: 'root',
        role: { value: 'RootWebArea' },
        properties: [{ name: 'url', value: { value: 'https://github.com/foo' } }],
        childIds: ['b', 'f'],
      }),
      nodes[1]!,
      nodes[5]!,
    ])
    expect(withRootUrl.lines.map(line => line.text)).toEqual([
      'link "Repo" url=/deepseek-ai/deepseek-harness',
      'link "Avatar" url=https://avatars.githubusercontent.com/u/1',
    ])

    const withoutOrigin = buildOutline([nodes[1]!])
    expect(withoutOrigin.lines[0]?.text).toBe('link "Repo" url=https://github.com/deepseek-ai/deepseek-harness')
  })

  it('跳过纯空白 StaticText 的空 text 行且不计入丢弃/去重，同时保留代码块原始空白拼接', () => {
    const tree: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['blank', 'code'] }),
      node({ nodeId: 'blank', role: { value: 'StaticText' }, name: { value: '   \n\t  ' } }),
      node({ nodeId: 'code', role: { value: 'code' }, childIds: ['t1', 't2', 't3'] }),
      node({ nodeId: 't1', role: { value: 'StaticText' }, name: { value: 'const' } }),
      node({ nodeId: 't2', role: { value: 'StaticText' }, name: { value: '  ' } }),
      node({ nodeId: 't3', role: { value: 'StaticText' }, name: { value: 'x = 1;' } }),
    ]
    const outline = buildOutline(tree)
    expect(outline.lines.map(line => line.text)).toEqual(['text "const"', 'text "x = 1;"'])
    expect(outline.unfoldedLines.map(line => line.text)).toEqual(['text "const"', 'text "x = 1;"'])
    expect(outline.droppedElements).toBe(0)
    expect(outline.dedupedLines).toBe(0)
    const block = outline.unfoldedLines.find(line => line.block !== undefined)?.block
    expect(block).toBe('const  x = 1;')
  })

  it('折叠命名交互控件/标题下冗余叶子 text，保留超长被裁切子文本与多 span 重复按钮折叠', () => {
    const longChild = `prefix ${'x'.repeat(140)} END_MARKER`
    const tree: AxNode[] = [
      node({
        nodeId: 'root',
        role: { value: 'RootWebArea' },
        properties: [{ name: 'url', value: { value: 'https://github.com/deepseek-ai/deepseek-harness/releases' } }],
        childIds: ['reg', 'dir', 'assets', 'clipped-link', 'dup-list'],
      }),
      node({
        nodeId: 'reg',
        role: { value: 'region' },
        name: { value: 'v0.3.0-rc.3' },
        childIds: ['h', 'l'],
      }),
      node({
        nodeId: 'h',
        role: { value: 'heading' },
        name: { value: 'v0.3.0-rc.3' },
        properties: [{ name: 'level', value: { value: 2 } }],
        childIds: ['h-t'],
        backendDOMNodeId: 10,
      }),
      node({ nodeId: 'h-t', role: { value: 'StaticText' }, name: { value: 'v0.3.0-rc.3' } }),
      node({
        nodeId: 'l',
        role: { value: 'link' },
        name: { value: 'v0.3.0-rc.3' },
        properties: [
          { name: 'url', value: { value: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.3.0-rc.3' } },
          { name: 'invalid', value: { value: 'false' } },
        ],
        childIds: ['l-t'],
        backendDOMNodeId: 11,
      }),
      node({ nodeId: 'l-t', role: { value: 'StaticText' }, name: { value: 'v0.3.0-rc.3' } }),
      node({
        nodeId: 'dir',
        role: { value: 'link' },
        name: { value: 'apps, (Directory)' },
        properties: [{ name: 'url', value: { value: 'https://github.com/deepseek-ai/deepseek-harness/tree/main/apps' } }],
        childIds: ['dir-t'],
        backendDOMNodeId: 12,
      }),
      node({ nodeId: 'dir-t', role: { value: 'StaticText' }, name: { value: 'apps' } }),
      node({
        nodeId: 'assets',
        role: { value: 'button' },
        name: { value: 'Assets 3' },
        properties: [{ name: 'invalid', value: { value: 'false' } }],
        childIds: ['a-t1', 'a-ws', 'a-t2'],
        backendDOMNodeId: 13,
      }),
      node({ nodeId: 'a-t1', role: { value: 'StaticText' }, name: { value: 'Assets' } }),
      node({ nodeId: 'a-ws', role: { value: 'StaticText' }, name: { value: ' ' } }),
      node({ nodeId: 'a-t2', role: { value: 'StaticText' }, name: { value: '3' } }),
      node({
        nodeId: 'clipped-link',
        role: { value: 'link' },
        name: { value: longChild },
        childIds: ['clipped-t'],
        backendDOMNodeId: 14,
      }),
      node({ nodeId: 'clipped-t', role: { value: 'StaticText' }, name: { value: longChild } }),
      node({ nodeId: 'dup-list', role: { value: 'list' }, childIds: ['db0', 'db1', 'db2', 'db3'] }),
      ...[0, 1, 2, 3].flatMap(i => [
        node({ nodeId: `db${i}`, role: { value: 'button' }, name: { value: 'Assets 3' }, childIds: [`db${i}-a`, `db${i}-s`, `db${i}-n`], backendDOMNodeId: 100 + i }),
        node({ nodeId: `db${i}-a`, role: { value: 'StaticText' }, name: { value: 'Assets' } }),
        node({ nodeId: `db${i}-s`, role: { value: 'StaticText' }, name: { value: ' ' } }),
        node({ nodeId: `db${i}-n`, role: { value: 'StaticText' }, name: { value: '3' } }),
      ]),
    ]
    const outline = buildOutline(tree)
    const rendered = outline.lines.map(line => `${'  '.repeat(line.depth)}${line.text}`).join('\n')
    expect(rendered).not.toContain('invalid=false')
    expect(rendered).not.toContain('https://github.com')
    expect(rendered).not.toContain('text "v0.3.0-rc.3"')
    expect(rendered).not.toContain('text "apps"')
    expect(rendered).not.toContain('text "Assets"')
    expect(rendered).not.toContain('text "3"')
    expect(rendered).toContain('url=/deepseek-ai/deepseek-harness/releases/tag/v0.3.0-rc.3')
    expect(rendered).toContain('url=/deepseek-ai/deepseek-harness/tree/main/apps')
    expect(rendered).toContain('(folded) button "Assets 3" ×5')
    expect(outline.rows.filter(row => row.backendNodeId === 10 && row.anchor === true)).toHaveLength(1)
    expect(outline.rows.filter(row => row.backendNodeId === 11 && row.anchor !== true)).toHaveLength(1)
    expect(outline.unfoldedLines.some(line => line.full === longChild)).toBe(true)
    expect(outline.lines.some(line => line.text === 'text')).toBe(false)
  })

  it('从 DOMSnapshot 收集 [datetime]（含 shadow 子文本），在 outline 行保留 ISO 时间且不重复、不污染 fullText', () => {
    const captured = {
      strings: ['', 'datetime', '2026-12-17T11:51:53Z', '2026-12-16T08:22:41Z', '   ', 'x'.repeat(80), 'bad\nline'],
      documents: [{
        nodes: {
          backendNodeId: [100, 101, 102, 103, 104, 105, 106, 107],
          parentIndex: [-1, 0, 1, 2, 0, 0, 0, 0],
          attributes: [[], [1, 2], [], [], [1, 3], [1, 4], [1, 5], [1, 6]],
        },
      }],
    }
    const dtMap = collectDatetimeByBackendId(captured)
    expect(dtMap.get(101)).toBe('2026-12-17T11:51:53Z')
    expect(dtMap.get(103)).toBe('2026-12-17T11:51:53Z')
    expect(dtMap.get(104)).toBe('2026-12-16T08:22:41Z')
    expect(dtMap.has(100)).toBe(false)
    expect(dtMap.has(105)).toBe(false)
    expect(dtMap.has(106)).toBe(false)
    expect(dtMap.has(107)).toBe(false)

    const nodes: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['cell', 'same', 'already', 'dup'], backendDOMNodeId: 100 }),
      node({ nodeId: 'cell', role: { value: 'cell' }, name: { value: '4 days ago' }, childIds: ['rt'], backendDOMNodeId: 200 }),
      node({ nodeId: 'rt', role: { value: 'generic' }, childIds: ['rtText'], backendDOMNodeId: 101 }),
      node({ nodeId: 'rtText', role: { value: 'StaticText' }, name: { value: '4 days ago' }, backendDOMNodeId: 103 }),
      node({ nodeId: 'same', role: { value: 'StaticText' }, name: { value: '5 days ago' }, backendDOMNodeId: 104 }),
      node({ nodeId: 'already', role: { value: 'StaticText' }, name: { value: '2026-12-16T08:22:41Z' }, backendDOMNodeId: 104 }),
      node({ nodeId: 'dup', role: { value: 'cell' }, name: { value: '发布于' }, childIds: ['dupChild'], backendDOMNodeId: 104 }),
      node({ nodeId: 'dupChild', role: { value: 'StaticText' }, name: { value: '5 days ago' }, backendDOMNodeId: 104 }),
    ]
    const outline = buildOutline(nodes, DEFAULT_SNAPSHOT_LIMITS, { datetimeByBackendId: dtMap })
    const texts = outline.lines.map(line => line.text)
    expect(texts).toEqual([
      'text "4 days ago" [2026-12-17T11:51:53Z]',
      'text "5 days ago" [2026-12-16T08:22:41Z]',
      'text "2026-12-16T08:22:41Z"',
      'cell "发布于" [2026-12-16T08:22:41Z]',
      'text "5 days ago"',
    ])
    expect(outline.unfoldedLines.some(line => line.full?.includes('[2026-12-17'))).toBe(false)
  })

  it('省略 listitem 默认的 level=1，但保留 heading level=1 与嵌套 listitem level>=2', () => {
    const nodes: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['h1', 'l1', 'l2'] }),
      node({ nodeId: 'h1', role: { value: 'heading' }, name: { value: 'Title' }, properties: [{ name: 'level', value: { value: 1 } }], backendDOMNodeId: 1 }),
      node({ nodeId: 'l1', role: { value: 'listitem' }, properties: [{ name: 'level', value: { value: 1 } }] }),
      node({ nodeId: 'l2', role: { value: 'listitem' }, properties: [{ name: 'level', value: { value: 2 } }] }),
    ]
    const outline = buildOutline(nodes)
    expect(outline.lines.map(line => line.text)).toEqual([
      'heading "Title" level=1',
      'listitem',
      'listitem level=2',
    ])
  })

  it('省略 image 的 url=，压缩超长查询串与 40 位 commit SHA', () => {
    const sha = '1fe551f1c791a0495f9a32ad041f88d9a4680203'
    const nodes: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['img', 'signup', 'commit'], properties: [{ name: 'url', value: { value: 'https://github.com/vitejs/vite/releases' } }] }),
      node({ nodeId: 'img', role: { value: 'image' }, name: { value: '@bot' }, properties: [{ name: 'url', value: { value: 'https://avatars.githubusercontent.com/in/15368?s=40&v=4' } }] }),
      node({ nodeId: 'signup', role: { value: 'link' }, name: { value: 'Sign up' }, properties: [{ name: 'url', value: { value: 'https://github.com/signup?ref_cta=Sign+up&ref_loc=header+logged+out&ref_page=releases' } }], backendDOMNodeId: 1 }),
      node({ nodeId: 'commit', role: { value: 'link' }, name: { value: 'Commit' }, properties: [{ name: 'url', value: { value: `https://github.com/vitejs/vite/commit/${sha}` } }], backendDOMNodeId: 2 }),
    ]
    const outline = buildOutline(nodes)
    expect(outline.lines.map(line => line.text)).toEqual([
      'image "@bot"',
      'link "Sign up" url=/signup?…',
      'link "Commit" url=/vitejs/vite/commit/1fe551f…',
    ])
  })

  it('折叠 main 之前超过 15 行的 banner/navigation 并保留搜索控件与 find 底稿', () => {
    const navLinks: AxNode[] = Array.from({ length: 26 }, (_, i) =>
      node({ nodeId: `nav-${String(i)}`, role: { value: 'link' }, name: { value: `Nav ${String(i)}` }, backendDOMNodeId: 100 + i }),
    )
    const searchBtn = node({ nodeId: 'search', role: { value: 'button' }, name: { value: 'Search' }, backendDOMNodeId: 90 })
    const banner = node({ nodeId: 'banner', role: { value: 'banner' }, childIds: ['search', ...navLinks.map(n => n.nodeId)] })
    const main = node({ nodeId: 'main', role: { value: 'main' }, childIds: ['h1'] })
    const bodyHeading = node({ nodeId: 'h1', role: { value: 'heading' }, name: { value: 'Main Title' }, backendDOMNodeId: 4 })
    const nodes: AxNode[] = [
      node({ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['banner', 'main'] }),
      banner,
      searchBtn,
      ...navLinks,
      main,
      bodyHeading,
    ]
    const outline = buildOutline(nodes)
    const printed = outline.lines.map(l => l.text)
    expect(printed.some(t => t.startsWith('(folded) header/nav ×26 — use webpage_snapshot(query=...)'))).toBe(true)
    expect(printed).toContain('button "Search"')
    expect(printed).toContain('heading "Main Title"')
    expect(printed.some(t => t.includes('link "Nav 5"'))).toBe(false)
    expect(outline.unfoldedLines.some(l => l.text.includes('link "Nav 5"'))).toBe(true)
  })
})
