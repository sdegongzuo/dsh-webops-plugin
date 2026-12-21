import { describe, expect, it } from 'vitest'
import { rememberSnapshot, searchOutline, SNAPSHOT_TEXT_CACHE_CHARS, type SnapshotCache } from './snapshot-cache.ts'

describe('观察缓存与完整正文检索', () => {
  it('复选框先于同项标签时，find 上下文取本项后续文本，不借用前一列表项', () => {
    const outline = [
      '- text "Mark all as complete"',
      '- list',
      '  - listitem',
      '    - checkbox "Toggle Todo" checked=true [ref=e1]',
      '    - text "待办甲"',
      '  - listitem',
      '    - checkbox "Toggle Todo" checked=false [ref=e2]',
      '    - text "待办乙"',
    ].join('\n')
    const entry = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: ['e1', 'e2'].map(ref => ({ ref, role: 'checkbox', name: 'Toggle Todo' })),
    }, outline)
    const matches = searchOutline(entry, line => line.includes('Toggle Todo'), 10)
    expect(matches.map(match => ({ ref: match.ref, context: match.context }))).toEqual([
      { ref: 'e1', context: 'text "待办甲"' },
      { ref: 'e2', context: 'text "待办乙"' },
    ])
  })

  it.each([
    {
      name: '表格行内后续单元格',
      outline: '- table\n  - row\n    - checkbox "选择" [ref=e1]\n    - cell "项目甲"\n  - row\n    - cell "项目乙"',
      context: 'cell "项目甲"',
    },
    {
      name: '嵌套无名组沿用同一列表项标签',
      outline: '- list\n  - listitem\n    - group\n      - checkbox "选择" [ref=e1]\n    - text "项目甲"',
      context: 'text "项目甲"',
    },
    {
      name: '命名区块作为本区块兜底',
      outline: '- text "别的内容"\n- group "账号"\n  - checkbox "选择" [ref=e1]',
      context: 'group "账号"',
    },
    {
      name: '无标签条目不借用其他条目',
      outline: '- list\n  - listitem\n    - text "项目甲"\n  - listitem\n    - checkbox "选择" [ref=e1]\n  - listitem\n    - text "项目丙"',
      context: undefined,
    },
  ])('$name', ({ outline, context }) => {
    const entry = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false, refs: [{ ref: 'e1', role: 'checkbox', name: '选择' }],
    }, outline)
    expect(searchOutline(entry, line => line.includes('[ref=e1]'), 10)[0]?.context).toBe(context)
  })

  it('多列表格行保留行首编号与后续单元格去重上下文，不跨行借用', () => {
    const outline = [
      '- table',
      '  - row',
      '    - cell "E4-001"',
      '    - cell "客户甲"',
      '    - cell "客户甲"',
      '    - cell',
      '      - button "详情" [ref=e1]',
      '  - row',
      '    - cell "E4-002"',
      '    - cell "客户乙"',
      '    - button "详情" [ref=e2]',
      '  - row',
      '    - button "详情" [ref=e3]',
    ].join('\n')
    const entry = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: ['e1', 'e2', 'e3'].map(ref => ({ ref, role: 'button', name: '详情' })),
    }, outline)
    const matches = searchOutline(entry, line => line.includes('button "详情"'), 10)
    expect(matches.map(match => ({ ref: match.ref, context: match.context }))).toEqual([
      { ref: 'e1', context: 'cell "E4-001" | cell "客户甲"' },
      { ref: 'e2', context: 'cell "E4-002" | cell "客户乙"' },
      { ref: 'e3', context: undefined },
    ])
  })

  it('动态列表行保留编号与状态，且非条目作用域仍只保留最近一条前文', () => {
    const outline = [
      '- main',
      '  - text "页面说明"',
      '  - text "最近提示"',
      '  - list',
      '    - listitem level=1',
      '      - text "编号：T-003"',
      '      - text "批次 r1"',
      '      - button "处理" invalid=false [ref=e1]',
      '    - listitem level=1',
      '      - text "编号：T-004"',
      '      - text "批次 r2"',
      '      - group',
      '        - button "处理" invalid=false [ref=e2]',
      '  - button "全局提交" [ref=e3]',
    ].join('\n')
    const entry = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: [
        { ref: 'e1', role: 'button', name: '处理' },
        { ref: 'e2', role: 'button', name: '处理' },
        { ref: 'e3', role: 'button', name: '全局提交' },
      ],
    }, outline)
    expect(searchOutline(entry, line => line.includes('button "处理"'), 10).map(m => ({ ref: m.ref, context: m.context }))).toEqual([
      { ref: 'e1', context: 'text "编号：T-003" | text "批次 r1"' },
      { ref: 'e2', context: 'text "编号：T-004" | text "批次 r2"' },
    ])
    expect(searchOutline(entry, line => line.includes('全局提交'), 10)[0]?.context).toBe('text "最近提示"')
  })

  it('表格行前置标识超长时保住行首编号并严格遵守 80 字符预算', () => {
    const outline = [
      '- table',
      '  - row',
      '    - cell "E4-001"',
      `    - cell "${'备注信息很长'.repeat(20)}"`,
      '    - cell "待处理"',
      '    - button "详情" [ref=e1]',
    ].join('\n')
    const entry = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false, refs: [{ ref: 'e1', role: 'button', name: '详情' }],
    }, outline)
    const context = searchOutline(entry, line => line.includes('[ref=e1]'), 10)[0]?.context
    expect(context).toBeDefined()
    expect(context!.startsWith('cell "E4-001" | cell "')).toBe(true)
    expect(context!.length).toBeLessThanOrEqual(80)
    expect(context!.endsWith('…')).toBe(true)
  })

  it('整份正文缓存有总预算，超限明确标记，代码同组重复引用不重复消耗预算', () => {
    const cache: SnapshotCache = new Map()
    const entry = rememberSnapshot(cache, { session_id: 's1', refs: [], truncated: false }, '- text "code"', undefined,
      [{ line: 2, text: 'x'.repeat(SNAPSHOT_TEXT_CACHE_CHARS) }], [
        { line: 0, text: 'return 1;', blockId: 'code-a' },
        { line: 1, text: 'return 1;', blockId: 'code-a' },
      ])
    expect(entry.textBlocks?.[0]?.text).toBe('return 1;')
    expect(entry.textBlocks?.[1]?.text).toBe('return 1;')
    expect(entry.fullTexts?.[0]?.text.length).toBe(SNAPSHOT_TEXT_CACHE_CHARS - 'return 1;'.length)
    expect(entry.fullTexts?.[0]?.sourceTruncated).toBe(true)
  })
  it('尾部关键词参与默认与正则匹配，完整读取保留空白；默认不回传整段正文', () => {
    const cache: SnapshotCache = new Map()
    const original = '背景'.repeat(300) + '\n\n  TAIL-DEPLOY-739'
    const entry = rememberSnapshot(cache, { session_id: 's1', refs: [], truncated: false }, '- text "背景…"', undefined, [{ line: 0, text: original }])
    const plain = searchOutline(entry, text => text.includes('TAIL-DEPLOY-739'), 5)
    expect(plain).toHaveLength(1)
    expect(plain[0]?.text).toBeUndefined()
    const full = searchOutline(entry, text => /tail-deploy-\d+/i.test(text), 5, true)
    expect(full[0]?.text).toBe(original)
    expect(full[0]?.ref).toBe('')
  })

  it('正文块可独立命中，正文和大纲同时命中只产生一项', () => {
    const cache: SnapshotCache = new Map()
    const block = 'function main() {\n  return 739;\n}'
    const entry = rememberSnapshot(cache, { session_id: 's1', refs: [], truncated: false }, '- text "function main"', undefined, [], [{ line: 0, text: block }])
    expect(searchOutline(entry, text => text.includes('739'), 5, true)[0]?.block).toBe(block)
    expect(searchOutline(entry, text => text.includes('main'), 5, true)).toHaveLength(1)
  })

  it('区域覆盖搜索范围但观察序号不随清空或另一会话重置', () => {
    const cache: SnapshotCache = new Map()
    const snapshot = { session_id: 's1', refs: [], truncated: false }
    const full = rememberSnapshot(cache, snapshot, '- heading "甲"\n- heading "乙"')
    const region = rememberSnapshot(cache, snapshot, '- heading "甲"', 'ref:e1')
    expect(region.observationId).toBeGreaterThan(full.observationId)
    expect(region.region).toBe('ref:e1')
    expect(searchOutline(region, text => text.includes('乙'), 5)).toEqual([])
    cache.clear()
    const next = rememberSnapshot(cache, { ...snapshot, session_id: 's2' }, '- text "新观察"')
    expect(next.observationId).toBeGreaterThan(region.observationId)
    const independent = rememberSnapshot(new Map(), snapshot, '- text "另一个插件实例"')
    expect(independent.observationId).toBe(1)
  })

  it('同一正文组只返回一次，同文的不同章节分别保留', () => {
    const cache: SnapshotCache = new Map()
    const entry = rememberSnapshot(cache, { session_id: 's1', refs: [], truncated: false },
      '- text "const"\n- text "return"\n- text "另一节const"', undefined, [], [
        { line: 0, text: 'const a = 1;\nreturn a;', blockId: 'code-a' },
        { line: 1, text: 'const a = 1;\nreturn a;', blockId: 'code-a' },
        { line: 2, text: 'const a = 1;\nreturn a;', blockId: 'code-b' },
      ])
    const matches = searchOutline(entry, text => text.includes('return'), 10, true)
    expect(matches).toHaveLength(2)
    expect(matches.map(match => match.block)).toEqual(['const a = 1;\nreturn a;', 'const a = 1;\nreturn a;'])
  })

  it('局部快照保留最近整页缓存 fullSnapshot，多次局部读取不丢失整页底稿，新整页快照则替换它', () => {
    const cache: SnapshotCache = new Map()
    const snap = { session_id: 's1', refs: [], truncated: false }
    const full1 = rememberSnapshot(cache, snap, '- heading "第1章"\n- heading "第2章"')
    expect(full1.fullSnapshot).toBeUndefined()

    const reg1 = rememberSnapshot(cache, snap, '- heading "第1章"', 'ref:e1')
    expect(reg1.region).toBe('ref:e1')
    expect(reg1.fullSnapshot).toBe(full1)

    const reg2 = rememberSnapshot(cache, snap, '- heading "第2章"', 'ref:e2')
    expect(reg2.fullSnapshot).toBe(full1)

    const full2 = rememberSnapshot(cache, snap, '- heading "新版第1章"')
    expect(full2.fullSnapshot).toBeUndefined()
    const reg3 = rememberSnapshot(cache, snap, '- heading "新版局部"', 'ref:e3')
    expect(reg3.fullSnapshot).toBe(full2)
  })

  it('跨 epoch 局部快照不保留旧纪元整页缓存，防止陈旧 ref 复活', () => {
    const cache: SnapshotCache = new Map()
    const fullE1 = rememberSnapshot(cache, { session_id: 's1', epoch: 1, refs: [], truncated: false }, '- heading "旧页"')
    const regSameEpoch = rememberSnapshot(cache, { session_id: 's1', epoch: 1, refs: [], truncated: false }, '- heading "旧页局部"', 'ref:e1')
    expect(regSameEpoch.fullSnapshot).toBe(fullE1)

    const regNewEpoch = rememberSnapshot(cache, { session_id: 's1', epoch: 2, refs: [], truncated: false }, '- heading "新页局部"', 'viewport')
    expect(regNewEpoch.fullSnapshot).toBeUndefined()
  })

  it('GitHub Releases 形状：控件不自引用子孙 text，无名 group 优先继承父命名区块或最近前置 heading（AC-25）', () => {
    // 场景 A：有子 text + 父 region "v0.3.0-rc.4"
    const outlineA = [
      '- region "v0.3.0-rc.4"',
      '  - heading "v0.3.0-rc.4" level=2 [anchor=e1]',
      '  - text "koalazf99"',
      '  - group',
      '    - button "Assets 3" [ref=e2]',
      '      - text "Assets"',
      '      - text "3"',
    ].join('\n')
    const entryA = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: [
        { ref: 'e1', role: 'heading', name: 'v0.3.0-rc.4' },
        { ref: 'e2', role: 'button', name: 'Assets 3' },
      ],
    }, outlineA)
    expect(searchOutline(entryA, line => line.includes('[ref=e2]'), 5)[0]?.context).toBe('region "v0.3.0-rc.4"')

    // 场景 B：折叠掉子 text 后 + 无 region 仅 main > heading
    const outlineB = [
      '- main',
      '  - heading "v0.3.0-rc.4" level=2 [anchor=e1]',
      '  - text "koalazf99"',
      '  - group',
      '    - button "Assets 3" [ref=e2]',
    ].join('\n')
    const entryB = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: [
        { ref: 'e1', role: 'heading', name: 'v0.3.0-rc.4' },
        { ref: 'e2', role: 'button', name: 'Assets 3' },
      ],
    }, outlineB)
    expect(searchOutline(entryB, line => line.includes('[ref=e2]'), 5)[0]?.context).toBe('heading "v0.3.0-rc.4" level=2')

    // 场景 C：无标签 listitem/row 在 region 与 heading 内仍保持隔离，不泄露外部上下文
    const outlineC = [
      '- region "v0.3.0-rc.4"',
      '  - heading "v0.3.0-rc.4" level=2 [anchor=e1]',
      '  - list',
      '    - listitem',
      '      - button "操作" [ref=e2]',
      '  - table',
      '    - row',
      '      - button "详情" [ref=e3]',
    ].join('\n')
    const entryC = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: [
        { ref: 'e1', role: 'heading', name: 'v0.3.0-rc.4' },
        { ref: 'e2', role: 'button', name: '操作' },
        { ref: 'e3', role: 'button', name: '详情' },
      ],
    }, outlineC)
    expect(searchOutline(entryC, line => line.includes('[ref=e2]'), 5)[0]?.context).toBeUndefined()
    expect(searchOutline(entryC, line => line.includes('[ref=e3]'), 5)[0]?.context).toBeUndefined()

    // 场景 D：控件下有深层子孙 text 时，后向扫描跳过子孙，仍取同层后续 sibling text
    const outlineD = [
      '- list',
      '  - listitem',
      '    - checkbox "选择" [ref=e1]',
      '      - text "选择"',
      '    - text "项目甲"',
    ].join('\n')
    const entryD = rememberSnapshot(new Map(), {
      session_id: 's1', truncated: false,
      refs: [{ ref: 'e1', role: 'checkbox', name: '选择' }],
    }, outlineD)
    expect(searchOutline(entryD, line => line.includes('[ref=e1]'), 5)[0]?.context).toBe('text "项目甲"')
  })
})
