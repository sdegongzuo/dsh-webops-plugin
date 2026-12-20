<!-- sharp-wish: done -->
# webpage_execute P2.5
G1/AC1–7、C 见第2节、R 见第5节。专家补充：采集器先过滤再限量，保存拒绝残缺正文。外部 CDP 缺少弹窗通知，按 opener 发现并复用 adoptSession。仅直接新子页且租约代次不变可关闭。并发、接管、误关为高风险，反例测试和双端实测后独立复审。误关或跨租约立即停止，回退限本轮源码，不操作用户实例。基线 main 7104d17 干净。A/B 和帮助已完成。原用例反向验证报 ops.withTab is not a function。首轮 Chrome /json/list 无父 ID，改 Target.getTargets 后两端通过。独立复审指出中断接入的连接、退出子页后的监控和清理覆盖错误码，均已修复并补测试。独立复核已通过。

## 2026-12-20 验收结论

- AC1–3 通过。script-data.test.ts 验证时间、字段白名单、错误、接管与预算。两端实测点击后读取 Fetch，截断至 64,000 字符，完整文件与审计均为 70,011 字节，租约结束文件不存在。沿用 wx 和 0o600，Windows 未单独核验 POSIX 权限位。
- AC4–5 通过。两端实测子页读取、关闭、主页继续和 trace.tab。Chrome 注入通报前父租约变化，解除连接并成功重接。run.test.ts 和 script-data.test.ts 覆盖嵌套、预算、非持有、禁止关闭和子页监听释放。
- AC6 通过。diagnostics.ts 对比 7104d17，描述与参数无差异，trace 继续使用 JSON 输出。tiktoken 实测 o200k_base 367、cl100k_base 360。
- AC7 和回归通过。pnpm typecheck、pnpm build 成功。指定隔离 Chrome 和 Electron 的 pnpm test 共 79 文件 1619 项全部通过。接管停止 48/50 ms。证据 D:/Temp/webops-p25/all.log、build.log、check.log、live/webops-audit/2026-12-20.jsonl。首轮失败试跑 response.json 和旧测试 page.json 的手工清理被策略拦截，已补用例 finally。未部署或发布。

- **目标路径**：`.sharp-wish/webpage-execute-p25.md`
- **基线**：`webpage_execute` v1.1（`mode="script"` SDK `v2.0` 已落地且评审项已收口）
- **升级版本**：`sdk_version: "2.0"` → `"2.1"`（向后完全兼容）
- **实施拆分**：P2.5-A（`ops.network` + `ops.console`）→ P2.5-B（`ops.waitForPopup` + `ops.withTab`）→ SDK `v2.1` 文档与测试收口

## 1. 目标与边界

### 本次要做（In Scope）
1. **P2.5-A（数据平面）**：在 `mode="script"` 的 `ops` 上新增 `ops.network`（`recent`、`waitForResponse`、`getBody`）与 `ops.console.recent`，复用现有 `browser-cdp` 网络/控制台环形缓冲与 `execute-artifacts.ts` 落盘配额。
2. **P2.5-B（多标签弹窗编排）**：在 `ops` 上新增 `ops.waitForPopup(trigger, opts?)` 与 `ops.withTab(tabSessionId, fn, opts?)`，复用现有租约与弹窗家族归属机制。
3. **教学与审计同步**：`sdk_version` 升至 `"2.1"`，更新 `orchestrator/help.ts` 与 `worker.ts` 未知属性提示；`trace` 条目补可选 `tab` 字段；审计统计覆盖 `network.getBody({ saveAs })` 写入的 Artifact 字节数。

### 本次不做（Out of Scope）
- 不做 P3 的 `ops.waitForDownload`、`ops.screenshot` 和离线审计统计脚本。
- 不做 P4 的站点 Recipe 沉淀与自愈。
- 不修改 L0 工具描述（`diagnostics.ts` 中 `webpage_execute` 常驻 `description` 保持 **0 新增 Token**），不新增顶层输入参数。
- 不改动 `mode="page"`、`result_id+code` 缓存查询、`toRef` 锚点校验及无关工具逻辑。

## 2. 施工契约与硬约束

### 2.1 `ops.network` 与 `ops.console`（P2.5-A）

```ts
interface NetworkFilter {
  urlIncludes?: string;     // 子串匹配，禁止传入任意 RegExp 防止 ReDoS
  method?: string;          // 大小写不敏感匹配（如 'GET' / 'POST'）
  status?: number;          // HTTP 状态码精确匹配
  resourceType?: string;    // 如 'XHR' / 'Fetch' / 'Document'
  sinceTs?: number;         // 仅匹配时间戳 >= sinceTs 的条目，用于消除点击/等待竞态
}

interface NetworkEntry {
  requestId: string;
  url: string;
  method: string;
  status?: number;
  mimeType?: string;
  resourceType?: string;
  ts: number;
}

interface OpsNetwork {
  // 默认 limit = 30，硬上限 100；只读操作不触发写节流；严禁暴露 Authorization/Cookie/Set-Cookie 头
  recent(filter?: NetworkFilter, opts?: { limit?: number }): Promise<NetworkEntry[]>;
  // 每 250ms 轮询并检查 signal.aborted，aborted 时立即 reject 并保留当前 checkpoint；
  // 默认单步超时 10_000ms，可通过 opts.timeoutMs 放宽至 30_000ms（受总 timeout_ms 约束）
  waitForResponse(filter: NetworkFilter, opts?: { timeoutMs?: number }): Promise<NetworkEntry>;
  // 内联返回给 Worker 的文本硬顶 64_000 字符（防撑爆 Worker 64MB 堆）：
  // - 未传 saveAs 且响应体 <= 64_000 字符：返回 { truncated: false, text, json? }
  // - 未传 saveAs 且响应体 > 64_000 字符：返回 { truncated: true, text: first64000Chars }（parseJson 跳过并附提示传 saveAs）
  // - 传 saveAs：在宿主侧直接落盘到 execute-artifacts.ts（不经过 Worker 内存，共享 10MB/文件与 50MB/会话配额），
  //   返回 { truncated: false, artifact: { path, bytes, sha256 } }
  getBody(
    requestId: string,
    opts?: { parseJson?: boolean; saveAs?: string }
  ): Promise<{
    truncated: boolean;
    text?: string;
    json?: unknown;
    artifact?: { path: string; bytes: number; sha256: string };
  }>;
}

interface OpsConsole {
  // 默认 limit = 30，硬上限 100；复用当前文档 console 环形缓冲
  recent(opts?: {
    level?: 'error' | 'warning' | 'info' | 'log';
    sinceTs?: number;
    limit?: number;
  }): Promise<Array<{ level: string; text: string; ts: number; url?: string; line?: number }>>;
}
```

- **安全与边界约束**：
  - `network.getBody` 的 `saveAs` 复用 `execute-artifacts.ts` 严格文件名校验（拒绝 `.`/`..` 及含 `..`，重名抛 `BrowserError`）与 `onLeaseEnd` 清理，且字节数计入本次审计 `artifact_bytes`。
  - `network.getBody` 与 `console.recent` 返回内容均为不可信页面数据，严禁跳过 Worker 沙箱的 `codeGeneration: { strings: false, wasm: false }`。
  - `network.waitForResponse` 属于等待型步骤：在 `run.ts` 中像 `ops.wait` 一样**豁免无进展重复签名计数**，并允许 `timeoutMs` 合法覆盖 10s 单步默认超时（校验 `Number.isFinite`，上限 30s）。

### 2.2 `ops.waitForPopup` 与 `ops.withTab`（P2.5-B）

```ts
// 记录调用前当前家族已持有标签集合 -> 执行 trigger() -> 轮询等待新派生且归属本对话的标签就绪
// 默认超时 10_000ms，上限 30_000ms；受 signal.aborted 即时中断
waitForPopup(
  trigger: () => Promise<unknown>,
  opts?: { timeoutMs?: number }
): Promise<{ sessionId: string; url: string }>;

// 在本对话已持有的目标受控标签上执行子编排
withTab<T>(
  tabSessionId: string,
  fn: (tabOps: Ops) => Promise<T>,
  opts?: { closeAfter?: boolean }
): Promise<T>;
```

- **安全与边界约束**：
  1. **租约强隔离**：`withTab` 入口及子标签内每次 RPC 前必须校验 `assertHeld(tabSessionId, caller)` 与 `BROWSER_HUMAN_HOLDING`；传入非本对话持有的 `sessionId` 直接抛 `BROWSER_TAB_NOT_HELD`。
  2. **预算共享，禁止套娃放大**：`tabOps` 与外层 `ops` 共享同一份 `max_ops` 步数计数器、总 `timeout_ms`、`AbortSignal`、写节流时钟、无进展熔断器与 `trace`（子标签步骤的 `trace` 条目附带 `tab: tabSessionId`）。
  3. **嵌套深度上限**：`withTab` 最大嵌套深度硬顶为 **2 层**（超过抛 `BROWSER_EXECUTE_BUDGET_EXCEEDED`）。
  4. **安全关闭边界**：`closeAfter: true` 仅允许关闭由本次脚本运行中 `waitForPopup` 派生记录在案的子标签；若对脚本主 `session_id` 或非本次派生的已有标签传 `closeAfter: true`，直接抛 `BROWSER_INVALID_PARAMS` 拒绝关闭。
  5. **Worker 侧实现方式**：`waitForPopup(trigger)` 的 `trigger` 留在 Worker 侧执行（先发 RPC `popup.begin` 快照已有家族标签集合 → `await trigger()` → 再发 RPC `popup.await` 等待新派生标签）；`withTab(tabSessionId, fn)` 在 Worker 侧构造绑定 `targetSessionId` 的子 `Proxy` 传给 `fn`，所有 RPC 携带可选 `sessionId` 字段由宿主统一路由与校验，无需起第二个 Worker。

### 2.3 SDK `v2.1` 教学与报错更新

- `SDK_VERSION` 常量升至 `'2.1'`。
- `worker.ts` 未知属性 `Proxy` 报错提示更新为：`Unknown ops.<prop> (SDK v2.1). Available: query, click, fill, press, scroll, snapshot, wait, state, saveArtifact, network, console, waitForPopup, withTab`。
- `help.ts` 的 `script` 帮助文本补入 `network` / `console` / `waitForPopup` / `withTab` 紧凑签名与 2 个 5 行范例（`sinceTs` 拦截响应 + `waitForPopup` 搭配 `withTab({ closeAfter: true })`），整体控制在 `≤ 450 tokens`。

## 3. 改动文件清单（最小 Diff 范围）

| 文件路径 | 改动内容 |
|---|---|
| `src/tool-browser/orchestrator/ops.ts` | 新增 `network` (`recent`/`waitForResponse`/`getBody`)、`console.recent`、`popup.begin`/`popup.await`、`tab.closeDerived` 宿主处理函数；RPC 路由支持可选 `targetSessionId` 并校验 `assertHeld` |
| `src/tool-browser/orchestrator/run.ts` | 维护本次执行的 `derivedTabs: Set<string>` 与嵌套深度计数；`network.waitForResponse` 与 `popup.await` 纳入等待类单步超时（`Number.isFinite` 校验，上限 30s）与熔断豁免；`trace` 条目支持 `tab?: string`；汇总 `network.getBody({ saveAs })` 的 Artifact 字节数 |
| `src/tool-browser/orchestrator/worker.ts` | 在 `ops` 代理上挂 `network`、`console`、`waitForPopup`、`withTab`；子 `tabOps` 代理自动附带 `sessionId`；更新 SDK `v2.1` 未知属性提示 |
| `src/tool-browser/orchestrator/help.ts` | 升级 `sdk_version` 至 `'2.1'`，补充紧凑 `.d.ts` 与 `sinceTs` / `waitForPopup` 范例 |
| `src/tool-browser/tools/diagnostics.ts` | 更新 `sdk_version` 常量（`'2.1'`）、`trace` Schema 补可选 `tab: string`；保持 L0 `description` 与输入参数 Schema 不变 |
| `src/tool-browser/orchestrator/run.test.ts` | 新增 P2.5-A 与 P2.5-B 全套单元测试（见第 4 节 AC） |
| `src/tool-browser/orchestrator/live-script.test.ts` | 新增双 Provider 真机用例：接口直取落盘 + 弹窗子标签提取并自动关闭 |
| `docs/架构与实现.md`、`docs/网页交互.md` | 同步补充 SDK `v2.1` 的 `network`/`console`/`waitForPopup`/`withTab` 契约与边界说明 |

## 4. 验收条款（Acceptance Criteria）

每条 AC 均须有对应的 `vitest` 自动化断言或双 Provider 真机证据：

- **AC-1（`ops.network.recent` 与 `waitForResponse`）**：
  - `sinceTs` 能准确过滤旧请求，点击触发新 XHR 后 `waitForResponse({ urlIncludes, sinceTs })` 命中并返回状态码与 `requestId`。
  - `recent()` 返回条目不含 `Authorization`/`Cookie`/`Set-Cookie` 字段。
  - `waitForResponse` 在等待期间触发人工接管或总超时时，≤ 500ms 内中止并保留最后一次 `checkpoint`。
- **AC-2（`ops.network.getBody` 64KB 门禁与 `saveAs` 直写）**：
  - `≤ 64_000` 字符 JSON 响应在 `parseJson: true` 时返回 `json` 且 `truncated: false`。
  - `> 64_000` 字符未传 `saveAs` 时截断返回 `truncated: true`，不撑爆 Worker 内存。
  - 传入 `saveAs` 时在宿主直接落盘并返回 `artifact`（路径在会话临时目录、`0o600` 权限、计入 `audit.artifact_bytes`、租约结束自动清理）；非法文件名（`.`/`..`）或重名均抛 `BrowserError`。
- **AC-3（`ops.console.recent`）**：
  - 按 `level: 'error'` 与 `sinceTs` 精准过滤当前文档控制台报错，超过 `limit` 时按最新条目截断。
- **AC-4（`ops.waitForPopup` + `ops.withTab` 闭环）**：
  - 在列表页触发弹窗链接，`waitForPopup` 返回新派生 `sessionId`；`withTab(childId, fn, { closeAfter: true })` 内可读 DOM / 提数据并在结束后自动关闭子标签，主标签继续可用。
  - `trace` 中子标签步骤带 `tab: childId`。
- **AC-5（多标签安全与预算护栏）**：
  - `withTab` 传入未持有或他人 `sessionId` 必抛 `BROWSER_TAB_NOT_HELD`。
  - 子标签步骤消耗外层同一 `max_ops` 计数，超限抛 `BROWSER_EXECUTE_BUDGET_EXCEEDED`。
  - `withTab` 嵌套超过 2 层必抛 `BROWSER_EXECUTE_BUDGET_EXCEEDED`；对主标签或非派生标签传 `closeAfter: true` 必抛 `BROWSER_INVALID_PARAMS`。
- **AC-6（SDK `v2.1` 零常驻膨胀）**：
  - `diagnostics.ts` 中 `webpage_execute` 的 L0 `description` 与输入参数键集合与 P2 基线完全一致；`help="script"` 返回 `sdk_version: "2.1"` 且文本长度 ≤ 450 tokens。
- **AC-7（构建与全量测试通过）**：
  - `pnpm typecheck`、`pnpm test`、`pnpm build` 全绿，且 `live-script.test.ts` 新增 P2.5 用例在 Electron provider 与外部 Chrome CDP provider 上至少各跑通 1 次并留存日志。

## 5. 回归边界（Regression Boundaries）

改动完成后，以下既有行为必须保持 100% 不退化：
1. `mode="page"` 在严格 CSP 页面执行、`toRef(..., { mint: true })` 与 `RefAnchor` 校验、`result_id+code` Worker 查询、以及 `export_as` 落盘均无回归。
2. `mode="script"` 既有单标签编排、`SharedArrayBuffer` 强杀保 `checkpoint`、无进展熔断、静态守卫、人工接管 500ms 硬终止与不回滚语义全部通过现有测试。
3. `onLeaseEnd` 释放租约时，`results`、`artifacts`（含 `network.getBody({ saveAs })` 产出文件）与 `scripts` 状态全部同步清理，无临时文件或 Worker 句柄泄漏。
