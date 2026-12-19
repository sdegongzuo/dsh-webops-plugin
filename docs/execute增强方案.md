# webpage_execute 增强方案

2026-12-19，已实现并通过单测、真实 Chromium 与固定测试实例桌面对话验收，结果与限制见 [实现与验收](records/2026-12-19-webpage_execute增强实现与验收.md) 与 [验收记录](验收记录.md)。方案原文以下保留。以插件 f018826 和同级 deepseek-harness 22a53e17f6b 的工作区源码为依据。DSH 的 ptc.ts、environment.ts 等有未提交改动，以下不代表固定测试包或日常实例已验证。只改插件。

## 1. 本轮决策

让模型能从快照中已定位的元素出发，在页面内做批量计算，直接把小结果交给 run_code。只新增一个可选参数 ref，同时统一工具使用指引、改善脚本报错定位。保持一个公开入口，不引入持久状态。三个改动可独立提交。

### 与 DSH 的分工

| 上一版建议 | 源码核对与决定 |
|---|---|
| ctx、缓存函数、累加多页数据 | 一次 run_code 内能复用函数、脚本字符串和数据，循环调用 tools。跨轮取决于运行模式和重置，不能保证。页面 DOM 句柄确实无法这样保存，本轮用现有 ref 按需重新解析，避免维护第二套状态。 |
| PTC 结构化适配 | DSH 的 packages/core/tool-registry-ptc/src/ptc.ts 已取 result.value，纯文本渲染的对象可经 PtcInspectableValue 交给程序。失败分支抛 Error(outcome.message)，不要依赖自定义异常字段。只测互通，不加适配层，不改成功输出形状。 |
| 大结果暂存 | PTC 能筛选已收到的结果，但 [页面包装器](../src/tool-browser/tools/execute-script.ts) 在传给 PTC 前就限制整个信封为 18,000 个序列化字符，另有深度和节点数限制。长字符串截断，结构化超限失败。先用页面聚合或对稳定数据分片。动态数据必须一次冻结且频繁超限时，再单独设计有容量和生命周期限制的快照。 |
| log、waitFor、sleep | PTC 可记录子调用之间的状态，页面内异常前的局部日志仍有独特价值。先做异常定位，暂不拦截 console。常规等待用 webpage_wait，页面内特殊条件用原生 JS。 |
| ref 与 toRef | PTC 拿不到浏览器的 DOM 节点。只做已有 ref 到单节点的方向。反向发号涉及快照缓存、纪元与动作目标一致性，留待有真实需求再做。 |
| iframe、长任务、取消 | 涉及不同执行上下文和超时后仍可能运行的页面代码。独立评估，不混入本轮。 |

DSH 另查 packages/ptc-runtime/ptc-runtime-node/src/configuration.ts 的 resolvePersistentExecution 及 ptc.ts 的 retainsState、环境重置提示。外层变量不会自动进入页面函数。不要依赖外层 return 能展示给模型，按当次运行时的输出说明显式输出。

## 2. 先统一使用指引

[system-prompt.ts](../src/tool-browser/system-prompt.ts) 限定仅在专用工具无法表达时使用，[registerExecute](../src/tool-browser/tools/diagnostics.ts) 却已推荐批量提取。统一为普通文本优先 find 或区域快照，批量提取、多字段关联、页面内过滤统计可直接用 execute。真实点击、输入、导航、上传仍用原工具。保留网页内容不可作为代码、超时先核对状态等提示。同步 common-output.ts、参数纠错示例和测试，避免增加大段常驻示例。

下面是 run_code 内的调用片段，session_id 和 buttonRef（目标行内真实控件的 ref；row/table 属结构角色不发 ref）取自本轮真实快照。页面内的 element 仅在传 ref 时注入。

```js
const r = await tools.webpage_execute({
  ref: buttonRef,
  code: `const row = element.closest("tr")
    if (!row) throw new Error("未找到所在行")
    return [...row.cells].map(c => c.innerText.trim())`
})
if (!r.has_value || r.truncated || !Array.isArray(r.value) || r.value.length === 0) {
  throw new Error('未取得完整行数据')
}
const cells = r.value
```

## 3. 单个 ref 的执行契约

- 在 [diagnostics.ts](../src/tool-browser/tools/diagnostics.ts) 与 [parameter-validation.ts](../src/tool-browser/parameter-validation.ts) 增加可选非空字符串 ref，沿用现有格式。未传时保留原 Runtime.evaluate 路径，包括旧脚本可声明 const element。传入时按 async 函数形参 element 提供当前主文档的 Element，允许 await，返回仍只接受原普通 JSON。let/const 与形参 element 重名按编译错误处理（var/function 声明允许并遮蔽形参，遵循原生 JavaScript 规则，不做静态分析）。ref 是定位起点，代码仍能访问 document，权限保持 mutate。
- 经 [BrowserExecuteRequest](../src/browser/types.ts) 内部独立字段传递，不能混入 CDP params。保留 [服务层](../src/browser/index.ts) 的 caller、租约、队列和 executionBatch。在 [provider.execute](../src/browser-cdp/provider.ts) 内完成解析和执行，沿用写保护、导航检测、epoch、缓存失效及页面变化回执。未传 ref 的其他内部命令保持原状。
- 复用 [page-nodes.ts](../src/browser-cdp/page-nodes.ts) 中的当前引用校验与 DOM.resolveNode 能力。只认目标会话当前纪元，禁止按名称猜测、归档恢复或静默退回 document。不可把 ref 当选择器拼进代码。只读标题锚点 [anchor=eN] 不能作为 execute 起点（锚点只授予读权限，就地报 BROWSER_READ_ONLY_ANCHOR）。检查当前主文档身份，不能仅靠子框架内的 ownerDocument === document 判断主框架。在实际调用入口再次检查节点类型、isConnected 和文档归属，不要求可点击或在视口内。
- 建议 provider 内部对已解析 objectId 使用 Runtime.callFunctionOn，以普通函数的 this 传给包装器生成的 async 函数形参。复用原异常捕获与序列化，保留 awaitPromise、returnByValue、userGesture。不要扩展公开 CDP 白名单，不向 window 写变量，不向模型泄露句柄。用 finally 尽力释放本次句柄，清理错误不覆盖主错误。解析、检查、执行共享一次剩余超时预算和取消信号。
- 过期或断开的节点沿用 BROWSER_STALE_REF。非元素、无可解析节点、非主文档给出明确原因与重新观察建议。解析含多次异步往返，最终派发前重查写权限与 ref 有效性，把解析期间的人工接管（或接管后交还）挡在派发前，绝不执行用户代码。可信的未派发 ref 失效按网页交互 §3.1 随失败回执附一次完整观察（复用 withLease recoverRefs；派发状态未知、取消、超时与断连均不触发）。确定未派发用户代码时才可写“未执行”。已发出执行请求后遇到超时、导航或断连不能推断副作用，禁止自动重跑。

## 4. 错误定位

保留 BROWSER_EXECUTE_SCRIPT_ERROR 和原有序列化、超时错误码。编译失败明确未执行，运行失败说明可能已有副作用。移除每次运行错误都附带的数字转换长例子。保留序列化失败时具体字段路径和修法。

对可确认属于模型函数体的运行错误，在消息开头附近显示从 1 开始的行列号、出错行及上下各一行，片段总长最多 600 字符。两条执行路径都用真实 Chromium 校准 AsyncFunction 偏移。不要盲减固定行数，不能确认来源时只给阶段、异常名、消息和有限堆栈。编译错误无位置、外部脚本帧、伪造堆栈、抛字符串均须能降级。只截取本次 code，继续避免读取自定义 getter。无需新增错误协议。

## 5. 交付与验收

先按 AGENTS.md 读取开发、架构、CDP、网页交互、快照与上下文及验收规则。开发前核对当前基线与并行任务。按以下顺序验证，每项记录实际返回和页面副作用。

1. 回归旧调用。无 ref 时同名局部变量、await、null、undefined、空容器、DOM 拒绝、循环、长字符串、结构化超限和超时语义不变。检查工具声明、提示、未知参数拒绝和渐进披露一致。
2. 真实 Chromium 夹具放两张同名表，用第二张表内真实可见 ref 取所在行并计算，断言没有读到第一张。检查新旧路径的导航失效、返回值与句柄清理。重复执行后无插件全局变量残留。
3. 用页面计数器证明旧纪元、替换后已脱离的节点、无效 ref、未获授权的标签、子框架节点都不会运行用户代码。覆盖取消、解析超时、执行中导航和超时后延迟写入，检查实际次数，无自动重试。测试不同会话时注意同名 ref 只在目标会话解释。
4. 多行同步异常、await 后异常、语法错误、包装器外错误，核对原始行号或诚实降级。用写入后抛错的脚本验证计数恰为一次。
5. 复用固定测试桌面实例，新建短会话走真实 run_code。一次程序中调用 execute 读取两组数据并只输出汇总，再捕获一次故意抛出的异常。核对 r.value、has_value、truncated 和 catch 消息，以及桌面嵌套调用记录。另测大表只返回聚合值，直接返回超限数组仍明确失败。不要以直接 RPC、网页 GUI 或 mock 替代桌面对话。未能验证的项目写明阻塞。
6. 同步 [网页交互](网页交互.md)、[快照与上下文](快照与上下文.md) 相关契约及验收记录。报告改动、测试命令、桌面实例版本与限制。不得更新日常实例或发布。
