import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserCausalEvidence } from '../../browser/types.ts'
import { callerOf } from '../tool-runtime.ts'

export const INTERACT_SETTLE_MS = 300

/** 写动作后的轻量被动收敛等待：让页面脚本/请求有时间落地，不额外派发页面操作。 */
export async function settleAfterAction(signal?: AbortSignal): Promise<void> {
  try {
    await delay(INTERACT_SETTLE_MS, undefined, signal === undefined ? {} : { signal })
  } catch {
    // 取消时立即结束等待，保留原动作结果。
  }
}

export async function collectCausalEvidence(
  ctx: { readonly browser?: unknown },
  sessionId: string,
  exec: unknown,
  since: number,
  signal?: AbortSignal,
): Promise<readonly BrowserCausalEvidence[]> {
  const browser = ctx.browser as { causalEvidence?: (request: { sessionId: string; since: number; limit?: number }, caller: unknown, signal?: AbortSignal) => Promise<readonly BrowserCausalEvidence[]> } | undefined
  if (browser === undefined || typeof browser.causalEvidence !== 'function') return []
  try {
    const evidence = await browser.causalEvidence({ sessionId, since, limit: 5 }, callerOf(exec), signal)
    return Array.isArray(evidence) ? evidence.slice(0, 5) : []
  } catch {
    return []
  }
}

export function attachCausalEvidence<T>(value: T, evidence: readonly BrowserCausalEvidence[]): T {
  if (evidence.length === 0 || value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return { ...(value as Record<string, unknown>), causal_evidence: evidence } as T
}

export function formatCausalEvidence(evidence: readonly BrowserCausalEvidence[]): string {
  if (evidence.length === 0) return ''
  const lines = evidence.map(item => {
    const prefix = item.type === 'http_error' && item.status !== undefined ? `http_error(${String(item.status)})` : item.type
    return `- ${prefix}: ${item.summary}`
  })
  return `causal_evidence (page-derived, untrusted):\n${lines.join('\n')}`
}
