import { describe, expect, it } from 'vitest'
import {
  formatLimitedExecuteStack,
  locateExecuteError,
  type ExecuteScriptErrorLike,
} from './execute-error-location.ts'

// 与包装器一致：`new AsyncFunction(code + '\n//# sourceURL=' + marker)`。
// 实测口径（2026-12-19）：Node 26.13.1 与真实 Headless Chromium 159 的偏移一致——
// 堆栈行号 = 用户行号 + 2，列号是 1-based UTF-16 列（emoji 占 2 列，制表符占 1 列），
// `\r\n`、`\r`、`\u2028`、`\u2029` 都算行终止符。
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => () => Promise<unknown>
const MARKER = 'exec-marker-1'

async function captureRuntimeError(code: string, marker = MARKER): Promise<ExecuteScriptErrorLike> {
  try {
    await new AsyncFunction(code + '\n//# sourceURL=' + marker)()
  } catch (error) {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
      return { phase: 'runtime', name: 'Error', message: String(error) }
    }
    const record = error as { name?: unknown; message?: unknown; stack?: unknown }
    const name = typeof record.name === 'string' ? record.name : 'Error'
    const message = typeof record.message === 'string' ? record.message : 'unknown'
    return {
      phase: 'runtime',
      name,
      message,
      ...(typeof record.stack === 'string' ? { stack: record.stack } : {}),
    }
  }
  throw new Error('expected the script to throw')
}

function captureCompileError(code: string, marker = MARKER): ExecuteScriptErrorLike {
  try {
    new AsyncFunction(code + '\n//# sourceURL=' + marker)
  } catch (error) {
    const record = error as { name?: unknown; message?: unknown; stack?: unknown }
    return {
      phase: 'compile',
      name: typeof record.name === 'string' ? record.name : 'Error',
      message: typeof record.message === 'string' ? record.message : 'unknown',
      ...(typeof record.stack === 'string' ? { stack: record.stack } : {}),
    }
  }
  throw new Error('expected compilation to fail')
}

function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)
}

describe('locateExecuteError', () => {
  it('maps a multi-line synchronous throw to the user line and column', async () => {
    const code = 'const a = 1\nthrow new Error("boom")'
    const error = await captureRuntimeError(code)
    // 真实 V8 帧：用户第 2 行 -> 堆栈第 4 行，列 7 指向 `new`。
    expect(error.stack).toContain(`at eval (${MARKER}:4:7)`)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 2,
      column: 7,
      snippet: ['  1 | const a = 1', '> 2 | throw new Error("boom")'].join('\n'),
    })
  })

  it('locates an error thrown after await', async () => {
    const code = [
      'const value = await Promise.resolve(1)',
      'if (value === 1) {',
      '  throw new Error("after await")',
      '}',
    ].join('\n')
    const error = await captureRuntimeError(code)
    expect(error.stack).toContain(`at eval (${MARKER}:5:9)`)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 3,
      column: 9,
      snippet: [
        '  2 | if (value === 1) {',
        '> 3 |   throw new Error("after await")',
        '  4 | }',
      ].join('\n'),
    })
  })

  it('locates a frame inside a function called from the async body', async () => {
    const code = [
      'function inner() {',
      '  throw new Error("inner")',
      '}',
      'await inner()',
    ].join('\n')
    const error = await captureRuntimeError(code)
    // 首帧是函数内部帧 `at inner (marker:4:9)`，不是最外层 eval 帧。
    expect(error.stack).toContain(`at inner (${MARKER}:4:9)`)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 2,
      column: 9,
      snippet: [
        '  1 | function inner() {',
        '> 2 |   throw new Error("inner")',
        '  3 | }',
      ].join('\n'),
    })
  })

  it('uses the first marker frame even when a later frame is async eval', async () => {
    const code = [
      'async function g() {',
      '  await null',
      '  throw new Error("deep")',
      '}',
      'await g()',
    ].join('\n')
    const error = await captureRuntimeError(code)
    expect(error.stack).toContain(`at g (${MARKER}:5:9)`)
    // 用户第 5 行 -> 堆栈第 7 行；vitest 下外层帧是 `at eval`，原生顶层 await 是 `at async eval`。
    expect(error.stack).toMatch(new RegExp(`at (?:async )?eval \\(${MARKER}:7:1\\)`))
    expect(locateExecuteError(code, MARKER, error)).toMatchObject({ line: 3, column: 9 })
  })

  it('parses an async eval frame as the first frame', () => {
    // 真实 Chromium/Node 都出现过 `at async eval (marker:4:1)` 这种形状；
    // 这里直接按实测形状构造首帧，验证解析器接受 async 前缀。
    const code = '// ' + 'a'.repeat(70)
    const error: ExecuteScriptErrorLike = {
      phase: 'runtime',
      name: 'Error',
      message: 'after await',
      stack: `Error: after await\n    at async eval (${MARKER}:3:63)\n    at async <anonymous>:1:197`,
    }
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 1,
      column: 63,
      snippet: `> 1 | ${code}`,
    })
  })

  it('parses an anonymous marker frame without a function name', () => {
    const code = 'throw new Error("anon")'
    const error: ExecuteScriptErrorLike = {
      phase: 'runtime',
      name: 'Error',
      message: 'anon',
      stack: `Error: anon\n    at ${MARKER}:3:7\n    at <anonymous>:1:1`,
    }
    expect(locateExecuteError(code, MARKER, error)).toMatchObject({ line: 1, column: 7 })
  })

  it('handles CRLF code without leaking carriage returns into the snippet', async () => {
    const code = 'const a = 1;\r\nconst b = 2;\r\nthrow new Error("crlf")'
    const error = await captureRuntimeError(code)
    expect(error.stack).toContain(`at eval (${MARKER}:5:7)`)
    const location = locateExecuteError(code, MARKER, error)
    expect(location).toEqual({
      line: 3,
      column: 7,
      snippet: ['  2 | const b = 2;', '> 3 | throw new Error("crlf")'].join('\n'),
    })
    expect(location?.snippet).not.toContain('\r')
  })

  it('counts columns in UTF-16 code units with emoji and tabs', async () => {
    const code = 'const label = "😀";\tconst value = null; value.x'
    const error = await captureRuntimeError(code)
    // 1-based UTF-16：emoji 占 2 列，制表符占 1 列；`x` 在 0-based 46 -> 列 47。
    expect(code.indexOf('value.x')).toBe(40)
    expect(error.stack).toContain(`at eval (${MARKER}:3:47)`)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 1,
      column: 47,
      snippet: `> 1 | ${code}`,
    })
  })

  it('counts leading tabs as one UTF-16 column each', async () => {
    const code = '\t\tthrow new Error("tab")'
    const error = await captureRuntimeError(code)
    expect(error.stack).toContain(`at eval (${MARKER}:3:9)`)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 1,
      column: 9,
      snippet: `> 1 | ${code}`,
    })
  })

  it('handles the first line boundary without a previous line', async () => {
    const code = 'throw new Error("first")\nconst b = 2'
    const error = await captureRuntimeError(code)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 1,
      column: 7,
      snippet: ['> 1 | throw new Error("first")', '  2 | const b = 2'].join('\n'),
    })
  })

  it('handles the last line boundary without a next line', async () => {
    const code = 'const a = 1\nconst b = 2\nthrow new Error("last")'
    const error = await captureRuntimeError(code)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 3,
      column: 7,
      snippet: ['  2 | const b = 2', '> 3 | throw new Error("last")'].join('\n'),
    })
  })

  it('handles a single-line script', async () => {
    const code = 'throw new Error("only")'
    const error = await captureRuntimeError(code)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 1,
      column: 7,
      snippet: '> 1 | throw new Error("only")',
    })
  })

  it('trims three long lines around the error column within 600 characters', async () => {
    const before = `const before = "${'a'.repeat(1200)}"`
    const errorLine = `const middle = "${'b'.repeat(1200)}"; null.boom; const tail = "${'c'.repeat(1200)}"`
    const after = `const after = "${'d'.repeat(1200)}"`
    const code = [before, errorLine, after].join('\n')
    const error = await captureRuntimeError(code)
    const location = locateExecuteError(code, MARKER, error)
    expect(location).toBeDefined()
    expect(location?.line).toBe(2)
    expect(location?.column).toBe(errorLine.indexOf('boom') + 1)
    expect(location?.snippet.length).toBeLessThanOrEqual(600)
    const snippetLines = location?.snippet.split('\n') ?? []
    expect(snippetLines).toHaveLength(3)
    expect(snippetLines[0]?.startsWith('  1 | ')).toBe(true)
    expect(snippetLines[1]?.startsWith('> 2 | ')).toBe(true)
    expect(snippetLines[2]?.startsWith('  3 | ')).toBe(true)
    expect(snippetLines[1]).toContain('null.boom')
    expect(snippetLines[1]).toContain('…')
  })

  it('keeps a single long error line within 600 characters around the column', async () => {
    const code = `const value = "${'a'.repeat(2000)}"; null.boom; "${'b'.repeat(2000)}"`
    const error = await captureRuntimeError(code)
    const location = locateExecuteError(code, MARKER, error)
    expect(location?.line).toBe(1)
    expect(location?.column).toBe(code.indexOf('boom') + 1)
    expect(location?.snippet.length).toBeLessThanOrEqual(600)
    expect(location?.snippet.startsWith('> 1 | ')).toBe(true)
    expect(location?.snippet).toContain('null.boom')
    expect(location?.snippet).toContain('…')
  })

  it('does not add a leading ellipsis when the error is near the start of a long line', async () => {
    const code = `null.boom; "${'b'.repeat(3000)}"`
    const error = await captureRuntimeError(code)
    const location = locateExecuteError(code, MARKER, error)
    expect(location?.line).toBe(1)
    expect(location?.column).toBe(6)
    expect(location?.snippet.length).toBeLessThanOrEqual(600)
    expect(location?.snippet.startsWith('> 1 | null.boom')).toBe(true)
    expect(location?.snippet.endsWith('…')).toBe(true)
  })

  it('does not add a trailing ellipsis when the error is near the end of a long line', async () => {
    const code = `const value = "${'a'.repeat(3000)}"; null.boom`
    const error = await captureRuntimeError(code)
    const location = locateExecuteError(code, MARKER, error)
    expect(location?.line).toBe(1)
    expect(location?.column).toBe(code.indexOf('boom') + 1)
    expect(location?.snippet.length).toBeLessThanOrEqual(600)
    expect(location?.snippet.startsWith('> 1 | …')).toBe(true)
    expect(location?.snippet.endsWith('null.boom')).toBe(true)
  })

  it('returns undefined for a compile error even when the stack looks locatable', () => {
    const code = 'const x = ;'
    const error = captureCompileError(code)
    expect(error.phase).toBe('compile')
    expect(locateExecuteError(code, MARKER, error)).toBeUndefined()
    expect(locateExecuteError(code, MARKER, {
      ...error,
      stack: `SyntaxError: ${error.message}\n    at eval (${MARKER}:3:1)`,
    })).toBeUndefined()
  })

  it('returns undefined when the first frame is an external script', () => {
    const code = 'throw new Error("external")'
    const base: ExecuteScriptErrorLike = { phase: 'runtime', name: 'Error', message: 'external' }
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `Error: external\n    at Object.<anonymous> (https://example.com/app.js:10:5)\n    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `Error: external\n    at <anonymous>:1:1\n    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `Error: external\n    at async Promise.all (index 0)\n    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
  })

  it('strips a message containing a forged frame before reading the first real frame', async () => {
    const code = `throw new Error("x\\n    at eval (${MARKER}:99:1)")`
    const error = await captureRuntimeError(code)
    expect(error.message).toContain(`\n    at eval (${MARKER}:99:1)`)
    expect(error.stack).toContain(`Error: x\n    at eval (${MARKER}:99:1)\n    at eval (${MARKER}:3:7)`)
    expect(locateExecuteError(code, MARKER, error)).toEqual({
      line: 1,
      column: 7,
      snippet: `> 1 | ${code}`,
    })
  })

  it('ignores a forged frame inside message even when it points at a valid earlier column', async () => {
    const code = `throw new Error("boom\\n    at eval (${MARKER}:3:1)")`
    const error = await captureRuntimeError(code)
    // 伪造帧声称列 1；真实帧是列 7。
    expect(error.stack).toContain(`Error: boom\n    at eval (${MARKER}:3:1)\n    at eval (${MARKER}:3:7)`)
    expect(locateExecuteError(code, MARKER, error)).toMatchObject({ line: 1, column: 7 })
  })

  it('rejects forged stacks whose header does not match name and message', () => {
    const code = 'throw new Error("boom")'
    const base: ExecuteScriptErrorLike = { phase: 'runtime', name: 'Error', message: 'boom' }
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `TypeError: boom\n    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `Error: boom    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, {
      ...base,
      stack: `Error: boom\nnot a frame\n    at eval (${MARKER}:3:7)`,
    })).toBeUndefined()
  })

  it('rejects marker frames outside the user code range', () => {
    const code = 'throw new Error("boom")'
    expect(code.length).toBe(23)
    const base: ExecuteScriptErrorLike = { phase: 'runtime', name: 'Error', message: 'boom' }
    const withStack = (frame: string): ExecuteScriptErrorLike => ({ ...base, stack: `Error: boom\n    at eval (${frame})` })
    // 包装器两行（堆栈 1/2 行）与越界行。
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:1:1`))).toBeUndefined()
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:2:1`))).toBeUndefined()
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:4:1`))).toBeUndefined()
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:99:1`))).toBeUndefined()
    // 列 0 与列 24（行宽 23，列必须落在 1..23）。
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:3:0`))).toBeUndefined()
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:3:24`))).toBeUndefined()
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:3:9999`))).toBeUndefined()
    // 源名必须与 marker 完全相等。
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}-x:3:7`))).toBeUndefined()
    // 边界内的列 23 仍然有效。
    expect(locateExecuteError(code, MARKER, withStack(`${MARKER}:3:23`))).toMatchObject({ line: 1, column: 23 })
  })

  it('returns undefined for a thrown string, missing stack, empty stack, or empty marker', async () => {
    const thrown = await captureRuntimeError('throw "just a string"')
    expect(thrown.stack).toBeUndefined()
    expect(locateExecuteError('throw "just a string"', MARKER, thrown)).toBeUndefined()
    const noStack: ExecuteScriptErrorLike = { phase: 'runtime', name: 'Error', message: 'just a string' }
    expect(locateExecuteError('throw "just a string"', MARKER, noStack)).toBeUndefined()
    const code = 'throw new Error("boom")'
    const base: ExecuteScriptErrorLike = { phase: 'runtime', name: 'Error', message: 'boom' }
    expect(locateExecuteError(code, MARKER, { ...base, stack: '' })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, { ...base, stack: `Error: boom` })).toBeUndefined()
    expect(locateExecuteError(code, MARKER, { ...base, stack: `Error: boom\n` })).toBeUndefined()
    expect(locateExecuteError(code, '', { ...base, stack: `Error: boom\n    at eval (:3:7)` })).toBeUndefined()
  })

  it('supports errors with an empty name or an empty message', async () => {
    const emptyMessageCode = 'throw new Error()'
    const emptyMessage = await captureRuntimeError(emptyMessageCode)
    expect(emptyMessage.stack).toContain(`at eval (${MARKER}:3:7)`)
    expect(locateExecuteError(emptyMessageCode, MARKER, emptyMessage)).toMatchObject({ line: 1, column: 7 })
    // 原生 Node/Chromium 的空 message 堆栈头是 `Error`（无冒号），vitest 的 prepareStackTrace 是 `Error: `。
    expect(locateExecuteError(emptyMessageCode, MARKER, {
      phase: 'runtime',
      name: 'Error',
      message: '',
      stack: `Error\n    at eval (${MARKER}:3:7)\n    at <anonymous>:1:1`,
    })).toMatchObject({ line: 1, column: 7 })

    const emptyNameCode = 'const e = new Error("noname"); e.name = ""; throw e'
    const emptyName = await captureRuntimeError(emptyNameCode)
    expect(emptyName.stack).toMatch(/^(?:noname|Error: noname)\n/)
    expect(locateExecuteError(emptyNameCode, MARKER, emptyName)).toMatchObject({ line: 1, column: 11 })
    // 原生 V8 空 name 只输出 message，不带 `Error:` 前缀。
    expect(locateExecuteError(emptyNameCode, MARKER, {
      phase: 'runtime',
      name: '',
      message: 'noname',
      stack: `noname\n    at eval (${MARKER}:3:11)\n    at <anonymous>:1:1`,
    })).toMatchObject({ line: 1, column: 11 })
  })
})

describe('formatLimitedExecuteStack', () => {
  it('returns undefined for an empty stack without touching hostile objects', () => {
    expect(formatLimitedExecuteStack(undefined, MARKER)).toBeUndefined()
    expect(formatLimitedExecuteStack('', MARKER)).toBeUndefined()
    expect(formatLimitedExecuteStack('   \n  ', MARKER)).toBeUndefined()
    let getterCalls = 0
    const hostile = {
      get length() { getterCalls += 1; return 10 },
      get toString() { getterCalls += 1; return () => 'x' },
    }
    expect(formatLimitedExecuteStack(hostile as unknown as string, MARKER)).toBeUndefined()
    expect(getterCalls).toBe(0)
  })

  it('replaces every marker occurrence with webpage_execute', () => {
    const stack = `Error: boom\n    at eval (${MARKER}:3:7)\n    at f (${MARKER}:4:2)`
    expect(formatLimitedExecuteStack(stack, MARKER)).toBe(
      'Error: boom\n    at eval (webpage_execute:3:7)\n    at f (webpage_execute:4:2)',
    )
    expect(formatLimitedExecuteStack(stack, MARKER)).not.toContain(MARKER)
  })

  it('keeps stacks within the default 1200-character limit and appends a tail hint', () => {
    const stack = 'Error: x\n' + Array.from({ length: 120 }, (_, index) => `    at f (${MARKER}:${index + 3}:7)`).join('\n')
    expect(stack.length).toBeGreaterThan(1200)
    const result = formatLimitedExecuteStack(stack, MARKER)
    expect(result).toBeDefined()
    expect(result?.length).toBeLessThanOrEqual(1200)
    expect(result?.startsWith('Error: x\n    at f (webpage_execute:3:7)')).toBe(true)
    expect(result).toContain('堆栈已截断')
    expect(result).toContain('原长')
    expect(result).not.toContain(MARKER)
  })

  it('honors a custom limit and keeps a shorter tail hint when the full hint cannot fit', () => {
    const stack = 'Error: boom\n' + Array.from({ length: 10 }, (_, index) => `    at f (${MARKER}:${index + 3}:7)`).join('\n')
    const limit80 = formatLimitedExecuteStack(stack, MARKER, 80)
    expect(limit80).toBeDefined()
    expect(limit80?.length).toBeLessThanOrEqual(80)
    expect(limit80).toContain('截断')

    const long = `Error: ${'x'.repeat(500)}`
    const limit10 = formatLimitedExecuteStack(long, MARKER, 10)
    expect(limit10).toBe('Err\n…（已截断）')
    expect(limit10?.length).toBe(10)

    expect(formatLimitedExecuteStack(long, MARKER, 3)).toBe('Err')
    expect(formatLimitedExecuteStack(long, MARKER, 0)).toBe('')
  })

  it('does not split a surrogate pair when truncating', () => {
    const stack = '😀'.repeat(20) + MARKER
    const result = formatLimitedExecuteStack(stack, MARKER, 10)
    expect(result).toBeDefined()
    expect(result?.length).toBeLessThanOrEqual(10)
    expect(hasLoneSurrogate(result ?? '')).toBe(false)
  })

  it('leaves stacks without the marker unchanged and treats an empty marker as no replacement', () => {
    const stack = 'Error: boom\n    at eval (other:3:7)'
    expect(formatLimitedExecuteStack(stack, MARKER)).toBe(stack)
    expect(formatLimitedExecuteStack(stack, '')).toBe(stack)
  })
})
