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
import { collapseSnapshotTailBoilerplate } from './snapshot-output.ts'
import { formatSnapshotOutput, previewSnapshotOutput, rememberBrowserSnapshot } from './snapshot-output.ts'

// 与首屏预览保持同一上限，避免引用恢复回执把超大富文本大纲整篇吐进上下文。
const RECOVERY_PREVIEW_OUTLINE_LINES = 160
const RECOVERY_PREVIEW_OUTLINE_CHARS = 8_000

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
        const normalized = normalizeToolArguments(strictParameters, args) as typeof args
        validateToolArguments(options.name, strictParameters, normalized)
        const value = await rawExecute(normalized, exec)
        if (value !== null && typeof value === 'object') {
          ;(value as Record<string, unknown>)[DURATION_KEY] = Math.round(performance.now() - startedAt)
        }
        return value
      } catch (error) {
        if (error instanceof BrowserError && error.recoverySnapshot !== undefined && recoveryCache !== undefined) {
          const snapshot = rememberBrowserSnapshot(recoveryCache, error.recoverySnapshot)
          const channelRaw = (exec as { maxInlineChars?: unknown }).maxInlineChars
          const channelBudget = typeof channelRaw === 'number' && Number.isFinite(channelRaw) && channelRaw >= 1_000
            ? Math.floor(channelRaw) - 500 : undefined
          const maxChars = channelBudget !== undefined
            ? Math.min(RECOVERY_PREVIEW_OUTLINE_CHARS, Math.max(1_000, channelBudget))
            : RECOVERY_PREVIEW_OUTLINE_CHARS
          const preview = previewSnapshotOutput(snapshot, { maxLines: RECOVERY_PREVIEW_OUTLINE_LINES, maxChars })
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
            + `${SNAPSHOT_HEADING}\n${formatSnapshotOutput(preview, true)}`)
        }
        throw presentBrowserError(error)
      }
    },
    projectContent: (exec, result) => {
      const text = recoveryContent.get(exec.token)
      recoveryContent.delete(exec.token)
      if (result.isError && !exec.signal.aborted && text !== undefined) return [{ type: 'text', text }]
      if (!result.isError && noticeTracker !== undefined) {
        const ownerId = callerOf(exec)?.ownerId
        const shortened = noticeTracker.shortenBlocks(ownerId, result.content as readonly { type: string; text?: string }[])
        let content = (shortened ?? result.content) as readonly { type: string; text?: string }[]
        if (typeof noticeTracker.seenOnce === 'function') {
          let tailChanged = false
          content = content.map((block) => {
            if (block.type !== 'text' || typeof block.text !== 'string') return block
            const text = block.text
            if (!text.includes('ref=eN]') && !text.includes('First-screen preview:')) return block
            const match = /session_id=([^\s,()]+)/u.exec(text)
            if (match === null) return block
            if (!noticeTracker.seenOnce!(ownerId, 'snap-tail:' + match[1]!)) return block
            tailChanged = true
            return { ...block, text: collapseSnapshotTailBoilerplate(text) }
          })
          if (tailChanged) return content as typeof result.content
        }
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
