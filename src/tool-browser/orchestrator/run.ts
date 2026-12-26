import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Script } from 'node:vm'
import { BrowserError } from '../../browser/types.ts'
import { DEFAULT_CONFIG } from '../../browser-cdp/provider-config.ts'
import { scriptInput } from '../../browser/script-input.ts'
import { CHECKPOINT_LIMIT, CHECKPOINT_STRIDE, scriptWorker } from './worker.ts'
import { scriptDomGlobalError } from './script-dom-guard.ts'

type Step = { tab?: string; step: number; op: string; ms: number; ok: boolean; err_code?: string }
export type ScriptArtifact = { path: string; name: string; mime: string; bytes: number; sha256: string }
export type Progress = { logs: string[]; checkpoint?: unknown; trace: Step[]; audit_flags: string[]; trace_truncated?: boolean; artifacts?: ScriptArtifact[] }
const ARTIFACT_OPS = new Set(['saveArtifact', 'screenshot', 'network.getBody', 'download.await'])
function savedArtifact(op: string, value: unknown): ScriptArtifact | undefined {
  if (!ARTIFACT_OPS.has(op) || value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const source = op === 'network.getBody' ? record['artifact'] : record
  if (source === null || typeof source !== 'object') return undefined
  const { path, name, mime, bytes, sha256 } = source as Record<string, unknown>
  if (typeof path !== 'string' || !path || typeof name !== 'string' || !name || typeof mime !== 'string' || !mime
    || typeof bytes !== 'number' || !Number.isFinite(bytes) || typeof sha256 !== 'string' || !sha256) return undefined
  return { path, name, mime, bytes, sha256 }
}
function stepSignature(op: string, args: unknown[], value: unknown): string {
  const raw = JSON.stringify([op, args, value]) ?? ''
  const input = raw.length <= 16000 ? raw : raw.slice(0, 8000) + raw.slice(-8000) + String(raw.length)
  return createHash('sha256').update(input).digest('hex')
}

type StepBudgetOpts = { timeoutMs?: number | null; ms?: number | null; durationMs?: number | null } | undefined

export function resolveStepTimeoutMs(op: string, opts: StepBudgetOpts, inputTimeout: number): number {
  const input = ['click','fill','compose','press','hover','drag','hold','tap','longPress','swipe'].includes(op)
  const polling = op === 'network.waitForResponse' || op === 'popup.await' || op === 'download.await'
  const isNav = op === 'navigate'
  const defaultTimeout = op === 'download.await' ? 15000 : isNav ? 30000 : op === 'fetch' ? 15000 : opts?.ms ? Number(opts.ms) + 1000 : 10000
  const rawTimeout = Number(opts?.timeoutMs ?? defaultTimeout)
  const finiteTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : defaultTimeout
  const explicitTimeout = Number(opts?.timeoutMs)
  const hasExplicitTimeout = opts?.timeoutMs !== undefined && opts?.timeoutMs !== null
    && Number.isFinite(explicitTimeout) && explicitTimeout > 0
  const holdBudget = ['hold','longPress','swipe','tap'].includes(op)
    ? Math.max(0, Number(opts?.durationMs ?? 650)) + 5000
    : 0
  // 外层步骤预算必须留出清理/回包时间，否则操作自身刚超时就先被步骤计时器中止。
  if (polling || op === 'wait' || op === 'query') return Math.min(31_000, Math.max(1, finiteTimeout) + 1_000)
  if (isNav) return Math.min(61_000, Math.max(1, finiteTimeout) + 1_000)
  // 挑战页自动放行通常需 10s 以上，且 fetch 第二参才是选项；硬编码 10s 会在放行前杀掉整批结果。
  if (op === 'fetch') return Math.max(20_000, Math.min(120_000, Math.max(1, finiteTimeout) + 5_000))
  const waitBudget = hasExplicitTimeout ? explicitTimeout + 2_000 : 0
  return input ? Math.max(inputTimeout, holdBudget, waitBudget) : Math.max(10_000, waitBudget)
}

type Options = {
  code: string
  timeout: number
  maxOps: number
  signal?: AbortSignal | undefined
  foregroundBudgetMs?: number
  onProgress?: (progress: Progress) => void
  assertHeld(): void
  call(op: string, args: unknown[], signal: AbortSignal, log: (line:string)=>void, tab?: string, markDispatched?: () => void, markProgress?: (checkpoint: unknown) => void): Promise<unknown>
}

export const MAX_CONCURRENT_FETCH = 6

type QueuedRpc = { op: string; args: unknown[]; id: number; tab?: string }

export function runScript(options: Options): Promise<Progress & { text?: string }> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    options.assertHeld()
    const compileError = scriptCompileError(options.code)
    if (compileError !== undefined) {
      reject(new BrowserError(
        `execute_state=not_started. error_kind=compile_error. compile_error: ${compileError}`,
        'BROWSER_EXECUTE_SCRIPT_ERROR',
        { executeState: 'not_started', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'retry' },
      ))
      return
    }
    const worker = scriptWorker(options.code)
    let saved: Uint16Array | undefined
    let finalHandler: ((raw: unknown) => void) | undefined
    const controller = new AbortController()
    const progress: Progress = { logs: [], trace: [], audit_flags: [] }
    let steps = 0, same = 0, last = '', lastWrite = 0, failed = false
    let dispatched = false
    let readLogs = 0
    function append(line: string) {
      if (progress.logs.length < 20 && JSON.stringify([...progress.logs,line]).length <= 4000) progress.logs.push(line)
    }
    const activeFetchProgress = new Map<number, unknown>()
    let lastFetchProgress: unknown
    function checkpointForRecovery(): unknown {
      const fetchProgress = activeFetchProgress.size === 1
        ? activeFetchProgress.values().next().value
        : activeFetchProgress.size > 1
          ? { batches: [...activeFetchProgress.values()] }
          : lastFetchProgress
      if (fetchProgress === undefined) return progress.checkpoint
      return { ...(progress.checkpoint === undefined ? {} : { checkpoint: progress.checkpoint }), fetch: fetchProgress }
    }
    function publishProgress() {
      options.onProgress?.({ ...progress, checkpoint: checkpointForRecovery() })
    }
    function merge(lines: string[]) {
      for (const line of lines.slice(readLogs)) append(line)
      readLogs = lines.length
    }
    let previousError: BrowserError | undefined
    let callbackError: BrowserError | undefined
    const recentErrorsByCode = new Map<string, BrowserError>()
    const rpcQueue: QueuedRpc[] = []
    let inFlightFetch = 0
    let inFlightSerial = false
    let foreground = false, depth = 0
    scriptInput.set(controller.signal, waiting => {
      foreground = waiting
      if (waiting && !progress.audit_flags.includes('foreground_wait_deferred')) progress.audit_flags.push('foreground_wait_deferred')
    })
    const startedAt = Date.now()
    const budget = (detail: string) => {
      if (foreground) return new BrowserError('Human is using the foreground. Wait for handback.', 'BROWSER_EXECUTE_FOREGROUND_BUSY')
      const usedOps = Math.min(steps, options.maxOps)
      const elapsedMs = Date.now() - startedAt
      return new BrowserError(
        `${detail} (used_ops=${usedOps}/${options.maxOps}, elapsed_ms=${elapsedMs}/${options.timeout}). Check checkpoint/trace and current state before resuming. Skip completed items. Never replay uncertain writes. Batch URLs with one ops.fetch([...urls]) call (1-50 URLs per call, counts as 1 op) instead of per-URL navigate/query loops; max_ops defaults to 100 and accepts 1-100 (raise max_ops if needed). If a loop or wait timed out, avoid long ops.wait({stableMs}) inside loops: split the script, use mode="page" for single-page DOM reads, or use webpage_snapshot.wait outside.`,
        'BROWSER_EXECUTE_BUDGET_EXCEEDED',
      )
    }
    const cancel = () => fail(new BrowserError('Script cancelled', 'BROWSER_EXECUTE_TIMEOUT'))
    const deadline = setTimeout(() => fail(budget('Script timeout')), options.timeout)
    const watch = setInterval(() => {
      try { options.assertHeld() } catch (error) { fail(error) }
    }, 100)
    options.signal?.addEventListener('abort', cancel, { once: true })

    function stop(terminate = true) {
      clearTimeout(deadline)
      clearInterval(watch)
      options.signal?.removeEventListener('abort', cancel)
      controller.abort()
      scriptInput.delete(controller.signal)
      if (terminate) void worker.terminate()
    }
    function fail(error: unknown, forcedKind?: 'compile' | 'budget' | 'output_limit') {
      if (controller.signal.aborted || failed) return
      failed = true
      stop(false)
      const e = error instanceof BrowserError ? error : new BrowserError('Script failed', 'BROWSER_EXECUTE_SCRIPT_ERROR')
      if (e.code === 'BROWSER_HUMAN_HOLDING') progress.audit_flags.push('human_takeover_aborted')
      if (e.code === 'BROWSER_EXECUTE_FOREGROUND_BUSY' && !progress.audit_flags.includes('foreground_wait_deferred'))
        progress.audit_flags.push('foreground_wait_deferred')
      for (const flag of ['cross_origin_write_detected', 'captcha_or_login_wall_detected'])
        if (e.message.includes(flag)) progress.audit_flags.push(flag)
      if (e.code === 'BROWSER_EXECUTE_CIRCUIT_OPEN') progress.audit_flags.push('circuit_breaker_open')
      publishProgress()
      const finish = () => {
        clearTimeout(grace)
        if (finalHandler) worker.off('message', finalHandler)
        void worker.terminate()
        if (saved) {
          const offset = 1 + Atomics.load(saved,0)*CHECKPOINT_STRIDE
          const length = saved[offset] ?? 0
          if (length > 0 && length <= CHECKPOINT_LIMIT) {
            try { progress.checkpoint = JSON.parse(String.fromCharCode(...saved.slice(offset+1,offset+1+length))) }
            catch {  }
          }
        }
        // 只有编译前置检查或 worker 编译失败（not_started）才是 compile；运行时错误消息里出现 compile_error 字样不得诱导重放写操作。
        const isCompile = forcedKind === 'compile'
          || (e.code === 'BROWSER_EXECUTE_SCRIPT_ERROR' && e.executeState === 'not_started' && !dispatched)
        const isBudget = forcedKind === 'budget' || e.code === 'BROWSER_EXECUTE_BUDGET_EXCEEDED'
        const isOutputLimit = forcedKind === 'output_limit' || e.code === 'BROWSER_EXECUTE_OUTPUT_LIMIT'
        const kind = isCompile ? 'compile_error' : isOutputLimit ? 'output_limit_exceeded' : isBudget ? 'budget_exceeded' : 'runtime_error'
        const state = isCompile ? 'not_started' : 'threw'
        const actionSent = isCompile ? 'false' : dispatched ? 'true' : 'false'
        const prefix = isCompile
          ? `execute_state=not_started. error_kind=compile_error. `
          : `execute_state=threw. result_state=execution_failed. `
        const suffix = isCompile ? '' : `\nerror_kind=${kind}`
        reject(new BrowserError(prefix + e.message + '\nUntrusted progress: ' + JSON.stringify({ ...progress, checkpoint: checkpointForRecovery() }) + suffix, e.code, {
          ...(e.cause !== undefined ? { cause: e.cause } : {}),
          ...(e.status !== undefined ? { status: e.status } : {}),
          ...(e.reason !== undefined ? { reason: e.reason } : {}),
          ...(e.timeoutMs !== undefined ? { timeoutMs: e.timeoutMs } : {}),
          ...(e.method !== undefined ? { method: e.method } : {}),
          executeState: isCompile ? 'not_started' : 'threw',
          ...(isCompile || actionSent === 'false' || e.dispatchState === 'not_dispatched' ? { dispatchState: 'not_dispatched' as const } : {}),
          actionSent,
          ...(isCompile ? { retry: 'retry' as const } : e.retry !== undefined ? { retry: e.retry } : {}),
        }))
      }
      const grace = setTimeout(finish,200)
      finalHandler = (raw:unknown) => {
        if (typeof raw !== 'string') return
        let final: Record<string, unknown>
        try { final = JSON.parse(raw) } catch { return }
        if (final?.['progress'] === true) return
        if (final?.checkpoint !== undefined) progress.checkpoint = final.checkpoint
        if (Array.isArray(final?.logs)) merge(final.logs)
        finish()
      }
      worker.on('message', finalHandler)
      worker.postMessage('abort')
    }
    function recordStepError(code: string | undefined, error: BrowserError) {
      if (!code) return
      recentErrorsByCode.delete(code)
      recentErrorsByCode.set(code, error)
      if (recentErrorsByCode.size > 16) {
        const oldest = recentErrorsByCode.keys().next().value
        if (oldest !== undefined) recentErrorsByCode.delete(oldest)
      }
    }
    function drainQueue() {
      while (!failed && !controller.signal.aborted && rpcQueue.length > 0) {
        const next = rpcQueue[0]!
        if (next.op === 'fetch') {
          // 串行操作在途时不可让后续 fetch 越过屏障；并发上限控制对 Chromium 与目标站的瞬时压力。
          if (inFlightSerial || inFlightFetch >= MAX_CONCURRENT_FETCH) break
          rpcQueue.shift()
          inFlightFetch++
          void runStep(next).catch(fail).finally(() => {
            inFlightFetch--
            drainQueue()
          })
        } else {
          // 所有有状态/非 fetch 操作都是严格屏障，必须等先前的在途 fetch 全部结束后独占执行。
          if (inFlightSerial || inFlightFetch > 0) break
          rpcQueue.shift()
          inFlightSerial = true
          void runStep(next).catch(fail).finally(() => {
            inFlightSerial = false
            drainQueue()
          })
        }
      }
    }
    async function runStep(req: QueuedRpc) {
      if (failed || controller.signal.aborted) return
      if (++steps > options.maxOps) throw budget('max_ops exceeded')
      const stepNumber = steps
      const { op, args, id, tab } = req
      const isFetch = op === 'fetch'
      if (op === 'tab.enter' && depth >= 2) throw budget('withTab depth exceeded')
      const started = Date.now()
      const input = ['click','fill','compose','press','hover','drag','hold','tap','longPress','swipe'].includes(op)
      if (input && started - lastWrite < 80) await delay(100, undefined, { signal: controller.signal })
      if (failed || controller.signal.aborted) return
      options.assertHeld()
      if (input) lastWrite = Date.now()
      const polling = op === 'network.waitForResponse' || op === 'popup.await' || op === 'download.await'
      const opts = (polling ? args[1] : op === 'query' ? args[2] : op === 'fetch' ? args[1] : args[0]) as StepBudgetOpts
      if (opts?.timeoutMs !== undefined && opts?.timeoutMs !== null
        && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0))
        throw new BrowserError('Invalid timeoutMs', 'BROWSER_INVALID_PARAMS')
      const inputTimeout = (options.foregroundBudgetMs ?? DEFAULT_CONFIG.inputQueueBudgetMs) + 1000
      const timeout = resolveStepTimeoutMs(op, opts, inputTimeout)
      let value: unknown
      let stepError: BrowserError | undefined
      const stepController = new AbortController()
      const relayAbort = () => stepController.abort(controller.signal.reason)
      controller.signal.addEventListener('abort', relayAbort, { once: true })
      scriptInput.set(stepController.signal, waiting => {
        foreground = waiting
        if (waiting && !progress.audit_flags.includes('foreground_wait_deferred')) progress.audit_flags.push('foreground_wait_deferred')
      })
      let stepSettled = false
      let timedOut = false
      const finishStep = (payload: Record<string, unknown>) => {
        if (stepSettled) return
        stepSettled = true
        clearTimeout(stepTimer)
        controller.signal.removeEventListener('abort', relayAbort)
        scriptInput.delete(stepController.signal)
        if (!failed && !controller.signal.aborted) worker.postMessage(JSON.stringify({ id, ...payload }))
      }
      const stepTimer = setTimeout(() => {
        if (stepSettled) return
        if (foreground) {
          stepSettled = true
          fail(budget('Step timeout: ' + op))
          return
        }
        timedOut = true
        stepController.abort(new Error('Step timeout'))
        progress.trace.push({ ...(tab ? {tab} : {}), step: stepNumber, op, ms: Date.now()-started, ok: false, err_code: 'STEP_TIMEOUT' })
        if (progress.trace.length > 50) { progress.trace.shift(); progress.trace_truncated = true }
        finishStep({ error: 'Step timeout: ' + op, code: 'STEP_TIMEOUT', details: { op, elapsedMs: Date.now()-started, retryable: true, ...(isFetch ? { checkpoint: checkpointForRecovery() } : {}) } })
      }, timeout)
      try {
        if (failed || controller.signal.aborted) return
        value = await options.call(op, args, stepController.signal, append, tab, () => { dispatched = true }, checkpoint => {
          if (timedOut || failed || stepSettled) return
          activeFetchProgress.set(id, checkpoint)
          lastFetchProgress = checkpoint
          publishProgress()
        })
        if (timedOut) {
          const signature = 'STEP_TIMEOUT:' + op
          same = signature === last ? same + 1 : 1
          last = signature
          if (same >= 3) throw new BrowserError('Repeated step without progress: ' + op, 'BROWSER_EXECUTE_CIRCUIT_OPEN')
          return
        }
        if (!isFetch) {
          if (op === 'tab.enter') depth++
          if (op === 'tab.leave' || op === 'tab.closeDerived') depth--
          callbackError = op === 'tab.leave' || op === 'tab.closeDerived' || op === 'popup.cancel' || op === 'download.cancel'
            ? previousError ?? callbackError : undefined
          previousError = undefined
        }
      } catch (error) {
        if (timedOut) {
          const signature = 'STEP_TIMEOUT:' + op
          same = signature === last ? same + 1 : 1
          last = signature
          if (same >= 3) throw new BrowserError('Repeated step without progress: ' + op, 'BROWSER_EXECUTE_CIRCUIT_OPEN')
          return
        }
        if (error instanceof BrowserError && error.code === 'BROWSER_WINDOW_HUMAN_FOREGROUND')
          throw new BrowserError(error.message, 'BROWSER_EXECUTE_FOREGROUND_BUSY')
        if (!(error instanceof BrowserError) || ['BROWSER_HUMAN_HOLDING','BROWSER_EXECUTE_POLICY_BLOCKED',
          'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED'].includes(error.code)) throw error
        stepError = error
        recordStepError(error.code, error)
        if (!isFetch) previousError = error
      } finally {
        clearTimeout(stepTimer)
        controller.signal.removeEventListener('abort', relayAbort)
        scriptInput.delete(stepController.signal)
        if (isFetch) activeFetchProgress.delete(id)
      }
      if (controller.signal.aborted) return
      options.assertHeld()
      const code = stepError?.code
      const artifact = code ? undefined : savedArtifact(op, value)
      if (artifact) {
        progress.artifacts ??= []
        const existingIndex = progress.artifacts.findIndex(item => item.path === artifact.path)
        if (existingIndex === -1) progress.artifacts.push(artifact)
        else progress.artifacts[existingIndex] = artifact
      }
      progress.trace.push({ ...(tab ? {tab} : {}), step: stepNumber, op, ms: Date.now()-started, ok: !code, ...(code ? { err_code: code } : {}) })
      if (progress.trace.length > 50) { progress.trace.shift(); progress.trace_truncated = true }
      const signature = code ?? stepSignature(tab ? tab + ":" + op : op, args, value)
      same = signature === last ? same + 1 : 1
      last = signature
      if ((!polling || code) && same >= (code ? 3 : 5) && (code || op !== 'wait'))
        throw new BrowserError('Repeated step without progress: ' + op, 'BROWSER_EXECUTE_CIRCUIT_OPEN')
      const isStepTimeout = (code as string | undefined) === 'STEP_TIMEOUT'
      const stepDetails = isStepTimeout
        ? { op, elapsedMs: Date.now() - started, retryable: true, ...(isFetch && checkpointForRecovery() !== undefined ? { checkpoint: checkpointForRecovery() } : {}) }
        : (stepError === undefined || checkpointForRecovery() === undefined ? undefined : { checkpoint: checkpointForRecovery() })
      finishStep({
        value,
        error: isStepTimeout ? 'Step timeout: ' + op : stepError?.message,
        code,
        ...(stepDetails === undefined ? {} : { details: stepDetails }),
      })
    }
    async function handle(raw: string) {
      if (failed || controller.signal.aborted) return
      const msg = JSON.parse(raw)
      if (msg?.output_limit === true) throw new BrowserError('Script output exceeded the worker limit. Return only needed fields as compact JSON; use result_id+offset for large cached results, or mode="page" for single-page DOM reads.', 'BROWSER_EXECUTE_OUTPUT_LIMIT')
      if (!msg) throw new BrowserError('Invalid script response. Return only needed fields as compact JSON; use result_id+offset for large cached results, or mode="page" for single-page DOM reads.', 'BROWSER_EXECUTE_SCRIPT_ERROR')
      if (typeof msg.compile_error === 'string') {
        throw new BrowserError('execute_state=not_started. error_kind=compile_error. compile_error: ' + msg.compile_error, 'BROWSER_EXECUTE_SCRIPT_ERROR', {
          executeState: 'not_started', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'retry',
        })
      }
      merge(msg.logs)
      progress.checkpoint = msg.checkpoint
      options.assertHeld()
      if (msg.done && Object.hasOwn(msg.done,'error')) {
        const doneCode = typeof msg.done.code === 'string' ? msg.done.code : undefined
        const cause = (previousError && previousError.code === doneCode ? previousError : undefined)
          ?? (callbackError && callbackError.code === doneCode ? callbackError : undefined)
          ?? (doneCode ? recentErrorsByCode.get(doneCode) : undefined)
        if (doneCode === 'STEP_TIMEOUT') {
          throw new BrowserError(String(msg.done.error) || 'Step timeout', 'STEP_TIMEOUT' as BrowserError['code'], { retry: 'retry' })
        }
        throw cause ?? new BrowserError(String(msg.done.error) || 'Script threw', 'BROWSER_EXECUTE_SCRIPT_ERROR')
      }
      const rawRequests: unknown[] = Array.isArray(msg.requests)
        ? msg.requests
        : msg.request ? [msg.request] : []
      for (const rawReq of rawRequests) {
        if (typeof rawReq !== 'string') throw budget('Invalid RPC')
        const parsed = JSON.parse(rawReq) as { op?: unknown; args?: unknown; id?: unknown; sessionId?: unknown }
        if (typeof parsed.op !== 'string' || !Array.isArray(parsed.args) || typeof parsed.id !== 'number')
          throw budget('Invalid RPC')
        rpcQueue.push({
          op: parsed.op,
          args: parsed.args,
          id: parsed.id,
          ...(typeof parsed.sessionId === 'string' ? { tab: parsed.sessionId } : {}),
        })
      }
      if (rawRequests.length === 0 && msg.done) {
        stop()
        resolve({ ...progress, text: msg.done.text })
        return
      }
      drainQueue()
    }
    worker.on('message', raw => {
      if (ArrayBuffer.isView(raw)) { saved = raw as Uint16Array; return }
      if (typeof raw === 'string') {
        try {
          const msg = JSON.parse(raw)
          if (msg && msg['progress'] === true) {
            if (msg['checkpoint'] !== undefined) progress.checkpoint = msg['checkpoint']
            publishProgress()
            return
          }
        } catch {  }
      }
      void handle(raw).catch(fail)
    })
    worker.on('error', () => fail(budget('Worker failure or memory limit'), 'budget'))
    worker.once('exit', () => fail(budget('Worker stopped'), 'budget'))
  })
}

function scriptCompileError(code: string): string | undefined {
  try {
    new Script(`(async function(){\n${code}\n})`, { filename: 'webpage_script' })
  } catch (error) {
    const stack = error instanceof Error ? error.stack ?? '' : ''
    const match = /^webpage_script:(\d+)\n[^\n]*\n( *)\^/.exec(stack)
    const where = match ? ` at code line ${Math.max(1, Number(match[1])-1)}, column ${match[2]!.length+1}` : ''
    return `SyntaxError${where}: ${error instanceof Error ? error.message : String(error)}`
  }
  return scriptDomGlobalError(code)
}
