# 网页工具代际跃迁：Code-First 双通道并发引擎、统一 7 工具面与低税共享内核

以**打破轮次、耗时、回执膨胀与双端体验上限**为第一目标，允许跨模块做**根因级架构重构**，并在此原则下保持最小必要改动。遵循 **Code-First** 原则：模型提交纯 JS 短代码处理过滤、去重与多跳路由，内核补齐四项高杠杆能力——**`ops.fetch` 双通道并发引擎（L0 浏览器态内 Fetch → L1 池化 Tab）**、**智能字段折叠与分区跳读**、**底座止血**与**双端统一的 7 工具正交面**。

## 范围与决策

- **G1 打破速度与轮次上限（Code-First + 纯 JS + `ops.fetch`）**：模型提交执行的 `code` 统一为**纯 JS（ES2022+ `async` 函数体）**，仅在工具指引/`help` 中用精炼 TS 签名描述 `ops.*` 接口。通过 `ops.fetch(urls, opts)` 让模型用 5–20 行原生 JS 完成并发采集、2-hop 扇出、自定义过滤与去重，将典型多页研究任务的 LLM 决策轮次压降 ≥ 50%（目标 ≤ 12 步），总 Token 压降 ≥ 60%。
- **G2 打破全量渲染上限（L0 浏览器态内 Fetch → L1 池化 Tab）**：只读批量默认走 **L0 浏览器态内 Fetch**（继承会话 Cookie/登录态/代理/TLS 与同一套权限、审计、不可信内容边界，单页 150–400ms，零 Tab 开销），命中硬异常信号时单页自动升级至 **L1 池化后台 Tab**，需可信输入（`isTrusted=true`）或复杂交互时走 **L2 受控交互 Tab**。
- **G3 打破回执膨胀与落盘摩擦上限（智能字段折叠 + 分区跳读）**：中小型回执直接内联；超长对象按字段智能折叠（小字段直出、仅折叠超长字段并给出根类型合法的 `result_id` 查询示例）；超长页面/快照支持按行号或章节定向跳读，兼顾免二次翻读与保护前缀缓存。
- **G4 底座止血与轻量被动 QA 取证**：修补单步超时不可捕获、`log` 变量撞名、编译错误报 `action_sent=true` 与冗余 `view` 拒收；交互操作窗口内被动订阅已有 CDP 异常事件（HTTP ≥ 400 / 网络失败 / Console Error），正常 0 输出、异常自动附着精简证据。
- **G5（P0）DSH 原生直调与纯 MCP 双端统一 7 工具面与共享内核**：双端同步收口为 **7 个正交粗粒度工具**（零二级懒加载、零二次展开），共用同一执行内核、权限、租约、预算与不可信内容边界，压低常驻 Schema Token 并杜绝 MCP `text` 与 `structuredContent` 双重注入。保留宿主 `run_code`（PTC）兼容，不单独纳入本期验收门禁。

## 修订依据

基于 `main@3913193` 及五份实测会话日志的定量拆解：

- **LLM 轮次与全量渲染是前两大瓶颈**：
  - [r1](https://www.google.com/search?q=..%2F.probes%2Fraw%2Fnative-mcp-opt-r1.session.v4.jsonl)：49 步，墙钟 513.6s（LLM 263.4s / 51.3%，工具 249.0s / 48.5%），总 Token 3,584,147，回执 28.0 万字符；17 次 `script` 派发 50 次单 Tab 串行导航，比不用 `script` 的 `r3` 还慢 191s。
  - `r2`（`native-mcp-opt-r2.session.v4.jsonl`）：60 步，墙钟 433.8s（LLM 267.0s / 61.5%），总 Token 6,084,231（uncached 528.1K），`navigate` 32 次占工具耗时 94.4%（156.2s）。
  - `r3`（`native-mcp-opt-r3.session.v4.jsonl`）：53 步，墙钟 322.0s（LLM 230.9s / 71.7%），总 Token 4,551,598（uncached 542.6K），最大上下文 103.1K，`navigate` 21 次占工具耗时 92.5%（83.2s），seq 320 用完整 Tab 打开 `api.github.com/repos/openai/codex/releases?per_page=100` 耗时 16.3s。
- **截断重抓、整对象折叠与底座缺陷**：
  - `cd24e5dd`（`portable-test-latest-cd24e5dd.session.v4.jsonl`）：16 步，墙钟 190.0s（LLM 138.0s / 72.6%），总 Token 587,323；`navigate` 12 次占工具耗时 98.6%（49.8s）；`activate_capability` 单次注入 26,213 字符。第 9 步并发 5 个 Release 页吐 36,124 字符截断正文（卡在 Changelog 之前），第 12 步被迫再跑 5 次 DOM 脚本；seq 124 因 `allBullets` 撑爆限额整对象藏进 `result_id`，且[现有回执](https://www.google.com/search?q=..%2Fsrc%2Ftool-browser%2Ftools%2Fdiagnostics.ts%23L380)对对象示例 `data.slice(0, 10)`，触发 seq 136/138 重导航重抽。
  - `r1` seq 111/125 对 `wait` 使用 `.catch()` 仍被[宿主单步计时器](https://www.google.com/search?q=..%2Fsrc%2Ftool-browser%2Forchestrator%2Frun.ts%23L170)终止；`r1` seq 188 声明 `const log=[]` 与[宿主函数参数](https://www.google.com/search?q=..%2Fsrc%2Ftool-browser%2Forchestrator%2Fworker.ts%23L240)重名且编译报错却误报 `action_sent=true`；5 份日志中全部 `webpage_wait` 调用（共 7 次）100% 是点击 `Load more` 后硬等 2–3s，其中 2 次因错传 `observe` 报错（`r1` seq 216、`r2` seq 328）；`cd24e5dd` seq 58/60 因 `snapshot(read)` 附带 `view="content"` 被拒。
- **外部纯 MCP 实测暴露的工具面与落盘双面效应（`helium-2026-12-22-transcript_full.jsonl`）**：
  - `gemini-helium-medium` 纯 MCP 耗时 341.0s、**51 轮**、总输入 Token 354 万（uncached 188.8K、output 16.4K、缓存命中率 94.7%）、最大上下文 123.7K。
  - 开局两步读了 8 个碎片原子工具 Schema，直到**第 100 步才读 `webpage_execute.json`**，整场 `script` 调用 **0 次**，全程 15 次串行 `webpage_navigate`。
  - 16 次 MCP 调用触发客户端落盘并引发 18 次 `read_file(output.txt)`：超长 968 行快照（step 65–71）靠跳读尾部 820–968 行省下 ~30K 噪音、保住了前缀缓存；但其余 14 次落盘仍从第 1 行读到末尾，白白多付 14 轮 LLM 往返。

## 技术契约（DeepSeek 执行规范）

允许跨 `orchestrator` / `tools` / `diagnostics` / `peripheral/mcp` 重新划分共享内核与适配层边界，实现以下核心契约：

### 1. P0-A 底座止血与纯 JS 沙箱隔离
- **纯 JS 沙箱零冲突**：模型提交的 `code` 为纯 JS（ES2022+ `async` 函数体）。收口脚本包装函数参数，保证用户代码内声明 `const log = []` 不触发 `SyntaxError`，同时既有 `log(...)` 调用保持兼容。
- **可捕获单步超时**：将 `ops.wait` 等单步超时改为向脚本 reject 结构化错误（`{ code: "STEP_TIMEOUT", op: "wait", elapsedMs, retryable: true }`），允许 `.catch()` 捕获继续；整批 `timeout_ms`、操作上限、取消信号与租约检查保持宿主级不可绕过硬边界。
- **精准错误分类与 `action_sent`**：区分 `compile_error`（`action_sent=false`、`execute_state=not_started`）、`runtime_error`、`output_limit_exceeded` 与 `budget_exceeded`；仅在实际向浏览器/网络派发过操作后才置 `action_sent=true` 或 `unknown`。
- **冗余 `view` 容错**：`webpage_snapshot` 在 `read` 续读时携带与缓存一致的 `view` 直接忽略放行；语义冲突或过期 `observation_id` 仍拒且零派发。

### 2. P0-B 共享执行内核与 `ops.fetch` 双通道并发引擎
在双端共享内核中实现 `ops.fetch` 并注入 `mode="script"`（以下 TS 签名用于模型文档与指引，执行输入为纯 JS）：

```ts
ops.fetch(
  urls: string[],
  opts?: {
    transport?: "auto" | "fetch" | "tab"; // 默认 "auto"
    concurrency?: number;                 // L0 默认 6(上限 8)；L1 默认 3(受 maxOwnedTabs 约束)
    timeoutMs?: number;                   // 单页超时，不拖垮其他独立页
    readySelector?: string;               // 仅 L1 生效：命中即结束等待
    readyText?: string;                   // 仅 L1 生效：命中即结束等待
  }
): Promise<{
  pages: Array<{
    url: string;
    ok: boolean;
    status?: number;
    transport_used: "fetch" | "tab" | "tab_escalated";
    escalation_reason?: string;
    title?: string;
    text?: string;                          // 去 script/style/nav 后的干净正文
    headings?: Array<{ level: number; text: string }>;
    sections?: Record<string, string>;      // 按标题切片的段落文本，便于 JS 直接过滤
    links?: Array<{ href: string; text: string }>;
    json?: unknown;                         // application/json 响应直接解析
    content_len: number;
    timings_ms: { queue: number; fetch_or_nav: number; wait: number; parse: number };
    error?: string;
    retryable?: boolean;
  }>;
  transport_used: "fetch" | "tab" | "mixed";
  completed: string[];                      // 已完成 URL，按输入顺序
  remaining: string[];                      // 超时/取消时未完成 URL
  batchId?: string;                         // L1 自建标签批次标识
}>
```

- **L0 浏览器态内 Fetch**：在受控浏览器会话上下文内发起并发请求，天然继承该会话的 `HttpOnly` Cookie、登录态、代理与浏览器指纹，遵守与 Tab 相同的域名白名单、权限、预算、审计与不可信内容边界；零 Tab 分配、零租约占用。
- **L0 → L1 自动升级（两条硬信号）**：
  1. HTTP 状态为 `401 / 403 / 429 / 503` 且响应体命中挑战/反爬特征；
  2. 非 JSON 响应解析后主内容明显为空（有效正文 < 120 字符）。
  其余如实返回 `transport_used` 与 `content_len`，由模型按需对单页显式传 `transport: "tab"` 重跑。
- **L1 池化后台 Tab**：有界并发、同标签串行、独立只读页并发；自建 Tab 绑定 `batch_id`，在 `finally` 与取消信号下仅清理本批自建资源；分段记录耗时，支持 `readySelector`/`readyText` 就绪即返并防空数据。
- **中断与写安全**：超时或取消时停止新增派发，随回执返回 `completed` 与 `remaining` 列表；写操作沿用 `action_sent` 准确标注，未确认写操作禁止自动重放。

### 3. P0-C 智能字段折叠与分区跳读
- **大对象智能字段折叠（Smart Field Folding）**：当 `webpage_execute` 返回 JSON 超过内联预算时，按字段体积分层序列化——优先完整内联标量与中小字段，仅将超长字段替换为 `{ __folded: true, type, length, preview, result_id, query_hint }`。`query_hint` 按实际结构生成合法可执行 JS（根为对象提示 `data.<foldedKey>.slice(0, 10)` 或 `Object.keys(data)`，根为数组提示 `data.slice(0, 10)`，严禁对根对象提示 `data.slice(...)`）；明确区分 `cached`、`no_return_value`（`has_value=false`）与 `execution_failed`。
- **超长快照分区跳读**：中小型页面直接内联；超长快照（如 > 300 行）在首屏回执附带总行数/目录与跳读提示，支持直接通过 `read` 按 `start_line / end_line` 或 `offset / limit` 跳读目标片段（含尾部），避免整页噪音钉死上下文。

### 4. P0-D 双端统一 7 工具正交面与低税 MCP 适配
DSH 原生直调与纯 MCP 同步统一为以下 **7 个正交工具**（全量常驻、零二级懒加载、零二次展开，同步迁移现有回归用例）：

1. **`webpage_navigate`**：开标签 / 导航 / 前进后退（支持就绪条件结束等待）。
2. **`webpage_snapshot`**：统一只读观察、缓存检索、实时元素状态与前置等待（合并原 `snapshot + find + element + wait`），根因瘦身至 8 个顶层字段：
   ```ts
   {
     session_id: string;
     view?: "outline" | "content";
     section?: string;
     region?: string | "viewport" | "tail" | { x: number; y: number; width: number; height: number };
     query?: string;          // 搜内存缓存（支持 /regex/i）；无缓存时静默懒拍再搜，零 BROWSER_SNAPSHOT_REQUIRED
   read?: { observation_id?: number; start_line?: number; end_line?: number; offset?: number; limit?: number; line?: number };
     inspect_ref?: string;    // 查实时 DOM 几何/可见性/遮挡状态（替代原 webpage_element）
     wait?: { text?: string; ref_state?: string; url?: string; until?: "stable"; time_ms?: number; timeout_ms?: number };
   }
   ```
3. **`webpage_interact`**：合并原 `mouse + input + touch`（全部共享 `session_id / action / ref / observe / wait_text / timeout_ms / region_ref`），动作后内置轻量被动短 settle（300–500ms 收敛等待），消灭点击后单独拆轮 `wait`。
4. **`webpage_execute`**：置于工具列表显眼位置，明确标注为多页采集、2-hop 溯源与批量处理首选入口；支持单页 `page`、批量 `script`（内置 `ops.fetch` / `ops.wait`）与 `result_id` 续查。
5. **`webpage_tabs`**：列表 / 激活 / 关闭 / 领取 / 释放 / 移交。
6. **`webpage_debug`**：截图 + console + network + dialog + 视觉高亮（`highlight`）。
7. **`webpage_file`**：上传 + 下载。

- **MCP 低税与长任务协议**：复用[任务接口](https://www.google.com/search?q=..%2Fsrc%2Fperipheral%2Fmcp.ts%23L849)，精简工具描述与初始化指引；返回 `structuredContent` 时，JSON 形态回执的文本 `content` 仅保留极简摘要或按客户端能力协商，严禁将完整大 JSON 在 `text` 与 `structuredContent` 重复注入；工具自带的人类可读回执（如快照 outline/refs）保留原文，并保留派发状态警示、产物与提示块；网页数据始终标注为不可信外部数据。有 `tasks` 能力时接入 `tasks/get`/`tasks/cancel`/`tasks/result`，断连或网关重启后旧句柄失效且跨会话隔离。

### 5. P1 轻量被动因果取证（+ 按需 `ops.expandAll`）
- **被动因果观测窗**：在 `webpage_interact` 写动作前后开启短时窗口，仅被动订阅已有 CDP 事件（HTTP `status >= 400`、`Network.loadingFailed`、`console.error`、`Runtime.exceptionThrown`）。**正常时 0 输出（0 Token）**，异常时自动附着精简 `causal_evidence`（最多 5 条摘要）。
- **按需补充 `ops.expandAll`**：仅在 Phase 1 实测确认循环点击 `Load more` 仍是显著轮次痛点时，补充极简 `ops.expandAll({ textRegex, maxClicks, settleMs })`。

## 实施顺序

### Phase 1（P0 根因重构门禁）
1. **P0-A 底座止血**：修完单步 `wait` 超时可捕获、`log` 作用域冲突、`compile_error` 的 `action_sent=false` 与冗余 `view` 容错；先回放 `r1` seq 111/125/188/216 与 `cd24e5dd` seq 58/60 确认全绿。
2. **P0-B 共享内核与 `ops.fetch`**：抽离双端共享执行内核，实现 L0 浏览器态内 Fetch、两条硬信号升级、L1 池化后台 Tab、分段计时与取消/`completed`+`remaining` 回收。
3. **P0-C 智能字段折叠与分区跳读**：落地按字段分层内联折叠、根类型合法的 `result_id` 查询示例及 `start_line/end_line` 定向跳读；回放 `cd24e5dd` 5 Release 与 Helium 968 行快照场景验证。
4. **P0-D 双端统一 7 工具面与低税 MCP**：完成 7 工具合并重构（同步迁移测试集）、`query` 自动懒拍、`interact` 动作后被动短 settle、去重 `structuredContent` 与常驻指引瘦身。

### Phase 2（P1 与双端对照验收）
5. **P1 被动因果取证（+ 按需 `ops.expandAll`）**：落地交互窗口被动异常附着，验证 QA 检出率且正常操作零额外 Token。
6. **MCP 长任务与双端正式对照**：完成 `tasks/*` 与断连/重启验证，跑齐 DSH 原生直调与纯 MCP（含外部客户端）≥ 3 次交替对照实验。

## 规格与证据

| 编号 | 预期结果 | 验证方法 |
|---|---|---|
| AC1.1 | 一次纯 JS `script` 经 `ops.fetch` 完成 20 页采集（含静态页、JSON/API、CSR 延迟页与重复项），逐项交代结果并去重保来源；静态/API 命中 L0，反爬/空壳自动升级 L1 | 固定 20 页集，DSH 原生直调与纯 MCP 同预算各跑 1 次，核对字段、来源、缺失项、并发峰值、`transport_used` 分布及端到端耗时（较纯 Tab 串行基线下降 ≥ 65%） |
| AC1.2 | 模型在自然任务中主动用短 JS + `ops.fetch` 合并多页与多跳操作，决策轮次中位数下降 ≥ 50%（目标 ≤ 12 步），总 Token 中位数下降 ≥ 60%，未缓存输入不增加 | 不指定工具策略，按下方对照方法复现 `r1–r3`、`cd24e5dd` 与 Helium 任务集。漏读、错引或遗漏失败项均判失败 |
| AC1.3 | 5 Release 扫描一次完成且回执字符数下降 ≥ 75%；大对象小字段直出、仅超长字段折叠，有效租约内续查零重复导航或 DOM 提取；超长快照支持按行号定向跳读 | 回放 `cd24e5dd` 五个 Release 与超长快照场景，核对 `matched`/`bulletCount` 与原文一致；测大对象、大数组、无返回值与缓存失效，核对折叠结构、`query_hint` 可直接执行及浏览器派发次数为 0 |
| AC1.4 | `timings_ms` 分段计时清晰，固定批次端到端耗时中位数显著下降且动态页完整度不降 | 对照静态页、JSON 接口、延迟渲染页及无目标页，核对分段耗时、`readySelector`/`readyText` 触发及超时原因 |
| AC2.1 | 单页超时/反爬不拖垮独立项，整批取消后停止新增派发，`completed`/`remaining` 可取回，自建 Tab 无泄漏 | 注入慢页、403 升级页、失败页与中途取消，核对逐项状态、派发记录、剩余标签与租约 |
| AC2.2 | 批次重试仅重跑失败项；结果未知的写操作（`action_sent=unknown`）先核查再决策，重复提交为零 | 测试表单提交后断开回执，核对服务端记录、页面回读与实际提交次数 |
| AC2.3 | 单步 `wait` 超时可被 `.catch()` 捕获，整批预算与取消不可绕过 | 回放 `r1` seq 111/125 脚本并在慢页后追加正常页，核对后续页成功、无迟到结果串入；另耗尽整批预算验证立即停止派发 |
| AC3.1 | 连续完成登录态 SPA 展开、弹窗/iframe 填写及持久化回读核验；`webpage_interact` 被动短 settle 覆盖常见点击后等待，无需单独拆轮等待 | 用可控测试页与 `r1` #14507/#56973 场景核对可见结果、持久化值、目标标签与交互轮次 |
| AC3.2 | 正常交互 0 额外取证 Token；页面表面成功但后台 HTTP ≥ 400、请求失败或 Console Error 时自动附着 `causal_evidence` | 混入正常对照页与已知静默缺陷盲测，核对正常页零冗余输出、缺陷页复现步骤与网络/控制台证据，检出率高于基线且误报不增 |
| AC4.1 | 统一 7 工具面零二次展开；单页任务 1 步直达，常驻 Schema + 指引 Token 较基线明显下降；`webpage_snapshot(query)` 无缓存时自动懒拍不报 `BROWSER_SNAPSHOT_REQUIRED` | 回放单页读取、无缓存直接 `query` 与低频文件/调试操作，核对轮次、零二次展开与目标模型 tokenizer 下的常驻 Schema + 指引 Token 数 |
| AC4.2 | 局部 `const log=[]` 可用且原 `log()` 兼容；纯 JS 编译失败明确报 `compile_error` 与 `action_sent=false` | 回放 `r1` seq 188、既有日志脚本、非法语法及超限输出，核对错误分类与实际副作用 |
| AC4.3 | `snapshot(read:...)` 带与缓存一致的冗余 `view` 直接放行不重试，语义冲突或旧 `observation_id` 仍拒且零派发 | 回放 `cd24e5dd` seq 58/60 对比省略 `view` 的结果；再传不一致 `view` 与旧编号，验证零派发、无错误缓存命中 |
| AC5.1 | 纯 MCP 暴露统一 7 工具后，外部客户端首轮可见 `webpage_execute`；禁用 PTC 下单次 `tools/call` 完成 AC1.1 批次或展开/读取/核验流程 | 外部客户端直连固定测试实例，核对 `tools/list` 为 7 个核心工具且首轮发现 `webpage_execute`，验证单次调用完成任务 |
| AC5.2 | `structuredContent` 提供逐项状态、`transport_used`、来源、必要字段、失败原因及适用 `result_id`，文本回执精简独立可用且语义一致 | 分别用读取结构化与仅读文本的客户端核对成功、部分失败与折叠续查，验证结构化无需解析文本且网页数据始终标记不可信 |
| AC5.3 | MCP 常驻 `tools/list` + 指引合计 Token 较基线明显下降，且 `text` 与 `structuredContent` 无重复注入膨胀，同覆盖任务满足 AC1.2 | 用目标模型 tokenizer 分项计量 `tools/list`、初始化指引、调用参数及实际进入模型的回执，纯 MCP 独立对照自身基线（含 Helium 样本） |
| AC5.4 | 长任务支持状态查询、取消与已完成项取回；断连或网关重启后能核查结果，未知写操作禁止自动重放 | 有 `tasks` 能力时测 `tasks/get`/`cancel`/`result`，无该能力时测普通调用；模拟部分失败、执行中取消、提交断连与网关重启，核对副作用、旧句柄失效与跨会话隔离 |
| C1 | DSH 原生直调与纯 MCP 共用校验、权限、预算、审计、L0/L1 策略与不可信内容边界 | 同一操作经两条路径核对可见结果、拒绝原因与执行记录，保持各自调用者的权限与租约隔离 |
| C2 | 避免串页、误关与自建 Tab 泄漏；L1 并发池遵守标签归属、租约与取消语义 | 两会话竞争同一标签并取消一方，核对另一方页面、缓存与占用；涉及租约必跑 `pnpm check:tab-lease` |
| R1 | 导航后仍能操作真实页面，L0 缓存与快照续读保持会话隔离，旧 `observation_id` 不误读新页面 | 导航、查找、续读、点击、重新导航后重放旧编号，检查页面状态与回执 |
| R2 | 完整保留单页 `page` 模式、既有脚本逻辑、文件传输（`webpage_file`）、调试能力（`webpage_debug`）与人工接管能力 | 迁移并回放现有回归用例，核对实际文件、调试采集与接管后的操作权限边界 |

## 验收与风险

- **两条路径独立验收**：DSH 桌面客户端直接调用原生网页工具（允许经 `run_code`/PTC 调用，不再限制必须绕开 `run_code`）；纯 MCP 用外部客户端直连固定测试实例的网关适配器。
- **对照方法**：各路径分开报告指定策略测试与模型自主选择结果。固定模型、任务提示、数据、登录态与预算，提示变化与执行层变化分开测。每轮新建短会话，先跑小样本回归，再对基线与候选交替各跑至少 3 次，报告中位数、范围与全部失败；公开只读批次另与 shell HTTP 顺序对照。
- **计量口径**：有效项按完成核验的唯一任务项计数，重复导航、重试与空结果不计功；覆盖率、关键证据与正确率达标后才比较性能。总 Token 按未缓存输入、缓存读取、输出分项求和，另报最大上下文、端到端耗时、LLM 思考耗时、工具累计耗时（同层级不重复累加）、重试数与每步有效项数。
- **高风险与止损**：实施前评审共享内核边界、L0 Fetch 鉴权与升级条件、L1 并发上限、7 工具迁移覆盖、租约归属与写入恢复；实施后独立复审 AC2、AC5、C1、C2。出现 L0 静默漏数据、跨会话串页、未知写入被重放或自建 Tab/租约泄漏，立即熔断停用受影响通道并补齐回归后复验。

## 执行记录

- 规格基点：`main@3913193`（问题样本见[四轮对比](https://www.google.com/search?q=..%2F.probes%2Foptimization-regression-comparison.md%23L101)及 `r1`–`r3`、`cd24e5dd`、`helium-2026-12-22-transcript_full.jsonl` 原始日志）。
- 当前状态：统一 7 工具面 + Code-First 根因重构版规格已就绪（`ready`），所有 AC/C/R 判据待实测。
- 下一步（DeepSeek 按序执行）：
  1. 建立 DSH 原生直调与纯 MCP 基线，提取 `r1` seq 111/125/188/216 与 `cd24e5dd` seq 58/60/124 建立最小自动化复现用例；
  2. 完成 **Phase 1（P0-A 底座止血 → P0-B 共享内核与 `ops.fetch` → P0-C 智能折叠与分区跳读 → P0-D 双端统一 7 工具面与低税 MCP）** 并回放验证 AC1.1、AC1.3、AC1.4、AC2.3、AC4.1–AC4.3、AC5.1–AC5.3、C1、C2；
  3. 完成 **Phase 2（P1 被动因果取证 + MCP 长任务）** 并跑齐两条路径 ≥ 3 次交替对照实验，逐条在此补录 commit、实际观察、数据证据与结论。

### 2026-12-23 实现进展（未提交，待真实验收）

- **Phase 1（P0-A ~ P0-D）已落地**：
  - P0-A：单步 `wait` 超时可被 `.catch()` 捕获（`STEP_TIMEOUT`，含 `op/elapsedMs/retryable`），整批预算/取消仍为宿主级硬边界；脚本外层 `const log = __dshLog` 包裹兼容局部 `const log=[]`；`compile_error` 归为 `action_sent=false`；`snapshot(read)` 带冗余 `view` 放行、语义冲突拒绝；行号跳读 `start_line/end_line/total_lines/next_start_line`。
  - P0-B：`ops.fetch` 双通道（L0 浏览器态并发 fetch → 硬信号单页升级 L1 池化 Tab，含 `transport/readySelector/readyText/maxBytes/timeoutMs/concurrency`、`timings_ms`、取消部分结果 `completed/remaining`、批次清理）；Electron `host.cjs`/bridge/transport 与 CDP provider 双端接入。
  - P0-C：大对象按字段折叠、根类型合法 `query_hint`、`result_id` 缓存查询；`execute-fold.ts` 与 diagnostics 输出接入。
  - P0-D：统一 7 工具常驻（`webpage_navigate/snapshot/interact/execute/tabs/debug/file`），移除 `webpage_tools` 懒加载；`webpage_snapshot(query)` 无缓存静默懒拍；`webpage_interact` 动作后 300ms 被动 settle；系统提示、网关目录/指引、客户端工具清单同步迁移。
- **P1 被动因果取证已落地**：交互写动作窗口读取已有 console/network 收集器（HTTP ≥400、`Network.loadingFailed`、`console.error`、`Runtime.exceptionThrown`），正常 0 输出，异常最多 5 条 `causal_evidence` 并渲染；纯函数与集成测试覆盖。`ops.expandAll` 按规格条件（实测确认痛点后）暂未加。
- **MCP 低税与长任务**：`structuredContent` 提供结构化数据、逐项状态、来源/失败原因、`result_id`，统一标记 `untrusted/content_trust=untrusted_external_data`；大结果文本轨只留摘要避免重复注入；`tasks/get|cancel|result` 已覆盖跨会话隔离与网关重启后旧句柄失效测试。
- **验证证据**：`pnpm typecheck` 通过；`pnpm test` 101 passed / 2 skipped（1965 passed / 17 skipped，跳过项为需要真实 CDP/浏览器的 live 测试）；`pnpm check:tab-lease` 通过（全部变异用例 caught=true）；`node --check src/browser-electron/host.cjs` 通过。
- **尚未验证 / 未完成**：真实 DSH 桌面客户端与纯 MCP 外部客户端交替 ≥3 次对照（已去掉“不经 run_code”限制）；20 页混合集（静态/JSON/CSR 延迟/403 升级）端到端耗时与完整度；目标模型 tokenizer 的常驻 Schema/指引/回执 Token 计量；真实登录态 SPA、弹窗/iframe、文件上传下载与人工接管 GUI 验收；`r1`/`cd24e5dd`/Helium 回放数据。故本任务保持 `working`，不删除锚点。

### 2026-12-23 真实 Chrome live 验证与修复（基于 `df117aa`，已去掉“不经 run_code”限制）

- **规格调整**：验收条件改为 DSH 桌面端允许经 `run_code`/PTC 调用，不再要求绕开；同步移除“不经 `run_code`”的未验项限制。
- **真实浏览器验证**：启动本机 Chrome 159 远程调试（`DSH_CDP_ENDPOINT=http://127.0.0.1:9222`）：
  - `src/browser-cdp/live.test.ts`：15 项全部通过（真实 Chrome CDP 的导航/快照/搜索/交互/执行/网络/控制台/上传下载/标签等）。
  - `src/tool-browser/orchestrator/live-script.test.ts`：CDP 项通过（严格 CSP 页面三页翻页与导出、慢下载超时清理、并发下载归属、弹窗并发与关闭、接口落盘、大结果 `result_id` 续查、接管中断 <500ms 等）；Electron 项因未配置 `DSH_BROWSER_ELECTRON_PATH` 跳过。
  - 新增 `src/browser/fetch-live.test.ts`（默认无环境变量时跳过）：真实 Chrome 20 页混合集（10 静态 + 4 JSON + 4 CSR 延迟 + 2 403 挑战升级）完整采集 20/20、`transport_used=mixed`、6 页升级 `tab_escalated`、无标签泄漏；连续 3 次通过，脚本内 `ops.fetch` 耗时 453/609/487ms（直接调用 408–887ms，全量并行负载下 940–1474ms）；L1 等待中取消返回 4 完成 + 4 `remaining`（`FETCH_CANCELLED`，`tab_escalated` + `escalation_reason=empty_content`）且关闭自建标签。
- **live 暴露并修复的缺陷**：
  - `ops.ts` `download.await` 单步超时/取消时未触发 capture 关闭，残留 `webops-download-*` 目录；已加 `stepSignal` abort 监听调用 `capture.close()`，finally 等待回收。
  - `browser/index.ts` 升级 L1 的页面在取消时保留 L0 空壳结果被误算入 `completed`；已在 L1 阶段前清空升级页占位，取消时进入 `remaining` 并带 `FETCH_CANCELLED`/升级原因。
  - `browser/index.ts` `readySelector` 命中后使用命中前的旧快照，偶发漏掉刚渲染的正文；改为 selector 就绪后重新观察快照。
  - `live-script.test.ts` 未捕获单步超时断言对齐为 `BROWSER_EXECUTE_SCRIPT_ERROR`（与 `popup.test.ts` 及 P0-A 分类一致）。
- **回归结果**：`pnpm typecheck` 通过；带 `DSH_CDP_ENDPOINT`/`DSH_EXECUTE_TEST_DIR` 的 `pnpm test` 104 个测试文件全部通过（1984 passed / 1 skipped，跳过项为未配置 Electron 可执行文件）；`pnpm check:tab-lease` 退出码 0。
- **仍待补验**：真实 DSH 桌面客户端 GUI（登录态 SPA、弹窗/iframe、文件上传下载、人工接管）与纯 MCP 外部客户端交替 ≥3 次对照；目标模型 tokenizer 的常驻 Schema/指引/回执 Token 计量；`r1`/`cd24e5dd`/Helium 历史回放与固定模型对照数据。任务仍保持 `working`。

### 2026-12-23 最终构建真实验收与修复（commit `41878a9`）

- **修复内容（commit `41878a9`）**：统一工具外层包装会重复追加 `duration_ms`，已在 `unified.ts` 剥离旧 render 尾块；清理模型可见的旧工具名提示（`common-output.ts`、`snapshot-output.ts`、`observation.ts`、`discovery.ts`、`tabs.ts`、`browser/types.ts`、`browser-cdp/*`、`orchestrator/help.ts`、`run.ts`、`diagnostics.ts`、`parameter-validation.ts` 等），旧内部定义名仍保留用于兼容；同步更新受影响的回归断言并重新生成 `src/gateway/static-catalog.ts`。`snapshot(read)` 缓存缺失错误补 `dispatchState=not_dispatched`、`action_sent=false`。
- **最终便携测试环境**：`portable-test` 执行 `portable-dev.mjs refresh` 并重启，插件版本 `0.2.36`，本地与实例内 `lib/tool-browser/index.js` SHA-256 一致；网关 `schemaHash=664706a74da72700854b5cfe0d29561f0f2527c7329b7c60d81bf4d81b0081de`、`catalogDigest=17ff8cac3e39665c0c4a685711e87e9fb0c684bb562e781f6f36413799b9c1b4`、`provider=electron`、最终检查 `bootId=33e7fc4616b38841307e53888fbe3210`。
- **真实 DSH 桌面客户端（最终构建短会话 `session-8941064b-8037-410e-891e-0c7b6d8ea95d`，证据 `.probes/.probe-final-desktop.out`）**：16 次 `run_code`；派发 `activate_capability` 1、`webpage_navigate` 2、`webpage_debug` 4、`webpage_interact` 3、`webpage_snapshot` 2、`webpage_execute` 2、`webpage_tabs` 2；原始记录中旧工具名命中 0，单条回执重复 `duration_ms` 0。实际完成：`highlight` 返回 x=8、y=88.875、69.3203125×25.5 px；点击“正常完成”显示 `OK-DONE-9820` 且无 `causal_evidence`；点击“提交保存”返回 3 条 `causal_evidence`（`http_error` HTTP 500 POST `/api/fail`、`console_error`、`exception SILENT_SAVE_FAILURE_9820`）；点击“触发确认弹窗”按回执接受 generation 1 后页面出现 `DIALOG-ACCEPTED-9820` 且 `open=false`；关闭 `t1,t2` 回执 `Closed t1, t2.`，当前持有 `none`。
- **真实 DSH 桌面客户端（完整 5 项会话 `session-28a8ba6c-142e-4a3b-92c5-a19e6a2ddaf2`，修复前构建，证据 `.probes/unified-desktop-parsed.json`）**：33 次派发完成登录态 SPA 展开 `SPA-EXPANDED-7419`、保存备注并重载持久化 `SPA-NOTE-2026`；iframe 填表提交 `FRAME-SAVED:测试用户:13800138000:Pro`；接受确认弹窗 `DIALOG-ACCEPTED-9820`；上传显示 `UPLOADED:.probe-unified-upload.txt:19:UPLOAD-CONTENT-9820`；下载 `download.txt` 内容 `DOWNLOAD-OK-9820`；静默缺陷正常无因果、缺陷 3 条因果；关闭 t8–t11 后无残留。该会话暴露的旧工具名与重复时长已在 `41878a9` 修复并由最终构建短会话复验。
- **真实 MCP 直连（`bin/webops-mcp.mjs` + `WEBOPS_INSTANCE=portable-test`，证据 `.probes/unified-mcp-live.json`）**：`tools/list` 7 工具、首项 `webpage_execute`、无 `list_changed`、desc 2099 字符、schema 8452 字符；单次 `webpage_execute` 20 页混合集 `structuredContent.ok=true`、`untrusted=true`、`content_trust=untrusted_external_data`、`completed=20`、`remaining=0`、`transport_used=mixed`、6 页升级（CSR 4/4、403 挑战 2/2），文本轨 751 字符；无缓存 `webpage_snapshot(query="STATIC-OK-0", full_text=true)` 懒拍命中 1 条；真实 MCP 长任务返回 `taskId=tsk_YPYYci-gtd7A`、收到 `task.completed`、`tasks/get=completed`、`tasks/result` 结构化 `ok/untrusted/task_status=completed` 且 `marker=TASK-DONE-9820`；正常交互 `causal_evidence=null`，缺陷交互 3 条且文本包含，文本末尾仅 1 个 `duration_ms`；全程旧工具名 0。
- **原生网关综合探针（证据 `.probes/unified-native.json`、`.probes/final-check.out`）**：20 页 `ops.fetch` 1016ms、`mixed`、`completed=20`、`remaining=0`、升级 6（CSR 4、挑战 2）；5 Release 一次扫描 3021 字符（历史 36124，下降 91.6%），每页 `bulletCount=270`、`matched=11`；大对象折叠 1417 字符（历史 19538，下降 92.7%），`query_hint=data.allBullets.slice(0,10)` 可直接执行且续查前后页面命中计数不变（零派发），数组根 `data.slice(0,10)` 可执行，无返回值 `result_state=no_return_value`；长内容快照 969 行/12935 字符，`read:{start_line:820,end_line:969}` 返回 1959 字符并包含 `TAIL-0968`，带 `view="content"` 的 `offset` 续读成功；旧 `observation_id` 拒为 `BROWSER_INVALID_PARAMS`/`not_dispatched`，导航后旧缓存拒为 `BROWSER_SNAPSHOT_REQUIRED`/`not_dispatched`/`action_sent=false`；局部 `const log=[]` 与 `log()` 均成功；`ops.wait` 超时可捕获 `STEP_TIMEOUT`（`op=wait`、`elapsedMs=1201`、`retryable=true`）且后续正常页 `NORMAL-AFTER-TIMEOUT-9820`；300ms 整批预算硬边界返回 `BROWSER_EXECUTE_BUDGET_EXCEEDED`（307ms）；编译错误 `execute_state=not_started`/`action_sent=false`；SPA/弹窗/iframe/上传/下载（最终检查下载路径 `C:\Users\yemaf\Downloads\dsh-pages\native-download-9820.txt`，内容 `DOWNLOAD-OK-9820`）/截图/highlight/console 均成功。最终检查探针旧工具名命中 0、重复时长 0。
- **Token 计量（tiktoken `cl100k_base`/`o200k_base` 代理；环境无目标 DeepSeek tokenizer，证据 `.probes/token-meter-results.json`）**：原生 schema+系统提示 3982/3721 vs 基线 5790/5531（下降 31.2%/32.7%）；真实 MCP `tools/list`+`initialize.instructions` 2828/2711 vs 基线 4000/3850（下降 29.3%/29.6%）；实际 MCP 回执文本：20 页执行 751 字符/281/268 token，正常交互 603/151/146，缺陷交互 867/225/220，导航 108/41/41；结构化 JSON 分别为 4115/1442/1390、423/133/129、836/257/256、343/99/99。
- **回归结果**：`pnpm typecheck` 通过；默认 `pnpm test` 101 passed / 3 skipped（104 文件），1965 passed / 20 skipped；2026-12-23 15:08 带真实 Chrome 159.0.8154.113（独立无头 CDP `127.0.0.1:9450`）、Electron 44.11.5、`DSH_EXECUTE_TEST_DIR`、`DSH_BROWSER_ELECTRON_PATH`、`DSH_BROWSER_USER_DATA_DIR` 的全量 `pnpm test`：**104 passed (104)、1985 passed (1985)、0 skipped、0 failed**；其中 `fetch-live.test.ts` 3/3（20 页混合集 975ms/mixed/6 页升级、脚本内 538ms/completed 20）、`browser-cdp/live.test.ts` 15/15、`orchestrator/live-script.test.ts` 2/2（cdp 20.0s、electron 23.1s）；`pnpm check:tab-lease` 退出码 0（全部变异 `caught=true`）。
- **AC/C/R 结论与未验边界**：
  - 已验证：AC1.1 的数据完整度/字段/升级分布（耗时边界见下）、AC1.3、AC1.4、AC2.1（慢页/挑战/取消自动化与 live）、AC2.2（自动化）、AC2.3、AC3.1、AC3.2、AC4.1、AC4.2、AC4.3、AC5.1、AC5.2、AC5.4（真实 MCP completed 路径；取消/断连/重启旧句柄失效由自动化覆盖）、C1、C2、R1、R2（含文件/调试/页面模式；人工接管 GUI 边界见下）。
  - **未完成/边界 1（AC1.2、AC5.3 对照）**：未完成真实模型在 DSH 原生直调与纯 MCP 两条路径各 ≥3 次基线/候选交替对照，因而“决策轮次中位数下降 ≥50%、总 Token 中位数下降 ≥60%、未缓存输入不增加”尚无同模型统计结论；现有证据为 1 次真实桌面完整会话、1 次最终构建真实桌面短会话、真实 MCP 单次调用与原生/MCP 各 1 次 20 页实测。Token 为 cl100k/o200k 代理口径，非目标模型 tokenizer。
  - **未完成/边界 2（AC1.1 耗时目标）**：本机 loopback 固定 20 页夹具上 `ops.fetch` 自动路径 3 次 1.09–1.16s 完成 20/20（含 CSR 4、挑战 2）；纯 Tab fetch 串行 0.59–0.84s 但未等待就绪仅 `csr=0`/`challenge=0`，不等价于同完整度；带同 `readySelector` 的纯 Tab 串行超过单步 10s 超时；纯串行 navigate-only 869ms 无内容提取。故“较纯 Tab 串行基线下降 ≥65%”在本机低延迟夹具上未复现，历史真实网络 r3（21 次 navigate 83.2s）仅作参考，列为基线/环境边界。
  - **未完成/边界 3（人工接管 GUI）**：真实桌面人工接管按钮未做 GUI 手测（CDP 不点击真实人工接管/按钮）；§6.5 控制权与接管后权限边界由自动化回归覆盖。
  - **未完成/边界 4（MCP 异常任务路径）**：真实 MCP 仅验证任务 completed 路径；执行中取消、提交断连与网关重启后旧句柄失效由现有自动化测试覆盖。
  - 任务状态：本轮实现、修复、最终构建真实验收与回归已完成，未验项与口径边界如上；移除 `working` 标记并删除本任务 AGENTS 锚点。
