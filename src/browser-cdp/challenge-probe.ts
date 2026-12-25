import { isChallengeText } from '../browser/challenge.ts'

export interface ChallengeFrameFact {
  readonly src: string
  readonly title: string
  readonly visible: boolean
  readonly opaque: boolean
}

export interface ChallengeNodeFact {
  readonly id: string
  readonly className: string
  readonly visible: boolean
}

export interface ChallengeInputFact {
  readonly name: string
  readonly visible: boolean
}

export interface ChallengeFacts {
  readonly iframes: readonly ChallengeFrameFact[]
  readonly nodes: readonly ChallengeNodeFact[]
  readonly scripts: readonly string[]
  readonly text: string
  readonly inputs: readonly ChallengeInputFact[]
}

export type ChallengeState = 'absent' | 'weak' | 'blocking' | 'insufficient' | 'cleared' | 'probe_failed'

export interface ChallengeReport {
  readonly state: ChallengeState
  readonly resolved: boolean
  readonly kinds: readonly string[]
  readonly hint: string
}

export interface ChallengeMemory {
  readonly url: string
  readonly blocking: boolean
}

const NAMED = [
  { kind: 'recaptcha', pattern: /recaptcha|g-recaptcha/i },
  { kind: 'hcaptcha', pattern: /hcaptcha|h-captcha/i },
  { kind: 'turnstile', pattern: /turnstile|cf-turnstile|challenges\.cloudflare|chals\.cloudflare/i },
  { kind: 'cloudflare', pattern: /cloudflare/i },
  { kind: 'geetest', pattern: /geetest/i },
  { kind: 'slider', pattern: /slider-captcha|滑块/i },
] as const

function kindsIn(value: string): string[] {
  return NAMED.filter(entry => entry.pattern.test(value)).map(entry => entry.kind)
}

function hintFor(state: ChallengeState, kinds: readonly string[], takeoverEntry: boolean): string {
  const listed = kinds.length > 0 ? kinds.join(',') : 'none'
  if (state === 'blocking') {
    const where = takeoverEntry
      ? 'Ask the user to press 接管此标签.'
      : 'This browser has no 接管此标签 entry; complete it in that window.'
    return `challenge=blocking kinds=${listed}. ${where} Do not retry the same action. This probe does not change who holds the tab.`
  }
  if (state === 'cleared') {
    return `challenge=cleared resolved=true kinds=${listed}. The earlier visible challenge is gone. This does not mean login succeeded. Take a fresh snapshot for new refs and do not replay the original action.`
  }
  if (state === 'weak') {
    return `challenge=weak kinds=${listed}. A hidden widget, script, or article mention is not a block.`
  }
  if (state === 'insufficient') {
    return `challenge=insufficient kinds=${listed}. A frame could not be inspected. This is not "no challenge" and not a block.`
  }
  if (state === 'probe_failed') {
    return 'challenge=probe_failed. The check failed and the error is kept. This is not "no challenge".'
  }
  return 'challenge=absent resolved=false. Not finding a challenge does not mean login succeeded.'
}

export function parseChallengeFacts(value: unknown): ChallengeFacts | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record['mark'] !== '__dshChallengeProbe' || !Array.isArray(record['iframes']) || !Array.isArray(record['nodes'])) return undefined
  const iframes = record['iframes'].slice(0, 20).flatMap(entry => {
    if (typeof entry !== 'object' || entry === null) return []
    const frame = entry as Record<string, unknown>
    return [{
      src: typeof frame['src'] === 'string' ? frame['src'] : '',
      title: typeof frame['title'] === 'string' ? frame['title'] : '',
      visible: frame['visible'] === true,
      opaque: frame['opaque'] === true,
    }]
  })
  const nodes = record['nodes'].slice(0, 20).flatMap(entry => {
    if (typeof entry !== 'object' || entry === null) return []
    const node = entry as Record<string, unknown>
    return [{
      id: typeof node['id'] === 'string' ? node['id'] : '',
      className: typeof node['className'] === 'string' ? node['className'] : '',
      visible: node['visible'] === true,
    }]
  })
  const scripts = Array.isArray(record['scripts'])
    ? record['scripts'].filter((entry): entry is string => typeof entry === 'string').slice(0, 30)
    : []
  const inputs = Array.isArray(record['inputs'])
    ? record['inputs'].slice(0, 20).flatMap(entry => {
      if (typeof entry !== 'object' || entry === null) return []
      const input = entry as Record<string, unknown>
      return [{ name: typeof input['name'] === 'string' ? input['name'] : '', visible: input['visible'] === true }]
    })
    : []
  return {
    iframes,
    nodes,
    scripts,
    text: typeof record['text'] === 'string' ? record['text'].slice(0, 1500) : '',
    inputs,
  }
}

export function classifyChallenge(
  facts: ChallengeFacts,
  memory: ChallengeMemory | undefined,
  url: string,
  takeoverEntry: boolean,
): { report: ChallengeReport; memory: ChallengeMemory } {
  const blocking = new Set<string>()
  const weak = new Set<string>()
  let opaque = false
  for (const frame of facts.iframes) {
    const label = `${frame.src} ${frame.title}`
    const named = kindsIn(label)
    if (frame.visible && frame.opaque && named.length === 0 && frame.title.trim().length === 0) opaque = true
    for (const kind of named) (frame.visible ? blocking : weak).add(kind)
  }
  for (const node of facts.nodes) {
    for (const kind of kindsIn(`${node.id} ${node.className}`)) (node.visible ? blocking : weak).add(kind)
  }
  for (const script of facts.scripts) {
    for (const kind of kindsIn(script)) if (!blocking.has(kind)) weak.add(kind)
  }
  if (isChallengeText(facts.text)) blocking.add('verification')
  const mentioned = kindsIn(facts.text)
  for (const kind of mentioned) if (!blocking.has(kind)) weak.add(kind)
  const mfaInputPattern = /(?:one[-_\s]?time[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|auth[-_\s]?code|sms[-_\s]?code|verify[-_\s]?code|passcode|otp|\b2fa\b|\bmfa\b|验证码)/i
  const mfaText = /验证码|verification code|one-time code|两步验证/i.test(facts.text)
    || facts.inputs.some(input => mfaInputPattern.test(input.name))
  // 裸 "code" 会误命中 postalCode/promo_code 等普通表单；仅明确安全码字段或配合页面 MFA 文案才判阻塞
  const mfaVisible = facts.inputs.some(input => input.visible && mfaInputPattern.test(input.name))
  if (mfaVisible || (mfaText && facts.inputs.some(input => input.visible))) blocking.add('mfa')
  else if (mfaText) weak.add('mfa')

  let state: ChallengeState = blocking.size > 0 ? 'blocking' : opaque ? 'insufficient' : weak.size > 0 ? 'weak' : 'absent'
  const samePage = memory?.url === url
  if (samePage && memory.blocking && (state === 'absent' || state === 'weak')) state = 'cleared'
  const kinds = [...(state === 'blocking' ? blocking : new Set([...blocking, ...weak]))]
  const report: ChallengeReport = {
    state,
    resolved: state === 'cleared',
    kinds,
    hint: hintFor(state, kinds, takeoverEntry),
  }
  const next: ChallengeMemory = state === 'blocking'
    ? { url, blocking: true }
    : state === 'cleared' || state === 'absent' || state === 'weak'
      ? { url, blocking: false }
      : memory ?? { url, blocking: false }
  return { report, memory: next }
}

export function failedChallenge(takeoverEntry: boolean): { report: ChallengeReport; memory?: undefined } {
  return {
    report: {
      state: 'probe_failed',
      resolved: false,
      kinds: [],
      hint: hintFor('probe_failed', [], takeoverEntry),
    },
  }
}
