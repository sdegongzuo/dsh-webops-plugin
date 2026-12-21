import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserStaleRefReason } from '../browser/types.ts'

export const METRICS_ENV = 'DSH_BROWSER_PLUGIN_METRICS'

interface SessionCounter {
  refCalls: number
  stale: Map<BrowserStaleRefReason, number>
}

export interface StaleRefMetricsRecord {
  readonly at: string
  readonly sessionId: string
  readonly refCalls: number
  readonly stale: Record<string, number>
  readonly staleTotal: number
  readonly epoch?: number
}

export class StaleRefMetrics {
  private readonly directory: string | undefined
  private readonly sessions = new Map<string, SessionCounter>()

  constructor(directory: string | undefined = process.env[METRICS_ENV]) {
    this.directory = directory === undefined || directory === '' ? undefined : directory
  }

  get active(): boolean {
    return this.directory !== undefined
  }

  noteRefCall(sessionId: string): void {
    if (this.directory === undefined) return
    this.counter(sessionId).refCalls += 1
  }

  noteStale(sessionId: string, reason: BrowserStaleRefReason): void {
    if (this.directory === undefined) return
    const counter = this.counter(sessionId)
    counter.stale.set(reason, (counter.stale.get(reason) ?? 0) + 1)
  }

  async flush(sessionId: string, epoch?: number): Promise<StaleRefMetricsRecord | undefined> {
    const directory = this.directory
    if (directory === undefined) return undefined
    const counter = this.sessions.get(sessionId)
    if (counter === undefined) return undefined
    const stale = Object.fromEntries(counter.stale)
    const record: StaleRefMetricsRecord = {
      at: new Date().toISOString(),
      sessionId,
      refCalls: counter.refCalls,
      stale,
      staleTotal: [...counter.stale.values()].reduce((sum, value) => sum + value, 0),
      ...epoch === undefined ? {} : { epoch },
    }
    try {
      await mkdir(directory, { recursive: true })
      await appendFile(join(directory, `${safeFileName(sessionId)}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      return undefined
    }
    return record
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  private counter(sessionId: string): SessionCounter {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const created: SessionCounter = { refCalls: 0, stale: new Map() }
    this.sessions.set(sessionId, created)
    return created
  }
}

function safeFileName(sessionId: string): string {
  return sessionId.replaceAll(/[^A-Za-z0-9._-]/g, '_')
}
