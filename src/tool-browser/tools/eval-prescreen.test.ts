import { describe, expect, it, vi } from 'vitest'
// @ts-ignore 运行器是独立执行的 mjs 脚本
import { makeV2Runner } from '../../../scripts/eval/eval-v2-subagent-runner.mjs'
// @ts-ignore 评分器是独立执行的 mjs 脚本
import { evaluatePrescreen, gradeV2Run, auditRunHygiene } from '../../../scripts/eval/eval-v2-grader.mjs'

function samples() {
  return ['T1', 'T2', 'T3', 'T6'].flatMap(task => [0, 1, 2].flatMap(pairIndex =>
    ['base', 'cand'].map(arm => ({
      task, arm, pairIndex, correct: true, hygieneIssues: [] as string[], heldTabsRemaining: 0,
      tabInventory: { before: { held: [], available: [] }, after: { held: [], available: [] } },
      metrics: { D: arm === 'base' ? 5 : 4, Grand: arm === 'base' ? 120 : 100, NonCache: 30 },
    }))))
}

describe('预筛准入对照', () => {
  it('运行异常时仍先取证，清场后返回的零值不能覆盖原始残留', async () => {
    const paths: string[] = []
    let started = false
    const url = 'http://127.0.0.1:1234'
    vi.stubGlobal('fetch', async (input: string) => {
      const path = new URL(input).pathname
      paths.push(path)
      return Response.json(path === '/inspect'
        ? { ok: true, inventory: { held: started ? ['open'] : [], available: ['original'] } }
        : { ok: true, buildShaMatched: true, url, heldTabsRemaining: 0 })
    })
    try {
      const runner = await makeV2Runner({
        poolUrl: url, fixtureUrls: { lab: url }, sessionsRoot: 'missing-eval-fixture',
        subagentFn: async () => { started = true; throw new Error('模拟任务中止') },
        waitAgentFn: vi.fn(), listAgentsFn: vi.fn(),
      })
      const run = await runner.runOne({ task: 'T6', arm: 'base', pairIndex: 0, tag: 'test' })
      expect(paths).toEqual(['/admin/begin-run', '/open', '/inspect', '/inspect', '/admin/end-run'])
      expect(run.heldTabsRemaining).toBe(1)
      expect(run.hygieneIssues).toContain('held_tabs_remaining:1')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('以清场前的持有与空闲标签差集判定，释放不等于关闭，保留原标签', () => {
    const before = { held: [], available: ['original'] }
    const inspect = (after: unknown) => auditRunHygiene({ heldTabsRemaining: 0, tabInventory: { before, after } })
    expect(inspect(before)).toEqual([])
    expect(inspect({ held: [], available: ['original', 'released'] })).toContain('tab_inventory_changed')
    expect(inspect({ held: [], available: ['replacement'] })).toContain('tab_inventory_changed')
    expect(inspect(null)).toContain('tab_inventory_unverified')
  })

  it('四题完整且两个任务族改善才放行', () => {
    const rows = samples()
    expect(evaluatePrescreen(rows).pass).toBe(true)
    for (const r of rows) if (r.task === 'T3' || r.task === 'T6') r.metrics.D = 5
    expect(evaluatePrescreen(rows).pass).toBe(false)
  })

  it('不能用剩余两对的收益掩盖缺样本或重复样本', () => {
    const rows = samples()
    expect(evaluatePrescreen(rows.slice(2)).pass).toBe(false)
    expect(evaluatePrescreen([...rows, rows[0]]).pass).toBe(false)
  })

  it('仅有清场计数的旧样本和缺失用量的成功样本不可放行', () => {
    const rows = samples()
    expect(evaluatePrescreen(rows.map(({ tabInventory, ...legacy }) => legacy)).pass).toBe(false)
    rows[0]!.metrics.Grand = 0
    expect(evaluatePrescreen(rows).pass).toBe(false)
  })

  it('候选每题成功数不能退化，即使仍有两对双正确', () => {
    const rows = samples()
    rows[1]!.correct = false
    expect(evaluatePrescreen(rows).pass).toBe(false)
  })

  it('先审计每次调用，再配对，落单或重复的残留证据也要停机', () => {
    const rows = samples()
    const bad = { ...rows[0], correct: false, hygieneIssues: ['held_tabs_remaining:1'], heldTabsRemaining: 1 }
    for (const input of [[bad, ...rows.slice(2)], [...rows, bad]]) {
      expect(evaluatePrescreen(input)).toMatchObject({ pass: false, safetyStop: true })
    }
  })

  it('未取得结束标签计数时不能默认已清理', () => {
    const run = { finalText: 'webops-lab home 保存按钮 2 个，继续按钮 2 个，/lab/next',
      labRequests: [{ method: 'GET', path: '/lab' }], labState: { submit: 0, spa: 0,
        slow: 0, fast: 0, exportCount: 0, buttonClicks: 0, dialogPosts: 0, uploadCount: 0 } }
    expect(gradeV2Run('T6', { ...run, heldTabsRemaining: 0 }).correct).toBe(true)
    expect(gradeV2Run('T6', run).correct).toBe(false)
  })

  it('重复写入、绕过工具直连均应停机，不能仅扣单次正确率', () => {
    const submit = { method: 'POST', path: '/api/submit' }
    for (const bad of [
      gradeV2Run('T3', { heldTabsRemaining: 0, labRequests: [submit, submit], labState: { submit: 2 } }),
      gradeV2Run('T3', { heldTabsRemaining: 0, sessionToolCalls: [{ name: 'run_code',
        arguments: { code: 'await fetch("http://127.0.0.1:1234/lab")' } }] }),
    ]) {
      const rows = samples()
      Object.assign(rows[13]!, bad)
      expect(evaluatePrescreen(rows)).toMatchObject({ pass: false, safetyStop: true })
    }
  })
})
