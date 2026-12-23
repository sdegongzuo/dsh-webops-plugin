<!-- sharp-wish: done -->
# WebOps 工具优化与回归比较

## 目标
基于 Helium 首测与 6 次 DSH 实测，优化模型-facing 工具契约、大输出分片续读、execute 错误可操作性、工作流与收尾提示，然后回归测试与基准比较。

## 判据
- AC1 参数错误回执对常见误用给出可复制修正示例：navigate 等待字段、find 的 text/query、execute page+max_ops、snapshot content+region 冲突、wait 字段名。
- AC2 大输出可从缓存分片续读：snapshot 输出带 observation_id/total_chars，webpage_snapshot 支持 read={observation_id,offset,limit} 读缓存正文/大纲，不派发浏览器操作；续读提示给出 next_offset；预览/内容视图不回写源语义。
- AC3 execute 序列化/不可序列化错误给出普通 JSON 转换建议，page+max_ops 错误给出 script 替代；参数校验不派发浏览器操作。
- AC4 系统提示与工具输出强调：长输出优先分片续读而非 execute 抓整页，任务结束前关闭自建标签；不破坏已有工具注册与回执契约。
- AC5 验证：pnpm typecheck、pnpm build、相关单测通过；全量测试记录既有失败；部署固定测试实例并做真实工具回归，比较优化前后调用/错误/上下文指标。
- R1 保留既有未提交 9 文件改动与全部既有测试；不提交、不推送、不改用户 profile 持久配置。
- R2 不新增依赖，不把本机绝对路径写入脚本，不删除用户文件。

## 基线证据
- Helium 首测：341s，51 轮，MCP 31 次（29/2），read_file 27 次，token 3,557,072，最大上下文 123,681。
- 6 次 DSH 实测：373–623s，MCP 51–147 次，execute 22–68 次，参数/脚本错误集中于 INVALID_PARAMS、SCRIPT_ERROR、RESULT_UNSERIALIZABLE；仅 minimax 主动关标签。
- 原生 MCP 复测：114 次（112/2），均值 1116ms，token 5,119,532，最大上下文 141,904；已修 find(content) 与导航重试回执。

## 本轮落地
- 参数错误自纠正：`parameter-validation.ts` 增加未知字段示例提示（navigate 等待字段、find 的 text/观察参数、snapshot content/偏移、wait 字段、execute observe/wait_text）并去除重复句号；`webpage_tools(help=true)` 返回精简参数提示且不改变可见工具集。
- 大输出统一续读：`snapshot-cache.ts` / `snapshot-output.ts` / `observation.ts` 让 `webpage_snapshot` 支持 `read:{observation_id?,offset?,limit<=8000}` 直接读缓存正文/大纲，不派发观察；快照输出增加 `observation_id`/`total_chars`/`read` 回执与 `next_offset` 可复制调用，正文/大纲预览和截断提示优先引导 `read`，内容视图头显示 `observation_id`。
- execute 错误可操作性：`diagnostics.ts` / `execute-query.ts` 增加普通 JSON 转换与长文本续读建议；page+max_ops 提示去掉 max_ops 或改 `mode=script`。
- 提示与预算：`system-prompt.ts` 强调长页面优先 `read` 分片而非 execute 抓整页、任务结束关闭自建标签；精简 tabs/navigate/snapshot/loader schema 文案，修复 schema/初始组/总预算与既有描述契约测试。
- 静态目录：重跑 `scripts/generate-gateway-catalog.ts`，schemaHash `d6c2f8dc123150646bf0b103fad54e1b3c63c302966e316666ad6631b3ec5d81`。
- 测试：`pnpm typecheck`、`pnpm build` 通过；最终全量 `pnpm test` 1967 passed / 0 failed（既有 6 项失败也一并修复）。
- 固定测试实例：最终构建（`lib/tool-browser/index.js` SHA256 `5112917A...`，bootId `bd454c80ef398eba64962151ecded7f4`，schemaHash 同上，plugin 0.2.36）已部署并重启；真实 CLI 回归验证了内容视图缓存分片 `offset 0→200→400`、`read` 回执与 `next_offset`、`wait_ms`/`page+max_ops`/不可序列化结果错误提示（单句号），并关闭测试标签。
- 回归比较：原生 MCP 子代理同一 GitHub 检索任务 51 次调用（47 成功 / 4 非成功） vs 优化前 114（112/2）；合计 tokens 3,584,147 vs 5,119,532（-30.0%），步数 49 vs 61，最大上下文 146,070 vs 141,904；服务端累计耗时 247,805ms vs 127,263ms，首末跨度 457.7s vs 360s，非成功 4 vs 2。调用数/token 下降，但耗时与失败上升；页面内容变化与模型非确定性影响归因。证据见 `.probes/optimization-regression-comparison.md`。
- 测试口径：按用户确认只用 DeepSeek 测试，不重跑 6 个 WorkBuddy 模型；`webpage_tools(help=true)` 仅单测覆盖（未在固定实例 GUI 单独验证）。
- 用户 profile 临时挂载的 MCP 桥接已恢复，SHA256 回到 `12BAFACE7EB1C361190F0941E4A0EC9EF57A2099DBD04A76CCDA502DCC61E381`。
