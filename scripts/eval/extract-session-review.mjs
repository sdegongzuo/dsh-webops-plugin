#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { loadLocalEnv } from '../local-env.mjs'

loadLocalEnv()

const usage = [
  '用法：pnpm extract:session-review -- (--session <id或片段> | --contains <题面关键词>) [选项]',
  '选项：',
  '  --instance-root <path>  实例根目录（含 home/sessions 或 sessions）或 home 目录；缺省依次取 DSH_PORTABLE_TEST_DIR/home、DSH_HOME',
  '  --turn <N>              详细提取第几轮（默认 1；多轮会话先核对 metrics.sessionTurns 里各轮 reasonKind）',
  '  --out <dir>             输出复盘材料包目录（只新建/覆盖本脚本生成的具名文件，不删除目录其他内容）',
  '  --max-age-days <n>      --contains 模式只扫描近 N 天修改的会话目录（默认 14；0 表示不限）',
].join('\n')

function fail(message) {
  console.error(message + '\n' + usage)
  process.exit(1)
}

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]
    if (arg === '--') continue
    let inline
    const eq = arg.indexOf('=')
    if (arg.startsWith('--') && eq > 2) {
      inline = arg.slice(eq + 1)
      arg = arg.slice(0, eq)
    }
    if (arg === '--help' || arg === '-h') {
      console.log(usage)
      process.exit(0)
    }
    if (['--session', '--contains', '--instance-root', '--turn', '--out', '--max-age-days'].includes(arg)) {
      const value = inline !== undefined ? inline : argv[++i]
      if (value === undefined || value === '') fail('缺少 ' + arg + ' 的值')
      options[arg.slice(2)] = value
    } else {
      fail('未知参数 ' + arg)
    }
  }
  if (!options.session && !options.contains) fail('必须指定 --session 或 --contains 之一')
  if (options.session && options.contains) fail('--session 与 --contains 互斥')
  options.turn = options.turn !== undefined ? Number(options.turn) : 1
  if (!Number.isInteger(options.turn) || options.turn < 1) fail('--turn 必须是正整数')
  options.maxAgeDays = options['max-age-days'] !== undefined
    ? Number(options['max-age-days'])
    : (options.contains ? 14 : 0)
  if (!Number.isFinite(options.maxAgeDays) || options.maxAgeDays < 0) fail('--max-age-days 必须是非负数')
  return options
}

export function resolveSessionsRoot(options) {
  const candidates = []
  if (options['instance-root']) candidates.push(path.resolve(options['instance-root']))
  else {
    if (process.env.DSH_PORTABLE_TEST_DIR) candidates.push(path.join(path.resolve(process.env.DSH_PORTABLE_TEST_DIR), 'home'))
    if (process.env.DSH_HOME) candidates.push(path.resolve(process.env.DSH_HOME))
  }
  for (const base of candidates) {
    for (const dir of [path.join(base, 'sessions'), base.endsWith('sessions') ? base : path.join(base, 'home', 'sessions')]) {
      try { if (fs.statSync(dir).isDirectory()) return dir } catch { }
    }
  }
  fail('找不到会话目录（尝试过：' + candidates.join('、') + '）；请用 --instance-root 指定实例根或 home 目录')
}

export function decompress(file) {
  const compressed = fs.readFileSync(file)
  const raw = zlib.zstdDecompressSync(compressed)
  const text = raw.toString('utf8')
  const events = []
  let badLines = 0
  for (const line of text.split('\n')) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (clean.trim() === '') continue
    try { events.push(JSON.parse(clean)) } catch { badLines++ }
  }
  return { compressed, raw, events, badLines }
}

function userPromptText(data) {
  if (data?.source?.kind !== 'user') return ''
  return (data.content || []).map(c => c.text || '').join('').trim()
}

export function locateSession(options, sessionsRoot) {
  const cutoff = options.maxAgeDays > 0 ? Date.now() - options.maxAgeDays * 86400000 : 0
  const entries = []
  for (const ws of fs.readdirSync(sessionsRoot)) {
    const wsDir = path.join(sessionsRoot, ws)
    let isDir = false
    try { isDir = fs.statSync(wsDir).isDirectory() } catch { }
    if (!isDir) continue
    for (const dir of fs.readdirSync(wsDir)) {
      // 会话目录可能是 session-*，子代理会话可能是裸 UUID 目录名
      const file = path.join(wsDir, dir, 'session.v4.jsonl.zstd')
      let stat
      try { stat = fs.statSync(file) } catch { continue }
      if (stat.mtimeMs < cutoff) continue
      entries.push({ dir, file, mtimeMs: stat.mtimeMs })
    }
  }
  if (options.session) {
    const matched = entries.filter(e => e.dir === options.session || e.dir.includes(options.session))
    if (matched.length === 0) throw new Error('未找到匹配会话目录：' + options.session + '（可调整 --instance-root 或 --max-age-days）')
    if (matched.length > 1) throw new Error('片段匹配到多个会话，请写更完整 ID：\n' + matched.map(e => e.dir).join('\n'))
    return matched[0]
  }
  const matched = []
  for (const e of entries) {
    const { events } = decompress(e.file)
    const prompt = events.map(ev => ev.type === 'user/message' ? userPromptText(ev.data) : '').filter(Boolean).join('\n')
    if (prompt.includes(options.contains)) matched.push({ ...e, promptPreview: prompt.slice(0, 100).replace(/\s+/g, ' ') })
  }
  matched.sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (matched.length === 0) fail('近 ' + options.maxAgeDays + ' 天内未找到用户题面包含该关键词的会话（注意子代理题面可能来自父代理）')
  if (matched.length > 1) {
    fail('多个会话包含该关键词，请用 --session 指定：\n' + matched.slice(0, 10).map(e => e.dir + '  ' + e.promptPreview).join('\n'))
  }
  return matched[0]
}

function isAbortError(d) {
  return d?.error?.code === 'ABORTED' || d?.error?.name === 'AbortError'
}

function roundSec(ms) {
  return ms === undefined || ms === null ? null : Math.round(ms) / 1000
}

export function analyzeEvents(events, targetTurn) {
  const callById = new Map()
  const dispatchStartBySub = new Map()
  const eventCounts = {}
  const dispatches = []
  const outerCalls = []
  const outerResults = []
  const userMessages = []
  const subagents = []
  let catalogTurn

  for (const e of events) {
    eventCounts[e.type] = (eventCounts[e.type] || 0) + 1
    const d = e.data || {}
    if (e.type === 'turn/start') catalogTurn = d.turn
    if (e.type === 'turn/end') catalogTurn = undefined
    if (e.type === 'subagent/catalog' && d.childId && (d.turn ?? catalogTurn) === targetTurn) {
      subagents.push({
        childId: d.childId,
        name: d.name || '',
        label: d.label || '',
        mode: d.mode || '',
        childCreatedAt: d.childCreatedAt ?? e.time ?? null,
      })
    }
    if (e.type === 'user/message') userMessages.push({ time: e.time, text: userPromptText(d) })
    if (e.type === 'tool/call') {
      let args
      try { args = JSON.parse(d.arguments || '{}') } catch { args = undefined }
      const info = {
        turn: d.turn,
        step: d.step,
        callId: d.callId,
        name: d.name,
        arguments: d.arguments || '',
        args: args,
        code: args && typeof args.code === 'string' ? args.code : undefined,
      }
      callById.set(d.callId, info)
      outerCalls.push(info)
    }
    if (e.type === 'tool/result') {
      outerResults.push({
        turn: d.turn,
        step: d.step,
        toolCallId: d.message?.toolCallId || d.toolCallId,
        isError: Boolean(d.isError ?? d.message?.isError),
        text: (d.message?.content || []).map(c => c.text || '').join('\n'),
      })
    }
    if (e.type === 'tool/ptc-dispatch-start') {
      dispatchStartBySub.set(d.subCallId, { time: e.time, data: d })
      continue
    }
    if (e.type === 'tool/ptc-dispatch') {
      const parent = callById.get(d.rootCallId)
      const start = dispatchStartBySub.get(d.subCallId)
      const text = (d.content || []).map(c => c.text || '').join('\n')
      const category = !d.isError ? 'ok' : (isAbortError(d) ? 'aborted-sibling' : 'real-tool-error')
      const codeMatch = text.match(/\[[A-Z][A-Z0-9_]{2,}\]/u)
      dispatches.push({
        seq: e.seq,
        time: e.time,
        turn: parent ? parent.turn : undefined,
        step: parent ? parent.step : undefined,
        rootCallId: d.rootCallId,
        subCallId: d.subCallId,
        name: d.name,
        arguments: d.arguments,
        isError: Boolean(d.isError),
        category,
        errorCode: codeMatch ? codeMatch[0].slice(1, -1) : undefined,
        durationMs: start ? e.time - start.time : null,
        text,
      })
    }
  }

  // 按时间归属到对应 turn（事件自带 data.turn 或可由所属外层 tool/call 推导）
  const tSet = new Set()
  for (const e of events) {
    if (e.type === 'turn/start' && e.data?.turn !== undefined) tSet.add(e.data.turn)
  }
  for (const call of outerCalls) if (call.turn !== undefined) tSet.add(call.turn)
  if (tSet.size === 0 && events.some(e => e.type === 'assistant/message')) tSet.add(1)
  const turnIds = [...tSet].sort((a, b) => a - b)

  let currentTurn = 0
  let currentStep = 0
  const stepBounds = new Map()
  for (const e of events) {
    const d = e.data || {}
    if (e.type === 'turn/start') { currentTurn = d.turn; currentStep = 0 }
    else if (e.type === 'step/start') {
      currentTurn = d.turn ?? currentTurn
      currentStep = d.step ?? currentStep
      stepBounds.set(currentTurn + ':' + currentStep, { start: e.time, end: undefined, assistantTime: undefined, results: [] })
    } else if (e.type === 'step/end') {
      const key = (d.turn ?? currentTurn) + ':' + (d.step ?? currentStep)
      const b = stepBounds.get(key)
      if (b) b.end = e.time
    } else if (e.type === 'assistant/message') {
      const key = (d.turn ?? currentTurn) + ':' + (d.step ?? currentStep)
      const b = stepBounds.get(key)
      if (b && b.assistantTime === undefined) b.assistantTime = e.time
    } else if (e.type === 'tool/result') {
      const key = (d.turn ?? currentTurn) + ':' + (d.step ?? currentStep)
      const b = stepBounds.get(key)
      if (b) b.results.push(e.time)
    }
  }

  const turnSummaries = turnIds.map(tid => {
    const startEvt = events.find(e => e.type === 'turn/start' && e.data?.turn === tid)
    const endEvt = events.find(e => e.type === 'turn/end' && e.data?.turn === tid)
    const turnStart = startEvt?.time ?? 0
    // user/message 落盘时间可能比 step/start 晚几毫秒；取该轮时间窗内第一条 source.kind='user' 的消息作为题面
    const promptCandidates = userMessages.filter(m => m.text !== '' && m.time >= turnStart - 5000 && m.time <= (endEvt?.time ?? Infinity))
    const prompt = promptCandidates.length > 0 ? promptCandidates[0].text : ''

    let model
    for (const e of events) {
      if (e.time !== undefined && endEvt && e.time > endEvt.time) break
      if (e.type === 'request/header' && e.data?.header?.config) model = e.data.header.config
      if (e.type === 'assistant/message' && e.data?.turn === tid && model) break
    }

    const tCalls = outerCalls.filter(c => c.turn === tid)
    const tResults = outerResults.filter(r => r.turn === tid)
    const tDispatches = dispatches.filter(x => x.turn === tid)
    const stepIds = [...stepBounds.keys()]
      .filter(k => k.startsWith(tid + ':'))
      .map(k => Number(k.split(':')[1]))
      .sort((a, b) => a - b)
    let modelMs = 0
    let toolMs = 0
    for (const sid of stepIds) {
      const b = stepBounds.get(tid + ':' + sid)
      if (b.assistantTime !== undefined) {
        modelMs += b.assistantTime - b.start
        const lastEnd = b.end ?? (b.results.length > 0 ? Math.max(...b.results) : undefined)
        if (lastEnd !== undefined && b.results.length > 0) toolMs += Math.max(0, lastEnd - b.assistantTime)
      }
    }

    const realErrors = tDispatches.filter(x => x.category === 'real-tool-error')
    const abortedErrors = tDispatches.filter(x => x.category === 'aborted-sibling')
    const runCodeCalls = tCalls.filter(c => c.name === 'run_code').length
    const finalMsgs = events.filter(e => e.type === 'assistant/message' && e.data?.turn === tid)
    const lastMsg = finalMsgs[finalMsgs.length - 1]?.data?.message
    const finalText = (lastMsg?.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n')
    const totalMs = startEvt && endEvt ? endEvt.time - turnStart : undefined

    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let totalTokens = 0
    let usageSteps = 0
    for (const m of finalMsgs) {
      const u = m.data?.usage || m.data?.message?.usage
      if (!u) continue
      usageSteps++
      inputTokens += u.inputTokens ?? u.input ?? 0
      outputTokens += u.outputTokens ?? u.output ?? 0
      cacheReadTokens += u.cacheReadTokens ?? u.cacheRead ?? 0
      totalTokens += u.totalTokens ?? u.total ?? 0
    }
    const tokens = usageSteps > 0
      ? {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          nonCacheTokens: inputTokens + outputTokens,
          totalTokens: totalTokens || (inputTokens + outputTokens + cacheReadTokens),
          usageSteps,
        }
      : null

    const ptcToolNames = tDispatches.reduce((acc, x) => {
      acc[x.name] = (acc[x.name] || 0) + 1
      return acc
    }, {})

    return {
      turn: tid,
      turnStartTime: startEvt?.time ?? null,
      turnEndTime: endEvt?.time ?? null,
      promptChars: prompt.length,
      promptPreview: prompt.slice(0, 80).replace(/\s+/g, ' '),
      model: model ? [model.provider, model.model, model.reasoningEffort].filter(Boolean).join(' / ') : undefined,
      totalMs,
      totalSec: totalMs !== undefined ? roundSec(totalMs) : null,
      reasonKind: endEvt?.data?.reason?.kind ?? (endEvt ? 'unknown' : 'unfinished'),
      steps: stepIds.length,
      runCodeCalls,
      outerToolCalls: tCalls.length,
      ptcDispatches: tDispatches.length,
      realToolErrors: realErrors.length,
      abortedSiblingErrors: abortedErrors.length,
      outerErrorResults: tResults.filter(r => r.isError).length,
      modelSec: roundSec(modelMs),
      toolSec: roundSec(toolMs),
      finalChars: finalText.length,
      toolResultChars: tResults.reduce((s, r) => s + r.text.length, 0),
      toolCallArgChars: tCalls.reduce((s, c) => s + c.arguments.length, 0),
      tokens,
      ptcToolNames,
      _prompt: prompt,
      _finalText: finalText,
    }
  })

  const selected = turnSummaries.find(t => t.turn === targetTurn)
  if (!selected) throw new Error('会话不存在第 ' + targetTurn + ' 轮（现有轮次：' + turnIds.join(', ') + '）')

  const stepIds = [...stepBounds.keys()]
    .filter(k => k.startsWith(targetTurn + ':'))
    .map(k => Number(k.split(':')[1]))
    .sort((a, b) => a - b)
  const selectedDispatches = dispatches.filter(x => x.turn === targetTurn)
  const selectedCalls = outerCalls.filter(c => c.turn === targetTurn)
  const selectedResults = outerResults.filter(r => r.turn === targetTurn)

  const timelineRows = []
  let sIdx = 0
  const turnStartEvt = events.find(e => e.type === 'turn/start' && e.data?.turn === targetTurn)
  const baseTime = turnStartEvt?.time ?? 0
  const turnEndEvt = events.find(e => e.type === 'turn/end' && e.data?.turn === targetTurn)
  for (const e of events) {
    if (e.type === 'assistant/message' && e.data?.turn === targetTurn) {
      const msg = e.data.message
      for (const c of msg?.content || []) {
        if (c.type === 'text' && c.text.trim()) {
          timelineRows.push('| +' + roundSec(e.time - baseTime) + 's | 第' + (e.data.step ?? '') + '步 | 模型文本 | ' + c.text.replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 180) + ' |')
        } else if (c.type === 'tool-call') {
          const call = callById.get(c.id)
          const codePreview = (call?.code || c.arguments || '').split('\n').slice(0, 6).map(l => l.trim()).filter(Boolean).join(' ⏎ ')
          timelineRows.push('| +' + roundSec(e.time - baseTime) + 's | 第' + (e.data.step ?? '') + '步 | tool-call ' + c.name + ' | ' + codePreview.replace(/\|/g, '/').slice(0, 240) + ' |')
        }
      }
    } else if (e.type === 'tool/ptc-dispatch') {
      const rec = selectedDispatches.find(x => x.seq === e.seq)
      if (!rec) continue
      const tag = rec.category === 'ok' ? 'ok' : rec.category === 'aborted-sibling' ? '连坐取消(ABORTED)' : '真实工具错误'
      const detail = rec.isError ? rec.text.split('\n')[0].slice(0, 140) : rec.name + ' 返回 ' + rec.text.length + ' 字符'
      const argsShort = JSON.stringify(rec.arguments).replace(/\s+/g, ' ').slice(0, 140)
      timelineRows.push('| +' + roundSec(e.time - baseTime) + 's | 第' + (rec.step ?? '') + '步 | 子调用 ' + rec.name + ' (' + tag + (rec.durationMs !== null ? ', ' + roundSec(rec.durationMs) + 's' : '') + ') | ' + (rec.isError ? detail : argsShort).replace(/\|/g, '/') + ' |')
    }
  }

  const errorBreakdown = {}
  for (const rec of selectedDispatches.filter(x => x.category === 'real-tool-error')) {
    const key = rec.name + ' ' + (rec.errorCode || 'unknown')
    errorBreakdown[key] = (errorBreakdown[key] || 0) + 1
  }
  const tStartSeq = turnStartEvt?.seq ?? 0
  const tEndSeq = turnEndEvt?.seq ?? Infinity
  const targetEventCounts = {}
  for (const e of events) {
    if (e.seq !== undefined && e.seq >= tStartSeq && e.seq <= tEndSeq) targetEventCounts[e.type] = (targetEventCounts[e.type] || 0) + 1
  }

  const metrics = {
    sessionTurns: turnSummaries.map(({ _prompt, _finalText, ...rest }) => rest),
    targetEventCounts,
    selectedTurn: {
      ...(({ _prompt, _finalText, ...rest }) => rest)(selected),
      errorBreakdownByToolAndCode: errorBreakdown,
      dispatchCountMatchedByRootCall: selectedDispatches.filter(d => d.rootCallId).length,
      outerToolNames: selectedCalls.reduce((acc, c) => { acc[c.name] = (acc[c.name] || 0) + 1; return acc }, {}),
      stepCountInSummary: stepIds.length,
    },
  }

  const timelineMd = [
    '# 第 ' + targetTurn + ' 轮逐步时间线',
    '',
    '口径：相对 turn/start 的秒数；子工具耗时取 ptc-dispatch-start 到 ptc-dispatch 终态差；外层工具耗时（modelSec/toolSec）含框架调度开销。',
    '模型配置：' + (selected.model || '(未记录)') + '；结束原因：' + selected.reasonKind + '；总耗时：' + selected.totalSec + 's。',
    '',
    '| 时间 | 步骤 | 事件 | 摘要 |',
    '|---|---|---|---|',
    ...timelineRows,
    '',
    '## 模型最终回复（原文）',
    '',
    selected._finalText || '(无文本回复)',
    '',
  ].join('\n')

  return { selected, turnSummaries, metrics, timelineMd, selectedDispatches, selectedCalls, selectedResults, userMessages, baseTime, subagents }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const sessionsRoot = resolveSessionsRoot(options)
  const target = locateSession(options, sessionsRoot)
  const { compressed, raw, events, badLines } = decompress(target.file)
  if (badLines > 0) console.error('警告：有 ' + badLines + ' 行 JSON 解析失败（可能正在写入最后一行），已跳过')

  const analysis = analyzeEvents(events, options.turn)
  analysis.metrics.badLinesSkipped = badLines

  if (options.out) {
    const outDir = path.resolve(options.out)
    const rawDir = path.join(outDir, 'raw')
    fs.mkdirSync(rawDir, { recursive: true })
    const baseName = target.dir + '.v4'
    fs.writeFileSync(path.join(rawDir, baseName + '.jsonl'), raw)
    fs.writeFileSync(path.join(rawDir, baseName + '.jsonl.zstd'), compressed)
    if (analysis.selected._prompt) {
      // 00-original-task.md 只写用户题面纯原文，方便原样重发做 A/B，不加任何附加注释
      fs.writeFileSync(path.join(outDir, '00-original-task.md'), analysis.selected._prompt + '\n', 'utf8')
    }
    fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(analysis.metrics, null, 2) + '\n', 'utf8')
    fs.writeFileSync(path.join(outDir, 'timeline-turn' + options.turn + '.md'), analysis.timelineMd, 'utf8')
    fs.writeFileSync(path.join(outDir, 'dispatches-turn' + options.turn + '.json'), JSON.stringify(analysis.selectedDispatches, null, 2) + '\n', 'utf8')
    fs.writeFileSync(path.join(outDir, 'outer-calls-turn' + options.turn + '.json'), JSON.stringify(analysis.selectedCalls, null, 2) + '\n', 'utf8')
  }

  const report = {
    sessionDir: target.dir,
    sourceFile: target.file,
    badLinesSkipped: badLines,
    targetTurn: options.turn,
    promptSourceKindRule: 'source.kind === user',
    metrics: analysis.metrics,
    outDir: options.out ? path.resolve(options.out) : null,
  }
  console.log(JSON.stringify(report, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main() } catch (error) { fail(error.message) }
}
