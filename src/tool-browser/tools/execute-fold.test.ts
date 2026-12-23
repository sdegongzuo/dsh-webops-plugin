import { describe, expect, it } from 'vitest'
import { foldExecuteValue } from './execute-fold.ts'

describe('执行结果折叠稳定契约', () => {
  it('小结果原样返回，不折叠', () => {
    const value = { ok: true, rows: [1, 2, 3] }
    expect(foldExecuteValue(value)).toEqual({ value, folded: false })
  })

  it('超大数组不再把 value 变成标记对象，改为省略 value 并提供 preview 与查询提示', () => {
    const rows = Array.from({ length: 50 }, (_, id) => ({ id, text: 'x'.repeat(40) }))
    const folded = foldExecuteValue(rows, 200)
    expect(folded.folded).toBe(true)
    expect(folded.value).toBeUndefined()
    expect(folded.preview).toBeInstanceOf(Array)
    expect(folded.query_hint).toBe('data.slice(0, 10)')
    expect(JSON.stringify(folded)).not.toContain('__folded')
  })

  it('对象只省略超大字段，保留小字段原有类型，外层访问不抛 TypeError', () => {
    const input = {
      value: Array.from({ length: 50 }, (_, id) => ({ id, text: 'y'.repeat(40) })),
      count: 50,
      title: 'ok',
    }
    const folded = foldExecuteValue(input, 200)
    expect(folded.folded).toBe(true)
    expect(folded.value).toEqual({ count: 50, title: 'ok' })
    expect(folded.value).not.toHaveProperty('value')
    expect((folded.value as { value?: unknown[] }).value ?? []).toHaveLength(0)
    expect(folded.folded_fields?.value).toMatchObject({
      type: 'array', length: 50, query_hint: 'data.value.slice(0, 10)',
    })
    expect(folded.query_hint).toBe('data.value.slice(0, 10)')
    expect(JSON.stringify(folded)).not.toContain('__folded')
  })

  it('所有字段都超限时省略 value 并保留字段元数据', () => {
    const folded = foldExecuteValue({ payload: 'z'.repeat(1000), extra: 'q'.repeat(1000) }, 200)
    expect(folded.folded).toBe(true)
    expect(folded.value).toBeUndefined()
    expect(Object.keys(folded.folded_fields ?? {})).toEqual(['payload', 'extra'])
    expect(folded.preview).toMatchObject({ keys: ['payload', 'extra'], key_count: 2 })
  })
})
