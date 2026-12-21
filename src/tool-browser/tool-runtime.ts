/** 工具调用的统一包装：身份透传、错误呈现、计时与输出 schema 兼容。 */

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

/** 待执行卡片：一条观察/操作。`kind` 沿用 dsh 的 `ToolCallKind` 词表。 */
export function observeCall(title: string, kind: 'read' | 'fetch' | 'edit' | 'execute', rawInput: unknown): GenericCallView {
  return { card: 'generic', title, kind, rawInput }
}

/**
 * 取本次调用的宿主对话身份 —— **唯一**来源是 `exec.agent.id`。
 *
 * 为什么不把它做成工具参数：工具参数整体来自模型 JSON，身份一旦能从参数里给，模型就能
 * 伪造成别的对话去操作别人的标签，整套门禁等于不存在。所以它只能从宿主执行上下文里拿；
 * 拿不到就**保持 `undefined`**，由能力缝隙抛 `BROWSER_CALLER_REQUIRED`——绝不回落成
 * 「没身份就放行」（那正好让最需要门禁的运行环境最不设防）。
 *
 * 形状按结构化取值而不是 import 那个类型：`@deepseek-ai/dsh-agent` 是上游的运行时类型，
 * 本仓只依赖它的字段语义，不该为此多绑一个包。
 */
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

/**
 * 项 7（2026-10-07）：每次工具调用的实测耗时（单调时钟，毫秒）。挂在返回值对象上，
 * 渲染时取回 —— 不进 output schema（schema 预算只算 name+description+parameters），
 * 也不改各工具自己的 render。
 */
/**
 * 项 7 的跨边界键：execute 量出的墙钟时间随 **value 本身** 走（普通可枚举字段）。
 * 不能用 WeakMap<value> —— 打包态 harness 的 createSuccessResult 在 execute 与 render
 * 之间对 value 做 snapshotToolValue（JSON 快照）+ deepFreeze，render 收到的是克隆，
 * WeakMap 键必然丢失（2026-10-07 打包态实测：单测绿但真实回执无 duration_ms）。
 * JSON 快照保留可枚举字段，所以随值走能穿过快照；schema 由 patchOutputSchema 补声明。
 */
const DURATION_KEY = 'durationMs'

/** 给对象型输出 schema 统一补 `durationMs` 声明 —— 多数输出 schema 是
 *  additionalProperties:false，不补声明的话 execute 塞进 value 的时长字段会在
 *  harness 的 schema 校验处把整个工具结果打红。 */
function patchOutputSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object') return schema
  const node = schema as Record<string, unknown>
  if (node['type'] !== 'object') return schema
  const properties = { ...(node['properties'] as Record<string, unknown> | undefined ?? {}), [DURATION_KEY]: { type: 'number' } }
  return { ...node, properties }
}

/**
 * 统一错误呈现（方案「错误回执」§3.2）：所有 webpage 工具的 execute 都经这里注册，
 * BrowserError 在穿出工具边界前把 `[CODE]` 与恢复建议折进 message —— 上游 harness 只把
 * `error.message` 给模型（`Error: ${message}`），结构化的 code 字段到不了模型，
 * 这是 2026-10-07 实测「布局错误没有独立错误码或恢复指引」的根因。
 * 非 BrowserError 原样穿透；同一入口包裹，避免在各工具重复拼码。
 *
 * 同时（项 7）用单调时钟量一次 execute 的真实墙钟时间，渲染时附 `duration_ms=…`，
 * 标明只代表本次工具调用 —— 模型时间、网站回复时间与端到端时间不在此内；缺数据时
 * 宁可不输出，也不让模型拿配置 timeout 或自己估时来顶数。
 */
export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(
  options: DefineToolOptions<S, O>,
  recoveryCache?: SnapshotCache,
  noticeTracker?: NoticeTracker,
): ToolDefinition {
  const definition = defineHarnessTool<S, O>(options)
  const strictParameters = { ...definition.parameters, additionalProperties: false }
  const rawExecute = definition.execute.bind(definition)
  const rawRender = definition.output.render?.bind(definition.output)
  // token 是宿主分配的调用身份；execute 与投影阶段可能使用不同上下文视图。
  const recoveryContent = new Map<symbol, string>()
  return {
    ...definition,
    parameters: strictParameters,
    execute: async (args, exec) => {
      const startedAt = performance.now()
      try {
        // 归一化必须先于校验，而且**用返回值**去执行：入参在打包态是冻结对象，就地改写会抛。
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
      // 取消或管线失败可能跳过 projectContent，收尾仍释放本次暂存。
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
          // 完整口径（单调时钟、不含模型思考、含调用内等待）已上移到系统提示声明一次；
          // 每次回执只留紧凑标记，避免 15 个工具每次调用都重复 160 字括号说明。
          text: `duration_ms=${String(duration)} (this tool call)`,
        }]
      },
    },
  }
}
