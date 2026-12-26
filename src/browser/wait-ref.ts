import { BrowserError } from './types.ts'

// 仅拦截明显的 CSS 选择器特征，避免误拒合法 ref（e<digits>）或测试用的普通标识假 ref（如 old / f1_e3）。
const CSS_SELECTOR_REF_PATTERN = /[\[\].#>+~*:/=\s"'(),]/u

export const WAIT_REF_SELECTOR_ERROR_MESSAGE =
  'wait.ref only accepts snapshot [ref=eN] (not CSS selectors); for CSS selectors use webpage_execute mode="page" or ops.fetch({readySelector}).'

export function isCssSelectorLikeWaitRef(ref: string): boolean {
  return ref.trim().length > 0 && CSS_SELECTOR_REF_PATTERN.test(ref)
}

export function assertValidWaitRef(ref: string): void {
  if (isCssSelectorLikeWaitRef(ref)) {
    throw new BrowserError(
      WAIT_REF_SELECTOR_ERROR_MESSAGE,
      'BROWSER_INVALID_PARAMS',
      { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
    )
  }
}
