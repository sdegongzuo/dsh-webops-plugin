export interface WireImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name: string | undefined
}

export interface BrowserCall {
  readonly ptcBatchIndex?: number
  readonly callId: string
  readonly toolName: string
  readonly settled: boolean
  readonly isError: boolean
  readonly argsRaw: string
  readonly resultText: string
  readonly image: WireImageRef | undefined
}

export interface BrowserObservation {
  readonly latest: BrowserCall | undefined
  readonly running: boolean
  readonly url: string | undefined
  readonly title: string | undefined
  readonly sessionId: string | undefined
  readonly calls: number
  readonly snapshots: number
  readonly screenshots: number
  readonly failures: number
}

export const BROWSER_TOOL_PREFIX = 'webpage_'

const EMPTY_TITLE_PREFIX = '(empty — the document sets no <title>'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value as readonly unknown[] : []
}

export function isBrowserToolName(name: unknown): name is string {
  return typeof name === 'string' && name.startsWith(BROWSER_TOOL_PREFIX)
}

function textOf(content: unknown): string {
  const parts: string[] = []
  for (const part of asArray(content)) {
    const block = asRecord(part)
    if (block === undefined || block.type !== 'text') continue
    const text = asString(block.text)
    if (text !== undefined && text !== '') parts.push(text)
  }
  return parts.join('\n')
}

function imageOf(content: unknown): WireImageRef | undefined {
  for (const part of asArray(content)) {
    const block = asRecord(part)
    if (block === undefined || block.type !== 'image') continue
    const ref = asRecord(block.attachment)
    if (ref === undefined) continue
    const attachmentId = asString(ref.attachmentId)
    const mediaType = asString(ref.mediaType)
    if (attachmentId === undefined || mediaType === undefined) continue
    return {
      attachmentId,
      mediaType,
      bytes: asNumber(ref.bytes),
      width: asNumber(ref.width),
      height: asNumber(ref.height),
      name: asString(ref.name),
    }
  }
  return undefined
}

export function parseBrowserUrl(argsRaw: string): string | undefined {
  if (argsRaw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(argsRaw)
  } catch {
    return undefined
  }
  const record = asRecord(parsed)
  const url = record === undefined ? undefined : asString(record.url)
  return url === undefined || url === '' ? undefined : url
}

export interface PageObservation {
  readonly url: string
  readonly title: string | undefined
  readonly sessionId: string | undefined
  readonly epoch: number | undefined
}

const SESSION_ID_PATTERN = /session_id=([^\s),]+)/

const EPOCH_TAIL = /, ref epoch (\d+)\)?\.?$/

// 首屏观察回执在固定前言之后才给出 URL/title/session_id；只跳过固定前言，
// 避免把不可信页面正文当作回执头解析。
const NAVIGATION_PREAMBLE = new Set([
  '',
  'First-screen observation after navigation:',
  'Use visible facts and current refs here directly when sufficient. Read again only for missing evidence or changes, and verify writes.',
])

function receiptHeaderLines(lines: readonly string[]): string[] {
  if (!/^http_status=\d+$/.test(lines[0] ?? '')) return lines.slice(0, 3)
  let index = 1
  while (index < lines.length && NAVIGATION_PREAMBLE.has(lines[index] ?? '')) index += 1
  return lines.slice(index, index + 3)
}

function parseAtPayload(payload: string): { url: string; title: string | undefined; epoch: number | undefined } | undefined {
  const epochMatch = EPOCH_TAIL.exec(payload)
  const epoch = epochMatch === null ? undefined : Number(epochMatch[1])
  const body = epochMatch === null ? payload : payload.slice(0, epochMatch.index)
  const dash = body.indexOf(' — ')
  const url = dash === -1 ? body : body.slice(0, dash)
  const title = dash === -1 ? undefined : body.slice(dash + ' — '.length)
  if (!/^https?:\/\/\S+$/.test(url)) return undefined
  return { url, title, epoch }
}

// 只解析行首锚定的工具回执头；页面正文不可信，不能让它伪造 session_id / url / title。
export function observedPage(call: BrowserCall): PageObservation | undefined {
  if (!call.settled || call.isError || call.resultText === '') return undefined
  const allLines = call.resultText.split('\n')
  const firstLine = allLines[0] ?? ''
  switch (call.toolName) {
    case 'webpage_open':
    case 'webpage_navigate':
    case 'webpage_snapshot': {
      const lines = receiptHeaderLines(allLines)
      const url = lines[0] ?? ''
      if (!/^https?:\/\/\S+$/.test(url)) return undefined
      let title: string | undefined
      let sessionId: string | undefined
      let epoch: number | undefined
      for (const line of lines.slice(1)) {
        const titleMatch = /^title: (.*)$/.exec(line)
        if (titleMatch !== null) {
          const raw = titleMatch[1]
          title = raw === undefined || raw === '' || raw.startsWith(EMPTY_TITLE_PREFIX) ? undefined : raw
          continue
        }
        const sessionMatch = /^session_id=(\S+)/.exec(line)
        if (sessionMatch !== null) {
          sessionId = sessionMatch[1]
          const epochMatch = /ref epoch (\d+)/.exec(line)
          epoch = epochMatch === null ? undefined : Number(epochMatch[1])
        }
      }
      return { url, title, sessionId, epoch }
    }
    case 'webpage_click':
    case 'webpage_hover':
    case 'webpage_drag':
    case 'webpage_fill':
    case 'webpage_press':
    case 'webpage_scroll':
    case 'webpage_mouse':
    case 'webpage_input':
    case 'webpage_wait':
    case 'webpage_interact': {
      if (!/^\S+ done on session_id=/.test(firstLine)) return undefined
      const at = firstLine.indexOf('(now at ')
      if (at === -1) return undefined
      const payload = parseAtPayload(firstLine.slice(at + '(now at '.length).replace(/\)\.?$/, ''))
      if (payload === undefined) return undefined
      return { url: payload.url, title: payload.title, sessionId: SESSION_ID_PATTERN.exec(firstLine)?.[1], epoch: payload.epoch }
    }
    case 'webpage_execute': {
      const at = firstLine.indexOf('(at ')
      if (at === -1) return undefined
      const payload = parseAtPayload(firstLine.slice(at + '(at '.length).replace(/\)$/, ''))
      if (payload === undefined) return undefined
      return { url: payload.url, title: payload.title, sessionId: SESSION_ID_PATTERN.exec(firstLine)?.[1], epoch: payload.epoch }
    }
    case 'webpage_tabs': {
      if (!/HELD BY THIS CONVERSATION|Your held tab\(s\) now:|your held tab\(s\) are:/.test(firstLine)) return undefined
      const row = /^- session_id=(\S+) \[foreground\] — (https?:\/\/\S+?)(?: \((.*?)\))?(?: \| .*)?$/m.exec(call.resultText)
      if (row === null || row[1] === undefined || row[2] === undefined) return undefined
      return { url: row[2], title: row[3] === '' ? undefined : row[3], sessionId: row[1], epoch: undefined }
    }
    default:
      return undefined
  }
}

export function callFromBlock(block: unknown, toolName: string): BrowserCall {
  const record = asRecord(block) ?? {}
  const settled = record.kind === 'tool-result'
  const call = asRecord(record.call)
  return {
    callId: asString(record.callId) ?? '',
    toolName,
    settled,
    isError: record.isError === true,
    argsRaw: (settled ? asString(call?.argsRaw) : asString(record.argsRaw)) ?? '',
    resultText: settled ? textOf(record.content) : '',
    image: settled ? imageOf(record.content) : undefined,
  }
}

export function browserCallsFrom(chatSnapshot: unknown): readonly BrowserCall[] {
  const root = asRecord(chatSnapshot)
  if (root === undefined) return []
  // DSH 0.4+ 的 useTrajectory 快照直接给出 eventNodes/runningCalls；旧版 useChat 放在 legacy 下。
  const legacy = asRecord(root.legacy)
  const nodes = legacy?.nodes ?? root.eventNodes
  const runningCalls = legacy?.runningCalls ?? root.runningCalls
  if (nodes === undefined && runningCalls === undefined) return []
  const calls: BrowserCall[] = []
  const visited = new WeakSet<object>()
  const callIndices = new Map<string, number>()

  let batchCount = 0
  const batches = new Map<string, number>()
  function visit(node: unknown, ptcBatchIndex?: number): void {
    const record = asRecord(node)
    if (record === undefined || visited.has(record)) return
    visited.add(record)

    const name = record.kind === 'tool-result' ? asRecord(record.call)?.name : record.name
    if (name === 'run_code') {
      const id = typeof record.callId === 'string' ? record.callId : ''
      ptcBatchIndex = batches.get(id) ?? ++batchCount
      if (id !== '') batches.set(id, ptcBatchIndex)
    }
    if (isBrowserToolName(name)) {
      const raw = callFromBlock(record, name)
      const call = ptcBatchIndex === undefined ? raw : { ...raw, ptcBatchIndex }
      const index = callIndices.get(call.callId)
      if (index === undefined) {
        if (call.callId !== '') callIndices.set(call.callId, calls.length)
        calls.push(call)
      } else {
        const previous = calls[index]
        if (previous !== undefined) {
          const best = call.settled && !previous.settled ? call : previous
          const batch = previous.ptcBatchIndex ?? ptcBatchIndex
          calls[index] = batch === undefined ? best : { ...best, ptcBatchIndex: batch }
        }
      }
    }

    for (const child of asArray(record.subCalls)) visit(child, ptcBatchIndex)
  }

  for (const node of asArray(nodes)) {
    if (asRecord(node)?.kind === 'tool-result') visit(node)
  }
  for (const node of asArray(runningCalls)) visit(node)
  return calls
}

export function observeBrowser(calls: readonly BrowserCall[]): BrowserObservation {
  let url: string | undefined
  let title: string | undefined
  let sessionId: string | undefined
  const sessionEpochs = new Map<string, number>()
  let running = false
  let snapshots = 0
  let screenshots = 0
  let failures = 0
  for (const call of calls) {
    if (!call.settled) running = true
    if (call.settled && call.isError) failures += 1
    if (call.toolName === 'webpage_snapshot') snapshots += 1
    if (call.toolName === 'webpage_screenshot' || (call.toolName === 'webpage_debug' && /"action"\s*:\s*"screenshot"/.test(call.argsRaw))) screenshots += 1
    const observed = observedPage(call)
    if (observed !== undefined) {
      if (observed.sessionId !== undefined) {
        const prevEpoch = sessionEpochs.get(observed.sessionId)
        if (observed.epoch === undefined) {
          if (prevEpoch !== undefined && call.toolName !== 'webpage_tabs') continue
        } else {
          if (prevEpoch !== undefined && observed.epoch < prevEpoch) continue
          sessionEpochs.set(observed.sessionId, Math.max(prevEpoch ?? observed.epoch, observed.epoch))
        }
      }
      const samePage = sessionId === observed.sessionId && url === observed.url
      title = observed.title ?? (samePage ? title : undefined)
      url = observed.url
      sessionId = observed.sessionId
      continue
    }
    if (call.settled && !call.isError && (call.toolName === 'webpage_open' || call.toolName === 'webpage_navigate')) {
      const argUrl = parseBrowserUrl(call.argsRaw)
      if (argUrl !== undefined) {
        url = argUrl
        title = undefined
        sessionId = undefined
      }
    }
  }
  return {
    latest: calls.at(-1),
    running,
    url,
    title,
    sessionId,
    calls: calls.length,
    snapshots,
    screenshots,
    failures,
  }
}

export interface PageVisit {
  readonly url: string
  readonly title: string | undefined
  readonly sessionId: string | undefined
  readonly order: number
  readonly ok: boolean
}

export function visitedPages(calls: readonly BrowserCall[]): readonly PageVisit[] {
  const visited = new Map<string, { title: string | undefined; sessionId: string | undefined; order: number }>()
  const failed = new Map<string, number>()
  for (const [order, call] of calls.entries()) {
    if (!call.settled) continue
    if (call.isError) {
      const target = parseBrowserUrl(call.argsRaw)
      if (target !== undefined && !failed.has(target)) failed.set(target, order)
      continue
    }
    const observed = observedPage(call)
    const fallback = observed === undefined && (call.toolName === 'webpage_open' || call.toolName === 'webpage_navigate')
      ? parseBrowserUrl(call.argsRaw)
      : undefined
    const url = observed?.url ?? fallback
    if (url === undefined) continue
    const existing = visited.get(url)
    if (existing === undefined) {
      visited.set(url, { title: observed?.title, sessionId: observed?.sessionId, order })
      continue
    }
    if (existing.title === undefined && observed?.title !== undefined) existing.title = observed.title
    if (existing.sessionId === undefined && observed?.sessionId !== undefined) existing.sessionId = observed.sessionId
  }
  const visits: PageVisit[] = []
  for (const [url, entry] of visited) {
    visits.push({ url, title: entry.title, sessionId: entry.sessionId, order: entry.order, ok: true })
  }
  for (const [url, order] of failed) {
    visits.push({ url, title: undefined, sessionId: undefined, order, ok: false })
  }
  return visits.sort((left, right) => left.order - right.order)
}
