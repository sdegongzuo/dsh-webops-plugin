import { test } from 'node:test'
import assert from 'node:assert/strict'
import { popupReads, scriptStats } from './execute-eval.mjs'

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
