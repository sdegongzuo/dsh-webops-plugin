import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildRegressionFixture,
  extractFailureCandidates,
  inferTemplate,
  loadRecordStoreSupplement,
  sanitizeMultilineText,
  scanPrivacyFindings,
  selectSnapshotExcerpt,
} from './extract-regression-fixture.mjs'

const SCRIPT_PATH = path.resolve('scripts/eval/extract-regression-fixture.mjs')

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webops-reg-extract-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function makeDispatches() {
  const outlineLines = Array.from({ length: 60 }, (_v, i) =>
    i === 42
      ? '  - button "提交订单" [ref=e42]'
      : `  - text "第 ${i + 1} 行普通内容"`,
  )
  return [
    {
      subCallId: 'r1:ptc:1',
      step: 1,
      turn: 1,
      name: 'webpage_navigate',
      arguments: {
        session_id: 'tab-1',
        url: 'https://shop.example/checkout?token=TOP_SECRET_QUERY&page=2',
      },
      isError: false,
      category: 'ok',
      durationMs: 120,
      text: 'url: https://shop.example/checkout?token=TOP_SECRET_QUERY&page=2\ntitle: 结账页',
    },
    {
      subCallId: 'r1:ptc:2',
      step: 2,
      turn: 1,
      name: 'webpage_snapshot',
      arguments: { session_id: 'tab-1', mode: 'outline' },
      isError: false,
      category: 'ok',
      durationMs: 80,
      text: [
        'observation_id: obs_abc123',
        'total_chars: 12000',
        'truncated: true',
        ...outlineLines,
      ].join('\n'),
    },
    {
      subCallId: 'r1:ptc:3',
      step: 3,
      turn: 1,
      name: 'webpage_interact',
      arguments: {
        session_id: 'tab-1',
        action: 'click',
        ref: 'e42',
        password: 'SUPER_SECRET_PASSWORD',
      },
      isError: true,
      category: 'real-tool-error',
      errorCode: 'BROWSER_ELEMENT_NOT_FOUND',
      durationMs: 210,
      text: '[BROWSER_ELEMENT_NOT_FOUND] 找不到元素 ref:e42\nBearer abc.def.ghi\nCookie: sid=XYZ123\nfile:///C:/Users/demo/secret.txt',
    },
    {
      subCallId: 'r1:ptc:4',
      step: 3,
      turn: 1,
      name: 'webpage_snapshot',
      arguments: { session_id: 'tab-1' },
      isError: true,
      category: 'aborted-sibling',
      errorCode: 'ABORTED',
      durationMs: 5,
      text: 'ABORTED: [BROWSER_ELEMENT_NOT_FOUND] 找不到元素 ref:e42',
    },
  ]
}

test('默认过滤 aborted-sibling 连坐取消，显式开关才包含', () => {
  const dispatches = makeDispatches()
  const normal = extractFailureCandidates(dispatches)
  assert.equal(normal.length, 1)
  assert.equal(normal[0].subCallId, 'r1:ptc:3')
  assert.equal(normal[0].errorCode, 'BROWSER_ELEMENT_NOT_FOUND')

  const withAborted = extractFailureCandidates(dispatches, { includeAborted: true })
  assert.equal(withAborted.length, 2)
  assert.equal(withAborted[1].category, 'aborted-sibling')
})

test('快照片段按 ref 焦点行居中裁剪并保留结构化 meta', () => {
  const dispatches = makeDispatches()
  const contextItems = [
    { dispatchIndex: 0, dispatch: dispatches[0] },
    { dispatchIndex: 1, dispatch: dispatches[1] },
  ]
  const excerpt = selectSnapshotExcerpt(dispatches, 2, contextItems, {
    maxSnapshotLines: 12,
    maxSnapshotChars: 1200,
  })
  assert.ok(excerpt)
  assert.equal(excerpt.matchedTerm, 'e42')
  assert.equal(excerpt.truncated, true)
  assert.equal(excerpt.meta.observation_id, 'obs_abc123')
  assert.equal(excerpt.meta.total_chars, 12000)
  assert.equal(excerpt.meta.truncated, true)
  assert.match(excerpt.text, /\[ref=e42\]/u)
  assert.ok(excerpt.lineRange[1] - excerpt.lineRange[0] + 1 <= 12)
})

test('脱敏覆盖 URL query、Bearer、Cookie、敏感键与本机路径，且审计结果为干净', () => {
  const raw = [
    '访问 https://a.example/x?token=SECRET_TK&ok=1',
    'Authorization: Bearer REAL_TOKEN_123',
    'Cookie: session=MY_COOKIE',
    'key=sk-1234567890abcdef',
    '路径 C:\\Users\\alice\\notes.txt',
  ].join('\n')
  const cleaned = sanitizeMultilineText(raw, 1000)
  for (const leaked of ['SECRET_TK', 'REAL_TOKEN_123', 'MY_COOKIE', 'sk-1234567890abcdef', 'alice']) {
    assert.equal(cleaned.includes(leaked), false, `不应泄漏：${leaked}`)
  }
  const audit = scanPrivacyFindings(cleaned)
  assert.equal(audit.clean, true, JSON.stringify(audit.findings))
})

test('template 自动路由按工具名和错误码区分 gateway 与 tool-browser', () => {
  assert.equal(inferTemplate({ tool: 'webpage_interact', errorCode: 'BROWSER_TIMEOUT', dispatch: {} }, 'auto'), 'tool-browser')
  assert.equal(inferTemplate({ tool: 'webpage_tabs', errorCode: 'TOOL_ERROR', dispatch: {} }, 'auto'), 'gateway')
  assert.equal(inferTemplate({ tool: 'webpage_execute', errorCode: 'GATEWAY_ABORTED', dispatch: {} }, 'auto'), 'gateway')
  assert.equal(inferTemplate({ tool: 'webpage_tabs', errorCode: 'GATEWAY_ABORTED', dispatch: {} }, 'tool-browser'), 'tool-browser')
})

test('可选读取 record-store 补充 head 与 ledger 元信息', () => {
  withTempDir(dir => {
    fs.writeFileSync(path.join(dir, 'head.json'), JSON.stringify({
      version: 1,
      instanceId: 'inst',
      updatedAt: 100,
      tabs: {
        '#ab-1': {
          tab: '#ab-1',
          origin: 'https://shop.example/checkout',
          title: '结账页',
          leaseOwner: 'ABC',
          humanTakeover: true,
          intent: '核对支付按钮',
          lastActions: [],
          updatedAt: 100,
        },
      },
    }))
    fs.writeFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify({
      eventId: 'e1',
      time: 99,
      tab: '#ab-1',
      tool: 'webpage_interact',
      summary: 'webpage_interact click ref',
      status: 'error',
      dispatchState: 'not_dispatched',
      errorCode: 'BROWSER_ELEMENT_NOT_FOUND',
      durationMs: 210,
      origin: 'https://shop.example/checkout',
    }) + '\n')

    const info = loadRecordStoreSupplement(dir, {
      tab: 'tab-1',
      tool: 'webpage_interact',
      errorCode: 'BROWSER_ELEMENT_NOT_FOUND',
    })
    assert.ok(info)
    assert.equal(info.tabHead.humanTakeover, true)
    assert.equal(info.tabHead.leaseOwner, 'ABC')
    assert.equal(info.matchedEntries.length, 1)
    assert.equal(info.matchedEntries[0].dispatchState, 'not_dispatched')
  })
})

test('CLI 端到端：--list、输出夹具与 it.skip 测试文件、防覆盖与 --dry-run', () => {
  withTempDir(dir => {
    const dispatchesPath = path.join(dir, 'dispatches-turn1.json')
    fs.writeFileSync(dispatchesPath, JSON.stringify(makeDispatches(), null, 2))
    const fixturesRoot = path.join(dir, 'fixtures', 'regressions')
    const testOut = path.join(dir, 'src', 'tool-browser', 'tools', 'demo-reg.test.ts')

    const listed = spawnSync(process.execPath, [SCRIPT_PATH, '--dispatches', dispatchesPath, '--list'], { encoding: 'utf8' })
    assert.equal(listed.status, 0, listed.stderr)
    const listJson = JSON.parse(listed.stdout)
    assert.equal(listJson.abortedSiblingSkipped, 1)
    assert.equal(listJson.candidates.length, 1)

    const dry = spawnSync(process.execPath, [
      SCRIPT_PATH, '--dispatches', dispatchesPath, '--slug', 'demo-reg',
      '--fixtures-root', fixturesRoot, '--test-out', testOut, '--dry-run',
    ], { encoding: 'utf8' })
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(fs.existsSync(path.join(fixturesRoot, 'demo-reg')), false)
    assert.equal(fs.existsSync(testOut), false)

    const run = spawnSync(process.execPath, [
      SCRIPT_PATH, '--dispatches', dispatchesPath, '--slug', 'demo-reg',
      '--fixtures-root', fixturesRoot, '--test-out', testOut,
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)

    const fixtureJsonPath = path.join(fixturesRoot, 'demo-reg', 'fixture.json')
    const snapshotPath = path.join(fixturesRoot, 'demo-reg', 'snapshot.txt')
    assert.equal(fs.existsSync(fixtureJsonPath), true)
    assert.equal(fs.existsSync(snapshotPath), true)
    assert.equal(fs.existsSync(testOut), true)

    const fixture = JSON.parse(fs.readFileSync(fixtureJsonPath, 'utf8'))
    assert.equal(fixture.privacyAudit.clean, true, JSON.stringify(fixture.privacyAudit))
    assert.equal(fixture.target.arguments.password, '[redacted]')
    assert.equal(fixture.source.url.includes('TOP_SECRET_QUERY'), false)
    assert.equal(fixture.target.errorText.includes('SUPER_SECRET_PASSWORD'), false)
    assert.equal(fixture.target.errorText.includes('XYZ123'), false)

    const testSrc = fs.readFileSync(testOut, 'utf8')
    assert.match(testSrc, /it\.skip\(/u)
    assert.match(testSrc, /\.\.\/\.\.\/\.\.\/fixtures\/regressions\/demo-reg\/fixture\.json/u)

    const blocked = spawnSync(process.execPath, [
      SCRIPT_PATH, '--dispatches', dispatchesPath, '--slug', 'demo-reg',
      '--fixtures-root', fixturesRoot, '--test-out', testOut,
    ], { encoding: 'utf8' })
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /已存在/u)
  })
})

test('buildRegressionFixture 在无快照场景下 snapshot 为 null 且保持隐私干净', () => {
  const dispatches = [
    {
      subCallId: 'r9:ptc:1',
      step: 1,
      turn: 1,
      name: 'webpage_tabs',
      arguments: { action: 'close', session_ids: ['t1'] },
      isError: true,
      category: 'real-tool-error',
      errorCode: 'GATEWAY_TAB_BUSY',
      text: '[GATEWAY_TAB_BUSY] 标签被占用',
    },
  ]
  const [candidate] = extractFailureCandidates(dispatches)
  const result = buildRegressionFixture({
    dispatches,
    sourceMeta: { kind: 'dispatches-json', dispatchesFile: 'd.json' },
    candidate,
    contextItems: [],
    options: { template: 'auto', contextCalls: 3, maxSnapshotLines: 40, maxSnapshotChars: 2400 },
  })
  assert.equal(result.template, 'gateway')
  assert.equal(result.fixture.snapshot, null)
  assert.equal(result.snapshotText, null)
  assert.equal(result.fixture.privacyAudit.clean, true)
})
