import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { defaultGatewayDataRoot } from './artifact-store.ts'
import {
  GATEWAY_PROTOCOL_VERSION,
  type GatewayDiscoveryFile,
  type GatewayHealth,
} from './types.ts'

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u
const LOCK_CREATE_GRACE_MS = 500

export interface InstanceIdentity {
  readonly instanceId: string
  readonly dataRoot: string
  readonly discoveryRoot: string
  readonly sessionRoot: string
}

export function resolveInstanceIdentity(env: NodeJS.ProcessEnv = process.env): InstanceIdentity {
  const explicit = env['DSH_WEBOPS_INSTANCE_ID']?.trim()
  let instanceId = explicit
  if (instanceId === undefined || instanceId.length === 0) {
    const portableRoot = env['DSH_PORTABLE_ROOT']?.trim()
    if (portableRoot !== undefined && portableRoot.length > 0) {
      instanceId = portableRoot.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop()
    } else {
      const home = env['DSH_HOME']?.trim()
      if (home !== undefined && home.length > 0) {
        const normalized = home.replace(/[\\/]+$/u, '')
        const base = normalized.split(/[\\/]/u).pop() ?? ''
        instanceId = base.toLowerCase() === 'home'
          ? normalized.split(/[\\/]/u).slice(-2).join('/').split('/')[0]
          : base
      }
    }
  }
  if (instanceId === undefined || !INSTANCE_ID_PATTERN.test(instanceId)) {
    if (instanceId !== undefined && instanceId.length > 0) {
      throw new Error(`实例标识不合法：${instanceId}；只允许字母、数字、点、下划线和连字符`)
    }
    throw new Error('无法确定持久实例标识；请设置 DSH_WEBOPS_INSTANCE_ID')
  }
  const dataRoot = defaultGatewayDataRoot(env)
  const gatewayRoot = env['DSH_WEBOPS_GATEWAY_DIR']?.trim()
  const discoveryRoot = gatewayRoot !== undefined && gatewayRoot.length > 0
    ? gatewayRoot
    : join(dataRoot, 'gateways')
  const sessionRoot = env['DSH_WEBOPS_SESSION_DIR']?.trim() || join(dataRoot, 'sessions')
  return { instanceId, dataRoot, discoveryRoot, sessionRoot }
}

export function discoveryFilePath(identity: InstanceIdentity): string {
  return join(identity.discoveryRoot, `${identity.instanceId}.json`)
}

function lockFilePath(identity: InstanceIdentity): string {
  return join(identity.discoveryRoot, `${identity.instanceId}.lock`)
}

export function isValidTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(token)
}

export function tokensEqual(expected: string, actual: unknown): boolean {
  if (!isValidTokenFormat(expected) || !isValidTokenFormat(actual)) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqualBytes(a, b)
}

function timingSafeEqualBytes(a: Buffer, b: Buffer): boolean {
  // 等长常量时间比较；不引入额外依赖。
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

export function readDiscoveryFile(path: string): GatewayDiscoveryFile | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const value = parsed as Record<string, unknown>
  if (typeof value['protocolVersion'] !== 'number'
    || typeof value['pluginVersion'] !== 'string'
    || typeof value['schemaHash'] !== 'string'
    || typeof value['instanceId'] !== 'string'
    || typeof value['bootId'] !== 'string'
    || typeof value['pid'] !== 'number'
    || typeof value['port'] !== 'number'
    || typeof value['provider'] !== 'string'
    || typeof value['startedAt'] !== 'number'
    || !isValidTokenFormat(value['token'])) return undefined
  if (value['port'] < 1 || value['port'] > 65535 || value['pid'] <= 0) return undefined
  return value as unknown as GatewayDiscoveryFile
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface ProbeResult {
  readonly state: 'alive' | 'dead' | 'stale' | 'uncertain' | 'incompatible'
  readonly health?: GatewayHealth
}

export function probeGateway(file: GatewayDiscoveryFile, timeoutMs = 1500): Promise<ProbeResult> {
  if (file.protocolVersion !== GATEWAY_PROTOCOL_VERSION) return Promise.resolve({ state: 'incompatible' })
  return new Promise(resolve => {
    let settled = false
    const finish = (result: ProbeResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    // 已记录的 PID 死亡时，端口拒绝/超时/被无关服务占用都只能说明旧代残留；不能因探测不到健康响应就永久锁死重启。
    const unreachable = (): ProbeResult => ({ state: isProcessAlive(file.pid) ? 'uncertain' : 'dead' })
    const req = request({
      host: '127.0.0.1',
      port: file.port,
      path: '/health',
      method: 'GET',
      headers: { Host: `127.0.0.1:${String(file.port)}`, Authorization: `Bearer ${file.token}` },
      timeout: timeoutMs,
    }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        if (body.length + chunk.length > 16_384) {
          response.destroy()
          finish(unreachable())
          return
        }
        body += chunk
      })
      response.on('end', () => {
        if (response.statusCode !== 200) {
          finish(unreachable())
          return
        }
        try {
          const health = JSON.parse(body) as GatewayHealth
          if (health.instanceId === file.instanceId && health.bootId === file.bootId
            && health.protocolVersion === GATEWAY_PROTOCOL_VERSION) {
            finish({ state: 'alive', health })
          } else {
            finish(unreachable())
          }
        } catch {
          finish(unreachable())
        }
      })
    })
    req.on('timeout', () => { req.destroy(); finish(unreachable()) })
    req.on('error', () => { finish(unreachable()) })
    req.end()
  })
}

export interface DiscoveryLease {
  readonly file: GatewayDiscoveryFile
  readonly path: string
  readonly lockPath: string
  cleanup(): void
}

export async function publishDiscovery(input: {
  readonly identity: InstanceIdentity
  readonly pluginVersion: string
  readonly schemaHash: string
  readonly bootId: string
  readonly port: number
  readonly provider: string
  readonly token: string
}): Promise<DiscoveryLease> {
  const { identity } = input
  mkdirSync(identity.discoveryRoot, { recursive: true, mode: 0o700 })
  const path = discoveryFilePath(identity)
  const lockPath = lockFilePath(identity)
  const lockPayload = JSON.stringify({ pid: process.pid, bootId: input.bootId })
  try {
    // 单次带内容创建，避免出现“文件已存在但 JSON 尚未写入”的 0 字节窗口。
    writeFileSync(lockPath, lockPayload, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      let stale = false
      try {
        const existing = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown; bootId?: unknown }
        if (typeof existing.pid === 'number' && !isProcessAlive(existing.pid)) stale = true
        else if (typeof existing.pid === 'number') {
          throw new Error(`实例 ${identity.instanceId} 的发现文件锁由存活进程 PID ${String(existing.pid)} 持有，拒绝覆盖`)
        } else stale = true
      } catch (readError) {
        if (readError instanceof Error && readError.message.includes('拒绝覆盖')) throw readError
        let fresh = false
        try { fresh = Date.now() - statSync(lockPath).mtimeMs < LOCK_CREATE_GRACE_MS } catch { }
        if (fresh) throw new Error(`实例 ${identity.instanceId} 的发现文件锁正在创建或状态不明，拒绝覆盖`)
        stale = true
      }
      if (!stale) throw new Error(`实例 ${identity.instanceId} 的发现文件锁状态不明，拒绝覆盖`)
      try { unlinkSync(lockPath) } catch { }
      try {
        writeFileSync(lockPath, lockPayload, { flag: 'wx', mode: 0o600 })
      } catch {
        throw new Error(`实例 ${identity.instanceId} 的发现文件锁竞争失败，拒绝覆盖`)
      }
    } else {
      throw error
    }
  }
  try {
    if (existsSync(path)) {
      const existing = readDiscoveryFile(path)
      if (existing !== undefined) {
        const probe = await probeGateway(existing)
        if (probe.state === 'alive' || probe.state === 'uncertain' || probe.state === 'incompatible') {
          throw new Error(`实例 ${identity.instanceId} 已有存活或身份不确定的网关记录（PID ${String(existing.pid)}），拒绝覆盖`)
        }
      } else {
        // 文件损坏时看其记录的进程；无法判断身份也按不确定处理。
        let rawPid: number | undefined
        try {
          const raw = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }
          if (typeof raw.pid === 'number') rawPid = raw.pid
        } catch {
        }
        if (rawPid !== undefined && isProcessAlive(rawPid)) {
          throw new Error(`实例 ${identity.instanceId} 的旧发现文件损坏且 PID ${String(rawPid)} 仍存活，身份不确定，拒绝覆盖`)
        }
      }
      try { unlinkSync(path) } catch { }
    }
    const file: GatewayDiscoveryFile = {
      protocolVersion: GATEWAY_PROTOCOL_VERSION,
      pluginVersion: input.pluginVersion,
      schemaHash: input.schemaHash,
      instanceId: identity.instanceId,
      bootId: input.bootId,
      pid: process.pid,
      port: input.port,
      provider: input.provider,
      startedAt: Date.now(),
      token: input.token,
    }
    // 临时文件与目标同目录同私有权限，再原子替换；异常时回收残留临时文件。
    const tempPath = `${path}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tempPath, JSON.stringify(file), { mode: 0o600, flag: 'wx' })
      renameSync(tempPath, path)
    } catch (error) {
      try { unlinkSync(tempPath) } catch { }
      throw error
    }
    let cleaned = false
    return {
      file,
      path,
      lockPath,
      cleanup() {
        if (cleaned) return
        cleaned = true
        // 只移除本代记录，旧进程迟到清理不会删掉新记录。
        try {
          const current = readDiscoveryFile(path)
          if (current?.bootId === input.bootId) unlinkSync(path)
        } catch {
        }
        try {
          const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { bootId?: unknown }
          if (lock.bootId === input.bootId) unlinkSync(lockPath)
        } catch {
        }
      },
    }
  } catch (error) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { bootId?: unknown }
      if (lock.bootId === input.bootId) unlinkSync(lockPath)
    } catch { }
    throw error
  }
}

export function gatewayToken(): string {
  return randomBytes(32).toString('base64url')
}

export function bootId(): string {
  return randomBytes(16).toString('hex')
}

export function hashFileContents(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}
