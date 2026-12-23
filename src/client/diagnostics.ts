import {
  ACTION_SENT_BLOCK,
  ACTION_UNCERTAIN_BLOCK,
  DISPATCH_NOT_REPLAYED,
  DISPATCH_NOT_REPLAYED_BLOCK,
  PROJECTION_INTERACTION_RULE,
  PROJECTION_RECEIPT,
  RECOVERY_ADVICE_PREFIX,
  RECOVERY_OBSERVATION_MISSING,
  SNAPSHOT_HEADING,
} from '../browser/error-markers.ts'
import { preparationSentence, receiptFromFolded, receiptFromHeader, type ActionReceiptFact } from '../browser/action-receipt.ts'
import { recoveryAdviceOf } from '../browser/types.ts'
import { isBrowserToolName, observedPage, parseBrowserUrl, type BrowserCall } from './observation.ts'

export interface DiagnosticPage {
  readonly url?: string | undefined
  readonly title?: string | undefined
  readonly sessionId?: string | undefined
}

export interface DiagnosticLabels {
  readonly heading: string
  readonly page: string
  readonly target: string
  readonly pageUnknown: string
  readonly currentPage: string
  readonly pageTitle: string
  readonly tab: string
  readonly environment: string
  readonly plugin: string
  readonly stats: string
  readonly failedTools: string
  readonly sequence: string
  readonly errorCode: string
  readonly argsCheck: string
  readonly argsJson: string
  readonly argsNotJson: string
  readonly argsMissing: string
  readonly retry: string
  readonly arguments: string
  readonly receipt: string
  readonly noReceipt: string
  readonly failure: string
  readonly succeeded: string
  readonly active: string
  readonly remediationHeading: string
  readonly remediationIntro: string
  readonly remediationCodeUnknown: string
  readonly remediationRecoveryLabel: string
  readonly remediationNoRecovery: string
  readonly remediationDispatchLabel: string
  readonly remediationDispatchNone: string
  readonly remediationLaterLabel: string
  readonly remediationLaterSuccess: string
  readonly remediationDialogHandled: string
  readonly remediationLaterHeading: string
  readonly remediationPromptHeading: string
  readonly remediationPromptCodes: string
  readonly remediationPrompt: string
}

export interface DiagnosticInput {
  readonly labels: DiagnosticLabels
  readonly current: DiagnosticPage
  readonly environment: string | undefined
  readonly pluginVersion: string | undefined
  readonly sessionCalls: readonly BrowserCall[]
}

export type PageSource = 'receipt' | 'target' | 'current'

export interface CallPage {
  readonly page: DiagnosticPage
  readonly source: PageSource
  readonly fromCurrent: boolean
}

const HTTP_URL = /^https?:\/\/\S+$/

export function pageOfCall(
  call: BrowserCall,
  current: DiagnosticPage,
): CallPage {
  const observed = observedPage(call)
  if (observed !== undefined) {
    return {
      page: { url: observed.url, title: observed.title, sessionId: observed.sessionId },
      source: 'receipt',
      fromCurrent: false,
    }
  }
  const url = parseBrowserUrl(call.argsRaw)
  if (url !== undefined && HTTP_URL.test(url)) {
    return { page: { url }, source: 'target', fromCurrent: false }
  }
  return { page: current, source: 'current', fromCurrent: true }
}

function fenced(body: string, language: string): string {
  let longest = 0
  for (const match of body.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return `${ticks}${language}\n${body}\n${ticks}`
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole)
}

const MAX_INLINE = 300

function inline(value: string): string {
  const flattened = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const quoted = flattened.replace(/`/g, "'")
  return quoted.length > MAX_INLINE ? `${quoted.slice(0, MAX_INLINE)}…` : quoted
}

function fitInline(value: string, max: number): string {
  const quoted = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/`/g, "'")
  return quoted.length > max ? `${quoted.slice(0, max - 1)}…` : quoted
}

function firstLineOf(text: string): string {
  const end = text.indexOf('\n')
  return end === -1 ? text : text.slice(0, end)
}

const CODE_HEAD = /^(?:Error: )?\[([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\]/

export function errorCodeOf(resultText: string): string | undefined {
  return CODE_HEAD.exec(firstLineOf(resultText))?.[1]
}

type ArgsCheck = 'missing' | 'json' | 'notJson'

function argsCheckOf(argsRaw: string): ArgsCheck {
  if (argsRaw === '') return 'missing'
  try {
    JSON.parse(argsRaw)
    return 'json'
  } catch {
    return 'notJson'
  }
}

function previousFailure(sessionCalls: readonly BrowserCall[], call: BrowserCall): BrowserCall | undefined {
  const index = sessionCalls.indexOf(call)
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = sessionCalls[cursor]
    if (candidate !== undefined && candidate.settled && candidate.isError) return candidate
  }
  return undefined
}

function sectionTitle(call: BrowserCall, ordinal: number, labels: DiagnosticLabels): string {
  const status = !call.settled ? labels.active : call.isError ? labels.failure : labels.succeeded
  return `### ${String(ordinal)}. ${inline(call.toolName)} · ${status}`
}

function fact(label: string, value: string): string {
  return `- ${label}: ${inline(value)}`
}

const escapeLiteral = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const SNAPSHOT_LINE = new RegExp(`^${escapeLiteral(SNAPSHOT_HEADING)}$`, 'm')

const PROJECTION_HEAD = new RegExp(
  `^(?:Error: )?\\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\\] ${escapeLiteral(PROJECTION_RECEIPT)} action_sent=(true|false|unknown) retry=(never|reobserve|retry)(?: reason=\\S+)?$`,
)

export function isProjectionReceipt(body: string): boolean {
  const lines = body.split('\n')
  const header = lines[0] ?? ''
  const fact = receiptFromHeader(header)
  const actionLine = fact?.actionSent === 'false'
    ? DISPATCH_NOT_REPLAYED_BLOCK
    : fact?.actionSent === 'true'
      ? ACTION_SENT_BLOCK
      : ACTION_UNCERTAIN_BLOCK
  return PROJECTION_HEAD.test(header)
    && lines[1] === actionLine
    && lines.slice(2).includes(PROJECTION_INTERACTION_RULE)
    && SNAPSHOT_LINE.test(body)
}

function presentedBody(resultText: string): string | undefined {
  if (errorCodeOf(resultText) === undefined) return undefined
  return resultText.startsWith('Error: ') ? resultText.slice('Error: '.length) : resultText
}

export function actionReceiptOf(resultText: string): ActionReceiptFact | undefined {
  const body = presentedBody(resultText)
  if (body === undefined) return undefined
  if (isProjectionReceipt(body)) return receiptFromHeader(body.split('\n')[0] ?? '')
  const code = errorCodeOf(resultText) ?? ''
  const advice = recoveryAdviceOf(code)
  const recoverySuffix = advice === undefined ? undefined : ` ${RECOVERY_ADVICE_PREFIX}${advice}`
  if (recoverySuffix !== undefined && !body.endsWith(recoverySuffix)) return undefined
  return receiptFromFolded(body, recoverySuffix)
}

export function dispatchStateOf(resultText: string): string | undefined {
  const body = presentedBody(resultText)
  if (body === undefined) return undefined
  const receipt = actionReceiptOf(resultText)
  if (isProjectionReceipt(body)) return receipt?.actionSent === 'false' ? 'not_dispatched' : undefined
  if (receipt?.actionSent !== 'false') return undefined
  const occurrences = body.split(DISPATCH_NOT_REPLAYED).length - 1
  if (occurrences !== 1) return undefined
  const code = errorCodeOf(resultText) ?? ''
  const advice = recoveryAdviceOf(code)
  const withAdvice = advice !== undefined ? ` ${RECOVERY_ADVICE_PREFIX}${advice}` : ''
  const after = body.slice(body.lastIndexOf(DISPATCH_NOT_REPLAYED) + DISPATCH_NOT_REPLAYED.length)
  const receiptSentence = ` action_sent=false retry=${receipt.retry}.`
  const prep = preparationSentence(code)
  const tails = [
    prep + receiptSentence + withAdvice,
    RECOVERY_OBSERVATION_MISSING + prep + receiptSentence + withAdvice,
  ]
  return tails.includes(after) ? 'not_dispatched' : undefined
}

// 只认以错误码表内 Recovery 原文完整收尾的回执；页面正文里的 Recovery: 不能抬成权威建议。
function hasRecoverySuffix(body: string, advice: string): boolean {
  return body.endsWith(` ${RECOVERY_ADVICE_PREFIX}${advice}`)
}

export function recoveryOf(resultText: string): string | undefined {
  const body = presentedBody(resultText)
  if (body === undefined) return undefined
  if (isProjectionReceipt(body)) return undefined
  const code = errorCodeOf(resultText) ?? ''
  const advice = recoveryAdviceOf(code)
  if (advice === undefined) return undefined
  return hasRecoverySuffix(body, advice) ? advice : undefined
}

function coveredByHeader(page: DiagnosticPage, current: DiagnosticPage): boolean {
  if (page.url === undefined || page.sessionId === undefined) return false
  return page.url === current.url && page.sessionId === current.sessionId
}

function pageLines(page: CallPage, current: DiagnosticPage, labels: DiagnosticLabels): string[] {
  if (page.fromCurrent) {
    return [`- ${labels.pageUnknown}`]
  }
  const lines: string[] = []
  const covered = coveredByHeader(page.page, current)
  if (page.page.url !== undefined && !covered) {
    lines.push(fact(page.source === 'receipt' ? labels.page : labels.target, page.page.url))
  }
  if (!covered && page.page.title !== undefined && page.page.title !== current.title) {
    lines.push(fact(labels.pageTitle, page.page.title))
  }
  if (page.page.sessionId !== undefined && page.page.sessionId !== current.sessionId) {
    lines.push(fact(labels.tab, page.page.sessionId))
  }
  return lines
}

function renderFacts(call: BrowserCall, input: DiagnosticInput): string[] {
  const { labels, sessionCalls, current } = input
  const lines: string[] = []
  const index = sessionCalls.indexOf(call)
  if (index >= 0) lines.push(fact(labels.sequence, String(index + 1) + batchSuffix(call)))
  lines.push(...pageLines(pageOfCall(call, current), current, labels))
  if (call.isError) {
    const code = errorCodeOf(call.resultText)
    if (code !== undefined) lines.push(fact(labels.errorCode, code))
    const check = argsCheckOf(call.argsRaw)
    lines.push(fact(labels.argsCheck, check === 'missing' ? labels.argsMissing : check === 'json' ? labels.argsJson : labels.argsNotJson))
    const previous = previousFailure(sessionCalls, call)
    if (
      previous !== undefined
      && previous.toolName === call.toolName
      && call.argsRaw !== ''
      && previous.argsRaw === call.argsRaw
    ) {
      lines.push(`- ${labels.retry}`)
    }
  }
  return lines
}

function batchSuffix(call: BrowserCall): string {
  return call.ptcBatchIndex === undefined ? '' : ` (PTC #${String(call.ptcBatchIndex)})`
}

function receiptText(call: BrowserCall, labels: DiagnosticLabels): string {
  const text = call.resultText
  if (text === '') return labels.noReceipt
  if (!call.settled || call.isError || text.length <= 2000) return text
  const marker = `\n[truncated: original ${String(text.length)} chars]\n`
  return text.slice(0, 1500) + marker + text.slice(-(500 - marker.length))
}

function renderCall(call: BrowserCall, ordinal: number, input: DiagnosticInput): string {
  const { labels } = input
  const facts = [sectionTitle(call, ordinal, labels), ...renderFacts(call, input)].join('\n')
  const args = call.argsRaw === '' ? '—' : call.argsRaw
  const argsBlock = `${labels.arguments}:\n${fenced(args, 'json')}`
  const receiptBlock = `${labels.receipt}:\n${fenced(receiptText(call, labels), 'text')}`
  return [facts, argsBlock, receiptBlock].join('\n\n')
}

function renderStats(input: DiagnosticInput): string[] {
  const { labels, sessionCalls } = input
  if (sessionCalls.length === 0) return []
  const failed = sessionCalls.filter(call => call.settled && call.isError)
  const running = sessionCalls.filter(call => !call.settled)
  const stats = fill(labels.stats, {
    total: String(sessionCalls.length),
    running: String(running.length),
    failed: String(failed.length),
  })
  const lines = [`- ${inline(stats)}`]
  const byTool = new Map<string, number>()
  for (const call of failed) byTool.set(call.toolName, (byTool.get(call.toolName) ?? 0) + 1)
  if (byTool.size > 0) {
    const breakdown = [...byTool].map(([name, count]) => `${name}×${String(count)}`).join(', ')
    lines.push(fact(labels.failedTools, breakdown))
  }
  return lines
}

function renderHeader(count: number, input: DiagnosticInput): string {
  const { labels, current, environment, pluginVersion } = input
  const lines = [`## ${fill(labels.heading, { count: String(count) })}`]
  const details: string[] = []
  if (pluginVersion !== undefined && pluginVersion !== '') {
    details.push(fact(labels.plugin, `dsh-webops-plugin ${pluginVersion}`))
  }
  if (environment !== undefined && environment !== '') details.push(fact(labels.environment, environment))
  if (current.url !== undefined && current.url !== '') details.push(fact(labels.currentPage, current.url))
  if (current.title !== undefined && current.title !== '') details.push(fact(labels.pageTitle, current.title))
  if (current.sessionId !== undefined && current.sessionId !== '') details.push(fact(labels.tab, current.sessionId))
  details.push(...renderStats(input))
  return details.length === 0 ? lines.join('\n') : `${lines.join('\n')}\n\n${details.join('\n')}`
}

interface LaterSuccess {
  readonly handledDialog?: boolean
  readonly sequence: number
  readonly call: BrowserCall
}

function tabOfArgs(argsRaw: string): string | undefined {
  return stringArg(argsRaw, 'session_id')
}

function argsObject(argsRaw: string): Record<string, unknown> | undefined {
  if (argsRaw === '') return undefined
  let parsed: unknown
// JSON.parse('null') 合法但非对象；语法合法不等于参数对象合法。
  try {
    parsed = JSON.parse(argsRaw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

function stringArg(argsRaw: string, key: 'session_id' | 'action' | 'dialog_action'): string | undefined {
  const value = argsObject(argsRaw)?.[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

// 任一侧标签号未知都按无法判定保留，不能判成不同标签而抹掉可能相关的证据。
function sameTabOrUnknown(failedTab: string | undefined, successTab: string | undefined): boolean {
  if (failedTab === undefined || successTab === undefined) return true
  return failedTab === successTab
}

// 仅纳入 session_id 就是执行目标且不会换标签的工具；会换标签的工具只认回执自报的落点。
const SESSION_ID_IS_TARGET_TOOLS: ReadonlySet<string> = new Set([
  'webpage_find',
  'webpage_element',
  'webpage_locate',
  'webpage_debug',
  'webpage_file',
  'webpage_console',
  'webpage_network',
  'webpage_screenshot',
  'webpage_dialog',
  'webpage_upload',
  'webpage_download',
])

function successTabOf(call: BrowserCall): string | undefined {
  const observed = observedPage(call)?.sessionId
  if (observed !== undefined) return observed
  return SESSION_ID_IS_TARGET_TOOLS.has(call.toolName) ? tabOfArgs(call.argsRaw) : undefined
}

function laterSuccessesOf(call: BrowserCall, sessionCalls: readonly BrowserCall[]): LaterSuccess[] {
  const start = sessionCalls.indexOf(call)
  if (start < 0) return []
  const failedTab = tabOfArgs(call.argsRaw)
  const action = ['webpage_mouse', 'webpage_input', 'webpage_interact', 'webpage_file', 'webpage_debug', 'webpage_tabs'].includes(call.toolName)
    ? stringArg(call.argsRaw, 'action') : undefined
  const blocked = errorCodeOf(call.resultText) === 'BROWSER_JAVASCRIPT_DIALOG'
  const later: LaterSuccess[] = []
  for (let cursor = start + 1; cursor < sessionCalls.length; cursor += 1) {
    const candidate = sessionCalls[cursor]
    if (candidate === undefined || !candidate.settled || candidate.isError) continue
    if (blocked && (candidate.toolName === 'webpage_debug' || candidate.toolName === 'webpage_dialog')) {
      if (candidate.toolName === 'webpage_debug' && stringArg(candidate.argsRaw, 'action') !== 'dialog') continue
      const resolution = stringArg(candidate.argsRaw, 'dialog_action') ?? stringArg(candidate.argsRaw, 'action')
      if (failedTab !== undefined && successTabOf(candidate) === failedTab
        && (resolution === 'accept' || resolution === 'dismiss')) {
        later.push({ sequence: cursor + 1, call: candidate, handledDialog: true })
      }
      continue
    }
    if (candidate.toolName !== call.toolName) continue
    if (action !== undefined) {
      const next = stringArg(candidate.argsRaw, 'action')
      if (next !== undefined && next !== action) continue
    }
    if (!sameTabOrUnknown(failedTab, successTabOf(candidate))) continue
    later.push({ sequence: cursor + 1, call: candidate })
  }
  return later
}

function renderLaterSuccess(later: LaterSuccess, labels: DiagnosticLabels): string {
  const args = later.call.argsRaw === '' ? '—' : later.call.argsRaw
  const resultText = receiptText(later.call, labels)
  return [
    `##### ${String(later.sequence)}. ${inline(later.call.toolName + batchSuffix(later.call))}`,
    `${labels.arguments}:\n${fenced(args, 'json')}`,
    `${labels.receipt}:\n${fenced(resultText, 'text')}`,
  ].join('\n\n')
}

const LATER_SEQUENCE_LIMIT = 8

function laterSequences(later: readonly LaterSuccess[], keep = 2): string {
  const sequences = later.map(success => String(success.sequence))
  if (sequences.length <= LATER_SEQUENCE_LIMIT) return sequences.join(', ')
  const count = Math.max(1, keep)
  const head = sequences.slice(0, count).join(', ')
  const tail = sequences.slice(-count).join(', ')
  return `${head}, …, ${tail}`
}

function laterSummaryLine(later: readonly LaterSuccess[], labels: DiagnosticLabels): string {
  const hint = fitInline(`→ ${labels.remediationLaterHeading}`, MAX_INLINE - 2)
  const budget = Math.max(1, MAX_INLINE - 1 - hint.length)
  const bodyOf = (sequences: string): string => fill(labels.remediationLaterSuccess, {
    count: String(later.length),
    sequences,
  })
  let body = bodyOf(laterSequences(later))
  if (body.length > budget && later.length > LATER_SEQUENCE_LIMIT) body = bodyOf(laterSequences(later, 1))
  body = fitInline(body, budget)
  return `- ${labels.remediationLaterLabel}: ${body} ${hint}`
}

function renderRemediation(calls: readonly BrowserCall[], input: DiagnosticInput): string[] {
  const { labels } = input
  const failed = calls.filter(call => call.settled && call.isError)
  if (failed.length === 0) return []
  const blocks: string[] = [`## ${labels.remediationHeading}`, labels.remediationIntro]
  const codes = new Set<string>()
  const shared = new Map<number, LaterSuccess>()
  const entries: string[] = []
  for (const [index, call] of failed.entries()) {
    const code = errorCodeOf(call.resultText)
    if (code !== undefined) codes.add(code)
    const recovery = recoveryOf(call.resultText)
    const dispatch = dispatchStateOf(call.resultText)
    const heading = `### ${String(index + 1)}. ${inline(call.toolName)} · ${code ?? labels.remediationCodeUnknown}`
    const factsOfCall: string[] = [heading]
    factsOfCall.push(recovery === undefined
      ? fact(labels.remediationRecoveryLabel, labels.remediationNoRecovery)
      : fact(labels.remediationRecoveryLabel, recovery))
    factsOfCall.push(dispatch === undefined
      ? fact(labels.remediationDispatchLabel, labels.remediationDispatchNone)
      : fact(labels.remediationDispatchLabel, `dispatch_state=${dispatch}`))
    const later = laterSuccessesOf(call, input.sessionCalls)
    if (later.length > 0) {
      for (const success of later) shared.set(success.sequence, success)
      const retries = later.filter(item => !item.handledDialog)
      const dialogs = later.filter(item => item.handledDialog)
      if (retries.length > 0) factsOfCall.push(laterSummaryLine(retries, labels))
      if (dialogs.length > 0) factsOfCall.push(laterSummaryLine(dialogs, {
        ...labels, remediationLaterSuccess: labels.remediationDialogHandled,
      }))
    }
    entries.push(factsOfCall.join('\n'))
  }
  if (shared.size > 0) {
    blocks.push([
      `#### ${labels.remediationLaterHeading}`,
      ...[...shared.values()].sort((left, right) => left.sequence - right.sequence)
        .map(success => renderLaterSuccess(success, labels)),
    ].join('\n\n'))
  }
  blocks.push(...entries)
  const promptLines = [`### ${labels.remediationPromptHeading}`]
  if (codes.size > 0) promptLines.push(fill(labels.remediationPromptCodes, { codes: [...codes].join(', ') }))
  promptLines.push(labels.remediationPrompt)
  blocks.push(promptLines.join('\n\n'))
  return [blocks.join('\n\n')]
}

function renderReport(calls: readonly BrowserCall[], input: DiagnosticInput): string {
  if (calls.length === 0) return ''
  const sections = calls.map((call, index) => renderCall(call, index + 1, input))
  return [renderHeader(calls.length, input), ...sections, ...renderRemediation(calls, input)].join('\n\n').trimEnd()
}

export function buildCallDiagnostic(call: BrowserCall, input: DiagnosticInput): string {
  return renderReport([call], input)
}

export function buildFailuresDiagnostic(calls: readonly BrowserCall[], input: DiagnosticInput): string {
  const failed = calls.filter(call => call.settled && call.isError)
  return renderReport(failed, input)
}

function traceArgs(raw: string): string {
  const args = argsObject(raw)
  if (args === undefined) return raw || '—'
  const keys = ['session_id', 'ref', 'target', 'key', 'x', 'y', 'url', 'query', 'text', 'value']
  const summary = keys.filter(key => Object.hasOwn(args, key))
    .map(key => key + '=' + fitInline(JSON.stringify(args[key]), 90))
  return summary.length === 0 ? raw : summary.join(' ')
}

export function buildRecentTraceDiagnostic(calls: readonly BrowserCall[], input: DiagnosticInput, limit = 10): string {
  if (!Number.isFinite(limit) || limit < 1) return ''
  const recent = calls.filter(call => isBrowserToolName(call.toolName)).slice(-Math.floor(limit))
  if (recent.length === 0) return ''
  const { labels, sessionCalls } = input
  const rows = recent.map(call => {
    const index = sessionCalls.indexOf(call)
    const action = stringArg(call.argsRaw, 'action')
    const name = action === undefined ? call.toolName : `${call.toolName}(${action})`
    const status = !call.settled ? labels.active : call.isError ? labels.failure : labels.succeeded
    return [
      `### ${inline((index < 0 ? '—' : String(index + 1)) + batchSuffix(call))}. ${inline(name)} · ${status}`,
      fact(labels.arguments, traceArgs(call.argsRaw)),
      fact(labels.receipt, firstLineOf(call.resultText.slice(0, 400)) || labels.noReceipt),
    ].join('\n')
  })
  return [renderHeader(recent.length, input), ...rows].join('\n\n')
}

export function clientEnvironment(): string | undefined {
  const agent = globalThis.navigator?.userAgent
  return typeof agent === 'string' && agent !== '' ? agent : undefined
}

declare const __DSH_WEBOPS_PLUGIN_VERSION__: string | undefined

export const PLUGIN_VERSION: string | undefined =
  typeof __DSH_WEBOPS_PLUGIN_VERSION__ === 'string' ? __DSH_WEBOPS_PLUGIN_VERSION__ : undefined

const CLIPBOARD_WRITE_TIMEOUT_MS = 1500

function writeViaClipboardApi(
  clipboard: { writeText(text: string): Promise<void> },
  text: string,
): Promise<boolean> {
  let written: Promise<boolean>
  try {
    written = Promise.resolve(clipboard.writeText(text)).then(() => true, () => false)
  } catch {
    return Promise.resolve(false)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { resolve(false) }, CLIPBOARD_WRITE_TIMEOUT_MS)
  })
  return Promise.race([written, timedOut]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function hasDocumentFocus(document: Document): boolean {
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true
}

function restoreFocus(element: Element | null): void {
  const focusable = element as (Element & { focus?: (options?: { preventScroll?: boolean }) => void }) | null
  if (typeof focusable?.focus !== 'function') return
  try {
    focusable.focus({ preventScroll: true })
  } catch {
  }
}

// 临时 textarea 会抢焦点，退出前必须还原；失焦时 execCommand 返回 true 也不可信，还必须有 copy 事件。
function copyWithSelection(text: string): boolean {
  const document = globalThis.document
  if (document === undefined || document.body === null) return false
  if (typeof document.execCommand !== 'function') return false
  const focused = document.activeElement
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  let sawCopy = false
  const onCopy = (): void => { sawCopy = true }
  try {
    document.addEventListener('copy', onCopy, { once: true, capture: true })
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    return sawCopy && hasDocumentFocus(document)
  } catch {
    return false
  } finally {
    try {
      document.removeEventListener('copy', onCopy, { capture: true })
    } catch {
    }
    area.remove()
    restoreFocus(focused)
  }
}

export async function copyText(text: string): Promise<boolean> {
  if (text === '') return false
  const clipboard = globalThis.navigator?.clipboard
  if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
    if (await writeViaClipboardApi(clipboard, text)) return true
  }
  return copyWithSelection(text)
}
