import { type SnapshotLimits, DEFAULT_SNAPSHOT_LIMITS } from './snapshot.ts'
import { validateEndpoint } from './url-policy.ts'

export const CDP_PROVIDER_ID = 'cdp'

export const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222'

export interface CdpProviderConfig {
  readonly endpoint?: string
  readonly commandTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly navigationTimeoutMs?: number
  readonly probeTtlMs?: number
  readonly snapshotLimits?: SnapshotLimits
  readonly waitTimeoutMs?: number
  readonly stableQuietWindowMs?: number
  readonly stableNetworkGraceMs?: number
  readonly inputQueueBudgetMs?: number
  readonly screenshotTimeoutMs?: number
}

export interface ResolvedConfig {
  readonly endpoint: string
  readonly commandTimeoutMs: number
  readonly requestTimeoutMs: number
  readonly navigationTimeoutMs: number
  readonly probeTtlMs: number
  readonly snapshotLimits: SnapshotLimits
  readonly waitTimeoutMs: number
  readonly stableQuietWindowMs: number
  readonly stableNetworkGraceMs: number
  readonly inputQueueBudgetMs: number
  readonly screenshotTimeoutMs: number
}

export const SCREENSHOT_TIMEOUT_MS = 10_000

export const DEFAULT_CONFIG: ResolvedConfig = {
  endpoint: DEFAULT_CDP_ENDPOINT,
  commandTimeoutMs: 30_000,
  requestTimeoutMs: 5_000,
  navigationTimeoutMs: 15_000,
  probeTtlMs: 1_000,
  snapshotLimits: DEFAULT_SNAPSHOT_LIMITS,
  waitTimeoutMs: 10_000,
  stableQuietWindowMs: 500,
  stableNetworkGraceMs: 3_000,
  inputQueueBudgetMs: 15_000,
  screenshotTimeoutMs: SCREENSHOT_TIMEOUT_MS,
}

export const MAX_WAIT_TIME_MS = 30_000

export const STABLE_QUIET_WINDOWS = 2

export const MUTATION_NAVIGATION_POLL_MS = 800

export const TAB_OPEN_WATCH_MS = 250

export const TAB_OPEN_WATCH_POLL_MS = 25

export const MUTATION_NAVIGATION_SETTLE_MS = 5_000

export const WAIT_POLL_INTERVAL_MS = 100

export const WHEEL_ACK_TIMEOUT_MS = 2_000

export const DEFAULT_P2_LIMIT = 50

export const MAX_P2_LIMIT = 150

export const EXECUTE_MAX_RESULT_CHARS = 20_000

export const NAVIGATION_COMMANDS: ReadonlySet<string> = new Set(['Page.navigate', 'Page.reload'])

export function validateProviderConfig(config: CdpProviderConfig = {}): void {
  validateEndpoint(config.endpoint ?? DEFAULT_CONFIG.endpoint)
  for (const [name, value] of Object.entries({
    commandTimeoutMs: config.commandTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    navigationTimeoutMs: config.navigationTimeoutMs,
    probeTtlMs: config.probeTtlMs,
    waitTimeoutMs: config.waitTimeoutMs,
    inputQueueBudgetMs: config.inputQueueBudgetMs,
    screenshotTimeoutMs: config.screenshotTimeoutMs,
  })) {
    if (value === undefined) continue
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`browser-cdp: ${name} must be a positive finite number`)
    }
  }
}
