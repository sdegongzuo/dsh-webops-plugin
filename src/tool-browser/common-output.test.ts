import { describe, expect, it } from 'vitest'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { SESSION_OUTPUT_SCHEMA, formatSessionOutput, toSessionOutput } from './common-output.ts'
import type { BrowserSession } from '../browser/index.ts'

function session(navigation: BrowserSession['navigation']): BrowserSession {
  return { id: 't1', url: 'https://example.com/final', title: 'Example', epoch: 2, navigation } as unknown as BrowserSession
}

describe('会话回执主文档 HTTP 状态', () => {
  it('展示最终状态、重定向链并保留结构化字段', () => {
    const output = toSessionOutput(session({
      finalUrl: 'https://example.com/final', status: 200, statusText: 'OK', statusKnown: true,
      redirects: [{ url: 'https://example.com/old', status: 302 }], source: 'network',
    }))
    expect(output).toMatchObject({
      final_url: 'https://example.com/final', http_status: 200, http_status_text: 'OK',
      redirects: [{ url: 'https://example.com/old', status: 302 }],
    })
    const text = formatSessionOutput(output)
    expect(text).toContain('http_status=200 OK · redirects=302 https://example.com/old')
    expect(validateJsonSchemaValue(SESSION_OUTPUT_SCHEMA as never, output)).toEqual([])
  })

  it('状态未知与导航网络错误显式标记，不伪装成功状态', () => {
    const unknown = toSessionOutput(session({ requestedUrl: 'https://example.com/', statusKnown: false, source: 'unknown' }))
    expect(unknown).toMatchObject({ status_unknown: true })
    expect(unknown.http_status).toBeUndefined()
    expect(formatSessionOutput(unknown)).toContain('http_status=unknown')
    expect(validateJsonSchemaValue(SESSION_OUTPUT_SCHEMA as never, unknown)).toEqual([])
    const failed = toSessionOutput(session({ requestedUrl: 'https://example.com/', statusKnown: false, networkError: 'net::ERR_FAILED', source: 'network' }))
    expect(formatSessionOutput(failed)).toContain('navigation_error=net::ERR_FAILED')
    expect(formatSessionOutput(failed)).toContain('http_status=unknown')
  })

  it('旧提供方没有导航数据时不额外添加状态行', () => {
    const output = toSessionOutput(session(undefined))
    expect(output).not.toHaveProperty('http_status')
    expect(output).not.toHaveProperty('status_unknown')
    expect(formatSessionOutput(output)).not.toContain('http_status=')
  })
})
