import { EXECUTE_RESULT_INLINE_CHARS } from '../../browser/execute-limits.ts'

const FOLD_FIELD_CHARS = 240
const PREVIEW_STR_CHARS = 160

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

function previewOf(value: unknown): unknown {
  if (typeof value === 'string') return clip(value)
  if (Array.isArray(value)) {
    return value.slice(0, 2).map(item => {
      if (typeof item === 'string') return clip(item, 80)
      try {
        const text = JSON.stringify(item)
        return text === undefined ? null : text.length <= 120 ? item : clip(text, 120)
      } catch {
        return '[unavailable]'
      }
    })
  }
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
  preview: unknown
  query_hint: string
}

export interface FoldExecuteResult {
  value?: unknown
  preview?: unknown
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
  if (Array.isArray(value) || typeof value === 'string') {
    return { folded: true, preview: previewOf(value), query_hint: 'data.slice(0, 10)' }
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
  const foldedFields: Record<string, FoldedFieldMeta> = {}
  for (const key of keys) {
    if (!foldedKeys.has(key)) continue
    foldedFields[key] = {
      type: typeOf(record[key]),
      length: lengthOf(record[key]),
      preview: previewOf(record[key]),
      query_hint: fieldQueryHint(key, record[key]),
    }
  }
  const firstFolded = keys.find(key => foldedKeys.has(key))!
  const result: FoldExecuteResult = {
    folded: true,
    preview: previewOf(record),
    folded_fields: foldedFields,
    query_hint: foldedFields[firstFolded]!.query_hint,
  }
  if (Object.keys(view).length > 0) result.value = view
  return result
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
