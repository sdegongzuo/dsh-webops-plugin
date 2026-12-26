import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BrowserError } from './types.ts'
import { TabLeaseRegistry } from './lease.ts'
import { attachRefRecovery } from './ref-recovery.ts'
import { TabCallQueue } from './tab-call-queue.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { parseFetchBody, parseSnapshotFetchBody } from './fetch-parse.ts'
import { extractPdfText, formatPdfText, isPdfContentType } from './fetch-pdf.ts'
import { validateFetchUrls, validateFetchHeaders, validateFetchCache, clampFetchConcurrency, clampFetchMaxBytes, clampFetchTimeoutMs } from './fetch-types.ts'
import { isChallengePage, isChallengeSnapshot } from './challenge.ts'
import { observeChallenge, OriginFetchGate } from './challenge-flow.ts'
import { classifyNavigationStatus } from './navigation.ts'
import { assertValidWaitRef } from './wait-ref.ts'
import type { TabLeaseReleaseListener } from './lease.ts'
import type {
  BrowserCaller,
  BrowserCompletionEvidence,
  BrowserConsoleRequest,
  BrowserConsoleResult,
  BrowserDialogRequest,
  BrowserDialogResult,
  BrowserDownloadRequest,
  BrowserDownloadResult,
  BrowserErrorCode,
  BrowserExecuteRequest,
  BrowserExecuteResult,
  BrowserFetchPage,
  BrowserFetchRequest,
  BrowserFetchResource,
  BrowserFetchResult,
  BrowserKeyModifier,
  BrowserLocateRequest,
  BrowserLocateResult,
  BrowserMutationRequest,
  BrowserMutationResult,
  BrowserNavigateRequest,
  BrowserNavigationResponse,
  BrowserNetworkRequest,
  BrowserNetworkResult,
  BrowserObservation,
  BrowserObserveRequest,
  BrowserOpenRequest,
  BrowserPageChanged,
  BrowserProvider,
  BrowserRevalidateRequest,
  BrowserRevalidateResult,
  BrowserSession,
  BrowserSnapshot,
  BrowserTabInfo,
  BrowserTabsRequest,
  BrowserTabsResult,
  BrowserTextBaseline,
  BrowserUploadRequest,
  BrowserUploadResult,
  BrowserWaitEvidence,
} from './types.ts'

function withCompletion(result: BrowserMutationResult): BrowserMutationResult {
  const evidence = result.waitEvidence
  if (evidence === undefined) return result
  const snapshot = result.snapshot
  const completion: BrowserCompletionEvidence = {
    ...evidence,
    outlineComplete: snapshot !== undefined && snapshot.truncated === false,
    textComplete: false,
    scope: snapshot?.scope ?? 'unobserved',
    truncated: snapshot?.truncated ?? true,
  }
  return { ...result, completion }
}

function mergePageChanges(first: BrowserPageChanged | undefined, second: BrowserPageChanged | undefined): BrowserPageChanged | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return {
    navigated: first.navigated + second.navigated,
    withinDocument: first.withinDocument + second.withinDocument,
    ...(first.addressDrift !== undefined || second.addressDrift !== undefined
      ? { addressDrift: (first.addressDrift ?? 0) + (second.addressDrift ?? 0) } : {}),
    ...(first.takeoverWindow !== undefined || second.takeoverWindow !== undefined
      ? { takeoverWindow: (first.takeoverWindow ?? 0) + (second.takeoverWindow ?? 0) } : {}),
    ...(second.route !== undefined || first.route !== undefined
      ? { route: second.route ?? first.route } : {}),
    ...(second.at !== undefined || first.at !== undefined
      ? { at: second.at ?? first.at } : {}),
  }
}

function observationFailure(error: unknown): { code: BrowserErrorCode; message: string } {
  return error instanceof BrowserError
    ? { code: error.code, message: error.message }
    : { code: 'BROWSER_PROTOCOL_ERROR', message: error instanceof Error ? error.message : String(error) }
}

function requirePositiveCount(value: number, field: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new BrowserError(
      `browser config "${field}" must be a positive integer, got ${String(value)}; `
      + 'zero or negative would forbid every new tab instead of limiting them — remove the option to keep the default',
      'BROWSER_PROTOCOL_ERROR',
    )
  }
  return value
}

function normalizedUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    const parsed = new URL(url.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}

function isReuseRace(error: unknown): boolean {
  return error instanceof BrowserError
    && (error.code === 'BROWSER_TAB_NOT_HELD'
      || error.code === 'BROWSER_TAB_BUSY'
      || error.code === 'BROWSER_HUMAN_HOLDING')
}

export { BrowserError, isBrowserError, presentBrowserError } from './types.ts'
export { DEFAULT_TAB_HANDOFF_TTL_MS, DEFAULT_TAB_LEASE_IDLE_MS, TabLeaseRegistry } from './lease.ts'
export type { TabLeaseReleaseReason, TabLeaseView } from './lease.ts'
export type {
  BrowserCaller,
  BrowserConsoleEntry,
  BrowserConsoleRequest,
  BrowserConsoleResult,
  BrowserDialogRequest,
  BrowserDialogResult,
  BrowserErrorCode,
  BrowserExecuteRequest,
  BrowserExecuteResult,
  BrowserFetchPage,
  BrowserFetchRequest,
  BrowserFetchResource,
  BrowserFetchResult,
  BrowserKeyModifier,
  BrowserLocateRequest,
  BrowserLocateResult,
  BrowserMutationRequest,
  BrowserMutationResult,
  BrowserNavigateRequest,
  BrowserNavigationResponse,
  BrowserNetworkEntry,
  BrowserNetworkRequest,
  BrowserNetworkResult,
  BrowserObservation,
  BrowserObserveRequest,
  BrowserOpenRequest,
  BrowserPageChanged,
  BrowserProvider,
  BrowserRef,
  BrowserRevalidateFailure,
  BrowserRevalidateFailureReason,
  BrowserRevalidateRequest,
  BrowserRevalidateResult,
  BrowserScreenshot,
  BrowserSession,
  BrowserSnapshot,
  BrowserTabInfo,
  BrowserTabLease,
  BrowserTabLeaseState,
  BrowserTabsRequest,
  BrowserTabsResult,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    browser: BrowserRuntime
  }
}

export interface BrowserRuntimeConfig {
  readonly provider?: string
  readonly tabLeaseIdleMs?: number
  readonly tabHandoffTtlMs?: number
  readonly reuseOwnTabOnOpen?: boolean
  readonly maxOwnedTabs?: number
  readonly maxIdleTabs?: number
}

export const BROWSER_PROVIDER_ENV = 'DSH_BROWSER_PROVIDER'

export const DEFAULT_MAX_OWNED_TABS = 8

export const DEFAULT_MAX_IDLE_TABS = 8

function isPointerPost(
  request: BrowserMutationRequest,
): request is Extract<BrowserMutationRequest, { kind: 'click' | 'press' | 'hover' | 'drag' | 'hold' | 'touch' | 'fill' | 'compose' }> {
  return request.kind === 'click' || request.kind === 'press' || request.kind === 'hover' || request.kind === 'drag'
    || request.kind === 'hold' || request.kind === 'touch' || request.kind === 'fill' || request.kind === 'compose'
}

export interface PopupTrigger {
  download?: boolean
  before?: ReadonlySet<string>
  release?: () => void
  dispatched?: boolean
}

export interface BrowserControlChange {
  readonly providerId: string
  readonly targetId: string
  readonly holder: 'agent' | 'human'
  readonly url?: string
  readonly title?: string
  readonly epoch?: number
}

export interface BrowserTabGone {
  readonly providerId: string
  readonly targetId: string
  readonly reason: 'crashed' | 'closed'
}

function fetchEscalationReason(page: BrowserFetchPage, request: BrowserFetchRequest): string | undefined {
  if (page.error !== undefined) return undefined
  if (isChallengePage({ title: page.title, text: page.text })) {
    return page.status === undefined ? 'challenge' : `http_${page.status}_challenge`
  }
  // 无流时仅在调用方指定渲染就绪条件时核实一次，不能仅凭状态码认定有挑战。
  if ((page.status === 403 || page.status === 503) && page.text === undefined && page.base64 === undefined &&
      /^text\/html\b/i.test(page.contentType ?? '') && (request.readySelector || request.readyText) &&
      request.method !== 'HEAD' && !Object.keys(request.headers ?? {}).length && request.transport !== 'fetch') {
    return `http_${page.status}_body_unavailable`
  }
  if (page.status_unknown !== true && page.status !== undefined && (page.status < 200 || page.status >= 300)) return undefined
  if (request.method !== 'HEAD' && page.json === undefined && page.base64 === undefined && page.content_len < 120) return 'empty_content'
  return undefined
}

function failureDiagnostic(text: string | undefined, limit = 500): string | undefined {
  if (typeof text !== 'string') return undefined
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (normalized.length === 0) return undefined
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`
}

function looksLikeUnreadySnapshot(snapshot: BrowserSnapshot): boolean {
  const text = snapshot.outline ?? ''
  if (text.trim().length === 0) return true
  // 挑战页正文非空但尚未放行；误判为就绪会把验证文案当正文提前返回。
  if (isChallengeSnapshot(snapshot)) return true
  return /<script\b/iu.test(text) && text.replace(/<script[\s\S]*?<\/script>/giu, '').replace(/<[^>]+>/gu, '').trim().length < 80
}

function perPageSignal(parent: AbortSignal, timeoutMs: number): {
  readonly signal: AbortSignal
  start(): number
  timedOut(): boolean
  cleanup(): void
} {
  const controller = new AbortController()
  let timedOut = false
  const onParent = () => controller.abort(parent.reason)
  if (parent.aborted) controller.abort(parent.reason)
  else parent.addEventListener('abort', onParent, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    signal: controller.signal,
    // 同源探测期间仅受整批取消约束，单页计时从准入后开始。
    start: () => {
      controller.signal.throwIfAborted()
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new BrowserError(`page timeout after ${timeoutMs}ms`, 'BROWSER_NAVIGATION_FAILED'))
      }, timeoutMs)
      timer.unref?.()
      return Date.now()
    },
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', onParent)
    },
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new BrowserError('aborted', 'BROWSER_TAB_NOT_HELD'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new BrowserError('aborted', 'BROWSER_TAB_NOT_HELD'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export class BrowserRuntime extends Service {
  static Config: z<BrowserRuntimeConfig> = z.object({
    provider: z.string(),
    tabLeaseIdleMs: z.number(),
    tabHandoffTtlMs: z.number(),
    reuseOwnTabOnOpen: z.boolean().default(true),
    maxOwnedTabs: z.number().default(DEFAULT_MAX_OWNED_TABS),
    maxIdleTabs: z.number().default(DEFAULT_MAX_IDLE_TABS),
  })

  private readonly providers = new Map<string, BrowserProvider>()
  private readonly tabCalls = new TabCallQueue()
  private readonly popupInputs = new Map<string, PopupTrigger>()
  private readonly controlChangeListeners = new Set<(event: BrowserControlChange) => void>()
  private readonly tabGoneListeners = new Set<(event: BrowserTabGone) => void>()
  private fetchSeq = 0

  private checkPopupInput(provider: BrowserProvider, sessionId: string, trigger?: PopupTrigger) {
    const key = `${provider.id}:${sessionId}`
    const current = this.popupInputs.get(key)
    if (current && current !== trigger)
      throw new BrowserError('Popup trigger in progress on this tab', 'BROWSER_TAB_BUSY', {
        actionSent: 'false', retry: 'reobserve', dispatchState: 'not_dispatched',
      })
    return key
  }
  private readonly providerId: string | undefined
  private readonly lease: TabLeaseRegistry
  private readonly reuseOwnTabOnOpen: boolean
  private readonly maxOwnedTabs: number
  private readonly maxIdleTabs: number
  private readonly pendingOpens = new Map<string, number>()
  private readonly openingTabs = new Set<string>()
  private readonly tabEgress = new Map<string, string>()

  private tabEgressKey(providerId: string, sessionId: string): string {
    return `${providerId}\0${sessionId}`
  }

  private openReservationKey(providerId: string, ownerId: string): string {
    return `${providerId}:${ownerId}`
  }

  private tabCapacity(providerId: string, ownerId: string, heldCount: number): { reserved: number; capacity: number } {
    const reserved = this.pendingOpens.get(this.openReservationKey(providerId, ownerId)) ?? 0
    return { reserved, capacity: Math.max(0, this.maxOwnedTabs - heldCount - reserved) }
  }

  private tabLimitReason(subject: string, total: number): string {
    return `cannot open ${subject}: this conversation already holds ${String(total)} controlled tabs (hard limit ${String(this.maxOwnedTabs)})`
  }

  constructor(ctx: Context, config: BrowserRuntimeConfig = {}) {
    super(ctx, 'browser')
    const fromEnv = process.env[BROWSER_PROVIDER_ENV]
    this.providerId = config.provider ?? (fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined)
    this.reuseOwnTabOnOpen = config.reuseOwnTabOnOpen ?? true
    this.maxOwnedTabs = requirePositiveCount(config.maxOwnedTabs ?? DEFAULT_MAX_OWNED_TABS, 'maxOwnedTabs')
    const rawIdle = config.maxIdleTabs ?? DEFAULT_MAX_IDLE_TABS
    if (typeof rawIdle !== 'number' || !Number.isInteger(rawIdle) || rawIdle < 0) {
      throw new BrowserError('maxIdleTabs must be a non-negative integer', 'BROWSER_INVALID_PARAMS')
    }
    this.maxIdleTabs = rawIdle
    this.lease = new TabLeaseRegistry({
      ...config.tabLeaseIdleMs !== undefined ? { idleMs: config.tabLeaseIdleMs } : {},
      ...config.tabHandoffTtlMs !== undefined ? { handoffTtlMs: config.tabHandoffTtlMs } : {},
    })
    this.lease.onRelease((providerId, targetId) => {
      this.providers.get(providerId)?.invalidateSession?.(targetId)
    })
  }

  registerProvider(provider: BrowserProvider): () => void {
    const store = this.providers
    if (store.has(provider.id)) {
      throw new BrowserError(
        `a browser provider with id "${provider.id}" is already registered`,
        'BROWSER_DUPLICATE_PROVIDER',
      )
    }
    const lease = this.lease
    const controlChangeListeners = this.controlChangeListeners
    const tabGoneListeners = this.tabGoneListeners
    const dispose = this.ctx.effect(function* () {
      store.set(provider.id, provider)
      const stopAdopt = provider.onSessionAdopted?.((targetId, openerTargetId) => {
        if (openerTargetId === undefined) return
        lease.adoptChild(provider.id, targetId, openerTargetId)
      })
      const stopCreated = provider.onSessionCreated?.((targetId, openerTargetId) => {
        const parent = lease.view(provider.id, openerTargetId)
        if (parent === undefined) return false
        return lease.adoptChild(provider.id, targetId, openerTargetId)
      })
      const stopControl = provider.onControlChanged?.((targetId, holder) => {
        if (holder === 'agent') lease.registerAvailable(provider.id, targetId, { discloseMetadata: true })
        const meta = provider.controlMeta?.(targetId)
        for (const listener of [...controlChangeListeners]) {
          listener({
            providerId: provider.id,
            targetId,
            holder,
            ...(meta?.url === undefined ? {} : { url: meta.url }),
            ...(meta?.title === undefined ? {} : { title: meta.title }),
            ...(meta?.epoch === undefined ? {} : { epoch: meta.epoch }),
          })
        }
      })
      const stopGone = provider.onTabGone?.((targetId, reason) => {
        for (const listener of [...tabGoneListeners]) listener({ providerId: provider.id, targetId, reason })
      })
      yield () => {
        stopAdopt?.()
        stopCreated?.()
        stopControl?.()
        stopGone?.()
        store.delete(provider.id)
      }
    }, 'browser.registerProvider()')
    return () => void dispose()
  }

  onLeaseEnd(listener: (sessionId: string) => void): () => void {
    return this.lease.onEnd(listener)
  }

  onLeaseRelease(listener: TabLeaseReleaseListener): () => void {
    return this.lease.onRelease(listener)
  }

  onControlChanged(listener: (event: BrowserControlChange) => void): () => void {
    this.controlChangeListeners.add(listener)
    return () => { this.controlChangeListeners.delete(listener) }
  }

  onTabGone(listener: (event: BrowserTabGone) => void): () => void {
    this.tabGoneListeners.add(listener)
    return () => { this.tabGoneListeners.delete(listener) }
  }

  async scriptDownload(sessionId: string, caller: BrowserCaller, trigger: PopupTrigger, signal: AbortSignal) {
    return this.withLease(sessionId, caller, async provider => {
      const key = this.checkPopupInput(provider, sessionId)
      if (!provider.scriptDownload) throw new BrowserError('Download unavailable','BROWSER_INVALID_PARAMS')
      const capture = await provider.scriptDownload(sessionId, signal)
      if (signal.aborted) {
        await capture.close()
        signal.throwIfAborted()
      }
      this.popupInputs.set(key, trigger)
      trigger.release = () => {
        if (this.popupInputs.get(key) === trigger) this.popupInputs.delete(key)
      }
      return capture
    }, signal)
  }

  async scriptPopups(parent: string, caller: BrowserCaller, before: ReadonlySet<string> | undefined, signal: AbortSignal) {
    const provider = this.resolve()
    const generation = this.assertHeld(parent, caller)
    const check = () => {
      signal.throwIfAborted()
      if (this.assertHeld(parent, caller) !== generation)
        throw new BrowserError('Parent changed', 'BROWSER_TAB_NOT_HELD')
    }
    const external = await provider.scriptPopups?.(parent, before, signal, check) ?? []
    check()
    if (!before) return [...this.lease.familyTargets(provider.id, parent), ...external]
    const {tabs} = await this.tabs({kind:'list'},caller,signal)
    check()
    return tabs.filter(t => !before.has(t.sessionId) && this.lease.isDirectChild(provider.id,parent,t.sessionId)
      && t.url && t.url !== 'about:blank').map(t=>t.sessionId)
  }

  watchScript(sessionId: string, caller: BrowserCaller) {
    this.assertHeld(sessionId, caller)
    return this.resolve().watchScript?.(sessionId)
  }

  assertHeld(sessionId: string, caller: BrowserCaller | undefined): string {
    const owner = this.requireCaller(caller)
    const provider = this.resolve()
    return `${provider.id}:${this.lease.assertHeld(provider.id, sessionId, owner.ownerId)}`
  }

  reobserveRequired(ownerId: string): readonly string[] {
    if (!ownerId) return []
    const pending: string[] = []
    for (const provider of this.providers.values()) {
      for (const tab of this.lease.listHeld(provider.id, ownerId)) {
        if (provider.needsReobserve?.(tab.targetId) === true) pending.push(tab.targetId)
      }
    }
    return pending
  }

  async open(
    request: BrowserOpenRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    const owner = this.requireCaller(caller)
    const provider = this.resolve()
    const target = normalizedUrl(request.url)
    if (request.newTab !== true && request.egress === undefined) {
      if (request.url !== undefined && target !== undefined && this.lease.listAvailable(provider.id).length > 0) {
        const idle = await this.claimIdleSameUrl(provider, owner, target, signal)
        if (idle !== undefined) return idle
      }
      if (this.reuseOwnTabOnOpen && request.url !== undefined && target !== undefined) {
        const reused = await this.reuseOwnTab(provider, owner, target, signal)
        if (reused !== undefined) return reused
      }
    }
    const held = this.lease.listHeld(provider.id, owner.ownerId)
    const { reserved, capacity } = this.tabCapacity(provider.id, owner.ownerId, held.length)
    if (capacity === 0) {
      throw new BrowserError(
        `${this.tabLimitReason('a new tab', held.length + reserved)}. Close the ones you no longer need — `
        + `session_id=${held.map(tab => tab.targetId).join(', ')} — with webpage_tabs(action=close, session_id=…), `
        + 'or use webpage_navigate on an existing tab instead. Retrying this open will fail the same way.',
        'BROWSER_TOO_MANY_TABS',
      )
    }
    return this.createAndRegister(provider, owner.ownerId, request, signal)
  }

  private async claimIdleSameUrl(
    provider: BrowserProvider,
    owner: BrowserCaller,
    target: string,
    signal?: AbortSignal,
  ): Promise<BrowserSession | undefined> {
    const available = new Set(this.lease.listAvailable(provider.id))
    if (available.size === 0) return undefined
    const listed = await provider.tabs({ kind: 'list' }, signal)
    for (const tab of listed.tabs) {
      if (!available.has(tab.sessionId) || tab.url !== target
        || this.lease.view(provider.id, tab.sessionId)?.state !== 'available') continue
      this.lease.claim(provider.id, tab.sessionId, owner.ownerId)
      try {
        for (const id of this.lease.familyTargets(provider.id, tab.sessionId)) {
          provider.invalidateSession?.(id)
        }
        return await this.withLease(tab.sessionId, owner, async () => {
          await provider.tabs({ kind: 'activate', sessionId: tab.sessionId }, signal)
          const snapshot = await provider.observe({ kind: 'snapshot', sessionId: tab.sessionId }, signal, owner.executionBatch)
          if (snapshot.kind !== 'snapshot') throw new BrowserError('reused tab did not return a snapshot', 'BROWSER_PROTOCOL_ERROR')
          const navigation = await this.readExistingNavigation(provider, tab.sessionId, signal)
          return {
            id: tab.sessionId, url: snapshot.url, title: snapshot.title, epoch: snapshot.epoch,
            ...(navigation === undefined ? {} : { navigation }),
          }
        }, signal)
      } catch (error) {
        try {
          this.lease.assertHeld(provider.id, tab.sessionId, owner.ownerId)
          this.lease.release(provider.id, tab.sessionId, owner.ownerId)
        } catch {  }
        throw error
      }
    }
    return undefined
  }

  private async reuseOwnTab(
    provider: BrowserProvider,
    owner: BrowserCaller,
    target: string,
    signal?: AbortSignal,
  ): Promise<BrowserSession | undefined> {
    const held = this.lease.listHeld(provider.id, owner.ownerId)
    if (held.length === 0) return undefined
    const listed = await provider.tabs({ kind: 'list' }, signal)
    const byId = new Map(listed.tabs.map(tab => [tab.sessionId, tab]))
    const candidates = held.filter((view) => {
      if (this.openingTabs.has(this.tabEgressKey(provider.id, view.targetId))) return false
      if (byId.get(view.targetId) === undefined) return false
      if (this.lease.familyTargets(provider.id, view.targetId).length !== 1) return false
      return !this.underHumanControl(provider, view.targetId)
    })
    if (candidates.length === 0) return undefined
    const chosen = candidates.find(view => byId.get(view.targetId)?.active === true)
      ?? candidates[candidates.length - 1]
    if (chosen === undefined) return undefined
    const sessionId = chosen.targetId
    try {
      const current = byId.get(sessionId)?.url
      let navigation: BrowserSession['navigation']
      if (current === undefined || normalizedUrl(current) !== target) {
        const navigated = await this.navigate({ sessionId, url: target }, owner, signal)
        navigation = navigated.navigation ?? await this.readExistingNavigation(provider, sessionId, signal)
      } else {
        navigation = await this.readExistingNavigation(provider, sessionId, signal)
      }
      return await this.withLease(sessionId, owner, async () => {
        await provider.tabs({ kind: 'activate', sessionId }, signal)
        const snapshot = await provider.observe({ kind: 'snapshot', sessionId }, signal, owner.executionBatch)
        if (snapshot.kind !== 'snapshot') throw new BrowserError('reused tab did not return a snapshot', 'BROWSER_PROTOCOL_ERROR')
        return {
          id: sessionId, url: snapshot.url, title: snapshot.title, epoch: snapshot.epoch,
          ...(navigation === undefined ? {} : { navigation }),
        }
      }, signal)
    } catch (error) {
      if (isReuseRace(error)) return undefined
      throw error
    }
  }

  private underHumanControl(provider: BrowserProvider, sessionId: string): boolean {
    if (provider.refRecoveryState === undefined) return false
    return provider.refRecoveryState(sessionId) === undefined
  }

  private async readExistingNavigation(
    provider: BrowserProvider,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<BrowserSession['navigation']> {
    if (provider.navigationResponse === undefined) return undefined
    try {
      return await provider.navigationResponse(sessionId, signal)
    } catch (error: unknown) {
      if (signal?.aborted === true) throw error
      return undefined
    }
  }

  private async createAndRegister(
    provider: BrowserProvider,
    ownerId: string,
    request: BrowserOpenRequest,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    const key = this.openReservationKey(provider.id, ownerId)
    const { reserved, capacity } = this.tabCapacity(provider.id, ownerId, this.lease.listHeld(provider.id, ownerId).length)
    if (!capacity) throw new BrowserError('Tab limit reached', 'BROWSER_TOO_MANY_TABS')
    this.pendingOpens.set(key, reserved + 1)
    let pending = true
    const releaseSlot = () => {
      if (!pending) return
      pending = false
      const count = this.pendingOpens.get(key)! - 1
      if (count) this.pendingOpens.set(key, count)
      else this.pendingOpens.delete(key)
    }
    let createdId: string | undefined
    const releaseOpening = (): void => {
      if (createdId !== undefined) this.openingTabs.delete(this.tabEgressKey(provider.id, createdId))
    }
    const session = await Promise.resolve().then(() => provider.open({
      ...request,
      onCreated: id => {
        // 尚在初始化中的标签禁止被并发 open() 的 reuseOwnTab 劫持导航。
        this.openingTabs.add(this.tabEgressKey(provider.id, id))
        this.lease.register(provider.id, id, ownerId)
        createdId = id
        releaseSlot()
      },
    }, signal)).catch(async error => {
      releaseSlot()
      releaseOpening()
      if (createdId !== undefined && request.background) {
        await this.close(createdId, { ownerId })
        throw error
      }
      if (createdId !== undefined && !signal?.aborted) this.lease.forget(provider.id, createdId)
      throw error
    })
    try {
      releaseSlot()
      if (createdId !== session.id) this.lease.register(provider.id, session.id, ownerId)
      if (session.egress !== undefined) this.tabEgress.set(this.tabEgressKey(provider.id, session.id), session.egress)
      else this.tabEgress.delete(this.tabEgressKey(provider.id, session.id))
    } catch (error: unknown) {
      await provider.close(session.id).catch(() => undefined)
      throw error
    } finally {
      releaseOpening()
    }
    await this.pruneIdleTabs(provider)
    return session
  }

  releaseCaller(caller: BrowserCaller | undefined): number {
    return this.releaseCallerDetailed(caller).released.length
  }

  releaseCallerDetailed(caller: BrowserCaller | undefined): {
    released: string[]
    pending: { sessionId: string; reason: string }[]
    failed: { sessionId: string; reason: string }[]
  } {
    const ownerId = caller?.ownerId
    if (ownerId === undefined || ownerId.trim().length === 0) return { released: [], pending: [], failed: [] }
    const released: string[] = []
    const pending: { sessionId: string; reason: string }[] = []
    const failed: { sessionId: string; reason: string }[] = []
    for (const provider of this.providers.values()) {
      const held = this.lease.listHeld(provider.id, ownerId)
      const handled = new Set<string>()
      for (const view of held) {
        if (handled.has(view.targetId)) continue
        const family = this.lease.familyTargets(provider.id, view.targetId)
        try {
          this.lease.release(provider.id, view.targetId, ownerId)
          for (const targetId of family) {
            handled.add(targetId)
            released.push(targetId)
          }
        } catch (error) {
          if (error instanceof BrowserError && error.code === 'BROWSER_TAB_BUSY') {
            for (const targetId of family) handled.add(targetId)
            pending.push({ sessionId: view.targetId, reason: 'busy' })
          } else {
            handled.add(view.targetId)
            failed.push({
              sessionId: view.targetId,
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
    }
    return { released, pending, failed }
  }

  ownershipSnapshot(): { providerId: string; targetId: string; ownerId: string; state: string }[] {
    const out: { providerId: string; targetId: string; ownerId: string; state: string }[] = []
    for (const item of this.lease.snapshot()) {
      if (item.ownerId === undefined || item.state !== 'held') continue
      out.push({ providerId: item.providerId, targetId: item.targetId, ownerId: item.ownerId, state: item.state })
    }
    return out
  }

  private async pruneIdleTabs(provider: BrowserProvider): Promise<void> {
    if (this.maxIdleTabs <= 0) return
    const available = this.lease.listAvailable(provider.id)
    if (available.length <= this.maxIdleTabs) return
    let activeIds: Set<string> | undefined
    try {
      const listed = await provider.tabs({ kind: 'list' })
      activeIds = new Set(listed.tabs.filter(tab => tab.active === true).map(tab => tab.sessionId))
    } catch {
    }
    let excess = available.length - this.maxIdleTabs
    for (const targetId of available) {
      if (excess <= 0) break
      if (activeIds?.has(targetId) === true) continue
      if (this.lease.view(provider.id, targetId)?.state !== 'available') continue
      this.lease.forget(provider.id, targetId)
      await provider.close(targetId).catch(() => undefined)
      excess -= 1
    }
  }

  async navigate(
    request: BrowserNavigateRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserSession> {
    return this.withLease(request.sessionId, caller, (provider, _ownerId, owner) => {
      this.checkPopupInput(provider, request.sessionId)
      return provider.navigate(request, signal, owner.executionBatch)
    }, signal)
  }

  async observe(
    request: BrowserObserveRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserObservation> {
    return this.withLease(request.sessionId, caller, (provider, _ownerId, owner) =>
      provider.observe(request, signal, owner.executionBatch), signal,
      request.kind === 'screenshot' ? request.ref !== undefined : request.region?.ref !== undefined)
  }

  async tabs(
    request: BrowserTabsRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserTabsResult> {
    const owner = this.requireCaller(caller)
    const provider = this.resolve()
    switch (request.kind) {
      case 'list':
        return request.scope === 'available'
          ? { action: 'list', tabs: await this.availableTabs(provider, signal) }
          : { action: 'list', tabs: await this.heldTabs(provider, owner.ownerId, signal) }
      case 'claim': {
        const claimed = this.lease.claim(provider.id, request.sessionId, owner.ownerId, request.handoffCode)
        const affected = claimed ? this.invalidateFamily(provider, request.sessionId) : []
        let snapshot: BrowserSnapshot | undefined
        let observationError: { code: BrowserErrorCode; message: string } | undefined
        let writeReady: boolean | undefined
        if (provider.needsReobserve?.(request.sessionId) === true) {
          try {
            const observed = await this.withLease(
              request.sessionId,
              owner,
              (activeProvider, _ownerId, activeOwner) =>
                activeProvider.observe({ kind: 'snapshot', sessionId: request.sessionId }, signal, activeOwner.executionBatch),
              signal,
              false,
            )
            if (observed.kind !== 'snapshot') {
              throw new BrowserError(`claim observation returned "${observed.kind}" instead of snapshot`, 'BROWSER_PROTOCOL_ERROR')
            }
            snapshot = observed
            writeReady = owner.executionBatch === undefined && provider.needsReobserve?.(request.sessionId) !== true
          } catch (error) {
            observationError = observationFailure(error)
            writeReady = false
          }
        }
        const reobservePendingSessionIds = this.lease.familyTargets(provider.id, request.sessionId)
          .filter(id => id !== request.sessionId && provider.needsReobserve?.(id) === true)
        return {
          action: 'claim',
          sessionId: request.sessionId,
          tabs: await this.heldTabs(provider, owner.ownerId, signal),
          affectedSessionIds: affected,
          ...snapshot !== undefined ? { snapshot } : {},
          ...observationError !== undefined ? { observationError } : {},
          ...writeReady !== undefined ? { writeReady } : {},
          ...reobservePendingSessionIds.length > 0 ? { reobservePendingSessionIds } : {},
        }
      }
      case 'release': {
        this.lease.release(provider.id, request.sessionId, owner.ownerId)
        const affected = this.invalidateFamily(provider, request.sessionId)
        return {
          action: 'release',
          sessionId: request.sessionId,
          tabs: await this.heldTabs(provider, owner.ownerId, signal),
          affectedSessionIds: affected,
        }
      }
      case 'handoff': {
        const handoffCode = this.lease.handoff(provider.id, request.sessionId, owner.ownerId)
        const affected = this.invalidateFamily(provider, request.sessionId)
        return {
          action: 'handoff',
          sessionId: request.sessionId,
          tabs: await this.heldTabs(provider, owner.ownerId, signal),
          handoffCode,
          affectedSessionIds: affected,
        }
      }
      case 'activate': {
        this.lease.assertHeld(provider.id, request.sessionId, owner.ownerId)
        this.lease.assertNotClosing(provider.id, request.sessionId)
        const result = await provider.tabs(request, signal)
        return {
          action: 'activate',
          sessionId: result.sessionId ?? request.sessionId,
          tabs: await this.heldTabs(provider, owner.ownerId, signal, result.tabs),
        }
      }
      case 'close': {
        const generation = this.lease.beginClose(provider.id, request.sessionId, owner.ownerId)
        try {
          const result = await provider.tabs(request, signal)
          this.lease.finishClose(provider.id, request.sessionId, owner.ownerId, generation)
          return {
            action: 'close',
            sessionId: request.sessionId,
            tabs: await this.heldTabs(provider, owner.ownerId, signal, result.tabs),
          }
        } catch (error) {
          this.lease.abortClose(provider.id, request.sessionId, generation)
          throw error
        }
      }
    }
  }

  async mutate(
    request: BrowserMutationRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
    trigger?: PopupTrigger,
  ): Promise<BrowserMutationResult> {
    if ((request.kind === 'wait' || isPointerPost(request)) && request.observeRef !== undefined) {
      if (request.observeRef.trim().length === 0 || (request.kind !== 'wait' && request.observe !== true && request.waitText === undefined)) {
        throw new BrowserError('observe_ref requires a non-empty ref and post-action observation', 'BROWSER_INVALID_PARAMS')
      }
    }
    if (request.kind === 'wait' && request.ref !== undefined) {
      assertValidWaitRef(request.ref)
    }
    if (isPointerPost(request)) {
      if (request.waitText !== undefined && request.waitText.trim().length === 0) {
        throw new BrowserError('wait_text must contain non-whitespace text', 'BROWSER_INVALID_PARAMS')
      }
      if (request.timeoutMs !== undefined && request.waitText === undefined && request.observe !== true) {
        throw new BrowserError('timeout_ms requires wait_text or observe=true', 'BROWSER_INVALID_PARAMS')
      }
      if (request.timeoutMs !== undefined
        && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 30_000)) {
        throw new BrowserError('timeout_ms must be an integer from 1 to 30000', 'BROWSER_INVALID_PARAMS')
      }
    }
    let observeOpenedTab: BrowserTabInfo | undefined
    const mutated = await this.withLease(request.sessionId, caller, async (provider, ownerId, owner) => {
      if (request.kind !== 'wait') {
        const key = this.checkPopupInput(provider, request.sessionId, trigger)
        if (trigger && !trigger.download && !trigger.before && signal) {
          const ids = await this.scriptPopups(request.sessionId, owner, undefined, signal)
          signal.throwIfAborted()
          trigger.before = new Set(ids)
          this.popupInputs.set(key, trigger)
          trigger.release = () => {
            if (this.popupInputs.get(key) === trigger) this.popupInputs.delete(key)
          }
        }
      }
      let preactionBaseline: BrowserTextBaseline | undefined
      if (isPointerPost(request) && request.waitText !== undefined && provider.readWaitTextBaseline !== undefined) {
        try {
          preactionBaseline = await provider.readWaitTextBaseline(
            request.sessionId,
            request.waitText,
            signal,
            'ref' in request && typeof request.ref === 'string' ? { ref: request.ref } : undefined,
          )
        } catch (error: unknown) {
          if (signal?.aborted === true) throw error
        }
      }
      const result = await provider.mutate(request, signal, owner.executionBatch)
      if (trigger && request.kind !== 'wait') trigger.dispatched = true
      let filtered = this.filterOpenedTabs(provider, ownerId, result)
      const followUpWait: Extract<BrowserMutationRequest, { kind: 'wait' }> | undefined =
        isPointerPost(request)
          ? request.waitText !== undefined
            ? { kind: 'wait', sessionId: request.sessionId, text: request.waitText,
              ...('ref' in request && typeof request.ref === 'string' ? { sourceRef: request.ref } : {}),
              ...(preactionBaseline !== undefined ? { preactionBaseline } : {}),
              ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}) }
            : request.observe === true && request.timeoutMs !== undefined
              ? { kind: 'wait', sessionId: request.sessionId, until: 'stable', timeoutMs: request.timeoutMs }
              : undefined
          : undefined
      if (followUpWait !== undefined) {
        let waited: BrowserMutationResult
        try {
          waited = await provider.mutate(followUpWait, signal, owner.executionBatch)
        } catch (error) {
          return withCompletion({
            ...filtered,
            actionDispatched: true,
            observationError: observationFailure(error),
            waitEvidence: {
              condition: followUpWait.text !== undefined ? 'text' : 'stable',
              conditionMet: false,
              completion: 'unverified',
              basis: 'wait_failed',
              newContent: 'unknown',
            } satisfies BrowserWaitEvidence,
          })
        }
        const waitResult = this.filterOpenedTabs(provider, ownerId, waited)
        const openedTabs = new Map<string, BrowserTabInfo>()
        for (const tab of [...(filtered.openedTabs ?? []), ...(waitResult.openedTabs ?? [])]) {
          openedTabs.set(tab.sessionId, tab)
        }
        const pageChanged = mergePageChanges(filtered.pageChanged, waitResult.pageChanged)
        filtered = this.filterOpenedTabs(provider, ownerId, {
          ...filtered,
          epoch: waitResult.epoch,
          url: waitResult.url,
          title: waitResult.title,
          navigated: filtered.navigated || waitResult.navigated,
          ...(pageChanged !== undefined ? { pageChanged } : {}),
          ...(waitResult.satisfied !== undefined ? { satisfied: waitResult.satisfied } : {}),
          ...waitResult.waitEvidence !== undefined ? { waitEvidence: waitResult.waitEvidence } : {},
          ...waitResult.signals !== undefined ? { signals: waitResult.signals } : {},
          ...(openedTabs.size > 0 ? { openedTabs: [...openedTabs.values()] } : {}),
        })
      }
      const shouldSnapshot = request.kind === 'wait'
        || (isPointerPost(request) && (request.observe === true || request.waitText !== undefined))
      if (!shouldSnapshot) return filtered
      const singleOpenedTab = isPointerPost(request)
        && request.observe === true
        && request.waitText === undefined
        && request.observeRef === undefined
        && request.observeRegion === undefined
        && !filtered.navigated
        && filtered.openedTabs?.length === 1
        ? filtered.openedTabs[0]
        : undefined
      if (singleOpenedTab !== undefined) {
        observeOpenedTab = singleOpenedTab
        return withCompletion(filtered)
      }
      try {
        if (request.kind === 'wait' && request.observeView === 'content') {
          const snapshot = await provider.observe({
            kind: 'snapshot',
            sessionId: request.sessionId,
            view: 'content',
            ...(request.observeSection !== undefined ? { section: request.observeSection } : {}),
          }, signal, owner.executionBatch)
          if (snapshot.kind !== 'snapshot') {
            throw new BrowserError(`mutation received a "${snapshot.kind}" observation`, 'BROWSER_PROTOCOL_ERROR')
          }
          return withCompletion({ ...filtered, epoch: snapshot.epoch, url: snapshot.url, title: snapshot.title, snapshot })
        }
        const observeRef = request.kind === 'wait' || isPointerPost(request) ? request.observeRef : undefined
        const observeRegion = request.kind === 'wait' || isPointerPost(request) ? request.observeRegion : undefined
        const requiresFull = filtered.navigated || (filtered.pageChanged?.navigated ?? 0) > 0
          || provider.needsReobserve?.(request.sessionId) === true || provider.hasFullObservation?.(request.sessionId) !== true
        const explicitRegion = observeRef !== undefined
          ? { ref: observeRef }
          : observeRegion?.tail === true
            ? { tail: true, ...observeRegion.tailLines !== undefined ? { tailLines: observeRegion.tailLines } : {} }
            : observeRegion?.viewport === true ? { viewport: true } : undefined
        const actionRef = isPointerPost(request) ? request.ref : undefined
        const region = explicitRegion ?? (actionRef !== undefined ? { enclosing: actionRef }
          : request.kind === 'wait' ? { previous: true } : undefined)
        const snapshot = await provider.observe({ kind: 'snapshot', sessionId: request.sessionId,
          ...region !== undefined && !requiresFull ? { region, guardGlobal: true } : {},
        }, signal, owner.executionBatch)
        if (snapshot.kind !== 'snapshot') {
          throw new BrowserError(`mutation received a "${snapshot.kind}" observation`, 'BROWSER_PROTOCOL_ERROR')
        }
        return withCompletion({ ...filtered, epoch: snapshot.epoch, url: snapshot.url, title: snapshot.title, snapshot })
      } catch (error) {
        if (isPointerPost(request)) {
          return withCompletion({ ...filtered, actionDispatched: true, observationError: observationFailure(error) })
        }
        throw error
      }
    }, signal, true)
    if (observeOpenedTab === undefined) return mutated
    try {
      const popupObservation = await this.observe({ kind: 'snapshot', sessionId: observeOpenedTab.sessionId }, caller, signal)
      if (popupObservation.kind !== 'snapshot') return mutated
      const tab = mutated.openedTabs?.[0]
      const fillUrl = tab !== undefined && (tab.url === undefined || tab.url.length === 0) && popupObservation.url.length > 0
      const fillTitle = tab !== undefined && (tab.title === undefined || tab.title.length === 0) && popupObservation.title.length > 0
      const updatedOpenedTabs = (fillUrl || fillTitle) && tab !== undefined
        ? [{
          ...tab,
          ...fillUrl ? { url: popupObservation.url } : {},
          ...fillTitle ? { title: popupObservation.title } : {},
        }]
        : undefined
      return {
        ...mutated,
        openedTabSnapshot: popupObservation,
        ...(updatedOpenedTabs !== undefined ? { openedTabs: updatedOpenedTabs } : {}),
      }
    } catch {
      return mutated
    }
  }

  private filterOpenedTabs(
    provider: BrowserProvider,
    ownerId: string,
    result: BrowserMutationResult,
  ): BrowserMutationResult {
    const opened = result.openedTabs
    if (opened === undefined || opened.length === 0) return result
    const mine = opened.filter(tab => this.lease.ownerOf(provider.id, tab.sessionId) === ownerId)
    if (mine.length === opened.length) return result
    if (mine.length === 0) {
      const without = { ...result }
      delete without.openedTabs
      return without
    }
    return { ...result, openedTabs: mine }
  }

  async console(
    request: BrowserConsoleRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserConsoleResult> {
    return this.withLease(request.sessionId, caller, (provider) => provider.console(request, signal), signal)
  }

  async network(
    request: BrowserNetworkRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserNetworkResult> {
    return this.withLease(request.sessionId, caller, (provider) => provider.network(request, signal), signal)
  }

  async causalEvidence(
    request: { readonly sessionId: string; readonly since: number; readonly limit?: number },
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<readonly import('./types.ts').BrowserCausalEvidence[]> {
    return this.withLease(request.sessionId, caller, (provider) =>
      provider.causalEvidence === undefined ? Promise.resolve([]) : provider.causalEvidence(request, signal), signal)
  }

  async dialog(
    request: BrowserDialogRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserDialogResult> {
    return this.withLease(request.sessionId, caller, (provider, _ownerId, owner) => {
      if (provider.dialog === undefined) {
        throw new BrowserError(
          'this browser provider cannot handle JavaScript dialogs',
          'BROWSER_NOT_IMPLEMENTED',
          { actionSent: 'false', retry: 'never', dispatchState: 'not_dispatched' },
        )
      }
      return provider.dialog(request, signal, owner.executionBatch)
    }, signal, false, true)
  }

  async upload(
    request: BrowserUploadRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserUploadResult> {
    return this.withLease(request.sessionId, caller, (provider, _ownerId, owner) => {
      if (provider.upload === undefined) {
        throw new BrowserError('this browser provider cannot set file inputs', 'BROWSER_NOT_IMPLEMENTED', {
          actionSent: 'false', retry: 'never', dispatchState: 'not_dispatched',
        })
      }
      return provider.upload(request, signal, owner.executionBatch)
    }, signal)
  }

  async download(
    request: BrowserDownloadRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserDownloadResult> {
    return this.withLease(request.sessionId, caller, (provider, ownerId) => {
      if (provider.download === undefined) {
        throw new BrowserError('this browser provider cannot save downloads', 'BROWSER_NOT_IMPLEMENTED', {
          actionSent: 'false', retry: 'never', dispatchState: 'not_dispatched',
        })
      }
      return provider.download({ ...request, ownerId }, signal)
    }, signal)
  }

  async execute(
    request: BrowserExecuteRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
    trigger?: PopupTrigger,
  ): Promise<BrowserExecuteResult> {
    return this.withLease(request.sessionId, caller, async (provider, ownerId, owner) => {
      this.checkPopupInput(provider, request.sessionId, trigger)
      const leaseGeneration = `${provider.id}:${this.lease.assertHeld(provider.id, request.sessionId, ownerId)}`
      return { ...await provider.execute(request, signal, owner.executionBatch), leaseGeneration }
    }, signal, true)
  }

  async fetch(
    request: BrowserFetchRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserFetchResult> {
    return this.withLease(request.sessionId, caller, async (provider, ownerId, owner) => {
      const effectiveEgress = request.egress ?? this.tabEgress.get(this.tabEgressKey(provider.id, request.sessionId))
      const fetchRequest = effectiveEgress !== undefined && request.egress === undefined
        ? { ...request, egress: effectiveEgress }
        : request
      const urls = validateFetchUrls(request.urls)
      validateFetchHeaders(request.headers); validateFetchCache(request.cache)
      const requiresL0 = !!Object.keys(request.headers ?? {}).length || request.method === 'HEAD'
      const maxBytes = clampFetchMaxBytes(request.maxBytes)
      const timeoutMs = clampFetchTimeoutMs(request.timeoutMs)
      const transport = request.transport ?? 'auto'
      const l0Concurrency = clampFetchConcurrency(request.concurrency, 6)
      const l1Concurrency = clampFetchConcurrency(request.concurrency, 3)
      const batchId = request.batchId ?? `fetch:${ownerId}:${++this.fetchSeq}`
      const controller = new AbortController()
      const detach = this.lease.onEnd(id => {
        if (id === request.sessionId) controller.abort(new BrowserError('The tab lease ended during ops.fetch', 'BROWSER_TAB_NOT_HELD'))
      })
      const onAbort = () => controller.abort(signal?.reason)
      if (signal?.aborted) onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      const effectiveSignal = controller.signal
      const pages: (BrowserFetchPage | undefined)[] = new Array(urls.length)
      // 只在本批次内记住完整的短静态正文，进度发布与最终升级必须使用同一判定。
      const staticPages = new Set<number>()
      const escalation = (page: BrowserFetchPage, index: number) => {
        const reason = fetchEscalationReason(page, request)
        return reason === 'empty_content' && staticPages.has(index) ? undefined : reason
      }
      const publish = () => {
        if (!request.onProgress) return
        const done = pages.filter((page, index): page is BrowserFetchPage => page !== undefined &&
          !(transport === 'auto' && page.transport_used === 'fetch' && escalation(page, index)))
        const completed = new Set(done)
        request.onProgress({ batchId, pages: done, completed: done.map(p => p.url),
          remaining: urls.filter((_, i) => !pages[i] || !completed.has(pages[i]!)) })
      }
      publish()
      const zeroTimings = { queue: 0, fetch_or_nav: 0, wait: 0, parse: 0 }
      const failurePage = (
        url: string,
        transportUsed: 'fetch' | 'tab' | 'tab_escalated',
        message: string,
        timings: BrowserFetchPage['timings_ms'],
        extra: Partial<BrowserFetchPage> = {},
      ): BrowserFetchPage => ({
        url, ok: false, transport_used: transportUsed, error: message, retryable: true,
        content_len: 0, timings_ms: timings, ...extra,
      })
      try {
        const l0QueuedAt = Date.now()
        const l0Gate = new OriginFetchGate()
        const skippedPages = new Map<number, { message: string; errorCode: string }>()
        if (transport !== 'tab') {
          if (provider.fetchL0 === undefined) {
            for (let i = 0; i < urls.length; i++) {
              pages[i] = failurePage(urls[i]!, 'fetch', 'L0 fetch unavailable', { ...zeroTimings }, { errorCode: 'L0_UNAVAILABLE' })
            }
          } else {
            let l0Cursor = 0
            const l0Workers = Math.min(l0Concurrency, urls.length)
            await Promise.all(Array.from({ length: l0Workers }, async () => {
              for (;;) {
                if (effectiveSignal.aborted) break
                const index = l0Cursor++
                if (index >= urls.length) break
                const url = urls[index]!
                let started = Date.now()
                let queue = started - l0QueuedAt
                const pageSig = perPageSignal(effectiveSignal, timeoutMs)
                const origin = new URL(url).origin
                let originGateHeld = false
                let originHealthy = true
                try {
                  const gateResult = await l0Gate.acquire(origin, (promise, waitSignal) => abortable(promise, waitSignal), pageSig.signal)
                  if (gateResult === 'paused') {
                    skippedPages.set(index, {
                      message: `skipped: earlier request on ${origin} hit an unresolved challenge; not executed`,
                      errorCode: 'SITE_CHALLENGE_PAUSED',
                    })
                    continue
                  }
                  originGateHeld = gateResult === 'probe'
                  started = pageSig.start()
                  queue = started - l0QueuedAt
                  request.onDispatch?.()
                  const resources = await abortable(
                    provider.fetchL0!({ ...fetchRequest, urls: [url], maxBytes, timeoutMs }, pageSig.signal),
                    pageSig.signal,
                  )
                  if (effectiveSignal.aborted) break
                  if (pageSig.timedOut()) {
                    pages[index] = failurePage(url, 'fetch', `timeout after ${timeoutMs}ms`, { queue, fetch_or_nav: Date.now() - started, wait: 0, parse: 0 }, { errorCode: 'FETCH_TIMEOUT', status_unknown: true })
                    continue
                  }
                  const resource = resources[0]
                  if (resource === undefined) {
                    pages[index] = failurePage(url, 'fetch', 'L0 fetch returned no result', { queue, fetch_or_nav: Date.now() - started, wait: 0, parse: 0 }, { errorCode: 'L0_FETCH_FAILED', status_unknown: true })
                    continue
                  }
                  if (resource.error !== undefined) {
                    pages[index] = failurePage(url, 'fetch', resource.error, { queue, fetch_or_nav: Date.now() - started, wait: 0, parse: 0 }, {
                      ...(resource.status !== undefined ? { status: resource.status } : {}),
                      ...(resource.status === undefined || resource.status_unknown === true ? { status_unknown: true } : {}),
                      ...(resource.egress !== undefined ? { egress: resource.egress } : {}),
                      errorCode: resource.errorCode ?? 'L0_FETCH_FAILED',
                      ...(resource.errorCode === 'BROWSER_INVALID_PARAMS' ? { retryable: false } : {}),
                    })
                    continue
                  }
                  const parseStarted = Date.now()
                  const fetchMs = parseStarted - started
                  const contentType = resource.contentType ?? ''
                  const pdf = isPdfContentType(contentType) && resource.base64 !== undefined
                    ? extractPdfText(resource.base64, { truncated: resource.truncated, signal: pageSig.signal })
                    : undefined
                  const pdfText = pdf !== undefined ? formatPdfText(pdf) : undefined
                  const parsed = resource.text !== undefined
                    ? parseFetchBody(resource.text, contentType, resource.finalUrl ?? url)
                    : undefined
                  const parseMs = Date.now() - parseStarted
                  const base: BrowserFetchPage = {
                    url,
                    ...(resource.finalUrl !== undefined ? { finalUrl: resource.finalUrl } : {}),
                    ...(resource.status !== undefined ? { status: resource.status } : {}),
                    ...(resource.status_unknown === true ? { status_unknown: true } : {}),
                    ok: resource.ok,
                    transport_used: 'fetch',
                    ...(resource.egress !== undefined ? { egress: resource.egress } : {}),
                    ...(parsed?.title !== undefined ? { title: parsed.title } : {}),
                    ...(resource.contentType !== undefined ? { contentType: resource.contentType } : {}),
                    ...(parsed !== undefined ? { text: parsed.text } : pdfText !== undefined ? { text: pdfText } : {}),
                    ...(pdf !== undefined ? { pdf } : {}),
                    ...(parsed?.main_text !== undefined ? { main_text: parsed.main_text } : {}),
                    ...(resource.base64 !== undefined ? { base64: resource.base64 } : {}),
                    ...(resource.bytes !== undefined ? { bytes: resource.bytes } : {}), ...(resource.retained_bytes !== undefined ? { retained_bytes: resource.retained_bytes } : {}),
                    ...(resource.truncated !== undefined ? { truncated: resource.truncated } : {}),
                    ...(parsed !== undefined ? { headings: parsed.headings, sections: parsed.sections, links: parsed.links } : {}),
                    ...(parsed?.json !== undefined ? { json: parsed.json } : {}),
                    ...(resource.headers !== undefined ? { headers: resource.headers } : {}),
                    content_len: parsed?.content_len ?? pdfText?.length ?? resource.bytes ?? 0,
                    timings_ms: { queue, fetch_or_nav: fetchMs, wait: 0, parse: parseMs },
                  }
                  const diagnostic = failureDiagnostic(base.text)
                  const statusOutcome = classifyNavigationStatus(resource.status)
                  const pageWithUnknown = resource.status === undefined && resource.status_unknown !== true
                    ? { ...base, status_unknown: true } : base
                  const challengeReason = fetchEscalationReason(pageWithUnknown, request)
                  if (challengeReason?.endsWith('_body_unavailable')) {
                    pages[index] = pageWithUnknown
                  } else if (challengeReason !== undefined && challengeReason.endsWith('challenge')) {
                    originHealthy = false
                    l0Gate.pause(origin)
                    pages[index] = transport === 'fetch'
                      ? failurePage(url, 'fetch', 'challenge page remained unresolved', base.timings_ms, {
                        errorCode: 'CHALLENGE_UNRESOLVED',
                        ...(base.finalUrl !== undefined ? { finalUrl: base.finalUrl } : {}),
                        ...(base.egress !== undefined ? { egress: base.egress } : {}),
                        ...(base.status === undefined ? { status_unknown: true } : { status: base.status }),
                        ...(base.title !== undefined ? { title: base.title } : {}),
                        ...(diagnostic !== undefined ? { diagnostic } : {}),
                      })
                      : pageWithUnknown
                  } else if (!statusOutcome.ok && !statusOutcome.statusUnknown) {
                    pages[index] = failurePage(url, 'fetch', statusOutcome.error ?? 'HTTP error', base.timings_ms, {
                      errorCode: statusOutcome.errorCode ?? 'HTTP_ERROR',
                      retryable: statusOutcome.retryable === true,
                      ...(base.finalUrl !== undefined ? { finalUrl: base.finalUrl } : {}),
                      ...(base.egress !== undefined ? { egress: base.egress } : {}),
                      ...(base.status === undefined ? {} : { status: base.status }),
                      ...(base.title !== undefined ? { title: base.title } : {}),
                      ...(diagnostic !== undefined ? { diagnostic } : {}),
                    })
                  } else if (statusOutcome.statusUnknown) {
                    pages[index] = resource.ok
                      ? { ...pageWithUnknown, status_unknown: true }
                      : failurePage(url, 'fetch', statusOutcome.error ?? 'HTTP status could not be observed', base.timings_ms, {
                        errorCode: 'HTTP_STATUS_UNKNOWN', retryable: true, status_unknown: true,
                        ...(base.egress !== undefined ? { egress: base.egress } : {}),
                        ...(base.title !== undefined ? { title: base.title } : {}),
                        ...(diagnostic !== undefined ? { diagnostic } : {}),
                      })
                  } else {
                    if (challengeReason === 'empty_content' && resource.ok && resource.status === 200 &&
                      !resource.truncated && parsed?.headings.length && Object.values(parsed.sections).some(s => s.trim()) &&
                      /<\/body\s*>\s*<\/html\s*>\s*$/iu.test(resource.text ?? '') &&
                      !/<(?:script|iframe|noscript)\b|\son\w+\s*=|http-equiv\s*=/iu.test(resource.text ?? '')) {
                      staticPages.add(index)
                    }
                    pages[index] = pageWithUnknown
                  }
                } catch (error) {
                  if (effectiveSignal.aborted) break
                  const invalidParam = error instanceof BrowserError && error.code === 'BROWSER_INVALID_PARAMS'
                  pages[index] = failurePage(url, 'fetch',
                    pageSig.timedOut() ? `timeout after ${timeoutMs}ms` : error instanceof Error ? error.message : String(error),
                    { queue, fetch_or_nav: Date.now() - started, wait: 0, parse: 0 },
                    {
                      errorCode: pageSig.timedOut() ? 'FETCH_TIMEOUT' : invalidParam ? 'BROWSER_INVALID_PARAMS' : 'L0_FETCH_FAILED',
                      ...(invalidParam ? { retryable: false } : {}),
                      status_unknown: true,
                    })
                } finally {
                  if (originGateHeld) l0Gate.release(origin, originHealthy)
                  pageSig.cleanup()
                  publish()
                }
              }
            }))
          }
        }
        const upgrade: { index: number; escalated: boolean; reason?: string }[] = []
        if (transport === 'tab') {
          for (let i = 0; i < urls.length; i++) {
            if (!effectiveSignal.aborted) upgrade.push({ index: i, escalated: false })
          }
        } else if (transport === 'auto') {
          for (let i = 0; i < urls.length; i++) {
            const page = pages[i]
            if (page === undefined) {
              // L0 同源探测命中 challenge 后被暂停跳过的兄弟页，一并交给 L1 探针决定是否放行。
              if (skippedPages.get(i)?.errorCode === 'SITE_CHALLENGE_PAUSED') {
                upgrade.push({ index: i, escalated: true })
              }
              continue
            }
            const reason = escalation(page, i)
            if (reason !== undefined) upgrade.push({ index: i, escalated: true, reason })
          }
        }
        // 升级页先清空 L0 空壳结果：若批次在 L1 完成前被取消，必须进入 remaining 而不是伪装成已完成。
        for (const task of upgrade) {
          if (task.escalated) pages[task.index] = undefined
        }
        if (requiresL0 && upgrade.length > 0) {
          for (const task of upgrade) {
            pages[task.index] = failurePage(urls[task.index]!, task.escalated ? 'tab_escalated' : 'tab',
              'L1 不支持自定义请求头或 HEAD，请使用 transport="fetch"。', zeroTimings,
              { errorCode: 'L1_UNSUPPORTED_OPTIONS', retryable: false })
          }
          upgrade.length = 0
        }
        if (upgrade.length > 0 && !effectiveSignal.aborted) {
          const heldCount = this.lease.listHeld(provider.id, ownerId).length
          const { reserved, capacity } = this.tabCapacity(provider.id, ownerId, heldCount)
          const workerCount = Math.min(l1Concurrency, upgrade.length, capacity)
          if (workerCount === 0) {
            for (const task of upgrade) {
              const index = task.index
              pages[index] = failurePage(urls[index]!, task.escalated ? 'tab_escalated' : 'tab',
                this.tabLimitReason('an L1 fetch tab', heldCount + reserved),
                { ...zeroTimings }, {
                  ...(task.reason !== undefined ? { escalation_reason: task.reason } : {}),
                  errorCode: 'BROWSER_TOO_MANY_TABS',
                })
            }
          } else {
            const queuedAt = Date.now()
            const gate = new OriginFetchGate()
            // 派发 worker 前原子预占槽位，避免并发 ops.fetch 各自看到同一批剩余容量后同时超额开标签。
            const reservationKey = this.openReservationKey(provider.id, ownerId)
            this.pendingOpens.set(reservationKey, (this.pendingOpens.get(reservationKey) ?? 0) + workerCount)
            let cursor = 0
            await Promise.all(Array.from({ length: workerCount }, async () => {
              let tabId: string | undefined
              let tabOrigin: string | undefined
              let tabEgress: string | undefined
              let holdsPoolSlot = true
              // 释放预占槽后必须紧挨着同步进入 createAndRegister 自身的 pendingOpens 记账，中间不得插入 await。
              const releaseWorkerSlot = (): void => {
                if (!holdsPoolSlot) return
                holdsPoolSlot = false
                const count = (this.pendingOpens.get(reservationKey) ?? 0) - 1
                if (count > 0) this.pendingOpens.set(reservationKey, count)
                else this.pendingOpens.delete(reservationKey)
              }
              try {
                for (;;) {
                  if (effectiveSignal.aborted) break
                  const slot = cursor++
                  if (slot >= upgrade.length) break
                  const task = upgrade[slot]!
                  const index = task.index
                  const url = urls[index]!
                  let started = Date.now()
                  let queue = started - queuedAt
                  const pageSig = perPageSignal(effectiveSignal, timeoutMs)
                  const origin = new URL(url).origin
                  let ownerProbe = false
                  let originHealthy = true
                  try {
                    const gateResult = await gate.acquire(origin, (promise, waitSignal) => abortable(promise, waitSignal), pageSig.signal)
                    if (gateResult === 'paused') {
                      skippedPages.set(index, {
                        message: `skipped: earlier request on ${origin} hit an unresolved challenge; not executed`,
                        errorCode: 'SITE_CHALLENGE_PAUSED',
                      })
                      continue
                    }
                    ownerProbe = gateResult === 'probe'
                    started = pageSig.start()
                    queue = started - queuedAt
                    if (tabId !== undefined && fetchRequest.egress === undefined && tabOrigin !== origin) {
                      const previous = tabId
                      tabId = undefined
                      tabOrigin = undefined
                      tabEgress = undefined
                      try {
                        await this.close(previous, owner)
                      } catch { /* 旧标签关闭失败不中断整批；引用已清空，后续开新标签继续 */
                      }
                    }
                    if (tabId === undefined) {
                      request.onDispatch?.()
                      releaseWorkerSlot()
                      const opened = await this.createAndRegister(provider, ownerId,
                        {
                          url: 'about:blank',
                          background: true,
                          ...(fetchRequest.egress !== undefined ? { egress: fetchRequest.egress } : { egressTargetUrl: url }),
                        }, pageSig.signal)
                      tabId = opened.id
                      tabOrigin = origin
                      tabEgress = opened.egress
                    }
                    const target = tabId
                    pages[index] = await this.withLease(target, owner, active => this.fetchViaTab(
                      active, target, url, maxBytes, pageSig.signal, owner, request,
                      task.escalated, task.reason, queue, tabEgress,
                    ), pageSig.signal)
                  } catch (error) {
                    if (effectiveSignal.aborted) break
                    const timedOut = pageSig.timedOut()
                    const challengeUnresolved = error instanceof BrowserError
                      && error.code === 'BROWSER_CHALLENGE_UNRESOLVED'
                    const invalidParam = error instanceof BrowserError && error.code === 'BROWSER_INVALID_PARAMS'
                    if (challengeUnresolved) {
                      originHealthy = false
                      gate.pause(origin)
                    }
                    pages[index] = failurePage(url, task.escalated ? 'tab_escalated' : 'tab',
                      challengeUnresolved ? error.message
                        : timedOut ? `timeout after ${timeoutMs}ms` : error instanceof Error ? error.message : String(error),
                      { queue, fetch_or_nav: Date.now() - started, wait: 0, parse: 0 },
                      {
                        ...(task.reason !== undefined ? { escalation_reason: task.reason } : {}),
                        ...(tabEgress !== undefined ? { egress: tabEgress } : {}),
                        errorCode: challengeUnresolved ? 'CHALLENGE_UNRESOLVED'
                          : timedOut ? 'FETCH_TIMEOUT'
                            : invalidParam ? 'BROWSER_INVALID_PARAMS'
                              : error instanceof BrowserError ? error.code : 'L1_FETCH_FAILED',
                        ...(invalidParam ? { retryable: false } : {}),
                        ...(error instanceof BrowserError && error.status !== undefined ? { status: error.status } : {}),
                        ...(error instanceof BrowserError && error.status !== undefined ? {} : { status_unknown: true }),
                      })
                  } finally {
                    if (ownerProbe) gate.release(origin, originHealthy)
                    pageSig.cleanup()
                    publish()
                  }
                }
              } finally {
                releaseWorkerSlot()
                if (tabId !== undefined) {
                  try {
                    await this.close(tabId, owner)
                  } catch { /* 标签已被外部关闭或接管时，收尾失败不得 reject Promise.all 丢弃整批结果 */
                  }
                }
              }
            }))
          }
        }
        const completed: string[] = []
        const remaining: string[] = []
        const succeeded: string[] = []
        const failed: string[] = []
        const notStarted: string[] = []
        const finalPages: BrowserFetchPage[] = []
        const upgradeByIndex = new Map(upgrade.map(task => [task.index, task]))
        for (let i = 0; i < urls.length; i++) {
          const page = pages[i]
          if (page !== undefined) {
            completed.push(urls[i]!)
            if (page.ok) succeeded.push(urls[i]!)
            else failed.push(urls[i]!)
            finalPages.push(page)
          } else {
            const task = upgradeByIndex.get(i)
            remaining.push(urls[i]!)
            notStarted.push(urls[i]!)
            const skipped = skippedPages.get(i)
            finalPages.push(failurePage(urls[i]!, task?.escalated === true ? 'tab_escalated' : transport === 'tab' ? 'tab' : 'fetch',
              skipped?.message ?? (effectiveSignal.aborted ? 'cancelled or batch budget exhausted before this page completed' : 'not started'),
              { ...zeroTimings }, {
                errorCode: skipped?.errorCode ?? (effectiveSignal.aborted ? 'FETCH_CANCELLED' : 'FETCH_NOT_STARTED'),
                ...(task?.reason !== undefined ? { escalation_reason: task.reason } : {}),
              }))
          }
        }
        const used = new Set(finalPages.map(page => page.transport_used))
        const usedFetch = used.has('fetch')
        const usedTab = used.has('tab') || used.has('tab_escalated')
        const result: BrowserFetchResult = {
          pages: finalPages,
          transport_used: usedFetch && usedTab ? 'mixed' : usedTab ? 'tab' : 'fetch',
          completed,
          remaining,
          succeeded,
          failed,
          not_started: notStarted,
          batchId,
        }
        request.onProgress?.(result)
        return result
      } finally {
        signal?.removeEventListener('abort', onAbort)
        detach()
      }
    }, signal, false, true)
  }

  private async fetchViaTab(
    provider: BrowserProvider,
    tabId: string,
    url: string,
    maxBytes: number,
    signal: AbortSignal,
    owner: BrowserCaller,
    request: BrowserFetchRequest,
    escalated: boolean,
    reason: string | undefined,
    queueMs: number,
    egress?: string,
  ): Promise<BrowserFetchPage> {
    const timeoutMs = clampFetchTimeoutMs(request.timeoutMs)
    const transportUsed = escalated ? 'tab_escalated' : 'tab'
    const extra = {
      ...(reason !== undefined ? { escalation_reason: reason } : {}),
      ...(egress !== undefined ? { egress } : {}),
    }
    const navStarted = Date.now()
    let session: BrowserSession
    try {
      session = await abortable(provider.navigate({ sessionId: tabId, url }, signal, owner.executionBatch), signal)
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof BrowserError && error.code === 'BROWSER_NAVIGATION_FAILED') {
        return {
          url, ok: false, transport_used: transportUsed, ...extra,
          status_unknown: true, error: error.message, errorCode: 'NETWORK_ERROR', retryable: true,
          content_len: 0, timings_ms: { queue: queueMs, fetch_or_nav: Date.now() - navStarted, wait: 0, parse: 0 },
        }
      }
      throw error
    }
    const navMs = Date.now() - navStarted
    const waitStarted = Date.now()
    let navigation: BrowserNavigationResponse | undefined = session.navigation
    let snapshot: BrowserSnapshot | undefined
    let ready = false
    let lastError: string | undefined
    let challengeObserved = false
    let humanKinds: string[] = []
    const readNavigation = async (): Promise<BrowserNavigationResponse | undefined> => {
      if (provider.navigationResponse === undefined) return navigation
      try {
        const latest = await abortable(provider.navigationResponse(tabId, signal), signal)
        if (latest !== undefined) navigation = latest
      } catch (error) {
        if (signal.aborted) throw error
      }
      return navigation
    }
    const currentStatus = () => {
      const status = navigation?.statusKnown === true && navigation.status !== undefined ? navigation.status : undefined
      return {
        ...(status !== undefined ? { status } : {}),
        ...(navigation?.statusText !== undefined ? { statusText: navigation.statusText } : {}),
        outcome: classifyNavigationStatus(status, navigation?.statusText),
      }
    }
    const failure = (message: string, errorCode: string, extraFields: Partial<BrowserFetchPage> = {}): BrowserFetchPage => ({
      url,
      ...(navigation?.finalUrl !== undefined ? { finalUrl: navigation.finalUrl }
        : snapshot?.url !== undefined ? { finalUrl: snapshot.url } : {}),
      ok: false,
      transport_used: transportUsed,
      ...extra,
      error: message,
      errorCode,
      retryable: true,
      content_len: 0,
      timings_ms: { queue: queueMs, fetch_or_nav: navMs, wait: Date.now() - waitStarted, parse: 0 },
      ...extraFields,
    })
    try {
      if (navigation?.networkError !== undefined) {
        return failure(`network error: ${navigation.networkError}`, 'NETWORK_ERROR', { status_unknown: true })
      }
      for (;;) {
        signal.throwIfAborted()
        const observation = await abortable(
          provider.observe({ kind: 'snapshot', sessionId: tabId, view: 'content' }, signal, owner.executionBatch),
          signal,
        )
        if (observation.kind !== 'snapshot') throw new BrowserError('L1 fetch observation was not a snapshot', 'BROWSER_PROTOCOL_ERROR')
        snapshot = observation
        const challenge = observeChallenge(observation)
        if (challenge.challenge) {
          challengeObserved = true
          if (challenge.kinds.length > 0) humanKinds = [...challenge.kinds]
        }
        await readNavigation()
        const statusInfo = currentStatus()
        const statusField = statusInfo.status === undefined ? { status_unknown: true } : { status: statusInfo.status }
        if (challenge.challenge && challenge.humanRequired) {
          throw new BrowserError(`challenge requires human interaction (${challenge.kinds.join(',') || 'interactive'}); skipped without interaction`, 'BROWSER_CHALLENGE_UNRESOLVED', {
            ...(statusInfo.status !== undefined ? { status: statusInfo.status } : {}),
          })
        }
        const resolvedChallengeStatus = escalated && challengeObserved && (statusInfo.status === 403 || statusInfo.status === 503)
        if (challenge.challenge) {
          ready = false
          lastError = 'challenge page still requires verification'
        } else if (!statusInfo.outcome.ok && !statusInfo.outcome.statusUnknown && !resolvedChallengeStatus) {
          const diagnostic = failureDiagnostic(observation.outline)
          return failure(statusInfo.outcome.error ?? 'HTTP error', statusInfo.outcome.errorCode ?? 'HTTP_ERROR', {
            ...statusField,
            retryable: statusInfo.outcome.retryable === true,
            ...(observation.title.length > 0 ? { title: observation.title } : {}),
            ...(diagnostic !== undefined ? { diagnostic } : {}),
          })
        } else {
          const text = observation.outline ?? ''
          if (request.readySelector !== undefined) {
            ready = await this.selectorReady(provider, tabId, request.readySelector, signal, owner)
            if (!ready) lastError = `readySelector "${request.readySelector}" not found`
          } else if (request.readyText !== undefined) {
            ready = text.includes(request.readyText)
            if (!ready) lastError = `readyText "${request.readyText}" not found`
          } else {
            ready = !looksLikeUnreadySnapshot(observation)
            if (!ready) lastError = 'page content is still empty or an unrendered shell'
          }
        }
        if (ready) break
        const elapsed = Date.now() - waitStarted
        if (elapsed >= timeoutMs) break
        await delay(Math.min(150, Math.max(10, timeoutMs - elapsed)), undefined, { signal }).catch(() => undefined)
      }
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'BROWSER_CHALLENGE_UNRESOLVED') throw error
      if (challengeObserved && snapshot !== undefined && observeChallenge(snapshot).challenge) {
        const statusInfo = currentStatus()
        throw new BrowserError(`challenge page remained unresolved after ${timeoutMs}ms${humanKinds.length > 0 ? ` (kinds=${humanKinds.join(',')})` : ''}; the page was not reloaded automatically`, 'BROWSER_CHALLENGE_UNRESOLVED', {
          ...(statusInfo.status !== undefined ? { status: statusInfo.status } : {}),
        })
      }
      throw error
    }
    if (request.readySelector !== undefined && ready) {
      // selectorReady 查的是实时 DOM，早先的观察可能还是空壳；就绪后必须重新取一份快照。
      const fresh = await abortable(
        provider.observe({ kind: 'snapshot', sessionId: tabId, view: 'content' }, signal, owner.executionBatch),
        signal,
      )
      if (fresh.kind !== 'snapshot') throw new BrowserError('L1 fetch observation was not a snapshot', 'BROWSER_PROTOCOL_ERROR')
      snapshot = fresh
    }
    const waitMs = Date.now() - waitStarted
    if (snapshot !== undefined) {
      const challenge = observeChallenge(snapshot)
      if (challenge.challenge) {
        const statusInfo = currentStatus()
        throw new BrowserError(`challenge page remained unresolved after ${timeoutMs}ms${challenge.kinds.length > 0 ? ` (kinds=${challenge.kinds.join(',')})` : ''}; the page was not reloaded automatically`, 'BROWSER_CHALLENGE_UNRESOLVED', {
          ...(statusInfo.status !== undefined ? { status: statusInfo.status } : {}),
        })
      }
    }
    if (!ready) {
      throw new BrowserError(`L1 wait timed out after ${timeoutMs}ms: ${lastError ?? 'content not ready'}`, 'BROWSER_NAVIGATION_FAILED')
    }
    await readNavigation()
    const statusInfo = currentStatus()
    const statusField = statusInfo.status === undefined ? { status_unknown: true } : { status: statusInfo.status }
    const resolvedChallengeStatus = escalated && challengeObserved && (statusInfo.status === 403 || statusInfo.status === 503)
    if (!statusInfo.outcome.ok && !statusInfo.outcome.statusUnknown && !resolvedChallengeStatus) {
      const diagnostic = failureDiagnostic(snapshot?.outline)
      return failure(statusInfo.outcome.error ?? 'HTTP error', statusInfo.outcome.errorCode ?? 'HTTP_ERROR', {
        ...statusField,
        retryable: statusInfo.outcome.retryable === true,
        ...(snapshot?.title !== undefined && snapshot.title.length > 0 ? { title: snapshot.title } : {}),
        ...(diagnostic !== undefined ? { diagnostic } : {}),
      })
    }
    const parseStarted = Date.now()
    const rawText = snapshot?.outline ?? ''
    const truncated = Buffer.byteLength(rawText) > maxBytes
    const text = truncated ? Buffer.from(rawText).subarray(0, maxBytes).toString('utf8') : rawText
    const parsed = parseSnapshotFetchBody(text, snapshot?.headings, navigation?.finalUrl ?? snapshot?.url ?? url)
    const parseMs = Date.now() - parseStarted
    return {
      url,
      finalUrl: navigation?.finalUrl ?? snapshot?.url ?? url,
      ok: true,
      transport_used: transportUsed,
      ...extra,
      ...(challengeObserved && reason?.endsWith('_body_unavailable') && resolvedChallengeStatus
        ? { escalation_reason: `http_${statusInfo.status}_challenge` } : {}),
      ...statusField,
      ...(snapshot?.title !== undefined ? { title: snapshot.title } : {}),
      contentType: 'text/html',
      text: parsed.text,
      ...(truncated ? { truncated: true } : {}),
      headings: parsed.headings,
      sections: parsed.sections,
      links: parsed.links,
      content_len: parsed.content_len,
      ...(transportUsed === 'tab_escalated' && parsed.text.trim().length <= 40 ? { diagnostic: `Short escalated content (${JSON.stringify(parsed.text.trim().slice(0, 40))}); pass readySelector or readyText to wait for async rendering.` } : {}),
      timings_ms: { queue: queueMs, fetch_or_nav: navMs, wait: waitMs, parse: parseMs },
    }
  }

  private async selectorReady(
    provider: BrowserProvider,
    tabId: string,
    selector: string,
    signal: AbortSignal,
    owner: BrowserCaller,
  ): Promise<boolean> {
    try {
      const expression = `Boolean(document.querySelector(${JSON.stringify(selector)}))`
      const result = await abortable(provider.execute({
        sessionId: tabId, method: 'Runtime.evaluate',
        params: { expression, returnByValue: true },
        webpageQuery: true, timeoutMs: 1000,
      }, signal, owner.executionBatch), signal)
      const value = result.value as { value?: unknown } | undefined
      return value?.value === true || result.value === true || result.result === true
    } catch {
      return false
    }
  }


  async locate(
    request: BrowserLocateRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserLocateResult> {
    return this.withLease(request.sessionId, caller, (provider) => provider.locate(request, signal), signal, true)
  }

  async revalidate(
    request: BrowserRevalidateRequest,
    caller: BrowserCaller | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserRevalidateResult> {
    return this.withLease(request.sessionId, caller, (provider) => provider.revalidate(request, signal), signal)
  }

  async close(sessionId: string, caller: BrowserCaller | undefined): Promise<void> {
    const owner = this.requireCaller(caller)
    const provider = this.resolve()
    const generation = this.lease.beginClose(provider.id, sessionId, owner.ownerId)
    try {
      await provider.close(sessionId)
      this.tabEgress.delete(this.tabEgressKey(provider.id, sessionId))
      this.lease.finishClose(provider.id, sessionId, owner.ownerId, generation)
    } catch (error) {
      this.lease.abortClose(provider.id, sessionId, generation)
      throw error
    }
  }

  async dispose(): Promise<void> {
    this.lease.dispose()
    const providers = [...this.providers.values()]
    const failures: unknown[] = []
    for (const provider of providers) {
      if (provider.dispose === undefined) continue
      try {
        await provider.dispose()
      } catch (error: unknown) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new BrowserError(
        `${failures.length} browser provider(s) failed to dispose`,
        'BROWSER_DISPOSE_FAILED',
        { cause: failures[0] },
      )
    }
  }

  private requireCaller(caller: BrowserCaller | undefined): BrowserCaller {
    if (caller !== undefined && caller.ownerId.length > 0) return caller
    throw new BrowserError(
      'this tool call carries no caller identity, so it cannot be attributed to a conversation. '
      + 'The browser tools take the caller from the host tool-execution context (exec.agent.id); '
      + 'this runtime did not provide one, which is a host/plugin wiring problem — NOT something the model '
      + 'can fix by passing an owner id as a tool argument, and not a reason to open the guard. '
      + 'Report it: the browser guard stays closed until the identity is delivered.',
      'BROWSER_CALLER_REQUIRED',
    )
  }

  private async withLease<T>(
    sessionId: string,
    caller: BrowserCaller | undefined,
    run: (provider: BrowserProvider, ownerId: string, owner: BrowserCaller) => Promise<T>,
    signal?: AbortSignal,
    recoverRefs = false,
    concurrent = false,
  ): Promise<T> {
    const owner = this.requireCaller(caller)
    const provider = this.resolve()
    const key = `${provider.id}:${sessionId}`
    const generation = this.lease.beginCall(provider.id, sessionId, owner.ownerId)
    try {
      const controlGeneration = provider.refRecoveryState?.(sessionId)
      let release = (): void => {}
      if (!concurrent) {
        const acquisition = this.tabCalls.acquire(key, signal)
        release = typeof acquisition === 'function' ? acquisition : await acquisition
      }
      try {
        this.lease.assertHeld(provider.id, sessionId, owner.ownerId)
        return await run(provider, owner.ownerId, owner)
      } catch (error) {
        if (recoverRefs) await attachRefRecovery(error, provider, sessionId, controlGeneration,
          () => this.lease.assertHeld(provider.id, sessionId, owner.ownerId), signal, owner.executionBatch)
        throw error
      } finally {
        release()
      }
    } finally {
      this.lease.endCall(provider.id, sessionId, generation)
    }
  }

  private invalidateFamily(provider: BrowserProvider, targetId: string): string[] {
    const affected = this.lease.familyTargets(provider.id, targetId)
    for (const id of affected) provider.invalidateSession?.(id)
    return affected
  }

  private async heldTabs(
    provider: BrowserProvider,
    ownerId: string,
    signal?: AbortSignal,
    listed?: readonly BrowserTabInfo[],
  ): Promise<readonly BrowserTabInfo[]> {
    const held = this.lease.listHeld(provider.id, ownerId)
    if (held.length === 0) return []
    const tabs = listed ?? (await provider.tabs({ kind: 'list' }, signal)).tabs
    const byId = new Map(tabs.map(tab => [tab.sessionId, tab]))
    return held.flatMap((view) => {
      const tab = byId.get(view.targetId)
      if (tab === undefined) return []
      return [{
        sessionId: tab.sessionId,
        ...tab.url !== undefined ? { url: tab.url } : {},
        ...tab.title !== undefined ? { title: tab.title } : {},
        ...tab.active !== undefined ? { active: tab.active } : {},
        ...tab.holder !== undefined ? { holder: tab.holder } : {},
        ...tab.needsReobserve === true ? { needsReobserve: true } : {},
        lease: view.remainingMs === undefined
          ? { state: view.state }
          : { state: view.state, remainingMs: view.remainingMs },
      }]
    })
  }

  private async availableTabs(
    provider: BrowserProvider,
    signal?: AbortSignal,
  ): Promise<readonly BrowserTabInfo[]> {
    const available = this.lease.listAvailable(provider.id)
    if (available.length === 0) return []
    const listed = await provider.tabs({ kind: 'list' }, signal)
    const byId = new Map(listed.tabs.map(tab => [tab.sessionId, tab]))
    return available.flatMap((id) => {
      const tab = byId.get(id)
      if (tab === undefined) return []
      const disclose = this.lease.disclosesMetadata(provider.id, id)
      return [{
        sessionId: id,
        ...disclose && tab.url !== undefined ? { url: tab.url } : {},
        ...disclose && tab.title !== undefined ? { title: tab.title } : {},
        ...disclose && tab.active !== undefined ? { active: tab.active } : {},
        ...disclose && tab.holder !== undefined ? { holder: tab.holder } : {},
        ...disclose && tab.needsReobserve === true ? { needsReobserve: true } : {},
        lease: { state: 'available' as const },
      }]
    })
  }

  private resolve(): BrowserProvider {
    const { providerId } = this
    if (providerId !== undefined) {
      const provider = this.providers.get(providerId)
      if (!provider) {
        throw new BrowserError(
          `configured browser provider "${providerId}" is not registered`,
          'BROWSER_PROVIDER_CONFIGURED_MISSING',
        )
      }
      if (!provider.available()) {
        throw new BrowserError(
          `configured browser provider "${providerId}" is registered but unavailable`,
          'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE',
        )
      }
      return provider
    }
    const usable = [...this.providers.values()].filter(provider => provider.available())
    const [single] = usable
    if (single === undefined) {
      throw new BrowserError('no usable browser provider is registered', 'BROWSER_PROVIDER_UNAVAILABLE')
    }
    if (usable.length > 1) {
      const ids = usable.map(provider => provider.id).join(', ')
      throw new BrowserError(
        `multiple usable browser providers are registered (${ids}); configure one explicitly`,
        'BROWSER_PROVIDER_AMBIGUOUS',
      )
    }
    return single
  }
}

export default BrowserRuntime
