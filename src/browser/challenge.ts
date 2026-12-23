const CHALLENGE_TEXT_LIMIT = 8000
const CHALLENGE_TEXT_PATTERN = /正在进行安全验证|安全服务防护恶意自动程序|安全验证码|百度安全验证|SourceVerifyCode|此验证码用于确认|请完成(?:安全|滑块)?验证|\b(?:recaptcha|hcaptcha|verify you are human|i am not a robot|cf-chl|challenge-platform|just a moment|verify yourself|turnstile|attention required)\b|sorry, you have been blocked/iu
const CHALLENGE_TITLE_PATTERN = /请稍候|安全验证|人机验证|安全验证码|百度安全验证|\b(?:recaptcha|hcaptcha|just a moment|verify yourself|attention required)\b/iu

export function isChallengeText(text: string | undefined): boolean {
  return typeof text === 'string' && CHALLENGE_TEXT_PATTERN.test(text.slice(0, CHALLENGE_TEXT_LIMIT))
}

export function isChallengeTitle(title: string | undefined): boolean {
  return typeof title === 'string' && CHALLENGE_TITLE_PATTERN.test(title.slice(0, 200))
}

export function isChallengePage(page: { readonly title?: string | undefined; readonly text?: string | undefined }): boolean {
  return isChallengeTitle(page.title) || isChallengeText(page.text)
}

export function isChallengeSnapshot(snapshot: {
  readonly title?: string | undefined
  readonly outline?: string | undefined
  readonly challenge?: { readonly state?: string | undefined } | undefined
}): boolean {
  if (snapshot.challenge?.state === 'blocking') return true
  return isChallengePage({ title: snapshot.title, text: snapshot.outline })
}
