import { describe, expect, it } from 'vitest'
import { classifyChallenge, failedChallenge, type ChallengeFacts, type ChallengeMemory } from './challenge-probe.ts'

const empty = { iframes: [], nodes: [], scripts: [], text: '', inputs: [] } satisfies ChallengeFacts

function frame(patch: Partial<ChallengeFacts['iframes'][number]>): ChallengeFacts['iframes'][number] {
  return { src: '', title: '', visible: false, opaque: false, ...patch }
}

describe('challenge probe', () => {
  it('把隐藏组件和文章提及当成弱信号，不拦截', () => {
    const hidden = classifyChallenge({
      ...empty,
      nodes: [{ id: '', className: 'g-recaptcha', visible: false }],
    }, undefined, 'http://lab', true)
    expect(hidden.report.state).toBe('weak')
    expect(hidden.report.resolved).toBe(false)
    const article = classifyChallenge({ ...empty, text: '这篇文章介绍 reCAPTCHA 的原理' }, undefined, 'http://lab', true)
    expect(article.report.state).toBe('weak')
    expect(article.report.hint).not.toContain('接管此标签')
  })

  it('延迟出现后才算阻塞，单页应用移除后才算解除，再次出现又算阻塞', () => {
    const waiting = classifyChallenge(empty, undefined, 'http://lab', true)
    expect(waiting.report).toMatchObject({ state: 'absent', resolved: false })
    const shown = classifyChallenge({
      ...empty,
      iframes: [frame({ title: 'recaptcha', visible: true })],
      text: "I'm not a robot",
    }, waiting.memory, 'http://lab', true)
    expect(shown.report.state).toBe('blocking')
    expect(shown.report.hint).toContain('接管此标签')
    expect(shown.report.hint).toContain('does not change who holds the tab')
    const removed = classifyChallenge({
      ...empty,
      iframes: [frame({ title: 'recaptcha', visible: false })],
    }, shown.memory, 'http://lab', true)
    expect(removed.report).toMatchObject({ state: 'cleared', resolved: true })
    expect(removed.report.hint).toContain('does not mean login succeeded')
    const again = classifyChallenge({
      ...empty,
      iframes: [frame({ title: 'recaptcha', visible: true })],
    }, removed.memory, 'http://lab', true)
    expect(again.report.state).toBe('blocking')
  })

  it('跨域看不清、探测失败和首次没发现是三件事', () => {
    const opaque = classifyChallenge({
      ...empty,
      iframes: [frame({ visible: true, opaque: true })],
    }, undefined, 'http://lab', false)
    expect(opaque.report.state).toBe('insufficient')
    expect(opaque.report.hint).toContain('not "no challenge"')
    expect(failedChallenge(false).report.state).toBe('probe_failed')
    const first = classifyChallenge(empty, undefined, 'http://lab', false)
    expect(first.report.resolved).toBe(false)
    expect(first.report.hint).toContain('does not mean login succeeded')
  })

  it('验证码要有可见输入才算阻塞，换页不把上一页的挑战算成已解除', () => {
    const mentioned = classifyChallenge({ ...empty, text: '请输入验证码' }, undefined, 'http://lab', true)
    expect(mentioned.report.state).toBe('weak')
    const asking = classifyChallenge({
      ...empty,
      text: '请输入验证码',
      inputs: [{ name: 'one-time-code', visible: true }],
    }, undefined, 'http://lab', true)
    expect(asking.report.kinds).toContain('mfa')
    expect(asking.report.state).toBe('blocking')
    const previous: ChallengeMemory = { url: 'http://lab/login', blocking: true }
    const otherPage = classifyChallenge(empty, previous, 'http://lab/home', true)
    expect(otherPage.report.state).toBe('absent')
  })

  it('没有接管入口时不假装有那个按钮', () => {
    const shown = classifyChallenge({
      ...empty,
      iframes: [frame({ src: 'https://challenges.cloudflare.com/turnstile', visible: true })],
    }, undefined, 'http://lab', false)
    expect(shown.report.hint).toContain('no 接管此标签 entry')
    expect(shown.report.hint).not.toContain('Ask the user to press')
  })

  it('普通结账页的 Postal Code / Zip Code / Promo Code 输入框不误报 blocking mfa（session-a8387cde 回归）', () => {
    const checkout = classifyChallenge({
      ...empty,
      text: 'Checkout: Your Information First Name Last Name Zip/Postal Code Continue',
      inputs: [
        { name: 'firstName', visible: true },
        { name: 'lastName', visible: true },
        { name: 'postalCode', visible: true },
        { name: 'promo_code', visible: true },
      ],
    }, undefined, 'https://www.saucedemo.com/checkout-step-one.html', true)
    expect(checkout.report.state).toBe('absent')
    expect(checkout.report.kinds).not.toContain('mfa')
  })

  it.each(['verification_code', 'otpCode', 'sms_otp', 'totp_input', 'otp1'])('保留验证字段 %s 的阻塞提示', name => {
    const realOtp = classifyChallenge({
      ...empty,
      inputs: [{ name, visible: true }],
    }, undefined, 'https://example.com/verify', true)
    expect(realOtp.report.state).toBe('blocking')
    expect(realOtp.report.kinds).toContain('mfa')
  })
})
