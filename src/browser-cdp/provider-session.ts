import type { CdpConnection, CdpWindowTicket } from './protocol.ts'
import { RefRegistry } from './refs.ts'
import { ConsoleCollector } from './console.ts'
import { NetworkCollector } from './network.ts'
import { SessionDirtyTracker } from './dirty.ts'
import type { DialogTracker } from './dialog-tracker.ts'
import type { ChallengeMemory } from './challenge-probe.ts'
import type { AxNode } from './snapshot.ts'
import type { IncrementalBaseline } from './incremental-snapshot.ts'
import type { NavigationResponseTracker } from './navigation-response.ts'
import type { BrowserNavigationResponse } from '../browser/types.ts'

export type BrowserHolder = 'agent' | 'human'

export interface WindowInputLease {
  readonly ticket: CdpWindowTicket
  release(): Promise<void>
}

export interface WindowInputRevokedFact {
  readonly stage: string
  readonly dispatched: boolean
  readonly reason: string
}

export interface SessionState {
  readonly targetId: string
  readonly connection: CdpConnection
  readonly refs: RefRegistry
  readonly consoleCollector: ConsoleCollector
  readonly networkCollector: NetworkCollector
  readonly navigationResponses?: NavigationResponseTracker
  readonly dirty: SessionDirtyTracker
  url: string
  title: string
  readonly egress?: string
  navigation?: BrowserNavigationResponse
  lastFullObservationUrl?: string
  takeover: boolean
  holder: BrowserHolder
  controlGeneration: number
  needsReobserve: boolean
  reobserveBarrierToken?: symbol
  challengeTrack?: ChallengeMemory
  lastObservationRegion?: {
    readonly kind: 'ref' | 'tail' | 'viewport' | 'box'
    readonly ref?: string
    readonly tailLines?: number
    readonly box?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    readonly epoch: number
    readonly controlGeneration: number
  }
  incrementalBaseline?: IncrementalBaseline
  lastActionBlockObservation?: {
    readonly ref: string
    readonly epoch: number
    readonly controlGeneration: number
  }
  lastHiddenEditable?: {
    readonly epoch: number
    readonly controlGeneration: number
    readonly ids: ReadonlySet<number>
    readonly clickableIds?: ReadonlySet<number>
  }
  highlightPainted: boolean
  readonly dialog: DialogTracker
  frameWatch?: FrameWatch
  knownFrames?: Map<string, KnownFrame>
}

export interface KnownFrame {
  readonly frameId: string
  readonly frameLoaderId: string
  readonly frameUrl: string
  readonly ownerBackendNodeId?: number
  readonly rootOwnerBackendNodeId?: number
  readonly cdpSessionId?: string
}

export interface FrameWatch {
  attached: boolean
  readonly targets: Map<string, { readonly sessionId: string; readonly url: string }>
  unsubscribe?: () => void
}

export interface PageMeta {
  readonly url: string
  readonly title: string
}

export interface EvaluateResult {
  readonly result?: { readonly value?: unknown }
}

export interface CallFunctionResult {
  readonly result?: { readonly value?: unknown; readonly objectId?: string }
}

export interface DomNodeDescription {
  readonly backendNodeId?: number
  readonly children?: readonly DomNodeDescription[]
  readonly shadowRoots?: readonly DomNodeDescription[]
  readonly pseudoElements?: readonly DomNodeDescription[]
  readonly contentDocument?: DomNodeDescription
}

export interface DescribeNodeResult {
  readonly node?: DomNodeDescription
}

export interface NavigateResult {
  readonly loaderId?: string
  readonly errorText?: string
  readonly isDownload?: boolean
}

export interface NavigationHistoryResult {
  readonly currentIndex?: number
  readonly entries?: readonly { readonly id: number; readonly url?: string }[]
}

export interface CaptureResult {
  readonly data?: string
}

export interface AxTreeResult {
  readonly nodes?: readonly AxNode[]
}

export interface FrameTreeNode {
  readonly frame?: { readonly id?: string; readonly loaderId?: string; readonly url?: string; readonly name?: string }
  readonly childFrames?: readonly FrameTreeNode[]
}

export interface FrameTreeResult {
  readonly frameTree?: FrameTreeNode
}

interface LayoutViewportMetrics {
  readonly pageX?: number
  readonly pageY?: number
  readonly clientWidth?: number
  readonly clientHeight?: number
  readonly scale?: number
}

export interface LayoutMetricsResult {
  readonly visualViewport?: LayoutViewportMetrics
  readonly cssVisualViewport?: LayoutViewportMetrics
  readonly layoutViewport?: LayoutViewportMetrics
  readonly cssLayoutViewport?: LayoutViewportMetrics
}

export interface CaptureSnapshotResult {
  readonly strings?: readonly string[]
  readonly documents?: readonly {
    readonly nodes?: {
      readonly backendNodeId?: readonly number[]
      readonly parentIndex?: readonly number[]
      readonly nodeName?: readonly number[]
      readonly attributes?: readonly (readonly number[])[]
    }
    readonly layout?: {
      readonly nodeIndex?: readonly number[]
      readonly bounds?: readonly (readonly number[])[]
      readonly styles?: readonly (readonly number[])[]
    }
  }[]
}

export interface ResolveNodeResult {
  readonly object?: { readonly objectId?: string }
}

export interface BoxModelResult {
  readonly model?: { readonly border?: readonly number[]; readonly content?: readonly number[] }
}

export interface ScreenshotClip {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly scale: number
}

export interface HitTestOutcome {
  href?: string | null
  hit?: 'target' | 'other' | 'none'
  node?: { role: string; name: string; hint: string } | null
  point?: { x: number; y: number } | null
}

export interface OverlayProbe {
  role: string
  name: string
  hint: string
}

export function noteDocumentChange(session: SessionState): void {
  session.consoleCollector.noteNavigation()
  session.networkCollector.noteNavigation()
}
