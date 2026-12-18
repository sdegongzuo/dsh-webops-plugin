/**
 * 页面脚本真跑一遍：下拉框填值不能靠改 textContent。
 */

import { describe, expect, it } from 'vitest'

import { FILL_FUNCTION } from './page-scripts.ts'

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
