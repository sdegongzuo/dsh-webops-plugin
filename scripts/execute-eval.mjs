/** 每条轨迹独立匹配，不能把不同脚本的半段轨迹拼起来。 */
export function popupReads(traces, mainIds) {
  const verified = new Set()
  for (const trace of traces) {
    let phase = 0
    let child
    const order = ['popup.begin', 'click', 'popup.await', 'tab.enter']
    for (const step of trace) {
      if (!step.ok || step.op === 'popup.begin' || step.op === 'tab.leave') {
        phase = 0
        child = undefined
        if (!step.ok) continue
      }
      if (step.op === order[phase]) phase++
      if (phase === order.length && step.tab && !mainIds.has(step.tab)
          && ['query', 'snapshot'].includes(step.op)) child = step.tab
      if (step.op === 'tab.closeDerived') {
        if (child) verified.add(child)
        phase = 0
        child = undefined
      }
    }
  }
  return [...verified]
}

/** 分母只使用实收审计。重复指同一轮同一标签连续出现同类短脚本。 */
export function scriptStats(runs) {
  let total = 0, ops = 0, zero = 0, query = 0, single = 0, repeats = 0, adopted = 0
  for (const run of runs) {
    let previous
    let batch = false
    for (const row of run.auditRecords) {
      if (row.mode !== 'script') { previous = undefined; continue }
      total++
      ops += row.ops_total
      const keys = Object.keys(row.ops_counts).sort()
      if (!row.ops_total) zero++
      if (keys.length === 1 && keys[0] === 'query') query++
      if (row.single_step_script_flag) single++
      const signature = row.single_step_script_flag && keys.length
        ? JSON.stringify([row.session_id, keys]) : undefined
      if (signature && signature === previous) repeats++
      previous = signature
      if (row.ops_total > 2 && !row.failure_code) batch = true
    }
    if (batch) adopted++
  }
  const ratio = n => total ? n / total : null
  return { total, single, zero, query, repeats, single_step_script_ratio: ratio(single),
    zero_op_script_ratio: ratio(zero), query_only_script_ratio: ratio(query),
    repeat_single_step_ratio: ratio(repeats), ops_per_script: ratio(ops),
    batch_task_script_adoption: runs.length ? adopted / runs.length : null }
}
