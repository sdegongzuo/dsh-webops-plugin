/** 对话状态栏向本实例宿主请求显示网页窗口。 */
export const BROWSER_WINDOW_CHANNEL = '/dsh-webops-window'
export const SHOW_BROWSER_WINDOW = 'show'
/** 按需运行检查。与「打开窗口」分开，也不读取历史失败报告。 */
export const DIAGNOSE_BROWSER = 'diagnose'

/** 一次运行检查的固定字段。未知值用「未测」，不带正文、截图或地址。 */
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
  }
  readonly fault?: string
  readonly recovery: readonly string[]
}
