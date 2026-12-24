# 带执行约束的干净子代理对照测试

## 1. 测试设计

- 子代理名：`clean-constrained`；独立上下文，不继承父会话历史，不知道原会话过程与结论。
- 模型与档位：`maas/deepseek-v4.1-flash-1214`，`reasoningEffort: high`。
- 子代理会话 ID：`c8453480-a371-4c55-9c65-36b898059db1`；工作目录 `D:\dev\cli\dsh-webops-plugin`。
- 输入：原始任务全文 + 一组执行约束（原文见下）。
- 完整时间线见 `05-timeline-constrained.md`，原始日志见 `raw/constrained-subagent-c8453480.v4.jsonl*`。

## 2. 与原始会话对比

| 指标 | 原始会话 | 受约束子代理 | 变化 |
|---|---:|---:|---:|
| 总耗时 | 88.66 s | 28.02 s | 减少约 68% |
| 模型回合数（step） | 10 | 5 | 减少 5 |
| `run_code` 调用数 | 9 | 4 | 减少 5 |
| 子工具派发数 | 13 | 8 | 减少 5 |
| 工具报错派发数 | 2 | 1 | 减少 1 |
| 静默错误中间数据 | 1 | 0 | 已避免 |
| 重复抓取 | 1 | 0 | 已避免 |
| 模型生成/思考时间 | 约 54.5 s | 约 19.86 s | 减少约 64% |
| 工具等待时间 | 约 33.1 s | 约 7.88 s | 减少约 76% |
| 工具返回文本量 | 30,100 字符 | 16,204 字符 | 减少约 46% |
| 是否满足 1 分钟 | 否 | 是 | 达标 |

两轮最终三项结果完全一致且正确（见 `03-reference-data.json`）：

- A：£13.99、£12.84、£14.27、£16.77，合计 **£57.87**。
- B：四页共 **40** 条；Albert Einstein **7** 次、J.K. Rowling **5** 次。
- C：chalk 2→0，node-fetch 1→3，两包合计升级前 3、升级后 3，净变化 **0**。

## 3. 子代理实际路径

1. **第 1 步（5.21 s 模型 + 2.19 s 工具）**：在 `run_code` 内用内置 `fetch` 直接完成 A/C 抓取，同时并行调用 `activate_capability(browser)`；使用 `Promise.allSettled`。没有调用 `load_workspace_dependencies`，没有查 Node/Python 版本，没有启动 PowerShell 子进程。
2. **第 2 步（2.77 s 模型 + 1.48 s 工具）**：并行执行 `webpage_navigate(new_tab:true)`（打开第 1 页拿到 `session_id=t8`）和 `webpage_execute(help:'script')`。
3. **第 3 步（4.93 s 模型 + 0.69 s 工具）**：尝试用 `ops.navigate` 循环采集四页，但脚本顶层直接引用 `location`，报 `ReferenceError: location is not defined`；进度里已导航成功，但脚本在等待/查询阶段失败，随后关闭了标签页 `t8`。没有再次出现 `ops.fetch(tab)+ops.query` 的静默脏数据。
4. **第 4 步（3.28 s 模型 + 3.51 s 工具）**：重新 `webpage_navigate(new_tab:true)` 取得 `t9`，在一个 `webpage_execute` 脚本内用 `ops.navigate` 遍历四页，页面读取放进 `ops.query` 回调（路径、卡片数、作者）；同一 `run_code` 内调用 `webpage_tabs(close)` 关闭标签页。
5. **第 5 步（3.67 s 模型）**：输出三张表格与结论。

## 4. 仍存在的问题与后续约束补充

1. **Worker 上下文限制仍导致 1 次报错**：`location is not defined`。受限浏览器脚本顶层运行在 Worker 中，不能直接访问 `location`/`document`，必须放进 `ops.query(() => ...)` 回调。建议在约束和工具激活文档中明确写出。
2. **仍额外查了一次脚本帮助**：第 2 步调用 `webpage_execute(help:'script')`。虽然与导航并行、未明显拉长总耗时，但多一次派发和约 3.8 KB 返回文本；说明能力激活文档没有完全覆盖模型所需的脚本最小示例，或长文档不够易扫描。
3. **第 1 步返回偏冗长**：工具输出包含四页全部商品的 `allPrices` 数组，返回约 8.7 KB；提示可补充“工具返回只保留最终需要的字段与聚合值”。

若加入 Worker 那条约束，预计可进一步到 **4 步、0 报错、约 20 秒** 完成。该预测尚未实测。

## 5. 本次实际使用的带约束任务指令原文

```text
请同时完成以下三项独立调查，并生成一份简短汇总。

调查 A：商品价格
访问 https://books.toscrape.com/catalogue/page-{n}.html 其中 n 为 1、2、3、4。
分别找出每页价格最低的商品，给出完整书名和价格，计算四件商品的合计价格。

调查 B：动态网页
访问 https://quotes.toscrape.com/js/page/{n}/ 其中 n 为 1、2、3、4。
以实际渲染的名言卡片为准，统计全部名言数量，以及 Albert Einstein 和 J.K. Rowling 各自出现的次数。
不得访问普通 HTML 版本或读取脚本内嵌数据。

调查 C：软件版本
访问 npm 官方 Registry 的以下四个版本详情：chalk 4.1.2、chalk 5.3.0、node-fetch 2.7.0、node-fetch 3.3.2。
统计各版本 dependencies 的直接依赖数量，计算两个包升级前后的依赖总数变化。

最终只输出三张简短表格和各自的结论。如果部分页面失败，明确列出失败页面，继续完成其他部分。尽量在一分钟内完成。

执行约束（必须遵守，目标是走最短路径、避免无效探索）：
1. 先规划最短路径再行动，不要输出计划。禁止预防性环境检查：除非任务明确需要 Office/数据分析/打包运行时，或上一步已报命令/依赖缺失，否则不要调用 load_workspace_dependencies；不要为了确认环境而执行 node --version、python --version 之类命令。
2. 每个工具调用都必须服务于最终答案或改变下一步决策；不要为了“看看帮助/环境”而调用工具。已激活能力返回的文档里已有的信息不要再查 help。
3. 独立子任务并行时使用 Promise.allSettled 或逐项 try/catch，保留成功结果；任何单个失败都不得丢弃其他已完成结果，也不得因此重复抓取。
4. 浏览器操作：先用 webpage_navigate({new_tab:true}) 打开标签并取得 session_id（webpage_execute 必须带 session_id）。需要逐页真实渲染时，直接在同一个 webpage_execute 脚本里用 ops.navigate(url) 循环，并轮询 location.pathname 与卡片数；不要用 ops.fetch(transport:"tab") 配 ops.query，它不会切换当前页面，query 读取的是当前 live DOM。
5. 静态 HTTP/JSON（调查 A、C）优先在 run_code 内直接使用 fetch，避免启动 pwsh/node 子进程；只有 fetch 不可用或必须 shell 时才用 pwsh。
6. 严格控制在 1 分钟内：目标 3–4 个模型回合完成。把关闭标签页等收尾动作并入采集脚本或同一回合，不要单独占一个回合；若时间/步数接近预算，放弃可选优化，直接交付正确结果。
7. 浏览器脚本有静态守卫，禁止动态成员赋值（如 counts[x] = n）；计数改用 Map、数组 reduce 或显式判断。
8. 一切以本次实际请求/渲染为准，不要依赖历史结果。
```
