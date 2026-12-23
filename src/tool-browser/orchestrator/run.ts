import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../browser/types.ts'
import { DEFAULT_CONFIG } from '../../browser-cdp/provider-config.ts'
import { scriptInput } from '../../browser/script-input.ts'
import { CHECKPOINT_LIMIT, CHECKPOINT_STRIDE, scriptWorker } from './worker.ts'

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

type Options = {
  code: string
  timeout: number
  maxOps: number
  signal?: AbortSignal | undefined
  foregroundBudgetMs?: number
  assertHeld(): void
  call(op: string, args: unknown[], signal: AbortSignal, log: (line:string)=>void, tab?: string): Promise<unknown>
}

export function runScript(options: Options): Promise<Progress & { text?: string }> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    options.assertHeld()
    const worker = scriptWorker(options.code)
    let saved: Uint16Array | undefined
    let finalHandler: ((raw: unknown) => void) | undefined
    const controller = new AbortController()
    const progress: Progress = { logs: [], trace: [], audit_flags: [] }
    let steps = 0, same = 0, last = '', lastWrite = 0, failed = false
    let readLogs = 0
    function append(line: string) {
      if (progress.logs.length < 20 && JSON.stringify([...progress.logs,line]).length <= 4000) progress.logs.push(line)
    }
    function merge(lines: string[]) {
      for (const line of lines.slice(readLogs)) append(line)
      readLogs = lines.length
    }
    let previousError: BrowserError | undefined
    let callbackError: BrowserError | undefined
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
        `${detail} (used_ops=${usedOps}/${options.maxOps}, elapsed_ms=${elapsedMs}/${options.timeout}). Check checkpoint/trace and current state before resuming. Skip completed items. Never replay uncertain writes. If a loop or wait timed out, avoid long ops.wait({stableMs}) inside loops: split the script, use mode="page" for single-page DOM reads, or use webpage_wait outside.`,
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
    function fail(error: unknown) {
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
        reject(new BrowserError('execute_state=threw. ' + e.message + '\nUntrusted progress: ' + JSON.stringify(progress), e.code))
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
    async function handle(raw: string) {
      if (failed || controller.signal.aborted) return
      const msg = JSON.parse(raw)
      if (!msg) throw new BrowserError('Invalid script or output limit exceeded. Return only needed fields as compact JSON; use result_id+offset for large cached results, or mode="page" for single-page DOM reads.', 'BROWSER_EXECUTE_SCRIPT_ERROR')
      merge(msg.logs)
      progress.checkpoint = msg.checkpoint
      options.assertHeld()
      if (msg.done && Object.hasOwn(msg.done,'error')) {
        const cause = previousError ?? callbackError
        throw cause && cause.code === msg.done.code ? cause :
          new BrowserError(String(msg.done.error) || 'Script threw', 'BROWSER_EXECUTE_SCRIPT_ERROR')
      }
      if (!msg.request && msg.done) {
        stop()
        resolve({ ...progress, text: msg.done.text })
        return
      }
      if (++steps > options.maxOps) throw budget('max_ops exceeded')
      const { op, args, id, sessionId: tab } = JSON.parse(msg.request)
      if (typeof op !== 'string' || !Array.isArray(args)) throw budget('Invalid RPC')
      if (op === 'tab.enter' && depth >= 2) throw budget('withTab depth exceeded')
      const started = Date.now()
      const input = ['click','fill','compose','press','hover','drag','hold','tap','longPress','swipe'].includes(op)
      if (input && started - lastWrite < 80) await delay(100, undefined, { signal: controller.signal })
      if (failed || controller.signal.aborted) return
      options.assertHeld()
      if (input) lastWrite = Date.now()
      const polling = op === 'network.waitForResponse' || op === 'popup.await' || op === 'download.await'
      const isNav = op === 'navigate'
      const opts = polling ? args[1] : op === 'query' ? args[2] : args[0]
      if (opts?.timeoutMs !== undefined && opts?.timeoutMs !== null
        && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0))
        throw new BrowserError('Invalid timeoutMs', 'BROWSER_INVALID_PARAMS')
      const inputTimeout = (options.foregroundBudgetMs ?? DEFAULT_CONFIG.inputQueueBudgetMs) + 1000
      const defaultTimeout = op === 'download.await' ? 15000 : isNav ? 30000 : opts?.ms ? Number(opts.ms) + 1000 : 10000
      const rawTimeout = Number(opts?.timeoutMs ?? defaultTimeout)
      const holdBudget = ['hold','longPress','swipe','tap'].includes(op)
        ? Math.max(0, Number(opts?.durationMs ?? 650)) + 5000
        : 0
      const timeout = polling || op === 'wait' || op === 'query'
        ? Math.min(30000, Math.max(1, Number.isFinite(rawTimeout) ? rawTimeout : 10000))
        : isNav
          ? Math.min(60000, Math.max(1, Number.isFinite(rawTimeout) ? rawTimeout : 30000))
          : input ? Math.max(inputTimeout, holdBudget) : 10000
      const timer = setTimeout(() => fail(budget('Step timeout: ' + op)), timeout)
      let value: unknown
      try {
        if (failed || controller.signal.aborted) return
        value = await options.call(op, args, controller.signal, append, tab)
        if (op === 'tab.enter') depth++
        if (op === 'tab.leave' || op === 'tab.closeDerived') depth--
        callbackError = op === 'tab.leave' || op === 'tab.closeDerived' || op === 'popup.cancel' || op === 'download.cancel'
          ? previousError ?? callbackError : undefined
        previousError = undefined
      } catch (error) {
        if (error instanceof BrowserError && error.code === 'BROWSER_WINDOW_HUMAN_FOREGROUND')
          throw new BrowserError(error.message, 'BROWSER_EXECUTE_FOREGROUND_BUSY')
        if (!(error instanceof BrowserError) || ['BROWSER_HUMAN_HOLDING','BROWSER_EXECUTE_POLICY_BLOCKED',
          'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED'].includes(error.code)) throw error
        previousError = error
      } finally {
        clearTimeout(timer)
      }
      if (controller.signal.aborted) return
      options.assertHeld()
      const code = previousError?.code
      const artifact = code ? undefined : savedArtifact(op, value)
      if (artifact) {
        progress.artifacts ??= []
        if (!progress.artifacts.some(item => item.path === artifact.path)) progress.artifacts.push(artifact)
      }
      progress.trace.push({ ...(tab ? {tab} : {}), step: steps, op, ms: Date.now()-started, ok: !code, ...(code ? { err_code: code } : {}) })
      if (progress.trace.length > 50) { progress.trace.shift(); progress.trace_truncated = true }
      const signature = code ?? stepSignature(tab ? tab + ":" + op : op, args, value)
      same = signature === last ? same + 1 : 1
      last = signature
      if ((!polling || code) && same >= (code ? 3 : 5) && (code || op !== 'wait'))
        throw new BrowserError('Repeated step without progress: ' + op, 'BROWSER_EXECUTE_CIRCUIT_OPEN')
      worker.postMessage(JSON.stringify({ id, value, error: previousError?.message, code }))
    }
    worker.on('message', raw => {
      if (ArrayBuffer.isView(raw)) { saved = raw as Uint16Array; return }
      if (typeof raw === 'string') {
        try {
          const msg = JSON.parse(raw)
          if (msg && msg['progress'] === true) {
            if (msg['checkpoint'] !== undefined) progress.checkpoint = msg['checkpoint']
            return
          }
        } catch {  }
      }
      void handle(raw).catch(fail)
    })
    worker.on('error', () => fail(budget('Worker failure or memory limit')))
    worker.once('exit', () => fail(budget('Worker stopped')))
  })
}
