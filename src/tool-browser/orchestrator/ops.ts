import type { Context } from '@deepseek-ai/cordis'
import { parse } from 'acorn'
import type { PopupTrigger } from '../../browser/index.ts'
import { BrowserError, type BrowserCaller, type BrowserMutationRequest } from '../../browser/types.ts'
import { rememberBrowserSnapshot } from '../snapshot-output.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import type { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { compileFailure, createExecuteMarker, unwrapExecuteEnvelope, wrapExecuteFunctionBody } from '../tools/execute-script.ts'
import type { Config } from '../config.ts'
import { validateTargetUrl } from '../../browser-cdp/url-policy.ts'
import type { ExecuteAudit } from './audit.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { readData } from './data.ts'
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

/** 验证码/登录墙文本特征：snapshot 大纲、query 结果值、mutate 回执文本共用同一判定。 */
const CAPTCHA_OR_LOGIN_WALL_TEXT = /\b(?:recaptcha|hcaptcha|verify you are human|i am not a robot)\b|请完成安全验证|请完成滑块验证/i

interface WallTextReceipt {
  readonly outline?: unknown
  readonly text?: unknown
  readonly title?: unknown
  readonly value?: unknown
  readonly snapshot?: { readonly outline?: unknown }
}

function hasCaptchaOrLoginWall(receipt: WallTextReceipt): boolean {
  const { outline, text, title, value, snapshot } = receipt
  const nested = value !== null && typeof value === 'object' ? Object.values(value as Record<string, unknown>) : []
  const candidates = [outline, text, title, snapshot?.outline, ...nested, ...(typeof value === 'string' ? [value] : [])]
  return candidates.some(part => typeof part === 'string' && CAPTCHA_OR_LOGIN_WALL_TEXT.test(part))
}

/** acorn 节点的结构视图：只按语法树判定，不读取字符串/注释/正则的文本。 */
type AstNode = { type: string } & Record<string, unknown>

function asNode(value: unknown): AstNode | undefined {
  return value !== null && typeof value === 'object' && typeof (value as AstNode).type === 'string'
    ? value as AstNode : undefined
}

/** 迭代遍历整棵 AST，只下钻节点与节点数组，避免深递归爆栈。 */
function walkAst(root: unknown, visit: (node: AstNode) => void): void {
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push(current[i])
      continue
    }
    const node = asNode(current)
    if (!node) continue
    visit(node)
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || asNode(value)) stack.push(value)
    }
  }
}

/** 计算成员的键只有字面量（含无插值模板）才算静态，其余一律按绕过拒绝。 */
function isStaticMemberKey(node: unknown): boolean {
  const ast = asNode(node)
  if (!ast) return false
  if (ast.type === 'Literal') return true
  return ast.type === 'TemplateLiteral'
    && Array.isArray(ast['expressions']) && (ast['expressions'] as unknown[]).length === 0
}

/** 字面量键的静态值；动态键返回 undefined，不参与危险方法名判定。 */
function staticKeyText(node: unknown): string | undefined {
  const ast = asNode(node)
  if (!ast) return undefined
  if (ast.type === 'Literal') {
    const value = ast['value']
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
      ? String(value) : undefined
  }
  if (ast.type === 'TemplateLiteral' && isStaticMemberKey(ast)) {
    const quasis = ast['quasis']
    const first = Array.isArray(quasis) ? quasis[0] : undefined
    const parts = first !== null && typeof first === 'object'
      ? (first as Record<string, unknown>)['value'] : undefined
    if (parts !== null && typeof parts === 'object') {
      const text = parts as Record<string, unknown>
      return typeof text['cooked'] === 'string' ? text['cooked']
        : typeof text['raw'] === 'string' ? text['raw'] : undefined
    }
  }
  return undefined
}

/** 点号与字面量下标写法的成员名；动态下标返回 undefined。 */
function memberName(node: unknown): string | undefined {
  const ast = asNode(node)
  if (!ast || ast.type !== 'MemberExpression') return undefined
  const property = asNode(ast['property'])
  if (!property) return undefined
  if (ast['computed'] === true) return staticKeyText(property)
  return property.type === 'Identifier' && typeof property['name'] === 'string' ? property['name'] : undefined
}

/** location 本体（含 window/document.location）及其 href 才算导航目标。 */
function isLocationTarget(node: unknown): boolean {
  const ast = asNode(node)
  if (!ast) return false
  if (ast.type === 'Identifier') return ast['name'] === 'location'
  if (ast.type === 'MemberExpression') {
    const name = memberName(ast)
    if (name === 'location') return true
    if (name === 'href') return isLocationTarget(ast['object'])
  }
  return false
}

const DANGEROUS_QUERY_METHODS = new Set(['click', 'dispatchEvent', 'submit', 'requestSubmit'])
const NETWORK_GLOBALS = new Set(['fetch', 'sendBeacon', 'XMLHttpRequest', 'WebSocket'])
const LOCATION_METHODS = new Set(['assign', 'replace', 'reload'])

interface QueryGuardFindings {
  write: string | undefined
  dynamic: string | undefined
  network: string | undefined
}

/** 用 acorn AST 判定 query 函数的静态风险；解析失败按既有策略拒绝。 */
function inspectQueryFunction(fn: string): QueryGuardFindings {
  const findings: QueryGuardFindings = { write: undefined, dynamic: undefined, network: undefined }
  let root: AstNode | undefined
  try {
    root = asNode(parse('(' + fn + ')', { ecmaVersion: 'latest' }))
  } catch (error) {
    return invalid('Invalid query function: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (!root) return invalid('Invalid query function')
  walkAst(root, node => {
    if (node.type === 'MemberExpression' && node['computed'] === true && !isStaticMemberKey(node['property']))
      findings.dynamic ??= 'Computed member key must be a literal'

    if (node.type === 'CallExpression' || node.type === 'NewExpression' || node.type === 'TaggedTemplateExpression') {
      const callee = asNode(node.type === 'TaggedTemplateExpression' ? node['tag'] : node['callee'])
      const name = memberName(callee)
      if (name !== undefined && DANGEROUS_QUERY_METHODS.has(name)) findings.write ??= name + '()'
      else if (name === 'call' || name === 'apply') {
        const target = memberName(asNode(callee?.['object']))
        if (target !== undefined && DANGEROUS_QUERY_METHODS.has(target)) findings.write ??= target + '()'
      }
    }

    if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') {
      const left = asNode(node[node.type === 'UpdateExpression' ? 'argument' : 'left'])
      if (memberName(left) === 'value') findings.write ??= 'value ='
      if (isLocationTarget(left)) findings.network ??= 'navigation'
    }

    if (node.type === 'MemberExpression' && NETWORK_GLOBALS.has(memberName(node) ?? '')) findings.network ??= 'network'
    if (node.type === 'Identifier' && NETWORK_GLOBALS.has(String(node['name']))) findings.network ??= 'network'

    if (node.type === 'MemberExpression' && memberName(node) === 'open') {
      const object = asNode(node['object'])
      if (object?.type === 'Identifier' && object['name'] === 'window') findings.network ??= 'window.open'
    }

    if (node.type === 'CallExpression') {
      const callee = asNode(node['callee'])
      const name = memberName(callee)
      if (name !== undefined && LOCATION_METHODS.has(name) && isLocationTarget(callee?.['object']))
        findings.network ??= 'navigation'
    }
  })
  return findings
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
  /** 默认截图名按会话累计步号，避免两次独立脚本都生成 shot-<step>.png 而重名。 */
  private readonly steps = new Map<string, number>()
  constructor(private readonly ctx: Context, private readonly cache: SnapshotCache, private readonly files: ExecuteArtifacts,
    private readonly config: Config) {}

  release(session: string) {
    this.states.delete(session)
    this.steps.delete(session)
  }

  async run(sessionId: string, caller: BrowserCaller, code: string, timeout: number, maxOps: number, audit: ExecuteAudit, signal?: AbortSignal) {
    const browser = this.ctx.browser
    const leaseGeneration = browser.assertHeld(sessionId, caller)
    const flags = audit.flags
    const state = this.states.get(sessionId) ?? new Map<string, unknown>()
    this.states.set(sessionId, state)
    const main = sessionId
    const derived = new Map<string, string>()
    const pending = new Map<string, PopupTrigger & { token: number; capture?: import('../../browser/types.ts').ScriptDownload }>()
    let token = 0
    const bind = (sessionId: string) => {
      const generation = browser.assertHeld(sessionId, caller)
      const monitor = browser.watchScript?.(sessionId, caller)
      const page = { epoch: 0, url: '', navigated: false }
      const update = (result: { epoch: number; url: string; navigated?: boolean } & WallTextReceipt) => {
        try { validateTargetUrl(result.url) } catch {
          throw new BrowserError('Navigation destination blocked by URL policy', 'BROWSER_EXECUTE_POLICY_BLOCKED')
        }
        page.epoch = result.epoch
        page.url = result.url
        audit.visit(result.url)
        if (result.navigated) { page.navigated = true; this.cache.delete(sessionId) }
        if (/\/(login|signin|captcha)([/?#]|$)/i.test(page.url) || hasCaptchaOrLoginWall(result))
          throw new BrowserError('captcha_or_login_wall_detected: ' + page.url, 'BROWSER_EXECUTE_POLICY_BLOCKED')
      }
      const check = () => {
        if (monitor) update(monitor.check())
        if (browser.assertHeld(sessionId, caller) !== generation || this.states.get(main) !== state)
          throw new BrowserError('Lease changed', 'BROWSER_HUMAN_HOLDING')
      }
      return {check, update, page, generation, users: 0, dispose:()=>monitor?.dispose()}
    }
    const root = bind(main)
    const scopes = new Map([[main,root]])
    const assertHeld = () => {
      for (const scope of scopes.values()) scope.check()
    }
    const result = await runScript({
      code, timeout, signal, maxOps, assertHeld,
      call: async (op,args,stepSignal,log,sessionId = main) => {
        const currentStep = (this.steps.get(main) ?? 0) + 1
        this.steps.set(main, currentStep)
        audit.op(op)
        const [a,b,c] = args
        const binding = scopes.get(sessionId)
        if (!binding) throw new BrowserError('Tab unavailable','BROWSER_TAB_NOT_HELD')
        const {update} = binding
        const group = op.startsWith('network.') ? 'network' : op.startsWith('console.') ? 'console'
          : op.startsWith('popup.') || op.startsWith('tab.') ? 'tabs' : undefined
        if (group && this.config[group] === false)
          throw new BrowserError(group + ' disabled', 'BROWSER_EXECUTE_POLICY_BLOCKED')
        if (group === 'network' || group === 'console')
          return readData(browser,caller,sessionId,op,args,stepSignal,assertHeld,this.files,main,audit)
        if (op === 'screenshot' || op.startsWith('download.')) {
          const shot = op === 'screenshot'
          if (this.config[shot ? 'screenshot' : 'download'] === false)
            throw new BrowserError(op + ' disabled','BROWSER_EXECUTE_POLICY_BLOCKED')
          const opts = record(shot ? a : b)
          const save = (data: Uint8Array, mime: string, fallback: string) => {
            stepSignal.throwIfAborted()
            assertHeld()
            const name = opts['saveAs'] === undefined ? fallback : string(opts['saveAs'])
            const file = this.files.saveBytes(main,data,mime,name)
            audit.bytes += file.bytes
            return file
          }
          if (shot) {
            const result = await browser.observe({kind:'screenshot',sessionId,
              ...(opts['ref'] === undefined ? {} : {ref:string(opts['ref'])})},caller,stepSignal)
            if (result.kind !== 'screenshot') return invalid('Screenshot unavailable')
            return save(result.data,result.mediaType,'shot-'+currentStep+'.png')
          }
          if (op === 'download.begin') {
            if (pending.has(sessionId)) throw new BrowserError('Overlapping triggers','BROWSER_TAB_BUSY')
            const trigger = {token:++token,download:true}
            const capture = await browser.scriptDownload(sessionId,caller,trigger,stepSignal)
            pending.set(sessionId,Object.assign(trigger,{capture}))
            return token
          }
          const trigger = pending.get(sessionId)
          if (!trigger?.capture || trigger.token !== a) return invalid('Unknown download token')
          try {
            if (op === 'download.cancel') return
            if (!trigger.dispatched)
              throw new BrowserError('Download trigger must send input on this tab','BROWSER_INVALID_PARAMS')
            const file = await trigger.capture.result
            return save(file.bytes,file.mime,file.name)
          } finally {
            try { await trigger.capture.close() } finally {
              trigger.release?.()
              pending.delete(sessionId)
            }
          }
        }
        if (op === 'popup.begin') {
          if (pending.has(sessionId)) throw new BrowserError('Overlapping popup triggers', 'BROWSER_TAB_BUSY')
          pending.set(sessionId,{token:++token})
          return token
        }
        if (op === 'popup.await' || op === 'popup.cancel') {
          const trigger = pending.get(sessionId)
          if (!trigger || trigger.token !== a) return invalid('Unknown popup token')
          try {
            if (op === 'popup.cancel') return
            if (!trigger.dispatched || !trigger.before)
              throw new BrowserError('Popup trigger must send input on this tab', 'BROWSER_INVALID_PARAMS')
            for (;;) {
              assertHeld()
              const ids = await browser.scriptPopups(sessionId,caller,trigger.before,stepSignal)
              stepSignal.throwIfAborted()
              const child = ids.find(id=>id !== main && !derived.has(id) && !scopes.has(id))
              if (child) {
                const popup = bind(child)
                try {
                  popup.check()
                  derived.set(child,popup.generation)
                  return {sessionId:child,url:popup.page.url}
                } finally { popup.dispose() }
              }
              await delay(250,undefined,{signal:stepSignal})
            }
          } finally {
            trigger.release?.()
            pending.delete(sessionId)
          }
        }
        if (group === 'tabs') {
          const target = string(a)
          const generation = browser.assertHeld(target,caller)
          const closing = b === true || op === 'tab.closeDerived'
          if (closing && (target === main || derived.get(target) !== generation))
            throw new BrowserError('Can only close a popup from this script','BROWSER_INVALID_PARAMS')
          if (op === 'tab.enter') {
            const existing = scopes.get(target)
            const scope = existing ?? bind(target)
            try {
              assertHeld()
              if (!existing) scope.check()
            } catch (error) {
              if (!existing) scope.dispose()
              throw error
            }
            if (!existing) scopes.set(target,scope)
            scope.users++
            return
          }
          const scope = scopes.get(target)
          if (!scope || !scope.users) return invalid('Tab scope expired')
          if (--scope.users === 0 && target !== main) {
            scope.dispose()
            scopes.delete(target)
          }
          if (closing) {
            if (scope.users) return invalid('Tab is still in use')
            derived.delete(target)
            await browser.tabs({kind:'close',sessionId:target},caller,stepSignal)
          }
          return
        }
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
          const name = string(a)
          if (c !== undefined && c !== 'csv' && c !== 'text' && c !== 'json') return invalid('Invalid format')
          const file = this.files.save(main, c ?? 'json', b, name)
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
          rememberBrowserSnapshot(this.cache, snap)
          return { epoch: snap.epoch, refs: snap.refs, text: snap.outline }
        }
        if (op === 'query') {
          const fn = string(a)
          const findings = inspectQueryFunction(fn)
          if (findings.dynamic)
            throw new BrowserError(findings.dynamic + ' in query blocked', 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED')
          if (findings.write) {
            if (this.config.staticGuard === 'warn') flags.add('static_write_bypass_hint')
            else throw new BrowserError(findings.write + ' blocked. Use ops.click, ops.fill or ops.press.', 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED')
          }
          if (findings.network)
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
            params: { expression: wrapExecuteFunctionBody(body, { timeoutMs, marker: createExecuteMarker() }) } }, caller, stepSignal, pending.get(sessionId))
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
          },caller,stepSignal,pending.get(sessionId))
          assertHeld()
          update(raw)
          args[1] = { ...record(b), ref: string(unwrapExecuteEnvelope(raw.value).value) }
        }
        const outcome = await browser.mutate(mutation(sessionId,op,args), caller, stepSignal, pending.get(sessionId))
        assertHeld()
        update(outcome)
        if (outcome.snapshot) rememberBrowserSnapshot(this.cache, outcome.snapshot)
        if (outcome.satisfied === false) return invalid('Wait condition not met')
        return { epoch: outcome.epoch, navigated: outcome.navigated }
      },
    }).finally(async () => {
      try {
        await Promise.allSettled([...pending.values()].map(async trigger => {
          try { await trigger.capture?.close() } finally { trigger.release?.() }
        }))
      } finally {
        for (const scope of scopes.values()) scope.dispose()
      }
    })
    const {page} = root
    for (const flag of result.audit_flags) flags.add(flag)
    return { ...result, ...page, audit_flags: [...flags], leaseGeneration }
  }
}
