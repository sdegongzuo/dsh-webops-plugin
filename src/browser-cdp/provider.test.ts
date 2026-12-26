import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserError } from '../browser/types.ts'
import type { BrowserSnapshot } from '../browser/types.ts'
import { scriptInput } from '../browser/script-input.ts'
import { METRICS_ENV, StaleRefMetrics } from './metrics.ts'
import { CdpBrowserProvider, isAllowedScriptWriteOrigin } from './provider.ts'
import type { BrowserHolder } from './provider.ts'
import { PAGE_DOCUMENT_STATE_KEY } from './state.ts'
import { CdpConnection } from './protocol.ts'
import type { CdpSocket, CdpTarget, CdpTransport, CdpVersion, CdpWindowInputRevoked, CdpWindowTicket } from './protocol.ts'
import type { AxNode } from './snapshot.ts'
import type { PageObservation } from './page-observation.ts'
import { PageNodes } from './page-nodes.ts'

function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

class FakeChrome {
  readonly calls: { method: string; params: Record<string, unknown>; ticket?: CdpWindowTicket | undefined }[] = []
  readonly sockets: FakeSocket[] = []
  readonly closedTargets: string[] = []
  readonly targets: CdpTarget[] = []
  newTabError: BrowserError | undefined
  versionError: BrowserError | undefined
  navigateErrorText: string | undefined
  navigateErrorTexts: string[] = []
  axeNodes: AxNode[] = []
  page = { url: 'https://example.com/', title: 'Example' }
  href = 'about:blank'
  png = pngBytes(640, 480)
  readyStateComplete = true
  boxModel: readonly number[] | undefined = [10, 20, 110, 20, 110, 60, 10, 60]
  navigateOnClick = false
  navigationEventOnClick = true
  popupOnClick: CdpTarget | undefined
  onPopup: ((target: CdpTarget) => void) | undefined
  popupDelayMs = 120
  withinDocumentOnClick: string | undefined
  navigateOnEnter = false
  titleEmptyReads = 0
  pageMetaFailReads = 0
  elementConnected = true
  elementHidden = false
  frameHref: string | null = null
  crossOriginFrame = false
  frameTreeUrl: string | undefined = undefined
  waitTextFound = true
  bodyTextLength = 100
  markerPresentBeforeWait = false
  baselineUnavailable = false
  scrollTopValue: number | undefined = undefined
  contentDistillResult: unknown = undefined
  domMutationDelta = 0
  l0Chunks: { data?: string; base64Encoded?: boolean; eof?: boolean }[] | undefined
  l0ContentType: string | undefined
  detachError: string | undefined
  responseBody = 'pong'
  elementRect = { x: 10, y: 20, width: 100, height: 40 }
  elementRectSequence: { x: number; y: number; width: number; height: number }[] = []
  viewport: { width: number; height: number } | undefined = { width: 1280, height: 720 }
  resolveNodeError: string | undefined
  evaluateThrows: string | undefined
  hitTest: { hit: 'target' | 'other' | 'none'; href?: string | null; node?: { role: string; name: string; hint: string } | null } | undefined
    = { hit: 'target', href: null, node: null }
  elementDisabled = false
  fillSelectMiss = false
  fillOutcome: string | undefined = undefined
  composeOutcome: string | undefined = undefined
  failInsertText = false
  failImeOnce = false
  failImeAlways = false
  hangScreenshot = false
  wheelAcks = true
  hangEvaluate = false
  hangNavigate = false
  delayEvaluateMs = 0
  executeTargetFacts: { isElement: boolean; connected: boolean; mainDocument: boolean; nodeType: number } = {
    isElement: true, connected: true, mainDocument: true, nodeType: 1,
  }
  executeElementEnvelope: unknown = { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' }
  executeElementThrows: string | undefined
  executeElementHang = false
  executeElementDelayMs = 0
  executeElementNavigateTo: string | undefined
  hangResolveNode = false
  executeElementCalls = 0
  activeTargetId: string | undefined = undefined
  canActivate = false
  readonly activateCalls: string[] = []
  visibilityState: string | undefined = undefined
  challengeFacts: Record<string, unknown> | undefined = undefined
  visibilityAfterActivate: string | undefined = undefined
  overlay: { role: string; name: string; hint: string } | null = null
  history: { currentIndex: number; entries: { id: number; url: string }[] } = {
    currentIndex: 0,
    entries: [{ id: 1, url: 'https://example.com/' }],
  }
  reloadCount = 0
  fillEditable = false
  loaderId = 'loader-1'
  navigationLoader?: string
  missingBackendNodeIds = new Set<number>()
  layoutBoxes: { backendNodeId: number; bounds: number[] }[] = [
    { backendNodeId: 7, bounds: [0, 0, 200, 40] },
    { backendNodeId: 8, bounds: [0, 50, 200, 30] },
    { backendNodeId: 9, bounds: [0, 90, 200, 30] },
  ]
  layoutMetricsOverride: unknown
  enclosingBackendNodeId: number | null | undefined = undefined
  domTree: { backendNodeId: number[]; parentIndex: number[]; nodeName?: number[] } | undefined
  subtreeError: string | undefined
  windowInputEnabled = false
  inputFrameReady = true
  hangInputFrames = false
  windowInputGrantsTicket = true
  windowInputHumanForeground = false
  windowInputDeferredAcquire = false
  onCall: ((method: string, params: Record<string, unknown>) => void) | undefined
  readonly windowInputAcquires: { tabId: string; requestId: string; budgetMs: number }[] = []
  readonly windowInputGranted: CdpWindowTicket[] = []
  readonly windowInputReleases: string[] = []
  readonly windowInputCancels: string[] = []
  readonly windowInputResolved: { ticketId: string; evidence: string }[] = []
  readonly windowInputPending: { requestId: string; resolve: (ticket: CdpWindowTicket | undefined) => void }[] = []
  readonly newTabTickets: (CdpWindowTicket | undefined)[] = []
  windowInputRevokedListener: ((revoked: CdpWindowInputRevoked) => void) | undefined

  handle(socket: FakeSocket, method: string, params: Record<string, unknown>): unknown {
    if (this.detachError !== undefined) throw new Error(this.detachError)
    this.onCall?.(method, params)
    this.calls.push({ method, params, ticket: socket.ticket })
    switch (method) {
      case 'Page.enable':
      case 'Runtime.enable':
      case 'Log.enable':
      case 'Network.enable':
      case 'Page.stopLoading':
        return {}
      case 'Runtime.evaluate': {
        const expression = String(params['expression'])
        if (this.contentDistillResult !== undefined && expression.includes('minTextareaChars')) {
          return { result: { value: this.contentDistillResult } }
        }
        if (expression.includes('requestAnimationFrame')) return { result: { value: this.inputFrameReady } }
        if (expression === 'document.visibilityState' && this.visibilityState !== undefined) {
          return { result: { value: this.visibilityState } }
        }
        if (expression.includes('elementFromPoint')) {
          return { result: { value: this.overlay } }
        }
        if (this.evaluateThrows !== undefined && expression.includes('throw')) {
          return {
            result: { type: 'object', subtype: 'error' },
            exceptionDetails: { text: 'Uncaught (in promise)', exception: { description: this.evaluateThrows } },
          }
        }
        if (expression.includes('ready:')) {
          return {
            result: {
              value: JSON.stringify({ ready: this.readyStateComplete, href: this.href }),
            },
          }
        }
        if (expression.includes('textPresent')) {
          if (this.baselineUnavailable) return { result: { value: true } }
          const length = this.bodyTextLength
          this.bodyTextLength += 10
          return { result: { value: { length, textPresent: this.markerPresentBeforeWait } } }
        }
        if (expression.includes('innerText')) {
          return { result: { value: this.waitTextFound } }
        }
        if (expression.includes('scrollingElement') && this.scrollTopValue !== undefined) {
          return { result: { value: this.scrollTopValue } }
        }
        if (expression === '1 + 1') {
          return { result: { value: 2 } }
        }
        if (expression.includes('innerWidth')) {
          return { result: { value: { ...this.viewport } } }
        }
        if (expression.includes('readyState')) {
          return { result: { value: this.readyStateComplete } }
        }
        if (expression.includes('__dsh_mut_installed')) {
          return { result: { value: true } }
        }
        if (expression.includes('__dsh_mut_count')) {
          return { result: { value: this.domMutationDelta } }
        }
        if (expression.includes('__dshChallengeProbe')) {
          return {
            result: {
              value: this.challengeFacts ?? {
                mark: '__dshChallengeProbe',
                iframes: [],
                nodes: [],
                scripts: [],
                text: '',
                inputs: [],
              },
            },
          }
        }
        if (this.pageMetaFailReads > 0 && expression.includes('document.title')) {
          this.pageMetaFailReads -= 1
          return { result: {} }
        }
        if (this.titleEmptyReads > 0) {
          this.titleEmptyReads -= 1
          return { result: { value: { url: this.page.url, title: '' } } }
        }
        return { result: { value: { url: this.page.url, title: this.page.title } } }
      }
      case 'Runtime.callFunctionOn': {
        const fn = String(params['functionDeclaration'])
        if (fn.includes('mainDocument') && fn.includes('isElement')) {
          return { result: { value: { ...this.executeTargetFacts } } }
        }
        if (fn.includes('__dshAsyncFunction')) {
          this.executeElementCalls += 1
          if (this.executeElementNavigateTo !== undefined) {
            this.href = this.executeElementNavigateTo
            this.page = { url: this.executeElementNavigateTo, title: 'Navigated' }
          }
          if (this.executeElementThrows !== undefined) {
            return {
              result: { type: 'object', subtype: 'error' },
              exceptionDetails: { text: 'Uncaught (in promise)', exception: { description: this.executeElementThrows } },
            }
          }
          return { result: { value: this.executeElementEnvelope } }
        }
        if (fn.includes('enclosingBlock')) {
          return this.enclosingBackendNodeId === undefined || this.enclosingBackendNodeId === null
            ? { result: { value: null } }
            : { result: { objectId: 'obj-enclosing', subtype: 'node' } }
        }
        if (fn.includes('checkVisibility') && fn.includes('isConnected') && fn.includes('return false')) {
          return { result: { value: this.elementConnected && this.elementHidden } }
        }
        if (fn.includes('getBoundingClientRect') && fn.includes('laidOut')) {
          if (!this.elementConnected) return { result: { value: 'removed' } }
          const rect = this.elementRectSequence[0] ?? this.elementRect
          const laidOut = rect.width > 0 && rect.height > 0 && !this.elementHidden
          return { result: { value: laidOut ? 'visible' : 'hidden' } }
        }
        if (fn.includes('__dshMarkBox')) {
          return {
            result: {
              value: {
                mark: '__dshMarkBox',
                ...this.elementRect,
                occluded: false,
                viewportWidth: this.viewport?.width ?? 1280,
                viewportHeight: this.viewport?.height ?? 720,
              },
            },
          }
        }
        if (fn.includes('__dshFill')) {
          if (this.fillOutcome !== undefined) return { result: { value: this.fillOutcome } }
          if (this.fillSelectMiss) return { result: { value: 'select-miss' } }
          return { result: { value: this.fillEditable ? 'editable' : 'value' } }
        }
        if (fn.includes('getBoundingClientRect')) {
          const next = this.elementRectSequence.shift()
          const rect = next ?? this.elementRect
          return {
            result: {
              value: {
                ...rect,
                viewportWidth: this.viewport?.width,
                viewportHeight: this.viewport?.height,
              },
            },
          }
        }
        if (fn.includes('!this.isConnected')) {
          return { result: { value: !this.elementConnected } }
        }
        if (fn.includes('connected:')) {
          const readsTop = fn.includes('window.top')
          if (this.crossOriginFrame && readsTop && !fn.includes('try')) return { result: {} }
          const url = readsTop
            ? (this.crossOriginFrame ? null : this.page.url)
            : this.frameHref ?? this.page.url
          return { result: { value: { url, connected: this.elementConnected } } }
        }
        if (fn.includes('isConnected')) {
          return { result: { value: this.elementConnected } }
        }
        if (fn.includes('readOnly') && fn.includes('maxLength') && fn.includes('HTMLInputElement')) {
          return { result: { value: this.composeOutcome ?? 'value' } }
        }
        if (fn.includes('aria-disabled')) {
          return { result: { value: this.elementDisabled ? 'disabled' : 'ok' } }
        }
        if (fn.includes('SELECT') && this.fillSelectMiss) {
          return { result: { value: 'select-miss' } }
        }
        if (fn.includes('isContentEditable')) {
          return { result: { value: this.fillEditable ? 'editable' : 'value' } }
        }
        if (fn.includes('dispatchEvent')) {
          return { result: { value: true } }
        }
        if (fn.includes('elementFromPoint')) {
          return { result: { value: this.hitTest } }
        }
        return { result: { value: undefined } }
      }
      case 'Accessibility.getFullAXTree':
        return { nodes: this.axeNodes }
      case 'Accessibility.getPartialAXTree': {
        const backend = Number(params['backendNodeId'])
        const start = this.axeNodes.find(node => node.backendDOMNodeId === backend)
        if (start === undefined) return { nodes: [] }
        const byId = new Map(this.axeNodes.map(node => [node.nodeId, node]))
        const collected: AxNode[] = []
        const walk = (node: AxNode): void => {
          collected.push(node)
          for (const childId of node.childIds ?? []) {
            const child = byId.get(childId)
            if (child !== undefined) walk(child)
          }
        }
        walk(start)
        return { nodes: collected }
      }
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame: { id: 'frame-1', loaderId: this.loaderId, url: this.frameTreeUrl ?? this.page.url },
          },
        }
      case 'Page.getLayoutMetrics':
        if (this.layoutMetricsOverride !== undefined) return this.layoutMetricsOverride
        return {
          visualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: this.viewport?.width ?? 1280,
            clientHeight: this.viewport?.height ?? 720,
            offsetX: 0,
            offsetY: 0,
            scale: 1,
          },
          layoutViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: this.viewport?.width ?? 1280,
            clientHeight: this.viewport?.height ?? 720,
          },
        }
      case 'DOMSnapshot.captureSnapshot':
        if (this.domTree !== undefined) return { documents: [{ nodes: this.domTree }] }
        return {
          documents: [{
            nodes: { backendNodeId: this.layoutBoxes.map(entry => entry.backendNodeId) },
            layout: {
              nodeIndex: this.layoutBoxes.map((_, index) => index),
              bounds: this.layoutBoxes.map(entry => entry.bounds),
            },
          }],
        }
      case 'Network.loadNetworkResource':
        return { resource: { stream: 'l0', success: this.l0Chunks !== undefined, httpStatusCode: this.l0Chunks !== undefined ? 200 : 403,
          headers: { 'Content-Type': this.l0ContentType ?? 'text/plain; charset=utf-8', 'Set-Cookie': 'redacted' } } }
      case 'IO.read':
        if (this.l0Chunks !== undefined) return this.l0Chunks.shift() ?? { data: '', eof: true }
        return { data: '跨源中文🙂结束', eof: true }
      case 'IO.close':
        return {}
      case 'Network.getResponseBody':
        return { body: this.responseBody, base64Encoded: false }
      case 'Page.navigate': {
        this.href = String(params['url'])
        const queued = this.navigateErrorTexts.shift()
        const failure = queued ?? this.navigateErrorText
        return failure === undefined ? { loaderId: this.navigationLoader } : { errorText: failure }
      }
      case 'Page.getNavigationHistory':
        return { currentIndex: this.history.currentIndex, entries: this.history.entries }
      case 'Page.navigateToHistoryEntry': {
        const entry = this.history.entries.find(candidate => candidate.id === Number(params['entryId']))
        if (entry !== undefined) {
          this.href = entry.url
          this.page = { url: entry.url, title: 'Navigated' }
        }
        return {}
      }
      case 'Page.reload':
        this.reloadCount += 1
        return {}
      case 'Page.captureScreenshot':
        return { data: Buffer.from(this.png).toString('base64') }
      case 'DOM.resolveNode':
        if (this.resolveNodeError !== undefined) throw new Error(this.resolveNodeError)
        if (this.missingBackendNodeIds.has(Number(params['backendNodeId']))) return {}
        return params['backendNodeId'] === 0 ? {} : { object: { objectId: 'obj-1' } }
      case 'DOM.describeNode':
        if (typeof params['backendNodeId'] === 'number') {
          if (this.subtreeError !== undefined) throw new Error(this.subtreeError)
          const tree = this.domTree
          const start = tree?.backendNodeId.indexOf(params['backendNodeId']) ?? -1
          if (tree === undefined || start < 0) return {}
          const build = (index: number): { backendNodeId: number; children: unknown[] } => ({
            backendNodeId: tree.backendNodeId[index]!,
            children: tree.parentIndex.flatMap((parent, child) => parent === index ? [build(child)] : []),
          })
          return { node: build(start) }
        }
        return this.enclosingBackendNodeId === undefined || this.enclosingBackendNodeId === null
          ? {}
          : { node: { backendNodeId: this.enclosingBackendNodeId } }
      case 'DOM.getBoxModel':
        return this.boxModel === undefined ? {} : { model: { border: [...this.boxModel] } }
      case 'DOM.releaseObject':
        return {}
      case 'DOM.enable':
        return {}
      case 'Overlay.enable':
        return {}
      case 'Overlay.highlightNode':
        return {}
      case 'Overlay.hideHighlight':
        return {}
      case 'Input.dispatchMouseEvent':
        if (this.navigateOnClick && params['type'] === 'mouseReleased') {
          this.href = 'https://example.com/next'
          this.page = { url: 'https://example.com/next', title: 'Next' }
          if (this.navigationEventOnClick) {
            emitCdp(socket, 'Page.frameNavigated', {
              frame: { id: 'frame-1', loaderId: 'loader-2', url: this.page.url },
            })
          }
        }
        if (this.withinDocumentOnClick !== undefined && params['type'] === 'mouseReleased') {
          this.page = { url: this.withinDocumentOnClick, title: this.page.title }
          this.href = this.withinDocumentOnClick
          if (this.navigationEventOnClick) {
            emitCdp(socket, 'Page.navigatedWithinDocument', {
              frameId: 'frame-1',
              url: this.withinDocumentOnClick,
            })
          }
        }
        if (this.popupOnClick !== undefined && params['type'] === 'mouseReleased') {
          const target = this.popupOnClick
          this.popupOnClick = undefined
          const fire = (): void => { this.onPopup?.(target) }
          if (this.popupDelayMs > 0) setTimeout(fire, this.popupDelayMs)
          else fire()
        }
        return {}
      case 'Input.dispatchKeyEvent':
        if (this.navigateOnEnter && params['type'] === 'keyUp' && params['key'] === 'Enter') {
          this.href = 'https://zh.wikipedia.org/w/index.php?search=Electron'
          this.page = { url: this.href, title: 'Electron (software) - 维基百科，自由的百科全书' }
          if (this.navigationEventOnClick) {
            emitCdp(socket, 'Page.frameNavigated', {
              frame: { id: 'frame-1', loaderId: 'loader-2', url: this.page.url },
            })
          }
        }
        return {}
      case 'Input.insertText':
        if (this.failInsertText) throw new Error('insert failed for test')
        return {}
      case 'Input.imeSetComposition':
        if (this.failImeAlways) throw new Error('ime failed for test')
        if (this.failImeOnce) { this.failImeOnce = false; throw new Error('ime failed for test') }
        return {}
      case 'Input.dispatchTouchEvent':
        return {}
      default:
        throw new Error(`unscripted method ${method}`)
    }
  }

  transport(): CdpTransport {
    const chrome = this
    return {
      ...chrome.activeTargetId !== undefined
        ? { activeTargetId: (): Promise<string> => Promise.resolve(chrome.activeTargetId as string) }
        : {},
      ...chrome.canActivate
        ? {
            activateTarget: (targetId: string): Promise<void> => {
              chrome.activateCalls.push(targetId)
              if (chrome.visibilityAfterActivate !== undefined) chrome.visibilityState = chrome.visibilityAfterActivate
              return Promise.resolve()
            },
          }
        : {},
      ...chrome.windowInputEnabled
        ? {
            windowInput: {
              acquire: (request: { tabId: string; requestId: string; budgetMs: number }): Promise<CdpWindowTicket | undefined> => {
                chrome.windowInputAcquires.push({
                  tabId: request.tabId,
                  requestId: request.requestId,
                  budgetMs: request.budgetMs,
                })
                if (chrome.windowInputHumanForeground) {
                  return Promise.reject(new BrowserError(
                    '窗口前台由人工使用。等待输入权已到期，动作未派发，候补已移除；请等待人工交还或主动切到 agent 标签，不要自动切走人工页面。',
                    'BROWSER_WINDOW_HUMAN_FOREGROUND',
                    { dispatchState: 'not_dispatched' },
                  ))
                }
                if (chrome.windowInputDeferredAcquire) {
                  return new Promise<CdpWindowTicket | undefined>((resolve) => {
                    const entry = {
                      requestId: request.requestId,
                      resolve: (ticket: CdpWindowTicket | undefined): void => {
                        const index = chrome.windowInputPending.indexOf(entry)
                        if (index >= 0) chrome.windowInputPending.splice(index, 1)
                        resolve(ticket)
                      },
                    }
                    chrome.windowInputPending.push(entry)
                  })
                }
                if (!chrome.windowInputGrantsTicket) return Promise.resolve(undefined)
                const ticket: CdpWindowTicket = {
                  ticketId: `ticket-${String(chrome.windowInputGranted.length + 1)}`,
                  requestId: request.requestId,
                  tabId: request.tabId,
                  epoch: 1,
                  controlEpoch: 0,
                  selectEpoch: 0,
                  acquiredAt: Date.now(),
                }
                chrome.windowInputGranted.push(ticket)
                return Promise.resolve(ticket)
              },
              release: (ticketId: string): Promise<void> => {
                chrome.windowInputReleases.push(ticketId)
                return Promise.resolve()
              },
              cancel: (ticketIdOrRequestId: string): Promise<{ status: string; stage: string }> => {
                chrome.windowInputCancels.push(ticketIdOrRequestId)
                return Promise.resolve({ status: 'cancelled', stage: 'queued' })
              },
              resolveBlocked: (ticketId: string, evidence: 'settled' | 'endpoint-destroyed'): Promise<boolean> => {
                chrome.windowInputResolved.push({ ticketId, evidence })
                return Promise.resolve(true)
              },
              onRevoked: (listener: (revoked: CdpWindowInputRevoked) => void): Promise<() => void> => {
                chrome.windowInputRevokedListener = listener
                return Promise.resolve(() => { chrome.windowInputRevokedListener = undefined })
              },
            },
          }
        : {},
      version: (): Promise<CdpVersion> => chrome.versionError !== undefined
        ? Promise.reject(chrome.versionError)
        : Promise.resolve({ browser: 'Chrome/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/x' }),
      list: (): Promise<readonly CdpTarget[]> => Promise.resolve(chrome.targets),
      newTab: (url: string, _signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<CdpTarget> => {
        if (chrome.newTabError !== undefined) return Promise.reject(chrome.newTabError)
        chrome.newTabTickets.push(ticket)
        const target: CdpTarget = {
          id: `tab-${chrome.targets.length + 1}`,
          type: 'page',
          url,
          title: '',
          webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/tab-${chrome.targets.length + 1}`,
        }
        chrome.targets.push(target)
        return Promise.resolve(target)
      },
      closeTarget: (targetId: string): Promise<void> => {
        chrome.closedTargets.push(targetId)
        return Promise.resolve()
      },
      connect: (): Promise<CdpConnection> => {
        const socket = new FakeSocket(chrome)
        chrome.sockets.push(socket)
        return Promise.resolve(new CdpConnection(socket))
      },
    }
  }
}

class FakeSocket implements CdpSocket {
  closed = false
  ticket: CdpWindowTicket | undefined
  private readonly handlers = new Map<string, ((event: unknown) => void)[]>()

  constructor(private readonly chrome: FakeChrome) {}

  setWindowTicket(ticket: CdpWindowTicket | undefined): void {
    this.ticket = ticket
  }

  send(data: string): void {
    const request = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> }
    const params = request.params ?? {}
    if (request.method === 'Input.dispatchMouseEvent' && params['type'] === 'mouseWheel'
      && !this.chrome.wheelAcks) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Page.captureScreenshot' && this.chrome.hangScreenshot) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Page.navigate' && this.chrome.hangNavigate) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Runtime.evaluate' && (this.chrome.hangEvaluate
      || (this.chrome.hangInputFrames && String(params['expression']).includes('requestAnimationFrame')))) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Runtime.evaluate' && this.chrome.delayEvaluateMs > 0) {
      setTimeout(() => {
        if (this.closed) return
        const result = this.chrome.handle(this, request.method, params)
        this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
      }, this.chrome.delayEvaluateMs)
      return
    }
    if (request.method === 'DOM.resolveNode' && this.chrome.hangResolveNode) {
      this.chrome.handle(this, request.method, params)
      return
    }
    if (request.method === 'Runtime.callFunctionOn'
      && String(params['functionDeclaration']).includes('__dshAsyncFunction')
      && (this.chrome.executeElementHang || this.chrome.executeElementDelayMs > 0)) {
      const result = this.chrome.handle(this, request.method, params)
      if (this.chrome.executeElementDelayMs > 0) {
        setTimeout(() => {
          if (this.closed) return
          this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
        }, this.chrome.executeElementDelayMs)
      }
      return
    }
    queueMicrotask(() => {
      if (this.closed) return
      try {
        const result = this.chrome.handle(this, request.method, params)
        this.dispatch('message', { data: JSON.stringify({ id: request.id, result }) })
      } catch (error: unknown) {
        this.dispatch('message', {
          data: JSON.stringify({ id: request.id, error: { code: -32601, message: (error as Error).message } }),
        })
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.dispatch('close', {})
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(listener)
    this.handlers.set(type, list)
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of [...this.handlers.get(type) ?? []]) listener(event)
  }
}

class AdoptableProvider extends CdpBrowserProvider {
  adopt(target: CdpTarget, opener?: string): Promise<unknown> {
    return this.adoptSession(target, opener)
  }
}

function popupTarget(): CdpTarget {
  return {
    id: 'popup-9',
    type: 'page',
    url: 'https://example.com/hot-5',
    title: '热搜第五条',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/popup-9',
  }
}

const PAGE_TREE: AxNode[] = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['2'], ignored: false },
  { nodeId: '2', role: { value: 'heading' }, name: { value: 'Hello' }, ignored: false, backendDOMNodeId: 7 },
  { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Email' }, ignored: false, backendDOMNodeId: 8 },
  { nodeId: '4', role: { value: 'button' }, name: { value: 'Submit' }, ignored: false, backendDOMNodeId: 9 },
]

const SECTIONED_TREE: AxNode[] = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['2', '6'], ignored: false },
  { nodeId: '2', role: { value: 'section' }, name: { value: '' }, childIds: ['3', '4', '5'], ignored: false, backendDOMNodeId: 20 },
  { nodeId: '3', role: { value: 'heading' }, name: { value: '网页对话' }, ignored: false, backendDOMNodeId: 21 },
  { nodeId: '4', role: { value: 'textbox' }, name: { value: '消息' }, ignored: false, backendDOMNodeId: 22 },
  { nodeId: '5', role: { value: 'button' }, name: { value: '发送' }, ignored: false, backendDOMNodeId: 23 },
  { nodeId: '6', role: { value: 'section' }, name: { value: '' }, childIds: ['7', '8'], ignored: false, backendDOMNodeId: 30 },
  { nodeId: '7', role: { value: 'heading' }, name: { value: '其它章节' }, ignored: false, backendDOMNodeId: 31 },
  { nodeId: '8', role: { value: 'link' }, name: { value: '别处' }, ignored: false, backendDOMNodeId: 32 },
]

const SECTIONED_DOM = {
  backendNodeId: [1, 20, 21, 22, 23, 30, 31, 32],
  parentIndex: [-1, 0, 1, 1, 1, 0, 5, 5],
}

describe('CdpBrowserProvider', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('L0 保留 403 和 UTF-8 字节，关闭流且不暴露会话响应头', async () => {
    const session = await provider.open({})
    const url = 'https://example.org/cross-origin'
    const [page] = await provider.fetchL0({ sessionId: session.id, urls: [url], maxBytes: 16 })
    expect(page).toMatchObject({ url, ok: false, status: 403, text: '跨源中文🙂', bytes: 22, truncated: true })
    expect(page?.headers).toEqual({ 'content-type': 'text/plain; charset=utf-8' })
    expect(chrome.calls.find(c => c.method === 'Network.loadNetworkResource')?.params)
      .toMatchObject({ url, options: { disableCache: false, includeCredentials: true } })
    expect(chrome.calls.filter(c => c.method === 'IO.close')).toHaveLength(1)
  })

  it('L0 按 cache 参数设置 disableCache 并保留 cache-control/vary/content-language（Step 0.5 #13）', async () => {
    const session = await provider.open({})
    const url = 'https://example.org/cached'
    await provider.fetchL0({ sessionId: session.id, urls: [url], maxBytes: 16, cache: 'no-store' })
    const noStoreCall = chrome.calls.filter(c => c.method === 'Network.loadNetworkResource').at(-1)
    expect(noStoreCall?.params).toMatchObject({ url, options: { disableCache: true, includeCredentials: true } })

    await provider.fetchL0({ sessionId: session.id, urls: [url], maxBytes: 16, cache: 'reload' })
    const reloadCall = chrome.calls.filter(c => c.method === 'Network.loadNetworkResource').at(-1)
    expect(reloadCall?.params).toMatchObject({ url, options: { disableCache: true, includeCredentials: true } })

    await provider.fetchL0({ sessionId: session.id, urls: [url], maxBytes: 16, cache: 'default' })
    const defaultCall = chrome.calls.filter(c => c.method === 'Network.loadNetworkResource').at(-1)
    expect(defaultCall?.params).toMatchObject({ url, options: { disableCache: false, includeCredentials: true } })

    const transport = chrome.transport()
    const origConnect = transport.connect.bind(transport)
    const customProvider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, {
      ...transport,
      connect: async (wsUrl: string) => {
        const conn = await origConnect(wsUrl)
        const orig = conn.send.bind(conn)
        conn.send = (async (method: string, params?: Record<string, unknown>, options?: unknown) => {
          if (method === 'Network.loadNetworkResource') {
            return {
              resource: {
                success: true,
                httpStatusCode: 200,
                headers: {
                  'Content-Type': 'text/plain',
                  'Cache-Control': 'max-age=60',
                  Vary: 'Accept-Encoding',
                  'Content-Language': 'zh-CN',
                  'Set-Cookie': 'secret=1',
                },
                stream: 's-hdr',
              },
            }
          }
          if (method === 'IO.read') return { data: 'ok', base64Encoded: false, eof: true }
          if (method === 'IO.close') return {}
          return orig(method, params, options as never)
        }) as typeof conn.send
        return conn
      },
    })
    const s2 = await customProvider.open({})
    const [hdrPage] = await customProvider.fetchL0({ sessionId: s2.id, urls: [url], maxBytes: 64 })
    expect(hdrPage?.headers).toEqual({
      'content-type': 'text/plain',
      'cache-control': 'max-age=60',
      vary: 'Accept-Encoding',
      'content-language': 'zh-CN',
    })
  })

  it('L0 流式读取在 bytes > maxBytes 后立即停止 IO.read 并关闭流，保留精确前 maxBytes 字节', async () => {
    const chunk1 = Buffer.alloc(600, 0x41)
    const chunk2 = Buffer.alloc(600, 0x42)
    const chunk3 = Buffer.alloc(600, 0x43)
    chrome.l0ContentType = 'application/pdf'
    chrome.l0Chunks = [
      { data: chunk1.toString('base64'), base64Encoded: true, eof: false },
      { data: chunk2.toString('base64'), base64Encoded: true, eof: false },
      { data: chunk3.toString('base64'), base64Encoded: true, eof: true },
    ]
    const session = await provider.open({})
    const url = 'https://example.org/large.pdf'
    const [page] = await provider.fetchL0({ sessionId: session.id, urls: [url], maxBytes: 1_000 })
    expect(chrome.calls.filter(c => c.method === 'IO.read')).toHaveLength(2)
    expect(chrome.calls.filter(c => c.method === 'IO.close')).toHaveLength(1)
    expect(page?.truncated).toBe(true)
    expect(page?.bytes).toBe(1_200)
    expect(Buffer.from(page?.base64 ?? '', 'base64')).toEqual(Buffer.concat([chunk1, chunk2.subarray(0, 400)]))
  })

  it('opens a blank tab by default and enables the Page domain', async () => {
    const session = await provider.open({})

    expect(session).toEqual({
      id: 'tab-1', url: 'https://example.com/', title: 'Example', epoch: 0,
      navigation: { requestedUrl: 'https://example.com/', source: 'unknown', statusKnown: false },
    })
    expect(chrome.calls.map(call => call.method)).toContain('Page.enable')
    expect(provider.sessionCount).toBe(1)
  })

  it('rejects a blocked URL before creating any tab', async () => {
    await expect(provider.open({ url: 'file:///etc/passwd' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_URL_BLOCKED' }))
    expect(chrome.targets).toHaveLength(0)
  })

  it('does not leave an orphan tab when the websocket cannot be opened', async () => {
    const failing: CdpTransport = {
      ...chrome.transport(),
      connect: () => Promise.reject(new BrowserError('boom', 'BROWSER_ENDPOINT_UNREACHABLE')),
    }
    provider = new CdpBrowserProvider({}, failing)

    await expect(provider.open({})).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_ENDPOINT_UNREACHABLE' }))
    expect(chrome.closedTargets).toEqual(['tab-1'])
    expect(provider.sessionCount).toBe(0)
  })

  it('reports an unreachable endpoint when the tab cannot even be created', async () => {
    chrome.newTabError = new BrowserError('no chrome', 'BROWSER_ENDPOINT_UNREACHABLE')
    await expect(provider.open({})).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_ENDPOINT_UNREACHABLE' }))
    expect(chrome.closedTargets).toEqual([])
  })

  it('reports a clear error when the endpoint refuses to create tabs, instead of hijacking a page', async () => {
    chrome.newTabError = new BrowserError('/json/new responded 500', 'BROWSER_PROTOCOL_ERROR')
    chrome.targets.push({
      id: 'user-tab',
      type: 'page',
      url: 'https://mail.example.com/',
      title: 'Inbox',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/user-tab',
    })

    await expect(provider.open({ url: 'https://example.com/' }))
      .rejects.toThrow(expect.objectContaining({
        code: 'BROWSER_PROTOCOL_ERROR',
        message: expect.stringContaining('refused to create a new tab') as unknown as string,
      }))
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.navigate')
    expect(chrome.closedTargets).toEqual([])
    expect(chrome.sockets).toHaveLength(0)
    expect(provider.sessionCount).toBe(0)
  })

  it('snapshots into an outline with refs and a fresh epoch', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })

    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(snapshot.epoch).toBe(1)
    expect(snapshot.refs).toEqual([
      { ref: 'e1', role: 'heading', name: 'Hello', anchor: true },
      { ref: 'e2', role: 'textbox', name: 'Email' },
      { ref: 'e3', role: 'button', name: 'Submit' },
    ])
    expect(snapshot.outline).toContain('textbox "Email" [ref=e2]')
    expect(snapshot.outline).toContain('button "Submit" [ref=e3]')
    expect(snapshot.url).toBe('https://example.com/')
    expect(snapshot.truncated).toBe(false)
  })

  it('只读标题锚点拒绝 click/fill/press，三个调用均零输入副作用', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const anchor = snapshot.refs.find(target => target.anchor === true)
    expect(anchor?.name).toBe('Hello')
    if (anchor === undefined) throw new Error('missing read-only anchor')
    const before = chrome.calls.length
    for (const request of [
      { kind: 'click' as const, sessionId: session.id, ref: anchor.ref },
      { kind: 'fill' as const, sessionId: session.id, ref: anchor.ref, value: '拒绝写入' },
      { kind: 'press' as const, sessionId: session.id, ref: anchor.ref, key: 'Enter' },
    ]) {
      await expect(provider.mutate(request)).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_READ_ONLY_ANCHOR' }))
    }
    expect(chrome.calls.slice(before)).toEqual([])
  })

  it('puts an OVERLAY line on top of the outline when something covers the viewport center (B2-d · J1)', async () => {
    await provider.open({})
    chrome.overlay = { role: 'div', name: '登录后查看', hint: '#login-modal' }

    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', maxLines: 60 })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const lines = snapshot.outline.split('\n')
    expect(lines[0]).toContain('OVERLAY at viewport center')
    expect(lines[0]).toContain('登录后查看')
    expect(lines[0]).toContain('#login-modal')
    expect(lines[0]).toContain('Raise max_lines')
    expect(snapshot.fullOutline ?? '').not.toContain('OVERLAY')
  })

  it('omits the OVERLAY line when nothing covers the center (反向验证 · 不误报)', async () => {
    await provider.open({})
    chrome.overlay = null

    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(snapshot.outline).not.toContain('OVERLAY')
  })

  it('does not probe for an overlay on a regional snapshot (区域快照只看那一块)', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = full.refs.find(target => target.anchor !== true)?.ref as string
    chrome.overlay = { role: 'div', name: '登录后查看', hint: '#login-modal' }

    const region = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    if (region.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(region.outline).not.toContain('OVERLAY')
  })

  it('动作后区域观察发现无dialog角色的新浮层时回退全页，仍返回浮层与当前引用', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.anchor !== true)!.ref
    chrome.overlay = { role: 'div', name: '新确认浮层', hint: '#confirm' }
    const guarded = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref }, guardGlobal: true })
    if (guarded.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(guarded.scope).toBe('full')
    expect(guarded.outline).toContain('OVERLAY')
    expect(guarded.outline).toContain('新确认浮层')
    expect(guarded.epoch).toBeGreaterThan(full.epoch)
    expect(guarded.outsideRegion).toBeUndefined()
  })

  it('动作后默认区块观察：只回被操作元素所在的 section，区域外条目照常计数，纪元不推进', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const send = full.refs.find(target => target.name === '发送')
    if (send === undefined) throw new Error('missing the send button ref')
    chrome.enclosingBackendNodeId = 20
    chrome.calls.length = 0

    const regional = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: send.ref }, guardGlobal: true,
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.scope).toBe(`ref:${send.ref}`)
    expect(regional.epoch).toBe(full.epoch)
    expect(regional.outline).toContain('button "发送"')
    expect(regional.outline).toContain('heading "网页对话"')
    expect(regional.outline).not.toContain('别处')
    expect(regional.outsideRegion).toBeGreaterThan(0)
    expect(chrome.calls.some(call => call.method === 'DOMSnapshot.captureSnapshot')).toBe(false)
    expect(chrome.calls.some(call => call.method === 'DOM.describeNode' && call.params['depth'] === -1 && call.params['pierce'] === true)).toBe(true)
  })

  it('反向：区块解析不出来（元素已被这次动作换掉）时回退全页，观察不算失败', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const send = full.refs.find(target => target.name === '发送')
    if (send === undefined) throw new Error('missing the send button ref')
    chrome.enclosingBackendNodeId = null

    const fallback = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: send.ref }, guardGlobal: true,
    })
    if (fallback.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(fallback.scope).toBe('full')
    expect(fallback.scopeReason).toBe('anchor_unavailable')
    expect(fallback.outline).toContain('别处')
    expect(fallback.outsideRegion).toBeUndefined()
  })

  it('等待沿用同一纪元最近成功的显式区域；动作区块不是回复区，不参与继承', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    const waited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true })
    expect(waited).toMatchObject({ scope: `ref:${ref}`, epoch: full.epoch, scopeReason: 'inherited_ref' })
    if (waited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(waited.outline).not.toContain('别处')
    chrome.enclosingBackendNodeId = 20
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: ref } })
    const fromActionBlock = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    expect(fromActionBlock).toMatchObject({ scope: `ref:${ref}`, scopeReason: 'inherited_ref' })
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const reset = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    expect(reset).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
  })

  it.each(['No node found for given backend id', 'unknown protocol failure'])('子树读取失败分类：%s', async message => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    chrome.enclosingBackendNodeId = 20
    chrome.subtreeError = message
    const observed = provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: full.refs.find(target => target.name === '发送')!.ref } })
    if (message.startsWith('No node found')) {
      await expect(observed).resolves.toMatchObject({ scope: 'full', scopeReason: 'empty_region' })
    } else {
      await expect(observed).rejects.toMatchObject({ code: 'BROWSER_PROTOCOL_ERROR', message: expect.stringContaining(message) })
    }
  })

  it('等待继承区域在租约/控制权作废后回退全页，旧区域不能跨代次', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    provider.invalidateSession('tab-1')
    const waited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    expect(waited).toMatchObject({ scope: 'full', scopeReason: 'previous_region_expired' })
  })

  it('等待沿用区域时发现全局浮层必须回全页，并清空后续默认区域', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { ref } })
    chrome.overlay = { role: 'div', name: '等待期间出现的确认', hint: '#confirm' }
    const guarded = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true })
    expect(guarded).toMatchObject({ scope: 'full', scopeReason: 'global_overlay' })
    const next = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    expect(next).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
  })

  it('动作区块观察不可继承为回复区，独立 wait 改读文档尾部并说明原因', async () => {
    await provider.open({})
    chrome.axeNodes = SECTIONED_TREE
    chrome.domTree = SECTIONED_DOM
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    chrome.enclosingBackendNodeId = 20
    const send = full.refs.find(target => target.name === '发送')!.ref
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: send } })
    chrome.enclosingBackendNodeId = null
    const waited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true })
    expect(waited).toMatchObject({ scope: 'tail', scopeReason: 'previous_region_is_action_block' })
    if (waited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(waited.scope).not.toBe('full')
    expect(waited.outline.length).toBeGreaterThan(0)
  })

  it('反向：区块在 DOM 里但 AX 侧没有可呈现内容时回退全页，不返回空大纲', async () => {
    await provider.open({})
    chrome.axeNodes = PAGE_TREE
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const field = full.refs.find(target => target.name === 'Email')
    if (field === undefined) throw new Error('missing the textbox ref')
    chrome.domTree = SECTIONED_DOM
    chrome.enclosingBackendNodeId = 20

    const fallback = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { enclosing: field.ref }, guardGlobal: true,
    })
    if (fallback.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(fallback.scope).toBe('full')
    expect(fallback.outline).toContain('button "Submit"')
  })

  it('region.enclosing 与 region.ref 互斥（拒绝而不是猜一个）', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    await expect(provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { ref: 'e1', enclosing: 'e2' },
    })).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('region.ref snapshot adopts into the current epoch so earlier refs stay usable', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = full.refs.find(target => target.anchor !== true)?.ref as string
    const epoch = full.epoch

    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: 'tab-1',
      region: { ref: first },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.epoch).toBe(epoch)
    expect(regional.outsideRegion).toBeGreaterThanOrEqual(0)
    const later = await provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: first })
    expect(later.kind).toBe('screenshot')
  })

  it('不传 incremental 时不带增量字段；第二次增量只返回变化行，完整大纲仍留给检索', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    if (first.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(first.incrementalMode).toBe('full')
    expect(first.incrementalReason).toBe('no_baseline')
    expect(first.outline).toContain('Submit')

    chrome.axeNodes = chrome.axeNodes.map(node =>
      node.backendDOMNodeId === 9 ? { ...node, name: { value: 'Go' }, properties: [{ name: 'disabled', value: { value: true } }] } : node)
    const second = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    if (second.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(second.incrementalMode).toBe('diff')
    expect(second.outline).toContain('Go')
    expect(second.outline).toContain('disabled')
    expect(second.outline).not.toContain('Hello')
    expect(second.fullOutline).toContain('Hello')
    expect(second.fullOutline).toContain('Go')
    expect(second.refs.map(entry => entry.name)).toEqual(['Go'])
    expect(second.searchRefs?.map(entry => entry.name).sort()).toEqual(['Email', 'Go', 'Hello'])
    const plain = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (plain.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(plain.incrementalMode).toBeUndefined()
    expect(plain.outline).toContain('Hello')
  })

  it('节点大半换掉时增量退回全量', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    chrome.axeNodes = [
      { nodeId: '10', role: { value: 'RootWebArea' }, name: { value: 'Other' }, childIds: ['11'], ignored: false },
      { nodeId: '11', role: { value: 'button' }, name: { value: 'Other' }, ignored: false, backendDOMNodeId: 99 },
    ]
    const rebuilt = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', incremental: true })
    if (rebuilt.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(rebuilt.incrementalMode).toBe('full')
    expect(rebuilt.incrementalReason).toBe('low_survival')
    expect(rebuilt.outline).toContain('Other')
  })

  it('revalidates a stale ref onto the same number when the document and identity still match', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(target => target.anchor !== true)?.ref as string
    const second = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (second.kind !== 'snapshot') throw new Error('expected a snapshot')
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.epoch).toBe(second.epoch)
    expect(result.restored.map(entry => entry.ref)).toEqual([stale])
    expect(result.failed).toEqual([])
    const shot = await provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale })
    expect(shot.kind).toBe('screenshot')
  })

  it('refuses to bind when the document loaderId changed (反向：跳过文档校验会误绑)', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(target => target.anchor !== true)?.ref as string
    chrome.loaderId = 'loader-2'
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.restored).toEqual([])
    expect(result.failed).toEqual([{ ref: stale, reason: 'document_changed' }])
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    expect(chrome.calls.some(call => call.method === 'DOM.resolveNode' && call.params['backendNodeId'] === 8)).toBe(false)
  })

  it('reports node_gone when resolveNode cannot bind the archived backend id', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(target => target.anchor !== true)?.ref as string
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.missingBackendNodeIds.add(8)

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.failed).toEqual([{ ref: stale, reason: 'node_gone' }])
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: stale }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('reports identity_mismatch when the live role or name no longer match the archive', async () => {
    await provider.open({})
    const first = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (first.kind !== 'snapshot') throw new Error('expected a snapshot')
    const stale = first.refs.find(entry => entry.role === 'button')?.ref as string
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.axeNodes = chrome.axeNodes.map(node =>
      node.backendDOMNodeId === 9 ? { ...node, name: { value: 'Go' } } : node)

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [stale] })
    expect(result.failed).toEqual([{ ref: stale, reason: 'identity_mismatch' }])
  })

  it('keeps old refs usable after a viewport region snapshot', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    chrome.layoutBoxes = [
      { backendNodeId: 8, bounds: [0, 50, 200, 30] },
      { backendNodeId: 9, bounds: [0, 2000, 200, 30] },
    ]
    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: 'tab-1',
      region: { viewport: true },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.epoch).toBe(full.epoch)
    expect(regional.outline).toContain('Email')
    expect(regional.outline).not.toContain('Submit')
    expect(regional.refs.some(entry => entry.name === 'Submit')).toBe(false)
    expect(regional.outsideRegion).toBe(2)
    const outside = full.refs.find(target => target.name === 'Submit')
    if (outside === undefined) throw new Error('缺少全页中的区域外控件')
    const shot = await provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: outside.ref })
    expect(shot.kind).toBe('screenshot')
  })

  it('snapshots only elements intersecting region.box', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.layoutBoxes = [
      { backendNodeId: 8, bounds: [0, 50, 200, 30] },
      { backendNodeId: 9, bounds: [0, 800, 200, 30] },
    ]
    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: 'tab-1',
      region: { box: { x: 0, y: 780, width: 400, height: 80 } },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(regional.refs.some(entry => entry.name === 'Submit')).toBe(true)
    expect(regional.outline).not.toContain('Email')
    expect(regional.outsideRegion).toBe(2)
  })

  it('高 DPI 下滚动后的视口和 CSS 区域盒与布局快照使用同一坐标系', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.layoutMetricsOverride = {
      cssLayoutViewport: { pageX: 0, pageY: 800, clientWidth: 500, clientHeight: 300 },
      layoutViewport: { pageX: 0, pageY: 1600, clientWidth: 1000, clientHeight: 600 },
    }
    chrome.layoutBoxes = [
      { backendNodeId: 8, bounds: [0, 100, 200, 30] },
      { backendNodeId: 9, bounds: [0, 1700, 200, 30] },
    ]
    for (const region of [{ viewport: true }, { box: { x: 0, y: 800, width: 500, height: 300 } }]) {
      const result = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region })
      if (result.kind !== 'snapshot') throw new Error('expected a snapshot')
      expect(result.outline).toContain('Submit')
      expect(result.outline).not.toContain('Email')
    }
  })

  it('increments the epoch on every snapshot so earlier refs go stale', async () => {
    const session = await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: session.id })
    const second = await provider.observe({ kind: 'snapshot', sessionId: session.id })

    if (second.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(second.epoch).toBe(2)
    expect(second.refs.map(ref => ref.ref)).toEqual(['e4', 'e5', 'e6'])
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('同址重载等待新文档，旧文档 complete 不算完成', async () => {
    const session = await provider.open({ url: 'https://example.com/' })
    chrome.navigationLoader = 'loader-new'
    const timer = setTimeout(() => { chrome.loaderId = 'loader-new' }, 30)
    try {
      await provider.navigate({ sessionId: session.id, url: 'https://example.com/' })
      expect(chrome.loaderId).toBe('loader-new')
    } finally { clearTimeout(timer) }
  })

  it('invalidates refs on navigation and fails a stale ref instead of capturing the wrong element', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    const navigated = await provider.navigate({ sessionId: session.id, url: 'https://example.com/next' })
    expect(navigated.epoch).toBe(2)

    const before = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').length
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    expect(chrome.calls.filter(call => call.method === 'Page.captureScreenshot')).toHaveLength(before)
  })

  it('asks for a snapshot first when a ref is used before any observation', async () => {
    const session = await provider.open({})
    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
  })

  it('surfaces a CDP navigation failure', async () => {
    const session = await provider.open({})
    chrome.navigateErrorText = 'net::ERR_NAME_NOT_RESOLVED'

    await expect(provider.navigate({ sessionId: session.id, url: 'https://nope.invalid/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_NAVIGATION_FAILED' }))
  })

  it('retries Page.navigate once after transient ERR_NETWORK_CHANGED', async () => {
    const session = await provider.open({})
    chrome.page = { url: 'https://example.com/retry', title: 'Retry' }
    chrome.navigateErrorTexts = ['net::ERR_NETWORK_CHANGED']

    const navigated = await provider.navigate({ sessionId: session.id, url: 'https://example.com/retry' })
    expect(navigated.url).toContain('/retry')
    expect(chrome.calls.filter(call => call.method === 'Page.navigate')).toHaveLength(2)
  })

  it('bounds transient navigation retries and keeps unknown/reobserve failure semantics', async () => {
    const session = await provider.open({})
    chrome.navigateErrorTexts = ['net::ERR_NETWORK_CHANGED', 'net::ERR_NETWORK_CHANGED']

    const failure = await provider.navigate({ sessionId: session.id, url: 'https://example.com/retry' }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'BROWSER_NAVIGATION_FAILED' })
    expect(failure).not.toMatchObject({ actionSent: 'false', retry: 'retry', dispatchState: 'not_dispatched' })
    expect((failure as Error).message).toContain('re-observe before retrying')
    expect(chrome.calls.filter(call => call.method === 'Page.navigate')).toHaveLength(2)
  })

  it('stops loading and reconciles session state when Page.navigate command times out', async () => {
    const tight = new CdpBrowserProvider({ commandTimeoutMs: 120, navigationTimeoutMs: 200 }, chrome.transport())
    const session = await tight.open({})
    chrome.hangNavigate = true
    const failure = await tight.navigate({ sessionId: session.id, url: 'https://example.com/slow' }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'BROWSER_NAVIGATION_FAILED' })
    expect(chrome.calls.some(call => call.method === 'Page.stopLoading')).toBe(true)
    await expect(tight.observe({ kind: 'snapshot', sessionId: session.id })).resolves.toBeTruthy()
  })

  it('网络变化后的第二次导航命令超时仍停止加载并可继续观察', async () => {
    const tight = new CdpBrowserProvider({ commandTimeoutMs: 120, navigationTimeoutMs: 300 }, chrome.transport())
    const session = await tight.open({})
    chrome.navigateErrorTexts = ['net::ERR_NETWORK_CHANGED']
    chrome.onCall = method => { if (method === 'Page.navigate') chrome.hangNavigate = true }
    await expect(tight.navigate({ sessionId: session.id, url: 'https://example.com/retry' }))
      .rejects.toMatchObject({ code: 'BROWSER_NAVIGATION_FAILED' })
    expect(chrome.calls.filter(call => call.method === 'Page.navigate')).toHaveLength(2)
    expect(chrome.calls.some(call => call.method === 'Page.stopLoading')).toBe(true)
    await expect(tight.observe({ kind: 'snapshot', sessionId: session.id })).resolves.toBeTruthy()
  })

  it('reports an unknown session id rather than guessing', async () => {
    await expect(provider.observe({ kind: 'snapshot', sessionId: 'nope' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
    await expect(provider.navigate({ sessionId: 'nope', url: 'https://example.com/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
    await expect(provider.close('nope')).resolves.toBeUndefined()
  })

  it('captures the viewport and reads its size from the PNG header', async () => {
    const session = await provider.open({})
    chrome.png = pngBytes(1280, 720)
    const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id })

    if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')
    expect(shot.width).toBe(1280)
    expect(shot.height).toBe(720)
    expect(shot.mediaType).toBe('image/png')
    expect(shot.ref).toBeUndefined()
    expect(Buffer.from(shot.data)).toEqual(Buffer.from(chrome.png))
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['fromSurface']).toBe(true)
  })

  it('captures the full page when asked to go beyond the viewport', async () => {
    const session = await provider.open({})
    await provider.observe({ kind: 'screenshot', sessionId: session.id, fullPage: true })

    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params).toEqual({ format: 'png', captureBeyondViewport: true, fromSurface: true })
  })

  it('clips an element screenshot to the ref box and releases the remote handle', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs[1]?.ref as string

    const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id, ref })
    if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')

    expect(shot.ref).toBe(ref)
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['clip']).toEqual({ x: 10, y: 20, width: 100, height: 40, scale: 1 })
    expect(capture?.params['fromSurface']).toBe(true)
    expect(chrome.calls.map(call => call.method)).toContain('DOM.releaseObject')
  })

  it('视口标注画在副本上，只读标题没有编号', async () => {
    const { encodeRgbaPng } = await import('./png-image.ts')
    chrome.axeNodes = PAGE_TREE
    chrome.png = encodeRgbaPng(1280, 720, new Uint8Array(1280 * 720 * 4).fill(180))
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const anchor = snapshot.refs.find(target => target.anchor === true)
    const shot = await provider.observe({ kind: 'screenshot', sessionId: session.id, marks: true })
    if (shot.kind !== 'screenshot') throw new Error('expected a screenshot')
    expect(shot.marks?.some(mark => mark.ref === anchor?.ref)).toBe(false)
    expect(shot.marks?.map(mark => mark.role).sort()).toEqual(['button', 'textbox'])
    expect(shot.marksDiscarded).toBeUndefined()
    expect(shot.data).not.toEqual(chrome.png)
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['clip']).toBeUndefined()
    expect(capture?.params['captureBeyondViewport']).toBeUndefined()
  })

  it('滚动后元素裁剪使用 CSS 文档坐标，不混入旧设备坐标', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw Error('expected snapshot')
    chrome.layoutMetricsOverride = {
      cssVisualViewport: { pageX: 5, pageY: 800, clientWidth: 500, clientHeight: 300 },
      visualViewport: { pageX: 10, pageY: 1600, clientWidth: 1000, clientHeight: 600 },
    }
    await provider.observe({ kind: 'screenshot', sessionId: session.id, ref: snapshot.refs[1]!.ref })
    const capture = chrome.calls.filter(call => call.method === 'Page.captureScreenshot').at(-1)
    expect(capture?.params['clip']).toEqual({ x: 15, y: 820, width: 100, height: 40, scale: 1 })
  })

  it('fails an element screenshot whose element has no layout box', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    chrome.boxModel = [10, 20, 10, 20, 10, 20, 10, 20]

    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('reports a detached element as a stale ref', async () => {
    const session = await provider.open({})
    chrome.axeNodes = [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Gone' }, ignored: false, backendDOMNodeId: 0 }]
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')

    await expect(provider.observe({ kind: 'screenshot', sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('closes a session once, releasing both the socket and the tab it owns', async () => {
    const session = await provider.open({})
    const socket = chrome.sockets[0] as FakeSocket

    await provider.close(session.id)
    expect(socket.closed).toBe(true)
    expect(chrome.closedTargets).toEqual(['tab-1'])
    expect(provider.sessionCount).toBe(0)

    await expect(provider.close(session.id)).resolves.toBeUndefined()
    expect(chrome.closedTargets).toEqual(['tab-1'])
  })

  it('drops a session whose tab the user closed', async () => {
    const session = await provider.open({})
    expect(provider.sessionCount).toBe(1)

    ;(chrome.sockets[0] as FakeSocket).close()
    await expect(provider.observe({ kind: 'snapshot', sessionId: session.id }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
  })

  it('releases every remaining session on dispose', async () => {
    await provider.open({})
    await provider.open({})
    expect(provider.sessionCount).toBe(2)

    await provider.dispose()
    expect(provider.sessionCount).toBe(0)
    expect(chrome.closedTargets).toEqual(['tab-1', 'tab-2'])
    expect(chrome.sockets.every(socket => socket.closed)).toBe(true)
  })

  it('reports a provider whose endpoint is gone as unavailable once the probe settles', async () => {
    chrome.versionError = new BrowserError('nope', 'BROWSER_ENDPOINT_UNREACHABLE')
    expect(provider.available()).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(provider.available()).toBe(false)
  })

  it('treats a live session as available without probing', async () => {
    chrome.versionError = new BrowserError('nope', 'BROWSER_ENDPOINT_UNREACHABLE')
    const session = await provider.open({})
    expect(session.id).toBe('tab-1')
    expect(provider.available()).toBe(true)
  })
})

describe('CdpBrowserProvider.tabs (P1)', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('lists only the tabs this provider opened, and marks the active one when the transport can tell', async () => {
    await provider.open({ url: 'https://example.com/a' })
    await provider.open({ url: 'https://example.com/b' })

    const plain = await provider.tabs({ kind: 'list' })
    expect(plain.action).toBe('list')
    expect(plain.tabs.map(tab => tab.sessionId)).toEqual(['tab-1', 'tab-2'])
    expect(plain.tabs.some(tab => tab.active === true)).toBe(false)

    const activeChrome = new FakeChrome()
    activeChrome.axeNodes = PAGE_TREE
    const withActiveTransport = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, {
      ...activeChrome.transport(),
      activeTargetId: () => Promise.resolve('tab-1'),
    })
    await withActiveTransport.open({})
    const marked = await withActiveTransport.tabs({ kind: 'list' })
    expect(marked.tabs).toEqual([
      { sessionId: 'tab-1', url: 'https://example.com/', title: 'Example', active: true },
    ])
  })

  it('activates through the transport when supported', async () => {
    await provider.open({})
    const activations: string[] = []
    const activating: CdpTransport = {
      ...chrome.transport(),
      activateTarget: (targetId: string) => {
        activations.push(targetId)
        return Promise.resolve()
      },
    }
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, activating)
    const session = await provider.open({})

    const result = await provider.tabs({ kind: 'activate', sessionId: session.id })
    expect(activations).toEqual([session.id])
    expect(result).toMatchObject({ action: 'activate', sessionId: session.id })
  })

  it('reports BROWSER_NOT_IMPLEMENTED when the transport cannot activate', async () => {
    await provider.open({})
    await expect(provider.tabs({ kind: 'activate', sessionId: 'tab-1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_NOT_IMPLEMENTED' }))
  })

  it('closes a controlled tab through tabs(close) and returns the remaining list', async () => {
    await provider.open({ url: 'https://example.com/a' })
    await provider.open({ url: 'https://example.com/b' })

    const result = await provider.tabs({ kind: 'close', sessionId: 'tab-1' })
    expect(result.action).toBe('close')
    expect(result.tabs.map(tab => tab.sessionId)).toEqual(['tab-2'])
    expect(chrome.closedTargets).toEqual(['tab-1'])
    await expect(provider.observe({ kind: 'snapshot', sessionId: 'tab-1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_NOT_FOUND' }))
  })

  it('never lists or closes tabs it does not own', async () => {
    chrome.targets.push({
      id: 'user-tab',
      type: 'page',
      url: 'https://mail.example.com/',
      title: 'Inbox',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/user-tab',
    })
    await provider.open({})

    const result = await provider.tabs({ kind: 'list' })
    expect(result.tabs.map(tab => tab.sessionId)).toEqual(['tab-2'])

    const closed = await provider.tabs({ kind: 'close', sessionId: 'user-tab' })
    expect(closed.action).toBe('close')
    expect(closed.tabs.map(tab => tab.sessionId)).toEqual(['tab-2'])
    expect(chrome.closedTargets).toEqual([])
  })
})

describe('CdpBrowserProvider.mutate (P1)', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  async function firstRef(): Promise<string> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('快照里一个可操作 ref 都没有')
    return first.ref
  }

  async function firstRefWithIdentity(): Promise<{ ref: string; role: string; name: string }> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('快照里一个可操作 ref 都没有')
    return { ref: first.ref, role: first.role, name: first.name }
  }

  const isGateCall = (call: { method: string; params: Record<string, unknown> }): boolean =>
    call.method === 'Runtime.callFunctionOn'
    && String(call.params['functionDeclaration']).includes('location.href')

  it('clicks the element center with real mouse events', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ kind: 'mutation', action: 'click', epoch: 1, navigated: false })

    const presses = chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(presses.map(call => call.params['type'])).toEqual(['mousePressed', 'mouseReleased'])
    expect(presses[0]?.params).toMatchObject({ x: 60, y: 40, button: 'left', clickCount: 1 })
    expect(chrome.calls.map(call => call.method)).toContain('DOM.releaseObject')
  })

  it('names what was clicked, so a no-navigation result can say what to try next (B2-a · J5)', async () => {
    const { ref, role, name } = await firstRefWithIdentity()
    chrome.hitTest = { hit: 'target', href: 'https://example.com/go', node: null }

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result.target).toEqual({ role, name, href: 'https://example.com/go' })
  })

  it('rejects an occluded click BEFORE dispatching — zero page side effects (2026-10-07 独立验收)', async () => {
    const ref = await firstRef()
    chrome.hitTest = {
      hit: 'other',
      href: 'https://example.com/go',
      node: { role: 'dialog', name: '登录后查看', hint: '#login-modal' },
    }

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_OCCLUDED' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
    try {
      await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
      throw new Error('expected the occluded click to be rejected')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).toContain('dialog')
      expect(message).toContain('#login-modal')
      expect(message).toContain('NOT dispatched')
      expect(message).toContain('Target link: https://example.com/go')
      expect(message).toContain('webpage_navigate(url="https://example.com/go"')
    }
  })

  it('rejects a disabled control before any mouse event', async () => {
    const ref = await firstRef()
    chrome.elementDisabled = true
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      `ref=${ref} is disabled (disabled or aria-disabled="true"). The click was NOT dispatched. `
      + 'Do not report a successful click. Enable the control or choose another one, then take a fresh snapshot.',
    )
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('rejects a dropdown fill that matches no option', async () => {
    const ref = await firstRef()
    chrome.fillSelectMiss = true
    await expect(provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: '丙' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_OPTION_NOT_FOUND' }))
  })

  it('clicks through when the point really is the target (反向验证 · 不误拒)', async () => {
    const ref = await firstRef()
    chrome.hitTest = { hit: 'target', href: null, node: null }

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click', navigated: false })
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('still clicks when the hit test itself cannot answer (命中校验失败不许把 click 打成失败)', async () => {
    const ref = await firstRef()
    chrome.hitTest = undefined

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click', navigated: false })
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('fails a stale ref BEFORE any page command is issued (write-then-check is forbidden)', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await provider.navigate({ sessionId: session.id, url: 'https://example.com/next' })

    for (const kind of ['click', 'fill', 'press', 'scroll'] as const) {
      const before = chrome.calls.length
      const request = kind === 'fill'
        ? { kind, sessionId: session.id, ref, value: 'x' }
        : kind === 'press'
          ? { kind, sessionId: session.id, ref, key: 'Enter' }
          : kind === 'scroll'
            ? { kind, sessionId: session.id, ref, deltaY: 100 }
            : { kind, sessionId: session.id, ref }
      await expect(provider.mutate(request as never))
        .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
      expect(chrome.calls.slice(before)).toEqual([])
    }

    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('blocks the action when a human navigated the page behind our back (写前门 · 粗门)', async () => {
    const ref = await firstRef()
    chrome.page = { url: 'https://example.com/next', title: 'Next' }

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: `ref "${ref}" points at a stale document: the page moved from https://example.com/ `
          + 'to https://example.com/next since the snapshot; the action was NOT dispatched; '
          + 'run webpage_snapshot again',
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')

    const afterInvalidate = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    expect(chrome.calls.slice(afterInvalidate)).toEqual([])
  })

  it('blocks the action when the element was detached but the url is unchanged (写前门 · 细门)', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: `the element for ref "${ref}" was removed from the document (the page may have `
          + 're-rendered); the action was NOT dispatched; run webpage_snapshot again',
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')
    chrome.elementConnected = true
    const afterGate = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .resolves.toMatchObject({ action: 'click' })
    const retry = chrome.calls.slice(afterGate).map(call => call.method)
    expect(chrome.calls.slice(afterGate).filter(isGateCall)).toHaveLength(1)
    expect(retry).toContain('Input.dispatchMouseEvent')
  })

  it('reports an unacknowledged wheel instead of blocking the tool for 30s (B1-e · J6)', async () => {
    const ref = await firstRef()
    chrome.wheelAcks = false

    const started = Date.now()
    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })
    const elapsed = Date.now() - started
    expect(result).toMatchObject({ action: 'scroll', unconfirmed: true })
    expect(elapsed).toBeLessThan(5_000)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params['type']))
      .toEqual(['mouseWheel'])
  })

  it('says nothing about being unconfirmed when the wheel does come back (反向验证 · 不误报)', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })
    expect(result.unconfirmed).toBeUndefined()
  })

  it('brings a background tab forward before scrolling (B1-e · 后台标签)', async () => {
    chrome.activeTargetId = 'tab-2'
    chrome.canActivate = true
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })
    expect(result).toMatchObject({ action: 'scroll' })
    expect(chrome.activateCalls).toEqual(['tab-1'])
  })

  it('refuses to scroll a background tab when the provider cannot activate (B1-e · 明确拒绝)', async () => {
    chrome.activeTargetId = 'tab-2'
    chrome.canActivate = false
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const ref = await firstRef()

    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_NOT_IMPLEMENTED',
        message: expect.stringContaining('is in the background; run webpage_tabs(action=activate'),
      }),
    )
    expect(chrome.activateCalls).toEqual([])
  })

  it('does not touch the foreground when the provider cannot tell which tab is active (B1-e · 能力缺口)', async () => {
    const ref = await firstRef()
    chrome.activeTargetId = undefined

    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 300 }))
      .resolves.toMatchObject({ action: 'scroll' })
    expect(chrome.activateCalls).toEqual([])
  })

  it('blocks the action when DOM.resolveNode itself throws for a reused ref (解析失败 · 节点已消失)', async () => {
    const ref = await firstRef()
    chrome.resolveNodeError = 'No node with given id found'

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'x' })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: `the element for ref "${ref}" is gone from the document; run webpage_snapshot again`,
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.insertText')
  })

  it('keeps a session-level failure distinct from a stale ref on the mutate path too', async () => {
    const ref = await firstRef()
    chrome.resolveNodeError = 'No target available'

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_DEBUGGER_DETACHED' }))
  })

  it('reports the same stale ref for an element screenshot whose node is gone (同一口径)', async () => {
    const ref = await firstRef()
    chrome.resolveNodeError = 'Node with given id does not belong to the document'

    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('元素截图拒绝已摘除节点，不发截图命令，并给未派发证明', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false
    const mark = chrome.calls.length
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref }))
      .rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'detached', dispatchState: 'not_dispatched' })
    expect(chrome.calls.slice(mark).some(call => call.method === 'Page.captureScreenshot')).toBe(false)
  })

  it('lets an untouched page through, costing exactly one extra round-trip (零回归)', async () => {
    const ref = await firstRef()
    const before = chrome.calls.length

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click', navigated: false })

    const trace = chrome.calls.slice(before)
    expect(trace.filter(isGateCall)).toHaveLength(1)
    expect(trace.findIndex(isGateCall)).toBeLessThan(
      trace.findIndex(call => call.method === 'Input.dispatchMouseEvent'),
    )
  })

  it('does not trip the fine gate on wait-hidden — 消失正是它要等的结果 (J2 不误伤)', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false

    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'wait', satisfied: true })
  })

  it('still runs the coarse gate for wait-hidden — 地址变了就不该接着等', async () => {
    const ref = await firstRef()
    chrome.elementConnected = false
    chrome.page = { url: 'https://example.com/next', title: 'Next' }

    await expect(provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: expect.stringContaining('points at a stale document') as unknown as string,
      }),
    )
  })

  it('compares the top document url, so refs inside an iframe are not false positives (J2 不误伤)', async () => {
    const ref = await firstRef()
    chrome.frameHref = 'https://child.example.com/form'

    const before = chrome.calls.length
    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click' })
    expect(chrome.calls.slice(before).map(call => call.method)).toContain('Input.dispatchMouseEvent')
  })

  it('lets an iframe ref through when the top document url is unreadable (跨源 · 没证据就放行)', async () => {
    const ref = await firstRef()
    chrome.crossOriginFrame = true
    chrome.frameHref = 'https://child.example.com/form'

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('keeps the fine gate alive inside a cross-origin iframe — 兜住异常才有 connected 可读', async () => {
    const ref = await firstRef()
    chrome.crossOriginFrame = true
    chrome.frameHref = 'https://child.example.com/form'
    chrome.elementConnected = false

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({ code: 'BROWSER_STALE_REF' }),
    )
  })

  it('re-arms the coarse gate after revalidate refills the epoch url (堵住「拦一次、永久放行」)', async () => {
    const ref = await firstRef()
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    const result = await provider.revalidate({ sessionId: 'tab-1', refs: [ref] })
    expect(result.restored.map(entry => entry.ref)).toEqual([ref])
    expect(result.failed).toEqual([])

    chrome.page = { url: 'https://example.com/third', title: 'Third' }
    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: expect.stringContaining('points at a stale document') as unknown as string,
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')
  })

  it('refills the epoch url from the SAME source the gate reads, not the frame-tree mirror (J2 不误伤)', async () => {
    const ref = await firstRef()
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))

    chrome.frameTreeUrl = 'https://example.com/'
    await provider.revalidate({ sessionId: 'tab-1', refs: [ref] })

    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .resolves.toMatchObject({ action: 'click' })
    expect(chrome.calls.slice(before).map(call => call.method)).toContain('Input.dispatchMouseEvent')
  })

  it('refills the epoch url even when revalidate restores nothing (publish 没读到地址的纪元)', async () => {
    chrome.pageMetaFailReads = 2
    const ref = await firstRef()

    await provider.revalidate({ sessionId: 'tab-1', refs: [ref] })
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    const before = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_STALE_REF',
        message: expect.stringContaining('points at a stale document') as unknown as string,
      }),
    )
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.dispatchMouseEvent')
  })

  it('requires a snapshot before mutating a page the model never observed', async () => {
    const session = await provider.open({})
    const before = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
    expect(chrome.calls.slice(before)).toEqual([])
  })

  it('counts each stale hit into the bucket of the gate that refused it (P0 取数)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-p0-'))
    const saved = process.env[METRICS_ENV]
    process.env[METRICS_ENV] = directory
    try {
      const counted = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
      const session = await counted.open({})
      const snapshot = await counted.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

      chrome.page = { url: 'https://example.com/next', title: 'Next' }
      await expect(counted.mutate({ kind: 'click', sessionId: session.id, ref }))
        .rejects.toThrow(expect.objectContaining({ reason: 'stale_document' }))
      await expect(counted.mutate({ kind: 'click', sessionId: session.id, ref }))
        .rejects.toThrow(expect.objectContaining({ reason: 'obsolete_epoch' }))

      await counted.dispose()
      const lines = (await readFile(join(directory, `${session.id}.jsonl`), 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        sessionId: session.id,
        refCalls: 2,
        stale: { stale_document: 1, obsolete_epoch: 1 },
        staleTotal: 2,
      })
    } finally {
      if (saved === undefined) delete process.env[METRICS_ENV]
      else process.env[METRICS_ENV] = saved
    }
  })

  it('produces no file at all when DSH_BROWSER_PLUGIN_METRICS is unset (默认关)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-p0-off-'))
    const saved = process.env[METRICS_ENV]
    delete process.env[METRICS_ENV]
    try {
      const quiet = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
      const session = await quiet.open({})
      const snapshot = await quiet.observe({ kind: 'snapshot', sessionId: session.id })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      chrome.page = { url: 'https://example.com/next', title: 'Next' }
      await expect(quiet.mutate({ kind: 'click', sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }))
        .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
      await quiet.dispose()

      expect(await readdir(directory)).toEqual([])
      expect(new StaleRefMetrics().active).toBe(false)
    } finally {
      if (saved === undefined) delete process.env[METRICS_ENV]
      else process.env[METRICS_ENV] = saved
    }
  })

  it('reports navigated=true and invalidates the epoch when a click navigates', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    chrome.navigateOnClick = true

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result).toMatchObject({
      action: 'click',
      navigated: true,
      url: 'https://example.com/next',
      epoch: 2,
    })
    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('reports a tab the page popped open during the click (openedTabs)', async () => {
    const ref = await firstRef()
    const instance = provider
    let adopted: Promise<unknown> | undefined
    chrome.popupOnClick = popupTarget()
    chrome.onPopup = target => { adopted = instance.adopt(target) }

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })

    expect(result.navigated).toBe(false)
    expect(result.openedTabs?.map(tab => tab.sessionId)).toEqual(['popup-9'])
    expect(result.openedTabs?.[0]).toEqual({ sessionId: 'popup-9', url: expect.any(String), title: expect.any(String) })
    await adopted
  })

  it('marks the popped-open tab as foreground when the transport can tell (openedTabs active)', async () => {
    const activeChrome = new FakeChrome()
    activeChrome.axeNodes = PAGE_TREE
    const withActive = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...activeChrome.transport(),
      activeTargetId: () => Promise.resolve('popup-9'),
    })
    const session = await withActive.open({})
    const snapshot = await withActive.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    let adopted: Promise<unknown> | undefined
    activeChrome.popupOnClick = popupTarget()
    activeChrome.onPopup = target => { adopted = withActive.adopt(target) }

    const result = await withActive.mutate({ kind: 'click', sessionId: session.id, ref })

    expect(result.openedTabs?.[0]).toMatchObject({ sessionId: 'popup-9', active: true })
    await adopted
  })

  it('reports the popup even when the click also navigated the opener (grace window)', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    chrome.navigateOnClick = true
    const instance = provider
    let adopted: Promise<unknown> | undefined
    chrome.popupOnClick = popupTarget()
    chrome.onPopup = target => { adopted = instance.adopt(target) }

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })

    expect(result.navigated).toBe(true)
    expect(result.openedTabs?.map(tab => tab.sessionId)).toEqual(['popup-9'])
    await adopted
  })

  it('omits openedTabs when the click opened nothing (反向验证)', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })

    expect(result.openedTabs).toBeUndefined()
    expect('openedTabs' in result).toBe(false)
  })

  it('fills through the native value setter and fires input + change', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'me@example.com' })
    expect(result).toMatchObject({ action: 'fill', navigated: false })

    const call = chrome.calls.find(candidate => candidate.method === 'Runtime.callFunctionOn'
      && String(candidate.params['functionDeclaration']).includes('dispatchEvent'))
    expect(call?.params['arguments']).toEqual([{ value: 'me@example.com' }, { value: true }])
    expect(String(call?.params['functionDeclaration'])).toContain('dispatchEvent')
  })

  it('presses a named key after focusing the element, and rejects unknown keys', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter' })
    expect(result).toMatchObject({ action: 'press' })

    const keyEvents = chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')
    expect(keyEvents.map(call => call.params['type'])).toEqual(['keyDown', 'keyUp'])
    expect(keyEvents[0]?.params).toMatchObject({ key: 'Enter', windowsVirtualKeyCode: 13 })

    await expect(provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Bogus' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('presses a printable character with its text payload', async () => {
    const ref = await firstRef()
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'a' })

    const down = chrome.calls.find(call =>
      call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
    expect(down?.params).toMatchObject({ key: 'a', text: 'a' })
  })

  it('accepts both "Space" and " " as the space key ([2026-09-18]: the advertised name was rejected)', async () => {
    const ref = await firstRef()

    const named = await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Space' })
    expect(named).toMatchObject({ action: 'press' })
    const down = chrome.calls.find(call =>
      call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
    expect(down?.params).toMatchObject({ key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })

    chrome.calls.length = 0
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: ' ' })
    const spaced = chrome.calls.find(call =>
      call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
    expect(spaced?.params).toMatchObject({ key: ' ', code: 'Space', text: ' ' })

    await expect(provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Meta' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('fills a contenteditable through the browser input pipeline so beforeinput fires', async () => {
    const ref = await firstRef()
    chrome.fillEditable = true

    await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: '帮我写个总结' })

    const probeIndex = chrome.calls.findIndex(call => call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('selectNodeContents'))
    const insertIndex = chrome.calls.findIndex(call => call.method === 'Input.insertText')
    expect(probeIndex).toBeGreaterThanOrEqual(0)
    expect(probeIndex).toBeLessThan(insertIndex)
    expect(chrome.calls[insertIndex]?.params).toEqual({ text: '帮我写个总结' })
  })

  it('never calls Input.insertText for a plain input (反向验证)', async () => {
    const ref = await firstRef()

    await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'me@example.com' })

    expect(chrome.calls.some(call => call.method === 'Input.insertText')).toBe(false)
  })

  it('rejects a disabled fill before insertText and does not echo the value', async () => {
    const ref = await firstRef()
    chrome.fillOutcome = 'disabled'
    const before = chrome.calls.length
    const rejected = await provider.mutate({ kind: 'fill', sessionId: 'tab-1', ref, value: 'secret-value' }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(rejected).toMatchObject({
      code: 'BROWSER_FILL_REJECTED',
      dispatchState: 'not_dispatched',
      actionSent: 'false',
    })
    expect(rejected).toBeInstanceOf(Error)
    expect((rejected as Error).message).not.toContain('secret-value')
    expect(chrome.calls.slice(before).map(call => call.method)).not.toContain('Input.insertText')
    chrome.fillOutcome = undefined
  })

  it('scrolls with a wheel event at the element center and refuses zero deltas', async () => {
    const ref = await firstRef()

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref, deltaY: 600 })
    expect(result).toMatchObject({ action: 'scroll' })

    const wheel = chrome.calls.find(call => call.method === 'Input.dispatchMouseEvent')
    expect(wheel?.params).toMatchObject({ type: 'mouseWheel', x: 60, y: 40, deltaY: 600 })

    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('scrolls at the viewport centre when no ref is given, without requiring a snapshot', async () => {
    await provider.open({})
    const before = chrome.calls.length

    const result = await provider.mutate({ kind: 'scroll', sessionId: 'tab-1', deltaY: 800 })
    expect(result).toEqual({
      kind: 'mutation',
      sessionId: 'tab-1',
      action: 'scroll',
      epoch: 0,
      url: 'https://example.com/',
      title: 'Example',
      navigated: false,
    })

    const wheel = chrome.calls.slice(before).find(call => call.method === 'Input.dispatchMouseEvent')
    expect(wheel?.params).toMatchObject({ type: 'mouseWheel', x: 640, y: 360, deltaY: 800 })
    expect(chrome.calls.slice(before).some(call => call.method === 'DOM.resolveNode')).toBe(false)
  })

  it('waits for the new document title after a navigating press (report S1)', async () => {
    const ref = await firstRef()
    chrome.navigateOnEnter = true
    chrome.titleEmptyReads = 1
    chrome.readyStateComplete = false

    const result = await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter' })

    expect(result.navigated).toBe(true)
    expect(result.url).toBe('https://zh.wikipedia.org/w/index.php?search=Electron')
    expect(result.title).toBe('Electron (software) - 维基百科，自由的百科全书')
  })

  it('waits for a duration, for text to appear, or for an element to disappear', async () => {
    await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    const timed = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 10 })
    expect(timed).toMatchObject({ action: 'wait', satisfied: true })

    chrome.waitTextFound = true
    const text = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'Hello' })
    expect(text).toMatchObject({ action: 'wait', satisfied: true })

    chrome.elementConnected = false
    const hidden = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(hidden).toMatchObject({ action: 'wait', satisfied: true })
  })

  it('reports satisfied=false (not an error) when a wait times out, and rejects ambiguous waits', async () => {
    chrome.waitTextFound = false
    chrome.elementConnected = true
    const timeoutProvider = new CdpBrowserProvider({ waitTimeoutMs: 150 }, chrome.transport())
    await timeoutProvider.open({})
    const snapshot = await timeoutProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')

    const timedOut = await timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'Never' })
    expect(timedOut).toMatchObject({ action: 'wait', satisfied: false })

    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 100, text: 'x' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 40_000 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 10, timeoutMs: 100 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    await expect(timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', refState: 'hidden', text: 'x' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('waits until the page is stable when DOM and network stay quiet', async () => {
    chrome.readyStateComplete = true
    chrome.domMutationDelta = 0
    const stableProvider = new CdpBrowserProvider({
      navigationTimeoutMs: 200,
      stableQuietWindowMs: 20,
      stableNetworkGraceMs: 50,
    }, chrome.transport())
    await stableProvider.open({})

    const result = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 400 })
    expect(result).toMatchObject({
      action: 'wait',
      satisfied: true,
      signals: { readyState: 'complete', dom: 'quiet', network: 'quiet' },
    })
  })

  it('times out on a heartbeat page and reports which signals stayed busy', async () => {
    chrome.readyStateComplete = true
    chrome.domMutationDelta = 3
    const stableProvider = new CdpBrowserProvider({
      navigationTimeoutMs: 200,
      stableQuietWindowMs: 20,
      stableNetworkGraceMs: 50,
    }, chrome.transport())
    await stableProvider.open({})

    const result = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 80 })
    expect(result.satisfied).toBe(false)
    expect(result.signals).toEqual({ readyState: 'complete', dom: 'busy', network: 'quiet' })
  })

  it('keeps stable wait probes, including observer setup, inside timeout_ms', async () => {
    const stableProvider = new CdpBrowserProvider({ commandTimeoutMs: 30_000 }, chrome.transport())
    await stableProvider.open({})
    chrome.delayEvaluateMs = 200
    const started = Date.now()
    const result = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 40 })
    expect(result.satisfied).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('does not swallow cancellation in text-condition polling', async () => {
    const timeoutProvider = new CdpBrowserProvider({ waitTimeoutMs: 500 }, chrome.transport())
    await timeoutProvider.open({})
    chrome.waitTextFound = false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('cancel wait')), 5)
    try {
      await expect(timeoutProvider.mutate(
        { kind: 'wait', sessionId: 'tab-1', text: 'never' }, controller.signal,
      )).rejects.toThrow('cancel wait')
    } finally {
      clearTimeout(timer)
    }
  })

  it('caps a text probe command to the caller remaining deadline', async () => {
    const timeoutProvider = new CdpBrowserProvider({ commandTimeoutMs: 30_000, waitTimeoutMs: 1_000 }, chrome.transport())
    await timeoutProvider.open({})
    chrome.delayEvaluateMs = 200
    const started = Date.now()
    const result = await timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'never', timeoutMs: 40 })
    expect(result.satisfied).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('rejects mixing until:stable with time_ms / text / ref', async () => {
    await provider.open({})
    await expect(provider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeMs: 10 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })
})

describe('CdpBrowserProvider 新增按住、触摸、IME、几何与截图超时', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, commandTimeoutMs: 1000 }, chrome.transport())
  })

  async function firstRef(): Promise<string> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('no actionable ref')
    return first.ref
  }

  const methods = (): string[] => chrome.calls.map(call => call.method)

  it('hold 按住指定毫秒并释放，回执带 pointerType 与 duration', async () => {
    const ref = await firstRef()
    const result = await provider.mutate({ kind: 'hold', sessionId: 'tab-1', ref, durationMs: 12 })
    expect(result).toMatchObject({
      action: 'hold',
      pointer: { gesture: 'hold', dispatched: true, pointerType: 'mouse', buttonState: 'up', durationMs: 12 },
    })
    const mouse = chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(mouse.map(call => call.params['type'])).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])
    expect(mouse[1]?.params).toMatchObject({ button: 'left', buttons: 1 })
    expect(mouse[2]?.params).toMatchObject({ button: 'left', buttons: 0 })
  })

  it('touch tap 与 long_press 派发可信触摸事件且不发鼠标事件', async () => {
    const ref = await firstRef()
    const tap = await provider.mutate({ kind: 'touch', sessionId: 'tab-1', action: 'tap', ref })
    expect(tap).toMatchObject({
      action: 'touch',
      pointer: { gesture: 'tap', dispatched: true, pointerType: 'touch', durationMs: 40, touchState: 'up' },
    })
    let events = chrome.calls.filter(call => call.method === 'Input.dispatchTouchEvent')
    expect(events.map(call => call.params['type'])).toEqual(['touchStart', 'touchEnd'])
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)

    chrome.calls.length = 0
    const press = await provider.mutate({ kind: 'touch', sessionId: 'tab-1', action: 'long_press', ref, durationMs: 15 })
    expect(press).toMatchObject({
      action: 'touch',
      pointer: { gesture: 'long-press', pointerType: 'touch', durationMs: 15, touchState: 'up' },
    })
    events = chrome.calls.filter(call => call.method === 'Input.dispatchTouchEvent')
    expect(events.map(call => call.params['type'])).toEqual(['touchStart', 'touchEnd'])
  })

  it('touch swipe 沿偏移分步移动，缺少目标与偏移时在派发前拒绝', async () => {
    const ref = await firstRef()
    const swipe = await provider.mutate({ kind: 'touch', sessionId: 'tab-1', action: 'swipe', ref, deltaX: 40, durationMs: 8 })
    expect(swipe.action).toBe('touch')
    expect(swipe.pointer).toMatchObject({ gesture: 'swipe', pointerType: 'touch', touchState: 'up' })
    expect(swipe.pointer?.steps).toBeGreaterThan(1)
    const events = chrome.calls.filter(call => call.method === 'Input.dispatchTouchEvent')
    expect(events[0]?.params['type']).toBe('touchStart')
    expect(events[events.length - 1]?.params['type']).toBe('touchEnd')
    expect(events.filter(call => call.params['type'] === 'touchMove')).toHaveLength(swipe.pointer?.steps ?? 0)

    chrome.calls.length = 0
    await expect(provider.mutate({ kind: 'touch', sessionId: 'tab-1', action: 'swipe', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchTouchEvent')).toHaveLength(0)
  })

  it('disabled 控件在触摸或按住派发前被拒绝', async () => {
    const ref = await firstRef()
    chrome.elementDisabled = true
    await expect(provider.mutate({ kind: 'touch', sessionId: 'tab-1', action: 'tap', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_DISABLED' }))
    await expect(provider.mutate({ kind: 'hold', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_DISABLED' }))
    expect(methods()).not.toContain('Input.dispatchTouchEvent')
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('compose 先 imeSetComposition 再 insertText，空值与拒绝原因不派发', async () => {
    const ref = await firstRef()
    await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    chrome.composeOutcome = 'readonly'
    await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_FILL_REJECTED' }))
    chrome.composeOutcome = 'cancel-unsupported'
    await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好', cancel: true }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_FILL_REJECTED' }))
    expect(methods()).not.toContain('Input.imeSetComposition')
    expect(methods()).not.toContain('Input.insertText')

    chrome.calls.length = 0
    chrome.composeOutcome = 'value'
    const result = await provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好' })
    expect(result).toMatchObject({ action: 'compose', inputKind: 'compose' })
    const imeIndex = chrome.calls.findIndex(call => call.method === 'Input.imeSetComposition')
    const insertIndex = chrome.calls.findIndex(call => call.method === 'Input.insertText')
    expect(imeIndex).toBeGreaterThanOrEqual(0)
    expect(insertIndex).toBeGreaterThan(imeIndex)
    expect(chrome.calls[imeIndex]?.params).toMatchObject({ text: '你好', selectionStart: 2, selectionEnd: 2 })
    expect(chrome.calls[insertIndex]?.params).toMatchObject({ text: '你好' })
    expect(result).toMatchObject({ composition: { candidateSteps: 1, outcome: 'committed' } })
  })

  it('compose steps 逐段组合并选择候选，cancel 取消且保留原文，非法 steps 不派发', async () => {
    const ref = await firstRef()
    for (const bad of [
      { steps: [] }, { steps: ['ni', ''] }, { steps: Array(33).fill('a') },
      { steps: ['ni', 1 as unknown as string] }, { steps: Array(32).fill('a'), value: '你好' },
    ]) {
      chrome.calls.length = 0
      await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: bad.value ?? '你好', steps: bad.steps }))
        .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
      expect(methods()).not.toContain('Input.imeSetComposition')
      expect(methods()).not.toContain('Input.insertText')
    }

    chrome.calls.length = 0
    const committed = await provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好', steps: ['ni', 'nihao'] })
    expect(committed).toMatchObject({ action: 'compose', inputKind: 'compose', composition: { candidateSteps: 3, outcome: 'committed' } })
    expect(chrome.calls.filter(call => call.method === 'Input.imeSetComposition').map(call => call.params['text']))
      .toEqual(['ni', 'nihao', '你好'])
    expect(methods()).toContain('Input.insertText')

    chrome.calls.length = 0
    const finalOnly = await provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好', steps: ['ni', '你好'] })
    expect(finalOnly).toMatchObject({ composition: { candidateSteps: 2, outcome: 'committed' } })
    expect(chrome.calls.filter(call => call.method === 'Input.imeSetComposition').map(call => call.params['text']))
      .toEqual(['ni', '你好'])

    chrome.calls.length = 0
    const cancelled = await provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好', steps: ['ni', 'nihao'], cancel: true })
    expect(cancelled).toMatchObject({ action: 'compose', inputKind: 'compose', composition: { candidateSteps: 2, outcome: 'cancelled' } })
    expect(chrome.calls.filter(call => call.method === 'Input.imeSetComposition').map(call => call.params['text']))
      .toEqual(['ni', 'nihao', ''])
    expect(methods()).not.toContain('Input.insertText')
    const prep = chrome.calls.find(call => call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('const cancel = mode ==='))
    expect(prep?.params['arguments']).toEqual([{ value: '你好' }, { value: 'cancel' }])
  })

  it('compose 中途 insertText 或 imeSetComposition 失败时补发空组合取消', async () => {
    const ref = await firstRef()
    chrome.calls.length = 0
    chrome.failInsertText = true
    await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好', steps: ['ni'] }))
      .rejects.toThrow()
    expect(methods()).toContain('Input.insertText')
    expect(chrome.calls.filter(call => call.method === 'Input.imeSetComposition').map(call => call.params['text']))
      .toEqual(['ni', '你好', ''])
    chrome.failInsertText = false

    chrome.calls.length = 0
    chrome.failImeOnce = true
    await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好', steps: ['ni'] }))
      .rejects.toThrow()
    expect(methods()).not.toContain('Input.insertText')
    expect(chrome.calls.filter(call => call.method === 'Input.imeSetComposition').map(call => call.params['text']))
      .toEqual(['ni', ''])

    chrome.calls.length = 0
    chrome.failImeAlways = true
    await expect(provider.mutate({ kind: 'compose', sessionId: 'tab-1', ref, value: '你好' })).rejects.toThrow()
    expect(methods()).not.toContain('Input.insertText')
    expect(chrome.calls.filter(call => call.method === 'Input.imeSetComposition').map(call => call.params['text']))
      .toEqual(['你好', ''])
    chrome.failImeAlways = false
  })

  it('geometry=true 返回视口坐标框；未开启时不附加 geometry', async () => {
    const session = await provider.open({})
    const plain = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (plain.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(plain.geometry).toBeUndefined()

    const measured = await provider.observe({ kind: 'snapshot', sessionId: session.id, geometry: true })
    if (measured.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(measured.geometry?.length).toBeGreaterThan(0)
    for (const entry of measured.geometry ?? []) {
      expect(entry).toEqual({
        ref: expect.any(String),
        x: expect.any(Number),
        y: expect.any(Number),
        width: expect.any(Number),
        height: expect.any(Number),
      })
    }
  })

  it('screenshot 超时给出可读降级提示，正常路径不回归', async () => {
    const fast = new AdoptableProvider({ navigationTimeoutMs: 200, commandTimeoutMs: 1000, screenshotTimeoutMs: 25 }, chrome.transport())
    const session = await fast.open({})
    const ok = await fast.observe({ kind: 'screenshot', sessionId: session.id })
    expect(ok.kind).toBe('screenshot')
    chrome.hangScreenshot = true
    await expect(fast.observe({ kind: 'screenshot', sessionId: session.id }))
      .rejects.toThrow(expect.objectContaining({
        code: 'BROWSER_CDP_COMMAND_TIMEOUT',
        message: expect.stringContaining('webpage_snapshot'),
      }))
    await expect(fast.observe({ kind: 'screenshot', sessionId: session.id }))
      .rejects.toThrow(/timed out after 25 ms/)
  })
})

describe('归属通报与 ref 纪元作废（多会话防冲突 · A4）', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(async () => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    await provider.open({})
  })

  it('收编成功后通报 (targetId, openerTargetId)；无父标签的通报带 undefined', async () => {
    const seen: { targetId: string; opener: string | undefined }[] = []
    provider.onSessionAdopted((targetId, openerTargetId) => { seen.push({ targetId, opener: openerTargetId }) })

    await provider.adopt(popupTarget(), 'tab-1')
    await provider.adopt({ ...popupTarget(), id: 'tab-9' })

    expect(seen).toEqual([
      { targetId: 'popup-9', opener: 'tab-1' },
      { targetId: 'tab-9', opener: undefined },
    ])
  })

  it('通报发生在会话已登记之后（订阅方当场就能看见它）', async () => {
    let listedInsideListener: Promise<boolean> | undefined
    const stop = provider.onSessionAdopted((targetId) => {
      listedInsideListener = provider.tabs({ kind: 'list' })
        .then(result => result.tabs.some(tab => tab.sessionId === targetId))
    })

    await provider.adopt(popupTarget(), 'tab-1')
    stop()

    expect(await listedInsideListener).toBe(true)
  })

  it('收编失败时一条通报都不发（通报的是事实，不是意图）', async () => {
    const failing = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...chrome.transport(),
      connect: () => Promise.reject(new Error('target is gone')),
    })
    const seen: string[] = []
    failing.onSessionAdopted(targetId => { seen.push(targetId) })

    await expect(failing.adopt(popupTarget(), 'tab-1')).rejects.toThrow('target is gone')
    expect(seen).toEqual([])
  })

  it('退订后不再收到通报', async () => {
    const seen: string[] = []
    const stop = provider.onSessionAdopted(targetId => { seen.push(targetId) })

    await provider.adopt(popupTarget(), 'tab-1')
    stop()
    await provider.adopt({ ...popupTarget(), id: 'tab-9' })

    expect(seen).toEqual(['popup-9'])
  })

  it('invalidateSession 作废该会话的 ref 纪元，旧 ref 立刻报 BROWSER_STALE_REF', async () => {
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    provider.invalidateSession('tab-1')

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('invalidateSession 只动被点名的会话；未知 id 是 no-op', async () => {
    const stale = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (stale.kind !== 'snapshot') throw new Error('expected a snapshot')
    const staleRef = stale.refs.find(target => target.anchor !== true)?.ref as string

    const other = await provider.open({})
    const kept = await provider.observe({ kind: 'snapshot', sessionId: other.id })
    if (kept.kind !== 'snapshot') throw new Error('expected a snapshot')
    const keptRef = kept.refs.find(target => target.anchor !== true)?.ref as string

    expect(() => { provider.invalidateSession('tab-1') }).not.toThrow()
    expect(() => { provider.invalidateSession('never-opened') }).not.toThrow()

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref: staleRef }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
    await expect(provider.mutate({ kind: 'click', sessionId: other.id, ref: keptRef }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('invalidateSession(id, { requireReobserve: true }) 同时作废 ref 并要求重新全量快照', async () => {
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    provider.invalidateSession('tab-1', { requireReobserve: true })

    expect(provider.needsReobserve('tab-1')).toBe(true)
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
  })
})

function emitCdp(socket: FakeSocket, method: string, params: unknown): void {
  socket.dispatch('message', { data: JSON.stringify({ method, params }) })
}

describe('P2: console / network / execute', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('forces returnByValue on Runtime.evaluate and returns the value', async () => {
    await provider.open({})

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    })

    expect(result).toMatchObject({ kind: 'execute', method: 'Runtime.evaluate', value: 2, truncated: false })
    const call = chrome.calls.filter(entry => entry.method === 'Runtime.evaluate')
      .find(entry => entry.params['expression'] === '1 + 1')
    expect(call?.params['returnByValue']).toBe(true)
    expect(call?.params['awaitPromise']).toBe(true)
  })

  it('runs Runtime.evaluate with a user gesture so activation-gated APIs work (2026-09-18)', async () => {
    await provider.open({})

    await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: 'navigator.clipboard.writeText("x")' },
    })

    const call = chrome.calls.filter(entry => entry.method === 'Runtime.evaluate')
      .find(entry => String(entry.params['expression']).includes('clipboard'))
    expect(call?.params['userGesture']).toBe(true)
  })

  it('stops waiting for a hung Runtime.evaluate at the caller-supplied timeout (B5-d · J8)', async () => {
    await provider.open({})
    chrome.hangEvaluate = true

    const started = Date.now()
    let failure: unknown
    try {
      await provider.execute({
        sessionId: 'tab-1',
        method: 'Runtime.evaluate',
        params: { expression: 'new Promise(() => {})' },
        timeoutMs: 150,
      })
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(BrowserError)
    expect((failure as BrowserError).message).toContain('within 150 ms')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(chrome.calls.filter(entry => entry.method === 'Runtime.evaluate').at(-1)?.params['expression'])
      .toBe('new Promise(() => {})')
  })

  it('never lets timeout_ms lengthen the provider budget (B5-d · 反向)', async () => {
    provider = new CdpBrowserProvider({ commandTimeoutMs: 300, navigationTimeoutMs: 200 }, chrome.transport())
    await provider.open({})
    chrome.hangEvaluate = true

    const cases = [
      [undefined, 'within 300 ms'],
      [5_000, 'within 300 ms'],
      [120, 'within 120 ms'],
    ] as const
    for (const [timeoutMs, expected] of cases) {
      let failure: unknown
      try {
        await provider.execute({
          sessionId: 'tab-1',
          method: 'Runtime.evaluate',
          params: { expression: 'new Promise(() => {})' },
          ...timeoutMs === undefined ? {} : { timeoutMs },
        })
      } catch (error: unknown) {
        failure = error
      }
      expect((failure as BrowserError | undefined)?.message, `timeout_ms=${String(timeoutMs)}`).toContain(expected)
    }
  })

  it('reports navigated=true when the evaluated expression changed the URL (2026-09-17)', async () => {
    await provider.open({})
    chrome.page = { url: 'https://example.com/next', title: 'Next' }

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    })

    expect(result).toMatchObject({ kind: 'execute', navigated: true, url: 'https://example.com/next', value: 2 })
  })

  it('still reports navigated=false when the expression left the URL alone', async () => {
    await provider.open({})

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    })

    expect(result.navigated).toBe(false)
  })

  it('overrides a caller that tries to turn awaitPromise off', async () => {
    await provider.open({})
    await provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1', awaitPromise: false },
    })

    const call = chrome.calls.filter(entry => entry.method === 'Runtime.evaluate')
      .find(entry => entry.params['expression'] === '1 + 1')
    expect(call?.params['awaitPromise']).toBe(true)
  })

  it('surfaces the real exception text instead of "unserializable" when the expression throws', async () => {
    await provider.open({})
    chrome.evaluateThrows = 'TypeError: Cannot read properties of null (reading "x")'

    await expect(provider.execute({
      sessionId: 'tab-1',
      method: 'Runtime.evaluate',
      params: { expression: 'throw new Error("boom")' },
    })).rejects.toThrow(expect.objectContaining({
      code: 'BROWSER_PROTOCOL_ERROR',
      message: expect.stringContaining('TypeError: Cannot read properties of null') as unknown as string,
    }))
  })

  it('refuses a non-allow-listed command before anything is sent', async () => {
    await provider.open({})

    await expect(provider.execute({
      sessionId: 'tab-1',
      method: 'Network.emulateNetworkConditions',
      params: { offline: true },
    })).rejects.toThrow(expect.objectContaining({
      code: 'BROWSER_EXECUTE_NOT_ALLOWED',
      message: expect.stringContaining('Network.emulateNetworkConditions') as unknown as string,
    }))

    expect(chrome.calls.some(call => call.method === 'Network.emulateNetworkConditions')).toBe(false)
  })

  describe('webpage_execute(ref) provider path', () => {
    const ELEMENT_FUNCTION = 'function(){ const __dshAsyncFunction = Object.getPrototypeOf(async function(){}).constructor; return Promise.resolve(this); }'

    class ExecuteHolderProvider extends CdpBrowserProvider {
      setControlHolder(sessionId: string, holder: BrowserHolder): void {
        this.setHolder(sessionId, holder)
      }
    }

    async function snapshotRef(): Promise<{ ref: string; epoch: number }> {
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const ref = snapshot.refs.find(target => target.role === 'button')?.ref
      if (ref === undefined) throw new Error('missing ref')
      return { ref, epoch: snapshot.epoch }
    }

    it('resolves the current main-document Element and runs Runtime.callFunctionOn with the wrapper', async () => {
      await provider.open({})
      const { ref, epoch } = await snapshotRef()
      const before = chrome.calls.length

      const result = await provider.execute({
        sessionId: 'tab-1',
        ref,
        method: 'Runtime.evaluate',
        elementFunction: ELEMENT_FUNCTION,
      })

      expect(result).toMatchObject({
        kind: 'execute', method: 'Runtime.evaluate', truncated: false, navigated: false, epoch,
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' },
      })
      const calls = chrome.calls.slice(before)
      expect(calls.some(call => call.method === 'DOM.resolveNode' && call.params['backendNodeId'] === 9)).toBe(true)
      const check = calls.find(call => call.method === 'Runtime.callFunctionOn'
        && String(call.params['functionDeclaration']).includes('mainDocument'))
      expect(check?.params['objectId']).toBe('obj-1')
      const execution = calls.find(call => call.method === 'Runtime.callFunctionOn'
        && String(call.params['functionDeclaration']) === ELEMENT_FUNCTION)
      expect(execution?.params).toMatchObject({
        objectId: 'obj-1', returnByValue: true, awaitPromise: true, userGesture: true,
      })
      expect(calls.some(call => call.method === 'Runtime.evaluate'
        && String(call.params['expression']).includes(ref))).toBe(false)
      expect(calls.some(call => call.method === 'DOM.releaseObject' && call.params['objectId'] === 'obj-1')).toBe(true)
    })

    it('rejects unobserved, stale, gone, detached, non-element and non-main-document refs without running user code', async () => {
      await provider.open({})
      await expect(provider.execute({
        sessionId: 'tab-1', ref: 'e1', method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED' })
      expect(chrome.executeElementCalls).toBe(0)

      const first = await snapshotRef()
      const second = await snapshotRef()
      await expect(provider.execute({
        sessionId: 'tab-1', ref: first.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'obsolete_epoch' })

      chrome.missingBackendNodeIds.add(9)
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'node_gone' })
      chrome.missingBackendNodeIds.clear()

      chrome.elementConnected = false
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'detached' })
      chrome.elementConnected = true

      chrome.executeTargetFacts = { isElement: false, connected: true, mainDocument: true, nodeType: 3 }
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_TARGET_UNSUPPORTED', message: expect.stringContaining('nodeType=3') as unknown as string })
      chrome.executeTargetFacts = { isElement: true, connected: true, mainDocument: false, nodeType: 1 }
      await expect(provider.execute({
        sessionId: 'tab-1', ref: second.ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_TARGET_UNSUPPORTED', message: expect.stringContaining('main document') as unknown as string })
      expect(chrome.executeElementCalls).toBe(0)
      expect(chrome.calls.some(call => call.method === 'DOM.releaseObject')).toBe(true)
    })

    it('times out during resolution without dispatching, and times out during execution without retry', async () => {
      await provider.open({})
      const { ref } = await snapshotRef()

      chrome.hangResolveNode = true
      const startedResolve = Date.now()
      const resolveFailure = await provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, timeoutMs: 120,
      }).then(() => undefined, (error: unknown) => error as BrowserError)
      expect(resolveFailure).toMatchObject({ code: 'BROWSER_CDP_COMMAND_TIMEOUT', timeoutMs: 120, dispatchState: 'not_dispatched' })
      expect(Date.now() - startedResolve).toBeLessThan(1_500)
      expect(chrome.executeElementCalls).toBe(0)

      chrome.hangResolveNode = false
      chrome.executeElementHang = true
      const startedExecute = Date.now()
      const executeFailure = await provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, timeoutMs: 120,
      }).then(() => undefined, (error: unknown) => error as BrowserError)
      expect(executeFailure).toMatchObject({ code: 'BROWSER_CDP_COMMAND_TIMEOUT', timeoutMs: 120 })
      expect(executeFailure?.dispatchState).toBeUndefined()
      expect(Date.now() - startedExecute).toBeLessThan(1_500)
      expect(chrome.executeElementCalls).toBe(1)
      expect(chrome.calls.some(call => call.method === 'DOM.releaseObject')).toBe(true)
    })

    it('honors cancellation before dispatch and during execution without auto retry', async () => {
      await provider.open({})
      const { ref } = await snapshotRef()
      const beforeAbort = new AbortController()
      beforeAbort.abort(new Error('cancel before dispatch'))
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      }, beforeAbort.signal)).rejects.toThrow('cancel before dispatch')
      expect(chrome.executeElementCalls).toBe(0)

      chrome.executeElementHang = true
      const duringAbort = new AbortController()
      const pending = provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, timeoutMs: 5_000,
      }, duringAbort.signal)
      setTimeout(() => duringAbort.abort(new Error('cancel during execution')), 20)
      await expect(pending).rejects.toThrow('cancel during execution')
      expect(chrome.executeElementCalls).toBe(1)
    })

    it('detects navigation after the function body ran and invalidates old refs', async () => {
      await provider.open({})
      const { ref, epoch } = await snapshotRef()
      chrome.executeElementNavigateTo = 'https://example.com/next'

      const result = await provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })

      expect(result).toMatchObject({
        navigated: true, url: 'https://example.com/next',
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' },
      })
      expect(result.epoch).toBeGreaterThan(epoch)
      expect(chrome.executeElementCalls).toBe(1)
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF' })
      expect(chrome.executeElementCalls).toBe(1)
    })

    it('rejects mixed internal request shapes before touching the page', async () => {
      await provider.open({})
      const { ref } = await snapshotRef()
      const before = chrome.calls.length
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate',
      })).rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS' })
      await expect(provider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION, params: { expression: '1' },
      })).rejects.toMatchObject({ code: 'BROWSER_INVALID_PARAMS' })
      expect(chrome.calls.length).toBe(before)
    })

    it('interprets a ref only in its own session epoch, never in another tab', async () => {
      const first = await provider.open({})
      const second = await provider.open({})
      const firstSnapshot = await provider.observe({ kind: 'snapshot', sessionId: first.id })
      const secondSnapshot = await provider.observe({ kind: 'snapshot', sessionId: second.id })
      if (firstSnapshot.kind !== 'snapshot' || secondSnapshot.kind !== 'snapshot') throw new Error('expected snapshots')
      const firstRef = firstSnapshot.refs.find(target => target.anchor !== true)?.ref
      const secondRef = secondSnapshot.refs.find(target => target.anchor !== true)?.ref
      if (firstRef === undefined || secondRef === undefined) throw new Error('missing refs')
      expect(firstRef).not.toBe(secondRef)

      await expect(provider.execute({
        sessionId: second.id, ref: firstRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_STALE_REF', reason: 'obsolete_epoch' })
      expect(chrome.executeElementCalls).toBe(0)

      const result = await provider.execute({
        sessionId: second.id, ref: secondRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })
      expect(result).toMatchObject({
        sessionId: second.id,
        value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'element-ok' },
      })
      expect(chrome.executeElementCalls).toBe(1)
    })

    it('re-checks holder and epoch right before dispatch when a takeover lands mid-resolution', async () => {
      const localChrome = new FakeChrome()
      localChrome.axeNodes = PAGE_TREE
      const holderProvider = new ExecuteHolderProvider({ navigationTimeoutMs: 200 }, localChrome.transport())
      await holderProvider.open({})
      const snapshot = await holderProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const ref = snapshot.refs.find(target => target.role === 'button')?.ref
      if (ref === undefined) throw new Error('missing ref')
      localChrome.onCall = (method, params) => {
        if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('mainDocument')) {
          holderProvider.setControlHolder('tab-1', 'human')
        }
      }

      await expect(holderProvider.execute({
        sessionId: 'tab-1', ref, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_HUMAN_HOLDING' })
      expect(localChrome.executeElementCalls).toBe(0)

      holderProvider.setControlHolder('tab-1', 'agent')
      const second = await holderProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (second.kind !== 'snapshot') throw new Error('expected a snapshot')
      const secondRef = second.refs.find(target => target.role === 'button')?.ref
      if (secondRef === undefined) throw new Error('missing ref')
      localChrome.onCall = (method, params) => {
        if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('mainDocument')) {
          holderProvider.setControlHolder('tab-1', 'human')
          holderProvider.setControlHolder('tab-1', 'agent')
        }
      }
      await expect(holderProvider.execute({
        sessionId: 'tab-1', ref: secondRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
      expect(localChrome.executeElementCalls).toBe(0)
    })

    it('rejects a read-only heading anchor before any page command', async () => {
      await provider.open({})
      const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
      if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
      const anchorRef = snapshot.refs.find(target => target.anchor === true)?.ref
      if (anchorRef === undefined) throw new Error('fixture has no anchor ref')
      const before = chrome.calls.length

      await expect(provider.execute({
        sessionId: 'tab-1', ref: anchorRef, method: 'Runtime.evaluate', elementFunction: ELEMENT_FUNCTION,
      })).rejects.toMatchObject({
        code: 'BROWSER_READ_ONLY_ANCHOR',
        dispatchState: 'not_dispatched',
        message: expect.stringContaining('read-only text anchor') as unknown as string,
      })
      expect(chrome.calls.length).toBe(before)
      expect(chrome.executeElementCalls).toBe(0)
    })
  })

  it('runs a navigation command through the existing epoch path ([Page.navigate])', async () => {
    await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const epochBefore = snapshot.epoch
    const staleRef = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    const result = await provider.execute({
      sessionId: 'tab-1',
      method: 'Page.navigate',
      params: { url: 'https://other.example/' },
    })

    expect(result).toMatchObject({ kind: 'execute', method: 'Page.navigate', navigated: true })
    expect(result.epoch).toBeGreaterThan(epochBefore)
    await expect(provider.observe({ kind: 'screenshot', sessionId: 'tab-1', ref: staleRef }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('re-enables both console domains before reading and propagates the detached error', async () => {
    await provider.open({})
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('no connection was opened')

    chrome.detachError = 'No target available'
    await expect(provider.console({ sessionId: 'tab-1', limit: 10 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_DEBUGGER_DETACHED' }))
    const enablesBefore = chrome.calls.filter(call => call.method === 'Runtime.enable').length

    chrome.detachError = undefined
    emitCdp(socket, 'Runtime.consoleAPICalled', {
      type: 'log',
      timestamp: 1000_500,
      executionContextId: 1,
      args: [{ type: 'string', value: 'hello' }],
    })
    const result = await provider.console({ sessionId: 'tab-1', limit: 10 })

    expect(result).toMatchObject({ kind: 'console', replayTruncated: false })
    expect(result.entries.map(entry => entry.text)).toEqual(['hello'])
    expect(chrome.calls.filter(call => call.method === 'Runtime.enable').length).toBeGreaterThan(enablesBefore)
    expect(chrome.calls.filter(call => call.method === 'Log.enable').length).toBeGreaterThan(0)
  })

  it('scopes console / network to the current document and reports what it hid (report S5)', async () => {
    await provider.open({})
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('no connection was opened')

    emitCdp(socket, 'Runtime.consoleAPICalled', {
      type: 'log', timestamp: 1000_500, executionContextId: 1, args: [{ type: 'string', value: 'from-wikipedia' }],
    })
    emitCdp(socket, 'Network.requestWillBeSent', {
      requestId: 'wiki-1', request: { method: 'GET', url: 'https://wikipedia.org/' },
    })

    await provider.navigate({ sessionId: 'tab-1', url: 'https://httpbin.org/html' })
    emitCdp(socket, 'Runtime.consoleAPICalled', {
      type: 'log', timestamp: 2000_500, executionContextId: 2, args: [{ type: 'string', value: 'from-httpbin' }],
    })
    emitCdp(socket, 'Network.requestWillBeSent', {
      requestId: 'http-1', request: { method: 'GET', url: 'https://httpbin.org/html' },
    })

    const console = await provider.console({ sessionId: 'tab-1', limit: 50 })
    expect(console.entries.map(entry => entry.text)).toEqual(['from-httpbin'])
    expect(console.document).toBe(1)
    expect(console.earlierDocuments).toBe(1)

    const network = await provider.network({ kind: 'list', sessionId: 'tab-1' })
    expect(network.requests.map(entry => entry.requestId)).toEqual(['http-1'])
    expect(network.document).toBe(1)
    expect(network.earlierDocuments).toBe(1)

    const all = await provider.console({ sessionId: 'tab-1', limit: 50, allDocuments: true })
    expect(all.entries.map(entry => entry.text)).toEqual(['from-httpbin', 'from-wikipedia'])
    const allRequests = await provider.network({ kind: 'list', sessionId: 'tab-1', allDocuments: true })
    expect(allRequests.requests.map(entry => entry.requestId)).toEqual(['http-1', 'wiki-1'])
  })

  it('lists collected requests and fetches a body by the id from the events', async () => {
    await provider.open({})
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('no connection was opened')

    emitCdp(socket, 'Network.requestWillBeSent', {
      requestId: '37668.2',
      request: { method: 'GET', url: 'https://api.example.com/ping' },
    })
    emitCdp(socket, 'Network.responseReceived', {
      requestId: '37668.2',
      response: { url: 'https://api.example.com/ping', status: 200, mimeType: 'application/json' },
    })

    const listed = await provider.network({ kind: 'list', sessionId: 'tab-1' })
    expect(listed).toMatchObject({ kind: 'network', action: 'list' })
    expect(listed.requests).toEqual([
      expect.objectContaining({
        requestId: '37668.2',
        method: 'GET',
        url: 'https://api.example.com/ping',
        status: 200,
        mimeType: 'application/json',
      }),
    ])

    const body = await provider.network({ kind: 'body', sessionId: 'tab-1', requestId: '37668.2' })
    expect(body).toMatchObject({ kind: 'network', action: 'body', requestId: '37668.2', body: 'pong' })
    const call = chrome.calls.filter(entry => entry.method === 'Network.getResponseBody').at(-1)
    expect(call?.params).toEqual({ requestId: '37668.2' })
  })
})

describe('B2-b: webpage_navigate 走历史栈（back / forward / reload）', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('goes back through Page.getNavigationHistory + navigateToHistoryEntry (J4)', async () => {
    await provider.open({})
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await provider.navigate({ sessionId: 'tab-1', url: 'https://example.com/next' })
    chrome.history = {
      currentIndex: 1,
      entries: [{ id: 1, url: 'https://example.com/' }, { id: 2, url: 'https://example.com/next' }],
    }

    const before = chrome.calls.length
    const session = await provider.navigate({ sessionId: 'tab-1', history: 'back' })
    expect(session.url).toBe('https://example.com/')
    const methods = chrome.calls.slice(before).map(call => call.method)
    expect(methods).toContain('Page.getNavigationHistory')
    expect(methods).toContain('Page.navigateToHistoryEntry')
    expect(methods).not.toContain('Page.navigate')
    const entryCall = chrome.calls.find(call => call.method === 'Page.navigateToHistoryEntry')
    expect(entryCall?.params['entryId']).toBe(1)
  })

  it('refuses to go past either end of the history instead of silently no-op-ing (J4)', async () => {
    await provider.open({})
    await expect(provider.navigate({ sessionId: 'tab-1', history: 'back' })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_NAVIGATION_FAILED',
        message: expect.stringContaining('cannot go back'),
      }),
    )
    await expect(provider.navigate({ sessionId: 'tab-1', history: 'forward' })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_NAVIGATION_FAILED',
        message: expect.stringContaining('cannot go forward'),
      }),
    )
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.navigateToHistoryEntry')
  })

  it('reloads the current document without waiting for a url change', async () => {
    await provider.open({})

    const session = await provider.navigate({ sessionId: 'tab-1', history: 'reload' })
    expect(session.url).toBe('https://example.com/')
    expect(chrome.reloadCount).toBe(1)
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.getNavigationHistory')
  })

  it('rejects url and history together, and rejects neither (互斥 · 不猜)', async () => {
    await provider.open({})

    await expect(provider.navigate({ sessionId: 'tab-1', url: 'https://example.com/x', history: 'back' }))
      .rejects.toThrow(expect.objectContaining({
        code: 'BROWSER_PROTOCOL_ERROR',
        message: 'webpage_navigate needs exactly one of url or history (back / forward / reload)',
      }))
    await expect(provider.navigate({ sessionId: 'tab-1' })).rejects.toThrow(
      expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }),
    )
    expect(chrome.calls.map(call => call.method)).not.toContain('Page.navigate')
  })

  it('invalidates the refs of the session it navigated (与 url 跳转同口径)', async () => {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string
    chrome.page = { url: 'https://example.com/next', title: 'Next' }
    await provider.navigate({ sessionId: 'tab-1', url: 'https://example.com/next' })
    chrome.history = {
      currentIndex: 1,
      entries: [{ id: 1, url: 'https://example.com/' }, { id: 2, url: 'https://example.com/next' }],
    }

    await provider.navigate({ sessionId: 'tab-1', history: 'back' })
    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })
})

describe('P3: locate', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  async function firstRef(): Promise<{ ref: string; before: number }> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    return { ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string, before: chrome.calls.length }
  }

  it('resolves the ref, checks isConnected, then measures a fresh rect — in that order', async () => {
    const { ref, before } = await firstRef()

    const result = await provider.locate({ sessionId: 'tab-1', ref })
    expect(result).toEqual({
      kind: 'locate',
      sessionId: 'tab-1',
      epoch: 1,
      ref,
      x: 10,
      y: 20,
      width: 100,
      height: 40,
      centered: false,
      scrollRequested: false,
      inViewport: true,
    })

    expect(chrome.calls.slice(before).some(call => call.method === 'Accessibility.getPartialAXTree')).toBe(true)
    const trace = chrome.calls.slice(before).filter(call => call.method !== 'Accessibility.getPartialAXTree').map(call => call.method === 'Runtime.callFunctionOn'
      ? String(call.params['functionDeclaration'])
      : call.method)
    expect(trace[0]).toBe('DOM.resolveNode')
    expect(trace[1]).toContain('isConnected')
    expect(trace[2]).toContain('getBoundingClientRect')
    expect(trace[2]).not.toContain('scrollIntoView')
    expect(trace).toContain('DOM.releaseObject')
    expect(trace).not.toContain('Overlay.highlightNode')
  })

  it('scrolls the element to the centre only when scroll=true, and then reports centered=true', async () => {
    const { ref } = await firstRef()
    chrome.elementRect = { x: 590, y: 340, width: 100, height: 40 }

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.centered).toBe(true)
    expect(result.scrollRequested).toBe(true)

    const rectCall = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect')).at(-1)
    expect(String(rectCall?.params['functionDeclaration'])).toContain('scrollIntoView({ block: "center", inline: "center", behavior: "instant" })')
  })

  it('frameClickPoint 滚动外层 iframe 时同样显式传入 behavior: "instant"（AC-23）', async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = []
    const session = {
      connection: {
        send: async (method: string, params: Record<string, unknown> = {}) => {
          calls.push({ method, params })
          if (method === 'DOM.resolveNode') return { object: { objectId: 'owner-obj-1' } }
          if (method === 'Runtime.callFunctionOn') return { result: { value: undefined } }
          if (method === 'DOM.getBoxModel') return { model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } }
          if (method === 'Page.getLayoutMetrics') {
            return { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720 } }
          }
          if (method === 'DOM.releaseObject') return {}
          return {}
        },
      },
    } as unknown as Parameters<PageNodes['frameClickPoint']>[0]
    const nodes = new PageNodes({ commandTimeoutMs: 5_000 }, new StaleRefMetrics())
    const point = await nodes.frameClickPoint(session, {
      ref: 'e1',
      role: 'button',
      name: '展开',
      backendNodeId: 2,
      semanticKey: 'button:展开',
      frameId: 'frame-1',
      rootOwnerBackendNodeId: 99,
    }, 'inner-obj-1')
    expect(point).toEqual({ x: 10, y: 20, width: 100, height: 40 })
    const scrollCall = calls.find(call => call.method === 'Runtime.callFunctionOn')
    expect(String(scrollCall?.params['functionDeclaration'])).toContain(
      'scrollIntoView({ block: "center", inline: "center", behavior: "instant" })',
    )
  })

  it('reports scrollRequested=false without echo semantics when scroll is not requested', async () => {
    const { ref } = await firstRef()

    const result = await provider.locate({ sessionId: 'tab-1', ref })
    expect(result.scrollRequested).toBe(false)
    expect(result.centered).toBe(false)
  })

  it('re-measures a multi-frame smooth scroll (several outside frames) until centred, then reports the final box', async () => {
    const { ref } = await firstRef()
    chrome.elementRectSequence = [
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 590, y: 340, width: 100, height: 40 },
    ]

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.x).toBe(590)
    expect(result.y).toBe(340)
    expect(result.centered).toBe(true)
    expect(result.inViewport).toBe(true)

    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeGreaterThanOrEqual(3)
  })

  it('gives up re-measuring within a bounded budget and reports the centring as NOT achieved', async () => {
    const { ref } = await firstRef()
    chrome.elementRectSequence = [
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 5171, width: 100, height: 40 },
    ]

    const startedAt = Date.now()
    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    const elapsed = Date.now() - startedAt

    expect(result.y).toBe(5171)
    expect(result.centered).toBe(false)
    expect(result.inViewport).toBe(false)
    expect(elapsed).toBeLessThan(2000)

    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeLessThanOrEqual(6)
  })

  it('re-measures after a smooth scroll until the element is CENTRED, then reports the final box', async () => {
    const { ref } = await firstRef()
    chrome.elementRectSequence = [
      { x: 10, y: 5171, width: 100, height: 40 },
      { x: 10, y: 650, width: 100, height: 40 },
      { x: 590, y: 340, width: 100, height: 40 },
    ]

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.x).toBe(590)
    expect(result.y).toBe(340)
    expect(result.centered).toBe(true)
    expect(result.inViewport).toBe(true)

    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeGreaterThanOrEqual(3)
  })

  it('never claims centred from a merely-visible frame: budget may end NOT centred (诚实判据)', async () => {
    const { ref } = await firstRef()
    chrome.elementRectSequence = [
      { x: 10, y: 650, width: 100, height: 40 },
      { x: 10, y: 655, width: 100, height: 40 },
      { x: 10, y: 660, width: 100, height: 40 },
      { x: 10, y: 665, width: 100, height: 40 },
      { x: 10, y: 670, width: 100, height: 40 },
    ]

    const startedAt = Date.now()
    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    const elapsed = Date.now() - startedAt

    expect(result.centered).toBe(false)
    expect(result.inViewport).toBe(true)
    expect(elapsed).toBeLessThan(2000)
    const measureCalls = chrome.calls.filter(call =>
      call.method === 'Runtime.callFunctionOn'
      && String(call.params['functionDeclaration']).includes('getBoundingClientRect'))
    expect(measureCalls.length).toBeLessThanOrEqual(6)
  })

  it('reports centered=false when the viewport size cannot be measured (缺视口尺寸不许默认成功)', async () => {
    const { ref } = await firstRef()
    chrome.viewport = undefined

    const result = await provider.locate({ sessionId: 'tab-1', ref, scroll: true })
    expect(result.centered).toBe(false)
    expect(result.inViewport).toBeUndefined()
  })

  it('reports in_viewport=false when the element sits outside the current viewport', async () => {
    const { ref } = await firstRef()
    chrome.elementRect = { x: 10, y: 900, width: 100, height: 40 }

    const result = await provider.locate({ sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ centered: false, inViewport: false, y: 900 })
  })

  it('rejects click / scroll / locate on a zero-size viewport instead of faking success (最小化窗口)', async () => {
    const { ref } = await firstRef()
    chrome.viewport = { width: 0, height: 0 }

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_WINDOW_NOT_VISIBLE' }))
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_WINDOW_NOT_VISIBLE' }))
    await expect(provider.mutate({ kind: 'scroll', sessionId: 'tab-1', deltaX: 0, deltaY: -120 }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_WINDOW_NOT_VISIBLE' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('prepares a hidden (background-reloaded) tab before dispatching real click input (L2 · 2026-10-08)', async () => {
    chrome.canActivate = true
    chrome.visibilityState = 'hidden'
    chrome.visibilityAfterActivate = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    const originalHandle = chrome.handle.bind(chrome)
    const geometryVisibility: (string | undefined)[] = []
    vi.spyOn(chrome, 'handle').mockImplementation((socket, method, params) => {
      if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('scrollIntoView')) {
        geometryVisibility.push(chrome.visibilityState)
      }
      return originalHandle(socket, method, params)
    })
    const result = await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(result).toMatchObject({ action: 'click' })
    expect(chrome.activateCalls).toContain('tab-1')
    expect(geometryVisibility).toEqual(['visible'])
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('持票点击前以宿主前台为准，后台文档报告 visible 时也先激活目标', async () => {
    chrome.windowInputEnabled = true
    chrome.activeTargetId = 'tab-2'
    chrome.canActivate = true
    chrome.visibilityState = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()
    chrome.activateCalls.length = 0
    await provider.mutate({ kind: 'click', sessionId: 'tab-1', ref })
    expect(chrome.activateCalls).toEqual(['tab-1'])
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('测量命中后被切到后台时拒绝点击，不再次激活并复用旧落点', async () => {
    chrome.canActivate = true
    chrome.visibilityState = 'visible'
    chrome.visibilityAfterActivate = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()
    const originalHandle = chrome.handle.bind(chrome)
    vi.spyOn(chrome, 'handle').mockImplementation((socket, method, params) => {
      const result = originalHandle(socket, method, params)
      if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration']).includes('elementFromPoint')) {
        chrome.visibilityState = 'hidden'
      }
      return result
    })
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.activateCalls).toHaveLength(0)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('滚动预算结束后落点仍在视口外时拒绝真实点击，不能报告假成功', async () => {
    chrome.elementRect = { x: 434, y: 1048, width: 100, height: 40 }
    chrome.viewport = { width: 1087, height: 683 }
    const { ref } = await firstRef()
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('refuses to dispatch click into a tab that stays hidden after activation (L2 · 不派发输入)', async () => {
    chrome.canActivate = true
    chrome.visibilityState = 'hidden'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.activateCalls).toContain('tab-1')
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
  })

  it('激活期间人工接管保持原错误码，不投递输入', async () => {
    chrome.visibilityState = 'hidden'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...chrome.transport(),
      activateTarget: async () => { throw new BrowserError('人工接管', 'BROWSER_HUMAN_HOLDING') },
    })
    const { ref } = await firstRef()
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toEqual([])
  })

  it('已知隐藏后激活观察缺失不能误当可见，零输入副作用', async () => {
    chrome.visibilityState = 'hidden'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, {
      ...chrome.transport(),
      activateTarget: async () => { chrome.visibilityState = undefined },
    })
    const { ref } = await firstRef()
    await expect(provider.mutate({ kind: 'click', sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toEqual([])
  })

  it('covers press with the same prepare→dispatch gate, and skips it on visible tabs (L2)', async () => {
    chrome.canActivate = true
    chrome.visibilityState = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session1 = await provider.open({})
    const snapshot1 = await provider.observe({ kind: 'snapshot', sessionId: session1.id })
    if (snapshot1.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref1 = snapshot1.refs.find(target => target.anchor !== true)?.ref as string
    const pressed = await provider.mutate({ kind: 'press', sessionId: session1.id, ref: ref1, key: 'Enter' })
    expect(pressed).toMatchObject({ action: 'press' })
    expect(chrome.activateCalls).toEqual([])
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')).toHaveLength(2)

    chrome.visibilityState = 'hidden'
    chrome.visibilityAfterActivate = 'visible'
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session2 = await provider.open({})
    const snapshot2 = await provider.observe({ kind: 'snapshot', sessionId: session2.id })
    if (snapshot2.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref2 = snapshot2.refs.find(target => target.anchor !== true)?.ref as string
    const prepared = await provider.mutate({ kind: 'press', sessionId: session2.id, ref: ref2, key: 'Enter' })
    expect(prepared).toMatchObject({ action: 'press' })
    expect(chrome.activateCalls).toContain(session2.id)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')).toHaveLength(4)

    chrome.visibilityState = 'hidden'
    chrome.visibilityAfterActivate = undefined
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session3 = await provider.open({})
    const snapshot3 = await provider.observe({ kind: 'snapshot', sessionId: session3.id })
    if (snapshot3.kind !== 'snapshot') throw new Error('expected a snapshot')
    const ref3 = snapshot3.refs.find(target => target.anchor !== true)?.ref as string
    await expect(provider.mutate({ kind: 'press', sessionId: session3.id, ref: ref3, key: 'Enter' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_TAB_NOT_VISIBLE' }))
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')).toHaveLength(4)
  })

  it('reports BROWSER_STALE_REF when resolveNode says the node is gone', async () => {
    const { ref } = await firstRef()
    chrome.resolveNodeError = 'No node with given id found'

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('wait(ref) timeout reports the element state: hidden vs visible (项 2 · 2026-10-07)', async () => {
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, waitTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    const visible = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(visible.satisfied).toBe(false)
    expect(visible.refState).toBe('visible')

    chrome.elementRect = { x: 0, y: 0, width: 0, height: 0 }
    const hidden = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(hidden.satisfied).toBe(false)
    expect(hidden.refState).toBe('hidden')
  })

  it('wait(ref_state="hidden") succeeds when the element is hidden but still attached (项 2 补正 · 2026-10-08)', async () => {
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, waitTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    chrome.elementHidden = true
    const satisfied = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref, refState: 'hidden' })
    expect(satisfied.satisfied).toBe(true)
  })

  it('wait(ref_state="hidden") timeout distinguishes visible vs removed, and rejects a bare ref_state', async () => {
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, waitTimeoutMs: 200 }, chrome.transport())
    const { ref } = await firstRef()

    const visible = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref, refState: 'hidden' })
    expect(visible.satisfied).toBe(false)
    expect(visible.refState).toBe('visible')

    chrome.elementConnected = false
    const removed = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', ref, refState: 'hidden' })
    expect(removed.satisfied).toBe(false)
    expect(removed.refState).toBe('removed')

    await expect(provider.mutate({ kind: 'wait', sessionId: 'tab-1', refState: 'hidden' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('keeps BROWSER_DEBUGGER_DETACHED distinct from a stale ref', async () => {
    const { ref } = await firstRef()
    chrome.resolveNodeError = 'No target available'

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_DEBUGGER_DETACHED' }))
  })

  it('reports BROWSER_STALE_REF when isConnected is false ([V36]: resolveNode alone would miss this)', async () => {
    const { ref } = await firstRef()
    chrome.elementConnected = false

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF' }))
  })

  it('reports a zero-sized box as not visible instead of returning 0 coordinates', async () => {
    const { ref } = await firstRef()
    chrome.elementRect = { x: 0, y: 0, width: 0, height: 0 }

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_PROTOCOL_ERROR' }))
  })

  it('describes a locate zero-box failure as a read-only measurement with no page effect', async () => {
    const { ref } = await firstRef()
    chrome.elementRect = { x: 0, y: 0, width: 0, height: 0 }

    await expect(provider.locate({ sessionId: 'tab-1', ref }))
      .rejects.toThrow(/read-only measurement and NOTHING was changed/)
  })

  it('requires a snapshot first and fails stale refs before any command', async () => {
    await provider.open({})
    await expect(provider.locate({ sessionId: 'tab-1', ref: 'e1' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
    expect(chrome.calls.some(call => call.method === 'DOM.resolveNode')).toBe(false)
  })

  it('highlights through DOM.enable + Overlay.enable + highlightNode, never highlightRect', async () => {
    const { ref, before } = await firstRef()

    await provider.locate({ sessionId: 'tab-1', ref, highlight: true })

    const trace = chrome.calls.slice(before).map(call => call.method)
    const domAt = trace.indexOf('DOM.enable')
    const overlayAt = trace.indexOf('Overlay.enable')
    const highlightAt = trace.indexOf('Overlay.highlightNode')
    expect(domAt).toBeGreaterThanOrEqual(0)
    expect(overlayAt).toBeGreaterThan(domAt)
    expect(highlightAt).toBeGreaterThan(overlayAt)
    expect(trace).not.toContain('Overlay.highlightRect')
    const highlight = chrome.calls.slice(before).find(call => call.method === 'Overlay.highlightNode')
    expect(highlight?.params['objectId']).toBe('obj-1')
    expect(highlight?.params['highlightConfig']).toMatchObject({
      contentColor: { r: 250, g: 200, b: 60, a: 0.5 },
      borderColor: { r: 220, g: 120, b: 0, a: 1 },
    })
  })

  it('clears its own highlight on a later locate without highlight, and never unprompted', async () => {
    const { ref } = await firstRef()
    await provider.locate({ sessionId: 'tab-1', ref, highlight: true })
    await provider.locate({ sessionId: 'tab-1', ref })
    expect(chrome.calls.some(call => call.method === 'Overlay.hideHighlight')).toBe(true)

    const fresh = new FakeChrome()
    fresh.axeNodes = PAGE_TREE
    const freshProvider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, fresh.transport())
    await freshProvider.open({})
    const snapshot = await freshProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    await freshProvider.locate({ sessionId: 'tab-1', ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string })
    expect(fresh.calls.some(call => call.method === 'Overlay.hideHighlight')).toBe(false)
  })
})

describe('§6.5 控制权（人工接管按钮）', () => {
  class HolderProvider extends CdpBrowserProvider {
    setControlHolder(sessionId: string, holder: BrowserHolder): void {
      this.setHolder(sessionId, holder)
    }

    setDevToolsTakeover(sessionId: string, active: boolean): void {
      this.setTakeover(sessionId, active)
    }
  }

  let chrome: FakeChrome
  let provider: HolderProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new HolderProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  async function openWithRef(): Promise<{ sessionId: string; ref: string }> {
    const session = await provider.open({})
    const snapshot = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    return { sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }
  }

  it('人工交还后标注截图先要求完整观察，不发截图命令', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    const mark = chrome.calls.length
    await expect(provider.observe({ kind: 'screenshot', sessionId, marks: true }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))
    expect(chrome.calls.slice(mark).some(call => call.method === 'Page.captureScreenshot')).toBe(false)
  })

  it('切到 human 后写族全被拒（BROWSER_HUMAN_HOLDING），且一条 CDP 命令都没派发（J5）', async () => {
    const { sessionId, ref } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    const mark = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.navigate({ sessionId, url: 'https://example.com/other' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.execute({ sessionId, method: 'Runtime.evaluate', params: { expression: '1' } }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.tabs({ kind: 'activate', sessionId }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.tabs({ kind: 'close', sessionId }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.close(sessionId))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    await expect(provider.scriptDownload(sessionId, new AbortController().signal))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))

    expect(chrome.calls.slice(mark)).toEqual([])
  })

  it('human 期间读型操作照常放行 —— 让渡是「停手 + 重新观察」，不是断连', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')

    const during = await provider.observe({ kind: 'snapshot', sessionId })
    expect(during.kind).toBe('snapshot')
    await expect(provider.tabs({ kind: 'list' })).resolves.toMatchObject({ action: 'list' })
  })
  it('输入投影等待期间接管，恢复执行也不得投递按键', async () => {
    const transport = chrome.transport()
    transport.projectTyping = async () => { provider.setControlHolder('tab-1', 'human') }
    provider = new HolderProvider({ navigationTimeoutMs: 200 }, transport)
    const { sessionId, ref } = await openWithRef()
    const mark = chrome.calls.length
    await expect(provider.mutate({ kind: 'press', sessionId, ref, key: 'Enter' }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    expect(chrome.calls.slice(mark).some(call => call.method === 'Input.dispatchKeyEvent')).toBe(false)
  })

  it('交还后恢复可写，但接管前的 ref 一律失效 —— 必须重拍快照（J6）', async () => {
    const { sessionId, ref } = await openWithRef()

    provider.setControlHolder(sessionId, 'human')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    const during = await provider.observe({ kind: 'snapshot', sessionId })
    if (during.kind !== 'snapshot') throw new Error('expected a snapshot')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)
    await provider.observe({ kind: 'snapshot', sessionId, region: { viewport: true } })
    expect(provider.needsReobserve(sessionId)).toBe(true)
    provider.setControlHolder(sessionId, 'human')
    expect(provider.needsReobserve(sessionId)).toBe(true)
    await provider.observe({ kind: 'snapshot', sessionId })
    expect(provider.needsReobserve(sessionId)).toBe(true)
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    await expect(provider.mutate({ kind: 'click', sessionId, ref: during.refs.find(target => target.anchor !== true)?.ref as string }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_SNAPSHOT_REQUIRED' }))

    const fresh = await provider.observe({ kind: 'snapshot', sessionId })
    if (fresh.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    await expect(provider.mutate({ kind: 'click', sessionId, ref: fresh.refs.find(target => target.anchor !== true)?.ref as string }))
      .resolves.toMatchObject({ action: 'click' })

    provider.setControlHolder(sessionId, 'human')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    await provider.observe({ kind: 'snapshot', sessionId })
    expect(provider.needsReobserve(sessionId)).toBe(false)
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)
  })

  it('控制权在全页快照返回前再次切换时，旧快照不能清掉新交还标记', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    const observation = (provider as unknown as { observation: PageObservation }).observation
    const originalSnapshot = observation.snapshot.bind(observation)
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let releaseSnapshot!: () => void
    const delayed = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const snapshotSpy = vi.spyOn(observation, 'snapshot').mockImplementation(async (...args) => {
      const result = await originalSnapshot(...args)
      markStarted()
      await delayed
      return result
    })

    const inFlight = provider.observe({ kind: 'snapshot', sessionId })
    await started
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    releaseSnapshot()
    await inFlight
    expect(provider.needsReobserve(sessionId)).toBe(true)

    snapshotSpy.mockRestore()
    await provider.observe({ kind: 'snapshot', sessionId })
    expect(provider.needsReobserve(sessionId)).toBe(false)
  })

  it('内部恢复旧 ref 也不能绕过交还观察门禁；输入事件保持为零', async () => {
    const { sessionId, ref } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    const restored = await provider.revalidate({ sessionId, refs: [ref] })
    expect(restored.restored.map(entry => entry.ref)).toContain(ref)
    const mark = chrome.calls.length
    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
    await expect(provider.execute({ sessionId, method: 'Runtime.evaluate', params: { expression: '1' } }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED' })
    expect(chrome.calls.slice(mark)).toEqual([])
    expect(provider.needsReobserve(sessionId)).toBe(true)
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    const again = await provider.revalidate({ sessionId, refs: [ref] })
    expect(again.failed).toEqual([{ ref, reason: 'document_identity_unknown' }])
  })

  it('接管只作废本会话 —— 别的会话照常可写（不误伤）', async () => {
    const first = await openWithRef()
    const second = await openWithRef()

    provider.setControlHolder(first.sessionId, 'human')

    await expect(provider.mutate({ kind: 'click', sessionId: second.sessionId, ref: second.ref }))
      .resolves.toMatchObject({ action: 'click' })
    await expect(provider.mutate({ kind: 'click', sessionId: first.sessionId, ref: first.ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
  })

  it('「开着 DevTools」那条（takeover）不拒写 —— 两条线不合并（防回归）', async () => {
    const { sessionId, ref } = await openWithRef()

    provider.setDevToolsTakeover(sessionId, true)

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('会话关掉后，它的接管窗口与簿记一起清掉（不留悬账）', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    await expect(provider.close(sessionId)).rejects.toThrow(expect.objectContaining({ code: 'BROWSER_HUMAN_HOLDING' }))
    provider.setControlHolder(sessionId, 'agent')
    await provider.close(sessionId)

    expect(() => { provider.setControlHolder(sessionId, 'agent') }).not.toThrow()
  })

  it('交还后 navigate 拒写携带 dispatchState=not_dispatched，且不派发 CDP 命令', async () => {
    const { sessionId } = await openWithRef()
    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    const mark = chrome.calls.length
    await expect(provider.navigate({ sessionId, url: 'https://example.com/next' }))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })
    expect(chrome.calls.slice(mark)).toEqual([])
  })

  it('PTC 批次内完成交还全页观察后，同批次写入被 BROWSER_OBSERVATION_UNREVIEWED 拦截，读操作放行，跨批次自动放行', async () => {
    const { sessionId } = await openWithRef()
    const batch1 = Symbol('ptc-batch-1')
    const batch2 = Symbol('ptc-batch-2')

    await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch1)
    await expect(provider.navigate({ sessionId, url: 'https://example.com/ok' }, undefined, batch1))
      .resolves.toMatchObject({ id: sessionId })

    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    expect(provider.needsReobserve(sessionId)).toBe(true)

    const fresh = await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch1)
    if (fresh.kind !== 'snapshot') throw new Error('expected a snapshot')
    const freshRef = fresh.refs.find(target => target.anchor !== true)?.ref as string
    expect(provider.needsReobserve(sessionId)).toBe(false)

    const mark = chrome.calls.length
    await expect(provider.navigate({ sessionId, url: 'https://example.com/blocked' }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })
    await expect(provider.mutate({ kind: 'click', sessionId, ref: freshRef }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })
    await expect(provider.execute({ sessionId, method: 'Runtime.evaluate', params: { expression: '1' } }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })
    expect(chrome.calls.slice(mark)).toEqual([])

    const again = await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch1)
    if (again.kind !== 'snapshot') throw new Error('expected a snapshot')
    const againRef = again.refs.find(target => target.anchor !== true)?.ref as string
    await expect(provider.navigate({ sessionId, url: 'https://example.com/still-blocked' }, undefined, batch1))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })

    await expect(provider.mutate({ kind: 'click', sessionId, ref: againRef }, undefined, batch2))
      .resolves.toMatchObject({ action: 'click' })
    await expect(provider.navigate({ sessionId, url: 'https://example.com/after-review' }, undefined, batch1))
      .resolves.toMatchObject({ id: sessionId })
  })

  it('人工再次接管重置 reobserveBarrierToken，普通直调清除 needsReobserve 不立屏障', async () => {
    const { sessionId } = await openWithRef()
    const batch = Symbol('ptc-batch')

    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    await provider.observe({ kind: 'snapshot', sessionId }, undefined, batch)
    await expect(provider.navigate({ sessionId, url: 'https://example.com/blocked' }, undefined, batch))
      .rejects.toMatchObject({ code: 'BROWSER_OBSERVATION_UNREVIEWED', dispatchState: 'not_dispatched' })

    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')
    await expect(provider.navigate({ sessionId, url: 'https://example.com/after-handback' }, undefined, batch))
      .rejects.toMatchObject({ code: 'BROWSER_SNAPSHOT_REQUIRED', dispatchState: 'not_dispatched' })

    const direct = await provider.observe({ kind: 'snapshot', sessionId })
    if (direct.kind !== 'snapshot') throw new Error('expected a snapshot')
    expect(provider.needsReobserve(sessionId)).toBe(false)
    await expect(provider.navigate({ sessionId, url: 'https://example.com/direct-ok' }))
      .resolves.toMatchObject({ id: sessionId })
    await expect(provider.navigate({ sessionId, url: 'https://example.com/batch-ok' }, undefined, batch))
      .resolves.toMatchObject({ id: sessionId })
  })
})

describe('§6.2 决策时通知（P2）+ D-5 + D-19', () => {
  class DirtyProvider extends CdpBrowserProvider {
    setControlHolder(sessionId: string, holder: BrowserHolder): void {
      this.setHolder(sessionId, holder)
    }

    setDevToolsTakeover(sessionId: string, active: boolean): void {
      this.setTakeover(sessionId, active)
    }

    documentRecord(sessionId: string): { owner: string; at: number; applied: unknown } | undefined {
      return this.stateRegistry.get(sessionId, PAGE_DOCUMENT_STATE_KEY)
    }
  }

  let chrome: FakeChrome
  let provider: DirtyProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new DirtyProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  function socket(): FakeSocket {
    const found = chrome.sockets[0]
    if (found === undefined) throw new Error('no connection was opened')
    return found
  }

  function emitOpenNavigation(url: string): void {
    emitCdp(socket(), 'Page.frameNavigated', { frame: { id: 'frame-1', loaderId: 'loader-1', url } })
  }

  async function fullSnapshot(sessionId: string): Promise<BrowserSnapshot> {
    const observed = await provider.observe({ kind: 'snapshot', sessionId })
    if (observed.kind !== 'snapshot') throw new Error('expected a snapshot')
    return observed
  }

  async function openWithRef(): Promise<{ sessionId: string; ref: string }> {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    return { sessionId: session.id, ref: snapshot.refs.find(target => target.anchor !== true)?.ref as string }
  }

  it('全页快照回执带上「页面在模型之外变过」，并把锚点前移（下一次就干净了）', async () => {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)

    const first = await fullSnapshot(session.id)
    expect(first.pageChanged).toBeUndefined()

    chrome.page = { url: 'https://example.com/report', title: 'Report' }
    emitCdp(socket(), 'Page.frameNavigated', {
      frame: { id: 'frame-1', loaderId: 'loader-2', url: 'https://example.com/report' },
    })

    const second = await fullSnapshot(session.id)
    expect(second.pageChanged).toMatchObject({
      navigated: 1,
      withinDocument: 0,
      route: { from: 'https://example.com/', to: 'https://example.com/report' },
    })
    expect(second.pageChanged).not.toHaveProperty('takeoverWindow')

    const third = await fullSnapshot(session.id)
    expect(third.pageChanged).toBeUndefined()
  })

  it('mutate 回执也带（人工的操作落在两轮之间时，模型下一轮往往是 click 而不是 snapshot）', async () => {
    const { sessionId, ref } = await openWithRef()

    emitCdp(socket(), 'Page.navigatedWithinDocument', {
      frameId: 'frame-1',
      url: 'https://example.com/#/inbox',
    })

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result.navigated).toBe(false)
    expect(result.pageChanged).toMatchObject({
      navigated: 0,
      withinDocument: 1,
      route: { to: 'https://example.com/#/inbox' },
    })
  })

  it('自己动作引发的导航不报成「页面在模型之外变过」—— 那条已由 navigated 报过（§6.3 去重）', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.navigateOnClick = true

    const result = await provider.mutate({ kind: 'click', sessionId, ref })

    expect(result.navigated).toBe(true)
    expect(result.pageChanged).toBeUndefined()
  })

  it('③ 文档变化写进 TargetStateRegistry，让「谁 / 何时」真的可报', async () => {
    const { sessionId } = await openWithRef()

    chrome.page = { url: 'https://example.com/other', title: 'Other' }
    emitCdp(socket(), 'Page.frameNavigated', {
      frame: { id: 'frame-1', loaderId: 'loader-2', url: 'https://example.com/other' },
    })

    const record = provider.documentRecord(sessionId)
    expect(record).toBeDefined()
    expect(record?.owner).toBe('human')
    expect(record?.at).toBeGreaterThan(0)
    expect(record?.applied).toMatchObject({ navigated: 1 })
  })

  it('D-19：同 host+path 只换了 query（遥测令牌抖动）不作废纪元、不拦动作，只如实标脏', async () => {
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=AAA', title: 'cat - Google' }
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=BBB', title: 'cat - Google' }

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result).toMatchObject({ navigated: false, epoch: snapshot.epoch })
    expect(result.pageChanged?.addressDrift).toBe(1)

    await expect(provider.mutate({ kind: 'click', sessionId: session.id, ref }))
      .resolves.toMatchObject({ action: 'click' })
  })

  it('自己点击引发的「仅 query 变」软导航归因给这次点击，不报成「页面在本会话之外变过」', async () => {
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=AAA', title: 'cat - Google' }
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.withinDocumentOnClick = 'https://www.google.com/search?q=cat&sxsrf=BBB'

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result.navigated).toBe(false)
    expect(result.pageChanged).toBeUndefined()

    expect(result.url).toBe('https://www.google.com/search?q=cat&sxsrf=BBB')
    expect(result.epoch).toBe(snapshot.epoch)
  })

  it('反向验证：地址变了但它**没进过事件流**时，轮询路径照旧如实标脏（兜底那一档还在）', async () => {
    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=AAA', title: 'cat - Google' }
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const snapshot = await fullSnapshot(session.id)
    const ref = snapshot.refs.find(target => target.anchor !== true)?.ref as string

    chrome.page = { url: 'https://www.google.com/search?q=cat&sxsrf=BBB', title: 'cat - Google' }

    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref })
    expect(result.pageChanged).toMatchObject({
      navigated: 0,
      withinDocument: 0,
      addressDrift: 1,
      route: {
        from: 'https://www.google.com/search?q=cat&sxsrf=AAA',
        to: 'https://www.google.com/search?q=cat&sxsrf=BBB',
      },
    })
  })

  it('同一次外部软导航不会在两个桶里各记一笔（事件线报过 → 轮询线不重复记）', async () => {
    const { sessionId, ref } = await openWithRef()

    chrome.page = { url: 'https://example.com/#/inbox', title: 'Example' }
    emitCdp(socket(), 'Page.navigatedWithinDocument', {
      frameId: 'frame-1',
      url: 'https://example.com/#/inbox',
    })

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result.pageChanged?.withinDocument).toBe(1)
    expect(result.pageChanged?.addressDrift).toBeUndefined()
  })

  it('D-19 反向验证：path 真的换了照旧作废 + 抛 stale_document（放宽只针对 query/hash）', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.page = { url: 'https://example.com/other', title: 'Other' }

    await expect(provider.mutate({ kind: 'click', sessionId, ref }))
      .rejects.toThrow(expect.objectContaining({ code: 'BROWSER_STALE_REF', reason: 'stale_document' }))
  })

  it('takeoverWindow：人按了接管 → 下一次回执报出来；交还本身不记', async () => {
    const { sessionId } = await openWithRef()

    provider.setControlHolder(sessionId, 'human')
    provider.setControlHolder(sessionId, 'agent')

    const snapshot = await fullSnapshot(sessionId)
    expect(snapshot.pageChanged).toMatchObject({ takeoverWindow: 1, navigated: 0, withinDocument: 0 })
  })

  it('takeoverWindow：DevTools 被打开也算一次窗口（两条来源都进同一个桶）', async () => {
    const { sessionId } = await openWithRef()
    provider.setDevToolsTakeover(sessionId, true)

    const snapshot = await fullSnapshot(sessionId)
    expect(snapshot.pageChanged).toMatchObject({ takeoverWindow: 1 })
  })

  it('D-5：区域快照复用旧号换了指针 → 回执带 reboundRefs，且 epoch 不动（只报不作废）', async () => {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    const full = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (full.kind !== 'snapshot') throw new Error('expected a snapshot')
    const submit = full.refs.find(entry => entry.name === 'Submit')
    if (submit === undefined) throw new Error('expected a Submit ref')

    chrome.axeNodes = PAGE_TREE.map(node =>
      node.backendDOMNodeId === 9 ? { ...node, backendDOMNodeId: 99 } : node)
    chrome.layoutBoxes = [
      { backendNodeId: 7, bounds: [0, 0, 200, 40] },
      { backendNodeId: 8, bounds: [0, 50, 200, 30] },
      { backendNodeId: 99, bounds: [0, 90, 200, 30] },
    ]

    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: session.id,
      region: { viewport: true },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')

    expect(regional.epoch).toBe(full.epoch)
    expect(regional.reboundRefs).toEqual([{ ref: submit.ref, role: 'button', name: 'Submit' }])
    expect(regional.refs.find(entry => entry.name === 'Email')).toBeDefined()
  })

  it('D-5 反向验证：同一个节点被区域快照再次覆盖时**不报** rebound（别把重观察说成改绑）', async () => {
    const session = await provider.open({})
    emitOpenNavigation(chrome.page.url)
    await provider.observe({ kind: 'snapshot', sessionId: session.id })

    const regional = await provider.observe({
      kind: 'snapshot',
      sessionId: session.id,
      region: { viewport: true },
    })
    if (regional.kind !== 'snapshot') throw new Error('expected a snapshot')

    expect(regional.reboundRefs).toBeUndefined()
  })
})

describe('CdpBrowserProvider 窗口输入权（并发网页操作方案 §4）', () => {
  let chrome: FakeChrome
  let provider: AdoptableProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    chrome.windowInputEnabled = true
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  async function openWithRef(target: AdoptableProvider = provider): Promise<{ sessionId: string; ref: string }> {
    const session = await target.open({})
    const snapshot = await target.observe({ kind: 'snapshot', sessionId: session.id })
    if (snapshot.kind !== 'snapshot') throw new Error('expected a snapshot')
    const first = snapshot.refs.find(item => item.anchor !== true)
    if (first === undefined) throw new Error('快照里一个可操作 ref 都没有')
    return { sessionId: session.id, ref: first.ref }
  }

  function grant(requestId: string, ticketId: string, tabId: string): void {
    const entry = chrome.windowInputPending.find(item => item.requestId === requestId)
    if (entry === undefined) throw new Error(`没有挂起的输入权申请：${requestId}`)
    entry.resolve({
      ticketId,
      requestId,
      tabId,
      epoch: 1,
      controlEpoch: 0,
      selectEpoch: 0,
      acquiredAt: Date.now(),
    })
  }

  it('click：临界区内 Input.* 带票，结束即清票并释放票据', async () => {
    const { sessionId, ref } = await openWithRef()

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result).toMatchObject({ action: 'click' })

    expect(chrome.windowInputAcquires.map(entry => entry.tabId)).toEqual(['', sessionId])
    const ticket = chrome.windowInputGranted.at(-1)
    expect(ticket?.requestId).toBe(`wi-${sessionId}-2`)
    const presses = chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent')
    expect(presses).toHaveLength(2)
    expect(presses.every(call => call.ticket?.ticketId === ticket?.ticketId)).toBe(true)
    expect(chrome.calls.at(-1)?.ticket).toBeUndefined()
    expect(chrome.windowInputReleases).toEqual(['ticket-1', 'ticket-2'])
  })

  it('click：派发前同步双帧，等帧带票且先于解析、测量和鼠标事件（双窗口漏点击候选）', async () => {
    const { sessionId, ref } = await openWithRef()
    const before = chrome.calls.length

    await provider.mutate({ kind: 'click', sessionId, ref })

    const trace = chrome.calls.slice(before)
    const frames = trace.filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('requestAnimationFrame'))
    expect(frames).toHaveLength(1)
    expect(frames[0]?.ticket?.ticketId).toBe(chrome.windowInputGranted.at(-1)?.ticketId)
    const frameIndex = trace.indexOf(frames[0]!)
    const measureIndex = trace.findIndex(call => call.method === 'DOM.resolveNode' || call.method === 'DOM.getBoxModel')
    const pressIndex = trace.findIndex(call => call.method === 'Input.dispatchMouseEvent')
    expect(measureIndex).toBeGreaterThan(frameIndex)
    expect(pressIndex).toBeGreaterThan(frameIndex)
    const waitSegment = trace.slice(frameIndex, measureIndex)
    expect(waitSegment.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
  })

  it('click：页面没确认输入帧时在派发前拒绝，零鼠标副作用', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.inputFrameReady = false
    const before = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId, ref })).rejects.toThrow(
      expect.objectContaining({
        code: 'BROWSER_PROTOCOL_ERROR',
        message: expect.stringContaining('did not confirm input frame readiness') as unknown as string,
      }),
    )
    expect(chrome.calls.slice(before).filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(0)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })


  it('等帧期间取消：原信号透传到底层等待，零输入副作用，票据仍归还', async () => {
    const { sessionId, ref } = await openWithRef()
    const controller = new AbortController()
    chrome.hangInputFrames = true
    let fired = false
    chrome.onCall = (method: string, params: Record<string, unknown>): void => {
      if (fired || method !== 'Runtime.evaluate') return
      if (!String(params['expression']).includes('requestAnimationFrame')) return
      fired = true
      controller.abort()
    }
    const before = chrome.calls.length

    await expect(provider.mutate({ kind: 'click', sessionId, ref }, controller.signal)).rejects.toThrow()
    expect(fired).toBe(true)
    expect(chrome.calls.slice(before).filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('等帧不落定：按原调用的命令预算收手，零鼠标副作用，actionSent=false', async () => {
    provider = new AdoptableProvider({ navigationTimeoutMs: 200, commandTimeoutMs: 200 }, chrome.transport())
    const { sessionId, ref } = await openWithRef()
    chrome.hangInputFrames = true
    const before = chrome.calls.length
    const started = Date.now()

    await expect(provider.mutate({ kind: 'click', sessionId, ref })).rejects.toMatchObject({
      code: 'BROWSER_CDP_COMMAND_TIMEOUT',
      actionSent: 'false',
      message: expect.stringMatching(/within 200 ms/),
    })
    expect(Date.now() - started).toBeLessThan(3_000)
    const frames = chrome.calls.slice(before).filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('requestAnimationFrame'))
    expect(frames).toHaveLength(1)
    expect(String(frames[0]?.params['expression'])).toContain('setTimeout')
    expect(String(frames[0]?.params['expression'])).toContain('document.hidden')
    expect(chrome.calls.slice(before).filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('没有窗口输入权（外部 Chrome）时不加等帧往返', async () => {
    chrome.windowInputEnabled = false
    const plain = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const { sessionId, ref } = await openWithRef(plain)
    const before = chrome.calls.length

    await plain.mutate({ kind: 'click', sessionId, ref })

    const frames = chrome.calls.slice(before).filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('requestAnimationFrame'))
    expect(frames).toHaveLength(0)
  })

  it('press：keyDown/keyUp 在同一张票的临界区内派发', async () => {
    const { sessionId, ref } = await openWithRef()

    await provider.mutate({ kind: 'press', sessionId, ref, key: 'Enter' })

    const keys = chrome.calls.filter(call => call.method === 'Input.dispatchKeyEvent')
    expect(keys.map(call => call.params['type'])).toEqual(['keyDown', 'keyUp'])
    expect(keys.every(call => call.ticket?.ticketId === chrome.windowInputGranted.at(-1)?.ticketId)).toBe(true)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('fill：Input.insertText 带票（富文本输入路径）', async () => {
    chrome.fillEditable = true
    const { sessionId, ref } = await openWithRef()

    await provider.mutate({ kind: 'fill', sessionId, ref, value: 'hello' })

    const inserts = chrome.calls.filter(call => call.method === 'Input.insertText')
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.ticket?.ticketId).toBe(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('scroll：后台标签先带票激活，activateTarget 收到同一张票', async () => {
    chrome.canActivate = true
    chrome.activeTargetId = 'other-tab'
    const activatedTickets: (CdpWindowTicket | undefined)[] = []
    const activating: CdpTransport = {
      ...chrome.transport(),
      activateTarget: (targetId: string, _signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void> => {
        chrome.activateCalls.push(targetId)
        activatedTickets.push(ticket)
        return Promise.resolve()
      },
    }
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, activating)
    const { sessionId } = await openWithRef()

    await provider.mutate({ kind: 'scroll', sessionId, deltaY: 120 })

    expect(chrome.activateCalls).toContain(sessionId)
    expect(activatedTickets.at(-1)).toMatchObject({ tabId: sessionId })
  })

  it('tabs(activate)：agent 引起的前台变更同样走输入权，带票激活', async () => {
    chrome.canActivate = true
    const activatedTickets: (CdpWindowTicket | undefined)[] = []
    const activating: CdpTransport = {
      ...chrome.transport(),
      activateTarget: (targetId: string, _signal?: AbortSignal, ticket?: CdpWindowTicket): Promise<void> => {
        chrome.activateCalls.push(targetId)
        activatedTickets.push(ticket)
        return Promise.resolve()
      },
    }
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, activating)
    const { sessionId } = await openWithRef()

    await provider.tabs({ kind: 'activate', sessionId })

    expect(chrome.activateCalls).toEqual([sessionId])
    expect(activatedTickets.at(-1)).toMatchObject({ tabId: sessionId })
  })

  it('locate：scroll=false 纯读不申请输入权；scroll=true 才申请', async () => {
    const { sessionId, ref } = await openWithRef()
    const before = chrome.windowInputAcquires.length

    await provider.locate({ sessionId, ref })
    expect(chrome.windowInputAcquires).toHaveLength(before)

    await provider.locate({ sessionId, ref, scroll: true })
    expect(chrome.windowInputAcquires).toHaveLength(before + 1)
    expect(chrome.windowInputAcquires.at(-1)?.tabId).toBe(sessionId)
  })

  it('open 的展示段：取到票时随建标签命令下发，用完即还', async () => {
    const session = await provider.open({})

    expect(chrome.windowInputAcquires[0]).toMatchObject({ tabId: '', requestId: 'wi-window-1' })
    expect(chrome.newTabTickets[0]?.ticketId).toBe('ticket-1')
    expect(chrome.windowInputReleases).toContain('ticket-1')
    expect(session).toMatchObject({ id: 'tab-1' })
  })

  it('open 的展示段排队超时：不阻止建标签（宿主按无票自动展示排队）', async () => {
    chrome.windowInputGrantsTicket = false

    const session = await provider.open({ url: 'https://example.com/' })

    expect(session).toMatchObject({ id: 'tab-1' })
    expect(chrome.windowInputAcquires.map(entry => entry.tabId)).toEqual([''])
    expect(chrome.newTabTickets).toEqual([undefined])
  })

  it('人工持有前台（如用户自开标签页）时，open 不降级无票建标签，抛 BROWSER_WINDOW_HUMAN_FOREGROUND', async () => {
    chrome.windowInputHumanForeground = true

    await expect(provider.open({ url: 'https://example.com/' })).rejects.toMatchObject({
      code: 'BROWSER_WINDOW_HUMAN_FOREGROUND',
    })
    expect(chrome.windowInputAcquires.map(entry => entry.tabId)).toEqual([''])
    expect(chrome.newTabTickets).toEqual([])
  })

  it('脚本带 signal 时，人工前台拒绝绝不切走人工前台（无票建标签计数为空）', async () => {
    const foregroundSwitches: string[] = []
    const connection = {
      onClose: () => () => {},
      on: () => () => {},
      setWindowTicket() {},
      close() {},
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method === 'Runtime.evaluate') {
          const expression = String(params?.expression ?? '')
          if (expression.includes('readyState')) return { result: { value: true } }
          return { result: { value: { url: 'about:blank', title: '' } } }
        }
        return {}
      },
    }
    const transport = {
      async version() { return { browser: 'fake', webSocketDebuggerUrl: 'fake' } },
      async list() { return [] },
      async newTab(url: string, _signal?: unknown, ticket?: unknown) {
        if (ticket === undefined) foregroundSwitches.push(url)
        throw new Error('STOP_AFTER_CREATE')
      },
      async closeTarget() {},
      async connect() { return connection },
      windowInput: {
        async acquire(request: { onForegroundWait?: (waiting: boolean) => void }) {
          request.onForegroundWait?.(true)
          throw new BrowserError('human foreground', 'BROWSER_WINDOW_HUMAN_FOREGROUND')
        },
        async release() {},
        async cancel() { return { status: 'cancelled', stage: 'queued' } },
        async resolveBlocked() { return true },
        async onRevoked() { return () => {} },
      },
    }
    const controller = new AbortController()
    scriptInput.set(controller.signal, () => {})
    const local = new AdoptableProvider({ navigationTimeoutMs: 200 }, transport as unknown as CdpTransport)

    await expect(local.open({ url: 'https://example.com/' }, controller.signal)).rejects.toMatchObject({
      code: 'BROWSER_WINDOW_HUMAN_FOREGROUND',
    })
    expect(foregroundSwitches).toEqual([])
  })

  it('排队超时回执明确「等待输入权阶段、动作未派发、候补已移除」，且零输入副作用', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputGrantsTicket = false

    let caught: unknown
    try {
      await provider.mutate({ kind: 'click', sessionId, ref })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'BROWSER_WINDOW_INPUT_TIMEOUT' })
    expect((caught as Error).message).toMatch(/waiting for window input rights/)
    expect((caught as Error).message).toMatch(/removed from the window queue/)
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).toEqual(['ticket-1'])
  })

  it('宿主迟迟不颁票：provider 按 budgetMs 等，不自己提前超时', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputDeferredAcquire = true

    const pending = provider.mutate({ kind: 'click', sessionId, ref })
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(1))
    expect(chrome.windowInputAcquires.at(-1)).toMatchObject({ tabId: sessionId, budgetMs: 15_000 })

    grant(`wi-${sessionId}-2`, 'ticket-late', sessionId)
    await expect(pending).resolves.toMatchObject({ action: 'click' })
    expect(chrome.windowInputReleases).toContain('ticket-late')
  })

  it('输入权预算可配置：inputQueueBudgetMs 原样传给宿主申请', async () => {
    const tight = new AdoptableProvider({ navigationTimeoutMs: 200, inputQueueBudgetMs: 1234 }, chrome.transport())
    const { sessionId, ref } = await openWithRef(tight)

    expect(chrome.windowInputAcquires[0]).toMatchObject({ budgetMs: 1234 })
    await tight.mutate({ kind: 'click', sessionId, ref })
    expect(chrome.windowInputAcquires.at(-1)).toMatchObject({ tabId: sessionId, budgetMs: 1234 })
  })

  it('等待输入权期间取消：本地立刻拒绝，并走宿主取消协议确认候补移除', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputDeferredAcquire = true
    const controller = new AbortController()

    const pending = provider.mutate({ kind: 'click', sessionId, ref }, controller.signal)
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(1))
    controller.abort()

    let caught: unknown
    try {
      await pending
    } catch (error: unknown) {
      caught = error
    }
    expect((caught as Error).name).toBe('AbortError')
    expect(chrome.windowInputCancels).toEqual([`wi-${sessionId}-2`])
  })

  it('取消之后宿主迟到的颁票不被使用（本地已拒绝，迟票不进临界区）', async () => {
    const { sessionId, ref } = await openWithRef()
    chrome.windowInputDeferredAcquire = true
    const controller = new AbortController()

    const pending = provider.mutate({ kind: 'click', sessionId, ref }, controller.signal)
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(1))
    controller.abort()
    await pending.catch(() => undefined)

    grant(`wi-${sessionId}-2`, 'ticket-late', sessionId)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).not.toContain('ticket-late')
    expect(chrome.windowInputCancels).toContain('ticket-late')
  })

  it('人工接管撤销：派发前最后一道门拒绝，零输入副作用，票据仍归还', async () => {
    const { sessionId, ref } = await openWithRef()
    let fired = false
    chrome.onCall = (method: string): void => {
      if (fired || method !== 'Runtime.evaluate') return
      fired = true
      const ticket = chrome.windowInputGranted.at(-1)
      if (ticket === undefined) return
      chrome.windowInputRevokedListener?.({
        ticketId: ticket.ticketId,
        tabId: ticket.tabId,
        stage: 'dispatching',
        dispatched: false,
        reason: 'human-takeover',
      })
    }

    const caught = await provider.mutate({ kind: 'click', sessionId, ref }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toMatchObject({ code: 'BROWSER_WINDOW_INPUT_REVOKED' })
    expect((caught as BrowserError).dispatchState).toBe('not_dispatched')

    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
    expect(chrome.windowInputReleases).toContain(chrome.windowInputGranted.at(-1)?.ticketId)
  })

  it('撤销时已派发（含 blocked）：回执说「结果未知、禁止盲目重放」，不宣称零副作用', async () => {
    const { sessionId, ref } = await openWithRef()
    let fired = false
    chrome.onCall = (method: string): void => {
      if (fired || method !== 'Runtime.evaluate') return
      fired = true
      const ticket = chrome.windowInputGranted.at(-1)
      if (ticket === undefined) return
      chrome.windowInputRevokedListener?.({
        ticketId: ticket.ticketId,
        tabId: ticket.tabId,
        stage: 'blocked',
        dispatched: true,
        reason: 'control-changed',
      })
    }

    let caught: unknown
    try {
      await provider.mutate({ kind: 'click', sessionId, ref })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'BROWSER_WINDOW_INPUT_REVOKED' })
    expect((caught as Error).message).toMatch(/may already have been dispatched/)
    expect((caught as Error).message).toMatch(/effect on the page is unknown/)
    expect((caught as Error).message).not.toMatch(/No input was dispatched/)
    expect((caught as BrowserError).dispatchState).toBeUndefined()
    expect(chrome.calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(0)
  })

  it('mousePressed 已返回后撤销：不继续业务抬起，回执保留部分派发事实', async () => {
    const { sessionId, ref } = await openWithRef()
    let fired = false
    chrome.onCall = method => {
      if (fired || method !== 'Input.dispatchMouseEvent') return
      fired = true
      const ticket = chrome.windowInputGranted.at(-1)!
      chrome.windowInputRevokedListener?.({ ticketId: ticket.ticketId, tabId: ticket.tabId,
        stage: 'finishing', dispatched: true, reason: 'human-takeover' })
    }
    await expect(provider.mutate({ kind: 'click', sessionId, ref })).rejects.toThrow(/may already have been dispatched/)
    expect(chrome.calls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params['type'])).toEqual(['mousePressed'])
  })

  it('transport 没有输入权能力（外部 Chrome）：回退老路径照旧派发，不宣称窗口级保护', async () => {
    const plain = new FakeChrome()
    plain.axeNodes = PAGE_TREE
    provider = new AdoptableProvider({ navigationTimeoutMs: 200 }, plain.transport())
    const { sessionId, ref } = await openWithRef()

    const result = await provider.mutate({ kind: 'click', sessionId, ref })
    expect(result).toMatchObject({ action: 'click' })
    expect(plain.windowInputAcquires).toHaveLength(0)
    expect(plain.calls.filter(call => call.method === 'Input.dispatchMouseEvent')).toHaveLength(2)
  })

  it('两个对话共享一个窗口：申请各自排队，宿主按序颁票，provider 只等不抢', async () => {
    const other = new AdoptableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const a = await openWithRef(provider)
    const b = await openWithRef(other)
    chrome.windowInputDeferredAcquire = true

    const pendingA = provider.mutate({ kind: 'click', sessionId: a.sessionId, ref: a.ref })
    const pendingB = other.mutate({ kind: 'click', sessionId: b.sessionId, ref: b.ref })
    await vi.waitFor(() => expect(chrome.windowInputPending).toHaveLength(2))

    const tail = chrome.windowInputAcquires.slice(-2)
    expect(tail.map(entry => entry.tabId).sort()).toEqual([a.sessionId, b.sessionId].sort())
    expect(tail.every(entry => entry.budgetMs === 15_000)).toBe(true)

    grant(`wi-${a.sessionId}-2`, 'ticket-A', a.sessionId)
    await expect(pendingA).resolves.toMatchObject({ action: 'click' })
    expect(chrome.windowInputReleases).toContain('ticket-A')
    expect(chrome.windowInputPending.map(entry => entry.requestId)).toEqual([`wi-${b.sessionId}-2`])

    grant(`wi-${b.sessionId}-2`, 'ticket-B', b.sessionId)
    await expect(pendingB).resolves.toMatchObject({ action: 'click' })
    expect(chrome.windowInputReleases).toContain('ticket-B')
  })
})

function longConversationTree(historyLines = 900): AxNode[] {
  const childIds = Array.from({ length: historyLines + 2 }, (_, index) => `n${String(index)}`)
  return [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Example' }, childIds: ['wrap'], ignored: false },
    { nodeId: 'wrap', role: { value: 'generic' }, childIds, ignored: false },
    ...Array.from({ length: historyLines }, (_, index) => ({
      nodeId: `n${String(index)}`,
      role: { value: 'heading' },
      name: { value: `历史第 ${String(index + 1)} 行` },
      ignored: false,
      backendDOMNodeId: 1000 + index,
    })),
    { nodeId: `n${String(historyLines)}`, role: { value: 'heading' }, name: { value: '本轮回复' }, ignored: false, backendDOMNodeId: 9000 },
    { nodeId: `n${String(historyLines + 1)}`, role: { value: 'button' }, name: { value: '发送' }, ignored: false, backendDOMNodeId: 9001 },
  ]
}

describe('连续对话观察：尾部有界读取与区域继承（会话 07e69431）', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = longConversationTree()
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('全页 800 行预算会截掉当前轮；tail 从文档末尾读能拿回本轮回复', async () => {
    await provider.open({})
    const full = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (full.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(full.truncated).toBe(true)
    expect(full.outline).not.toContain('本轮回复')

    const tailed = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { tail: true } })
    if (tailed.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(tailed).toMatchObject({ scope: 'tail', scopeReason: 'default_reply_tail' })
    expect(tailed.outline).toContain('本轮回复')
    expect(tailed.outline).toContain('发送')
    expect(tailed.outline).not.toContain('历史第 1 行')
    expect(tailed.tailLines).toBeLessThanOrEqual(200)
    expect(tailed.tailOmittedLines).toBeGreaterThan(0)
    expect(tailed.tailOmittedLines).not.toBe(tailed.droppedElements)
  })

  it('独立 wait 无有效回复区时默认落到 tail，不再整页重拍', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const waited = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true,
    })
    if (waited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(waited).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
    expect(waited.outline).toContain('本轮回复')
  })

  it('显式 tail 行数被记住；previous 继承按当前页面重算而不是复用旧大纲', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const explicit = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { tail: true, tailLines: 5 },
    })
    if (explicit.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(explicit.tailLines).toBe(5)
    expect(explicit.tailOmittedLines).toBeGreaterThan(0)

    const inherited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    if (inherited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(inherited).toMatchObject({ scope: 'tail', scopeReason: 'inherited_tail_recomputed', tailLines: 5 })
    expect(inherited.outline).toContain('本轮回复')
  })

  it('tail 是文档顺序，不随滚动位置变化，也不需要布局盒', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.scrollTopValue = 0
    const beforeScroll = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { tail: true } })
    chrome.scrollTopValue = 12_345
    const afterScroll = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { tail: true } })
    if (beforeScroll.kind !== 'snapshot' || afterScroll.kind !== 'snapshot') throw new Error('expected snapshots')
    expect(beforeScroll.scrollTop).toBe(0)
    expect(afterScroll.scrollTop).toBe(12_345)
    expect(afterScroll.outline).toBe(beforeScroll.outline)
    expect(chrome.calls.some(call => call.method === 'Page.getLayoutMetrics')).toBe(false)
  })

  it('viewport 也是可继承区域，但每次按当前视口重算', async () => {
    await provider.open({})
    chrome.layoutBoxes = [
      { backendNodeId: 9000, bounds: [0, 600, 400, 30] },
      { backendNodeId: 9001, bounds: [0, 640, 120, 30] },
    ]
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const viewport = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { viewport: true } })
    if (viewport.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(viewport.scope).toBe('viewport')
    const inherited = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    if (inherited.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(inherited).toMatchObject({ scope: 'viewport', scopeReason: 'inherited_viewport_recomputed' })
    expect(chrome.calls.filter(call => call.method === 'Page.getLayoutMetrics')).toHaveLength(2)
  })

  it('等待期间出现全局浮层：tail 也必须回退全页并清空继承', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.overlay = { role: 'dialog', name: '确认', hint: '#confirm' }
    const guarded = await provider.observe({
      kind: 'snapshot', sessionId: 'tab-1', region: { previous: true }, guardGlobal: true,
    })
    if (guarded.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(guarded).toMatchObject({ scope: 'full', scopeReason: 'global_overlay' })
    expect(guarded.tailOmittedLines).toBeUndefined()
    expect(guarded.tailLines).toBeUndefined()
    chrome.overlay = null
    const next = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', region: { previous: true } })
    if (next.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(next).toMatchObject({ scope: 'tail', scopeReason: 'no_previous_region' })
  })
})

describe('本轮回复完成证据：只有本轮独有文本标记才 verified', () => {
  let chrome: FakeChrome
  let provider: CdpBrowserProvider

  beforeEach(() => {
    chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
  })

  it('等待前不存在、等待中出现的本轮标记 → verified / exclusive_text_marker', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.markerPresentBeforeWait = false
    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: '本轮完成' })
    expect(result.waitEvidence).toMatchObject({
      condition: 'text', conditionMet: true, completion: 'verified',
      basis: 'exclusive_text_marker', newContent: 'observed',
    })
    const baselines = chrome.calls.filter(call => call.method === 'Runtime.evaluate'
      && String(call.params['expression']).includes('textPresent'))
    expect(baselines).toHaveLength(2)
    expect(String(baselines[0]?.params['expression'])).toContain('本轮完成')
    expect(String(baselines[1]?.params['expression'])).not.toContain('本轮完成')
    const baselineAt = chrome.calls.findIndex(call => String(call.params['expression']).includes('textPresent'))
    const pollAt = chrome.calls.findIndex(call => String(call.params['expression']).includes('innerText')
      && !String(call.params['expression']).includes('textPresent'))
    expect(baselineAt).toBeLessThan(pollAt)
  })

  it('等待前就存在的旧轮标记 → unverified / preexisting_marker', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.markerPresentBeforeWait = true
    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: '上一轮已完成' })
    expect(result.waitEvidence).toMatchObject({
      condition: 'text', conditionMet: true, completion: 'unverified', basis: 'preexisting_marker',
    })
  })

  it('动作前注入的 preactionBaseline 优先于等待开始时采样，快速更新不再误判旧标记', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.markerPresentBeforeWait = true
    const result = await provider.mutate({
      kind: 'wait', sessionId: 'tab-1', text: '本轮完成',
      preactionBaseline: { length: 0, textPresent: false },
    })
    expect(result.waitEvidence).toMatchObject({
      condition: 'text', conditionMet: true, completion: 'verified', basis: 'exclusive_text_marker',
    })
    const baseline = await provider.readWaitTextBaseline('tab-1', '本轮完成')
    expect(baseline).toEqual({ length: expect.any(Number), textPresent: true })
  })

  it('基线读不到 → unverified / baseline_unavailable，不把探测失败当成本轮证据', async () => {
    await provider.open({})
    await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    chrome.waitTextFound = true
    chrome.baselineUnavailable = true
    const result = await provider.mutate({ kind: 'wait', sessionId: 'tab-1', text: '本轮完成' })
    expect(result.waitEvidence).toMatchObject({
      completion: 'unverified', basis: 'baseline_unavailable', newContent: 'unknown',
    })
  })

  it('页面安静、固定延时、节点变化都只能 unverified', async () => {
    chrome.readyStateComplete = true
    chrome.domMutationDelta = 0
    const stableProvider = new CdpBrowserProvider({
      navigationTimeoutMs: 200, stableQuietWindowMs: 20, stableNetworkGraceMs: 50,
    }, chrome.transport())
    await stableProvider.open({})
    await stableProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    const stable = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', until: 'stable', timeoutMs: 400 })
    expect(stable.waitEvidence).toMatchObject({ condition: 'stable', completion: 'unverified', basis: 'quiet_only' })

    const timed = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', timeMs: 5 })
    expect(timed.waitEvidence).toMatchObject({ condition: 'time', completion: 'unverified', basis: 'fixed_delay' })

    const snapshot = await stableProvider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = snapshot.refs.find(entry => entry.anchor !== true)?.ref
    if (ref === undefined) throw new Error('missing actionable ref')
    chrome.elementConnected = false
    const node = await stableProvider.mutate({ kind: 'wait', sessionId: 'tab-1', ref })
    expect(node.waitEvidence).toMatchObject({ condition: 'ref', completion: 'unverified', basis: 'node_only' })
  })

  it('条件未命中/超时 → unverified / timeout，且不再发第二次探测', async () => {
    const timeoutProvider = new CdpBrowserProvider({ waitTimeoutMs: 120 }, chrome.transport())
    await timeoutProvider.open({})
    chrome.waitTextFound = false
    const result = await timeoutProvider.mutate({ kind: 'wait', sessionId: 'tab-1', text: 'Never' })
    expect(result.waitEvidence).toMatchObject({
      conditionMet: false, completion: 'unverified', basis: 'timeout', newContent: 'unknown',
    })
    const baselines = chrome.calls.filter(call => String(call.params['expression']).includes('textPresent'))
    expect(baselines).toHaveLength(1)
  })
})

describe('AC-27 view=content 只读正文提取安全不变式', () => {
  it('跳过 Accessibility.getFullAXTree/DOMSnapshot/withRowContextHashes，不改 epoch/refs、不清 needsReobserve、不重置 dirty', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 101,
        role: { value: 'RootWebArea' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        backendDOMNodeId: 102,
        role: { value: 'button' },
        name: { value: '打开' },
        parentId: '1',
      },
    ]
    chrome.contentDistillResult = {
      text: '# 文档\n\n正文 5 days ago [2026-12-17T11:51:53Z]',
      headings: ['# 文档'],
      totalChars: 42,
      truncated: false,
      sectionMatched: true,
    }
    const provider = new CdpBrowserProvider({}, chrome.transport())
    await provider.open({ url: 'https://example.com/' })
    const socket = chrome.sockets[0]
    if (socket === undefined) throw new Error('expected socket')
    emitCdp(socket, 'Page.frameNavigated', { frame: { id: 'frame-1', loaderId: 'loader-1', url: 'https://example.com/' } })
    const initial = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (initial.kind !== 'snapshot') throw new Error('expected snapshot')
    const initialEpoch = initial.epoch
    const firstRef = initial.refs.find(r => r.role === 'button')?.ref
    expect(firstRef).toBeDefined()

    const internal = (provider as unknown as { sessions: Map<string, { needsReobserve: boolean; dirty: { report: () => unknown } }> }).sessions.get('tab-1')!
    internal.needsReobserve = true
    emitCdp(socket, 'Page.navigatedWithinDocument', { frameId: 'frame-1', url: 'https://example.com/#section' })
    expect(provider.needsReobserve('tab-1')).toBe(true)

    chrome.calls.length = 0
    const content = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', view: 'content', section: '文档' })
    expect(content.kind).toBe('snapshot')
    if (content.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(content.view).toBe('content')
    expect(content.scope).toBe('content:文档')
    expect(content.epoch).toBe(initialEpoch)
    expect(content.refs).toEqual([])
    expect(content.headings).toEqual(['# 文档'])
    expect(content.totalChars).toBe(42)
    expect(content.section).toBe('文档')
    expect(content.sectionMatched).toBe(true)
    expect(content.pageChanged?.withinDocument).toBe(1)

    const methods = chrome.calls.map(c => c.method)
    expect(methods).not.toContain('Accessibility.getFullAXTree')
    expect(methods).not.toContain('DOMSnapshot.captureSnapshot')
    expect(methods).not.toContain('Runtime.callFunctionOn')

    expect(provider.needsReobserve('tab-1')).toBe(true)
    expect(internal.dirty.report()).toMatchObject({ withinDocument: 1 })
    const secondContent = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1', view: 'content' })
    if (secondContent.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(secondContent.pageChanged?.withinDocument).toBe(1)
    expect(secondContent.epoch).toBe(initialEpoch)
    expect(provider.lookupBackend('tab-1', 102)?.ref).toBe(firstRef)
  })

  it('press 支持组合键 modifiers，无 modifiers 保持旧两次派发不变，异常时仍在 finally 逆序抬起（AC-32）', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = [
      {
        nodeId: '1',
        backendDOMNodeId: 101,
        role: { value: 'RootWebArea' },
        name: { value: 'Example' },
        childIds: ['2'],
      },
      {
        nodeId: '2',
        backendDOMNodeId: 102,
        role: { value: 'button' },
        name: { value: '打开' },
        parentId: '1',
      },
    ]
    const provider = new CdpBrowserProvider({}, chrome.transport())
    await provider.open({ url: 'https://example.com/' })
    const initial = await provider.observe({ kind: 'snapshot', sessionId: 'tab-1' })
    if (initial.kind !== 'snapshot') throw new Error('expected snapshot')
    const ref = initial.refs.find(r => r.role === 'button')!.ref

    const keyEvents = (start: number) => chrome.calls
      .slice(start)
      .filter(call => call.method === 'Input.dispatchKeyEvent')
      .map(call => call.params)

    let mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter' })
    const plain = keyEvents(mark)
    expect(plain).toHaveLength(2)
    expect(plain[0]).toMatchObject({ type: 'keyDown', key: 'Enter', text: '\r' })
    expect(plain[0]).not.toHaveProperty('modifiers')
    expect(plain[1]).toMatchObject({ type: 'keyUp', key: 'Enter' })

    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'Enter', modifiers: ['Shift'] })
    expect(keyEvents(mark)).toEqual([
      { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 8 },
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8, text: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 },
      { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 0 },
    ])

    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'a', modifiers: ['Control'] })
    const ctrlA = keyEvents(mark)
    expect(ctrlA[1]).toMatchObject({ type: 'keyDown', key: 'a', modifiers: 2, commands: ['selectAll'] })
    expect(ctrlA[1]).not.toHaveProperty('text')
    expect(ctrlA[3]).toMatchObject({ type: 'keyUp', key: 'Control', modifiers: 0 })

    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'k', modifiers: ['Control'] })
    const ctrlK = keyEvents(mark)
    expect(ctrlK[1]).toMatchObject({ type: 'keyDown', key: 'k', modifiers: 2 })
    expect(ctrlK[1]).not.toHaveProperty('text')
    expect(ctrlK[1]).not.toHaveProperty('commands')

    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'z', modifiers: ['Control', 'Shift'] })
    const ctrlShiftZ = keyEvents(mark)
    expect(ctrlShiftZ[2]).toMatchObject({ type: 'keyDown', key: 'z', modifiers: 10, commands: ['redo'] })
    mark = chrome.calls.length
    await provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'a', modifiers: ['Control', 'Shift'] })
    const ctrlShiftA = keyEvents(mark)
    expect(ctrlShiftA[2]).toMatchObject({ type: 'keyDown', key: 'a', modifiers: 10 })
    expect(ctrlShiftA[2]).not.toHaveProperty('commands')

    let injected = false
    chrome.onCall = (method, params) => {
      if (!injected && method === 'Input.dispatchKeyEvent' && params['type'] === 'keyDown' && params['key'] === 'z') {
        injected = true
        throw new Error('simulated keyDown failure')
      }
    }
    mark = chrome.calls.length
    await expect(provider.mutate({ kind: 'press', sessionId: 'tab-1', ref, key: 'z', modifiers: ['Control', 'Shift'] }))
      .rejects.toThrow(/simulated keyDown failure/)
    const aborted = keyEvents(mark)
    expect(aborted.map(e => `${String(e['type'])}:${String(e['key'])}:${String(e['modifiers'])}`)).toEqual([
      'rawKeyDown:Control:2',
      'rawKeyDown:Shift:10',
      'keyUp:Shift:2',
      'keyUp:Control:0',
    ])
  })
})

describe('script 跨域写守卫（watchScript / isAllowedScriptWriteOrigin）', () => {
  it('允许同源及同协议同端口的直属子域遥测写请求，阻断跨站、兄弟多租户子域、协议降级与端口变更', () => {
    expect(isAllowedScriptWriteOrigin('https://github.com/api', 'https://github.com/openai/codex')).toBe(true)
    expect(isAllowedScriptWriteOrigin('https://collector.github.com/github/collect', 'https://github.com/openai/codex/issues')).toBe(true)
    expect(isAllowedScriptWriteOrigin('https://evil.com/steal', 'https://github.com/openai/codex')).toBe(false)
    expect(isAllowedScriptWriteOrigin('https://other.github.io/steal', 'https://sub.github.io/app')).toBe(false)
    expect(isAllowedScriptWriteOrigin('http://collector.github.com/steal', 'https://github.com/openai/codex')).toBe(false)
    expect(isAllowedScriptWriteOrigin('https://collector.github.com:8443/steal', 'https://github.com/openai/codex')).toBe(false)
    expect(isAllowedScriptWriteOrigin('http://evil.localhost/steal', 'http://localhost/page')).toBe(false)
    expect(isAllowedScriptWriteOrigin('http://sub.127.0.0.1/steal', 'http://127.0.0.1/page')).toBe(false)
    expect(isAllowedScriptWriteOrigin('not-a-url', 'https://github.com/openai/codex')).toBe(false)
  })

  it('watchScript 在 about:blank 过渡期优先用 documentURL 判定，放行直属子域 POST 并仍拦跨站 POST', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = [{ nodeId: '1', role: { value: 'document' }, name: { value: 'Example' } }]
    chrome.page = { url: 'about:blank', title: '' }
    const provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session = await provider.open({ url: 'about:blank' })
    const monitor = provider.watchScript(session.id)
    try {
      const socket = chrome.sockets.at(-1)!
      emitCdp(socket, 'Network.requestWillBeSent', {
        documentURL: 'https://github.com/openai/codex/issues/14507',
        request: { method: 'POST', url: 'https://collector.github.com/github/collect' },
      })
      expect(() => monitor.check()).not.toThrow()

      emitCdp(socket, 'Network.requestWillBeSent', {
        documentURL: 'https://github.com/openai/codex/issues/14507',
        request: { method: 'POST', url: 'https://evil.example/exfil' },
        initiator: { type: 'script', stack: { callFrames: [{ url: 'dsh-webpage-execute-abc123' }] } },
      })
      expect(() => monitor.check()).toThrow(/cross_origin_write_detected: https:\/\/evil\.example/)
    } finally {
      monitor.dispose()
    }
  })

  it('watchScript 忽略页面自身脚本与导航产生的跨站写请求，避免误伤只读搜索页', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = [{ nodeId: '1', role: { value: 'document' }, name: { value: 'Example' } }]
    chrome.page = { url: 'about:blank', title: '' }
    const provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session = await provider.open({ url: 'about:blank' })
    const monitor = provider.watchScript(session.id)
    try {
      const socket = chrome.sockets.at(-1)!
      emitCdp(socket, 'Network.requestWillBeSent', {
        documentURL: 'https://www.baidu.com/s?wd=test',
        request: { method: 'POST', url: 'https://mbd.baidu.com/report' },
        initiator: { type: 'script', stack: { callFrames: [{ url: 'https://www.baidu.com/static/search.js' }] } },
      })
      expect(() => monitor.check()).not.toThrow()

      emitCdp(socket, 'Network.requestWillBeSent', {
        documentURL: 'https://www.baidu.com/s?wd=test',
        request: { method: 'POST', url: 'https://mbd.baidu.com/report' },
      })
      expect(() => monitor.check()).not.toThrow()
    } finally {
      monitor.dispose()
    }
  })

  it('listTabs 刷新传输层实时 URL/标题并透出人工接管与待重拍标记', async () => {
    const chrome = new FakeChrome()
    chrome.page = { url: 'https://mp.weixin.qq.com/safecenterstatus', title: '安全验证' }
    class ControllableProvider extends CdpBrowserProvider {
      setControlHolder(sessionId: string, holder: BrowserHolder): void {
        this.setHolder(sessionId, holder)
      }
    }
    const provider = new ControllableProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session = await provider.open({ url: 'https://mp.weixin.qq.com/safecenterstatus' })
    const liveIndex = chrome.targets.findIndex(tab => tab.id === session.id)
    if (liveIndex >= 0) {
      const liveTab = chrome.targets[liveIndex]!
      chrome.targets[liveIndex] = {
        ...liveTab,
        url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit',
        title: '编辑图文',
      }
    }
    provider.setControlHolder(session.id, 'human')
    const listedHuman = await provider.tabs({ kind: 'list' })
    expect(listedHuman.tabs).toContainEqual(expect.objectContaining({
      sessionId: session.id,
      url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit',
      title: '编辑图文',
      holder: 'human',
    }))
    provider.setControlHolder(session.id, 'agent')
    const listedHandedBack = await provider.tabs({ kind: 'list' })
    expect(listedHandedBack.tabs).toContainEqual(expect.objectContaining({
      sessionId: session.id,
      needsReobserve: true,
    }))
    expect(listedHandedBack.tabs.find(tab => tab.sessionId === session.id)?.holder).toBeUndefined()
  })

  it('elementViewportBox 在中心点仍越界时重试 scrollIntoView 而非仅重测', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    const provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session = await provider.open({ url: 'https://example.com/' })
    const snap = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snap.kind !== 'snapshot') throw new Error('expected snapshot')
    const buttonRef = snap.refs.find(r => r.role === 'button')?.ref as string
    const originalHandle = chrome.handle.bind(chrome)
    let scrollCalls = 0
    vi.spyOn(chrome, 'handle').mockImplementation((socket, method, params) => {
      if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration'] ?? '').includes('scrollIntoView')) {
        scrollCalls += 1
        // 首次滚动后中心点仍落于视口外（顶部 y=-24），第二次滚动后进入视口中心。
        const y = scrollCalls === 1 ? -24 : 200
        return {
          result: {
            value: { x: 100, y, width: 80, height: 32, viewportWidth: 1280, viewportHeight: 720 },
          },
        }
      }
      return originalHandle(socket, method, params)
    })
    const result = await provider.mutate({ kind: 'click', sessionId: session.id, ref: buttonRef })
    expect(result.action).toBe('click')
    expect(scrollCalls).toBeGreaterThanOrEqual(2)
  })

  it('elementViewportBox 对已相交视口的超高元素不重复触发 scrollIntoView', async () => {
    const chrome = new FakeChrome()
    chrome.axeNodes = PAGE_TREE
    const provider = new CdpBrowserProvider({ navigationTimeoutMs: 200 }, chrome.transport())
    const session = await provider.open({ url: 'https://example.com/' })
    const snap = await provider.observe({ kind: 'snapshot', sessionId: session.id })
    if (snap.kind !== 'snapshot') throw new Error('expected snapshot')
    const buttonRef = snap.refs.find(r => r.role === 'button')?.ref as string
    const originalHandle = chrome.handle.bind(chrome)
    let scrollCalls = 0
    vi.spyOn(chrome, 'handle').mockImplementation((socket, method, params) => {
      if (method === 'Runtime.callFunctionOn' && String(params['functionDeclaration'] ?? '').includes('scrollIntoView')) {
        scrollCalls += 1
        // 元素高 1600px > 视口 720px，y=-900 仍与视口 [0, 720] 相交，中心点 y=-100 在视口外。
        return {
          result: {
            value: { x: 100, y: -900, width: 120, height: 1600, viewportWidth: 1280, viewportHeight: 720 },
          },
        }
      }
      return originalHandle(socket, method, params)
    })
    await provider.locate({ sessionId: session.id, ref: buttonRef, scroll: true })
    expect(scrollCalls).toBe(1)
  })
})
