import {
  clampSingleLine as clampSingleLineCore,
  formatAnnotationBatchText,
  redactText,
  redactUrl,
  sanitizeAnnotationBatch as sanitizeAnnotationBatchCore,
  sanitizeAnnotationBatchDetailed as sanitizeAnnotationBatchDetailedCore,
  sanitizeAnnotationItem as sanitizeAnnotationItemCore,
} from './annotations-core.cjs'
import type { AnnotationBatch, WebAnnotation } from './annotations-core.cjs'

export {
  MAX_ANNOTATION_AX_CHARS,
  MAX_ANNOTATION_IMAGE_CHARS,
} from './annotations-core.cjs'

export type {
  AnnotationBatch,
  AnnotationBox,
  AnnotationDeliveryMode,
  AnnotationEvidenceRejectReason,
  AnnotationEvidenceStatus,
  AnnotationEvidenceUnavailableReason,
  AnnotationFrame,
  AnnotationImage,
  AnnotationImageMark,
  AnnotationTarget,
  AnnotationTargetKind,
  SanitizeBatchFailureReason,
  SanitizeBatchResult,
  WebAnnotation,
} from './annotations-core.cjs'

export function clampSingleLine(value: unknown, limit: number): string {
  return clampSingleLineCore(value, limit)
}

export function redactSensitiveUrl(rawUrl: unknown): string {
  return redactUrl(rawUrl)
}

export function redactSensitiveText(value: unknown, limit = 180): string {
  return redactText(value, limit)
}

export function formatAnnotationBatch(batch: AnnotationBatch): string {
  return formatAnnotationBatchText(batch.items, batch.url, batch.title)
}

export function sanitizeAnnotationItem(
  raw: unknown,
  fallbackUrl?: string,
  fallbackTitle?: string,
  batchTabId?: string,
): WebAnnotation | undefined {
  return sanitizeAnnotationItemCore(raw, fallbackUrl, fallbackTitle, batchTabId)
}

export function sanitizeAnnotationBatchDetailed(raw: unknown) {
  return sanitizeAnnotationBatchDetailedCore(raw)
}

export function sanitizeAnnotationBatch(raw: unknown): AnnotationBatch | undefined {
  return sanitizeAnnotationBatchCore(raw)
}
