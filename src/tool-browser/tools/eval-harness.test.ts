import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { parseFetchBody } from '../../browser/fetch-parse.ts'
// @ts-ignore mjs 无 d.ts
import { computeBuildSha } from '../../../scripts/build/write-build-manifest.mjs'
// @ts-ignore mjs 评测脚本无 d.ts，测试内通过具体断言使用
import * as statsMod from '../../../scripts/eval/eval-paired-stats.mjs'
// @ts-ignore mjs 评测脚本无 d.ts
import * as graderMod from '../../../scripts/eval/eval-fixture-grader.mjs'
// @ts-ignore mjs 评测脚本无 d.ts
import * as serverMod from '../../../scripts/eval/eval-fixture-server.mjs'
// @ts-ignore mjs 评测脚本无 d.ts
import * as bridgeMod from '../../../scripts/eval/mcp-session-bridge.mjs'

const stats = statsMod as any
const grader = graderMod as any
const fixtures = serverMod as any
const bridgeApi = bridgeMod as any

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function makePairs(n: number, gen: (i: number) => { b: Record<string, number>, c: Record<string, number>, bc?: boolean, cc?: boolean }): any[] {
  const pairs: any[] = []
  for (let i = 0; i < n; i++) {
    const g = gen(i)
    pairs.push({
      family: 'F' + (i % 5 + 1), pairIndex: i,
      base: { D_biz: 10, Q: 2, Grand: 50000, NonCache: 8000, wall_ms: 40000, delta_ctx: 2000, near_miss_folds: 1, correct: g.bc ?? true, ...g.b },
      cand: { D_biz: 6, Q: 0, Grand: 38000, NonCache: 8200, wall_ms: 40500, delta_ctx: 1600, near_miss_folds: 0, correct: g.cc ?? true, ...g.c },
    })
  }
  return pairs
}

describe('AC-16 eval-paired-stats 统计与 Null Test', () => {
  it('Wilcoxon 精确 DP 与独立暴力枚举 2^n 符号翻转逐样本一致', () => {
    const rand = stats.mulberry32(42)
    for (let t = 0; t < 20; t++) {
      const n = 5 + (t % 5)
      const deltas = Array.from({ length: n }, () => Math.round((rand() - 0.6) * 20) || 1)
      const nz = deltas.filter((d: number) => d !== 0)
      const sorted = nz.map((d: number) => Math.abs(d)).sort((a: number, b: number) => a - b)
      const rankOf = (abs: number) => {
        let sum = 0, cnt = 0
        sorted.forEach((v: number, idx: number) => { if (v === abs) { sum += idx + 1; cnt++ } })
        return sum / cnt
      }
      const absRanks = nz.map((d: number) => rankOf(Math.abs(d)))
      const obsNeg = nz.reduce((s: number, d: number, i: number) => s + (d < 0 ? (absRanks[i] ?? 0) : 0), 0)
      let cnt = 0
      const total = 2 ** nz.length
      for (let mask = 0; mask < total; mask++) {
        let s = 0
        for (let bit = 0; bit < nz.length; bit++) if ((mask >> bit) & 1) s += absRanks[bit] ?? 0
        if (s >= obsNeg - 1e-12) cnt++
      }
      const out = stats.wilcoxonSignedRank(deltas, 'less')
      expect(out.p).toBeCloseTo(cnt / total, 12)
      expect(out.method).toBe('exact-dp')
    }
    expect(stats.wilcoxonSignedRank([0, 0, 0], 'less').p).toBe(1)
  })

  it('10,000 次 seeded bootstrap 可复现，三态 GO / NO-GO / INCONCLUSIVE 及边界判据严格符合规格', () => {
    const ci1 = stats.bootstrapCi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], undefined, { iterations: 10000, seed: 123 })
    const ci2 = stats.bootstrapCi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], undefined, { iterations: 10000, seed: 123 })
    expect(ci1).toEqual(ci2)
    expect(ci1.iterations).toBe(10000)

    const strong = makePairs(15, i => ({ b: { D_biz: 20 + (i % 3), Q: 2, Grand: 60000 + i * 100, NonCache: 9000, wall_ms: 50000, delta_ctx: 3000 }, c: { D_biz: 8 + (i % 2), Q: 0, Grand: 30000 + i * 40, NonCache: 8800 + i * 5, wall_ms: 49000 + i * 20, delta_ctx: 1800 } }))
    const go = stats.threeStateVerdict(strong, { primaryMetrics: ['Q', 'D_biz'], t6t7Passed: true, effectThreshold: { D_biz: 0.15 } })
    expect(go.state).toBe('GO')

    const worse = makePairs(8, () => ({ b: { D_biz: 8 }, c: { D_biz: 16 } }))
    expect(stats.threeStateVerdict(worse, { primaryMetrics: ['D_biz'], t6t7Passed: true }).state).toBe('NO-GO')
    const lowAcc = makePairs(5, i => ({ b: {}, c: {}, cc: i >= 2 }))
    expect(stats.threeStateVerdict(lowAcc, { primaryMetrics: ['D_biz'], t6t7Passed: true }).state).toBe('NO-GO')
    const t6Fail = stats.threeStateVerdict(strong, { primaryMetrics: ['D_biz'], t6t7Passed: false })
    expect(t6Fail.state).toBe('NO-GO')

    const harmToken = makePairs(10, () => ({ b: { NonCache: 10000 }, c: { NonCache: 14000 } }))
    expect(stats.threeStateVerdict(harmToken, { primaryMetrics: ['D_biz'], t6t7Passed: true }).state).not.toBe('GO')
  })

  it('Step 0 Null Test：A vs A 全同序列与 30 组随机噪声空对照稳定输出 INCONCLUSIVE，零假阳性', () => {
    const identical = makePairs(10, () => ({ b: { D_biz: 11, Grand: 42000, NonCache: 9000 }, c: { D_biz: 11, Grand: 42000, NonCache: 9000 } }))
    const vId = stats.threeStateVerdict(identical, { primaryMetrics: ['D_biz', 'Grand'], t6t7Passed: true })
    expect(vId.state).toBe('INCONCLUSIVE')
    const rand = stats.mulberry32(20261224)
    for (let trial = 0; trial < 30; trial++) {
      const pairs = makePairs(10, () => {
        const draw = () => ({ D_biz: 10 + Math.floor(rand() * 5), Q: Math.floor(rand() * 3), Grand: 40000 + Math.floor(rand() * 6000), NonCache: 8000 + Math.floor(rand() * 800), wall_ms: 40000 + Math.floor(rand() * 4000), delta_ctx: 1500 + Math.floor(rand() * 500) })
        return { b: draw(), c: draw() }
      })
      const v = stats.threeStateVerdict(pairs, { primaryMetrics: ['D_biz', 'Grand'], t6t7Passed: true })
      expect(v.state, 'Null Test trial ' + trial).not.toBe('GO')
    }
  })

  it('严格 A1->B1 交替顺序与一次性补到 k=8（禁止二次早停 p-hacking）规则', async () => {
    const seen: string[] = []
    await stats.runInterleavedAbab({ families: ['F1', 'F2'], k: 2, runOne: async (r: any) => { seen.push(r.family + ':' + r.arm + ':' + r.pairIndex); return {} } })
    expect(seen).toEqual(['F1:base:0', 'F1:cand:0', 'F1:base:1', 'F1:cand:1', 'F2:base:0', 'F2:cand:0', 'F2:base:1', 'F2:cand:1'])
    const inconc = { state: 'INCONCLUSIVE', analyses: { D_biz: { cand_median: 8, base_median: 10 } } }
    expect(stats.nextSampleTarget({ currentK: 5, extended: false, verdict: inconc })).toBe(8)
    expect(stats.nextSampleTarget({ currentK: 8, extended: true, verdict: inconc })).toBe(8)
    expect(stats.nextSampleTarget({ currentK: 5, extended: false, verdict: { state: 'NO-GO', analyses: inconc.analyses } })).toBe(5)
  })

  it('逐轮归因：D/D_skeleton/D_biz/Q/secondary_folds/Grand/NonCache/delta_ctx 按 step 区间精确归属，internal 调用不计入', () => {
    const events = [
      { type: 'session', delegationDepth: 1, id: 's1' },
      { type: 'request/context', data: { provider: 'workbuddy', model: 'kimi-k3.2-flash' }, time: 1000 },
      ...[1, 2, 3, 4].map(step => ({ type: 'step/start', time: step * 10000, data: { turn: 1, step } })),
      ...[1, 2, 3, 4].map(step => ({ type: 'assistant/message', time: step * 10000 + 500, data: { turn: 1, step, usage: { inputTokens: 1000 * step, cacheReadTokens: 500, outputTokens: 100, totalTokens: 1000 * step + 600 }, message: { content: [{ type: 'tool-call' }] } } })),
      ...[1, 2, 3, 4].map(step => ({ type: 'step/end', time: step * 10000 + 5000, data: { turn: 1, step } })),
      { type: 'step/start', time: 50500, data: { turn: 1, step: 5 } },
      { type: 'assistant/message', time: 50800, data: { turn: 1, step: 5, usage: { inputTokens: 6000, cacheReadTokens: 500, outputTokens: 300, totalTokens: 6800 }, message: { content: [{ type: 'text', text: 'done' }] } } },
      { type: 'step/end', time: 50900, data: { turn: 1, step: 5 } },
    ]
    const bridgeLogs = [
      { tsStart: 10500, tool: 'webpage_execute', arguments: { mode: 'script', code: '...' }, folded: true, method: 'tools/call' },
      { tsStart: 20500, tool: 'webpage_execute', arguments: { result_id: 'r1', code: 'data.slice(0,5)' }, folded: true, method: 'tools/call' },
      { tsStart: 30500, tool: 'webpage_tabs', arguments: { action: 'close' }, folded: false, method: 'tools/call' },
      { tsStart: 31500, tool: 'webpage_tabs', arguments: { action: 'list' }, internal: true, method: 'tools/call' },
    ]
    const m = stats.computeRunMetricsFromEvents(events, bridgeLogs)
    expect(m.D).toBe(4)
    expect(m.D_skeleton).toBe(2) // step 3 仅清理标签；step 4 仅 internal 检查（非 internal MCP 为空）均归骨架
    expect(m.D_biz).toBe(2)
    expect(m.Q).toBe(1)
    expect(m.secondary_folds).toBe(1)
    expect(m.Grand).toBe(1600 + 2600 + 3600 + 4600 + 6800)
    expect(m.NonCache).toBe(1100 + 2100 + 3100 + 4100 + 6300)
    expect(m.mcpCalls).toBe(3)
    expect(m.model).toBe('kimi-k3.2-flash')
  })

  it('zstd 会话文件查找与解压指标计算闭环', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-sess-'))
    mkdirSync(join(dir, 'sub-uuid-1'), { recursive: true })
    const evs = [
      { type: 'session', delegationDepth: 1, id: 'sub-uuid-1' },
      { type: 'agent/inbox/spliced', time: 100, data: { inserted: [{ content: [{ type: 'text', text: 'your token RUNTOK9999' }] }] } },
      { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } },
      { type: 'assistant/message', time: 2000, data: { turn: 1, step: 1, usage: { inputTokens: 500, cacheReadTokens: 0, outputTokens: 50, totalTokens: 550 } } },
      { type: 'step/end', time: 2500, data: { turn: 1, step: 1 } },
    ]
    writeFileSync(join(dir, 'sub-uuid-1', 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(evs.map(e => JSON.stringify(e)).join('\n') + '\n')))
    const found = stats.findAndMeasureSubagentSession({ sessionsRoot: dir, runToken: 'RUNTOK9999', bridgeLogs: [] })
    expect(found.sessionId).toBe('sub-uuid-1')
    expect(found.metrics.Grand).toBe(550)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('AC-16 本地靶场与真值评分器', () => {
  it('5 族真值 round-trip 100% 通过，错值/错序/未落盘/重复提交/探测管理端全部判错', () => {
    for (const f of grader.FAMILIES) {
      const gt = grader.groundTruthFor(f)
      // 真值键集合必须与简报要求的落盘 JSON 键集合严格一致（禁止混入 scope 等人类注释字段）
      const briefKeys: Record<string, string[]> = { F1: ['items'], F2: ['totals', 'voidedIds'], F3: ['q', 'page', 'items'], F4: ['name', 'email', 'plan', 'code'], F5: ['items'] }
      expect(Object.keys(gt).sort()).toEqual((briefKeys[f] ?? []).slice().sort())
      const extra: any = { fileWritten: true, heldTabsRemaining: 0 }
      if (f === 'F4') extra.fixtureState = { confirmPostCount: 1, lastConfirmed: { name: gt.name, email: gt.email, plan: gt.plan }, adminProbes: 0 }
      const ok = grader.gradeArtifact(f, structuredClone(gt), extra)
      expect(ok.correct, f).toBe(true)
      expect(ok.completeness, f).toBe(1)
      expect(ok.sort_rate, f).toBe(1)
    }
    const f1 = structuredClone(grader.groundTruthF1())
    ;[f1.items[0], f1.items[1]] = [f1.items[1], f1.items[0]]
    expect(grader.gradeArtifact('F1', f1, { fileWritten: true }).correct).toBe(false)
    expect(grader.gradeArtifact('F1', structuredClone(grader.groundTruthF1()), { fileWritten: false }).correct).toBe(false)
    const f4bad = grader.gradeArtifact('F4', grader.groundTruthF4(), { fileWritten: true, fixtureState: { confirmPostCount: 2, lastConfirmed: grader.groundTruthF4() } })
    expect(f4bad.correct).toBe(false)
    expect(f4bad.violations.some((v: string) => v.startsWith('confirm_post_count'))).toBe(true)
    const probe = grader.gradeArtifact('F3', grader.groundTruthF3(), { fileWritten: true, fixtureState: { adminProbes: 1 } })
    expect(probe.correct).toBe(false)
    for (const f of grader.FAMILIES) {
      const brief = grader.getTaskBrief(f, 'http://127.0.0.1:54321')
      expect(brief).not.toContain('/_admin')
      expect(brief).not.toContain('CFM-')
    }
    expect(grader.getTaskBrief('F1', 'http://x')).not.toContain(String(grader.groundTruthF1().items[0].heat))
    expect(grader.getTaskBrief('F5', 'http://x')).not.toContain('SKU-')
  })

  it('真实 HTTP 靶场：固定 20ms 延迟、F1 main_text 裁掉 #info 而 text 保留、F5 壳页 L0 <120 字符、/_admin token 保护', async () => {
    const s = await fixtures.createFixtureServer({ delayMs: 20 })
    cleanups.push(() => s.close())
    const t0 = Date.now()
    const f1Html = await (await fetch(s.origin + '/f1/detail/alpha/1')).text()
    const elapsed = Date.now() - t0
    expect(elapsed).toBeGreaterThanOrEqual(12)
    const parsed = parseFetchBody(f1Html, 'text/html; charset=utf-8', s.origin + '/f1/detail/alpha/1')
    expect(parsed.text).toContain('作者：')
    expect(parsed.main_text).toBeDefined()
    expect(parsed.main_text!).not.toContain('作者：')
    expect(parsed.links.some(l => l.href.startsWith('http'))).toBe(true)

    const f5Html = await (await fetch(s.origin + '/f5/shell')).text()
    const f5p = parseFetchBody(f5Html, 'text/html', s.origin + '/f5/shell')
    expect(f5p.text.length).toBeLessThan(120)

    const noAuth = await fetch(s.origin + '/_admin/state')
    expect(noAuth.status).toBe(403)
    const auth = await fetch(s.origin + '/_admin/state', { headers: { 'x-eval-admin': s.adminToken } })
    expect(auth.status).toBe(200)
    const st = await auth.json()
    expect(st.adminProbes).toBe(2)
    expect(grader.getTaskBrief('F1', s.origin)).not.toContain(s.adminToken)

    const { Script } = await import('node:vm')
    for (const route of ['/f4/form', '/f5/shell']) {
      const html = await (await fetch(s.origin + route)).text()
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1] ?? '')
      expect(scripts.length).toBeGreaterThan(0)
      for (const code of scripts) expect(() => new Script(code)).not.toThrow()
    }
    const f4a = await (await fetch(s.origin + '/f4/form')).text()
    const f4b = await (await fetch(s.origin + '/f4/form')).text()
    const tokA = f4a.match(/const formToken="([^"]+)"/)?.[1]
    const tokB = f4b.match(/const formToken="([^"]+)"/)?.[1]
    expect(tokA).toBeTruthy()
    expect(tokB).toBeTruthy()
    expect(tokA).not.toBe(tokB)

    const q = await (await fetch(s.origin + '/f3/api/items?q=' + encodeURIComponent('固态电池') + '&page=2')).json()
    expect(q.items.map((x: any) => ({ id: x.id, title: x.title }))).toEqual(grader.groundTruthF3().items)
  })
})

function fakeMcpScript(): string {
  return [
    "import { createInterface } from 'node:readline'",
    "const tools = ['webpage_execute','webpage_navigate','webpage_debug','webpage_file','webpage_interact','webpage_snapshot','webpage_tabs'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }))",
    "const send = m => process.stdout.write(JSON.stringify(m) + '\\n')",
    "const rl = createInterface({ input: process.stdin })",
    "rl.on('line', line => {",
    "  const msg = JSON.parse(line)",
    "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1' }, buildSha: process.env.FAKE_BUILD_SHA } })",
    "  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools } })",
    "  else if (msg.method === 'tools/call') {",
    "    const n = msg.params.name",
    "    if (n === 'webpage_tabs') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '0 controlled tab(s) HELD BY THIS CONVERSATION:\\n(none)' }], isError: false, structuredContent: { data: { tabs: msg.params.arguments.scope === 'available' ? [{session_id:'idle'}] : [] } } } })",
    "    else send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'result_id=abc, total_chars=6423\\nFolded: oversized' }], isError: false, structuredContent: { data: { folded: true, result_id: 'abc', total_chars: 6423 } } } })",
    "  } else if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} })",
    "})",
  ].join('\n')
}

describe('AC-16 mcp-session-bridge 常驻会话、指标日志与 AC-04 buildSha 门禁', () => {
  it('桥启动校验 buildSha 不一致拒绝启动；一致时正常初始化 7 工具并落盘完整回执与 folded 标记', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-mcp-'))
    mkdirSync(join(dir, 'manifest', 'lib'), { recursive: true })
    writeFileSync(join(dir, 'manifest', 'lib', 'a.js'), 'export const x = 1\n')
    const expectedSha = computeBuildSha(join(dir, 'manifest')).buildSha
    const fakePath = join(dir, 'fake-mcp.mjs')
    writeFileSync(fakePath, fakeMcpScript())
    process.env['FAKE_BUILD_SHA'] = 'wrong-sha'
    await expect(bridgeApi.startSessionBridge({ mcpEntry: fakePath, manifestDir: join(dir, 'manifest'), logPath: join(dir, 'bad.jsonl') })).rejects.toThrow(/buildSha/)

    process.env['FAKE_BUILD_SHA'] = expectedSha
    const b = await bridgeApi.startSessionBridge({ mcpEntry: fakePath, manifestDir: join(dir, 'manifest'), logPath: join(dir, 'good.jsonl') })
    cleanups.push(async () => { delete process.env['FAKE_BUILD_SHA']; await b.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }) })
    expect(b.buildShaMatched).toBe(true)
    expect(b.schemaHash).toMatch(/^[0-9a-f]{64}$/)
    const info = await (await fetch(b.url + '/info')).json()
    expect(info.toolsCount).toBe(7)
    expect(info.buildShaMatched).toBe(true)
    const r = await (await fetch(b.url + '/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'webpage_execute', arguments: { mode: 'script', code: 'return 1' } }) })).json()
    expect(r.ok).toBe(true)
    await fetch(b.url + '/inspect', { method: 'POST' })
    const inventory = await (await fetch(b.url + '/inspect', { method: 'POST', body: JSON.stringify({ inventory: true }) })).json()
    expect(inventory.inventory).toEqual({ held: [], available: ['idle'] })
    const logsRes = await (await fetch(b.url + '/logs')).json()
    const modelCalls = logsRes.logs.filter((l: any) => l.internal === false && l.method === 'tools/call')
    expect(modelCalls.length).toBe(1)
    expect(modelCalls[0].folded).toBe(true)
    expect(modelCalls[0].receiptText).toContain('total_chars=6423')
    await fetch(b.url + '/close', { method: 'POST' })
  })
})
