import {
  type GenericCallView,
  type ParameterSchemaSpec,
  type ValueSchemaSpec,
  type DefineToolOptions,
  type ToolDefinition,
  defineTool as defineHarnessTool,
} from '@deepseek-ai/dsh-tools'
import {
  ACTION_SENT_BLOCK,
  ACTION_UNCERTAIN_BLOCK,
  DISPATCH_NOT_REPLAYED_BLOCK,
  OBSOLETE_EPOCH_HINT,
  PROJECTION_INTERACTION_RULE,
  SNAPSHOT_HEADING,
  projectionHeaderLine,
} from '../browser/error-markers.ts'
import { receiptFor } from '../browser/action-receipt.ts'
import { BrowserError, type BrowserCaller, presentBrowserError } from '../browser/index.ts'
import { type NoticeTracker } from './common-output.ts'
import { normalizeToolArguments, validateToolArguments } from './parameter-validation.ts'
import type { SnapshotCache } from './snapshot-cache.ts'
import { formatSnapshotOutput, rememberBrowserSnapshot } from './snapshot-output.ts'

export function observeCall(title: string, kind: 'read' | 'fetch' | 'edit' | 'execute', rawInput: unknown): GenericCallView {
  return { card: 'generic', title, kind, rawInput }
}

export function callerOf(exec: unknown): BrowserCaller | undefined {
  const agent = (exec as { readonly agent?: unknown } | null | undefined)?.agent
  const id = (agent as { readonly id?: unknown } | null | undefined)?.id
  if (typeof id !== 'string' || id.length === 0) return undefined
  const parent = (exec as { readonly parent?: unknown } | null | undefined)?.parent
  const token = (parent as { readonly token?: unknown } | null | undefined)?.token
  return typeof token === 'symbol'
    ? { ownerId: id, executionBatch: token }
    : { ownerId: id }
}

const DURATION_KEY = 'durationMs'
const SNAPSHOT_LEGACY_PROPERTIES = {
  max_lines: { type: 'integer' },
  region_ref: { type: 'string' },
  region_viewport: { type: 'boolean' },
  region_tail: { type: 'boolean' },
  region_box: {
    type: 'object',
    additionalProperties: false,
    properties: {
      x: { type: 'number', required: true }, y: { type: 'number', required: true },
      width: { type: 'number', required: true }, height: { type: 'number', required: true },
    },
  },
  incremental: { type: 'boolean' },
  full: { type: 'boolean' },
  geometry: { type: 'boolean' },
  regex: { type: 'boolean' },
  limit: { type: 'integer' },
  scope: { type: 'string', enum: ['current', 'full'] },
  full_text: { type: 'boolean' },
  scroll: { type: 'boolean' },
  highlight: { type: 'boolean' },
} as const

function validationSchemaFor(toolName: string, schema: Record<string, unknown>): Record<string, unknown> {
  if (toolName !== 'webpage_snapshot') return schema
  const properties = schema['properties']
  if (properties === null || typeof properties !== 'object') return schema
  return { ...schema, properties: { ...(properties as Record<string, unknown>), ...SNAPSHOT_LEGACY_PROPERTIES } }
}

function patchOutputSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object') return schema
  const node = schema as Record<string, unknown>
  if (node['type'] !== 'object') return schema
  const properties = { ...(node['properties'] as Record<string, unknown> | undefined ?? {}), [DURATION_KEY]: { type: 'number' } }
  return { ...node, properties }
}

export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(
  options: DefineToolOptions<S, O>,
  recoveryCache?: SnapshotCache,
  noticeTracker?: NoticeTracker,
): ToolDefinition {
  const definition = defineHarnessTool<S, O>(options)
  const strictParameters = { ...definition.parameters, additionalProperties: false }
  const rawExecute = definition.execute.bind(definition)
  const rawRender = definition.output.render?.bind(definition.output)
  const recoveryContent = new Map<symbol, string>()
  return {
    ...definition,
    parameters: strictParameters,
    execute: async (args, exec) => {
      const startedAt = performance.now()
      try {
        const validationSchema = validationSchemaFor(options.name, strictParameters)
        const normalized = normalizeToolArguments(validationSchema, args) as typeof args
        validateToolArguments(options.name, validationSchema, normalized)
        const value = await rawExecute(normalized, exec)
        if (value !== null && typeof value === 'object') {
          ;(value as Record<string, unknown>)[DURATION_KEY] = Math.round(performance.now() - startedAt)
        }
        return value
      } catch (error) {
        if (error instanceof BrowserError && error.recoverySnapshot !== undefined && recoveryCache !== undefined) {
          const snapshot = rememberBrowserSnapshot(recoveryCache, error.recoverySnapshot)
          const fact = receiptFor(error.code, { actionSent: error.actionSent, retry: error.retry })
          const actionLine = fact.actionSent === 'false' && error.dispatchState === 'not_dispatched'
            ? DISPATCH_NOT_REPLAYED_BLOCK
            : fact.actionSent === 'true' ? ACTION_SENT_BLOCK : ACTION_UNCERTAIN_BLOCK
          const epochHint = error.code === 'BROWSER_STALE_REF' && error.reason === 'obsolete_epoch'
            ? `\n${OBSOLETE_EPOCH_HINT}`
            : ''
          recoveryContent.set(exec.token, `${projectionHeaderLine(error.code, error.reason, fact)}\n`
            + `${actionLine}\n\n`
            + (options.name === 'webpage_execute' && error.dispatchState === 'not_dispatched' ? 'execute_state=not_started. The function body did not run.\n\n' : '')
            + `${PROJECTION_INTERACTION_RULE}${epochHint}\n\n`
            + `${SNAPSHOT_HEADING}\n${formatSnapshotOutput(snapshot, true)}`)
        }
        throw presentBrowserError(error)
      }
    },
    projectContent: (exec, result) => {
      const text = recoveryContent.get(exec.token)
      recoveryContent.delete(exec.token)
      if (result.isError && !exec.signal.aborted && text !== undefined) return [{ type: 'text', text }]
      if (!result.isError && noticeTracker !== undefined) {
        const shortened = noticeTracker.shortenBlocks(callerOf(exec)?.ownerId, result.content as readonly { type: string; text?: string }[])
        if (shortened !== undefined) return shortened as typeof result.content
      }
      return definition.projectContent?.(exec, result)
    },
    finalizeContent: (exec, result) => {
      recoveryContent.delete(exec.token)
      return definition.finalizeContent?.(exec, result)
    },
    output: {
      ...definition.output,
      schema: patchOutputSchema(definition.output.schema) as typeof definition.output.schema,
      render: (args, value) => {
        const blocks = rawRender === undefined ? [] : rawRender(args, value)
        const duration = value !== null && typeof value === 'object'
          ? (value as Record<string, unknown>)[DURATION_KEY]
          : undefined
        if (typeof duration !== 'number' || duration < 100) return blocks
        return [...blocks, {
          type: 'text',
          text: `duration_ms=${String(duration)} (this tool call)`,
        }]
      },
    },
  }
}
