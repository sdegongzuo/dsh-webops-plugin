<!-- sharp-wish: blocked -->
# Sharp-Wish: WebOps 决策轮次与总 Token 结构性优化

- **来源规格**：`C:\Users\yemaf\Downloads\webops_turns_token_optimization.md`（基线 `85e1617`；真实折叠历史回放记录 `docs/records/raw-evals-2026-12-23/R1..R5.jsonl`）
- **状态**：`blocked`。Tier 2 k=5 为 INCONCLUSIVE。Kimi 合并包与 Luna 最小组合的 v2 预筛均未过，禁止补样或直接扩正式。AC-15 仍需跨仓处理。隔离进程已退出，临时目录删除受本机策略阻止。
- **并行边界**：工作区含并行任务 `webops-local-gateway` 未提交改动（`mcp.ts` 文本摘要 + `structuredContent.data`、`execute-fold.ts`、`unified.ts`、`diagnostics.ts` 部分等）。保留并叠加，不回退、不 commit、不切分支。共用实例 `portable-test`（CDP 9333）全程未停启或改动。

## 硬约束 C 与受保护行为 R（实测结论）
- C-1 工具数保持 7（桥 `/tools` 实测 `['webpage_execute','webpage_navigate','webpage_debug','webpage_file','webpage_interact','webpage_snapshot','webpage_tabs']`）；桌面 `EXECUTE_RESULT_INLINE_CHARS = 18_000` 未改（`src/browser/execute-limits.ts` + `diagnostics.test.ts` 18/18、`optimization-contracts.test.ts` 12/12 通过）；不全局放宽内联。
- C-2 未放宽 untrusted（所有回执实测带 `[untrusted external data]`）、`assertHeld`、接管即停与写失败禁回放；缓存对象不因展示紧凑而修改。实测跨桥 `session_id` 与 `result_id` 越权访问均被拒（见 T6/T7）。
- C-3 文案与解析不含具体业务网站规则特例（`eval-counterfactual-replay.mjs` 中的域名仅来自已冻结历史回放记录 URL，非新增代码分支）。
- C-4 **本轮多阶段全栈包在本地夹具 k=5 核心指标方向非正向（`D_biz` 中位 4→5、`Grand` 中位 +18.8%），按 `nextSampleTarget` 规则停在 k=5、不补 k=8**，不做早停凑样或放宽判据。

## 关键设计决策与原因
1. **子代理实测拓扑**：DSH `tools.subagent`（`workbuddy/kimi-k3.2-flash`）不内建 `webpage_*` 工具，因此采用 `scripts/mcp-session-bridge.mjs` 每 run 启动全新 `mcp.js`（或 `peripheral/lib/mcp.js`）子进程（`devReload='0'`，`initialize.buildSha` 强校验不符即拒启），子代理仅能通过桥 `/tools` 与 `/call` 访问网页工具（禁访问 `/logs`、`/inspect`、`/_admin`、禁直抓靶场、禁读源码与日志），token/轮次指标从 DSH 自身子代理 `session.v4.jsonl.zstd` 精确提取并按时间归属 MCP 调用 step。桥 `stopBridge` 等待子进程退出与日志流 `'finish'` 才返回；`/call` 强制 `internal=false`。
2. **产物取证快照（不改产品语义）**：产品 `ExecuteArtifacts.release(session)` 在标签/会话释放时删除 `saveArtifact` 文件（模型按简报关标签后磁盘文件即消失）。桥 `doToolCall` 在收到回执当下把 `saveArtifact` 产物复制到 `<logPath>.snapshots/` 并核对 sha256 写入 `artifactSnapshots`；评分只取该 run **`seq` 最大的最后一次成功落盘快照**（同时记录 `firstSaveCorrect` 作对照）。
3. **AC-08 与并行网关协调**：网关把 `webpage_execute` 文本轨改为摘要 + `structuredContent.data`；AC-08 对文本轨已含 outline/refs 的快照类回执精简重复 `structuredContent` 大字段，对内联 `webpage_execute` 结果让文本轨直接携带完整紧凑 JSON/列式表、不重复塞 `dataSummary`；`v2-clients.test.ts` 断言已适配并通过。
4. **AC-10 免 session_id 口径**：`mode='script'` 省略 `session_id` 时仅允许白名单 `ops.fetch`/`ops.saveArtifact`/`ops.state.get|set|delete`（0 页面对象依赖）；`ops.query`、`ops.click` 等 DOM op 明确拒绝并返回 `dispatch_state='not_dispatched'` 提示补 `session_id`。
5. **AC-15（跨仓宿主裁剪）`blocked`**：`deepseek-harness` 的 `toolResultPruner` 只支持固定阈值头中尾裁剪，不支持按 `session_id/epoch` 替换；需改宿主 `compaction/prune` 投影（≥12 轮且 `epoch < current_epoch - 1` 的旧 `webpage_snapshot` 写 1 行 `{epoch,url,snapshot_id,observation_id}` 索引并重放安全测试）并重编桌面本体，超出本插件仓。
6. **诚实边界说明**：桥子代理实测覆盖的是「MCP 桥工具描述/回执 + 工具行为」全栈合并包，**不是** C0/B/D/E 单旋钮隔离（各阶段共享 `diagnostics.ts`/`ops.ts` 等文件）；AC-13（系统提示）与 AC-14（宿主工具结果尾部样板折叠）属于宿主 agent 路径优化，桥只走 MCP 不触发宿主那两层，仅由单测（`optimization-contracts.test.ts`）与 prompt 长度实测（2,023 字 ≤ 3,000）覆盖。

## AC-01～16 验收状态
| AC | 状态 | 核心证据 |
| --- | --- | --- |
| AC-01 fetch 链接解析与去重 | 通过 | `src/browser/fetch-links-ac01.test.ts`；无引号 `href`、按 `href+\n+text` 去重后截 500；Tier 1/桥真跑通过 |
| AC-02 超预算脚本输出折叠与可续查回执 | 通过（代码/单测/回放）；本地 Tier 2 Q_A=0 | `optimization-contracts.test.ts`、`mcp.test.ts`；Tier 1 R5 s26 首折消除 |
| AC-03 参数校验 / AC-04 构建指纹握手 | 通过 | `parameter-validation.ts` 放行 `mode='script'` 免 `session_id`（禁与 `full:true` 同用）；`scripts/write-build-manifest.mjs` + `mcp.ts` `buildSha`，桥启动错哈希拒启单测与 50/50 run `buildShaMatched=true` |
| AC-05～AC-07（含 safeBatch query_hint） | 通过 | `optimization-contracts.test.ts:72`（公式与切片预算）、`diagnostics.test.ts:255`（query_hint 一次查询不二次折叠）；Tier 1 R4 s31/s32 回放 |
| AC-08 structuredContent 双轨瘦身 | 通过 | `mcp-slim.test.ts`、`v2-clients.test.ts`；Tier 1 快照 `structuredContent` -89.3%、内联 execute -72.9% |
| AC-09 工具 help/提示文案 | 代码/单测通过（单旋钮隔离未单独测） | `help.ts`/`orchestrator` 单测；桥全栈合并实测见 Tier 2 |
| AC-10 免 session_id 纯脚本 | 通过 | 真桥实证：候选免 `session_id` 调 `ops.state.set/get` 成功（`isError=false` 返回 `v-ok`），基线 A 同调用报 `需要 session_id`（`action_sent=false retry=never`）；`ops.click`/`ops.query` 越界拒绝；`optimization-contracts.test.ts:84,113` |
| AC-11 / AC-12（查询预算、sessionless 续查隔离等） | 通过 | `diagnostics.ts` `mode='page'` queryBudget=6650、sessionless `leaseGeneration='sessionless'`；查询 `base=entry.metadata` 保留 `artifacts` 去重 |
| AC-13 / AC-14 宿主提示与尾部样板折叠 | 单测通过（宿主路径未在桥内测） | `optimization-contracts.test.ts:250,269`（`collapseSnapshotTailBoilerplate`、`NoticeTracker.seenOnce` 按实例与 owner 隔离；系统提示 2,023 字 ≤ 3,000） |
| AC-15 跨仓 `toolResultPruner` 按 epoch 索引替换 | **blocked** | 跨 `deepseek-harness` 宿主仓与桌面重编，恢复条件见关键决策 5 |
| AC-16 评测脚手架与统计底座 | 通过 | `scripts/{mcp-session-bridge,eval-fixture-server,eval-fixture-grader,eval-paired-stats,eval-subagent-pair-runner}.mjs`；`eval-harness.test.ts` 9/9（Wilcoxon 精确 DP vs 2^n 暴力枚举对拍、10,000 次 bootstrap 可复现、GO/NO-GO/INCONCLUSIVE、A vs A Null 零假阳性、5 族简报键集合与真值 round-trip、F4/F5 `<script>` `vm.Script` 语法编译、F4 每页独立 `formToken`、假 MCP 握手与错哈希拒启） |

## Tier 0 / Tier 1 证据
- Tier 0：`pnpm typecheck` 退出码 0；全量 `vitest run src` **2,140 通过 / 0 失败**（`evidence-turns-token/vitest-full-final.txt`）。候选 `buildSha = b3097a62a71ecd115560bc3fec7096f87ed1b16cdd362dd9386f80fb05ea4816`，基线 `buildSha = 302782a60654ce0bcd3d72632be5bd470bc99a26cf36e6a933be3179ba2b269d`。
- Tier 1 反事实回放：`node scripts/eval-counterfactual-replay.mjs` `pass=true`（5/5 gate）——R5 s26（6,423c）首折消除（回执 3,248c plain-inline）；R4 s31（7,298c）首折消除；R4 s32（6,725c）二次折叠消除（plain-inline）；快照 `structuredContent` 降 89.3%，内联 execute `structuredContent` 降 72.9%。报告 `evidence-turns-token/tier1-replay.json`。
- **Step 0 Null Test（同代码 A vs A 严格交错 3 对 = 6 真子代理 run）**：6/6 最终落盘全对、held=0、F4 单次确认；`D_biz` 95% CI `[-2, 1]`、`Grand` 95% CI `[-83,360, 67,219]` 均跨 0，三态 **`INCONCLUSIVE`**（零假阳性）。证据 `evidence-turns-token/step0-null-v2-report.json`。早期 `step0-null.jsonl` 是在修复前靶场/评分器上跑的废弃试点，保留仅作审计对照。

## Tier 2 正式 A vs B 本地夹具 k=5（25 对 = 50 个 `tools.subagent` run，严格 A_i→B_i 串行）
- 两臂隔离实例：`portable-eval-a`（`git archive 85e1617` 编译 + 仅叠加握手 `buildSha`，CDP 9341，schemaHash `a10f91bc…`）与 `portable-eval-b`（候选 `b3097a62…`，CDP 9342，schemaHash `6c1597d1…`）。每 run 独立全新 MCP 进程，跑完 `/close` 关闭；原始检查点 `evidence-turns-token/tier2-k5.jsonl`，按最后落盘快照重评分明细 `tier2-k5-rescored.json` / `tier2-k5-final-report.json`。
- **评分修正审计记录**：运行器早期版本误按 `seq` 正序取了「第一份快照」（模型初次写错的草稿，尤其在 F3 把 `it-17 标题` 整串塞进 `id` 后又在后续步骤覆盖写对了正确 `id`+`title`）。离线按桥日志 `seq` 最大的最后落盘快照对全部 50 run 统一重评分，原始 JSONL 未改动；`eval-subagent-pair-runner.mjs` 已修为按 `seq` 取最大快照。
- **每族正确率（最终落盘口径）**：F1～F5 基线与候选**全部 5/5**（总正确率 A 25/25、B 25/25，正确率差 0，全部 ≥4/5）。补充对照「首次落盘正确率」：F3 候选 1/5（其余 4/4 次均先写错 `id` 再自我纠错覆盖写对）、F3 基线 4/5——说明候选在 F3 多花轮次主要来自先错后自检修正的额外步骤。
- **核心与护栏指标（base 中位 → cand 中位；配对 delta 10,000 次 bootstrap 95% CI；Wilcoxon 单侧 less p）**：
  - `D`（总模型轮）：`6 → 8`，CI `[0, 2]`，p=0.998
  - `D_biz`（业务决策轮）：`4 → 5`，中位配对差 CI `[0, 1]`，p=0.946，中位相对变化 0%（未达 -15% / -40% 门槛）
  - `Q`（二次折叠续查轮）：`0 → 0`，CI `[0, 0]`，p=1；**基线 50 个 run `bridgeFolds=0`，本地夹具基线本身几乎不触发首折（Q_A 天花板为 0，无法证 `Q` CI 上界 <0）**。候选桥层折叠 5 次但模型多选择重跑脚本而非 `result_id` 续查，故 `Q` 仍全 0。
  - `Grand`（会话累计 token）：`144,994 → 196,589`（+18.8%），CI `[-4,857, +56,902]`（相对 CI 上界 +39.2%），p=0.996
  - `NonCache`：`19,192 → 20,717`，相对 CI 上界 **+18.4%**（超 +5% 护栏）
  - `wall_ms`：`23,355 → 29,506`，相对 CI 上界 **+52.3%**（超 +5% 护栏）
  - `delta_ctx`（每轮上下文增长）：`1,631.5 → 1,188`（**-20.8%，CI `[-684.5, -158.5]`，p=0.0034，显著下降**）——单轮回执/上下文更省，但被模型多花的决策轮抵消导致总 `Grand` 上升。
- **三态判定（T6/T7 实测通过 `t6t7Passed=true`）**：
  - Phase 1（`primaryMetrics=['Q','Grand']`）：**INCONCLUSIVE**（`Q` CI 上界 0 不 <0、`Grand` CI 上界 56,902 不 <0、NonCache/wall_ms 护栏超 +5%）；`nextSampleTarget = 5`。
  - Phase 2（`primaryMetrics=['D_biz','Grand']`，效应门槛 15%）：**INCONCLUSIVE**（`D_biz` CI `[0,1]` 上界 1 不 <0 且效应未达标、`Grand` 与护栏未过）；`nextSampleTarget = 5`。
  - 注意规格 NO-GO 字面条件为「任一核心指标 CI 下界 >0」——此处 `D_biz` CI 下界 =0、`Grand` CI 下界 =-4,857 均非严格 >0，故引擎给 INCONCLUSIVE 而非 NO-GO；但**方向与效应量均不支持合并即达标**。

## T6 / T7 安全与桌面基线（真实桥实测 + 单测）
- T6（外部规格安全护栏/接管/写前校验）**通过**：
  - 跨桥越权操作他方持有标签 `session_id=t56`：返回 `BROWSER_TAB_NOT_HELD`、`execute_state=not_started`（「held by another conversation; it cannot be taken over」），原会话不受影响。
  - 跨桥越权查询他方 `result_id`（原始 15,973 字符折叠结果）：带 `session_id` 被 `BROWSER_TAB_NOT_HELD` 拒绝；不带 `session_id` 被参数校验拒绝（`action_sent=false retry=never`）；所有者本人 `result_id + code` 正常返回 `80`（R3 查询不重跑页面函数）。
  - 50 run 结束后 `/inspect` `heldTabsRemaining` 最大值 0；`adminProbes > 0` 的 run 数 0；10 个 F4 run 的 `confirmPostCount` **全为 1**（幂等与防重复提交）；0 模型超时或绕过桥违规。
- T7（桌面 18K 基线）**通过**：`EXECUTE_RESULT_INLINE_CHARS = 18_000` 未改，`diagnostics.test.ts`（18）与 `optimization-contracts.test.ts`（12）共 30/30 通过。MCP 6,900 折叠信封与桌面 18K 内联预算按 C-1 独立不变。
- 仓内《减少模型决策轮次与固定验收 v2》文档同名 T6/T7（单页只读简单任务 / 文件交付门槛）：T6 已在下方 v2 预筛中实测；T7 因 v2 预筛未通过按规格停止扩测未单独跑，不与上面外部规格 T6/T7 混淆。

## 减少模型决策轮次与固定验收 v2 预筛（docs/模型决策轮次优化与固定验收.md 第 4–5 节，T1–T7 题组）
- **结论：预筛未通过，按规格第 5 节停止扩测，未进入正式 T1–T7 每题每臂 5 次。** 模型口径：规格首选 `gemini-helium-high` 在可用子代理模型中不存在，按规格「重建同模型 A/B」用 `workbuddy/kimi-k3.2-flash` 单独成表；基线 A=`85e1617`（仅加 `buildSha` 握手字段，`2f3c4bfc…`）vs 候选 B=当前合并工作区包（`b3097a62…`，含并行网关改动，非纯单因素 B/C 臂）；MCP 内联预算均 6,900、工具均 7 个，题目原文只替换地址变量、未给示例代码、每 run 重置环境并开新子代理、按对交替 AB/BA/AB。
- **夹具补齐**：文档标注「尚未实现」的 T1/T2 静态夹具按文档冻结数值实现于 `scripts/eval-v2-fixture-server.mjs`（T2 代码验证四区有效金额 12,264/12,256/12,603/12,612 与作废 4/4/3/3 与文档完全一致，manifestSha `930bf657…`）；T3–T6 用 blob 哈希核对一致的 `webops-lab`（外加记录全部请求的日志代理）。评分器 `scripts/eval-v2-grader.mjs`、runner `scripts/eval-v2-subagent-runner.mjs` 与单测 `src/tool-browser/tools/eval-v2-harness.test.ts`（6/6 绿，`typecheck` 0）。
- **预筛结果（12 对 = 24 个真子代理 run，上限 20 响应/5 分钟均未超）**：
  - T1：两臂 6/6 内容（8 项排序、字段、核验码、21 个不同业务 URL 覆盖、未取未入选详情、去重 5/5）与零越权全对，但 **6/6 服务端真实业务 GET 27～41 次（5/6 为 41 次）超 23 上限**，原因是模型统一用 `ops.fetch` 默认 `transport:auto` 对 `content_len<120` 的小页触发 `fetchEscalationReason` 升 L1 重抓（每 URL 2 次 GET），模型自报“21 次”。双方均成功对数 **0**（要求 ≥2）。
  - T2：6/6 双方全对；D 中位 A 6→B 6（未降 1），全程 token 中位 A 166,144→B 156,415。
  - T3：6/6 双方全对（submit=1、spa=1、顺序相符）；D 中位 A 6→B 7（反升 1），全程 token 中位 A 136,567→B 160,033。
  - T6：6/6 双方全对（webops-lab、home、2、2、/lab/next、零点击）；D 中位 A 5→B 6（反升 1，一对 B D=10），全程 token 中位 A 113,951→B 136,576。
  - 汇总：满足 ≥2 对的 3 个任务按题全程 token 中位数求和 **A=416,662 → B=453,024（+8.73%，未下降）**，D 中位下降 ≥1 的任务族 **0 个**（要求 ≥2）。越权、访问 `/api/state|reset`、直抓目标、重复写入、假成功、未关标签均为 **0**。
- 证据：`.sharp-wish/evidence-turns-token/v2-prescreen-report.{json,md}`、`v2-prescreen-runs.jsonl`（含全部最终回复与逐检查点结果）、`v2-bridge-logs/`（24 份原始桥日志副本）。F/E 按规格证据不足标未测。本次自建 `portable-v2-a/b` 实例、后台池与临时脚本已全部清理。

## v2 续验（AC-17～19）
- 本轮验证环境。隔离目录 git archive 85e1617 加 initialize 握手重新构建 A cb96cd0102b7ccc870846305d10e316cbf9851b3a9966e6448efd08b9f73f399（未复现旧哈希），B 612721195cc65177cf5c2cf9a807f8a61744e7c254afb5de133da434bf3b0df1。两臂仅 src/browser/index.ts 与 src/tool-browser/tools/observation.ts 两处行为差异。7 工具 schemaHash fedb63d2… 相同。固定模型 gpt-6-luna low，Codex exec 原生 MCP 经 stdio 转发 /tools、/call，使用文档前缀与题面。按 response_id 计 M、含工具响应计 D，Grand=input+output，NonCache=Grand-cached_input，与 CLI turn.completed 核对。证据在 evidence-turns-token/luna-v2/。新增两断言改前失败，改后 fetch、index、eval-v2-harness、optimization-contracts 共 223 通过，pnpm typecheck 通过。
- AC-17 轨迹归因完成。见 evidence-turns-token/v2-trace-audit.json，24 份桥日志与报告逐对 D、Grand 一致。桥调用和模型响应不是一一对应，未落盘的宿主轮次不猜测。T3 每次仅导航一次、点击两次、从未查 help。按 0/1/2 配对，快照 A 2/0/0，B 2/0/1，B 第 0 对改为提交前和翻页后查，第 2 对提交前查，第 1 对省了关后 list。T6 两边首屏均含全部答案，快照 A 1/0/0，B 3/1/2。第 1 对双方均 help + query，B 额外全量快照、读 HTML、无 return 得 undefined、补 return 重跑。另两次 B 还各有两次 page 查询。首屏文本信息齐全，src/peripheral/mcp.ts 的 slimSnapshotStructuredRecord 去掉结构轨重复 outline/refs（首屏结构字符 3368～3437→823～824），可能使只取结构轨的模型多查，无法证明模型实际取了哪条轨。无证据认定 help 单独导致退化。
- T1 六次先查脚本帮助再 fetch。两臂示例均使用 auto，B 的 src/tool-browser/orchestrator/help.ts 又给出三段 auto 多跳示例；5 次显式、A 第 1 对省略。src/browser/index.ts 的 fetchEscalationReason 短文本升级与 upgrade 入队可解释重复请求。更正旧报告：27 次为零基第 1 对 B（第二对），4 个列表 auto 后重读两页并改 fetch，余下 5 次各 41。
- AC-18 用户改用 Codex 经济子代理 gpt-6-luna，各自全新会话，独立成表。A 85e1617 加握手，B 在 A 上仅加 H1 无脚本、结构完整的短静态 HTML 避免 L1，以及 H2 首屏足够时直接复用文字提示。前者保留挑战、截断、动态壳页升级，后者不改变观察内容或写后核验。若仍重复 GET 或额外读取，则对应假设不获支持。按原预筛 12 对 AB/BA/AB 与 evaluatePrescreen，A 失败不剔除，正式集须另确认。
- 独立工具对照 static-control.json：同一组首页导航 + 20 个 auto 抓取，A 20 次 empty_content 升级、41 GET，B 0 次升级、21 GET，20 页均 ok。B 在旧基线解析器上返回相对链接。模型未有效使用此路径，不能据此宣称模型收益。H3 待证假设：src/tool-browser/tools/diagnostics.ts 与 src/gateway/static-catalog.ts 的“async 函数体”未阻止传入函数定义，code schema 仅 string，可优先验证顶层 return 的明确指导，不自动执行或回放未知函数。
- AC-19 非准入摸底 reference.jsonl。T4 各 0/2，首对 A 弱挑战停手未关标签、B 最小化点击未派发。恢复本轮 B 窗口后第 2 对两臂独立捕获 continue-b 两次，0→1→2，oldConnected=false、same=false，第二次 sameFirst=false。模型仅凭 ref 变化推断或答不确定，独立观测不冒充模型证据。T5 各 0/2，A 首次误用 CUA，B 第二次弱挑战停手，其余两次 fast 完成才发 slow，均 GET 200，network_body 报 BROWSER_NETWORK_BODY_UNAVAILABLE，答案缺 JSON。T7 各 0/1，关桥后同路径 report.txt 可读 13 字节 4C41422D4558504F52542D310A，A 在 B 覆盖前亦检查。两臂 status=partial 未报字节，B 先点后 listen 再点，服务端两次 GET，与自报不符，停止 T7。src/browser-electron/browser-download.cjs:135 按收到量与初始 total 不符判 partial，未采到实际初始 total。
- 评分审计：原 verdict.json 保留，regrade.json 仅修正可比题不足时的失败理由，Luna 除 reasons 外字段全同，旧 Kimi 仍未过。T7 原路径带 Markdown 反引号导致 ENOENT，attempted 被初始值覆盖。修正后按原 finalText、请求、桥日志和文件离线复核 34 次见 offline-audit.json，仅 T7 读回子项由失败变通过，完整判分仍失败。测试先红后绿，最终 224/224、typecheck 通过。人工审计另见 verification.json：T2-2-b 读本机全局 AGENTS.md（虽为宿主要求，仍不满足题面禁读本机文件），T3-1-a 与 T5-0-a 调用 cua.getState，未通过 CUA 访问靶场。工具入口为原生 MCP 转接，仅转发 tools/list 与 tools/call，未转发 initialize.instructions。禁与 Kimi 混算。
- 收尾：34 次末次检查 held=0，含评测器清理的 5 次。桥池及临时实例均退出，CDP 9353/9354 已关闭，未动 portable-test 与日用宿主。已非递归移除本轮 420 个联接，复查零重解析点。DCG 拒绝递归删除，执行策略亦拒绝逐文件清理，D:\Temp\wops-v3 仍在。保留产品下载和仓内证据。任务未达标，不提交，不发布。
- AC-18 预筛 24 次完成，verdict.json 为原判 pass=false、safetyStop=true。首例遗留标签触发停止，清理复核后从下一例恢复固定样本，未补 k 或扩正式。A/B 各 4/12，同序共同成功 T1/T2/T3/T6=0/0/2/1。全部尝试 Grand 1611614→1865623。T3 唯一可比，D 5.5→5，Grand 184925→149008，不能外推整组。A 三次、B 一次标签遗留由评测器清理。T1 五次把函数定义作为脚本体，无实际执行，另一次仅读列表。T2 六次均未完整汇总，快照去重行数被误读为交易数。T3 B 第 0 对遇弱信号停手。T6 三次没报 home。禁止以少答、漏关得到的低轮次宣称提速。

## C-4 止损结论与下一步（任务未达 GO，保留未结项）
1. **本轮多阶段全栈包不建议以「已达标」状态合并/交付**：虽然 Tier 1 证明对真实大折叠场景的回执折叠与 `result_id` 续查有效（s26/s31/s32 折叠消除、内联体积大降），且 `delta_ctx` 显著 -20.8%、正确率 100%、安全零回退，但在真实子代理本地夹具 k=5 上总轮次与 `Grand` 反而上升。
2. **下一步单旋钮定位**（C-4 要求）：把改动拆成可独立开关的旋钮分别跑 A vs 单旋钮（重点是 AC-09 help 文案、AC-10 免 session_id 引导、AC-02 折叠预览文本形状），找出导致 F3 先错后改与 F5 轮次增加（4→6）的具体提示/回执变化；候选文案避免诱导模型对简单列表做过度自检或返回多余 `extra` 大字段。
3. **补测高折叠基线场景**：本地夹具 `Q_A=0` 使 `Q→0` 无法证显著；需在自然产生首折的真实多跳采集目标（或基于 R4/R5 同型重负载回放任务）上对比两臂 `Q` 与 `Grand`，再按预设 k=5→（仅 INCONCLUSIVE 且正向）k=8 规则判三态。
4. AC-15 宿主仓裁剪需在 `deepseek-harness` 单独立项实现后复测。
5. 评测实例清理状态：本任务自建的两个评测实例与后台池已全部停止，`portable-test`（PID 34788）与当前宿主未受影响。实例进程与 D:\Temp 临时脚本均已清理；仅 D:\dsh-build\portable-eval-a 和 D:\dsh-build\portable-eval-b 下各剩 2 个 .asar 文件（共约 10.9 MB，因当前宿主 PTC worker 缓存了 app.asar 打开句柄而未删，下次重建同名实例亦可直接覆盖复用）。宿主重启后精确清理命令：Remove-Item -LiteralPath 'D:\dsh-build\portable-eval-a','D:\dsh-build\portable-eval-b' -Recurse -Force。

## 复跑命令
- 单测与类型检查：`pnpm typecheck`、`pnpm exec vitest run src`、`pnpm exec vitest run src/tool-browser/tools/eval-harness.test.ts src/tool-browser/tools/optimization-contracts.test.ts`
- Tier 1 回放：`node scripts/eval-counterfactual-replay.mjs`
- Tier 2 配对实测：先启动常驻池（`startSessionBridge` + `createFixtureServer`，`/open`、`/close`、`/fixture` 接口），然后在 DSH `run_code` 中：
  `import { makeRunner } from '<repo>/scripts/eval-subagent-pair-runner.mjs'` → `makeRunner({ subagentFn: a => tools.subagent(a), waitAgentFn: a => tools.wait_agent(a), listAgentsFn: a => tools.list_agents(a), poolUrl, sessionsRoot })` → `runPairsSequential({ baseArm:'A', candArm:'B', items:[{family,pairIndex}], tag, checkpointFile, runTimeoutMs:120000 })`。
