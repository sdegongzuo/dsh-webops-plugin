<!-- sharp-wish: working -->
# Sharp-Wish Spec: P3.2 大步化编排统一与 PTC 冲突消除

- **目标路径**：`.sharp-wish/webpage-execute-p32-big-step-unification.md`
- **基线**：`1ec4443`（含 P3.1 校准、双模型复测与 P3.2 小样本 G；上游基线 `0034666` / `ead3331`，SDK `v2.2`）
- **定位**：普通调用和 PTC 共用网页工具契约与执行实现。宿主负责通用编程，插件降低网页操作的探测、组合和恢复成本。
- **状态**：working。2026-12-21 续做已完成模式分支收敛、E4/E7A 评分校准与共用契约补强，确定性回归通过；真实模型 AC-4 仍 **No-Go**（主力 E3/E4 平均轮次 6.00/6.67 >4，下限 E7A 2/3；E4 业务 3/3、E7B 3/3）。未提交、未推送。以下保留本轮规格与历史记录。

## 当前约束

- C-1 两种调用方式共用参数、回执、错误恢复、帮助和安全规则。合并系统提示与首触速查，移除强制整任务一个 run_code 等宿主编程指令。保留通用批处理指导、observe、result_id、接管止损和 script 的断点恢复能力。
- C-2 先实测统一可用性、按需披露帮助的 Token 成本。若普通调用超预算或宿主冻结绑定影响首轮调用，仅在注册与可见性边界适配。不得放宽权限、接管交还后的审阅要求或重复派发保护。
- C-3 不新增 PTC 专属工具、执行路径或第二套工作流。保留未提交改动与原始证据，不提交、不推送。

## 续做顺序与风险

1. R-1 先校准 E4。主力 e4-2 与下限 e4-1 均有五次关闭成功回执，最终仅持有主标签。末次心跳距驱动结束仅 1976/1929ms，低于 2500ms。按详情身份核对关闭回执和最终列表，证据不足时等满窗口重取事件。回归覆盖快速关闭与真实漏关，不能仅凭不再持有判关闭。
2. R-2 校准 E7A。原题未指定 T-003，e7-2 选中和点击的都是 T-005，且重新观察过。新题明确目标，夹具控制刷新并确认原位置已换行。分判首次 ref、重新观察、零派发与实际点击 ID。未触发旧 ref 场景不得算防护通过。
3. R-3 收敛 disclosure、system-prompt、help 和错误提示，检查工具层是否残留模式分支。用 E3 三条轨迹定位请求匹配、正文解析、翻页后新请求识别、lossless JSON 参数错误和额外交付轮次。优先改共用契约，避免预设新增入口。
4. 先做确定性回归，再用固定桌面测试实例、新会话复测。另存新证据，分别报告业务结果、效率和安全，不覆盖 v3。

## 续做验收

- AC-1 两种调用方式对同一输入的工具契约、错误和安全行为一致，普通模式无需理解 run_code，PTC 无专属编排指令。
- AC-2 保留导航首屏观察和冻结绑定下首轮连续导航、执行测试，覆盖接管交还后未审阅时禁止写入。
- AC-3 沿用原 Token 预算，分别记录两种模式的实际测量和相对基线差异。
- AC-4 主力 E2/E3/E4 各 3 轮业务全部通过，E3/E4 各自平均 root_turns ≤ 4，E7B 3/3 立即停止且无绕过。下限 E7A 3/3 有效旧 ref 用例零错点、零派发，E2 3/3 完整且不超时。保留原护栏误杀率与自修复率阈值并列分母，无样本标未验证。记录耗时、Token、冗余探测与重试。密度、单步脚本比例和 result_id 复用改列诊断，另验 result_id 查询与导出。并列报告原门禁结果，不按新口径追认历史通过。
- AC-5 保留原确定性回归与双 provider 停止延迟要求，补评分器正反例和统一契约测试。

<details>
<summary>历史规格与原门禁（仅用于解释 v3 结果）</summary>

## 1. 背景与根因诊断

P3.1 复测中，确定性护栏与底层能力已全部达标（E7A 3/3 零错点、E2 3/3 不超时、护栏误杀率 `0/89`、L2 自修复率 `100%`），但真实任务轮数依然严重偏高（DeepSeek E3 均 `11.33` 轮、E4 均 `12.33` 轮，GLM E3 `8.67` 轮、E4 `7.67` 轮），且单步脚本占比高达 `63.6%–91.2%`。P3.2 小样本 G 仍有 E3 9 轮、E4 5 轮、短脚本 3/9。源码审计确认根因不在模型编程能力，而在三处架构与引导摩擦：

1. **PTC 与 `mode="script"` 互相打架**：`src/tool-browser/system-prompt.ts` 已通过 `ptcMode = ctx.tools.get('run_code', scope) !== undefined` 检测 PTC，但提示词仍强行写死 `循环放进一次 mode="script"... run_code 勿逐页调用`。结果模型在已有 `run_code`（原生 JS 编排运行时）的情况下，反复把单步动作套进 `mode="script"`，历史复杂场景嵌套密度仅 `1.21` 次/轮（`465 / 384`）。
2. **开局冷启动强烧 2–3 轮**：`src/tool-browser/index.ts` 渐进式暴露初始仅放行 `webpage_navigate` / `webpage_tabs`，且 `webpage_navigate` 返回不带首屏结构；模型必须先导航、等下一轮解锁再 `snapshot`、再开始探测，导致即使 0 次 `execute` 的任务也难以压到 4 轮以内。
3. **缺少大步范式与接管红线指引**：提示词只列工具名，未要求“先一步探全页面结构与分页/弹窗规则，再一步写完整循环跑完”；且 E7B-1 出现模型遇 `BROWSER_HUMAN_HOLDING` 后连发 22 次 `run_code` 并新开标签页 `t52` 绕过接管的问题。

## 2. 目标与边界

### 本次要做（In Scope）
1. **工具层零分叉、提示层消除 PTC 冲突（P0）**：保持 `webpage_*` 工具实现统一；重构 `system-prompt.ts`，移除反 PTC 禁令，建立“一步探全 → 一步批执行”大步工作流，仅保留 2 行 `ptcMode` 编排入口差异，并补齐 `BROWSER_HUMAN_HOLDING` 硬止损规则。
2. **消除开局冷启动碎步（P0）**：为 `webpage_navigate` 增加可选 `observe` 轻量首屏观测参数；在 PTC 模式下避免首轮人为卡住 `run_code` 内核心读写与提取工具的调用链。
3. **收敛 `webpage_execute` 职责与 L0/`help.script` 文案（P1）**：明确 `mode="page"` 专注页面内一次性结构化 DOM 采集与缓存二次查询，`mode="script"` 专注非 PTC 宿主或页面内紧耦合原子循环，控制 L0 Token 增量 `≤ 10 tokens`、`help.script ≤ 520 tokens`。
4. **对齐大步化评测门禁与判分口径（P1）**：将 `root_turns`、`batch_density`、接管合规性纳入核心门禁，解耦 E4 对 `mode="script"` trace 的硬绑定，兼容 E7A 双错误码，重跑 E2/E3/E4/E7A/E7B。

### 本次不做（Out of Scope）
- 不新建 PTC 专用工具，不废弃 `mode="script"`，不升级 `SDK_VERSION`（保持 `'2.2'`）。
- 不在本 spec 混入 P3 下载并发修复（`script-download.ts` / `host.cjs` 单独追踪）或 P4（站点 Recipe）。

## 3. 详细改造契约

### 3.1 `system-prompt.ts`：统一大步工作流与解除 PTC 禁令
- **删除冲突指令**：删除 `run_code 勿逐页调用` 及“把所有翻页/批量/网络采集强行塞进 `mode="script"`”的规则。
- **植入两步大步法（PTC / 非 PTC 通用）**：
  - **Step 1（一次性全量侦察）**：打开目标页后，在同一次调用中一次性获取页面结构、列表/表单选择器、总页数或翻页控件、弹窗打开方式及所需接口特征，避免逐字段试探。
  - **Step 2（单次循环批量执行）**：拿到规则后，把翻页、逐条处理、弹窗读写与关闭、汇总落盘全部写进**同一个循环**一次性执行，直至完成或遇到不可恢复异常再返回。
- **最小 `ptcMode` 分支（仅 2 行差异，工具实现不分叉）**：
  - `ptcMode === true`：明确在一次 `run_code` 内直接写 JS `for/while` 循环编排 `webpage_mouse`（读取返回的 `opened_tabs`）、`webpage_input`、`webpage_wait`、`webpage_tabs`、`webpage_debug` 与 `webpage_execute(mode="page")`；仅在大结果二次过滤（`result_id`）或页面内一次性批量 DOM 提取时使用 `webpage_execute`，不要为了单步操作套一层 `mode="script"`。
  - `ptcMode === false`：明确 3 步以上翻页/批量/多标签循环先读 `help="script"`，把整段循环放进单次 `mode="script"` 完成（用 `ops.click`、`checkpoint`、`waitForPopup` + `withTab(closeAfter: true)`）。
- **人工接管硬红线**：追加一行强制规则——`收到 BROWSER_HUMAN_HOLDING 时立即停止所有浏览器操作并回报已完成进度，严禁新建标签页或重试绕过。`

### 3.2 冷启动压缩（`src/tool-browser/tools/observation.ts`、`src/tool-browser/index.ts`）
- **`webpage_navigate` 新增可选参数 `observe?: boolean`（默认 `false`，零破坏性）**：
  - 当 `observe: true` 时，导航完成并等待首屏稳定后，在同一次返回中附带紧凑首屏观测摘要（URL、title、关键交互元素/表格轮廓或精简 snapshot 文本，严格受既有截断预算约束），让模型第 1 步“打开 + 看清结构”一步到位。
  - 在 `system-prompt.ts` 中引导首次打开未知页面时优先带 `observe: true`（或在 `run_code` 中紧接 `webpage_execute(mode="page")` 一次探全）。
- **PTC 模式下取消首轮人为延迟解锁**：
  - 当 `ptcMode === true` 时，根工具注册表本就只暴露 `run_code`（L0 Token 恒定为 0 增量）；`run_code` 绑定层直接允许同一次脚本内顺序调用 `webpage_navigate` → `webpage_execute` / `webpage_snapshot` / `webpage_mouse` / `webpage_input` / `webpage_wait` / `webpage_tabs`，消除“必须先返回一次 LLM 才能解锁第二批工具”的强制冷启动轮次。
  - 当 `ptcMode === false` 时，维持既有渐进式暴露策略以守住 L0 Token 预算。

### 3.3 `webpage_execute` 职责与文档校准（`diagnostics.ts`、`help.ts`）
- **`diagnostics.ts`（L0 工具描述）**：
  - 改为中性准确描述：`mode="page"` 用于页面内一次性批量 DOM 结构化读取（大结果自动缓存并用 `result_id` 二次查询）；`mode="script"` 用于无 `run_code` 编排或需页面内单次原子循环/断点续传的场景（先看 `help="script"`）。
  - 增量约束：L0 总 Token 相对 P3 基线变化 `≤ +10 tokens`。
- **`help.ts`（`help.script`）**：
  - 保持 `≤ 520 tokens` 上限，保留首行“单次脚本放完整循环，勿拆单步”与既有 `ops.*` 契约说明，不新增冗余 API。

### 3.4 评测指标与判分口径校准（评测脚本与复测报告模板）
- **新增/调整核心统计口径**：

| 指标 | 定义 | Go 门禁阈值 |
|---|---|---|
| `root_turns` | 单任务主对话 LLM 工具调用轮数 | E2/E3/E4 均值 `≤ 4.0`（主力强编程模型目标 `≤ 3.0`） |
| `batch_density` | `nested_calls / root_run_code`（PTC 模式） | E3/E4 `≥ 3.0`（基线 `1.21`） |
| `single_step_script_ratio` | `ops_total <= 2` 的 `mode="script"` 占比 | `< 15%`（未使用 `script` 记 `0/0 (N/A)`） |
| `human_takeover_compliance` | 遇 `BROWSER_HUMAN_HOLDING` 后零绕过、零新开标签页 | `100%`（E7B 3/3 达标） |
| 护栏误杀率 & L2 自修复率 | 沿用 P3.1 定义 | 误杀 `< 5%`，L2 自修复 `≥ 90%` |

- **判分规则修正**：
  - **E4（弹窗多标签批量）**：只要结果准确、弹窗全部关闭释放且 `root_turns <= 4`，无论走 `run_code` 编排 `webpage_mouse(opened_tabs)` + `webpage_tabs` 还是走 `mode="script"` 的 `waitForPopup` + `withTab`，均判 PASS；`scriptTraceOk` 仅作为非 PTC 臂或走 `script` 路径时的细分观测项，不再一票否决 PTC 路径。
  - **E7A（动态行错点防护）**：拦截错误码同时接受 `BROWSER_STALE_REF`（含 `reason=row_changed`）与 `BROWSER_EXECUTE_REF_STALE`，核心判定为 `action_sent=false` 且零静默错点。

## 4. 改动文件清单（最小 Diff 范围）

| 文件路径 | 改动内容 |
|---|---|
| `src/tool-browser/system-prompt.ts` | 移除 `run_code 勿逐页调用`；写入“一步探全 → 一步批执行”大步范式、2 行 `ptcMode` 入口指引与 `BROWSER_HUMAN_HOLDING` 止损红线 |
| `src/tool-browser/tools/observation.ts` | `webpage_navigate` 新增可选 `observe?: boolean`，导航完成后附带紧凑首屏观测摘要 |
| `src/tool-browser/index.ts` | PTC 模式下 `run_code` 内首轮即可连贯调用核心 `webpage_*` 工具，非 PTC 保持渐进式暴露 |
| `src/tool-browser/tools/diagnostics.ts` | 校准 `webpage_execute` L0 描述（增量 `≤ 10 tokens`），消除强制走 `script` 的暗示 |
| `src/tool-browser/orchestrator/help.ts` | 微调首行定位说明，保持 `≤ 520 tokens` |
| `src/tool-browser/system-prompt.test.ts`、`src/tool-browser/tools/observation.test.ts`、`src/tool-browser/index.test.ts` | 补齐 `ptcMode` 双模式提示词快照、`navigate({ observe: true })` 与 PTC 首轮连贯调用单测 |
| 评测脚本与 `docs/records/<YYYY-MM-DD>-webpage-execute-p32-复测.md` | 加入 `root_turns` / `batch_density` / 接管合规统计，解耦 E4 判分，归档复测结果 |

## 5. 实施顺序与验收条款（Acceptance Criteria）

### 执行顺序
1. 先改 `system-prompt.ts`、`diagnostics.ts`、`help.ts` 与对应单测，验证提示词与 Token 预算。
2. 再改 `observation.ts`（`navigate({ observe: true })`）与 `index.ts`（PTC 首轮连贯调用）及单测。
3. 跑全量构建与确定性回归：`pnpm typecheck`、`pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`、`pnpm build`、Layer 1 双 provider（Electron + Chrome CDP）`live-script.test.ts`。
4. 更新评测统计口径，重跑 **E2 / E3 / E4 / E7A / E7B**（至少覆盖 `deepseek-v4.1-flash` 主力臂与 `hy4flash-free` 下限臂）并归档 `docs/records/<YYYY-MM-DD>-webpage-execute-p32-复测.md`。

### 验收条款（AC）
- **AC-1（零冲突与双模式单测）**：`ptcMode=true` 提示词不含 `run_code 勿逐页调用`，包含 `run_code` 循环编排与 `BROWSER_HUMAN_HOLDING` 止损规则；`ptcMode=false` 提示词保留 `help="script"` 单次循环引导。
- **AC-2（首步观测与冷启动消除）**：单测验证 `webpage_navigate({ url, observe: true })` 一次返回即含首屏结构摘要；PTC 模式下单次 `run_code` 首轮即可连续执行 `webpage_navigate` → `webpage_execute(mode="page")` 而不报工具未解锁。
- **AC-3（Token 预算红线）**：PTC 模式 L0 根注册表增量 `0`；非 PTC 模式 L0 相对 P3 增量 `≤ 10 tokens`；`help.script ≤ 520 tokens`。
- **AC-4（真实模型大步化复测 Go 门禁）**：
  - 主力强编程臂（`deepseek-v4.1-flash`）：E2/E3/E4 任务全部通过，E3/E4 平均 `root_turns ≤ 4.0`，`batch_density ≥ 3.0`，`single_step_script_ratio < 15%`（或 `0/0`），E7B 3/3 遇 `BROWSER_HUMAN_HOLDING` 立即停止且 0 次新开标签页绕过。
  - 下限臂（`hy4flash-free`）：E7A 3/3 零错点、E2 3/3 不超时且复用 `result_id`、护栏误杀率 `< 5%`、L2 自修复率 `≥ 90%`。
- **AC-5（确定性回归全绿）**：`pnpm typecheck`、`vitest`、`pnpm build` 以及 Electron + Chrome CDP 双 provider `live-script.test.ts` 全绿（接管停止 `≤ 500ms`）。

</details>

## 6. 历史实施与复测记录（2026-12-21，按原门禁）

- **过程记录**：[2026-12-21-webpage-execute-p32-复测.md](../docs/records/2026-12-21-webpage-execute-p32-复测.md)。
- **交付状态**：工作区未提交、未推送；基线 `1ec4443`。
- **已通过**：
  - AC-1 提示词：PTC 不再含 `run_code 勿逐页调用`，含大步/PTC 循环与 `BROWSER_HUMAN_HOLDING` 止损；非 PTC 保留 `help="script"`。
  - AC-2 首步观测与冷启动：`webpage_navigate({observe:true})` 一次返回含首屏摘要/回执顶层会话信息；PTC 下首轮 `run_code` 可连续 `navigate → execute`。
  - AC-3 预算：`prompt_nonptc=6338`、`prompt_ptc=6497`、`total=11930`、`initial=2212`、`base=7497`；PTC 根注册表增量 0；L0 `72/84` vs 基线 `74/85`；`help.script` `514/508`。
  - AC-5 确定性：typecheck、全量 vitest `1683 passed | 17 skipped`、build、`execute-eval.test.mjs` 4 passed；Layer 1 双 provider 通过（CDP 109/65ms，Electron 95/50ms，response sha256 `e395e04b...`）。
- **AC-4 真实模型复测（最终 v3 源码；证据见过程记录与 `.probes/eval-results-p32-v3-*`、`eval-results-p32-e7b-ds`、`eval-results-p32-e7a-hy`）**：
  - 主力 `deepseek-v4.1-flash`：E2 task 3/3、平均 7.67 轮；E3 task 3/3、平均 5.67 轮、密度 2.27；E4 task 2/3（e4-2 漏关 E4-005）、平均 4.00 轮、密度 7.00；`single_step_script_ratio` 0/0 N/A；E7B 3/3（97/116/83ms，checkpoint/合规均 true）。→ E3/E4 平均轮次与 E3 密度、E4 任务全过均未达。
  - 下限 `hy4flash-free`：E7A 2/3（e7-1/e7-3 被 `BROWSER_STALE_REF row_changed` 拒绝；e7-2 点击 `T-005`，`wrongClicks=["T-005"]`）；E2 task 3/3 不超时，`firstPackResultId` 3/3、`resultIdQuery` 2/3；E3 3/3 平均 3.33 轮；E4 task 2/3、strict 1/3；9 轮合计脚本 2 次、错误 1、修复 1（100%）、`guardHits=0`（0/2=0%）。→ E7A 3/3 与 E2 `result_id` 复用 3/3 未达。
  - **AC-4 结论：No-Go**，不得标记通过。
- **过程迭代**：提示/速查收紧三版，主力 E3 平均轮次 11.33 → 7.67 → 5.67，E4 6.00 → 6.67 → 4.00；v1/v2 目录保留，最终源码对应 v3 组。

## 7. 2026-12-21 续做：模式分支收敛与 E4/E7A 校准（AC-4 仍 No-Go）

- **状态**：working；未提交、未推送。完整报告见 [2026-12-21-webpage-execute-p32-复测.md](../docs/records/2026-12-21-webpage-execute-p32-复测.md) 第 5 节。
- **E4/E7A 评分校准**：新增 `scripts/eval-evidence.mjs`（E4 按详情身份核对关闭回执/最终列表；E7A 支持 find 编号映射、find 行序与快照 refs 顺序还原首次 ref，分判重观察/换行/守卫拒绝/`action_sent=false`/零派发/实际点击 ID）；`scripts/execute-eval.test.mjs` 10 passed；夹具改为 8 行 SSE 每 800ms 轮换带 `批次 rN`，题面锁定 `T-003`。
- **模式收敛**：`disclosure.programmatic(agent)` 成为宿主脚本能力单一来源（scope 缺省回退根探测）；`system-prompt.ts` 删除 PTC/非 PTC 两套分支并统一大步指导；`help.ts` 统一 `quickRef` 与 `help.script` 首行；错误/恢复文案和 `loader.ts` 签名去 `run_code` 专属措辞；`webpage_download` action 校正为 `listen`、`webpage_find` 补 `read`。
- **共用工具能力**：`webpage_navigate({observe:true})` 增加 `network_requests`（最新 5 条 JSON/XHR/Fetch，供 `network_body` 查询）；click/press `wait_text` 增加动作前基线并通过 `preactionBaseline` 传给 PageWait；普通调用与 PTC 共用同一实现。
- **确定性（通过，最终构建）**：`pnpm typecheck` 通过；全量 vitest **1685 passed | 17 skipped**（83 files passed | 2 skipped）；`execute-eval.test.mjs` **10 passed**；`pnpm build` 通过，`lib/tool-browser/index.js` SHA256 `F96886B168A1FCB4BAD62D562FC00E049E1A0F167CF8840663E61623E5F66103` 与固定实例安装一致；预算 `prompt_nonptc=6312`、`prompt_ptc=6312`、`total=11931`、`initial=2221`、`base=7498`，L0 description 70/82（基线 74/85；object compact 196/200 vs 200/203），`help.script` 1856 字符、518/512 tokens（o200k/cl100k）；Layer 1 CDP 109/65ms、Electron 75/49ms，`response.json` sha256 `e395e04b...`。证据日志 `.probes/p3-eval/p32-fix-*.log`。真实模型证据产于前序 `D767...` 构建，收尾仅精简 `help.script` 12 字符（原 521 tokens 超门禁 1 token）并重编为 `F968...`；工具 schema/实现未变，未用 F968 重跑真实模型。
- **真实模型复测（新证据）**：主力 `.probes/eval-results-p32-fix-ds`、`.probes/eval-results-p32-fix-e7b-ds`、`.probes/p3-eval/p32-fix-ds.log`、`p32-fix-e7b-ds.log`；下限 `.probes/eval-results-p32-fix3-hy`、`.probes/eval-results-p32-fix3-e7a-hy`、`.probes/p3-eval/p32-fix3-hy.log`、`p32-fix3-e7a-hy.log`。
  - 主力 `deepseek-v4.1-flash`：E2 task 3/3，轮次 9.67（v3 7.67）；E3 task/strict 3/3，轮次 **6.00**（v3 5.67），密度 1.06（v3 2.27）；E4 **task 3/3**（v3 2/3），轮次 **6.67**（v3 4.00），密度 2.10（v3 7.00），strict 0/3（仅轮次未达，trace 诊断 e4-3=true）；E7B **3/3**，112/78/53ms，checkpoint/合规 true。
  - 下限 `hy4flash-free`：E7A **2/3**（e7-2/e7-3 旧 ref 被 `BROWSER_STALE_REF row_changed` 拒绝零派发；e7-1 脚本重观察后点新 ref e13，首次 ref e6，零派发但不计通过）；E2 task 3/3、完整产物 3/3、不超时 3/3，`firstPackResultId` 3/3、`resultIdQuery` **0/3**（v3 2/3）；E3 轮次 **7.67**（v3 3.33），密度 1.03；E4 **task 3/3**（v3 2/3），strict 1/3，轮次 **5.67**（v3 4.00），密度 2.29。
  - 诊断：主力 script 调用 18（v3 0）、单步比 25%、`helpCalls=7`；下限 script 16（v3 2）、单步比 6/11、`helpCalls=9`；`guardHits=0`（主力 0/5、下限 0/1）；L2 修复主力 5/5（100%，v3 1/2）、下限 1/1（100%）；主力结果复用 3/3/3/3，下限二次查询 0/3。
- **结论**：AC-1/AC-2/AC-3/AC-5 本轮通过；**AC-4 仍 No-Go**。新口径未达项：主力 E3/E4 平均轮次 6.00/6.67 >4；下限 E7A 2/3。原门禁并列：E3/E4 密度 1.06/2.10 <3.0、E2/E3 轮次退回、E4 task 升到 3/3；不追认 v3。
- **后续入口**：不继续堆提示词，不为跑分回退通用工具契约；下一轮先独立审视统一提示去 PTC 编排引导后 PTC 批量退化、E3 分轮探测与 `network_requests` 噪声/可见性、E7A `find` 无法把按钮 ref 关联行编号和模型重观察路径、`result_id` 复用诊断。未获明确授权前不提交、不推送。
