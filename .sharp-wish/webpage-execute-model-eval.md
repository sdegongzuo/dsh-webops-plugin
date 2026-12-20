<!-- sharp-wish: done -->
# 真实模型自选工具评测（10 场景 ×3）

续 .sharp-wish/webpage-execute.md 的 verifying 缺口：补真实模型重试/修复率采样。用户 2026-12-20 确认：新建记录、在 .probes/ 写夹具与驱动（不入库）、每场景 3 次、模型 hy4flash-free。

## 目标与验收判据

- G1 工具自选：10 条提示词不出现 execute/log/toRef/分页字样，只描述用户目标；逐次记录工具调用与 execute 次数。
  - AC1.1 提示词经脚本断言不含 execute、log、toRef、分页、offset、limit、result_id。
  - AC1.2 30 次运行逐次记录工具序列与 execute 次数。
- G2 场景能力：每场景有可机读正确性判据，逐次判成功/失败；每场景 3 次，输出成功率。
  - AC2.1 场景：大型表格三条件筛选+真实点击详情、商品列表前10性价比、长文章末段、动态500条无重无漏、五页去重、重复按钮点指定行、富文本编辑器绕开隐藏框、异步等待、异常恢复不重复提交、嵌套 iframe。
  - AC2.2 每场景 3 次并给出成功率。
- G3 指标采集：每次记录工具总数、execute 次数、无效快照次数、脚本报错与恢复次数、页面副作用、输入/输出 token、端到端耗时。
  - AC3.1 token 从会话记录 assistant/message.usage 取，不用字符折算。
  - AC3.2 无效快照的可观测代理口径写入报告。
  - AC3.3 页面副作用从夹具事件回写读取，不采信模型自述。
- C 约束：只改 .probes/、.sharp-wish/、AGENTS.md 锚点；不改 src；不动用户自己的 D:/app/dsh 实例；用固定测试实例 D:/dsh-build/portable-test + CDP 9333；插件 0.2.36 不重打。
- R 回归：不改既有 .probe-execute-fixture.mjs 与 .probe-execute-drive.mjs；保留未跟踪 probe-tmp.test.ts。

## 计划与进度

1. [完成] 建档、夹具、提示词、驱动。
2. [完成] 起夹具 + 带 CDP 测试实例，确认模型 hy4flash-free，跑 smoke。
3. [完成] 30 次真实评测，逐次落盘原始记录。
4. [完成] 汇总指标，写 docs/records/2026-12-20-真实模型自选工具评测.md。

## 证据与结论

- 30/30 成功；工具调用 336（根 161 + 嵌套 175）；execute 61，全部 mode="page"，无 script/result_id/export_as/help。
- 无效快照 0；脚本报错与恢复 0（未触发，恢复能力本轮未验）；输入 token 874,112、输出 39,890、缓存读取 2,487,104；平均 26,288 ms/次。
- 副作用全部符合预期：大型表格 3 次点中 ORD-0132、重复按钮 3 次只点 U-0042、编辑器 3 次只写主框、异常恢复 3 次各提交 1 次、嵌套 iframe 3 次点中内层按钮。
- 两处初判失败已更正：dynamic-1 为千分位评分口径；nested 首轮为夹具 iframe src 的 run 参数丢失，修夹具后重跑 3/3。
- 详细报告：docs/records/2026-12-20-真实模型自选工具评测.md，已登记索引；逐次证据 .probes/eval-results/。
- 未验：脚本报错后的恢复（需故障注入）、人工接管/前台占用、跨模型对照。