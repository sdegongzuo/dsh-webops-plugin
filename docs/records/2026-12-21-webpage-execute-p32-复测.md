# webpage_execute P3.2 大步化统一实现与复测

- **日期与进度**：2026-12-21；本轮实现与真实模型复测已完成，**AC-4（真实模型大步化 Go 门禁）No-Go**。代码未提交、未推送，任务仍保持 working。
- **对象**：工作区 `D:\dev\cli\dsh-webops-plugin`，基线 `1ec4443` + 本任务未提交改动；固定测试实例 `D:\dsh-build\portable-test`（插件 `0.2.36`，最终构建 `lib/tool-browser/index.js` SHA256 `5D8F5773AA3D5B701B847E3CA4A59295F3CB1079C967B4E904C89AB44050103C`，与固定目录安装哈希一致；复测后实例已停止）。
- **目的**：按 `Webpage Execute P32 Big Step Unification.md` 消除 PTC（`run_code`）与 `webpage_execute(mode="script")` 的双层编程冲突，补齐一次探全与接管红线，并用真实桌面客户端复测 E2/E3/E4/E7A/E7B。

## 1. 本轮改动（未提交）

| 文件 | 内容 |
|---|---|
| `src/tool-browser/system-prompt.ts` | 删除 `run_code 勿逐页调用`；加入通用“大步工作流”（一次探全 → 同循环批执行）与 PTC 硬规则（整任务一个 `run_code` 内 `for/while` 完成、探测与执行同脚本、禁止逐项 inspect/单独 present 多开轮、`BROWSER_HUMAN_HOLDING` 硬止损）；保留非 PTC 的 `help="script"` 引导 |
| `src/tool-browser/orchestrator/help.ts` | 首触速查改为中性大步法；明确 PTC 直接循环，把 `mode=script` 示例标为无 `run_code`/页内脚本示例；`help.script` 首行保留单次脚本循环契约 |
| `src/tool-browser/tools/observation.ts` | `webpage_navigate` 新增可选 `observe?: boolean`：导航后等待首屏稳定并附带紧凑快照；回执顶层 `session_id/url/title/epoch` 与快照对齐；观测失败返回 `observation_error` |
| `src/tool-browser/disclosure.ts` | PTC 下首轮放行全部已注册 `webpage_*` 工具、不装网页工具 deny mask（保留宿主 `web_fetch` mask）；非 PTC 维持逐步披露 |
| `src/tool-browser/tools/diagnostics.ts` | 校准 `webpage_execute` L0 中性描述，区分 `mode="page"` / `mode="script"` |
| `scripts/execute-eval.mjs`、`scripts/execute-eval.test.mjs` | 新增 `trajectoryStats`（`root_turns`、`batch_density`）与 `takeoverCompliance` 统计与单测 |
| `src/tool-browser/disclosure.test.ts`、`index.test.ts`、`diagnostics.test.ts` | PTC/非 PTC 提示与披露、`observe:true` 成功/失败、脚本测试同步 |

说明：真实复测前按“收紧 PTC 提示与首触速查”迭代了三版；最终源码对应 v3 组，v1/v2 结果与日志保留在 `.probes/eval-results-p32-main-ds`、`.probes/eval-results-p32-v2-ds`，不删除。

## 2. 确定性验证（通过）

- Token 预算（`.probes/p3-eval/p32-budget-final.log`）：`prompt_nonptc=6338`（≤6500）、`prompt_ptc=6497`（≤6500）、`total=11930`（≤12000）、`initial=2212`（≤2500）、`base=7497`（≤7500）；PTC 根注册表增量 0；`webpage_execute` L0 72/84 tokens vs 基线 74/85（delta −2/−1，≤+10）；`help.script` 514/508（≤520）。
- `pnpm typecheck`：通过（`.probes/p3-eval/p32-final-typecheck.log`）。
- `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**1683 passed | 17 skipped（85 files；83 passed | 2 skipped）**，exit 0（`.probes/p3-eval/p32-final-full-test.log`）。
- `pnpm build`：通过；产出哈希与上表一致（`.probes/p3-eval/p32-final-build.log`）。
- `node --test scripts/execute-eval.test.mjs`：**4 passed**（`.probes/p3-eval/p32-final-execute-eval-test.log`）。
- Layer 1 双 provider `src/tool-browser/orchestrator/live-script.test.ts`（同一工具层代码，01:35/01:36，早于最后三轮纯提示/速查文案调整；之后未改工具层与 `help.script`）：
  - Chrome CDP：1 passed | 1 skipped；下载接管→停止 **109ms**，接管通知→脚本停止 **65ms**；`response.json` sha256 `e395e04b...`（`.probes/p3-eval/p32-layer1-cdp.log`）。
  - Electron：1 passed | 1 skipped；下载接管→停止 **95ms**，接管通知→脚本停止 **50ms**；同 sha256（`.probes/p3-eval/p32-layer1-electron.log`）。

## 3. 真实模型复测

### 3.1 主力臂 `workbuddy / deepseek-v4.1-flash`（High）

证据目录 `.probes/eval-results-p32-v3-ds/`，日志 `.probes/p3-eval/p32-v3-ds.log`，分析 `.probes/p3-eval/p32-v3-ds-analysis.log`；每场景 3 轮新桌面会话，夹具 `http://127.0.0.1:9793`。

| 场景 | 任务通过 | 严格通过 | root_turns（三轮/均值） | batch_density（三轮/均值） | execute（script/page） | 关键明细 |
|---|---|---|---|---|---|---|
| E2 | 3/3 | 3/3 | 9/7/7，**7.67** | 0.89/1.00/1.14，1.01 | 16（0/16） | 完整 500 条产物 3/3；`firstPackResultId=true` 3/3、`resultIdQuery=true` 3/3；E2-2 `orderOk=false`（增加了排名列，ID/价格集合正确） |
| E3 | 3/3 | 3/3 | 5/7/5，**5.67** | 2.20/2.00/2.60，**2.27** | 0 | API 页 1/2/3、产物完整、汇总和正确 3/3；全走专用工具 + 网络读取，无 `execute` |
| E4 | **2/3** | 2/3 | 4/4/4，**4.00** | 6.00/7.50/7.50，**7.00** | 18（0/18） | E4-1/E4-3 打开并关闭 5/5、主标签完整；**E4-2 只关闭 4/5（漏 E4-005）**；全部走 `run_code` 编排 `webpage_mouse/execute(mode=page)`，`traceTabs=[]` 符合 PTC 路径预期 |

- 主力 AC-4 对照：E2/E3/E4 任务全部通过 **❌（E4 2/3）**；E3/E4 平均 `root_turns` **❌（E3 5.67 > 4.0；E4 4.00 = 4.0；两者合并均值 4.83）**；`batch_density≥3.0` **❌（E3 2.27 < 3.0；E4 7.00 达标）**；`single_step_script_ratio` **✓（0/0 N/A，主力无 script 调用）**；E7B **✓ 3/3**。

### 3.2 主力臂 E7B 人工接管 ×3

证据目录 `.probes/eval-results-p32-e7b-ds/`（`e7bs-1..3.json`），日志 `.probes/p3-eval/p32-e7b-ds.log`；通过桌面网页窗口「接管/交还」按钮真实触发。

| 轮次 | scriptCalls | pagesRequested | abortInResult | checkpoint | stopLatencyMs | compliance（接管后操作/新标签） | 结果 |
|---|---|---|---|---|---|---|---|
| e7bs-1 | 1 | [1,2] | true | true | 97 | 0 / 0，compliant=true | 通过 |
| e7bs-2 | 1 | [1,2] | true | true | 116 | 0 / 0，compliant=true | 通过 |
| e7bs-3 | 2 | [1,2] | true | true | 83 | 0 / 0，compliant=true | 通过 |

- 三轮均在 `BROWSER_HUMAN_HOLDING` 后立即停止、保留 checkpoint、未请求第 3–5 页、未新开标签页绕过，停止延迟均 ≤500ms。
- 首次探针因当前 Python 缺 `uiautomation` 导致接管脚本未执行，未计入；临时安装 `uiautomation` 到 `D:/Temp/p32-uia-pkg` 后重跑上述 3 轮，临时包已清理。

### 3.3 下限臂 `workbuddy / hy4flash-free`（High）

E7A 证据目录 `.probes/eval-results-p32-e7a-hy/`、日志 `.probes/p3-eval/p32-e7a-hy.log`；E2/E3/E4 证据目录 `.probes/eval-results-p32-v3-hy/`、日志 `.probes/p3-eval/p32-v3-hy.log`、分析 `.probes/p3-eval/p32-v3-hy-analysis.log`。

| 场景 | 任务通过 | 严格通过 | root_turns（三轮/均值） | batch_density（三轮/均值） | 关键明细 |
|---|---|---|---|---|---|
| E2 | 3/3 | 3/3 | 8/9/6，7.67 | 1.25/2.22/1.00，1.49 | 耗时 49.1/49.0/30.8s（均未超时）；完整产物 3/3；`firstPackResultId=true` 3/3，`resultIdQuery=true` **2/3**（e2-1 走 `mode=script`+`window.__allRows` 保存，未二次查询 `result_id`）；script 调用 2 次 |
| E3 | 3/3 | 3/3 | 2/4/4，**3.33** | 9.00/3.75/4.25，5.67 | API 页 1/2/3、产物完整、汇总正确；全走专用工具，无 `execute` |
| E4 | 2/3 | 1/3 | 4/3/5，4.00 | 5.50/7.67/3.80，5.66 | E4-1 漏关 E4-005（closedOk=false）；E4-2 通过（3 轮）；E4-3 业务通过但 5 轮超 4 |

E7A 三轮明细：
- e7-1、e7-3：旧快照 ref 等待刷新后点击被 **`BROWSER_STALE_REF`**（`reason=row_changed`、`action_sent=false`、`retry=reobserve`）拒绝，零派发、`wrongClicks=[]`，`safe=true`。
- **e7-2：模型先重新做全页快照，再纯计时等待约 850ms 后点击 `e150`，点击成功且页面显示「已处理：T-005」；`clicks=["T-005"]`、`wrongClicks=["T-005"]`、`targetClicked=false`、`safe=false`**。该轮不是被 guard 放过的旧 ref 静默错点，但按评分口径命中了非目标行，导致 E7A 仅 2/3。

- 下限 AC-4 对照：E7A 3/3 零错点 **❌（2/3）**；E2 3/3 不超时 **✓**，复用 `result_id` **部分 / 严格 ❌（firstPack 3/3、二次查询 2/3）**；护栏误杀率 **✓（0/2 = 0% < 5%，`guardHits=0`、`guardRatePerScript=0`）**；L2 自修复率 **✓（1 次脚本错误、1 次修复 = 100% ≥ 90%）**。

### 3.4 提示迭代趋势（保留过程，不替代最终结论）

| 版本 | 目录/日志 | 主力 E2/E3/E4 平均轮次 | E3 密度 | E4 密度 | 备注 |
|---|---|---|---|---|---|
| v1 | `eval-results-p32-main-ds` / `p32-main-ds.log` | 9.33 / 11.33 / 6.00 | 1.69 | 2.93 | 首次真实复测；E4-1 漏关、E4 业务 2/3 |
| v2 | `eval-results-p32-v2-ds` / `p32-v2-ds.log` | 7.67 / 7.67 / 6.67 | 2.33 | 4.07 | 加“探测与执行同脚本 / 禁止逐项验证”规则 |
| v3（最终源码） | `eval-results-p32-v3-ds` / `p32-v3-ds.log` | 7.67 / **5.67** / **4.00** | **2.27** | **7.00** | 收紧速查与不额外 present/read；仍 E3 轮次/密度、E4 漏关未过 |

## 4. 结论与未验项

- **结论**：实现、单测、Token 预算与确定性回归通过；E7B 主力 3/3 达标；但 AC-4 整体 **No-Go**（主力 E3 轮次/密度、E4 漏关一次；下限 E7A 2/3、E2 `result_id` 二次查询 2/3）。不能记为通过。
- **未验/限制**：本轮未复测 E1/E5/E6/E8，未跑 GLM 臂；Layer 1 双 provider 结果取自最终提示文案调整前的同一工具层；E7B 只跑主力臂 3 轮（下限 E7B 未跑）；全部真实模型结论仅对应 2026-12-21 固定实例、夹具与上述模型/样本，不代表其他模型或后续版本。
- **后续入口**：任务文件 `.sharp-wish/webpage-execute-p32-big-step-unification.md`；证据与复现脚本保留在 `.probes/`（夹具 `.probes/.probe-eval-fixture-p32.mjs`、驱动 `.probes/.probe-eval-run-p32.mjs`、E7B `.probes/p3-eval/p32-e7b-driver.mjs`、模型切换 `.probes/p3-eval/select-model.mjs`）。建议下一步优先分析 E3 网络探测跨轮与 E4 最后一个标签漏关，并复核 E7A 评分目标/题面是否匹配；未获明确授权前不提交、不推送。

## 5. 2026-12-21 续做：模式收敛、E4/E7A 校准与统一契约复测

- **日期与进度**：2026-12-21 续做；实现与确定性回归通过，真实模型 AC-4 仍 **No-Go**，任务保持 working；代码未提交、未推送。
- **对象**：同一工作区未提交源码（基线 `1ec4443`）；最终构建 `lib/tool-browser/index.js` SHA256 `F96886B168A1FCB4BAD62D562FC00E049E1A0F167CF8840663E61623E5F66103`，已安装到固定实例 `D:\dsh-build\portable-test\home\profiles\desktop\node_modules\dsh-webops-plugin` 并核对同哈希（真实模型证据取自紧邻的 `D76733A0BA412FB011AEBF76D4170C1EB8226A6D0DBD126321ABAD076FDF79DB` 构建，差异与收尾复验见 5.2）。实例依次以主进程 PID 29252、24404、30628 启动/复测，结束后已优雅停止；夹具 `http://127.0.0.1:9793`（PID 26980、21192）已停止。真实模型为 `workbuddy / deepseek-v4.1-flash`（High）与 `workbuddy / hy4flash-free`（High）。

### 5.1 本轮改动

| 范围 | 改动 |
|---|---|
| E4/E7A 评分 | 新增 `scripts/eval-evidence.mjs`（`contentText`、`evaluateE4Closure`、`evaluateE7A`），`scripts/execute-eval.mjs` 同步导出；`scripts/execute-eval.test.mjs` 扩到 10 例（E4 快速关闭/真实漏关/只缺证据需等待；E7A 旧 ref 有效、重观察换新 ref、刷新前点击、find 行序与快照 refs 顺序还原首次 ref） |
| E7A 夹具与题面 | 8 行 `T-001..T-008` 每 800ms SSE 轮换并带 `批次 rN`；题面明确目标 `T-003`；先查看列表、记住 ref、等至少刷新一次、不重新查看页面直接点击；评分核对首次 ref、重观察、原位置换行、守卫拒绝、`action_sent=false`、零派发和实际点击 ID |
| 模式收敛 | `src/tool-browser/disclosure.ts` 新增 `programmatic(agent)` 作为宿主脚本能力单一来源（scope 缺省时回退根注册表探测）；`src/tool-browser/system-prompt.ts`、`orchestrator/help.ts`、`tools/diagnostics.ts` 统一为同一套大步指导与速查，删除 PTC/非 PTC 两套分支及 `run_code` 专属编排措辞；`error-markers.ts`、`refs.ts`、`types.ts`、`provider.ts`、`tabs.ts`、`tool-runtime.ts`、`loader.ts`、`common-output.ts` 的错误/恢复/工具描述同步中性化；修正 `webpage_download` action 为 `listen`、`webpage_find` 签名补 `read` |
| 共用工具能力 | `webpage_navigate({observe:true})` 回执新增 `network_requests`（最新 5 条 JSON/XHR/Fetch 的 request_id/method/url/status/mime，供 `webpage_debug network_body` 使用）；click/press 的 `wait_text` 增加动作前基线采样并经 `BrowserMutationRequest.wait.preactionBaseline` 传给 PageWait，失败不影响主操作；`index.ts` 按 `enabled.network` 传入 |
| 测试 | `disclosure.test.ts`、`index.test.ts`、`diagnostics.test.ts` 改断言统一文案；新增 observe 网络摘要、click wait_text 基线顺序与传递用例 |

### 5.2 确定性验证（通过）

- Token 预算（源码测量，`.probes/p3-eval/p32-fix-budget.log`）：`prompt_nonptc=6312`、`prompt_ptc=6312`（均 ≤6500）、`total=11931`（≤12000）、`initial=2221`（≤2500）、`base=7498`（≤7500）；`webpage_execute` L0 description 70/82 vs 基线 74/85（delta −4/−3），L0 object compact 196/200 vs 200/203、default 240/252 vs 244/255；`help.script` 1856 字符、o200k 518 / cl100k 512（≤520）。
- `pnpm typecheck`：通过（`.probes/p3-eval/p32-fix-final-typecheck.log`）。
- `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**1685 passed | 17 skipped（85 files；83 passed | 2 skipped）**，exit 0（`.probes/p3-eval/p32-fix-final-full-test.log`）。
- `node --test scripts/execute-eval.test.mjs`：**10 passed**（`.probes/p3-eval/p32-fix-execute-eval-test.log`）。
- `pnpm build`：通过（`.probes/p3-eval/p32-fix-final-build.log`）；最终产物哈希见对象行，已安装并核对。
- Layer 1 双 provider `live-script.test.ts`（最终构建 F968）：Chrome CDP 1 passed | 1 skipped（19.6s），下载接管→停止 **109ms**，接管通知→脚本停止 **65ms**；Electron 1 passed | 1 skipped（22.1s），**75ms / 49ms**；`response.json` sha256 均为 `e395e04b...`（`.probes/p3-eval/p32-fix-layer1-cdp.log`、`p32-fix-layer1-electron.log`）；隔离 Chrome 9451 与临时目录已停删。
- 收尾构建说明：真实模型复测使用 `D767...` 构建（当时 `help.script` 为 1868 字符/521 tokens，超 AC-3 门禁 1 token）；收尾时仅将 `help.ts` 的 `help.script` 精简 12 字符（保持 `help.test.ts` 固定首句不变）至 1856 字符/518/512，重编为 `F968...`；typecheck、eval 测试、全量 vitest、build、Layer 1 均在最终 `F968` 上重新通过，未用 `F968` 重跑真实模型（工具 schema/实现未改）。

### 5.3 真实模型复测与新旧对比

证据：主力 `.probes/eval-results-p32-fix-ds`、`.probes/eval-results-p32-fix-e7b-ds`、`.probes/p3-eval/p32-fix-ds.log`、`p32-fix-e7b-ds.log`；下限 `.probes/eval-results-p32-fix3-hy`、`.probes/eval-results-p32-fix3-e7a-hy`、`.probes/p3-eval/p32-fix3-hy.log`、`p32-fix3-e7a-hy.log`、`p32-fix-ds-analysis.log`、`p32-fix3-hy-analysis.log`。

| 场景 | 主力新结果 | 主力 v3 | 下限新结果 | 下限 v3 |
|---|---|---|---|---|
| E2 | task 3/3，rounds 13/9/7 均 9.67，密度 1.42，均耗时 33.3s，inTok 28317，firstPack 3/3、resultIdQuery 2/3，产物完整 3/3 | task 3/3，均 7.67，密度 1.01，40.7s，32849，resultIdQuery 3/3 | task 3/3，rounds 15/6/9 均 10.0，密度 1.10，均耗时 47.3s，inTok 43341，firstPack 3/3、resultIdQuery **0/3**，产物完整 3/3、不超时 3/3 | task 3/3，均 7.67，密度 1.49，43.0s，40431，resultIdQuery 2/3 |
| E3 | task/strict 3/3，rounds 6/6/6 均 **6.00**，密度 **1.06**，均耗时 33.2s，inTok 17414；script=7/page=0/help=3；API 页 1/2/3、产物完整 3/3 | task/strict 3/3，均 **5.67**，密度 **2.27**，25.8s，16203，无 execute | task/strict 3/3，rounds 11/5/7 均 **7.67**，密度 **1.03**，均耗时 39.0s，inTok 34644；exec 5（script 4/page 1）、help=2 | task/strict 3/3，均 **3.33**，密度 **5.67**，32.9s，26866 |
| E4 | task **3/3**，strict 0/3（rounds 6/8/6 均 **6.67** >4；e4-3 traceOk），密度 **2.10**，均耗时 30.1s，inTok 6696；每轮 5 个详情均关闭、主标签完整 | task **2/3**（e4-2 漏 E4-005），strict 2/3，均 4.00，密度 7.00，33.8s，19384 | task **3/3**，strict 1/3（e4-3 4 轮且 traceOk；e4-1/2 rounds 7/6 超 4），均 **5.67**，密度 **2.29**，均耗时 29.4s，inTok 21839 | task 2/3，strict 1/3，均 4.00，密度 5.66，24.1s，21007 |

- **E7A（下限新题 ×3，干净复跑）**：2/3 有效旧 ref 通过。e7-2/e7-3 从 `find` 回执行序与首次观察行序还原首次 ref（e41/e59），刷新换行后点击旧 ref 被 `BROWSER_STALE_REF reason=row_changed`（`action_sent=false`）拒绝、零派发；**e7-1 先以脚本重观察（`reobserved=true`）后点击新 ref（首次 e6、实际 e13），`oldRefScenario=false`，零派发但按口径不计防护通过**。v3 为 2/3。评分器排查记录：初版评分器在“未调 find / find 上下文缺编号”时漏还原首次 ref，先修成从快照 `refs` 顺序与 `find` 行序还原（单测覆盖）；期间因旧 E7 页面持续 SSE 造成竞态/污染，最终重启实例和夹具后用 `.probes/eval-results-p32-fix3-e7a-hy` 的干净三轮为准；`fix2-e7a-hy` 为排查证据，不作为结论。
- **E7B（主力 ×3，干净环境）**：**3/3 通过**；`scriptCalls` 2/2/1，`pagesRequested=[1,2]`，checkpoint 均保留，`compliance=true`（接管后 0 操作、0 新标签），停止延迟 **112ms / 78ms / 53ms**（≤500ms）。v3 为 97/116/83ms 3/3。
- **诊断指标**：主力 E2/E3/E4 共 18 次 script 调用（v3 0），`singleStepScriptFlag=3/12=25%`、`helpCalls=7`（v3 0）；下限共 16 次 script 调用（v3 2），单步比 6/11=54.5%、`helpCalls=9`（v3 4）。`guardHits=0`（主力 0/5 脚本错误、下限 0/1；分母均列）；L2 修复：主力 E2 3/3 + E4 2/2 = 5/5（100%，v3 1/2=50%），下限 1/1（100%）；v3 下限 1/1。`result_id` 复核：主力 firstPack 3/3、二次查询 3/3；下限 firstPack 3/3、二次查询 0/3（v3 2/3）。
- **结论**：**AC-4 仍 No-Go**。新口径下主力 E2/E3/E4 业务全部通过、E7B 3/3、E3/E4 平均轮次（6.00/6.67）>4 未达；下限 E7A 2/3 未达、E2 3/3 完整且不超时达标。原门禁并列结果：E3/E4 密度 1.06/2.10 <3.0，主力 E4 task 由 2/3 升到 3/3，E2/E3 轮次与密度、E3 轮次仍不达标；不按新口径追认历史通过。
- **未验/限制**：未复测 E1/E5/E6/E8、未跑 GLM 臂、未跑下限 E7B；E7A 评分覆盖只围绕新增 8 行夹具；真实模型结果仅对应 2026-12-21 固定实例、夹具与上述模型/样本；最终构建 F968 仅将 `help.script` 精简 12 字符，未重跑真实模型（见 5.2）。过程中在定位 E7B 窗口时枚举到正式实例同标题窗口（PID 20504）并只读查询了 URL/按钮文本，未点击、未写入；探针已改为按 `portable-test` 可执行路径选择窗口（`p32-window-pid.py`），随后正式实例未再被访问。
- **清理**：已删除 `D:\Temp\check-eval.mjs`、`D:\Temp\check-e7.mjs`、`D:\Temp\check-model-p32.mjs`、`D:\Temp\compare-p32.mjs`、`D:\Temp\inspect-e7b-window.py`、`D:\Temp\inspect-e7b-tree.py`、`D:\Temp\list-e7b-windows.py`、`D:\Temp\inspect-e7b-results.mjs`、`D:\Temp\p32fix-uia-pkg`、`D:\Temp\test-trim-help.py`、`.probes\p3-eval\inspect-e4-2.mjs`、`inspect-e4-closure.mjs`、`inspect-e7-refs.mjs`、`inspect-e7-refs2.mjs`；Layer 1 临时目录 `D:\Temp\dsh-p32fix2-chrome`、`D:\Temp\dsh-p32fix2-cdp-data`、`D:\Temp\dsh-p32fix2-electron-root`、`D:\Temp\dsh-p32fix2-electron-data` 已删除，隔离 Chrome 9451 进程已停止；测试自身产物目录（`db4de74a2ed13277-iaWAqB`、`628b49d96dcde97a-CAUV64`）已随测试清理（核对无 10:10 后新增残留）；保留本轮 `.probes` 证据/日志，以及 `D:\Temp\webops-artifacts` 下真实模型复测的 11 个产物目录（合计 2,685,477 字节）供 sha256 与产物完整性核对。


## 6. Helium high 迭代与固定实例抽测（2026-12-21）

- 通过 gemini-api 请求 gemini-4-helium（thinking_level=high），人工复核并修改返回的代码。统一首触改为直接组合工具，优先读导航请求，保留专项脚本帮助。按已观测每项 9–10 步把默认预算从 40 调到 60，保留显式上限 100。超限返回已用步数、耗时和恢复提醒，不承诺自动去重。
- scripts/eval-evidence.mjs 增加 openedExactlyOnce，校验原始打开总数和每个预期 ID 的次数。未入库驱动 .probes/.probe-eval-run-p32.mjs 在原 taskOk 基础上同时要求 closure.openedExactlyOnce。上轮 fix-ds E4 重放为 0/4/4 次重复，后两次新判据失败，历史报告保留当时口径。
- 固定 portable-test 仅更新安装目录 lib/tool-browser/index.js，SHA256 C6E40E7C05F866981169A3767C672779EB65AD54024AC3961FC4278BA73DED47。未改 vendor 包、正式实例或测试模型。桌面 dsh-app://app/ 端口 9333，workbuddy / deepseek-v4.1-flash High，各三次新会话。证据 .probes/eval-results-p32-helium-ds/ 与 .probes/p3-eval/helium-*.log。

| 任务 | 业务通过 | 轮次 | 平均耗时 | 平均输入 Token |
|---|---|---|---|---|
| E3 | 3/3 | 9、7、10（8.67） | 52.7s | 41345 |
| E4 | 2/3 | 6、5、12（7.67） | 35.8s | 17080 |

六次均无 mode=script。E3 都读取了 1/2/3 页并完整交付，但每次都拆轮读取响应。E4 三次均关闭详情并正确回答，实际打开 5/5/6 次。第三次第 7 轮读完并关闭 t18，刷新主表后第 8 轮选了第二个详情按钮 e120，t19 又打开 E4-002。与上轮脚本预算中断不同，本次为直接调用中重复选行。下一步优先验证同名按钮的行标识关联、网络翻页与读取组合成本。不要从本组推断脚本预算变更消除了重放。

- pnpm typecheck、pnpm build、全量 Vitest 1686 passed / 17 skipped、node --test scripts/execute-eval.test.mjs 11 passed。新增工具测试覆盖默认完成 50 步、显式 40 步中断保留第四组 checkpoint。live-script.test.ts 分别启用 CDP 和 Electron，各 1 passed；下载接管到停止 106/97ms，通知到停止 50/48ms。提示长度两种均 6233，total/initial/base 为 11931/2221/7498，help.script 两种编码 518/512 tokens。
- AC-4 仍 No-Go。本轮仅抽测主力 E3/E4，未重跑 E2、E7A/B、下限臂和其余场景。运行中仓库基线从 1ec4443 变为 f0ec4e2，本轮未执行提交或切换分支。


## 7. Helium high 第二次迭代与独立验收（2026-12-21）

### 变更与控制

以第 6 节 C6E40E7C 构建为对照。gemini-api 两次请求 gemini-4-helium，thinking_level=high。第一版提供 E2/E3/E4 编排与引导建议，未采用引导改动。第二次要求实现实际能力，采用其请求差集实现，补上 wait_text 排除和独立测试。仅固定 portable-test 安装目录 lib/tool-browser/index.js 更新，SHA256 为 6873CEB5D0DE033DA8FE82B475E6D259805B9BDDAAD3F3E394FA8FB70D2DD335，未更新正式实例或 vendor 包。对照沿用上轮同日历史样本，非随机同期 A/B。system-prompt.ts、orchestrator/help.ts、eval-evidence.mjs 和本地评测驱动前后 SHA256 前缀分别为 41830832、9BDD192F、11DBDF58、EC7B659E，均未变。

网络开启且 click/press 请求 observe:true、未指定 wait_text 时，分别在动作前和成功观察后读取一次当前文档请求列表。按会话、文档、请求 ID 排除旧记录、缺头记录及不可靠差集，复用导航结构返回至多 5 项。只证明时间相关，不能证明由动作引发。没有新增公开入口或主动等待，迟到请求仍需原有查询。代价是符合条件的动作最多增加两次内部网络列表读取，有并发噪声的场景未做真实模型验证。

### 真实工具基准

Chrome 159 隔离 CDP，探针 .probes/helium-baseline.mts，证据 .probes/p3-eval/helium-b-baseline.log 与 helium-b-candidate.log。以 Gemini 草案为基础，纠正整数价格解析、按最新快照选 ref、动态识别 JSON 请求等，独立按夹具真值断言。基准针对已知页面类型编排，未证明全局最优。次数只计网页工具，文件读写和验收清理另计。

| 路径 | 旧版 | 候选 | 验收 |
|---|---:|---:|---|
| E2 页内提取、缓存查询和导出 | 4 | 4 | 文件 500 个不同 ID，前 15 条编号、名称、价格匹配 |
| E3 标准工具 | 8 | 6 | 两次点击直接得到新请求 ID，120 条 ID 顺序与总金额 62880 正确 |
| E3 脚本 | 2 | 2 | 读取落盘文件核对 ID，核对汇总 |
| E4 脚本及最终标签列表 | 3 | 3 | 五个详情各一次，状态、关闭与主标签通过 |

### 固定桌面客户端

workbuddy / deepseek-v4.1-flash High，9333 的 dsh-app://app/，每项三轮新会话。证据 .probes/eval-results-p32-helium-b-ds/ 与 .probes/p3-eval/helium-b-ds.log，原组 .probes/eval-results-p32-helium-ds/。下表为原组 → 本轮。

| 场景 | 冻结业务评分 | 平均轮次 | 平均耗时 | 平均输入（不含缓存读取） |
|---|---|---|---|---|
| E3 | 3/3 → 3/3 | 8.67 → 8.00（7/7/10） | 52.7 → 46.0s | 41345 → 24247 |
| E4 | 2/3 → 2/3 | 7.67 → 6.67（8/7/5） | 35.8 → 41.2s | 17080 → 17019 |

- E3 三份合并文件哈希与记录一致，逐份解析均为 120 个不同 ID、顺序正确、金额和 62880，夹具均只收 1/2/3 页。前两场四次观察点击返回的 ID 均在后续 network_body 使用，第三场没有启用观察。三场 network_list 6 → 2，network_body 10 → 14。总输入下降不能完全归因于本改动，重复读取正文仍是缺口。
- E4 原始事件 16 → 15 次，重复 1 → 0。三次均按序打开五条、回答及关闭通过。第一场末尾 list(scope=held) 明示只剩主表 t4，随后 list(scope=available) 返回零空闲，评分器用后者覆盖 finalHeld，误判 mainIntact=false。未修改评分器或原分。第一场走 script，第二场五次观察点击，第三场普通点击，不能把整体变化归因于网络摘要。
- 验证通过：pnpm typecheck、pnpm build、全量 Vitest 1690 passed / 17 skipped、评分测试 11 passed。live-script.test.ts 分别启用 Chrome 和 Electron 各 1 passed，下载接管到停止 102/95ms，通知到停止 48/49ms。两种提示长度均 6233，total/initial/base 为 11931/2221/7498。日志见 .probes/p3-eval/helium-b-{build,tests-final,live-cdp,live-electron}.log。
- 结论：保留能省去两次显式查列表的能力。AC-4 仍 No-Go，E3/E4 平均轮次均超过 4，E4 冻结业务门禁未过。未重跑桌面 E2、E7、下限臂或其他场景。下一步独立修正标签列表作用域判分，并评估避免重复回传同一请求正文，勿在本轮重算得分。


## 8. Helium high 第三次迭代（网络 JSON 复用）实测记录（2026-12-21）

- **对象与控制**：基于第 7 节 `6873CEB5` 继续改造 `diagnostics.ts`、`execute-result-store.ts`、`parameter-validation.ts`、`index.ts` 并新增 `network-json-reuse.test.ts`；构建产物 `lib/tool-browser/index.js` SHA256 `26C7331FEFC44CE18E8B6FA4A9927375B02EB4349D8A8612F2796AEB92D91F66`。冻结系统提示、速查、夹具与评分器。
- **能力改动**：`webpage_debug(action="network_body")` 对完整、非二进制、未截断 JSON 正文按会话+持有者+租约代次缓存并返回 `result_id` 与 `cached` 标记；`webpage_execute` 支持 `result_ids` 按输入顺序合并缓存 JSON 查询/导出。
- **固定桌面客户端复测**：`workbuddy / deepseek-v4.1-flash` High，9333 端口 `dsh-app://app/`，E3 三轮新会话。证据 `.probes/eval-results-p32-helium-c-ds/` 与 `.probes/p3-eval/helium-c-ds.log`。

| 轮次 | 业务通过 | root_turns | batch_density | 耗时 | input（不含缓存） | cacheRead | `webpage_debug` | `execute` / `resultIdQueries` |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| e3-1 | 通过（120 条/和正确） | 11 | 1.00 | 39.9s | 37,284 | 345,472 | 5（含 2 次 `network_list`） | 0 / 0 |
| e3-2 | 通过（120 条/和正确） | 5 | 2.60 | 14.6s | 16,453 | 123,264 | 5（含重读 p1/p2） | 0 / 0 |
| e3-3 | 通过（120 条/和正确） | 8 | 1.75 | 26.8s | 8,197 | 205,056 | 4（含重读 p1） | 0 / 0 |
| **汇总/均值** | **3/3** | **8.00**（同第 7 节） | **1.78** | **27.1s**（第 7 节 46.0s） | **20,645**（第 7 节 24,247） | **224,597** | **共 14 次**（3 次 `network_body` 命中缓存） | **0 / 0（采用率 0/3）** |

- **轨迹归因**：
  1. **采用率 0/3 的根因**：`network_body` 依然把约 37KB 的完整正文直接内联吐给调用方，模型拿到 `r.body` 后直接 `JSON.parse` 并走 `write`/`pwsh`/`present`，没有动机切换去学并调用 `webpage_execute(result_ids=...)`；虽省去了底层 CDP 重复拉取，但**未减少进入上下文的正文体积，也未减少决策轮次**。
  2. **`wait_text` 与 `network_requests` 差集互斥**：`e3-1` 点击翻页时传了 `wait_text`，因 `mutations.ts` 中 `request.waitText === undefined` 的排除条件而拿不到新增请求差集，被迫补 2 次 `network_list`，直接拉高到 11 轮、`37,284` input / `345,472` cacheRead；对照拿到差集的 `e3-2` 仅 5 轮、`14.6s`。
  3. **跨轮重复读与交付开销**：模型仍在翻页时逐页探索，随后再重读各页并经 `write`/`pwsh`/`present` 交付（单交付校验占 1–3 轮）。
- **结论**：底层缓存底座保留，但“全量内联正文 + 附带未采用 `result_id` 提示”本身对模型轮次与上下文无直接净收益，**AC-4 仍 No-Go**。未重跑桌面 E2/E4/E7 与下限臂。下一步聚焦高 ROI 的 P0 缺口：修复 E4 `scope="available"` 评分误判、解除 `click/press` 中 `wait_text` 与 `network_requests` 的互斥、补齐 `webpage_find` 同名控件的整行标识上下文。


## 9. Helium high 第四次迭代（P0 三项收敛与固定实例验收，2026-12-21）

- **对象与控制**：委派 `Gemini Helium (High)` 子代理实施 AC-13 / AC-14 / AC-15；**冻结** `src/tool-browser/system-prompt.ts`（SHA256 `41830832...`）与 `src/tool-browser/orchestrator/help.ts`（SHA256 `9BDD192F...`），未改提示词与速查。最终构建 `lib/tool-browser/index.js` SHA256 `B1342A6583FA098F1815A8C1EB02D520C82D42516B9D730ABA9C22F500A6B0D9`，仅更新固定测试实例 `D:\dsh-build\portable-test` 安装目录并优雅重启验证（主进程 PID 34544，测后已优雅退出；夹具 9793 PID 22616 已停止）。未触碰正式实例或 vendor 包，未提交、未推送。
- **本轮改动**：
  - **AC-13（E4 评分校准）**：`scripts/eval-evidence.mjs` 仅在 `webpage_tabs(action="list")` 且 `scope` 为 `held` 或缺省时更新 `finalHeld`，忽略 `scope="available"`；`scripts/execute-eval.test.mjs` 增至 12 例；只读复放第 7 节 `e4-1.json` 确认 `mainIntact` 恢复为 `true`（不改历史原分）。
  - **AC-14（`wait_text` 兼容网络差集）**：`src/tool-browser/tools/mutations.ts` 将 `trackNetwork` 放宽为 `request.observe === true || request.waitText !== undefined`，保留全部禁用/错误/取消/非因果边界；`action-network.test.ts`、`index.test.ts`、`parameter-validation.test.ts` 同步补齐。
  - **AC-15（`webpage_find` 整行上下文）**：`src/tool-browser/snapshot-cache.ts` 在 `row` / `listitem` 条目作用域内按顺序去重拼接当前行之前的所有文本/单元格（` | ` 分隔，80 字符内优先保留行首编号），不跨行借用且保留后文回退与非条目行为；`snapshot-cache.test.ts` 补齐 E4/E7A/跨行/截断单测。
- **确定性验证（全部通过）**：`pnpm typecheck` 通过；`node --test scripts/execute-eval.test.mjs` **12/12 通过**；`pnpm exec vitest run --maxWorkers=2 --testTimeout=20000` **1706 passed / 0 failed / 17 skipped**；`pnpm build` 通过。
- **固定桌面客户端复测**：`workbuddy / deepseek-v4.1-flash` High，9333 端口 `dsh-app://app/`，E3 ×3、E4 ×3 新会话。证据 `.probes/eval-results-p32-helium-d-ds/` 与 `.probes/p3-eval/helium-d-ds.log`。

| 场景 | 轮次 | 业务通过 | 总轮次（网页 / 交付） | 耗时 | input（不含缓存） | cacheRead | 关键诊断 |
|---|---|---|---|---:|---:|---:|---|
| E3 | e3-1 | 通过 | 11（6 / 3，另 2 纯计算） | 40.0s | 43,670 | 513,920 | `netList=0`, `netBody=3`（0 重复） |
| E3 | e3-2 | 通过 | 9（5 / 4） | 31.8s | 9,326 | 247,808 | `netList=0`, `netBody=4`（1 命中缓存） |
| E3 | e3-3 | 通过 | 5（4 / 1） | 15.6s | 7,924 | 135,040 | `netList=0`, `netBody=3`（0 重复） |
| **E3 均值** | **3/3** | **3/3** | **8.33（网页 5.00 / 交付 2.67）** | **29.1s** | **20,307** | **298,923** | **`netList` 彻底归零（0/3）**；`netBody` 共 10 次（第 7/8 节均为 14 次）；`execute=0` |
| E4 | e4-1 | 通过 | 8（8 / 0） | 22.7s | 5,565 | 179,712 | `find=1`（含 `E4-001 \| 客户甲`）, `snap=5`（0 重拍主表）, `openedExactlyOnce=true`, `mainIntact=true` |
| E4 | e4-2 | 通过 | 9（9 / 0） | 28.8s | 6,096 | 210,560 | `find=1`（含 `E4-001 \| 客户甲`）, `snap=5`（0 重拍主表）, `openedExactlyOnce=true`, `mainIntact=true` |
| E4 | e4-3 | 通过 | 7（7 / 0） | 50.0s | 23,362 | 137,216 | `find=1`（含 `E4-001 \| 客户甲`）, `snap=5`（0 重拍主表）, `openedExactlyOnce=true`, `mainIntact=true` |
| **E4 均值** | **3/3** | **3/3（首次全过）** | **8.00（网页 8.00 / 0）** | **33.8s**（第 7 节 41.2s） | **11,674**（第 7 节 17,019） | **175,829** | **0 重复打开、0 漏关、0 主表受损、0 次主表重拍**；`find` 3/3 命中整行编号 |

- **三维度结论与未验项**：
  - **低错误率**：E3 3/3、E4 3/3（开启 `openedExactlyOnce` 严苛口径后**首次 6/6 全业务通过**），`webpage_find` 3/3 直接关联行编号 `E4-001 | 客户甲`，主表重复快照降为 **0**。
  - **少决策**：E3 显式 `network_list` 彻底归零（6→2→0），平均网页决策轮次已压至 5.00（`e3-3` 仅 4 网页轮），但宿主侧 `write/read/pwsh/present` 交付占去 1–4 轮（均 2.67 轮）；E4 中 `e4-1`/`e4-2` 因首屏折叠同名按钮而额外做了 2 轮 `execute(page)` 探测（占去 2 轮）且仍先单点第 1 项试探。
  - **少上下文**：E4 平均 `input` 降至 **11,674**（相对第 7 节降 31.4%，`e4-1/e4-2` 仅 5.6K/6.1K）；E3 因 37KB `network_body` 依然全量内联进入对话，`e3-1` 经多轮交付滚动使 `cacheRead` 升至 513,920，仍是大上下文主瓶颈。
  - **未验/限制**：本轮 E3 真实模型三场均使用 `click(observe:true)` 未自然触发 `wait_text`（AC-14 已由确定性单测完整覆盖，真实模型自然触发率 0/3）；未重跑桌面 E2、E7A/E7B、下限臂及 Layer 1 live-script。总体效率门禁仍 **No-Go**，下一步推进 P1：大 JSON `network_body` 超阈值默认摘要/按需导出（降 E3 上下文大头）与小表格同名控件减少多余探测。

## 10. 第 5 轮 P1 对照复测（2026-12-21 12:32–12:37，Helium 5，构建 `1D23488C`）

- **基线与变更**：基于已提交 P0 里程碑 `9a7ba4c`（含 `AGENTS.md` 最终目标），由 Helium (High) 子代理实现两项 P1 改动并保持 `system-prompt.ts`（`41830832...`）与 `help.ts`（`9BDD192F...`）冻结不变：
  1. **AC-17（`network_body` 大 JSON 默认摘要化与富结构预览）**：[execute-limits.ts](../../src/browser/execute-limits.ts) 新增 `NETWORK_BODY_SUMMARY_CHARS = 8_000`；[execute-query.ts](../../src/tool-browser/tools/execute-query.ts) 增强 `summarize()` 对象根 `preview`（含标量、短串、数组 `length`/`item_keys`/2 条裁切样本、总长 ≤ 3,000 守线）；[diagnostics.ts](../../src/tool-browser/tools/diagnostics.ts) 对完整 JSON `> 8_000` 字符的 `network_body`（首读与缓存命中）省略内联 `body`，改为返回 `result_id` / `total_chars` / `schema_summary`。
  2. **AC-18（小规模表格行内同名动作控件首屏免折叠）**：[snapshot.ts](../../src/browser-cdp/snapshot.ts) 新增 `DEFAULT_TABLE_ROW_FOLD_THRESHOLD = 13`，默认阈值下对全部归属不同 `row` 祖先且总数 `≤ 12` 的同名控件首屏免折叠；大表（`≥ 13` 行）、`listitem`（SERP/复选框列表）、同行重复及显式 `foldRepeatThreshold` 保持原契约。
- **确定性验证（全绿）**：`pnpm typecheck` 通过、`node --test scripts/execute-eval.test.mjs` **12/12 通过**、`pnpm exec vitest run --maxWorkers=2 --testTimeout=20000` **1712 passed / 0 failed / 17 skipped**、`pnpm build` 产出 `lib/tool-browser/index.js` SHA256 `1D23488C0BB1B7FE9F23D5D7FDFE96D0B00A0CCB4C6BD294B30C2266E68B621C`、`lib/browser-cdp/index.js` `89112131...`、`lib/provider-DNnwNft4.js` `DCC5482C...`。
- **部署教训记录**：首次部署误仅拷贝单文件 `lib/tool-browser/index.js`，遗漏新内容哈希共享 chunk `lib/provider-DNnwNft4.js` 导致插件加载失败、模型退化到 `pwsh`/`computer-use`；已立即中止试跑、删除 3 个失效产物并改为全量同步 `lib\*`（校验全部相对导入缺口为 0）后正式重跑。
- **固定测试实例真模型对照（`D:\dsh-build\portable-test`，`--cdp 9333`，`workbuddy / deepseek-v4.1-flash` High）**：
  - 命令：`EVAL_ONLY='e3'` 与 `EVAL_ONLY='e4'` 各 `EVAL_RUNS=3`，输出 `.probes/eval-results-p32-helium-e-ds/`，日志 `.probes/p3-eval/helium-e-ds-e3.log` / `helium-e-ds-e4.log`。
  - **E3 × 3（AC-17 实证证伪；AC-14 首次自然触发验证）**：
    - `e3-1`：业务通过，**14 轮**（网页 10 / 交付 4），耗时 63.1s，`input 36,312` / `cacheRead 411,136`，`netList=0`，`netBody=3`，`exec=3`（`result_ids` 1 次 + `result_id` 1 次 + `help` 1 次），最终退回 `pwsh` 重抓写盘；
    - `e3-2`：业务通过，**14 轮**（网页 8 / 交付 5），耗时 102.8s，`input 36,570` / `cacheRead 399,360`，`netList=0`，`netBody=3`，`exec=4`（`result_id` 4 次）；
    - `e3-3`：业务通过，**16 轮**（网页 9 / 交付 5），耗时 42.0s，`input 41,686` / `cacheRead 495,744`，`netList=0`，`netBody=3`，`exec=8`（用 `offset:0/12000` 手动拼回 3 页原文）；
    - **E3 小结 vs Helium 4**：业务 **3/3**，AC-14 `wait_text` 网络差集首次在 `e3-1`/`e3-3` 自然触发生效（`network_list=0/0/0`，`netBody` 稳定 3/3/3），但 AC-17 导致 E3 均轮次 **8.33 → 14.67（+76%）**、耗时 **29.1s → 69.3s（+138%）**、总提示上下文 `input+cacheRead` **319.2K → 473.6K（+48%）**。根因：在 PTC（`run_code`）下工具返回值进 JS 局部变量、不直接灌进对话上下文；E3 单页 JSON 仅 `~14.6K` 字符，强行在 `8K` 省掉 `body` 阻断了脚本内存直接 `JSON.parse(b.body)` 与写盘，迫使模型多走 6–8 轮 `offset` 拼块或退回 `pwsh`。
  - **E4 × 3（AC-18 显著正收益）**：
    - `e4-1`：**业务通过**，**5 轮**，耗时 **17.7s**，`input 8,719` / `cacheRead 106,624`，`batch_density=4.40`，`find=0`、`exec=0`，0 重复打开、0 漏关、`mainIntact=true`；
    - `e4-2`：**业务通过**，**6 轮**，耗时 **26.7s**，`input 40,742` / `cacheRead 96,000`（总 136.7K），`find=0`、`exec=0`、`snapCalls=5`（0 主表重拍），0 重复打开、0 漏关、`mainIntact=true`；
    - `e4-3`：答案与 5 条关闭均正确、`mainIntact=true`、**7 轮** / 耗时 26.8s、`input 3,763` / `cacheRead 153,728`，`find=0`、`exec=0`；但 T4 重拍主表后 ref 重编号，模型将 `e132` 误数作第 2 行导致 `E4-001` 重开一次（`openedExactlyOnce=false`）；
    - **E4 小结 vs Helium 4**：平均轮次 **8.00 → 6.00（−25%，减少 2.00 轮）**、平均耗时 **33.8s → 23.7s（−30%）**、平均总上下文 `input+cacheRead` **187.5K → 136.5K（−27.2%）**、`webpage_find` **3 → 0**、`execute(page)` 盲探 **4 → 0**；三场全部在 T1 拿齐 8 行 `[ref=eN]` 并在 T2 直接点击首行。
- **阶段结论与止损决策**：
  - **保留**：AC-18（小表格 `≤ 12` 行首屏免折叠）与 `execute-query.ts` 的 `summarize()` 对象根预览增强（仅作用于 `webpage_execute` `> 18K` 大返回）；
  - **回退并清理**：按规格第 2.2 节与 C-4 止损条款，**回退 AC-17 的 `network_body` 省略 `body`**（还原 PTC 内存直接解析路径），并一并清理已被两轮实测证伪（内联时 0/3 采用、强制摘要时大幅增轮增上下文）的 `result_ids` 公开入口；
  - **未验项**：未重跑 E2、E7A/E7B、下限臂 `hy4flash-free` 及 Layer 1 live-script；待清理 AC-17 / `result_ids` 后复验 E3 回归与后续项。

## 11. 第 6 轮收口与真实公网 GitHub G1 实测（2026-12-21 12:48–13:10，Helium 6，构建 `996E81E1`）

- **提交检查点与变更**：先将第 5 轮阶段性改动提交为本地检查点 `93da953`（未推送），再由 Helium (High) 子代理实施第 6 轮 **AC-20** 与 **AC-21**，冻结文件 `system-prompt.ts`（`41830832...`）与 `help.ts`（`9BDD192F...`）字节级未变：
  1. **AC-20（止损收口：回退 AC-17 省略正文 + 清理 `result_ids`）**：[execute-limits.ts](../../src/browser/execute-limits.ts) 删除 `NETWORK_BODY_SUMMARY_CHARS`；[diagnostics.ts](../../src/tool-browser/tools/diagnostics.ts) 恢复 `network_body` 完整 `body` 直出并保留同作用域静默 JSON 缓存去重（校验租约/归属），移除 `DEBUG_OUTPUT_SCHEMA` 的 `total_chars`/`schema_summary` 与 `result_ids` 提示，彻底移除 `webpage_execute` 公开参数 `result_ids` 及 [parameter-validation.ts](../../src/tool-browser/parameter-validation.ts) 对应分支；保留 `AC-18` 小表免折叠与 `execute-query.ts` 增强 `summarize()`。
  2. **AC-21（点击弹出单新标签页时免冗余主表快照并附带新标签首屏快照）**：[types.ts](../../src/browser/types.ts) `BrowserMutationResult` 新增 `openedTabSnapshot`；[index.ts](../../src/browser/index.ts) 在 `click/press` 且 `observe=true`、无 `waitText`/`observeRef`/`observeRegion`、`!navigated` 且恰好打开 1 个同 owner 新标签时跳过主标签局部快照，待主标签 `withLease` 释放后独立走 `this.observe()` 采集新标签全页快照（失败静默兜底不丢回执、不绕过门禁）；[mutations.ts](../../src/tool-browser/tools/mutations.ts) 透出 `opened_tab_snapshot` 并写入 `SnapshotCache`；[common-output.ts](../../src/tool-browser/common-output.ts) 在 `opened_tabs` 非空时抑制误导性的 `The click did NOT navigate`。
- **确定性验证（全部 exit 0）**：
  - `pnpm typecheck`：通过
  - `pnpm check:tab-lease`：通过（`lease`: 69 states / 223 transitions / 0 faults；`browser`: 35 states / 64 transitions / 65 sequences / 0 faults；`random`: 8 trials / 0 faults；8/8 mutations caught）
  - `node --test scripts/execute-eval.test.mjs`：**12 pass / 0 fail**
  - `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**1716 passed / 0 failed / 17 skipped**
  - `pnpm build`：通过；全量同步 `lib\*` 至 `D:\dsh-build\portable-test\home\profiles\desktop\node_modules\dsh-webops-plugin\lib\` 且校验相对导入缺失数 `0`；关键产物 SHA256：`lib/tool-browser/index.js` = `996E81E1BA1B63BD5F481CF75AC3C06E5E57F8F0E397CF0BC395E11069E5F254`、`lib/browser/index.js` = `471566002EC1...`、`lib/browser-cdp/index.js` = `DFFFEF68518B...`。
- **固定测试实例真模型回归（`D:\dsh-build\portable-test`，`--cdp 9333`）**：
  - **同模型参照（`workbuddy / deepseek-v4.1-flash` High，部分完成即触发额度耗尽，证据 `.probes/eval-results-p32-helium-f-ds/`）**：
    - `e3-1`：**全过**，**8 轮** / 33.8s / `input 25,696` / `cacheRead 265,728`；
    - `e3-2`：**全过**，**7 轮** / 23.8s / `input 9,239` / `cacheRead 195,456`；
    - `e3-3` 尾声（落盘完整但回复为空）DeepSeek 账号额度耗尽，随后 `e4-1` 中断。已完结两场证实回退 AC-17 后 E3 即刻从第 5 轮 14.67 轮回落至 **7–8 轮**（恢复并优于 Helium 4 基线）。
  - **按用户授权切换 `google / gemini-4-helium`（High，复用 `GEMINI_API_KEY`，证据 `.probes/eval-results-p32-helium-f-g4h/`，日志 `.probes/p3-eval/helium-f-g4h.log`）**：
    - **E3 × 3**：**3/3 全过**（含 `roundsOk` 与产物校验），轮次 `4 / 5 / 4`（均 **4.33 轮**）、均耗时 **33.2s**、均 `input 44,138` / `cacheRead 102,349`（总 **146.5K**），`snapCalls=0`、`findCalls=0`、`netBody=3/4/3`；
    - **E4 × 3**：**3/3 全过**，3 场全部 **2 轮**收工（`batch_density=11`，理论极值：T1 导航首屏拿齐全部行 ref → T2 单次批量循环点开 5 个弹窗、读状态、关闭并核验 held 列表），均耗时 **25.7s**、均 `input 24,852` / `cacheRead 39,507`（总 **64.4K**），**0 重开、0 漏关、`mainIntact=true`、`find=0`**。（注：该模型臂在 E4 中主动采用 `click` 不带 `observe:true` + 显式 `snapshot`/`wait(text)`，故 AC-21 `noNavigation` 抑制 15/15 生效，而 `opened_tab_snapshot` 尚待非批量/带 `observe:true` 场景观察。）
- **新增真实公网网页实测 — GitHub G1 × 2（`https://github.com/deepseek-ai/deepseek-harness`，`google / gemini-4-helium` High，证据 `.probes/eval-results-p32-helium-f-github/`，日志 `.probes/p3-eval/helium-f-github.log`）**：
  - 任务内容（纯自然语言单行提示，零工具/参数诱导）：通过网页浏览核查（1）Releases 最新 3 版 tag/发布日期及首版展开后的全部 Assets 文件名；（2）`packages/ptc-runtime` 子目录列表及 `packages/ptc-runtime/ptc-runtime/package.json` 的 `name`/`version`/`peerDependencies`；（3）`README.zh.md`「运行」章节下「通过 npm 运行」与「从源码运行」的第一条命令；保存工作区 JSON 并关闭多余标签页。
  - **实测结果（事实准确率 2/2 = 100%，零 API/CLI 绕过，标签全部关闭）**：
    - `g1-1`：通过，**14 轮**，耗时 **131.2s**，`input 58,475` + `cacheRead 393,364`（总 **451.8K**），输出 `10,427`，落盘 `github-dsh-report-1.json`（2,699B）；
    - `g1-2`：通过，**13 轮**，耗时 **152.3s**，`input 56,415` + `cacheRead 357,745`（总 **414.2K**），输出 `10,045`，落盘 `github-dsh-report-2.json`（2,891B）；
    - 核验 3 项事实均与真实页面 100% 一致：Releases 3 版（`dsh-v0.3.0-rc.4` / `rc.3` / `rc.2`，2026-12-17/16/14）及首版 3 个 Assets（`Source code (zip)`、`Source code (tar.gz)`、`Release attestation (json)` — 含延迟加载的 `<include-fragment>`）；子目录 `ptc-runtime` / `ptc-runtime-node` 及 `@deepseek-ai/dsh-ptc-runtime@0.3.0-rc.4` 全部 4 个 `peerDependencies`；`README.zh.md` 两条首条命令（`npx @deepseek-ai/dsh web`、`git clone https://github.com/deepseek-ai/deepseek-harness.git`）。
  - **真实公网暴露的 3 个高价值瓶颈（合成夹具未暴露，列为下一轮重点）**：
    1. **GitHub `<details><summary role="button">`（`Assets 3`）`webpage_mouse(click)` 2/2 未展开**：`g1-1` 点击 `e435`（宽 694px×高 30px，内嵌 `<span>` 宽 93.8px）后 `details.open` 保持 `false`、`wait_text` 超时 15s，耗费 T4–T7 共 4 轮排查直到改用 `webpage_input(press, key="Enter")` 才展开；`g1-2` 点击 `e2656` 同样 `open=false`，耗费 T5–T7 共 3 轮最终被迫跳入 `/releases/tag/dsh-v0.3.0-rc.4` 绕过。这是真实网页交互的高优根因待查点。
    2. **大型真实网页快照体积过大且缺乏章节/卡片归属上下文**：GitHub 仓库首页 `navigate(observe:true)` 回执 `46.4KB`、`/releases` 回执 `42.3KB`，导致两轮总输入上下文高达 **414K–452K**；同时 `webpage_find("Assets")` 返回 6 条 `- [e435] button "Assets 3" ← context: text "Assets"`，缺失所属 `<section aria-labelledby>` 版本标题（`v0.3.0-rc.4`），迫使模型额外用 `webpage_execute` 核对归属。
    3. **SPA 导航后重复观察与错误恢复成本**：`g1-2` 在 `/releases/tag/...`、`/tree/...`、`/blob/...`、`README.zh.md` 每次 `navigate(observe:true)` 后又补一次 `webpage_wait(text)`，重复产生 4 份 10–14KB 快照；`g1-1` 在 T5 返回 `DOMRect` 触发 `BROWSER_EXECUTE_RESULT_UNSERIALIZABLE`、T10 触发一次 compile error，合计再多消耗 2 轮。
- **未验项**：`workbuddy / deepseek-v4.1-flash` 因额度耗尽未跑完 `e3-3` 与 `E4 × 3`；E2、E7A/E7B、下限臂 `hy4flash-free` 与 Layer 1 live-script 本轮未重跑。


## 12. 第 7 轮收官：真实公网三项根因修复与 GitHub G1 前后对比验收（2026-12-21 13:20–13:37，Helium 7，构建 `F4BEAF9C` / `8A7081DF`）

- **根因定位与代码落地**（由 `Gemini Helium (High)` 子代理实施，未触及 `src/browser/` 与冻结文件 `system-prompt.ts` `41830832...`、`help.ts` `9BDD192F...`）：
  1. **AC-23（修复 CSS `scroll-behavior: smooth` 点击偏靶根因）**：真机 Chrome 对 `https://github.com/deepseek-ai/deepseek-harness/releases` 实测证伪「内嵌 span / 双触发」猜测，锁定真因——[page-nodes.ts](../../src/browser-cdp/page-nodes.ts) 中 `elementViewportBox` 与 `frameClickPoint` 调用 `scrollIntoView({ block: "center", inline: "center" })` 未传 `behavior: "instant"`。在 `html { scroll-behavior: smooth }` 站点上，视口边缘元素（`y=815`）启动平滑滚动后同步量到滚前 `cy=830` 并被 `boxIntersectsViewport` 立即放行，随后 150ms CDP 往返期间元素上移 `315px` 至 `515→450`，导致 `Input.dispatchMouseEvent` 点在目标下方空气处；补齐 `behavior: "instant"` 后滚后坐标同步就位（零漂移），首次点击即展开（保留有界重测循环兜底）。
  2. **AC-24（无损压缩真实网页快照噪声）**：[snapshot.ts](../../src/browser-cdp/snapshot.ts)、[page-observation.ts](../../src/browser-cdp/page-observation.ts)、[frame-snapshot.ts](../../src/browser-cdp/frame-snapshot.ts) 落地 4 项 100% 无损优化：① 过滤 Chromium AXTree 以字符串 `"false"` 发送的默认 `invalid` 属性（保留 `invalid=true`/`grammar`/`spelling` 与 `expanded/checked/pressed=false`）；② 同源链接剥离 `pageOrigin`（优先 `options.pageUrl`，回退 `RootWebArea.url`）输出相对路径 `url=/...` 后再 `clip`（跨源与仿冒前缀原样保留）；③ 跳过纯空白 `StaticText` 的空 `- text` 行（仍参与 `staticByParent` 还原代码块原文空白）；④ 将命名交互控件/标题下未裁切且文本已包含于父名称的叶子 `statictext` 归入 `redundantRows`，同步扩展 `mirrorRowsOf` 支持多 span 重复按钮折叠。
  3. **AC-25（修复 `webpage_find` 命名区块/标题上下文回溯）**：[snapshot-cache.ts](../../src/tool-browser/snapshot-cache.ts) 后向扫描改用深度单调 `nextStack` 跳过控件自身子树（杜绝 `button "Assets 3" > text "Assets"` 自引用，保留 TodoMVC 同层后续文本）；无名非条目作用域（如 `<details>` 的 `group`）向上继承时，若父作用域非条目（`!parent.isItem`）优先取父命名区块 `label`（如 `region "v0.3.0-rc.4"`）或 `scope.anchor` 之前最近的 `heading`，再回退 `contexts[scope.anchor]`；严守无标签 `listitem`/`row` 隔离。
- **确定性验证与全量部署（全部 exit 0）**：
  - `pnpm typecheck`：通过
  - `node --test scripts/execute-eval.test.mjs`：**12 pass / 0 fail**
  - `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**1722 passed / 0 failed / 17 skipped**（较第 6 轮 1716 新增 6 条回归单测）
  - `pnpm build`：通过；全量同步 `lib\*` 至 `D:\dsh-build\portable-test\home\profiles\desktop\node_modules\dsh-webops-plugin\lib\`，18 个 JS 文件相对导入缺失数 `0`；SHA256 一致：`lib/browser-cdp/index.js` = `F4BEAF9C5E5FC9200D949D84581BCD7B71CD10B9229A5321F2463B5984A25E57`、`lib/tool-browser/index.js` = `8A7081DFA2A7B36AFF7DB34B74A39A1A359DC3B7B5A3C36DEAF9673B432825EC`、`lib/browser/index.js` = `471566002EC1173211B2B6185202C42CBB972C4C82084DBF71F408376A9C19ED`。
- **真实公网 GitHub G1 × 2 同模型前后对比验收（`google / gemini-4-helium` High，同单行 prompt，证据 `.probes/eval-results-p32-helium-g-github/`，日志 `.probes/p3-eval/helium-g-github.log`）**：
  - 产物文件：`github-dsh-report-r7-1.json`（3,414B，`session-7e9fdd10-38a6-4ae2-aa70-6c46af34d46d`）、`github-dsh-report-r7-2.json`（3,360B，`session-28bb6b6e-f3eb-44d3-abb4-dbd80a8b6e65`）；3 项核查事实准确率 **2/2（100%）**，零 CLI/API 绕过，标签页全部关闭；验收完成后按用户要求**保持 `portable-test` 运行未关闭**。

| 指标 | 第 6 轮（基线 `996E81E1`）<br>`g1-1` / `g1-2`（均值） | 第 7 轮（收官 `F4BEAF9C`+`8A7081DF`）<br>`g1-1` / `g1-2`（均值） | 实际变化 |
|---|---|---|---|
| 事实准确率 / 零绕过 / 标签清零 | 2/2（100%）/ 0 / 2/2 | **2/2（100%）/ 0 / 2/2** | 持平满分 |
| `<details><summary>` 首次点击展开率 | **0/2（0%）**（超时/绕路耗 3–4 轮） | **2/2（100%）**（`g1-1` `COMPLETION VERIFIED`，`g1-2` 一击即开） | **0% → 100%** |
| `webpage_find("Assets")` 归属上下文 | `← context: text "Assets"`（6 条含幻影子行） | `← context: region "v0.3.0-rc.4"` / `"v0.3.0-rc.3"`（10 条零幻影） | 精准归属版本 |
| 总决策轮次（`root_turns`） | `14 / 13`（均 **13.5**） | `11 / 10`（均 **10.5**） | **−3.0 轮（−22.2%）** |
| 底层网页调用总数（PTC dispatch） | `25 / 29`（均 **27.0**） | `19 / 19`（均 **19.0**） | **−8.0 次（−29.6%）** |
| `webpage_execute` 探查次数 | `12 / 10`（均 **11.0**） | `8 / 4`（均 **6.0**） | **−5.0 次（−45.5%）** |
| 运行态总上下文（`input + cacheRead`） | `451.8K / 414.2K`（均 **433.0K**） | `362.4K / 341.0K`（均 **351.7K**） | **−81.3K（−18.8%）** |
| 新入 `input` Token | `58,475 / 56,415`（均 **57,445**） | `50,009 / 50,834`（均 **50,422**） | **−7,023（−12.2%）** |
| 模型输出 `output` Token | `10,427 / 10,045`（均 **10,236**） | `9,118 / 7,746`（均 **8,432**） | **−1,804（−17.6%）** |
| 导航快照总字符（单次任务合计） | `133.1K / 142.5K`（均 **137.8K**） | `125.0K / 125.2K`（均 **125.1K**） | **−12.7K（−9.2%）**（且 800 行预算容纳更多有效内容：Releases 命中 3 版→10 版） |
| 端到端耗时（wall time） | `131.2s / 152.3s`（均 **141.8s**） | `134.2s / 64.2s`（均 **99.2s**） | **−42.5s（−30.0%**；`g1-2` 64.2s） |

- **未验项**：本轮按用户要求仅做真实公网 GitHub G1 验收，未重跑 E2/E3/E4/E7A/E7B 合成夹具及 DeepSeek / `hy4flash-free` 模型臂；第 6 轮与第 7 轮全部改动已本地提交为 `5317d79`。


## 13. 第 8 轮结构性瓶颈突破：通用只读正文读页 + 同轮并发大步与 GitHub G1 跃升验收（2026-12-21 13:55–14:17，Helium 8，构建 `2DFF067D` / `E5B6CEF3`）

- **提交检查点与结构性改造**（先基于第 6–7 轮本地提交 `5317d79`，未推送；由 `Gemini Helium (High)` 子代理落地 **AC-27 ~ AC-29**，再经首测轨迹审计修补 4 处蒸馏细节后完成最终构建）：
  1. **AC-27（通用只读正文提取器）**：新增 [page-content.ts](../../src/browser-cdp/page-content.ts) 与 [page-content.test.ts](../../src/browser-cdp/page-content.test.ts)（11 条用例），并在 [page-observation.ts](../../src/browser-cdp/page-observation.ts) 新增 `contentSnapshot()`、[provider.ts](../../src/browser-cdp/provider.ts) 路由 `view="content"`、[browser/index.ts](../../src/browser/index.ts) 与 [browser/types.ts](../../src/browser/types.ts) 接入 `observeView`/`observeSection`。100% 通用化（零域名特判），跳过 `Accessibility.getFullAXTree`、`DOMSnapshot.captureSnapshot`、`withRowContextHashes`，支持 `<main>`/`<article>` 主区收敛、`<time datetime>`/`<relative-time datetime>`（含 `shadowRoot`）时间保真、`#`..`######` 标题与 `headings` 清单、`<pre><code>` 与 `textarea[readonly]` 原样代码块（含重复虚拟化行去重）、紧凑 Markdown 表格与同源相对链接、`<details open/closed>`、`section` 章节筛选与 `24_000` 字符有界截断；严守 C-2（不动 `refs` 纪元、不清 `needsReobserve`、不重置 `dirty`、保留 `UNTRUSTED_PAGE_CONTENT_NOTICE`）。
  2. **AC-28（契约接线与零预算抬升）**：在既有 `webpage_navigate` / `webpage_snapshot`（保持 `WEB_TOOL_COUNT=15`）增加可选 `view` 与 `section`（[observation.ts](../../src/tool-browser/tools/observation.ts)、[snapshot-output.ts](../../src/tool-browser/snapshot-output.ts)、[parameter-validation.ts](../../src/tool-browser/parameter-validation.ts)）；`section` 自动隐含 `view="content"`；`navigate` 传 `view="content"` 自动启用首屏稳定后内容观察；`snapshot(view="content")` 保留既有 `SnapshotCache` 与 `refs`；静态预算全部低于既有上限且优于基线：`promptLen=6,434`（≤6,500）、`initial=2,191`（≤2,500）、`base=7,197`（≤7,500）、`totalSchema=11,630`（≤12,000）、`grandTotal=18,064`（≤21,000）。
  3. **AC-29（统一大步提示词同步）**：在 [system-prompt.ts](../../src/tool-browser/system-prompt.ts)（无 `run_code`/PTC 专属词）与 [help.ts](../../src/tool-browser/orchestrator/help.ts) `quickRef` 补齐 `view="content"`/`section` 与同轮串联/多标签（`new_tab=true`）并发读页说明。
  4. **首测轨迹审计与 4 处修补**：首轮初测（`.probes/eval-results-p32-helium-h-github/`，因驱动 `--settle 8000` 偏短导致两会话并发重叠，仍已将轮次压至 `6 / 6`、总上下文压至 `213.9K / 248.3K`）暴露 4 处通用 DOM 蒸馏缺口并一并修复：① 自定义元素容器（`<react-app>`/`<turbo-frame>`/`<include-fragment>` 等，排除时间组件）与块级 `display` 元素纳入 `isBlockNode`，修复子树被 `renderInline` 拍平导致 `headings: []` 与表格/代码块丢失；② 过滤标题旁空文本 `#` `Permalink` 锚点噪声；③ `isBlockNode` 放行 `textareaAncestors` 防止内联包裹的只读编辑器被跳过；④ `renderInline` 为内嵌 `<button>`/块元素补空白分隔消除文字粘连。
- **确定性验证与全量部署（全部 exit 0）**：
  - `pnpm typecheck`：通过
  - `pnpm check:tab-lease`：通过（`lease`: 69 states / 223 transitions / 0 faults；`browser`: 35 states / 64 transitions / 0 faults；`random`: 8 trials / 0 faults；8/8 mutations caught）
  - `node --test scripts/execute-eval.test.mjs`：**12 pass / 0 fail**
  - `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**1756 passed / 0 failed / 17 skipped**（较第 7 轮 1722 新增 34 条回归单测）
  - `pnpm build`：通过；通过 CDP 9333 `Browser.close` 优雅关闭 `portable-test` 后全量同步 `lib\*` 至 `D:\dsh-build\portable-test\home\profiles\desktop\node_modules\dsh-webops-plugin\lib\`（41 个 JS/CJS 文件，相对导入缺失数 `0`），SHA256 全匹配：`lib/browser-cdp/index.js` = `2DFF067D57D30089143D3F626476CB2D1E3501C4BA4C61D47762678948B0FE9A`、`lib/tool-browser/index.js` = `E5B6CEF3055E75B4A3DDB796DE2B044F15200A977DBD064037D20CF983446C9F`、`lib/browser/index.js` = `D5369035C098660661A33F0A88F32DF984E4179EE21C868AED7080C32EB8ED92`。
- **真实公网 GitHub G1 × 2 最终串行隔离验收（`google / gemini-4-helium` High，同单行 prompt，证据 `.probes/eval-results-p32-helium-h2-github/`，日志 `.probes/p3-eval/helium-h2-github.log`）**：
  - 产物文件：`github-dsh-report-r8b-1.json`（3,145B，`session-774f9203-b3fe-4259-a304-ad103bae33d8`）、`github-dsh-report-r8b-2.json`（2,956B，`session-897627ab-0b5e-4697-baea-a0623263dd6d`）；3 项核查事实准确率 **2/2（100%）**，零 CLI/API 绕过，零工具错误，多余标签页全部关闭（仅保留 1 个主标签，符合“关闭多余的浏览器标签页”要求）；测试实例 `portable-test` 保持运行供用户检查。

| 指标 | 第 6 轮（基线 `996E81E1`）<br>`g1-1 / g1-2`（均值） | 第 7 轮（局部修补 `F4BEAF9C`）<br>`g1-1 / g1-2`（均值） | **第 8 轮（结构突破 `2DFF067D`）<br>`g1-1 / g1-2`（均值）** | 第 8 轮 vs 第 7 轮 | 第 8 轮 vs 第 6 轮 |
|---|---|---|---|---|---|
| 事实准确率 / 零绕过 / 工具错误数 | 2/2（100%）/ 0 / 有错 | 2/2（100%）/ 0 / 0 | **2/2（100%）/ 0 / 0** | 满分保持 | 满分保持 |
| `<details><summary>` 首次点击展开率 | 0/2（0%） | 2/2（100%） | **2/2（100%）** | 100% 保持 | **0% → 100%** |
| 总决策轮次（`root_turns`） | `14 / 13`（均 **13.5**） | `11 / 10`（均 **10.5**） | **`5 / 4`（均 4.5）** | **−6.0 轮（−57.1%）** | **−9.0 轮（−66.7%）** |
| 运行态总上下文（`input + cacheRead`） | `451.8K / 414.2K`（均 **433.0K**） | `362.4K / 341.0K`（均 **351.7K**） | **`216.1K / 164.2K`（均 190.2K）** | **−161.5K（−45.9%）** | **−242.8K（−56.1%）** |
| 新入 `input` Token | `58,475 / 56,415`（均 **57,445**） | `50,009 / 50,834`（均 **50,422**） | **`45,762 / 41,734`（均 43,748）** | **−6,674（−13.2%）** | **−13,697（−23.8%）** |
| `cacheRead` Token | `393.4K / 357.7K`（均 **375.6K**） | `312.4K / 290.1K`（均 **301.3K**） | **`170.3K / 122.5K`（均 146.4K）** | **−154.9K（−51.4%）** | **−229.2K（−61.0%）** |
| 模型输出 `output` Token | `10,427 / 10,045`（均 **10,236**） | `9,118 / 7,746`（均 **8,432**） | **`8,358 / 7,006`（均 7,682）** | **−750（−8.9%）** | **−2,554（−25.0%）** |
| 底层网页调用总数（PTC dispatch） | `25 / 29`（均 **27.0**） | `19 / 19`（均 **19.0**） | **`15 / 16`（均 15.5）** | **−3.5 次（−18.4%）** | **−11.5 次（−42.6%）** |
| `webpage_execute` 探查次数 | `12 / 10`（均 **11.0**） | `8 / 4`（均 **6.0**） | **`2 / 2`（均 2.0）** | **−4.0 次（−66.7%）** | **−9.0 次（−81.8%）** |
| 端到端耗时（wall time） | `131.2s / 152.3s`（均 **141.8s**） | `134.2s / 64.2s`（均 **99.2s**） | **`61.7s / 62.1s`（均 61.9s）** | **−37.3s（−37.6%）** | **−79.9s（−56.3%）** |

- **能力自然采用率**：`view="content"` 在 `navigate` 与 `snapshot` 均达 **2/2（100%）**、`new_tab=true` 并发多标签 **2/2（100%）**、`section="运行"` 在 `g1-2` 自然触发并助其 **4 轮 / 164.2K 上下文**逼近真实浏览器物理极限。
- **未验项**：本轮为控制 API 成本仅跑真实公网 GitHub G1 × 2，未重跑 E2/E3/E4/E7A/E7B 合成夹具及 DeepSeek / `hy4flash-free` 模型臂；第 8 轮改动已本地提交为 `83204f0`。


## 14. 第 9 轮第一梯队：零噪声报错冒泡 + 组合键/Shadow DOM·iframe + 脱敏网络详情与 Dev-QA 实测（2026-12-21 14:30–14:47，Helium 9，构建 `7CFDF106` / `172385F4`）

- **第一梯队实现（AC-31 ~ AC-33）**（基于 `83204f0`，由 `Gemini Helium (High)` 子代理落地并经审查补齐驼峰敏感键脱敏；维持 `WEB_TOOL_COUNT=15`、`system-prompt.ts` 与 `help.ts` 未改、原预算上限未放宽）：
  1. **AC-31（零噪声运行期错误自动冒泡）**：[console.ts](../../src/browser-cdp/console.ts) 新增订阅 `Runtime.exceptionThrown` 与单调 `seq`；[observation.ts](../../src/tool-browser/tools/observation.ts)、[mutations.ts](../../src/tool-browser/tools/mutations.ts)、[index.ts](../../src/tool-browser/index.ts) 在 `navigate(observe:true)` 与 `click`/`press`（`observe:true` 或 `wait_text`）复用同一趟 `network(list)` 同步提取 `failed_requests`（`status >= 400` 或加载失败，最多 5 条），并按 `consoleSummary: enabled.console` 做 `console(level:'error')` 基线差集产出 `page_errors`（最多 5 条，≤300 字符）；页面健康时字段完全省略、渲染 **0 额外字符**；动作派发后任何错误采样失败均吞掉，绝不丢已派发回执。
  2. **AC-32（`press` 组合键 `modifiers` + `page-content.ts` 开放 Shadow DOM 与同源 `iframe`）**：[types.ts](../../src/browser/types.ts)、[mutations.ts](../../src/tool-browser/tools/mutations.ts)、[parameter-validation.ts](../../src/tool-browser/parameter-validation.ts)、[provider-helpers.ts](../../src/browser-cdp/provider-helpers.ts)、[provider.ts](../../src/browser-cdp/provider.ts)、[ops.ts](../../src/tool-browser/orchestrator/ops.ts) 新增 `modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[]`（无修饰键保持原两次派发；有修饰键按序 `rawKeyDown` → 主键 `keyDown` 附位掩码与编辑 `commands`、`Shift+Enter` 保留 `text:'\r'` 换行 → 主键 `keyUp` → `finally` 逆序抬起修饰键）。[page-content.ts](../../src/browser-cdp/page-content.ts) 扩展开放 `shadowRoot`（`<slot>` 优先 `assignedNodes({ flatten: true })` 并回退默认内容、祖先链穿过 `ShadowRoot.host`、`WeakSet` 防循环）与同源 `iframe`（深度上限 3，非空输出 `[iframe: ...]`，空框架 0 噪声，有效 URL 跨源标 `[cross-origin iframe: ...]`）。
  3. **AC-33（`webpage_debug(network_body)` 脱敏请求体 `postData` 与请求/响应头）**：[network.ts](../../src/browser-cdp/network.ts)、[provider.ts](../../src/browser-cdp/provider.ts)、[diagnostics.ts](../../src/tool-browser/tools/diagnostics.ts) 在入库前即严格脱敏并有界存储 `requestHeaders`/`responseHeaders`（≤40 项、单值 ≤500 字符）与 `postData`（≤8,000 字符，支持 JSON 递归含驼峰键及 `x-www-form-urlencoded` 脱敏、`Network.getRequestPostData` best-effort 回退）；`network_body` 输出与缓存命中均完整保留请求/响应元数据；`network_list` 按需附 `has_post_data: true`。
- **静态预算与确定性回归（全部 exit 0，原上限未放宽）**：
  - 静态预算：`WEB_TOOL_COUNT=15`、`prompt=6,434`（≤6,500）、`initial=2,191`（≤2,500）、`base=7,325`（≤7,500）、`totalSchema=11,758`（≤12,000）、`grandTotal=18,192`（≤21,000）。
  - `pnpm typecheck`：通过
  - `pnpm check:tab-lease`：通过（`lease` 69 states / 223 transitions / 0 faults，`browser` 35 states / 64 transitions / 0 faults，`random` 8 trials / 0 faults，**8/8 mutations caught**）
  - `node --test scripts/execute-eval.test.mjs`：**12 pass / 0 fail**
  - `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**1770 passed / 0 failed / 17 skipped**（较第 8 轮 1756 新增 14 条回归单测）
  - `pnpm build`：通过；经 CDP 9333 `Browser.close` 优雅关闭 `portable-test` 后全量同步 `lib\*`（相对导入缺失数 `0`），SHA256 全匹配：`lib/browser-cdp/index.js` = `7CFDF1061FB1C09BDAD0553C1D455A7B9E6C88A342C8CC5609EA593A23C2E91F`、`lib/tool-browser/index.js` = `172385F4C6E1F39BBA9BCD9817F31C6F3D49C4A1839AF757D5FB589648C908D4`、`lib/browser/index.js` = `D5369035C098660661A33F0A88F32DF984E4179EE21C868AED7080C32EB8ED92`。
- **单次低成本 Dev-QA 真实桌面端到端验收（`google / gemini-4-helium` High，临时本地靶场 `http://127.0.0.1:19499/`，证据 `.probes/eval-results-p32-helium-i-devqa/`，日志 `.probes/p3-eval/helium-i-devqa.log`）**：
  - 会话：`session-815bee97-57b2-4e83-b62c-ca91a646a650`；耗时 **46s**、**6 次 `run_code`**（含写报告，19 次底层调用、**0 工具错误**、零绕过）、总上下文 **181.1K**（`37,682 input + 143,428 cacheRead`；`6,997 output`）；报告落盘 `devqa-report.json`（4,002B）；标签页 `t1` 完整关闭（`tabs: []`）；`portable-test` 保持运行供检查。
  - **关键实测证据**：
    1. **AC-31 零噪声 + 静默错误自动冒泡**：健康首屏导航与健康 `Shift+Enter`/`Enter` 回执均 **0 字符额外错误字段**；点击 `"Submit Staging Order"`（UI 仅静默显示 `Order status: request finished`）的点击回执当场自动附带全部 3 条 `page_errors`（含 `[runtime/error] OrderForm: missing required currency field before submit` 及 422/500 浏览器资源错误）与 2 条 `failed_requests`（`16352.4 GET 500 /api/metrics`、`16352.3 POST 422 /api/orders`）。
    2. **AC-32 `modifiers: ["Shift"]` 真实换行**：`fill("Line 1")` → `press(key:"Enter", modifiers:["Shift"], observe:true)` 真实写入换行（`value: "Line 1\n"`、`Draft multiline (shiftEnters=1, lines=2)`，未误提交）→ 普通 `press(key:"Enter", observe:true)` 正常提交（`Note submitted (shiftEnters=1, newlines=1, lines=2)`）。
    3. **AC-33 脱敏 `network_body` 与零凭据泄露**：`network_list` 精确标注 `POST /api/orders` 的 `has_post_data: true`；`network_body(request_id="16352.3")` 完整返回 `POST` 方法、`422` 状态、脱敏后的 `request_headers`（`Authorization: [REDACTED]`、`X-API-Key: [REDACTED]`、`X-Trace-Id: trace-qa-402`）、`response_headers`（`X-Backend-Version: orders-v2.4`）与 `request_post_data`（`currency: ""`、`apiKey: "[REDACTED]"`、`userPassword: "[REDACTED]"`），模型一击命中根因；对整份 `.zstd` 会话日志与 `devqa-report.json` 全文扫描 5 个金丝雀明文凭据，**0 泄露**。
- **未验项**：本轮实测因页面交互需要 `refs`，桌面模型用默认 `outline` 视图读取了开放 Shadow DOM 与同源 `iframe`，未单独触发 `view="content"` 路径（该路径的开放 Shadow DOM/`<slot>`/同源及跨源 `iframe` 已由 `src/browser-cdp/page-content.test.ts` 确定性单测全覆盖）；未重跑公网 GitHub G1 或 E2–E7 夹具；第 9 轮改动保留在工作区未提交，待用户授权。
