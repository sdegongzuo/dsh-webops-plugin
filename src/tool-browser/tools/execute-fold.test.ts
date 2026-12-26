import { describe, expect, it } from 'vitest'
import { foldExecuteValue, omitPdfBase64ForDisplay } from './execute-fold.ts'

describe('执行结果折叠稳定契约', () => {
  it('多字段大数组折叠把 preview 与 folded_fields 计入总预算，超预算降级为纯摘要', () => {
    const input = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [
      `field${i}`, Array.from({ length: 40 }, (__, j) => ({ id: j, label: 'x'.repeat(120) })),
    ]))
    const folded = foldExecuteValue(input, 3000)
    expect(folded.folded).toBe(true)
    expect(JSON.stringify(folded).length).toBeLessThanOrEqual(3000)
    expect(Object.keys(folded.folded_fields ?? {})).toHaveLength(14)
  })

  it('折叠数组的单个超大深对象首元素受硬字符上限约束，不击穿预算', () => {
    const deepItem = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [
      `k${i}`, Object.fromEntries(Array.from({ length: 16 }, (__, j) => [`sub${j}`, 'y'.repeat(100)])),
    ]))
    const input = { rows: Array.from({ length: 60 }, () => deepItem) }
    const folded = foldExecuteValue(input, 3000)
    expect(JSON.stringify(folded).length).toBeLessThanOrEqual(3000)
    for (const meta of Object.values(folded.folded_fields ?? {})) {
      if (Array.isArray(meta.preview)) {
        for (const item of meta.preview) expect(JSON.stringify(item).length).toBeLessThanOrEqual(450)
      }
    }
  })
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
    expect(folded.preview_total).toBe(3)
    expect(folded.preview_shown).toBe(3)
    expect(folded.preview_remaining).toBe(0)
    expect(JSON.stringify(folded)).not.toContain('__folded')
  })

  it('对象折叠给出顶层预览计数并保持与 preview 键数一致', () => {
    const input = Object.fromEntries(Array.from({ length: 10 }, (_, id) => [`field${String(id)}`, 'x'.repeat(400)]))
    const folded = foldExecuteValue(input, 200)
    expect(folded.folded).toBe(true)
    expect(folded.preview).toMatchObject({ key_count: 10 })
    expect((folded.preview as { keys: string[] }).keys).toHaveLength(8)
    expect(folded.preview_total).toBe(10)
    expect(folded.preview_shown).toBe(8)
    expect(folded.preview_remaining).toBe(2)
  })

  it('所有字段都超限时省略 value 并保留字段元数据', () => {
    const folded = foldExecuteValue({ payload: 'z'.repeat(1000), extra: 'q'.repeat(1000) }, 200)
    expect(folded.folded).toBe(true)
    expect(folded.value).toBeUndefined()
    expect(Object.keys(folded.folded_fields ?? {})).toEqual(['payload', 'extra'])
    expect(folded.preview).toMatchObject({ keys: ['payload', 'extra'], key_count: 2 })
  })

  it('9 条精简批量结果在预算内完整内联，不折叠也不丢字段', () => {
    const rows = Array.from({ length: 9 }, (_, id) => ({
      store: `门店${String(id + 1)}`, sku: `SKU-${String(id + 1)}`, stock: id + 1, price: 19.9,
    }))
    const folded = foldExecuteValue(rows)
    expect(folded.folded).toBe(false)
    expect(folded.value).toEqual(rows)
    expect(folded.preview).toBeUndefined()
  })

  it('超预算数组按字符预算返回完整预览条目与 shown/remaining', () => {
    const rows = Array.from({ length: 400 }, (_, id) => ({ id, text: 'x'.repeat(80) }))
    const folded = foldExecuteValue(rows)
    expect(folded.folded).toBe(true)
    expect(folded.value).toBeUndefined()
    expect(folded.preview_total).toBe(400)
    expect(folded.preview_shown).toBe((folded.preview as unknown[]).length)
    expect(Number(folded.preview_shown)).toBeGreaterThan(0)
    expect(Number(folded.preview_shown)).toBeLessThan(400)
    expect(folded.preview_remaining).toBe(400 - Number(folded.preview_shown))
    expect(Object.keys((folded.preview as Record<string, unknown>[])[0]!)).toEqual(['id', 'text'])
    const previewChars = JSON.stringify(folded.preview).length
    expect(previewChars).toBeLessThanOrEqual(1800 + 500)
  })

  it('对象字段数组折叠时给出该字段的 shown/remaining 与可用查询提示', () => {
    const input = { rows: Array.from({ length: 50 }, (_, id) => ({ id, text: 'q'.repeat(400) })), count: 50 }
    const folded = foldExecuteValue(input)
    expect(folded.folded).toBe(true)
    expect(folded.folded_fields?.rows).toMatchObject({
      length: 50, query_hint: 'data.rows.slice(0, 10)',
    })
    expect(folded.folded_fields?.rows?.preview).toBeInstanceOf(Array)
    expect(folded.folded_fields?.rows?.shown).toBe((folded.folded_fields?.rows?.preview as unknown[]).length)
    expect(folded.folded_fields?.rows?.remaining).toBe(50 - Number(folded.folded_fields?.rows?.shown))
  })

  it('超长字符串折叠时 shown/remaining 只统计实际字符', () => {
    const value = 'a'.repeat(1000)
    const folded = foldExecuteValue(value, 100)
    expect(folded.folded).toBe(true)
    expect(folded.preview).toBe('a'.repeat(400) + '…')
    expect(folded.preview_total).toBe(1000)
    expect(folded.preview_shown).toBe(400)
    expect(folded.preview_remaining).toBe(600)
  })

  it('omitPdfBase64ForDisplay 仅折叠含 pdf.status 且长度超过 512 的 base64，不改原对象', () => {
    const shortPdf = { pdf: { status: 'ok' }, base64: 'A'.repeat(512), text: 'keep' }
    expect(omitPdfBase64ForDisplay(shortPdf)).toBe(shortPdf)

    const noStatus = { pdf: { pageCount: 2 }, base64: 'B'.repeat(1024) }
    expect(omitPdfBase64ForDisplay(noStatus)).toBe(noStatus)

    const plain = { base64: 'C'.repeat(1024) }
    expect(omitPdfBase64ForDisplay(plain)).toBe(plain)

    const longPdf = {
      pages: [
        { url: 'https://example.org/a.pdf', contentType: 'application/pdf', bytes: 800, truncated: false, pdf: { status: 'no_text', pageCount: 1 }, base64: 'D'.repeat(513), text: '' },
        plain,
      ],
    }
    const sanitized = omitPdfBase64ForDisplay(longPdf) as typeof longPdf
    expect(sanitized.pages[0]).toEqual({
      url: 'https://example.org/a.pdf',
      contentType: 'application/pdf',
      bytes: 800,
      truncated: false,
      pdf: { status: 'no_text', pageCount: 1 },
      base64: '[omitted pdf base64: 513 chars, status=no_text]',
      text: '',
    })
    expect(sanitized.pages[1]).toBe(plain)
    expect(longPdf.pages[0]!.base64).toBe('D'.repeat(513))
  })
})
