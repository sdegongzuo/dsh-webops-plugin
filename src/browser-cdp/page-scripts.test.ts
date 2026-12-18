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
})
