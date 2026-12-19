/**
 * 上传目标与下载归类。页面上的文字不能变成本机路径。
 */

import path from 'node:path'

export interface UploadNodeFacts {
  readonly kind: 'input' | 'label' | 'other'
  readonly multiple?: boolean
  readonly hidden?: boolean
  readonly fileInputs?: number
  readonly labeledInputs?: number
}

export interface UploadFileFact {
  readonly index: number
  readonly name: string
  readonly kind: 'file' | 'missing' | 'directory' | 'remote' | 'empty' | 'relative'
}

export type UploadDecision =
  | { readonly action: 'set'; readonly names: readonly string[] }
  | { readonly action: 'human'; readonly reason: 'hidden_unassociated' | 'ambiguous' | 'not_file' | 'too_many' | 'missing' | 'not_regular' | 'remote' | 'absolute_path_required' }

const MAX_INLINE_BYTES = 32 * 1024 * 1024

export function inspectUploadPath(input: string): { ok: true; name: string } | { ok: false; kind: 'remote' | 'empty' | 'relative' } {
  if (typeof input !== 'string' || input.trim().length === 0) return { ok: false, kind: 'empty' }
  if (input.includes('\0') || input.startsWith('\\\\') || input.startsWith('//')) return { ok: false, kind: 'remote' }
  if (!path.isAbsolute(input)) return { ok: false, kind: 'relative' }
  const name = path.basename(input)
  if (name.length === 0 || name === '.' || name === '..') return { ok: false, kind: 'remote' }
  return { ok: true, name }
}

export function decideUpload(facts: UploadNodeFacts, files: readonly UploadFileFact[]): UploadDecision {
  const bad = files.find(file => file.kind !== 'file')
  if (bad?.kind === 'relative') return { action: 'human', reason: 'absolute_path_required' }
  if (bad?.kind === 'missing') return { action: 'human', reason: 'missing' }
  if (bad?.kind === 'directory') return { action: 'human', reason: 'not_regular' }
  if (bad !== undefined) return { action: 'human', reason: 'remote' }
  if (files.length === 0) return { action: 'human', reason: 'missing' }
  const tooMany = facts.multiple !== true && files.length > 1
  if (facts.kind === 'input') {
    return tooMany ? { action: 'human', reason: 'too_many' } : { action: 'set', names: files.map(file => file.name) }
  }
  const labeled = facts.labeledInputs ?? 0
  if (facts.kind === 'label') {
    if (labeled !== 1) return { action: 'human', reason: labeled > 1 ? 'ambiguous' : 'not_file' }
    return tooMany ? { action: 'human', reason: 'too_many' } : { action: 'set', names: files.map(file => file.name) }
  }
  const count = facts.fileInputs ?? 0
  if (count > 1 || labeled > 1) return { action: 'human', reason: 'ambiguous' }
  if (count === 1 && facts.hidden === true) return { action: 'human', reason: 'hidden_unassociated' }
  if (count === 1) return tooMany ? { action: 'human', reason: 'too_many' } : { action: 'set', names: files.map(file => file.name) }
  return { action: 'human', reason: 'not_file' }
}

export function saverFor(url: string): 'browser' | 'video' | 'reject' {
  let parsed: URL
  try { parsed = new URL(url) } catch { return 'reject' }
  if (parsed.username.length > 0 || parsed.password.length > 0) return 'reject'
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'reject'
  const host = parsed.hostname.toLowerCase()
  if (host === 'youtu.be' || host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') return 'video'
  if ((host === 'x.com' || host === 'www.x.com' || host.endsWith('.twitter.com') || host === 'twitter.com') && parsed.pathname.includes('/status/')) return 'video'
  return 'browser'
}

export function judgeSavedBytes(input: { exists: boolean; size: number; mime?: string; expectedSize?: number }): 'complete' | 'missing' | 'empty' | 'partial' | 'error_page' {
  if (!input.exists) return 'missing'
  if (input.mime !== undefined && input.mime.toLowerCase().includes('text/html')) return 'error_page'
  if (input.size === 0) return 'empty'
  if (input.expectedSize !== undefined && input.size !== input.expectedSize) return 'partial'
  return 'complete'
}

export function inlineByteLimit(): number {
  return MAX_INLINE_BYTES
}
