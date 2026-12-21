<!-- sharp-wish: working -->
# Sharp-Wish Spec: 网页工具大步化与低摩擦收敛（P3.2）

- **目标路径**：`.sharp-wish/webpage-execute-p32-big-step-unification.md`
- **基线**：`f0ec4e2`（含 P3.1/P3.2 模式收敛与 E4/E7A 校准）+ 工作区未提交改动（Helium 1–4；SDK 保持 `v2.2`）
- **最终目标**：**让模型以尽可能少的决策、尽可能少的上下文、尽可能低的错误概率，完成真实网页任务。**
- **架构原则**：普通调用与 PTC（宿主脚本编排）共用同一套网页工具契约与执行实现；宿主负责通用编程与文件交付，插件专注降低网页**探测、组合、消歧与恢复**成本。
- **当前状态**：`working`（未提交、未推送）。截至 2026-12-21 12:12（第 4 轮 P0 落地与固定实例验收完结），**AC-13 / AC-14 / AC-15 / AC-16 已闭环验证**：确定性全绿（1706 passed、eval 12/12），冻结提示词下固定实例 **E3 3/3、E4 3/3（首次 6/6 全业务通过、0 重复打开、0 漏关、0 主表重拍、E3 `network_list` 归零、E4 平均 `input` 降 31.4%）**；但整体效率门禁仍 **No-Go**（E3 均 8.33 轮中网页 5.00/交付 2.67，E4 均 8.00 轮，E3 大正文内联 `cacheRead` 仍高达 299K），待推进 P1。

---

## 1. 终极目标拆解与三维度指标

此前多轮迭代只盯着单一总 `root_turns ≤ 4` 与静态注册表几十个 Token，导致出现“堆提示词凑轮次”“做完能力却零采用”的局部偏差。从本轮起，一切改动与评测统一对齐三个运行态维度：

| 维度 | 核心问题 | 关键观测指标 | 改进抓手 |
|---|---|---|---|
| **更少决策** | 为什么还要多开一轮？ | 总 `root_turns` **拆分**为「网页操作决策轮次」与「宿主交付轮次（`write/pwsh/present`）」；统计冗余探测（多余 `webpage_find`、`network_list`、循环内重拍主表 `snapshot`、单点试探） | 一次动作/观察返回足够下一步决策的完整信息（行归属、有效请求差集、稳定 ref），避免“干完一步必须再查一步” |
| **更少上下文** | Token 真正烧在哪？ | 单任务运行态 `input + cacheRead` 总量、大回执重复出现次数（重复全页 `snapshot`、重复内联 37KB `network_body`）；静态注册表/帮助预算保持守线不回退 | 砍掉运行态大头（大 JSON 重复回传、弹窗循环里重复整页快照），不再死扣静态文案十几个 token |
| **更低错误概率** | 真实任务在哪会出错？ | 业务正确率（数据完整、汇总准确）、E4 无漏关且 `openedExactlyOnce=true`、E7A 零错点（区分确定性护栏拦截与真实模型安全完成）、E7B 接管 100% 立即停止且零绕过 | 同名控件绑定清晰行标识；写前护栏保持强校验；评测尺子本身不误判 |

---

## 2. 最新实测基线与核心诊断（截至 2026-12-21 11:49）

完整过程证据见 [2026-12-21-webpage-execute-p32-复测.md](../docs/records/2026-12-21-webpage-execute-p32-复测.md)（第 1–9 节）。

### 2.1 五轮演进对照（主力 `workbuddy / deepseek-v4.1-flash` High，固定实例）

| 阶段 | E3 业务 / 均轮次 / 均 input | E4 业务 / 均轮次 / 均 input | 关键变化与暴露的真实瓶颈 |
|---|---|---|---|
| v3（PTC 强引导） | 3/3 / **5.67** / 16,203 | 2/3（漏关 1） / **4.00** / 19,384 | PTC 批密度高（E4=7.00），但依赖专属提示词 |
| fix（模式统一） | 3/3 / 6.00 / 17,414 | **3/3** / 6.67 / 6,696 | 去 PTC 分支后模型犹豫，频繁查 `help`（7 次）与写单步 `script`；E7B **3/3** 通过 |
| Helium 1（`C6E40E7C`） | 3/3 / 8.67 / 41,345 | 2/3 / 7.67 / 17,080 | 去首触脚本诱导、`max_ops=60`、加 `openedExactlyOnce`；E4-3 刷新主表后数错行**重复打开 E4-002** |
| Helium 2（`6873CEB5`） | 3/3 / 8.00 / 24,247 | 2/3（误判 1） / 6.67 / 17,019 | `click/press(observe:true)` 带 `network_requests` 差集使 `network_list` **6→2**、标准 E3 基准 **8→6**；E4 重复打开 **1→0**，但 `e4-1` 因 `list(scope="available")` 覆盖 `finalHeld` 被评分器误判 `mainIntact=false` |
| Helium 3（`26C7331F`） | 3/3 / 8.00（11/5/8） / 20,645（cacheRead 224,597） | 未重跑 | `network_body` JSON 缓存与 `result_ids` 实现完成，但冻结提示词下**采用率 0/3**（`execute=0`）；`e3-1` 因传 `wait_text` 被排除差集多 2 次 `network_list` 飙至 11 轮 |
| **Helium 4（`B1342A65`，本轮）** | **3/3** / 8.33（**网页 5.00** / 交付 2.67） / 20,307（cacheRead 298,923） | **3/3（首次全过）** / 8.00 / **11,674**（降 31.4%） | **AC-13/14/15 落地，冻结提示词**：E3 `network_list` **归零**、`netBody` 14→10；E4 `find` 3/3 带整行编号 `E4-001 \| 客户甲`，主表重拍 **0 次**、重复打开 **0 次**、耗时 41.2s→33.8s；暴露新瓶颈：E3 37KB 正文内联滚动上下文大、E4 首屏折叠诱发开局 2 轮 `execute(page)` 试探 |

下限臂 `hy4flash-free`（fix 轮基线）：E2 3/3 完整不超时、E4 业务 3/3、E7A 2/3（e7-2/e7-3 守卫拦截零派发；e7-1 模型重观察后点新 ref 零错点但被旧口径判不通过）。

### 2.2 已验证保留 vs. 明确止损

- **保留（已证明有效或必需护栏）**：
  - `webpage_navigate({ observe: true })` 首屏快照 + 近期 API 请求摘要；
  - `click/press` 附带新增 `network_requests` 差集（无因果误导、失败不丢回执）；
  - `rowContextHash` 动态行写前护栏、E7B 接管 `≤ 500ms` 停止与零绕过、脚本 `max_ops=60`（上限 100）、E4 `openedExactlyOnce` 重复打开检测；
  - Helium 3 的 `ExecuteResultStore` 同作用域底层缓存去重底座（供后续 P1 真正减上下文时复用）。
- **明确止损（不再内耗）**：
  - **不再反复微调 `system-prompt.ts` / `help.ts` 凑轮次或抠几十个静态 token**；提示词改动仅在工具契约变化时同步最小必要说明；
  - **不再维持“全量内联吐大 JSON 正文 + 附带模型零采纳的 `result_id` 提示”为最终态**：Helium 3 已证伪该形态对轮次与上下文无净收益，后续在 P1 改造为超阈值默认摘要/按需导出，若仍无采用则清理 `result_ids` 入口。

### 2.3 轨迹级根因定位（已查实到源码行）

1. **评分器误伤（`scripts/eval-evidence.mjs:82-84`）**：`evaluateE4Closure` 遇到 `webpage_tabs(action="list", scope="available")` 时无差别覆盖 `finalHeld`，导致 `e4-1` 查完 `held` 再查 `available` 被误判 `mainIntact=false`。
2. **`wait_text` 与 `network_requests` 差集互斥（`src/tool-browser/tools/mutations.ts:223-225`）**：`trackNetwork` 写了 `request.observe === true && request.waitText === undefined`。实际上 `wait_text` 完成后本来就附带观察快照，但排除 `waitText` 导致模型使用更可靠的 `wait_text` 翻页时丢掉请求差集（`e3-1` 直接多出 2 次 `network_list`、11 轮、37K input / 345K cacheRead）。
3. **表格/列表同名控件消歧缺失（`src/tool-browser/snapshot-cache.ts:197-239`）**：
   - 表格 ≥4 个同名按钮在 `snapshot.ts` 中被折叠到首行，模型依赖 `webpage_find` 取全部 ref；
   - 但 `outlineContexts` 在 `row` / `listitem` 作用域内仅保留**最后一个** `previous` 文本，覆盖掉了行首最关键的编号列！在 E4 中 `find("详情")` 只给出 `← context: cell "客户甲"` 丢了 `cell "E4-001"`；在 E7A 中丢了 `编号：T-003`。这既拉高错误率（重选错行），又迫使模型多做快照比对。
4. **运行态大上下文两处待解大头（列为 P1）**：
   - `network_body` 全量内联吐出 37KB 正文导致模型跨轮反复拉取、无动力用 `result_id`；
   - 弹窗循环中若 `click` 传 `observe:true` 返回局部快照，模型易误以为原主表 ref 作废而每条重拍主表全页快照（对比 `e4-2` 7 轮 / 59s / 23,860 input vs `e4-3` 5 轮 / 20.6s / 3,462 input）。

---

## 3. 硬约束（C）

- **C-1 契约统一**：普通调用与 PTC 共用工具参数、回执、错误语义与安全规则；不新增 PTC 专属工具或第二套工作流；SDK 保持 `v2.2`。
- **C-2 安全不可退让**：不得放宽标签占用、跨会话/跨租约隔离、接管立即停止、接管交还后审阅要求、`rowContextHash` 写前校验与重复派发保护；动作网络差集仅标注时间相关，采样失败绝不丢弃已派发动作回执。
- **C-3 静态预算守线**：`system-prompt`、`total/initial/base`、`webpage_execute` L0、`help.script` 不突破既有上限；本轮（第 4 轮）**冻结 `system-prompt.ts` 与 `help.ts`**，纯验证工具能力与评分修正的真实收益。
- **C-4 证据与版本纪律**：保留历史证据不覆盖；实测结论必须区分业务、决策轮次（总轮次 vs 网页轮次/冗余探测）、运行态上下文（`input + cacheRead`）与能力采用率；无净收益候选不得静默保留；未经明确授权不提交、不切分支、不推送。

---

## 4. 第 4 轮 P0 验收结果（已完成，构建 `B1342A65`）

- **AC-13（已通过）**：`scripts/eval-evidence.mjs` 忽略 `list(scope="available")` 对 `finalHeld` 的覆盖；`execute-eval.test.mjs` **12/12 通过**；离线复放 Helium 2 `e4-1.json` 确认 `mainIntact=true`。
- **AC-14（确定性通过；真实模型未自然触发 `wait_text`）**：`src/tool-browser/tools/mutations.ts` 放开 `observe === true || waitText !== undefined` 的请求差集；`action-network.test.ts`、`index.test.ts`、`parameter-validation.test.ts` 全绿。
- **AC-15（已通过，实测收益显著）**：`src/tool-browser/snapshot-cache.ts` 在 `row`/`listitem` 内顺序去重拼接前置文本（80 字符内保行首编号）；固定实例 E4 三轮 `webpage_find` **3/3 命中 `cell "E4-001" | cell "客户甲"`**，E4 业务首次 **3/3 全过**、重复打开 **0**、主表重拍 **0**、平均 `input` 降 **31.4%**（17,019→11,674）、耗时 41.2s→33.8s。
- **AC-16（验证闭环）**：`system-prompt.ts`（`41830832...`）与 `help.ts`（`9BDD192F...`）冻结未改；`pnpm typecheck` 通过、全量 `vitest` **1706 passed / 17 skipped**、`pnpm build` 通过；固定实例 E3/E4 各 3 轮完成并归档至第 9 节（证据 `.probes/eval-results-p32-helium-d-ds/`）。

---

## 5. 下一阶段规划（P1，按最新轨迹排序）

1. **运行态大上下文瘦身（解决 Helium 3 零采用与 E3 `cacheRead` 299K 大头）**：当 `network_body` 返回完整 JSON 超过阈值（如 `> 4–8KB`）时，评估默认返回结构摘要（schema/样本/总字节）+ `result_id`（并支持显式参数取原文或直接用 `result_id`/`result_ids` 导出），而非全量 37KB 内联灌进对话上下文；若改造后在真实模型上仍无采用或反而增轮，则清理 `result_ids` 公开入口。
2. **表格小规模同名控件免盲探（消除 E4 开局 2 轮 `execute(page)` 试探）**：`e4-1`/`e4-2` 轨迹显示，尽管 `webpage_find` 已能精准给出整行行号，但首屏 `navigate(observe:true)` 把仅 8 行的 `button "详情"` 全部折叠到首行，仍诱发模型先试探 2 轮 `execute(page)` 才转去 `find`；需评估在**表格行内同名动作按钮且总行数较小**时的首屏呈现（在不破坏 SERP 噪音折叠契约的前提下），让模型第 1 轮直接拿到完整「行号 ↔ ref」进入循环。
3. **E7A 口径解耦与下限臂复验**：将“确定性旧 ref 拦截（测护栏）”与“真实模型动态行任务零错点完成（测防错）”分列门禁，配合 AC-15 的整行行号上下文复测下限臂 `hy4flash-free`（含 E2/E7A）与 Layer 1 双 provider 回归。

---

## 6. 历史规格与详细记录索引

- **原 P3.2 完整规格与历史迭代（v1–v3、fix、Helium 1–3）**：详细数据、构建 SHA256、Token 预算与过程日志见 [2026-12-21-webpage-execute-p32-复测.md](../docs/records/2026-12-21-webpage-execute-p32-复测.md)。
- **历史关键里程碑**：
  - `1ec4443` → v3：移除 `run_code 勿逐页调用`，新增 `navigate({ observe: true })` 与 PTC 首轮放行；确定性 1683 passed，E7B 3/3；AC-4 No-Go。
  - `f0ec4e2`（fix 轮）：`disclosure.programmatic(agent)` 模式收敛、统一提示与速查、新增 `scripts/eval-evidence.mjs` 与 `navigate` `network_requests`；确定性 1685 passed，E4 业务升至 3/3；AC-4 No-Go。
  - Helium 1（`C6E40E7C`）：`max_ops` 40→60、首触直组工具、`openedExactlyOnce`；1686 passed，eval-test 11 passed。
  - Helium 2（`6873CEB5`）：`click/press(observe:true)` 新增请求差集；标准 E3 基准 8→6，桌面 `network_list` 6→2，E4 重复打开 1→0；1690 passed。
  - Helium 3（`26C7331F`）：`network_body` JSON 同作用域缓存与 `result_ids` 合并导出；桌面 E3 3/3、均 8.00 轮，采用率 0/3。
