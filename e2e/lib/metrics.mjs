/**
 * 把一轮回执收成对比表。百分比和耗时都来自本轮 jsonl，不估算。
 */

export function percentile(values, ratio) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1)
  return sorted[Math.max(0, index)]
}

export function summarize(rows) {
  const total = rows.length
  const passed = rows.filter((row) => row.pass === true).length
  const falseSuccess = rows.filter((row) => row.falseSuccess === true).length
  const duplicate = rows.filter((row) => row.duplicate === true).length
  const timeout = rows.filter((row) => row.timeout === true).length
  const rate = total === 0 ? 0 : passed / total
  return {
    total,
    passed,
    failed: total - passed,
    rate,
    falseSuccess,
    duplicate,
    timeout,
    p95Ms: percentile(rows.map((row) => row.elapsedMs), 0.95),
  }
}

function pct(rate) {
  return `${Math.round(rate * 100)}%`
}

function signed(value, suffix = '') {
  if (value === null || value === undefined || Number.isNaN(value)) return '无'
  const text = `${value > 0 ? '+' : ''}${value}${suffix}`
  return text
}

export function compare(current, previous) {
  if (previous === undefined || previous === null) {
    return { hasBaseline: false, rows: [] }
  }
  const rateDelta = Math.round(current.rate * 100) - Math.round(previous.rate * 100)
  return {
    hasBaseline: true,
    rows: [
      ['任务成功率', pct(previous.rate), pct(current.rate), signed(rateDelta, '%')],
      ['假成功', String(previous.falseSuccess), String(current.falseSuccess), signed(current.falseSuccess - previous.falseSuccess)],
      ['重复操作', String(previous.duplicate), String(current.duplicate), signed(current.duplicate - previous.duplicate)],
      ['超时', String(previous.timeout), String(current.timeout), signed(current.timeout - previous.timeout)],
      ['P95 操作耗时', previous.p95Ms === null ? '无' : `${previous.p95Ms}ms`, current.p95Ms === null ? '无' : `${current.p95Ms}ms`,
        previous.p95Ms === null || current.p95Ms === null ? '无' : signed(current.p95Ms - previous.p95Ms, 'ms')],
    ],
  }
}

export function renderReport(current, previous, meta) {
  const diff = compare(current, previous)
  const lines = [
    `# 网页操作回归 ${meta.suite}`,
    '',
    `时间：${meta.finishedAt}`,
    `用例：${current.passed} 通过 / ${current.failed} 失败 / ${current.total} 合计`,
    '',
  ]
  if (!diff.hasBaseline) {
    lines.push('没有上一版本基线。需要留下这次数字时加 `--update-baseline`。', '')
    lines.push('| 指标 | 当前版本 |')
    lines.push('|---|---|')
    lines.push(`| 任务成功率 | ${pct(current.rate)} |`)
    lines.push(`| 假成功 | ${current.falseSuccess} |`)
    lines.push(`| 重复操作 | ${current.duplicate} |`)
    lines.push(`| 超时 | ${current.timeout} |`)
    lines.push(`| P95 操作耗时 | ${current.p95Ms === null ? '无' : `${current.p95Ms}ms`} |`)
  } else {
    lines.push('| 指标 | 上一版本 | 当前版本 | 变化 |')
    lines.push('|---|---|---|---|')
    for (const row of diff.rows) lines.push(`| ${row.join(' | ')} |`)
  }
  lines.push('')
  const failed = meta.rows.filter((row) => row.pass !== true)
  if (failed.length === 0) lines.push('失败用例：无')
  else {
    lines.push('失败用例：')
    for (const row of failed) {
      lines.push(`- ${row.id} ${row.purpose}：${row.actual ?? row.error ?? ''}`)
    }
  }
  const fakes = meta.rows.filter((row) => row.falseSuccess === true).map((row) => row.id)
  lines.push('', `假成功：${fakes.length === 0 ? '无' : fakes.join('、')}`)
  return `${lines.join('\n')}\n`
}
