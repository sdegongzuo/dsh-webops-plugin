import { describe, expect, it } from 'vitest'
import { isChallengePage, isChallengeSnapshot, isChallengeText, isChallengeTitle } from './challenge.ts'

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
})