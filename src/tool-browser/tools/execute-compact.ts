import { EXECUTE_RESULT_INLINE_CHARS } from "../../browser/execute-limits.ts"

export const COMPACT_TABLE_FORMAT = "table" as const
export type CompactScalar = string | number | boolean | null
export interface CompactTable {
  readonly _format: typeof COMPACT_TABLE_FORMAT
  readonly columns: readonly string[]
  readonly rows: readonly (readonly CompactScalar[])[]
}

function serializedLength(value: unknown): number {
  try { return JSON.stringify(value)?.length ?? 0 } catch { return Number.MAX_SAFE_INTEGER }
}

function isScalar(value: unknown): value is CompactScalar {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function arrayToCompactTable(value: readonly unknown[]): CompactTable | undefined {
  if (!Array.isArray(value) || value.length < 4) return undefined
  if (!value.every(item => isPlainObject(item))) return undefined
  const first = value[0] as Record<string, unknown>
  const columns = Object.keys(first)
  if (columns.length < 1 || columns.length > 12) return undefined
  for (const item of value as Record<string, unknown>[]) {
    const keys = Object.keys(item)
    if (keys.length !== columns.length || !columns.every(col => Object.prototype.hasOwnProperty.call(item, col))) return undefined
    for (const col of columns) if (!isScalar(item[col])) return undefined
  }
  const table: CompactTable = {
    _format: COMPACT_TABLE_FORMAT,
    columns,
    rows: (value as Record<string, unknown>[]).map(item => columns.map(col => item[col] as CompactScalar)),
  }
  // 只有紧凑编码确实更短才采用；短文本行原样内联更紧凑。列数 ≤ 12 且每行类型稳定才转。
  return serializedLength(table) < serializedLength(value) ? table : undefined
}

/** 递归将长度 ≥4、列数 1..12 的同构标量对象数组转为列式表；纯函数不改输入（缓存对象结构不变）。 */
export function compactHomogeneousTables(value: unknown, depth = 0): { value: unknown; compacted: boolean } {
  if (depth > 16 || !(isPlainObject(value) || Array.isArray(value))) return { value, compacted: false }
  if (Array.isArray(value)) {
    const table = arrayToCompactTable(value)
    if (table !== undefined) return { value: table, compacted: true }
    let changed = false
    const items = value.map(item => {
      const next = compactHomogeneousTables(item, depth + 1)
      if (next.compacted) changed = true
      return next.value
    })
    return { value: changed ? items : value, compacted: changed }
  }
  const record = value as Record<string, unknown>
  if (record["_format"] === COMPACT_TABLE_FORMAT) return { value, compacted: false }
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(record)) {
    const next = compactHomogeneousTables(item, depth + 1)
    if (next.compacted) changed = true
    out[key] = next.value
  }
  return { value: changed ? out : value, compacted: changed }
}

/** compactHomogeneousTables 的无损逆变换（供测试与评分器核对字段零丢失）。 */
export function expandCompactTables(value: unknown, depth = 0): unknown {
  if (depth > 32 || value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(item => expandCompactTables(item, depth + 1))
  const record = value as Record<string, unknown>
  if (record["_format"] === COMPACT_TABLE_FORMAT && Array.isArray(record["columns"]) && Array.isArray(record["rows"])) {
    const columns = record["columns"] as string[]
    return (record["rows"] as CompactScalar[][]).map(row => {
      const item: Record<string, unknown> = {}
      for (let i = 0; i < columns.length; i++) item[columns[i]!] = row[i] ?? null
      return item
    })
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(record)) out[key] = expandCompactTables(item, depth + 1)
  return out
}

function accessSegment(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? "." + key : "[" + JSON.stringify(key) + "]"
}

function largestArrayIn(value: unknown): { access: string; items: unknown[]; chars: number } | undefined {
  let best: { access: string; items: unknown[]; chars: number } | undefined
  const visit = (node: unknown, access: string, depth: number): void => {
    if (depth > 5 || node === null || typeof node !== "object") return
    if (Array.isArray(node)) {
      if (node.length === 0) return
      const chars = serializedLength(node)
      if (best === undefined || chars > best.chars) best = { access, items: node, chars }
      return
    }
    if (!isPlainObject(node)) return
    for (const [key, child] of Object.entries(node)) visit(child, access + accessSegment(key), depth + 1)
  }
  visit(value, "data", 0)
  return best
}

export interface SafeBatchHint {
  hint: string
  safeBatch: number
  total: number
  avgItemChars: number
}

/** 折叠续查提示：按 queryBudget*0.85 与平均项长算单次可装下的 slice(0, safeBatch)，避免临界二次折叠。 */
export function safeBatchQueryHint(value: unknown, queryBudget = EXECUTE_RESULT_INLINE_CHARS): SafeBatchHint | undefined {
  const target = largestArrayIn(value)
  if (target === undefined) return undefined
  const { access, items } = target
  const sampleStep = items.length > 2000 ? Math.ceil(items.length / 2000) : 1
  let sum = 0
  let count = 0
  for (let i = 0; i < items.length; i += sampleStep) {
    sum += serializedLength(items[i]) + 2
    count += 1
  }
  const avgItemChars = Math.max(1, sum / Math.max(1, count))
  let safeBatch = Math.min(items.length, Math.max(1, Math.floor((queryBudget * 0.85) / avgItemChars)))
  // 离群大项兜底：确保实际序列化切片留出信封余量。
  while (safeBatch > 1 && serializedLength(items.slice(0, safeBatch)) > queryBudget - 650) {
    safeBatch = Math.max(1, Math.floor(safeBatch * 0.8))
  }
  return { hint: access + ".slice(0, " + String(safeBatch) + ")", safeBatch, total: items.length, avgItemChars: Math.ceil(avgItemChars) }
}
