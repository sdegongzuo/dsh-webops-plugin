import { describe, expect, it } from 'vitest'
import { isChallengePage, isChallengeSnapshot, isChallengeText, isChallengeTitle } from './challenge.ts'
import { observeChallenge, OriginFetchGate } from './challenge-flow.ts'
import type { BrowserSnapshot } from './types.ts'

describe('统一挑战页判定', () => {
  it('识别会话中出现的 Cloudflare 中文挑战页、搜狗与百度验证页', () => {
    expect(isChallengePage({
      title: '请稍候…',
      text: '# www.wenliangjz.com ## 正在进行安全验证 本网站使用安全服务防护恶意自动程序。',
    })).toBe(true)
    expect(isChallengePage({
      title: '搜狗搜索',
      text: 'SourceVerifyCode：59afdaadbaaa 此验证码用于确认这些请求是您的正常行为而不是自动程序发出的。',
    })).toBe(true)
    expect(isChallengePage({ title: '百度安全验证', text: '请完成安全验证' })).toBe(true)
    expect(isChallengePage({ title: 'Just a moment...', text: 'Verify you are human' })).toBe(true)
    expect(isChallengePage({ title: 'Verify Yourself', text: 'Access denied' })).toBe(true)
  })

  it('普通正文和长文中的零散词不因大小写误判', () => {
    expect(isChallengePage({ title: '蛊魔 第一章', text: '正文内容，讨论 captcha 的历史与实现。'.repeat(20) })).toBe(false)
    expect(isChallengePage({ title: 'Example', text: 'plain article content long enough to read normally.'.repeat(4) })).toBe(false)
    expect(isChallengeText(undefined)).toBe(false)
    expect(isChallengeTitle(undefined)).toBe(false)
  })

  it('快照 challenge 探测为 blocking 时同样未就绪', () => {
    expect(isChallengeSnapshot({ title: 'Example', outline: '正文', challenge: { state: 'blocking' } })).toBe(true)
    expect(isChallengeSnapshot({ title: 'Example', outline: '正文', challenge: { state: 'weak' } })).toBe(false)
  })

  it('observeChallenge 复用统一判定并正确区分 cleared/weak/humanRequired', () => {
    const challengeOf = (state: 'cleared' | 'weak' | 'blocking' | 'insufficient' | 'probe_failed', kinds: string[] = []) => ({ state, resolved: state === 'cleared', kinds, hint: '' })
    const base: BrowserSnapshot = {
      kind: 'snapshot', sessionId: 's1', epoch: 1, url: 'https://example.com/', title: 'Example',
      outline: '正文', refs: [], truncated: false, outlineLines: 1,
    }
    expect(observeChallenge({ ...base, title: '百度安全验证', outline: '请完成安全验证' })).toMatchObject({ challenge: true })
    expect(observeChallenge({ ...base, title: 'Just a moment...', outline: 'Verify you are human', challenge: challengeOf('cleared') }).challenge).toBe(false)
    expect(observeChallenge({ ...base, title: 'Release notes', outline: 'Release notes: added reCAPTCHA and Turnstile integration. Product changes. '.repeat(10), challenge: challengeOf('weak') }).challenge).toBe(false)
    expect(observeChallenge({ ...base, title: '人机验证', outline: '请完成人机验证 recaptcha 后继续访问。', challenge: challengeOf('weak', ['recaptcha']) })).toMatchObject({
      challenge: true, humanRequired: true, kinds: ['recaptcha'],
    })
    expect(observeChallenge({ ...base, title: 'Example', outline: '请完成人机验证 recaptcha 后继续访问。', challenge: challengeOf('weak', ['recaptcha']) })).toMatchObject({
      challenge: true, humanRequired: true, kinds: ['recaptcha'],
    })
    expect(observeChallenge({ ...base, title: 'Just a moment...', outline: 'Verify you are human', challenge: challengeOf('blocking') })).toMatchObject({ challenge: true })
    expect(observeChallenge({ ...base, title: '人机验证', outline: '请完成滑块验证 recaptcha', challenge: challengeOf('blocking', ['recaptcha']) })).toMatchObject({
      challenge: true, humanRequired: true, kinds: ['recaptcha'],
    })
    expect(observeChallenge({ ...base, title: 'Release notes', outline: 'Added reCAPTCHA and Turnstile. Product changes. '.repeat(10) })).toMatchObject({
      challenge: false,
    })
  })

  it('OriginFetchGate 首请求探针、健康后放行、持续挑战暂停同 origin', async () => {
    const gate = new OriginFetchGate()
    const noWait = (promise: Promise<boolean>) => promise
    const signal = new AbortController().signal
    expect(await gate.acquire('https://a.test', noWait, signal)).toBe('probe')
    const waiting = gate.acquire('https://a.test', noWait, signal)
    expect(await gate.acquire('https://b.test', noWait, signal)).toBe('probe')
    gate.release('https://b.test', false)
    expect(await gate.acquire('https://b.test', noWait, signal)).toBe('paused')
    expect(gate.isPaused('https://b.test')).toBe(true)
    gate.release('https://a.test', true)
    expect(await waiting).toBe('proceed')
    expect(await gate.acquire('https://a.test', noWait, signal)).toBe('proceed')
    gate.pause('https://a.test')
    expect(gate.isPaused('https://a.test')).toBe(true)
    expect(await gate.acquire('https://a.test', noWait, signal)).toBe('paused')
  })
})
