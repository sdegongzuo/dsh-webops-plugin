import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { GatewayClient, clientSessionRoot } from './client.ts'
import { isProcessAlive, isValidTokenFormat } from './discovery.ts'
import type { GatewaySessionInfo } from './types.ts'

const ALIAS_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u
const LOCK_CREATE_GRACE_MS = 500

export interface StoredCliSession {
  readonly alias: string
  readonly bootId: string
  readonly sessionId: string
  readonly token: string
  readonly expiresAt: number
  readonly source: string
  readonly lastTab?: string
  readonly heartbeatIntervalMs?: number
}

export function validateAlias(alias: string): string {
  if (!ALIAS_PATTERN.test(alias)) {
    throw new Error('会话别名只允许字母、数字、点、下划线和连字符（1-64 字符）')
  }
  return alias
}

function sessionDir(instanceId: string, env: NodeJS.ProcessEnv): string {
  return join(clientSessionRoot(env), instanceId)
}

function sessionPath(instanceId: string, alias: string, env: NodeJS.ProcessEnv): string {
  return join(sessionDir(instanceId, env), `${alias}.json`)
}

export function loadStoredSession(instanceId: string, alias: string, env: NodeJS.ProcessEnv = process.env): StoredCliSession | undefined {
  validateAlias(alias)
  const path = sessionPath(instanceId, alias, env)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (parsed['alias'] !== alias || typeof parsed['bootId'] !== 'string' || typeof parsed['sessionId'] !== 'string'
      || !isValidTokenFormat(parsed['token']) || typeof parsed['expiresAt'] !== 'number'
      || typeof parsed['source'] !== 'string') return undefined
    if (parsed['lastTab'] !== undefined && typeof parsed['lastTab'] !== 'string') return undefined
    if (parsed['heartbeatIntervalMs'] !== undefined && (typeof parsed['heartbeatIntervalMs'] !== 'number' || !Number.isFinite(parsed['heartbeatIntervalMs']))) return undefined
    return parsed as unknown as StoredCliSession
  } catch {
    return undefined
  }
}

export function saveStoredSession(instanceId: string, session: StoredCliSession, env: NodeJS.ProcessEnv = process.env): void {
  validateAlias(session.alias)
  const dir = sessionDir(instanceId, env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = sessionPath(instanceId, session.alias, env)
  const temp = `${path}.${randomBytes(5).toString('hex')}.tmp`
  const record: StoredCliSession = {
    alias: session.alias,
    bootId: session.bootId,
    sessionId: session.sessionId,
    token: session.token,
    expiresAt: session.expiresAt,
    source: session.source,
    ...(session.lastTab === undefined ? {} : { lastTab: session.lastTab }),
    ...(session.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: session.heartbeatIntervalMs }),
  }
  try {
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { }
    throw error
  }
}

export function removeStoredSession(instanceId: string, alias: string, env: NodeJS.ProcessEnv = process.env): void {
  validateAlias(alias)
  const path = sessionPath(instanceId, alias, env)
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {
  }
}

async function withAliasLock<T>(instanceId: string, alias: string, env: NodeJS.ProcessEnv, action: () => Promise<T>): Promise<T> {
  const dir = sessionDir(instanceId, env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lockPath = join(dir, `${alias}.lock`)
  const owner = randomBytes(8).toString('hex')
  const deadline = Date.now() + 4000
  for (;;) {
    try {
      // 单次带内容创建，避免出现“文件已存在但 JSON 尚未写入”的 0 字节窗口。
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, owner }), { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown; owner?: unknown }
        if (typeof lock.pid === 'number' && !isProcessAlive(lock.pid)) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        // 并发进程可能刚创建锁文件尚未落盘；宽限期内只等待，不误判为残留锁抢占。
        let fresh = false
        try { fresh = Date.now() - statSync(lockPath).mtimeMs < LOCK_CREATE_GRACE_MS } catch { }
        if (!fresh) {
          try { unlinkSync(lockPath) } catch { }
          continue
        }
      }
      if (Date.now() >= deadline) throw new Error(`会话别名 ${alias} 正在被另一个进程创建或释放`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  try {
    return await action()
  } finally {
    // 只有锁仍由本进程本次持有时才释放，避免卡顿后误删他进程刚建立的新锁。
    try {
      const current = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown; owner?: unknown }
      if (current.pid === process.pid && current.owner === owner) unlinkSync(lockPath)
    } catch { }
  }
}

async function ensureSessionUnlocked(
  client: GatewayClient,
  alias: string,
  displayName: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<StoredCliSession> {
  const instanceId = client.discovered.instanceId
  const existing = loadStoredSession(instanceId, alias, env)
  if (existing !== undefined && existing.bootId === client.file.bootId) {
    try {
      const result = await client.heartbeat(existing.token, signal)
      const body = result.body as Record<string, unknown>
      if (body['state'] === 'releasing' || body['state'] === 'released') {
        removeStoredSession(instanceId, alias, env)
      } else if (body['state'] === 'active' || body['state'] === undefined) {
        const updated: StoredCliSession = {
          ...existing,
          expiresAt: typeof body['expiresAt'] === 'number' ? body['expiresAt'] : existing.expiresAt,
          ...(typeof body['heartbeatIntervalMs'] === 'number' ? { heartbeatIntervalMs: body['heartbeatIntervalMs'] } : {}),
        }
        saveStoredSession(instanceId, updated, env)
        return updated
      } else {
        removeStoredSession(instanceId, alias, env)
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'GATEWAY_ABORTED') throw error
      removeStoredSession(instanceId, alias, env)
    }
  } else if (existing !== undefined) {
    removeStoredSession(instanceId, alias, env)
  }
  const info: GatewaySessionInfo = await client.createSession({
    clientType: 'cli',
    displayName,
    alias,
    ...(signal === undefined ? {} : { signal }),
  })
  const created: StoredCliSession = {
    alias,
    bootId: info.bootId,
    sessionId: info.sessionId,
    token: info.token,
    expiresAt: info.expiresAt,
    source: info.source,
    heartbeatIntervalMs: info.heartbeatIntervalMs,
  }
  saveStoredSession(instanceId, created, env)
  return created
}

export async function ensureCliSession(
  client: GatewayClient,
  alias: string,
  displayName: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<StoredCliSession> {
  validateAlias(alias)
  return withAliasLock(client.discovered.instanceId, alias, env, () =>
    ensureSessionUnlocked(client, alias, displayName, env, signal))
}

export async function releaseCliSession(
  client: GatewayClient,
  alias: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown>; removed: boolean }> {
  validateAlias(alias)
  const instanceId = client.discovered.instanceId
  return withAliasLock(instanceId, alias, env, async () => {
    const stored = loadStoredSession(instanceId, alias, env)
    if (stored === undefined || stored.bootId !== client.file.bootId) {
      removeStoredSession(instanceId, alias, env)
      return { status: 200, body: { state: 'released', released: [], pending: [], failed: [] }, removed: true }
    }
    try {
      const result = await client.releaseSession(stored.token, signal)
      if (result.body['state'] === 'released') {
        removeStoredSession(instanceId, alias, env)
        return { status: result.status, body: result.body, removed: true }
      }
      return { status: result.status, body: result.body, removed: false }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? (error as { code?: string }).code : undefined
      if (code === 'GATEWAY_SESSION_RELEASED') {
        removeStoredSession(instanceId, alias, env)
        return { status: 200, body: { state: 'released', released: [], pending: [], failed: [] }, removed: true }
      }
      throw error
    }
  })
}

/** @deprecated 并发场景请使用带别名锁的 updateStoredLastTabAsync。 */
export function updateStoredLastTab(
  instanceId: string,
  alias: string,
  lastTab: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (lastTab === undefined) return
  const stored = loadStoredSession(instanceId, alias, env)
  if (stored === undefined || stored.lastTab === lastTab) return
  saveStoredSession(instanceId, { ...stored, lastTab }, env)
}

export async function updateStoredLastTabAsync(
  instanceId: string,
  alias: string,
  lastTab: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (lastTab === undefined) return
  validateAlias(alias)
  await withAliasLock(instanceId, alias, env, async () => {
    const stored = loadStoredSession(instanceId, alias, env)
    if (stored === undefined || stored.lastTab === lastTab) return
    saveStoredSession(instanceId, { ...stored, lastTab }, env)
  })
}
