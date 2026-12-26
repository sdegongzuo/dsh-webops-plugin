import type { Context } from '@deepseek-ai/cordis'
import { parse } from 'acorn'
import type { PopupTrigger } from '../../browser/index.ts'
import { BrowserError, type BrowserCaller, type BrowserKeyModifier, type BrowserMutationRequest } from '../../browser/types.ts'
import { MAX_COMPOSE_STEPS, planComposition } from '../../browser/compose.ts'
import { isChallengePage } from '../../browser/challenge.ts'
import { rememberBrowserSnapshot } from '../snapshot-output.ts'
import type { SnapshotCache } from '../snapshot-cache.ts'
import type { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { compileFailure, createExecuteMarker, unwrapExecuteEnvelope, wrapExecuteFunctionBody } from '../tools/execute-script.ts'
import type { Config } from '../config.ts'
import { validateTargetUrl } from '../../browser-cdp/url-policy.ts'
import { validateFetchCache, validateFetchUrls } from '../../browser/fetch-types.ts'
import { EXECUTE_RESULT_MAX_CHARS } from '../../browser/execute-limits.ts'
import type { BrowserFetchResult } from '../../browser/types.ts'
import type { ExecuteAudit } from './audit.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { readData } from './data.ts'
import { runScript } from './run.ts'

function invalid(message: string): never {
  throw new BrowserError(message, 'BROWSER_EXECUTE_SCRIPT_ERROR', {
    dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
  })
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : invalid('Expected a string argument')
}
// 进度随错误回执返回，不能把整批网页正文重复塞进错误消息。
function recoveryBatch(batch: BrowserFetchResult): BrowserFetchResult {
  const pages = batch.pages.map(page => ({
    url: page.url, ok: page.ok, status: page.status, transport_used: page.transport_used,
    ...page.finalUrl === undefined ? {} : { finalUrl: page.finalUrl },
    content_len: page.content_len, timings_ms: page.timings_ms, errorCode: page.errorCode,
    error: page.error?.slice(0, 300),
  }))
  return { ...batch, pages } as BrowserFetchResult
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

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
  const candidates = [outline, text, snapshot?.outline, ...nested, ...(typeof value === 'string' ? [value] : [])]
  const body = candidates.filter((part): part is string => typeof part === 'string').join('\n')
  return isChallengePage({ title: typeof title === 'string' ? title : undefined, text: body })
}

type AstNode = { type: string } & Record<string, unknown>

function asNode(value: unknown): AstNode | undefined {
  return value !== null && typeof value === 'object' && typeof (value as AstNode).type === 'string'
    ? value as AstNode : undefined
}

type QueryScope = { parent: QueryScope | undefined; bindings: Map<string, boolean> }

function patternNames(pattern: unknown, names: string[]): void {
  const node = asNode(pattern)
  if (!node) return
  if (node.type === 'Identifier') {
    if (typeof node['name'] === 'string') names.push(node['name'])
  } else if (node.type === 'AssignmentPattern') {
    patternNames(node['left'], names)
  } else if (node.type === 'RestElement') {
    patternNames(node['argument'], names)
  } else if (node.type === 'ArrayPattern') {
    const elements = node['elements']
    if (Array.isArray(elements)) for (const element of elements) patternNames(element, names)
  } else if (node.type === 'ObjectPattern') {
    const properties = node['properties']
    if (Array.isArray(properties)) for (const property of properties) {
      const prop = asNode(property)
      if (prop) patternNames(prop.type === 'RestElement' ? prop['argument'] : prop['value'], names)
    }
  }
}

function bindPattern(scope: QueryScope, pattern: unknown, plainLiteral: boolean): void {
  const names: string[] = []
  patternNames(pattern, names)
  for (const name of names) scope.bindings.set(name, plainLiteral)
}

const LOCAL_VALUE_CONSTRUCTORS = new Set([
  'Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array',
  'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'ArrayBuffer', 'DataView', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp',
  'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder',
])

function isNullProtoObjectCreate(node: unknown): boolean {
  const ast = asNode(node)
  if (ast?.type !== 'CallExpression') return false
  const callee = asNode(ast['callee'])
  if (callee?.type !== 'MemberExpression') return false
  const object = asNode(callee['object'])
  const property = memberName(callee)
  if (object?.type !== 'Identifier' || object['name'] !== 'Object' || property !== 'create') return false
  const args = ast['arguments']
  if (!Array.isArray(args) || args.length !== 1) return false
  const arg = asNode(args[0])
  return arg?.type === 'Literal' && arg['value'] === null
}

function isPlainLocalInit(node: unknown): boolean {
  const ast = asNode(node)
  if (isNullProtoObjectCreate(ast)) return true
  if (ast?.type === 'ObjectExpression' || ast?.type === 'ArrayExpression') return true
  if (ast?.type !== 'NewExpression') return false
  const callee = asNode(ast['callee'])
  return callee?.type === 'Identifier' && typeof callee['name'] === 'string'
    && LOCAL_VALUE_CONSTRUCTORS.has(callee['name'])
}

function isPlainLocalBinding(decl: AstNode, reassigned: ReadonlySet<string>): boolean {
  const id = asNode(decl['id'])
  if (id?.type !== 'Identifier' || typeof id['name'] !== 'string') return false
  return !reassigned.has(id['name']) && isPlainLocalInit(decl['init'])
}

function collectReassignedNames(root: unknown): Set<string> {
  const names = new Set<string>()
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item)
      continue
    }
    const node = asNode(current)
    if (!node) continue
    if (node.type === 'AssignmentExpression') {
      const left = asNode(node['left'])
      if (left?.type === 'Identifier' || left?.type === 'ArrayPattern' || left?.type === 'ObjectPattern') {
        const collected: string[] = []
        patternNames(left, collected)
        for (const name of collected) names.add(name)
      }
    } else if (node.type === 'UpdateExpression') {
      const argument = asNode(node['argument'])
      if (argument?.type === 'Identifier' && typeof argument['name'] === 'string') names.add(argument['name'])
    } else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const left = asNode(node['left'])
      if (left?.type === 'VariableDeclaration') {
        const declarations = left['declarations']
        if (Array.isArray(declarations)) for (const raw of declarations) {
          const declaration = asNode(raw)
          if (!declaration) continue
          const collected: string[] = []
          patternNames(declaration['id'], collected)
          for (const name of collected) names.add(name)
        }
      } else if (left) {
        const collected: string[] = []
        patternNames(left, collected)
        for (const name of collected) names.add(name)
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || asNode(value)) stack.push(value)
    }
  }
  return names
}

function collectNullProtoAccumulatorParams(root: unknown, reassigned: ReadonlySet<string>): Map<AstNode, string> {
  const params = new Map<AstNode, string>()
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item)
      continue
    }
    const node = asNode(current)
    if (!node) continue
    if (node.type === 'CallExpression') {
      const callee = asNode(node['callee'])
      const args = node['arguments']
      const method = callee?.type === 'MemberExpression' ? memberName(callee) : undefined
      if ((method === 'reduce' || method === 'reduceRight') && Array.isArray(args) && args.length >= 2 && isNullProtoObjectCreate(args[1])) {
        const callback = asNode(args[0])
        if (callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression') {
          const callbackParams = callback['params']
          const first = Array.isArray(callbackParams) ? asNode(callbackParams[0]) : undefined
          if (first?.type === 'Identifier' && typeof first['name'] === 'string' && !reassigned.has(first['name']))
            params.set(callback, first['name'])
        }
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || asNode(value)) stack.push(value)
    }
  }
  return params
}

function declareLexical(scope: QueryScope, statements: unknown, reassigned: ReadonlySet<string>): void {
  if (!Array.isArray(statements)) return
  for (const raw of statements) {
    const stmt = asNode(raw)
    if (!stmt) continue
    if (stmt.type === 'VariableDeclaration' && stmt['kind'] !== 'var') {
      const declarations = stmt['declarations']
      if (!Array.isArray(declarations)) continue
      for (const rawDecl of declarations) {
        const decl = asNode(rawDecl)
        if (!decl) continue
        bindPattern(scope, decl['id'], isPlainLocalBinding(decl, reassigned))
      }
    } else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
      const id = asNode(stmt['id'])
      if (id?.type === 'Identifier' && typeof id['name'] === 'string') scope.bindings.set(id['name'], false)
    }
  }
}

function collectVarBindings(root: unknown, scope: QueryScope, reassigned: ReadonlySet<string>): void {
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item)
      continue
    }
    const node = asNode(current)
    if (!node) continue
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
      || node.type === 'FunctionDeclaration' || node.type === 'ClassExpression' || node.type === 'ClassDeclaration') continue
    if (node.type === 'VariableDeclaration' && node['kind'] === 'var') {
      const declarations = node['declarations']
      if (Array.isArray(declarations)) for (const rawDecl of declarations) {
        const decl = asNode(rawDecl)
        if (decl) bindPattern(scope, decl['id'], isPlainLocalBinding(decl, reassigned))
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || asNode(value)) stack.push(value)
    }
  }
}

function scopeForNode(node: AstNode, parent: QueryScope | undefined, reassigned: ReadonlySet<string>, accumulators: ReadonlyMap<AstNode, string>): QueryScope | undefined {
  let scope: QueryScope | undefined
  const child = (): QueryScope => {
    scope ??= { parent, bindings: new Map() }
    return scope
  }
  switch (node.type) {
    case 'Program':
      collectVarBindings(node['body'], child(), reassigned)
      declareLexical(child(), node['body'], reassigned)
      return scope
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'FunctionDeclaration': {
      if (node.type === 'FunctionExpression' && node['id']) bindPattern(child(), node['id'], false)
      const params = node['params']
      if (Array.isArray(params)) for (const param of params) bindPattern(child(), param, false)
      const accumulator = accumulators.get(node)
      if (accumulator !== undefined) child().bindings.set(accumulator, true)
      collectVarBindings(node['body'], child(), reassigned)
      return scope
    }
    case 'BlockStatement':
    case 'StaticBlock':
      declareLexical(child(), node['body'], reassigned)
      return scope
    case 'ForStatement': {
      const init = asNode(node['init'])
      if (init?.type !== 'VariableDeclaration' || init['kind'] === 'var') return undefined
      declareLexical(child(), [init], reassigned)
      return scope
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      const left = asNode(node['left'])
      if (left?.type !== 'VariableDeclaration' || left['kind'] === 'var') return undefined
      declareLexical(child(), [left], reassigned)
      return scope
    }
    case 'CatchClause':
      if (!node['param']) return undefined
      bindPattern(child(), node['param'], false)
      return scope
    case 'SwitchStatement': {
      const cases = node['cases']
      if (Array.isArray(cases)) for (const rawCase of cases) {
        const item = asNode(rawCase)
        if (item) declareLexical(child(), item['consequent'], reassigned)
      }
      return scope
    }
    default:
      return undefined
  }
}

function walkQueryAst(root: AstNode, visit: (node: AstNode, scope: QueryScope | undefined) => void): void {
  const reassigned = collectReassignedNames(root)
  const accumulators = collectNullProtoAccumulatorParams(root, reassigned)
  const stack: { value: unknown; scope: QueryScope | undefined }[] = [{ value: root, scope: undefined }]
  while (stack.length > 0) {
    const frame = stack.pop()!
    const current = frame.value
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push({ value: current[i], scope: frame.scope })
      continue
    }
    const node = asNode(current)
    if (!node) continue
    const scope = scopeForNode(node, frame.scope, reassigned, accumulators) ?? frame.scope
    visit(node, scope)
    for (const value of Object.values(node)) {
      if (Array.isArray(value) || asNode(value)) stack.push({ value, scope })
    }
  }
}

function collectWriteTargets(pattern: unknown, out: AstNode[]): void {
  const node = asNode(pattern)
  if (!node) return
  if (node.type === 'MemberExpression') { out.push(node); return }
  if (node.type === 'AssignmentPattern') { collectWriteTargets(node['left'], out); return }
  if (node.type === 'RestElement') { collectWriteTargets(node['argument'], out); return }
  if (node.type === 'ArrayPattern') {
    const elements = node['elements']
    if (Array.isArray(elements)) for (const element of elements) collectWriteTargets(element, out)
    return
  }
  if (node.type === 'ObjectPattern') {
    const properties = node['properties']
    if (Array.isArray(properties)) for (const property of properties) {
      const prop = asNode(property)
      if (prop) collectWriteTargets(prop.type === 'RestElement' ? prop['argument'] : prop['value'], out)
    }
  }
}

function rootIdentifier(node: unknown): string | undefined {
  let current = asNode(node)
  for (;;) {
    if (!current) return undefined
    if (current.type === 'Identifier') return typeof current['name'] === 'string' ? current['name'] : undefined
    if (current.type === 'MemberExpression') { current = asNode(current['object']); continue }
    if (current.type === 'ChainExpression' || current.type === 'ParenthesizedExpression') { current = asNode(current['expression']); continue }
    if (current.type === 'CallExpression') { current = asNode(current['callee']); continue }
    if (current.type === 'TaggedTemplateExpression') { current = asNode(current['tag']); continue }
    return undefined
  }
}

function isStaticMemberKey(node: unknown): boolean {
  const ast = asNode(node)
  if (!ast) return false
  if (ast.type === 'Literal') return true
  return ast.type === 'TemplateLiteral'
    && Array.isArray(ast['expressions']) && (ast['expressions'] as unknown[]).length === 0
}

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

function memberName(node: unknown): string | undefined {
  const ast = asNode(node)
  if (!ast || ast.type !== 'MemberExpression') return undefined
  const property = asNode(ast['property'])
  if (!property) return undefined
  if (ast['computed'] === true) return staticKeyText(property)
  return property.type === 'Identifier' && typeof property['name'] === 'string' ? property['name'] : undefined
}

function hasDangerousStaticMember(node: unknown): boolean {
  let current = asNode(node)
  while (current?.type === 'MemberExpression') {
    const name = memberName(current)
    if (name === '__proto__' || name === 'prototype' || name === 'constructor') return true
    current = asNode(current['object'])
  }
  return false
}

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

function inspectQueryFunction(fn: string): QueryGuardFindings {
  const findings: QueryGuardFindings = { write: undefined, dynamic: undefined, network: undefined }
  let root: AstNode | undefined
  try {
    root = asNode(parse('(' + fn + ')', { ecmaVersion: 'latest' }))
  } catch (error) {
    return invalid('Invalid query function: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (!root) return invalid('Invalid query function')
  const callTargets = new Set<AstNode>()
  const writeTargets = new Set<AstNode>()
  const isDynamicMember = (node: AstNode | undefined): node is AstNode =>
    node?.type === 'MemberExpression' && node['computed'] === true && !isStaticMemberKey(node['property'])
  const isLocalLiteralObject = (object: unknown, scope: QueryScope | undefined): boolean => {
    const ast = asNode(object)
    if (ast?.type !== 'Identifier' || typeof ast['name'] !== 'string') return false
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(ast['name'])) return current.bindings.get(ast['name']) === true
    }
    return false
  }
  const inspectWriteTargets = (pattern: unknown, scope: QueryScope | undefined): void => {
    const targets: AstNode[] = []
    collectWriteTargets(pattern, targets)
    for (const target of targets) {
      writeTargets.add(target)
      if (hasDangerousStaticMember(target)) findings.write ??= 'Prototype chain write'
      else if (memberName(target) === 'value') findings.write ??= 'value ='
      else if (isDynamicMember(target) && !isLocalLiteralObject(target['object'], scope))
        findings.write ??= 'Dynamic member assignment'
      if (isLocationTarget(target)) findings.network ??= 'navigation'
    }
  }
  walkQueryAst(root, (node, scope) => {
    if (node.type === 'CallExpression' || node.type === 'NewExpression' || node.type === 'TaggedTemplateExpression') {
      const callee = asNode(node.type === 'TaggedTemplateExpression' ? node['tag'] : node['callee'])
      if (isDynamicMember(callee)) {
        findings.write ??= 'Dynamic method call'
        callTargets.add(callee)
      } else {
        const name = memberName(callee)
        if (name !== undefined && DANGEROUS_QUERY_METHODS.has(name)) findings.write ??= name + '()'
        else if (name === 'call' || name === 'apply' || name === 'bind') {
          const receiver = asNode(callee?.['object'])
          const target = memberName(receiver)
          if (target !== undefined && DANGEROUS_QUERY_METHODS.has(target)) findings.write ??= target + '()'
          else if (isDynamicMember(receiver)) {
            findings.write ??= 'Dynamic method call'
            callTargets.add(receiver)
          }
        }
      }
    }

    if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') {
      const left = asNode(node[node.type === 'UpdateExpression' ? 'argument' : 'left'])
      if (left) {
        inspectWriteTargets(left, scope)
        if (isLocationTarget(left)) findings.network ??= 'navigation'
      }
    }
    if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const left = asNode(node['left'])
      if (left && left.type !== 'VariableDeclaration') inspectWriteTargets(left, scope)
    }

    if (isDynamicMember(node) && !callTargets.has(node) && !writeTargets.has(node)) {
      const rootName = rootIdentifier(node)
      if (rootName === 'document' || rootName === 'window')
        findings.dynamic ??= 'Computed member key on document/window must be a literal'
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

function scriptPostOptions(raw: unknown): Pick<Extract<BrowserMutationRequest, { kind: 'hover' }>, 'observe' | 'waitText' | 'timeoutMs' | 'observeRef'> {
  const opts = record(raw)
  const out: { observe?: boolean; waitText?: string; timeoutMs?: number; observeRef?: string } = {}
  if (opts['observe'] === true) out.observe = true
  if (typeof opts['waitText'] === 'string') out.waitText = opts['waitText']
  if (typeof opts['timeoutMs'] === 'number') out.timeoutMs = opts['timeoutMs']
  if (typeof opts['regionRef'] === 'string') out.observeRef = opts['regionRef']
  return out
}

function scriptDuration(opts: Record<string, unknown>, label: string): number | undefined {
  if (opts['durationMs'] === undefined) return undefined
  const value = Number(opts['durationMs'])
  if (!Number.isFinite(value) || value < 0 || value > 30000) return invalid('Invalid ' + label + ' durationMs')
  return value
}

function mutation(sessionId: string, op: string, [a,b,c]: unknown[]): BrowserMutationRequest {
  const opts = record(a)
  const wait = record(b)['waitText']
  const waitText = wait === undefined ? {} : { waitText: string(wait) }
  switch (op) {
    case 'click': return { kind: 'click', sessionId, ref: string(a), ...waitText }
    case 'fill': return { kind: 'fill', sessionId, ref: string(a), value: string(b) }
    case 'compose': {
      const o = record(c)
      const steps = o['steps']
      const cancel = o['cancel']
      if (cancel !== undefined && typeof cancel !== 'boolean') return invalid('Invalid compose cancel')
      const validSteps = steps === undefined || (Array.isArray(steps) && steps.length > 0 && steps.length <= MAX_COMPOSE_STEPS
        && steps.every(step => typeof step === 'string' && step.length > 0))
      if (!validSteps) return invalid('Invalid compose steps')
      const hasSteps = Array.isArray(steps) && steps.length > 0
      const value = cancel === true && hasSteps && (b === undefined || b === '')
        ? ((steps as string[])[(steps as string[]).length - 1] ?? '')
        : string(b)
      if (value.length === 0) return invalid('compose needs a non-empty value')
      const plan = planComposition(value, {
        ...(steps !== undefined ? { steps: steps as readonly string[] } : {}),
        ...(cancel === true ? { cancel: true } : {}),
      })
      if (!plan.ok) return invalid(plan.error === 'invalid-steps' ? 'Invalid compose steps' : 'compose steps plus final value exceed 32 candidates')
      return {
        kind: 'compose', sessionId, ref: string(a), value,
        ...(steps !== undefined ? { steps: steps as string[] } : {}),
        ...(cancel === true ? { cancel: true } : {}),
        ...scriptPostOptions(c),
      }
    }
    case 'hover': return { kind: 'hover', sessionId, ref: string(a), ...scriptPostOptions(b) }
    case 'drag': {
      const o = record(b)
      const duration = scriptDuration(o, 'drag')
      if (duration !== undefined) return invalid('drag does not accept durationMs')
      return {
        kind: 'drag', sessionId, ref: string(a),
        ...(typeof o['toRef'] === 'string' ? { toRef: o['toRef'] } : {}),
        ...(typeof o['deltaX'] === 'number' ? { deltaX: o['deltaX'] } : {}),
        ...(typeof o['deltaY'] === 'number' ? { deltaY: o['deltaY'] } : {}),
        ...(typeof o['fromX'] === 'number' ? { fromX: o['fromX'] } : {}),
        ...(typeof o['fromY'] === 'number' ? { fromY: o['fromY'] } : {}),
        ...(typeof o['toX'] === 'number' ? { toX: o['toX'] } : {}),
        ...(typeof o['toY'] === 'number' ? { toY: o['toY'] } : {}),
        ...scriptPostOptions(o),
      }
    }
    case 'hold': {
      const o = record(b)
      const durationMs = scriptDuration(o, 'hold')
      return { kind: 'hold', sessionId, ref: string(a), ...(durationMs !== undefined ? { durationMs } : {}), ...scriptPostOptions(o) }
    }
    case 'tap':
    case 'longPress':
    case 'swipe': {
      const o = record(b)
      const durationMs = scriptDuration(o, op)
      return {
        kind: 'touch', sessionId, ref: string(a),
        action: op === 'tap' ? 'tap' : op === 'longPress' ? 'long_press' : 'swipe',
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(typeof o['toRef'] === 'string' ? { toRef: o['toRef'] } : {}),
        ...(typeof o['deltaX'] === 'number' ? { deltaX: o['deltaX'] } : {}),
        ...(typeof o['deltaY'] === 'number' ? { deltaY: o['deltaY'] } : {}),
        ...(typeof o['fromX'] === 'number' ? { fromX: o['fromX'] } : {}),
        ...(typeof o['fromY'] === 'number' ? { fromY: o['fromY'] } : {}),
        ...(typeof o['toX'] === 'number' ? { toX: o['toX'] } : {}),
        ...(typeof o['toY'] === 'number' ? { toY: o['toY'] } : {}),
        ...scriptPostOptions(o),
      }
    }
    case 'press': {
      const rawMods = record(b)['modifiers']
      let modifiers: BrowserKeyModifier[] | undefined
      if (rawMods !== undefined) {
        const valid = ['Alt', 'Control', 'Meta', 'Shift']
        if (!Array.isArray(rawMods)) return invalid('modifiers must be an array')
        const seen = new Set<string>()
        modifiers = []
        for (const item of rawMods) {
          if (typeof item !== 'string' || !valid.includes(item)) return invalid('Invalid modifier: ' + String(item))
          if (seen.has(item)) return invalid('Duplicate modifier: ' + item)
          seen.add(item)
          modifiers.push(item as BrowserKeyModifier)
        }
      }
      return {
        kind: 'press',
        sessionId,
        ref: string(record(b)['ref']),
        key: string(a),
        ...(modifiers !== undefined && modifiers.length > 0 ? { modifiers } : {}),
        ...waitText,
      }
    }
    case 'scroll': {
      const amount = Number(opts['amount'] ?? 600)
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10000) return invalid('Invalid scroll amount')
      return { kind: 'scroll', sessionId, deltaY: opts['direction'] === 'up' ? -amount : amount,
        ...(opts['ref'] ? { ref: string(opts['ref']) } : {}) }
    }
    case 'wait': {
      const durationKeys = ['ms','time_ms','timeMs'].filter(key => opts[key] !== undefined)
      if (durationKeys.length > 1) return invalid('Specify only one wait duration: ms, time_ms or timeMs')
      const durationKey = durationKeys[0]
      if (['ms','time_ms','timeMs','text','goneRef','stableMs'].filter(key => opts[key] !== undefined).length !== 1)
        return invalid('Specify one wait condition: ms/time_ms/timeMs, text, goneRef or stableMs')
      if (durationKey !== undefined) {
        const timeMs = Number(opts[durationKey])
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

// 单次与单轮脚本累计读取 result_id 缓存值的 UTF-8 字节上限，避免多个大缓存一次性灌入 64 MiB 老生代 Worker。
const RESULT_REF_READ_MAX_BYTES = 1_000_000
const RESULT_REF_TOTAL_READ_MAX_BYTES = 2_000_000

export type ScriptResultResolver = (ref: {
  readonly sessionId: string
  readonly ownerId: string
  readonly leaseGeneration: string
  readonly resultId: string
}) => { readonly text: string }

function resultRefId(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return invalid('ops.state.get expects a string key or { result_id: string }')
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const raw = record['result_id']
  if (keys.length !== 1 || keys[0] !== 'result_id' || typeof raw !== 'string' || raw.length === 0 || raw.trim() !== raw)
    return invalid('ops.state.get expects a string key or { result_id: string }')
  return raw
}

export class ScriptSessions {
  private readonly states = new Map<string, Map<string, unknown>>()
  private readonly steps = new Map<string, number>()
  constructor(private readonly ctx: Context, private readonly cache: SnapshotCache, private readonly files: ExecuteArtifacts,
    private readonly config: Config, private readonly resolveResult?: ScriptResultResolver) {}

  release(session: string) {
    this.states.delete(session)
    this.steps.delete(session)
  }

  async run(sessionId: string, caller: BrowserCaller, code: string, timeout: number, maxOps: number, audit: ExecuteAudit, signal?: AbortSignal,
    onProgress?: (progress: { readonly checkpoint?: unknown }) => void,
    options?: { readonly allowedOps?: readonly string[]; readonly artifactSessionId?: string }) {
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
    const fetchBatchPrefix = `script:${sessionId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
    let fetchSeq = 0
    let resultRefReadBytes = 0
    let sawBackgroundTabFetch = false
    let queryTabUrl: string | undefined
    const assertHeld = () => {
      for (const scope of scopes.values()) scope.check()
    }
    const artifactBucket = options?.artifactSessionId ?? main
    const result = await runScript({
      code, timeout, signal, maxOps, assertHeld,
      onProgress: progress => onProgress?.({ checkpoint: progress.checkpoint }),
      call: async (op,args,stepSignal,log,sessionId = main,markDispatched = () => {},markProgress = () => {}) => {
        if (options?.allowedOps !== undefined && !options.allowedOps.includes(op)) {
          invalid('Without session_id, mode="script" only supports ops.fetch, ops.saveArtifact and ops.state.get/set/delete; received ops.' + op + '. Pass session_id for tab/DOM operations. Completed earlier steps in this script are not rolled back.')
        }
        const currentStep = (this.steps.get(main) ?? 0) + 1
        this.steps.set(main, currentStep)
        audit.op(op)
        const [a,b,c,d] = args
        const binding = scopes.get(sessionId)
        if (!binding) throw new BrowserError('Tab unavailable','BROWSER_TAB_NOT_HELD')
        const {update} = binding
        const group = op.startsWith('network.') ? 'network' : op.startsWith('console.') ? 'console'
          : op.startsWith('popup.') || op.startsWith('tab.') ? 'tabs' : undefined
        if (op === 'fetch') {
          const urlsInput = typeof a === 'string' ? [a] : Array.isArray(a) ? a.map(value => string(value)) : invalid('ops.fetch expects a URL string or an array of URL strings')
          if (urlsInput.length === 0) return invalid('ops.fetch expects at least 1 URL')
          if (urlsInput.length > 50) return invalid('ops.fetch accepts at most 50 URLs per call; split larger lists into batches of 50 (each call costs 1 op) instead of per-URL navigate/query loops')
          const opts = record(b)
          let headers: Record<string, string> | undefined
          if (opts['headers'] !== undefined) {
            const rawHeaders = record(opts['headers'])
            headers = {}
            for (const [key, value] of Object.entries(rawHeaders)) {
              if (typeof value !== 'string') return invalid('ops.fetch headers must map header names to strings')
              headers[key] = value
            }
          }
          const transport = opts['transport']
          if (transport !== undefined && transport !== 'auto' && transport !== 'fetch' && transport !== 'tab')
            return invalid('ops.fetch transport must be auto, fetch or tab')
          const readySelector = opts['readySelector']
          if (readySelector !== undefined && typeof readySelector !== 'string')
            return invalid('ops.fetch readySelector must be a string')
          const readyText = opts['readyText']
          if (readyText !== undefined && typeof readyText !== 'string')
            return invalid('ops.fetch readyText must be a string')
          const rawEgress = opts['egress']
          if (rawEgress !== undefined && (typeof rawEgress !== 'string' || rawEgress.trim() === ''))
            return invalid('ops.fetch egress must be a non-empty string')
          const egress = typeof rawEgress === 'string' ? rawEgress.trim() : undefined
          const cache = validateFetchCache(opts['cache'])
          const positive = (name: string): number | undefined => {
            const value = opts[name]
            if (value === undefined) return undefined
            if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return invalid(`ops.fetch ${name} must be a positive number`)
            return value
          }
          const maxBytes = positive('maxBytes')
          const timeoutMs = positive('timeoutMs')
          const concurrency = positive('concurrency')
          let urls: string[]
          try { urls = validateFetchUrls(urlsInput) } catch (error) {
            if (error instanceof BrowserError && error.code === 'BROWSER_URL_BLOCKED')
              throw new BrowserError(error.message, 'BROWSER_EXECUTE_POLICY_BLOCKED')
            throw error
          }
          for (const url of urls) {
            try { validateTargetUrl(url) } catch {
              throw new BrowserError('Fetch URL blocked by URL policy: ' + url, 'BROWSER_EXECUTE_POLICY_BLOCKED')
            }
          }
          const fetched = await browser.fetch({
            sessionId, urls,
            ...(headers !== undefined ? { headers } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(concurrency !== undefined ? { concurrency } : {}),
            ...(transport !== undefined ? { transport: transport as 'auto' | 'fetch' | 'tab' } : {}),
            ...(cache !== undefined ? { cache } : {}),
            ...(egress !== undefined ? { egress } : {}),
            ...(readySelector !== undefined ? { readySelector } : {}),
            ...(readyText !== undefined ? { readyText } : {}),
            batchId: `${fetchBatchPrefix}:${++fetchSeq}`,
            onDispatch: markDispatched,
            onProgress: result => markProgress(recoveryBatch(result)),
          }, caller, stepSignal)
          assertHeld()
          if (fetched.transport_used === 'tab' || fetched.transport_used === 'mixed'
            || fetched.pages.some(page => page.transport_used === 'tab' || page.transport_used === 'tab_escalated'))
            sawBackgroundTabFetch = true
          return fetched
        }
        if (group && this.config[group] === false)
          throw new BrowserError(group + ' disabled', 'BROWSER_EXECUTE_POLICY_BLOCKED')
        if (group === 'network' || group === 'console') {
          markDispatched()
          return readData(browser,caller,sessionId,op,args,stepSignal,assertHeld,this.files,artifactBucket,audit)
        }
        if (op === 'screenshot' || op.startsWith('download.')) {
          const shot = op === 'screenshot'
          if (this.config[shot ? 'screenshot' : 'download'] === false)
            throw new BrowserError(op + ' disabled','BROWSER_EXECUTE_POLICY_BLOCKED')
          const opts = record(shot ? a : b)
          const save = (data: Uint8Array, mime: string, fallback: string) => {
            stepSignal.throwIfAborted()
            assertHeld()
            const name = opts['saveAs'] === undefined ? fallback : string(opts['saveAs'])
            const file = this.files.saveBytes(artifactBucket,data,mime,name)
            audit.bytes += file.bytes
            return file
          }
          if (shot) {
            markDispatched()
            const result = await browser.observe({kind:'screenshot',sessionId,
              ...(opts['ref'] === undefined ? {} : {ref:string(opts['ref'])})},caller,stepSignal)
            if (result.kind !== 'screenshot') return invalid('Screenshot unavailable')
            return save(result.data,result.mediaType,'shot-'+currentStep+'.png')
          }
          if (op === 'download.begin') {
            if (pending.has(sessionId)) throw new BrowserError('Overlapping triggers','BROWSER_TAB_BUSY')
            const trigger = {token:++token,download:true}
            markDispatched()
            const capture = await browser.scriptDownload(sessionId,caller,trigger,stepSignal)
            pending.set(sessionId,Object.assign(trigger,{capture}))
            return token
          }
          const trigger = pending.get(sessionId)
          if (!trigger?.capture || trigger.token !== a) return invalid('Unknown download token')
          const cancelOnAbort = () => { void trigger.capture?.close() }
          stepSignal.addEventListener('abort', cancelOnAbort, { once: true })
          try {
            if (op === 'download.cancel') return
            if (!trigger.dispatched)
              throw new BrowserError('Download trigger must send input on this tab','BROWSER_INVALID_PARAMS')
            if (stepSignal.aborted) cancelOnAbort()
            const file = await trigger.capture.result
            return save(file.bytes,file.mime,file.name)
          } finally {
            stepSignal.removeEventListener('abort', cancelOnAbort)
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
            markDispatched()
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
            markDispatched()
            await browser.tabs({kind:'close',sessionId:target},caller,stepSignal)
          }
          return
        }
        const configKey = op === 'hover' ? 'hover' : op === 'drag' ? 'drag' : op === 'hold' ? 'hold'
          : op === 'compose' ? 'compose' : ['tap','longPress','swipe'].includes(op) ? 'touch' : op
        if (['navigate','snapshot','click','fill','press','scroll','wait','hover','drag','hold','compose','tap','longPress','swipe'].includes(op)
          && this.config[configKey as keyof Config] === false)
          throw new BrowserError(configKey + ' disabled by configuration', 'BROWSER_EXECUTE_POLICY_BLOCKED')
        if (op === 'navigate') {
          const req = typeof a === 'string' ? { url: a } : record(a)
          const rawUrl = req['url']
          const rawHistory = req['history']
          const hasUrl = rawUrl !== undefined
          const hasHistory = rawHistory !== undefined
          if (hasUrl === hasHistory)
            return invalid('ops.navigate requires exactly one of url or history')
          let navReq: import('../../browser/types.ts').BrowserNavigateRequest
          if (hasUrl) {
            const url = string(rawUrl).trim()
            try { validateTargetUrl(url) } catch {
              throw new BrowserError('Navigation destination blocked by URL policy', 'BROWSER_EXECUTE_POLICY_BLOCKED')
            }
            if (/\/(login|signin|captcha)([/?#]|$)/i.test(url))
              throw new BrowserError('captcha_or_login_wall_detected: ' + url, 'BROWSER_EXECUTE_POLICY_BLOCKED')
            navReq = { sessionId, url }
          } else {
            const history = string(rawHistory)
            if (history !== 'back' && history !== 'forward' && history !== 'reload')
              return invalid('ops.navigate history must be back, forward or reload')
            navReq = { sessionId, history }
          }
          markDispatched()
          const session = await browser.navigate(navReq, caller, stepSignal)
          assertHeld()
          update({ epoch: session.epoch, url: session.url, title: session.title, navigated: true })
          return { epoch: session.epoch, url: session.url, title: session.title, navigated: true }
        }
        if (op === 'state.get') {
          if (typeof a === 'string') return state.get(a)
          const resultId = resultRefId(a)
          assertHeld()
          if (!this.resolveResult)
            throw new BrowserError('execute_state=not_started. This result_id lookup is unavailable in the current execution context.', 'BROWSER_EXECUTE_RESULT_EXPIRED')
          const { text } = this.resolveResult({ sessionId: main, ownerId: caller.ownerId, leaseGeneration: root.generation, resultId })
          const rawBytes = Buffer.byteLength(text, 'utf8')
          const overLimit = () => new BrowserError(
            `Result reference read exceeded budget (bytes=${rawBytes}, max_single=${RESULT_REF_READ_MAX_BYTES}, max_total=${RESULT_REF_TOTAL_READ_MAX_BYTES}, max_chars=${EXECUTE_RESULT_MAX_CHARS}). Project first with webpage_execute({ session_id: ${JSON.stringify(main)}, result_id: ${JSON.stringify(resultId)}, code: "..." }) instead of reading the whole cached value.`,
            'BROWSER_EXECUTE_BUDGET_EXCEEDED',
          )
          if (text.length > EXECUTE_RESULT_MAX_CHARS || rawBytes > RESULT_REF_READ_MAX_BYTES || resultRefReadBytes + rawBytes > RESULT_REF_TOTAL_READ_MAX_BYTES)
            throw overLimit()
          let parsed: unknown
          try { parsed = JSON.parse(text) } catch {
            throw new BrowserError('Cached result is not valid JSON', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
          }
          const canonical = JSON.stringify(parsed)
          if (canonical === undefined)
            throw new BrowserError('Cached result is not serializable JSON', 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
          const accountedBytes = Math.max(rawBytes, Buffer.byteLength(canonical, 'utf8'))
          if (accountedBytes > RESULT_REF_READ_MAX_BYTES || resultRefReadBytes + accountedBytes > RESULT_REF_TOTAL_READ_MAX_BYTES)
            throw overLimit()
          resultRefReadBytes += accountedBytes
          assertHeld()
          return parsed
        }
        if (op === 'state.delete') return state.delete(string(a))
        if (op === 'state.set') {
          const next = new Map(state).set(string(a), b)
          const keys = next.size
          const bytes = Buffer.byteLength(JSON.stringify([...next]))
          if (keys > 64 || bytes > 4_000_000)
            throw new BrowserError(`State quota exceeded (keys=${keys}/64, bytes=${bytes}/4000000). Delete unused keys with ops.state.delete(key); for large data use ops.saveArtifact(name,data) or checkpoint(data).`, 'BROWSER_EXECUTE_BUDGET_EXCEEDED')
          state.set(string(a), b)
          return
        }
        if (op === 'saveArtifact') {
          const name = string(a)
          let format = c
          let optionsInput = d
          if (c !== null && typeof c === 'object') {
            optionsInput = c
            format = undefined
          }
          if (format !== undefined && format !== null && format !== 'csv' && format !== 'text' && format !== 'json') return invalid('Invalid format')
          const options = optionsInput === undefined || optionsInput === null ? {} : record(optionsInput)
          if (options['overwrite'] !== undefined && typeof options['overwrite'] !== 'boolean')
            return invalid('saveArtifact overwrite must be a boolean')
          const file = this.files.save(artifactBucket, format ?? 'json', b, name, { overwrite: options['overwrite'] === true })
          audit.bytes += file.bytes
          return file
        }
        if (op === 'snapshot') {
          const opts = record(a)
          const ref = opts['regionRef']
          markDispatched()
          const snap = await browser.observe({ kind: 'snapshot', sessionId,
            ...(ref ? { region: { ref: string(ref) } } : {}),
            ...(opts['geometry'] === true ? { geometry: true } : {}) }, caller, stepSignal)
          assertHeld()
          if (snap.kind !== 'snapshot') return invalid('Snapshot unavailable')
          update(snap)
          rememberBrowserSnapshot(this.cache, snap)
          return { epoch: snap.epoch, refs: snap.refs, text: snap.outline, ...(snap.geometry !== undefined ? { geometry: snap.geometry } : {}) }
        }
        if (op === 'query') {
          const fn = string(a)
          const findings = inspectQueryFunction(fn)
          if (findings.dynamic)
            throw new BrowserError(findings.dynamic + ' in query blocked', 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED')
          if (findings.write) {
            if (this.config.staticGuard === 'warn') flags.add('static_write_bypass_hint')
            else if (findings.write === 'Dynamic member assignment')
              throw new BrowserError('Dynamic member assignment blocked inside ops.query. For read-only aggregation, use Map, Object.create(null), or aggregate outside ops.query; for page input, use ops.click, ops.fill or ops.press.', 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED')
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
          markDispatched()
          const raw = await browser.execute({ sessionId, method: 'Runtime.evaluate', timeoutMs, webpageEnvelope: true, webpageQuery: true,
            ...(frame ? { webpageFrameId: string(frame) } : {}),
            params: { expression: wrapExecuteFunctionBody(body, { timeoutMs, marker: createExecuteMarker() }) } }, caller, stepSignal, pending.get(sessionId))
          assertHeld()
          update(raw)
          queryTabUrl = raw.url || binding.page.url
          const envelope = unwrapExecuteEnvelope(raw.value)
          for (const line of envelope.logs ?? []) log(line)
          if (envelope.script_error) return invalid(envelope.script_error.message +
            (envelope.script_error.name === 'ReferenceError' ? ' Pass outer variables using ops.query((kw, helpers) => ..., kw).' : ''))
          if (envelope.serialization_error || envelope.truncated || envelope.timed_out) return invalid(envelope.serialization_error ?? 'Query incomplete')
          return envelope.value
        }
        if (op === 'press' && record(b)['ref'] === undefined) {
          markDispatched()
          const raw = await browser.execute({
            sessionId, method:'Runtime.evaluate', webpageEnvelope:true, webpageQuery:true,
            params:{expression:wrapExecuteFunctionBody('return toRef(document.activeElement, {mint:true})')},
          },caller,stepSignal,pending.get(sessionId))
          assertHeld()
          update(raw)
          args[1] = { ...record(b), ref: string(unwrapExecuteEnvelope(raw.value).value) }
        }
        const request = mutation(sessionId,op,args)
        markDispatched()
        const outcome = await browser.mutate(request, caller, stepSignal, pending.get(sessionId))
        assertHeld()
        update(outcome)
        if (outcome.snapshot) rememberBrowserSnapshot(this.cache, outcome.snapshot)
        if (outcome.satisfied === false) {
          if (op === 'wait') {
            throw new BrowserError('Step timeout: wait', 'STEP_TIMEOUT' as BrowserError['code'])
          }
          return invalid('Wait condition not met')
        }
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
    const note = sawBackgroundTabFetch && queryTabUrl !== undefined
      ? `note: ops.fetch runs in background tabs and does not navigate the current tab; ops.query executed on ${queryTabUrl}.`
      : undefined
    return { ...result, ...page, ...(note !== undefined ? { note } : {}), audit_flags: [...flags], leaseGeneration }
  }
}
