// 旧版脚本入口固定使用 v2，避免切换默认题集后改变历史复算结果。
import { loadSuite, inspectSuite } from './public-eval.mjs'

export function publicV2Prompt() {
  return loadSuite('v2').prompt
}

export function inspectPublicV2(main, children, rollup, answerText) {
  return inspectSuite(loadSuite('v2'), main, children, rollup, answerText)
}
