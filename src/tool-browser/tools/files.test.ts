import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { registerFiles } from './files.ts'

function mountDownload(result: Record<string, unknown>) {
  let tool: { description?: string; execute: (args: Record<string, unknown>, exec: unknown) => Promise<Record<string, unknown>> } | undefined
  const ctx = {
    tools: { register(definition: typeof tool) { tool = definition } },
    browser: { download: async () => result },
  } as unknown as Context
  registerFiles(ctx, { upload: false, download: true })
  return tool!
}

describe('webpage_download save_link 提示', () => {
  it('描述明确 save_link 仅接受直接文件 URL，HTML 响应拒绝为 error_page', () => {
    const tool = mountDownload({})
    expect(tool.description).toContain('save_link needs a direct file URL (HTML responses are rejected as error_page)')
  })

  it('save_link 返回 error_page 时带中文说明并渲染进文本回执', async () => {
    const tool = mountDownload({
      kind: 'save_link', phase: 'failed', action_sent: 'true', retry: 'never', reason: 'error_page',
    })
    const exec = { agent: { id: 'file-test' } }
    const value = await tool.execute({ session_id: 's1', action: 'save_link', url: 'https://example.com/page' }, exec)
    expect(value).toMatchObject({ reason: 'error_page' })
    expect(String(value.note)).toContain('目标返回 text/html 页面而不是文件')
    expect(String(value.note)).toContain('save_link 仅适用于直接文件 URL')
    expect(value).not.toHaveProperty('error')
  })
})
