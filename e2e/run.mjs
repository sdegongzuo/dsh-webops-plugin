/**
 * 真实 Electron 网页回归。
 *   node e2e/run.mjs [--suite quick|standard|full|concurrency] [--id 编号 ...] [--list] [--update-baseline]
 * 默认套件是 standard（全部用例里去掉特意拉长的几条）。
 * 只跑某几条时加 --suite full，否则慢请求、过期回收和落盘下载选不中。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootBrowser, e2ePaths } from './lib/boot.mjs'
import { startFixture } from './lib/fixture.mjs'
import { renderReport, summarize } from './lib/metrics.mjs'
import { createHarness, runSteps } from './lib/play.mjs'
import { specials } from './lib/specials.mjs'
import { assertCatalog, selectCases } from './cases.mjs'
import { ROOT } from '../scripts/local-env.mjs'

process.on('unhandledRejection', (error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  console.error(`未处理的拒绝：${message}`)
})

const args = process.argv.slice(2)
const suiteFlag = args.indexOf('--suite')
const suite = suiteFlag === -1 ? 'standard' : args[suiteFlag + 1]
const listOnly = args.includes('--list')
const updateBaseline = args.includes('--update-baseline')

const ids = []
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--id') ids.push(args[index + 1])
}
const selected = selectCases(suite).filter((item) => ids.length === 0 || ids.includes(item.id))
if (ids.length > 0) {
  const found = new Set(selected.map((item) => item.id))
  const missing = ids.filter((id) => !found.has(id))
  if (missing.length > 0) {
    console.error(`这些编号不在套件 ${suite} 里：${missing.join('、')}`)
    console.error('慢请求、过期回收和落盘下载只在 full 里。换 --suite full，或先加 --list 看编号。')
    process.exit(1)
  }
}
for (const item of selected) {
  if (item.special !== undefined && specials[item.special] === undefined) {
    throw new Error(`${item.id} 指向不存在的流程 ${item.special}`)
  }
}
if (listOnly) {
  assertCatalog()
  const counts = {}
  for (const item of selected) counts[item.module] = (counts[item.module] ?? 0) + 1
  console.log(`${suite} ${selected.length} 条`)
  for (const [module, count] of Object.entries(counts)) console.log(`  ${module} ${count}`)
  process.exit(0)
}

const paths = e2ePaths()
const fixture = await startFixture()
const browser = await bootBrowser(paths)
const harness = createHarness({ ...browser, fixture })
harness.uploads = paths.uploads
harness.downloads = []
const rows = []
const startedAt = new Date()
const stamp = startedAt.toISOString().replace(/[:.]/g, '-')
const runDir = join(paths.work, 'runs', stamp)
mkdirSync(runDir, { recursive: true })
const repoOut = join(ROOT, 'e2e', 'out', 'latest')
mkdirSync(repoOut, { recursive: true })

console.log(`套件 ${suite}，${selected.length} 条`)
console.log(`程序 ${paths.exe}`)
console.log(`插件 ${paths.libEntry}`)
console.log(`用户数据 ${paths.userData}`)
console.log(`夹具 ${fixture.origin}`)

try {
  await browser.provider.showWindow().catch((error) => {
    console.log(`显示窗口失败：${error instanceof Error ? error.message : String(error)}`)
  })
  for (const item of selected) {
    const started = Date.now()
    await harness.drain().catch(() => undefined)
    let detail
    try {
      const run = item.special !== undefined
        ? specials[item.special](harness)
        : runSteps(harness, item.steps)
      detail = await Promise.race([
        run,
        new Promise((_, reject) => setTimeout(() => reject(new Error('用例超时')), 45000)),
      ])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      detail = {
        pass: false,
        timeout: /超时|timed out|TIMEOUT/i.test(message),
        falseSuccess: false,
        duplicate: false,
        actual: message,
      }
    }
    if (detail.falseSuccess === true) detail.pass = false
    const row = {
      id: item.id,
      module: item.module,
      purpose: item.purpose,
      ...detail,
      elapsedMs: Date.now() - started,
    }
    rows.push(row)
    writeFileSync(join(runDir, 'results.jsonl'), `${rows.map((item) => JSON.stringify(item)).join('\n')}\n`)
    console.log(`${row.pass ? 'PASS' : 'FAIL'} ${row.id} ${row.elapsedMs}ms ${row.actual ?? ''}`)
  }
} finally {
  const removed = []
  for (const file of harness.downloads) {
    if (typeof file === 'string' && file.includes(`${join('dsh-pages', 'webops-e2e')}`)) {
      rmSync(file, { force: true })
      removed.push(file)
    }
  }
  if (removed.length > 0) console.log(`已删除本次下载：${removed.join('，')}`)
  await browser.runtime.dispose().catch(() => undefined)
  fixture.server.close()
  fixture.cross?.close()
}

const summary = summarize(rows)
const baselinePath = join(ROOT, 'e2e', 'baseline.json')
let previous
try { previous = JSON.parse(readFileSync(baselinePath, 'utf8')) } catch { previous = null }
const report = renderReport(summary, previous, {
  suite,
  finishedAt: new Date().toISOString(),
  rows,
})
writeFileSync(join(runDir, 'report.md'), report)
writeFileSync(join(repoOut, 'report.md'), report)
writeFileSync(join(repoOut, 'summary.json'), JSON.stringify({ suite, ...summary }, null, 2))
if (updateBaseline) {
  writeFileSync(baselinePath, `${JSON.stringify({
    suite,
    capturedAt: new Date().toISOString(),
    rate: summary.rate,
    falseSuccess: summary.falseSuccess,
    duplicate: summary.duplicate,
    timeout: summary.timeout,
    p95Ms: summary.p95Ms,
    total: summary.total,
    passed: summary.passed,
  }, null, 2)}\n`)
  console.log(`已更新基线 ${baselinePath}`)
}
console.log(report)
console.log(`回执 ${join(runDir, 'results.jsonl')}`)
process.exit(summary.failed === 0 ? 0 : 1)
