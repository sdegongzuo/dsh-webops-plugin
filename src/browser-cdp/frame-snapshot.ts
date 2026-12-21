/**
 * 把 iframe 文档接进现有大纲。
 *
 * 实测（Electron 44.11.5 / Chromium 152，2026-12-18）：
 * 父页面的 `Accessibility.getFullAXTree` 只有 iframe 元素本身，没有框内按钮。
 * 对同一条连接带 `frameId` 再取一次，同源、srcdoc、两层嵌套、不同端口的框都能读到。
 * `localhost` 嵌进 `127.0.0.1` 会变成独立进程目标，父页面的 frame 树里没有它，
 * 要等 `Target.attachedToTarget` 给出的扁平会话。
 *
 * 没有 iframe 角色时这里一条额外 CDP 都不发。
 */

import { BrowserError } from '../browser/types.ts'
import type { RefPublishRow, RefTarget } from './refs.ts'
import {
  type AxNode,
  type OutlineLine,
  type SnapshotLimits,
  type SnapshotOutline,
  buildOutline,
} from './snapshot.ts'
import type { AxTreeResult, FrameTreeNode, FrameTreeResult, FrameWatch, KnownFrame, SessionState } from './provider-session.ts'

const MAX_FRAMES = 6
const MAX_FRAME_DEPTH = 3
const FRAME_LINE_BUDGET = 80
const FRAME_CHAR_BUDGET = 4_000
const FRAME_COMMAND_MS = 1_200
const ATTACH_WAIT_MS = 250

export interface CollectedFrame {
  readonly id: string
  readonly parentId: string
  readonly loaderId: string
  readonly url: string
  readonly depth: number
  readonly ownerBackendNodeId?: number
  readonly rootOwnerBackendNodeId?: number
  readonly cdpSessionId?: string
  readonly nodes: readonly AxNode[]
  readonly error?: string
}

interface FlatFrame {
  readonly id: string
  readonly parentId: string
  readonly loaderId: string
  readonly url: string
  readonly depth: number
}

function roleOf(node: AxNode): string {
  return String(node.role?.value ?? '').toLowerCase()
}

function iframeNodes(nodes: readonly AxNode[]): readonly AxNode[] {
  return nodes.filter(node => roleOf(node) === 'iframe' && typeof node.backendDOMNodeId === 'number')
}

function flatten(node: FrameTreeNode | undefined, parentId: string, depth: number, out: FlatFrame[]): void {
  const frame = node?.frame
  const id = frame?.id
  if (id === undefined || id === '') return
  if (depth > 0) {
    out.push({
      id,
      parentId,
      loaderId: frame?.loaderId ?? '',
      url: frame?.url ?? '',
      depth,
    })
  }
  if (depth >= MAX_FRAME_DEPTH) return
  for (const child of node?.childFrames ?? []) flatten(child, id, depth + 1, out)
}

async function sendFrame<T>(
  session: SessionState,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  sessionId?: string,
): Promise<T> {
  return session.connection.send<T>(method, params, {
    signal,
    timeoutMs: FRAME_COMMAND_MS,
    ...sessionId !== undefined && sessionId !== '' ? { sessionId } : {},
  })
}

/** 动作前确认 frame 还是快照时那一份文档。对不上就拒绝，而且不派发输入。 */
export async function assertFrameIdentity(
  session: SessionState,
  target: Pick<RefTarget, 'ref' | 'frameId' | 'frameLoaderId' | 'frameUrl' | 'cdpSessionId'>,
  signal?: AbortSignal,
): Promise<void> {
  if (target.frameId === undefined) return
  const stale = (detail: string): never => {
    throw new BrowserError(
      `ref "${target.ref}" pointed at an iframe that ${detail}. The action was NOT dispatched. Run webpage_snapshot again.`,
      'BROWSER_STALE_REF',
      { reason: 'stale_document', dispatchState: 'not_dispatched' },
    )
  }
  try {
    const tree = await sendFrame<FrameTreeResult>(
      session, 'Page.getFrameTree', {}, signal, target.cdpSessionId,
    )
    const flat: FlatFrame[] = []
    const rootId = tree.frameTree?.frame?.id ?? ''
    if (target.cdpSessionId !== undefined) {
      const loaderId = tree.frameTree?.frame?.loaderId ?? ''
      if (loaderId === '' || loaderId !== target.frameLoaderId) stale('has navigated or been replaced')
      assertFrameUrl(target, tree.frameTree?.frame?.url ?? '', stale)
      return
    }
    flatten(tree.frameTree, rootId, 0, flat)
    const live = flat.find(frame => frame.id === target.frameId)
    if (live === undefined) stale('is no longer in the page')
    if ((live?.loaderId ?? '') !== (target.frameLoaderId ?? '')) stale('has navigated or been replaced')
    assertFrameUrl(target, live?.url ?? '', stale)
  } catch (error) {
    if (error instanceof BrowserError && error.code === 'BROWSER_STALE_REF') throw error
    if (error instanceof BrowserError && error.code === 'BROWSER_PROTOCOL_ERROR'
      && /session|target closed|detached|No session/i.test(error.message)) {
      stale('is no longer attached')
    }
    throw error
  }
}

/** 框地址比较含 hash：`pushState` 经常只改 hash，loader 不动。 */
export function frameAddress(value: string): string {
  try {
    const url = new URL(value)
    return `${url.origin}${url.pathname}${url.search}${url.hash}`
  } catch {
    return value
  }
}

function assertFrameUrl(
  target: Pick<RefTarget, 'frameUrl'>,
  liveUrl: string,
  stale: (detail: string) => never,
): void {
  if (target.frameUrl === undefined || target.frameUrl === '') return
  if (frameAddress(target.frameUrl) !== frameAddress(liveUrl)) stale('has navigated or been replaced')
}

function urlsMatch(left: string, right: string): boolean {
  if (left === right) return true
  try {
    const a = new URL(left)
    const b = new URL(right)
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search
  } catch {
    return false
  }
}

async function ensureOopifWatch(session: SessionState, signal?: AbortSignal): Promise<FrameWatch> {
  const existing = session.frameWatch
  if (existing?.attached === true) return existing
  const watch: FrameWatch = { attached: true, targets: new Map() }
  const remember = (params: unknown): void => {
    if (typeof params !== 'object' || params === null) return
    const record = params as {
      sessionId?: unknown
      targetInfo?: { targetId?: unknown; type?: unknown; url?: unknown }
    }
    if (record.targetInfo?.type !== 'iframe') return
    if (typeof record.sessionId !== 'string' || record.sessionId === '') return
    const targetId = typeof record.targetInfo.targetId === 'string' ? record.targetInfo.targetId : record.sessionId
    const url = typeof record.targetInfo.url === 'string' ? record.targetInfo.url : ''
    watch.targets.set(targetId, { sessionId: record.sessionId, url })
  }
  const forget = (params: unknown): void => {
    if (typeof params !== 'object' || params === null) return
    const sessionId = (params as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== 'string') return
    for (const [targetId, entry] of watch.targets) {
      if (entry.sessionId === sessionId) watch.targets.delete(targetId)
    }
  }
  const offAttach = session.connection.on('Target.attachedToTarget', remember)
  const offDetach = session.connection.on('Target.detachedFromTarget', forget)
  watch.unsubscribe = () => { offAttach(); offDetach() }
  session.frameWatch = watch
  await session.connection.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  }, { signal, timeoutMs: FRAME_COMMAND_MS }).catch(() => undefined)
  await new Promise<void>((resolve) => { setTimeout(resolve, ATTACH_WAIT_MS) })
  return watch
}

/** 页面或标签关闭时松开扁平会话订阅。 */
export function releaseFrameWatch(session: SessionState): void {
  delete session.knownFrames
  const watch = session.frameWatch
  if (watch === undefined) return
  watch.unsubscribe?.()
  watch.attached = false
  watch.targets.clear()
  delete session.frameWatch
  void session.connection.send('Target.setAutoAttach', {
    autoAttach: false,
    waitForDebuggerOnStart: false,
    flatten: true,
  }, { timeoutMs: 500 }).catch(() => undefined)
}

async function ownerBackend(session: SessionState, frameId: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const owned = await sendFrame<{ backendNodeId?: number }>(session, 'DOM.getFrameOwner', { frameId }, signal)
    return typeof owned.backendNodeId === 'number' ? owned.backendNodeId : undefined
  } catch {
    return undefined
  }
}

async function frameSource(session: SessionState, frame: FlatFrame, signal?: AbortSignal, sessionId?: string): Promise<CollectedFrame> {
  try {
    const tree = await sendFrame<AxTreeResult>(session, 'Accessibility.getFullAXTree', sessionId === undefined ? { frameId: frame.id } : {}, signal, sessionId)
    return { ...frame, nodes: tree.nodes ?? [], ...sessionId !== undefined ? { cdpSessionId: sessionId } : {} }
  } catch {
    return { ...frame, nodes: [], error: 'unread', ...sessionId !== undefined ? { cdpSessionId: sessionId } : {} }
  }
}

/**
 * 读取需要接进当前大纲的子 frame。
 * 父 AX 里没有 iframe 角色时直接返回空，不调用 `Page.getFrameTree`。
 */
export async function collectChildFrames(
  session: SessionState,
  parentNodes: readonly AxNode[],
  signal?: AbortSignal,
): Promise<{ mainId: string; frames: readonly CollectedFrame[]; omitted: number }> {
  const owners = new Set(iframeNodes(parentNodes).map(node => node.backendDOMNodeId as number))
  if (owners.size === 0) return { mainId: '', frames: [], omitted: 0 }
  let tree: FrameTreeResult
  try {
    tree = await sendFrame<FrameTreeResult>(session, 'Page.getFrameTree', {}, signal)
  } catch {
    return { mainId: '', frames: [], omitted: 0 }
  }
  const mainId = tree.frameTree?.frame?.id ?? ''
  const flat: FlatFrame[] = []
  flatten(tree.frameTree, mainId, 0, flat)
  const withOwners: CollectedFrame[] = []
  for (const frame of flat) {
    const ownerBackendNodeId = await ownerBackend(session, frame.id, signal)
    withOwners.push({
      ...frame,
      nodes: [],
      ...ownerBackendNodeId !== undefined ? { ownerBackendNodeId } : {},
    })
  }
  const selected: CollectedFrame[] = []
  const rootIds = new Set<number>()
  for (const frame of withOwners) {
    if (frame.depth !== 1 || frame.ownerBackendNodeId === undefined || !owners.has(frame.ownerBackendNodeId)) continue
    if (selected.length >= MAX_FRAMES) break
    selected.push({ ...frame, rootOwnerBackendNodeId: frame.ownerBackendNodeId })
    rootIds.add(frame.ownerBackendNodeId)
  }
  for (const frame of withOwners) {
    if (frame.depth <= 1 || selected.length >= MAX_FRAMES) continue
    const parent = selected.find(item => item.id === frame.parentId)
    if (parent === undefined) continue
    const rootOwnerBackendNodeId = parent.rootOwnerBackendNodeId ?? parent.ownerBackendNodeId
    selected.push({ ...frame, ...rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId } : {} })
  }
  const sameProcessIds = new Set(flat.map(frame => frame.id))
  let oopif: CollectedFrame[] = []
  if (owners.size > rootIds.size) {
    const watch = await ensureOopifWatch(session, signal)
    const used = new Set<string>()
    for (const node of iframeNodes(parentNodes)) {
      const backendNodeId = node.backendDOMNodeId as number
      if (rootIds.has(backendNodeId)) continue
      if (selected.length + oopif.length >= MAX_FRAMES) break
      const src = await iframeSource(session, backendNodeId, signal)
      const hit = [...watch.targets.values()].find(entry => !used.has(entry.sessionId) && urlsMatch(entry.url, src))
      if (hit === undefined) {
        oopif.push({
          id: `oopif-${String(backendNodeId)}`,
          parentId: mainId,
          loaderId: '',
          url: src,
          depth: 1,
          ownerBackendNodeId: backendNodeId,
          rootOwnerBackendNodeId: backendNodeId,
          nodes: [],
          error: 'oopif',
        })
        continue
      }
      used.add(hit.sessionId)
      let loaderId = ''
      let id = `oopif-${String(backendNodeId)}`
      try {
        const childTree = await sendFrame<FrameTreeResult>(session, 'Page.getFrameTree', {}, signal, hit.sessionId)
        loaderId = childTree.frameTree?.frame?.loaderId ?? ''
        id = childTree.frameTree?.frame?.id ?? id
      } catch {
        loaderId = ''
      }
      if (loaderId === '' || sameProcessIds.has(id)) {
        oopif.push({
          id, parentId: mainId, loaderId, url: src, depth: 1, nodes: [],
          ownerBackendNodeId: backendNodeId, rootOwnerBackendNodeId: backendNodeId,
          error: 'oopif',
        })
        continue
      }
      const loaded = await frameSource(session, {
        id, parentId: mainId, loaderId, url: hit.url, depth: 1,
      }, signal, hit.sessionId)
      oopif.push({
        ...loaded,
        ownerBackendNodeId: backendNodeId,
        rootOwnerBackendNodeId: backendNodeId,
      })
    }
  }
  const pending = selected.filter(frame => frame.nodes.length === 0 && frame.error === undefined)
  const loaded = await Promise.all(pending.map(frame => frameSource(session, frame, signal)))
  const byId = new Map(loaded.map(frame => [frame.id, frame]))
  const frames = selected.map(frame => byId.get(frame.id) ?? frame).concat(oopif)
  const topLevel = flat.filter(frame => frame.depth === 1).length
  const includedTop = frames.filter(frame => frame.depth === 1).length
  const omitted = Math.max(0, topLevel - includedTop)
  return { mainId, frames, omitted }
}

async function iframeSource(session: SessionState, backendNodeId: number, signal?: AbortSignal): Promise<string> {
  try {
    const resolved = await sendFrame<{ object?: { objectId?: string } }>(session, 'DOM.resolveNode', { backendNodeId }, signal)
    const objectId = resolved.object?.objectId
    if (objectId === undefined) return ''
    try {
      const value = await sendFrame<{ result?: { value?: unknown } }>(session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { return this.src || ""; }',
        returnByValue: true,
      }, signal)
      return typeof value.result?.value === 'string' ? value.result.value : ''
    } finally {
      void session.connection.send('DOM.releaseObject', { objectId }, { signal }).catch(() => undefined)
    }
  } catch {
    return ''
  }
}

function noticeOutline(text: string, depth: number): SnapshotOutline {
  return {
    lines: [{ depth, text }],
    unfoldedLines: [{ depth, text }],
    rows: [],
    truncated: false,
    droppedElements: 0,
    foldedRepeats: 0,
    dedupedLines: 0,
  }
}

function childLimits(limits: SnapshotLimits, usedLines: number): SnapshotLimits {
  const maxLines = Math.max(1, Math.min(FRAME_LINE_BUDGET, limits.maxLines - usedLines))
  return {
    ...limits,
    maxLines,
    maxOutlineChars: Math.min(limits.maxOutlineChars, FRAME_CHAR_BUDGET, maxLines * 80),
  }
}

function decorate(outline: SnapshotOutline, frame: CollectedFrame): SnapshotOutline {
  const rows: RefPublishRow[] = outline.rows.map(row => ({
    ...row,
    ancestorPath: `frame:${frame.id}>${row.ancestorPath ?? ''}`,
    frameId: frame.id,
    frameLoaderId: frame.loaderId,
    ...frame.url !== '' ? { frameUrl: frame.url } : {},
    ...frame.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: frame.rootOwnerBackendNodeId } : {},
    ...frame.cdpSessionId !== undefined ? { cdpSessionId: frame.cdpSessionId } : {},
  }))
  const strip = frame.cdpSessionId !== undefined
  const mapLine = (line: OutlineLine): OutlineLine => {
    if (!strip || line.backendNodeId === undefined) return line
    const copy: OutlineLine & { backendNodeId?: number } = { ...line }
    delete copy.backendNodeId
    return copy
  }
  return { ...outline, rows, lines: outline.lines.map(mapLine), unfoldedLines: outline.unfoldedLines.map(mapLine) }
}

function shift(lines: readonly OutlineLine[], depthOffset: number, rowOffset: number): OutlineLine[] {
  return lines.map(line => ({
    ...line,
    depth: line.depth + depthOffset,
    ...line.targetRow !== undefined ? { targetRow: line.targetRow + rowOffset } : {},
  }))
}

function frameHeaderOf(frame: CollectedFrame): string | undefined {
  if (frame.error !== undefined || frame.nodes.length === 0) return undefined
  const url = frame.url.slice(0, 300).replace(/[\r\n]/g, ' ')
  return `frame_id=${frame.id} ${url}`
}

/** 把子 frame 大纲插到对应 iframe 行下面。纯函数，供单测。 */
export function graftFrames(
  outline: SnapshotOutline,
  frames: readonly CollectedFrame[],
  limits: SnapshotLimits,
  omitted: number,
): SnapshotOutline {
  const childrenOf = (parentId: string): CollectedFrame[] => frames.filter(frame => frame.parentId === parentId)
  const build = (frame: CollectedFrame, usedLines: number): SnapshotOutline => {
    const limitsForFrame = childLimits(limits, usedLines)
    const base = frame.error === 'oopif'
      ? noticeOutline('（独立进程 iframe，这次没有读到内部。可以重新观察；若仍然读不到，这是当前能力边界）', 0)
      : frame.error !== undefined || frame.nodes.length === 0
        ? noticeOutline('（这个 iframe 暂时没有读到内容）', 0)
        : buildOutline(frame.nodes, limitsForFrame, frame.url.length > 0 ? { pageUrl: frame.url } : undefined)
    let grafted = decorate(base, frame)
    for (const child of childrenOf(frame.id)) {
      if (grafted.lines.length >= limitsForFrame.maxLines) {
        grafted = {
          ...grafted,
          truncated: true,
          lines: [...grafted.lines, { depth: 1, text: '（更深层 iframe 因行数预算未展开）' }],
          unfoldedLines: [...grafted.unfoldedLines, { depth: 1, text: '（更深层 iframe 因行数预算未展开）' }],
        }
        break
      }
      const nested = build(child, usedLines + grafted.lines.length)
      grafted = insertUnder(grafted, child.ownerBackendNodeId, nested, frameHeaderOf(child))
    }
    return grafted
  }
  const roots = frames.filter(frame => frame.depth === 1)
  let result = outline
  const ordered = [...roots].sort((left, right) => {
    const leftAt = outline.lines.findIndex(line => line.backendNodeId === left.ownerBackendNodeId)
    const rightAt = outline.lines.findIndex(line => line.backendNodeId === right.ownerBackendNodeId)
    return (leftAt === -1 ? Number.MAX_SAFE_INTEGER : leftAt) - (rightAt === -1 ? Number.MAX_SAFE_INTEGER : rightAt)
  })
  for (const frame of ordered) {
    if (result.lines.length >= limits.maxLines || result.truncated) {
      result = {
        ...result,
        truncated: true,
        lines: [...result.lines, { depth: 1, text: '（其余 iframe 因大纲预算未展开）' }],
        unfoldedLines: [...result.unfoldedLines, { depth: 1, text: '（其余 iframe 因大纲预算未展开）' }],
      }
      break
    }
    const child = build(frame, result.lines.length)
    result = insertUnder(result, frame.ownerBackendNodeId, child, frameHeaderOf(frame))
  }
  if (omitted > 0) {
    const text = `（另有 ${String(omitted)} 个 iframe 未展开）`
    result = {
      ...result,
      truncated: true,
      lines: [...result.lines, { depth: 1, text }],
      unfoldedLines: [...result.unfoldedLines, { depth: 1, text }],
    }
  }
  return result
}

function insertUnder(
  outline: SnapshotOutline,
  ownerBackendNodeId: number | undefined,
  child: SnapshotOutline,
  frameHeader?: string,
): SnapshotOutline {
  const placeInto = (lines: readonly OutlineLine[], childLines: readonly OutlineLine[]): OutlineLine[] => {
    const index = ownerBackendNodeId === undefined ? -1 : lines.findIndex(line => line.backendNodeId === ownerBackendNodeId)
    const next = [...lines]
    if (index === -1) {
      const headerLine: OutlineLine[] = frameHeader === undefined ? [] : [{ depth: 1, text: `iframe ${frameHeader}` }]
      next.push(...headerLine, ...shift(childLines, 1, outline.rows.length))
      return next
    }
    const owner = next[index]!
    const ownerDepth = owner.depth
    if (frameHeader !== undefined && !owner.text.includes('frame_id=')) {
      next[index] = { ...owner, text: `${owner.text} ${frameHeader}` }
    }
    next.splice(index + 1, 0, ...shift(childLines, ownerDepth + 1, outline.rows.length))
    return next
  }
  return {
    lines: placeInto(outline.lines, child.lines),
    unfoldedLines: placeInto(outline.unfoldedLines, child.unfoldedLines),
    rows: [...outline.rows, ...child.rows],
    truncated: outline.truncated || child.truncated,
    droppedElements: outline.droppedElements + child.droppedElements,
    foldedRepeats: outline.foldedRepeats + child.foldedRepeats,
    dedupedLines: outline.dedupedLines + child.dedupedLines,
  }
}

/** 从 frame_id 或 ref 解析当前已知子 frame 身份（含纯只读 iframe 与 OOPIF）。 */
export function knownFrameFor(
  session: SessionState,
  frameId?: string,
  ref?: string,
): KnownFrame | undefined {
  if (frameId !== undefined && frameId !== '') {
    const known = session.knownFrames?.get(frameId)
    if (known !== undefined) return known
    const target = session.refs.frameTarget(frameId)
    if (target?.frameId !== undefined) {
      return {
        frameId: target.frameId,
        frameLoaderId: target.frameLoaderId ?? '',
        frameUrl: target.frameUrl ?? '',
        ...(target.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: target.rootOwnerBackendNodeId } : {}),
        ...(target.cdpSessionId !== undefined ? { cdpSessionId: target.cdpSessionId } : {}),
      }
    }
    return undefined
  }
  if (ref !== undefined && ref !== '') {
    try {
      const target = session.refs.resolve(ref)
      if (target.frameId === undefined) return undefined
      const known = session.knownFrames?.get(target.frameId)
      return {
        frameId: target.frameId,
        frameLoaderId: target.frameLoaderId ?? known?.frameLoaderId ?? '',
        frameUrl: target.frameUrl ?? known?.frameUrl ?? '',
        ...(known?.ownerBackendNodeId !== undefined ? { ownerBackendNodeId: known.ownerBackendNodeId } : {}),
        ...(target.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: target.rootOwnerBackendNodeId } : known?.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: known.rootOwnerBackendNodeId } : {}),
        ...(target.cdpSessionId !== undefined ? { cdpSessionId: target.cdpSessionId } : known?.cdpSessionId !== undefined ? { cdpSessionId: known.cdpSessionId } : {}),
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * 解析子 frame 的主世界 Document 句柄：
 * OOPIF 走子会话 DOM.getDocument → DOM.resolveNode，同进程走 DOM.describeNode.contentDocument → DOM.resolveNode。
 */
export async function resolveFrameDocumentObjectId(
  session: SessionState,
  known: KnownFrame,
  signal: AbortSignal | undefined,
  sendTimeoutMs: () => number,
): Promise<string | undefined> {
  const send = <T>(method: string, params: Record<string, unknown>, sessionId?: string): Promise<T> => {
    const timeoutMs = sendTimeoutMs()
    if (timeoutMs <= 0) {
      throw new BrowserError(
        'CDP command did not complete before deadline',
        'BROWSER_CDP_COMMAND_TIMEOUT',
        { timeoutMs: 0, dispatchState: 'not_dispatched' },
      )
    }
    return session.connection.send<T>(method, params, {
      signal,
      timeoutMs: Math.max(1, timeoutMs),
      ...(sessionId ? { sessionId } : {}),
    })
  }
  if (known.cdpSessionId !== undefined) {
    const doc = await send<{ root?: { backendNodeId?: number } }>('DOM.getDocument', { depth: 0 }, known.cdpSessionId)
    const backendNodeId = doc.root?.backendNodeId
    if (typeof backendNodeId !== 'number') return undefined
    const resolved = await send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId }, known.cdpSessionId)
    return resolved.object?.objectId
  }
  let ownerBackendNodeId = known.ownerBackendNodeId
  if (ownerBackendNodeId === undefined) {
    const owner = await send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId: known.frameId })
    ownerBackendNodeId = owner.backendNodeId
  }
  if (typeof ownerBackendNodeId !== 'number') return undefined
  const described = await send<{ node?: { contentDocument?: { backendNodeId?: number } } }>(
    'DOM.describeNode',
    { backendNodeId: ownerBackendNodeId, depth: 0 },
  )
  const contentDocId = described.node?.contentDocument?.backendNodeId
  if (typeof contentDocId !== 'number') return undefined
  const resolved = await send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: contentDocId })
  return resolved.object?.objectId
}

/** 全页或带 iframe 元素的区域快照调用。没有 iframe 时原样返回。 */
export async function embedChildFrames(
  session: SessionState,
  parentNodes: readonly AxNode[],
  outline: SnapshotOutline,
  limits: SnapshotLimits,
  signal?: AbortSignal,
  onFrames?: (frames: readonly KnownFrame[]) => void,
): Promise<SnapshotOutline> {
  try {
    const collected = await collectChildFrames(session, parentNodes, signal)
    if (onFrames !== undefined) {
      onFrames(collected.frames
        .filter(frame => frame.error === undefined && frame.nodes.length > 0)
        .map(frame => ({
          frameId: frame.id,
          frameLoaderId: frame.loaderId,
          frameUrl: frame.url,
          ...(frame.ownerBackendNodeId !== undefined ? { ownerBackendNodeId: frame.ownerBackendNodeId } : {}),
          ...(frame.rootOwnerBackendNodeId !== undefined ? { rootOwnerBackendNodeId: frame.rootOwnerBackendNodeId } : {}),
          ...(frame.cdpSessionId !== undefined ? { cdpSessionId: frame.cdpSessionId } : {}),
        })))
    }
    if (collected.frames.length === 0 && collected.omitted === 0) return outline
    return graftFrames(outline, collected.frames, limits, collected.omitted)
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (error instanceof BrowserError && (error.code === 'BROWSER_JAVASCRIPT_DIALOG' || error.code === 'BROWSER_CONNECTION_LOST')) throw error
    return outline
  }
}
