import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'

function debugNote(scope: string, message: string): void {
  if (process.env.DSH_BROWSER_PLUGIN_DEBUG !== '1') return
  process.stdout.write(`[dsh-webops-plugin] fake-llm: ${scope}: ${message}\n`)
}

export interface FakeLlmConfig {
  url?: string
  question?: string
  text?: string
  fallbackText?: string
}

export const GATE_ENV = 'DSH_FAKE_LLM'

export const DEFAULT_URL = 'https://www.google.com/?hl=zh-CN'
export const DEFAULT_QUESTION = '为什么天空是蓝色的'
export const AI_MODE_FIND_QUERY = 'AI 模式'
export const PROMPT_FIND_QUERY = '搜索'
const DEFAULT_TEXT = '已走完「打开谷歌首页 → 点击 AI 模式 → 提问」工具链，回答在轨迹的 snapshot 里。'
const DEFAULT_FALLBACK_TEXT = '（fake-llm：脚本已耗尽，这是兜底回复。）'

function toolCallTurn(calls: { id: string; name: string; args: Record<string, unknown> }[]): StreamChunk[] {
  const chunks: StreamChunk[] = []
  calls.forEach((call, index) => {
    const args = JSON.stringify(call.args)
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id: ToolCallId(call.id), name: call.name, argumentsDelta: args })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: args } })
  })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function collectText(block: unknown, out: string[]): void {
  if (typeof block === 'string') {
    out.push(block)
    return
  }
  if (Array.isArray(block)) {
    for (const item of block) collectText(item, out)
    return
  }
  if (block !== null && typeof block === 'object') {
    const shape = block as { type?: unknown; text?: unknown; content?: unknown }
    if (shape.type === 'text' && typeof shape.text === 'string') out.push(shape.text)
    if (shape.type === 'tool-result' && shape.content !== undefined) collectText(shape.content, out)
  }
}

function historyText(options: unknown): string {
  const messages = (options as { messages?: unknown } | undefined)?.messages
  if (!Array.isArray(messages)) return ''
  const out: string[] = []
  for (const message of messages) {
    const shape = message as { role?: unknown; content?: unknown }
    if (shape.role === 'system') continue
    collectText(shape.content, out)
  }
  return out.join('\n')
}

function firstSessionId(history: string): string | undefined {
  return /session_id=([A-Za-z0-9._-]+)/u.exec(history)?.[1]
}

export function lastRef(history: string): string | undefined {
  return [...history.matchAll(/\[(e\d+)\]/gu)].at(-1)?.[1]
}

/** 从最近一次完整快照里取搜索框/输入框的当前 ref；不猜 find 文本，也不复用旧 epoch。 */
export function searchRef(history: string): string | undefined {
  const start = history.lastIndexOf('webpage_snapshot')
  const tail = start >= 0 ? history.slice(start) : history
  for (const line of tail.split('\n').reverse()) {
    if (!/\b(?:combobox|textbox)\b/u.test(line)) continue
    const match = /\[ref=(e\d+)\]/u.exec(line)
    if (match !== null) return match[1]
  }
  return undefined
}

export interface GoogleDigest {
  url: string
  question: string
  outline: string
}

export type GoogleDigestResult = { ok: true; digest: GoogleDigest } | { ok: false; reason: string }

const TAIL_SNIPPET = 240

export function googleDigest(history: string, question: string): GoogleDigestResult {
  const openUrl = /https?:\/\/[^\s)]*google\.[^\s)]+/iu.exec(history)?.[0]
  if (openUrl === undefined) {
    return { ok: false, reason: `url: 历史里没有 google. 的打开地址，尾部=${JSON.stringify(history.slice(-TAIL_SNIPPET))}` }
  }
  if (!history.includes(question)) {
    return { ok: false, reason: `question: 历史里没有问题 ${JSON.stringify(question)}` }
  }
  const marker = 'webpage_snapshot'
  const lastIdx = history.lastIndexOf(marker)
  if (lastIdx < 0) {
    return { ok: false, reason: 'outline: 历史里没有 webpage_snapshot' }
  }
  let outline = history.slice(lastIdx)
  const notice = outline.indexOf('Everything the page reports')
  if (notice > 0) outline = outline.slice(0, notice)
  outline = outline.trim()
  if (outline.length > 600) outline = `${outline.slice(0, 600)}…`
  if (outline.length < 20) {
    return { ok: false, reason: `outline: 最后一次 snapshot 太短，URL=${JSON.stringify(openUrl)}` }
  }
  return { ok: true, digest: { url: openUrl, question, outline } }
}

export function apply(ctx: import('@deepseek-ai/cordis').Context, config: FakeLlmConfig = {}): void {
  if (process.env[GATE_ENV] !== '1') {
    debugNote('gate', `${GATE_ENV} 未置 1（当前=${process.env[GATE_ENV] ?? '未设'}），不接管 llm/stream`)
    return
  }

  const url = config.url ?? DEFAULT_URL
  const question = config.question ?? DEFAULT_QUESTION
  const text = config.text ?? DEFAULT_TEXT
  const fallbackText = config.fallbackText ?? DEFAULT_FALLBACK_TEXT

  let promptRef: string | undefined
  const script: ((request: unknown) => StreamChunk[] | undefined)[] = [
    () => toolCallTurn([{ id: 'c1', name: 'webpage_navigate', args: { url } }]),
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      return sessionId === undefined
        ? undefined
        : toolCallTurn([{ id: 'c2', name: 'webpage_snapshot', args: { session_id: sessionId } }])
    },
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      if (sessionId === undefined) return undefined
      return toolCallTurn([{
        id: 'c3',
        name: 'webpage_snapshot',
        args: { session_id: sessionId, query: AI_MODE_FIND_QUERY },
      }])
    },
    (request) => {
      const history = historyText(request)
      const sessionId = firstSessionId(history)
      const ref = lastRef(history)
      if (sessionId === undefined || ref === undefined) return undefined
      return toolCallTurn([{ id: 'c4', name: 'webpage_interact', args: { session_id: sessionId, action: 'click', ref } }])
    },
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      if (sessionId === undefined) return undefined
      return toolCallTurn([{ id: 'c5a', name: 'webpage_snapshot', args: { session_id: sessionId, wait: { time_ms: 2000 } } }])
    },
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      if (sessionId === undefined) return undefined
      return toolCallTurn([{ id: 'c5', name: 'webpage_snapshot', args: { session_id: sessionId } }])
    },
    (request) => {
      const history = historyText(request)
      const sessionId = firstSessionId(history)
      const ref = searchRef(history)
      if (sessionId === undefined || ref === undefined) return undefined
      promptRef = ref
      return toolCallTurn([{ id: 'c6', name: 'webpage_interact', args: { session_id: sessionId, action: 'fill', ref, value: question } }])
    },
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      if (sessionId === undefined) return undefined
      return toolCallTurn([{ id: 'c7', name: 'webpage_snapshot', args: { session_id: sessionId } }])
    },
    (request) => {
      const history = historyText(request)
      const sessionId = firstSessionId(history)
      const ref = searchRef(history) ?? promptRef
      if (sessionId === undefined || ref === undefined) return undefined
      return toolCallTurn([{ id: 'c8', name: 'webpage_interact', args: { session_id: sessionId, action: 'press', ref, key: 'Enter' } }])
    },
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      if (sessionId === undefined) return undefined
      return toolCallTurn([{ id: 'c9a', name: 'webpage_snapshot', args: { session_id: sessionId, wait: { time_ms: 4000 } } }])
    },
    (request) => {
      const sessionId = firstSessionId(historyText(request))
      if (sessionId === undefined) return undefined
      return toolCallTurn([{ id: 'c9', name: 'webpage_snapshot', args: { session_id: sessionId } }])
    },
    (request) => {
      const history = historyText(request)
      const result = googleDigest(history, question)
      if (!result.ok) {
        debugNote('digest', `动态证据抽取失败，降级静态文本；原因=${result.reason}；历史长度=${history.length}`)
        return textChunks(text)
      }
      const digest = result.digest
      return textChunks([
        '✅ 已完成「打开谷歌首页 → 点击 AI 模式 → 提问」全链路：',
        '',
        `打开：${digest.url}`,
        `问题：${digest.question}`,
        '',
        `页面摘录：${digest.outline}`,
        '',
        '（fake-llm 是脚本回放不会真的归纳；以上是从轨迹里抽出的原始证据。）',
      ].join('\n'))
    },
  ]
  let cursor = 0

  ctx.on('llm/stream', (options, _next: unknown): AsyncIterable<StreamChunk> => {
    const purpose = (options as { purpose?: string } | undefined)?.purpose
    let entry: StreamChunk[] | undefined
    if (purpose === undefined) {
      entry = script[cursor]?.(options)
      cursor += 1
    }
    if (entry === undefined) entry = textChunks(fallbackText)
    return (async function* () {
      for (const chunk of entry as StreamChunk[]) yield chunk
    })()
  })
}

export const name = 'fake-llm'
