# Sharp-Wish Spec: `webpage_execute` P3 综合评测执行

- **目标路径**：`.sharp-wish/webpage-execute-p3-eval.md`
- **归档输出**：`docs/records/2026-12-20-webpage-execute-p3-综合评测.md`
- **来源规格**：`C:\Users\yemaf\Downloads\webpage_execute_p3_eval.md`
- **状态**：已结束（2026-12-20，Asia/Shanghai；门禁结论 **No-Go**，报告已归档）

## 1. 目标

按来源规格在固定测试实例 `D:/dsh-build/portable-test`（CDP 9333）上完成 Layer 1 双 Provider 确定性回归、E1–E8 ×3 轮真实模型评测（Layer 2/3）、E2–E5 旧路径对照、`audit:summary` 统计与 Go/No-Go 决策，并归档报告。

## 2. 验收判据（AC）

- **AC-1 前置登记**：`pnpm typecheck && pnpm test && pnpm build` 全绿；报告顶部登记 Commit、模型、DSH 版本、`quickRefPolicy=once_per_session`、`staticGuard=block` 与干净审计目录。
- **AC-2 Layer 1 门禁**：`live-script.test.ts` 在 CDP 与 Electron 两套 provider 上完整运行（非 skipped）且 100% 通过，覆盖严格 CSP、64KB 响应体、`saveAs` 落盘、并发弹窗归属、并发下载隔离、10MB 超限取消、人工接管 ≤500ms、`onLeaseEnd` 临时文件零残留。
- **AC-3 夹具**：本地受控站点覆盖严格 CSP、100KB+ 分页/大结果接口、弹窗详情、文件导出下载、前端报错注入、无 key 列表 DOM 原地刷新、人工接管分页页、简单搜索负样本。
- **AC-4 Layer 2/3 执行**：E1–E8（E7 含 A/B）各 3 轮独立新会话；主评测 prompt 仅自然语言业务目标，脚本断言不含 `webpage_execute/execute/mode=/ops./help/toRef/result_id/offset/limit/分页`；关键副作用由夹具 `/events` 与真实 artifact 文件核对。
- **AC-5 指标与门禁**：计算 Pass@1、Pass@3、E3–E6 调用轮数、L2 自修复率、护栏误杀率、过度编程占比、E2 Token 降幅、L0 Token 增量；按规格表逐项判 Go/No-Go。
- **AC-6 审计统计**：在干净审计目录运行 `audit:summary --json`，报告粘贴原始输出；若规格字面命令受 pnpm 版本影响，记录实际报错并附等价可执行命令输出。
- **AC-7 归档报告**：按规格 §6 模板写入 `docs/records/2026-12-20-webpage-execute-p3-综合评测.md`，含明细、原始输出、暴露问题清单、下一阶段决策。

## 3. 约束（C）

- 固定测试实例 `D:/dsh-build/portable-test`（CDP 9333）；不触碰用户主实例 `D:/app/dsh`。
- 刷新固定实例插件到当前 HEAD 构建后重启；审计日志在正式评测前归档旧样本，保证正式审计目录只含本轮评测。
- 不提交、不切分支、不发布；除 Layer 1 测试夹具响应头修正与 .probes 探针/证据、文档归档外不改产品源码。

## 4. 风险与发现（R）

- **R-1（已修）**：`live-script.test.ts` 的 `/api` 响应缺 `Content-Type: application/json`，在 `ead3331` 二进制响应提示分支下被 Chrome 判为 base64，导致双端 live 用例失败；补响应头后双端通过。
- **R-2（已归档，P0 真实缺陷）**：E7A 原地刷新列表下，旧按钮 ref 因自身文案不变未被 RefAnchor 判 stale，模型静默点到新行 `T-004`/`T-005`（3/3 误点，`refStaleSeen=false`）；需把父行/祖先上下文纳入锚点并补回归。
- **R-3（已归档）**：pnpm 11.12 下 `pnpm run audit:summary -- --dir …` 会把 `--` 透传给脚本导致退出码 1；等价可执行 `node scripts/audit-summary.mjs --dir … --json`。
- **R-4（已归档，真实模型脚本路径未验）**：E7B 三轮真实模型均走专用工具（0/3 批量脚本），CUA 接管成功阻断后续页（第 4/5 页从未请求；e7b-3 第 3 页在接管前 227ms 已请求）；回执含 `BROWSER_HUMAN_HOLDING`；无真实 checkpoint 中止，Layer 1 以 CDP 49ms / Electron 47ms 确定性覆盖。E7B 使用同源夹具 v3b（9794，仅第 2 页延迟 4s→8s），完成后已停止。
- **R-5（已归档，对照口径）**：E2–E5 旧基线为同实例同模型受约束提示词；E3b 仍用了 6 次 script（部分违约），E6 未跑基线；E2 Token 降幅 73.7% 达标但由 script+导出实现（非 `result_id+code`）。
- **R-6（已归档）**：审计 `single_step_script_ratio=78.05%`（32/41，≫15% 门禁）；L2 自修复 5/6=83.3%（<90%）；护栏误杀 1/51=1.96%（通过但有 1 次 `ops.query` 动态键合法脚本误杀）；E3 平均 21 轮、E4 零 execute 无 P2.5 trace。

## 5. 证据（已归档）

- 前置校验：typecheck exit 0；单测 81 文件通过 / 2 跳过，1628 通过 / 17 跳过；build exit 0。
- Layer 1：[layer1-summary.md](../../.probes/p3-eval/layer1-summary.md)、[layer1-cdp.log](../../.probes/p3-eval/layer1-cdp.log)、[layer1-electron.log](../../.probes/p3-eval/layer1-electron.log)。
- 静态指标：[static-metrics.md](../../.probes/p3-eval/static-metrics.md)。
- 夹具/驱动：`.probes/.probe-eval-fixture-v3.mjs`、`.probes/.probe-eval-run-v3.mjs`、`.probes/.probe-eval-analyze-v3.mjs`、`.probes/.probe-eval-baseline-v3.mjs`。
- 逐轮结果：`.probes/eval-results-p3/`；正式运行日志：`.probes/p3-eval/full-run.log`。
- 正式归档报告：[2026-12-20-webpage-execute-p3-综合评测.md](../../docs/records/2026-12-20-webpage-execute-p3-综合评测.md)（含 E1–E8 明细、基线、原始审计输出、门禁表、问题清单与下一阶段决策）。
- E7B：`.probes/.probe-eval-e7b-runner.mjs`、`.probes/.probe-eval-fixture-v3b.mjs`、`.probes/eval-results-p3/e7b-{1,2,3}.json`（无效尝试 `e7b-1.invalid-*.json` 留档）。
- 审计：干净目录 `.probes/p3-eval/evidence/audit-clean/2026-12-20.jsonl`；原始输出 `.probes/p3-eval/audit-summary.json`；字面命令失败 `.probes/p3-eval/audit-summary-pnpm-spec.log`。
- 基线：`.probes/eval-results-p3-baseline/`（e2b–e5b + `summary.json`）、`.probes/p3-eval/baseline.log`。
- 最终回归：`pnpm typecheck` exit 0（`.probes/p3-eval/typecheck-alone.log`）；低并发全量 `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000` exit 0，81 文件通过 / 2 跳过，1628 用例通过 / 17 跳过（`.probes/p3-eval/test-workers2.log`）；默认全量在并行重载下 2 个重型用例超时，单独两文件 183/183 通过（`test-two-files.log`）。

## 6. 最终结果摘要

- 严格门槛：Pass@1 4/7=57.1%（<75%）；Pass@3 4/7=57.1%（<95%）；E3–E6 任务口径平均 14.92 轮（>3；较基线仅降 10.5%）；L2 自修复 83.3%（<90%）；过度编程 78.05%（≫15%）；E7A 0/3、E4 trace 0/3。任务达成口径 20/24（E2–E5 四场景 11/12；严格 14/24）。
- 通过项：Layer 1 双 Provider PASS；L0 常驻 token 增量 0；`help.script` 444 tokens（≤520）；E2 Token 降幅 73.7%（≥60%）；护栏误杀 1.96%（<5%）。
- 结论：**No-Go**；先修 RefAnchor 行上下文，再做 `help.ts`/L2 Recovery/护栏与路由校准（单步 vs 脚本、`result_id+code`、`waitForPopup/withTab`、`saveArtifact` 路径回传），重跑达标后再考虑 P4；P5-A 暂缓。
- 进程状态：固定实例 PID 36208 保持运行；夹具 v3 PID 13176（9793）、旧 v2 PID 2636 未动；本次 v3b PID 34600（9794）已停止；用户 home 残留文件与临时 artifacts 保留并在报告 §6 列明。
