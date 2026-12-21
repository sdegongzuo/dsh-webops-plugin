import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, CDP_ENDPOINT_ENV } from './index.ts'
import type { CdpBrowserProvider } from './provider.ts'
import type { Context } from '@deepseek-ai/cordis'

function fakeContext(registered: CdpBrowserProvider[]): Context {
  return {
    browser: {
      registerProvider: (provider: CdpBrowserProvider): void => {
        registered.push(provider)
      },
    },
    effect: (): void => undefined,
  } as unknown as Context
}

function applyOnce(config: Parameters<typeof apply>[1] = {}): CdpBrowserProvider {
  const registered: CdpBrowserProvider[] = []
  apply(fakeContext(registered), config)
  const provider = registered[0]
  if (provider === undefined) throw new Error('apply() 没有注册 provider')
  return provider
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('browser-cdp 入口', () => {
  it('把 provider 注册进 ctx.browser，并带上配置里的端点', () => {
    const provider = applyOnce({ endpoint: 'http://127.0.0.1:9333' })

    expect(provider).toBeDefined()
    expect(Object.keys(provider)).toContain('config')
  })

  it('让环境变量盖掉配置里的端点', () => {
    vi.stubEnv(CDP_ENDPOINT_ENV, 'http://127.0.0.1:9444')
    const provider = applyOnce({ endpoint: 'http://127.0.0.1:9222' })

    expect(configOf(provider).endpoint).toBe('http://127.0.0.1:9444')
  })

  it('环境变量为空串时按「没设」处理，仍然用配置里的端点', () => {
    vi.stubEnv(CDP_ENDPOINT_ENV, '')
    const provider = applyOnce({ endpoint: 'http://127.0.0.1:9222' })

    expect(configOf(provider).endpoint).toBe('http://127.0.0.1:9222')
  })

  it('既没配端点也没设环境变量时，落到默认端点', () => {
    vi.stubEnv(CDP_ENDPOINT_ENV, '')
    const provider = applyOnce({})

    expect(configOf(provider).endpoint).toBe('http://127.0.0.1:9222')
  })
})

function configOf(provider: CdpBrowserProvider): { endpoint: string } {
  return (provider as unknown as { config: { endpoint: string } }).config
}
