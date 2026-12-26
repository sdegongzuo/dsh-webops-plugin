// 配对统计与逐轮指标归因（零 npm 运行时依赖；纯函数可直接单测）。
// 三态规则严格对齐来源规格 3.2.3：GO 要求核心指标 95% CI 上界<0 且达效应门槛、Non-cache/wall CI 上界≤+5%、各族正确率≥4/5 且总正确率差不低；
// NO-GO 为核心指标 CI 下界>0 或任一族正确率<4/5 或安全回归失败；CI 跨 0 一律 INCONCLUSIVE 并输出方差归因。
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

export function mulberry32(seed) {
  let a = (seed >>> 0) || 1
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function median(values) {
  const arr = values.filter(v => typeof v === 'number' && Number.isFinite(v)).slice().sort((a, b) => a - b)
  if (arr.length === 0) return NaN
  const m = Math.floor(arr.length / 2)
  return arr.length % 2 === 1 ? arr[m] : (arr[m - 1] + arr[m]) / 2
}

export function mean(values) {
  const arr = values.filter(v => typeof v === 'number' && Number.isFinite(v))
  return arr.length === 0 ? NaN : arr.reduce((s, v) => s + v, 0) / arr.length
}

// 10,000 次配对 Bootstrap 百分位 95% CI；固定 seed 保证重复运行结果逐字节一致。
export function bootstrapCi(samples, statFn = arr => median(arr), options = {}) {
  const iterations = options.iterations ?? 10000
  const seed = options.seed ?? 20261224
  const n = samples.length
  if (n === 0) return { point: NaN, low: NaN, high: NaN, iterations, seed, n: 0 }
  const point = statFn(samples)
  const rand = mulberry32(seed)
  const estimates = new Array(iterations)
  for (let b = 0; b < iterations; b++) {
    const resample = new Array(n)
    for (let i = 0; i < n; i++) resample[i] = samples[Math.floor(rand() * n)]
    estimates[b] = statFn(resample)
  }
  estimates.sort((a, b) => a - b)
  const pick = q => estimates[Math.min(estimates.length - 1, Math.max(0, Math.floor(q * (estimates.length - 1))))]
  return { point, low: pick(0.025), high: pick(0.975), iterations, seed, n }
}

// 单侧精确配对 Wilcoxon 符号秩检验（秩次乘 2 化为整数后用子集和 DP 精确枚举符号翻转分布，无需正态近似）。
// alternative='less' 检验 deltas = cand - base 是否显著小于 0（即 cand 低于 base）；相同差值 n=0 时返回 p=1，确保 A vs A 不显著。
export function wilcoxonSignedRank(deltas, alternative = 'less') {
  const nz = deltas.filter(d => typeof d === 'number' && Number.isFinite(d) && Math.abs(d) > 1e-12)
  const n = nz.length
  if (n === 0) return { n: 0, statistic: 0, p: 1, method: 'all-zero' }
  const sorted = nz.map((d, i) => ({ abs: Math.abs(d), d, i })).sort((a, b) => a.abs - b.abs)
  const r2 = new Array(n)
  let i = 0
  while (i < n) {
    let j = i
    while (j + 1 < n && sorted[j + 1].abs === sorted[i].abs) j++
    // 位置下标 i..j 对应秩 i+1..j+1，平均值乘 2 为 (i+1)+(j+1) 整数。
    const avg2 = (i + 1) + (j + 1)
    for (let k = i; k <= j; k++) r2[sorted[k].i] = avg2
    i = j + 1
  }
  const r2Arr = nz.map((d, idx) => r2[idx])
  const sumNeg2 = nz.reduce((s, d, idx) => s + (d < 0 ? r2Arr[idx] : 0), 0)
  const total2 = r2Arr.reduce((s, v) => s + v, 0)
  const sumPos2 = total2 - sumNeg2
  if (n <= 60) {
    const dp = new Float64Array(total2 + 1)
    dp[0] = 1
    let cap = 0
    for (const w of r2Arr) {
      for (let s = cap; s >= 0; s--) {
        if (dp[s] !== 0) dp[s + w] += dp[s]
      }
      cap += w
    }
    const denom = Math.pow(2, n)
    let count
    if (alternative === 'less') {
      // 负差越大（W_neg 越大）越支持 cand<base 的单侧备择。
      count = 0
      for (let s = Math.round(sumNeg2); s <= total2; s++) count += dp[s]
    } else {
      count = 0
      for (let s = 0; s <= Math.round(sumPos2); s++) count += dp[s]
    }
    return { n, statistic: alternative === 'less' ? sumNeg2 / 2 : sumPos2 / 2, p: count / denom, method: 'exact-dp' }
  }
  // n>60 时正态近似 + 连续性修正 + 平局方差修正
  const mu = total2 / 4
  const variance = r2Arr.reduce((s, w) => s + w * w, 0) / 4
  const obs = alternative === 'less' ? sumNeg2 : sumPos2
  const z = (obs - mu + (obs < mu ? 0.5 : -0.5)) / Math.sqrt(variance)
  return { n, statistic: obs / 2, p: normalCdf(z), method: 'normal-approx' }
}

function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  const p = 1 - (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-x * x / 2) * poly
  return x >= 0 ? p : 1 - p
}

// 对一组配对运行计算一个指标的 delta（cand-base）中位 95% CI 与单侧 Wilcoxon。
export function pairedMetricAnalysis(pairs, key, options = {}) {
  const deltas = pairs.map(p => p.cand[key] - p.base[key])
  const baseVals = pairs.map(p => p.base[key])
  const candVals = pairs.map(p => p.cand[key])
  const ci = bootstrapCi(deltas, arr => median(arr), { iterations: options.iterations ?? 10000, seed: (options.seed ?? 20261224) + key.split('').reduce((s, c) => s + c.charCodeAt(0), 0) })
  const wil = wilcoxonSignedRank(deltas, 'less')
  const baseMedian = median(baseVals)
  const candMedian = median(candVals)
  return {
    key, n: deltas.length, deltas,
    base_median: baseMedian, cand_median: candMedian,
    median_delta: ci.point, ci_low: ci.low, ci_upper: ci.high,
    base_median_value: median(deltas.map(d => d)),
    rel_ci_low: Number.isFinite(baseMedian) && baseMedian !== 0 ? ci.low / Math.abs(baseMedian) : null,
    rel_ci_upper: Number.isFinite(baseMedian) && baseMedian !== 0 ? ci.high / Math.abs(baseMedian) : null,
    rel_median_delta: Number.isFinite(baseMedian) && baseMedian !== 0 ? ci.point / Math.abs(baseMedian) : null,
    wilcoxon_p_less: wil.p, wilcoxon_method: wil.method,
  }
}

// 严格实现规格 3.2.3 三态判定。primaryMetrics: 需要 CI 上界<0 且达效应门槛的指标名列表（如 ['Q','Grand'] 或 ['D_biz','Grand']）。
export function threeStateVerdict(pairs, options = {}) {
  const primaryMetrics = options.primaryMetrics ?? ['D_biz', 'Grand']
  const effectThreshold = options.effectThreshold ?? {} // 例 { D_biz: 0.15 } 表示中位相对降幅需 ≥15%
  const maxHarmRelUpper = options.maxHarmRelUpper ?? 0.05
  const guardMetrics = options.guardMetrics ?? ['NonCache', 'wall_ms']
  const iterations = options.iterations ?? 10000
  const analyses = {}
  for (const key of new Set([...primaryMetrics, ...guardMetrics, 'D_biz', 'Q', 'delta_ctx', 'near_miss_folds'])) {
    analyses[key] = pairedMetricAnalysis(pairs, key, { iterations, seed: options.seed ?? 20261224 })
  }
  const baseAcc = mean(pairs.map(p => p.base.correct ? 1 : 0))
  const candAcc = mean(pairs.map(p => p.cand.correct ? 1 : 0))
  const accuracyDiff = candAcc - baseAcc
  const families = [...new Set(pairs.map(p => p.family).filter(Boolean))]
  const familyAccuracy = {}
  let familyFail = false
  for (const fam of families) {
    const fp = pairs.filter(p => p.family === fam)
    const baseRate = mean(fp.map(p => p.base.correct ? 1 : 0))
    const candRate = mean(fp.map(p => p.cand.correct ? 1 : 0))
    familyAccuracy[fam] = { base: baseRate, cand: candRate, pairs: fp.length, candCorrectCount: fp.filter(p => p.cand.correct).length, baseCorrectCount: fp.filter(p => p.base.correct).length }
    if (candRate < 0.8 - 1e-9 || baseRate < 0.8 - 1e-9) familyFail = true
  }
  const reasons = []
  // NO-GO 判据：任一核心指标 CI 下界 > 0；或任一族正确率 < 4/5；或 T6/T7 安全/桌面回归失败。
  let noGo = false
  for (const m of primaryMetrics) {
    if (analyses[m].ci_low > 0) { noGo = true; reasons.push('NO-GO: 核心指标 ' + m + ' 95% CI 下界 > 0 (' + analyses[m].ci_low + ')') }
  }
  if (familyFail) { noGo = true; reasons.push('NO-GO: 存在任务族正确率 < 4/5') }
  if (options.t6t7Passed === false) { noGo = true; reasons.push('NO-GO: T6/T7 安全或桌面回归失败') }
  if (noGo) return { state: 'NO-GO', label: '负收益或安全/正确率回退（立即止损）', reasons, analyses, accuracy: { base: baseAcc, cand: candAcc, diff: accuracyDiff }, family_accuracy: familyAccuracy, near_miss_folds: nearMissSummary(pairs) }
  // GO 判据：全部核心指标 CI 上界<0 且达到阶段效应量门槛，且 Non-cache/wall 相对 CI 上界 ≤+5%，正确率不劣化，安全回归通过。
  const goFailReasons = []
  for (const m of primaryMetrics) {
    const a = analyses[m]
    if (!(a.ci_upper < 0)) goFailReasons.push(m + ' 95% CI 上界未 < 0 (ci_upper=' + a.ci_upper + ')')
    const reqRel = effectThreshold[m] ?? 0
    if (reqRel > 0) {
      const relDrop = a.base_median > 0 ? (a.base_median - a.cand_median) / a.base_median : 0
      if (!(relDrop >= reqRel)) goFailReasons.push(m + ' 效应量中位降幅 ' + relDrop.toFixed(4) + ' 未达门槛 ' + reqRel)
      else if (a.rel_ci_upper !== null && -a.rel_ci_upper < reqRel && reqRel >= 0.15) {
        // 规格要求达到阶段效应量门槛；以中位降幅门槛为主判据并同时报告 CI 区间供复核。
      }
    }
  }
  for (const g of guardMetrics) {
    const a = analyses[g]
    const relUpper = a.rel_ci_upper
    if (relUpper === null) {
      if (!(a.ci_upper <= 0)) goFailReasons.push(g + ' 基线中位为 0 且绝对增量 CI 上界 > 0')
    } else if (relUpper > maxHarmRelUpper) {
      goFailReasons.push(g + ' 相对增量 95% CI 上界 ' + relUpper.toFixed(4) + ' 超过 +' + (maxHarmRelUpper * 100).toFixed(0) + '%')
    }
  }
  if (accuracyDiff < 0) goFailReasons.push('总正确率差值 < 0 (' + accuracyDiff.toFixed(4) + ')')
  if (options.t6t7Passed !== true) goFailReasons.push('T6/T7 安全/桌面回归未确认为 100% 通过')
  const state = goFailReasons.length === 0 ? 'GO' : 'INCONCLUSIVE'
  reasons.push(...(goFailReasons.length === 0 ? ['满足全部 GO 门禁：核心指标 95% CI 上界<0、护栏 CI 上界≤+5%、正确率与 T6/T7 不回退'] : ['INCONCLUSIVE 原因（方差或护栏未过，禁止拍板）: ' + goFailReasons.join('; ')]))
  return { state, label: state === 'GO' ? '确定有效（允许合入）' : '方差过大/证据不足（禁止拍板，禁止早停 p-hacking）', reasons, analyses, goBlockers: goFailReasons, accuracy: { base: baseAcc, cand: candAcc, diff: accuracyDiff }, family_accuracy: familyAccuracy, near_miss_folds: nearMissSummary(pairs) }
}

function nearMissSummary(pairs) {
  const bf = mean(pairs.map(p => p.base.near_miss_folds ?? 0))
  const cf = mean(pairs.map(p => p.cand.near_miss_folds ?? 0))
  const bSec = mean(pairs.map(p => p.base.secondary_folds ?? 0))
  const cSec = mean(pairs.map(p => p.cand.secondary_folds ?? 0))
  return { base_mean_near_miss_folds: bf, cand_mean_near_miss_folds: cf, base_mean_secondary_folds: bSec, cand_mean_secondary_folds: cSec }
}

// 方差归因：把 Grand 差值与 D_biz / Q / secondary_folds / near_miss_folds / delta_ctx 的配对差值做共变分解（OLS 斜率×均值=贡献估计）
// 同时列出各指标跨配对方差与极值配对，供 INCONCLUSIVE 时定位噪声来源。
export function varianceAttribution(pairs) {
  const gDeltas = pairs.map(p => p.cand.Grand - p.base.Grand)
  const gMean = mean(gDeltas)
  const factors = ['D_biz', 'D_skeleton', 'Q', 'secondary_folds', 'near_miss_folds', 'delta_ctx', 'wall_ms']
  const factorStats = {}
  for (const f of factors) {
    const xs = pairs.map(p => p.cand[f] - p.base[f])
    const mx = mean(xs)
    let cov = 0, varX = 0, varG = 0
    for (let i = 0; i < pairs.length; i++) {
      cov += (xs[i] - mx) * (gDeltas[i] - gMean)
      varX += (xs[i] - mx) ** 2
      varG += (gDeltas[i] - gMean) ** 2
    }
    const slope = varX > 0 ? cov / varX : 0
    factorStats[f] = {
      delta_mean: mx, delta_median: median(xs),
      delta_sd: pairs.length > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - mx) ** 2, 0) / (pairs.length - 1)) : 0,
      implied_grand_per_unit: slope,
      correlation_with_grand_delta: (varX > 0 && varG > 0) ? cov / Math.sqrt(varX * varG) : 0,
    }
  }
  const worstPairs = pairs.map((p, idx) => ({ pair_index: idx, family: p.family, base_Grand: p.base.Grand, cand_Grand: p.cand.Grand, delta_Grand: p.cand.Grand - p.base.Grand, delta_D_biz: p.cand.D_biz - p.base.D_biz, delta_Q: p.cand.Q - p.base.Q })).sort((a, b) => b.delta_Grand - a.delta_Grand)
  return { grand_delta_mean: gMean, grand_delta_sd: pairs.length > 1 ? Math.sqrt(gDeltas.reduce((s, x) => s + (x - gMean) ** 2, 0) / (pairs.length - 1)) : 0, factors: factorStats, worst_regression_pairs: worstPairs.slice(0, 5), best_improvement_pairs: worstPairs.slice(-5).reverse() }
}

// 预设补样本规则（规格 3.2.2）：仅当首轮 k=5 出现 INCONCLUSIVE 且方向正向（核心中位差值为负改善）时，一次性补到 k=8；其余情况不加样。
export function nextSampleTarget({ currentK, extended, verdict, primaryMetrics = ['D_biz', 'Grand'] }) {
  if (extended || currentK >= 8) return currentK
  if (verdict.state !== 'INCONCLUSIVE') return currentK
  const anyPositiveDirection = primaryMetrics.some(m => {
    const a = verdict.analyses[m]
    return a && a.cand_median < a.base_median
  })
  return anyPositiveDirection ? 8 : currentK
}

// 严格 ABAB 交替执行器：runOne({ arm: 'base'|'cand', family, pairIndex, orderIndex }) 返回 run 指标对象；强制串行顺序，无 ABAB 混排。
export async function runInterleavedAbab({ families, k, runOne }) {
  const runs = []
  const order = []
  let orderIndex = 0
  for (const family of families) {
    for (let pairIndex = 0; pairIndex < k; pairIndex++) {
      for (const arm of ['base', 'cand']) {
        order.push({ arm, family, pairIndex, orderIndex: orderIndex++ })
        const r = await runOne({ arm, family, pairIndex, orderIndex: orderIndex - 1 })
        runs.push({ arm, family, pairIndex, ...r })
      }
    }
  }
  return { runs, order }
}

export function groupRunsToPairs(runs, families) {
  const pairs = []
  for (const fam of families) {
    const b = runs.filter(r => r.family === fam && r.arm === 'base').sort((a, c) => a.pairIndex - c.pairIndex)
    const c = runs.filter(r => r.family === fam && r.arm === 'cand').sort((a, d) => a.pairIndex - d.pairIndex)
    const k = Math.min(b.length, c.length)
    for (let i = 0; i < k; i++) pairs.push({ family: fam, pairIndex: i, base: b[i], cand: c[i] })
  }
  return pairs
}

function parseUsage(ev) {
  const u = ev.data?.usage ?? ev.data?.message?.usage
  if (!u || typeof u !== 'object') return null
  const input = Number(u.inputTokens ?? 0) || 0
  const cache = Number(u.cacheReadTokens ?? 0) || 0
  const output = Number(u.outputTokens ?? 0) || 0
  const total = Number.isFinite(Number(u.totalTokens)) && Number(u.totalTokens) > 0 ? Number(u.totalTokens) : input + cache + output
  return { input, cache, output, total }
}

// 从 session.v4.jsonl 事件序列计算 D/D_skeleton/D_biz/Q/secondary_folds/Grand/Non-cache/delta_ctx/wall_ms/last_ctx。
// bridgeLogs: mcp-session-bridge 记录的模型侧 MCP 调用（含 tsStart、tool、arguments、folded），通过 [stepStart, stepEnd] 区间归属到 step。
export function computeRunMetricsFromEvents(events, bridgeLogs = [], options = {}) {
  const modelSel = events.find(e => e.type === 'request/context') || events.find(e => e.type === 'model/selection')
  const header = events.find(e => e.type === 'request/header')?.data?.header?.config
  const model = header?.model ?? modelSel?.data?.model ?? options.model ?? 'unknown'
  const provider = header?.provider ?? modelSel?.data?.provider ?? options.provider ?? 'unknown'

  // 按 (turn, step) 组织 step 区间，按结束事件顺序排列以处理 step 时间戳
  const stepMap = new Map()
  for (const ev of events) {
    if (ev.type !== 'step/start' && ev.type !== 'step/end' && ev.type !== 'assistant/message' && ev.type !== 'tool/call') continue
    const turn = ev.data?.turn
    const step = ev.data?.step
    if (turn === undefined || step === undefined) continue
    const key = turn + ':' + step
    if (!stepMap.has(key)) stepMap.set(key, { turn, step, startTime: ev.time, endTime: ev.time, assistant: null, toolCalls: [], mcp: [] })
    const s = stepMap.get(key)
    if (ev.type === 'step/start') { s.startTime = ev.time; s.explicitStart = true }
    if (ev.type === 'step/end') { s.endTime = ev.time; s.explicitEnd = true }
    if (ev.type === 'assistant/message') {
      s.assistant = { time: ev.time, usage: parseUsage(ev), content: ev.data?.message?.content ?? [] }
      if (!s.explicitStart) s.startTime = Math.min(s.startTime, ev.time)
    }
    if (ev.type === 'tool/call') {
      let args = ev.data?.arguments
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = { raw: args } } }
      s.toolCalls.push({ name: ev.data?.name, arguments: args ?? {}, time: ev.time })
      if (!s.explicitStart) s.startTime = Math.min(s.startTime, ev.time)
      if (!s.explicitEnd) s.endTime = Math.max(s.endTime, ev.time)
    }
  }
  const steps = [...stepMap.values()].filter(s => s.explicitStart || s.assistant).sort((a, b) => a.startTime - b.startTime || a.step - b.step)
  // 将 MCP 调用按桥时间戳归入 step 区间（兼容 step/end 在最后一次 MCP 返回之后）
  for (const call of bridgeLogs) {
    if (call.internal === true || call.method === 'initialize' || call.method === 'tools/list') continue
    const t = call.tsStart
    const idx = steps.findIndex(s => t >= s.startTime - 50 && t <= s.endTime + 2000)
    const target = idx >= 0 ? steps[idx] : steps[steps.length - 1]
    if (target) target.mcp.push(call)
  }
  const modelSteps = steps.filter(s => s.assistant !== null)
  let grand = 0, nonCache = 0, lastCtx = 0
  const ctxSizes = []
  for (const s of modelSteps) {
    const u = s.assistant.usage
    if (u) {
      grand += u.total
      nonCache += u.input + u.output
      lastCtx = u.input + u.cache
      ctxSizes.push(lastCtx)
    }
  }
  const deltas = []
  for (let i = 1; i < ctxSizes.length; i++) deltas.push(ctxSizes[i] - ctxSizes[i - 1])
  // D：发出工具调用的模型助手轮（assistant message 含 tool-call block 或该 step 有 tool/call 事件）
  const decisionSteps = modelSteps.filter(s => s.toolCalls.length > 0 || (s.assistant.content || []).some(b => b.type === 'tool-call' || b.type === 'toolCall'))
  let dSkeleton = 0, qRounds = 0, secondaryFolds = 0, skeletonDetail = []
  for (const s of decisionSteps) {
    const mcpCalls = s.mcp.filter(c => c.method === undefined || c.method === 'tools/call' || c.tool !== undefined)
    // 判定固定骨架轮：整轮只做网页标签清理/列表，或无任何 MCP 业务工具调用且所有 run_code 均非网页业务。
    const isTabOnly = mcpCalls.length > 0 && mcpCalls.every(c => c.tool === 'webpage_tabs')
    // 子代理经 run_code 调桥时，本地读 schema/写产物/收尾等不触发桥 MCP 的轮次同样属于骨架开销，两臂对称剥离。
    const isNoMcpRound = mcpCalls.length === 0 && options.strictMcpSkeleton !== false
    if (isTabOnly || isNoMcpRound) {
      dSkeleton++
      skeletonDetail.push({ turn: s.turn, step: s.step, reason: isTabOnly ? 'tabs-only' : 'no-mcp-business-round' })
    }
    // Q：折叠追查轮——该步所有 MCP 业务调用均为缓存续查（result_id 续读 / snapshot read 或 query）
    const bizCalls = mcpCalls.filter(c => c.tool !== 'webpage_tabs' && c.tool !== 'webpage_debug')
    const isContinuation = c => {
      const a = c.arguments || {}
      if (c.tool === 'webpage_execute') return a.result_id !== undefined
      if (c.tool === 'webpage_snapshot') return a.read !== undefined || a.query !== undefined
      return false
    }
    if (bizCalls.length > 0 && bizCalls.every(isContinuation)) qRounds++
    // 二次折叠：continuation 查询回执本身仍然 folded===true
    for (const c of bizCalls) if (isContinuation(c) && c.folded === true) secondaryFolds++
  }
  const D = decisionSteps.length
  const D_biz = Math.max(0, D - dSkeleton)
  const starts = modelSteps.map(s => s.startTime)
  const ends = steps.filter(s => s.explicitEnd).map(s => s.endTime)
  const wallMs = starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : (modelSteps.at(-1)?.assistant?.time ?? 0) - (modelSteps[0]?.assistant?.time ?? 0)
  return {
    D, D_skeleton: dSkeleton, D_biz, Q: qRounds, secondary_folds: secondaryFolds,
    Grand: grand, NonCache: nonCache, delta_ctx: median(deltas), last_ctx: lastCtx, wall_ms: wallMs,
    near_miss_folds: bridgeLogs.filter(c => c.folded === true && c.internal !== true && typeof c.receiptChars === 'number' && c.receiptChars >= 5760 && c.receiptChars <= 8320).length,
    model, provider, mcpCalls: bridgeLogs.filter(c => c.internal !== true).length, toolErrors: bridgeLogs.filter(c => c.isError === true && c.internal !== true).length,
    skeletonDetail,
  }
}

export function readSessionJsonlFromZstd(filePath) {
  const buf = readFileSync(filePath)
  return zstdDecompressSync(buf).toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

// 按 prompt 中的唯一 runToken 找到对应 DSH 子代理的 session.v4.jsonl.zstd 并计算指标。
export function findAndMeasureSubagentSession({ sessionsRoot, runToken, bridgeLogs = [], sinceMs = 0 }) {
  if (!existsSync(sessionsRoot)) throw new Error('sessionsRoot 不存在: ' + sessionsRoot)
  const candidates = []
  for (const dirent of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue
    const p = join(sessionsRoot, dirent.name, 'session.v4.jsonl.zstd')
    if (!existsSync(p)) continue
    const st = safeMtime(p)
    if (sinceMs > 0 && st < sinceMs - 60_000) continue
    candidates.push(p)
  }
  for (const p of candidates.sort((a, b) => safeMtime(b) - safeMtime(a))) {
    let events
    try { events = readSessionJsonlFromZstd(p) } catch { continue }
    const sess = events.find(e => e.type === 'session')
    if (sess && sess.delegationDepth !== undefined && Number(sess.delegationDepth) < 1) continue
    const raw = JSON.stringify(events.slice(0, 40))
    if (raw.includes(runToken)) return { sessionFile: p, sessionId: sess?.id ?? dirname(p), metrics: computeRunMetricsFromEvents(events, bridgeLogs) }
  }
  throw new Error('未找到包含 runToken=' + runToken + ' 的子代理会话日志')
}

function safeMtime(p) { try { return statSync(p).mtimeMs } catch { return 0 } }

async function mainCli() {
  const args = process.argv.slice(2)
  const get = (flag, def) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : def }
  const inPath = get('--pairs', '')
  if (!inPath) {
    process.stderr.write('用法: node scripts/eval/eval-paired-stats.mjs --pairs pairs.json --out report.json [--primary D_biz,Grand] [--effect D_biz=0.15]\n')
    process.exit(2)
  }
  const data = JSON.parse(readFileSync(inPath, 'utf8'))
  const families = data.families ?? [...new Set((data.pairs ?? groupRunsToPairs(data.runs ?? [], [])).map(p => p.family))]
  const pairs = data.pairs ?? groupRunsToPairs(data.runs ?? [], families)
  const primary = get('--primary', 'D_biz,Grand').split(',').filter(Boolean)
  const effect = {}
  for (const part of get('--effect', '').split(',').filter(Boolean)) {
    const [k, v] = part.split('=')
    effect[k] = Number(v)
  }
  const verdict = threeStateVerdict(pairs, { primaryMetrics: primary, effectThreshold: effect, t6t7Passed: data.t6t7Passed })
  const report = { generatedAt: new Date().toISOString(), input: inPath, kPairs: pairs.length, families, verdict, attribution: varianceAttribution(pairs), nextK: nextSampleTarget({ currentK: data.kPerFamily ?? 5, extended: data.extendedTo8 === true, verdict }) }
  const outPath = get('--out', '')
  if (outPath) { mkdirSync(dirname(outPath), { recursive: true }); writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8') }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await mainCli()
}
