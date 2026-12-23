<!-- sharp-wish: done -->
# webpage 工具根因修复

## 目标与验收

- G1 修复测试实例最新两个会话暴露的 webpage 工具根因问题，逐项提交并验证。
- AC1 挑战页识别统一：ops.fetch 在 200/403 中文 CF、搜狗/百度/神马验证页上自动升级或明确失败，不把挑战页当正常正文；webpage_navigate/snapshot/execute 口径一致。
- AC2 脚本沙箱：ops.query 回调含 try/catch 不再引用宿主 __thrown 报错；本地 TypedArray/普通对象动态写入不被静态守卫误杀，DOM 动态写入仍拦截。
- AC3 跨域写保护：页面自身导航/埋点 POST 不误伤 ops.navigate/query；脚本主动跨域写仍拦截。
- AC4 超时/预算/存储：单步预算按操作类型统一；max_ops/state/saveArtifact 错误给出可操作修法与用量；大结果折叠契约不再静默改变 value 类型。
- AC5 webpage_file：cancel/reveal 的 task_id 描述与校验一致；save_link 对 HTML 目标给出明确原因和提示。
- AC6 Page.navigate 超时后停止加载、收敛页面状态并保证标签可继续使用。
- 每项需有单测/目标回归并通过；不涉及真实交互的项说明未验边界。

## 硬约束

- C1 保留工作树中其他会话未提交改动，不得混入本次提交。
- C2 同一文件串行编辑；提交前核对只暂存本任务文件/hunk；不 push、不切分支。
- C3 临时文件放 D 盘，完成后清理并点名删除对象。

## 最终状态

- 基线 HEAD 515cc08；收尾 HEAD 8819822。并行会话的 webpage-batch 改动已由其在 b32a404 自行提交，本任务提交均未混入其改动（挑战页与守卫阶段用临时索引按 HEAD+本任务 hunk 提交；并行提交后其余差异已纯净）。
- 本任务提交：46c4737（2a）、9fdc443（3）、20666da（6）、788d8ec（5）、638ac61（1+2b）、ca4126e（1 类型修复）、dd3ca87（4）、8819822（5 回归测试）。

## 分项与进度

| 项 | 目标文件 | 状态 | 提交/证据 |
|---|---|---|---|
| 1 统一 challenge 判定与 fetch 升级 | src/browser/challenge*.ts、src/browser/index.ts、src/tool-browser/orchestrator/ops.ts | 完成 | 638ac61、ca4126e；200 中文 CF 自动升级、L1 持续挑战返回 CHALLENGE_UNRESOLVED；challenge/fetch/fetch-challenge/ops 回归通过 |
| 2a query 回调插桩隔离 | src/tool-browser/orchestrator/worker.ts、throw-instrument.test.ts | 完成 | 46c4737；throw-instrument.test.ts 17 passed |
| 2b query 静态守卫误杀 | src/tool-browser/orchestrator/ops.ts、query-guard.test.ts | 完成 | 638ac61；var/let 本地 TypedArray 动态写入放行，DOM/重赋值绕过仍拦截；query-guard/ops 回归通过 |
| 3 跨域写保护归因 | src/browser-cdp/provider.ts、provider.test.ts | 完成 | 9fdc443；provider.test.ts 250 passed |
| 4a 超时/预算契约 | src/tool-browser/orchestrator/run.ts、help.ts、ops.ts、diagnostics.ts | 完成 | dd3ca87；步骤预算覆盖操作超时+清理余量、fetch 上限提升、max_ops 默认 100（1-100）与 ops.fetch 1-50 URL 提示、state 配额含 keys/bytes 与建议、saveArtifact 同名同内容幂等/显式 overwrite；run/help/ops-contracts 回归通过 |
| 4b 折叠结果契约 | src/tool-browser/tools/diagnostics.ts、execute-fold.ts | 完成 | dd3ca87；超大字段不再替换成标记对象，省略字段并给 preview/folded_fields/query_hint；execute-fold/diagnostics/index 回归通过 |
| 5 webpage_file 契约与 save_link 提示 | files.ts、parameter-validation.ts、unified.ts、files.test.ts | 完成 | 788d8ec、8819822；描述与校验一致、error_page 中文提示；files/parameter-validation 回归通过 |
| 6 导航超时收敛 | src/browser-cdp/page-navigation.ts、provider.test.ts | 完成 | 20666da；Page.navigate 超时后 stopLoading 并收敛状态；provider.test.ts 250 passed |

## 决策记录

- 2026-12-23 建档：先做不涉及并行修改文件的 2a、3、5、6、4a；2b、1、4b 涉及并行修改文件，改前核对最新工作区并用临时索引只提交本任务 hunk。
- 挑战页统一到 src/browser/challenge.ts，fetch 升级不再依赖状态码；L1 识别挑战页且超时/中止前已有挑战快照时返回 CHALLENGE_UNRESOLVED 而非把验证文案当正文。
- 折叠契约选择省略超大字段（不改变字段类型）并给 preview/folded_fields/query_hint，避免外层 `(r.value||[]).map` 命中标记对象。
- saveArtifact 同名同内容幂等复用；不同内容默认报错并提示 `{overwrite:true}`，同时支持第三参选项对象或第四参选项。
- 最终验证：`pnpm typecheck` 通过；相关 17 个测试文件 744 passed / 3 skipped（fetch-live 需真实浏览器环境，未跑真实外部网页验收）。

## 验证记录

- 新增单测：challenge.test.ts、fetch-challenge.test.ts、query-guard.test.ts、ops-contracts.test.ts、execute-fold.test.ts、execute-artifacts.test.ts、files.test.ts。
- 最终回归命令：`pnpm exec vitest run src/tool-browser/orchestrator/throw-instrument.test.ts src/browser-cdp/provider.test.ts src/browser/fetch.test.ts src/browser/fetch-live.test.ts src/browser/fetch-challenge.test.ts src/browser/challenge.test.ts src/tool-browser/orchestrator/ops.test.ts src/tool-browser/orchestrator/ops-contracts.test.ts src/tool-browser/orchestrator/query-guard.test.ts src/tool-browser/orchestrator/run.test.ts src/tool-browser/orchestrator/help.test.ts src/tool-browser/tools/diagnostics.test.ts src/tool-browser/tools/execute-fold.test.ts src/tool-browser/tools/execute-artifacts.test.ts src/tool-browser/tools/files.test.ts src/tool-browser/parameter-validation.test.ts src/tool-browser/index.test.ts` → 16 passed / 1 skipped（fetch-live），744 passed / 3 skipped。
- 未验边界：未重新启动打包态桌面实例或真实外网站点逐页验收；所有修复由单测/本地夹具回归覆盖。