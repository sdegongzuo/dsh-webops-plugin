import type { BrowserSnapshot } from './types.ts'
import { isChallengeText, isChallengeTitle } from './challenge.ts'

const HUMAN_CHALLENGE_KINDS = new Set(['recaptcha', 'hcaptcha', 'geetest', 'slider', 'mfa'])
const HUMAN_CHALLENGE_TEXT = /(?:recaptcha|hcaptcha|geetest|滑块验证|拖动滑块|短信验证码|输入验证码|one[- ]time code|verification code)/iu

export interface ChallengeObservation {
  readonly challenge: boolean
  readonly humanRequired: boolean
  readonly kinds: readonly string[]
}

/** 只读取观察结果，不模拟点击或绕过；明确要求真人的类型在首轮即跳过等待。 */
export function observeChallenge(snapshot: BrowserSnapshot): ChallengeObservation {
  const kinds = snapshot.challenge?.kinds ?? []
  const blocking = snapshot.challenge?.state === 'blocking'
  const cleared = snapshot.challenge?.state === 'cleared'
  const weak = snapshot.challenge?.state === 'weak'
  const titleChallenge = isChallengeTitle(snapshot.title)
  const textChallenge = isChallengeText(snapshot.outline)
  // weak 只压制零散组件/文章提及；标题或明确挑战文案仍必须按挑战处理。
  const challenge = blocking || (!cleared && (titleChallenge || textChallenge))
  const pageText = `${snapshot.title ?? ''}\n${snapshot.outline ?? ''}`
  const humanKinds = kinds.filter(kind => HUMAN_CHALLENGE_KINDS.has(kind))
  const humanRequired = humanKinds.length > 0 || HUMAN_CHALLENGE_TEXT.test(pageText.slice(0, 4000))
  return { challenge, humanRequired, kinds: humanKinds.length > 0 ? humanKinds : kinds }
}

export type OriginGateResult = 'probe' | 'proceed' | 'paused'

interface OriginEntry {
  status: 'probing' | 'healthy' | 'paused'
  readonly promise: Promise<boolean>
  readonly resolve: (proceed: boolean) => void
}

/** 同一 origin 首次请求作为挑战探针；持续挑战后暂停该 origin 后续请求，其他 origin 不受影响。 */
export class OriginFetchGate {
  private readonly origins = new Map<string, OriginEntry>()

  async acquire(origin: string, wait: (promise: Promise<boolean>, signal: AbortSignal) => Promise<boolean>, signal: AbortSignal): Promise<OriginGateResult> {
    const current = this.origins.get(origin)
    if (current === undefined) {
      let resolve!: (proceed: boolean) => void
      const promise = new Promise<boolean>(done => { resolve = done })
      this.origins.set(origin, { status: 'probing', promise, resolve })
      return 'probe'
    }
    if (current.status === 'healthy') return 'proceed'
    if (current.status === 'paused') return 'paused'
    return await wait(current.promise, signal) ? 'proceed' : 'paused'
  }

  release(origin: string, healthy: boolean): void {
    const current = this.origins.get(origin)
    if (current === undefined || current.status !== 'probing') return
    current.status = healthy ? 'healthy' : 'paused'
    current.resolve(healthy)
  }

  pause(origin: string): void {
    const current = this.origins.get(origin)
    if (current === undefined) return
    if (current.status === 'probing') {
      current.status = 'paused'
      current.resolve(false)
    } else if (current.status === 'healthy') {
      this.origins.set(origin, { status: 'paused', promise: Promise.resolve(false), resolve: () => undefined })
    }
  }

  isPaused(origin: string): boolean {
    return this.origins.get(origin)?.status === 'paused'
  }
}
