export interface GatewayElicitationPrompt {
  readonly id: string
  readonly tabId?: string
  readonly kind: 'human_takeover' | 'tool_approval'
  readonly message: string
  readonly label?: string
}

export interface GatewayElicitationAction {
  readonly id: string
  readonly action: string
}

export interface GatewayChallengeState {
  readonly tabId: string
  readonly blocking: boolean
  readonly kinds?: readonly string[]
  readonly hint?: string
}

export interface GatewayExternalAnnotationBatch {
  readonly ownerId: string
  readonly batch: unknown
  readonly text: string
}

export interface GatewayWindowChannel {
  pushState(state: unknown): void
  pushHeartbeat?(): void
  showElicitation?(prompt: GatewayElicitationPrompt): void | Promise<void>
  clearElicitation?(id: string): void | Promise<void>
  setChallengeState?(state: GatewayChallengeState): void | Promise<void>
}

let activeChannel: GatewayWindowChannel | undefined
let elicitationActionListener: ((action: GatewayElicitationAction) => void) | undefined
let gatewayToggleListener: ((enabled: boolean) => void) | undefined
let annotationBatchListener: ((payload: GatewayExternalAnnotationBatch) => boolean) | undefined

export function setGatewayWindowChannel(channel: GatewayWindowChannel | undefined): void {
  activeChannel = channel
}

export function hasGatewayWindowChannel(): boolean {
  return activeChannel !== undefined
}

export function pushGatewayWindowState(state: unknown): void {
  activeChannel?.pushState(state)
}

export function pushGatewayHeartbeat(): boolean {
  if (activeChannel?.pushHeartbeat === undefined) return false
  activeChannel.pushHeartbeat()
  return true
}

export function pushGatewayElicitation(prompt: GatewayElicitationPrompt): void {
  if (activeChannel?.showElicitation === undefined) return
  void Promise.resolve(activeChannel.showElicitation(prompt)).catch(() => undefined)
}

export function clearGatewayElicitation(id: string): void {
  if (activeChannel?.clearElicitation === undefined) return
  void Promise.resolve(activeChannel.clearElicitation(id)).catch(() => undefined)
}

export function pushGatewayChallengeState(state: GatewayChallengeState): void {
  if (activeChannel?.setChallengeState === undefined) return
  void Promise.resolve(activeChannel.setChallengeState(state)).catch(() => undefined)
}

export function onGatewayElicitationAction(listener: (action: GatewayElicitationAction) => void): () => void {
  elicitationActionListener = listener
  return () => { if (elicitationActionListener === listener) elicitationActionListener = undefined }
}

export function dispatchGatewayElicitationAction(action: GatewayElicitationAction): void {
  try { elicitationActionListener?.(action) } catch { }
}

export function onGatewayToggle(listener: (enabled: boolean) => void): () => void {
  gatewayToggleListener = listener
  return () => { if (gatewayToggleListener === listener) gatewayToggleListener = undefined }
}

export function dispatchGatewayToggle(enabled: boolean): void {
  try { gatewayToggleListener?.(enabled) } catch { }
}

export function onGatewayAnnotationBatch(listener: (payload: GatewayExternalAnnotationBatch) => boolean): () => void {
  annotationBatchListener = listener
  return () => { if (annotationBatchListener === listener) annotationBatchListener = undefined }
}

export function dispatchGatewayAnnotationBatch(payload: GatewayExternalAnnotationBatch): boolean {
  try {
    return annotationBatchListener?.(payload) === true
  } catch {
    return false
  }
}
