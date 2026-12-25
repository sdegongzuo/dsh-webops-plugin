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
export interface WebAnnotation {
  readonly id: string
  readonly url: string
  readonly title?: string
  readonly comment: string
  readonly target: AnnotationTarget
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
export function clampSingleLine(value: unknown, limit: number): string
export function redactUrl(rawUrl: unknown): string
export function redactText(value: unknown, limit?: number): string
export function sanitizeAnnotationItem(raw: unknown, fallbackUrl?: string, fallbackTitle?: string): WebAnnotation | undefined
export function sanitizeAnnotationBatch(raw: unknown): AnnotationBatch | undefined
export function sanitizeAnnotationBatchDetailed(raw: unknown): SanitizeBatchResult
export function formatAnnotationBatchText(items: readonly WebAnnotation[], fallbackUrl?: string, fallbackTitle?: string): string
