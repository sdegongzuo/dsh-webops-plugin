# 会话 a37fe297 测试复盘材料包

本文件夹收集了原始测试会话、独立核验数据、复盘结论，以及一轮“带执行约束的干净子代理”对照测试，供其他 Agent 独立分析。

## 文件索引

| 文件 | 说明 |
|---|---|
| `00-original-task.md` | 原始测试任务全文（未加任何执行约束） |
| `01-evaluation.md` | 对原始会话的复盘结论：正确性、是否最短路径、工具效率、根因分析、改进建议 |
| `02-constraint-test.md` | 带执行约束的干净子代理测试：约束原文、结果、与原会话的指标对比、剩余问题 |
| `03-reference-data.json` | 对三项调查结果的独立核验数据（含数据来源、核验方法、依赖清单） |
| `04-timeline-original.md` | 原始会话逐步时间线：每步推理、工具代码、返回摘要、耗时 |
| `05-timeline-constrained.md` | 受约束子代理会话逐步时间线 |
| `metrics.json` | 两轮会话的机器可读指标汇总 |
| `raw/original-session-a37fe297.v4.jsonl` | 原始会话逐事件 JSONL（解压版，完整未删改） |
| `raw/original-session-a37fe297.v4.jsonl.zstd` | 原始会话压缩日志副本 |
| `raw/constrained-subagent-c8453480.v4.jsonl` | 受约束子代理会话逐事件 JSONL（解压版，完整未删改） |
| `raw/constrained-subagent-c8453480.v4.jsonl.zstd` | 受约束子代理会话压缩日志副本 |

## 背景与口径

- 原始会话 ID：`session-a37fe297-7913-4d76-804f-53cc0443fe89`
- 受约束子代理会话 ID：`c8453480-a371-4c55-9c65-36b898059db1`（子代理名 `clean-constrained`，独立上下文，不继承父会话历史）
- 两轮使用相同模型：`maas/deepseek-v4.1-flash-1214`，`reasoningEffort: high`，Agent 预设 `ptc`，权限 `danger-full-access`、审批 `never`。
- 原始会话工作目录为 `D:\dsh-build\portable-test\data\documents\deepseek-harness\default-workspace`；子代理工作目录为 `D:\dev\cli\dsh-webops-plugin`。
- 时间均为 Asia/Shanghai；总耗时为 `turn/start` 到 `turn/end`。
- 模型生成/思考时间 = 每步 `step/start` 到 `assistant/message`；工具等待时间 = `assistant/message` 到 `tool/result`。该口径包含框架调度开销，不是纯推理耗时。
- 原始会话与子代理会话均完整保留在 `raw/`，未修改任何事件。

## 核心结论速览

- 两轮任务结果均正确。
- 原始会话耗时 88.66 s，超过“尽量一分钟内完成”；10 步、9 次 `run_code`、13 次子工具派发、2 次工具报错、1 次静默错误中间数据、1 次重复抓取。
- 带约束子代理耗时 28.02 s；5 步、4 次 `run_code`、8 次子工具派发、1 次工具报错、0 次静默错误数据、0 次重复抓取。
- 结论：主要浪费来自模型执行策略，但工具层存在明确的性能、文档/API 契约与恢复成本问题，不能全部归因于模型。详见 `01-evaluation.md` 与 `02-constraint-test.md`。
