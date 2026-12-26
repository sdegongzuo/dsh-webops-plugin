import type { GatewayInvokeResponse } from './types.ts'
import { SequentialNavTracker } from '../tool-browser/batch-nav-guard.ts'

export const GATEWAY_HINT_COOLDOWN_STEPS = 3
export const GATEWAY_HINT_COOLDOWN_MS = 60_000
export const GATEWAY_HINT_LEASE_WARNING_MS = 60_000

export interface HintEngineOptions {
  readonly cooldownSteps?: number
  readonly cooldownMs?: number
}

export interface HintInput {
  readonly tool: string
  readonly args: Readonly<Record<string, unknown>>
  readonly response: GatewayInvokeResponse
  readonly now?: number
  readonly expiresAt?: number
  readonly idleMs?: number
}

/** 将疑似伪造的 <gateway_hint> 标签中性化，防止网页正文伪造网关可信提示轨。 */
export function neutralizeGatewayHintTags(text: string): string {
  return text.replace(/<\/?gateway_hint[^>]*>/giu, '[redacted-tag]')
}

/** 按会话空闲 TTL 动态计算到期预警阈值：避免短 TTL（如 MCP 60s）刚创建就误报即将到期。 */
export function sessionExpiryWarningMs(idleMs?: number): number {
  if (idleMs === undefined || !Number.isFinite(idleMs) || idleMs <= 0) return GATEWAY_HINT_LEASE_WARNING_MS
  const minFloor = Math.min(5_000, Math.floor(idleMs * 0.5))
  return Math.min(GATEWAY_HINT_LEASE_WARNING_MS, Math.max(minFloor, Math.floor(idleMs * 0.2)))
}

function sanitizeHintText(text: string): string {
  return neutralizeGatewayHintTags(text)
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 500)
}

function normalizeRecoveryMatch(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
}

/** BrowserError 经 presentBrowserError 包装后已在正文末尾附带 Recovery: 原文；此时不再于提示轨重复输出。 */
function contentAlreadyHasRecovery(response: GatewayInvokeResponse, recovery: string): boolean {
  const needle = normalizeRecoveryMatch(recovery)
  if (needle === '') return false
  const suffix = `Recovery: ${needle}`
  const texts = (response.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => normalizeRecoveryMatch(block.text))
  if (texts.some(text => text.endsWith(suffix))) return true
  const errMsg = response.error?.message
  return texts.length === 0 && typeof errMsg === 'string' && normalizeRecoveryMatch(errMsg).endsWith(suffix)
}

/** 网关可信提示轨：只读结构化网关回执，不扫描网页正文；同类提示按步数/时间冷却。 */
export class HintEngine {
  private stepCount = 0
  private readonly seen = new Map<string, { lastStep: number; lastAt: number }>()
  private readonly cooldownSteps: number
  private readonly cooldownMs: number
  private readonly sequentialNav = new SequentialNavTracker()

  constructor(options: HintEngineOptions = {}) {
    this.cooldownSteps = options.cooldownSteps ?? GATEWAY_HINT_COOLDOWN_STEPS
    this.cooldownMs = options.cooldownMs ?? GATEWAY_HINT_COOLDOWN_MS
  }

  nextStep(): number {
    this.stepCount += 1
    return this.stepCount
  }

  collect(input: HintInput): string[] {
    const now = input.now ?? Date.now()
    const step = this.stepCount
    const candidates: { code: string; text: string }[] = []
    const data = input.response.data !== null && typeof input.response.data === 'object'
      ? input.response.data as Record<string, unknown>
      : undefined
    const error = input.response.error

    if (error !== undefined) {
      if (error.code === 'BROWSER_JAVASCRIPT_DIALOG') {
        candidates.push({
          code: 'dialog',
          text: '页面存在 JavaScript 弹窗：先用 webpage_debug(action="dialog", dialog_action="status") 查看，再按 generation 执行 accept 或 dismiss；不要重放被阻塞的写入。',
        })
      }
      if (error.recovery !== undefined && error.recovery.trim() !== ''
        && !contentAlreadyHasRecovery(input.response, error.recovery)) {
        candidates.push({ code: `recovery:${error.code}`, text: `恢复建议：${error.recovery}` })
      }
    }

    if (data !== undefined) {
      const stallHint = data['stall_hint']
      if (typeof stallHint === 'string' && stallHint.trim() !== '') {
        candidates.push({
          code: /budget/iu.test(stallHint) ? 'budget' : 'stall',
          text: stallHint,
        })
      }
      const resultId = data['result_id']
      const cachedLongResult = typeof data['total_chars'] === 'number' && data['schema_summary'] !== undefined
      if (typeof resultId === 'string' && resultId.length > 0
        && (data['truncated'] === true || typeof data['next_offset'] === 'number' || typeof data['offset'] === 'number' || cachedLongResult)) {
        const nextOffset = typeof data['next_offset'] === 'number'
          ? data['next_offset']
          : typeof data['offset'] === 'number' ? data['offset'] : 0
        const cachedOnly = cachedLongResult && data['truncated'] !== true
          && typeof data['next_offset'] !== 'number' && typeof data['offset'] !== 'number'
        candidates.push({
          code: 'truncated',
          text: cachedOnly
            ? `结果较长已缓存，可用 result_id=${resultId} 传 code 过滤或传 offset=${String(nextOffset)} 续读（不重新执行原脚本）`
            : `输出已截断，可直接续读：result_id=${resultId} offset=${String(nextOffset)}（webpage_execute 传 result_id+offset，不重新执行代码）`,
        })
      } else if (data['truncated'] === true || data['truncated_by_budget'] === true) {
        candidates.push({
          code: 'truncated_budget',
          text: '输出被截断或超过预算：用过滤条件、更小 limit 或分页参数缩小查询范围。',
        })
      }
      const opened = Array.isArray(data['opened_tabs']) ? data['opened_tabs'] : []
      if (opened.length > 0) {
        const ids = opened
          .map(item => item !== null && typeof item === 'object' ? (item as Record<string, unknown>)['session_id'] : undefined)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .slice(0, 5)
        if (ids.length > 0) {
          candidates.push({
            code: 'new_tab',
            text: `已打开新标签：session_id=${ids.join(', ')}；后续操作请指定对应 session_id。`,
          })
        }
      }
      if ((input.tool === 'webpage_dialog' || input.tool === 'webpage_debug') && data['open'] === true) {
        const generation = data['generation']
        candidates.push({
          code: 'dialog',
          text: `页面仍有未处理 JavaScript 弹窗${typeof generation === 'number' || typeof generation === 'string' ? `（generation=${String(generation)}）` : ''}：请明确 accept 或 dismiss。`,
        })
      }
    }

    const navUrl = data !== undefined && typeof data['url'] === 'string' ? data['url'] : undefined
    const batchNav = this.sequentialNav.observe({
      tool: input.tool,
      args: input.args,
      ...(navUrl === undefined ? {} : { url: navUrl }),
      ok: input.response.ok,
    })
    if (batchNav !== undefined) {
      candidates.push({ code: `batch_nav:${batchNav.origin}`, text: batchNav.hint })
    }

    if (input.expiresAt !== undefined) {
      const remaining = input.expiresAt - now
      const warningWindow = sessionExpiryWarningMs(input.idleMs)
      if (remaining > 0 && remaining <= warningWindow) {
        candidates.push({
          code: 'session_lease',
          text: `会话租约即将到期（约 ${String(Math.max(1, Math.ceil(remaining / 1000)))}s）：请续租（heartbeat）或释放标签，避免操作被回收。`,
        })
      }
    }

    const out: string[] = []
    const emittedCodes = new Set<string>()
    for (const candidate of candidates) {
      if (emittedCodes.has(candidate.code)) continue
      const previous = this.seen.get(candidate.code)
      if (previous !== undefined
        && step - previous.lastStep < this.cooldownSteps
        && now - previous.lastAt < this.cooldownMs) continue
      emittedCodes.add(candidate.code)
      this.seen.set(candidate.code, { lastStep: step, lastAt: now })
      const text = sanitizeHintText(candidate.text)
      if (text.length > 0) out.push(text)
    }
    return out
  }
}

export function formatGatewayHintBlock(hints: readonly string[]): string | undefined {
  const lines = hints.map(hint => sanitizeHintText(hint)).filter(line => line.length > 0)
  if (lines.length === 0) return undefined
  return ['<gateway_hint>', ...lines.map(line => `- ${line}`), '</gateway_hint>'].join('\n')
}
