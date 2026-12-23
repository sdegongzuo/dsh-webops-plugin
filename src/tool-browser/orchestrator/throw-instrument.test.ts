import { expect, it } from 'vitest'
import { runScript } from './run.ts'
import { instrumentScript } from './worker.ts'

const options = { timeout: 2000, maxOps: 40, assertHeld() {}, async call() { return 1 } }

it('对象字面量属性名 throw 不插桩，脚本可正常返回值', async () => {
  const code = 'const obj={throw:1}; return obj.throw'
  expect(instrumentScript(code)).toBe(code)
  await expect(runScript({ ...options, code })).resolves.toMatchObject({ text: '1' })
})

it('成员访问 obj.throw 不插桩', () => {
  const code = 'const obj={"throw":1}; return obj.throw'
  expect(instrumentScript(code)).toBe(code)
})

it('对象方法名 throw 不插桩', () => {
  const code = 'const obj={throw(){ return 1 }}; return obj.throw()'
  expect(instrumentScript(code)).toBe(code)
})

it('解构属性名 throw 不插桩', () => {
  const code = 'const {throw: t}={throw:1}; return t'
  expect(instrumentScript(code)).toBe(code)
})

it('字符串与注释里的 throw 字样不插桩', () => {
  const code = "log('throw catch'); /* throw */ return 'throw'"
  expect(instrumentScript(code)).toBe(code)
})

it('真正的 throw 语句仍按语句边界插桩', () => {
  expect(instrumentScript("throw new Error('x')"))
    .toContain("{ __markFailure(); throw new Error('x') }")
})

it('类字段与方法名 throw 不是语句，不插桩且保持源码可运行', async () => {
  const code = "class A { throw = 1; run(){ return this.throw } }; return new A().run()"
  expect(instrumentScript(code)).toBe(code)
  await expect(runScript({ ...options, code })).resolves.toMatchObject({ text: '1' })
})

it('模板表达式里的真实 ThrowStatement 仍插桩', () => {
  const code = "const s = `${(() => { throw new Error('x') })()}`; return s"
  expect(instrumentScript(code)).toContain("{ __markFailure(); throw new Error('x') }")
})

it('正则、字符串、注释与模板文本里的 throw 字样不插桩', () => {
  const code = "const re = /throw/g; log('throw'); /* throw */ return `throw`"
  expect(instrumentScript(code)).toBe(code)
})

it('throw 后带注释的分号仍维持 if/else 绑定', async () => {
  const code = "if (false) throw new Error('x') /* c */ ; else return 'ok'"
  expect(instrumentScript(code)).toContain('__markFailure')
  await expect(runScript({ ...options, code })).resolves.toMatchObject({ text: '"ok"' })
})

it('解析失败时原样返回，不生成非法 JS', () => {
  const code = 'throw'
  expect(instrumentScript(code)).toBe(code)
})

it('catch 清除标志后动作恢复派发', async () => {
  const clicks: string[] = []
  const code = "try { throw new Error('x') } catch (e) {} await ops.click('e1'); return 'ok'"
  await expect(runScript({ ...options, code,
    async call(op) { clicks.push(op); return 1 },
  })).resolves.toMatchObject({ text: '"ok"' })
  expect(clicks).toEqual(['click'])
})

it('catch 再次抛出仍阻断点击', async () => {
  const clicks: string[] = []
  const code = "try { throw new Error('x') } catch (e) { throw e } finally { await ops.click('e1') }"
  expect(instrumentScript(code)).toContain('__markFailure')
  await expect(runScript({ ...options, code,
    async call(op) { clicks.push(op); return 1 },
  })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  expect(clicks).toEqual([])
})

it('do/while 单语句 throw 插桩后语法仍合法', async () => {
  const code = "let n = 0; do throw new Error('x'); while (++n < 2)"
  expect(instrumentScript(code)).toContain('__markFailure')
  await expect(runScript({ ...options, code })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
})

it('内层 catch 不放行外层 finally 的点击', async () => {
  const clicks: string[] = []
  const code = "try { throw 1 } finally { try { throw 2 } catch {} await ops.click('e1') }"
  await expect(runScript({ ...options, code,
    async call(op) { clicks.push(op); return 1 },
  })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  expect(clicks).toEqual([])
})

it('try/finally 中 throw 后 await 的点击仍被阻断', async () => {
  const clicks: string[] = []
  const code = "try { throw new Error('x') } finally { await ops.click('e1') }"
  expect(instrumentScript(code)).toContain('__markFailure')
  await expect(runScript({ ...options, code,
    async call(op) { clicks.push(op); return 1 },
  })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  expect(clicks).toEqual([])
})

it('ops.query 回调内嵌 try/catch 不被注入宿主 __thrown 引用', async () => {
  const callback = 'function () { try { return 1 } catch (e) { return 2 } }'
  const code = `const x = await ops.query(${callback}); return x`
  expect(instrumentScript(code)).toBe(code)
  expect(instrumentScript(code)).not.toContain('__priorFailure')
  let received = ''
  const result = await runScript({ ...options, code,
    async call(op, args) {
      if (op === 'query') {
        received = String(args[0])
        return 1
      }
      return 1
    },
  })
  expect(result.text).toBe('1')
  expect(received).toBe(callback)
})
