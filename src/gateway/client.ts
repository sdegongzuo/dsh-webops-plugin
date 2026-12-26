import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { defaultGatewayDataRoot } from './artifact-store.ts'
import { readDiscoveryFile, isValidTokenFormat } from './discovery.ts'
import {
  GATEWAY_PROTOCOL_VERSION,
  type GatewayCatalogView,
  type GatewayClientCapabilities,
  type GatewayDiscoveryFile,
  type GatewayEdgeEvent,
  type GatewayElicitationAction,
  type GatewayElicitationRequest,
  type GatewayElicitationStatus,
  type GatewayHealth,
  type GatewayInvokeResponse,
  type GatewaySessionInfo,
  type GatewayTabsView,
  type GatewayTaskHandle,
  type GatewayTaskView,
} from './types.ts'

const INSTANCE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024
const CONTROL_TIMEOUT_MS = 5000

export class GatewayClientError extends Error {
  readonly code: string
  readonly status: number | undefined
  readonly recovery: string | undefined

  constructor(message: string, code: string, options?: { status?: number; recovery?: string }) {
    super(message)
    this.name = 'GatewayClientError'
    this.code = code
    this.status = options?.status
    this.recovery = options?.recovery
  }
}

export function clientDiscoveryRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['DSH_WEBOPS_GATEWAY_DIR']?.trim()
  if (override !== undefined && override.length > 0) return override
  return join(defaultGatewayDataRoot(env), 'gateways')
}

export function clientSessionRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['DSH_WEBOPS_SESSION_DIR']?.trim()
  if (override !== undefined && override.length > 0) return override
  return join(defaultGatewayDataRoot(env), 'sessions')
}

export function resolveInstanceId(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const chosen = explicit ?? env['WEBOPS_INSTANCE'] ?? env['WEBOPS_DEFAULT_INSTANCE']
  if (chosen === undefined || chosen.trim() === '') {
    const available = listInstances(env)
    const hint = available.length > 0 ? `可用实例：${available.join('、')}。` : '未发现已发布的实例发现文件。'
    throw new GatewayClientError(
      `必须明确选择目标实例：使用 --instance <id>、WEBOPS_INSTANCE 或显式配置的默认实例；不会自动选择。${hint}`,
      'GATEWAY_INSTANCE_REQUIRED',
    )
  }
  if (!INSTANCE_PATTERN.test(chosen)) {
    throw new GatewayClientError('实例名只允许字母、数字、点、下划线和连字符，不接受路径。', 'GATEWAY_INVALID_INSTANCE')
  }
  return chosen
}

export function listInstances(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = clientDiscoveryRoot(env)
  try {
    return readdirSync(root)
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length))
      .filter(name => INSTANCE_PATTERN.test(name))
      .sort()
  } catch {
    return []
  }
}

export interface DiscoveredGateway {
  readonly instanceId: string
  readonly file: GatewayDiscoveryFile
}

export async function discoverGateway(options: {
  readonly instance?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
} = {}): Promise<DiscoveredGateway> {
  const env = options.env ?? process.env
  const instanceId = resolveInstanceId(options.instance, env)
  const path = join(clientDiscoveryRoot(env), `${instanceId}.json`)
  if (!existsSync(path)) {
    throw new GatewayClientError(`目标实例 ${instanceId} 离线：未找到发现文件，不会回退到其他实例。`, 'GATEWAY_OFFLINE')
  }
  const file = readDiscoveryFile(path)
  if (file === undefined) {
    throw new GatewayClientError(`实例 ${instanceId} 的发现文件损坏或字段不完整。`, 'GATEWAY_DISCOVERY_INVALID')
  }
  if (file.instanceId !== instanceId) {
    throw new GatewayClientError(`发现文件实例标识不匹配：期望 ${instanceId}，实际 ${file.instanceId}。`, 'GATEWAY_DISCOVERY_MISMATCH')
  }
  if (file.protocolVersion !== GATEWAY_PROTOCOL_VERSION) {
    throw new GatewayClientError(
      `网关协议版本不兼容：客户端 ${String(GATEWAY_PROTOCOL_VERSION)}，网关 ${String(file.protocolVersion)}。`,
      'GATEWAY_PROTOCOL_INCOMPATIBLE',
    )
  }
  if (file.provider !== 'electron') {
    throw new GatewayClientError(`实例 ${instanceId} 的提供方是 ${file.provider}，不是 Electron 网页窗口。`, 'GATEWAY_PROVIDER_UNSUPPORTED')
  }
  return { instanceId, file }
}

interface HttpOptions {
  readonly file: GatewayDiscoveryFile
  readonly method: string
  readonly path: string
  readonly token: string
  readonly body?: unknown
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly onStatus?: (status: number) => void
}

function httpJson<T>(options: HttpOptions): Promise<T> {
  const { file, method, path, token, body, signal, timeoutMs } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new GatewayClientError('请求已取消', 'GATEWAY_ABORTED'))
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
    const req = request({
      host: '127.0.0.1',
      port: file.port,
      path,
      method,
      agent: false,
      headers: {
        Host: `127.0.0.1:${String(file.port)}`,
        Authorization: `Bearer ${token}`,
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) }),
      },
    }, response => {
      const status = response.statusCode ?? 0
      options.onStatus?.(status)
      if (status >= 300 && status < 400) {
        response.resume()
        finish(() => reject(new GatewayClientError(`网关返回重定向（${String(status)}），客户端禁止跟随。`, 'GATEWAY_REDIRECT_REJECTED', { status })))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > MAX_RESPONSE_BYTES) {
          response.destroy()
          req.destroy()
          finish(() => reject(new GatewayClientError('网关响应超过客户端上限。', 'GATEWAY_RESPONSE_TOO_LARGE', { status })))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown
        try {
          parsed = text.length === 0 ? {} : JSON.parse(text)
        } catch {
          finish(() => reject(new GatewayClientError(`网关返回了非 JSON 响应（HTTP ${String(status)}）。`, 'GATEWAY_PROTOCOL_ERROR', { status })))
          return
        }
        if (status >= 400) {
          const error = parsed !== null && typeof parsed === 'object' ? (parsed as { error?: unknown }).error : undefined
          const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {}
          const code = typeof record['code'] === 'string' ? record['code'] : `GATEWAY_HTTP_${String(status)}`
          const message = typeof record['message'] === 'string' ? record['message'] : `网关请求失败（HTTP ${String(status)}）`
          const recovery = typeof record['recovery'] === 'string' ? record['recovery'] : undefined
          finish(() => reject(new GatewayClientError(message, code, {
            status,
            ...(recovery === undefined ? {} : { recovery }),
          })))
          return
        }
        finish(() => resolve(parsed as T))
      })
      response.on('error', () => {
        finish(() => reject(new GatewayClientError('读取网关响应失败。', 'GATEWAY_OFFLINE')))
      })
    })
    const onAbort = (): void => {
      req.destroy()
      finish(() => reject(new GatewayClientError('请求已取消', 'GATEWAY_ABORTED')))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        req.destroy()
        finish(() => reject(new GatewayClientError('网关请求超时。', 'GATEWAY_TIMEOUT')))
      }, timeoutMs)
      timer.unref?.()
    }
    req.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.code === 'EPIPE'
        ? 'GATEWAY_OFFLINE'
        : 'GATEWAY_TRANSPORT_ERROR'
      finish(() => reject(new GatewayClientError(
        code === 'GATEWAY_OFFLINE' ? '目标实例网关不可达（连接被拒绝或中断），不会回退到其他实例。' : `网关传输失败：${error.message}`,
        code,
      )))
    })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function validateHealth(file: GatewayDiscoveryFile, raw: unknown): GatewayHealth {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayClientError('网关健康响应格式错误。', 'GATEWAY_PROTOCOL_ERROR')
  }
  const health = raw as Record<string, unknown>
  if (typeof health['protocolVersion'] !== 'number' || typeof health['bootId'] !== 'string'
    || typeof health['instanceId'] !== 'string' || typeof health['schemaHash'] !== 'string') {
    throw new GatewayClientError('网关健康响应字段缺失。', 'GATEWAY_PROTOCOL_ERROR')
  }
  if (health['protocolVersion'] !== GATEWAY_PROTOCOL_VERSION) {
    throw new GatewayClientError('网关协议版本不兼容，请升级客户端。', 'GATEWAY_PROTOCOL_INCOMPATIBLE')
  }
  if (health['instanceId'] !== file.instanceId) {
    throw new GatewayClientError('网关实例身份与发现文件不一致，拒绝连接。', 'GATEWAY_DISCOVERY_MISMATCH')
  }
  if (health['bootId'] !== file.bootId) {
    throw new GatewayClientError('网关启动代次与发现文件不一致（发现文件可能已过期）。', 'GATEWAY_DISCOVERY_STALE')
  }
  return health as unknown as GatewayHealth
}

export interface SessionCallResult {
  readonly status: number
  readonly body: unknown
}

export type ElicitationStatusResponse = GatewayElicitationStatus & {
  readonly elicitation?: GatewayElicitationRequest
  readonly createdAt?: number
  readonly expiresAt?: number
}

function validateTaskView(raw: unknown): GatewayTaskView {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayClientError('任务响应格式错误。', 'GATEWAY_PROTOCOL_ERROR')
  }
  const view = raw as Record<string, unknown>
  const status = view['status']
  if (typeof view['taskId'] !== 'string' || typeof view['startedAt'] !== 'number'
    || typeof view['tool'] !== 'string' || typeof view['summary'] !== 'string'
    || (status !== 'working' && status !== 'completed' && status !== 'failed' && status !== 'cancelled')) {
    throw new GatewayClientError('任务响应字段无效。', 'GATEWAY_PROTOCOL_ERROR')
  }
  return view as unknown as GatewayTaskView
}

function validateElicitationStatus(raw: unknown): ElicitationStatusResponse {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayClientError('原位交互响应格式错误。', 'GATEWAY_PROTOCOL_ERROR')
  }
  const view = raw as Record<string, unknown>
  const status = view['status']
  if (typeof view['id'] !== 'string'
    || (status !== 'pending' && status !== 'completed' && status !== 'failed' && status !== 'declined' && status !== 'cancelled' && status !== 'expired')) {
    throw new GatewayClientError('原位交互响应字段无效。', 'GATEWAY_PROTOCOL_ERROR')
  }
  return view as unknown as ElicitationStatusResponse
}

export class GatewayClient {
  readonly discovered: DiscoveredGateway

  constructor(discovered: DiscoveredGateway) {
    this.discovered = discovered
  }

  static async connect(options: { instance?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<GatewayClient> {
    const discovered = await discoverGateway(options)
    const client = new GatewayClient(discovered)
    await client.health(options.signal)
    return client
  }

  get file(): GatewayDiscoveryFile {
    return this.discovered.file
  }

  async health(signal?: AbortSignal): Promise<GatewayHealth> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'GET',
      path: '/health',
      token: this.file.token,
      timeoutMs: CONTROL_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    return validateHealth(this.file, raw)
  }

  async tools(signal?: AbortSignal): Promise<GatewayCatalogView & { protocolVersion: number; bootId: string }> {
    const raw = await httpJson<Record<string, unknown>>({
      file: this.file,
      method: 'GET',
      path: '/tools',
      token: this.file.token,
      timeoutMs: CONTROL_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    if (typeof raw['schemaHash'] !== 'string' || !Array.isArray(raw['tools'])
      || typeof raw['guidance'] !== 'string' || typeof raw['untrustedNotice'] !== 'string') {
      throw new GatewayClientError('工具目录响应格式错误。', 'GATEWAY_PROTOCOL_ERROR')
    }
    if (raw['bootId'] !== this.file.bootId) {
      throw new GatewayClientError('工具目录启动代次不匹配。', 'GATEWAY_DISCOVERY_STALE')
    }
    return raw as unknown as GatewayCatalogView & { protocolVersion: number; bootId: string }
  }

  async createSession(input: {
    clientType: 'mcp' | 'cli'
    displayName: string
    alias?: string
    clientCapabilities?: GatewayClientCapabilities
    signal?: AbortSignal
  }): Promise<GatewaySessionInfo> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'POST',
      path: '/sessions',
      token: this.file.token,
      body: {
        clientType: input.clientType,
        displayName: input.displayName,
        ...(input.alias === undefined ? {} : { alias: input.alias }),
        ...(input.clientCapabilities === undefined ? {} : { clientCapabilities: input.clientCapabilities }),
      },
      timeoutMs: CONTROL_TIMEOUT_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new GatewayClientError('会话创建响应格式错误。', 'GATEWAY_PROTOCOL_ERROR')
    }
    const value = raw as Record<string, unknown>
    if (!isValidTokenFormat(value['token']) || typeof value['sessionId'] !== 'string'
      || value['bootId'] !== this.file.bootId || typeof value['expiresAt'] !== 'number'
      || typeof value['heartbeatIntervalMs'] !== 'number') {
      throw new GatewayClientError('会话创建响应字段无效。', 'GATEWAY_PROTOCOL_ERROR')
    }
    return value as unknown as GatewaySessionInfo
  }

  async heartbeat(token: string, signal?: AbortSignal): Promise<SessionCallResult> {
    let status = 200
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'POST',
      path: '/sessions/current/heartbeat',
      token,
      body: {},
      timeoutMs: CONTROL_TIMEOUT_MS,
      onStatus: value => { status = value },
      ...(signal === undefined ? {} : { signal }),
    })
    return { status, body: raw }
  }

  async invoke(input: {
    token: string
    requestId: string
    tool: string
    args: Record<string, unknown>
    screenshotPolicy?: 'path' | 'image' | 'both'
    asyncMode?: 'auto' | 'sync'
    maxInlineChars?: number
    signal?: AbortSignal
  }): Promise<GatewayInvokeResponse | GatewayTaskHandle> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'POST',
      path: '/v1/invoke',
      token: input.token,
      body: {
        requestId: input.requestId,
        tool: input.tool,
        args: input.args,
        ...(input.screenshotPolicy === undefined ? {} : { screenshotPolicy: input.screenshotPolicy }),
        ...(input.asyncMode === undefined ? {} : { asyncMode: input.asyncMode }),
        ...(input.maxInlineChars === undefined ? {} : { maxInlineChars: input.maxInlineChars }),
      },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new GatewayClientError('调用回执格式错误。', 'GATEWAY_PROTOCOL_ERROR')
    }
    const response = raw as Partial<GatewayInvokeResponse> & Record<string, unknown>
    const rawStatus = (response as Record<string, unknown>)['status']
    if (typeof response['taskId'] === 'string' && response.ok === undefined && rawStatus === 'working') {
      if (typeof response['startedAt'] !== 'number'
        || typeof response['tool'] !== 'string' || typeof response['summary'] !== 'string') {
        throw new GatewayClientError('任务句柄缺少必需字段。', 'GATEWAY_PROTOCOL_ERROR')
      }
      return response as unknown as GatewayTaskHandle
    }
    if (typeof response.ok !== 'boolean' || typeof response.requestId !== 'string'
      || (response.dispatchState !== 'not_dispatched' && response.dispatchState !== 'dispatched' && response.dispatchState !== 'unknown')) {
      throw new GatewayClientError('调用回执缺少必需字段。', 'GATEWAY_PROTOCOL_ERROR')
    }
    if (response.requestId !== input.requestId) {
      throw new GatewayClientError('调用回执请求编号不匹配。', 'GATEWAY_PROTOCOL_ERROR')
    }
    return response as GatewayInvokeResponse
  }

  async getTask(token: string, taskId: string, signal?: AbortSignal): Promise<GatewayTaskView> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'GET',
      path: `/v1/tasks/${encodeURIComponent(taskId)}`,
      token,
      timeoutMs: CONTROL_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    return validateTaskView(raw)
  }

  async listTabs(token: string, signal?: AbortSignal): Promise<GatewayTabsView> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'GET',
      path: '/v1/tabs',
      token,
      timeoutMs: CONTROL_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new GatewayClientError('标签列表响应格式错误。', 'GATEWAY_PROTOCOL_ERROR')
    }
    const view = raw as Record<string, unknown>
    if (typeof view['bootId'] !== 'string' || typeof view['sessionId'] !== 'string'
      || typeof view['updatedAt'] !== 'number' || !Array.isArray(view['tabs'])) {
      throw new GatewayClientError('标签列表响应字段无效。', 'GATEWAY_PROTOCOL_ERROR')
    }
    return view as unknown as GatewayTabsView
  }

  async cancelTask(token: string, taskId: string, signal?: AbortSignal): Promise<GatewayTaskView> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'POST',
      path: `/v1/tasks/${encodeURIComponent(taskId)}/cancel`,
      token,
      body: {},
      timeoutMs: 10_000,
      ...(signal === undefined ? {} : { signal }),
    })
    return validateTaskView(raw)
  }

  async getElicitation(token: string, id: string, signal?: AbortSignal): Promise<ElicitationStatusResponse> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'GET',
      path: `/v1/elicitations/${encodeURIComponent(id)}`,
      token,
      timeoutMs: CONTROL_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    return validateElicitationStatus(raw)
  }

  async respondElicitation(
    token: string,
    id: string,
    body: { action: GatewayElicitationAction; content?: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<ElicitationStatusResponse> {
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'POST',
      path: `/v1/elicitations/${encodeURIComponent(id)}/respond`,
      token,
      body: { action: body.action, ...(body.content === undefined ? {} : { content: body.content }) },
      timeoutMs: 120_000,
      ...(signal === undefined ? {} : { signal }),
    })
    return validateElicitationStatus(raw)
  }

  async streamEvents(options: {
    readonly token: string
    readonly since?: number
    readonly sessionId?: string
    readonly names?: readonly string[]
    readonly lastEventId?: string
    readonly signal?: AbortSignal
    readonly onOpen?: () => void
    readonly onEvent: (event: GatewayEdgeEvent) => void
  }): Promise<void> {
    const params = new URLSearchParams()
    if (options.since !== undefined) params.set('since', String(options.since))
    if (options.sessionId !== undefined) params.set('sessionId', options.sessionId)
    if (options.names !== undefined && options.names.length > 0) params.set('names', options.names.join(','))
    const query = params.toString()
    const path = `/v1/events/stream${query === '' ? '' : `?${query}`}`
    const requestPath = path
    const signal = options.signal
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        resolve()
        return
      }
      let settled = false
      let buffer = ''
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (error?: GatewayClientError): void => {
        if (settled) return
        settled = true
        cleanup()
        if (error === undefined) resolve()
        else reject(error)
      }
      const dispatchFrame = (frame: string): void => {
        const dataLines: string[] = []
        for (const line of frame.split(/\r?\n/u)) {
          if (line.startsWith(':')) continue
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
        if (dataLines.length === 0) return
        let parsed: unknown
        try { parsed = JSON.parse(dataLines.join('\n')) } catch { return }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
        const event = parsed as Partial<GatewayEdgeEvent>
        if (typeof event.eventId !== 'string' || typeof event.cursor !== 'number' || typeof event.name !== 'string') return
        try { options.onEvent(event as GatewayEdgeEvent) } catch { }
      }
      const req = request({
        host: '127.0.0.1',
        port: this.file.port,
        path: requestPath,
        method: 'GET',
        agent: false,
        headers: {
          Host: `127.0.0.1:${String(this.file.port)}`,
          Authorization: `Bearer ${options.token}`,
          Accept: 'text/event-stream',
          ...(options.lastEventId === undefined ? {} : { 'Last-Event-ID': options.lastEventId }),
        },
      }, response => {
        const status = response.statusCode ?? 0
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let code = `GATEWAY_HTTP_${String(status)}`
            let message = `事件流请求失败（HTTP ${String(status)}）`
            try {
              const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }
              if (typeof parsed.error?.code === 'string') code = parsed.error.code
              if (typeof parsed.error?.message === 'string') message = parsed.error.message
            } catch { }
            finish(new GatewayClientError(message, code, { status }))
          })
          response.on('error', () => { finish(new GatewayClientError('读取事件流错误响应失败。', 'GATEWAY_OFFLINE')) })
          return
        }
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (settled) { response.resume(); return }
        try { options.onOpen?.() } catch { }
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          buffer += chunk
          for (;;) {
            const match = /\r?\n\r?\n/u.exec(buffer)
            if (match === null) break
            const frame = buffer.slice(0, match.index)
            buffer = buffer.slice(match.index + match[0].length)
            dispatchFrame(frame)
          }
          if (buffer.length > 2 * 1024 * 1024) buffer = ''
        })
        response.on('end', () => { finish() })
        response.on('error', () => {
          if (signal?.aborted === true) finish()
          else finish(new GatewayClientError('事件流连接中断。', 'GATEWAY_OFFLINE'))
        })
      })
      const onAbort = (): void => {
        req.destroy()
        finish()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        req.destroy()
        finish(new GatewayClientError('连接事件流超时。', 'GATEWAY_TIMEOUT'))
      }, CONTROL_TIMEOUT_MS)
      timer.unref?.()
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (signal?.aborted === true || settled) { finish(); return }
        const code = error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.code === 'EPIPE'
          ? 'GATEWAY_OFFLINE'
          : 'GATEWAY_TRANSPORT_ERROR'
        finish(new GatewayClientError(code === 'GATEWAY_OFFLINE' ? '事件流连接不可达。' : `事件流传输失败：${error.message}`, code))
      })
      req.end()
    })
  }

  async releaseSession(token: string, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
    let status = 200
    const raw = await httpJson<unknown>({
      file: this.file,
      method: 'DELETE',
      path: '/sessions/current',
      token,
      timeoutMs: CONTROL_TIMEOUT_MS,
      onStatus: value => { status = value },
      ...(signal === undefined ? {} : { signal }),
    })
    const body = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    return { status, body }
  }
}
