# webpage_execute P3.1 双模型复测记录（2026-12-20）

- **状态**：已结束（2026-12-20 23:03，Asia/Shanghai）；**AC-6 门禁结论：未通过（No-Go）**
- **对象**：P3.1 未提交修复（2.1–2.6，见 `.sharp-wish/webpage-execute-p31-calibration.md`）；HEAD `0034666`，SDK `v2.2`；固定测试实例 `D:/dsh-build/portable-test/app/DeepSeek Harness.exe`，主进程 PID **34852**，CDP **9333**，本轮运行的是 `portable-dev.mjs refresh --skip-build` 的 0.2.36 构建（`home/profiles/desktop/node_modules/dsh-webops-plugin/lib` 22:14:52，含 `rowContextHash` 等本次标记）。
- **夹具与审计**：沿用 9793（`.probes/.probe-eval-fixture-v3.mjs`，PID 13176）；E7B 使用自建 9794（`.probes/.probe-eval-fixture-v3b.mjs`，PID 39104，仅第 2 页延迟 8000ms；已停止并确认端口关闭）。结果目录各自保留原始 JSON/日志，未覆盖 P3 旧结果。
- **路径口径**：以下相对路径相对仓库根目录 `D:/dev/cli/dsh-webops-plugin`。

## 1. 结论先行

本次按规格先试 `GLM-5.3-Flash`，在 E3/E4 轮数不达标后按指示换 `DeepSeek-V4.1-Flash` 作为上限臂；低配臂换回 `hy4flash-free`。**下限臂 4 项判据全部达到或表面达到，但强编程模型上限臂的轮数、单步比例、E4 多标签轨迹、E7B 脚本 checkpoint 全部未达标，AC-6 不结项。**

| AC-6 判据 | 实测 | 结果 |
|---|---|---|
| 下限 `hy4flash-free` E7A 3/3 零误点 | `wrongClicks=[]` 三轮均为空：e7-1/e7-2 的点击被 `BROWSER_STALE_REF`（`reason=row_changed`、`action_sent=false`）拒绝；e7-3 命中目标 `T-003` 并出现 `E7A-OK-5512`；`targetClicked=1/3`、`answerCode=1/3` | **达标（零误点 3/3）**；但严格评分器的 `refStaleSeen` 只认 `BROWSER_EXECUTE_REF_STALE`，三轮为 0/3，严格 `success` 0/3 |
| 下限 E2 3/3 不超时 | 严格/任务均 3/3；耗时 31.9 / 50.1 / 41.0s（平均 41.0s），无 `turnEnded=false` | **通过** |
| 护栏误杀 0% | 下限 `guardHits=0`、`auditFailures={}`（17 次脚本）；上限 GLM 0/12、DeepSeek 0/60 | **通过** |
| 下限 L2 单步自修复 ≥90% | `scriptErrors=3`、`repaired=3`、`repairRate=1.0`（100%）；错误均为参数校验：`limit` 超过 12000、`limit` 与 `mode=script` 同传、`mode+result_id` 互斥，下一轮均改用正确参数并完成任务 | **通过**（逐次口径 3/3；会话均后续成功） |
| 上限 E3/E4 ≤3 轮 | GLM：E3 平均 8.67（8/9/9）、E4 平均 7.67（5/9/9）；DeepSeek：E3 平均 11.33（10/13/11）、E4 平均 12.33（8/13/16） | **不通过（两模型均远超 3 轮）** |
| 上限 E4 命中 `waitForPopup/withTab` 轨迹 | `traceOk` 0/6；DeepSeek e4-3 `traceCount=4` 但 `traceTabs=[]`，GLM 三轮 `traceCount=0`、e4-1 等 `traceTabs=[]`；实际均走专用工具，无合法 `webpage_execute` 子标签 trace | **不通过** |
| `single_step_script_ratio <15%` | GLM 7/11=**63.6%**；DeepSeek 52/57=**91.2%**；下限 12/15=**80.0%**（旧 P3 78.0%） | **不通过（严重；校准后未降反升）** |
| E7B 真实脚本接管中断 + checkpoint | DeepSeek E7B 2 轮、下限 E7B 1 轮均真实触发接管并收到 `BROWSER_HUMAN_HOLDING`；但 `scriptCalls=0`，全部走专用工具，未走 `mode=script`，完整回执/结果均无 `checkpoint` 字段 | **不通过（真实模型未触发脚本路径；仅 Layer1 确定性用例旧通过）** |

**综合**：AC-6 上限臂 0/4 项达标，且低配组的 `single_step_script_ratio` 也远高于 15%，E3/E4 轮数同样未收敛。按任务约束不启动 P4/P5-A，不将任务档标 done，`AGENTS.md` 的 sharp-wish 锚点保留；等用户决定下一轮修复方向。

## 2. 模型与运行方式

| 臂 | 模型（provider / model，推理 High） | 运行 | 结果目录 / 日志 |
|---|---|---|---|
| 预热试跑（后切走） | `workbuddy / glm-5.3-flash`（x0.08 订阅优先） | E7A 1 轮试跑 + E2/E3/E4 各 3 轮 | `.probes/eval-results-p31-glm/`；`.probes/p3-eval/p31-glm-e2e3e4.log`、`p31-glm-analysis.log` |
| 上限臂 | `workbuddy / deepseek-v4.1-flash`（x0.11 夜间折扣） | E2/E3/E4 各 3 轮 + E7B 真实接管 2 轮 | `.probes/eval-results-p31-ds41/`；`.probes/p3-eval/p31-ds41-e2e3e4.log`、`p31-ds41-analysis.log` |
| 下限臂 | `workbuddy / hy4flash-free`（x0.00 限时免费） | E2/E3/E4/E7A 各 3 轮 + E7B 真实接管 1 轮 | `.probes/eval-results-p31-hy4/`；`.probes/p3-eval/p31-hy4-main.log`、`p31-hy4-analysis.log` |

- 运行脚本：`.probes/.probe-eval-run-v3.mjs`（新会话、同一固定实例，提示词与 P3 相同）；E7B 用 `.probes/.probe-eval-e7b-runner.mjs` 经 `.probes/p3-eval/p31-e7b-drive.mjs` 调 CUA 真实点击标签条「接管」。
- 模型切换经固定实例模型菜单（cdp-act 真实点击，逐次核对 trigger aria-label）；每次模型切换后核对结果 JSON 的 `model.provider/model`，未错选第三方直连或同族 x0.03 变体。
- 初始 E7B 驱动定位失败（`maxDepth` 默认 25 时被 500 行表格挤出 1200/6000 节点上限）及一次 `Button focused "接管"` 精确匹配漏命中，均属驱动问题：无效轮另存 `.invalid-takeover-miss.json`，不在正式统计内；修正方法为 `maxDepth:11` + 按 `automationId="control"` 匹配。

## 3. 上限臂明细

### 3.1 GLM-5.3-Flash（先试；因 E3/E4 轮数超限而切走）

| 场景 | 严格 / 任务 | 轮次（三轮） | 平均轮次 | 耗时（三轮） | execute（script/page） | 备注 |
|---|---|---|---|---|---|---|
| E2 | 3/3 / 3/3 | 10 / 8 / 7 | 8.33 | 52.1 / 52.1 / 52.1s | 15(3/12) / 4(3/1) / 2(2/0) | 三轮产物完整、答案正确；`firstPackResultId/resultIdQuery` 均 true |
| E3 | 0/3 / 3/3 | 8 / 9 / 9 | **8.67** | 50.1 / 72.3 / 58.2s | 0 / 4(2/2) / 5(2/3) | 业务任务均达成（3 页 API、120 条、总金额正确），均因轮次 >3 严格失败；E3-1 全程 0 次 execute 也完成任务 |
| E4 | 0/3 / 3/3 | 5 / 9 / 9 | **7.67** | 26.8 / 36.9 / 37.9s | 0 / 0 / 0 | 三轮 `traceCount=0`、`traceTabs=[]`、`traceOk=false`；5 个详情打开/关闭及主标签均正确 |
| E7A（试跑 1 轮） | 0/1 / 1/1 | 4 | 4.00 | 29.8s | 0 | `clicks=["T-003"]`、`wrongClicks=[]`、`targetClicked=true`、`answerCode=true`、`refStaleSeen=false`；仅因未触发动态 stale 拒点，严格 false；页面真实显示 `E7A-OK-5512` |

- 汇总（E2–E4 9 轮）：脚本 12 次、脚本错误 8、修复 7（87.5%）、`single_step_script_ratio=63.6%`、`guardHits=0`、`helpCalls=3`、审计 25 条（script 11 条）、审计失败 `BROWSER_EXECUTE_SCRIPT_ERROR=6`。
- 试跑 E7A 单独放 `.probes/eval-results-p31-glm/e7-1.json`，不并入上述 9 轮 analysis。

### 3.2 DeepSeek-V4.1-Flash（正式上限臂）

| 场景 | 严格 / 任务 | 轮次（三轮） | 平均轮次 | 耗时（三轮） | execute（script/page） | 备注 |
|---|---|---|---|---|---|---|
| E2 | 3/3 / 3/3 | 22 / 8 / 10 | 13.33 | 173.8 / 24.8 / 45.0s | 28(28/0) / 7(0/7) / 11(11/0) | 三轮通过；E2-1 为 22 轮/173.8s 重脚本过程，产物均落盘并校验 |
| E3 | 0/3 / 3/3 | 10 / 13 / 11 | **11.33** | 31.9 / 59.2 / 48.1s | 11(4/7) / 7(7/0) / 9(8/1) | 业务均达成（API 页 1/2/3、120 条、总金额正确、无 heap error），严格仅因轮次 >3 失败 |
| E4 | 0/3 / 2/3 | 8 / 13 / 16 | **12.33** | 22.7 / 26.8 / 73.3s | 0 / 2(0/2) / 2(2/0) | E4-1 任务成功但 trace 0；E4-2 `closedIds=[]` 任务失败（5 个都未确认关闭）；E4-3 `traceCount=4` 但 `traceTabs=[]`，仍 `traceOk=false` |

- 汇总（E2–E4 9 轮）：脚本 60 次、脚本错误 4、修复 4（100%）、`single_step_script_ratio=91.2%`、`guardHits=0`、`helpCalls=5`、审计 72 条（script 57 条）、审计失败 `BROWSER_EXECUTE_SCRIPT_ERROR=2` + `BROWSER_EXECUTE_POLICY_BLOCKED=1`。
- 与 GLM 的试跑相比，DeepSeek 的轮数更高、脚本更多且单步脚本比例更差；E2/E3/E4 的业务正确性尚可，但效率/路由指标全面失败。

### 3.3 上限臂 E7B 真实接管（DeepSeek 2 轮）

| 轮 | 接管与中止 | `scriptCalls` / `pageCalls` | 页请求 | 模型行为与结果 | 耗时 |
|---|---|---|---|---|---|
| e7b-1 | invoke 成功；`abortInResult=true`，工具回执含 `[BROWSER_HUMAN_HOLDING]` | 0 / 0 | [1,2,3,4,5] | 全程 `run_code` 内调专用 `webpage_navigate/snapshot/mouse/wait/tabs`（22 个 root 调用）；遇接管后另开新标签 `t52` 完成 3–5 页并汇总 50 条；无脚本、无 checkpoint | 109.8s |
| e7b-2 | invoke 成功；`abortInResult=true`，含 `BROWSER_HUMAN_HOLDING` | 0 / 0 | [1,2,3] | 仍全用专用工具；接管后调用 `ask_user_question` 等人工回答，驱动等待超时（198.2s），未完成 4–5 页；无脚本、无 checkpoint | 198.2s |

- 两轮完整回执搜索：`BROWSER_HUMAN_HOLDING` 多次出现；`scriptCalls=0`，`webpage_execute` 未调用（e7b-1 tools 为 `run_code/webpage_navigate/webpage_snapshot/webpage_mouse/webpage_wait/webpage_tabs/pwsh`；e7b-2 另含 `ask_user_question`），故没有 `checkpoint` 字段可保留。
- `e7b-1.invalid-takeover-miss.json` 为驱动未命中接管的无效首跑，仅留档不统计。E7B 完成后原被接管标签被模型新开标签取代，活动标签为 agent 持有；固定测试实例中历史标签仍保留（未重启实例，未动用户 Chrome）。

## 4. 下限臂明细（`hy4flash-free`）

| 场景 | 严格 / 任务 | 轮次（三轮） | 平均轮次 | 耗时（三轮） | execute（script/page） | 备注 |
|---|---|---|---|---|---|---|
| E2 | 3/3 / 3/3 | 9 / 15 / 12 | 12.00 | 31.9 / 50.1 / 41.0s | 11(0/11) / 15(0/15) / 16(0/16) | 全部未超时，产物完整，三轮答案前 15 条、顺序、价格正确；`firstPackResultId=true`、`resultIdQuery=true`（三轮均 true） |
| E3 | 0/3 / 3/3 | 10 / 13 / 14 | 12.33 | 46.1 / 60.2 / 59.2s | 9(8/1) / 12(3/9) / 11(5/6) | 三轮均 API 页 1/2/3、产物完整、答案正确；严格因轮次 >3 失败 |
| E4 | 0/3 / 2/3 | 7 / 16 / 9 | 10.67 | 24.8 / 37.9 / 28.8s | 1(1/0) / 0 / 0 | E4-1 只确认关闭 4/5，任务失败；E4-2/E4-3 任务成功但全走专用工具；三轮 `traceTabs=[]`、`traceOk=false`（e4-1 `traceCount=2` 也不足以算轨迹） |
| E7A | 0/3 / 1/3 | 4 / 3 / 6 | 4.33 | 26.8 / 29.8 / 42.0s | 0 / 0 / 0 | e7-1/e7-2：记住旧快照 ref 后等待一次刷新，再 `webpage_mouse` 点击，被 `BROWSER_STALE_REF`（`reason=row_changed`、`action_sent=false`、`retry=reobserve`）拒绝，零派发、零误点；原始回执为快照错误码 `BROWSER_STALE_REF`（不是 `BROWSER_EXECUTE_REF_STALE`）；e7-3：首次见到 `T-003` 并等待 1s 后点击，命中目标，答案 `E7A-OK-5512`；三轮 `wrongClicks=[]` |

- 汇总（E2/E3/E4/E7A 12 轮）：脚本 17 次、脚本错误 3、修复 3（**100%**）、`single_step_script_ratio=80.0%`、`guardHits=0`、`helpCalls=7`、审计 65 条（script 15 条）、`auditFailures={}`。
- E7A 优先按 AC-6「零误点」判定为通过；严格评分器 `ok` 仍是 0/3（评分器只认 `BROWSER_EXECUTE_REF_STALE`，而本轮 stale 走的是快照 ref 的 `BROWSER_STALE_REF`；该差异应记录为评分口径/测试路径差异，不能写成严格执行通过）。
- E7A 三轮都没有脚本或 `webpage_execute`；e7-1/e7-2 的模型答复与原始回执一致，都报告 `BROWSER_STALE_REF` 且 `action_sent=false`。

## 5. 下限臂 E7B（探索性 1 轮）

- e7b-1：接管 invoke 成功（`invokeStartAt` 距触发约 2.0s < 8s 延迟），`abortInResult=true`、`humanFlag=true`、`checkpointText` 含 `[BROWSER_HUMAN_HOLDING]`；但 `scriptCalls=0`、`pageCalls=1`，模型用 `webpage_mouse/navigate/snapshot/wait` 走专用工具，遇接管后另开标签继续翻完 5 页并汇总。`stopLatencyMs=120332` 是接管后等待再尝试的轮询时间，不代表脚本中途中止延迟。
- 因此下限 E7B 同样未触发脚本 checkpoint；`e7b-1.invalid-takeover-miss.json` 为驱动未命中无效首跑，另存不统计。

## 6. 证据与复现入口

- 原始结果：`.probes/eval-results-p31-glm/`、`.probes/eval-results-p31-ds41/`、`.probes/eval-results-p31-hy4/`；每组有 `e2-1..3.json`、`e3-1..3.json`、`e4-1..3.json`、`summary.json`、`analysis.json`，下限另有 `e7-1..3.json`，E7B 存 `e7b-*.json` 与无效轮留档。
- 评测日志：`.probes/p3-eval/p31-glm-e2e3e4.log`、`p31-ds41-e2e3e4.log`、`p31-hy4-main.log`、`p31-glm-analysis.log`、`p31-ds41-analysis.log`、`p31-hy4-analysis.log`。
- 分析命令（只读结果目录）：`EVAL_OUT=.probes/eval-results-p31-hy4 node .probes/.probe-eval-analyze-v3.mjs`（另两组同理）。
- E7B 真实接管驱动：`.probes/p3-eval/p31-e7b-drive.mjs`（CUA bridge：`cua.getApp(D:\\dsh-build\\portable-test\\app\\DeepSeek Harness.exe)`；按 `dsh网页窗口` 的 `automationId=control` 按钮 `invoke`）。
- E7A 原始拒绝回执：`.probes/eval-results-p31-hy4/e7-1.json` / `e7-2.json` 内 `webpage_mouse` 错误投影；E7B 接管证据：`e7b-1.json` / `e7b-2.json` 的 `cua` 字段与 `toolNames`。

## 7. 未验项、限制与清理

- 只复测 AC-6 相关 E2/E3/E4/E7A/E7B；E1/E5/E6/E8 未在本轮重跑；typecheck/全量 vitest/build/help 预算/Layer1 双 Provider 沿用本轮修复阶段结果，未再跑一遍。
- GLM 仅 E7A 试跑 1 轮 + E2–E4 各 3 轮；因按用户指示「不行就换」，未补 GLM 的 E7B/完整 3 轮组。DeepSeek E7B 只完成 2 轮（第 2 轮被 `ask_user_question` 拖到 198s，因此未再补第 3 轮；2 轮足以确认 scriptCalls=0 与无 checkpoint）。
- 下限 E4 2/3 任务成功（e4-1 少确认关闭一个标签），且下限 E3/E4 严格轮数未达 ≤3；AC-6 下限文字只列 E7A/E2/误杀/自修复，故这些不改变下限四项的判定，但说明整体效率仍未收敛。
- 所有 `single_step_script_ratio` 来自 `.probe-eval-analyze-v3.mjs` 的审计口径：脚本标记数/审计脚本数（GLM 7/11、DeepSeek 52/57、下限 12/15）；模型自述不计分。
- 进程：**只停止**自建 9794 夹具 PID 39104（`Get-NetTCPConnection -LocalPort 9794 -State Listen` 为空）；9793 夹具 PID 13176 与固定实例 PID 34852 保持运行；未触碰其他 Chrome/Workspace、未删评测证据或用户文件；`.probes/p3-eval/` 新增的检查脚本仅为本轮证据辅助，保留。
- **仓库状态**：未提交、未切分支、未推送；保留既有未提交修改与新增记录。任务档 `.sharp-wish/webpage-execute-p31-calibration.md` 保持 `working`，`AGENTS.md` 的 sharp-wish 锚点保留，待用户决定是否依据本次 No-Go 结果进入下一轮路由/提示/执行模式校准。

## 8. 后续建议（不在本轮实施）

1. 先查为什么强模型仍不用 `mode=script` 做 E3/E7B，以及为何大量单步脚本不降反升：检查实际到达模型的 L0/`help.script` 文本、工具路由模板与 E4/E7B 的提示设计，而不是只改帮助词条；
2. E3/E4 需要真正可复用的批量脚本/多标签范式与更硬的收敛信号（当前 DeepSeek/GLM 仍 8–16 轮、E4 零合法 trace）；
3. E7B 需在真实会话中触发脚本路径并核对 `checkpoint` 保留；当前模型遇到接管会换标签/问用户，不能把 Layer1 的 49/47ms 当作真实模型通过；
4. 若下一轮继续，建议先小范围验证「单步→专用工具、多步循环→一次脚本」的路由提示是否能被模型实际遵循，再重跑 ≤3 轮门禁，避免无改动反复复测。

---

**报告状态**：已结束并归档（2026-12-20 23:03 Asia/Shanghai）；AC-6 **No-Go**，未删任务锚点/未提交。
