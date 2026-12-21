export const MAX_COMPOSE_STEPS = 32

export interface ComposeOptions {
  readonly steps?: readonly string[]
  readonly cancel?: boolean
}

export type ComposePlan =
  | { readonly ok: true; readonly candidates: readonly string[]; readonly outcome: 'committed' | 'cancelled' }
  | { readonly ok: false; readonly error: 'invalid-steps' | 'too-many-candidates' }

export function planComposition(value: string, options?: ComposeOptions): ComposePlan {
  const cancel = options?.cancel === true
  const steps = options?.steps
  if (steps !== undefined && (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_COMPOSE_STEPS
    || steps.some(step => typeof step !== 'string' || step.length === 0))) {
    return { ok: false, error: 'invalid-steps' }
  }
  const candidates = steps !== undefined ? [...steps] : [value]
  if (!cancel && candidates[candidates.length - 1] !== value) {
    if (candidates.length >= MAX_COMPOSE_STEPS) return { ok: false, error: 'too-many-candidates' }
    candidates.push(value)
  }
  return { ok: true, candidates, outcome: cancel ? 'cancelled' : 'committed' }
}