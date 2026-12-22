import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { GatewayClient, GatewayClientError, listInstances } from '../gateway/client.ts'
import { STATIC_CATALOG } from '../gateway/static-catalog.ts'
import {
  GATEWAY_UNTRUSTED_NOTICE,
  type GatewayCatalogView,
  type GatewayInvokeResponse,
} from '../gateway/types.ts'
import { toolInputSchema, toolMcpDescription } from './schema.ts'

const RETRY_OFFLINE_MS = 5000
const HEARTBEAT_MS = 15000
const RELEASE_TIMEOUT_MS = 2500

interface RpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Record<string, unknown>
}

interface ActiveSession {
  readonly token: string
  readonly sessionId: string
  readonly bootId: string
  expiresAt: number
  lastTab?: string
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

function responseText(response: GatewayInvokeResponse, mcp: boolean): { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError: boolean } {
  const content: { type: string; text?: string; data?: string; mimeType?: string }[] = []
  const isError = !response.ok
  if (response.dispatchState === 'unknown') {
    content.push({ type: 'text', text: '派发状态：unknown（结果未知）。请先查看网页窗口的「外部调用」记录或页面，不要让客户端自动重试。' })
  }
  const texts = (response.content ?? []).filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
  if (texts.length > 0) {
    for (const block of texts) content.push({ type: 'text', text: block.text })
  } else if (response.error !== undefined) {
    content.push({ type: 'text', text: `错误 [${response.error.code}]: ${response.error.message}` })
  }
  if (!response.ok && response.error?.recovery !== undefined) {
    content.push({ type: 'text', text: `恢复建议：${response.error.recovery}` })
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
  return { content, isError }
}

export async function runMcp(): Promise<void> {
  const env = process.env
  const targetInstance = env['WEBOPS_INSTANCE'] ?? env['WEBOPS_DEFAULT_INSTANCE']
  let client: GatewayClient | undefined
  let session: ActiveSession | undefined
  let online = false
  let onlineCatalog: (GatewayCatalogView & { protocolVersion: number; bootId: string }) | undefined
  let advertisedHash = ''
  let initialized = false
  let clientName = 'MCP'
  let refreshTimer: ReturnType<typeof setInterval> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let shuttingDown = false
  let ensureSessionInFlight: Promise<ActiveSession | undefined> | undefined
  const pending = new Map<string | number, AbortController>()

  const currentCatalog = (): GatewayCatalogView => onlineCatalog ?? STATIC_CATALOG

  const sendListChanged = (): void => {
    if (!initialized) return
    writeFrame({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  }

  const clearSession = (): void => {
    session = undefined
  }

  const stopTimer = (timer: ReturnType<typeof setInterval> | undefined): void => {
    if (timer !== undefined) clearInterval(timer)
  }

  const refreshOnline = singleFlight(async (): Promise<void> => {
    if (shuttingDown) return
    try {
      const next = await GatewayClient.connect({ ...(targetInstance === undefined ? {} : { instance: targetInstance }), env })
      const catalog = await next.tools()
      client = next
      online = true
      const hash = `${catalog.bootId}:${catalog.schemaHash}`
      if (advertisedHash !== '' && advertisedHash !== hash) sendListChanged()
      advertisedHash = hash
      onlineCatalog = catalog
      // 重启或代次变化后旧会话不能复用。
      if (session !== undefined && session.bootId !== next.file.bootId) clearSession()
      await ensureSession(next)
      if (refreshTimer !== undefined) {
        clearInterval(refreshTimer)
        refreshTimer = setInterval(() => { if (!online) void refreshOnline() }, RETRY_OFFLINE_MS)
        refreshTimer.unref?.()
      }
    } catch {
      if (online) {
        online = false
        client = undefined
      }
      if (session !== undefined && !online) clearSession()
    }
  })

  const ensureSession = async (activeClient: GatewayClient): Promise<ActiveSession | undefined> => {
    if (session !== undefined && session.bootId === activeClient.file.bootId) return session
    if (ensureSessionInFlight !== undefined) {
      await ensureSessionInFlight
      if (session !== undefined && session.bootId === activeClient.file.bootId) return session
      return ensureSession(activeClient)
    }
    const pendingSession = (async (): Promise<ActiveSession | undefined> => {
      try {
        const info = await activeClient.createSession({ clientType: 'mcp', displayName: clientName })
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
        return session
      } catch {
        clearSession()
        return undefined
      } finally {
        ensureSessionInFlight = undefined
      }
    })()
    ensureSessionInFlight = pendingSession
    return pendingSession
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
    const key = id ?? randomBytes(6).toString('hex')
    if (id !== null && id !== undefined) pending.set(id, controller)
    try {
      const response = await client.invoke({
        token: active.token,
        requestId: randomBytes(12).toString('hex'),
        tool: name,
        args: rawArgs,
        screenshotPolicy: 'image',
        signal: controller.signal,
      })
      if (response.ok && response.data !== null && typeof response.data === 'object') {
        const sessionId = (response.data as Record<string, unknown>)['session_id']
        if (typeof sessionId === 'string') active.lastTab = sessionId
      }
      const { content, isError } = responseText(response, true)
      writeFrame({ jsonrpc: '2.0', id, result: { content, isError } })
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
      if (id !== null && id !== undefined) pending.delete(id)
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
    if (method === undefined) return
    if (method === 'notifications/initialized') {
      initialized = true
      void refreshOnline()
      return
    }
    if (method === 'notifications/cancelled') {
      const requestId = message.params?.['requestId']
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        pending.get(requestId)?.abort()
        pending.delete(requestId)
      }
      return
    }
    if (method === 'initialize') {
      const info = message.params?.['clientInfo']
      if (info !== null && typeof info === 'object' && typeof (info as { name?: unknown }).name === 'string') {
        clientName = (info as { name: string }).name.slice(0, 32) || 'MCP'
      }
      const requested = message.params?.['protocolVersion']
      const protocolVersion = typeof requested === 'string' ? requested : '2024-11-05'
      writeFrame({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'webops-mcp', version: '0.1.0' },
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
            description: toolMcpDescription(tool, catalog.untrustedNotice),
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
    if (id !== undefined) {
      writeFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', handleMessage)

  refreshTimer = setInterval(() => { if (!online && !shuttingDown) void refreshOnline() }, RETRY_OFFLINE_MS)
  refreshTimer.unref?.()
  if (initialized) void refreshOnline()
  // 启动即尝试发现并建立会话；宿主未起时保持离线静态目录。
  void refreshOnline()

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    stopTimer(refreshTimer)
    stopTimer(heartbeatTimer)
    for (const controller of pending.values()) controller.abort()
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
  process.on('SIGTERM', () => { void shutdown() })
  // 避免未捕获的异步刷新错误污染 stdout。
  process.on('unhandledRejection', () => undefined)
}
