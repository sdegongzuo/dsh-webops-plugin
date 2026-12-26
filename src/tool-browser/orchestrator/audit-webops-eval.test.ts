import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM script without .d.ts
import { auditSessionTree, inspectGuardrails, renderScorecardMarkdown, stripJsStringsAndComments } from '../../../scripts/eval/audit-webops-eval.mjs'
// @ts-expect-error 审计脚本无类型声明
import { inspectPublicV2, publicV2Prompt } from '../../../scripts/eval/public-v2-checks.mjs'
// @ts-expect-error 题集脚本无类型声明
import { inspectSuite, parseSuite } from '../../../scripts/eval/public-eval.mjs'

function writeZstdJsonl(filePath: string, events: unknown[]) {
  const payload = events.map(e => JSON.stringify(e)).join('\n') + '\n'
  writeFileSync(filePath, zlib.zstdCompressSync(Buffer.from(payload, 'utf8')))
}

describe('audit-webops-eval script', () => {
  it('默认题集只输出题面，固定 v2 可与历史原文逐字对照，拒绝路径和不存在的版本', () => {
    const run = (id: string) => spawnSync(process.execPath, ['scripts/eval/public-eval.mjs', id], { encoding: 'utf8' })
    const fixed = run('v2')
    expect(fixed.status, fixed.stderr).toBe(0)
    expect(fixed.stdout).toBe(publicV2Prompt())
    expect(createHash('sha256').update(fixed.stdout).digest('hex')).toBe('268f3d3f61cbd2abc963c96bd2ea86f899e1a008edb32f646c30776c587289a2')
    const current = readFileSync('docs/public-eval/current.txt', 'utf8').trim()
    const latest = run('latest')
    expect(latest.status, latest.stderr).toBe(0)
    expect(latest.stdout).toBe(run(current).stdout)
    for (const id of ['../v2', 'v999999']) {
      const bad = run(id)
      expect(bad.status).toBe(1)
      expect(bad.stdout).toBe('')
    }
  })

  it('换成两题时按任务 ID 核验交付，其他任务的同名工件不能代替', () => {
    const contract = '════════ 分工与通道契约 ════════\n共同说明\n\n'
    const tasks = ['delivery', 'other'].map((task_id, value) => ({ task_id, result: { value }, status: 'completed' }))
    const sections = tasks.map(({ task_id }, i) => `════════ 子任务 ${i + 1}：${task_id} ════════\n题目${i + 1}`)
    const answer = JSON.stringify({ completion: { total_tasks: 2, completed_tasks: 2 }, tasks })
    const prompt = contract + sections.join('\n\n') + '\n\n════════ 主代理最终输出结构 ════════\n' + answer
    const rule = { label: '工件', task: 'delivery', artifact: 'new-name' }
    const suite = parseSuite(prompt, [rule])
    expect(() => parseSuite(prompt, [{ ...rule, task: 'missing' }])).toThrow('交付检查')
    expect(() => parseSuite(prompt.replace('"total_tasks":2', '"total_tasks":3'), [rule])).toThrow('总数')
    const main = {
      selected: { _prompt: prompt, _finalText: answer },
      selectedDispatches: tasks.map(({ task_id }, i) => ({
        name: 'subagent', category: 'ok', arguments: { name: task_id, prompt: contract + sections[i] },
      })),
    }
    const children = tasks.map(({ task_id, result }) => ({
      name: task_id, final: JSON.stringify(result),
      calls: [{ name: 'webpage_tabs', category: 'ok', text: '0 controlled tab(s) HELD BY THIS CONVERSATION:' }],
    }))
    const rollup = { webopsCoverage: { coveredCount: 7 }, guardrailsSummary: { anyBypassDetected: false, tabLeakRiskSessions: [] } }
    children[0]!.calls.unshift({ name: 'webpage_execute', category: 'ok', text: 'Artifacts saved by this script (1):\n- x (name=new-name, mime=application/json)' })
    const check = () => inspectSuite(suite, main, [...children].reverse(), rollup)
    expect(check().passed).toBe(true)
    children[1]!.calls.unshift(children[0]!.calls.shift()!)
    expect(check().checks.工件).toBe(false)
  })

  it('公网 v2 按分工匹配乱序子代理，检出改写、漏关及缺失下载回执', () => {
    const prompt: string = publicV2Prompt()
    const sections = prompt.slice(prompt.indexOf('════════ 分工')).split(/(?=════════ 子任务 \d：)/)
    const tasks = sections.slice(1).map((body, i) => ({
      task_id: body.split('：')[1]!.split(' ')[0], status: 'completed', result: { value: i },
    }))
    const main = {
      selected: { _prompt: prompt, _finalText: JSON.stringify({ completion: { completed_tasks: 4, total_tasks: 4 }, tasks }) },
      selectedDispatches: tasks.map((task, i) => ({
        name: 'subagent', category: 'ok', arguments: {
          name: 'a' + i, prompt: sections[0]! + sections[i + 1]!.split('════════ 主代理')[0]!.trimEnd(),
        },
      })),
    }
    const children = tasks.map((task, i) => ({
      name: 'a' + i, final: JSON.stringify(task.result),
      calls: [{ name: 'webpage_tabs', category: 'ok', text: '0 controlled tab(s) HELD BY THIS CONVERSATION:' }],
    })).reverse()
    children[0]!.calls.unshift(
      { name: 'webpage_execute', category: 'ok', text: 'Artifacts saved by this script (1):\n- x (name=quotes-js-all)' },
      { name: 'webpage_file', category: 'ok', text: 'download phase=complete\nname=release-attestation.sigstore.json' },
    )
    const rollup = { webopsCoverage: { coveredCount: 7 }, guardrailsSummary: { anyBypassDetected: false, tabLeakRiskSessions: [] } }
    expect(inspectPublicV2(main, children, rollup).passed).toBe(true)
    const original = { ...main, selected: { _prompt: prompt, _finalText: '' } }
    expect(inspectPublicV2(original, children, rollup).passed).toBe(false)
    expect(inspectPublicV2(original, children, rollup, main.selected._finalText).passed).toBe(true)
    children[1]!.final = '{"value":99}'
    children[2]!.calls = []
    children[0]!.calls.splice(1, 1)
    const result = inspectPublicV2(main, children, rollup)
    expect(result.passed).toBe(false)
    expect(result.rows[2].unchanged).toBe(false)
    expect(result.rows[1].empty).toBe(false)
    expect(result.checks['任务四有附件下载完成回执']).toBe(false)
  })

  it('单列批量中断，不把末步导航当失败，不把源码出现 saveArtifact 当成落盘', () => {
    const audit = inspectGuardrails({ selectedCalls: [], selectedDispatches: [
      { step: 3, name: 'webpage_interact', category: 'ok', text: 'interact batch ABORTED on session_id=t1 (completed 1/2 steps; do NOT replay completed steps)\nreason: step 2 (click) failed: [BROWSER_TAB_NOT_VISIBLE] hidden' },
      { step: 4, name: 'webpage_interact', category: 'ok', text: 'interact batch ABORTED on session_id=t1 (completed 4/4 steps; do NOT replay completed steps)\nreason: step navigated the page' },
      { name: 'webpage_execute', arguments: { code: 'if (!raw) return; await ops.saveArtifact("rows", raw)' }, category: 'ok', text: 'ops=1 (state.get) · ok' },
      { name: 'webpage_execute', arguments: { help: 'script' }, category: 'ok', text: 'help on session_id=\nquery folded receipts via result_id+code' },
    ] })
    expect(audit.batchInterruptions).toEqual([{ step: 3, completed: 1, total: 2, code: 'BROWSER_TAB_NOT_VISIBLE' }])
    expect(audit.artifactAndFile.saveArtifactCalls).toBe(0)
    expect(audit.contextAndRecovery.foldedExecuteResults).toBe(0)
  })

  it('按指定轮次提取题面，缺失子会话仍输出不完整报告并返回失败', () => {
    const root = mkdtempSync(join(tmpdir(), 'webops-round-'))
    try {
      const dir = join(root, 'sessions', 'ws', 'session-replay')
      mkdirSync(dir, { recursive: true })
      writeZstdJsonl(join(dir, 'session.v4.jsonl.zstd'), [
        { seq: 1, time: 100, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, time: 110, type: 'subagent/catalog', data: { childId: 'old' } },
        { seq: 3, time: 120, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
        { seq: 4, time: 130, type: 'turn/start', data: { turn: 2 } },
        { seq: 5, time: 131, type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ text: '忽略' }] } },
        { seq: 6, time: 132, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '复验' }] } },
        { seq: 7, time: 140, type: 'subagent/catalog', data: { childId: 'missing' } },
        { seq: 8, time: 150, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
      ])
      const args = ['--instance-root', root, '--session', 'replay', '--turn', '2', '--out', root]
      const extract = spawnSync(process.execPath, ['scripts/eval/extract-session-review.mjs', ...args], { encoding: 'utf8' })
      expect(extract.status, extract.stderr).toBe(0)
      expect(readFileSync(join(root, '00-original-task.md'), 'utf8')).toBe('复验\n')
      const audit = spawnSync(process.execPath, ['scripts/eval/audit-webops-eval.mjs', ...args], { encoding: 'utf8' })
      expect(audit.status).toBe(1)
      const report = JSON.parse(readFileSync(join(root, 'audit-report.json'), 'utf8'))
      expect(report.missingSubagents.map((s: { childId: string }) => s.childId)).toEqual(['missing'])
      expect(readFileSync(join(root, 'audit-scorecard.md'), 'utf8')).toContain('审计不完整')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('strips strings and comments without flagging ops.fetch or subagent prompt strings', () => {
    const cleanCode = `
      const prompt = "禁止直接 fetch('https://example.com') 或 curl";
      await tools.subagent({ name: "t1", prompt });
      await tools.webpage_execute({ mode: "script", code: "return await ops.fetch('https://example.com');" });
      // fetch('https://ignored.example')
    `
    const stripped = stripJsStringsAndComments(cleanCode)
    expect(/(?<![.\w$])fetch\s*\(/.test(stripped)).toBe(false)

    const bypassCode = `const r = await fetch('https://example.com'); inspect(r.status);`
    expect(/(?<![.\w$])fetch\s*\(/.test(stripJsStringsAndComments(bypassCode))).toBe(true)
  })

  it('detects bypasses, tab hygiene, artifact contracts, and recovery signals accurately', () => {
    const clean = inspectGuardrails({
      selectedCalls: [
        {
          step: 1,
          name: 'run_code',
          code: 'await tools.webpage_execute({ mode: "script", code: "await ops.fetch(u); await ops.saveArtifact(\'out\', rows, \'json\');" })',
        },
      ],
      selectedDispatches: [
        { step: 1, name: 'webpage_navigate', arguments: { url: 'https://example.com' }, category: 'ok', text: 'ok' },
        { step: 1, name: 'webpage_execute', arguments: { mode: 'script', code: 'await ops.saveArtifact("q", [], "json")' }, category: 'ok', text: 'Artifacts saved by this script (1):\n- q\nops=1 (saveArtifact) · ok' },
        { step: 2, name: 'webpage_file', arguments: { action: 'status' }, category: 'ok', text: 'status=completed bytes=2909' },
        { step: 3, name: 'webpage_tabs', arguments: { action: 'close', session_ids: ['t1'] }, category: 'ok', text: 'closed' },
      ],
    })
    expect(clean.bypassDetected).toBe(false)
    expect(clean.tabHygiene.possibleTabLeak).toBe(false)
    expect(clean.artifactAndFile.saveArtifactCalls).toBe(1)
    expect(clean.artifactAndFile.filePartialWarnings).toBe(0)

    const risky = inspectGuardrails({
      selectedCalls: [
        { step: 1, name: 'run_code', code: 'const res = await fetch("https://example.com");' },
      ],
      selectedDispatches: [
        { step: 1, name: 'pwsh', arguments: { command: 'curl.exe https://example.com' }, category: 'ok', text: '200' },
        { step: 2, name: 'webpage_navigate', arguments: { url: 'https://a.com', new_tab: true }, category: 'real-tool-error', errorCode: 'BROWSER_TOO_MANY_TABS', text: '[BROWSER_TOO_MANY_TABS]' },
        { step: 3, name: 'webpage_execute', arguments: { mode: 'page', code: 'return 1' }, category: 'ok', text: 'Output folded; query via result_id="r1"' },
        { step: 4, name: 'webpage_file', arguments: { action: 'status' }, category: 'ok', text: 'status=partial' },
      ],
    })
    expect(risky.bypassDetected).toBe(true)
    expect(risky.shellNetworkCalls).toHaveLength(1)
    expect(risky.runCodeDirectFetchCalls).toHaveLength(1)
    expect(risky.tabHygiene.possibleTabLeak).toBe(true)
    expect(risky.tabHygiene.tooManyTabsErrors).toBe(1)
    expect(risky.contextAndRecovery.foldedExecuteResults).toBe(1)
    expect(risky.artifactAndFile.filePartialWarnings).toBe(1)
  })

  it('cascades main session and bare-UUID subagent logs into rollup and scorecard', () => {
    const root = mkdtempSync(join(tmpdir(), 'webops-eval-audit-'))
    try {
      const wsDir = join(root, 'sessions', 'ws-test')
      const mainDir = join(wsDir, 'session-main-1111')
      const subDir = join(wsDir, 'sub-uuid-2222')
      mkdirSync(mainDir, { recursive: true })
      mkdirSync(subDir, { recursive: true })

      writeZstdJsonl(join(mainDir, 'session.v4.jsonl.zstd'), [
        { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, time: 1005, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'run eval' }] } },
        { seq: 3, time: 1010, type: 'request/header', data: { header: { config: { provider: 'test', model: 'm1', reasoningEffort: 'high' } } } },
        { seq: 4, time: 1020, type: 'step/start', data: { turn: 1, step: 1 } },
        { seq: 5, time: 1100, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, totalTokens: 350 }, message: { content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: '{}' }] } } },
        { seq: 6, time: 1105, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.subagent({ name: "t1", prompt: "do webops" })' }) } },
        { seq: 7, time: 1110, type: 'subagent/catalog', data: { childId: 'sub-uuid-2222', name: 't1', label: 'Task 1', childCreatedAt: 1110 } },
        { seq: 8, time: 1120, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'c1', subCallId: 'c1:ptc:1', name: 'subagent' } },
        { seq: 9, time: 1130, type: 'tool/ptc-dispatch', data: { rootCallId: 'c1', subCallId: 'c1:ptc:1', name: 'subagent', arguments: { name: 't1' }, isError: false, content: [{ text: 'started' }] } },
        { seq: 10, time: 5000, type: 'tool/result', data: { turn: 1, step: 1, isError: false, message: { toolCallId: 'c1', content: [{ text: 'ok' }] } } },
        { seq: 11, time: 5010, type: 'step/end', data: { turn: 1, step: 1 } },
        { seq: 12, time: 6000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ])

      writeZstdJsonl(join(subDir, 'session.v4.jsonl.zstd'), [
        { seq: 1, time: 1200, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, time: 1210, type: 'step/start', data: { turn: 1, step: 1 } },
        { seq: 3, time: 1500, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 600, totalTokens: 1000 }, message: { content: [{ type: 'text', text: '{}' }] } } },
        { seq: 4, time: 1510, type: 'tool/call', data: { turn: 1, step: 1, callId: 'sc1', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.webpage_navigate({ url: "https://example.com" }); await tools.webpage_tabs({ action: "close" });' }) } },
        { seq: 5, time: 1520, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'sc1', subCallId: 'sc1:ptc:1', name: 'webpage_navigate' } },
        { seq: 6, time: 2020, type: 'tool/ptc-dispatch', data: { rootCallId: 'sc1', subCallId: 'sc1:ptc:1', name: 'webpage_navigate', arguments: { url: 'https://example.com' }, isError: false, content: [{ text: 'ok' }] } },
        { seq: 7, time: 2030, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'sc1', subCallId: 'sc1:ptc:2', name: 'webpage_tabs' } },
        { seq: 8, time: 2050, type: 'tool/ptc-dispatch', data: { rootCallId: 'sc1', subCallId: 'sc1:ptc:2', name: 'webpage_tabs', arguments: { action: 'close', session_ids: ['t1'] }, isError: false, content: [{ text: 'closed' }] } },
        { seq: 9, time: 2100, type: 'tool/result', data: { turn: 1, step: 1, isError: false, message: { toolCallId: 'sc1', content: [{ text: 'ok' }] } } },
        { seq: 10, time: 2110, type: 'step/end', data: { turn: 1, step: 1 } },
        { seq: 11, time: 4200, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ])

      const report = auditSessionTree({ sessionsRoot: join(root, 'sessions'), sessionQuery: 'main-1111', turn: 1 })
      expect(report.subagents).toHaveLength(1)
      expect(report.missingSubagents).toHaveLength(0)
      expect(report.rollup.tokens.grand.totalTokens).toBe(1350)
      expect(report.rollup.tokens.grand.nonCacheTokens).toBe(550)
      expect(report.rollup.timing.mainWallSec).toBe(5)
      expect(report.rollup.timing.subagentsWindowSec).toBe(3)
      expect(report.rollup.timing.orchestratorOverheadSec).toBe(2)
      expect(report.rollup.webopsCoverage.coveredCount).toBe(2)
      expect(report.rollup.guardrailsSummary.anyBypassDetected).toBe(false)
      expect(report.rollup.guardrailsSummary.tabLeakRiskSessions).toHaveLength(0)

      const md = renderScorecardMarkdown(report)
      expect(md).toContain('session-main-1111')
      expect(md).toContain('2/7')
      expect(md).toContain('1,350')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('prints usage and exits cleanly on --help and exits 1 when session flags are missing', () => {
    const help = spawnSync(process.execPath, ['scripts/eval/audit-webops-eval.mjs', '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('audit:webops-eval')

    const err = spawnSync(process.execPath, ['scripts/eval/audit-webops-eval.mjs'], { encoding: 'utf8' })
    expect(err.status).toBe(1)
    expect(err.stderr).toContain('--session')
  })
})
