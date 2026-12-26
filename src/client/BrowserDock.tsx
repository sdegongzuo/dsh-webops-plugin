import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { BROWSER_NS } from './locales.ts'
import { browserCallsFrom, observeBrowser, visitedPages, type BrowserCall } from './observation.ts'
import {
  buildCallDiagnostic,
  buildFailuresDiagnostic,
  buildRecentTraceDiagnostic,
  clientEnvironment,
  PLUGIN_VERSION,
  type DiagnosticInput,
  type DiagnosticLabels,
} from './diagnostics.ts'
import { CopyButton } from './CopyButton.tsx'
import { formatRuntimeCheck } from '../browser/runtime-check.ts'
import type { PickResolution } from '../browser/pick-target.ts'
import type { RuntimeCheckReport } from '../window-rpc.ts'
import type { QueuedAnnotationBatch, QueuedAnnotationEvidence } from '../browser-electron/annotation-queue.ts'

export type BrowserDockProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<typeof BROWSER_NS> & {
  readonly showWindow: (() => Promise<void>) | undefined
  readonly pullAnnotations?: ((sessionId: string | undefined, includeUnowned?: boolean, signal?: AbortSignal, consumerId?: string) => Promise<readonly QueuedAnnotationBatch[]>) | undefined
  readonly releaseAnnotations?: ((sessionId: string | undefined, includeUnowned?: boolean, consumerId?: string) => Promise<void>) | undefined
  readonly runCheck: (() => Promise<RuntimeCheckReport>) | undefined
  readonly recoverTab: (() => Promise<{ kept: number; opened: string }>) | undefined
  readonly pickElement: (() => Promise<PickResolution>) | undefined
  readonly useTrajectory?: unknown
}

const SAFE_PREVIEW_DATA_URL_PATTERN = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/
const pendingAnnotationsBySession = new Map<string, QueuedAnnotationBatch[]>()
const recentEvidenceBySession = new Map<string, QueuedAnnotationEvidence[]>()

export function isSafePreviewDataUrl(value: unknown): value is string {
  return typeof value === 'string' && SAFE_PREVIEW_DATA_URL_PATTERN.test(value)
}

export function extractBatchEvidence(batches: readonly QueuedAnnotationBatch[]): QueuedAnnotationEvidence[] {
  for (let i = batches.length - 1; i >= 0; i -= 1) {
    const ev = batches[i]?.evidence
    if (Array.isArray(ev) && ev.length > 0) return [...ev]
  }
  return []
}

function storeRecentEvidence(sessionId: string | undefined, batches: readonly QueuedAnnotationBatch[]): QueuedAnnotationEvidence[] | undefined {
  const extracted = extractBatchEvidence(batches)
  if (extracted.length === 0) return undefined
  recentEvidenceBySession.set(pendingBucketKey(sessionId), extracted)
  return extracted
}

function clearRecentEvidence(sessionId: string | undefined): void {
  recentEvidenceBySession.delete(pendingBucketKey(sessionId))
}

function pendingBucketKey(sessionId: string | undefined): string {
  return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : '__default__'
}

function storePendingAnnotations(sessionId: string | undefined, batches: readonly QueuedAnnotationBatch[]): QueuedAnnotationBatch[] {
  if (batches.length === 0) return pendingAnnotationsBySession.get(pendingBucketKey(sessionId)) ?? []
  const key = pendingBucketKey(sessionId)
  const existing = pendingAnnotationsBySession.get(key) ?? []
  const seen = new Set(existing.map(b => b.id))
  const merged = [...existing, ...batches.filter(b => !seen.has(b.id))]
  pendingAnnotationsBySession.set(key, merged)
  return merged
}

function clearPendingAnnotations(sessionId: string | undefined): void {
  pendingAnnotationsBySession.delete(pendingBucketKey(sessionId))
}

export function draftDetectLength(draft: string, occurrences: unknown): number {
  if (typeof draft !== 'string') return 0
  let length = draft.length
  if (Array.isArray(occurrences)) {
    for (const occurrence of occurrences) {
      if (occurrence === null || typeof occurrence !== 'object') continue
      const item = occurrence as { length?: unknown; offset?: unknown }
      if (typeof item.length !== 'number' || !Number.isFinite(item.length) || item.length < 1) continue
      if (item.offset !== undefined) {
        if (typeof item.offset !== 'number' || !Number.isFinite(item.offset) || item.offset < 0 || item.offset + item.length > draft.length) continue
      }
      // 引用 chip 在 detect 坐标中占一个原子位，clipboardText 里展开为完整文本。
      length -= item.length - 1
    }
  }
  return Math.max(0, length)
}

export function shouldIncludeUnowned(sessionId: string | undefined, subagent: unknown, embedded: boolean): boolean {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return false
  if (subagent !== null && subagent !== undefined) return false
  return !embedded
}

export function insertAnnotationText(
  actions: {
    captureInsertion?: () => unknown
    insertText?: (text: string, span: unknown) => boolean
    setDraft?: (text: string) => void
  } | undefined,
  existingDraft: string,
  incomingText: string,
  detectLength?: number,
): boolean {
  const payload = incomingText.trim()
  if (actions === undefined || payload === '') return false
  if (typeof actions.captureInsertion === 'function' && typeof actions.insertText === 'function') {
    try {
      const rawSpan = actions.captureInsertion() as { start?: number; end?: number; draftRev?: number } | undefined
      if (rawSpan === undefined || typeof rawSpan.start !== 'number' || typeof rawSpan.end !== 'number') return false
      const hasDraft = existingDraft.trim() !== ''
      if (rawSpan.start !== rawSpan.end) {
        // 避免覆盖用户当前选中文字，交由外层暂存重试或复制。
        return false
      }
      const prefix = hasDraft ? '\n\n' : ''
      if (hasDraft && rawSpan.end < existingDraft.length) {
        // 光标位于句中时优先尝试无损追加到文末；引用 chip 的 detect 长度短于 clipboardText，需用调用方传入的 detect 坐标。
        const end = typeof detectLength === 'number' && Number.isFinite(detectLength) && detectLength >= 0
          ? Math.min(existingDraft.length, Math.round(detectLength))
          : existingDraft.length
        if (end > rawSpan.end) {
          const endSpan = { start: end, end, draftRev: rawSpan.draftRev }
          if (actions.insertText(`${prefix}${payload}`, endSpan)) return true
        }
        return actions.insertText(`${prefix}${payload}`, rawSpan)
      }
      return actions.insertText(`${prefix}${payload}`, rawSpan)
    } catch {
      return false
    }
  }
  // 仅在宿主完全缺少 insertText 原子能力时回退 setDraft，避免清空引用/引用块或绕过冻结态。
  if (typeof actions.setDraft === 'function') {
    const next = existingDraft.trim() === '' ? payload : `${existingDraft.trimEnd()}\n\n${payload}`
    actions.setDraft(next)
    return true
  }
  return false
}

type ChatSelector = (selector: (state: unknown) => unknown) => unknown

const identity = (state: unknown): unknown => state

const constantChat: ChatSelector = () => undefined

const ROW_FONT: CSSProperties = {
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
  lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
}

const LEADING_SIZE = 'calc(16px + var(--dsh-content-font-delta, 0px))'

const PANEL: CSSProperties = {
  margin: '4px 0 4px 4px',
  border: '0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))',
  borderRadius: 'var(--dsw-radius-lg, 8px)',
  background: 'var(--dsw-alias-markdown-code-block, transparent)',
  color: 'var(--dsw-alias-label-secondary, inherit)',
  overflow: 'hidden',
}

const COVER_BG = 'var(--dsw-alias-markdown-code-block, #f9fafb)'

const PANEL_MAX_HEIGHT = 'calc((100vh - 246px) * 0.8 - 32px)'

function useBrowserCalls(useTrajectory: unknown, useChat: unknown): readonly BrowserCall[] {
  const readSnapshot = (typeof useTrajectory === 'function'
    ? useTrajectory
    : typeof useChat === 'function' ? useChat : constantChat) as ChatSelector
  const snapshot = readSnapshot(identity)
  return useMemo(() => browserCallsFrom(snapshot), [snapshot])
}

function failureSummary(text: string): string {
  const firstLine = (text.split('\n')[0] ?? '').replace(/^Error:\s*/, '').trim()
  const sentence = firstLine.split(/(?<=[。！？])|[.!?]\s/)[0] ?? firstLine
  return sentence.length > 100 ? `${sentence.slice(0, 100)}…` : sentence
}

function BrowserGlyph(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"
      style={{ flexShrink: 0, display: 'block' }}>
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.2" />
      <path d="M1.75 8h12.5M8 1.75c1.9 1.9 1.9 10.6 0 12.5M8 1.75c-1.9 1.9-1.9 10.6 0 12.5"
        stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

function Chevron({ open }: { readonly open: boolean }): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"
      style={{
        flexShrink: 0, display: 'block',
        transform: open ? 'rotate(180deg)' : 'none',
        transition: 'transform 120ms ease',
      }}>
      <path d="M4 6.5 8 10.5l4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function BrowserDock(props: BrowserDockProps) {
  const { useChat, useTrajectory, t, showWindow, pullAnnotations, releaseAnnotations, runCheck, recoverTab, pickElement, inputActions, session, input } = props
  const calls = useBrowserCalls(useTrajectory, useChat)
  const observation = observeBrowser(calls)
  const state = observation.running ? 'running' : observation.failures > 0 ? 'error' : 'idle'
  const idle = observation.calls === 0
  const [failuresOnly, setFailuresOnly] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [windowRequest, setWindowRequest] = useState<'idle' | 'opening' | 'failed'>('idle')
  const [checkRequest, setCheckRequest] = useState<'idle' | 'running' | 'failed'>('idle')
  const [checkReport, setCheckReport] = useState<RuntimeCheckReport | undefined>(undefined)
  const [recoverNote, setRecoverNote] = useState<string | undefined>(undefined)
  const [pickNote, setPickNote] = useState<string | undefined>(undefined)
  const [annotationNote, setAnnotationNote] = useState<string | undefined>(undefined)
  const [pendingAnnotations, setPendingAnnotations] = useState<readonly QueuedAnnotationBatch[]>([])
  const [recentEvidence, setRecentEvidence] = useState<readonly QueuedAnnotationEvidence[]>([])
  const [evidenceOpen, setEvidenceOpen] = useState(false)
  const dockRootRef = useRef<HTMLDivElement | null>(null)
  const noteTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [recoverRequest, setRecoverRequest] = useState<'idle' | 'running' | 'failed'>('idle')
  const [pickRequest, setPickRequest] = useState<'idle' | 'running' | 'failed'>('idle')
  const sessionId = typeof session?.sessionId === 'string' && session.sessionId.trim() !== ''
    ? session.sessionId.trim()
    : undefined
  const draftTextRef = useRef('')
  draftTextRef.current = typeof input?.draft === 'string'
    ? input.draft
    : ''
  const draftDetectLengthRef = useRef(0)
  draftDetectLengthRef.current = draftDetectLength(draftTextRef.current, input?.occurrences)
  const inputActionsRef = useRef(inputActions)
  inputActionsRef.current = inputActions
  function tryApplyAnnotations(
    batches: readonly QueuedAnnotationBatch[],
    isActive: () => boolean,
  ): boolean {
    const combined = batches.map(b => b.text).filter(s => s.trim() !== '').join('\n\n')
    const total = batches.reduce((sum, b) => sum + (Number.isFinite(b.count) ? b.count : 0), 0)
    if (combined === '') return true
    const inserted = insertAnnotationText(
      inputActionsRef.current as unknown as Parameters<typeof insertAnnotationText>[0],
      draftTextRef.current,
      combined,
      draftDetectLengthRef.current,
    )
    if (inserted) {
      clearPendingAnnotations(sessionId)
      if (isActive()) {
        setPendingAnnotations([])
        setAnnotationNote(t('annotationsInserted').replace('{count}', String(total)))
        if (noteTimerRef.current !== undefined) clearTimeout(noteTimerRef.current)
        noteTimerRef.current = setTimeout(() => {
          noteTimerRef.current = undefined
          if (isActive()) setAnnotationNote(undefined)
        }, 4000)
      }
      return true
    }
    const kept = storePendingAnnotations(sessionId, batches)
    if (isActive()) {
      setPendingAnnotations(kept)
      setAnnotationNote(t('annotationsPending').replace('{count}', String(kept.reduce((s, b) => s + (Number.isFinite(b.count) ? b.count : 0), 0))))
    }
    return false
  }
  useEffect(() => {
    const cached = pendingAnnotationsBySession.get(pendingBucketKey(sessionId)) ?? []
    setPendingAnnotations(cached)
    setRecentEvidence(recentEvidenceBySession.get(pendingBucketKey(sessionId)) ?? [])
    setEvidenceOpen(false)
    if (pullAnnotations === undefined) return
    let active = true
    let inflight = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const consumerId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `ann-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const isVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
      const el = dockRootRef.current
      if (el !== null && typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false
      return true
    }
    const canIncludeUnowned = () => {
      const el = dockRootRef.current
      const embedded = el !== null && typeof el.closest === 'function'
        && el.closest('[data-conversation-variant="embedded"]') !== null
      return shouldIncludeUnowned(sessionId, session?.subagent ?? null, embedded)
    }
    const release = () => {
      if (releaseAnnotations === undefined) return
      try {
        void releaseAnnotations(sessionId, canIncludeUnowned(), consumerId).catch(() => {})
      } catch {}
    }
    const schedule = (delay: number) => {
      if (!active) return
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        void poll()
      }, delay)
    }
    const poll = async () => {
      if (!active || inflight || !isVisible()) return
      inflight = true
      const started = Date.now()
      try {
        const fetched = await pullAnnotations(sessionId, canIncludeUnowned(), undefined, consumerId)
        if (fetched.length === 0) return
        const latestEvidence = storeRecentEvidence(sessionId, fetched)
        if (!active) {
          // 卸载或切会话时服务端已完成 drain，必须缓存到模块队列，避免永久丢失。
          storePendingAnnotations(sessionId, fetched)
          return
        }
        if (latestEvidence !== undefined) setRecentEvidence(latestEvidence)
        const merged = storePendingAnnotations(sessionId, fetched)
        tryApplyAnnotations(merged, () => active)
      } catch {} finally {
        inflight = false
        if (active && isVisible()) {
          // 正常长轮询挂起约 25s；快速返回或异常时退避，避免空转。
          schedule(Date.now() - started < 250 ? 1200 : 0)
        }
      }
    }
    const onVisibility = () => {
      if (isVisible()) {
        if (!inflight) {
          if (retryTimer !== undefined) {
            clearTimeout(retryTimer)
            retryTimer = undefined
          }
          void poll()
        }
        return
      }
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      // 桌面协议层不保证把 fetch abort 传到宿主；只靠 abort 会让旧等待者继续吞批次。显式释放消费令牌。
      release()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    if (cached.length > 0) tryApplyAnnotations(cached, () => active)
    void poll()
    return () => {
      active = false
      release()
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      if (noteTimerRef.current !== undefined) {
        clearTimeout(noteTimerRef.current)
        noteTimerRef.current = undefined
      }
    }
  }, [pullAnnotations, releaseAnnotations, sessionId, session?.subagent, t])
  async function runRecover() {
    if (recoverTab === undefined || recoverRequest === 'running') return
    setRecoverRequest('running')
    try {
      const result = await recoverTab()
      setRecoverNote(`${t('runtimeRecovered')} kept=${String(result.kept)}`)
      setRecoverRequest('idle')
      setExpanded(true)
    } catch {
      setRecoverRequest('failed')
      setExpanded(true)
    }
  }
  async function runPick() {
    if (pickElement === undefined || pickRequest === 'running') return
    setPickRequest('running')
    setPickNote(undefined)
    try {
      const result = await pickElement()
      setPickNote(result.ok ? `${result.ref} ${result.role} ${result.name}` : `${t('runtimePickFailed')} ${result.reason}`)
      setPickRequest('idle')
      setExpanded(true)
    } catch {
      setPickRequest('failed')
      setExpanded(true)
    }
  }
  async function runRuntimeCheck() {
    if (runCheck === undefined || checkRequest === 'running') return
    setCheckRequest('running')
    try {
      const report = await runCheck()
      if (report.kind !== 'runtime-check') throw new Error('unexpected check')
      setCheckReport(report)
      setCheckRequest('idle')
      setExpanded(true)
    } catch {
      setCheckRequest('failed')
      setExpanded(true)
    }
  }
  async function openWindow() {
    if (showWindow === undefined || windowRequest === 'opening') return
    setWindowRequest('opening')
    try {
      await showWindow()
      setWindowRequest('idle')
    } catch {
      setWindowRequest('failed')
    }
  }
  const [hoveredCall, setHoveredCall] = useState<string | null>(null)
  const [focusedCall, setFocusedCall] = useState<string | null>(null)
  const recordsId = useId()
  const visits = useMemo(() => visitedPages(calls), [calls])
  const reachedPages = visits.filter(visit => visit.ok).length
  const runningCall = calls.findLast(call => !call.settled)
  const summary = observation.running
    ? `${t('active')}${runningCall ? ` · ${runningCall.toolName}` : ''}`
    : observation.failures > 0
      ? t('callsWithFailures')
          .replace('{total}', String(calls.length))
          .replace('{failed}', String(observation.failures))
      : idle ? t('idle') : `${String(calls.length)} ${t('completedCalls')}`
  const visibleCalls = [...calls].reverse().filter(call => !failuresOnly || (call.settled && call.isError))

  const diagnosticPage = { url: observation.url, title: observation.title, sessionId: observation.sessionId }
  const environment = clientEnvironment()
  const diagnosticLabels: Omit<DiagnosticLabels, 'heading'> = {
    page: t('diagnosticPage'),
    target: t('diagnosticTarget'),
    pageUnknown: t('diagnosticPageUnknown'),
    currentPage: t('diagnosticCurrentPage'),
    pageTitle: t('diagnosticTitle'),
    tab: t('diagnosticTab'),
    environment: t('diagnosticEnvironment'),
    plugin: t('diagnosticPlugin'),
    stats: t('diagnosticStats'),
    failedTools: t('diagnosticFailedTools'),
    sequence: t('diagnosticSequence'),
    errorCode: t('diagnosticErrorCode'),
    argsCheck: t('diagnosticArgsCheck'),
    argsJson: t('diagnosticArgsJson'),
    argsNotJson: t('diagnosticArgsNotJson'),
    argsMissing: t('diagnosticArgsMissing'),
    retry: t('diagnosticRetry'),
    arguments: t('arguments'),
    receipt: t('receipt'),
    noReceipt: t('emptyReceipt'),
    failure: t('diagnosticFailed'),
    succeeded: t('diagnosticSucceeded'),
    active: t('diagnosticActive'),
    remediationHeading: t('remediationHeading'),
    remediationIntro: t('remediationIntro'),
    remediationCodeUnknown: t('remediationCodeUnknown'),
    remediationRecoveryLabel: t('remediationRecoveryLabel'),
    remediationNoRecovery: t('remediationNoRecovery'),
    remediationDispatchLabel: t('remediationDispatchLabel'),
    remediationDispatchNone: t('remediationDispatchNone'),
    remediationLaterLabel: t('remediationLaterLabel'),
    remediationLaterSuccess: t('remediationLaterSuccess'),
    remediationDialogHandled: t('remediationDialogHandled'),
    remediationLaterHeading: t('remediationLaterHeading'),
    remediationPromptHeading: t('remediationPromptHeading'),
    remediationPromptCodes: t('remediationPromptCodes'),
    remediationPrompt: t('remediationPrompt'),
  }
  const diagnosticFor = (heading: string): DiagnosticInput => ({
    labels: { ...diagnosticLabels, heading },
    current: diagnosticPage,
    environment,
    pluginVersion: PLUGIN_VERSION,
    sessionCalls: calls,
  })

  return (
    <div
      ref={dockRootRef}
      data-dsh-browser-dock=""
      data-dsh-browser-state={state}
      style={{
        display: 'flex', flexDirection: 'column-reverse',
        boxSizing: 'border-box', flex: 'none', minWidth: 0,
        width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))',
        maxWidth: 'var(--dsh-composer-card-max-width, calc(var(--dsh-chat-content-width, 748px) + 32px))',
        margin: '0 auto 4px',
        ...ROW_FONT,
        color: expanded ? 'var(--dsw-alias-label-secondary, inherit)' : 'var(--dsw-alias-label-tertiary, #81858c)',
        transition: 'color 100ms ease',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={recordsId}
          data-dsh-browser-header=""
          onClick={() => {
            if (!expanded) setFailuresOnly(observation.failures > 0)
            setExpanded(value => !value)
          }}
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            cursor: 'pointer', border: 0, padding: 0, background: 'transparent',
            color: 'inherit', font: 'inherit', textAlign: 'left', width: '100%', minWidth: 0,
            borderRadius: 8,
          }}
        >
          <span style={{ width: LEADING_SIZE, height: LEADING_SIZE, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <BrowserGlyph />
          </span>
          <span style={{ flexShrink: 0 }}>{t('title')}</span>
          {}
          <span data-dsh-browser-failures={!observation.running && observation.failures > 0 ? '' : undefined}
            title={summary}
            style={{
              marginLeft: 8, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
            {!observation.running && observation.failures > 0 ? (
              <>
                <span>{`${String(calls.length)} ${t('totalCalls')} · `}</span>
                <span style={{ color: 'var(--dsw-alias-status-error, #d04444)' }}>
                  {`${String(observation.failures)} ${t('failedCount')}`}
                </span>
              </>
            ) : summary}
          </span>
          <span style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex' }}>
            <Chevron open={expanded} />
          </span>
        </button>
        {runCheck === undefined ? null : (
          <button
            type="button"
            data-dsh-browser-runtime-check=""
            disabled={checkRequest === 'running'}
            onClick={() => { void runRuntimeCheck() }}
            style={{
              flexShrink: 0, whiteSpace: 'nowrap', padding: '0 8px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6,
              cursor: checkRequest === 'running' ? 'wait' : 'pointer', background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, inherit)', font: 'inherit', lineHeight: 'inherit',
            }}
          >
            {checkRequest === 'running' ? t('runtimeChecking') : t('runtimeCheck')}
          </button>
        )}
        {recoverTab === undefined ? null : (
          <button type="button" data-dsh-browser-recover="" disabled={recoverRequest === 'running'} onClick={() => { void runRecover() }}
            style={{ flexShrink: 0, whiteSpace: 'nowrap', padding: '0 8px', border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6, cursor: recoverRequest === 'running' ? 'wait' : 'pointer', background: 'transparent', color: 'inherit', font: 'inherit' }}>
            {recoverRequest === 'running' ? t('runtimeRecovering') : t('runtimeRecover')}
          </button>
        )}
        {pickElement === undefined ? null : (
          <button type="button" data-dsh-browser-pick="" disabled={pickRequest === 'running'} onClick={() => { void runPick() }}
            style={{ flexShrink: 0, whiteSpace: 'nowrap', padding: '0 8px', border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6, cursor: pickRequest === 'running' ? 'wait' : 'pointer', background: 'transparent', color: 'inherit', font: 'inherit' }}>
            {pickRequest === 'running' ? t('runtimePicking') : t('runtimePick')}
          </button>
        )}
        {showWindow === undefined ? null : (
          <>
            {annotationNote === undefined ? null : (
              <span role="status" data-dsh-browser-annotation-note="" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', whiteSpace: 'nowrap' }}>
                {annotationNote}
              </span>
            )}
            {pendingAnnotations.length === 0 ? null : (
              <>
                <button
                  type="button"
                  data-dsh-browser-annotation-retry=""
                  onClick={() => { tryApplyAnnotations(pendingAnnotations, () => true) }}
                  style={{
                    flexShrink: 0, whiteSpace: 'nowrap', padding: '0 6px',
                    border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6,
                    cursor: 'pointer', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12,
                  }}
                >
                  {t('annotationsRetry')}
                </button>
                <CopyButton
                  label={t('annotationsCopy')}
                  copiedLabel={t('copied')}
                  failedLabel={t('copyError')}
                  text={() => pendingAnnotations.map(b => b.text).filter(s => s.trim() !== '').join('\n\n')}
                  onCopied={() => {
                    clearPendingAnnotations(sessionId)
                    setPendingAnnotations([])
                    setAnnotationNote(undefined)
                  }}
                />
              </>
            )}
            {windowRequest === 'failed' ? (
              <span role="status" style={{ color: 'var(--dsw-alias-status-error, #d04444)' }}>
                {t('openWindowError')}
              </span>
            ) : null}
            <button
              type="button"
              data-dsh-browser-open-window=""
              disabled={windowRequest === 'opening'}
              onClick={() => { void openWindow() }}
              style={{
                flexShrink: 0, whiteSpace: 'nowrap', padding: '0 8px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6,
                cursor: windowRequest === 'opening' ? 'wait' : 'pointer', background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, inherit)', font: 'inherit', lineHeight: 'inherit',
              }}
            >
              {windowRequest === 'opening' ? t('openingWindow') : t('openWindow')}
            </button>
          </>
        )}
      </div>
      <div id={recordsId} hidden={!expanded} data-dsh-browser-records style={{ ...PANEL, minWidth: 0 }}>
        {checkRequest === 'failed' ? (
          <p role="status" data-dsh-browser-runtime-error="" style={{ margin: '8px 12px', color: 'var(--dsw-alias-status-error, #d04444)' }}>
            {t('runtimeCheckError')}
          </p>
        ) : null}
        {recoverRequest === 'failed' ? <p data-dsh-browser-recover-error="" style={{ margin: '8px 12px', color: 'var(--dsw-alias-status-error, #d04444)' }}>{t('runtimeRecoverError')}</p> : null}
        {recoverNote === undefined ? null : <p data-dsh-browser-recover-note="" style={{ margin: '8px 12px' }}>{recoverNote}</p>}
        {pickRequest === 'failed' ? <p data-dsh-browser-pick-error="" style={{ margin: '8px 12px', color: 'var(--dsw-alias-status-error, #d04444)' }}>{t('runtimePickError')}</p> : null}
        {pickNote === undefined ? null : <p data-dsh-browser-pick-note="" style={{ margin: '8px 12px' }}>{pickNote}</p>}
        {checkReport === undefined ? null : (
          <pre data-dsh-browser-runtime-report="" style={{ margin: '8px 12px', whiteSpace: 'pre-wrap', font: 'inherit' }}>
            {formatRuntimeCheck(checkReport)}
          </pre>
        )}
        {}
        <div style={{
          boxSizing: 'border-box', maxHeight: PANEL_MAX_HEIGHT,
          overflowY: 'auto', padding: '4px 12px 8px',
        }}>
          {idle ? <p data-dsh-browser-hint style={{ margin: '8px 0', opacity: 0.75 }}>{t('idleHint')}</p> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0', opacity: 0.8 }}>
              {observation.url === undefined ? null : (
                <>
                  <span data-dsh-browser-title style={{ overflowWrap: 'anywhere' }}>{observation.title ?? t('untitled')}</span>
                  <code data-dsh-browser-url style={{ overflowWrap: 'anywhere' }}>{observation.url}</code>
                </>
              )}
              <span>
                {`${t('snapshot')} ${String(observation.snapshots)} · ${t('screenshot')} ${String(observation.screenshots)}`}
              </span>
            </div>
          )}
          {}
          {visits.length === 0 ? null : (
            <details data-dsh-browser-visits={String(visits.length)}
              style={{ borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' }}>
              <summary style={{ cursor: 'pointer', padding: '6px 0', ...ROW_FONT, color: 'var(--dsw-alias-label-secondary, inherit)' }}>
                {reachedPages === 0 ? t('visitedNone') : t('visitedTitle', { count: reachedPages })}
              </summary>
              <ol style={{ listStyle: 'none', margin: '0 0 8px', padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {visits.map((visit, index) => (
                  <li key={`${visit.url}:${String(index)}`} data-dsh-browser-visit={visit.ok ? 'ok' : 'failed'}
                    style={{
                      display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, fontSize: 12,
                      color: visit.ok ? undefined : 'var(--dsw-alias-status-error, #d04444)',
                    }}>
                    <span style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                      <code style={{ wordBreak: 'break-all', overflowWrap: 'anywhere', minWidth: 0 }}>{visit.url}</code>
                      {visit.ok ? null : (
                        <span data-dsh-browser-visit-target style={{ flexShrink: 0, padding: '0 4px', borderRadius: 4, border: '1px solid currentColor', opacity: 0.85 }}>
                          {t('visitedTarget')}
                        </span>
                      )}
                    </span>
                    <span style={{ opacity: 0.75, overflowWrap: 'anywhere' }}>
                      {visit.title ?? (visit.ok ? t('untitled') : t('visitedFailed'))}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          )}
          {}
          {idle ? null : (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '6px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={failuresOnly} onChange={event => setFailuresOnly(event.target.checked)} />
                {t('failuresOnly')}
              </label>
              <CopyButton
                label={t('copyRecentTrace')}
                copiedLabel={t('copied')}
                failedLabel={t('copyError')}
                title={t('copyRecentTraceHint')}
                text={() => buildRecentTraceDiagnostic(calls, diagnosticFor(t('recentTraceHeading')))}
                style={{ marginLeft: 'auto' }}
              />
              {}
              {observation.failures > 0 ? (
                <CopyButton
                  label={t('copyFailureReport')}
                  copiedLabel={t('copied')}
                  failedLabel={t('copyError')}
                  title={t('copyFailureHint')}
                  text={() => buildFailuresDiagnostic(calls, diagnosticFor(t('diagnosticHeading', { count: observation.failures })))}
                />
              ) : null}
            </div>
          )}
          {!idle && visibleCalls.length === 0 ? <p style={{ opacity: 0.75 }}>{t('noRecords')}</p> : null}
          {visibleCalls.map((call, index) => {
            const rowKey = call.callId || `${call.toolName}:${String(index)}`
            const copyVisible = hoveredCall === rowKey || focusedCall === rowKey
            return (
              <details key={rowKey}
                data-dsh-browser-call-state={!call.settled ? 'running' : call.isError ? 'error' : 'success'}
                onMouseEnter={() => setHoveredCall(rowKey)}
                onMouseLeave={() => setHoveredCall(current => (current === rowKey ? null : current))}
                onFocus={() => setFocusedCall(rowKey)}
                onBlur={event => {
                  const next = event.relatedTarget
                  if (next instanceof Node && event.currentTarget.contains(next)) return
                  setFocusedCall(current => (current === rowKey ? null : current))
                }}
                style={{ borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' }}>
                {}
                <summary style={{ position: 'relative', cursor: 'pointer', padding: '6px 0', overflowWrap: 'anywhere' }}>
                  <span style={{ color: call.settled && call.isError ? 'var(--dsw-alias-status-error, #d04444)' : undefined }}>
                    {!call.settled ? t('active') : call.isError ? t('failure') : t('succeeded')}
                  </span>{' · '}<code>{call.toolName}</code>
                  {call.isError && call.resultText ? <span>{' · '}{failureSummary(call.resultText)}</span> : null}
                  {}
                  <span style={{
                    position: 'absolute', right: 0, top: 6,
                    paddingLeft: 8,
                    background: 'var(--dsw-alias-markdown-code-block, #f9fafb)',
                    opacity: copyVisible ? 1 : 0,
                    pointerEvents: copyVisible ? 'auto' : 'none',
                    transition: 'opacity 120ms ease',
                  }}>
                    <CopyButton
                      label={t('copyCallDetail')}
                      copiedLabel={t('copied')}
                      failedLabel={t('copyError')}
                      title={t('copyCallDetailHint')}
                      text={() => buildCallDiagnostic(call, diagnosticFor(t('diagnosticCallHeading', { count: 1 })))}
                      style={{ background: 'var(--dsw-alias-markdown-code-block, #f9fafb)' }}
                    />
                  </span>
                </summary>
                <div style={{ padding: '4px 0 8px' }}>
                  <strong>{t('arguments')}</strong>
                  <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0 8px', fontSize: 12 }}>{call.argsRaw || '—'}</pre>
                  <strong>{t('receipt')}</strong>
                  <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0', fontSize: 12 }}>
                    {call.resultText || (!call.settled ? t('active') : call.image ? t('imageReceipt') : t('emptyReceipt'))}
                  </pre>
                </div>
              </details>
            )
          })}
        </div>
      </div>
      {recentEvidence.length === 0 ? null : (
        <div
          data-dsh-browser-evidence-preview=""
          style={{
            ...PANEL,
            minWidth: 0,
            padding: '4px 10px',
            fontSize: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>
              {t('annotationsEvidenceTitle').replace('{count}', String(recentEvidence.length))}
            </span>
            <button
              type="button"
              data-dsh-browser-evidence-toggle=""
              aria-expanded={evidenceOpen}
              onClick={() => setEvidenceOpen(open => !open)}
              style={{
                flexShrink: 0, whiteSpace: 'nowrap', padding: '0 6px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6,
                cursor: 'pointer', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12,
              }}
            >
              {evidenceOpen ? t('annotationsEvidenceCollapse') : t('annotationsEvidenceExpand')}
            </button>
            <button
              type="button"
              data-dsh-browser-evidence-clear=""
              onClick={() => {
                clearRecentEvidence(sessionId)
                setRecentEvidence([])
                setEvidenceOpen(false)
              }}
              style={{
                marginLeft: 'auto', flexShrink: 0, whiteSpace: 'nowrap', padding: '0 6px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))', borderRadius: 6,
                cursor: 'pointer', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12,
              }}
            >
              {t('annotationsEvidenceClear')}
            </button>
          </div>
          {!evidenceOpen ? null : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6, maxHeight: 220, overflowY: 'auto' }}>
              {recentEvidence.map((item) => {
                const statusLabel = item.status === 'unavailable'
                  ? t('annotationsEvidenceStatusUnavailable')
                  : item.status === 'rejected'
                    ? t('annotationsEvidenceStatusRejected')
                    : t('annotationsEvidenceStatusOk')
                const statusColor = item.status === 'rejected'
                  ? 'var(--dsw-alias-status-error, #d04444)'
                  : item.status === 'unavailable'
                    ? '#b45309'
                    : 'inherit'
                const safePreview = isSafePreviewDataUrl(item.previewDataUrl) ? item.previewDataUrl : undefined
                return (
                  <div
                    key={`${item.id}:${String(item.index)}`}
                    data-dsh-browser-evidence-item={item.status}
                    style={{
                      display: 'flex', alignItems: 'flex-start', gap: 8, paddingTop: 6,
                      borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2))',
                      minWidth: 0,
                    }}
                  >
                    {safePreview === undefined ? null : (
                      <img
                        src={safePreview}
                        alt={t('annotationsEvidenceImageAlt').replace('{index}', String(item.index))}
                        style={{
                          width: 64, height: 48, objectFit: 'contain', flexShrink: 0,
                          borderRadius: 4, border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))',
                          background: 'rgba(127,127,127,0.08)',
                        }}
                      />
                    )}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                        <strong>{`#${String(item.index)}`}</strong>
                        <span style={{ color: statusColor }}>
                          {item.reason ? `${statusLabel}（${item.reason}）` : statusLabel}
                        </span>
                        {item.width !== undefined && item.height !== undefined ? (
                          <span style={{ opacity: 0.7 }}>{`${String(item.width)}×${String(item.height)}`}</span>
                        ) : null}
                      </div>
                      {item.ax ? (
                        <div style={{ opacity: 0.85, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                          {`${t('annotationsEvidenceAxLabel')}：${item.ax}`}
                        </div>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
