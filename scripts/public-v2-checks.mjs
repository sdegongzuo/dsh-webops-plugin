import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

export function publicV2Prompt() {
  const doc = readFileSync(new URL('../docs/WebOps公网综合评测v2.md', import.meta.url), 'utf8').replaceAll('\r', '')
  const prompt = doc.match(/^````text\n([\s\S]+?)\n````$/m)?.[1]
  if (!prompt) throw new Error('未找到公网 v2 完整题面')
  return prompt
}

function parseAnswer(text, main = false) {
  const content = main ? text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i)?.[1] ?? text.slice(text.indexOf('{')) : text
  try { return JSON.parse(content) } catch { return undefined }
}

// 只使用会话内的信息。文件路径来自模型和网页，不能据此自动读取本机文件。
export function inspectPublicV2(main, children, rollup, answerText = main.selected._finalText) {
  const prompt = publicV2Prompt()
  const [header, ...sections] = prompt.split(/(?=════════ (?:子任务 [1-4]：|主代理最终输出结构))/)
  const contract = header.slice(header.indexOf('════════'))
  const expected = sections.slice(0, 4).map(section => ({
    id: section.match(/：(task\d_\w+)/)?.[1],
    prompt: (contract + section).trim(),
  }))
  if (expected.length !== 4 || expected.some(x => !x.id)) throw new Error('公网 v2 分工格式已变化')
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
  const deliveries = children.find(c => c.name === rows[3].name)?.calls ?? []
  const checks = {
    '主会话题面与仓库一致': main.selected._prompt === prompt,
    '四份分工按原文派发': dispatches.length === 4 && children.length === 4 && rows.every(r => r.forwarded)
      && new Set(rows.map(r => r.name)).size === 4,
    '主代理保留四份子任务 JSON': tasks.length === 4 && rows.every(r => r.unchanged),
    '主代理报告四项完成': rows.every(r => r.complete) && answer?.completion?.completed_tasks === 4 && answer.completion.total_tasks === 4,
    '七工具均有派发且未发现网络绕行': rollup.webopsCoverage.coveredCount === 7 && !rollup.guardrailsSummary.anyBypassDetected,
    '四个任务末次标签回执均为空': rows.every(r => r.empty) && rollup.guardrailsSummary.tabLeakRiskSessions.length === 0,
    '任务四有工件保存回执': deliveries.some(d => d.name === 'webpage_execute' && d.category === 'ok'
      && /^Artifacts saved by this script \([1-9]\d*\):/m.test(d.text) && /name=quotes-js-all\b/.test(d.text)),
    '任务四有附件下载完成回执': deliveries.some(d => d.name === 'webpage_file' && d.category === 'ok'
      && /\bphase=complete\b/.test(d.text) && /^name=.*attestation.*\.sigstore\.json/m.test(d.text)),
  }
  return { checks, rows, passed: Object.values(checks).every(Boolean) }
}
