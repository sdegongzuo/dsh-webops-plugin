/** 把网页执行的节点占位转换为当前快照里的真实 ref。 */
import type { RefTarget } from './refs.ts'
import { READ_ANCHOR, parseAnchor } from './execute-anchor.ts'
import { BrowserError } from '../browser/types.ts'
import type { SessionState, CallFunctionResult, DescribeNodeResult } from './provider-session.ts'
import { extractEvaluateException, extractEvaluateValue } from './execute.ts'
import { sameDocumentIdentity } from './dirty.ts'

type PathPart = string | number

function invalidTarget(detail: string): BrowserError {
  return new BrowserError(
    `toRef could not return a usable ref: ${detail}. The function body has run; inspect page state and obtain a fresh webpage_snapshot before choosing another target. Any side effects are not rolled back.`,
    'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE',
  )
}

// 这里只传递普通数据字段，DOM 句柄必须独立读取，不能让 CDP 把它静默变成 {}。
const READ_ENVELOPE_FUNCTION = `function(){ const {ref_nodes, ...data} = this; return data; }`
const READ_REFERENCE_FUNCTION = `function(index) {
  const node = this.ref_nodes[index];
  return node instanceof Element && node.isConnected && node.ownerDocument === document ? node : null;
}`
const CHECK_REFERENCES_FUNCTION = `function() {
  return this.ref_nodes.every(node => node instanceof Element && node.isConnected && node.ownerDocument === document);
}`

function replaceReference(value: unknown, path: readonly PathPart[], ref: string, query = false): unknown {
  const replacement = query ? ref : { ref }
  if (path.length === 0) {
    if (value !== null) throw invalidTarget('invalid result placeholder')
    return replacement
  }
  let parent = value
  for (const part of path.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, part)) {
      throw invalidTarget('invalid result placeholder path')
    }
    parent = (parent as Record<PathPart, unknown>)[part]
  }
  const last = path[path.length - 1]!
  if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, last)
    || (parent as Record<PathPart, unknown>)[last] !== null) throw invalidTarget('invalid result placeholder')
  Object.defineProperty(parent, last, { value: replacement, writable: true, configurable: true, enumerable: true })
  return value
}

export type ExecuteFrameScope = Pick<RefTarget, 'frameId' | 'frameLoaderId' | 'frameUrl' | 'rootOwnerBackendNodeId' | 'cdpSessionId'>

export interface ExecuteRefScope {
  readonly frame?: ExecuteFrameScope
  readonly query?: boolean
  readonly epoch: number
  readonly controlGeneration: number
}

export function assertExecuteRefScope(session: SessionState, scope: ExecuteRefScope): void {
  if (scope.epoch !== session.refs.currentEpoch || scope.controlGeneration !== session.controlGeneration
    || session.holder === 'human' || !session.refs.observed || session.refs.publishedUrl === undefined
    || !sameDocumentIdentity(session.refs.publishedUrl, session.url)) {
    throw invalidTarget('the snapshot epoch, page or control generation changed')
  }
}

/** 读取包装器的远端信封，逐个按真实 backendNodeId 查当前 ref 表。 */
export async function readExecuteEnvelope(
  session: SessionState,
  raw: unknown,
  objectGroup: string,
  scope: ExecuteRefScope,
  remaining: () => number,
  signal?: AbortSignal,
): Promise<{ value: unknown; returnedRefs: boolean }> {
  const remote = (raw as CallFunctionResult | null)?.result
  const objectId = remote?.objectId
  if (typeof objectId !== 'string') throw new BrowserError('the page returned an invalid execute result handle', 'BROWSER_PROTOCOL_ERROR')
  const send = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const timeoutMs = remaining()
    if (timeoutMs <= 0) throw new BrowserError('the page execution result retrieval timed out', 'BROWSER_CDP_COMMAND_TIMEOUT')
    return session.connection.send<T>(method, params, { signal, timeoutMs,
      ...(scope.frame?.cdpSessionId ? { sessionId: scope.frame.cdpSessionId } : {}) })
  }
  const data = await send('Runtime.callFunctionOn', {
    objectId, functionDeclaration: READ_ENVELOPE_FUNCTION, returnByValue: true, objectGroup,
  })
  if (extractEvaluateException(data) !== undefined) {
    throw new BrowserError('could not read the page execute result envelope', 'BROWSER_PROTOCOL_ERROR')
  }
  const value = extractEvaluateValue(data)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BrowserError('the page returned an invalid execute result envelope', 'BROWSER_PROTOCOL_ERROR')
  }
  const record = value as Record<string, unknown>
  const paths = record['ref_paths']
  const mint = record['ref_mint']
  delete record['ref_mint']
  if (paths === undefined) return { value: record, returnedRefs: false }
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 32
    || paths.some(path => !Array.isArray(path) || path.length > 40 || path.some(part => typeof part !== 'string' && (!Number.isSafeInteger(part) || part < 0)))) {
    throw invalidTarget('invalid reference metadata')
  }
  assertExecuteRefScope(session, scope)
  try {
    for (const [index, path] of paths.entries()) {
      const node = await send<CallFunctionResult>('Runtime.callFunctionOn', {
        objectId, functionDeclaration: READ_REFERENCE_FUNCTION, arguments: [{ value: index }],
        returnByValue: false, objectGroup,
      })
      const nodeId = node.result?.objectId
      if (nodeId === undefined || extractEvaluateException(node) !== undefined) {
        throw invalidTarget('the target is detached or belongs to another document')
      }
      const described = await send<DescribeNodeResult>('DOM.describeNode', { objectId: nodeId, depth: 0 })
      const backendId = described.node?.backendNodeId
      let target = backendId === undefined ? undefined : scope.frame?.frameId
        ? session.refs.frameTarget(scope.frame.frameId, backendId) : session.refs.findByBackend(backendId, true)
      assertExecuteRefScope(session, scope)
      if (Array.isArray(mint) && mint[index] === true && backendId !== undefined && !target?.anchor) {
        const response = await send<CallFunctionResult>('Runtime.callFunctionOn', {
          objectId: nodeId, functionDeclaration: READ_ANCHOR, returnByValue: true,
        })
        assertExecuteRefScope(session, scope)
        target = session.refs.mintExecute(backendId, parseAnchor(response.result?.value), scope.frame)
      }
      if (target === undefined || target.anchor === true || target.frameId !== scope.frame?.frameId
        || target.frameUrl !== scope.frame?.frameUrl || target.cdpSessionId !== scope.frame?.cdpSessionId) {
        throw invalidTarget('the exact main-document element has no actionable ref in the current snapshot')
      }
      record['value'] = replaceReference(record['value'], path as PathPart[], target.ref, scope.query)
    }
    // 前几项在解析后可能被异步重渲染摘除，返回前一起复查。
    const checked = await send<CallFunctionResult>('Runtime.callFunctionOn', {
      objectId, functionDeclaration: CHECK_REFERENCES_FUNCTION, returnByValue: true, objectGroup,
    })
    if (checked.result?.value !== true || extractEvaluateException(checked) !== undefined) {
      throw invalidTarget('a target was detached during reference retrieval')
    }
    assertExecuteRefScope(session, scope)
    delete record['ref_paths']
    return { value: record, returnedRefs: true }
  } catch (error) {
    if (error instanceof BrowserError && error.code === 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE') throw error
    throw invalidTarget('reference identity could not be verified within the execution budget')
  }
}
