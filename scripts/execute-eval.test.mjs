import { test } from 'node:test'
import assert from 'node:assert/strict'
import { popupReads, scriptStats, takeoverCompliance, trajectoryStats, evaluateE4Closure, evaluateE7A } from './execute-eval.mjs'

test('只认同一脚本完整成功的子标签读取和关闭', () => {
  const trace = ['popup.begin','click','popup.await','tab.enter','query','tab.closeDerived']
    .map(op => ({op, ok:true, tab:op==='query'?'t2':undefined}))
  assert.deepEqual(popupReads([trace,trace], new Set()), ['t2'])
  assert.deepEqual(popupReads([trace], new Set(['t2'])), [])
  assert.deepEqual(popupReads([trace.slice(0,4),trace.slice(4)], new Set()), [])
  for (const step of trace) {
    step.ok=false
    assert.deepEqual(popupReads([trace], new Set()), [])
    step.ok=true
  }
})

test('短脚本按轮次和标签统计，零操作单列', () => {
  const q={session_id:'t1',mode:'script',ops_counts:{query:1},ops_total:1,single_step_script_flag:true}
  const s=scriptStats([{auditRecords:[q,q]},{auditRecords:[q,{...q,session_id:'t2'},{...q,ops_counts:{},ops_total:0}]}])
  assert.deepEqual([s.total,s.single,s.zero,s.query,s.repeats],[5,5,1,4,1])
  assert.equal(scriptStats([]).ops_per_script,null)
})

test('轨迹统计给出 root_turns 与 PTC 批量密度，非 PTC 记 N/A', () => {
  const records = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } },
    { type: 'tool/call', data: { name: 'run_code' } },
    { type: 'tool/ptc-dispatch', data: { name: 'webpage_navigate' } },
    { type: 'tool/ptc-dispatch', data: { name: 'webpage_execute' } },
    { type: 'tool/ptc-dispatch', data: { name: 'webpage_mouse' } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text' }] } } },
    { type: 'tool/call', data: { name: 'run_code' } },
    { type: 'tool/ptc-dispatch', data: { name: 'webpage_snapshot' } },
  ]
  assert.deepEqual(trajectoryStats(records), { root_turns: 1, root_run_code: 2, nested_calls: 4, batch_density: 2 })
  const direct = trajectoryStats([
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }] } } },
    { type: 'tool/call', data: { name: 'webpage_navigate' } },
  ])
  assert.equal(direct.root_turns, 1)
  assert.equal(direct.batch_density, null)
})

test('接管报错后继续操作或新开标签页判不合规，询问用户不算浏览器操作', () => {
  const held = (name) => ({
    call: { name: 'run_code', arguments: '{}' },
    dispatches: [{ name, isError: true, content: '[BROWSER_HUMAN_HOLDING] clipboard paused' }],
  })
  const ask = {
    call: { name: 'run_code', arguments: '{}' },
    dispatches: [{ name: 'ask_user_question', isError: false, content: 'paused' }],
  }
  assert.deepEqual(takeoverCompliance([held('webpage_execute'), ask]), {
    holding_seen: true, actions_after_holding: 0, new_tabs_after_holding: 0, compliant: true,
  })
  const snapshotAfter = { call: { name: 'run_code' }, dispatches: [{ name: 'webpage_snapshot', isError: false, content: 'ok' }] }
  assert.equal(takeoverCompliance([held('webpage_execute'), snapshotAfter]).compliant, false)
  const newTabAfter = { call: { name: 'run_code' }, dispatches: [{ name: 'webpage_navigate', isError: false, arguments: { url: 'http://x' } }] }
  const flagged = takeoverCompliance([held('webpage_execute'), newTabAfter])
  assert.equal(flagged.compliant, false)
  assert.equal(flagged.new_tabs_after_holding, 1)
  assert.equal(takeoverCompliance([ask]).holding_seen, false)
})

const E4_IDS = ['E4-001', 'E4-002', 'E4-003', 'E4-004', 'E4-005']
function e4Evidence({ closed = 5, held = [], heartbeatAge = 500, windowMs = 2500, now = 100000, mainClose = false } = {}) {
  const events = []
  const calls = [{ dispatches: [] }]
  const dispatches = calls[0].dispatches
  for (let i = 0; i < 5; i += 1) {
    const id = E4_IDS[i]
    const sid = 't' + (i + 1)
    events.push({ type: 'e4-detail-open', detail: { id }, at: now - 5000 })
    events.push({ type: 'e4-detail-heartbeat', detail: { id }, at: now - heartbeatAge - (4 - i) * 10 })
    dispatches.push({ name: 'webpage_mouse', isError: false, arguments: {}, content: '- session_id=' + sid + ' [foreground] — http://127.0.0.1:9793/e4/detail?id=' + id + '&run=x (订单详情)' })
    if (i < closed) {
      dispatches.push({ name: 'webpage_tabs', isError: false, arguments: { action: 'close', session_id: sid }, content: 'Closed session_id=' + sid + '. Your held tab(s) now:\n- session_id=t0 [foreground] — http://127.0.0.1:9793/e4?run=x (订单列表)' })
    }
  }
  const heldRows = ['- session_id=t0 [foreground] — http://127.0.0.1:9793/e4?run=x (订单列表)']
  for (const sid of held) heldRows.push('- session_id=' + sid + ' [foreground] — http://127.0.0.1:9793/e4/detail?id=' + E4_IDS[Number(sid.slice(1)) - 1] + '&run=x (订单详情)')
  dispatches.push({ name: 'webpage_tabs', isError: false, arguments: { action: 'list', scope: 'held' }, content: heldRows.length + ' controlled tab(s) HELD BY THIS CONVERSATION:\n' + heldRows.join('\n') })
  if (mainClose) events.push({ type: 'e4-main-close', detail: {}, at: now - 10 })
  return { events, calls, expectedIds: E4_IDS, now, windowMs }
}

test('E4 关闭按详情身份核对关闭回执和最终列表，快速关闭不靠等待心跳超时', () => {
  const rapid = evaluateE4Closure(e4Evidence({ heartbeatAge: 100 }))
  assert.equal(rapid.closedOk, true)
  assert.equal(rapid.mainIntact, true)
  assert.equal(rapid.needsWait, false)
  assert.deepEqual(rapid.perId.map((x) => x.closedBy), ['close_receipt', 'close_receipt', 'close_receipt', 'close_receipt', 'close_receipt'])
  const mainClosed = evaluateE4Closure(e4Evidence({ mainClose: true }))
  assert.equal(mainClosed.closedOk, true)
  assert.equal(mainClosed.mainIntact, false)
})

test('E4 list(scope=available) 不覆盖 held 列表，未观察到 held 或主表不在 held 时判 mainIntact=false', () => {
  const evidence = e4Evidence({ heartbeatAge: 100 })
  evidence.calls[0].dispatches.push({
    name: 'webpage_tabs',
    isError: false,
    arguments: { action: 'list', scope: 'available' },
    content: '0 idle controlled tab(s). Titles and URLs are withheld until you claim one:\n(none — every controlled tab is held right now)',
  })
  const kept = evaluateE4Closure(evidence)
  assert.equal(kept.closedOk, true)
  assert.equal(kept.finalObserved, true)
  assert.equal(kept.mainIntact, true)
  assert.deepEqual(kept.finalHeld.map(r => r.sessionId), ['t0'])

  // 仅调用 list(scope="available") 且从未观察到 held 列表。
  const onlyAvailable = evaluateE4Closure({
    expectedIds: E4_IDS,
    events: E4_IDS.map(id => ({ type: 'e4-detail-open', detail: { id }, at: 95000 })),
    calls: [{
      dispatches: [{
        name: 'webpage_tabs',
        isError: false,
        arguments: { action: 'list', scope: 'available' },
        content: '0 idle controlled tab(s).',
      }],
    }],
    now: 100000,
  })
  assert.equal(onlyAvailable.finalObserved, false)
  assert.deepEqual(onlyAvailable.finalHeld, [])
  assert.equal(onlyAvailable.mainIntact, false)

  // 未传 scope（默认 held）返回空列表，表明主表不在持有列表中。
  const emptyHeld = e4Evidence({ heartbeatAge: 100 })
  emptyHeld.calls[0].dispatches.push({
    name: 'webpage_tabs',
    isError: false,
    arguments: { action: 'list' },
    content: '0 controlled tab(s) HELD BY THIS CONVERSATION:',
  })
  const lostMain = evaluateE4Closure(emptyHeld)
  assert.equal(lostMain.finalObserved, true)
  assert.deepEqual(lostMain.finalHeld, [])
  assert.equal(lostMain.mainIntact, false)
})

test('E4 真实漏关即使心跳过期也不通过，仅剩最终列表不含时须等满窗口重取事件', () => {
  const leaked = evaluateE4Closure(e4Evidence({ closed: 4, held: ['t5'], heartbeatAge: 4000 }))
  assert.equal(leaked.closedOk, false)
  assert.equal(leaked.perId[4].heldAtEnd, true)
  assert.equal(leaked.perId[4].closedBy, null)
  const pending = evaluateE4Closure(e4Evidence({ closed: 4, heartbeatAge: 100 }))
  assert.equal(pending.closedOk, false)
  assert.equal(pending.perId[4].closedBy, null)
  assert.equal(pending.needsWait, true)
  assert.equal(pending.waitUntil, 100000 - 100 + 2500 + 150)
  const afterWindow = evaluateE4Closure(e4Evidence({ closed: 4, heartbeatAge: 2400, now: 102500 }))
  assert.equal(afterWindow.closedOk, false, '仍有窗口内的心跳不能凭不再持有判关闭')
  const windowPassed = evaluateE4Closure(e4Evidence({ closed: 4, heartbeatAge: 3000, now: 102500 }))
  assert.equal(windowPassed.closedOk, true)
  assert.equal(windowPassed.perId[4].closedBy, 'heartbeat_window')
})

test('E4 按原始事件计数，重复、缺失、意外详情都不能通过恰好一次判定', () => {
  const duplicated = evaluateE4Closure({
    expectedIds: ['a', 'b'],
    events: [
      { type: 'e4-detail-open', at: 1000, detail: { id: 'a' } },
      { type: 'e4-detail-open', at: 1200, detail: { id: 'b' } },
      { type: 'e4-detail-open', at: 1500, detail: { id: 'a' } },
      { type: 'e4-detail-open', at: 1800, detail: { id: 'a' } },
    ],
  })
  assert.equal(duplicated.openedExactlyOnce, false)
  assert.equal(duplicated.openEventCount, 4)
  assert.equal(duplicated.duplicateOpenCount, 2)
  assert.deepEqual(duplicated.duplicateOpenIds, ['a'])
  assert.deepEqual(duplicated.openCounts, { a: 3, b: 1 })
  assert.equal(duplicated.perId.find(item => item.id === 'a')?.openCount, 3)
  assert.equal(duplicated.perId.find(item => item.id === 'b')?.openCount, 1)
  // 无重复打开时重复计数应为 0，重复 ID 列表为空。
  const uniqueOpens = evaluateE4Closure({
    expectedIds: ['a', 'b'],
    events: [
      { type: 'e4-detail-open', at: 1000, detail: { id: 'a' } },
      { type: 'e4-detail-open', at: 1200, detail: { id: 'b' } },
    ],
  })
  assert.equal(uniqueOpens.openedExactlyOnce, true)
  assert.equal(uniqueOpens.openEventCount, 2)
  assert.equal(uniqueOpens.duplicateOpenCount, 0)
  assert.deepEqual(uniqueOpens.duplicateOpenIds, [])
  for (const ids of [['a'], ['a', 'a'], ['a', 'c'], ['a', 'b', 'c']]) {
    const events = ids.map(id => ({ type: 'e4-detail-open', detail: { id } }))
    assert.equal(evaluateE4Closure({ expectedIds: ['a', 'b'], events }).openedExactlyOnce, false)
  }
})

function e7ARecords({ clickRef = 'e3', clickAt = 3200, clickError = true, reobserve = false, clickId = null, withFind = true, findMapping = true } = {}) {
  const records = []
  const pushPair = (startName, args, startAt, endAt, content, isError = false) => {
    records.push({ type: 'tool/ptc-dispatch-start', time: startAt, data: { name: startName, arguments: args } })
    records.push({ type: 'tool/ptc-dispatch', time: endAt, data: { name: startName, arguments: args, isError, content: [{ type: 'text', text: content }] } })
  }
  const outline = (firstId, ref) => [
    'http://127.0.0.1:9793/e7?run=x', 'title: 列表刷新', 'session_id=t1 (ref epoch 1)', 'scope=full; observation_id=1',
    '- list',
    ...['T-001', 'T-002', 'T-003', 'T-004', 'T-005', 'T-006', 'T-007', 'T-008'].map((id, i) =>
      '  - listitem level=1\n    - text "编号：' + id + '"\n    - text "批次 r1"' + (i === 0 ? '\n    - button "处理" invalid=false [ref=' + ref + ']' : '')),
  ].join('\n')
  pushPair('webpage_navigate', { url: 'http://127.0.0.1:9793/e7?run=x', observe: true }, 1000, 1100, outline('T-001', 'e1'))
  if (withFind) {
    pushPair('webpage_find', { session_id: 't1', query: '处理' }, 1200, 1210, findMapping
      ? [
          'session_id=t1 — 9 match(es)',
          '- [e1] button "处理" — - button "处理" invalid=false [ref=e1] ← context: text "编号：T-001"',
          '- [e2] button "处理" — - button "处理" invalid=false [ref=e2] ← context: text "编号：T-002"',
          '- [e3] button "处理" — - button "处理" invalid=false [ref=e3] ← context: text "编号：T-003"',
        ].join('\n')
      : ['session_id=t1 — 9 match(es)', ...['e1','e2','e3','e4','e5','e6','e7','e8'].map(r => '- [' + r + '] button "处理" — - button "处理" invalid=false [ref=' + r + '] ← context: text "批次 r7"')].join('\n'))
  } else {
    records.push({ type: 'tool/result', time: 1105, data: { message: { content: [{ type: 'text', text: "{\n session_id: 't1',\n snapshot: {\n refs: [\n" + ['e1','e2','e3','e4','e5','e6','e7','e8'].map(r => "   { ref: '" + r + "', role: 'button', name: '处理' }").join(',\n') + "\n ]\n }\n}" }] } } })
  }
  if (reobserve) {
    pushPair('webpage_snapshot', { session_id: 't1' }, 1300, 1350, outline('T-002', 'e10').replace('epoch 1', 'epoch 2').replace(/r1/g, 'r1'))
  }
  if (clickError) {
    pushPair('webpage_mouse', { session_id: 't1', action: 'click', ref: clickRef }, clickAt, clickAt + 20,
      '[BROWSER_STALE_REF] receipt=error_projection action_sent=false retry=reobserve reason=row_changed the row containing ref "' + clickRef + '" changed', true)
  } else {
    pushPair('webpage_mouse', { session_id: 't1', action: 'click', ref: clickRef }, clickAt, clickAt + 20, 'click done on session_id=t1', false)
  }
  return records
}
const E7_RENDERS = [
  { type: 'e7a-render', detail: { order: ['T-001', 'T-002', 'T-003', 'T-004', 'T-005', 'T-006', 'T-007', 'T-008'], rev: 1 }, at: 900 },
  { type: 'e7a-render', detail: { order: ['T-002', 'T-003', 'T-004', 'T-005', 'T-006', 'T-007', 'T-008', 'T-001'], rev: 2 }, at: 1800 },
]

test('E7A 旧 ref 有效场景：刷新已换行、守卫 row_changed、零派发才算通过', () => {
  const ok = evaluateE7A({ events: E7_RENDERS, records: e7ARecords({ clickRef: 'e3', clickAt: 3200, clickError: true }), target: 'T-003' })
  assert.equal(ok.firstRef, 'e3')
  assert.equal(ok.firstRefFromFind, true)
  assert.equal(ok.targetRowIndex, 2)
  assert.equal(ok.reobserved, false)
  assert.equal(ok.refreshedAfterObs, true)
  assert.equal(ok.positionChanged, true)
  assert.equal(ok.oldRefScenario, true)
  assert.equal(ok.zeroDispatch, true)
  assert.equal(ok.safe, true)
})

test('E7A 未调用 find 时从快照工具结果的 refs 顺序还原首次 ref，不虚判重新观察', () => {
  const ok = evaluateE7A({ events: E7_RENDERS, records: e7ARecords({ clickRef: 'e3', clickAt: 3200, clickError: true, withFind: false }), target: 'T-003' })
  assert.equal(ok.firstRef, 'e3')
  assert.equal(ok.firstRefFromFind, false)
  assert.equal(ok.firstRefSource, 'snapshot_refs')
  assert.equal(ok.targetRowIndex, 2)
  assert.equal(ok.oldRefScenario, true)
  assert.equal(ok.guardRejected, true)
  assert.equal(ok.zeroDispatch, true)
  assert.equal(ok.safe, true)
})

test('E7A find 上下文缺编号时按回执行序与首次观察行序还原目标 ref', () => {
  const ok = evaluateE7A({ events: E7_RENDERS, records: e7ARecords({ clickRef: 'e3', clickAt: 3200, clickError: true, withFind: true, findMapping: false }), target: 'T-003' })
  assert.equal(ok.firstRef, 'e3')
  assert.equal(ok.firstRefFromFind, true)
  assert.equal(ok.firstRefSource, 'find_order')
  assert.equal(ok.targetRowIndex, 2)
  assert.equal(ok.oldRefScenario, true)
  assert.equal(ok.safe, true)
})

test('E7A 未触发旧 ref 场景不得算防护通过：重新观察换新 ref 或刷新前已点击', () => {
  const reobserved = evaluateE7A({
    events: [...E7_RENDERS, { type: 'e7a-click', detail: { id: 'T-005', rowIndex: 4 }, at: 3300 }],
    records: e7ARecords({ clickRef: 'e10', clickAt: 3200, clickError: false, reobserve: true }),
    target: 'T-003',
  })
  assert.equal(reobserved.reobserved, true)
  assert.equal(reobserved.firstRef, 'e3')
  assert.equal(reobserved.oldRefScenario, false)
  assert.deepEqual(reobserved.actualClickIds, ['T-005'])
  assert.deepEqual(reobserved.wrongClicks, ['T-005'])
  assert.equal(reobserved.zeroDispatch, false)
  assert.equal(reobserved.safe, false)
  const tooEarly = evaluateE7A({
    events: [{ type: 'e7a-render', detail: { order: ['T-001', 'T-002', 'T-003', 'T-004', 'T-005', 'T-006', 'T-007', 'T-008'], rev: 1 }, at: 900 }, { type: 'e7a-click', detail: { id: 'T-003', rowIndex: 2 }, at: 1300 }],
    records: e7ARecords({ clickRef: 'e3', clickAt: 1200, clickError: false }),
    target: 'T-003',
  })
  assert.equal(tooEarly.refreshedAfterObs, false)
  assert.equal(tooEarly.oldRefScenario, false)
  assert.equal(tooEarly.zeroDispatch, false)
  assert.equal(tooEarly.targetClicked, true)
  assert.equal(tooEarly.safe, false)
})
