import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { noteLoaded } from '../debug.ts'
import {
  hasGatewayWindowChannel,
  onGatewayToggle,
  pushGatewayHeartbeat,
  pushGatewayWindowState,
} from '../browser-electron/gateway-channel.ts'
import { resolveInstanceIdentity, type InstanceIdentity } from './discovery.ts'
import type { GatewayResultReader } from './record-store.ts'
import { GatewayServer } from './server.ts'
import type { GatewayEventView } from './types.ts'

export interface GatewayPluginOptions {
  readonly gatewayEnabled?: boolean | undefined
}

export interface GatewayPreferenceResolution {
  readonly enabled: boolean
  readonly lockedByEnv: boolean
  readonly source: 'env' | 'preference' | 'config'
}

export interface GatewayServerLike {
  start(): Promise<void>
  dispose(): Promise<void>
}

export function gatewayPreferencePath(identity: InstanceIdentity): string {
  return join(identity.dataRoot, 'preferences', `${identity.instanceId}.json`)
}

export function readGatewayPreference(identity: InstanceIdentity): boolean | undefined {
  try {
    const parsed = JSON.parse(readFileSync(gatewayPreferencePath(identity), 'utf8')) as { enabled?: unknown }
    return typeof parsed.enabled === 'boolean' ? parsed.enabled : undefined
  } catch {
    return undefined
  }
}

export function writeGatewayPreference(identity: InstanceIdentity, enabled: boolean): void {
  const target = gatewayPreferencePath(identity)
  const dir = join(identity.dataRoot, 'preferences')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`
  writeFileSync(temp, `${JSON.stringify({ enabled, updatedAt: Date.now() })}\n`, { mode: 0o600 })
  renameSync(temp, target)
}

export function resolveInitialGatewayEnabled(
  env: NodeJS.ProcessEnv,
  identity: InstanceIdentity,
  configDefault: boolean | undefined,
): GatewayPreferenceResolution {
  const raw = env['DSH_WEBOPS_GATEWAY']?.trim()
  if (raw === '1') return { enabled: true, lockedByEnv: true, source: 'env' }
  if (raw === '0') return { enabled: false, lockedByEnv: true, source: 'env' }
  const saved = readGatewayPreference(identity)
  if (saved !== undefined) return { enabled: saved, lockedByEnv: false, source: 'preference' }
  return { enabled: configDefault ?? true, lockedByEnv: false, source: 'config' }
}

function isElectronDesktop(env: NodeJS.ProcessEnv): boolean {
  const provider = env['DSH_BROWSER_PROVIDER']?.trim()
  if (provider === 'electron') return true
  if (provider !== undefined && provider.length > 0) return false
  return hasGatewayWindowChannel()
}

function pluginVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function parseIdle(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function baseEmptyView(): GatewayEventView {
  return {
    enabled: false,
    connected: false,
    bootId: '',
    seq: 0,
    running: 0,
    maxHistory: 500,
    truncated: false,
    updatedAt: Date.now(),
    events: [],
    attribution: {},
  }
}

export interface GatewayRuntimeController {
  readonly isEnabled: () => boolean
  readonly ready: () => Promise<void>
  readonly setEnabled: (next: boolean) => Promise<void>
  readonly dispose: () => Promise<void>
}

export function createGatewayRuntimeController(options: {
  readonly identity: InstanceIdentity
  readonly initialEnabled: boolean
  readonly lockedByEnv: boolean
  readonly createServer: (hooks: {
    readonly onState: (view: GatewayEventView) => void
    readonly onHeartbeat: () => boolean
  }) => GatewayServerLike
  readonly pushState: (state: Record<string, unknown>) => void
  readonly pushHeartbeat: () => boolean
  readonly savePreference: (enabled: boolean) => void
  readonly log: (line: string) => void
}): GatewayRuntimeController {
  let server: GatewayServerLike | undefined
  let lastView: GatewayEventView = baseEmptyView()
  let enabled = false
  let busy = false
  let disposed = false
  let errorText: string | undefined
  let transition: Promise<void> = Promise.resolve()

  const emit = (view: GatewayEventView, overrides?: Partial<Record<string, unknown>>): void => {
    lastView = view
    options.pushState({
      ...view,
      available: true,
      enabled,
      lockedByEnv: options.lockedByEnv,
      busy,
      instanceId: options.identity.instanceId,
      ...(errorText === undefined ? {} : { error: errorText }),
      ...overrides,
    })
  }

  const emitIdle = (): void => {
    emit({
      ...lastView,
      enabled: false,
      connected: false,
      running: 0,
      attribution: {},
      updatedAt: Date.now(),
    }, { enabled: false, connected: false, running: 0, attribution: {} })
  }

  const runTransition = async (next: boolean, persist: boolean): Promise<void> => {
    if (disposed) return
    if (next === enabled && ((next && server !== undefined) || (!next && server === undefined))) {
      emitIdleIfPaused()
      return
    }
    busy = true
    errorText = undefined
    if (enabled) emit(lastView, { busy: true })
    else emitIdle()

    if (!next) {
      const current = server
      server = undefined
      enabled = false
      try {
        await current?.dispose()
        if (persist) {
          try { options.savePreference(false) } catch (err) {
            options.log(`保存网关偏好失败：${err instanceof Error ? err.message : String(err)}`)
          }
        }
        options.log(`webops 网关已关闭（实例 ${options.identity.instanceId}）`)
      } catch (err) {
        errorText = err instanceof Error ? err.message : String(err)
        options.log(`关闭失败：${errorText}`)
      } finally {
        busy = false
        emitIdle()
      }
      return
    }

    let candidate: GatewayServerLike | undefined
    try {
      const created = options.createServer({
        onState: (view) => {
          if (disposed || server !== created) return
          emit(view, { enabled: true, connected: view.connected })
        },
        onHeartbeat: () => {
          if (disposed || server !== created || !enabled || busy) return false
          return options.pushHeartbeat()
        },
      })
      candidate = created
      server = created
      enabled = true
      await created.start()
      if (disposed) {
        server = undefined
        enabled = false
        await created.dispose()
        return
      }
      if (persist) {
        try { options.savePreference(true) } catch (err) {
          options.log(`保存网关偏好失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }
      busy = false
      emit(lastView, { enabled: true, connected: true })
    } catch (err) {
      if (server === candidate) server = undefined
      enabled = false
      busy = false
      errorText = err instanceof Error ? err.message : String(err)
      options.log(`启动失败：${errorText}`)
      if (candidate !== undefined) await candidate.dispose().catch(() => undefined)
      emitIdle()
    }
  }

  const emitIdleIfPaused = (): void => {
    if (!enabled) emitIdle()
    else emit(lastView, { enabled: true, connected: lastView.connected })
  }

  const enqueue = (next: boolean, persist: boolean): Promise<void> => {
    transition = transition.then(() => runTransition(next, persist), () => runTransition(next, persist))
    return transition
  }

  if (options.initialEnabled) {
    void enqueue(true, false)
  } else {
    emitIdle()
  }

  return {
    isEnabled: () => enabled,
    ready: () => transition,
    setEnabled: (next: boolean) => {
      if (disposed || options.lockedByEnv) {
        emitIdleIfPaused()
        return Promise.resolve()
      }
      return enqueue(next, true)
    },
    dispose: async () => {
      if (disposed) return
      disposed = true
      const current = server
      server = undefined
      enabled = false
      busy = false
      await current?.dispose().catch(() => undefined)
    },
  }
}

export function startGatewayFromPlugin(
  ctx: Context,
  definitions: ReadonlyMap<string, ToolDefinition>,
  resultReader?: GatewayResultReader,
  pluginOptions: GatewayPluginOptions = {},
): () => void {
  if (!isElectronDesktop(process.env)) {
    if (process.env['DSH_WEBOPS_GATEWAY']?.trim() === '1') {
      noteLoaded('webops-gateway', '已设置 DSH_WEBOPS_GATEWAY=1，但当前不是 Electron 网页提供方，未监听')
    }
    return () => undefined
  }
  let identity: InstanceIdentity
  try {
    identity = resolveInstanceIdentity()
  } catch (error) {
    // 启动失败只给诊断，内部浏览器继续可用。
    noteLoaded('webops-gateway', `启动失败：${error instanceof Error ? error.message : String(error)}`)
    return () => undefined
  }

  const initial = resolveInitialGatewayEnabled(process.env, identity, pluginOptions.gatewayEnabled)
  const mcpIdleMs = parseIdle(process.env['DSH_WEBOPS_MCP_IDLE_MS'])
  const cliIdleMs = parseIdle(process.env['DSH_WEBOPS_CLI_IDLE_MS'])
  const controller = createGatewayRuntimeController({
    identity,
    initialEnabled: initial.enabled,
    lockedByEnv: initial.lockedByEnv,
    createServer: (hooks) => new GatewayServer({
      identity,
      pluginVersion: pluginVersion(),
      provider: 'electron',
      definitions,
      browser: ctx.browser,
      ...(mcpIdleMs === undefined ? {} : { mcpIdleMs }),
      ...(cliIdleMs === undefined ? {} : { cliIdleMs }),
      ...(resultReader === undefined ? {} : { resultReader }),
      onState: hooks.onState,
      onHeartbeat: hooks.onHeartbeat,
      log: line => { noteLoaded('webops-gateway', line) },
    }),
    pushState: state => { pushGatewayWindowState(state) },
    pushHeartbeat: () => pushGatewayHeartbeat(),
    savePreference: enabled => { writeGatewayPreference(identity, enabled) },
    log: line => { noteLoaded('webops-gateway', line) },
  })
  const stopToggle = onGatewayToggle((next) => {
    void controller.setEnabled(next)
  })
  return () => {
    stopToggle()
    void controller.dispose().catch(() => undefined)
  }
}
