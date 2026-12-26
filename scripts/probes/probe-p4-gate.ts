import { CdpBrowserProvider } from '../../src/browser-cdp/provider.ts'
import { validateEndpoint } from '../../src/browser-cdp/url-policy.ts'

const rawEndpoint = process.env['DSH_CDP_ENDPOINT']
if (rawEndpoint === undefined || rawEndpoint.length === 0) {
  console.error('缺 DSH_CDP_ENDPOINT：指向一台能开标签页的真 Chrome，例如 '
    + 'DSH_CDP_ENDPOINT=http://127.0.0.1:9444 node node_modules/tsx/dist/cli.mjs scripts/probes/probe-p4-gate.ts <url>')
  process.exit(1)
}
const ENDPOINT = validateEndpoint(rawEndpoint)

const argv = process.argv.slice(2)
const URLs = argv.filter(arg => !arg.startsWith('--'))
const waitFlag = argv.find(arg => arg.startsWith('--wait='))
const WAIT_MS = waitFlag === undefined
  ? Number(process.env['P4_WAIT_MS'] ?? 1500)
  : Number(waitFlag.slice('--wait='.length))

if (URLs.length === 0) {
  console.error('缺 URL：至少要给一个页面。'
    + 'DSH_CDP_ENDPOINT=... node node_modules/tsx/dist/cli.mjs scripts/probes/probe-p4-gate.ts https://example.com/')
  process.exit(1)
}
if (!Number.isFinite(WAIT_MS) || WAIT_MS < 0) {
  console.error(`--wait 不是合法毫秒数：${waitFlag ?? process.env['P4_WAIT_MS']}`)
  process.exit(1)
}

const STABILITY_TARGET = 0.8
const SIZE_FLOOR_CHARS = 3000

interface SnapshotSize {
  readonly chars: number
  readonly lines: number
  readonly refs: number
  readonly truncated: boolean
  readonly dropped: number
}

interface Measurement {
  readonly url: string
  readonly ok: boolean
  readonly error?: string
  readonly first?: SnapshotSize
  readonly second?: SnapshotSize
  readonly stability?: number
}

const results: Measurement[] = []

for (const url of URLs) {
  const provider = new CdpBrowserProvider({ endpoint: ENDPOINT })
  try {
    results.push(await measure(provider, url))
  } finally {
    await provider.dispose().catch(() => undefined)
  }
}

report(results)
process.exit(results.every(result => result.ok) ? 0 : 1)

async function measure(provider: CdpBrowserProvider, url: string): Promise<Measurement> {
  console.log(`\n[测量] ${url}`)
  try {
    const session = await provider.open({ url })
    try {
      const first = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (first.kind !== 'snapshot') throw new Error(`期望 snapshot，拿到 ${first.kind}`)
      await delay(WAIT_MS)
      const second = await provider.observe({ kind: 'snapshot', sessionId: session.id })
      if (second.kind !== 'snapshot') throw new Error(`期望 snapshot，拿到 ${second.kind}`)
      return {
        url,
        ok: true,
        first: sizeOf(first.outline, first.refs.length, first.truncated, first.droppedElements ?? 0),
        second: sizeOf(second.outline, second.refs.length, second.truncated, second.droppedElements ?? 0),
        stability: lineStability(first.outline, second.outline),
      }
    } finally {
      await provider.close(session.id).catch(() => undefined)
    }
  } catch (error) {
    return { url, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function sizeOf(outline: string, refs: number, truncated: boolean, dropped: number): SnapshotSize {
  return {
    chars: outline.length,
    lines: outline.split('\n').filter(line => line.trim().length > 0).length,
    refs,
    truncated,
    dropped,
  }
}

function lineStability(first: string, second: string): number {
  const before = countLines(stripRefMarks(first))
  const after = countLines(stripRefMarks(second))
  let total = 0
  let stable = 0
  for (const [line, count] of before) {
    total += count
    stable += Math.min(count, after.get(line) ?? 0)
  }
  return total === 0 ? 1 : stable / total
}

function stripRefMarks(outline: string): string {
  return outline.replaceAll(/ \[ref=[^\]]*\]/g, '')
}

function countLines(outline: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const raw of outline.split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  return counts
}

function report(measured: readonly Measurement[]): void {
  console.log(`\n=== P4 门禁测量（方案 §4 的数 2、数 3）===`)
  console.log(`端点 ${ENDPOINT}    两次快照间隔 ${WAIT_MS}ms    门禁 不变率 ≥ ${(STABILITY_TARGET * 100).toFixed(0)}% / 体积参考线 ${SIZE_FLOOR_CHARS} 字符`)

  for (const result of measured) {
    if (!result.ok) {
      console.log(`\nFAIL ${result.url}\n     ${result.error ?? '未知错误'}`)
      continue
    }
    const first = result.first as SnapshotSize
    const second = result.second as SnapshotSize
    const stability = result.stability as number
    const truncatedNote = first.truncated ? `，**被截断**，另有 ${first.dropped} 个元素没输出` : ''
    console.log(`\nPASS ${result.url}`)
    console.log(`     单次快照：${first.chars} 字符 / ${first.lines} 行 / ${first.refs} 个 ref${truncatedNote}`)
    console.log(`     第二次：  ${second.chars} 字符 / ${second.lines} 行 / ${second.refs} 个 ref`)
    console.log(`     行文本不变率 ${(stability * 100).toFixed(1)}%`
      + `（${Math.round(stability * first.lines)}/${first.lines} 行，按多重集合）`)
    console.log(`     门禁读数：体积 ${first.chars} 字符`
      + `（${first.chars < SIZE_FLOOR_CHARS ? '低于' : '高于'} §4 的 ${SIZE_FLOOR_CHARS} 字符参考线）`
      + `；不变率 ${stability >= STABILITY_TARGET ? '达标' : '未达标'}`)
  }

  const ok = measured.filter(result => result.ok)
  const sizes = ok.map(result => (result.first as SnapshotSize).chars).sort((a, b) => a - b)
  const stabilities = ok.map(result => result.stability as number).sort((a, b) => a - b)
  console.log(`\n=== 汇总（成功 ${ok.length} / 共 ${measured.length}）===`)
  if (ok.length === 0) {
    console.log('没有一次测量成功 —— 先查端点和网络，这里的「没数据」不能读成「P4 该砍」。')
  } else {
    console.log(`     体积中位数 ${median(sizes)} 字符（min ${sizes[0]} / max ${sizes[sizes.length - 1]}）`)
    console.log(`     不变率中位数 ${(median(stabilities) * 100).toFixed(1)}%`
      + `（最低 ${(stabilities[0] * 100).toFixed(1)}%）`)
  }
  console.log('\n⚠️ 这些数**只在目标站点上取才有裁决力**。公开页面（example.com 之类）只算工具体检。')
}

function median(sorted: readonly number[]): number {
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}
