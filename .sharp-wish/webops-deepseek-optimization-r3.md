<!-- sharp-wish: done -->
# WebOps 第三轮优化与 DeepSeek 实测

## 目标
针对第二轮 DeepSeek 复测暴露的遗留问题：模型仍未调用 `webpage_snapshot(read=...)`、仍误传一次 `webpage_wait(observe:true)`、纯读取页面仍大量使用 `navigate(observe:true)`；强化可发现性与纠错后，确定性测试通过，只部署 `portable-test`，仅用 DeepSeek 复测一次，不 kill 当前 DSH。

## 判据
- AC1 `webpage_snapshot` 工具描述与 `read` 参数描述明确说明缓存续读用途（preview/truncated/total_chars 大时优先 read，不派发浏览器操作，不用 execute 抓整页），schema 总预算仍通过。
- AC2 预览/截断回执把可复制的 `webpage_snapshot(read=...)` 续读入口前置到正文之前（首屏即可看到），并保留现有续读与正文契约。
- AC3 原生 MCP guidance 明确：纯读取页面优先 `navigate(view="content")`（不要默认 observe:true），需要点击/展开/填表才 observe:true；`webpage_wait` 误传 observe 的纠错提示更直接（直接删除字段重试）。
- AC4 确定性单测/全量测试/typecheck/build 全绿；只操作 `portable-test`，真实 CLI 回归通过；仅用 DeepSeek 复测一次并记录指标、read 采用情况与错误；profile 临时桥接恢复原 SHA；当前 DSH PID 不变。
- R1 保留现有未提交改动；不提交、不推送、不新增依赖、不删除用户文件。

## 本轮落地与结果
- `webpage_snapshot` 描述与 `read` 参数描述新增缓存续读说明；预览/截断回执正文前新增 `NEXT: webpage_snapshot(...)`；guidance 增加纯读 `navigate(view="content")`、不需再加 observe:true；wait 误传 observe 纠错改为直接删除字段重试；新增对应单测与位置断言。
- 验证：定向 394 passed；全量首轮 1968 passed / 1 既有偶发（`v2-server.test.ts` 取消时序，单独复跑 6 passed），全量复跑 **1969 passed / 0 failed**；`pnpm typecheck`、`pnpm build` 通过；schemaHash `fa7d40a2b835eff322ab480ae5a62e740fb97e4b70dd6de65ddf10260ba2c356`。
- `portable-test` 新构建 bootId `0f775ac4ed1efcd9188b8cfd5bc8c02a`；真实 CLI 回归确认长页面导航预览 `NEXT:` 在正文前、read 回执 `NEXT:` 在正文前、wait observe 新提示生效、标签关闭；当前 DSH 主实例 PID 11700 未变。
- DeepSeek 复测：61 次调用 / 0 非成功；服务端累计 88,498 ms（上轮 164,064 ms，-46.1%）；execute 18 次全部 page；snapshot read 首次实际调用 1 次（offset=0, limit=8000，未继续 next_offset）；wait 误传 observe 0 次；4 个自建标签批量关闭并 list 确认 0。
- 遗留：纯读导航指引未转化为 `navigate(view="content")` 参数（仍是 12 次 observe + 9 次普通 navigate，再配 snapshot content）；read 只用了 1 次未续页。后续可把唤醒入口更直接放到普通 navigate 回执/选择引导中。
- profile 已恢复 SHA `12BAFACE7EB1C361190F0941E4A0EC9EF57A2099DBD04A76CCDA502DCC61E381`；临时探针已清理；证据见 `.probes/optimization-regression-comparison.md`。