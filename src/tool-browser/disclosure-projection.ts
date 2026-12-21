import { WEBPAGE_LOADABLE_TOOLS, WEBPAGE_LOADER_TOOL, webpageToolName } from './disclosure.ts'

export const DISCLOSURE_PROJECTION_KEY = 'webpageToolDisclosure'

export const DISCLOSURE_PROJECTION_STATE_VERSION = 3

interface PendingCall {
  readonly kind: 'open' | 'claim' | 'load'
  readonly tools: readonly string[]
}

export interface DisclosureProjectionState {
  coreOpened: boolean
  loaded: string[]
  pending: Record<string, PendingCall>
}

interface SessionEventLike {
  readonly type: string
  readonly data: unknown
}

export interface ProjectionHandleLike {
  stateOf(session: unknown): unknown
  dispose?(): unknown
}

export type ProjectionRegistration = (() => void | Promise<void>) & {
  then?: (
    onFulfilled: (handle: ProjectionHandleLike) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => unknown
}

export interface SessionProjectionRegistryLike {
  register(definition: {
    key: string
    stateSchema: { parse(value: unknown): unknown }
    init(header: unknown, inheritedEventCount: number): unknown
    apply(state: unknown, event: unknown): unknown
    stateVersion: number
  }): ProjectionRegistration
  stateOf?(session: unknown, key: string): unknown
}

export interface DisclosureProjection {
  dispose(): void
  stateOf(session: unknown): unknown
}

export function initialDisclosureState(): DisclosureProjectionState {
  return { coreOpened: false, loaded: [], pending: {} }
}

function parseArguments(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

const LEGACY_LOADABLE_ALIAS: Readonly<Record<string, string>> = Object.freeze({
  webpage_locate: 'webpage_element',
  webpage_console: 'webpage_debug',
  webpage_network: 'webpage_debug',
})

function pendingCallFor(name: string, rawArguments: unknown): PendingCall | undefined {
  if (name === webpageToolName('navigate') || name === webpageToolName('open')) return { kind: 'open', tools: [] }
  if (name === webpageToolName('tabs')) {
    return parseArguments(rawArguments)?.action === 'claim' ? { kind: 'claim', tools: [] } : undefined
  }
  if (name === WEBPAGE_LOADER_TOOL) {
    const requested = parseArguments(rawArguments)?.tools
    const tools = Array.isArray(requested)
      ? requested
        .filter((entry): entry is string => typeof entry === 'string')
        .map(entry => LEGACY_LOADABLE_ALIAS[entry] ?? entry)
        .filter(entry => WEBPAGE_LOADABLE_TOOLS.includes(entry))
      : []
    return tools.length === 0 ? undefined : { kind: 'load', tools: [...new Set(tools)].sort() }
  }
  return undefined
}

export function advanceDisclosureState(
  state: DisclosureProjectionState,
  event: SessionEventLike,
): DisclosureProjectionState {
  if (event.type === 'tool/call') {
    const data = event.data as { callId?: unknown; name?: unknown; arguments?: unknown } | undefined
    const callId = typeof data?.callId === 'string' ? data.callId : undefined
    const name = typeof data?.name === 'string' ? data.name : undefined
    if (callId === undefined || name === undefined || data === undefined) return state
    const pending = pendingCallFor(name, data.arguments)
    if (pending === undefined) return state
    return { ...state, pending: { ...state.pending, [callId]: pending } }
  }
  if (event.type === 'tool/result') {
    const message = (event.data as { message?: { toolCallId?: unknown; isError?: unknown } } | undefined)?.message
    const callId = typeof message?.toolCallId === 'string' ? message.toolCallId : undefined
    if (callId === undefined) return state
    const entry = state.pending[callId]
    if (entry === undefined) return state
    const pending = { ...state.pending }
    delete pending[callId]
    if (message?.isError === true) return { ...state, pending }
    if (entry.kind === 'load') {
      return {
        coreOpened: state.coreOpened,
        loaded: [...new Set([...state.loaded, ...entry.tools])].sort(),
        pending,
      }
    }
    return { coreOpened: true, loaded: state.loaded, pending }
  }
  return state
}

const STATE_SCHEMA = {
  parse(value: unknown): DisclosureProjectionState {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('webpageToolDisclosure state must be an object')
    }
    const record = value as Record<string, unknown>
    if (typeof record.coreOpened !== 'boolean' || !Array.isArray(record.loaded)) {
      throw new Error('webpageToolDisclosure state has wrong shape')
    }
    if (!record.loaded.every(entry => typeof entry === 'string')) {
      throw new Error('webpageToolDisclosure state has wrong shape')
    }
    const pending: Record<string, PendingCall> = {}
    if (record.pending !== undefined && record.pending !== null) {
      if (typeof record.pending !== 'object' || Array.isArray(record.pending)) {
        throw new Error('webpageToolDisclosure state has wrong shape')
      }
      for (const [callId, entry] of Object.entries(record.pending as Record<string, unknown>)) {
        if (entry === null || typeof entry !== 'object') {
          throw new Error('webpageToolDisclosure state has wrong shape')
        }
        const call = entry as Record<string, unknown>
        if (call.kind !== 'open' && call.kind !== 'claim' && call.kind !== 'load') {
          throw new Error('webpageToolDisclosure state has wrong shape')
        }
        const tools = call.kind === 'load' && Array.isArray(call.tools)
          ? call.tools.filter(entry => typeof entry === 'string')
          : []
        pending[callId] = { kind: call.kind, tools }
      }
    }
    return { coreOpened: record.coreOpened, loaded: [...record.loaded] as string[], pending }
  },
}

export function registerDisclosureProjection(
  registry: SessionProjectionRegistryLike,
  warn?: (message: string) => void,
): DisclosureProjection {
  const registration = registry.register({
    key: DISCLOSURE_PROJECTION_KEY,
    stateSchema: STATE_SCHEMA,
    init: () => initialDisclosureState(),
    apply: (state, event) => advanceDisclosureState(
      state as DisclosureProjectionState,
      event as SessionEventLike,
    ),
    stateVersion: DISCLOSURE_PROJECTION_STATE_VERSION,
  })
  let handle: ProjectionHandleLike | undefined
  const report = (message: string, error: unknown): void => {
    const reason = error instanceof Error ? error.message : String(error)
    warn?.(`${message}: ${reason}`)
  }
  try {
    registration.then?.(
      ready => { handle = ready },
      (error: unknown) => { report('webpage-tools: disclosure projection registration failed', error) },
    )
  } catch (error: unknown) {
    report('webpage-tools: disclosure projection registration failed', error)
  }
  return {
    dispose: () => {
      const release = (): unknown => (typeof registration === 'function'
        ? registration()
        : handle?.dispose?.())
      try {
        void Promise.resolve(release()).catch(
          (error: unknown) => { report('webpage-tools: disclosure projection release failed', error) },
        )
      } catch (error: unknown) {
        report('webpage-tools: disclosure projection release failed', error)
      }
    },
    stateOf: session => (handle !== undefined
      ? handle.stateOf(session)
      : registry.stateOf?.(session, DISCLOSURE_PROJECTION_KEY)),
  }
}

export function restoreDisclosureState(
  projection: DisclosureProjection | undefined,
  session: unknown,
  warn?: (message: string) => void,
): DisclosureProjectionState | undefined {
  if (projection === undefined || session === undefined || session === null) return undefined
  try {
    const state = projection.stateOf(session)
    return state === undefined ? undefined : STATE_SCHEMA.parse(state)
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error)
    warn?.(`webpage-tools: disclosure restore failed for one conversation: ${reason}`)
    return undefined
  }
}
