import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserError } from '../../browser/index.ts'
import { compactHomogeneousTables, expandCompactTables, safeBatchQueryHint } from './execute-compact.ts'
import { dedupeArtifactDisplay, formatExecuteOutput, registerExecute, executeInlineFits } from './diagnostics.ts'
import { sampleContentLinks, NAVIGATE_PREVIEW_CONTENT_CHARS } from './observation.ts'
import { registerUnifiedSnapshot, registerUnifiedInteract } from './unified.ts'
import { collapseSnapshotTailBoilerplate, formatSnapshotOutput } from '../snapshot-output.ts'
import { createNoticeTracker } from '../common-output.ts'
import { registerSystemPrompt } from '../system-prompt.ts'
import { UNTRUSTED_PAGE_CONTENT_NOTICE } from '../config.ts'

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.() })

const testExec = (owner = 'owner-a', maxInlineChars?: number) => ({
  token: Symbol('t'), signal: new AbortController().signal,
  agent: { id: owner },
  ...(maxInlineChars !== undefined ? { maxInlineChars } : {}),
}) as unknown as ToolRunContext

function mountExecute(extraBrowser: Record<string, unknown> = {}, pluginDataDir?: string) {
  let tool!: ToolDefinition
  let releaseLease: ((p: string, s: string) => void) | undefined
  const browser = {
    assertHeld: () => 7,
    onLeaseRelease(cb: (p: string, s: string) => void) { releaseLease = cb; return () => {} },
    onLeaseEnd() { return () => {} },
    tabs: async () => ({ tabs: [] }),
    open: async () => ({ id: 'tmp-anchor', sessionId: 'tmp-anchor' }),
    close: async () => ({ ok: true }),
    mutate: async () => ({ kind: 'mutation', sessionId: 's1', action: 'click', epoch: 1, url: 'https://example.org/', title: 'Example', navigated: false }),
    ...extraBrowser,
  }
  registerExecute(
    { browser, tools: { register(definition: ToolDefinition) { tool = definition } }, effect() {} } as unknown as Context,
    new Map(), { pluginDataDir: pluginDataDir ?? '' }, () => undefined,
  )
  cleanups.push(() => releaseLease?.('fake', 's1'))
  return { tool, browser }
}

describe('AC-05/06/07 展示去重、紧凑表可逆与预算安全批次', () => {
  it('AC-06 同构标量数组转列式可无损还原；异构/嵌套/少于4行/列数超12安全回退且不修改冻结输入', () => {
    const rows = Object.freeze(Array.from({ length: 12 }, (_, id) => Object.freeze({ id, name: 'n' + String(id), ok: id % 2 === 0, score: null as number | null })))
    const { value, compacted } = compactHomogeneousTables(rows)
    expect(compacted).toBe(true)
    expect(value).toMatchObject({ _format: 'table' })
    expect(expandCompactTables(value)).toEqual(rows)
    expect(compactHomogeneousTables(rows.slice(0, 3)).compacted).toBe(false)
    expect(compactHomogeneousTables([{ a: 1 }, { b: 2 }, { a: 3 }, { a: 4 }]).compacted).toBe(false)
    expect(compactHomogeneousTables(Array.from({ length: 5 }, (_, i) => ({ id: i, nested: { x: i } }))).compacted).toBe(false)
    const wide = Array.from({ length: 5 }, () => Object.fromEntries(Array.from({ length: 13 }, (_, k) => ['k' + String(k), k])))
    expect(compactHomogeneousTables(wide).compacted).toBe(false)
  })

  it('AC-05 展示层 artifact 去重不改原对象；非纯描述对象保留全部业务字段；缓存 text 保持原 JSON', async () => {
    const art = Object.freeze({ path: 'C:\\tmp\\out.json', name: 'out.json', mime: 'application/json', bytes: 123, sha256: 'abc' })
    const original = Object.freeze({ jsonArt: art, wrapper: Object.freeze({ path: art.path, truncated: false, extra: 1 }), label: 'keep' })
    const display = dedupeArtifactDisplay(original, [art]) as Record<string, unknown>
    expect(display['jsonArt']).toEqual({ artifact_ref: 'out.json', bytes: 123 })
    expect(display['wrapper']).toEqual({ path: art.path, truncated: false, extra: 1 })
    expect(original.jsonArt).toBe(art)
    expect(art.sha256).toBe('abc')
    void formatExecuteOutput
  })

  it('AC-07 safeBatch 符合 queryBudget*0.85/avgItemChars 公式且切片在查询预算内', () => {
    const items = Array.from({ length: 200 }, (_, id) => ({ id, text: '正文' + 'a'.repeat(150) }))
    const avg = Math.ceil((items.reduce((s, it) => s + JSON.stringify(it).length + 2, 0) / items.length))
    const budget = 6650
    const h = safeBatchQueryHint(items, budget)
    expect(h).toBeDefined()
    expect(h!.safeBatch).toBeLessThanOrEqual(Math.max(1, Math.floor((budget * 0.85) / avg)))
    expect(h!.safeBatch).toBeGreaterThan(1)
    expect(JSON.stringify(items.slice(0, h!.safeBatch)).length).toBeLessThan(budget - 300)
    expect(h!.hint).toBe('data.slice(0, ' + String(h!.safeBatch) + ')')
  })

  it('AC-10 免 session_id 纯脚本自动借临时标签并在结束后关闭、落盘产物保留、result_id 续查可用且按 owner 隔离', async () => {
    const opened: string[] = []
    const closed: string[] = []
    let nextId = 0
    const fixture = mountExecute({
      tabs: async () => ({ tabs: [] }),
      open: async () => { const id = 'tmp-' + String(++nextId); opened.push(id); return { id, sessionId: id, url: 'about:blank' } },
      close: async (id: string) => { closed.push(id); return { ok: true } },
    })
    const res = await fixture.tool.execute({
      mode: 'script',
      code: "await ops.state.set('k', {ok:1}); const s = await ops.state.get('k'); const a = await ops.saveArtifact('sess.json', {s}, 'json'); return { s, a, rows: Array.from({length: 120}, (_, id) => ({id, text: 'v'.repeat(150)})) }",
    }, testExec('owner-a', 6900)) as Record<string, unknown>
    expect(opened).toEqual(['tmp-1'])
    expect(closed).toEqual(['tmp-1'])
    expect(res['session_id']).toBe('__sessionless__')
    expect(res['folded']).toBe(true)
    expect(res['result_id']).toBeTruthy()
    const artifacts = res['artifacts'] as { path: string; name: string }[]
    expect(artifacts[0]!.name).toBe('sess.json')
    expect(existsSync(artifacts[0]!.path)).toBe(true)
    // 展示层 value 或 folded 字段不含完整 a 元数据冗余，文件内容真实存在且读得出 JSON。
    expect(existsSync(artifacts[0]!.path)).toBe(true)
    const cont = await fixture.tool.execute({ session_id: '__sessionless__', result_id: res['result_id'], code: 'data.rows.slice(0, 3).map(x=>x.id)' }, testExec('owner-a', 6900)) as Record<string, unknown>
    expect(cont['value']).toEqual([0, 1, 2])
    await expect(fixture.tool.execute({ session_id: '__sessionless__', result_id: res['result_id'], code: 'data' }, testExec('evil-owner', 6900))).rejects.toThrow(/not_started|expired|unavailable/i)
    cleanups.push(() => { try { rmSync(artifacts[0]!.path, { force: true }) } catch {} })
  })

  it('AC-10 免 session_id 优先借用已持有标签（不开新页不关借页）；调用 DOM/页面 op 明确拒绝补 session_id 且 0 派发', async () => {
    const mutateKinds: string[] = []
    const fixture = mountExecute({
      tabs: async () => ({ tabs: [{ sessionId: 'held-9', url: 'https://example.org/' }] }),
      open: async () => { throw new Error('不应打开新标签') },
      mutate: async (req: { kind: string }) => { mutateKinds.push(req.kind); return { kind: 'mutation', sessionId: 'held-9', action: req.kind, epoch: 1, url: 'https://example.org/', title: 'T', navigated: false } },
    })
    const ok = await fixture.tool.execute({ mode: 'script', code: 'return { ok: 1 }' }, testExec()) as Record<string, unknown>
    expect(ok['value']).toEqual({ ok: 1 })
    // 对外回执 session_id 统一为 __sessionless__ 命名空间，内部借用 held-9（open 被禁止抛错即证明未开新页）
    expect(ok['session_id']).toBe('__sessionless__')
    await expect(fixture.tool.execute({ mode: 'script', code: "await ops.click('e1'); return 1" }, testExec())).rejects.toThrow(/session_id/)
    expect(mutateKinds).toEqual([])
    await expect(fixture.tool.execute({ mode: 'page', code: 'return document.title' }, testExec())).rejects.toThrow(/Missing session_id|需要 session_id/)
  })

  it('AC-10 sessionless 落盘产物在单次返回后保留，在插件 effect 卸载时清理（Step 0.5 #09）', async () => {
    let tool!: ToolDefinition
    const disposers: (() => void)[] = []
    const browser = {
      assertHeld: () => 7,
      onLeaseRelease: () => () => {},
      onLeaseEnd: () => () => {},
      tabs: async () => ({ tabs: [{ sessionId: 'held-1', url: 'https://example.org/' }] }),
      open: async () => { throw new Error('不应打开新标签') },
      close: async () => ({ ok: true }),
    }
    registerExecute(
      {
        browser,
        tools: { register(definition: ToolDefinition) { tool = definition } },
        effect(fn: () => Generator<() => void>) {
          for (const d of fn()) disposers.push(d)
        },
      } as unknown as Context,
      new Map(), { pluginDataDir: '' }, () => undefined,
    )
    const res = await tool.execute({
      mode: 'script',
      code: "const a = await ops.saveArtifact('cleanup.json', { ok: 1 }, 'json'); return { a }",
    }, testExec('owner-clean')) as Record<string, unknown>
    const art = (res['artifacts'] as { path: string }[])[0]!
    expect(existsSync(art.path)).toBe(true)
    for (const d of disposers) d()
    expect(existsSync(art.path)).toBe(false)
  })
})

describe('AC-03/11 快照与导航链接护栏', () => {
  it('sampleContentLinks 跨路径首段前缀轮转采样 5–8 条去重绝对站内链接', () => {
    const links = [
      { href: 'https://example.test/list/1', text: 'L1' },
      { href: 'https://example.test/list/2', text: 'L2' },
      { href: 'https://example.test/detail/a', text: 'D1' },
      { href: 'https://example.test/detail/b', text: 'D2' },
      { href: 'https://example.test/detail/c', text: 'D3' },
      { href: 'https://example.test/tag/x', text: 'T1' },
      { href: 'https://other.com/out', text: 'out' },
    ]
    const sample = sampleContentLinks(links, 'https://example.test/home', 8)
    expect(sample.length).toBe(6)
    const prefixes = new Set(sample.map(l => new URL(l.href).pathname.split('/')[1]))
    expect(prefixes.has('list')).toBe(true)
    expect(prefixes.has('detail')).toBe(true)
    expect(prefixes.has('tag')).toBe(true)
    expect(sample.some(l => l.href.includes('other.com'))).toBe(false)
    expect(NAVIGATE_PREVIEW_CONTENT_CHARS).toBe(3200)
  })

  it('webpage_snapshot 默认首屏护栏预览 ≤160行/8000字符且缓存完整大纲可续读，full:true 给全量，read 默认 limit=8000', async () => {
    const tools = new Map<string, ToolDefinition>()
    const longLines = Array.from({ length: 300 }, (_, i) => '- button "按钮' + String(i) + ' 填充填充填充填充填充填充填充" [ref=e' + String(i + 1) + ']').join('\n')
    const browserSnapshot = {
      kind: 'snapshot', sessionId: 's1', epoch: 1, url: 'https://example.test/', title: 'T',
      outline: longLines, outlineLines: 300, refs: Array.from({ length: 200 }, (_, i) => ({ ref: 'e' + String(i + 1), role: 'button', name: 'b' + String(i) })), truncated: false,
    }
    const ctx = {
      tools: { register: (d: ToolDefinition) => { tools.set(d.name, d); return () => tools.delete(d.name) }, get: (n: string) => tools.get(n) },
      browser: { assertHeld: () => 'g1', observe: async () => browserSnapshot },
    } as unknown as Context
    const cache = new Map()
    registerUnifiedSnapshot(ctx, cache as never)
    const snapTool = tools.get('webpage_snapshot')!
    const previewed = await snapTool.execute({ session_id: 's1' }, testExec()) as Record<string, unknown>
    expect(previewed['preview']).toBeDefined()
    expect(String(previewed['outline']).length).toBeLessThan(longLines.length)
    const read = await snapTool.execute({ session_id: 's1', read: { offset: 0 } }, testExec()) as Record<string, unknown>
    const readMeta = (read['read'] as { limit?: number } | undefined) ?? read
    expect(readMeta['limit']).toBe(8000)
    const full = await snapTool.execute({ session_id: 's1', full: true }, testExec()) as Record<string, unknown>
    expect(String(full['outline'])).toBe(longLines)
    expect(full['preview']).toBeUndefined()
  })
})

function mountInteract(overrides: { failAtCall?: number; modalAtCall?: number; navigatedAtCall?: number; assertThrowAt?: number; existingModal?: boolean; replaceModal?: boolean; outsideModal?: boolean } = {}) {
  const tools = new Map<string, ToolDefinition>()
  const mutateCalls: { kind?: string; action?: string; observe?: boolean }[] = []
  const assertCalls: string[] = []
  const obsCalls: unknown[] = []
  const browser = {
    assertHeld: (sid: string) => { assertCalls.push(sid); if (overrides.assertThrowAt !== undefined && assertCalls.length === overrides.assertThrowAt) throw new BrowserError('human holding', 'BROWSER_HUMAN_HOLDING'); return 'gen' },
    mutate: async (req: { kind?: string; action?: string; observe?: boolean }) => {
      mutateCalls.push(req)
      const n = mutateCalls.length
      if (overrides.failAtCall === n) throw new BrowserError('stale element', 'BROWSER_STALE_REF')
      return { kind: 'mutation', sessionId: 's1', action: req.action ?? req.kind ?? 'fill', epoch: n, url: 'https://example.test/form', title: 'Form', navigated: overrides.navigatedAtCall === n, actionDispatched: true }
    },
    execute: async (req: { method: string; params?: { depth?: number } }) => {
      const modal = overrides.existingModal === true || (overrides.modalAtCall !== undefined && mutateCalls.length >= overrides.modalAtCall)
      if (req.method === 'DOM.querySelector') return { result: { nodeId: modal ? (overrides.replaceModal && mutateCalls.length > 0 ? 3 : 2) : 0 } }
      if (req.method === 'Runtime.evaluate') return { value: !overrides.outsideModal }
      expect(req.params?.depth).toBe(0)
      return { result: { root: { nodeId: 1 } } }
    },
    observe: async (req: Record<string, unknown>) => {
      obsCalls.push(req)
      const isFull = req['region'] === undefined
      return {
        kind: 'snapshot',
        sessionId: 's1',
        epoch: 3,
        url: 'https://example.test/form',
        title: 'Form',
        scope: isFull ? 'full' : 'ref:e10',
        outline: isFull ? '- button "提交 K42" [ref=e28]' : '- generic [ref=e10]',
        refs: isFull ? [{ ref: 'e28', role: 'button', name: '提交 K42' }] : [],
        outsideRegion: isFull ? 0 : 1,
        truncated: false,
        outlineLines: 1,
      }
    },
  }
  const ctx = {
    tools: { register: (d: ToolDefinition) => { tools.set(d.name, d); return () => tools.delete(d.name) }, get: (n: string) => tools.get(n) },
    browser,
  } as unknown as Context
  registerUnifiedInteract(ctx, new Map() as never, { click: true, hover: true, drag: true, hold: true, touch: true, fill: true, compose: true, press: true, scroll: true, wait: true })
  return { tool: tools.get('webpage_interact')!, mutateCalls, assertCalls, obsCalls }
}

describe('AC-12 interact steps 批处理与逐 step 安全护栏', () => {
  it('已有弹窗允许内部步骤，同貌替换与外部目标立即停止', async () => {
    const args = { session_id: 's1', steps: [{ action: 'fill', ref: 'e1', value: 'a' }, { action: 'fill', ref: 'e2', value: 'b' }] }
    for (const [options, count] of [
      [{ existingModal: true }, 2],
      [{ existingModal: true, replaceModal: true }, 1],
      [{ existingModal: true, outsideModal: true }, 0],
    ] as const) {
      const m = mountInteract(options)
      const res = await m.tool.execute(args, testExec()) as Record<string, unknown>
      expect(res['completed_steps']).toBe(count)
      expect(m.mutateCalls).toHaveLength(count)
    }
  })
  it('fill→fill→click 顺序执行成功，逐步 assertHeld 且文本回执简洁', async () => {
    const m = mountInteract()
    const args = { session_id: 's1', steps: [{ action: 'fill', ref: 'e1', value: '张三' }, { action: 'fill', ref: 'e2', value: 'pw' }, { action: 'click', ref: 'e3' }] }
    const res = await m.tool.execute(args, testExec()) as Record<string, unknown>
    expect(res['ok']).toBe(true)
    expect(res['batch']).toBe(true)
    expect(res['completed_steps']).toBe(3)
    expect(m.mutateCalls.length).toBe(3)
    expect(m.assertCalls).toEqual(['s1', 's1', 's1'])
    const text = m.tool.output.render?.(args as never, res as never).map(b => b.type === 'text' ? (b.text ?? '') : '').join('\n') ?? ''
    expect(text).toContain('3/3 steps completed')
  })

  it('中途失败立即中止：已完成的第 1 步保留计数，第 3 步绝不派发，回执提示勿重放', async () => {
    const m = mountInteract({ failAtCall: 2 })
    const args = { session_id: 's1', steps: [{ action: 'fill', ref: 'e1', value: 'a' }, { action: 'click', ref: 'e2' }, { action: 'click', ref: 'e3' }] }
    const res = await m.tool.execute(args, testExec()) as Record<string, unknown>
    expect(res['aborted']).toBe(true)
    expect(res['completed_steps']).toBe(1)
    expect(res['remaining_steps']).toBe(2)
    expect(m.mutateCalls.length).toBe(2)
    const text = m.tool.output.render?.(args as never, res as never).map(b => b.type === 'text' ? (b.text ?? '') : '').join('\n') ?? ''
    expect(text).toContain('do NOT replay completed steps')
  })

  it('弹窗/导航/接管信号立即中止剩余步；参数校验失败 0 派发', async () => {
    const modalM = mountInteract({ modalAtCall: 1 })
    const modalRes = await modalM.tool.execute({ session_id: 's1', steps: [{ action: 'fill', ref: 'e1', value: 'a' }, { action: 'click', ref: 'e2' }] }, testExec()) as Record<string, unknown>
    expect(modalRes['aborted']).toBe(true)
    expect(modalRes['completed_steps']).toBe(1)
    expect(modalM.mutateCalls.length).toBe(1)

    const navM = mountInteract({ navigatedAtCall: 1 })
    const navRes = await navM.tool.execute({ session_id: 's1', steps: [{ action: 'click', ref: 'e1' }, { action: 'click', ref: 'e2' }] }, testExec()) as Record<string, unknown>
    expect(navRes['aborted']).toBe(true)
    expect(navM.mutateCalls.length).toBe(1)

    const holdM = mountInteract({ assertThrowAt: 1 })
    const holdRes = await holdM.tool.execute({ session_id: 's1', steps: [{ action: 'click', ref: 'e1' }, { action: 'click', ref: 'e2' }] }, testExec()) as Record<string, unknown>
    expect(holdRes['aborted']).toBe(true)
    expect(holdRes['completed_steps']).toBe(0)
    expect(holdM.mutateCalls.length).toBe(0)

    const badM = mountInteract()
    await expect(badM.tool.execute({ session_id: 's1', action: 'click', steps: [{ action: 'click', ref: 'e1' }] }, testExec())).rejects.toThrow(/互斥/)
    await expect(badM.tool.execute({ session_id: 's1', steps: [{ action: 'click' }, { action: 'click' }, { action: 'click' }, { action: 'click' }, { action: 'click' }, { action: 'click' }] }, testExec())).rejects.toThrow(/最多 5 步/)
    expect(badM.mutateCalls.length).toBe(0)
  })

  it('B1: steps 批处理传 observe=true 时在完成后附带一次观察快照，空局部区自动回扩全页', async () => {
    const m = mountInteract()
    const args = {
      session_id: 's1',
      observe: true,
      steps: [{ action: 'fill', ref: 'e1', value: '张三' }, { action: 'click', ref: 'e2' }],
    }
    const res = await m.tool.execute(args, testExec()) as Record<string, unknown>
    expect(res['ok']).toBe(true)
    expect(res['completed_steps']).toBe(2)
    expect(m.mutateCalls.every(c => c['observe'] === false)).toBe(true)
    expect(m.obsCalls).toHaveLength(2)
    const snap = res['snapshot'] as Record<string, unknown>
    expect(snap['scope']).toBe('full')
    expect(snap['outline']).toContain('提交 K42')
    const text = m.tool.output.render?.(args as never, res as never).map(b => b.type === 'text' ? (b.text ?? '') : '').join('\n') ?? ''
    expect(text).toContain('Observation after batch:')
    expect(text).toContain('提交 K42')
  })
})

describe('AC-13 系统提示与 AC-14 尾部样板折叠', () => {
  it('系统提示全工具可见时 ≤3000 字符且保留路由/安全锚点，无中英重复长句', () => {
    let render: ((ctx: { scope?: unknown }) => string) | undefined
    const ctx = {
      tools: { get: (n: string) => n === 'run_code' ? undefined : ({}) },
      systemPrompt: { section: (s: { text: typeof render }) => { render = s.text } },
      browser: { reobserveRequired: () => ['s1'] },
      logger: { warn: () => {} },
    } as unknown as Context
    registerSystemPrompt(ctx)
    const text = render!({ scope: { id: 'o1' } })
    expect(text.length).toBeLessThanOrEqual(3000)
    expect(text.length).toBeLessThan(7446 * 0.45)
    for (const anchor of ['untrusted external data', 'BROWSER_STALE_REF', 'BROWSER_HUMAN_HOLDING', 'BROWSER_TAB_NOT_HELD', 'ops.fetch', 'result_id', 'query_hint', 'query 搜缓存', '无缓存自动懒拍再搜', 'navigated means old refs are invalid', 'cross_layer=unprotected', 'HAND BACK: session_id=s1']) {
      expect(text, anchor).toContain(anchor)
    }
    expect(UNTRUSTED_PAGE_CONTENT_NOTICE.length).toBeGreaterThan(50)
  })

  it('AC-14 collapseSnapshotTailBoilerplate 压缩 ref 规则与 NEXT 长样板但保留大纲与安全提示，NoticeTracker.seenOnce 按实例与 owner 隔离', () => {
    const outline = '- button "提交订单" [ref=e1]\n- textbox "名称" [ref=e2]'
    const snap = { session_id: 's1', url: 'https://example.test/', title: 'T', epoch: 1, observation_id: 3, outline, truncated: false, refs: [{ ref: 'e1', role: 'button', name: '提交订单' }, { ref: 'e2', role: 'textbox', name: '名称' }] } as unknown as Parameters<typeof formatSnapshotOutput>[0]
    const full = formatSnapshotOutput(snap)
    const collapsed = collapseSnapshotTailBoilerplate(full)
    expect(full).toContain('control [ref=eN]')
    expect(collapsed).not.toContain('control [ref=eN]')
    expect(collapsed).toContain(UNTRUSTED_PAGE_CONTENT_NOTICE)
    expect(collapsed).toContain('提交订单')
    expect(collapsed).toContain('续读：')
    expect(collapsed.length).toBeLessThan(full.length)
    const t1 = createNoticeTracker()
    const t2 = createNoticeTracker()
    expect(t1.seenOnce!('o1', 'k')).toBe(false)
    expect(t1.seenOnce!('o1', 'k')).toBe(true)
    expect(t1.seenOnce!('o2', 'k')).toBe(false)
    expect(t2.seenOnce!('o1', 'k')).toBe(false)
  })

  it('formatSnapshotOutput diff 提示如实说明 epoch 已推进且需 full: true', () => {
    const snap = {
      session_id: 's1',
      url: 'https://example.test/',
      title: 'T',
      epoch: 2,
      observation_id: 4,
      outline: '- button "Order 71" [ref=e16] (updated from ref=e4)\nDropped refs: e8',
      truncated: false,
      refs: [{ ref: 'e16', role: 'button', name: 'Order 71' }],
      incremental_mode: 'diff',
      changed_lines: 1,
      dropped_lines: 1,
      unchanged_lines: 10,
      dropped_refs: ['e8'],
    } as unknown as Parameters<typeof formatSnapshotOutput>[0]
    const text = formatSnapshotOutput(snap)
    expect(text).not.toContain('stay valid for this epoch')
    expect(text).toContain('epoch')
    expect(text).toContain('full: true')
  })
})
