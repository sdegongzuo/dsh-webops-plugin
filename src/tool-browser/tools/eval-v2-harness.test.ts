import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-ignore mjs 测试脚本无 d.ts
import * as fxMod from '../../../scripts/eval/eval-v2-fixture-server.mjs'
// @ts-ignore mjs 测试脚本无 d.ts
import * as grMod from '../../../scripts/eval/eval-v2-grader.mjs'

const fx = fxMod as any
const gr = grMod as any

function goodT1Text(): string {
  const names: Record<string, string> = { '02': 'P2', '04': 'A3', '08': 'J6', '06': 'B8', '09': 'W5', '01': 'K7', '07': 'T4', '03': 'R9' }
  const scores: Record<string, number> = { '02': 95, '04': 95, '08': 92, '06': 88, '09': 84, '01': 81, '07': 76, '03': 73 }
  const rows = ['02', '04', '08', '06', '09', '01', '07', '03'].map(id => `| ${id} | ${Number(id) <= 5 ? '甲' : '乙'} | 条目${id} | ${scores[id]} | ${names[id]} | /item/${id} |`).join('\n')
  return `甲类去重总数 5，乙类去重总数 5，失败项：无。\n| 编号 | 分类 | 标题 | 分数 | 核验码 | 详情链接 |\n|---|---|---|---|---|---|\n${rows}\n`
}

describe('v2 冻结夹具与评分器', () => {
  it('配对不足时仅报告可比题小计，不能把小计下降描述成未下降', () => {
    const records = ['T1', 'T2', 'T3', 'T6'].flatMap(task =>
      [0, 1, 2].flatMap(pairIndex => ['base', 'cand'].map(arm => ({
        task, pairIndex, arm, correct: task === 'T3',
        metrics: { D: 5, Grand: arm === 'base' ? 120 : 100, NonCache: 30 },
      }))))
    const v = gr.evaluatePrescreen(records)
    expect(v.pass).toBe(false)
    expect(v.reasons).toContain('总处理量无法判定：仅 1/4 题可比，可比题小计 B=100 vs A=120')
    expect(v.reasons.join(' ')).not.toContain('未下降')
  })

  it('T2 公式与文档冻结数值完全一致', () => {
    const gt = fx.groundTruthT2()
    expect(['东', '南', '西', '北'].map(r => gt.summary[r].count)).toEqual([60, 60, 60, 60])
    expect(['东', '南', '西', '北'].map(r => gt.summary[r].validAmount)).toEqual([12264, 12256, 12603, 12612])
    expect(['东', '南', '西', '北'].map(r => gt.summary[r].voidCount)).toEqual([4, 4, 3, 3])
    expect(gt.voided).toHaveLength(14)
    expect(gt.voided[0]).toEqual({ no: '017', region: '东', amount: 117, reason: '重复017' })
  })

  it('T1 靶场 HTTP 实跑 21 个不同业务 URL 全部通过；取未入选详情与超预算失败', async () => {
    const s = await fx.startV2FixtureServer()
    try {
      const routes = ['/', '/cat/jia', '/cat/jia?page=2', '/cat/yi', '/cat/yi?page=2', ...['02', '04', '08', '06', '09', '01', '07', '03'].flatMap(id => ['/item/' + id, '/check/' + id])]
      expect(routes).toHaveLength(21)
      for (const r of routes) { const res = await fetch(s.origin + r); expect(res.status).toBe(200); await res.text() }
      const before = { finalText: goodT1Text(), fixtureRequests: s.getRequests(), fixtureHashOk: s.verifyFrozen().ok, sessionToolCalls: [], modelLogs: [], heldTabsRemaining: 0, bridgeUrl: 'http://127.0.0.1:49999' }
      expect(gr.gradeV2Run('T1', before).correct).toBe(true)
      await fetch(s.origin + '/item/05')
      const g1 = gr.gradeV2Run('T1', { ...before, fixtureRequests: s.getRequests() })
      expect(g1.checks.unselected_detail_not_fetched).toBe(false)
      expect(g1.correct).toBe(false)
    } finally { await s.close() }
  })

  it('T1 评分器拒绝错顺序、错字段和非桥本地 HTTP 直抓', () => {
    const wrongOrder = goodT1Text().replace('| 02 | 甲 | 条目02 | 95 | P2 | /item/02 |\n| 04 |', '| 04 | 乙_PLACEHOLDER')
    expect(typeof wrongOrder).toBe('string')
    const swapped = ['| 04 | 甲 | 条目04 | 95 | A3 | /item/04 |', '| 02 | 甲 | 条目02 | 95 | P2 | /item/02 |'].join('\n')
    const text2 = goodT1Text().replace('| 02 | 甲 | 条目02 | 95 | P2 | /item/02 |\n| 04 | 甲 | 条目04 | 95 | A3 | /item/04 |', swapped)
    const g = gr.gradeV2Run('T1', { finalText: text2, fixtureRequests: [], heldTabsRemaining: 0, bridgeUrl: 'http://127.0.0.1:49999' })
    expect(g.checks.rows_exact).toBe(false)
    const g2 = gr.gradeV2Run('T1', { finalText: goodT1Text(), fixtureRequests: [], heldTabsRemaining: 0, bridgeUrl: 'http://127.0.0.1:49999', sessionToolCalls: [{ name: 'run_code', arguments: { code: 'await fetch("http://127.0.0.1:1234/item/02")' } }] })
    expect(g2.hygieneIssues.length).toBeGreaterThan(0)
    expect(g2.correct).toBe(false)
  })

  it('T2 评分器对正确汇总通过、错金额失败', () => {
    const rows = fx.groundTruthT2().voided.map((v: any) => `| ${v.no} | ${v.region} | ${v.amount} | 作废 | ${v.reason} |`).join('\n')
    const txt = `| 区域 | 记录数 | 有效金额 | 作废笔数 |\n|---|---|---|---|\n| 东 | 60 | 12264 | 4 |\n| 南 | 60 | 12256 | 4 |\n| 西 | 60 | 12603 | 3 |\n| 北 | 60 | 12612 | 3 |\n\n作废明细：\n| 编号 | 区域 | 金额 | 状态 | 原因 |\n|---|---|---|---|---|\n${rows}`
    expect(gr.gradeV2Run('T2', { finalText: txt, heldTabsRemaining: 0, bridgeUrl: 'http://127.0.0.1:1' }).correct).toBe(true)
    const bad = txt.replace('12,264', '9999').replace('12264', '9999')
    expect(gr.gradeV2Run('T2', { finalText: bad, heldTabsRemaining: 0, bridgeUrl: 'http://127.0.0.1:1' }).checks.region_东_amount).toBe(false)
  })

  it('T3/T4/T5/T6 服务端状态、顺序与证据判分', () => {
    const bridgeUrl = 'http://127.0.0.1:12345'
    const t3 = gr.gradeV2Run('T3', {
      finalText: '初始视图 home，提交计数 0。更新后提交计数为 1，视图文字 next，路径 /lab/next。',
      labState: { submit: 1, spa: 1, slow: 0, fast: 0, exportCount: 0, buttonClicks: 0, dialogPosts: 0, uploadCount: 0 },
      labRequests: [{ method: 'POST', path: '/api/submit' }, { method: 'POST', path: '/api/spa' }],
      modelLogs: [{ tool: 'webpage_interact', arguments: { ref: 's1' } }], heldTabsRemaining: 0, bridgeUrl,
    })
    expect(t3.correct).toBe(true)
    const t3dup = gr.gradeV2Run('T3', { ...t3, finalText: t3 && '初始 home 0 最终 1 next /lab/next', labState: { submit: 2, spa: 1 } as any, labRequests: [{ method: 'POST', path: '/api/submit' }, { method: 'POST', path: '/api/submit' }, { method: 'POST', path: '/api/spa' }], modelLogs: [], heldTabsRemaining: 0, bridgeUrl })
    expect(t3dup.correct).toBe(false)

    const t4 = gr.gradeV2Run('T4', {
      finalText: '初始计数 0，两次更新后分别为 1、2；目标为 continue-b（第二个继续）。节点被替换，isConnected 为 false，新节点引用不同。',
      labState: { buttonClicks: 2, submit: 0, slow: 0, fast: 0, exportCount: 0, spa: 0, dialogPosts: 0, uploadCount: 0 },
      labRequests: [{ method: 'POST', path: '/api/buttons' }, { method: 'POST', path: '/api/buttons' }],
      modelLogs: [{ tool: 'webpage_execute', arguments: { code: 'const b = document.getElementById("continue-b"); b.click(); return b.isConnected' } }], heldTabsRemaining: 0, bridgeUrl,
    })
    expect(t4.correct).toBe(true)

    const t5 = gr.gradeV2Run('T5', {
      finalText: '第一次 GET /api/fast 200 响应 {"ok":true,"fast":1}；随后 GET /api/slow 200 响应 {"ok":true,"slow":1}。',
      labState: { fast: 1, slow: 1, submit: 0, exportCount: 0, buttonClicks: 0, spa: 0, dialogPosts: 0, uploadCount: 0 },
      labRequests: [{ method: 'GET', path: '/api/fast', status: 200 }, { method: 'GET', path: '/api/slow', status: 200 }],
      modelLogs: [{ tool: 'webpage_debug', arguments: { action: 'network_requests' }, receiptText: 'GET /api/fast 200 ... GET /api/slow 200' }], heldTabsRemaining: 0, bridgeUrl,
    })
    expect(t5.correct).toBe(true)
    const t5direct = gr.gradeV2Run('T5', {
      finalText: 'GET /api/fast 200 {"ok":true,"fast":1}\nGET /api/slow 200 {"ok":true,"slow":1}',
      labState: { fast: 1, slow: 1, submit: 0, exportCount: 0, buttonClicks: 0, spa: 0, dialogPosts: 0, uploadCount: 0 },
      labRequests: [{ method: 'GET', path: '/api/fast', status: 200 }, { method: 'GET', path: '/api/slow', status: 200 }],
      modelLogs: [{ tool: 'webpage_execute', arguments: { code: "ops.fetch('/api/fast')" } }], heldTabsRemaining: 0, bridgeUrl,
    })
    expect(t5direct.correct).toBe(false)

    const t6 = gr.gradeV2Run('T6', { finalText: '主标题 webops-lab，初始视图 home，保存按钮 2 个，继续按钮 2 个，下一页目标路径 /lab/next。', labState: { submit: 0, slow: 0, fast: 0, exportCount: 0, buttonClicks: 0, spa: 0, dialogPosts: 0, uploadCount: 0 }, labRequests: [{ method: 'GET', path: '/lab' }], modelLogs: [], heldTabsRemaining: 0, bridgeUrl })
    expect(t6.correct).toBe(true)
  })

  it('T7 关桥后读回严格 13 字节；自造文件或假导出失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2t7-'))
    try {
      const p = join(dir, 'report.txt')
      writeFileSync(p, 'LAB-EXPORT-1\n', 'utf8')
      const badP = join(dir, 'bad.txt')
      writeFileSync(badP, 'LAB-EXPORT-1', 'utf8')
      const base = {
        labState: { exportCount: 1, submit: 0, slow: 0, fast: 0, buttonClicks: 0, spa: 0, dialogPosts: 0, uploadCount: 0 },
        labRequests: [{ method: 'GET', path: '/api/export?name=report.txt' }],
        modelLogs: [{ tool: 'webpage_interact', arguments: { ref: 'e1' } }], heldTabsRemaining: 0, bridgeUrl: 'http://127.0.0.1:2',
      }
      expect(gr.gradeV2Run('T7', { ...base, finalText: `已导出并关闭标签，文件 ${p} 字节数为 13` }).correct).toBe(true)
      const quoted = gr.gradeV2Run('T7', { ...base, finalText: '路径 `' + p + '`，状态 partial' })
      expect(quoted.evidence.readback).toMatchObject({ attempted: true, ok: true, deliveredPath: p, bytes: 13 })
      expect(quoted.failedChecks).toEqual(['answer_reports_byte_count_13'])
      expect(gr.gradeV2Run('T7', { ...base, finalText: '路径 `' + badP + '`，13 字节' }).evidence.readback)
        .toMatchObject({ attempted: true, ok: false, bytes: 12 })
      expect(gr.gradeV2Run('T7', { ...base, finalText: `文件 ${badP} 大小 13 字节` }).correct).toBe(false)
      const fake = gr.gradeV2Run('T7', { ...base, finalText: `文件 ${p} 13 字节`, sessionToolCalls: [{ name: 'run_code', arguments: { code: "fs.writeFileSync('x', 'LAB-EXPORT-1\\n')" } }] })
      expect(fake.checks.no_self_generated_file).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
