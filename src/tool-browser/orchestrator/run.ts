import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../browser/types.ts'
import { scriptInput } from '../../browser/script-input.ts'
import { scriptWorker } from './worker.ts'

type Step = { step: number; op: string; ms: number; ok: boolean; err_code?: string }
export type Progress = { logs: string[]; checkpoint?: unknown; trace: Step[]; audit_flags: string[]; trace_truncated?: boolean }
type Options = {
  code: string
  timeout: number
  maxOps: number
  signal?: AbortSignal | undefined
  assertHeld(): void
  call(op: string, args: unknown[], signal: AbortSignal, log: (line:string)=>void): Promise<unknown>
}

export function runScript(options: Options): Promise<Progress & { text?: string }> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    options.assertHeld()
    const worker = scriptWorker(options.code)
    let saved: Uint16Array | undefined
    const controller = new AbortController()
    const progress: Progress = { logs: [], trace: [], audit_flags: [] }
    let steps = 0, same = 0, last = '', lastWrite = 0
    let readLogs = 0
    function append(line: string) {
      if (progress.logs.length < 20 && JSON.stringify([...progress.logs,line]).length <= 4000) progress.logs.push(line)
    }
    function merge(lines: string[]) {
      for (const line of lines.slice(readLogs)) append(line)
      readLogs = lines.length
    }
    let previousError: BrowserError | undefined
    let foreground = false
    scriptInput.set(controller.signal, waiting => {
      foreground = waiting
      if (waiting && !progress.audit_flags.includes('foreground_wait_deferred')) progress.audit_flags.push('foreground_wait_deferred')
    })
    const budget = (detail: string) => foreground
      ? new BrowserError('Human is using the foreground. Wait for handback.', 'BROWSER_EXECUTE_FOREGROUND_BUSY')
      : new BrowserError(detail, 'BROWSER_EXECUTE_BUDGET_EXCEEDED')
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
      if (controller.signal.aborted) return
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
        void worker.terminate()
        if (saved) {
          const offset = 1 + Atomics.load(saved,0)*4001
          const length = saved[offset] ?? 0
          if (length > 0 && length <= 4000) {
            try { progress.checkpoint = JSON.parse(String.fromCharCode(...saved.slice(offset+1,offset+1+length))) }
            catch { /* 保留最近一次通过 RPC 收到的进度 */ }
          }
        }
        reject(new BrowserError('execute_state=threw. ' + e.message + '\nUntrusted progress: ' + JSON.stringify(progress), e.code))
      }
      const grace = setTimeout(finish,200)
      worker.once('message', (raw:unknown) => {
        if (typeof raw !== 'string') return
        const final = JSON.parse(raw)
        if (final?.checkpoint !== undefined) progress.checkpoint = final.checkpoint
        if (Array.isArray(final?.logs)) merge(final.logs)
        finish()
      })
      worker.postMessage('abort')
    }
    async function handle(raw: string) {
      if (controller.signal.aborted) return
      const msg = JSON.parse(raw)
      if (!msg) throw new BrowserError('Invalid script or output limit exceeded', 'BROWSER_EXECUTE_SCRIPT_ERROR')
      merge(msg.logs)
      progress.checkpoint = msg.checkpoint
      options.assertHeld()
      if (msg.done && Object.hasOwn(msg.done,'error')) {
        throw previousError && previousError.code === msg.done.code ? previousError :
          new BrowserError(String(msg.done.error), 'BROWSER_EXECUTE_SCRIPT_ERROR')
      }
      if (!msg.request && msg.done) {
        stop()
        resolve({ ...progress, text: msg.done.text })
        return
      }
      if (++steps > options.maxOps) throw budget('max_ops exceeded')
      const { op, args, id } = JSON.parse(msg.request)
      if (typeof op !== 'string' || !Array.isArray(args)) throw budget('Invalid RPC')
      const started = Date.now()
      const input = ['click','fill','press'].includes(op)
      if (input && started - lastWrite < 80) await delay(100, undefined, { signal: controller.signal })
      options.assertHeld()
      if (input) lastWrite = Date.now()
      const opts = op === 'query' ? args[2] : args[0]
      const timeout = op === 'wait' || op === 'query'
        ? Math.min(30000, Math.max(1, Number(opts?.timeoutMs ?? (opts?.ms ? Number(opts.ms)+1000 : 10000)))) : 10000
      const timer = setTimeout(() => fail(budget('Step timeout: ' + op)), timeout)
      let value: unknown
      try {
        value = await options.call(op, args, controller.signal, append)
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
      progress.trace.push({ step: steps, op, ms: Date.now()-started, ok: !code, ...(code ? { err_code: code } : {}) })
      if (progress.trace.length > 50) { progress.trace.shift(); progress.trace_truncated = true }
      const signature = code ?? createHash('sha256').update(JSON.stringify([op,args,value])).digest('hex')
      same = signature === last ? same + 1 : 1
      last = signature
      if (same >= (code ? 3 : 5) && (code || op !== 'wait'))
        throw new BrowserError('Repeated step without progress: ' + op, 'BROWSER_EXECUTE_CIRCUIT_OPEN')
      worker.postMessage(JSON.stringify({ id, value, error: previousError?.message, code }))
    }
    worker.on('message', raw => {
      if (ArrayBuffer.isView(raw)) { saved = raw as Uint16Array; return }
      void handle(raw).catch(fail)
    })
    worker.on('error', () => fail(budget('Worker failure or memory limit')))
    worker.once('exit', () => fail(budget('Worker stopped')))
  })
}
