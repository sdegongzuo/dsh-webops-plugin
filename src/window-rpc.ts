export const BROWSER_WINDOW_CHANNEL = '/dsh-webops-window'
export const SHOW_BROWSER_WINDOW = 'show'
export const DIAGNOSE_BROWSER = 'diagnose'
export const RECOVER_BROWSER = 'recover'
export const PICK_ELEMENT = 'pick'
export const PULL_ANNOTATIONS = 'annotations-pull'
export const RELEASE_ANNOTATIONS = 'annotations-release'

export interface RuntimeCheckReport {
  readonly kind: 'runtime-check'
  readonly facts: {
    readonly instance: string
    readonly backend: string
    readonly ownership: string
    readonly humanHold: string
    readonly visibility: string
    readonly queue: string
    readonly bridge: string
    readonly cdp: string
    readonly page: string
    readonly ax: string
    readonly screenshot: string
    readonly network: string
    readonly download: string
    readonly targets: string
  }
  readonly fault?: string
  readonly recovery: readonly string[]
}
