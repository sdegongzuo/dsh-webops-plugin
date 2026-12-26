import { describe, expect, it } from 'vitest'
import { buildCausalEvidence } from './causal.ts'

describe('被动因果取证窗口', () => {
  it('窗口内无异常时返回空数组（正常 0 输出）', () => {
    const evidence = buildCausalEvidence(
      [{ level: 'log', text: 'normal', timestamp: 2000, source: 'runtime' }],
      [
        { ts: 1000, url: 'https://old.example/api', status: 500, phase: 'finished' },
        { ts: 2000, url: 'https://ok.example/api', status: 200, phase: 'finished' },
      ],
      1500,
    )
    expect(evidence).toEqual([])
  })

  it('收集 HTTP >= 400、请求失败、console.error 与异常，最多 5 条并按时间排序', () => {
    const evidence = buildCausalEvidence(
      [
        { level: 'error', text: 'console boom', timestamp: 2100, source: 'log' },
        { level: 'error', text: 'TypeError: x is undefined', timestamp: 2200, source: 'runtime' },
        { level: 'log', text: 'ignored', timestamp: 2300, source: 'runtime' },
      ],
      [
        { ts: 2000, url: 'https://api.example.com/save', status: 500, phase: 'finished' },
        { ts: 2050, url: 'https://api.example.com/upload', phase: 'failed', errorText: 'net::ERR_FAILED' },
        { ts: 2400, url: 'https://api.example.com/a', status: 404, phase: 'finished' },
        { ts: 2500, url: 'https://api.example.com/b', status: 403, phase: 'finished' },
        { ts: 2600, url: 'https://api.example.com/c', status: 429, phase: 'finished' },
      ],
      1950,
    )
    expect(evidence).toHaveLength(5)
    expect(evidence.map(item => item.type)).toEqual([
      'http_error', 'network_failed', 'console_error', 'exception', 'http_error',
    ])
    expect(evidence[0]).toMatchObject({ status: 500, url: 'https://api.example.com/save' })
    expect(evidence[1]?.summary).toContain('net::ERR_FAILED')
    expect(evidence[2]?.summary).toContain('console boom')
    expect(evidence[3]?.summary).toContain('TypeError')
  })

  it('网络条目 ts 为 NaN 或缺失时不穿透时间窗，起点边界值保留', () => {
    const evidence = buildCausalEvidence([], [
      { ts: Number.NaN, url: 'https://nan.example/api', status: 500, phase: 'finished' },
      { ts: 1999, url: 'https://old.example/api', status: 500, phase: 'finished' },
      { ts: 2000, url: 'https://edge.example/api', status: 500, phase: 'finished' },
    ], 2000)
    expect(evidence.map(item => item.url)).toEqual(['https://edge.example/api'])
  })

  it('重复异常去重且窗口起点之前的旧事件不误报', () => {
    const evidence = buildCausalEvidence(
      [
        { level: 'error', text: 'same', timestamp: 3000, source: 'log' },
        { level: 'error', text: 'same', timestamp: 3001, source: 'log' },
        { level: 'error', text: 'old', timestamp: 100, source: 'log' },
      ],
      [],
      2990,
    )
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({ type: 'console_error', summary: 'same' })
  })

  it('脱敏异常网络 URL 中的敏感参数与凭据，保留非敏感参数', () => {
    const evidence = buildCausalEvidence([], [
      { ts: 2000, method: 'GET', url: 'https://api.example.com/fail?api_key=SECRET&rev=2', status: 500, phase: 'finished' },
      { ts: 2010, method: 'GET', url: 'https://user:pass@api.example.com/net#token=SECRET', phase: 'failed', errorText: 'net::ERR_FAILED' },
      { ts: 2020, method: 'GET', url: 'https://api.example.com/target?rev=2', status: 404, phase: 'finished' },
    ], 1900)
    expect(evidence.map(item => item.url)).toEqual([
      'https://api.example.com/fail?api_key=%5Bredacted%5D&rev=2',
      'https://user:redacted@api.example.com/net#token=%5Bredacted%5D',
      'https://api.example.com/target?rev=2',
    ])
    expect(JSON.stringify(evidence)).not.toContain('SECRET')
    expect(JSON.stringify(evidence)).not.toContain(':pass@')
  })
})
