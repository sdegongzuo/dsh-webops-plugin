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

export type {
  AnnotationBatch,
  AnnotationBox,
  AnnotationDeliveryMode,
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

export function sanitizeAnnotationItem(raw: unknown): WebAnnotation | undefined {
  return sanitizeAnnotationItemCore(raw)
}

export function sanitizeAnnotationBatchDetailed(raw: unknown) {
  return sanitizeAnnotationBatchDetailedCore(raw)
}

export function sanitizeAnnotationBatch(raw: unknown): AnnotationBatch | undefined {
  return sanitizeAnnotationBatchCore(raw)
}
