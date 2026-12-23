import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { buildChromeUserAgent } = createRequire(import.meta.url)('./user-agent.cjs') as {
  buildChromeUserAgent: (chromeVersion: unknown, platform?: string) => string
}

describe('Electron 宿主标准 Chrome User-Agent', () => {
  it('保留精确 Chromium 版本且不含 Electron 或宿主应用标识', () => {
    const ua = buildChromeUserAgent('152.0.7977.169', 'win32')
    expect(ua).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.169 Safari/537.36')
    expect(ua).not.toMatch(/Electron|dsh-desktop|@deepseek-ai/iu)
  })

  it('按平台选择 UA 平台段且未知平台回退 Windows', () => {
    expect(buildChromeUserAgent('152.0.7977.169', 'darwin')).toContain('Macintosh; Intel Mac OS X 10_15_7')
    expect(buildChromeUserAgent('152.0.7977.169', 'linux')).toContain('X11; Linux x86_64')
    expect(buildChromeUserAgent('152.0.7977.169', 'freebsd')).toContain('Windows NT 10.0; Win64; x64')
  })

  it('拒绝非法 Chromium 版本号而非拼出不完整 UA', () => {
    for (const bad of ['', '152', '152.0.0', undefined, 152]) {
      expect(() => buildChromeUserAgent(bad)).toThrow(/Chromium 版本号无效/u)
    }
  })
})
