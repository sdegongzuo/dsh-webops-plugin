import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '../browser/index.ts'
import { DEFAULT_SNAPSHOT_LIMITS } from '../browser-cdp/snapshot.ts'
import { DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS, DEFAULT_BRIDGE_HANDSHAKE_TIMEOUT_MS } from './bridge.ts'
import { ElectronBrowserProvider } from './provider.ts'
import { ElectronWindowTransport } from './transport.ts'
import { noteLoaded } from '../debug.ts'
import { BROWSER_WINDOW_CHANNEL, DIAGNOSE_BROWSER, PICK_ELEMENT, PULL_ANNOTATIONS, RELEASE_ANNOTATIONS, RECOVER_BROWSER, SHOW_BROWSER_WINDOW } from '../window-rpc.ts'
import { dispatchGatewayAnnotationBatch, dispatchGatewayElicitationAction, dispatchGatewayToggle, setGatewayWindowChannel } from './gateway-channel.ts'
import { formatAnnotationBatch, sanitizeAnnotationBatchDetailed } from '../browser/annotations.ts'
import { AnnotationQueue, buildQueuedAnnotationEvidence, isExternalMcpOwner } from './annotation-queue.ts'

export { ELECTRON_PROVIDER_ID, ElectronBrowserProvider } from './provider.ts'
export { APP_HOST_ENV, BridgeError, ElectronWindowBridge } from './bridge.ts'
export type { BridgeControl, BridgeDevTools, BridgeOptions, BridgeTab, BridgeTabBar, ControlHolder, ControlListener, TabHostChannel, TakeoverListener } from './bridge.ts'
export { ELECTRON_TAB_SCHEME, ElectronWindowTransport, tabHandle, tabIdFromHandle } from './transport.ts'
export { WindowCdpSocket } from './socket.ts'

export const name = 'browser-electron'

export const inject = ['browser']

export const PROVIDER_ENV = 'DSH_BROWSER_PROVIDER'

export const ELECTRON_PATH_ENV = 'DSH_BROWSER_ELECTRON_PATH'

export const APP_EXECUTABLE_ENV = 'DSH_APP_EXECUTABLE'

export const APP_MODE_ENV = 'DSH_BROWSER_ELECTRON_APP_MODE'

export const PROVIDER_ID = 'electron'

export const DEFAULT_WINDOW_SIZE = { width: 1100, height: 820 } as const

export interface Config {
  enabled?: boolean
  electronPath?: string
  appMode?: boolean
  windowSize?: { width?: number; height?: number }
  commandTimeoutMs?: number
  handshakeTimeoutMs?: number
}

export const Config: z<Config> = z.object({
  enabled: z.boolean(),
  electronPath: z.string(),
  appMode: z.boolean(),
  windowSize: z.object({
    width: z.number().default(DEFAULT_WINDOW_SIZE.width),
    height: z.number().default(DEFAULT_WINDOW_SIZE.height),
  }),
  commandTimeoutMs: z.number().default(DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS),
  handshakeTimeoutMs: z.number().default(DEFAULT_BRIDGE_HANDSHAKE_TIMEOUT_MS),
})

export function apply(ctx: Context, config: Config = {}): void {
  const settings = resolveConfig(config)
  const transport = new ElectronWindowTransport({
    electronPath: settings.electronPath ?? '',
    hostScript: resolveHostScript(),
    appMode: settings.appMode,
    windowSize: settings.windowSize,
    ...settings.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: settings.commandTimeoutMs },
    ...settings.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: settings.handshakeTimeoutMs },
  })
  const annotationQueue = new AnnotationQueue()
  if (settings.enabled) {
    setGatewayWindowChannel({
      pushState: state => transport.pushGatewayState(state),
      pushHeartbeat: () => transport.pushGatewayHeartbeat(),
      showElicitation: prompt => transport.showElicitation({
        id: prompt.id,
        ...(prompt.tabId === undefined ? {} : { tabId: prompt.tabId }),
        kind: prompt.kind,
        message: prompt.message,
        ...(prompt.label === undefined ? {} : { label: prompt.label }),
      }),
      clearElicitation: id => transport.clearElicitation(id),
      setChallengeState: state => transport.setChallengeState(state),
    })
    void transport.onElicitationAction(action => dispatchGatewayElicitationAction(action))
    void transport.onGatewayToggle(enabled => dispatchGatewayToggle(enabled))
    void transport.onAnnotationBatch((raw) => {
      const rawId = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Record<string, unknown>)['id'] === 'string'
        ? String((raw as Record<string, unknown>)['id'])
        : ''
      const sanitized = sanitizeAnnotationBatchDetailed(raw)
      if (!sanitized.ok) {
        if (rawId !== '') transport.ackAnnotationBatch(rawId, false, sanitized.reason)
        return
      }
      const batch = sanitized.batch
      const ownership = ctx.browser.ownershipSnapshot().find(item => item.providerId === PROVIDER_ID && item.targetId === batch.tabId)
      const ownerId = ownership?.ownerId
      const text = formatAnnotationBatch(batch)
      if (text === '') {
        transport.ackAnnotationBatch(batch.id, false, 'empty')
        return
      }
      // 外部 MCP 标签严格经网关事件投递给对应 ext:* 会话，绝不向任意 DSH 内部会话草稿投递。
      if (isExternalMcpOwner(ownerId)) {
        const delivered = dispatchGatewayAnnotationBatch({ ownerId: ownerId!, batch, text })
        transport.ackAnnotationBatch(batch.id, delivered, delivered ? 'gateway-event' : 'external-owner')
        return
      }
      const evidence = buildQueuedAnnotationEvidence(batch.items)
      const result = annotationQueue.tryEnqueue(ownerId, {
        id: batch.id,
        tabId: batch.tabId,
        text,
        count: batch.items.length,
        url: batch.url,
        createdAt: batch.createdAt,
        ...(evidence === undefined ? {} : { evidence }),
      })
      if (result === 'ok') transport.ackAnnotationBatch(batch.id, true)
      else transport.ackAnnotationBatch(batch.id, false, result)
    })
  }
  const provider = new ElectronBrowserProvider(
    {
      ...settings.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: settings.commandTimeoutMs },
      snapshotLimits: DEFAULT_SNAPSHOT_LIMITS,
    },
    transport,
    settings.enabled,
  )
  ctx.browser.registerProvider(provider)
  if (settings.enabled) {
    ctx.inject(['connection', 'webServer'], (scope) => {
      scope.connection.rpc.handle(BROWSER_WINDOW_CHANNEL, async (method, payload, signal, peer) => {
        if (method === PULL_ANNOTATIONS) {
          if (peer.principal.kind !== 'owner') {
            return { ok: false, error: { code: 'webops/invalid-window-request', message: '无权执行或请求无效', details: {} } }
          }
          const rec = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
            ? payload as Record<string, unknown>
            : undefined
          const rawSessionId = typeof rec?.['sessionId'] === 'string' ? rec['sessionId'].trim() : ''
          const sessionId = rawSessionId !== '' ? rawSessionId : undefined
          const includeUnowned = typeof rec?.['includeUnowned'] === 'boolean' ? rec['includeUnowned'] : undefined
          const consumerId = typeof rec?.['consumerId'] === 'string' ? rec['consumerId'] : undefined
          const value = await annotationQueue.pull(sessionId, includeUnowned, { signal, consumerId })
          return {
            ok: true,
            value,
          }
        }
        if (method === RELEASE_ANNOTATIONS) {
          if (peer.principal.kind !== 'owner') {
            return { ok: false, error: { code: 'webops/invalid-window-request', message: '无权执行或请求无效', details: {} } }
          }
          const rec = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
            ? payload as Record<string, unknown>
            : undefined
          const rawSessionId = typeof rec?.['sessionId'] === 'string' ? rec['sessionId'].trim() : ''
          const sessionId = rawSessionId !== '' ? rawSessionId : undefined
          const includeUnowned = typeof rec?.['includeUnowned'] === 'boolean' ? rec['includeUnowned'] : undefined
          const consumerId = typeof rec?.['consumerId'] === 'string' ? rec['consumerId'] : undefined
          return { ok: true, value: { released: annotationQueue.release(sessionId, includeUnowned, consumerId) } }
        }
        const allowed = method === SHOW_BROWSER_WINDOW || method === DIAGNOSE_BROWSER || method === RECOVER_BROWSER || method === PICK_ELEMENT
        if (peer.principal.kind !== 'owner' || payload !== null || !allowed) {
          return { ok: false, error: { code: 'webops/invalid-window-request', message: '无权执行或请求无效', details: {} } }
        }
        signal.throwIfAborted()
        try {
          if (method === DIAGNOSE_BROWSER) return { ok: true, value: await provider.diagnoseRuntime(signal) }
          if (method === RECOVER_BROWSER) return { ok: true, value: await provider.recoverRuntime() }
          if (method === PICK_ELEMENT) return { ok: true, value: await provider.pickElement() }
          await provider.showWindow()
          return { ok: true, value: null }
        } catch (error) {
          return {
            ok: false,
            error: {
              code: method === DIAGNOSE_BROWSER ? 'webops/runtime-check-failed' : 'webops/window-open-failed',
              message: error instanceof Error ? error.message : String(error),
              details: {},
            },
          }
        }
      })
    })
  }
  ctx.effect(function* () {
    yield () => {
      if (settings.enabled) setGatewayWindowChannel(undefined)
      void provider.dispose().catch(() => undefined)
    }
  }, 'browser-electron.dispose()')
  noteLoaded('browser-electron', `enabled=${String(settings.enabled)} electron=${settings.electronPath ?? '（未指定）'} appMode=${String(settings.appMode)}`)
}

function firstNonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

export function resolveConfig(config: Config = {}): {
  enabled: boolean
  electronPath: string | undefined
  appMode: boolean
  windowSize: { width: number; height: number }
  commandTimeoutMs: number | undefined
  handshakeTimeoutMs: number | undefined
} {
  const enabled = config.enabled ?? process.env[PROVIDER_ENV] === PROVIDER_ID
  const electronPath = config.electronPath
    ?? firstNonEmpty(process.env[ELECTRON_PATH_ENV])
    ?? firstNonEmpty(process.env[APP_EXECUTABLE_ENV])
  const appMode = config.appMode ?? process.env[APP_MODE_ENV] === '1'
  return {
    enabled,
    electronPath,
    appMode,
    windowSize: {
      width: config.windowSize?.width ?? DEFAULT_WINDOW_SIZE.width,
      height: config.windowSize?.height ?? DEFAULT_WINDOW_SIZE.height,
    },
    commandTimeoutMs: config.commandTimeoutMs,
    handshakeTimeoutMs: config.handshakeTimeoutMs,
  }
}

function resolveHostScript(): string {
  return fileURLToPath(new URL('./host.cjs', import.meta.url))
}
