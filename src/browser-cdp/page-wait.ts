import { type BrowserMutationRequest, type BrowserMutationResult, type BrowserTextBaseline, type BrowserWaitEvidence, BrowserError } from '../browser/types.ts'
import { assertValidWaitRef } from '../browser/wait-ref.ts'
import type { KnownFrame, SessionState, EvaluateResult } from './provider-session.ts'
import { MAX_WAIT_TIME_MS, STABLE_QUIET_WINDOWS, type ResolvedConfig } from './provider-config.ts'
import { delay, pollUntil } from './polling.ts'
import { PageNodes } from './page-nodes.ts'
import { PageNavigation } from './page-navigation.ts'
import { knownFrameFor, resolveFrameDocumentObjectId } from './frame-snapshot.ts'

export class PageWait {
  constructor(
    private readonly config: Pick<ResolvedConfig, 'commandTimeoutMs' | 'waitTimeoutMs' | 'stableQuietWindowMs' | 'stableNetworkGraceMs'>,
    private readonly nodes: PageNodes,
    private readonly navigation: PageNavigation,
  ) {}

  async wait(
    session: SessionState,
    request: Extract<BrowserMutationRequest, { kind: 'wait' }>,
    signal?: AbortSignal,
  ): Promise<BrowserMutationResult> {
    const wantsTime = request.timeMs !== undefined
    const wantsText = request.text !== undefined && request.text.length > 0
    const wantsRef = request.ref !== undefined
    const wantsUrl = request.url !== undefined && request.url.length > 0
    const wantsStable = request.until === 'stable'
    if ([wantsTime, wantsText, wantsRef, wantsUrl, wantsStable].filter(chosen => chosen).length !== 1) {
      throw new BrowserError(
        'webpage_snapshot wait needs exactly one of time_ms, text, ref, url, or until',
        'BROWSER_PROTOCOL_ERROR',
      )
    }
    if (wantsTime && request.timeoutMs !== undefined) {
      throw new BrowserError('webpage_snapshot wait time_ms cannot be combined with timeout_ms', 'BROWSER_PROTOCOL_ERROR')
    }
    if (request.refState !== undefined && !wantsRef) {
      throw new BrowserError('webpage_snapshot wait ref_state requires ref', 'BROWSER_PROTOCOL_ERROR')
    }
    if (wantsRef) assertValidWaitRef(request.ref as string)
    const deadlineMs = wantsTime ? undefined : request.timeoutMs ?? this.config.waitTimeoutMs
    if (deadlineMs !== undefined && (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_WAIT_TIME_MS)) {
      throw new BrowserError(`webpage_snapshot wait timeout_ms must be between 1 and ${String(MAX_WAIT_TIME_MS)}`, 'BROWSER_PROTOCOL_ERROR')
    }
    const beforeUrl = session.url
    const evidenceDeadlineMs = Date.now() + (deadlineMs ?? request.timeMs ?? this.config.waitTimeoutMs)
    const textFrame: KnownFrame | undefined = wantsText ? knownFrameFor(session, request.frameId, request.sourceRef) : undefined
    if (wantsText && request.frameId !== undefined && textFrame === undefined) {
      throw new BrowserError(
        `Frame unavailable (frame_id="${request.frameId}"). Refresh webpage_snapshot to get a current frame_id.`,
        'BROWSER_EXECUTE_TARGET_UNSUPPORTED',
        { dispatchState: 'not_dispatched' },
      )
    }
    const baseline: BrowserTextBaseline | undefined = wantsText && request.preactionBaseline !== undefined
      ? request.preactionBaseline
      : await this.readContentBaseline(
        session, wantsText ? request.text as string : undefined, signal, evidenceDeadlineMs - Date.now(), textFrame,
      )
    let satisfied = true
    let signals: BrowserMutationResult['signals']
    let refState: 'hidden' | 'visible' | 'removed' | undefined
    if (wantsStable) {
      const outcome = await this.waitUntilStable(session, request.timeoutMs, signal, request.stableMs)
      satisfied = outcome.satisfied
      signals = outcome.signals
    } else if (request.timeMs !== undefined) {
      if (!Number.isInteger(request.timeMs) || !(request.timeMs > 0) || request.timeMs > MAX_WAIT_TIME_MS) {
        throw new BrowserError(
          `webpage_snapshot wait time_ms must be between 1 and ${String(MAX_WAIT_TIME_MS)}`,
          'BROWSER_PROTOCOL_ERROR',
        )
      }
      await delay(request.timeMs, signal)
    } else if (wantsUrl) {
      const url = request.url as string
      satisfied = await pollUntil(
        async remainingMs => {
          const evaluated = await session.connection.send<EvaluateResult>(
            'Runtime.evaluate',
            { expression: `location.href.includes(${JSON.stringify(url)})`, returnByValue: true },
            { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, remainingMs) },
          )
          return evaluated.result?.value === true
        },
        { timeoutMs: deadlineMs as number, signal, swallowErrors: true },
      )
    } else if (wantsText) {
      const text = request.text as string
      if (textFrame !== undefined) {
        satisfied = await pollUntil(
          async remainingMs => {
            const stepDeadline = Date.now() + Math.min(this.config.commandTimeoutMs, remainingMs)
            const frameDocId = await resolveFrameDocumentObjectId(session, textFrame, signal, () => stepDeadline - Date.now())
            if (!frameDocId) return false
            try {
              const callTimeout = stepDeadline - Date.now()
              if (callTimeout <= 0) return false
              const evaluated = await session.connection.send<EvaluateResult>(
                'Runtime.callFunctionOn',
                {
                  objectId: frameDocId,
                  functionDeclaration: `function () { const b = this.body; return !!b && typeof b.innerText === 'string' && b.innerText.includes(${JSON.stringify(text)}); }`,
                  returnByValue: true,
                },
                {
                  signal,
                  timeoutMs: callTimeout,
                  ...(textFrame.cdpSessionId !== undefined ? { sessionId: textFrame.cdpSessionId } : {}),
                },
              )
              return evaluated.result?.value === true
            } finally {
              this.nodes.releaseObject(session, frameDocId, undefined, textFrame.cdpSessionId)
            }
          },
          { timeoutMs: deadlineMs as number, signal, swallowErrors: true },
        )
      } else {
        satisfied = await pollUntil(
          async remainingMs => {
            const evaluated = await session.connection.send<EvaluateResult>(
              'Runtime.evaluate',
              { expression: `document.body !== null && document.body.innerText.includes(${JSON.stringify(text)})`, returnByValue: true },
              { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, remainingMs) },
            )
            return evaluated.result?.value === true
          },
          { timeoutMs: deadlineMs as number, signal, swallowErrors: true },
        )
      }
    } else {
      const ref = request.ref as string
      const predicate = refPredicate(request.refState)
      let refCdpSessionId: string | undefined
      try {
        refCdpSessionId = session.refs.resolve(ref).cdpSessionId
      } catch {
      }
      const objectId = await this.nodes.resolveObjectId(session, ref, signal, { allowDetached: true })
      const sessionOpt = refCdpSessionId !== undefined ? { sessionId: refCdpSessionId } : {}
      try {
        satisfied = await pollUntil(
          async remainingMs => {
            const evaluated = await session.connection.send<EvaluateResult>(
              'Runtime.callFunctionOn',
              {
                objectId,
                functionDeclaration: predicate,
                returnByValue: true,
              },
              { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, remainingMs), ...sessionOpt },
            )
            return evaluated.result?.value === true
          },
          { timeoutMs: deadlineMs as number, signal, swallowErrors: true },
        )
        if (!satisfied) {
          try {
            const boxProbe = await session.connection.send<EvaluateResult>(
              'Runtime.callFunctionOn',
              {
                objectId,
                functionDeclaration: 'function () {'
                  + ' if (!this.isConnected) return "removed";'
                  + ' const r = this.getBoundingClientRect();'
                  + ' const laidOut = r.width > 0 && r.height > 0'
                  + '   && (typeof this.checkVisibility === "function" ? this.checkVisibility({ visibilityProperty: true })'
                  + '     : !["hidden", "collapse"].includes(getComputedStyle(this).visibility));'
                  + ' return laidOut ? "visible" : "hidden"; }',
                returnByValue: true,
              },
              { signal, timeoutMs: this.config.commandTimeoutMs, ...sessionOpt },
            )
            const state = boxProbe.result?.value
            if (state === 'hidden' || state === 'visible' || state === 'removed') refState = state
          } catch {
            if (signal?.aborted === true) {
              throw signal.reason ?? new BrowserError('the operation was aborted', 'BROWSER_CONNECTION_LOST')
            }
          }
        }
      } finally {
        this.nodes.releaseObject(session, objectId, undefined, refCdpSessionId)
      }
    }
    const after = satisfied
      ? await this.readContentBaseline(session, undefined, signal, evidenceDeadlineMs - Date.now(), textFrame)
      : undefined
    const newContent: BrowserWaitEvidence['newContent'] =
      baseline?.length === undefined || after?.length === undefined
        ? 'unknown'
        : after.length > baseline.length ? 'observed' : 'not_observed'
    const condition: BrowserWaitEvidence['condition'] = wantsTime ? 'time'
      : wantsText ? 'text' : wantsUrl ? 'url' : wantsRef ? 'ref' : 'stable'
    let basis: BrowserWaitEvidence['basis']
    let completion: BrowserWaitEvidence['completion'] = 'unverified'
    if (wantsText) {
      if (!satisfied) basis = 'timeout'
      else if (baseline === undefined) basis = 'baseline_unavailable'
      else if (baseline.textPresent === true) basis = 'preexisting_marker'
      else {
        basis = 'exclusive_text_marker'
        completion = 'verified'
      }
    } else if (wantsStable) {
      basis = satisfied ? 'quiet_only' : 'timeout'
    } else if (wantsTime) {
      basis = 'fixed_delay'
    } else if (wantsUrl) {
      basis = satisfied ? 'address_only' : 'timeout'
    } else {
      basis = satisfied ? 'node_only' : 'timeout'
    }
    const waitEvidence: BrowserWaitEvidence = {
      condition, conditionMet: satisfied, completion, basis, newContent,
    }
    const frameIds = wantsText && !satisfied && textFrame === undefined && session.knownFrames !== undefined && session.knownFrames.size > 0
      ? [...session.knownFrames.keys()].slice(0, 3)
      : []
    const frameHint = frameIds.length > 0
      ? `Target text was not found in the main document; if it lives inside an iframe, retry webpage_snapshot(wait={text, frame_id}) with frame_id (${frameIds.join(', ')}).`
      : undefined
    const result = await this.navigation.settleMutation(session, 'wait', beforeUrl, false, signal)
    return {
      ...result,
      satisfied,
      waitEvidence,
      ...signals !== undefined ? { signals } : {},
      ...refState !== undefined ? { refState } : {},
      ...frameHint !== undefined ? { frameHint } : {},
    }
  }

  private async readContentBaseline(
    session: SessionState,
    marker: string | undefined,
    signal: AbortSignal | undefined,
    remainingMs: number,
    frame?: KnownFrame,
  ): Promise<{ length: number; textPresent: boolean } | undefined> {
    if (remainingMs <= 0) return undefined
    const includes = marker === undefined ? 'false' : `t.includes(${JSON.stringify(marker)})`
    try {
      let value: unknown
      if (frame !== undefined) {
        const stepDeadline = Date.now() + Math.min(this.config.commandTimeoutMs, remainingMs)
        const frameDocId = await resolveFrameDocumentObjectId(session, frame, signal, () => stepDeadline - Date.now())
        if (!frameDocId) return undefined
        try {
          const callTimeout = stepDeadline - Date.now()
          if (callTimeout <= 0) return undefined
          const evaluated = await session.connection.send<EvaluateResult>(
            'Runtime.callFunctionOn',
            {
              objectId: frameDocId,
              functionDeclaration: `function () { const el = this.body; const t = el && el.innerText !== undefined ? el.innerText : ''; return { length: t.length, textPresent: ${includes} }; }`,
              returnByValue: true,
            },
            {
              signal,
              timeoutMs: callTimeout,
              ...(frame.cdpSessionId !== undefined ? { sessionId: frame.cdpSessionId } : {}),
            },
          )
          value = evaluated.result?.value
        } finally {
          this.nodes.releaseObject(session, frameDocId, undefined, frame.cdpSessionId)
        }
      } else {
        const evaluated = await session.connection.send<EvaluateResult>(
          'Runtime.evaluate',
          {
            expression: `(() => { const el = document.body; const t = el && el.innerText !== undefined ? el.innerText : '';`
              + ` return { length: t.length, textPresent: ${includes} }; })()`,
            returnByValue: true,
          },
          { signal, timeoutMs: Math.min(this.config.commandTimeoutMs, remainingMs) },
        )
        value = evaluated.result?.value
      }
      if (value === null || typeof value !== 'object') return undefined
      const record = value as Record<string, unknown>
      const length = record['length']
      if (typeof length !== 'number' || !Number.isFinite(length)) return undefined
      return { length, textPresent: record['textPresent'] === true }
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason ?? error
      return undefined
    }
  }

  async readBaseline(
    session: SessionState,
    text: string,
    signal?: AbortSignal,
    options?: { readonly ref?: string; readonly frameId?: string },
  ): Promise<BrowserTextBaseline | undefined> {
    const frame = knownFrameFor(session, options?.frameId, options?.ref)
    return this.readContentBaseline(session, text, signal, this.config.commandTimeoutMs, frame)
  }

  private async waitUntilStable(
    session: SessionState,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
    stableMs?: number,
  ): Promise<{ satisfied: boolean; signals: NonNullable<BrowserMutationResult['signals']> }> {
    const deadlineMs = timeoutMs ?? this.config.waitTimeoutMs
    const windowMs = stableMs === undefined ? this.config.stableQuietWindowMs : Math.ceil(stableMs / 2)
    const graceMs = this.config.stableNetworkGraceMs
    const deadline = Date.now() + deadlineMs
    let quietStreak = 0
    let networkBusySince: number | undefined
    let signals: NonNullable<BrowserMutationResult['signals']> = {
      readyState: 'loading',
      dom: 'busy',
      network: 'busy',
    }
    const installed = await this.withinDeadline(deadline, signal, timeout =>
      this.evaluateDomQuietInstall(session, signal, timeout).then(() => true))
    if (installed === undefined) return { satisfied: false, signals }
    for (;;) {
      const ready = await this.withinDeadline(deadline, signal, timeout =>
        this.evaluateReadyComplete(session, signal, timeout))
      if (ready === undefined) return { satisfied: false, signals }
      const mutations = await this.withinDeadline(deadline, signal, timeout =>
        this.evaluateDomQuietRead(session, signal, timeout))
      if (mutations === undefined) return { satisfied: false, signals }
      if (mutations === 0) quietStreak += 1
      else quietStreak = 0
      const inflight = session.networkCollector.inflight
      if (inflight > 0) networkBusySince ??= Date.now()
      else networkBusySince = undefined
      const networkQuiet = inflight === 0
      const networkOk = networkQuiet
        || (networkBusySince !== undefined && Date.now() - networkBusySince >= graceMs)
      signals = {
        readyState: ready ? 'complete' : 'loading',
        dom: quietStreak >= STABLE_QUIET_WINDOWS ? 'quiet' : 'busy',
        network: networkQuiet ? 'quiet' : 'busy',
      }
      if (ready && quietStreak >= STABLE_QUIET_WINDOWS && networkOk) {
        return { satisfied: true, signals }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { satisfied: false, signals }
      await delay(Math.min(windowMs, remaining), signal)
    }
  }

  private async withinDeadline<T>(
    deadline: number,
    signal: AbortSignal | undefined,
    command: (timeoutMs: number) => Promise<T>,
  ): Promise<T | undefined> {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return undefined
    const timeoutMs = Math.min(this.config.commandTimeoutMs, remaining)
    try {
      return await command(timeoutMs)
    } catch (error) {
      if (signal?.aborted !== true && timeoutMs < this.config.commandTimeoutMs
        && Date.now() >= deadline && error instanceof BrowserError
        && error.code === 'BROWSER_CDP_COMMAND_TIMEOUT') return undefined
      throw error
    }
  }

  private async evaluateReadyComplete(session: SessionState, signal?: AbortSignal, timeoutMs = this.config.commandTimeoutMs): Promise<boolean> {
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      { expression: 'document.readyState === "complete"', returnByValue: true },
      { signal, timeoutMs },
    )
    return evaluated.result?.value === true
  }

  private async evaluateDomQuietInstall(session: SessionState, signal?: AbortSignal, timeoutMs = this.config.commandTimeoutMs): Promise<void> {
    await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      {
        expression: '(() => { const g = globalThis; if (g.__dsh_mut_installed === true) return true; try { g.__dsh_mut_count = 0; new MutationObserver(() => { g.__dsh_mut_count = (g.__dsh_mut_count ?? 0) + 1 }).observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true }); g.__dsh_mut_installed = true; return true } catch { return false } })()',
        returnByValue: true,
      },
      { signal, timeoutMs },
    )
  }

  private async evaluateDomQuietRead(session: SessionState, signal?: AbortSignal, timeoutMs = this.config.commandTimeoutMs): Promise<number> {
    const evaluated = await session.connection.send<EvaluateResult>(
      'Runtime.evaluate',
      {
        expression: '(() => { const g = globalThis; const n = Number(g.__dsh_mut_count ?? 0); g.__dsh_mut_count = 0; return n })()',
        returnByValue: true,
      },
      { signal, timeoutMs },
    )
    const value = evaluated.result?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }

}

function refPredicate(state: 'removed' | 'hidden' | 'visible' | 'enabled' | undefined): string {
  if (state === 'hidden') {
    return 'function () { if (!this.isConnected) return false;'
      + ' if (typeof this.checkVisibility === "function") return !this.checkVisibility({ visibilityProperty: true });'
      + ' const r = this.getBoundingClientRect(); const v = getComputedStyle(this).visibility;'
      + ' return v === "hidden" || v === "collapse" || !(r.width > 0 && r.height > 0); }'
  }
  if (state === 'visible') {
    return 'function () { if (!this.isConnected) return false;'
      + ' if (typeof this.checkVisibility === "function") return this.checkVisibility({ visibilityProperty: true });'
      + ' const r = this.getBoundingClientRect(); const v = getComputedStyle(this).visibility;'
      + ' return v !== "hidden" && v !== "collapse" && r.width > 0 && r.height > 0; }'
  }
  if (state === 'enabled') {
    return 'function () { if (!this.isConnected) return false; if (this.disabled === true) return false;'
      + ' return this.getAttribute("aria-disabled") !== "true"; }'
  }
  return 'function () { return !this.isConnected; }'
}
