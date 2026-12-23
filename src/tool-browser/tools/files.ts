import type { Context } from '@deepseek-ai/cordis'
import { BrowserError } from '../../browser/index.ts'
import { SESSION_ID_PARAMETER, SHORT_UNTRUSTED_NOTICE } from '../common-output.ts'
import { CROSS_LAYER_RECEIPT_TAG } from '../cross-layer.ts'
import { BROWSER_NAVIGATION_TIMEOUT_MS } from '../config.ts'
import { callerOf, defineTool, observeCall } from '../tool-runtime.ts'

const UPLOAD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    stage: { type: 'string', required: true },
    names: { type: 'array', required: true, items: { type: 'string' } },
    count: { type: 'integer', required: true },
    action_sent: { type: 'string', required: true },
    retry: { type: 'string', required: true },
    reason: { type: 'string' },
    note: { type: 'string' },
  },
} as const

const DOWNLOAD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string', required: true },
    action: { type: 'string', required: true },
    phase: { type: 'string', required: true },
    action_sent: { type: 'string', required: true },
    retry: { type: 'string', required: true },
    task_id: { type: 'string' },
    name: { type: 'string' },
    reason: { type: 'string' },
    note: { type: 'string' },
    size: { type: 'integer' },
    path: { type: 'string' },
  },
} as const

function formatUpload(value: { session_id: string; stage: string; names: readonly string[]; count: number; action_sent: string; retry: string; reason?: string; note?: string }): string {
  const lines = [
    `upload stage=${value.stage} count=${value.count} action_sent=${value.action_sent} retry=${value.retry} session_id=${value.session_id}`,
    `names=${value.names.join(', ')}`,
  ]
  if (value.reason !== undefined) lines.push(`reason=${value.reason}`)
  if (value.note !== undefined) lines.push(value.note)
  lines.push('Do not submit the form from this result.')
  lines.push(CROSS_LAYER_RECEIPT_TAG)
  lines.push(SHORT_UNTRUSTED_NOTICE)
  return lines.join('\n')
}

function formatDownload(value: { session_id: string; action: string; phase: string; action_sent: string; retry: string; task_id?: string; name?: string; reason?: string; note?: string; size?: number; path?: string }): string {
  const lines = [
    `download action=${value.action} phase=${value.phase} action_sent=${value.action_sent} retry=${value.retry} session_id=${value.session_id}`,
  ]
  if (value.task_id !== undefined) lines.push(`task_id=${value.task_id}`)
  if (value.name !== undefined) lines.push(`name=${value.name}`)
  if (value.size !== undefined) lines.push(`size=${value.size}`)
  if (value.reason !== undefined) lines.push(`reason=${value.reason}`)
  if (value.note !== undefined) lines.push(value.note)
  if (value.path !== undefined) lines.push(`path=${value.path}`)
  if (value.reason === 'video') lines.push('This tool does not send ordinary files or this page to yt-dlp.')
  lines.push(CROSS_LAYER_RECEIPT_TAG)
  lines.push(SHORT_UNTRUSTED_NOTICE)
  return lines.join('\n')
}

export function registerFiles(ctx: Context, enabled: { upload: boolean; download: boolean }): void {
  if (enabled.upload) ctx.tools.register(defineTool({
    name: 'webpage_upload',
    description: 'Attach local files by absolute paths to a page file input: prefer trigger_text (visible picker label, e.g. 上传视频; region_ref scopes duplicates) for custom uploaders, else ref of a file input. Never target submit/publish.',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      ref: { type: 'string' },
      trigger_text: { type: 'string' },
      region_ref: { type: 'string' },
      files: { type: 'array', required: true, items: { type: 'string' } },
    },
    output: {
      schema: UPLOAD_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatUpload(value) }],
    },
    timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
    async execute(args, exec) {
      const result = await ctx.browser.upload({
        sessionId: args.session_id,
        ...args.ref === undefined ? {} : { ref: args.ref },
        ...args.trigger_text === undefined ? {} : { triggerText: args.trigger_text },
        ...args.region_ref === undefined ? {} : { regionRef: args.region_ref },
        files: args.files,
      }, callerOf(exec), exec.signal)
      return {
        session_id: args.session_id,
        stage: result.stage,
        names: [...result.names],
        count: result.count,
        action_sent: result.action_sent,
        retry: result.retry,
        ...result.reason === undefined ? {} : { reason: result.reason },
        ...result.note === undefined ? {} : { note: result.note },
      }
    },
    presentCall: args => observeCall('Set files', 'edit', args.session_id),
  }))

  if (!enabled.download) return
  ctx.tools.register(defineTool({
    name: 'webpage_download',
    description: 'Page downloads: listen/status/cancel/reveal/save_link. No click; status without task_id = latest; cancel/reveal need task_id; save_link needs a direct file URL (HTML responses are rejected as error_page).',
    parameters: {
      session_id: SESSION_ID_PARAMETER,
      action: { type: 'string', required: true, enum: ['listen', 'status', 'cancel', 'reveal', 'save_link'] },
      task_id: { type: 'string' },
      url: { type: 'string' },
    },
    output: {
      schema: DOWNLOAD_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatDownload(value) }],
    },
    timeoutMs: BROWSER_NAVIGATION_TIMEOUT_MS,
    async execute(args, exec) {
      if ((args.action === 'cancel' || args.action === 'reveal') && args.task_id === undefined) {
        throw new BrowserError('webpage_download cancel/reveal 需要 task_id。未派发。', 'BROWSER_INVALID_PARAMS', {
          dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
        })
      }
      if (args.action === 'save_link' && args.url === undefined) {
        throw new BrowserError('webpage_download save_link 需要 url。未派发。', 'BROWSER_INVALID_PARAMS', {
          dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never',
        })
      }
      const result = await ctx.browser.download({
        sessionId: args.session_id,
        kind: args.action,
        ownerId: '',
        ...args.task_id === undefined ? {} : { taskId: args.task_id },
        ...args.url === undefined ? {} : { url: args.url },
      }, callerOf(exec), exec.signal)
      return {
        session_id: args.session_id,
        action: result.kind,
        phase: result.phase,
        action_sent: result.action_sent,
        retry: result.retry,
        ...result.task_id === undefined ? {} : { task_id: result.task_id },
        ...result.name === undefined ? {} : { name: result.name },
        ...result.reason === undefined ? {} : { reason: result.reason },
        ...result.kind === 'save_link' && result.reason === 'error_page' ? {
          note: '目标返回 text/html 页面而不是文件；save_link 仅适用于直接文件 URL，请改用网页抓取/产物保存或先定位真实下载链接。',
        } : {},
        ...result.size === undefined ? {} : { size: result.size },
        ...result.path === undefined ? {} : { path: result.path },
      }
    },
    presentCall: args => observeCall(
      `Download ${args.action}`,
      args.action === 'status' || args.action === 'reveal' || args.action === 'listen' ? 'read' : 'edit',
      args.session_id,
    ),
  }))
}
