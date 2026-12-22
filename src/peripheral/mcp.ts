import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { GatewayClient, GatewayClientError, listInstances } from '../gateway/client.ts'
import { formatGatewayHintBlock, neutralizeGatewayHintTags } from '../gateway/hint-engine.ts'
import { STATIC_CATALOG } from '../gateway/static-catalog.ts'
import { SHORT_UNTRUSTED_NOTICE } from '../tool-browser/common-output.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE } from '../tool-browser/config.ts'
import {
  GATEWAY_UNTRUSTED_NOTICE,
  type GatewayCatalogView,
  type GatewayClientCapabilities,
  type GatewayEdgeEvent,
  type GatewayElicitationAction,
  type GatewayElicitationKind,
  type GatewayElicitationRequest,
  type GatewayInvokeResponse,
  type GatewayTaskHandle,
  type GatewayTaskView,
} from '../gateway/types.ts'
import { toolInputSchema, toolMcpDescription } from './schema.ts'

const RETRY_OFFLINE_MS = 5000
const HEARTBEAT_MS = 15000
const RELEASE_TIMEOUT_MS = 2500
const EVENT_RECONNECT_MS = 1000
const TASK_POLL_MS = 250
const ELICITATION_POLL_MS = 250
const ELICITATION_WAIT_TIMEOUT_MS = 120_000
const MAX_MISMATCH_BOOTS = 64
const MAX_TRACKED_TASKS = 256

interface RpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: unknown
  readonly error?: unknown
}

interface ActiveSession {
  readonly token: string
  readonly sessionId: string
  readonly bootId: string
  expiresAt: number
  lastTab?: string
}

interface NormalizedClientCapabilities extends GatewayClientCapabilities {
  readonly tasks: boolean
  readonly elicitation: boolean
  readonly elicitationModes: { readonly url: boolean; readonly form: boolean }
  readonly events: boolean
}

interface OutgoingRequest {
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

interface PendingCall {
  readonly controller: AbortController
  taskId?: string
}

interface TaskEntry {
  readonly handle: GatewayTaskHandle
  readonly callId?: string | number
  view?: GatewayTaskView | undefined
  watcher?: ReturnType<typeof setInterval> | undefined
  polling: boolean
}

function writeFrame(frame: unknown): void {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

/** MCP tools/call 的 arguments 可省略；省略等价于空对象，显式 null/数组/标量仍属非法参数。 */
export function normalizeToolCallArguments(raw: unknown): Record<string, unknown> | undefined {
  const value = raw === undefined ? {} : raw
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** 同一时刻只允许一个在途任务；并发调用复用同一个 Promise，结束后释放。 */
export function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | undefined
  return () => {
    if (inFlight !== undefined) return inFlight
    inFlight = run().finally(() => { inFlight = undefined })
    return inFlight
  }
}

export function parseClientCapabilities(raw: unknown): NormalizedClientCapabilities {
  const caps = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const extensions = caps['extensions'] !== null && typeof caps['extensions'] === 'object'
    ? caps['extensions'] as Record<string, unknown> : {}
  const experimental = caps['experimental'] !== null && typeof caps['experimental'] === 'object'
    ? caps['experimental'] as Record<string, unknown> : {}
  const hasTaskExtension = extensions['io.modelcontextprotocol/tasks'] !== undefined
    || experimental['io.modelcontextprotocol/tasks'] !== undefined
  const hasEventExtension = extensions['io.modelcontextprotocol/events'] !== undefined
    || extensions['io.modelcontextprotocol/edge'] !== undefined
    || experimental['io.modelcontextprotocol/events'] !== undefined
    || experimental['io.modelcontextprotocol/edge'] !== undefined
  const tasks = typeof caps['tasks'] === 'boolean' ? caps['tasks'] : caps['tasks'] !== undefined || hasTaskExtension
  const events = typeof caps['events'] === 'boolean' ? caps['events'] : caps['events'] !== undefined || hasEventExtension
  const rawElicitation = caps['elicitation']
  let elicitation = false
  let url = false
  let form = true
  if (typeof rawElicitation === 'boolean') {
    elicitation = rawElicitation
    if (!elicitation) form = false
  } else if (rawElicitation !== undefined && rawElicitation !== null) {
    elicitation = true
    if (typeof rawElicitation === 'object' && !Array.isArray(rawElicitation)) {
      const modes = rawElicitation as Record<string, unknown>
      const hasUrl = Object.hasOwn(modes, 'url')
      const hasForm = Object.hasOwn(modes, 'form')
      url = hasUrl
      form = hasForm || !hasUrl
    }
  }
  return { tasks, elicitation, elicitationModes: { url, form }, events }
}

function capabilitySignature(caps: NormalizedClientCapabilities): string {
  return JSON.stringify([caps.tasks, caps.elicitation, caps.elicitationModes.url, caps.elicitationModes.form, caps.events])
}

function isTaskHandle(value: unknown): value is GatewayTaskHandle {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record['ok'] === undefined && typeof record['taskId'] === 'string' && record['status'] === 'working'
}

const LOCAL_PLUGIN_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
})()

/** MCP 已在 initialize.instructions 全局下发 untrustedNotice，工具回执内不再重复附带长/短英文套话。 */
export function stripRedundantUntrustedNotice(text: string): string {
  return text
    .replaceAll(`\n\n${UNTRUSTED_PAGE_CONTENT_NOTICE}`, '')
    .replaceAll(`\n${UNTRUSTED_PAGE_CONTENT_NOTICE}`, '')
    .replaceAll(UNTRUSTED_PAGE_CONTENT_NOTICE, '')
    .replaceAll(`\n\n${SHORT_UNTRUSTED_NOTICE}`, '')
    .replaceAll(`\n${SHORT_UNTRUSTED_NOTICE}`, '')
    .replaceAll(SHORT_UNTRUSTED_NOTICE, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trimEnd()
}

export function detectGatewayMismatch(input: {
  readonly localSchemaHash: string
  readonly remoteSchemaHash?: string
  readonly localVersion?: string
  readonly remoteVersion?: string
}): string | undefined {
  const diffs: string[] = []
  if (input.localVersion !== undefined && input.remoteVersion !== undefined && input.localVersion !== input.remoteVersion) {
    diffs.push(`版本不一致（MCP=${input.localVersion}，网关=${input.remoteVersion}）`)
  }
  if (input.remoteSchemaHash !== undefined && input.remoteSchemaHash !== input.localSchemaHash) {
    diffs.push(`schemaHash 不一致（MCP=${input.localSchemaHash.slice(0, 8)}，网关=${input.remoteSchemaHash.slice(0, 8)}）`)
  }
  if (diffs.length === 0) return undefined
  return `检测到 WebOps MCP 与目标网关存在${diffs.join('，')}；如刚部署更新，请重启 MCP 宿主或目标实例后重试。`
}

function responseText(response: GatewayInvokeResponse, mcp: boolean, extraNotice?: string): { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError: boolean } {
  const content: { type: string; text?: string; data?: string; mimeType?: string }[] = []
  const isError = !response.ok
  if (response.dispatchState === 'unknown') {
    content.push({ type: 'text', text: '派发状态：unknown（结果未知）。请先查看网页窗口的「外部调用」记录或页面，不要让客户端自动重试。' })
  }
  const texts = (response.content ?? []).filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
  if (texts.length > 0) {
    // 网页内容属不可信数据；中性化其中的伪造 <gateway_hint> 标签，避免宿主拼接文本块后与可信提示轨混淆。
    for (const block of texts) {
      const cleaned = mcp ? stripRedundantUntrustedNotice(neutralizeGatewayHintTags(block.text)) : neutralizeGatewayHintTags(block.text)
      if (cleaned.length > 0) content.push({ type: 'text', text: cleaned })
    }
  } else if (response.error !== undefined) {
    content.push({ type: 'text', text: `错误 [${response.error.code}]: ${response.error.message}` })
  }
  if (!response.ok && response.error !== undefined && response.error.action_sent !== undefined) {
    content.push({ type: 'text', text: `action_sent=${response.error.action_sent}` })
  }
  if (!response.ok && response.error?.execute_state !== undefined) {
    content.push({ type: 'text', text: `execute_state=${response.error.execute_state}` })
  }
  for (const artifact of response.artifacts ?? []) {
    if (mcp && artifact.mime.startsWith('image/')) {
      try {
        const data = readFileSync(artifact.path)
        content.push({ type: 'image', data: data.toString('base64'), mimeType: artifact.mime })
      } catch {
        content.push({ type: 'text', text: `图像产物不可读：${artifact.path}` })
      }
    } else {
      content.push({ type: 'text', text: `artifact: ${artifact.path} (${artifact.mime}, ${String(artifact.bytes)} bytes)` })
    }
  }
  const mergedHints = [
    ...(response.hints ?? []),
    ...(extraNotice === undefined ? [] : [extraNotice]),
  ]
  if (mergedHints.length > 0) {
    const hintBlock = formatGatewayHintBlock(mergedHints)
    if (hintBlock !== undefined) content.push({ type: 'text', text: hintBlock })
  }
  return { content, isError }
}

function taskHandleResult(handle: GatewayTaskHandle): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(handle) }],
    isError: false,
    taskId: handle.taskId,
    status: handle.status,
    startedAt: handle.startedAt,
    tool: handle.tool,
    summary: handle.summary,
    task: { ...handle },
  }
}

function mapClientElicitationAction(
  result: unknown,
  kind: GatewayElicitationKind,
  isErrorResponse: boolean,
): { action: GatewayElicitationAction; content?: Record<string, unknown> } {
  if (isErrorResponse) return { action: 'cancel' }
  const record = result !== null && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown> : {}
  const content = record['content'] !== null && typeof record['content'] === 'object' && !Array.isArray(record['content'])
    ? record['content'] as Record<string, unknown> : undefined
  const actionRaw = typeof record['action'] === 'string'
    ? record['action']
    : typeof content?.['action'] === 'string' ? content['action'] : undefined
  const decisionRaw = typeof record['decision'] === 'string'
    ? record['decision']
    : typeof content?.['decision'] === 'string' ? content['decision'] : undefined
  const base = { ...(content === undefined ? {} : { content }) }
  if (kind === 'tool_approval') {
    if (decisionRaw === 'allow_once' || decisionRaw === 'allow_session' || decisionRaw === 'deny') {
      return { action: decisionRaw, ...base }
    }
    if (actionRaw === 'allow_once' || actionRaw === 'allow_session' || actionRaw === 'deny') {
      return { action: actionRaw, ...base }
    }
    if (actionRaw === 'accept' || actionRaw === 'allow') return { action: 'allow_once', ...base }
    if (actionRaw === 'decline') return { action: 'decline', ...base }
    if (actionRaw === 'cancel') return { action: 'cancel', ...base }
    return { action: 'deny', ...base }
  }
  if (actionRaw === 'accept' || actionRaw === 'released' || actionRaw === 'allow_once' || actionRaw === 'allow_session') {
    return { action: 'accept', ...base }
  }
  if (actionRaw === 'decline' || actionRaw === 'deny') return { action: 'decline', ...base }
  if (actionRaw === 'cancel') return { action: 'cancel', ...base }
  if (decisionRaw === 'allow_once' || decisionRaw === 'allow_session') return { action: 'accept', ...base }
  if (decisionRaw === 'deny') return { action: 'decline', ...base }
  return { action: 'decline', ...base }
}

export async function runMcp(): Promise<void> {
  const env = process.env
  const targetInstance = env['WEBOPS_INSTANCE'] ?? env['WEBOPS_DEFAULT_INSTANCE']
  let client: GatewayClient | undefined
  let session: ActiveSession | undefined
  let online = false
  let initialized = false
  let clientName = 'MCP'
  let refreshTimer: ReturnType<typeof setInterval> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let shuttingDown = false
  let ensureSessionInFlight: { bootId: string; promise: Promise<ActiveSession | undefined> } | undefined
  let negotiatedCapabilities: NormalizedClientCapabilities = {
    tasks: false, elicitation: false, elicitationModes: { url: false, form: true }, events: false,
  }
  let negotiatedSignature = capabilitySignature(negotiatedCapabilities)
  let lastCursor: number | undefined
  let lastBootId: string | undefined
  let mismatchNoticePending: string | undefined
  const warnedMismatchBoots = new Set<string>()
  let eventAbort: AbortController | undefined
  let eventReconnectTimer: ReturnType<typeof setTimeout> | undefined
  let clientRequestSeq = 0
  const pending = new Map<string | number, PendingCall>()
  const outgoing = new Map<string | number, OutgoingRequest>()
  const tasks = new Map<string, TaskEntry>()
  const notifiedTasks = new Set<string>()

  // AC2.1：webops-mcp 整个生命周期对外保持静态 15 工具目录恒定，避免离线/在线切换导致 schemaHash 抖动。
  const currentCatalog = (): GatewayCatalogView => STATIC_CATALOG

  const clearSession = (): void => {
    session = undefined
    eventAbort?.abort()
    eventAbort = undefined
    if (eventReconnectTimer !== undefined) {
      clearTimeout(eventReconnectTimer)
      eventReconnectTimer = undefined
    }
  }

  const stopTimer = (timer: ReturnType<typeof setInterval> | undefined): void => {
    if (timer !== undefined) clearInterval(timer)
  }

  const stopTaskWatcher = (entry: TaskEntry): void => {
    if (entry.watcher !== undefined) {
      clearInterval(entry.watcher)
      entry.watcher = undefined
    }
  }

  const pruneFinishedTasks = (): void => {
    if (tasks.size <= MAX_TRACKED_TASKS && notifiedTasks.size <= MAX_TRACKED_TASKS) return
    for (const [taskId, entry] of tasks) {
      if (tasks.size <= MAX_TRACKED_TASKS) break
      if (entry.watcher === undefined && entry.view !== undefined && entry.view.status !== 'working') {
        tasks.delete(taskId)
      }
    }
    while (notifiedTasks.size > MAX_TRACKED_TASKS) {
      const oldest = notifiedTasks.values().next().value
      if (oldest === undefined) break
      notifiedTasks.delete(oldest)
    }
  }

  const refreshOnline = singleFlight(async (): Promise<void> => {
    if (shuttingDown) return
    try {
      const next = await GatewayClient.connect({ ...(targetInstance === undefined ? {} : { instance: targetInstance }), env })
      const remoteCatalog = await next.tools()
      const mismatch = detectGatewayMismatch({
        localSchemaHash: STATIC_CATALOG.schemaHash,
        remoteSchemaHash: remoteCatalog.schemaHash ?? next.file.schemaHash,
        ...(LOCAL_PLUGIN_VERSION === undefined ? {} : { localVersion: LOCAL_PLUGIN_VERSION }),
        remoteVersion: next.file.pluginVersion,
      })
      if (mismatch !== undefined && !warnedMismatchBoots.has(next.file.bootId)) {
        if (warnedMismatchBoots.size >= MAX_MISMATCH_BOOTS) {
          const oldest = warnedMismatchBoots.values().next().value
          if (oldest !== undefined) warnedMismatchBoots.delete(oldest)
        }
        warnedMismatchBoots.add(next.file.bootId)
        mismatchNoticePending = mismatch
        try { process.stderr.write(`[webops-mcp] ${mismatch}\n`) } catch { }
      } else if (mismatch === undefined) {
        mismatchNoticePending = undefined
      }
      client = next
      online = true
      if (lastBootId !== undefined && lastBootId !== next.file.bootId) {
        lastCursor = undefined
      }
      lastBootId = next.file.bootId
      if (session !== undefined && session.bootId !== next.file.bootId) clearSession()
      await ensureSession(next)
    } catch {
      if (online) {
        online = false
        client = undefined
      }
      if (session !== undefined) clearSession()
    }
  })

  const ensureSession = async (activeClient: GatewayClient): Promise<ActiveSession | undefined> => {
    if (session !== undefined && session.bootId === activeClient.file.bootId) return session
    const bootId = activeClient.file.bootId
    if (ensureSessionInFlight !== undefined && ensureSessionInFlight.bootId === bootId) {
      await ensureSessionInFlight.promise
      if (session !== undefined && session.bootId === bootId) return session
      return undefined
    }
    const flight: { bootId: string; promise: Promise<ActiveSession | undefined> } = {
      bootId,
      promise: Promise.resolve(undefined),
    }
    const promise = (async (): Promise<ActiveSession | undefined> => {
      try {
        let info: { token: string; sessionId: string; bootId: string; expiresAt: number } | undefined
        for (let attempt = 0; attempt < 2; attempt++) {
          const signatureAtStart = negotiatedSignature
          const created = await activeClient.createSession({
            clientType: 'mcp',
            displayName: clientName,
            clientCapabilities: negotiatedCapabilities,
          })
          if (negotiatedSignature === signatureAtStart) {
            info = created
            break
          }
          try { await activeClient.releaseSession(created.token, AbortSignal.timeout(1000)) } catch { }
        }
        if (info === undefined) return undefined
        session = {
          token: info.token,
          sessionId: info.sessionId,
          bootId: info.bootId,
          expiresAt: info.expiresAt,
        }
        if (heartbeatTimer === undefined) {
          heartbeatTimer = setInterval(() => { void heartbeat() }, HEARTBEAT_MS)
          heartbeatTimer.unref?.()
        }
        startEventStreamIfNeeded(activeClient, session)
        return session
      } catch {
        clearSession()
        return undefined
      } finally {
        if (ensureSessionInFlight === flight) ensureSessionInFlight = undefined
      }
    })()
    flight.promise = promise
    ensureSessionInFlight = flight
    return promise
  }

  const heartbeat = async (): Promise<void> => {
    if (shuttingDown || !online || client === undefined || session === undefined) return
    try {
      const body = await client.heartbeat(session.token) as { body: Record<string, unknown> }
      const state = body.body['state']
      if (state === 'releasing' || state === 'released') {
        clearSession()
        await ensureSession(client)
        return
      }
      if (typeof body.body['expiresAt'] === 'number') session.expiresAt = body.body['expiresAt']
    } catch (error) {
      const code = error instanceof GatewayClientError ? error.code : undefined
      if (code === 'GATEWAY_SESSION_RELEASED' || code === 'GATEWAY_UNAUTHORIZED') {
        clearSession()
        await refreshOnline()
      } else if (code === 'GATEWAY_OFFLINE' || code === 'GATEWAY_TRANSPORT_ERROR') {
        online = false
        client = undefined
        clearSession()
      }
    }
  }

  const offlineContent = (): { content: { type: string; text: string }[]; isError: true } => ({
    isError: true,
    content: [{
      type: 'text',
      text: targetInstance === undefined
        ? `无法连接目标实例：请设置 WEBOPS_INSTANCE（或显式默认实例）后重试。当前未执行任何页面操作。`
        : `目标实例 ${targetInstance} 离线或未启用 WebOps 网关，未执行任何页面操作，也不会回退到其他实例。可用实例：${listInstances(env).join('、') || '无'}。`,
    }],
  })

  const handleEdgeEvent = (event: GatewayEdgeEvent): void => {
    try {
      writeFrame({ jsonrpc: '2.0', method: 'notifications/events', params: event })
    } catch { }
    if (event.name === 'task.completed' || event.name === 'task.failed') {
      const taskId = event.data['taskId']
      if (typeof taskId === 'string') {
        notifiedTasks.add(taskId)
        const task = tasks.get(taskId)
        if (task !== undefined) {
          const status = typeof event.data['status'] === 'string'
            ? event.data['status'] as GatewayTaskView['status']
            : (event.name === 'task.completed' ? 'completed' : 'failed')
          const view: GatewayTaskView = {
            taskId,
            status,
            startedAt: task.handle.startedAt,
            tool: task.handle.tool,
            summary: task.handle.summary,
            ...(typeof event.data['dispatchState'] === 'string' ? { dispatchState: event.data['dispatchState'] as GatewayInvokeResponse['dispatchState'] } : {}),
            ...(typeof event.data['result_id'] === 'string' ? { result_id: event.data['result_id'] } : {}),
            ...(typeof event.data['errorCode'] === 'string' ? { errorCode: event.data['errorCode'] } : {}),
          }
          task.view = view
          stopTaskWatcher(task)
          if (task.callId !== undefined) pending.delete(task.callId)
          pruneFinishedTasks()
        }
      }
    }
  }

  const startEventStreamIfNeeded = (activeClient: GatewayClient, activeSession: ActiveSession): void => {
    if (!negotiatedCapabilities.events || shuttingDown || client === undefined) return
    eventAbort?.abort()
    const controller = new AbortController()
    eventAbort = controller
    const scheduleReconnect = (): void => {
      if (shuttingDown || controller.signal.aborted || !negotiatedCapabilities.events) return
      if (session === undefined || session.sessionId !== activeSession.sessionId) return
      if (eventReconnectTimer !== undefined) return
      eventReconnectTimer = setTimeout(() => {
        eventReconnectTimer = undefined
        if (!shuttingDown && online && client !== undefined && session !== undefined) {
          startEventStreamIfNeeded(client, session)
        }
      }, EVENT_RECONNECT_MS)
      eventReconnectTimer.unref?.()
    }
    void activeClient.streamEvents({
      token: activeSession.token,
      ...(lastCursor === undefined ? {} : { since: lastCursor }),
      sessionId: activeSession.sessionId,
      signal: controller.signal,
      onEvent: (event) => {
        if (event.cursor > (lastCursor ?? 0)) lastCursor = event.cursor
        handleEdgeEvent(event)
      },
    }).then(() => { scheduleReconnect() }, (error) => {
      if (error instanceof GatewayClientError && (error.code === 'GATEWAY_OFFLINE' || error.code === 'GATEWAY_TRANSPORT_ERROR')) {
        online = false
        client = undefined
      }
      scheduleReconnect()
    })
  }

  const emitTaskNotification = (view: GatewayTaskView): void => {
    const taskId = view.taskId
    if (notifiedTasks.has(taskId)) return
    notifiedTasks.add(taskId)
    pruneFinishedTasks()
    if (negotiatedCapabilities.events) return
    writeFrame({
      jsonrpc: '2.0',
      method: 'notifications/tasks',
      params: {
        name: view.status === 'completed' ? 'task.completed' : 'task.failed',
        taskId,
        status: view.status,
        summary: view.summary,
        tool: view.tool,
        ...(view.result_id === undefined ? {} : { result_id: view.result_id }),
        ...(view.errorCode === undefined ? {} : { errorCode: view.errorCode }),
        ...(view.errorMessage === undefined ? {} : { errorMessage: view.errorMessage }),
      },
    })
  }

  const startTaskWatcher = (activeClient: GatewayClient, activeSession: ActiveSession, taskId: string): void => {
    const entry = tasks.get(taskId)
    if (entry === undefined) return
    stopTaskWatcher(entry)
    entry.watcher = setInterval(() => {
      if (entry.polling || shuttingDown) return
      entry.polling = true
      void (async () => {
        try {
          if (client === undefined || session === undefined) return
          const view = await activeClient.getTask(activeSession.token, taskId, AbortSignal.timeout(4000))
          entry.view = view
          if (view.status !== 'working') {
            stopTaskWatcher(entry)
            emitTaskNotification(view)
            if (entry.callId !== undefined) pending.delete(entry.callId)
            pruneFinishedTasks()
          }
        } catch (error) {
          if (error instanceof GatewayClientError && (error.code === 'GATEWAY_TASK_NOT_FOUND' || error.code === 'GATEWAY_SESSION_RELEASED')) {
            stopTaskWatcher(entry)
          }
        } finally {
          entry.polling = false
        }
      })()
    }, TASK_POLL_MS)
    entry.watcher.unref?.()
  }

  const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new GatewayClientError('请求已取消', 'GATEWAY_ABORTED')); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(new GatewayClientError('请求已取消', 'GATEWAY_ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

  const requestElicitation = (params: Record<string, unknown>, signal: AbortSignal): {
    promise: Promise<{ result?: unknown; error?: unknown }>
    cancel: (reason: string) => void
    id: string
  } => {
    const requestId = `elc-${String(++clientRequestSeq)}-${randomBytes(4).toString('hex')}`
    let settle!: (value: { result?: unknown; error?: unknown }) => void
    const promise = new Promise<{ result?: unknown; error?: unknown }>(resolve => { settle = resolve })
    const entry: OutgoingRequest = {
      resolve: value => { settle({ result: value }) },
      reject: error => { settle({ error: { code: -32000, message: error.message } }) },
    }
    outgoing.set(requestId, entry)
    const onAbort = (): void => {
      const current = outgoing.get(requestId)
      if (current === undefined) return
      outgoing.delete(requestId)
      try {
        writeFrame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'request cancelled' } })
      } catch { }
      current.reject(new Error('请求已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.finally(() => { signal.removeEventListener('abort', onAbort) }).catch(() => undefined)
    writeFrame({ jsonrpc: '2.0', id: requestId, method: 'elicitation/create', params })
    return {
      promise,
      id: requestId,
      cancel: (reason: string) => {
        const current = outgoing.get(requestId)
        if (current === undefined) return
        outgoing.delete(requestId)
        try {
          writeFrame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } })
        } catch { }
        current.resolve({ cancelled: true })
      },
    }
  }

  const waitGatewayElicitation = async (
    activeClient: GatewayClient,
    token: string,
    elicitationId: string,
    signal: AbortSignal,
  ): Promise<GatewayInvokeResponse | GatewayTaskHandle> => {
    const deadline = Date.now() + ELICITATION_WAIT_TIMEOUT_MS
    for (;;) {
      if (signal.aborted) throw new GatewayClientError('请求已取消', 'GATEWAY_ABORTED')
      const status = await activeClient.getElicitation(token, elicitationId, signal)
      if (status.status !== 'pending') {
        if (status.request !== undefined) return status.request
        const errorCode = status.errorCode ?? 'GATEWAY_ELICITATION_FAILED'
        const errorMessage = status.errorMessage ?? '原位交互未返回结果。'
        return {
          ok: false,
          requestId: '',
          dispatchState: 'not_dispatched',
          content: [{ type: 'text', text: errorMessage }],
          error: { code: errorCode, message: errorMessage, dispatchState: 'not_dispatched' },
        }
      }
      if (Date.now() > deadline) {
        throw new GatewayClientError('等待原位交互结果超时。', 'GATEWAY_ELICITATION_TIMEOUT')
      }
      await sleep(ELICITATION_POLL_MS, signal)
    }
  }

  const resolveElicitation = async (
    request: GatewayElicitationRequest,
    activeClient: GatewayClient,
    activeSession: ActiveSession,
    signal: AbortSignal,
  ): Promise<GatewayInvokeResponse | GatewayTaskHandle> => {
    if (!negotiatedCapabilities.elicitation) {
      const status = await activeClient.respondElicitation(activeSession.token, request.id, { action: 'cancel' }, signal)
      if (status.request !== undefined) return status.request
      const message = '当前 MCP 客户端未声明交互审批（elicitation）能力，且敏感工具未获外部静态授权，未派发任何页面操作。'
      return {
        ok: false,
        requestId: '',
        dispatchState: 'not_dispatched',
        content: [{ type: 'text', text: message }],
        error: { code: 'GATEWAY_TOOL_FORBIDDEN', message, dispatchState: 'not_dispatched' },
      }
    }
    const modes = negotiatedCapabilities.elicitationModes
    const gatewayModes = request.modes
    const useUrl = modes.url && (gatewayModes === undefined || gatewayModes.includes('url'))
    const params: Record<string, unknown> = useUrl
      ? {
        mode: 'url',
        message: request.message,
        url: request.url ?? `dsh://webops/elicitation/${request.id}`,
        elicitationId: request.id,
      }
      : {
        mode: 'form',
        message: request.message,
        requestedSchema: request.requestedSchema ?? { type: 'object', properties: {} },
        elicitationId: request.id,
      }
    const outgoingRequest = requestElicitation(params, signal)
    const gatewayPollAbort = new AbortController()
    const forwardAbort = (): void => { gatewayPollAbort.abort() }
    signal.addEventListener('abort', forwardAbort, { once: true })
    if (signal.aborted) gatewayPollAbort.abort()
    const clientTask = outgoingRequest.promise.then(response => ({ kind: 'client' as const, response }))
    const gatewayTask = waitGatewayElicitation(activeClient, activeSession.token, request.id, gatewayPollAbort.signal)
      .then(response => ({ kind: 'gateway' as const, response }))
    gatewayTask.catch(() => undefined)
    let winner: { kind: 'client'; response: { result?: unknown; error?: unknown } } | { kind: 'gateway'; response: GatewayInvokeResponse | GatewayTaskHandle }
    try {
      winner = await Promise.race([clientTask, gatewayTask])
    } catch (error) {
      gatewayPollAbort.abort()
      outgoingRequest.cancel('gateway request failed')
      throw error
    } finally {
      signal.removeEventListener('abort', forwardAbort)
    }
    if (winner.kind === 'gateway') {
      outgoingRequest.cancel('gateway already resolved')
      return winner.response
    }
    gatewayPollAbort.abort()
    if (winner.response.error !== undefined) {
      const status = await activeClient.respondElicitation(activeSession.token, request.id, { action: 'cancel' }, signal)
      if (status.request !== undefined) return status.request
      return waitGatewayElicitation(activeClient, activeSession.token, request.id, signal)
    }
    const mapped = mapClientElicitationAction(winner.response.result, request.kind, false)
    let status = await activeClient.respondElicitation(
      activeSession.token,
      request.id,
      { action: mapped.action, ...(mapped.content === undefined ? {} : { content: mapped.content }) },
      signal,
    )
    while (status.status === 'pending') {
      await sleep(ELICITATION_POLL_MS, signal)
      status = await activeClient.getElicitation(activeSession.token, request.id, signal)
    }
    if (status.request !== undefined) return status.request
    const errorCode = status.errorCode ?? 'GATEWAY_ELICITATION_FAILED'
    const errorMessage = status.errorMessage ?? '原位交互未返回结果。'
    return {
      ok: false,
      requestId: '',
      dispatchState: 'not_dispatched',
      content: [{ type: 'text', text: errorMessage }],
      error: { code: errorCode, message: errorMessage, dispatchState: 'not_dispatched' },
    }
  }

  const writeInvokeResult = async (
    id: string | number | null | undefined,
    value: GatewayInvokeResponse | GatewayTaskHandle,
    activeClient: GatewayClient,
    activeSession: ActiveSession,
    signal: AbortSignal,
    callId?: string | number,
  ): Promise<void> => {
    let finalValue = value
    let guard = 0
    while (!isTaskHandle(finalValue) && finalValue.status === 'elicitation_required' && finalValue.elicitation !== undefined && guard < 8) {
      guard += 1
      finalValue = await resolveElicitation(finalValue.elicitation, activeClient, activeSession, signal)
    }
    if (isTaskHandle(finalValue)) {
      const entry: TaskEntry = { handle: finalValue, ...(callId === undefined ? {} : { callId }), polling: false }
      tasks.set(finalValue.taskId, entry)
      startTaskWatcher(activeClient, activeSession, finalValue.taskId)
      if (callId !== undefined) {
        const pendingCall = pending.get(callId)
        if (pendingCall !== undefined) pendingCall.taskId = finalValue.taskId
      }
      writeFrame({ jsonrpc: '2.0', id, result: taskHandleResult(finalValue) })
      return
    }
    if (finalValue.ok && finalValue.data !== null && typeof finalValue.data === 'object') {
      const sessionId = (finalValue.data as Record<string, unknown>)['session_id']
      if (typeof sessionId === 'string') activeSession.lastTab = sessionId
    }
    const extraNotice = mismatchNoticePending
    mismatchNoticePending = undefined
    const { content, isError } = responseText(finalValue, true, extraNotice)
    writeFrame({ jsonrpc: '2.0', id, result: { content, isError } })
  }

  const handleCall = async (id: string | number | null | undefined, params: Record<string, unknown>): Promise<void> => {
    const name = params['name']
    const rawArgs = normalizeToolCallArguments(params['arguments'])
    if (typeof name !== 'string' || rawArgs === undefined) {
      writeFrame({ jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call 参数无效' } })
      return
    }
    if (!online || client === undefined) await refreshOnline()
    if (!online || client === undefined) {
      writeFrame({ jsonrpc: '2.0', id, result: offlineContent() })
      return
    }
    const active = await ensureSession(client)
    if (active === undefined) {
      writeFrame({ jsonrpc: '2.0', id, result: offlineContent() })
      return
    }
    const controller = new AbortController()
    const callId = id ?? undefined
    if (callId !== undefined) pending.set(callId, { controller })
    try {
      const rawResponse = await client.invoke({
        token: active.token,
        requestId: randomBytes(12).toString('hex'),
        tool: name,
        args: rawArgs,
        screenshotPolicy: 'image',
        asyncMode: negotiatedCapabilities.tasks ? 'auto' : 'sync',
        signal: controller.signal,
      })
      if (isTaskHandle(rawResponse)) {
        const entry: TaskEntry = { handle: rawResponse, ...(callId === undefined ? {} : { callId }), polling: false }
        tasks.set(rawResponse.taskId, entry)
        startTaskWatcher(client, active, rawResponse.taskId)
        if (callId !== undefined) {
          const pendingCall = pending.get(callId)
          if (pendingCall !== undefined) pendingCall.taskId = rawResponse.taskId
        }
        writeFrame({ jsonrpc: '2.0', id, result: taskHandleResult(rawResponse) })
        return
      }
      await writeInvokeResult(id, rawResponse, client, active, controller.signal, callId)
    } catch (error) {
      if (error instanceof GatewayClientError && error.code === 'GATEWAY_ABORTED') {
        writeFrame({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '调用已取消；若操作已派发，结果可能未知，请先查看页面和调用记录。' }] } })
        return
      }
      if (error instanceof GatewayClientError && (error.code === 'GATEWAY_OFFLINE' || error.code === 'GATEWAY_TRANSPORT_ERROR')) {
        online = false
        client = undefined
        clearSession()
        writeFrame({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '网关连接中断：结果未知，禁止自动重放。请先查看网页和「外部调用」记录，恢复后再操作。' }] } })
        return
      }
      writeFrame({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `调用失败：${error instanceof Error ? error.message : String(error)}` }] } })
    } finally {
      if (callId !== undefined) {
        const entry = pending.get(callId)
        if (entry !== undefined && entry.taskId === undefined) pending.delete(callId)
      }
    }
  }

  const resolveTaskId = (params: Record<string, unknown>): string | undefined => {
    const direct = params['taskId']
    if (typeof direct === 'string' && direct.length > 0) return direct
    const task = params['task']
    if (task !== null && typeof task === 'object' && !Array.isArray(task)) {
      const nested = (task as Record<string, unknown>)['taskId']
      if (typeof nested === 'string' && nested.length > 0) return nested
    }
    return undefined
  }

  const handleTaskMethod = async (id: string | number | undefined, method: string, params: Record<string, unknown>): Promise<void> => {
    const taskId = resolveTaskId(params)
    if (taskId === undefined) {
      writeFrame({ jsonrpc: '2.0', id, error: { code: -32602, message: 'taskId 参数无效' } })
      return
    }
    if (!online || client === undefined) await refreshOnline()
    if (!online || client === undefined) {
      writeFrame({ jsonrpc: '2.0', id, error: { code: -32603, message: '网关离线' } })
      return
    }
    const active = await ensureSession(client)
    if (active === undefined) {
      writeFrame({ jsonrpc: '2.0', id, error: { code: -32603, message: '无法建立网关会话' } })
      return
    }
    try {
      if (method === 'tasks/get') {
        const view = await client.getTask(active.token, taskId)
        const entry = tasks.get(taskId)
        if (entry !== undefined) {
          entry.view = view
          if (view.status !== 'working') stopTaskWatcher(entry)
        }
        writeFrame({ jsonrpc: '2.0', id, result: view })
        return
      }
      if (method === 'tasks/cancel') {
        const view = await client.cancelTask(active.token, taskId)
        const entry = tasks.get(taskId)
        if (entry !== undefined) {
          entry.view = view
          stopTaskWatcher(entry)
        }
        if (view.status !== 'working') emitTaskNotification(view)
        writeFrame({ jsonrpc: '2.0', id, result: view })
        return
      }
      // tasks/result
      let view = tasks.get(taskId)?.view
      if (view === undefined || (view.status !== 'working' && view.result === undefined)) {
        view = await client.getTask(active.token, taskId)
        const entry = tasks.get(taskId)
        if (entry !== undefined) {
          entry.view = view
          if (view.status !== 'working') {
            stopTaskWatcher(entry)
            pruneFinishedTasks()
          }
        }
      }
      if (view.status === 'working') {
        writeFrame({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ taskId: view.taskId, status: view.status, error: '任务尚未完成' }) }],
            isError: false,
            taskId: view.taskId,
            status: view.status,
          },
        })
        return
      }
      const result = view.result
      if (result !== undefined && result.ok !== undefined) {
        const { content, isError } = responseText(result, true)
        writeFrame({ jsonrpc: '2.0', id, result: { content, isError, taskId: view.taskId, status: view.status } })
        return
      }
      const message = view.errorMessage ?? view.errorCode ?? (view.status === 'cancelled' ? '任务已取消' : `任务状态：${view.status}`)
      writeFrame({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: message }],
          isError: view.status !== 'completed',
          taskId: view.taskId,
          status: view.status,
        },
      })
    } catch (error) {
      writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  const handleMessage = (line: string): void => {
    if (line.trim() === '') return
    let message: RpcRequest
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object')
      message = parsed as RpcRequest
    } catch {
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    const id = message.id
    const method = message.method
    if (method === undefined) {
      if (id !== undefined && id !== null && outgoing.has(id)) {
        const entry = outgoing.get(id)
        outgoing.delete(id)
        if (entry === undefined) return
        if (message.error !== undefined) entry.reject(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error)))
        else entry.resolve(message.result ?? null)
      }
      return
    }
    if (method === 'notifications/initialized') {
      initialized = true
      void refreshOnline()
      return
    }
    if (method === 'notifications/cancelled') {
      const requestId = message.params?.['requestId']
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        const entry = pending.get(requestId)
        if (entry !== undefined) {
          if (entry.taskId !== undefined && client !== undefined && session !== undefined) {
            void client.cancelTask(session.token, entry.taskId).catch(() => undefined)
          } else {
            entry.controller.abort()
          }
          pending.delete(requestId)
        }
      }
      return
    }
    if (method === 'initialize') {
      const info = message.params?.['clientInfo']
      if (info !== null && typeof info === 'object' && typeof (info as { name?: unknown }).name === 'string') {
        clientName = (info as { name: string }).name.slice(0, 32) || 'MCP'
      }
      const nextCaps = parseClientCapabilities(message.params?.['capabilities'] ?? message.params?.['clientCapabilities'])
      const nextSignature = capabilitySignature(nextCaps)
      if (nextSignature !== negotiatedSignature) {
        const previous = session
        if (previous !== undefined) {
          clearSession()
          if (client !== undefined) void client.releaseSession(previous.token, AbortSignal.timeout(1000)).catch(() => undefined)
        }
      }
      negotiatedCapabilities = nextCaps
      negotiatedSignature = nextSignature
      const requested = message.params?.['protocolVersion']
      const protocolVersion = typeof requested === 'string' ? requested : '2024-11-05'
      const capabilities: Record<string, unknown> = { tools: {} }
      if (nextCaps.tasks) {
        capabilities['tasks'] = { list: {}, cancel: {} }
        capabilities['extensions'] = { 'io.modelcontextprotocol/tasks': {} }
      }
      writeFrame({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities,
          serverInfo: { name: 'webops-mcp', version: LOCAL_PLUGIN_VERSION ?? '0.1.0' },
          instructions: [currentCatalog().untrustedNotice, currentCatalog().guidance].join('\n'),
        },
      })
      void refreshOnline()
      return
    }
    if (method === 'ping') {
      writeFrame({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      if (!online) void refreshOnline()
      const catalog = currentCatalog()
      writeFrame({
        jsonrpc: '2.0',
        id,
        result: {
          tools: catalog.tools.map(tool => ({
            name: tool.name,
            description: toolMcpDescription(tool),
            inputSchema: toolInputSchema(tool),
          })),
        },
      })
      return
    }
    if (method === 'tools/call') {
      const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
      void handleCall(id, params)
      return
    }
    if (method === 'tasks/get' || method === 'tasks/result' || method === 'tasks/cancel') {
      const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
      void handleTaskMethod(typeof id === 'string' || typeof id === 'number' ? id : undefined, method, params)
      return
    }
    if (id !== undefined) {
      writeFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', handleMessage)

  refreshTimer = setInterval(() => { if (!online && !shuttingDown) void refreshOnline() }, RETRY_OFFLINE_MS)
  refreshTimer.unref?.()
  // 启动即尝试发现并建立会话；宿主未起时保持离线静态目录。
  void refreshOnline()

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    stopTimer(refreshTimer)
    stopTimer(heartbeatTimer)
    if (eventReconnectTimer !== undefined) clearTimeout(eventReconnectTimer)
    eventAbort?.abort()
    for (const entry of tasks.values()) stopTaskWatcher(entry)
    for (const [requestId, entry] of outgoing) {
      outgoing.delete(requestId)
      try {
        writeFrame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'server shutting down' } })
      } catch { }
      entry.reject(new Error('server shutting down'))
    }
    for (const entry of pending.values()) entry.controller.abort()
    pending.clear()
    const activeClient = client
    const activeSession = session
    if (activeClient !== undefined && activeSession !== undefined) {
      try {
        await activeClient.releaseSession(activeSession.token, AbortSignal.timeout(RELEASE_TIMEOUT_MS))
      } catch {
      }
    }
    process.exit(0)
  }

  rl.on('close', () => { void shutdown() })
  process.once('SIGINT', () => { void shutdown() })
  process.once('SIGTERM', () => { void shutdown() })
  // 避免未捕获的异步刷新错误污染 stdout。
  process.on('unhandledRejection', () => undefined)
}
