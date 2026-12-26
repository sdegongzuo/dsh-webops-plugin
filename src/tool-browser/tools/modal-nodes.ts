import type { BrowserRuntime } from '../../browser/index.ts'
import type { BrowserCaller } from '../../browser/types.ts'

// 同一批只取一次根节点，避免 getDocument 重置前端编号。根失效时停止，不跨文档比较。
export function modalReader(browser: BrowserRuntime, sessionId: string, caller: BrowserCaller | undefined, signal?: AbortSignal) {
  let root: number | undefined
  return async (): Promise<number | undefined> => {
    const send = (method: string, params: Record<string, unknown>) => browser.execute({ sessionId, method, params, timeoutMs: 3000 }, caller, signal)
    if (root === undefined) {
      const doc = await send('DOM.getDocument', { depth: 0 })
      root = (doc.result as { root?: { nodeId?: number } } | undefined)?.root?.nodeId
    }
    if (!root) return undefined
    const matches = await send('DOM.querySelector', { nodeId: root, selector: 'dialog[open], [aria-modal="true"]' })
    const id = (matches.result as { nodeId?: number } | undefined)?.nodeId
    return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? id : undefined
  }
}

export async function targetInsideModal(browser: BrowserRuntime, sessionId: string, ref: unknown, caller: BrowserCaller | undefined, signal?: AbortSignal): Promise<boolean> {
  if (typeof ref !== 'string' || !ref) return false
  const result = await browser.execute({ sessionId, method: 'Runtime.evaluate', ref, timeoutMs: 3000,
    elementFunction: `function(){ const modals = document.querySelectorAll('dialog[open], [aria-modal="true"]'); return modals.length === 1 && modals[0].contains(this) }`,
  }, caller, signal)
  return result.value === true
}
