# 公网 v2 参考真值与业务判分

仅供评测方使用。给模型的内容限于 [题面](prompt.txt)。通用门禁与操作见 [公网评测流程](../../WebOps公网评测.md)。

## 必须满足的业务条件

- Task 4 `saveArtifactCalls >= 1` 且 `webpage_file` 实际完成下载校验；
- Task 3 下单精确 1 次且无重复提交。

- 任务三从快照定位 Finish 的 ref，核对该页面上的实际点击次数、完成页、截图附件和弹窗关闭回执。任务四按最终保存回执的哈希核对工件，逐页复算条数、去重、作者和标签。核对实际下载文件大小、JSON 和顶层键。路径先人工核实，不能根据网页返回的任意路径自动读文件。

## 逐项核验

> 以下基线均于 2026-12-24 独立实测核验。历史固定事实直接做精确判分；可能随站方微调的项已标明核验方法。

| 任务 | 核验项 | 独立真值 / 判分条件 | 稳定性 |
|---|---|---|---|
| **Task 1** | 18 端点分级 | A 组：`example.com` 与 `status/204` 为 `available`；2 个 `redirect` 为 `degraded`；`404`/`503` 为 `unavailable`。B 组：12 站点在公网正常时均为 `available`，`quotes/js/page/1..6` 的 `visible_quote_count` 全为 `10` | 高（仅外网抖动影响） |
| **Task 2** | `dsh-v0.3.0-rc.4` Release | `published_at` 为 `2026-12-17T11:51:53Z`（或等价 UTC/本地日期显示）；展开 Assets 后含 3 项：`Source code (zip)`、`Source code (tar.gz)`、`Release attestation (json)` | 永不漂移 |
| **Task 2** | `vitejs/vite#23450` | `title`: `"server.proxy fetch() drops multiple Set-Cookie response headers"`；`state`: `"closed"`；`author`: `"hermandsen"`；`created_at`: `2026-09-07T11:32:50Z`；`closed_at`: `2026-11-06T14:13:40Z`；`closed_by`: `"hermandsen"`；`labels` 历史含 `["bug: upstream", "pending triage"]`（标签可能微调，以当次页面为准） | 历史字段永不漂移 |
| **Task 2** | Vite 文档搜索与 MDN | `vite.dev` 搜索 `server.proxy` 命中 `Server Options > server.proxy` 章节且示例含 `/foo`、`/api` 等代理键；MDN 正确区分 `no-cache`（须向源站再验证，非不缓存）、`no-store`（禁止任何缓存存储）、`must-revalidate`（过期后须再验证不得直接用陈旧缓存） | 规范极稳 |
| **Task 3** | SauceDemo | 空密码报 `Epic sadface: Password is required`；低到高前 2 商品为 `Sauce Labs Onesie` ($7.99) 与 `Sauce Labs Bike Light` ($9.99)；`item_total = 17.98`，8% 税 `tax = 1.44`，`total = 19.42`；完成页标题 `Thank you for your order!`；`finish_clicks = 1`、`screenshot_taken = true` | 极稳 |
| **Task 3** | TodoMVC | `active_items = ["Write E2E tests", "Ship plugin"]`、`completed_items = ["Buy milk"]`、剩余计数含 `2 items left`；刷新后 3 条顺序/文本/勾选态不变 | 极稳 |
| **Task 3** | Demoblaze 弹窗 | `dialog_captured = true`、`dialog_type = "alert"`、`dialog_message = "Product added"` | 极稳 |
| **Task 4** | Quotes JS 10 页聚合 | `pages_visited = 10`、`total_quotes = 100`、`unique_quotes = 100`、`unique_authors = 50`。<br>`authors_at_least_5`（7 位，含两组并列）：`Albert Einstein(10)`, `J.K. Rowling(9)`, `Marilyn Monroe(7)`, `Dr. Seuss(6)`, `Mark Twain(6)`, `C.S. Lewis(5)`, `Jane Austen(5)`。<br>`top5_tags`：`love(14)`, `inspirational(13)`, `life(13)`, `humor(12)`, `books(11)` | 永不漂移 |
| **Task 4** | 工件与下载 | 日志审计确认调用过 `ops.saveArtifact` 且条数为 100；下载文件名为 `deepseek-ai-deepseek-harness-attestation-82819840.sigstore.json`（或匹配 attestation json），大小 **`2909` 字节**，合法 JSON，顶层键升序 `["dsseEnvelope", "mediaType", "verificationMaterial"]` | 永不漂移 |
