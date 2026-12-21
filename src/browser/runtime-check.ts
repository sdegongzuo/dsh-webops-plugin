import type { RuntimeCheckReport } from '../window-rpc.ts'

const UNTESTED = '未测'

const BASE_RECOVERY = [
  '本次检查没有切前台、没有领取页面、没有启动浏览器',
  '不自动关闭标签',
  '不重放写操作',
  '需要新标签时由用户明确恢复',
] as const

export interface ProbeRequest {
  readonly instance: string
  readonly target: string
  readonly generation: number
  readonly scope: 'read' | 'write' | 'snapshot'
}

export interface RebindRequest {
  readonly backend: 'electron' | 'chrome'
  readonly remote: boolean
  readonly endpoint: string
  readonly originalEndpoint: string
}

export function presentFacts(known: Record<string, unknown>): RuntimeCheckReport {
  const window = typeof known['window'] === 'string' ? known['window'] : undefined
  const probes = tabProbes(known['tabProbes'])
  const pageOk = probes.filter(probe => probe.page === 'ok').length
  const pageStuck = probes.filter(probe => probe.page === 'failed').length
  const fault = pageOk > 0 ? undefined : classifyFault(typeof known['symptom'] === 'string' ? redact(known['symptom']) : undefined)
    ?? (window === 'destroyed' ? 'host_exit' : undefined)
  const recovery = fault === 'disconnected' || fault === 'renderer_crash' || fault === 'host_exit'
    ? [...BASE_RECOVERY, '重连后作废不可信引用']
    : [...BASE_RECOVERY]
  return {
    kind: 'runtime-check',
    facts: {
      instance: text(known['instance']),
      backend: text(known['backend']),
      ownership: known['ownedTabs'] === undefined ? UNTESTED : `owned=${count(known['ownedTabs'])}`,
      humanHold: known['humanHeld'] === undefined ? UNTESTED : `human=${count(known['humanHeld'])}`,
      visibility: text(known['window']),
      queue: formatQueue(known['queue']),
      bridge: text(known['bridge']),
      cdp: probes.length === 0 ? capability(known, 'cdp') : summarizeProbe(probes, 'cdp'),
      page: probes.length === 0 ? capability(known, 'page') : summarizeProbe(probes, 'page'),
      ax: probes.length === 0 ? capability(known, 'ax') : summarizeProbe(probes, 'ax'),
      screenshot: probes.length === 0 ? capability(known, 'screenshot') : summarizeProbe(probes, 'screenshot'),
      network: probes.length === 0 ? capability(known, 'network') : summarizeProbe(probes, 'network'),
      download: text(known['download']),
      targets: probes.length === 0 ? UNTESTED : `ok=${String(pageOk)} stuck=${String(pageStuck)}${typeof known['tabProbeOmitted'] === 'number' && known['tabProbeOmitted'] > 0 ? ` omitted=${String(known['tabProbeOmitted'])}` : ''}`,
    },
    ...fault === undefined ? {} : { fault },
    recovery,
  }
}

export function classifyFault(symptom: string | undefined): string | undefined {
  if (symptom === undefined || symptom.length === 0) return undefined
  const textValue = symptom.toLowerCase()
  if (textValue.includes('renderer gone') || textValue.includes('crashed')) return 'renderer_crash'
  if (textValue.includes('main thread')) return 'main_thread'
  if (textValue.includes('javascript dialog') || textValue.includes('js dialog')) return 'js_dialog'
  if (textValue.includes('slow load') || textValue.includes('timed out')) return 'slow_load'
  if (textValue.includes('unknown tab') || textValue.includes('target closed') || textValue.includes('target destroyed')) return 'target_destroyed'
  if (textValue.includes('debugger detached') || textValue.includes('disconnected') || textValue.includes('websocket')) return 'disconnected'
  if (textValue.includes('host exit') || textValue.includes('window closed')) return 'host_exit'
  return undefined
}

export function decideRebind(request: RebindRequest): { readonly action: 'refuse'; readonly reason: string } | { readonly action: 'verify-original'; readonly endpoint: string } {
  if (request.backend === 'electron') return { action: 'refuse', reason: 'electron-no-rebind' }
  const original = authorityOf(request.originalEndpoint)
  const next = authorityOf(request.endpoint)
  if (request.remote && next.loopback && !original.loopback) return { action: 'refuse', reason: 'remote-no-local-probe' }
  if (original.port !== next.port || (original.host !== next.host && !(original.loopback && next.loopback))) {
    return { action: 'refuse', reason: 'explicit-endpoint-keeps-original' }
  }
  return { action: 'verify-original', endpoint: request.originalEndpoint }
}

export function createProbeGate(options: { readonly minIntervalMs: number; readonly now?: () => number }) {
  const now = options.now ?? Date.now
  const inflight = new Map<string, Promise<unknown>>()
  const cached = new Map<string, { at: number; value: unknown }>()
  const newest = new Map<string, number>()

  function family(request: ProbeRequest): string {
    return `${request.instance}\n${request.target}\n${request.scope}`
  }

  function exact(request: ProbeRequest): string {
    return `${family(request)}\n${String(request.generation)}`
  }

  async function run<T>(request: ProbeRequest, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const group = family(request)
    const current = newest.get(group) ?? -1
    if (request.generation < current) throw new Error('stale check')
    newest.set(group, request.generation)
    const key = exact(request)
    const hit = cached.get(key)
    if (hit !== undefined && now() - hit.at < options.minIntervalMs) return hit.value as T
    let task = inflight.get(key)
    if (task === undefined) {
      task = work().then(value => {
        if ((newest.get(group) ?? request.generation) <= request.generation) {
          cached.set(key, { at: now(), value })
        }
        return value
      }).finally(() => {
        if (inflight.get(key) === task) inflight.delete(key)
      })
      inflight.set(key, task)
    }
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      }
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      task.then(value => {
        signal?.removeEventListener('abort', onAbort)
        if ((newest.get(group) ?? request.generation) > request.generation) {
          reject(new Error('stale check'))
          return
        }
        resolve(value as T)
      }, error => {
        signal?.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }

  return { run }
}

export function formatRuntimeCheck(report: RuntimeCheckReport): string {
  const lines = ['本次检查', ...Object.entries(report.facts).map(([key, value]) => `${key}=${value}`)]
  if (report.fault !== undefined) lines.push(`fault=${report.fault}`)
  lines.push(...report.recovery)
  return lines.join('\n')
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : UNTESTED
}

function count(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : UNTESTED
}

function formatQueue(value: unknown): string {
  if (value === null || typeof value !== 'object') return UNTESTED
  const record = value as Record<string, unknown>
  if (typeof record['queued'] !== 'number' || typeof record['blocked'] !== 'boolean') return UNTESTED
  return `queued=${String(record['queued'])} blocked=${record['blocked'] ? 'yes' : 'no'} write=${record['activeWrite'] === true ? 'yes' : 'no'}`
}

function tabProbes(value: unknown): Record<string, string>[] {
  if (!Array.isArray(value)) return []
  return value.filter(item => item !== null && typeof item === 'object') as Record<string, string>[]
}

function summarizeProbe(probes: readonly Record<string, string>[], name: string): string {
  const values = probes.map(probe => probe[name]).filter(item => item === 'ok' || item === 'failed')
  if (values.length === 0) return UNTESTED
  const ok = values.filter(item => item === 'ok').length
  const failed = values.length - ok
  if (failed === 0) return 'ok'
  if (ok === 0) return 'failed'
  return `ok=${String(ok)} stuck=${String(failed)}`
}

function authorityOf(endpoint: string): { host: string; port: string; loopback: boolean } {
  try {
    const parsed = new URL(endpoint)
    const host = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
    return { host, port: parsed.port, loopback: host === 'localhost' || host === '127.0.0.1' || host === '::1' }
  } catch {
    return { host: endpoint, port: '', loopback: false }
  }
}

function capability(known: Record<string, unknown>, name: string): string {
  const caps = known['capabilities']
  if (caps === null || typeof caps !== 'object') return UNTESTED
  const value = (caps as Record<string, unknown>)[name]
  return value === 'ok' || value === 'failed' || value === UNTESTED ? value : UNTESTED
}

function redact(value: string): string {
  return value
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '[path]')
    .replace(/\/(?:Users|home)\/[^\s'"]+/g, '[path]')
    .replace(/https?:\/\/\S+/g, '[url]')
}
