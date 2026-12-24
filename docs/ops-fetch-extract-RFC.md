# ops.fetch 批量动态渲染只读 extract 能力 RFC

状态：设计立项，尚未实施。适用于桌面、MCP 与 PTC 共用的 `webpage_execute(mode="script")`。本文只定义 4A 的规格边界，不改变当前 `ops.fetch` 行为；4B 的静态帮助说明与运行时事实提醒已单独落地。

## 1. 背景与问题

`ops.fetch` 的 L1 后台标签能执行批量动态渲染，但当前只返回经 `parseSnapshotFetchBody` 解析出的 `text`、`main_text`、`headings`、`sections`、`links` 等扁平字段，无法让调用方按页面实际 DOM 结构提取任意只读数据。`ops.query` 虽可在 live DOM 上执行只读回调，却只作用于当前持有的单个标签；与 `ops.fetch(transport:"tab")` 连用时，后者在独立后台标签中抓取且不切换当前页，`ops.query` 仍会读到旧页面。

典型失败：循环 `ops.fetch(urls,{transport:"tab"})` 抓取多页后，每页只拿到预先解析的文本；改用 `ops.navigate` + `ops.query` 才可结构化提取，但只能串行翻页，且易误把 `fetch` 后的 `query` 当作对抓取页执行。

目标：在不改变当前标签页与现有 `ops.query` 语义的前提下，为 `ops.fetch` 的 L1 后台标签增加每页可选的只读 `extract` 回调，一次脚本内完成批量动态渲染与结构化提取。

非目标：提供页面写入/点击/导航能力；把页面 DOM 或任意函数带出浏览器；替代单页 `ops.query`；支持依赖前台可见性的页面；在本 RFC 内压缩或改变 `ops.fetch` 默认输出字段。

## 2. 对外契约（拟定）

```ts
// 仅示意；最终字段名随实现评审确认
ops.fetch(urls, {
  transport: 'tab',
  extract: (page, arg) => ({ title: page.title, rows: [...page.querySelectorAll('...')].map(...) }),
  extractArg?: JsonValue,
  // headers, maxBytes, timeoutMs, concurrency, readySelector, readyText, egress 沿用现有语义
})
```

- `extract` 只允许在页面上下文执行只读 DOM 提取；不得写 DOM、触发交互、发网络请求、导航或访问未授权全局。
- `extract` 的返回值必须是可 JSON 序列化的有限值，受单页与整批输出字节预算约束。
- 所有页面结果保持现有结构；成功提取结果放在新增字段，失败信息按页记录。
- 页面内容与提取结果仍属于不可信外部数据，回执必须沿用现有 untrusted 边界。

## 3. 调用链与实现落点

现有链路：`worker.ts` 脚本经 JSON RPC `ops.fetch` → [`ops.ts`](../src/tool-browser/orchestrator/ops.ts) `ScriptSessions` 构造请求 → [`diagnostics.ts`](../src/tool-browser/tools/diagnostics.ts) 注册的 execute 工具 → [browser/index.ts](../src/browser/index.ts) 的批量 fetch/L1 标签调度 → provider 执行页面操作。

1. **worker.ts**：像 `ops.query` 一样，在参数离开 Worker 前识别函数参数并做 `Function.prototype.toString.call(extract)` 序列化；不能把函数直接交给 `JSON.stringify`。闭包/外部变量不可用，额外参数通过 `extractArg` 以 JSON 传递。拒绝 native/bound/非函数形式的 `extract`，给明确参数错误。
2. **ops.ts**：校验 `extract` 字符串、`extractArg` 可序列化与选项组合；对 `extract` 源码复用现有 `inspectQueryFunction` 同等的静态只读守卫，禁止写操作、危险原型链键写入、动态 DOM 写入、网络与导航。构造批量请求时透传已校验脚本与参数，不把原始未校验文本下发到页面。
3. **browser/index.ts 与 provider**：L1 临时标签在 `readySelector`/`readyText` 就绪后，通过 CDP `Runtime.evaluate` 在页面上下文执行提取回调。执行复用现有 query 包装/超时/错误封装，不改变 `session_id` 的 live 标签，不触发当前页 DOM 变化。临时标签仍由现有 finally 清理路径关闭。
4. **lease/并发**：沿用 `ops.fetch` 现有 batchId、并发上限与调用者租约校验；每页提取在对应临时标签生命周期内完成，不与主标签操作串行化假设冲突；取消/整体超时必须中止未完成页面并释放临时标签。

## 4. 必须明确的规格项（立项评审门禁）

### 4.1 序列化与守卫

- Worker wrapper 使用 `Function.prototype.toString.call(extract)` 序列化回调，宿主侧强制经同一 `inspectQueryFunction` 静态只读守卫校验后，才能在 L1 临时标签通过 `Runtime.evaluate` 执行。
- 守卫与 `ops.query` 共用同一实现和错误码；不得为 `extract` 开放绕过开关。
- 检查回调参数/接收器；若函数体含自由闭包变量，运行时按现有 query 错误引导通过 `extractArg` 传值。
- 拒绝字符串拼接、隐式 `eval`、动态导入、Worker/iframe 创建和任意网络 API。

### 4.2 transport 交互语义

**建议决策**：携带 `extract` 时强制要求 `transport:'tab'`。缺省 `transport`、`transport:'auto'` 或 `transport:'fetch'` 均在参数校验阶段以 `BROWSER_INVALID_PARAMS` 拒绝，`dispatch_state=not_dispatched`，禁止出现“L0 静默忽略 extract”或悄悄改成 tab。

理由：显式 tab 让调用方知道会创建后台标签、承担渲染成本且不切换当前页；避免 auto 在 L0/L1 路径间产生不同返回结构。若后续产品选择允许 `auto` 自动强制走 tab，必须同步帮助、参数校验、回执和测试，并在同一评审中记录该取舍。

### 4.3 隔离与失败语义

- 每页提取超时或抛错独立记入对应 `pages[i]`（例如 `extract_error`/失败标记），不拖垮整批其他成功页面；整批仍按现有 `completed/remaining/succeeded/failed` 汇报。
- 单页提取超时应受该页已用渲染时间与整体 `timeoutMs` 的共同约束；超时/取消后立即丢弃该页提取结果，避免泄漏半成品。
- 提取结果纳入现有 untrusted 边界与单页/总输出字节预算；超过预算按现有截断/错误约定处理，不能无限放大回执。
- 提取失败信息不得包含未裁剪的页面 HTML/脚本源码；对外只给稳定错误码与有限摘要。
- 提取函数抛错、返回不可序列化值、循环引用、`undefined` 或超大数据都应有确定回执，不影响同批其他页面。

### 4.4 后台标签可见性边界

- L1 临时标签以 `background: true` 运行，因此页面中 `document.visibilityState === 'hidden'`。
- 依赖前台可见性、`IntersectionObserver`、`requestAnimationFrame` 驱动渲染或与焦点/可见性绑定的懒加载页面，不适用后台提取；这类页面需改用 `ops.navigate` + `ops.query`，或先确认页面在后台状态下数据已就绪。
- 该限制必须写入 `help.script`、相关工具描述与测试文档，不能只在实现注释里说明。

## 5. 验收与测试计划

1. Worker → 宿主 → 页面往返：真实脚本调用 `ops.fetch(urls,{transport:'tab',extract:...})`，多页动态渲染后返回结构化字段，且当前 live 标签 URL/DOM/快照不变。
2. 守卫：复用 `inspectQueryFunction` 用例，`extract` 中 DOM 写、`__proto__`/`constructor` 静态写、动态成员写、网络请求、导航均被 `BROWSER_EXECUTE_STATIC_GUARD_BLOCKED`/`BROWSER_EXECUTE_POLICY_BLOCKED` 拦截，且发生在标签创建前。
3. 失败隔离：一页成功、一页提取抛错、一页超时、一页返回超预算结果时，其余页面结果保留，临时标签全部关闭。
4. transport 校验：缺省/`auto`/`fetch` + `extract` 返回 `BROWSER_INVALID_PARAMS` 且不派发任何浏览器动作；显式 `tab` 正常执行。
5. 输出边界：提取结果按 untrusted 展示、受单页/总字符预算约束；缓存折叠（如有）仍可用 `result_id+code` 查询。
6. 可见性边界：记录 fixture 在后台标签下 `visibilityState==='hidden'` 的行为，帮助文档明确提示改用 navigate+query。
7. 回归：现有 `ops.fetch` 无 extract 路径、`ops.query` 行为、静态守卫测试与回执格式不变。

## 6. 待评审决策

- `extract` 回调签名与 `extractArg` 字段名：采用 `(page, arg)` 还是复用 `ops.query((arg, helpers)=>...)` 风格。
- 成功/失败结果字段命名（如 `extract`、`extract_error`、`extract_truncated`）及失败是否仍计入 `succeeded`。
- 是否允许对单页设置独立 `extractTimeoutMs`，或仅复用整体 `timeoutMs`。
- 是否需要在后台标签注入可见性规避方案（当前建议不做，明确引导 navigate+query）。
