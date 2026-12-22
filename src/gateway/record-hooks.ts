import { BrowserError } from '../browser/types.ts'
import { shortSessionId } from './events.ts'
import { getActiveRecordStore, toRecordArtifact, type RecordArtifact } from './record-store.ts'

interface InternalExec {
  readonly agent?: { readonly id?: unknown }
  readonly gatewayManaged?: unknown
}

function ownerOf(exec: unknown): string {
  const id = (exec as InternalExec | undefined)?.agent?.id
  return typeof id === 'string' && id.length > 0 ? id : 'dsh'
}

function artifactsOf(value: unknown): RecordArtifact[] {
  if (value === null || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  const candidates = Array.isArray(record['artifacts'])
    ? record['artifacts']
    : record['artifact'] !== undefined ? [record['artifact']] : []
  const out: RecordArtifact[] = []
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object') continue
    const item = candidate as Record<string, unknown>
    if (typeof item['path'] !== 'string' || typeof item['name'] !== 'string'
      || typeof item['mime'] !== 'string' || typeof item['bytes'] !== 'number'
      || typeof item['sha256'] !== 'string') continue
    out.push(toRecordArtifact({
      path: item['path'],
      name: item['name'],
      mime: item['mime'],
      bytes: item['bytes'],
      sha256: item['sha256'],
    }))
  }
  return out
}

/** 内部 DSH 工具调用直接在工具层记账；经网关发起的外部调用由 GatewayServer 统一记账（exec.gatewayManaged 避免重复）。 */
export function wrapToolExecuteForRecords<T extends { readonly name: string; readonly execute: (...args: any[]) => Promise<unknown> }>(definition: T): T {
  const original = definition.execute.bind(definition)
  const wrapped = {
    ...definition,
    execute: async (args: Record<string, unknown>, exec: InternalExec) => {
      if (exec?.gatewayManaged === true) return original(args, exec)
      if (definition.name === 'webpage_tabs' && args?.['action'] === 'records') return original(args, exec)
      const startedAt = Date.now()
      try {
        const value = await original(args, exec)
        try { recordSuccess(definition.name, args ?? {}, exec, value, Date.now() - startedAt) } catch { }
        return value
      } catch (error) {
        try { recordFailure(definition.name, args ?? {}, exec, error, Date.now() - startedAt) } catch { }
        throw error
      }
    },
  } as unknown as T
  return wrapped
}

function tabIdOf(args: Record<string, unknown>, value: unknown): string | undefined {
  if (typeof args['session_id'] === 'string' && args['session_id'].length > 0) return args['session_id']
  if (value !== null && typeof value === 'object') {
    const id = (value as Record<string, unknown>)['session_id']
    if (typeof id === 'string' && id.length > 0) return id
  }
  return undefined
}

function recordSuccess(tool: string, args: Record<string, unknown>, exec: unknown, value: unknown, durationMs: number): void {
  const store = getActiveRecordStore()
  if (store === undefined) return
  const record = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
  const ownerId = ownerOf(exec)
  const sessionShort = shortSessionId(ownerId)
  const url = typeof record?.['url'] === 'string' ? record['url'] : typeof args['url'] === 'string' ? args['url'] : undefined
  const title = typeof record?.['title'] === 'string' ? record['title'] : undefined
  store.recordAction({
    tool,
    args,
    tabId: tabIdOf(args, value),
    sessionShort,
    source: 'DSH',
    leaseOwner: sessionShort,
    status: 'success',
    dispatchState: 'dispatched',
    durationMs,
    ...(record !== undefined && typeof record['result_id'] === 'string' ? { resultId: record['result_id'] } : {}),
    ...(typeof args['intent'] === 'string' ? { intent: args['intent'] } : {}),
    ...(url === undefined ? {} : { origin: url }),
    ...(title === undefined ? {} : { title }),
    artifacts: artifactsOf(value),
  })
}

function recordFailure(tool: string, args: Record<string, unknown>, exec: unknown, error: unknown, durationMs: number): void {
  const store = getActiveRecordStore()
  if (store === undefined) return
  const ownerId = ownerOf(exec)
  const browserError = error instanceof BrowserError ? error : undefined
  const message = error instanceof Error ? error.message : String(error)
  const code = browserError?.code ?? (/^\[([A-Z0-9_]+)\]/u.exec(message)?.[1] ?? 'TOOL_ERROR')
  const dispatchState = browserError?.dispatchState ?? (browserError?.actionSent === 'false' ? 'not_dispatched' : 'unknown')
  store.recordAction({
    tool,
    args,
    tabId: tabIdOf(args, undefined),
    sessionShort: shortSessionId(ownerId),
    source: 'DSH',
    status: code === 'BROWSER_HUMAN_HOLDING' ? 'human_takeover' : dispatchState === 'unknown' ? 'unknown' : 'error',
    dispatchState,
    durationMs,
    errorCode: code,
    ...(typeof args['intent'] === 'string' ? { intent: args['intent'] } : {}),
    ...(typeof args['url'] === 'string' ? { origin: args['url'] } : {}),
  })
}
