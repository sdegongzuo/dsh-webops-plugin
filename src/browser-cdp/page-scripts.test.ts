import { describe, expect, it } from 'vitest'

import { COMPOSE_PREP_FUNCTION, FILL_FUNCTION, TRANSIENT_OVERLAY_PROBE_EXPRESSION } from './page-scripts.ts'

function fill(element: object, value: string): string {
  const script = new Function(`return ${FILL_FUNCTION}`) as () => (this: object, value: string) => string
  return script().call(element, value)
}

describe('FILL_FUNCTION select', () => {
  it('按选项文字选中，不清空 option', () => {
    const events: string[] = []
    const option = { value: 'b', label: '乙', textContent: '乙', selected: false }
    const element = {
      tagName: 'SELECT',
      options: [{ value: 'a', label: '甲', textContent: '甲', selected: true }, option],
      value: 'a',
      dispatchEvent: (event: Event) => { events.push(event.type) },
    }
    expect(fill(element, '乙')).toBe('select')
    expect(element.value).toBe('b')
    expect(option.selected).toBe(true)
    expect(events).toEqual(['input', 'change'])
  })

  it('没有匹配项时不改选项、不派发事件', () => {
    const element = {
      tagName: 'SELECT',
      options: [{ value: 'a', label: '甲', textContent: '甲', selected: true }],
      value: 'a',
      textContent: '甲',
      dispatchEvent: () => { throw new Error('should not dispatch') },
    }
    expect(fill(element, '丙')).toBe('select-miss')
    expect(element.value).toBe('a')
    expect(element.textContent).toBe('甲')
  })

  it('拒绝禁用、只读、超长和非文本控件，且不派发输入事件', () => {
    const events: string[] = []
    const dispatch = () => { events.push('event') }
    const input = (extra: Record<string, unknown>) => ({
      tagName: 'INPUT', type: 'text', value: '原', maxLength: -1, dispatchEvent: dispatch, ...extra,
    })
    expect(fill(input({ disabled: true }), '改')).toBe('disabled')
    expect(fill(input({ readOnly: true }), '改')).toBe('readonly')
    expect(fill(input({ maxLength: 5, value: '原' }), '123456')).toBe('maxlength')
    expect(fill(input({ maxLength: 5, value: '原' }), '12345')).toBe('value')
    expect(fill(input({ maxLength: 0, value: '' }), 'a')).toBe('maxlength')
    expect(fill(input({ maxLength: 0, value: '' }), '')).toBe('value')
    expect(fill(input({ maxLength: 1, value: '' }), '中')).toBe('value')
    expect(fill(input({ maxLength: 1, value: '' }), '👍')).toBe('maxlength')
    expect(fill(input({ maxLength: 2, value: '' }), '👍')).toBe('value')
    expect(fill({ tagName: 'INPUT', type: 'button', value: '按钮', textContent: '按钮', dispatchEvent: dispatch }, '改')).toBe('noneditable')
    expect(fill({ tagName: 'BUTTON', textContent: '普通', dispatchEvent: dispatch }, '改')).toBe('noneditable')
    expect(fill({
      tagName: 'DIV',
      textContent: '原文',
      isContentEditable: false,
      dispatchEvent: dispatch,
    }, '改')).toBe('noneditable')
    const aria = input({
      getAttribute: (name: string) => name === 'aria-disabled' ? 'true' : null,
      parentElement: null,
      nodeType: 1,
    })
    expect(fill(aria, '改')).toBe('disabled')
    expect(events).toHaveLength(8)
  })

  it('分组禁用靠控件自身的 disabled 反映', () => {
    const element = {
      tagName: 'INPUT', type: 'text', disabled: true, value: '组', maxLength: -1,
      dispatchEvent: () => { throw new Error('不应派发') },
    }
    expect(fill(element, '改')).toBe('disabled')
    expect(element.value).toBe('组')
    const nested = {
      tagName: 'INPUT', type: 'text', disabled: false, value: '组', maxLength: -1,
      closest: (selector: string) => selector === 'fieldset[disabled]' ? {} : null,
      dispatchEvent: () => { throw new Error('不应派发') },
    }
    expect(fill(nested, '改')).toBe('disabled')
    expect(nested.value).toBe('组')
  })
})

describe('FILL_FUNCTION 可疑目标诊断（inspect=true）', () => {
  function fillInspect(element: object, value: string): { status: string; targetWarning?: string } {
    const script = new Function(`return ${FILL_FUNCTION}`) as () => (this: object, value: string, inspect: boolean) => { status: string; targetWarning?: string }
    return script().call(element, value, true)
  }

  it('正常可见输入框与富文本不报警告，可疑隐藏/极小/裁剪目标返回明确诊断且不改写其他元素', () => {
    const normal = {
      tagName: 'INPUT',
      type: 'text',
      value: '',
      maxLength: -1,
      getBoundingClientRect: () => ({ width: 200, height: 32, left: 20, top: 40 }),
      dispatchEvent: () => undefined,
    }
    expect(fillInspect(normal, 'hi')).toEqual({ status: 'value' })

    const tiny = {
      tagName: 'INPUT',
      type: 'text',
      value: '',
      tabIndex: -1,
      maxLength: -1,
      getBoundingClientRect: () => ({ width: 4, height: 4, left: 246, top: 695 }),
      dispatchEvent: () => undefined,
    }
    const warned = fillInspect(tiny, 'text')
    expect(warned.status).toBe('value')
    expect(warned.targetWarning).toContain('tiny box (4x4 px)')
    expect(warned.targetWarning).toContain('tabindex=-1')
    expect(tiny.value).toBe('text')

    const editable = {
      tagName: 'DIV',
      isContentEditable: true,
      getBoundingClientRect: () => ({ width: 744, height: 158, left: 247, top: 537 }),
      focus: () => undefined,
    }
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = { getSelection: () => null }
    try {
      expect(fillInspect(editable, '简介')).toEqual({ status: 'editable' })
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })
})

describe('COMPOSE_PREP_FUNCTION', () => {
  function prep(element: object, value: string, windowObj: unknown = {}, documentObj: unknown = {}, mode?: string) {
    const script = new Function('window', 'document', `return ${COMPOSE_PREP_FUNCTION}`) as (w: unknown, d: unknown) => (this: object, value: string, mode?: string) => string
    return script(windowObj, documentObj).call(element, value, mode)
  }

  it('普通输入框聚焦、全选并返回 value', () => {
    let focused = 0, selected = 0
    const input = {
      tagName: 'INPUT', type: 'text', maxLength: -1, value: '旧',
      focus: () => { focused += 1 }, select: () => { selected += 1 },
    }
    expect(prep(input, '新值')).toBe('value')
    expect(focused).toBe(1)
    expect(selected).toBe(1)
  })

  it('取消模式把光标折叠到末尾，避免清空已有文本', () => {
    let focused = 0, selected = 0
    const ranges: [number, number][] = []
    const input = {
      tagName: 'TEXTAREA', maxLength: -1, value: '原文',
      focus: () => { focused += 1 }, select: () => { selected += 1 },
      setSelectionRange: (start: number, end: number) => { ranges.push([start, end]) },
    }
    expect(prep(input, '新值', {}, {}, 'cancel')).toBe('value')
    expect(focused).toBe(1)
    expect(selected).toBe(0)
    expect(ranges).toEqual([[2, 2]])
  })

  it('取消模式跳过 maxLength 预检，不支持光标定位时明确拒绝', () => {
    let selected = 0
    const input = {
      tagName: 'TEXTAREA', maxLength: 1, value: '原文',
      focus: () => undefined, select: () => { selected += 1 },
      setSelectionRange: () => undefined,
    }
    expect(prep(input, '很长文本', {}, {}, 'cancel')).toBe('value')
    expect(prep(input, '很长文本')).toBe('maxlength')
    expect(selected).toBe(0)
    const bad = {
      tagName: 'INPUT', type: 'number', maxLength: -1, value: '12',
      focus: () => undefined, select: () => undefined,
      setSelectionRange: () => { throw new Error('InvalidStateError') },
    }
    expect(prep(bad, '你好', {}, {}, 'cancel')).toBe('cancel-unsupported')
  })

  it('拒绝禁用、只读、超长和非文本类型且不聚焦', () => {
    let focused = 0
    const base = { tagName: 'INPUT', type: 'text', maxLength: -1, value: '', focus: () => { focused += 1 }, select: () => undefined }
    expect(prep({ ...base, disabled: true }, 'x')).toBe('disabled')
    expect(prep({ ...base, readOnly: true }, 'x')).toBe('readonly')
    expect(prep({ ...base, maxLength: 2 }, 'abc')).toBe('maxlength')
    expect(prep({ ...base, type: 'checkbox' }, 'x')).toBe('noneditable')
    expect(prep({ tagName: 'DIV', isContentEditable: false }, 'x')).toBe('noneditable')
    expect(focused).toBe(0)
  })

  it('contenteditable 聚焦并全选内容返回 editable', () => {
    const calls: string[] = []
    const range = { selectNodeContents: (node: unknown) => { calls.push('selectNode:' + String(node === editable)) } }
    const selection = {
      removeAllRanges: () => { calls.push('remove') },
      addRange: (value: unknown) => { calls.push('add:' + String(value === range)) },
    }
    const editable = {
      tagName: 'DIV', isContentEditable: true,
      focus: () => { calls.push('focus') },
      getAttribute: () => null,
    }
    const windowObj = { getSelection: () => selection }
    const documentObj = { createRange: () => range }
    expect(prep(editable, '你好', windowObj, documentObj)).toBe('editable')
    expect(calls).toEqual(['focus', 'selectNode:true', 'remove', 'add:true'])
  })

  it('contenteditable 取消模式折叠选区到末尾', () => {
    const calls: string[] = []
    const range = {
      selectNodeContents: (node: unknown) => { calls.push('selectNode:' + String(node === editable)) },
      collapse: (toEnd: boolean) => { calls.push('collapse:' + String(toEnd)) },
    }
    const selection = {
      removeAllRanges: () => { calls.push('remove') },
      addRange: (value: unknown) => { calls.push('add:' + String(value === range)) },
    }
    const editable = { tagName: 'DIV', isContentEditable: true, focus: () => { calls.push('focus') }, getAttribute: () => null }
    expect(prep(editable, '你好', { getSelection: () => selection }, { createRange: () => range }, 'cancel')).toBe('editable')
    expect(calls).toEqual(['focus', 'selectNode:true', 'collapse:false', 'remove', 'add:true'])
  })
})

describe('TRANSIENT_OVERLAY_PROBE_EXPRESSION', () => {
  function probe(elements: Record<string, unknown>[], popovers: Record<string, unknown>[] = [], layered: Record<string, unknown>[] = []) {
    const documentObj = {
      querySelectorAll: (selector: string) => selector.includes('popover') ? popovers : selector.includes('body >') ? layered : elements,
    }
    const windowObj = { innerWidth: 1000, innerHeight: 800 }
    const style = (el: Record<string, unknown>) => el['style'] ?? { display: 'block', visibility: 'visible', opacity: '1' }
    const script = new Function('window', 'document', 'getComputedStyle', `return ${TRANSIENT_OVERLAY_PROBE_EXPRESSION}`) as (
      w: unknown, d: unknown, g: (el: Record<string, unknown>) => unknown,
    ) => boolean
    return script(windowObj, documentObj, style)
  }
  const visible = (role: string, extra: Record<string, unknown> = {}) => ({
    tagName: 'DIV', getAttribute: (name: string) => name === 'role' ? role : null,
    getBoundingClientRect: () => ({ left: 100, top: 100, right: 300, bottom: 260, width: 200, height: 160 }),
    ...extra,
  })

  it('可见 menu/dialog 触发回退全页，隐藏或移出视口不触发', () => {
    expect(probe([visible('menu')])).toBe(true)
    expect(probe([visible('dialog')])).toBe(true)
    expect(probe([])).toBe(false)
    expect(probe([visible('menu', { style: { display: 'none', visibility: 'visible', opacity: '1' } })])).toBe(false)
    expect(probe([visible('menu', { style: { display: 'block', visibility: 'visible', opacity: '0' } })])).toBe(false)
    expect(probe([visible('menu', { getBoundingClientRect: () => ({ left: -300, top: 0, right: -100, bottom: 100, width: 200, height: 100 }) })])).toBe(false)
  })

  it('popover 打开时也视为瞬态浮层', () => {
    expect(probe([], [visible('', {})])).toBe(true)
    expect(probe([], [{ ...visible(''), getComputedStyle: undefined }])).toBe(true)
  })

  it('body 末尾高 z-index fixed/absolute 且含交互控件的 portal 也触发', () => {
    const portal = (zIndex: string, withButton = true) => ({
      ...visible('', { style: { display: 'block', visibility: 'visible', opacity: '1', position: 'fixed', zIndex } }),
      querySelector: (selector: string) => withButton && selector.includes('button') ? {} : null,
    })
    expect(probe([], [], [portal('2147483647')])).toBe(true)
    expect(probe([], [], [portal('999999')])).toBe(false)
    expect(probe([], [], [portal('2147483647', false)])).toBe(false)
    expect(probe([], [], [{ ...portal('2147483647'), style: { display: 'block', visibility: 'visible', opacity: '1', position: 'relative', zIndex: '2147483647' } }])).toBe(false)
  })
})

