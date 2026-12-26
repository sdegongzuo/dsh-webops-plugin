import { EXECUTE_RESULT_INLINE_CHARS } from '../../browser/execute-limits.ts'

const FOLD_FIELD_CHARS = 240
const PREVIEW_STR_CHARS = 160
const PREVIEW_BUDGET_CHARS = 1800
const PREVIEW_ITEM_MAX_CHARS = 420
const PREVIEW_ARRAY_DEPTH = 2
const PDF_BASE64_OMIT_THRESHOLD = 512

/** 展示层折叠 PDF 响应的 base64 字段，避免整份二进制编码塞入模型上下文；不修改原对象。 */
export function omitPdfBase64ForDisplay(value: unknown): unknown {
  const visit = (node: unknown, depth: number): unknown => {
    if (node === null || typeof node !== 'object' || depth > 24) return node
    if (Array.isArray(node)) {
      let changed = false
      const out = node.map((item) => {
        const next = visit(item, depth + 1)
        if (next !== item) changed = true
        return next
      })
      return changed ? out : node
    }
    const rec = node as Record<string, unknown>
    const pdf = rec['pdf']
    const base64 = rec['base64']
    const pdfStatus = pdf !== null && typeof pdf === 'object' && !Array.isArray(pdf)
      ? (pdf as Record<string, unknown>)['status']
      : undefined
    const shouldOmit = typeof pdfStatus === 'string'
      && typeof base64 === 'string'
      && base64.length > PDF_BASE64_OMIT_THRESHOLD
    let changed = shouldOmit
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(rec)) {
      if (shouldOmit && key === 'base64') {
        out[key] = `[omitted pdf base64: ${String(base64.length)} chars, status=${pdfStatus}]`
      } else {
        const next = visit(child, depth + 1)
        if (next !== child) changed = true
        out[key] = next
      }
    }
    return changed ? out : node
  }
  return visit(value, 0)
}

function typeOf(value: unknown): 'string' | 'array' | 'object' | 'number' | 'boolean' | 'null' {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') return t
  return 'object'
}

function clip(text: string, max = PREVIEW_STR_CHARS): string {
  return text.length <= max ? text : text.slice(0, max) + '…'
}

function previewValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return clip(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    if (depth >= PREVIEW_ARRAY_DEPTH) return `[array: ${String(value.length)} items]`
    const kept = value.slice(0, 8).map(item => previewValue(item, depth + 1))
    return value.length > 8 ? [...kept, `… ${String(value.length - 8)} more`] : kept
  }
  const entries = Object.entries(value as Record<string, unknown>)
  const out: Record<string, unknown> = {}
  for (const [key, item] of entries.slice(0, 16)) out[key] = previewValue(item, depth + 1)
  if (entries.length > 16) out['…'] = `${String(entries.length - 16)} more fields`
  return out
}

function previewItem(item: unknown): unknown {
  if (typeof item === 'string') return clip(item, 240)
  if (item === null || typeof item !== 'object') return item
  try {
    const serialized = JSON.stringify(item)
    if (serialized !== undefined && serialized.length <= PREVIEW_ITEM_MAX_CHARS) return item
  } catch {
    return '[unavailable]'
  }
  const summary = previewValue(item)
  if (serializedLength(summary) <= PREVIEW_ITEM_MAX_CHARS) return summary
  // 深对象即使经过 previewValue 仍可能很大；退化为只含计数的定长标签，保证单元素硬上限。
  if (Array.isArray(summary)) return `[array: ${String(summary.length)} items]`
  if (summary !== null && typeof summary === 'object') return `[object: ${String(Object.keys(summary).length)} keys]`
  return clip(JSON.stringify(summary) ?? String(summary), PREVIEW_ITEM_MAX_CHARS)
}

interface ArrayPreview {
  readonly items: unknown[]
  readonly total: number
  readonly shown: number
  readonly remaining: number
}

function previewArray(value: readonly unknown[], budget = PREVIEW_BUDGET_CHARS): ArrayPreview {
  const items: unknown[] = []
  let used = 0
  for (const raw of value) {
    const item = previewItem(raw)
    let size: number
    try { size = JSON.stringify(item)?.length ?? 0 } catch { size = 0 }
    // 第一项无论如何保留，保证预览有内容；后续按实际字符预算选择完整条目。
    if (items.length > 0 && used + size + 1 > budget) break
    items.push(item)
    used += size + 1
  }
  return { items, total: value.length, shown: items.length, remaining: value.length - items.length }
}

function previewOf(value: unknown): unknown {
  if (typeof value === 'string') return clip(value, 400)
  if (Array.isArray(value)) return previewArray(value).items
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>)
    return { keys: keys.slice(0, 8), key_count: keys.length }
  }
  return value
}

function lengthOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.length
  if (value !== null && typeof value === 'object') return Object.keys(value as Record<string, unknown>).length
  return 0
}

function memberAccess(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? 'data.' + key : 'data[' + JSON.stringify(key) + ']'
}

function fieldQueryHint(key: string, value: unknown): string {
  const access = memberAccess(key)
  const type = typeOf(value)
  if (type === 'array' || type === 'string') return access + '.slice(0, 10)'
  if (type === 'object') return 'Object.keys(' + access + ')'
  return access
}

export interface FoldedFieldMeta {
  type: string
  length: number
  preview?: unknown
  query_hint: string
  shown?: number
  remaining?: number
}

export interface FoldExecuteResult {
  value?: unknown
  preview?: unknown
  preview_total?: number
  preview_shown?: number
  preview_remaining?: number
  folded_fields?: Record<string, FoldedFieldMeta>
  query_hint?: string
  folded: boolean
}

function serializedLength(value: unknown): number {
  try { return JSON.stringify(value)?.length ?? 0 } catch { return Number.MAX_SAFE_INTEGER }
}

export function foldExecuteValue(
  value: unknown,
  budget = EXECUTE_RESULT_INLINE_CHARS,
): FoldExecuteResult {
  if (serializedLength(value) <= budget) return { value, folded: false }
  const arrayBudget = budget < EXECUTE_RESULT_INLINE_CHARS
    ? Math.min(PREVIEW_BUDGET_CHARS, Math.max(400, Math.floor(budget * 0.45)))
    : PREVIEW_BUDGET_CHARS
  if (Array.isArray(value)) {
    const preview = previewArray(value, arrayBudget)
    return {
      folded: true,
      preview: preview.items,
      preview_total: preview.total,
      preview_shown: preview.shown,
      preview_remaining: preview.remaining,
      query_hint: 'data.slice(0, 10)',
    }
  }
  if (typeof value === 'string') {
    const shown = Math.min(value.length, 400)
    const preview = value.length <= 400 ? value : value.slice(0, 400) + '…'
    return {
      folded: true,
      preview,
      preview_total: value.length,
      preview_shown: shown,
      preview_remaining: Math.max(0, value.length - shown),
      query_hint: 'data.slice(0, 10)',
    }
  }
  if (value === null || typeof value !== 'object') {
    return { folded: true, preview: previewOf(value), query_hint: 'data' }
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) return { value, folded: false }
  const foldedKeys = new Set<string>()
  const buildView = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      if (!foldedKeys.has(key)) out[key] = record[key]
    }
    return out
  }
  for (const key of keys) {
    if (serializedLength(record[key]) > FOLD_FIELD_CHARS) foldedKeys.add(key)
  }
  let view = buildView()
  if (serializedLength(view) > budget) {
    const remaining = keys
      .filter(key => !foldedKeys.has(key))
      .sort((a, b) => serializedLength(record[b]) - serializedLength(record[a]))
    for (const key of remaining) {
      foldedKeys.add(key)
      view = buildView()
      if (serializedLength(view) <= budget) break
    }
  }
  const foldedKeysList = keys.filter(key => foldedKeys.has(key))
  const firstFolded = foldedKeysList[0]!
  const previewShown = Math.min(keys.length, 8)
  const queryHint = fieldQueryHint(firstFolded, record[firstFolded])

  const buildFolded = (fields: Record<string, FoldedFieldMeta>): FoldExecuteResult => ({
    folded: true,
    preview: previewOf(record),
    preview_total: keys.length,
    preview_shown: previewShown,
    preview_remaining: Math.max(0, keys.length - previewShown),
    folded_fields: fields,
    query_hint: queryHint,
    ...(Object.keys(view).length > 0 ? { value: view } : {}),
  })

  // 先把 preview（previewOf(record) 与 view）及 folded_fields 纯元数据计入固定开销，剩余预算才分配给各字段预览。
  const skeletonFields: Record<string, FoldedFieldMeta> = {}
  for (const key of foldedKeysList) {
    const field = record[key]
    skeletonFields[key] = { type: typeOf(field), length: lengthOf(field), query_hint: fieldQueryHint(key, field) }
  }
  const skeletonSize = serializedLength(buildFolded(skeletonFields))
  const pool = Math.max(0, budget - skeletonSize)
  const perFieldArrayBudget = Math.min(arrayBudget, Math.floor(pool / Math.max(1, foldedKeysList.length)))
  const nonArrayPreviewCap = foldedKeysList.length > 0
    ? Math.min(400, Math.max(0, Math.floor(pool / Math.max(1, foldedKeysList.length)) / 2))
    : 0

  const buildWithPreviews = (arrayBudgetPerField: number, includeNonArrayPreview: boolean): FoldExecuteResult => {
    const fields: Record<string, FoldedFieldMeta> = {}
    for (const key of foldedKeysList) {
      const field = record[key]
      if (Array.isArray(field)) {
        const arrayPreview = previewArray(field, arrayBudgetPerField)
        fields[key] = {
          type: typeOf(field), length: lengthOf(field), query_hint: fieldQueryHint(key, field),
          ...(arrayPreview.items.length > 0 ? { preview: arrayPreview.items, shown: arrayPreview.shown, remaining: arrayPreview.remaining } : {
            shown: 0, remaining: lengthOf(field),
          }),
        }
      } else {
        const preview = includeNonArrayPreview ? previewOf(field) : undefined
        fields[key] = {
          type: typeOf(field), length: lengthOf(field), query_hint: fieldQueryHint(key, field),
          ...(preview !== undefined && serializedLength(preview) <= Math.max(PREVIEW_ITEM_MAX_CHARS, nonArrayPreviewCap * 2)
            ? { preview } : {}),
        }
      }
    }
    return buildFolded(fields)
  }

  const full = buildWithPreviews(perFieldArrayBudget, nonArrayPreviewCap >= 40)
  if (serializedLength(full) <= budget) return full
  const reduced = buildWithPreviews(Math.floor(perFieldArrayBudget / 2), false)
  if (serializedLength(reduced) <= budget) return reduced
  // 仍超预算时统一降级为纯 { type, length, query_hint } 摘要（不带 preview/shown/remaining）。
  return buildFolded(skeletonFields)
}

export function cachedQueryHint(value: unknown): string {
  if (Array.isArray(value) || typeof value === 'string') return 'data.slice(0, 10)'
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record['query_hint'] === 'string') return record['query_hint']
    if (record['__folded'] === true && typeof record['query_hint'] === 'string') return record['query_hint']
    for (const key of Object.keys(record)) {
      const field = record[key]
      if (field !== null && typeof field === 'object' && !Array.isArray(field)) {
        const marker = field as Record<string, unknown>
        if (marker['__folded'] === true && typeof marker['query_hint'] === 'string') return marker['query_hint']
      }
    }
    return 'Object.keys(data)'
  }
  return 'data'
}
