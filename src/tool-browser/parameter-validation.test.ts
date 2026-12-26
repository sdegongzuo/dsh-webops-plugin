import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply } from './index.ts'
import { resolveToolDefinition } from './test-legacy-compat.ts'

function mount() {
  const tools = new Map<string, ToolDefinition>()
  const dispatched: string[] = []
  const sentinel = new Error('服务已派发')
  const browser = new Proxy({}, { get: (_target, key) => key === 'onLeaseRelease' || key === 'onLeaseEnd'
    ? () => () => {}
    : () => { dispatched.push(String(key)); throw sentinel } })
  apply({ browser, tools: { register: (tool: ToolDefinition) => tools.set(tool.name, tool), get: () => undefined },
    systemPrompt: { section: () => {} }, effect: () => {}, on: () => () => {}, get: () => undefined,
    logger: { warn: () => {} } } as unknown as Context)
  const resolve = (name: string) => resolveToolDefinition(tools, name)
  const aliasTools = new Proxy(tools, { get(target, prop) {
    if (prop === 'get') return (name: string) => resolve(name) ?? target.get(name)
    if (typeof prop === 'string') { const resolved = resolve(prop); if (resolved !== undefined) return resolved }
    const value = Reflect.get(target, prop)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const execute = (name: string, args: unknown) => resolve(name)!.execute(args, { agent: { id: '验收对话' } } as unknown as ToolRunContext)
  return { tools: aliasTools, dispatched, sentinel, execute }
}

const basic: Record<string, Record<string, unknown>> = {
  webpage_tabs: { action: 'list' },
  webpage_navigate: { url: 'https://example.com/' }, webpage_snapshot: { session_id: 's1' },
  webpage_screenshot: { session_id: 's1' }, webpage_mouse: { session_id: 's1', action: 'click', ref: 'e1' },
  webpage_touch: { session_id: 's1', action: 'tap', ref: 'e1' },
  webpage_input: { session_id: 's1', action: 'fill', ref: 'e1', value: '' }, webpage_wait: { session_id: 's1', time_ms: 1 },
  webpage_debug: { session_id: 's1', action: 'console' },
  webpage_execute: { session_id: 's1', code: 'return 1;' }, webpage_find: { session_id: 's1', query: 'x' },
  webpage_element: { session_id: 's1', ref: 'e1' },
}

describe('网页工具统一参数边界', () => {
  it('webpage_execute help 优先：同传 code/session_id 被忽略且不派发服务', async () => {
    const h = mount()
    await expect(h.execute('webpage_execute', { help: 'script', session_id: 's1', code: 'return 1' }))
      .resolves.toMatchObject({ method: 'help', sdk_version: '2.4' })
    expect(h.dispatched).toEqual([])
  })

  it.each(Object.entries(basic))('%s 未知字段在任何服务调用前拒绝，并公开严格 schema', async (name, args) => {
    const h = mount()
    expect(h.tools.get(name)!.parameters.additionalProperties).toBe(false)
    await expect(h.execute(name, { ...args, unexpected_field: true })).rejects.toThrow(new RegExp(`BROWSER_INVALID_PARAMS.*${name}.*unexpected_field.*允许字段`))
    expect(h.dispatched).toEqual([])
  })

  it('full=true 冲突报错给出正文与全量大纲的正向替代', async () => {
    const h = mount()
    await expect(h.execute('webpage_snapshot', { session_id: 's1', view: 'content', full: true }))
      .rejects.toThrow('读正文用 view="content"（不加 full，截断后用 read 续读），读全量大纲用 full:true（不加 view/read/query）')
    expect(h.dispatched).toEqual([])
  })

  it.each([
    ['webpage_upload', { session_id: 's1', files: ['a.txt'] }, 'trigger_text'],
    ['webpage_upload', { session_id: 's1', files: ['a.txt'], ref: 'e1', trigger_text: '上传视频' }, '只能指定一个'],
    ['webpage_upload', { session_id: 's1', files: ['a.txt'], trigger_text: ' ' }, '非空'],
    ['webpage_upload', { session_id: 's1', files: ['a.txt'], ref: 'e1', region_ref: 'e285' }, 'region_ref'],
    ['webpage_upload', { session_id: 's1', files: ['a.txt'], trigger_text: '上传封面', region_ref: ' ' }, 'region_ref'],
    ['webpage_navigate', { session_id: 's1', url: 'https://example.com', history: 'back' }, '互斥'],
    ['webpage_navigate', { history: 'back' }, 'session_id'],
    ['webpage_navigate', { session_id: 's1' }, 'url 或 history'],
    ['webpage_input', { session_id: 's1', ref: 'e1', value: 'hi' }, 'action'],
    ['webpage_mouse', { session_id: 's1', action: 'scroll', delta_y: 200, observe: true }, 'webpage_snapshot(inspect_ref=...)'],
    ['webpage_tabs', { action: 'close' }, 'session_id'],
    ['webpage_debug', { session_id: 's1', action: 'network_body' }, 'request_id'],
    ['webpage_debug', { session_id: 's1', action: 'network_body', request_id: 'r1', limit: 10 }, 'limit'],
    ['webpage_debug', { session_id: 's1', action: 'console', url: '/api' }, 'url'],
    ['webpage_debug', { session_id: 's1', action: 'network_list', level: 'error' }, 'level'],
    ['webpage_wait', { session_id: 's1', text: 'x', time_ms: 1 }, '只能'],
    ['webpage_wait', { session_id: 's1', text: 'x', ref_state: 'hidden' }, 'ref_state'],
    ['webpage_wait', { session_id: 's1', text: 'x', timeout_ms: 0 }, 'timeout_ms'],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', timeout_ms: 200 }, 'timeout_ms'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', timeout_ms: 200, observe: false }, 'timeout_ms'],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', wait_text: '   ' }, 'wait_text'],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', region_ref: 'e2' }, 'region_ref'],
    ['webpage_wait', { session_id: 's1', text: 'x', region_ref: ' ' }, 'region_ref'],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', observe: true, observe_ref: 'e2' }, 'observe_ref'],
    ['webpage_snapshot', { session_id: 's1', region: { x: 0, y: 0, width: -1, height: 10 } }, 'region.width'],
    ['webpage_snapshot', { session_id: 's1', region: { x: 0, y: 0, width: 10, height: 10, extra: 1 } }, 'region'],
    ['webpage_mouse', { session_id: 's1', action: 'scroll', delta_y: Infinity }, 'delta_y'],
    ['webpage_mouse', { session_id: 's1', action: 'scroll', delta_y: NaN }, 'delta_y'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: '中' }, 'ASCII'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: '🙂' }, 'ASCII'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: '\x7f' }, 'ASCII'],
    ['webpage_mouse', { session_id: ' ', action: 'click', ref: 'e1' }, 'session_id'],
    ['webpage_snapshot', { session_id: 's1', query: '/[/i' }, '正则'],
    ['webpage_snapshot', { session_id: 's1', query: 'x', read: { observation_id: 1, line: -1, offset: 0 } }, 'read.line'],
    ['webpage_snapshot', { session_id: 's1', query: 'x', read: { observation_id: 1, line: 0, offset: -1 } }, 'read.offset'],
    ['webpage_snapshot', { session_id: 's1', query: 'x', read: { observation_id: 1, line: 0, offset: 0, unexpected: true } }, 'read.unexpected'],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', observe: 'yes', timeout_ms: 200 }, 'boolean'],
    ['webpage_mouse', { session_id: 's1', action: 'drag', from_x: 0.138, from_y: 0.703, delta_x: 2, delta_y: 0 }, 'action=drag 必须提供 ref'],
    ['webpage_mouse', { session_id: 's1', action: 'click' }, 'action=click 必须提供 ref'],
    ['webpage_mouse', { session_id: 's1', action: 'hover' }, 'action=hover 必须提供 ref'],
    ['webpage_mouse', { session_id: 's1', action: 'hold', ref: 'e1', duration_ms: 30001 }, 'duration_ms'],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', duration_ms: 100 }, 'duration_ms 仅在 action=hold 时允许'],
    ['webpage_touch', { session_id: 's1', action: 'double_tap', ref: 'e1' }, 'action'],
    ['webpage_touch', { session_id: 's1', action: 'swipe', ref: 'e1' }, '必须二选一'],
    ['webpage_touch', { session_id: 's1', action: 'swipe', ref: 'e1', delta_x: 0, delta_y: 0 }, '不能为 0'],
    ['webpage_touch', { session_id: 's1', action: 'tap', ref: 'e1', delta_x: 10 }, '仅在 action=swipe 时允许'],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '' }, '非空'],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', steps: [] }, '1 到 32'],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', steps: ['ni', ''] }, '每项必须是非空字符串'],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', steps: Array(33).fill('a') }, '1 到 32'],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', steps: Array(32).fill('a') }, '合计最多 32'],
    ['webpage_input', { session_id: 's1', action: 'fill', ref: 'e1', value: '你好', steps: ['ni'] }, 'steps 仅在 action=compose'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', cancel: true }, 'cancel 仅在 action=compose'],
  ] as const)('%s 拒绝非法契约并指出字段 %s', async (name, args, hint) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toThrow('BROWSER_INVALID_PARAMS')
    await expect(h.execute(name, args)).rejects.toThrow(hint)
    expect(h.dispatched).toEqual([])
  })

  it.each([
    ['webpage_navigate', {}],
    ['webpage_navigate', { url: 'https://example.com/' }],
    ['webpage_navigate', { session_id: 's1', history: 'back' }],
    ['webpage_input', { session_id: 's1', action: 'fill', ref: 'e1', value: '' }],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: ' ' }],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Space' }],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', observe: true, region_ref: 'e2' }],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', wait_text: '完成', region_ref: 'e2' }],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', wait_text: 'Saved', observe: false }],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', observe: true, timeout_ms: 200 }],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', observe: true, timeout_ms: 200 }],
    ['webpage_wait', { session_id: 's1', text: '完成', region_ref: 'e2' }],
    ['webpage_snapshot', { session_id: 's1', region: 'e1' }],
    ['webpage_screenshot', { session_id: 's1', ref: 'e1', full_page: false }],
    ['webpage_debug', { session_id: 's1', action: 'console', text: '' }],
    ['webpage_debug', { session_id: 's1', action: 'network_list', url: '' }],
    ['webpage_upload', { session_id: 's1', trigger_text: '拖拽图片或点击上传', region_ref: 'e285', files: ['D:\\Temp\\cover_small.jpg'] }],
    ['webpage_mouse', { session_id: 's1', action: 'scroll', delta_y: 0.5 }],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', observe: 'true', timeout_ms: 200 }],
    ['webpage_mouse', { session_id: 's1', action: 'click', ref: 'e1', observe: ' TRUE ', region_ref: 'e2' }],
    ['webpage_mouse', { session_id: 's1', action: 'hold', ref: 'e1', duration_ms: 0 }],
    ['webpage_mouse', { session_id: 's1', action: 'hold', ref: 'e1', duration_ms: 500, observe: true, region_ref: 'e2' }],
    ['webpage_touch', { session_id: 's1', action: 'tap', ref: 'e1' }],
    ['webpage_touch', { session_id: 's1', action: 'long_press', ref: 'e1', duration_ms: 650, observe: true }],
    ['webpage_touch', { session_id: 's1', action: 'swipe', ref: 'e1', to_ref: 'e2', duration_ms: 200, wait_text: '完成' }],
    ['webpage_touch', { session_id: 's1', action: 'swipe', ref: 'e1', delta_x: 120, delta_y: 0 }],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', observe: true }],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', steps: ['ni', 'nihao'], observe: true }],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', value: '你好', steps: ['ni', 'nihao'], cancel: true }],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', steps: ['ni', 'nihao'], cancel: true }],
    ['webpage_input', { session_id: 's1', action: 'compose', ref: 'e1', steps: ['ni'], cancel: true, value: '' }],
    ['webpage_snapshot', { session_id: 's1', region: { x: 0, y: 0, width: 10, height: 10 } }],
  ] as const)('%s 合法边界保持可派发，服务异常不改写为参数错误', async (name, args) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toBe(h.sentinel)
    const tracksNetwork = (name === 'webpage_mouse' || name === 'webpage_touch' || name === 'webpage_input')
      && (('observe' in args && String(args.observe).trim().toLowerCase() === 'true') || 'wait_text' in args)
    if (tracksNetwork) {
      expect(h.dispatched).toEqual(['network', 'console', 'mutate'])
    } else expect(h.dispatched).toHaveLength(1)
  })

  it('冻结入参里的字符串布尔仍能归一化，且原对象不被改写', async () => {
    const h = mount()
    const frozen = Object.freeze({ session_id: 's1', ref: 'e1', observe: 'true', region_ref: 'e2', timeout_ms: 200 })
    await expect(h.execute('webpage_mouse', { ...frozen, action: 'click' })).rejects.toBe(h.sentinel)
    expect(h.dispatched).toEqual(['network', 'console', 'mutate'])
    expect(frozen.observe).toBe('true')
  })

  it('webpage_tabs records 查询无需 session_id，不再被误判为参数错误', async () => {
    const h = mount()
    await expect(h.execute('webpage_tabs', { action: 'records', lod: 0 }))
      .rejects.toMatchObject({ code: 'BROWSER_RECORDS_UNAVAILABLE' })
  })
})

describe('region 参数契约', () => {
  it.each([
    ['webpage_wait', { session_id: 's1', text: 'x', region_tail: true, region_ref: 'e2' }, 'region_tail'],
    ['webpage_snapshot', { session_id: 's1', region: 'tail', view: 'content' }, 'region'],
    ['webpage_snapshot', { session_id: 's1', region: '   ' }, '非空'],
    ['webpage_snapshot', { session_id: 's1', region: { x: 0, y: 0, width: 0, height: 10 } }, 'region.width'],
  ] as const)('%s 拒绝互相矛盾的尾部读取参数 %s', async (name, args, hint) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toThrow('BROWSER_INVALID_PARAMS')
    await expect(h.execute(name, args)).rejects.toThrow(hint)
    expect(h.dispatched).toEqual([])
  })

  it.each([
    ['webpage_wait', { session_id: 's1', text: '本轮完成', region_tail: true }],
    ['webpage_snapshot', { session_id: 's1', region: 'tail' }],
    ['webpage_snapshot', { session_id: 's1', region: 'viewport' }],
    ['webpage_snapshot', { session_id: 's1', region: { x: 0, y: 0, width: 10, height: 10 } }],
  ] as const)('%s 合法尾部读取可派发', async (name, args) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
  })

  it('fill 支持 observe 参数，无效 timeout_ms 组合仍被拒绝且不派发', async () => {
    const h = mount()
    await expect(h.execute('webpage_input', { session_id: 's1', action: 'fill', ref: 'e1', value: '你好', observe: true }))
      .rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
    await expect(h.execute('webpage_input', { session_id: 's1', action: 'fill', ref: 'e1', value: '你好', timeout_ms: 5000 }))
      .rejects.toThrow('BROWSER_INVALID_PARAMS')
    expect(h.dispatched).toHaveLength(1)
  })

  it('webpage_wait 未知字段或仅传 timeout_ms 时给出合法示例与延时提示', async () => {
    const h = mount()
    await expect(h.execute('webpage_wait', { session_id: 's1', wait_text: '完成' })).rejects.toThrow(/"text":"完成".*"time_ms":2000/)
    await expect(h.execute('webpage_wait', { session_id: 's1', duration_ms: 2000 })).rejects.toThrow(/"time_ms":2000/)
    await expect(h.execute('webpage_wait', { session_id: 's1', timeout_ms: 5000 })).rejects.toThrow(/固定延时请用 time_ms/)
    expect(h.dispatched).toEqual([])
  })

  it('webpage_navigate 的 new_tab 仅在省略 session_id 时允许', async () => {
    const h = mount()
    await expect(h.execute('webpage_navigate', { session_id: 's1', url: 'https://example.com', new_tab: true }))
      .rejects.toThrow(/BROWSER_INVALID_PARAMS[\s\S]*new_tab 仅在省略 session_id 时允许/)
    expect(h.dispatched).toEqual([])
    await expect(h.execute('webpage_navigate', { url: 'https://example.com', new_tab: true })).rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
  })

  it('webpage_input(select) 允许 observe / wait_text / timeout_ms / region_ref', async () => {
    const h = mount()
    await expect(h.execute('webpage_input', {
      session_id: 's1',
      action: 'select',
      ref: 'e1',
      value: 'shanghai',
      observe: true,
      timeout_ms: 5000,
      region_ref: 'e2',
    })).rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
  })
})

describe('AC-28 view/section 参数契约', () => {
  it.each([
    ['webpage_navigate', { url: 'https://example.com', view: 'outline', section: '运行' }, 'view="outline"'],
    ['webpage_navigate', { url: 'https://example.com', view: 'content', observe: false }, 'observe=false'],
    ['webpage_navigate', { url: 'https://example.com', section: '运行', observe: false }, 'observe=false'],
    ['webpage_navigate', { url: 'https://example.com', section: '   ' }, '非空'],
    ['webpage_snapshot', { session_id: 's1', view: 'outline', section: '运行' }, 'view="outline"'],
    ['webpage_snapshot', { session_id: 's1', section: '  ' }, '非空'],
    ['webpage_snapshot', { session_id: 's1', view: 'content', region: 'e1' }, 'region'],
    ['webpage_snapshot', { session_id: 's1', view: 'content', region: 'viewport' }, 'region'],
    ['webpage_snapshot', { session_id: 's1', view: 'content', region: 'tail' }, 'region'],
    ['webpage_snapshot', { session_id: 's1', view: 'content', region: { x: 0, y: 0, width: 10, height: 10 } }, 'region'],
    ['webpage_snapshot', { session_id: 's1', view: 'content', incremental: true }, 'incremental'],
    ['webpage_snapshot', { session_id: 's1', view: 'content', full: true }, 'full'],
  ] as const)('%s 拒绝非法 view/section 组合 %s', async (name, args, hint) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toThrow('BROWSER_INVALID_PARAMS')
    await expect(h.execute(name, args)).rejects.toThrow(hint)
    expect(h.dispatched).toEqual([])
  })

  it.each([
    ['webpage_navigate', { url: 'https://example.com', view: 'content' }],
    ['webpage_navigate', { url: 'https://example.com', section: '运行' }],
    ['webpage_snapshot', { session_id: 's1', view: 'content' }],
    ['webpage_snapshot', { session_id: 's1', section: '运行' }],
    ['webpage_snapshot', { session_id: 's1', view: 'content', section: '运行' }],
    ['webpage_snapshot', { session_id: 's1', view: 'content', read: { offset: 0, limit: 100 } }],
    ['webpage_snapshot', { session_id: 's1', view: 'outline' }],
  ] as const)('%s 合法 view/section 参数放行', async (name, args) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
  })
})

describe('AC-32 modifiers 参数契约', () => {
  it.each([
    ['webpage_input', { session_id: 's1', action: 'fill', ref: 'e1', value: 'x', modifiers: ['Shift'] }, 'action=press'],
    ['webpage_input', { session_id: 's1', action: 'select', ref: 'e1', value: 'x', modifiers: ['Control'] }, 'action=press'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', modifiers: ['Shift', 'Shift'] }, '重复'],
    ['webpage_input', { session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', modifiers: ['Super'] }, 'modifiers'],
  ] as const)('%s 拒绝非法 modifiers 组合 %s', async (name, args, hint) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toThrow('BROWSER_INVALID_PARAMS')
    await expect(h.execute(name, args)).rejects.toThrow(hint)
    expect(h.dispatched).toEqual([])
  })

  it('action=press 允许合法 modifiers 组合并派发', async () => {
    const h = mount()
    await expect(h.execute('webpage_input', {
      session_id: 's1', action: 'press', ref: 'e1', key: 'Enter', modifiers: ['Control', 'Shift'],
    })).rejects.toBe(h.sentinel)
    expect(h.dispatched).toEqual(['mutate'])
  })
})

describe('参数自纠正与缓存续读契约', () => {
  it.each([
    ['webpage_navigate', { session_id: 's1', url: 'https://example.com', wait_ms: 1000 }, ['webpage_snapshot', 'observe:true', '示例']],
    ['webpage_find', { session_id: 's1', text: 'Load more' }, ['query']],
    ['webpage_find', { session_id: 's1', query: 'x', observation_id: 1, line: 0, offset: 0 }, ['read:{observation_id,offset,limit}', 'start_line']],
    ['webpage_snapshot', { session_id: 's1', content: true }, ['view:"content"', 'section']],
    ['webpage_snapshot', { session_id: 's1', offset: 10, limit: 100 }, ['read:{observation_id,offset,limit}']],
    ['webpage_wait', { session_id: 's1', time_ms: 100, observe: true }, ['始终自动附观察', '删除 observe']],
    ['webpage_wait', { session_id: 's1', wait_ms: 1000 }, ['time_ms', '示例']],
    ['webpage_execute', { session_id: 's1', code: 'return 1', wait_text: 'x' }, ['observe', 'webpage_snapshot']],
  ] as const)('%s 未知字段错误给出可操作修正提示', async (name, args, hints) => {
    const h = mount()
    await expect(h.execute(name, args)).rejects.toThrow('BROWSER_INVALID_PARAMS')
    for (const hint of hints) await expect(h.execute(name, args)).rejects.toThrow(hint)
    expect(h.dispatched).toEqual([])
  })

  it('execute page+max_ops 与 snapshot content+region 给出替代做法', async () => {
    const h = mount()
    await expect(h.execute('webpage_execute', { session_id: 's1', code: 'return 1', max_ops: 2 }))
      .rejects.toThrow(/mode="script"/)
    await expect(h.execute('webpage_snapshot', { session_id: 's1', view: 'content', region: 'e1' }))
      .rejects.toThrow(/section="<标题>"|read:\{observation_id,offset,limit\}/)
    expect(h.dispatched).toEqual([])
  })

  it.each([
    ['read 与其他参数同用', { session_id: 's1', region: 'e1', read: { observation_id: 1, offset: 0, limit: 100 } }, 'read 续读不能与 region 同用'],
    ['read.offset 为负', { session_id: 's1', read: { offset: -1 } }, 'read.offset'],
    ['read.limit 非正整数', { session_id: 's1', read: { limit: 0 } }, 'read.limit'],
    ['read.observation_id 非法', { session_id: 's1', read: { observation_id: 0 } }, 'read.observation_id'],
  ] as const)('%s 拒绝非法续读参数', async (_label, args, hint) => {
    const h = mount()
    await expect(h.execute('webpage_snapshot', args)).rejects.toThrow('BROWSER_INVALID_PARAMS')
    await expect(h.execute('webpage_snapshot', args)).rejects.toThrow(hint)
    expect(h.dispatched).toEqual([])
  })

  it('read.limit 超过单次上限不再硬拒', async () => {
    const h = mount()
    await expect(h.execute('webpage_snapshot', { session_id: 's1', read: { limit: 20000 } })).rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
  })
})

describe('wait.ref 选择器误传拦截', () => {
  it.each([
    '[data-ready="true"]',
    '#submit',
    '.card > button',
    'button:disabled',
    'div span',
  ])('webpage_snapshot wait.ref=%s 返回 BROWSER_INVALID_PARAMS 并含指路且不派发', async (ref) => {
    const h = mount()
    await expect(h.execute('webpage_snapshot', { session_id: 's1', wait: { ref } }))
      .rejects.toMatchObject({
        code: 'BROWSER_INVALID_PARAMS',
        message: expect.stringMatching(/webpage_execute[\s\S]*readySelector/),
      })
    expect(h.dispatched).toEqual([])
  })

  it.each([
    '[data-ready="true"]',
    '#submit',
    '.card > button',
  ])('webpage_wait ref=%s 返回 BROWSER_INVALID_PARAMS 并含指路且不派发', async (ref) => {
    const h = mount()
    await expect(h.execute('webpage_wait', { session_id: 's1', ref }))
      .rejects.toMatchObject({
        code: 'BROWSER_INVALID_PARAMS',
        message: expect.stringMatching(/webpage_execute[\s\S]*readySelector/),
      })
    expect(h.dispatched).toEqual([])
  })

  it.each(['e1', 'e999', 'f1_e3', 'ref-bad'])('非选择器 ref=%s 保持放行至服务层', async (ref) => {
    const h = mount()
    await expect(h.execute('webpage_snapshot', { session_id: 's1', wait: { ref } }))
      .rejects.toBe(h.sentinel)
    expect(h.dispatched).toHaveLength(1)
  })
})
