import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
// @ts-expect-error ESM script without .d.ts
import { auditSessionTree, inspectGuardrails, renderScorecardMarkdown, stripJsStringsAndComments } from '../../../scripts/audit-webops-eval.mjs'

function writeZstdJsonl(filePath: string, events: unknown[]) {
  const payload = events.map(e => JSON.stringify(e)).join('\n') + '\n'
  writeFileSync(filePath, zlib.zstdCompressSync(Buffer.from(payload, 'utf8')))
}

describe('audit-webops-eval script', () => {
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
      const extract = spawnSync(process.execPath, ['scripts/extract-session-review.mjs', ...args], { encoding: 'utf8' })
      expect(extract.status, extract.stderr).toBe(0)
      expect(readFileSync(join(root, '00-original-task.md'), 'utf8')).toBe('复验\n')
      const audit = spawnSync(process.execPath, ['scripts/audit-webops-eval.mjs', ...args], { encoding: 'utf8' })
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
        { step: 1, name: 'webpage_execute', arguments: { mode: 'script', code: 'await ops.saveArtifact("q", [], "json")' }, category: 'ok', text: 'saved' },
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
    const help = spawnSync(process.execPath, ['scripts/audit-webops-eval.mjs', '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('audit:webops-eval')

    const err = spawnSync(process.execPath, ['scripts/audit-webops-eval.mjs'], { encoding: 'utf8' })
    expect(err.status).toBe(1)
    expect(err.stderr).toContain('--session')
  })
})
