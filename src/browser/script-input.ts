/** 绑定本次脚本的取消信号。普通工具不注册，沿用原有窗口输入策略。 */
export const scriptInput = new WeakMap<AbortSignal, (waiting: boolean) => void>()
