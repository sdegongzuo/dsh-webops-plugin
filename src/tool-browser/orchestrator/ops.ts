import type { Context } from '@deepseek-ai/cordis'
import { BrowserError, type BrowserCaller, type BrowserMutationRequest } from '../../browser/types.ts'
import { rememberBrowserSnapshot } from '../snapshot-output.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import type { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { compileFailure, createExecuteMarker, unwrapExecuteEnvelope, wrapExecuteFunctionBody } from '../tools/execute-script.ts'
import type { Config } from '../config.ts'
import { validateTargetUrl } from '../../browser-cdp/url-policy.ts'
import type { ExecuteAudit } from './audit.ts'
import { runScript } from './run.ts'

function invalid(message: string): never {
  throw new BrowserError(message, 'BROWSER_EXECUTE_SCRIPT_ERROR')
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : invalid('Expected a string argument')
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function mutation(sessionId: string, op: string, [a,b]: unknown[]): BrowserMutationRequest {
  const opts = record(a)
  const wait = record(b)['waitText']
  const waitText = wait === undefined ? {} : { waitText: string(wait) }
  switch (op) {
    case 'click': return { kind: 'click', sessionId, ref: string(a), ...waitText }
    case 'fill': return { kind: 'fill', sessionId, ref: string(a), value: string(b) }
    case 'press': return { kind: 'press', sessionId, ref: string(record(b)['ref']), key: string(a), ...waitText }
    case 'scroll': {
      const amount = Number(opts['amount'] ?? 600)
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) return invalid('Invalid scroll amount')
      return { kind: 'scroll', sessionId, deltaY: opts['direction'] === 'up' ? -amount : amount,
        ...(opts['ref'] ? { ref: string(opts['ref']) } : {}) }
    }
    case 'wait': {
      if (['ms','text','goneRef','stableMs'].filter(key => opts[key] !== undefined).length !== 1)
        return invalid('Specify one wait condition: ms, text, goneRef or stableMs')
      if (opts['ms'] !== undefined) {
        const timeMs = Number(opts['ms'])
        if (!Number.isInteger(timeMs) || timeMs < 1 || timeMs > 30000) return invalid('Invalid wait duration')
        return { kind: 'wait', sessionId, timeMs }
      }
      const timeoutMs = Math.min(30000, Number(opts['timeoutMs'] ?? 10000))
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1) return invalid('Invalid wait timeout')
      if (opts['text']) return { kind: 'wait', sessionId, text: string(opts['text']), timeoutMs }
      if (opts['goneRef']) return { kind: 'wait', sessionId, ref: string(opts['goneRef']), timeoutMs }
      const stableMs = Number(opts['stableMs'])
      if (!Number.isInteger(stableMs) || stableMs < 1 || stableMs > 30000) return invalid('Invalid stableMs')
      return { kind: 'wait', sessionId, until: 'stable', timeoutMs, stableMs }
    }
    default: return invalid('Unknown ops.' + op)
  }
}

export class ScriptSessions {
  private readonly states = new Map<string, Map<string, unknown>>()
  constructor(private readonly ctx: Context, private readonly cache: SnapshotCache, private readonly files: ExecuteArtifacts,
    private readonly config: Config) {}

  release(session: string) { this.states.delete(session) }

  async run(sessionId: string, caller: BrowserCaller, code: string, timeout: number, maxOps: number, audit: ExecuteAudit, signal?: AbortSignal) {
    const browser = this.ctx.browser
    const leaseGeneration = browser.assertHeld(sessionId, caller)
    const flags = audit.flags
    const state = this.states.get(sessionId) ?? new Map<string, unknown>()
    this.states.set(sessionId, state)
    const page = { epoch: 0, url: '', navigated: false }
    const monitor = browser.watchScript?.(sessionId, caller)
    const update = (result: { epoch: number; url: string; navigated?: boolean }) => {
      try { validateTargetUrl(result.url) } catch {
        throw new BrowserError('Navigation destination blocked by URL policy', 'BROWSER_EXECUTE_POLICY_BLOCKED')
      }
      page.epoch = result.epoch
      page.url = result.url
      audit.visit(result.url)
      if (result.navigated) { page.navigated = true; this.cache.delete(sessionId) }
      if (/\/(login|signin|captcha)([/?#]|$)/i.test(page.url))
        throw new BrowserError('captcha_or_login_wall_detected: ' + page.url, 'BROWSER_EXECUTE_POLICY_BLOCKED')
    }
    const assertHeld = () => {
      if (monitor) update(monitor.check())
      if (browser.assertHeld(sessionId, caller) !== leaseGeneration || this.states.get(sessionId) !== state)
        throw new BrowserError('Lease changed', 'BROWSER_HUMAN_HOLDING')
    }
    const result = await runScript({
      code, timeout, signal, maxOps, assertHeld,
      call: async (op,args,stepSignal,log) => {
        audit.op(op)
        const [a,b,c] = args
        if (['snapshot','click','fill','press','scroll','wait'].includes(op) && this.config[op as keyof Config] === false)
          throw new BrowserError(op + ' disabled by configuration', 'BROWSER_EXECUTE_POLICY_BLOCKED')
        if (op === 'state.get') return state.get(string(a))
        if (op === 'state.delete') return state.delete(string(a))
        if (op === 'state.set') {
          const next = new Map(state).set(string(a), b)
          if (next.size > 64 || Buffer.byteLength(JSON.stringify([...next])) > 4_000_000)
            throw new BrowserError('State quota exceeded', 'BROWSER_EXECUTE_BUDGET_EXCEEDED')
          state.set(string(a), b)
          return
        }
        if (op === 'saveArtifact') {
          if (!/^[a-zA-Z0-9._-]+$/.test(string(a))) return invalid('Invalid artifact name')
          if (c !== undefined && c !== 'csv' && c !== 'text' && c !== 'json') return invalid('Invalid format')
          const file = this.files.save(sessionId, c ?? 'json', b, string(a))
          audit.bytes += file.bytes
          return file
        }
        if (op === 'snapshot') {
          const ref = record(a)['regionRef']
          const snap = await browser.observe({ kind: 'snapshot', sessionId,
            ...(ref ? { region: { ref: string(ref) } } : {}) }, caller, stepSignal)
          assertHeld()
          if (snap.kind !== 'snapshot') return invalid('Snapshot unavailable')
          update(snap)
          if (/\b(?:recaptcha|hcaptcha|verify you are human|i am not a robot)\b|请完成安全验证|请完成滑块验证/i.test(snap.outline))
            throw new BrowserError('captcha_or_login_wall_detected: ' + snap.url, 'BROWSER_EXECUTE_POLICY_BLOCKED')
          rememberBrowserSnapshot(this.cache, snap)
          return { epoch: snap.epoch, refs: snap.refs, text: snap.outline }
        }
        if (op === 'query') {
          const fn = string(a)
          const write = /\.\s*(?:(?:click|dispatchEvent|submit|requestSubmit)\s*\(|value\s*=(?!=))/.exec(fn)
          if (write && this.config.staticGuard !== 'warn') throw new BrowserError(write[0] + ' blocked. Use ops.click, ops.fill or ops.press.', 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED')
          if (write) flags.add('static_write_bypass_hint')
          if (/\b(fetch|sendBeacon|XMLHttpRequest|WebSocket|window\.open)\b|\blocation(?:\.href)?\s*=(?!=)|\blocation\.(?:assign|replace|reload)\s*\(/.test(fn))
            throw new BrowserError('Network or navigation in query blocked', 'BROWSER_EXECUTE_POLICY_BLOCKED')
          const frame = record(c)['frameId']
          if (frame !== undefined && !string(frame).trim()) return invalid('Invalid frameId')
          const timeoutMs = Math.min(30000, Number(record(c)['timeoutMs'] ?? 10000))
          if (!Number.isInteger(timeoutMs) || timeoutMs < 1) return invalid('Invalid query timeout')
          const body = 'return (' + fn + ')(JSON.parse(' + JSON.stringify(JSON.stringify(b)) + '),{toRef,queryDeep,log})'
          const error = compileFailure(body, false)
          if (error) return invalid(error)
          const raw = await browser.execute({ sessionId, method: 'Runtime.evaluate', timeoutMs, webpageEnvelope: true, webpageQuery: true,
            ...(frame ? { webpageFrameId: string(frame) } : {}),
            params: { expression: wrapExecuteFunctionBody(body, { timeoutMs, marker: createExecuteMarker() }) } }, caller, stepSignal)
          assertHeld()
          update(raw)
          const envelope = unwrapExecuteEnvelope(raw.value)
          for (const line of envelope.logs ?? []) log(line)
          if (envelope.script_error) return invalid(envelope.script_error.message +
            (envelope.script_error.name === 'ReferenceError' ? ' Pass outer variables using ops.query((kw, helpers) => ..., kw).' : ''))
          if (envelope.serialization_error || envelope.truncated || envelope.timed_out) return invalid(envelope.serialization_error ?? 'Query incomplete')
          return envelope.value
        }
        if (op === 'press' && record(b)['ref'] === undefined) {
          const raw = await browser.execute({
            sessionId, method:'Runtime.evaluate', webpageEnvelope:true, webpageQuery:true,
            params:{expression:wrapExecuteFunctionBody('return toRef(document.activeElement, {mint:true})')},
          },caller,stepSignal)
          assertHeld()
          update(raw)
          args[1] = { ...record(b), ref: string(unwrapExecuteEnvelope(raw.value).value) }
        }
        const outcome = await browser.mutate(mutation(sessionId,op,args), caller, stepSignal)
        assertHeld()
        update(outcome)
        if (outcome.snapshot) rememberBrowserSnapshot(this.cache, outcome.snapshot)
        if (outcome.satisfied === false) return invalid('Wait condition not met')
        return { epoch: outcome.epoch, navigated: outcome.navigated }
      },
    }).finally(() => monitor?.dispose())
    for (const flag of result.audit_flags) flags.add(flag)
    return { ...result, ...page, audit_flags: [...flags], leaseGeneration }
  }
}
