import type { ToolDefinition, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BrowserError, recoveryAdviceOf } from '../browser/types.ts'
import type { GatewayArtifactRef, GatewayContentBlock, GatewayErrorBody } from './types.ts'

export interface AdapterResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly content: GatewayContentBlock[]
  readonly artifacts: GatewayArtifactRef[]
  readonly error?: GatewayErrorBody
  readonly dispatchState: 'not_dispatched' | 'dispatched' | 'unknown'
}

const CODE_PATTERN = /^\[([A-Z0-9_]+)\]\s*/u

function extractErrorCode(message: string): string | undefined {
  const match = CODE_PATTERN.exec(message)
  if (match?.[1] !== undefined) return match[1]
  if (message.includes('BROWSER_INVALID_PARAMS')) return 'BROWSER_INVALID_PARAMS'
  return undefined
}

function extractExecuteState(message: string): string | undefined {
  return /execute_state=([a-z_]+)/u.exec(message)?.[1]
}

function normalizeError(error: unknown, signal: AbortSignal): {
  readonly error: GatewayErrorBody
  readonly dispatchState: 'not_dispatched' | 'dispatched' | 'unknown'
} {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof BrowserError
    ? error.code
    : extractErrorCode(message) ?? (message.includes('参数无效') ? 'BROWSER_INVALID_PARAMS' : 'GATEWAY_TOOL_ERROR')
  const recovery = error instanceof BrowserError ? recoveryAdviceOf(error.code) : recoveryAdviceOf(code)
  let dispatchState: 'not_dispatched' | 'dispatched' | 'unknown'
  if (error instanceof BrowserError) {
    if (error.dispatchState === 'not_dispatched') dispatchState = 'not_dispatched'
    else if (signal.aborted) dispatchState = 'unknown'
    else dispatchState = 'dispatched'
  } else if (code === 'BROWSER_INVALID_PARAMS' || code === 'BROWSER_HUMAN_HOLDING') {
    dispatchState = 'not_dispatched'
  } else if (signal.aborted) {
    dispatchState = 'unknown'
  } else if (code === 'GATEWAY_TOOL_ERROR') {
    dispatchState = 'unknown'
  } else {
    dispatchState = 'dispatched'
  }
  const actionSent = error instanceof BrowserError ? error.actionSent : undefined
  const retry = error instanceof BrowserError ? error.retry : undefined
  const executeState = extractExecuteState(message)
  return {
    error: {
      code,
      message,
      ...(recovery === undefined ? {} : { recovery }),
      ...(actionSent === undefined ? {} : { action_sent: actionSent }),
      ...(retry === undefined ? {} : { retry }),
      ...(executeState === undefined ? {} : { execute_state: executeState }),
      dispatchState,
    },
    dispatchState,
  }
}

function toBlocks(raw: unknown): { type: string; text?: string; attachment?: unknown }[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is { type: string; text?: string; attachment?: unknown } =>
    item !== null && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string')
}

export async function executeSharedTool(input: {
  readonly definition: ToolDefinition
  readonly args: Record<string, unknown>
  readonly ownerId: string
  readonly signal: AbortSignal
  readonly saveImage?: (input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<{
    attachmentId: string
    mediaType: string
    bytes: number
    width?: number
    height?: number
  }>
  readonly onImageSaved?: (artifact: GatewayArtifactRef) => void
  readonly imagePolicy?: 'path' | 'image' | 'both'
}): Promise<AdapterResult> {
  const { definition, args, ownerId, signal } = input
  const token = Symbol('webops-gateway-exec')
  const savedArtifacts: GatewayArtifactRef[] = []
  const saveImage = input.saveImage === undefined ? undefined : async (image: { data: Uint8Array; mediaType: string; name?: string }) => {
    const result = await input.saveImage!(image)
    return result
  }
  const exec = {
    agent: { id: ownerId },
    parent: { token },
    signal,
    token,
    ...(saveImage === undefined ? {} : { saveImage }),
  } as unknown as ToolRunContext

  let value: unknown
  let thrown: unknown
  let failed = false
  try {
    value = await definition.execute(args, exec)
  } catch (error) {
    failed = true
    thrown = error
  }
  const signalAborted = signal.aborted
  if (!failed) {
    const render = definition.output.render?.bind(definition.output)
    let rawBlocks: unknown
    try {
      rawBlocks = render === undefined
        ? [{ type: 'text', text: JSON.stringify(value ?? null) }]
        : render(args as never, value as never)
    } catch {
      rawBlocks = [{ type: 'text', text: JSON.stringify(value ?? null) }]
    }
    const result = { isError: false, content: rawBlocks, value } as unknown as ToolExecutionResult
    try {
      const projected = definition.projectContent?.(exec as never, result)
      if (projected !== undefined) rawBlocks = projected
      const finalized = definition.finalizeContent?.(exec as never, { ...result, content: projected ?? rawBlocks } as never)
      if (finalized !== undefined) rawBlocks = finalized
    } catch {
    }
    const content: GatewayContentBlock[] = []
    for (const block of toBlocks(rawBlocks)) {
      if (block.type === 'text' && typeof block.text === 'string') content.push({ type: 'text', text: block.text })
      else if (block.type === 'image') content.push({ type: 'image', mimeType: 'image/png' })
    }
    // 截图工具通过 saveImage 钩子落盘私有产物；适配器把产物引用挂到响应上。
    for (const artifact of savedArtifacts) input.onImageSaved?.(artifact)
    const artifacts = collectArtifacts(value, savedArtifacts)
    const enhanced = mergeImageArtifactInfo(content, artifacts, input.imagePolicy ?? 'both')
    return {
      ok: true,
      value,
      content: enhanced,
      artifacts,
      dispatchState: 'dispatched',
    }
  }

  const normalized = normalizeError(thrown, signal)
  const message = normalized.error.message
  const rawBlocks = [{ type: 'text', text: message }]
  let blocks: unknown = rawBlocks
  try {
    const projected = definition.projectContent?.(exec as never, { isError: true, content: rawBlocks } as never)
    if (projected !== undefined) blocks = projected
    const finalized = definition.finalizeContent?.(exec as never, { isError: true, content: projected ?? rawBlocks, value: null } as never)
    if (finalized !== undefined) blocks = finalized
  } catch {
  }
  const content: GatewayContentBlock[] = []
  for (const block of toBlocks(blocks)) {
    if (block.type === 'text' && typeof block.text === 'string') content.push({ type: 'text', text: block.text })
  }
  return {
    ok: false,
    content: content.length > 0 ? content : [{ type: 'text', text: message }],
    artifacts: [],
    error: normalized.error,
    dispatchState: normalized.dispatchState,
  }
}

function collectArtifacts(value: unknown, saved: GatewayArtifactRef[]): GatewayArtifactRef[] {
  const out = [...saved]
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const candidates = Array.isArray(record['artifacts']) ? record['artifacts'] : record['artifact'] !== undefined ? [record['artifact']] : []
    for (const candidate of candidates) {
      if (candidate === null || typeof candidate !== 'object') continue
      const item = candidate as Record<string, unknown>
      if (typeof item['path'] !== 'string' || typeof item['name'] !== 'string'
        || typeof item['mime'] !== 'string' || typeof item['bytes'] !== 'number'
        || typeof item['sha256'] !== 'string') continue
      out.push({ path: item['path'], name: item['name'], mime: item['mime'], bytes: item['bytes'], sha256: item['sha256'] })
    }
  }
  return out
}

function mergeImageArtifactInfo(
  content: GatewayContentBlock[],
  artifacts: readonly GatewayArtifactRef[],
  policy: 'path' | 'image' | 'both',
): GatewayContentBlock[] {
  if (policy === 'path') return content.filter(block => block.type !== 'image')
  const image = artifacts.find(artifact => artifact.mime.startsWith('image/'))
  if (image === undefined) return content
  return content.map(block => block.type === 'image'
    ? { type: 'image', mimeType: image.mime, artifactPath: image.path }
    : block)
}

export function attachSavedImage(
  artifact: GatewayArtifactRef,
  sink: GatewayArtifactRef[],
): GatewayArtifactRef {
  sink.push(artifact)
  return artifact
}
