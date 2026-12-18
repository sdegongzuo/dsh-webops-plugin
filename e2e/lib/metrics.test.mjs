import assert from 'node:assert/strict'
import test from 'node:test'
import { compare, percentile, summarize } from './metrics.mjs'

test('P95 取排序后的上侧样本', () => {
  assert.equal(percentile([100, 400, 200, 300, 500], 0.95), 500)
  assert.equal(percentile([], 0.95), null)
})

test('对比表用上一份基线的原数字', () => {
  const current = summarize([
    { pass: true, elapsedMs: 100 },
    { pass: true, elapsedMs: 200, falseSuccess: true },
    { pass: false, elapsedMs: 900, timeout: true, duplicate: true },
  ])
  const diff = compare(current, { rate: 0.92, falseSuccess: 5, duplicate: 2, timeout: 3, p95Ms: 820 })
  assert.equal(diff.hasBaseline, true)
  assert.deepEqual(diff.rows[0], ['任务成功率', '92%', '67%', '-25%'])
  assert.equal(diff.rows[1][3], '-4')
  assert.equal(diff.rows[4][1], '820ms')
})

test('没有基线时不编造上一版本', () => {
  const diff = compare(summarize([{ pass: true, elapsedMs: 10 }]), null)
  assert.equal(diff.hasBaseline, false)
})
