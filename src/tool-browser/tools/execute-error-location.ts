export interface ExecuteScriptErrorLike {
  readonly phase: 'compile' | 'runtime'
  readonly name: string
  readonly message: string
  readonly stack?: string
}

export interface ExecuteErrorLocation {
  readonly line: number
  readonly column: number
  readonly snippet: string
}

const ASYNC_FUNCTION_LINE_OFFSET = 2
const SNIPPET_LIMIT = 600
const DEFAULT_STACK_LIMIT = 1200
const READABLE_SOURCE_NAME = 'webpage_execute'
const ELLIPSIS = '…'
const LINE_BREAK_PATTERN = /\r\n|[\n\r\u2028\u2029]/

interface ParsedFrame {
  readonly line: number
  readonly column: number
}

interface SnippetEntry {
  readonly prefix: string
  readonly content: string
  readonly isError: boolean
}

function isLineTerminator(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029'
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function stackHeaderCandidates(name: string, message: string): string[] {
  const candidates: string[] = []
  const add = (header: string): void => { if (!candidates.includes(header)) candidates.push(header) }
  if (name.length === 0) add(message)
  else if (message.length === 0) { add(name); add(`${name}: `) }
  else add(`${name}: ${message}`)
  if (name.length === 0) add(`Error: ${message}`)
  return candidates
}

function parseMarkerFrame(frameLine: string, marker: string): ParsedFrame | undefined {
  const trimmed = frameLine.trim()
  if (!trimmed.startsWith('at ')) return undefined
  let location = trimmed.slice(3).trim()
  if (location.length === 0) return undefined
  if (location.endsWith(')')) {
    const open = location.lastIndexOf(' (')
    if (open === -1) return undefined
    location = location.slice(open + 2, -1)
  }
  const match = /^(.+):(\d+):(\d+)$/.exec(location)
  if (match === null) return undefined
  const source = match[1]
  const lineText = match[2]
  const columnText = match[3]
  if (source === undefined || lineText === undefined || columnText === undefined) return undefined
  if (source !== marker) return undefined
  const line = Number(lineText)
  const column = Number(columnText)
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column)) return undefined
  if (line < 1 || column < 1) return undefined
  return { line, column }
}

function firstFrameAfterHeader(rest: string, marker: string): ParsedFrame | undefined {
  for (const rawLine of rest.split(LINE_BREAK_PATTERN)) {
    if (rawLine.trim().length === 0) continue
    return parseMarkerFrame(rawLine, marker)
  }
  return undefined
}

function splitCodeLines(code: string): string[] {
  return code.split(LINE_BREAK_PATTERN)
}

export function locateExecuteError(
  code: string,
  marker: string,
  error: ExecuteScriptErrorLike,
): ExecuteErrorLocation | undefined {
  if (error.phase !== 'runtime') return undefined
  if (typeof marker !== 'string' || marker.length === 0) return undefined
  if (typeof error.name !== 'string' || typeof error.message !== 'string') return undefined
  if (typeof error.stack !== 'string' || error.stack.length === 0) return undefined
  let rest: string | undefined
  for (const header of stackHeaderCandidates(error.name, error.message)) {
    if (!error.stack.startsWith(header)) continue
    const afterHeader = error.stack.slice(header.length)
    if (isLineTerminator(afterHeader.charAt(0))) { rest = afterHeader; break }
  }
  if (rest === undefined) return undefined
  const frame = firstFrameAfterHeader(rest, marker)
  if (frame === undefined) return undefined

  const lines = splitCodeLines(code)
  const userLine = frame.line - ASYNC_FUNCTION_LINE_OFFSET
  if (userLine < 1 || userLine > lines.length) return undefined
  const lineText = lines[userLine - 1]
  if (lineText === undefined) return undefined
  const userColumn = frame.column
  if (userColumn < 1 || userColumn > lineText.length) return undefined
  return {
    line: userLine,
    column: userColumn,
    snippet: buildSnippet(lines, userLine, userColumn),
  }
}

export function formatLimitedExecuteStack(
  stack: string | undefined,
  marker: string,
  limit: number = DEFAULT_STACK_LIMIT,
): string | undefined {
  if (typeof stack !== 'string' || stack.trim().length === 0) return undefined
  const readable = typeof marker === 'string' && marker.length > 0
    ? stack.split(marker).join(READABLE_SOURCE_NAME)
    : stack
  const max = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
    ? Math.floor(limit)
    : DEFAULT_STACK_LIMIT
  if (readable.length <= max) return readable
  if (max === 0) return ''
  const fullSuffix = `\n…（堆栈已截断，原长 ${readable.length} 字符）`
  const shortSuffix = '\n…（已截断）'
  if (max >= fullSuffix.length) {
    return cutPrefix(readable, max - fullSuffix.length) + fullSuffix
  }
  if (max >= shortSuffix.length) {
    return cutPrefix(readable, max - shortSuffix.length) + shortSuffix
  }
  return cutPrefix(readable, max)
}

function cutPrefix(text: string, length: number): string {
  if (length <= 0) return ''
  if (length >= text.length) return text
  let end = length
  if (isLowSurrogate(text.charCodeAt(end))) end -= 1
  return text.slice(0, end)
}

function buildSnippet(lines: readonly string[], errorLine: number, errorColumn: number): string {
  const firstLine = Math.max(1, errorLine - 1)
  const lastLine = Math.min(lines.length, errorLine + 1)
  const numberWidth = String(lastLine).length
  const entries: SnippetEntry[] = []
  for (let lineNumber = firstLine; lineNumber <= lastLine; lineNumber++) {
    const isError = lineNumber === errorLine
    const prefix = `${isError ? '>' : ' '} ${String(lineNumber).padStart(numberWidth)} | `
    entries.push({ prefix, content: lines[lineNumber - 1] ?? '', isError })
  }
  const newlineCount = Math.max(0, entries.length - 1)
  const prefixChars = entries.reduce((sum, entry) => sum + entry.prefix.length, 0)
  const available = Math.max(0, SNIPPET_LIMIT - prefixChars - newlineCount)
  const errorIndex = entries.findIndex(entry => entry.isError)
  const budgets = allocateContentBudgets(entries.map(entry => entry.content.length), available, errorIndex)
  return entries
    .map((entry, index) => {
      const content = trimContentAround(entry.content, errorColumn - 1, budgets[index] ?? 0)
      return entry.prefix + content
    })
    .join('\n')
}

function allocateContentBudgets(lengths: readonly number[], available: number, errorIndex: number): number[] {
  const budgets = lengths.map(() => 0)
  const total = lengths.reduce((sum, length) => sum + length, 0)
  if (total <= available) return [...lengths]
  if (errorIndex < 0 || errorIndex >= lengths.length) return budgets
  const errorLength = lengths[errorIndex] ?? 0
  const contextIndices = lengths.map((_, index) => index).filter(index => index !== errorIndex)
  if (contextIndices.length === 0) {
    budgets[errorIndex] = Math.min(errorLength, available)
    return budgets
  }
  const contextFloor = Math.min(32, Math.floor(available * 0.25 / contextIndices.length))
  let reserved = 0
  for (const index of contextIndices) {
    const floor = Math.min(lengths[index] ?? 0, contextFloor)
    budgets[index] = floor
    reserved += floor
  }
  budgets[errorIndex] = Math.min(errorLength, Math.max(0, available - reserved))
  let remaining = available - budgets.reduce((sum, budget) => sum + budget, 0)
  let open = contextIndices.filter(index => (budgets[index] ?? 0) < (lengths[index] ?? 0))
  while (remaining > 0 && open.length > 0) {
    const share = Math.max(1, Math.floor(remaining / open.length))
    for (const index of open) {
      const need = (lengths[index] ?? 0) - (budgets[index] ?? 0)
      const add = Math.min(share, need, remaining)
      budgets[index] = (budgets[index] ?? 0) + add
      remaining -= add
      if (remaining <= 0) break
    }
    open = open.filter(index => (budgets[index] ?? 0) < (lengths[index] ?? 0))
  }
  if (remaining > 0 && (budgets[errorIndex] ?? 0) < errorLength) {
    const add = Math.min(remaining, errorLength - (budgets[errorIndex] ?? 0))
    budgets[errorIndex] = (budgets[errorIndex] ?? 0) + add
  }
  return budgets
}

function trimContentAround(content: string, focusIndex: number, budget: number): string {
  if (budget <= 0) return ''
  if (content.length <= budget) return content
  if (budget === 1) return ELLIPSIS
  const focus = Math.min(Math.max(focusIndex, 0), Math.max(0, content.length - 1))
  const inner = budget - 2
  let start = Math.max(0, focus - Math.floor(inner / 2))
  if (start === 0) {
    return cutPrefix(content, budget - 1) + ELLIPSIS
  }
  if (start + inner >= content.length) {
    const tailStart = content.length - (budget - 1)
    return ELLIPSIS + cutPrefix(content.slice(tailStart), budget - 1)
  }
  start = Math.min(start, content.length - inner)
  return ELLIPSIS + cutPrefix(content.slice(start), inner) + ELLIPSIS
}
