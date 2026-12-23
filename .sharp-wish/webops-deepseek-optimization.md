<!-- sharp-wish: done -->
# WebOps 第二轮优化与 DeepSeek 实测

## 目标
针对 DeepSeek 原生 MCP 实测暴露的问题：加强长正文/大纲缓存续读的 MCP 指引、引导单页提取优先 page 模式并避免循环长等待、明确 wait 不接受 observe、补充预算/脚本错误下一步；确定性单测与真实 CLI 回归通过后，仅用 DeepSeek 复测一次。

## 判据
- AC1 原生 MCP `guidance` 与工具描述显著提示：长正文/大纲优先 `webpage_snapshot(read=...)`（不派发浏览器操作，不用 execute 抓整页）；单页 DOM 提取优先 page 模式；script 仅多步交互/跨 URL，避免循环长时间 `ops.wait`；wait 不接受 `observe`；任务结束关闭自建标签。
- AC2 execute 预算超时与脚本输出错误回执给出可操作下一步（拆分脚本、改用 page 模式、缩短等待、返回紧凑 JSON）。
- AC3 确定性回归：新增/更新单测断言覆盖 guidance/描述/错误提示，现有 read 续读与参数错误契约不破坏；`pnpm typecheck`、`pnpm test`、`pnpm build` 全绿；重新生成静态目录。
- AC4 只操作固定测试实例 `portable-test`，不 kill 当前 DSH 实例；部署最终构建并完成真实 CLI 回归；仅用 DeepSeek 子代理复测一次并记录指标/摩擦；如临时修改用户 profile 必须恢复原 SHA。
- R1 保留现有未提交改动；不提交、不推送；不新增依赖；不删除用户文件。

## 本轮落地与结果
- 原生 MCP guidance（`src/gateway/types.ts`）：新增长正文/大纲优先 `webpage_snapshot(read=...)` 缓存分片、不用 execute 抓整页；单页提取优先默认/page 模式，script 仅多步/跨 URL 且避免循环长时间 `ops.wait`；wait 不接受 observe；结束关闭自建标签。
- 工具描述与帮助：`webpage_execute` 描述、`webpage_wait` 描述、`quickRef`/`help.script` 同步提示；`BROWSER_EXECUTE_BUDGET_EXCEEDED` 与脚本输出错误回执补充拆分脚本、page 模式、缩短等待、紧凑 JSON 下一步。
- 确定性单测：`gateway.test.ts`、`index.test.ts`、`run.test.ts`、`help.test.ts` 新增断言；定向 393 passed；全量首轮 1967 passed / 1 偶发（`v2-server.test.ts` 取消时序，单独复跑 6 passed 后全量复跑 1968 passed / 0 failed）；`pnpm typecheck`、`pnpm build` 通过。
- 静态目录：schemaHash `027893b4f2d4af3fca4498b11e9c212843a29a6c5e708f49acefac15a5c1b8d9`。
- 固定测试实例：`portable-test` 新构建（bootId `233872b5afc5af93d7e5eba6400c0268`）真实 CLI 回归通过：缓存 read 正常；wait observe 错误带提示；script 超时回执含 page/ops.wait 指引；标签关闭。当前 DSH 主实例 PID 11700 等未变。
- DeepSeek 复测：70 次调用（68 成功/2 error/0 unknown），execute 18 次全部 page 模式、累计 227ms（上轮 script 186,795ms），服务端总耗时 164,064ms（较上轮 -33.8%），非成功 4→2；但调用/步数/tokens 上升（合计 6,084,231，+69.8%），`read` 仍为 0 次，报告更完整。
- 用户 profile 临时桥接已恢复，SHA256 `12BAFACE7EB1C361190F0941E4A0EC9EF57A2099DBD04A76CCDA502DCC61E381`；临时探针已清理，证据见 `.probes/optimization-regression-comparison.md`。

## 未验项
- DeepSeek 实时任务仍非确定性，未改为本地固定夹具基准；确定性由单测与真实 CLI 回归承担。
- `webpage_snapshot(read)` 未被 DeepSeek 实际采用，后续可强化 snapshot 工具描述/截断回执首行。