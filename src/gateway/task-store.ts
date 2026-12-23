import { randomBytes } from 'node:crypto'
import type {
  GatewayInvokeResponse,
  GatewayTaskHandle,
  GatewayTaskStatus,
  GatewayTaskView,
} from './types.ts'

export const GATEWAY_TASK_TTL_MS = 15 * 60 * 1000
export const GATEWAY_TASK_MAX = 200
export const GATEWAY_TASK_FAST_WINDOW_MS = 3000
const PROGRESS_MAX_BYTES = 32_000

export interface TaskTerminalInfo {
  readonly task: GatewayTaskView
  readonly sessionId: string
  readonly requestId: string
}

interface InternalTask {
  readonly taskId: string
  readonly sessionId: string
  readonly requestId: string
  readonly tool: string
  readonly summary: string
  readonly startedAt: number
  readonly controller: AbortController
  readonly settled: Promise<void>
  status: GatewayTaskStatus
  finishedAt?: number
  cancelRequested: boolean
  response?: GatewayInvokeResponse
  progress?: { checkpoint?: unknown; updatedAt: number }
  errorCode?: string
  errorMessage?: string
  lateOutcome?: 'completed' | 'failed'
}

function extractResultId(response: GatewayInvokeResponse): string | undefined {
  const data = response.data
  if (data === null || typeof data !== 'object') return undefined
  const value = (data as Record<string, unknown>)['result_id']
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function extractCheckpoint(response: GatewayInvokeResponse): { checkpoint?: unknown; updatedAt: number } | undefined {
  const data = response.data
  if (data === null || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  if (!Object.hasOwn(record, 'checkpoint')) return undefined
  return { checkpoint: record['checkpoint'], updatedAt: Date.now() }
}

function safeProgress(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const fetch = record['fetch']
  let normalized: unknown = value
  if (fetch !== null && typeof fetch === 'object') {
    const batch = fetch as Record<string, unknown>
    const pages = Array.isArray(batch['pages']) ? batch['pages'].slice(0, 50).map(raw => {
      if (raw === null || typeof raw !== 'object') return null
      const page = raw as Record<string, unknown>
      return {
        ...(typeof page['url'] === 'string' ? { url: page['url'].slice(0, 2048) } : {}),
        ...(typeof page['finalUrl'] === 'string' ? { finalUrl: page['finalUrl'].slice(0, 2048) } : {}),
        ...(typeof page['ok'] === 'boolean' ? { ok: page['ok'] } : {}),
        ...(typeof page['status'] === 'number' ? { status: page['status'] } : {}),
        ...(typeof page['transport_used'] === 'string' ? { transport_used: page['transport_used'] } : {}),
        ...(typeof page['content_len'] === 'number' ? { content_len: page['content_len'] } : {}),
        ...(typeof page['errorCode'] === 'string' ? { errorCode: page['errorCode'].slice(0, 100) } : {}),
        ...(typeof page['error'] === 'string' ? { error: page['error'].slice(0, 300) } : {}),
      }
    }) : []
    normalized = {
      ...(Object.hasOwn(record, 'checkpoint') ? { checkpoint: record['checkpoint'] } : {}),
      fetch: {
        ...(typeof batch['batchId'] === 'string' ? { batchId: batch['batchId'].slice(0, 200) } : {}),
        ...(typeof batch['transport_used'] === 'string' ? { transport_used: batch['transport_used'] } : {}),
        ...(Array.isArray(batch['completed']) ? { completed: batch['completed'].slice(0, 50).filter((url): url is string => typeof url === 'string').map(url => url.slice(0, 2048)) } : {}),
        ...(Array.isArray(batch['remaining']) ? { remaining: batch['remaining'].slice(0, 50).filter((url): url is string => typeof url === 'string').map(url => url.slice(0, 2048)) } : {}),
        pages,
      },
    }
  }
  try {
    const json = JSON.stringify(normalized)
    if (json === undefined || Buffer.byteLength(json) > PROGRESS_MAX_BYTES) return undefined
    return JSON.parse(json) as unknown
  } catch { return undefined }
}

function toView(task: InternalTask): GatewayTaskView {
  const response = task.response
  return {
    taskId: task.taskId,
    status: task.status,
    startedAt: task.startedAt,
    ...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
    tool: task.tool,
    summary: task.summary,
    ...(task.progress === undefined ? {} : { progress: task.progress }),
    ...(response === undefined ? {} : { dispatchState: response.dispatchState }),
    ...(response === undefined ? {} : { result: response }),
    ...(response === undefined ? {} : (() => {
      const resultId = extractResultId(response)
      return resultId === undefined ? {} : { result_id: resultId }
    })()),
    ...(task.errorCode === undefined ? {} : { errorCode: task.errorCode }),
    ...(task.errorMessage === undefined ? {} : { errorMessage: task.errorMessage }),
    ...(task.lateOutcome === undefined ? {} : { lateOutcome: task.lateOutcome }),
  }
}

/** 后台 Task 状态机：快路径由调用方竞速，超时后保留句柄并支持查询、取消、TTL/LRU 回收。 */
export class GatewayTaskStore {
  private readonly tasks = new Map<string, InternalTask>()

  constructor(private readonly options: {
    readonly ttlMs?: number
    readonly maxTasks?: number
    readonly now?: () => number
    readonly onTerminal?: (info: TaskTerminalInfo) => void
  } = {}) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private ttlMs(): number {
    return this.options.ttlMs ?? GATEWAY_TASK_TTL_MS
  }

  private maxTasks(): number {
    return this.options.maxTasks ?? GATEWAY_TASK_MAX
  }

  start(input: {
    readonly sessionId: string
    readonly requestId: string
    readonly tool: string
    readonly summary: string
    readonly controller: AbortController
    readonly run: (signal: AbortSignal) => Promise<GatewayInvokeResponse>
  }): { readonly handle: GatewayTaskHandle; readonly taskId: string; readonly settled: Promise<void> } {
    const controller = input.controller
    const pending = input.run(controller.signal)
    return this.adopt({
      sessionId: input.sessionId,
      requestId: input.requestId,
      tool: input.tool,
      summary: input.summary,
      controller,
      pending,
    })
  }

  adopt(input: {
    readonly sessionId: string
    readonly requestId: string
    readonly tool: string
    readonly summary: string
    readonly controller: AbortController
    readonly pending: Promise<GatewayInvokeResponse>
    readonly startedAt?: number
  }): { readonly handle: GatewayTaskHandle; readonly taskId: string; readonly settled: Promise<void> } {
    this.purge()
    const taskId = `tsk_${randomBytes(9).toString('base64url')}`
    const startedAt = input.startedAt ?? this.now()
    let settle!: () => void
    const settled = new Promise<void>(resolve => { settle = resolve })
    const task: InternalTask = {
      taskId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      tool: input.tool,
      summary: input.summary,
      startedAt,
      controller: input.controller,
      settled,
      status: 'working',
      cancelRequested: false,
    }
    this.tasks.set(taskId, task)
    this.enforceLimit()
    void (async () => {
      try {
        const response = await input.pending
        this.finish(task, response)
      } catch (error) {
        const aborted = input.controller.signal.aborted
        const message = error instanceof Error ? error.message : String(error)
        this.finish(task, {
          ok: false,
          requestId: input.requestId,
          dispatchState: aborted ? 'unknown' : 'dispatched',
          content: [{ type: 'text', text: message }],
          error: {
            code: aborted ? 'GATEWAY_ABORTED' : 'GATEWAY_INTERNAL_ERROR',
            message,
            dispatchState: aborted ? 'unknown' : 'dispatched',
          },
        })
      } finally {
        settle()
      }
    })()
    const handle: GatewayTaskHandle = {
      taskId,
      status: 'working',
      startedAt,
      tool: input.tool,
      summary: input.summary,
    }
    return { handle, taskId, settled }
  }

  updateProgress(taskId: string, update: { readonly checkpoint?: unknown }): void {
    const task = this.tasks.get(taskId)
    if (!task || task.finishedAt !== undefined) return
    const checkpoint = safeProgress(update.checkpoint)
    if (checkpoint === undefined) return
    task.progress = { checkpoint, updatedAt: this.now() }
  }

  private finish(task: InternalTask, response: GatewayInvokeResponse): void {
    if (task.finishedAt !== undefined) {
      // cancel() 超时或淘汰后底层 Promise 仍可能晚到落地；记录真实晚到结果供诊断，但不重复派发终态回调。
      if (task.status === 'cancelled' && task.lateOutcome === undefined) {
        task.lateOutcome = response.ok ? 'completed' : 'failed'
      }
      return
    }
    task.finishedAt = this.now()
    task.response = response
    task.status = task.cancelRequested ? 'cancelled' : response.ok ? 'completed' : 'failed'
    const checkpoint = extractCheckpoint(response)
    if (checkpoint !== undefined) {
      const safe = safeProgress(checkpoint.checkpoint)
      if (safe !== undefined) task.progress = { checkpoint: safe, updatedAt: checkpoint.updatedAt }
    }
    if (task.cancelRequested) {
      task.errorCode = 'GATEWAY_ABORTED'
      task.errorMessage = '任务已取消；若操作已派发，结果未知。'
    } else if (response.error !== undefined) {
      task.errorCode = response.error.code
      task.errorMessage = response.error.message
    }
    const view = toView(task)
    this.enforceLimit()
    try {
      this.options.onTerminal?.({ task: view, sessionId: task.sessionId, requestId: task.requestId })
    } catch { }
  }

  get(taskId: string): GatewayTaskView | undefined {
    this.purge()
    const task = this.tasks.get(taskId)
    return task === undefined ? undefined : toView(task)
  }

  sessionOf(taskId: string): string | undefined {
    return this.tasks.get(taskId)?.sessionId
  }

  async cancel(taskId: string): Promise<GatewayTaskView | undefined> {
    this.purge()
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    if (task.status !== 'working') return toView(task)
    task.cancelRequested = true
    task.controller.abort(new Error('task cancelled'))
    await Promise.race([
      task.settled,
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 400)
        timer.unref?.()
      }),
    ])
    if (task.finishedAt === undefined) {
      task.finishedAt = this.now()
      task.status = 'cancelled'
      task.response = {
        ok: false,
        requestId: task.requestId,
        dispatchState: 'unknown',
        content: [{ type: 'text', text: '任务已取消；若操作已派发，结果未知，请先查看页面与调用记录。' }],
        error: {
          code: 'GATEWAY_ABORTED',
          message: '任务已取消；若操作已派发，结果未知。',
          dispatchState: 'unknown',
        },
      }
      task.errorCode = 'GATEWAY_ABORTED'
      task.errorMessage = '任务已取消；若操作已派发，结果未知。'
      try { this.options.onTerminal?.({ task: toView(task), sessionId: task.sessionId, requestId: task.requestId }) } catch { }
    }
    return toView(task)
  }

  dispose(): void {
    for (const task of this.tasks.values()) {
      if (task.status !== 'working') continue
      task.cancelRequested = true
      task.controller.abort(new Error('gateway shutting down'))
      if (task.finishedAt !== undefined) continue
      task.finishedAt = this.now()
      task.status = 'cancelled'
      task.response = {
        ok: false,
        requestId: task.requestId,
        dispatchState: 'unknown',
        content: [{ type: 'text', text: '网关关闭，任务已取消；若操作已派发，结果未知。' }],
        error: { code: 'GATEWAY_ABORTED', message: '网关关闭，任务已取消。', dispatchState: 'unknown' },
      }
      task.errorCode = 'GATEWAY_ABORTED'
      task.errorMessage = '网关关闭，任务已取消。'
      try { this.options.onTerminal?.({ task: toView(task), sessionId: task.sessionId, requestId: task.requestId }) } catch { }
    }
  }

  private purge(): void {
    const cutoff = this.now() - this.ttlMs()
    for (const [taskId, task] of this.tasks) {
      if (task.status !== 'working' && (task.finishedAt ?? task.startedAt) < cutoff) this.tasks.delete(taskId)
    }
  }

  private enforceLimit(): void {
    while (this.tasks.size > this.maxTasks()) {
      let victim: InternalTask | undefined
      for (const task of this.tasks.values()) {
        if (task.status !== 'working') { victim = task; break }
      }
      if (victim === undefined) victim = this.tasks.values().next().value
      if (victim === undefined) break
      const wasWorking = victim.status === 'working' && victim.finishedAt === undefined
      if (wasWorking) {
        victim.cancelRequested = true
        victim.finishedAt = this.now()
        victim.status = 'cancelled'
        victim.response = {
          ok: false,
          requestId: victim.requestId,
          dispatchState: 'unknown',
          content: [{ type: 'text', text: '后台任务数达到上限，该任务已被淘汰取消；若操作已派发，结果未知。' }],
          error: { code: 'GATEWAY_ABORTED', message: '后台任务数达到上限，该任务已被淘汰取消。', dispatchState: 'unknown' },
        }
        victim.errorCode = 'GATEWAY_ABORTED'
        victim.errorMessage = '后台任务数达到上限，该任务已被淘汰取消。'
        victim.controller.abort(new Error('task evicted'))
      }
      this.tasks.delete(victim.taskId)
      if (wasWorking) {
        try { this.options.onTerminal?.({ task: toView(victim), sessionId: victim.sessionId, requestId: victim.requestId }) } catch { }
      }
    }
  }
}
