<!-- sharp-wish: working -->
# Sharp-Wish Spec: 网页工具大步化与低摩擦收敛（P3.2）

- **目标路径**：`.sharp-wish/webpage-execute-p32-big-step-unification.md`
- **基线**：`83204f0`（第 8 轮已本地提交，未推送；含 AC-27 ~ AC-30 与 `AGENTS.md` 最终目标定位更新；SDK 保持 `v2.2`）
- **最终目标**：**让模型以尽可能少的决策、尽可能少的上下文、尽可能低的错误概率，完成真实网页任务（含日常网页浏览与信息核查采集，以及 AI 辅助开发期的端到端功能验收与探索性 QA；定位上与 CI 确定性回归测试互补，不替代后者）。**
- **架构原则**：普通调用与 PTC（宿主脚本编排）共用同一套网页工具契约与执行实现；宿主负责通用编程与文件交付，插件专注降低网页**探测、组合、消歧与恢复**成本。
- **当前状态**：`working`（`83204f0` 已推送至 `origin/main`；第 9 轮第一梯队 **AC-31 ~ AC-33 与 AC-34 核心验证已完成**——确定性回归全绿，真机 Dev-QA 覆盖自动报错冒泡、`Shift+Enter` 组合键与脱敏 `network_body` 零泄露，`view="content"` 的 Shadow DOM/iframe 由确定性单测覆盖）。截至 2026-12-21 14:47（第 9 轮完结）：确定性回归全绿（`typecheck`、`check:tab-lease` 0 faults & 8/8 mutations、`execute-eval.test.mjs` 12/12、`vitest` **1770/1770**、静态预算全部低于原上限）；`google / gemini-4-helium High` 单轮 Dev-QA 真实桌面实测（`session-815bee97-57b2-4e83-b62c-ca91a646a650`，46s / 6 步 / 181.1K / 0 错误 / 5 项金丝雀凭据 **0 泄露**）端到端验证通过；测试实例 `portable-test` 保持运行供检查。

---

## 1. 终极目标拆解与三维度指标

此前多轮迭代只盯着单一总 `root_turns ≤ 4` 与静态注册表几十个 Token，导致出现“堆提示词凑轮次”“做完能力却零采用”的局部偏差。从本轮起，一切改动与评测统一对齐三个运行态维度：

| 维度 | 核心问题 | 关键观测指标 | 改进抓手 |
|---|---|---|---|
| **更少决策** | 为什么还要多开一轮？ | 总 `root_turns` **拆分**为「网页操作决策轮次」与「宿主交付轮次（`write/pwsh/present`）」；统计冗余探测（多余 `webpage_find`、`network_list`、循环内重拍主表 `snapshot`、单点试探） | 一次动作/观察返回足够下一步决策的完整信息（行归属、有效请求差集、稳定 ref），避免“干完一步必须再查一步” |
| **更少上下文** | Token 真正烧在哪？ | 单任务运行态 `input + cacheRead` 总量、大回执重复出现次数（重复全页 `snapshot`、重复内联 37KB `network_body`）；静态注册表/帮助预算保持守线不回退 | 砍掉运行态大头（大 JSON 重复回传、弹窗循环里重复整页快照），不再死扣静态文案十几个 token |
| **更低错误概率** | 真实任务在哪会出错？ | 业务正确率（数据完整、汇总准确）、E4 无漏关且 `openedExactlyOnce=true`、E7A 零错点（区分确定性护栏拦截与真实模型安全完成）、E7B 接管 100% 立即停止且零绕过 | 同名控件绑定清晰行标识；写前护栏保持强校验；评测尺子本身不误判 |

---

## 2. 最新实测基线与核心诊断（截至 2026-12-21 12:37）

完整过程证据见 [2026-12-21-webpage-execute-p32-复测.md](../docs/records/2026-12-21-webpage-execute-p32-复测.md)（第 1–10 节）。

### 2.1 六轮演进对照（主力 `workbuddy / deepseek-v4.1-flash` High，固定实例）

| 阶段 | E3 业务 / 均轮次 / 均 input（+cache） | E4 业务 / 均轮次 / 均 input（+cache） | 关键变化与暴露的真实瓶颈 |
|---|---|---|---|
| v3（PTC 强引导） | 3/3 / **5.67** / 16,203 | 2/3（漏关 1） / **4.00** / 19,384 | PTC 批密度高（E4=7.00），但依赖专属提示词 |
| fix（模式统一） | 3/3 / 6.00 / 17,414 | **3/3** / 6.67 / 6,696 | 去 PTC 分支后模型犹豫，频繁查 `help`（7 次）与写单步 `script`；E7B **3/3** 通过 |
| Helium 1（`C6E40E7C`） | 3/3 / 8.67 / 41,345 | 2/3 / 7.67 / 17,080 | 去首触脚本诱导、`max_ops=60`、加 `openedExactlyOnce`；E4-3 刷新主表后数错行**重复打开 E4-002** |
| Helium 2（`6873CEB5`） | 3/3 / 8.00 / 24,247 | 2/3（误判 1） / 6.67 / 17,019 | `click/press(observe:true)` 带 `network_requests` 差集使 `network_list` **6→2**；E4 重复打开 **1→0**，但 `e4-1` 被评分器误判 |
| Helium 3（`26C7331F`） | 3/3 / 8.00 / 20,645（225K） | 未重跑 | `network_body` JSON 缓存与 `result_ids` 落地，但冻结提示词下**采用率 0/3**；`e3-1` 因 `wait_text` 缺差集飙至 11 轮 |
| Helium 4（`B1342A65`，已提交 `9a7ba4c`） | **3/3** / 8.33（网页 5.00 / 交付 2.67） / 20,307（299K） | **3/3（全过）** / 8.00 / 11,674（176K） | AC-13/14/15 落地：E3 `network_list` 归零；E4 `find` 带整行编号、0 重开、0 主表重拍；暴露首屏折叠诱发 2 轮盲探 |
| **Helium 5（`1D23488C`，本轮）** | **3/3** / 14.67（网页 9.00 / 交付 4.67） / 38,189（435K） | 2/3（`e4-3` 重开 1 次） / **6.00** / 17,741（**119K**，总 **−27.2%**） | **AC-18 大胜**：E4 均轮 **8→6**、耗时 **33.8s→23.7s**、`find=0`、`exec=0`；**AC-14 自然触发验证**（`wait_text` 差集生效、`netList=0`、`netBody=3`）；**AC-17 证伪**：PTC 下省掉 8K 以上 `network_body` 正文反而让 E3 轮次 +76%、总上下文 +48% |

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

## 5. 第 5 轮 P1 验收结果（构建 `1D23488C`）与第 6 轮收口方向

- **AC-17（已证伪，待回退并按 C-4 清理）**：
  - 确定性单测与 schema 校验全部通过，真实模型 `result_id/result_ids` 采用率由 0/3 升至 **3/3**，但**方向净收益为负**：在 PTC（`run_code`）下工具返回值进脚本局部变量而不直接灌进上下文，在 `8_000` 字符处省掉 `body` 阻断了 `JSON.parse(b.body)` 内存直写工作区文件，导致 E3 均轮次 **8.33 → 14.67（+76%）**、耗时 **29.1s → 69.3s（+138%）**、总上下文 **319.2K → 473.6K（+48%）**。
  - **收口决策**：**保留** `src/tool-browser/tools/execute-query.ts` 的 `summarize()` 对象根预览增强（仅利好 `webpage_execute` `> 18K` 大返回），**回退** `network_body` 省略 `body`（`NETWORK_BODY_SUMMARY_CHARS`），并一并清理两轮实测均无净收益的 `result_ids` 公开参数与文案（降低工具面复杂度与静态预算）。
- **AC-18（已通过，显著正收益，保留）**：
  - `src/browser-cdp/snapshot.ts` 小表（`≤ 12` 个不同 `row`）同名控件首屏免折叠后，E4 均轮次 **8.00 → 6.00（−25%）**、耗时 **33.8s → 23.7s（−30%）**、总上下文 `input+cacheRead` **187.5K → 136.5K（−27.2%）**、`webpage_find` **3 → 0**、`execute(page)` 盲探 **4 → 0**；`e4-1`（5 轮 / 17.7s）与 `e4-2`（6 轮 / 26.7s）全过。
- **AC-19（验证闭环）**：冻结 `system-prompt.ts` 与 `help.ts` 未改；`typecheck`、`execute-eval.test.mjs` 12/12、`vitest` **1712 passed / 17 skipped**、`build` 全绿；固定实例 `E3 × 3` + `E4 × 3` 已归档至第 10 节（证据 `.probes/eval-results-p32-helium-e-ds/`）。

### 第 6 轮验收结果（AC-20 ~ AC-22，已完成，构建 `996E81E1`）

- **AC-20（已通过）**：回退 `NETWORK_BODY_SUMMARY_CHARS` 与 `network_body` 省略正文，彻底移除零净收益的 `result_ids` 公开参数与校验（保留同作用域静默缓存、`AC-18` 小表免折叠与增强 `summarize()`），冻结 `system-prompt.ts` 与 `help.ts` 未改。DeepSeek 耗尽前 `e3-1/e3-2` 已立即恢复至 `8/7` 轮全过；`google / gemini-4-helium (High)` 下 E3 **3/3 全过（4/5/4，均 4.33 轮，33.2s）**。
- **AC-21（已通过）**：`click/press(observe:true)` 弹出单个受控新标签且主标签未导航时跳过冗余主表快照、释放主标签租约后独立 `this.observe()` 附带 `opened_tab_snapshot` 并写入 `SnapshotCache`，且 `opened_tabs` 非空时抑制 `The click did NOT navigate`。`pnpm check:tab-lease`（0 faults，8/8 mutations caught）与全部新增单测全绿；`google / gemini-4-helium (High)` 下 E4 **3/3 全过且全部 2 轮收工（`batch_density=11`，0 重开、0 漏关）**。
- **AC-22（已通过，含真实公网 GitHub G1 实测）**：`typecheck`、`check:tab-lease`、`execute-eval.test.mjs` 12/12、`vitest` **1716 passed / 17 skipped**、`build` 全绿；全量同步 `lib\*`（相对导入缺失 0）；GitHub G1 × 2（`https://github.com/deepseek-ai/deepseek-harness`）事实准确率 **2/2（100%）**、零绕过、标签全清，归档至第 11 节（证据 `.probes/eval-results-p32-helium-f-g4h/`、`.probes/eval-results-p32-helium-f-github/`）。

### 第 7 轮收官验收项（已完成，构建 `F4BEAF9C` / `8A7081DF`）

已通过实测复现定位并修复真实公网 GitHub G1 的 3 项高杠杆根因（2026-12-21，详见复测记录第 12 节）：

- **AC-23（修复 CSS `scroll-behavior: smooth` 下点击偏靶根因——覆盖 `<details><summary>` 与所有平滑滚动站点）**：
  - **已实证根因**：`src/browser-cdp/page-nodes.ts:641`（及 `:972` `frameClickPoint`）调用 `this.scrollIntoView({ block: "center", inline: "center" })` 未传 `behavior: "instant"`。GitHub（及大量现代站点）设置 `html { scroll-behavior: smooth }`；当目标元素已在视口边缘（如 `<summary>Assets 3</summary>` 在 `y=815`）时，`scrollIntoView` 启动异步平滑滚动，`getBoundingClientRect()` 同步量到滚前坐标 `cy=830`，`boxIntersectsViewport` 立即放行，随后 150ms CDP 往返期间元素上移 315px，`Input.dispatchMouseEvent` 实际点在目标下方空气处导致 2/2 展开失败。实测加上 `behavior: "instant"` 后滚后坐标同步就位（`cy=450` 零漂移），首次点击即展开（`open: true`）。
  - **改动与判据**：在 `page-nodes.ts` 的两处 `scrollIntoView` 调用补齐 `behavior: "instant"`（保留现有有界重测循环作防御兜底与 mock 测试兼容）；补充单测验证两处调用均显式传入 `behavior: "instant"`。
- **AC-24（无损压缩真实网页快照噪声——降大页上下文约 8%–16% 且零信息丢失）**：
  - **已实证冗余**：GitHub 首页 44.6K / Releases 40.2K 存在 4 类纯噪声：① `describeProperties()` 仅跳过了 boolean `false`，未过滤 Chromium AXTree 以字符串 `'false'` 发送的默认 `invalid=false`；② 同源链接每条重复完整 `https://github.com` 前缀（首页 215/221 条）；③ 空白 `StaticText` 打印出大量无名称空 `- text` 行（首页 26 行）；④ 命名可操作控件/标题下的冗余子 `- text` 行（如 `button "Assets 3" > text "Assets" + text "3"`、`link "apps, (Directory)" > text "apps"`，以及 `region "X" > heading "X" + link "X"` 多锚点链导致子 `text "X"` 逃逸去重）。
  - **改动与判据**：在 `src/browser-cdp/snapshot.ts` 与 `src/browser-cdp/page-observation.ts` 落地上述 4 项无损压缩（`invalid="false"` 过滤；`pageUrl` / `RootWebArea.url` 同源链接输出相对路径 `url=/...` 且保留跨源完整 URL 与无页源时的兼容行为；空白 `StaticText` 仍参与 `staticByParent` 代码块原文还原但不打印空 `- text` 行；命名交互控件/标题下未截断且文本已包含于父名称的叶子 `statictext` 归入冗余折叠，并同步兼容 `mirrorRowsOf`）；补充针对性单测并保持既有契约测试全绿。
- **AC-25（`webpage_find` 命名区块/标题上下文回溯修复）**：
  - **已实证根因**：`src/tool-browser/snapshot-cache.ts` 的 `outlineContexts` 存在两处缺口：① 后向扫描会把控件自身子孙缩进层的 `text` 误认成同级后续文本（导致 `button "Assets 3"` 拿到 `context: text "Assets"`）；② 无名 `group`（如 `<details>`）向上继承时直接取了 `contexts[group.anchor]`（随机前一条杂项文本如 `text "koalazf99"`），跳过了直接父命名区块 `region "v0.3.0-rc.4"` 或最近前置 `heading`。
  - **改动与判据**：① 后向扫描仅接受**非控件子孙**的同层/浅层文本作为后续上下文（不破坏 TodoMVC 同层 `checkbox` + `text` 语义）；② 无名非条目作用域（如 `group`）向上继承时，若父作用域为非条目作用域（`!parent.isItem`），优先取父作用域 `label`（如 `region "v0.3.0-rc.4"`）或父作用域在 `scope.anchor` 之前的最近 `heading`，无命名区块且无前置标题时再回退 `contexts[scope.anchor]`；严格保持 `listitem`/`row` 条目隔离与既有测试全绿；补充 GitHub Releases 形状单测（`region "v0.3.0-rc.4" > heading ... text "koalazf99" + group > button "Assets 3"` 与无 `region` 仅 `heading` 两种结构）。
- **AC-26（最终确定性回归 + 真实公网 GitHub G1 × 2 同模型前后对比验收）**：
  - 冻结 `src/tool-browser/system-prompt.ts` 与 `src/tool-browser/orchestrator/help.ts` 字节不变；
  - `pnpm typecheck`、`node --test scripts/execute-eval.test.mjs`、`pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`、`pnpm build` 全部通过（如改 `src/browser/` 则追加 `pnpm check:tab-lease`）；
  - 全量同步 `lib\*` 至 `D:\dsh-build\portable-test`（相对导入缺失 0，SHA256 核对一致），启动测试实例并在验收完成后**保持测试实例运行供用户检查**；
  - 仅执行真实公网验收 **GitHub G1 × 2**（同模型 `google / gemini-4-helium High`、同单行 prompt，结果落盘 `.probes/eval-results-p32-helium-g-github/`），重点核验：`Assets` 首次点击展开成功率（0/2 → 目标 2/2）、总轮次与耗时下降、快照体积与 `input+cacheRead` 下降、`webpage_find` 归属清晰度提升、事实准确率 2/2 零绕过，并归档至复测记录第 12 节。

### 第 8 轮结构性瓶颈突破验收项（已完成，构建 `2DFF067D` / `E5B6CEF3`）

第 7 轮逐轮轨迹诊断表明：在 10–11 轮任务中约 **65% 总上下文**（`~220K / 341K`）耗在每轮重发 19.9K 基础提示词上；导致轮次居高不下的两处**结构性瓶颈**为：① AX 大纲面向交互点击，剥离 `<time datetime>` / `<relative-time datetime>`、割裂 `<pre><code>` 与只读代码编辑器（`<textarea readonly>`）、并把正文埋在大量导航栏之后，迫使模型反复用 `webpage_execute` 盲猜 CSS 选择器（多耗 3–4 轮）；② 模型习惯一页一轮串行跳转、单开一轮查 `tabs`/`find`，未把「导航→定位→点击→读正文」及互不依赖的子页并入同轮或并发多标签。本轮 100% 通用化解决，零站点特判：

- **AC-27（通用只读正文提取器 `src/browser-cdp/page-content.ts` 与 `PageObservation.contentSnapshot`）**：
  - 在页面内执行通用只读 DOM 蒸馏脚本（跳过重型 `Accessibility.getFullAXTree`、`DOMSnapshot.captureSnapshot` 与 `withRowContextHashes`）：
    - 主区收敛：优先 `<main>` / `[role="main"]` / 独立 `<article>`（回退 `<body>`），跳过隐藏节点与全局 `<nav>`/`<footer>`/`<aside>`/`<script>`/`<style>`/`<svg>`/`<template>`；
    - 语义时间保留：`<time datetime>` 与带 `datetime` 属性的时间元素（含 `<relative-time datetime>` 等自定义元素及其 `shadowRoot` 文本）输出 `可见文本 [datetime]`；
    - 标题与目录：输出 `#`..`######` Markdown 标题（过滤空/纯图标锚点链接）并返回 `headings: string[]` 目录清单；
    - 代码与原文文件保真：原样保留 `<pre>`/`<pre><code>` 换行与缩进为围栏代码块；识别只读代码/文件编辑器（`textarea[readonly]` / `textarea[aria-readonly="true"]` 有实质内容）输出原样围栏代码块并抑制相邻重复的虚拟化行容器，免除手写选择器猜探；
    - 表格与折叠块：`<table>`/`[role="table"]`/`[role="grid"]` 渲染为紧凑 Markdown 行（保留同源相对链接并去重相邻重复列）；`<details>` 标出 `open`/`closed` 与 `<summary>`，展开态完整输出内部列表与链接；
    - 章节筛选与有界截断：支持 `section`（大小写不敏感标题子串匹配，提取该标题至下一同级/更高级标题的完整章节；未命中时标 `section_matched=false` 并列出全部 `headings`）；默认 `maxChars=24_000` 并如实回报 `total_chars` 与 `truncated`。
  - **安全不变式（C-2）**：`view="content"` 为纯只读内容视图，**不**推进/作废现有 `session.refs` 纪元，**不**清除交还后的 `needsReobserve` 写前重观察要求，**不**重置 `session.dirty`，且回执必须保留 `UNTRUSTED_PAGE_CONTENT_NOTICE` 与挑战探针。
- **AC-28（契约接线：`webpage_navigate` 与 `webpage_snapshot` 支持 `view="outline"|"content"` 与 `section`）**：
  - 不新增顶层工具（严格保持 `WEB_TOOL_COUNT=15`）；在 `webpage_navigate` 与 `webpage_snapshot` 接入 `view?: 'outline' | 'content'` 与 `section?: string`：
    - `webpage_navigate`：传入 `view="content"` 或 `section` 时自动启用首屏观察（若显式 `observe:false` 则 `BROWSER_INVALID_PARAMS` 拒绝）；经 `wait(until:"stable", observeView:"content", observeSection?)` 等首屏稳定后直接采正文快照（跳过 AX 树），结果放入 `snapshot`（`view="content"`、正文放 `outline` 字段防重复与兼容既有读取习惯、附 `headings`/`total_chars`/`section_matched`，且跳过 `SnapshotCache` 覆盖与无关的 “0 actionable controls” 警告）；
    - `webpage_snapshot`：`view="content"`（或省略 `view` 传 `section` 隐含 `view="content"`）调用内容提取，**保留既有 `SnapshotCache` 与 `refs`** 供后续点击继续使用；与 `region_*`/`incremental`/`full`/`max_lines` 互斥校验清晰；`view="outline"` 时传 `section` 显式拒绝；
  - 严格遵守 `index.test.ts` 既有全部静态预算上限（`WEB_TOOL_COUNT=15`、`prompt <= 6_500`、`initial <= 2_500`、`base <= 7_500`、`totalSchema <= 12_000`、`grandTotal <= 21_000`，不得放宽测试上限）。
- **AC-29（统一大步提示词同步——`system-prompt.ts` 与 `help.ts` 最小必要更新）**：
  - 在 `src/tool-browser/system-prompt.ts`（`≤ 6_500` 字符，不含 `run_code`/PTC 专属措辞，满足 C-1）与 `quickRef` 中补充最小必要说明：纯读文档/代码/表格/日期用 `navigate`/`snapshot` 的 `view="content"`（可配 `section`），需点击交互用默认 `outline`；多步读页可同轮串联 `navigate → find → click → snapshot(view="content")` 或多标签（`new_tab=true`）并发读子页并一并关闭，勿为单次查表/单页导航单独切轮。
- **AC-30（确定性全量回归 + 真实公网 GitHub G1 × 2 显著跃升验收）**：
  - `pnpm typecheck`、`pnpm check:tab-lease`（因触及 `src/browser/`）、`node --test scripts/execute-eval.test.mjs`、全量 `vitest`（含新增内容提取/契约/互斥/安全单测）、`pnpm build` 全绿；
  - 全量同步 `lib\*` 至 `D:\dsh-build\portable-test`（相对导入缺失 0，SHA256 核对一致），重启测试实例并执行 **GitHub G1 × 2**（同模型 `google / gemini-4-helium High`、同单行 prompt，证据落盘 `.probes/eval-results-p32-helium-h-github/`）；
  - **显著跃升目标**：对比第 7 轮（均 10.5 轮 / 351.7K / 99.2s / 6.0 execute），均轮次降至 **≤ 6.0 轮（理想 4–5 轮）**、总上下文降至 **≤ 220K**、均耗时降至 **≤ 55s**、`webpage_execute` 盲探大幅下降、事实准确率保持 **2/2（100%）** 零绕过、标签全清，归档至复测记录第 13 节。

### 第 9 轮第一梯队验收项（AC-31 ~ AC-34，开发验收与日常浏览双受益）

聚焦「零额外噪声、直接击中开发期 E2E QA 与现代 Web 应用交互硬伤」的三项高杠杆能力，不新增工具（维持 `WEB_TOOL_COUNT=15`）、不放宽任何静态预算上限：

- **AC-31（零噪声运行期错误自动冒泡——`page_errors` + `failed_requests`）**：
  - `src/browser-cdp/console.ts`：新增订阅 `Runtime.exceptionThrown`（`level: 'error'`、`source: 'runtime'`，含异常描述与可选位置）以捕获未捕获 JS 异常与未处理 Promise 拒绝；为每条缓冲条目赋予单调序号 `seq`（通过 `BrowserConsoleEntry.seq?` 透出，不改 `CONSOLE_ENTRY_SCHEMA`）。
  - `src/tool-browser/tools/observation.ts`、`mutations.ts`、`index.ts`：
    - 在 `webpage_navigate(observe:true)` 及 `click`/`press`（`observe:true` 或 `wait_text`）观察成功时，复用同一趟 `network(list)` 提取 `failed_requests`（新出现或当前文档的 `status >= 400` 或 `errorText !== undefined`，最新在前最多 5 条，含 `request_id`/`method`/`status`/`error_text`/`url`），并按 `consoleSummary: enabled.console` 做 `console(level:'error')` 基线差集提取 `page_errors`（最多 5 条，每条简短裁剪 ≤ 300 字符）；
    - **0 字符无噪声**：页面健康（无新错）时字段完全省略、文本渲染增加 **0 字符**；
    - **失败不丢回执**：动作派发后任何错误采样异常一律吞掉，绝不掩盖已派发回执或重复派发；取消信号保持原语义。
- **AC-32（`webpage_input(action="press")` 组合键 `modifiers` + `page-content.ts` 开放 Shadow DOM 与同源 `iframe`）**：
  - `modifiers`：`BrowserMutationRequest`（`press`）、`webpage_input` schema 与参数校验新增可选 `modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[]`（仅 `action="press"` 允许，禁止重复与未知键）；`provider.ts` 派发真实 CDP 修饰键 `rawKeyDown` → 主键 `keyDown`（带位掩码 `Alt=1, Control=2, Meta=4, Shift=8`；含 `Control`/`Meta`/`Alt` 时省略 `text` 并在标准编辑组合键时附带 `commands`，`Shift+Enter` 保留 `text: '\r'` 以支持换行）→ 主键 `keyUp` → 逆序修饰键 `keyUp`（尊重 `assertInputNotRevoked` 且保证抬起）；`ops.press` 同步支持可选 `modifiers`（保持 C-1 契约统一）。
  - `page-content.ts`：通用遍历开放 `el.shadowRoot`（`<slot>` 优先展开 `assignedNodes({ flatten: true })`，空则回退 slot 默认内容，不重复遍历 light DOM，配合 `WeakSet` 防循环，祖先链穿过 `ShadowRoot.host`）；通用遍历可见同源 `iframe.contentDocument`（递归深度上限 3，用 iframe 自身 `origin/href` 解析相对链接，非空时附 `[iframe: <title或src>]`，空框架 0 噪声；有效 URL 的跨源 iframe 标单行 `[cross-origin iframe: <src>]`）。
- **AC-33（`webpage_debug(action="network_body")` 脱敏请求体 `postData` 与关键请求/响应头）**：
  - `src/browser-cdp/network.ts`：在 `onRequest`/`onResponse` 入库前即按严格规则脱敏并有界存储 `requestHeaders`、`responseHeaders`（最多 40 项、单值 ≤ 500 字符）与 `postData`（上限 8_000 字符，记录 `hasPostData` 与 `postDataTruncated`）；`body(requestId)` 在 `hasPostData && !postData` 时 best-effort 调 `Network.getRequestPostData`（失败不影响响应体读取）；
  - **严格脱敏**：敏感头（`authorization`/`proxy-authorization`/`cookie`/`set-cookie`/`x-api-key`/`x-auth-token`/`x-csrf-token` 等正则匹配）及 JSON/urlencoded `postData` 中的凭据字段（`password`/`secret`/`token`/`api_key`/`authorization`/`cookie` 等）一律替换为 `"[REDACTED]"`；
  - `src/browser/types.ts`、`provider.ts`、`diagnostics.ts`：`network_body` 输出与文本渲染附带 `request_method`、`request_url`、`http_status`、`request_headers`、`response_headers`、`request_post_data`、`request_post_data_truncated`（缓存命中同样保留完整元数据）；`network_list` 条目按需附 `has_post_data: true`。
- **AC-34（静态预算守线 + 全量确定性回归 + 单次低成本 Dev-QA 真实桌面验收）**：
  - 维持 `WEB_TOOL_COUNT=15` 及 `index.test.ts` 全部原静态预算上限不变（`prompt ≤ 6_500`、`initial ≤ 2_500`、`base ≤ 7_500`、`totalSchema ≤ 12_000`、`grandTotal ≤ 21_000`）；
  - `pnpm typecheck`、`pnpm check:tab-lease`、`node --test scripts/execute-eval.test.mjs`、全量 `vitest`、`pnpm build` 全部通过；
  - 全量同步 `lib\*` 至 `D:\dsh-build\portable-test`（相对导入缺失 0，SHA256 一致），经 CDP 9333 优雅重启测试实例（不动 `D:\app\dsh`）；
  - 用 `127.0.0.1` 临时本地 Dev-QA 靶场以同模型 `google / gemini-4-helium High` 仅执行 **1 轮短会话** 端到端实测全部第一梯队能力（Shadow DOM + 同源 `iframe` 正文、Shift+Enter 换行 vs Enter 提交、点击静默 `console.error` + `500` 自动冒泡、`422` `POST` 错参通过脱敏 `postData` 精准定位且 `Authorization` 凭据零泄露），验收后停靶场删临时脚本，归档至复测记录第 14 节并保持测试实例运行供检查。

---

## 6. 历史规格与详细记录索引

- **原 P3.2 完整规格与历史迭代（v1–v3、fix、Helium 1–3）**：详细数据、构建 SHA256、Token 预算与过程日志见 [2026-12-21-webpage-execute-p32-复测.md](../docs/records/2026-12-21-webpage-execute-p32-复测.md)。
- **历史关键里程碑**：
  - `1ec4443` → v3：移除 `run_code 勿逐页调用`，新增 `navigate({ observe: true })` 与 PTC 首轮放行；确定性 1683 passed，E7B 3/3；AC-4 No-Go。
  - `f0ec4e2`（fix 轮）：`disclosure.programmatic(agent)` 模式收敛、统一提示与速查、新增 `scripts/eval-evidence.mjs` 与 `navigate` `network_requests`；确定性 1685 passed，E4 业务升至 3/3；AC-4 No-Go。
  - Helium 1（`C6E40E7C`）：`max_ops` 40→60、首触直组工具、`openedExactlyOnce`；1686 passed，eval-test 11 passed。
  - Helium 2（`6873CEB5`）：`click/press(observe:true)` 新增请求差集；标准 E3 基准 8→6，桌面 `network_list` 6→2，E4 重复打开 1→0；1690 passed。
  - Helium 3（`26C7331F`）：`network_body` JSON 同作用域缓存与 `result_ids` 合并导出；桌面 E3 3/3、均 8.00 轮，采用率 0/3。
