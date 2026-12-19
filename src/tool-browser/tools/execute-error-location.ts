/**
 * webpage_execute 脚本错误定位与有限堆栈格式化。
 *
 * 纯函数模块，不依赖其他源码模块，也不读取异常对象上的自定义 getter：
 * 调用方从跨 CDP 信封里取出的 name/message/stack 已经是普通字符串。
 *
 * 实测口径（2026-12-19，Node 26.13.1 与真实 Headless Chromium 159 一致）：
 * - 包装器用 `new AsyncFunction(code + '\n//# sourceURL=' + marker)`；
 * - V8 在函数体前补两行，堆栈行号 = 用户行号 + 2；
 * - 列号是 1-based UTF-16 列（emoji 占 2 列，制表符占 1 列）；
 * - `\r\n`、`\r`、`\u2028`、`\u2029` 都算行终止符；
 * - 帧形如 `    at eval (marker:5:7)`、`at f (marker:5:22)`、
 *   `at async eval (marker:3:63)`，匿名帧可能是 `at marker:5:7`。
 */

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

/** V8 AsyncFunction 在函数体前固定补两行（`async function anonymous(\n) {\n`）。 */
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

/**
 * 返回可接受的堆栈头候选（按优先级）。
 * - 常规：`name: message`；message 为空：`name`；
 * - 实测 vitest 运行时对空 message 输出 `Error: `（带冒号空格），原生 Node/Chromium 输出 `Error`；
 * - 空 name 时 V8 只输出 message（Error.prototype.toString 语义）。
 */
function stackHeaderCandidates(name: string, message: string): string[] {
  const candidates: string[] = []
  const add = (header: string): void => { if (!candidates.includes(header)) candidates.push(header) }
  if (name.length === 0) add(message)
  else if (message.length === 0) { add(name); add(`${name}: `) }
  else add(`${name}: ${message}`)
  // vitest 的 Error.prepareStackTrace 用 `${name || 'Error'}: ${message || ''}`，空 name 时补 Error 前缀。
  if (name.length === 0) add(`Error: ${message}`)
  return candidates
}

/**
 * 严格解析单个 V8 帧：只接受源名恰为 marker 的帧，不匹配时返回 undefined。
 * 外部脚本、`<anonymous>`、`async Promise.all (index 0)` 等都会在这里被拒绝。
 */
function parseMarkerFrame(frameLine: string, marker: string): ParsedFrame | undefined {
  const trimmed = frameLine.trim()
  if (!trimmed.startsWith('at ')) return undefined
  let location = trimmed.slice(3).trim()
  if (location.length === 0) return undefined
  // `at f (marker:5:22)` / `at async eval (marker:3:63)`：取最后一个 ` (` 到末尾 `)` 之间。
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

/** 从 stack 头之后的第一个非空行取首帧；首帧不是 marker 帧就整体放弃定位。 */
function firstFrameAfterHeader(rest: string, marker: string): ParsedFrame | undefined {
  for (const rawLine of rest.split(LINE_BREAK_PATTERN)) {
    if (rawLine.trim().length === 0) continue
    return parseMarkerFrame(rawLine, marker)
  }
  return undefined
}

/** 与 V8 一致按行终止符切分用户代码，保留空行以便行号对齐。 */
function splitCodeLines(code: string): string[] {
  return code.split(LINE_BREAK_PATTERN)
}

/**
 * 把异常映射回用户代码的 1-based 行列号，并生成有限长度的代码片段。
 *
 * 只信任以 `${name}: ${message}`（message 为空时 `${name}`）开头的 stack：
 * 先剥掉整段头（含 message 内的换行），再取首个帧，避免 message 里伪造的 at 帧被当成位置。
 * 另外兼容 vitest `Error.prepareStackTrace` 对空 message/空 name 的头格式（`Error: ` / `Error: message`），
 * 原生 Node 与真实 Chromium 的堆栈头仍是 `Error` / `message`。
 * 编译错误、抛字符串、外部脚本首帧、伪造 stack、越界行列都返回 undefined。
 */
export function locateExecuteError(
  code: string,
  marker: string,
  error: ExecuteScriptErrorLike,
): ExecuteErrorLocation | undefined {
  if (error.phase !== 'runtime') return undefined
  if (typeof marker !== 'string' || marker.length === 0) return undefined
  if (typeof error.name !== 'string' || typeof error.message !== 'string') return undefined
  if (typeof error.stack !== 'string' || error.stack.length === 0) return undefined
  // 只信任与 name/message 完全一致的头；先剥掉整段头（含 message 内的换行）再找首帧。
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

/**
 * 把堆栈里的 marker 换成人能读的源名，并限制总长度。
 * 输入已经是普通字符串，不读取任何对象的 getter/toString；空堆栈返回 undefined。
 */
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

/** 按 UTF-16 码元截断，但不把代理对切成半个字符。 */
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

/** 在总预算内先保证错误行，再给上下文行分配；返回值之和不超过 available。 */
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
  // 先给上下文行留一小段，剩余优先给错误行；错误行很短时剩余再回流到上下文。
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

/** 超长行围绕错误列裁剪并加省略号；focusIndex 为 0-based UTF-16 下标。 */
function trimContentAround(content: string, focusIndex: number, budget: number): string {
  if (budget <= 0) return ''
  if (content.length <= budget) return content
  if (budget === 1) return ELLIPSIS
  const focus = Math.min(Math.max(focusIndex, 0), Math.max(0, content.length - 1))
  const inner = budget - 2
  let start = Math.max(0, focus - Math.floor(inner / 2))
  if (start === 0) {
    // 靠左边界：只裁右侧，省下的左省略号位置换成正文。
    return cutPrefix(content, budget - 1) + ELLIPSIS
  }
  if (start + inner >= content.length) {
    // 靠右边界：只裁左侧，保留尾部预算给正文。
    const tailStart = content.length - (budget - 1)
    return ELLIPSIS + cutPrefix(content.slice(tailStart), budget - 1)
  }
  start = Math.min(start, content.length - inner)
  return ELLIPSIS + cutPrefix(content.slice(start), inner) + ELLIPSIS
}
