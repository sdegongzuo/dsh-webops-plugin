import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpCdpTransport, type CdpNewTabOptions, type CdpTarget } from '../browser-cdp/protocol.ts'
import { CdpBrowserProvider } from '../browser-cdp/provider.ts'
import { BrowserError } from '../browser/types.ts'
import { ElectronWindowTransport } from './transport.ts'
import type { TabHostChannel } from './bridge.ts'

const {
  EGRESS_CONFIG_FILENAME,
  formatEgressOptions,
  loadEgressConfig,
  matchDomainRule,
  resolveEgress,
  validateProxyUrl,
} = createRequire(import.meta.url)('./egress-proxy.cjs') as {
  EGRESS_CONFIG_FILENAME: string
  formatEgressOptions: (config: unknown) => string[]
  loadEgressConfig: (options?: { env?: Record<string, string | undefined>; execPath?: string; userDataDir?: string }) => {
    default: string
    profiles: Record<string, { url: string; proxyRules: string }>
    rules: Record<string, string>
  }
  matchDomainRule: (rules: Record<string, string>, hostname: string) => string | undefined
  resolveEgress: (config: unknown, options?: { explicit?: string; url?: string }) => {
    name: string
    mode: 'system' | 'direct' | 'fixed_servers'
    partition?: string
    proxyRules?: string
    explicit: boolean
  }
  validateProxyUrl: (raw: string, name: string) => { url: string; proxyRules: string }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-egress-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('egress-proxy 配置与规则解析', () => {
  it('无配置文件时默认使用 system 并内置 direct', () => {
    const userDataDir = makeTempDir()
    const config = loadEgressConfig({ env: {}, execPath: 'D:\\app\\DeepSeek Harness.exe', userDataDir })
    expect(config.default).toBe('system')
    expect(formatEgressOptions(config)).toEqual(['system', 'direct'])
    expect(resolveEgress(config, { url: 'https://example.com/' })).toEqual({
      name: 'system',
      mode: 'system',
      explicit: false,
    })
    expect(resolveEgress(config, { explicit: 'direct', url: 'https://example.com/' })).toEqual({
      name: 'direct',
      mode: 'direct',
      partition: 'persist:egress-direct',
      explicit: true,
    })
  })

  it('从 egress-proxy.json 加载命名代理与域名规则，支持最长后缀与边界匹配', () => {
    const userDataDir = makeTempDir()
    writeFileSync(join(userDataDir, EGRESS_CONFIG_FILENAME), JSON.stringify({
      default: 'system',
      profiles: {
        clash: 'http://127.0.0.1:7897',
        socks: 'socks5://127.0.0.1:1080',
      },
      rules: {
        'bqduo.cc': 'direct',
        'api.bqduo.cc': 'clash',
        '*.socks.test': 'socks',
      },
    }), 'utf8')

    const config = loadEgressConfig({ env: {}, execPath: 'D:\\app\\DeepSeek Harness.exe', userDataDir })
    expect(formatEgressOptions(config)).toEqual(['system', 'direct', 'clash', 'socks'])

    expect(resolveEgress(config, { url: 'https://bqduo.cc/book/1' })).toEqual({
      name: 'direct',
      mode: 'direct',
      partition: 'persist:egress-direct',
      explicit: false,
    })
    expect(resolveEgress(config, { url: 'https://www.bqduo.cc/' }).name).toBe('direct')
    expect(resolveEgress(config, { url: 'https://api.bqduo.cc/' })).toEqual({
      name: 'clash',
      mode: 'fixed_servers',
      partition: 'persist:egress-profile-clash',
      proxyRules: 'http://127.0.0.1:7897',
      explicit: false,
    })
    expect(resolveEgress(config, { url: 'https://sub.socks.test/' })).toEqual({
      name: 'socks',
      mode: 'fixed_servers',
      partition: 'persist:egress-profile-socks',
      proxyRules: 'socks5://127.0.0.1:1080',
      explicit: false,
    })
    expect(matchDomainRule(config.rules, 'notbqduo.cc')).toBeUndefined()
    expect(resolveEgress(config, { url: 'https://notbqduo.cc/' }).name).toBe('system')

    // 显式指定覆盖域名规则
    expect(resolveEgress(config, { explicit: 'system', url: 'https://bqduo.cc/' })).toEqual({
      name: 'system',
      mode: 'system',
      explicit: true,
    })
  })

  it('环境变量优先级高于 egress-proxy.json，支持 domain=egress 简写规则', () => {
    const userDataDir = makeTempDir()
    writeFileSync(join(userDataDir, EGRESS_CONFIG_FILENAME), JSON.stringify({
      default: 'system',
      profiles: { clash: 'http://127.0.0.1:7890' },
      rules: { 'bqduo.cc': 'clash' },
    }), 'utf8')

    const config = loadEgressConfig({
      userDataDir,
      execPath: 'D:\\app\\DeepSeek Harness.exe',
      env: {
        DSH_BROWSER_EGRESS_DEFAULT: 'direct',
        DSH_BROWSER_EGRESS_PROFILES: '{"clash":"http://127.0.0.1:7897"}',
        DSH_BROWSER_EGRESS_RULES: 'bqduo.cc=direct,openai.com=clash',
      },
    })
    expect(config.default).toBe('direct')
    expect(config.profiles['clash']?.proxyRules).toBe('http://127.0.0.1:7897')
    expect(config.rules).toEqual({ 'bqduo.cc': 'direct', 'openai.com': 'clash' })
  })

  it('拒绝未知 egress、带凭据代理 URL、覆盖内置名、缺端口和非法协议', () => {
    const userDataDir = makeTempDir()
    const config = loadEgressConfig({ env: {}, execPath: 'D:\\app\\DeepSeek Harness.exe', userDataDir })
    expect(() => resolveEgress(config, { explicit: 'missing' })).toThrow(/未配置.*system, direct/u)
    try {
      resolveEgress(config, { explicit: 'missing' })
    } catch (error) {
      expect((error as { code?: string }).code).toBe('BROWSER_INVALID_PARAMS')
    }

    expect(() => validateProxyUrl('http://user:pass@127.0.0.1:7897', 'p')).toThrow(/用户名或密码/u)
    expect(() => validateProxyUrl('http://127.0.0.1', 'p')).toThrow(/host:port/u)
    expect(() => validateProxyUrl('ftp://127.0.0.1:21', 'p')).toThrow(/仅支持/u)
    expect(() => validateProxyUrl('http://127.0.0.1:7897/path', 'p')).toThrow(/路径/u)

    expect(() => loadEgressConfig({
      userDataDir,
      execPath: 'D:\\app\\DeepSeek Harness.exe',
      env: { DSH_BROWSER_EGRESS_PROFILES: '{"direct":"http://127.0.0.1:7897"}' },
    })).toThrow(/内置 egress/u)
  })
})

describe('egress 参数透传与非 Electron 显式拒绝', () => {
  it('ElectronWindowTransport 透传 egress 与 targetUrl 给 bridge.open / bridge.fetchResources', async () => {
    const openMock = vi.fn(async () => ({ id: 't1', url: 'about:blank', title: '', active: false, egress: 'direct' }))
    const fetchMock = vi.fn(async () => [{ url: 'https://bqduo.cc/', ok: true, status: 200 }])
    const fakeBridge = {
      isClosed: false,
      open: openMock,
      fetchResources: fetchMock,
      onClose: () => () => undefined,
      dispose: async () => undefined,
    } as unknown as TabHostChannel

    const transport = new ElectronWindowTransport(
      { electronPath: 'electron', hostScript: 'host.cjs' },
      async () => fakeBridge,
    )

    const target = await transport.newTab('about:blank', undefined, undefined, true, {
      egress: 'direct',
      targetUrl: 'https://bqduo.cc/',
    })
    expect(openMock).toHaveBeenCalledWith('about:blank', {
      keepAlive: false,
      foreground: false,
      egress: 'direct',
      targetUrl: 'https://bqduo.cc/',
    })
    expect(target.egress).toBe('direct')

    await transport.fetchResources({ urls: ['https://bqduo.cc/'], egress: 'direct' })
    expect(fetchMock).toHaveBeenCalledWith({ urls: ['https://bqduo.cc/'], egress: 'direct' })
  })

  it('HttpCdpTransport 与无 fetchResources 的 CDP provider 对显式 egress 显式失败', async () => {
    const http = new HttpCdpTransport('http://127.0.0.1:9222')
    await expect(http.newTab('https://bqduo.cc/', undefined, undefined, false, { egress: 'direct' }))
      .rejects.toMatchObject({ code: 'BROWSER_NOT_IMPLEMENTED' })

    const newTabSpy = vi.fn(async (_url: string, _signal?: AbortSignal, _ticket?: unknown, _bg?: boolean, _options?: CdpNewTabOptions): Promise<CdpTarget> => {
      throw new BrowserError('unsupported', 'BROWSER_NOT_IMPLEMENTED')
    })
    const provider = new CdpBrowserProvider(
      { endpoint: 'http://127.0.0.1:9222', commandTimeoutMs: 5000, navigationTimeoutMs: 5000 },
      {
        version: async () => ({ browser: 'Chrome', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser' }),
        list: async () => [],
        newTab: newTabSpy,
        closeTarget: async () => undefined,
        connect: async () => { throw new Error('unused') },
      },
    )
    const [resource] = await provider.fetchL0({ sessionId: 's1', urls: ['https://bqduo.cc/'], egress: 'direct' })
    expect(resource).toMatchObject({ ok: false, errorCode: 'L0_UNAVAILABLE' })
  })
})
