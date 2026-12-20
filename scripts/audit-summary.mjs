#!/usr/bin/env node
// 离线汇总 webops-audit/*.jsonl：只读本地审计文件，不启动浏览器、不注册工具。
// 用法：pnpm run audit:summary -- [--dir <path>] [--days 7] [--from YYYY-MM-DD] [--json]

import { readdirSync, readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'

const usage = '用法：audit:summary [--dir <path>] [--days 7] [--from YYYY-MM-DD] [--json]'

function fail(message) {
  console.error(message)
  process.exit(1)
}

function parseArgs(argv) {
  const options = { json: false }
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]
    if (arg === '--') continue
    let inline
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 2) {
      inline = arg.slice(eq + 1)
      arg = arg.slice(0, eq)
    }
    if (arg === '--json' && inline === undefined) { options.json = true; continue }
    if (arg === '--dir' || arg === '--days' || arg === '--from') {
      const value = inline !== undefined ? inline : argv[++i]
      if (value === undefined || value === '') fail(`缺少 ${arg} 的值\n${usage}`)
      if (arg === '--dir') options.dir = value
      else if (arg === '--days') options.days = Number(value)
      else options.from = value
      continue
    }
    fail(`未知参数 ${argv[i]}\n${usage}`)
  }
  if (options.days !== undefined && (!Number.isInteger(options.days) || options.days < 1))
    fail(`--days 需要正整数\n${usage}`)
  if (options.from !== undefined && !validDay(options.from))
    fail(`--from 需要有效的 YYYY-MM-DD\n${usage}`)
  return options
}

function validDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = Date.parse(value + 'T00:00:00.000Z')
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

function resolveDirectory(options) {
  if (options.dir !== undefined) return options.dir
  if (process.env['DSH_WEBOPS_AUDIT_DIR']) return process.env['DSH_WEBOPS_AUDIT_DIR']
  if (process.env['DSH_HOME']) return join(process.env['DSH_HOME'], 'plugins', 'dsh-webops-plugin', 'webops-audit')
  fail(`未指定审计目录：传 --dir，或设置 DSH_WEBOPS_AUDIT_DIR / DSH_HOME\n${usage}`)
}

// 日期下界：--from 优先；--days 从今天（UTC）往前数，含今天。
function lowerBound(options, now = new Date()) {
  if (options.from !== undefined) return options.from
  if (options.days === undefined) return undefined
  const cutoff = Date.parse(now.toISOString().slice(0, 10)) - (options.days - 1) * 86400000
  return new Date(cutoff).toISOString().slice(0, 10)
}

function listFiles(dir) {
  let names
  try { names = readdirSync(dir) } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  let dirIsSymbolicLink = false
  try { dirIsSymbolicLink = lstatSync(dir).isSymbolicLink() } catch { /* 读取期间被清理的目录按空处理 */ }
  if (dirIsSymbolicLink) return []
  const files = []
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
    const path = join(dir, name)
    try {
      if (lstatSync(path).isFile()) files.push({ name, path, day: name.slice(0, 10) })
    } catch { /* 读取期间被清理的文件跳过 */ }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name))
}

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value)

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]
}

function stats(values) {
  const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b)
  if (!sorted.length) return { mean: 0, p95: 0 }
  const sum = sorted.reduce((n, value) => n + value, 0)
  return { mean: sum / sorted.length, p95: percentile(sorted, 95) }
}

function summarize(records) {
  const total = records.length
  const ratio = count => (total ? count / total : 0)
  const modes = { page: 0, script: 0 }
  const script = { ops: [], duration: [], singleStep: 0 }
  const failures = new Map()
  const flags = new Map()
  let artifactTotal = 0
  let artifactMax = 0
  let succeeded = 0

  for (const record of records) {
    if (record.mode === 'page' || record.mode === 'script') modes[record.mode]++
    if (record.mode === 'script') {
      script.ops.push(record.ops_total)
      script.duration.push(record.duration_ms)
      if (record.single_step_script_flag === true) script.singleStep++
    }
    if (record.failure_code === undefined || record.failure_code === null) succeeded++
    else if (typeof record.failure_code === 'string' && record.failure_code.length > 0)
      failures.set(record.failure_code, (failures.get(record.failure_code) ?? 0) + 1)
    else failures.set('UNKNOWN', (failures.get('UNKNOWN') ?? 0) + 1)
    if (Array.isArray(record.audit_flags))
      for (const flag of new Set(record.audit_flags))
        if (typeof flag === 'string') flags.set(flag, (flags.get(flag) ?? 0) + 1)
    if (isFiniteNumber(record.artifact_bytes) && record.artifact_bytes >= 0) {
      artifactTotal += record.artifact_bytes
      artifactMax = Math.max(artifactMax, record.artifact_bytes)
    }
  }

  const scriptTotal = modes.script
  return {
    total,
    malformed_lines: 0,
    success_rate: ratio(succeeded),
    modes: {
      page: { count: modes.page, ratio: ratio(modes.page) },
      script: { count: modes.script, ratio: ratio(modes.script) },
    },
    script: {
      ops_total: stats(script.ops),
      duration_ms: stats(script.duration),
      single_step_script_ratio: scriptTotal ? script.singleStep / scriptTotal : 0,
    },
    failures: [...failures].map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)).slice(0, 10),
    audit_flags: Object.fromEntries([...flags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([flag, count]) => [flag, { count, ratio: ratio(count) }])),
    artifact_bytes: { total: artifactTotal, max: artifactMax },
  }
}

function readRecords(files, from) {
  const records = []
  let malformed = 0
  for (const file of files) {
    if (from !== undefined && file.day < from) continue
    let text
    try { text = readFileSync(file.path, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { malformed++; continue }
      if (record === null || typeof record !== 'object' || Array.isArray(record)) { malformed++; continue }
      const day = typeof record.ts === 'string' ? record.ts.slice(0, 10) : file.day
      if (from !== undefined && day < from) continue
      records.push(record)
    }
  }
  return { records, malformed }
}

function formatPercent(value) {
  return (value * 100).toFixed(1) + '%'
}

function formatNumber(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function print(summary, dir) {
  console.log(`审计目录：${dir}`)
  console.log(`样本总数：${summary.total}（损坏行 ${summary.malformed_lines}）`)
  console.log(`page ${summary.modes.page.count} 条 / ${formatPercent(summary.modes.page.ratio)}；` +
    `script ${summary.modes.script.count} 条 / ${formatPercent(summary.modes.script.ratio)}`)
  console.log(`script ops_total 平均 ${formatNumber(summary.script.ops_total.mean)}，` +
    `P95 ${formatNumber(summary.script.ops_total.p95)}；` +
    `duration_ms 平均 ${formatNumber(summary.script.duration_ms.mean)}，` +
    `P95 ${formatNumber(summary.script.duration_ms.p95)}；` +
    `单步脚本占比 ${formatPercent(summary.script.single_step_script_ratio)}`)
  console.log(`一次成功率：${formatPercent(summary.success_rate)}`)
  if (summary.failures.length)
    console.log('失败码 Top 10：' + summary.failures.map(item => `${item.code}×${item.count}`).join('，'))
  const flags = Object.entries(summary.audit_flags)
  if (flags.length)
    console.log('审计标记：' + flags.map(([flag, item]) => `${flag}×${item.count}（${formatPercent(item.ratio)}）`).join('，'))
  console.log(`Artifact 字节：总计 ${summary.artifact_bytes.total}，单次最大 ${summary.artifact_bytes.max}`)
}

const options = parseArgs(process.argv.slice(2))
const dir = resolveDirectory(options)
const from = lowerBound(options)
const files = listFiles(dir)
const { records, malformed } = readRecords(files, from)
const summary = summarize(records)
summary.malformed_lines = malformed
if (options.json) console.log(JSON.stringify(summary, null, 2))
else print(summary, dir)
