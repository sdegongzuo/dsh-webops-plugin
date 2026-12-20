import { runInThisContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  compileFailure,
  createExecuteMarker,
  unwrapExecuteEnvelope,
  wrapExecuteFunctionBody,
  wrapExecuteFunctionBodyForElement,
} from './execute-script.ts'
import { EXECUTE_ENVELOPE_MAX_CHARS, EXECUTE_RESULT_MAX_CHARS } from '../../browser/execute-limits.ts'

class TestNode {}

async function run(code: string): Promise<unknown> {
  const scope = globalThis as unknown as Record<string, unknown>
  const original = scope['Node']
  scope['Node'] = TestNode
  const expression = wrapExecuteFunctionBody(code)
  const evaluate = new Function(`return ${expression}`) as () => Promise<unknown>
  try {
    return await evaluate()
  } finally {
    if (original === undefined) delete scope['Node']
    else scope['Node'] = original
  }
}

describe('webpage_execute async function body wrapper', () => {
  it('runs multi-statement async code once and awaits its return value', async () => {
    const result = await run('const value = await Promise.resolve(41); globalThis.counter = (globalThis.counter || 0) + 1; return { answer: value + 1 };')
    expect(unwrapExecuteEnvelope(result)).toEqual({ has_value: true, value: { answer: 42 } })
    expect((globalThis as { counter?: number }).counter).toBe(1)
    delete (globalThis as { counter?: number }).counter
    expect(unwrapExecuteEnvelope(await run('const value = await Promise.resolve(1); return value;'))).toEqual({ has_value: true, value: 1 })
  })

  it.each([
    ['return {};', {}],
    ['return [];', []],
    ['return null;', null],
  ])('preserves a legitimate JSON value %j', async (code, value) => {
    expect(unwrapExecuteEnvelope(await run(code))).toEqual({ has_value: true, value })
  })

  it('marks missing return as undefined without confusing it with null', async () => {
    expect(unwrapExecuteEnvelope(await run('const local = 1; void local;'))).toEqual({ has_value: false })
  })

  it('规范化现代类型及缺省值', async () => {
    const result = unwrapExecuteEnvelope(await run(`
      return { a: undefined, b: [undefined, 1n, new Date(0), new Date(NaN), /a/i],
        c: new Map([['k', new Set([2])]]), d: new Map([[1, 'v']]) }
    `))
    expect(result.value).toEqual({ b: [null, '1', '1970-01-01T00:00:00.000Z', null, '/a/i'], c: { k: [2] }, d: [[1, 'v']] })
    expect(result.logs).toEqual(['[pack] Map with non-string keys serialized as entries'])
  })

  it('运行失败保留进度，包装器不依赖页面动态编译', async () => {
    expect(wrapExecuteFunctionBody('return 1')).not.toMatch(/eval\(|new Function/)
    expect(unwrapExecuteEnvelope(await run('checkpoint({ n: 2 }); throw Error("stop")')))
      .toMatchObject({ checkpoint: { n: 2 }, script_error: { phase: 'runtime' } })
  })

  it('points a non-finite number at Number() before Number.isFinite', async () => {
    const result = unwrapExecuteEnvelope(await run('return { n: NaN };'))
    expect(result.has_value).toBe(false)
    expect(result.serialization_error).toContain('$.n is not a finite number')
    expect(result.serialization_error).toContain('Number.isFinite')
    // 非有限数的修法必须同时给「兜底值」和「Number("") 是 0」两点：只留 Number.isFinite
    // 会让模型以为 Number("") 没取到值。不钉整句，只钉这两条语义。
    expect(result.serialization_error).toContain('return null')
    expect(result.serialization_error).toContain('Number("") is 0')
  })

  it('keeps the fix from being truncated under a 1900-character field path', async () => {
    // 1900 字符的键让路径 + 提示超过 2000 字符上限：旧实现按整串 slice(0, 2000)，
    // 路径先吃满预算，把 ?? null 这段修法截掉；现在只截路径、提示全长保留。
    const longKey = 'k'.repeat(1900)
    const result = unwrapExecuteEnvelope(await run('return { ' + longKey + ': NaN };'))
    expect(result.has_value).toBe(false)
    expect(result.serialization_error).toContain('Number.isFinite')
    // 提示本身完整：路径可截，措辞不可截。
    expect(result.serialization_error).toContain(' is not a finite number')
    expect((result.serialization_error ?? '').length).toBeLessThanOrEqual(2_000)
  })

  it('tells the model how to fix a sparse slot and an accessor separately', async () => {
    // 稀疏槽位与访问器原来共用 'is an accessor or a sparse slot' 一条提示，
    // 现在必须分别点名，并给出能直接照做的修法。
    const sparse = unwrapExecuteEnvelope(await run('return { a: [1, , 3] };'))
    expect(sparse.has_value).toBe(false)
    expect(sparse.serialization_error).toContain('$.a[1] is a sparse slot')
    expect(sparse.serialization_error).toContain('Array.from')

    const accessor = unwrapExecuteEnvelope(await run('return { get x(){ return 1 } };'))
    expect(accessor.has_value).toBe(false)
    expect(accessor.serialization_error).toContain('$.x is an accessor')
    expect(accessor.serialization_error).toContain('Object.getOwnPropertyDescriptor')

    const arrayAccessor = unwrapExecuteEnvelope(await run('const value = [1]; Object.defineProperty(value, "0", { enumerable: true, get(){ return 2 } }); return value;'))
    expect(arrayAccessor.serialization_error).toContain('$[0] is an accessor')
    expect(arrayAccessor.serialization_error).toContain('Object.getOwnPropertyDescriptor')
  })

  it('keeps functions, symbols  on the generic unsupported-type message', async () => {
    const fn = unwrapExecuteEnvelope(await run('return { fmt: () => 1 };'))
    expect(fn.serialization_error).toContain('$.fmt has unsupported type function')
    expect(unwrapExecuteEnvelope(await run('return { tag: Symbol("s") };')).serialization_error)
      .toContain('has unsupported type symbol')
  })

  it('tells the model how to fix a cycle and a non-plain object', async () => {
    const cyclic = unwrapExecuteEnvelope(await run('const value = { rd: "x" }; value.self = value; return value;'))
    expect(cyclic.serialization_error).toContain('$.self contains a circular reference')
    expect(cyclic.serialization_error).toContain('return a copy')

    const notPlain = unwrapExecuteEnvelope(await run('return { when: new (class {})() };'))
    expect(notPlain.serialization_error).toContain('$.when is not a plain object or array')
    expect(notPlain.serialization_error).toContain('built from the fields you need')
  })

  it('reports unsupported objects without returning a misleading empty value', async () => {
    const result = unwrapExecuteEnvelope(await run('const value = {}; value.self = value; Object.defineProperty(value, "secret", { enumerable: false, value: 7 }); return value;'))
    expect(result.has_value).toBe(false)
    expect(result.serialization_error).toContain('circular reference')
  })

  it('ignores non-enumerable data fields like JSON and preserves an empty object', async () => {
    const packed = await run('const value = {}; Object.defineProperty(value, "hidden", { enumerable: false, value: 7 }); return value;')
    expect(unwrapExecuteEnvelope(packed)).toEqual({ has_value: true, value: {} })
  })

  it('rejects DOM nodes and does not read accessors', async () => {
    expect(unwrapExecuteEnvelope(await run('return new Node();'))).toMatchObject({
      has_value: false,
      serialization_error: expect.stringContaining('DOM node'),
    })
    const result = unwrapExecuteEnvelope(await run('const value = {}; Object.defineProperty(value, "x", { enumerable: true, get(){ throw new Error("must not run"); } }); return value;'))
    expect(result.serialization_error).toContain('accessor')
  })

  it('limits result size before the provider can truncate the envelope', async () => {
    const text = '"\\\n\u0001'.repeat(80_000)
    const packed = await run(`return ${JSON.stringify(text)};`)
    const result = unwrapExecuteEnvelope(packed)
    expect(result.has_value).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.original_chars).toBe(text.length)
    expect(result.returned_chars).toBe((result.value as string).length)
    expect(text.startsWith(result.value as string)).toBe(true)
    expect(JSON.stringify(result.value).length).toBeLessThanOrEqual(EXECUTE_RESULT_MAX_CHARS)
    expect(JSON.stringify(packed).length).toBeLessThanOrEqual(EXECUTE_ENVELOPE_MAX_CHARS)
  })

  it('accepts a large plain JSON tree for continuation but refuses a tree past the absolute limit', async () => {
    const large = unwrapExecuteEnvelope(await run('return Array.from({length:500}, (_,i) => ({i, text:"x".repeat(120)}));'))
    expect(large.has_value).toBe(true)
    expect(JSON.stringify(large.value).length).toBeGreaterThan(18_000)
    expect((large.value as unknown[]).length).toBe(500)
    const tooLarge = unwrapExecuteEnvelope(await run('return {text:"x".repeat(300000)};'))
    expect(tooLarge).toMatchObject({ has_value: false, serialization_error: expect.stringContaining('serialized characters') })
  })

  it('collects bounded local log entries on success, throw and serialization failure', async () => {
    expect(unwrapExecuteEnvelope(await run('log("start",{n:1}); return 2;')))
      .toEqual({ has_value: true, value: 2, logs: ['start {"n":1}'], log_ms: [expect.any(Number)] })
    expect(unwrapExecuteEnvelope(await run('log("before error"); throw Error("boom");')))
      .toMatchObject({ logs: ['before error'], script_error: { phase: 'runtime' } })
    expect(unwrapExecuteEnvelope(await run('log("before result"); return {x:NaN};')))
      .toMatchObject({ logs: ['before result'], serialization_error: expect.stringContaining('$.x') })
    const limited = unwrapExecuteEnvelope(await run('log("x".repeat(2000)); for(let i=0;i<100;i++) log(i); return 1;'))
    expect(limited.logs_truncated).toBe(true)
    expect(limited.logs!.length).toBeLessThanOrEqual(20)
    expect(JSON.stringify(limited.logs).length).toBeLessThanOrEqual(4_000)
  })

  it('keeps a previous local log/toRef declaration valid and does not write global helpers', async () => {
    const initialLog = globalThis['log' as keyof typeof globalThis]
    const local = unwrapExecuteEnvelope(await run('const log = x=>x+1; const toRef = x=>x; return [log(2), toRef("old")];'))
    expect(local).toEqual({ has_value: true, value: [3, 'old'] })
    expect(globalThis['log' as keyof typeof globalThis]).toBe(initialLog)
  })

  it('captures syntax errors and runtime failures as typed envelope data', async () => {
    expect(compileFailure('return ; const =;', false)).toContain('SyntaxError')
    const thrown = unwrapExecuteEnvelope(await run('const value = 1; throw new TypeError("bad value");'))
    expect(thrown).toMatchObject({
      has_value: false,
      script_error: { name: 'TypeError', message: 'bad value' },
    })
    // 浏览器与测试 realm 的 Error.stack 可能是访问器，不能为诊断调用用户 getter。
    const accessorFailure = await run('const error = new Error("safe message"); Object.defineProperty(error, "stack", {get(){throw new Error("must not run");}}); throw error;')
    expect(unwrapExecuteEnvelope(accessorFailure).script_error?.message).toBe('safe message')
    expect(unwrapExecuteEnvelope(await run('throw "plain failure";'))).toMatchObject({
      script_error: { name: 'Error', message: 'plain failure', phase: 'runtime' },
    })
    const largeFailure = await run('const error = new Error("x".repeat(100000)); error.stack = "\\n".repeat(100000); throw error;')
    expect(JSON.stringify(largeFailure).length).toBeLessThanOrEqual(18_000)
    const escapedFailure = await run('const error = new Error("\\0".repeat(100000)); error.stack = "\\0".repeat(100000); throw error;')
    expect(JSON.stringify(escapedFailure).length).toBeLessThanOrEqual(18_000)
  })

  it('captures the native stack with the sourceURL marker for real Chromium/Node errors', async () => {
    const marker = createExecuteMarker()
    const expression = wrapExecuteFunctionBody('const x = 1;\nthrow new Error("boom");', { marker })
    const result = unwrapExecuteEnvelope(await (0, eval)(expression))
    expect(result.script_error).toMatchObject({ name: 'Error', message: 'boom', phase: 'runtime' })
    expect(result.script_error?.stack).toContain(`${marker}:4:7`)
  })

  it('treats an element parameter declaration as a compile error in the ref wrapper', async () => {
    const source = wrapExecuteFunctionBodyForElement('return element.n')
    expect(unwrapExecuteEnvelope(await runInThisContext('(' + source + ').call({n:3})')).value).toBe(3)
    expect(compileFailure('const element = 1;', true)).toContain('SyntaxError')
  })
})

/**
 * `unwrapExecuteEnvelope` 是唯一把页面回传值当协议信封校验的地方：provider 的
 * 任何返回值都先过它。两条 throw 一旦被删，非法信封就会被当成「没有值」静默放行 ——
 * 所以这里直接按入参形状逐条钉住拒绝行为，不依赖工具层的编排。
 */
describe('unwrapExecuteEnvelope envelope validation', () => {
  const INVALID = 'The page returned an invalid execute result envelope.'

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    // 版本 key 缺失：只按 has_value 判定的实现会把它当合法信封。
    ['an object without the version key', { has_value: true }],
    // 版本 key 在、值不对（不是 1）。
    ['a wrong version value', { __dsh_webpage_execute_result_v1__: 2, has_value: true }],
    // 版本 key 在、has_value 不是布尔。
    ['a non-boolean has_value', { __dsh_webpage_execute_result_v1__: 1, has_value: 'yes' }],
    // 空对象：两条 throw 里那条版本校验必须命中。
    ['an empty object', {}],
  ])('rejects %s', (_label, value) => {
    expect(() => unwrapExecuteEnvelope(value)).toThrow(INVALID)
  })

  it('rejects an array even when it carries the version key', () => {
    // 数组也是对象；不拦会把 0 号元素当成信封，协议形状就被放宽了。
    expect(() => unwrapExecuteEnvelope([{ __dsh_webpage_execute_result_v1__: 1, has_value: true }]))
      .toThrow(INVALID)
  })

  it('accepts a legal envelope with and without a value', () => {
    expect(unwrapExecuteEnvelope({ __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 7 }))
      .toEqual({ has_value: true, value: 7 })
    // has_value:false 不带 value 也必须过 —— 拒绝范围不能扩大成「必须有 value」。
    expect(unwrapExecuteEnvelope({ __dsh_webpage_execute_result_v1__: 1, has_value: false }))
      .toEqual({ has_value: false })
  })
})
