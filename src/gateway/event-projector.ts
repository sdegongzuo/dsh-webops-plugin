import { sanitizeEventUrl, sanitizeTabId } from './events.ts'
import type { GatewayArtifactRef, GatewayEventStatus, GatewayInvokeResponse } from './types.ts'
import { redactSensitiveText, redactSensitiveUrl } from '../browser/annotations.ts'

const ALLOWED_ANNOTATION_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const MAX_ANNOTATION_EVENT_AX_CHARS = 600

export interface ChallengeSignal {
  readonly tabId: string
  readonly blocking: boolean
  readonly kinds: readonly string[]
  readonly hint?: string
  readonly triggerElicitation: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 仅在高置信度 challenge.state === 'blocking'（或网关阻断错误 BROWSER_CHALLENGE_UNRESOLVED）时触发高亮/接管。 */
export function extractChallengeSignal(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  response: Pick<GatewayInvokeResponse, 'ok' | 'data' | 'error'>,
): ChallengeSignal | undefined {
  const data = asRecord(response.data)
  const rawTabId = resolveRawInvocationTab(args, data)
  if (rawTabId === undefined) return undefined
  const challenge = asRecord(data?.['challenge'])
    ?? asRecord(asRecord(data?.['observation'])?.['challenge'])
    ?? asRecord(asRecord(data?.['snapshot'])?.['challenge'])
  const state = typeof challenge?.['state'] === 'string' ? challenge['state'] : undefined
  const kinds = Array.isArray(challenge?.['kinds'])
    ? challenge['kinds'].filter((item): item is string => typeof item === 'string' && item.length > 0).slice(0, 6)
    : []
  const hint = typeof challenge?.['hint'] === 'string' && challenge['hint'].length > 0 ? challenge['hint'] : undefined

  if (state === 'blocking') {
    const isWriteFailure = !response.ok && (tool === 'webpage_interact' || tool === 'webpage_navigate' || tool === 'webpage_execute' || tool === 'webpage_file')
    return {
      tabId: rawTabId,
      blocking: true,
      kinds,
      ...(hint === undefined ? {} : { hint }),
      triggerElicitation: isWriteFailure || response.error?.code === 'BROWSER_CHALLENGE_UNRESOLVED',
    }
  }
  if (state === 'weak' || state === 'insufficient' || state === 'probe_failed') {
    return undefined
  }
  if (!response.ok && response.error?.code === 'BROWSER_CHALLENGE_UNRESOLVED') {
    const msgKinds = /\(kinds=([^)]+)\)/iu.exec(response.error.message)?.[1]
      ?.split(',').map(k => k.trim()).filter(Boolean).slice(0, 6) ?? []
    return {
      tabId: rawTabId,
      blocking: true,
      kinds: kinds.length > 0 ? kinds : msgKinds,
      ...(hint === undefined ? {} : { hint }),
      triggerElicitation: true,
    }
  }
  if (state === 'cleared') {
    return { tabId: rawTabId, blocking: false, kinds: [], triggerElicitation: false }
  }
  if (response.ok && state === undefined && (tool === 'webpage_snapshot' || (tool === 'webpage_navigate' && (args['observe'] === true || args['view'] === 'content')))) {
    // 只有真正的观察回执（不含 query/read 纯缓存切片）才能清除已有高亮。
    if (args['query'] === undefined && args['read'] === undefined && args['inspect_ref'] === undefined) {
      return { tabId: rawTabId, blocking: false, kinds: [], triggerElicitation: false }
    }
  }
  return undefined
}

/** 构造可安全通过 SSE 推送的批注三元组事件载荷：图片落盘为 artifact，绝不内联 base64。 */
export function buildAnnotationSubmittedData(
  batch: unknown,
  text: string,
  saveImage: (data: Uint8Array, mime: string) => GatewayArtifactRef,
): Record<string, unknown> | undefined {
  const record = asRecord(batch)
  if (record === undefined) return undefined
  const tabId = typeof record['tabId'] === 'string' ? record['tabId'] : ''
  const rawItems = Array.isArray(record['items']) ? record['items'] : []
  if (tabId === '' || rawItems.length === 0) return undefined
  const items: Record<string, unknown>[] = []
  let artifactCount = 0
  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const item = asRecord(rawItems[idx])
    if (item === undefined) continue
    const evStatus = asRecord(item['evidenceStatus'])
    const status = evStatus?.['status'] === 'unavailable'
      ? 'unavailable'
      : evStatus?.['status'] === 'rejected'
        ? 'rejected'
        : 'ok'
    const reason = (status === 'unavailable' || status === 'rejected') && typeof evStatus?.['reason'] === 'string'
      ? evStatus['reason']
      : undefined
    let artifact: GatewayArtifactRef | undefined
    const img = asRecord(item['image'])
    const rawMime = typeof img?.['mediaType'] === 'string'
      ? img['mediaType']
      : typeof img?.['mimeType'] === 'string' ? img['mimeType'] : ''
    const mime = rawMime.trim().toLowerCase()
    if (img !== undefined && ALLOWED_ANNOTATION_IMAGE_MIMES.has(mime)) {
      let bytes: Uint8Array | undefined
      if (typeof img['data'] === 'string' && img['data'].trim() !== '') {
        try { bytes = Buffer.from(img['data'].trim(), 'base64') } catch { bytes = undefined }
      } else if (img['data'] instanceof Uint8Array && img['data'].byteLength > 0) {
        bytes = img['data']
      }
      if (bytes !== undefined && bytes.byteLength > 0) {
        try {
          artifact = saveImage(bytes, mime)
          artifactCount += 1
        } catch {
          artifact = undefined
        }
      }
    }
    const rawTarget = asRecord(item['target'])
    const target = rawTarget === undefined ? undefined : {
      ...(typeof rawTarget['kind'] === 'string' ? { kind: rawTarget['kind'] } : {}),
      ...(typeof rawTarget['selector'] === 'string' ? { selector: rawTarget['selector'] } : {}),
      ...(typeof rawTarget['tag'] === 'string' ? { tag: rawTarget['tag'] } : {}),
      ...(typeof rawTarget['text'] === 'string' ? { text: redactSensitiveText(rawTarget['text'], 160) } : {}),
      ...(asRecord(rawTarget['box']) === undefined ? {} : { box: rawTarget['box'] }),
    }
    const rawFrame = asRecord(item['frame'])
    const frame = rawFrame === undefined ? undefined : {
      ...(typeof rawFrame['tabId'] === 'string' ? { tabId: rawFrame['tabId'] } : {}),
      ...(typeof rawFrame['documentId'] === 'string' ? { documentId: rawFrame['documentId'] } : {}),
      ...(typeof rawFrame['url'] === 'string' ? { url: redactSensitiveUrl(rawFrame['url']) } : {}),
      ...(typeof rawFrame['scrollX'] === 'number' ? { scrollX: rawFrame['scrollX'] } : {}),
      ...(typeof rawFrame['scrollY'] === 'number' ? { scrollY: rawFrame['scrollY'] } : {}),
      ...(typeof rawFrame['dpr'] === 'number' ? { dpr: rawFrame['dpr'] } : {}),
      ...(asRecord(rawFrame['box']) === undefined ? {} : { box: rawFrame['box'] }),
    }
    const ax = typeof item['ax'] === 'string' && item['ax'].trim() !== ''
      ? redactSensitiveText(item['ax'], MAX_ANNOTATION_EVENT_AX_CHARS)
      : undefined
    items.push({
      index: idx + 1,
      id: typeof item['id'] === 'string' ? item['id'] : `ann-${String(idx + 1)}`,
      comment: typeof item['comment'] === 'string' ? redactSensitiveText(item['comment'], 400) : '',
      ...(typeof item['url'] === 'string' ? { url: redactSensitiveUrl(item['url']) } : {}),
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(target === undefined ? {} : { target }),
      ...(frame === undefined ? {} : { frame }),
      ...(ax === undefined || ax === '' ? {} : { ax }),
      ...(artifact === undefined ? {} : { artifact }),
    })
  }
  if (items.length === 0) return undefined
  return {
    id: typeof record['id'] === 'string' ? record['id'] : '',
    tab: sanitizeTabId(tabId),
    url: typeof record['url'] === 'string' ? redactSensitiveUrl(record['url']) : '',
    title: typeof record['title'] === 'string' ? redactSensitiveText(record['title'], 160) : '',
    text,
    count: items.length,
    artifactCount,
    createdAt: typeof record['createdAt'] === 'number' ? record['createdAt'] : Date.now(),
    items,
  }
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
