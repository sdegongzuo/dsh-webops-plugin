import { BrowserError, type BrowserMutationResult } from '../browser/types.ts'
import { sameDocumentIdentity } from './dirty.ts'
import type { CdpConnection } from './protocol.ts'
import {
  type SessionState,
  type FrameTreeResult,
  noteDocumentChange,
  type PageMeta,
  type EvaluateResult,
  type NavigateResult,
} from './provider-session.ts'
import { pollUntil } from './polling.ts'
import {
  MUTATION_NAVIGATION_POLL_MS,
  MUTATION_NAVIGATION_SETTLE_MS,
  type ResolvedConfig,
} from './provider-config.ts'
import { readNavigationState } from './provider-helpers.ts'

export class PageNavigation {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs' | 'navigationTimeoutMs'>,
  ) {}


  async readMainLoaderId(
    session: SessionState,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const tree = await session.connection.send<FrameTreeResult>(
        'Page.getFrameTree',
        {},
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const loaderId = tree.frameTree?.frame?.loaderId
      return typeof loaderId === 'string' && loaderId.length > 0 ? loaderId : undefined
    } catch (error: unknown) {
      if (error instanceof BrowserError
        && (error.code === 'BROWSER_DEBUGGER_DETACHED' || error.code === 'BROWSER_CONNECTION_LOST')) {
        throw error
      }
      return undefined
    }
  }

  async settleMutation(
    session: SessionState,
    action: BrowserMutationResult['action'],
    beforeUrl: string,
    awaitNavigation: boolean,
    signal?: AbortSignal,
  ): Promise<BrowserMutationResult> {
    const navigated = await this.detectNavigation(session, beforeUrl, awaitNavigation, signal)
    const changed = session.dirty.report()
    return {
      kind: 'mutation',
      sessionId: session.targetId,
      action,
      epoch: session.refs.currentEpoch,
      url: session.url,
      title: session.title,
      navigated,
      ...changed !== undefined ? { pageChanged: changed } : {},
    }
  }

  async detectNavigation(
    session: SessionState,
    beforeUrl: string,
    awaitNavigation: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let navigated = false
    let settled = false
    await pollUntil(
      async () => {
        const meta = await this.readPageMeta(session.connection, signal)
        if (meta !== undefined) {
          if (meta.url !== '' && meta.url !== beforeUrl) {
            if (sameDocumentIdentity(meta.url, beforeUrl)) {
              session.dirty.noteAddressDrift(beforeUrl, meta.url)
              settled = true
            } else {
              session.refs.invalidate()
              navigated = true
              noteDocumentChange(session)
            }
          }
          session.url = meta.url
          session.title = meta.title
        }
        return navigated || settled
      },
      { timeoutMs: awaitNavigation ? MUTATION_NAVIGATION_POLL_MS : 0, signal },
    )
    if (navigated && awaitNavigation) await this.settleDocument(session, signal)
    return navigated
  }

  async settleDocument(session: SessionState, signal?: AbortSignal): Promise<void> {
    await pollUntil(
      async () => {
        const meta = await this.readPageMeta(session.connection, signal)
        if (meta !== undefined) {
          session.url = meta.url
          session.title = meta.title
          if (meta.title.length > 0) return true
        }
        return await this.documentComplete(session.connection, signal)
      },
      { timeoutMs: MUTATION_NAVIGATION_SETTLE_MS, signal },
    )
  }

  async readPageMeta(connection: CdpConnection, signal?: AbortSignal): Promise<PageMeta | undefined> {
    try {
      const evaluated = await connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: '({ url: location.href, title: document.title })', returnByValue: true },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const value = evaluated.result?.value
      if (typeof value !== 'object' || value === null) return undefined
      const { url, title } = value as Record<string, unknown>
      return {
        url: typeof url === 'string' ? url : '',
        title: typeof title === 'string' ? title : '',
      }
    } catch (error: unknown) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      return undefined
    }
  }

  async navigateTo(
    connection: CdpConnection,
    url: string,
    previousUrl: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (url !== 'about:blank') {
      const navigate = (): Promise<NavigateResult> => connection.send<NavigateResult>(
        'Page.navigate',
        { url },
        { signal, timeoutMs: this.config.commandTimeoutMs },
      )
      const transientNetwork = (errorText: string): boolean => /ERR_(?:NETWORK_CHANGED|INTERNET_DISCONNECTED)/i.test(errorText)
      let result: NavigateResult | undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        try { result = await navigate() }
        catch (error: unknown) {
          if (signal?.aborted || !(error instanceof BrowserError) || error.code !== 'BROWSER_CDP_COMMAND_TIMEOUT') throw error
          await connection.send('Page.stopLoading', {}, { timeoutMs: Math.min(this.config.commandTimeoutMs, 2_000) }).catch(() => undefined)
          return false
        }
        if (result.errorText === undefined || !transientNetwork(result.errorText) || attempt === 1) break
        signal?.throwIfAborted()
      }
      if (result === undefined) return false
      if (result.errorText !== undefined && result.errorText.length > 0) {
        const deterministicUnreachable = /ERR_(?:CONNECTION_REFUSED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|CONNECTION_RESET)/i.test(result.errorText)
        if (deterministicUnreachable) {
          throw new BrowserError(
            `navigation to ${url} failed: ${result.errorText} (host refused or unreachable; do not loop retrying this URL)`,
            'BROWSER_NAVIGATION_FAILED',
            { actionSent: 'false', retry: 'never' },
          )
        }
        if (transientNetwork(result.errorText)) {
          throw new BrowserError(
            `navigation to ${url} failed after one automatic retry: ${result.errorText} (transient network change; the page may have changed — re-observe before retrying)`,
            'BROWSER_NAVIGATION_FAILED',
          )
        }
        throw new BrowserError(`navigation to ${url} failed: ${result.errorText}`, 'BROWSER_NAVIGATION_FAILED')
      }
      const sameDoc = !result.loaderId && isSameDocumentNavigation(url, previousUrl)
      return this.waitForNavigation(
        connection,
        previousUrl,
        signal,
        this.config.navigationTimeoutMs,
        url === previousUrl ? result.loaderId : undefined,
        sameDoc ? url : undefined,
      )
    }
    return this.waitForDocument(connection, signal, this.config.navigationTimeoutMs)
  }

  async waitForNavigation(
    connection: CdpConnection,
    previousUrl: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    loaderId?: string,
    sameDocumentTarget?: string,
  ): Promise<boolean> {
    return await pollUntil(
      () => this.navigationSettled(connection, previousUrl, signal, loaderId, sameDocumentTarget),
      { timeoutMs, signal },
    )
  }

  private async navigationSettled(
    connection: CdpConnection,
    previousUrl: string,
    signal?: AbortSignal,
    loaderId?: string,
    sameDocumentTarget?: string,
  ): Promise<boolean> {
    try {
      if (loaderId) {
        const tree = await connection.send<FrameTreeResult>('Page.getFrameTree', {}, {
          signal, timeoutMs: this.config.commandTimeoutMs,
        })
        if (tree.frameTree?.frame?.loaderId !== loaderId) return false
      }
      const evaluated = await connection.send<EvaluateResult>(
        'Runtime.evaluate',
        {
          expression: 'JSON.stringify({ ready: document.readyState === "complete", href: String(location.href) })',
          returnByValue: true,
        },
        { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, 5_000) },
      )
      const state = readNavigationState(evaluated.result?.value)
      if (state === undefined || !state.ready) return false
      if (loaderId) return true
      // CDP 同文档 hash/同 URL 导航不产生新 loaderId；文档已就绪且地址匹配目标即视为收敛
      if (sameDocumentTarget !== undefined) return urlsMatchSameDocument(state.href, sameDocumentTarget)
      return previousUrl === 'about:blank' ? state.href !== 'about:blank' : state.href !== previousUrl
    } catch (error: unknown) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      return false
    }
  }

  async waitForDocument(
    connection: CdpConnection,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<boolean> {
    return await pollUntil(
      () => this.documentComplete(connection, signal),
      { timeoutMs, signal },
    )
  }

  private async documentComplete(connection: CdpConnection, signal?: AbortSignal): Promise<boolean> {
    try {
      const evaluated = await connection.send<EvaluateResult>(
        'Runtime.evaluate',
        { expression: "document.readyState === 'complete'", returnByValue: true },
        { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, 5_000) },
      )
      return evaluated.result?.value === true
    } catch (error: unknown) {
      if (error instanceof BrowserError && error.code === 'BROWSER_JAVASCRIPT_DIALOG') throw error
      return false
    }
  }

}

function normalizeUrlParts(raw: string): { base: string; href: string } | undefined {
  try {
    const parsed = new URL(raw)
    const href = parsed.href
    parsed.hash = ''
    return { base: parsed.href, href }
  } catch {
    return undefined
  }
}

function isSameDocumentNavigation(target: string, previous: string): boolean {
  if (!target || !previous || target === 'about:blank' || previous === 'about:blank') return false
  const t = normalizeUrlParts(target)
  const p = normalizeUrlParts(previous)
  if (!t || !p) return target === previous
  return t.base === p.base
}

function urlsMatchSameDocument(currentHref: string, target: string): boolean {
  if (currentHref === target) return true
  const c = normalizeUrlParts(currentHref)
  const t = normalizeUrlParts(target)
  return Boolean(c && t && c.href === t.href)
}
