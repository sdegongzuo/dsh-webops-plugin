import { BrowserError } from '../browser/types.ts'

export type StateOwner = 'agent' | 'human'

export const PAGE_DOCUMENT_STATE_KEY = 'page.document'

export type TakeoverReason = 'devtools' | 'human'

export interface StateRecord {
  readonly owner: StateOwner
  readonly at: number
  readonly applied: unknown
  readonly previous: unknown
}

export interface StateClaimOptions {
  readonly force?: boolean
  readonly previous?: unknown
}

export interface StateClaim {
  readonly key: string
  readonly applied: unknown
  readonly previous: unknown
  readonly previousUnknown: boolean
  readonly overwritten?: StateRecord
  readonly at: number
}

export class TargetStateRegistry {
  private readonly states = new Map<string, Map<string, StateRecord>>()
  private readonly takeovers = new Map<string, Set<TakeoverReason>>()

  isTakeover(sessionId: string): boolean {
    return (this.takeovers.get(sessionId)?.size ?? 0) > 0
  }

  markTakeover(sessionId: string, active: boolean, reason: TakeoverReason = 'devtools'): void {
    const reasons = this.takeovers.get(sessionId) ?? new Set<TakeoverReason>()
    if (active) reasons.add(reason)
    else reasons.delete(reason)
    if (reasons.size === 0) this.takeovers.delete(sessionId)
    else this.takeovers.set(sessionId, reasons)
  }

  get(sessionId: string, key: string): StateRecord | undefined {
    return this.states.get(sessionId)?.get(key)
  }

  claim(sessionId: string, key: string, applied: unknown, options: StateClaimOptions = {}): StateClaim {
    const existing = this.states.get(sessionId)?.get(key)
    const at = Date.now()
    const force = options.force === true

    if (!force) {
      if (this.isTakeover(sessionId)) {
        throw contended(
          sessionId, key, 'human', existing?.at ?? at,
          'this session is inside a human takeover window, so every target-level state counts as human-owned',
        )
      }
      if (existing !== undefined && existing.owner === 'human') {
        throw contended(
          sessionId, key, 'human', existing.at,
          'the value was rewritten outside this agent session (detected by the delayed read-back)',
        )
      }
    }

    const record: StateRecord = { owner: 'agent', at, applied, previous: options.previous }
    const states = this.states.get(sessionId) ?? new Map<string, StateRecord>()
    states.set(key, record)
    this.states.set(sessionId, states)

    return {
      key,
      applied,
      previous: options.previous,
      previousUnknown: existing === undefined,
      ...force && existing !== undefined ? { overwritten: existing } : {},
      at,
    }
  }

  reportExternalRewrite(sessionId: string, key: string, observed: unknown): StateRecord {
    const existing = this.states.get(sessionId)?.get(key)
    const record: StateRecord = {
      owner: 'human',
      at: Date.now(),
      applied: observed,
      previous: existing?.previous,
    }
    const states = this.states.get(sessionId) ?? new Map<string, StateRecord>()
    states.set(key, record)
    this.states.set(sessionId, states)
    return record
  }

  release(sessionId: string, key: string): StateRecord | undefined {
    const states = this.states.get(sessionId)
    if (states === undefined) return undefined
    const existing = states.get(key)
    states.delete(key)
    if (states.size === 0) this.states.delete(sessionId)
    return existing
  }

  forget(sessionId: string): void {
    this.states.delete(sessionId)
    this.takeovers.delete(sessionId)
  }
}

function contended(sessionId: string, key: string, holder: StateOwner, at: number, why: string): BrowserError {
  return new BrowserError(
    `target-level state "${key}" on session "${sessionId}" is contended: currently held by ${holder} `
    + `since ${String(at)} (${new Date(at).toISOString()}); ${why}. `
    + 'This is NOT retryable — resending the same command fails again because the state has not changed. '
    + 'Recover by taking a fresh webpage_snapshot (refs from before a takeover are obsolete), waiting for the '
    + 'takeover to end, or passing force: true to overwrite the current holder explicitly.',
    'BROWSER_STATE_CONTENDED',
  )
}
