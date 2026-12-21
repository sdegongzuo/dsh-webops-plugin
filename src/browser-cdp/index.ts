import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '../browser/index.ts'
import { CdpBrowserProvider, DEFAULT_CDP_ENDPOINT } from './provider.ts'
import type { CdpProviderConfig } from './provider.ts'
import { DEFAULT_SNAPSHOT_LIMITS } from './snapshot.ts'
import { noteLoaded } from '../debug.ts'

export {
  CdpBrowserProvider,
  CDP_PROVIDER_ID,
  DEFAULT_CDP_ENDPOINT,
  DEFAULT_P2_LIMIT,
  EXECUTE_MAX_RESULT_CHARS,
  validateProviderConfig,
} from './provider.ts'
export type { CdpProviderConfig } from './provider.ts'
export { ConsoleCollector, CONSOLE_RING_CAPACITY, CONSOLE_TEXT_MAX_CHARS, normalizeTimestamp } from './console.ts'
export type { ConsoleEntry, ConsoleReadOptions, ConsoleReadResult } from './console.ts'
export { NetworkCollector, NETWORK_MAX_BODY_CHARS, NETWORK_TABLE_CAPACITY } from './network.ts'
export type { NetworkBodyResult, NetworkEntry, NetworkListResult } from './network.ts'
export {
  assertExecuteAllowed,
  BROWSER_EXECUTE_ALLOWED,
  extractEvaluateException,
  extractEvaluateValue,
  translateEvaluateError,
} from './execute.ts'
export { CdpConnection, HttpCdpTransport } from './protocol.ts'
export type { CdpSocket, CdpSocketFactory, CdpTarget, CdpTransport, CdpVersion } from './protocol.ts'
export { RefRegistry } from './refs.ts'
export type { RefPublication, RefTarget } from './refs.ts'
export { TargetStateRegistry } from './state.ts'
export type { StateClaim, StateClaimOptions, StateOwner, StateRecord } from './state.ts'
export { buildOutline, DEFAULT_FOLD_REPEAT_THRESHOLD, DEFAULT_SNAPSHOT_LIMITS, DEFAULT_TABLE_ROW_FOLD_THRESHOLD, MAX_SNAPSHOT_LINES, renderOutline, resolveSnapshotLimits } from './snapshot.ts'
export type { AxNode, OutlineLine, RenderOutlineOptions, SnapshotLimits, SnapshotOutline } from './snapshot.ts'
export { BROWSER_MAX_URL_LENGTH, validateEndpoint, validateTargetUrl } from './url-policy.ts'

export const name = 'browser-cdp'

export const inject = ['browser']

export interface Config {
  endpoint?: string
  commandTimeoutMs?: number
  requestTimeoutMs?: number
  navigationTimeoutMs?: number
  probeTtlMs?: number
  waitTimeoutMs?: number
  snapshotLimits?: {
    maxLines?: number
    maxDepth?: number
    maxTextLength?: number
    maxOutlineChars?: number
  }
}

export const Config: z<Config> = z.object({
  endpoint: z.string().default(DEFAULT_CDP_ENDPOINT),
  commandTimeoutMs: z.number().default(30_000),
  requestTimeoutMs: z.number().default(5_000),
  navigationTimeoutMs: z.number().default(15_000),
  probeTtlMs: z.number().default(1_000),
  waitTimeoutMs: z.number().default(10_000),
  snapshotLimits: z.object({
    maxLines: z.number().default(DEFAULT_SNAPSHOT_LIMITS.maxLines),
    maxDepth: z.number().default(DEFAULT_SNAPSHOT_LIMITS.maxDepth),
    maxTextLength: z.number().default(DEFAULT_SNAPSHOT_LIMITS.maxTextLength),
    maxOutlineChars: z.number().default(DEFAULT_SNAPSHOT_LIMITS.maxOutlineChars),
  }),
})

export const CDP_ENDPOINT_ENV = 'DSH_BROWSER_CDP_ENDPOINT'

function readEndpointOverride(): string | undefined {
  const value = process.env[CDP_ENDPOINT_ENV]
  return value !== undefined && value.length > 0 ? value : undefined
}

// patch 行可能不带 config，加载器会传入 undefined；所有默认值都在这里用 ?? 兜底。
function toProviderConfig(config: Config): CdpProviderConfig {
  const limits = config.snapshotLimits
  const endpoint = readEndpointOverride() ?? config.endpoint
  return {
    ...endpoint !== undefined ? { endpoint } : {},
    ...config.commandTimeoutMs !== undefined ? { commandTimeoutMs: config.commandTimeoutMs } : {},
    ...config.requestTimeoutMs !== undefined ? { requestTimeoutMs: config.requestTimeoutMs } : {},
    ...config.navigationTimeoutMs !== undefined ? { navigationTimeoutMs: config.navigationTimeoutMs } : {},
    ...config.probeTtlMs !== undefined ? { probeTtlMs: config.probeTtlMs } : {},
    ...config.waitTimeoutMs !== undefined ? { waitTimeoutMs: config.waitTimeoutMs } : {},
    ...limits !== undefined
      ? {
        snapshotLimits: {
          maxLines: limits.maxLines ?? DEFAULT_SNAPSHOT_LIMITS.maxLines,
          maxDepth: limits.maxDepth ?? DEFAULT_SNAPSHOT_LIMITS.maxDepth,
          maxTextLength: limits.maxTextLength ?? DEFAULT_SNAPSHOT_LIMITS.maxTextLength,
          maxOutlineChars: limits.maxOutlineChars ?? DEFAULT_SNAPSHOT_LIMITS.maxOutlineChars,
        },
      }
      : {},
  }
}

// 不要加 export default：加载器按 exports.default ?? exports 取模块，会丢掉 name / inject / Config 三个命名导出。
export function apply(ctx: Context, config: Config = {}): void {
  const settings = toProviderConfig(config)
  const provider = new CdpBrowserProvider(settings)
  ctx.browser.registerProvider(provider)
  ctx.effect(function* () {
    yield () => {
      void provider.dispose().catch(() => undefined)
    }
  }, 'browser-cdp.dispose()')
  noteLoaded('browser-cdp', `endpoint=${settings.endpoint ?? DEFAULT_CDP_ENDPOINT}`)
}
