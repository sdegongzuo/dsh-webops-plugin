import type {
  GatewayClientCapabilities,
  GatewayElicitationAction,
  GatewayElicitationKind,
  GatewayTaskHandle,
} from './types.ts'

export interface NormalizedClientCapabilities extends GatewayClientCapabilities {
  readonly tasks: boolean
  readonly elicitation: boolean
  readonly elicitationModes: { readonly url: boolean; readonly form: boolean }
  readonly events: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 仅解析显式声明的能力字段，供网关合并会话级与单次调用级能力时避免默认值覆盖会话声明。 */
export function parsePartialClientCapabilities(raw: unknown): GatewayClientCapabilities {
  const record = asRecord(raw)
  if (record === undefined) return {}
  const extensions = asRecord(record['extensions'])
  const experimental = asRecord(record['experimental'])
  const hasExt = (names: readonly string[]): boolean =>
    names.some(name => extensions?.[name] !== undefined || experimental?.[name] !== undefined)
  const tasks = typeof record['tasks'] === 'boolean'
    ? record['tasks']
    : record['tasks'] !== undefined || hasExt(['io.modelcontextprotocol/tasks'])
  const events = typeof record['events'] === 'boolean'
    ? record['events']
    : record['events'] !== undefined || hasExt(['io.modelcontextprotocol/events', 'io.modelcontextprotocol/edge'])
  let elicitation = false
  let modes: { url?: boolean; form?: boolean } | undefined
  const rawElicitation = record['elicitation']
  if (typeof rawElicitation === 'boolean') {
    elicitation = rawElicitation
  } else if (rawElicitation !== undefined && rawElicitation !== null) {
    elicitation = true
    const elicitationRecord = asRecord(rawElicitation)
    if (elicitationRecord !== undefined) {
      const hasUrl = Object.hasOwn(elicitationRecord, 'url')
      const hasForm = Object.hasOwn(elicitationRecord, 'form')
      modes = { url: hasUrl, form: hasForm || !hasUrl }
    }
  }
  const explicitModes = asRecord(record['elicitationModes'])
  if (explicitModes !== undefined) {
    modes = { url: explicitModes['url'] === true, form: explicitModes['form'] === true }
  }
  return {
    tasks: tasks === true,
    elicitation,
    ...(modes === undefined ? {} : { elicitationModes: modes }),
    events: events === true,
  }
}

/** 网关与 MCP 共用的归一化能力解析，所有字段均给出显式布尔值。 */
export function parseClientCapabilities(raw: unknown): NormalizedClientCapabilities {
  const partial = parsePartialClientCapabilities(raw)
  const elicitation = partial.elicitation === true
  return {
    tasks: partial.tasks === true,
    elicitation,
    elicitationModes: {
      url: partial.elicitationModes?.url === true,
      form: partial.elicitationModes?.form ?? (elicitation || raw === undefined),
    },
    events: partial.events === true,
  }
}

export function mergeClientCapabilities(
  base: GatewayClientCapabilities,
  extra: GatewayClientCapabilities,
): GatewayClientCapabilities {
  const tasks = extra.tasks ?? base.tasks
  const elicitation = extra.elicitation ?? base.elicitation
  const elicitationModes = extra.elicitationModes ?? base.elicitationModes
  const events = extra.events ?? base.events
  return {
    ...(tasks === undefined ? {} : { tasks }),
    ...(elicitation === undefined ? {} : { elicitation }),
    ...(elicitationModes === undefined ? {} : { elicitationModes }),
    ...(events === undefined ? {} : { events }),
  }
}

export function capabilitySignature(caps: NormalizedClientCapabilities): string {
  return JSON.stringify([caps.tasks, caps.elicitation, caps.elicitationModes.url, caps.elicitationModes.form, caps.events])
}

export function isTaskHandle(value: unknown): value is GatewayTaskHandle {
  const record = asRecord(value)
  if (record === undefined) return false
  return record['ok'] === undefined && typeof record['taskId'] === 'string' && record['status'] === 'working'
}

export function normalizeElicitationAction(
  kind: GatewayElicitationKind,
  raw: unknown,
): GatewayElicitationAction | undefined {
  if (typeof raw !== 'string') return undefined
  if (kind === 'tool_approval') {
    if (raw === 'allow_once' || raw === 'allow_session' || raw === 'deny' || raw === 'cancel') return raw
    if (raw === 'accept' || raw === 'allow') return 'allow_once'
    if (raw === 'decline') return 'deny'
    return undefined
  }
  if (raw === 'accept' || raw === 'released' || raw === 'decline' || raw === 'cancel') return raw
  if (raw === 'allow_once' || raw === 'allow_session') return 'accept'
  if (raw === 'deny') return 'decline'
  return undefined
}

export function mapClientElicitationAction(
  result: unknown,
  kind: GatewayElicitationKind,
  isErrorResponse: boolean,
): { action: GatewayElicitationAction; content?: Record<string, unknown> } {
  if (isErrorResponse) return { action: 'cancel' }
  const record = asRecord(result) ?? {}
  const content = asRecord(record['content'])
  const actionRaw = typeof record['action'] === 'string'
    ? record['action']
    : typeof content?.['action'] === 'string' ? content['action'] : undefined
  const decisionRaw = typeof record['decision'] === 'string'
    ? record['decision']
    : typeof content?.['decision'] === 'string' ? content['decision'] : undefined
  const base = { ...(content === undefined ? {} : { content }) }
  if (kind === 'tool_approval') {
    if (decisionRaw === 'allow_once' || decisionRaw === 'allow_session' || decisionRaw === 'deny') {
      return { action: decisionRaw, ...base }
    }
    if (actionRaw === 'decline') return { action: 'decline', ...base }
    return { action: normalizeElicitationAction(kind, actionRaw) ?? 'deny', ...base }
  }
  const normalized = normalizeElicitationAction(kind, actionRaw) ?? normalizeElicitationAction(kind, decisionRaw)
  if (normalized === 'released') return { action: 'accept', ...base }
  return { action: normalized ?? 'decline', ...base }
}
