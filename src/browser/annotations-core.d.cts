export type AnnotationDeliveryMode = 'composer' | 'copy'
export type AnnotationTargetKind = 'element' | 'iframe' | 'canvas' | 'shadow' | 'point'
export interface AnnotationBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}
export interface AnnotationTarget {
  readonly kind: AnnotationTargetKind
  readonly tag: string
  readonly selector: string
  readonly selectorUnique?: boolean
  readonly role?: string
  readonly name?: string
  readonly excerpt?: string
  readonly box?: AnnotationBox
  readonly x: number
  readonly y: number
}
export interface AnnotationFrame {
  readonly tabId?: string
  readonly documentId?: string
  readonly captureId?: string
  readonly url?: string
  readonly scrollX?: number
  readonly scrollY?: number
  readonly dpr?: number
  readonly box?: AnnotationBox
}
export type AnnotationImageMark =
  | {
    readonly n: number
    readonly ref: string
    readonly role?: string
    readonly name?: string
  }
  | {
    readonly id: string
    readonly index: number
    readonly box?: AnnotationBox
  }
export interface AnnotationImage {
  readonly data: string | Uint8Array
  readonly mediaType?: string
  readonly mimeType?: string
  readonly width?: number
  readonly height?: number
  readonly ref?: string
  readonly marks?: readonly AnnotationImageMark[]
  readonly frame?: AnnotationFrame
}
export type AnnotationEvidenceUnavailableReason =
  | 'canvas'
  | 'cross-origin-iframe'
  | 'protected'
  | 'capture-failed'
  | 'unavailable'
export type AnnotationEvidenceRejectReason = 'mismatch' | 'stale-navigation' | 'stale-scroll' | 'stale-zoom' | 'oversize'
export type AnnotationEvidenceStatus =
  | { readonly status: 'ok' }
  | { readonly status: 'unavailable'; readonly reason: AnnotationEvidenceUnavailableReason | string; readonly message?: string }
  | { readonly status: 'rejected'; readonly reason: AnnotationEvidenceRejectReason; readonly message?: string }
export interface WebAnnotation {
  readonly id: string
  readonly url: string
  readonly title?: string
  readonly comment: string
  readonly target: AnnotationTarget
  readonly frame?: AnnotationFrame
  readonly image?: AnnotationImage
  readonly ax?: string
  readonly evidenceStatus?: AnnotationEvidenceStatus
  readonly createdAt: number
}
export interface AnnotationBatch {
  readonly id: string
  readonly tabId: string
  readonly url: string
  readonly title?: string
  readonly items: readonly WebAnnotation[]
  readonly createdAt: number
}
export type SanitizeBatchFailureReason = 'invalid' | 'too-many-items'
export type SanitizeBatchResult =
  | { readonly ok: true; readonly batch: AnnotationBatch }
  | { readonly ok: false; readonly reason: SanitizeBatchFailureReason }
export const MAX_ANNOTATIONS_PER_BATCH: number
export const DEFAULT_TEXT_LIMIT: number
export const MAX_NAME_CHARS: number
export const MAX_EXCERPT_CHARS: number
export const MAX_SELECTOR_CHARS: number
export const MAX_TITLE_CHARS: number
export const MAX_ANNOTATION_IMAGE_CHARS: number
export const MAX_ANNOTATION_AX_CHARS: number
export const SENSITIVE_QUERY_KEYS: ReadonlySet<string>
export function clampSingleLine(value: unknown, limit: number): string
export function redactUrl(rawUrl: unknown): string
export function redactText(value: unknown, limit?: number): string
export function sanitizeAnnotationItem(raw: unknown, fallbackUrl?: string, fallbackTitle?: string, batchTabId?: string): WebAnnotation | undefined
export function sanitizeAnnotationBatch(raw: unknown): AnnotationBatch | undefined
export function sanitizeAnnotationBatchDetailed(raw: unknown): SanitizeBatchResult
export function formatAnnotationBatchText(items: readonly WebAnnotation[], fallbackUrl?: string, fallbackTitle?: string): string
