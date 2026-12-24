import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { BrowserCaller, BrowserExecuteResult, BrowserMutationResult, BrowserObserveRequest, BrowserSnapshot } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions } from './ops.ts'

const CALLER: BrowserCaller = { ownerId: 'query-guard-test' }
const PAGE_URL = 'https://example.com/page'

function executeScript(code: string) {
  const browser = {
    assertHeld: () => 7,
    observe: async (_request: BrowserObserveRequest): Promise<BrowserSnapshot> => ({
      kind: 'snapshot', sessionId: 's1', epoch: 1, url: PAGE_URL, title: '普通页面',
      outline: '普通正文', refs: [], truncated: false, outlineLines: 1,
    } as BrowserSnapshot),
    execute: async (): Promise<BrowserExecuteResult> => ({
      kind: 'execute', sessionId: 's1', method: 'Runtime.evaluate',
      epoch: 1, url: PAGE_URL, navigated: false, value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'ok' },
    } as BrowserExecuteResult),
    mutate: async (): Promise<BrowserMutationResult> => ({
      kind: 'mutation', sessionId: 's1', action: 'click',
      epoch: 1, url: PAGE_URL, title: '普通页面', navigated: false,
    } as BrowserMutationResult),
  }
  const files = new ExecuteArtifacts()
  const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {})
  return sessions.run('s1', CALLER, code, 5000, 20, new ExecuteAudit()).finally(() => files.release('s1'))
}

describe('query 静态守卫：本地缓冲区写入与 DOM 写拦截', () => {
  it('放行 var/let 本地 TypedArray 动态成员写入（会话 Bing 解码写法）', async () => {
    const code = [
      'return await ops.query(() => {',
      "  var bin = atob('aGVsbG8=')",
      '  var bytes = new Uint8Array(bin.length)',
      '  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)',
      "  return new TextDecoder('utf-8').decode(bytes)",
      '})',
    ].join('\n')
    await expect(executeScript(code)).resolves.toMatchObject({ url: PAGE_URL })
  })

  it('仍拦截被重新赋值为 DOM 对象的动态成员写入', async () => {
    await expect(executeScript(
      "return await ops.query(() => { let o = {}; o = document.body; const k = 'value'; o[k] = 'x' })",
    )).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('解构重绑定与循环重绑定后动态写入按 DOM 写入拒绝', async () => {
    const cases = [
      "return await ops.query(() => { let o = {}; ({o} = {o: document.body}); const k = 'value'; o[k] = 'x' })",
      "return await ops.query(() => { let o = {}; for (o of [document.body]) { const k = 'value'; o[k] = 'x' } })",
    ]
    for (const code of cases) {
      await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    }
  })

  it('放行 Object.create(null) 局部绑定及以其为初始值的 reduce 累加器', async () => {
    await expect(executeScript(
      "return await ops.query(() => { const obj = Object.create(null); const k = 'x'; obj[k] = 1; return obj[k] })",
    )).resolves.toMatchObject({ url: PAGE_URL })
    await expect(executeScript(
      "return await ops.query(() => [1, 2].reduce((a, x) => { a[x] = 1; return a }, Object.create(null)))",
    )).resolves.toMatchObject({ url: PAGE_URL })
  })

  it('仍拦截重赋值后的 null 原型绑定与 reduce 累加器动态写入', async () => {
    const cases = [
      "return await ops.query(() => { let obj = Object.create(null); obj = document.body; const k = 'x'; obj[k] = 1 })",
      "return await ops.query(() => [1].reduce((a, x) => { a = document.body; const k = 'x'; a[k] = 1; return a }, Object.create(null)))",
    ]
    for (const code of cases) {
      await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    }
  })

  it('拦截静态原型链危险键写入', async () => {
    const cases = [
      "return await ops.query(() => { const o = {}; o['__proto__'] = { x: 1 } })",
      "return await ops.query(() => { const o = {}; o.constructor = 1 })",
      "return await ops.query(() => { const o = {}; o.prototype = 1 })",
      "return await ops.query(() => { const o = {}; o.__proto__.x = 1 })",
    ]
    for (const code of cases) {
      await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    }
  })

  it('动态成员赋值使用只读聚合分流文案', async () => {
    const error = await executeScript("return await ops.query(() => { const el = document.body; const k = 'value'; el[k] = 'x' })").catch(e => e)
    expect(error).toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    expect(String(error.message)).toContain('Dynamic member assignment blocked inside ops.query. For read-only aggregation, use Map, Object.create(null), or aggregate outside ops.query; for page input, use ops.click, ops.fill or ops.press.')
  })
})
