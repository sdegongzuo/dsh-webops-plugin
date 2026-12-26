import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { BrowserError, type BrowserCaller, type BrowserExecuteResult, type BrowserFetchRequest, type BrowserMutationRequest, type BrowserMutationResult, type BrowserObserveRequest, type BrowserSnapshot } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions } from './ops.ts'

const CALLER: BrowserCaller = { ownerId: 'captcha-content-test' }
const PAGE_URL = 'https://example.com/page'
const ENVELOPE_KEY = '__dsh_webpage_execute_result_v1__'

function fakeSnapshot(outline: string, title = '普通页面'): BrowserSnapshot {
  return {
    kind: 'snapshot', sessionId: 's1', epoch: 1, url: PAGE_URL, title,
    outline, refs: [], truncated: false, outlineLines: 1,
  } as BrowserSnapshot
}

function envelope(value: unknown): Record<string, unknown> {
  return { [ENVELOPE_KEY]: 1, has_value: true, value }
}

function executeResult(value: unknown): BrowserExecuteResult {
  return {
    kind: 'execute', sessionId: 's1', method: 'Runtime.evaluate',
    epoch: 1, url: PAGE_URL, navigated: false, value: envelope(value),
  } as BrowserExecuteResult
}

function plainExecuteResult(value: unknown): BrowserExecuteResult {
  return {
    kind: 'execute', sessionId: 's1', method: 'Runtime.evaluate',
    epoch: 1, url: PAGE_URL, navigated: false, value,
  } as BrowserExecuteResult
}

function mutationResult(extra: Partial<BrowserMutationResult> = {}): BrowserMutationResult {
  return {
    kind: 'mutation', sessionId: 's1', action: 'click',
    epoch: 1, url: PAGE_URL, title: '普通页面', navigated: false, ...extra,
  } as BrowserMutationResult
}

interface FakeReceipts {
  observe?: (request: BrowserObserveRequest) => Promise<BrowserSnapshot>
  execute?: (request: unknown) => Promise<BrowserExecuteResult>
  mutate?: (request: BrowserMutationRequest) => Promise<BrowserMutationResult>
  fetch?: (request: BrowserFetchRequest) => Promise<unknown>
}

function executeScript(code: string, receipts: FakeReceipts = {}) {
  const browser = {
    assertHeld: () => 7,
    observe: receipts.observe ?? (async () => fakeSnapshot('普通正文')),
    execute: receipts.execute ?? (async () => executeResult('ok')),
    mutate: receipts.mutate ?? (async () => mutationResult()),
    fetch: receipts.fetch,
  }
  const ctx = { browser } as unknown as Context
  const files = new ExecuteArtifacts()
  const sessions = new ScriptSessions(ctx, new Map(), files, {})
  return sessions.run('s1', CALLER, code, 5000, 20, new ExecuteAudit()).finally(()=>files.release('s1'))
}

async function expectBlocked(promise: Promise<unknown>) {
  const error = await promise.catch(e => e)
  expect(error).toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
  const message = String((error as Error).message)
  expect(message).toContain('captcha_or_login_wall_detected')
  expect(message).toMatch(/"audit_flags":\[[^\]]*captcha_or_login_wall_detected/)
}


describe('审查反例：query 参数与静态守卫', () => {
  it('query 不传 arg 时不生成 JSON.parse(undefined)', async () => {
    let expression = ''
    const browser = {
      assertHeld: () => 7,
      observe: async () => fakeSnapshot('普通正文'),
      execute: async (options: { params?: { expression?: string } }) => {
        expression = String(options.params?.expression ?? '')
        return executeResult('ok')
      },
      mutate: async () => mutationResult(),
    }
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), new ExecuteArtifacts(), {})
    await sessions.run('s1', CALLER, 'return await ops.query(() => document.title)', 5000, 20, new ExecuteAudit())
    expect(expression).not.toContain('JSON.parse(undefined)')
  })

  it('重复文件名的 saveArtifact 报参数错误而非裸 EEXIST', async () => {
    await expect(executeScript("await ops.saveArtifact('page.json',1); await ops.saveArtifact('page.json',2)"))
      .rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS',
        message: expect.stringContaining('execute_state=threw. result_state=execution_failed. 文件名 page.json 已存在，请换一个名字。同名且内容相同会直接复用；内容不同请换名，或传 {overwrite:true} 覆盖。') })
  })

  it.each([
    ["window['fetch']('/test')", 'BROWSER_EXECUTE_POLICY_BLOCKED'],
    ['document.body.value++', 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED'],
  ])('静态拒绝 %s', async (expr, code) => {
    await expect(executeScript('await ops.query(() => ' + expr + ')'))
      .rejects.toMatchObject({ code })
  })

  it.each(['..', 'a..b', '_foo', 'con.csv'])('拒绝非法文件名 %s', async name => {
    await expect(executeScript(`await ops.saveArtifact('${name}',1)`))
      .rejects.toThrow(/Invalid artifact name/)
  })

  it('非法 ms 不被 1ms 假超时盖掉', async () => {
    const browser = {
      assertHeld: () => 7,
      observe: async () => fakeSnapshot('普通正文'),
      execute: async () => executeResult('ok'),
      mutate: async () => { await new Promise(r => setTimeout(r, 30)); return mutationResult() },
    }
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), new ExecuteArtifacts(), {})
    await expect(sessions.run('s1', CALLER, "await ops.wait({ms:'5s'})", 5000, 20, new ExecuteAudit()))
      .rejects.toThrow(/Invalid wait duration/)
  })

  it.each(['ms', 'time_ms', 'timeMs'])('ops.wait 接受时长别名 %s 并归一化为固定延时', async (key) => {
    const requests: BrowserMutationRequest[] = []
    await executeScript(`await ops.wait({${JSON.stringify(key)}: 1})`, {
      mutate: async (request) => { requests.push(request); return mutationResult() },
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ kind: 'wait', timeMs: 1 })
  })

  it.each([
    "await ops.wait({ms: 1, time_ms: 2})",
    "await ops.wait({time_ms: 1, timeMs: 2})",
    "await ops.wait({ms: 1, timeMs: 2})",
  ])('ops.wait 混传多个时长别名被拒绝：%s', async (code) => {
    await expect(executeScript(code)).rejects.toThrow(/Specify only one wait duration/)
  })

  it('ops.wait 时长别名保持范围与互斥校验', async () => {
    await expect(executeScript("await ops.wait({time_ms: '5s'})")).rejects.toThrow(/Invalid wait duration/)
    await expect(executeScript('await ops.wait({timeMs: 30001})')).rejects.toThrow(/Invalid wait duration/)
    await expect(executeScript("await ops.wait({time_ms: 1, text: 'x'})")).rejects.toThrow(/Specify one wait condition/)
  })

  it('声明名为 location 的局部变量不被静态守卫误杀', async () => {
    await expect(executeScript("const location = 'local'; return location"))
      .resolves.toMatchObject({ text: '"local"' })
  })

  it('下标写法的点击绕过被静态守卫拦住', async () => {
    await expect(executeScript("await ops.query(() => document.body['click']())"))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('字符串与模板字面量里的 .click( 文本不被静态守卫误杀', async () => {
    await expect(executeScript('return await ops.query(() => "el.click()")'))
      .resolves.toMatchObject({ url: PAGE_URL })
    await expect(executeScript('return await ops.query(() => `el.click()`)'))
      .resolves.toMatchObject({ url: PAGE_URL })
  })

  it('模板插值里的真实点击仍被静态守卫拦住', async () => {
    await expect(executeScript('await ops.query(() => `${document.body.click()}`)'))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('反引号下标写法的点击绕过被静态守卫拦住', async () => {
    await expect(executeScript('await ops.query(() => document.body[`click`]())'))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('反引号下标的 dispatchEvent/submit/requestSubmit/value 写入同样被拦住', async () => {
    const codes = [
      'await ops.query(() => document.body[`dispatchEvent`](new Event(`x`)))',
      'await ops.query(() => document.forms[0][`submit`]())',
      'await ops.query(() => document.forms[0][`requestSubmit`]())',
      'await ops.query(() => document.body[`value`] = `x`)',
    ]
    for (const code of codes) {
      await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    }
  })

  it('双引号下标仍被拦住，注释里的点击不被误杀', async () => {
    await expect(executeScript('await ops.query(() => document.body["click"]())'))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    await expect(executeScript('return await ops.query(() => { /* el.click() */ return document.title })'))
      .resolves.toMatchObject({ url: PAGE_URL })
  })

  it('字符串里的 fetch/location 文本不触发导航拦截，真实导航仍被拦', async () => {
    await expect(executeScript('return await ops.query(() => `fetch(/x) location.href = /y`)'))
      .resolves.toMatchObject({ url: PAGE_URL })
    await expect(executeScript('await ops.query(() => fetch(`/x`))'))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
    await expect(executeScript('await ops.query(() => { location.href = `https://example.com/` })'))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
  })

  it('动态变量下标调用危险方法按绕过拒绝', async () => {
    const code = "await ops.query(() => { const el = document.body; const kw = 'click'; return el[kw]() })"
    await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('拼接下标调用危险方法按绕过拒绝', async () => {
    const code = "await ops.query(() => document.body['cl' + 'ick']())"
    await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('模板插值下标调用危险方法按绕过拒绝', async () => {
    const code = 'await ops.query(() => document.body[`click`]())'
    await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('动态下标写 value 也按绕过拒绝', async () => {
    const code = "await ops.query(() => { const key = 'value'; document.body[key] = 'x' })"
    await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('非危险方法的动态下标同样拒绝（根因堵住 obj[expr]）', async () => {
    const code = 'await ops.query(() => { const i = 0; return document.forms[i] })'
    await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('正则字面量里的 .click( 文本不误杀', async () => {
    await expect(executeScript('return await ops.query(() => /x.click()/.test(`x`))'))
      .resolves.toMatchObject({ url: PAGE_URL })
  })

  it('普通正文含 click 文本不误杀', async () => {
    await expect(executeScript(
      'return await ops.query(() => document.body.innerText)',
      { execute: async () => executeResult('please click here') },
    )).resolves.toMatchObject({ url: PAGE_URL })
  })

  it('语法错误的 query 函数不静默放行', async () => {
    await expect(executeScript('await ops.query(() => { return document.title')).rejects.toThrow()
  })
})

describe('脚本执行：普通 URL 上的验证码内容也必须拦截', () => {
  it('query 回执的结果值含 verify you are human 时拒绝', async () => {
    await expectBlocked(executeScript(
      'return await ops.query(() => document.body.innerText)',
      { execute: async () => executeResult('verify you are human') },
    ))
  })

  it('mutate 回执附带快照的大纲含请完成滑块验证时拒绝', async () => {
    await expectBlocked(executeScript(
      "await ops.click('e1')",
      { mutate: async () => mutationResult({ snapshot: fakeSnapshot('请完成滑块验证') }) },
    ))
  })

  it('execute 回执的 value 为纯文本且含验证码迹象时拒绝', async () => {
    await expectBlocked(executeScript(
      'return await ops.query(() => document.body.innerText)',
      { execute: async () => plainExecuteResult('i am not a robot') },
    ))
  })

  it('mutate 回执标题含 recaptcha 时拒绝', async () => {
    await expectBlocked(executeScript(
      'await ops.scroll({amount:200})',
      { mutate: async () => mutationResult({ title: 'recaptcha check' }) },
    ))
  })

  it('已有行为：snapshot 大纲含验证码时拒绝', async () => {
    await expectBlocked(executeScript(
      'await ops.snapshot()',
      { observe: async () => fakeSnapshot('verify you are human') },
    ))
  })

  it('普通正文与正常回执不被误拦截', async () => {
    await expect(executeScript('return await ops.query(() => document.title)'))
      .resolves.toMatchObject({ url: PAGE_URL })
    await expect(executeScript("await ops.click('e1')"))
      .resolves.toMatchObject({ url: PAGE_URL })
    await expect(executeScript('const {text} = await ops.snapshot(); return text'))
      .resolves.toMatchObject({ url: PAGE_URL })
  })
})

describe('AC-3：query 静态守卫放行普通局部对象动态键并保留 DOM 写绕过拦截', () => {
  it('放行 e2-1 真实表格提取脚本 headers.forEach((h,i) => o[h] = cells[i])', async () => {
    const e21 = [
      'return await ops.query(() => {',
      "  const headers = Array.from(document.querySelectorAll('thead th')).map(th => th.innerText.trim())",
      "  const rows = Array.from(document.querySelectorAll('tbody tr'))",
      '  return rows.map(tr => {',
      "    const cells = Array.from(tr.querySelectorAll('td')).map(td => td.innerText.trim())",
      '    const o = {}',
      '    headers.forEach((h, i) => o[h] = cells[i])',
      '    return o',
      '  })',
      '})',
    ].join('\n')
    await expect(executeScript(e21)).resolves.toMatchObject({ url: PAGE_URL })
  })

  it.each([
    "return await ops.query(() => { const o = {}; const h = 'k'; const cells = [1]; const i = 0; o[h] = cells[i]; return o[h] })",
    "return await ops.query(() => { const map = {}; const key = 'k'; const val = 2; map[key] = val; return map[key] })",
    "return await ops.query(() => { const list = []; const i = 0; list[i] = 3; return list[i] })",
    "return await ops.query(() => { const counts = {a: 1}; const k = 'a'; counts[k]++; return counts[k] })",
    "return await ops.query(() => { const obj = {a: {b: 1}}; const k = 'a'; return obj[k].b })",
    "return await ops.query(() => { const cells = Array.from(document.querySelectorAll('td')).map(td => td.innerText); const i = 0; return cells[i] })",
  ])('放行普通局部对象的动态键读写：%s', async code => {
    await expect(executeScript(code)).resolves.toMatchObject({ url: PAGE_URL })
  })

  it.each([
    "await ops.query(() => { const el = document.body; el.click() })",
    "await ops.query(() => { const el = document.body; el['click']() })",
    "await ops.query(() => { const el = document.body; el['dispatchEvent'](new Event('x')) })",
    "await ops.query(() => { const el = document.body; el.submit() })",
    "await ops.query(() => { const el = document.body; el.requestSubmit() })",
    "await ops.query(() => { const el = document.body; el.value = 'x' })",
    "await ops.query(() => { const el = document.body; el['value'] = 'x' })",
    "await ops.query(() => { const el = document.body; const kw = 'click'; el[kw]() })",
    "await ops.query(() => { const el = document.body; const kw = 'click'; el[kw].call(el) })",
    "await ops.query(() => { const el = document.body; const k = 'value'; el[k] = 'x' })",
    "await ops.query(() => { const key = 'value'; document.body[key] = 'x' })",
    "await ops.query(() => { const key = 'value'; document.body[key]++ })",
    "await ops.query(() => { const o = {}; { const o = document.body; const k = 'value'; o[k] = 'x' } })",
    "await ops.query(() => { let o = {}; o = document.body; const k = 'value'; o[k] = 'x' })",
    'await ops.query(() => { const i = 0; return document.forms[i] })',
  ])('仍拦截 DOM 写绕过与 document 根动态读：%s', async code => {
    await expect(executeScript(code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
  })

  it('动态方法调用按写绕过分类，报错引导使用 ops.click/fill/press', async () => {
    const error = await executeScript("await ops.query(() => { const el = document.body; const kw = 'click'; el[kw]() })").catch(e => e)
    expect(error).toMatchObject({ code: 'BROWSER_EXECUTE_STATIC_GUARD_BLOCKED' })
    expect(String(error.message)).toContain('Dynamic method call blocked. Use ops.click, ops.fill or ops.press.')
  })
})

describe('脚本宿主 DOM 全局守卫：顶层引用静态拦截，globalThis 访问保留运行时引导', () => {
  it.each([
    { expression: "document.querySelector('a')", name: 'document' },
    { expression: 'window.location.href', name: 'window' },
    { expression: 'document', name: 'document' },
    { expression: 'window', name: 'window' },
    { expression: 'location.pathname', name: 'location' },
    { expression: 'navigator.userAgent', name: 'navigator' },
  ])('顶层访问 $expression 在执行前被编译期拦截', async ({ expression, name }) => {
    const error = await executeScript('return ' + expression).catch(e => e)
    expect(error).toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
    const message = String((error as Error).message)
    expect(message).toContain('execute_state=not_started')
    expect(message).toContain('error_kind=compile_error')
    expect(message).toContain(`Top-level script runs in a Worker without DOM global "${name}"; move page/location reads inside ops.query(() => ...).`)
  })

  it.each(['globalThis.document', 'globalThis.window'])('globalThis 访问 %s 仍得到运行时引导', async expression => {
    const error = await executeScript('return ' + expression).catch(e => e)
    expect(error).toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
    const message = String((error as Error).message)
    expect(message).toContain('execute_state=threw')
    expect(message).toContain('document/window is not available in script host; run DOM code inside await ops.query(() => ...)')
  })

  it('静态预检放行 ops.query 回调、引用回调、局部同名变量与属性访问', async () => {
    const cases = [
      'return await ops.query(() => location.pathname)',
      'const read = () => location.pathname; return await ops.query(read)',
      'function read() { return document.title } return await ops.query(read)',
      "const location = 'local'; return location",
      "const res = { location: 'x' }; return res.location",
    ]
    for (const code of cases) await expect(executeScript(code)).resolves.toBeDefined()
  })

  it('守卫不影响脚本宿主 bootstrap 与普通脚本返回', async () => {
    await expect(executeScript('const a = 1 + 1; return { a }')).resolves.toMatchObject({ text: '{"a":2}' })
  })
})

describe('脚本原子交互 ops 与快照几何', () => {
  it('hover/drag/hold/tap/longPress/swipe/compose 映射到对应请求', async () => {
    const requests: Record<string, unknown>[] = []
    await executeScript(`
      await ops.hover('e1', { observe: true })
      await ops.drag('e1', { toRef: 'e2', deltaX: 10 })
      await ops.hold('e1', { durationMs: 120 })
      await ops.tap('e1')
      await ops.longPress('e1', { durationMs: 700 })
      await ops.swipe('e1', { deltaX: 50, durationMs: 100, waitText: '完成' })
      await ops.compose('e1', '你好', { regionRef: 'r1' })
      await ops.compose('e1', '你好', { steps: ['ni', 'nihao'], cancel: true })
      await ops.compose('e1', '', { steps: ['ni'], cancel: true })
    `, { mutate: async request => { requests.push(request as unknown as Record<string, unknown>); return mutationResult({ action: request.kind === 'touch' ? 'touch' : request.kind === 'hold' ? 'hold' : request.kind === 'compose' ? 'compose' : request.kind === 'drag' ? 'drag' : 'hover' }) } })
    expect(requests).toMatchObject([
      { kind: 'hover', ref: 'e1', observe: true },
      { kind: 'drag', ref: 'e1', toRef: 'e2', deltaX: 10 },
      { kind: 'hold', ref: 'e1', durationMs: 120 },
      { kind: 'touch', action: 'tap', ref: 'e1' },
      { kind: 'touch', action: 'long_press', ref: 'e1', durationMs: 700 },
      { kind: 'touch', action: 'swipe', ref: 'e1', deltaX: 50, durationMs: 100, waitText: '完成' },
      { kind: 'compose', ref: 'e1', value: '你好', observeRef: 'r1' },
      { kind: 'compose', ref: 'e1', value: '你好', steps: ['ni', 'nihao'], cancel: true },
      { kind: 'compose', ref: 'e1', value: 'ni', steps: ['ni'], cancel: true },
    ])
  })

  it('compose 非法 steps/cancel 在调用浏览器前拒绝', async () => {
    let called = false
    const browser = { mutate: async () => { called = true; return mutationResult() } }
    await expect(executeScript("await ops.compose('e1', '你好', { steps: [] })", browser))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
    await expect(executeScript("await ops.compose('e1', '你好', { cancel: 'yes' })", browser))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
    await expect(executeScript("await ops.compose('e1', '你好', { steps: Array(32).fill('a') })", browser))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
    expect(called).toBe(false)
  })

  it('非法 durationMs 在调用浏览器前拒绝', async () => {
    let called = false
    await expect(executeScript("await ops.longPress('e1', { durationMs: 40000 })", { mutate: async () => { called = true; return mutationResult() } }))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
    expect(called).toBe(false)
  })

  it('snapshot geometry 透传并返回坐标', async () => {
    let observeRequest: Record<string, unknown> | undefined
    const snap = { ...fakeSnapshot('普通正文'), geometry: [{ ref: 'e1', x: 10, y: 20, width: 30, height: 40 }] } as BrowserSnapshot
    await expect(executeScript("const s = await ops.snapshot({ geometry: true }); return s.geometry[0].ref", {
      observe: async (request: BrowserObserveRequest) => { observeRequest = request as unknown as Record<string, unknown>; return snap },
    })).resolves.toMatchObject({ text: '"e1"' })
    expect(observeRequest).toMatchObject({ kind: 'snapshot', geometry: true })
  })

  it('配置关闭触摸工具时脚本策略拦截', async () => {
    const browser = {
      assertHeld: () => 7,
      observe: async () => fakeSnapshot('普通正文'),
      execute: async () => executeResult('ok'),
      mutate: async () => mutationResult(),
    }
    const files = new ExecuteArtifacts()
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, { touch: false })
    await expect(sessions.run('s1', CALLER, "await ops.tap('e1')", 5000, 20, new ExecuteAudit()))
      .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
    files.release('s1')
  })
})

describe('ops.navigate 跨 URL 批量导航', () => {
  it('支持字符串 URL 与 history，刷新 page 并清理旧快照缓存', async () => {
    const navCalls: unknown[] = []
    let epoch = 1
    const cache = new Map([['s1', fakeSnapshot('旧缓存')]]) as unknown as import('../snapshot-cache.ts').SnapshotCache
    const browser = {
      assertHeld: () => 7,
      navigate: async (req: { sessionId: string; url?: string; history?: string }) => {
        navCalls.push(req)
        epoch += 1
        return {
          id: req.sessionId,
          url: req.url ?? 'https://example.com/back',
          title: 'Page ' + epoch,
          epoch,
        }
      },
      observe: async () => fakeSnapshot('普通正文'),
      execute: async () => executeResult('ok'),
      mutate: async () => mutationResult(),
    }
    const files = new ExecuteArtifacts()
    const sessions = new ScriptSessions({ browser } as unknown as Context, cache, files, {})
    const res = await sessions.run(
      's1',
      CALLER,
      `const a = await ops.navigate('https://example.com/a');
       const b = await ops.navigate({ history: 'back' });
       return { a, b }`,
      5000,
      20,
      new ExecuteAudit(),
    ).finally(() => files.release('s1'))
    expect(navCalls).toEqual([
      { sessionId: 's1', url: 'https://example.com/a' },
      { sessionId: 's1', history: 'back' },
    ])
    expect(cache.size).toBe(0)
    expect(JSON.parse(res.text!)).toEqual({
      a: { epoch: 2, url: 'https://example.com/a', title: 'Page 2', navigated: true },
      b: { epoch: 3, url: 'https://example.com/back', title: 'Page 3', navigated: true },
    })
    expect(res).toMatchObject({ epoch: 3, url: 'https://example.com/back', navigated: true })
  })

  it('拦截非法协议、登录页直达、登录页重定向与关闭 navigate 配置', async () => {
    const called: string[] = []
    const browser = {
      assertHeld: () => 7,
      navigate: async (req: { sessionId: string; url?: string }) => {
        called.push(String(req.url))
        return {
          id: req.sessionId,
          url: req.url === 'https://example.com/redirect' ? 'https://example.com/login' : String(req.url),
          title: 'T',
          epoch: 2,
        }
      },
      observe: async () => fakeSnapshot('普通正文'),
      execute: async () => executeResult('ok'),
      mutate: async () => mutationResult(),
    }
    const files = new ExecuteArtifacts()
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {})
    try {
      await expect(sessions.run('s1', CALLER, "await ops.navigate('file:///C:/secret')", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
      await expect(sessions.run('s1', CALLER, "await ops.navigate('https://example.com/login')", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
      await expectBlocked(sessions.run('s1', CALLER, "await ops.navigate('https://example.com/redirect')", 5000, 20, new ExecuteAudit()))
      expect(called).toEqual(['https://example.com/redirect'])
      await expect(sessions.run('s1', CALLER, "await ops.navigate({ url: 'https://example.com/a', history: 'back' })", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
      await expect(sessions.run('s1', CALLER, "await ops.navigate({ history: 'sideways' })", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
      const disabled = new ScriptSessions({ browser } as unknown as Context, new Map(), files, { navigate: false })
      await expect(disabled.run('s1', CALLER, "await ops.navigate('https://example.com/a')", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
    } finally {
      files.release('s1')
    }
  })
})

describe('ops.fetch 脚本入口', () => {
  it('取消/失败回执包含最新批次 completed、remaining、finalUrl 与逐项结果', async () => {
    const page = { url: 'https://example.com/a', finalUrl: 'https://example.com/final-a', ok: true, transport_used: 'fetch', content_len: 2,
      timings_ms: { queue: 0, fetch_or_nav: 1, wait: 0, parse: 0 }, text: 'ok' } as const
    const error = await executeScript("return await ops.fetch(['https://example.com/a','https://example.com/b'])", {
      fetch: async request => {
        request.onProgress?.({ batchId: 'b1', pages: [page], completed: [page.url], remaining: ['https://example.com/b'] })
        throw new BrowserError('cancelled', 'BROWSER_INVALID_PARAMS')
      },
    }).catch(value => value)
    expect(String((error as Error).message)).toContain('"fetch":{"batchId":"b1","pages":[{"url":"https://example.com/a"')
    expect(String((error as Error).message)).toContain('"finalUrl":"https://example.com/final-a"')
    expect(String((error as Error).message)).toContain('"remaining":["https://example.com/b"]')
  })

  it('脚本捕获单步异常时 details.checkpoint 仍提供批次进度', async () => {
    const page = { url: 'https://example.com/a', ok: true, transport_used: 'fetch', content_len: 2,
      timings_ms: { queue: 0, fetch_or_nav: 1, wait: 0, parse: 0 }, text: 'ok' } as const
    const result = await executeScript("try { await ops.fetch(['https://example.com/a','https://example.com/b']) } catch (error) { return error.details.checkpoint }", {
      fetch: async request => {
        request.onProgress?.({ batchId: 'b2', pages: [page], completed: [page.url], remaining: ['https://example.com/b'] })
        throw new BrowserError('cancelled', 'BROWSER_INVALID_PARAMS')
      },
    })
    expect(result.text).toContain('"fetch":{"batchId":"b2"')
    expect(result.text).toContain('"remaining":["https://example.com/b"]')
  })

  it('透传 URL、选项并返回逐项结果', async () => {
    let received: Record<string, unknown> | undefined
    const browser = {
      assertHeld: () => 7,
      fetch: async (request: Record<string, unknown>) => {
        received = request
        return {
          transport_used: 'fetch', batchId: 'b1', completed: request['urls'], remaining: [],
          pages: (request['urls'] as string[]).map(url => ({ url, ok: true, status: 200, text: 'body', transport_used: 'fetch', content_len: 4, timings_ms: { queue: 0, fetch_or_nav: 0, wait: 0, parse: 0 } })),
        }
      },
    }
    const files = new ExecuteArtifacts()
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {})
    try {
      const result = await sessions.run('s1', CALLER, `
        const out = await ops.fetch(['https://example.com/a', 'https://example.com/b'], { transport: 'fetch', concurrency: 2, headers: { Accept: 'text/html' } })
        return out.pages.map(page => page.url + ':' + page.status)
      `, 5000, 20, new ExecuteAudit())
      expect(JSON.parse(result.text!)).toEqual(['https://example.com/a:200', 'https://example.com/b:200'])
      expect(received).toMatchObject({
        sessionId: 's1', urls: ['https://example.com/a', 'https://example.com/b'],
        transport: 'fetch', concurrency: 2, headers: { Accept: 'text/html' },
      })
      expect(String(received?.['batchId'])).toContain('script:s1:')
    } finally { files.release('s1') }
  })

  it('参数校验失败时 action_sent=false，真实派发（含 wait）后抛错 action_sent=true', async () => {
    const invalidError = await executeScript("await ops.fetch([])").catch(error => error)
    expect(invalidError).toMatchObject({ actionSent: 'false', dispatchState: 'not_dispatched' })
    const waitError = await executeScript("await ops.wait({ text: 'x', timeoutMs: 100 })", {
      mutate: async () => { throw new Error('wait timeout') },
    }).catch(error => error)
    expect(waitError).toMatchObject({ actionSent: 'true' })
    const sentError = await executeScript("await ops.click('e1'); throw new Error('after click')").catch(error => error)
    expect(sentError).toMatchObject({ actionSent: 'true' })
  })

  it('非法 URL、channel 与参数在调用浏览器前拒绝', async () => {
    let calls = 0
    const browser = {
      assertHeld: () => 7,
      fetch: async () => { calls += 1; return { channel: 'l0', pages: [] } },
    }
    const files = new ExecuteArtifacts()
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {})
    try {
      await expect(sessions.run('s1', CALLER, "await ops.fetch('file:///C:/secret')", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_POLICY_BLOCKED' })
      await expect(sessions.run('s1', CALLER, "await ops.fetch('https://example.com/a', { transport: 'fast' })", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
      await expect(sessions.run('s1', CALLER, "await ops.fetch([])", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
      await expect(sessions.run('s1', CALLER, "await ops.fetch('https://example.com/a', { timeoutMs: -1 })", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS', actionSent: 'false', dispatchState: 'not_dispatched' })
      await expect(sessions.run('s1', CALLER, "await ops.fetch('https://example.com/a', { cache: 'force-cache' })", 5000, 20, new ExecuteAudit()))
        .rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS', actionSent: 'false', dispatchState: 'not_dispatched' })
      expect(calls).toBe(0)
    } finally { files.release('s1') }
  })

  it('ops.fetch 透传合法 cache 参数（Step 0.5 #13）', async () => {
    const received: Record<string, unknown>[] = []
    const browser = {
      assertHeld: () => 7,
      fetch: async (request: Record<string, unknown>) => {
        received.push(request)
        return { batchId: 'b', pages: [{ url: 'https://example.com/a', ok: true, status: 200, transport_used: 'fetch', content_len: 1, timings_ms: { queue: 0, fetch_or_nav: 0, wait: 0, parse: 0 } }], completed: ['https://example.com/a'], remaining: [] }
      },
    }
    const files = new ExecuteArtifacts()
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {})
    try {
      await sessions.run('s1', CALLER, "await ops.fetch('https://example.com/a', { cache: 'no-store' }); await ops.fetch('https://example.com/a', { cache: 'reload' }); await ops.fetch('https://example.com/a'); return 1", 5000, 20, new ExecuteAudit())
      expect(received[0]?.['cache']).toBe('no-store')
      expect(received[1]?.['cache']).toBe('reload')
      expect(received[2]?.['cache']).toBeUndefined()
    } finally { files.release('s1') }
  })
})

describe('4B：后台标签 fetch 与 query 同脚本时回执附注', () => {
  const page = (transport: 'fetch' | 'tab' | 'tab_escalated') => ({
    url: 'https://example.com/a', ok: true, transport_used: transport, content_len: 1,
    timings_ms: { queue: 0, fetch_or_nav: 0, wait: 0, parse: 0 },
  })
  const fetchWith = (transport: 'fetch' | 'tab' | 'tab_escalated', delay = 0) => async () => {
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    const resultTransport = transport === 'fetch' ? 'fetch' as const : 'tab' as const
    return { pages: [page(transport)], transport_used: resultTransport }
  }
  const queryReceipt = (url = PAGE_URL, delay = 0) => async () => {
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    return { ...executeResult('ok'), url } as BrowserExecuteResult
  }
  const NOTE = 'note: ops.fetch runs in background tabs and does not navigate the current tab; ops.query executed on ' + PAGE_URL + '.'

  it.each([
    ['transport:tab', "const f = await ops.fetch(['https://example.com/a'], { transport: 'tab' }); const q = await ops.query(() => document.title); return f.pages.length", 'tab' as const],
    ['auto 升 tab_escalated', "const f = await ops.fetch(['https://example.com/a'], { transport: 'auto' }); const q = await ops.query(() => document.title); return f.pages.length", 'tab_escalated' as const],
  ])('显式 tab 与 %s 均触发事实提醒', async (_label, code, transport) => {
    const result = await executeScript(code, { fetch: fetchWith(transport), execute: queryReceipt() })
    expect(result.note).toBe(NOTE)
    expect(result.text).toContain('1')
  })

  it('使用 query 实际执行的当前页 URL 生成提醒', async () => {
    const current = 'https://example.com/current-page'
    const result = await executeScript(
      "const f = await ops.fetch(['https://example.com/a'], { transport: 'tab' }); await ops.query(() => document.title); return true",
      { fetch: fetchWith('tab'), execute: queryReceipt(current) },
    )
    expect(result.note).toBe('note: ops.fetch runs in background tabs and does not navigate the current tab; ops.query executed on ' + current + '.')
  })

  it('未走后台标签或未调用 query 时不提醒', async () => {
    const fetchOnly = await executeScript("const f = await ops.fetch(['https://example.com/a'], { transport: 'tab' }); return f.pages.length", { fetch: fetchWith('tab') })
    expect(fetchOnly.note).toBeUndefined()
    const queryOnly = await executeScript('await ops.query(() => document.title); return true', { execute: queryReceipt() })
    expect(queryOnly.note).toBeUndefined()
    const l0WithQuery = await executeScript(
      "const f = await ops.fetch(['https://example.com/a'], { transport: 'fetch' }); await ops.query(() => document.title); return f.pages.length",
      { fetch: fetchWith('fetch'), execute: queryReceipt() },
    )
    expect(l0WithQuery.note).toBeUndefined()
  })

  it('Promise.all 并发下提醒行为稳定', async () => {
    const result = await executeScript(
      "const [f] = await Promise.all([ops.fetch(['https://example.com/a'], { transport: 'tab' }), ops.query(() => document.title)]); return f.pages.length",
      { fetch: fetchWith('tab', 15), execute: queryReceipt(PAGE_URL, 10) },
    )
    expect(result.note).toBe(NOTE)
  })
})
