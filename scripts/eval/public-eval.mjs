import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const root = new URL('../../docs/public-eval/', import.meta.url)

export function loadSuite(version = 'latest') {
  const id = version === 'latest' ? readFileSync(new URL('current.txt', root), 'utf8').trim() : version
  if (!/^v[1-9]\d*$/.test(id)) throw new Error('题集版本应为 latest 或 v 加正整数')
  const read = name => readFileSync(new URL(id + '/' + name, root), 'utf8').replaceAll('\r\n', '\n').trimEnd()
  const prompt = read('prompt.txt')
  const scoring = read('scoring.md')
  const rules = read('checks.json')
  if (!scoring) throw new Error('缺少业务判分依据')
  const suite = parseSuite(prompt, JSON.parse(rules))
  const sha256 = createHash('sha256').update(JSON.stringify([prompt, scoring, rules])).digest('hex')
  return { id, sha256, ...suite }
}

export function parseSuite(prompt, evidence) {
  const [header, ...sections] = prompt.split(/(?=^════════ (?:子任务 \d+：|主代理最终输出结构))/m)
  const contract = header.slice(header.indexOf('════════ 分工'))
  const footer = sections.pop()
  if (!contract.startsWith('════════ 分工') || !footer?.startsWith('════════ 主代理最终输出结构') || !sections.length)
    throw new Error('题面须包含分工、子任务和主代理最终输出结构')
  const expected = sections.map(section => ({
    id: section.match(/^════════ 子任务 \d+：([\w-]+) ════════/m)?.[1],
    prompt: (contract + section).trim(),
  }))
  const ids = expected.map(item => item.id)
  const declared = [...footer.matchAll(/"task_id"\s*:\s*"([^"]+)"/g)].map(m => m[1])
  if (ids.includes(undefined) || new Set(ids).size !== ids.length || !isDeepStrictEqual(ids, declared)
    || Number(footer.match(/"total_tasks"\s*:\s*(\d+)/)?.[1]) !== ids.length)
    throw new Error('子任务 ID、顺序或总数与汇总模板不一致')
  if (!Array.isArray(evidence)) throw new Error('checks.json 须为数组')
  const labels = new Set()
  for (const rule of evidence) {
    const keys = rule?.artifact ? ['label', 'task', 'artifact'] : ['label', 'task', 'downloadSuffix', 'contains']
    if (!ids.includes(rule?.task) || labels.has(rule.label) || Object.keys(rule).some(key => !keys.includes(key))
      || keys.some(key => !(key === 'contains' && rule[key] === undefined) && !(typeof rule[key] === 'string' && rule[key].trim())))
      throw new Error('交付检查的任务 ID、名称或字段无效')
    labels.add(rule.label)
  }
  return { prompt, expected, evidence }
}

function matchesReceipt(rule, call) {
  if (call.category !== 'ok') return false
  if (rule.artifact) return call.name === 'webpage_execute'
    && /^Artifacts saved by this script \([1-9]\d*\):/m.test(call.text)
    && [...call.text.matchAll(/\(name=([^,\n)]+)/g)].some(m => m[1] === rule.artifact)
  if (call.name !== 'webpage_file' || !/\bphase=complete\b/.test(call.text)) return false
  const name = call.text.match(/^name=(.+)$/m)?.[1]
  return Boolean(name?.endsWith(rule.downloadSuffix) && name.includes(rule.contains ?? ''))
}

function parseAnswer(text, main = false) {
  const content = main ? text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i)?.[1] ?? text.slice(text.indexOf('{')) : text
  try { return JSON.parse(content) } catch { return undefined }
}


// 只使用会话内的信息，绝不按回执中的路径读取文件。
export function inspectSuite(suite, main, children, rollup, answerText = main.selected._finalText) {
  const { prompt, expected, evidence } = suite
  const count = expected.length
  const dispatches = main.selectedDispatches.filter(d => d.name === 'subagent' && d.category === 'ok')
  const answer = parseAnswer(answerText, true)
  const tasks = Array.isArray(answer?.tasks) ? answer.tasks : []
  const rows = expected.map(({ id, prompt }) => {
    const sent = dispatches.find(d => d.arguments?.prompt?.trim() === prompt)
    const child = sent && children.find(c => c.name === sent.arguments.name)
    const result = child && parseAnswer(child.final)
    const task = tasks.find(t => t?.task_id === id)
    const calls = child?.calls ?? []
    const tabs = calls.filter(d => d.name === 'webpage_tabs' || d.name === 'webpage_navigate')
    const last = tabs.at(-1)
    return {
      id, name: child?.name, forwarded: Boolean(child),
      unchanged: Boolean(result && task && isDeepStrictEqual(task.result, result)),
      complete: task?.status === 'completed',
      empty: last?.name === 'webpage_tabs' && last.category === 'ok'
        && /^(?:0 controlled tab\(s\) HELD BY THIS CONVERSATION:|\(none — open one with webpage_navigate\))/m.test(last.text),
    }
  })
  const checks = {
    '主会话题面与仓库一致': main.selected._prompt === prompt,
    '分工按原文派发': dispatches.length === count && children.length === count && rows.every(r => r.name && r.forwarded)
      && new Set(rows.map(r => r.name)).size === count,
    '主代理保留子任务 JSON': tasks.length === count && rows.every(r => r.unchanged),
    '主代理报告全部完成': rows.every(r => r.complete) && answer?.completion?.completed_tasks === count && answer.completion.total_tasks === count,
    '七工具均有派发且未发现网络绕行': rollup.webopsCoverage.coveredCount === 7 && !rollup.guardrailsSummary.anyBypassDetected,
    '各任务末次标签回执均为空': rows.every(r => r.empty) && rollup.guardrailsSummary.tabLeakRiskSessions.length === 0,
  }
  for (const rule of evidence) {
    if (rule.label in checks) throw new Error('交付检查与通用检查名称重复')
    const row = rows.find(item => item.id === rule.task)
    const child = row?.forwarded && children.find(c => c.name === row.name)
    checks[rule.label] = Boolean(child && child.calls.some(call => matchesReceipt(rule, call)))
  }
  return { checks, rows, passed: Object.values(checks).every(Boolean) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const suite = loadSuite(process.argv[2])
    process.stdout.write(suite.prompt)
  } catch (error) {
    console.error('读取题集失败：' + error.message)
    process.exitCode = 1
  }
}
