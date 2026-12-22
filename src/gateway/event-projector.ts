import { sanitizeEventUrl, sanitizeTabId } from './events.ts'
import type { GatewayArtifactRef, GatewayEventStatus, GatewayInvokeResponse } from './types.ts'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 从参数与返回数据中提取单一目标标签句柄（含单元素 session_ids 批量关闭）。 */
export function resolveRawInvocationTab(
  args: Readonly<Record<string, unknown>>,
  data?: unknown,
): string | undefined {
  if (typeof args['session_id'] === 'string' && args['session_id'].length > 0) return args['session_id']
  if (Array.isArray(args['session_ids']) && args['session_ids'].length === 1 && typeof args['session_ids'][0] === 'string' && args['session_ids'][0].length > 0) {
    return args['session_ids'][0]
  }
  const record = asRecord(data)
  if (record !== undefined && typeof record['session_id'] === 'string' && record['session_id'].length > 0) {
    return record['session_id']
  }
  return undefined
}

export function resolveSanitizedInvocationTab(
  args: Readonly<Record<string, unknown>>,
  data?: unknown,
): string {
  return sanitizeTabId(resolveRawInvocationTab(args, data))
}

export function resolveInvocationUrl(
  args: Readonly<Record<string, unknown>>,
  data: unknown,
  sanitizedTab: string,
  headTabs?: Readonly<Record<string, { readonly origin?: string }>>,
  preferData = true,
): string | undefined {
  const record = asRecord(data)
  const raw = preferData
    ? (record?.['url'] ?? args['url'])
    : (args['url'] ?? record?.['url'])
  return sanitizeEventUrl(raw)
    ?? (sanitizedTab !== '-' ? headTabs?.[sanitizedTab]?.origin : undefined)
}

/** 统一判定调用状态：execute_state/action_sent=unknown 一律按结果未知展示。 */
export function resolveInvocationStatus(response: Pick<GatewayInvokeResponse, 'ok' | 'dispatchState' | 'error'>): GatewayEventStatus {
  if (response.ok) return 'success'
  if (response.error?.code === 'BROWSER_HUMAN_HOLDING') return 'human_takeover'
  const outcomeUnknown = response.dispatchState === 'unknown'
    || response.error?.execute_state === 'unknown'
    || response.error?.action_sent === 'unknown'
  return outcomeUnknown ? 'unknown' : 'error'
}

export function collectArtifactRefs(value: unknown): GatewayArtifactRef[] {
  const record = asRecord(value)
  if (record === undefined) return []
  const candidates = Array.isArray(record['artifacts'])
    ? record['artifacts']
    : record['artifact'] !== undefined ? [record['artifact']] : []
  const out: GatewayArtifactRef[] = []
  for (const candidate of candidates) {
    const item = asRecord(candidate)
    if (item === undefined) continue
    if (typeof item['path'] !== 'string' || typeof item['name'] !== 'string'
      || typeof item['mime'] !== 'string' || typeof item['bytes'] !== 'number'
      || typeof item['sha256'] !== 'string') continue
    out.push({
      path: item['path'],
      name: item['name'],
      mime: item['mime'],
      bytes: item['bytes'],
      sha256: item['sha256'],
    })
  }
  return out
}
