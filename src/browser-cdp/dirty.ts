import type { BrowserPageChanged } from '../browser/types.ts'
import type { CdpConnection } from './protocol.ts'

export const SELF_NAVIGATION_TTL_MS = 10_000

export function documentIdentity(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return undefined
  }
}

export function sameDocumentIdentity(left: string, right: string): boolean {
  const a = documentIdentity(left)
  const b = documentIdentity(right)
  return a !== undefined && a === b
}

export interface DirtyTrackerOptions {
  readonly onDocumentChanged?: (report: BrowserPageChanged) => void
}

export class SessionDirtyTracker {
  private readonly onDocumentChanged: ((report: BrowserPageChanged) => void) | undefined
  private readonly unsubscribes: (() => void)[] = []

  private lastUrl: string

  private navigated = 0
  private withinDocument = 0
  private addressDrift = 0
  private takeoverWindow: number | undefined

  private route: { from: string; to: string } | undefined
  private at: number | undefined

  private lastDriftTo: string | undefined

  private readonly selfNavigations: number[] = []


  constructor(connection: CdpConnection, initialUrl: string, options: DirtyTrackerOptions = {}) {
    this.onDocumentChanged = options.onDocumentChanged
    this.lastUrl = initialUrl
    this.unsubscribes.push(connection.on('Page.frameNavigated', params => { this.onFrameNavigated(params) }))
    this.unsubscribes.push(connection.on('Page.navigatedWithinDocument', params => { this.onWithinDocument(params) }))
  }

  /** 最近一次顶层导航或同文档路由事件报告的地址（含自导航），仅供只读展示，不改变会话基线。 */
  get currentUrl(): string {
    return this.lastUrl
  }

  expectSelfNavigation(): void {
    const now = Date.now()
    while (this.selfNavigations.length > 0
      && now - (this.selfNavigations[0] as number) > SELF_NAVIGATION_TTL_MS) {
      this.selfNavigations.shift()
    }
    this.selfNavigations.push(now)
  }

  noteTakeoverWindow(): void {
    this.takeoverWindow = (this.takeoverWindow ?? 0) + 1
    this.at = Date.now()
  }

  noteAddressDrift(from: string, to: string): void {
    if (to === this.lastUrl) return
    if (to === this.lastDriftTo) return
    this.lastDriftTo = to
    this.addressDrift += 1
    this.route = { from, to }
    this.at = Date.now()
  }

  reset(): void {
    this.navigated = 0
    this.withinDocument = 0
    this.addressDrift = 0
    this.takeoverWindow = undefined
    this.route = undefined
    this.at = undefined
    this.lastDriftTo = undefined
  }

  report(): BrowserPageChanged | undefined {
    if (this.navigated === 0 && this.withinDocument === 0 && this.addressDrift === 0
      && (this.takeoverWindow ?? 0) === 0) {
      return undefined
    }
    return {
      navigated: this.navigated,
      withinDocument: this.withinDocument,
      ...this.addressDrift > 0 ? { addressDrift: this.addressDrift } : {},
      ...this.takeoverWindow !== undefined ? { takeoverWindow: this.takeoverWindow } : {},
      ...this.route !== undefined ? { route: this.route } : {},
      ...this.at !== undefined ? { at: this.at } : {},
    }
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribes) unsubscribe()
    this.unsubscribes.length = 0
  }

  private onFrameNavigated(params: unknown): void {
    const frame = (params as { frame?: { readonly url?: unknown; readonly parentId?: unknown } }).frame
    if (frame === undefined || frame.parentId !== undefined) return
    const to = typeof frame.url === 'string' ? frame.url : ''
    if (this.absorb()) {
      this.lastUrl = to
      return
    }
    this.navigated += 1
    this.note(to)
  }

  private onWithinDocument(params: unknown): void {
    const to = (params as { readonly url?: unknown }).url
    const url = typeof to === 'string' ? to : ''
    if (this.absorb()) {
      this.lastUrl = url
      return
    }
    this.withinDocument += 1
    this.note(url)
  }

  private absorb(): boolean {
    const now = Date.now()
    while (this.selfNavigations.length > 0) {
      const issued = this.selfNavigations[0] as number
      this.selfNavigations.shift()
      if (now - issued <= SELF_NAVIGATION_TTL_MS) return true
    }
    return false
  }

  private note(to: string): void {
    if (to !== '') this.route = { from: this.lastUrl, to }
    this.at = Date.now()
    if (to !== '') this.lastUrl = to
    const report = this.report()
    if (report !== undefined) this.onDocumentChanged?.(report)
  }
}
