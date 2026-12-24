/** 脚本顶层 Worker 环境没有 DOM 全局；在派发任何浏览器操作前拦截明显的顶层误用。 */
import { parse, type Node } from 'acorn'

type AstNode = Node & Record<string, unknown>

interface Scope {
  readonly parent: Scope | undefined
  readonly bindings: Set<string>
}

class DomGlobalFound extends Error {
  constructor(readonly globalName: string) { super(globalName) }
}

const DOM_GLOBALS = ['window', 'document', 'location', 'navigator'] as const
const DOM_GLOBAL_SET: ReadonlySet<string> = new Set(DOM_GLOBALS)

function asNode(value: unknown): AstNode | undefined {
  return value !== null && typeof value === 'object' && typeof (value as AstNode).type === 'string'
    ? value as AstNode : undefined
}

function bindPattern(pattern: unknown, scope: Scope): void {
  const node = asNode(pattern)
  if (!node) return
  if (node.type === 'Identifier') {
    if (typeof node['name'] === 'string') scope.bindings.add(node['name'])
    return
  }
  if (node.type === 'AssignmentPattern') { bindPattern(node['left'], scope); return }
  if (node.type === 'RestElement') { bindPattern(node['argument'], scope); return }
  const elements = node['elements']
  if (node.type === 'ArrayPattern' && Array.isArray(elements)) {
    for (const element of elements) bindPattern(element, scope)
    return
  }
  const properties = node['properties']
  if (node.type === 'ObjectPattern' && Array.isArray(properties)) {
    for (const raw of properties) {
      const prop = asNode(raw)
      if (!prop) continue
      bindPattern(prop.type === 'RestElement' ? prop['argument'] : prop['value'], scope)
    }
  }
}

function isFunctionNode(node: AstNode): boolean {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
}

function collectVarBindings(node: unknown, scope: Scope): void {
  if (Array.isArray(node)) { for (const item of node) collectVarBindings(item, scope); return }
  const ast = asNode(node)
  if (!ast || isFunctionNode(ast) || ast.type === 'ClassDeclaration' || ast.type === 'ClassExpression') return
  if (ast.type === 'VariableDeclaration' && ast['kind'] === 'var') {
    const declarations = ast['declarations']
    if (Array.isArray(declarations)) for (const raw of declarations) {
      const decl = asNode(raw)
      if (decl) bindPattern(decl['id'], scope)
    }
  }
  for (const key of Object.keys(ast)) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    const child = ast[key]
    if (Array.isArray(child)) collectVarBindings(child, scope)
    else if (asNode(child)) collectVarBindings(child, scope)
  }
}

function declareLexical(statements: unknown, scope: Scope): void {
  if (!Array.isArray(statements)) return
  for (const raw of statements) {
    const stmt = asNode(raw)
    if (!stmt) continue
    if (stmt.type === 'VariableDeclaration' && stmt['kind'] !== 'var') {
      const declarations = stmt['declarations']
      if (Array.isArray(declarations)) for (const rawDecl of declarations) {
        const decl = asNode(rawDecl)
        if (decl) bindPattern(decl['id'], scope)
      }
    } else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
      const id = asNode(stmt['id'])
      if (id?.type === 'Identifier' && typeof id['name'] === 'string') scope.bindings.add(id['name'])
    }
  }
}

function memberPropertyName(node: AstNode): string | undefined {
  if (node.type !== 'MemberExpression' || node['computed'] === true) return undefined
  const property = asNode(node['property'])
  return property?.type === 'Identifier' && typeof property['name'] === 'string' ? property['name'] : undefined
}

function isOpsMethodCall(node: AstNode, method: string): boolean {
  if (node.type !== 'CallExpression') return false
  const callee = asNode(node['callee'])
  if (!callee || callee.type !== 'MemberExpression') return false
  const object = asNode(callee['object'])
  if (object?.type !== 'Identifier' || object['name'] !== 'ops') return false
  if (callee['computed'] === true) {
    const property = asNode(callee['property'])
    return property?.type === 'Literal' && property['value'] === method
  }
  return memberPropertyName(callee) === method
}

function collectQueryCallbackNames(root: AstNode): Set<string> {
  const names = new Set<string>()
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (Array.isArray(current)) { for (const item of current) stack.push(item); continue }
    const node = asNode(current)
    if (!node) continue
    if (isOpsMethodCall(node, 'query')) {
      const args = node['arguments']
      const first = Array.isArray(args) ? asNode(args[0]) : undefined
      if (first?.type === 'Identifier' && typeof first['name'] === 'string') names.add(first['name'])
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
      const child = node[key]
      if (Array.isArray(child)) for (const item of child) stack.push(item)
      else if (asNode(child)) stack.push(child)
    }
  }
  return names
}

function isBound(scope: Scope | undefined, name: string): boolean {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return true
  }
  return false
}

function childScope(parent: Scope | undefined): Scope {
  return { parent, bindings: new Set() }
}

function findDomGlobal(code: string): string | undefined {
  let root: AstNode
  try {
    root = parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    }) as unknown as AstNode
  } catch {
    return undefined
  }
  const queryCallbackNames = collectQueryCallbackNames(root)
  const rootScope = childScope(undefined)

  const visitFunction = (node: AstNode, scope: Scope, skipBody: boolean): void => {
    const fnScope = childScope(scope)
    if (node.type === 'FunctionExpression') {
      const id = asNode(node['id'])
      if (id?.type === 'Identifier' && typeof id['name'] === 'string') fnScope.bindings.add(id['name'])
    }
    const params = node['params']
    if (Array.isArray(params)) {
      for (const param of params) {
        bindPattern(param, fnScope)
        const p = asNode(param)
        if (p?.type === 'AssignmentPattern') visit(p['right'], fnScope)
      }
    }
    if (skipBody) return
    collectVarBindings(node['body'], fnScope)
    visit(node['body'], fnScope)
  }

  const visit = (value: unknown, scope: Scope): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item, scope); return }
    const node = asNode(value)
    if (!node) return
    if (node.type === 'Identifier') {
      if (typeof node['name'] === 'string' && DOM_GLOBAL_SET.has(node['name']) && !isBound(scope, node['name'])) {
        throw new DomGlobalFound(node['name'])
      }
      return
    }
    if (node.type === 'MemberExpression') {
      visit(node['object'], scope)
      if (node['computed'] === true) visit(node['property'], scope)
      return
    }
    if (node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') {
      if (node['computed'] === true) visit(node['key'], scope)
      visit(node['value'], scope)
      return
    }
    if (node.type === 'LabeledStatement') { visit(node['body'], scope); return }
    if (node.type === 'BreakStatement' || node.type === 'ContinueStatement') return
    if (node.type === 'BlockStatement') {
      const blockScope = childScope(scope)
      declareLexical(node['body'], blockScope)
      visit(node['body'], blockScope)
      return
    }
    if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const loopScope = childScope(scope)
      if (node.type === 'ForStatement') {
        const init = asNode(node['init'])
        if (init?.type === 'VariableDeclaration' && init['kind'] !== 'var') declareLexical([init], loopScope)
        visit(node['init'], loopScope)
        visit(node['test'], loopScope)
        visit(node['update'], loopScope)
      } else {
        const left = asNode(node['left'])
        if (left?.type === 'VariableDeclaration' && left['kind'] !== 'var') declareLexical([left], loopScope)
        visit(node['left'], loopScope)
        visit(node['right'], loopScope)
      }
      visit(node['body'], loopScope)
      return
    }
    if (node.type === 'CatchClause') {
      const catchScope = childScope(scope)
      bindPattern(node['param'], catchScope)
      visit(node['body'], catchScope)
      return
    }
    if (node.type === 'CallExpression') {
      if (isOpsMethodCall(node, 'query')) {
        const args = node['arguments']
        const first = Array.isArray(args) ? asNode(args[0]) : undefined
        if (first && isFunctionNode(first)) {
          if (Array.isArray(args)) for (let i = 1; i < args.length; i++) visit(args[i], scope)
          return
        }
        if (first?.type === 'Identifier' && typeof first['name'] === 'string' && queryCallbackNames.has(first['name'])) {
          if (Array.isArray(args)) for (let i = 1; i < args.length; i++) visit(args[i], scope)
          return
        }
      }
      visit(node['callee'], scope)
      visit(node['arguments'], scope)
      return
    }
    if (node.type === 'FunctionDeclaration') {
      const id = asNode(node['id'])
      const skip = id?.type === 'Identifier' && typeof id['name'] === 'string' && queryCallbackNames.has(id['name'])
      visitFunction(node, scope, skip)
      return
    }
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      visitFunction(node, scope, false)
      return
    }
    if (node.type === 'VariableDeclaration') {
      const declarations = node['declarations']
      if (Array.isArray(declarations)) for (const raw of declarations) {
        const decl = asNode(raw)
        if (!decl) continue
        const init = asNode(decl['init'])
        const id = asNode(decl['id'])
        const skip = init !== undefined && isFunctionNode(init) && id?.type === 'Identifier'
          && typeof id['name'] === 'string' && queryCallbackNames.has(id['name'])
        if (init && !skip) visit(init, scope)
      }
      return
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
      const child = node[key]
      if (Array.isArray(child)) visit(child, scope)
      else if (asNode(child)) visit(child, scope)
    }
  }

  try {
    declareLexical(root['body'], rootScope)
    collectVarBindings(root['body'], rootScope)
    visit(root['body'], rootScope)
  } catch (found) {
    return found instanceof DomGlobalFound ? found.globalName : undefined
  }
  return undefined
}

export function scriptDomGlobalError(code: string): string | undefined {
  const name = findDomGlobal(code)
  return name === undefined ? undefined
    : `Top-level script runs in a Worker without DOM global "${name}"; move page/location reads inside ops.query(() => ...).`
}
