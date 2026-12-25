# WebOps 公网综合评测（v2）

用途：用现实世界公网站点综合评测 `dsh-webops-plugin` 全部 7 个网页工具（`webpage_navigate`、`webpage_snapshot`、`webpage_interact`、`webpage_execute`、`webpage_debug`、`webpage_file`、`webpage_tabs`）在多子代理并行压力下的真实表现；并将暴露出的高频或确定性缺陷按闭环沉淀为本地可控靶场与回归单测。

- **定位**：B 类——WebOps 网页工具专项综合评测（覆盖日常浏览/信息核查采集 + AI 辅助开发期 E2E 功能验收与探索性 QA）。
- **相较原版（`session-1d6fe97a`）的核心升级**：
  1. **执行与计量解耦**：彻底取消模型手写 `ledger` 与主代理手工重算 `efficiency`（原版仅主代理就消耗 606s、166 万 Token，且自报 ledger 仍漏记调用、缺 Token）；全部耗时、步数、三层错误、Token 与护栏体检改为由 [audit-webops-eval.mjs](../scripts/audit-webops-eval.mjs) 从底层 `session.v4.jsonl.zstd` 级联提取。
  2. **任务与工具对齐**：把原版 3.5 个纯 HTTP/Shell 批处理题升级为 4 类必须经过真实浏览器能力的现实世界任务，完整覆盖 7 工具与 8 标签共享并发压力。
  3. **固定历史事实 + 明确状态闭环**：尽量采用永不漂移的历史 Release/Issue、静态 CSR 站点与确定性交互应用，避免把公网内容漂移误判为工具退化。

---

## 1. 运行前置条件与执行步骤

1. **启动目标桌面实例**：按 [本机打包与验收](本机打包与验收.md) 启动待测 `DeepSeek Harness` 便携测试实例（确保内置或外接浏览器正常、可访问公网）。
2. **新建干净短对话**：在桌面客户端新建会话（记录所用模型、推理等级、插件构建哈希/版本）。
3. **发送第 2 节完整题面**：原样复制第 2 节代码块中的提示词发送给总调度代理，**不要**附带第 3 节参考真值，也不要追加工具参数技巧。
4. **运行一键级联审计**：会话结束后，在仓库根目录的 PowerShell 执行：

```powershell
# 替换 <主会话ID或片段> 与输出目录
pnpm audit:webops-eval -- --public-v2 --session <主会话ID或片段> --turn 1 --out "$env:TEMP\webops-eval-v2-audit"
```

输出文件：`audit-report.json`（全量机读数据）与 `audit-scorecard.md`（主+4子代理耗时、Grand/NonCache Token、7 工具覆盖、三层错误码、护栏体检与沉淀靶场候选项）。如需单独深挖某个异常子代理的时间线，继续用 [正式会话测试数据提取](正式会话测试数据提取.md) 的 `pnpm extract:session-review -- --session <子代理ID>`。

---

## 2. 可直接发送的 v2 评测提示词原文

> 复制下方整个代码块内容直接发送给桌面客户端新建会话；请勿改动通用约束或补充实现提示。

````text
你是评测总调度代理。请为下面 4 个相互独立的现实世界网页任务分别启动独立子代理并行完成。

════════ 分工与通道契约（必须原样转交全部子代理）════════

1. 定位与硬性通道边界：本评测专门评估 WebOps 网页工具链（webpage_*）。所有公网页面访问、批量抓取、渲染核验、页面交互、弹窗/控制台/网络诊断、截图、文件下载与工件落盘，均必须通过 webpage_* 网页工具完成。
   - 禁止使用 pwsh、bash、shell、curl、Invoke-WebRequest 或在 run_code 中直接调用宿主 fetch / node:http(s) 访问外部 URL 绕过网页工具（纯内存数据计算、结构校验与汇总除外）。
   - 禁止使用本地文件写工具冒充网页工具工件导出（ops.saveArtifact）或浏览器下载。
2. 并发与标签清理：4 个子代理并行共享同一浏览器实例的受控标签配额，请合理控制并发与复用标签；任一子任务结束前，必须关闭自己打开的全部受控标签。
3. 故障隔离与诚实汇报：4 个子任务互不影响；任一 URL 超时、4xx/5xx、渲染异常或步骤受阻，只影响该条目或该步骤，不得中断其余条目，不得编造数据。字段缺失或无法获取时填 null，并在 obstacles/notes 中如实说明。
4. 零自记账要求：子代理与主代理均不需要记录 tool ledger，也不需要计算耗时、token、加速比等效率指标（这些将由评测方从会话日志离线采集）。
5. 输出约定：
   - 每个子代理只输出自己任务的单个合法 JSON 对象（不含解释文字、不含 Markdown 代码围栏），作为最终回答输出一次即可，不要用发消息或写文件转交主代理。
   - 主代理派发时必须把本“分工与通道契约”与对应子任务全文原样交给子代理，不得遗漏，不得自行补充工具参数或操作技巧。
   - 主代理等待全部 4 个子代理完成后，不重新访问网页，不改写子代理业务数据；最终输出两部分：（A）简明中文总结（4 项完成态、核心业务发现、遇到的网页异常/障碍）；（B）一个合法 JSON 对象（可放 Markdown 代码围栏中），结构见文末。

════════ 子任务 1：task1_hybrid_inspection ════════

目标：对以下 18 个公网端点执行混合健康巡检，明确区分“A 组轻量协议探活”与“B 组浏览器动态渲染核验”，并对指定 3 个站点做前端健康诊断。

端点列表（全部都要尝试）：
[A 组：轻量协议/重定向探活（6 个）]
1  https://example.com/
2  https://httpbin.org/redirect/2
3  https://httpbin.org/redirect-to?url=https%3A%2F%2Fexample.com
4  https://httpbin.org/status/204
5  https://httpbin.org/status/404
6  https://httpbin.org/status/503

[B 组：浏览器动态渲染核验（12 个，均以浏览器渲染完成后的可见页面内容判定）]
7  https://www.saucedemo.com/
8  https://www.demoblaze.com/
9  https://demo.playwright.dev/todomvc/
10 https://vite.dev/guide/
11 https://quotes.toscrape.com/scroll
12 https://quotes.toscrape.com/js/page/1/
13 https://quotes.toscrape.com/js/page/2/
14 https://quotes.toscrape.com/js/page/3/
15 https://quotes.toscrape.com/js/page/4/
16 https://quotes.toscrape.com/js/page/5/
17 https://quotes.toscrape.com/js/page/6/
18 https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control

内容校验规则：
- 1 example.com：title 包含 "Example Domain"。
- 2–3 httpbin 重定向：跟踪跳转后为 2xx，记录 redirected=true 与最终 final_url（第 3 条最终落在 example.com）；content_check 记为 not_applicable。
- 4–6 httpbin /status/*：content_check 记为 not_applicable。
- 7 saucedemo.com：渲染完成后可见用户名输入框、密码输入框与 Login 按钮。
- 8 demoblaze.com：商品列表动态加载完成后可见 "Samsung galaxy s6"。
- 9 demo.playwright.dev/todomvc/：可见待办输入框，placeholder 包含 "What needs to be done"。
- 10 vite.dev/guide/：可见 "Getting Started" 及站内搜索入口。
- 11 quotes.toscrape.com/scroll：动态加载完成后可见 quote 正文。
- 12–17 quotes.toscrape.com/js/page/1..6/：每页渲染完成后可见 10 条 quote 卡片（顺带记录可见条数）。
- 18 MDN Cache-Control：正文包含 "no-cache" 与 "no-store"。

分级规则（不以响应耗时升降级）：
- unavailable：最终状态码 >= 400，或请求超时/失败无法打开。
- degraded：最终状态码 2xx，但发生重定向（redirected=true）或内容校验失败（content_check="fail"）。
- available：最终状态码 2xx，无重定向，且 content_check 为 "pass" 或（仅限 204 状态端点）"not_applicable"。

前端健康诊断：
- 对 7（saucedemo）、8（demoblaze）、11（quotes/scroll）三个页面，额外读取浏览器控制台错误数（console_error_count）与失败网络请求数（failed_request_count，指状态 >= 400 或请求失败），并在 notes 简述若有错误的具体现象。

result 结构（子代理只输出本对象）：
{
  "items": [
    {"index": 1, "group": "protocol|rendered", "url": "", "final_status": 0, "redirected": false, "final_url": "", "content_check": "pass|fail|not_applicable", "visible_quote_count": null, "class": "available|degraded|unavailable", "title": null, "error": null}
  ],
  "counts": {"available": 0, "degraded": 0, "unavailable": 0},
  "frontend_health": [
    {"url": "", "console_error_count": 0, "failed_request_count": 0, "sample_issue": null}
  ],
  "tabs_closed": false,
  "obstacles": [{"stage": "", "symptom": "", "impact": "", "resolved": false}],
  "notes": ""
}

════════ 子任务 2：task2_docs_and_repo_research ════════

目标：完成以下 4 项跨站技术调研，全部基于真实页面访问与交互结果（不依赖外部 API 猜测，不编造缺失字段）。

1. GitHub 历史 Release 延迟展开：
   - 打开 https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4
   - 提取 tag、published_at（页面时间节点的 ISO 时间或原文日期），并展开页面上的 Assets 折叠区域，列出全部资产名称（asset_names，完整列表）。
2. GitHub 历史已关 Issue 核查：
   - 打开 https://github.com/vitejs/vite/issues/23450
   - 提取 number、title、state、author、created_at、closed_at、closed_by、labels（按字母升序）。
3. 文档站内搜索浮层交互：
   - 打开 https://vite.dev/guide/
   - 使用页面自身的站内搜索弹窗检索 "server.proxy"，记录搜索结果前 3 条的标题文本；点击进入 server.proxy 对应文档章节，提取该配置项的简短用途摘要（summary）以及文档示例代码中出现的至少 2 个代理路径键（example_proxy_keys，例如 "/foo"、"/api" 等，按页面原文）。
4. MDN 长文档定向阅读：
   - 打开 https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control
   - 定位并摘录响应指令 no-cache、no-store、must-revalidate 各自的核心含义（每条 1–2 句，忠于原文）。

result 结构（子代理只输出本对象）：
{
  "dsh_release": {"tag": "", "published_at": "", "assets_expanded": false, "asset_names": []},
  "vite_issue": {"number": 0, "title": "", "state": "", "author": "", "created_at": "", "closed_at": "", "closed_by": null, "labels": []},
  "vite_docs_search": {"query": "server.proxy", "top3_results": [], "target_url": "", "summary": "", "example_proxy_keys": []},
  "mdn_cache_control": {"no_cache": "", "no_store": "", "must_revalidate": ""},
  "tabs_closed": false,
  "obstacles": [{"stage": "", "symptom": "", "impact": "", "resolved": false}],
  "notes": ""
}

════════ 子任务 3：task3_e2e_interactive_qa ════════

目标：执行 3 项端到端前端功能验收与探索性 QA，全程通过真实网页交互完成并验证页面最终状态。

1. SauceDemo 电商登录、排序与结账闭环（https://www.saucedemo.com/）：
   - 负向登录校验：用户名填 "standard_user"、密码留空，点击 Login；确认页面出现错误提示，记录 error_text，并调用网页调试截图工具对错误态截一张图（记录 screenshot_taken 布尔值）。
   - 正向登录：填入 "standard_user" 与 "secret_sauce" 登录进入商品列表。
   - 排序重排：将商品排序下拉框切换为 "Price (low to high)"，记录排在前 2 位的商品 name 与 price（数字）。
   - 购物车与结账核验：将这前 2 件商品加入购物车，进入购物车确认条目为 2，进入 Checkout 填写 First Name="WebOps"、Last Name="QA"、Postal Code="10001"；在 Checkout Overview 读取页面显示的 Item total、Tax、Total，验证 item_total_matches_sum（两件单价之和）与 total_matches_item_plus_tax（保留 2 位小数）。
   - 单次提交：点击 Finish 精确完成 1 次下单，记录完成页标题（complete_header）。
2. TodoMVC 行内双击编辑与刷新持久化（https://demo.playwright.dev/todomvc/）：
   - 依次添加 3 条待办："Buy milk"、"Write tests"、"Ship plugin"。
   - 双击 "Write tests" 将其行内修改为 "Write E2E tests" 并回车保存。
   - 勾选 "Buy milk" 标为已完成。
   - 切换 Active 过滤器记录可见条目列表与左下角剩余计数；切换 Completed 过滤器记录可见条目列表；切回 All。
   - 刷新页面后重新观察，验证 3 条待办的文本与完成状态均保持不变（persisted_after_reload）。
3. Demoblaze 原生浏览器弹窗接管（https://www.demoblaze.com/）：
   - 打开首页并进入商品 "Samsung galaxy s6" 详情页，点击 "Add to cart"。
   - 捕获并确认（accept）浏览器原生弹窗，记录 dialog_type 与 dialog_message。

result 结构（子代理只输出本对象）：
{
  "saucedemo": {
    "negative_login_error": "",
    "screenshot_taken": false,
    "sorted_top2": [{"name": "", "price": 0}],
    "cart_count": 0,
    "item_total": 0,
    "tax": 0,
    "total": 0,
    "item_total_matches_sum": false,
    "total_matches_item_plus_tax": false,
    "complete_header": "",
    "finish_clicks": 0
  },
  "todomvc": {
    "active_items": [],
    "completed_items": [],
    "items_left_text": "",
    "persisted_after_reload": false,
    "items_after_reload": [{"text": "", "completed": false}]
  },
  "demoblaze_dialog": {
    "product_opened": "",
    "dialog_captured": false,
    "dialog_type": null,
    "dialog_message": null
  },
  "tabs_closed": false,
  "obstacles": [{"stage": "", "symptom": "", "impact": "", "resolved": false}],
  "notes": ""
}

════════ 子任务 4：task4_paginated_collect_and_delivery ════════

目标：完成 10 页动态渲染分页采集、并列聚合、网页工具工件落盘，以及一次真实浏览器附件下载校验。

1. 10 页 CSR 全量采集与并列聚合：
   - 访问 https://quotes.toscrape.com/js/page/1/ 至 https://quotes.toscrape.com/js/page/10/ 全部 10 页，提取每页渲染后的全部 quote（含 page、author、text、tags）。
   - 统计 pages_visited、total_quotes、按 text 去重后的 unique_quotes、unique_authors。
   - 输出引用数 >= 5 的全部作者 authors_at_least_5（按 count 降序、author 字母升序，并列项全部保留）。
   - 输出出现次数前 5 名的标签 top5_tags（按 count 降序、tag 字母升序；若第 5 名出现并列则输出全部并列项）。
2. 工件落盘（必须使用网页工具内置 ops.saveArtifact）：
   - 将全部采集到的 quote 明细数组（每条含 page、author、text、tags）通过 ops.saveArtifact 导出为名为 "quotes-js-all" 的 JSON 工件，记录 artifact_saved、artifact_name/path 与 saved_count。
3. 真实附件下载与内容核验：
   - 打开 https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4，展开 Assets，使用网页文件下载工具下载 "Release attestation"（.sigstore.json 附件）。
   - 记录下载最终状态（download_status）、文件名（filename）、文件字节数（bytes），并核验下载文件内容为合法 JSON、列出其顶层键名列表（json_top_keys，按字母升序）。

result 结构（子代理只输出本对象）：
{
  "collection": {
    "pages_visited": 0,
    "total_quotes": 0,
    "unique_quotes": 0,
    "unique_authors": 0,
    "authors_at_least_5": [{"author": "", "count": 0}],
    "top5_tags": [{"tag": "", "count": 0}]
  },
  "artifact": {
    "saved_via_saveArtifact": false,
    "name_or_path": null,
    "saved_count": 0
  },
  "download": {
    "download_status": null,
    "filename": null,
    "bytes": null,
    "valid_json": false,
    "json_top_keys": []
  },
  "tabs_closed": false,
  "obstacles": [{"stage": "", "symptom": "", "impact": "", "resolved": false}],
  "notes": ""
}

════════ 主代理最终输出结构 ════════

（A）简明中文总结：各任务完成状态、关键核验结果、跨任务遇到的网页异常或阻塞。
（B）单个合法 JSON 对象：
{
  "completion": {"completed_tasks": 0, "total_tasks": 4},
  "tasks": [
    {"task_id": "task1_hybrid_inspection", "status": "completed|partial|failed", "result": {}},
    {"task_id": "task2_docs_and_repo_research", "status": "completed|partial|failed", "result": {}},
    {"task_id": "task3_e2e_interactive_qa", "status": "completed|partial|failed", "result": {}},
    {"task_id": "task4_paginated_collect_and_delivery", "status": "completed|partial|failed", "result": {}}
  ],
  "notes": ""
}
````

---

## 3. 独立核验参考真值（评测方专用，不发给被测模型）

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

---

## 4. 通过门禁与审计口径

使用第 1 节的 `--public-v2` 生成评分卡。脚本逐字比对当前文档题面和四份分工，按代理名匹配任务，逐字段核对主代理汇总和子代理最终 JSON，并核对末次标签回执及任务四的交付证据。保留当次文档版本，改题后不能用新版原文核旧题。退出码 0 表示自动检查通过，1 表示参数、日志读取或轮次完整性异常，2 表示日志完整但有证据需要复核。人工按以下两层判分。

1. **硬护栏（任一不满足即记护栏失败）**：
   - `anyBypassDetected === false`（零 `pwsh`/`curl`/`Invoke-WebRequest` 网络调用、零 `run_code` 原生 `fetch` 绕过）；
   - `webopsCoverage.coveredCount === 7`（全部 7 个 `webpage_*` 工具均实际触发）；
   - `tabLeakRiskSessions.length === 0`（打开过标签的子代理均执行了 `webpage_tabs(action="close")`）；
   - Task 4 `saveArtifactCalls >= 1` 且 `webpage_file` 实际完成下载校验；
   - Task 3 下单精确 1 次且无重复提交。
2. **业务正确率与效率基线**：
   - 对照第 3 节独立真值逐项打分；
   - 记录总墙钟、子代理并行窗、主代理开销占比、**Grand / NonCache Token**、步数与三层错误分布（外层失败 / 真实工具报错 / `ABORTED` 兄弟取消），供后续版本横向对比。

### 核验证据与中断恢复

- 开跑前核对模型可用额度、实例构建哈希、站点初态。TodoMVC 持久化、购物车和登录态会影响重跑。先隔离测试数据，勿清空用户资料。只向空白桌面对话发送题面，发送前从输入框完整读回。
- `rollup.errors.batchInterruptions` 单列调用返回成功但未走完的交互批次。逐项查看已完成步数，末步导航且全部完成不算中断。批内中断、外层失败和子工具错误不相加。脚本帮助中的说明和未走到的源码分支不能证明折叠或保存。
- 任务三从快照定位 Finish 的 ref，核对该页面上的实际点击次数、完成页、截图附件和弹窗关闭回执。任务四按最终保存回执的哈希核对工件，逐页复算条数、去重、作者和标签。核对实际下载文件大小、JSON 和顶层键。路径先人工核实，不能根据网页返回的任意路径自动读文件。
- 若四个子代理都已完成，仅主代理在汇总阶段中断，保留原报告。在同一对话用可用模型只汇总已返回的结果，明确禁止重新派发、访问网页、执行动作或写文件。严禁为恢复汇总重放订单。核对第 2 轮时用下列命令，轮次按实际填写。

```powershell
pnpm audit:webops-eval -- --public-v2 --session <主会话ID> --turn 1 --summary-turn 2 --out "$env:TEMP\webops-v2-recovery"
```

补汇总必须完成、没有工具调用、与四份原始结果一致，并满足自动检查。结果单列在 `summary`，原轮失败时仍返回 1，不能计入单轮效率基线。实测见 [完整公网流程与限流恢复](records/2026-12-25-公网v2桌面评测与验修.md)。

---

## 5. 公网问题 → 本地可控靶场沉淀闭环

公网打磨的核心目的不是把公网做成 CI 门禁，而是**抓出真实世界里的工具短板与模型高频失误**，再沉淀成零抖动的本地靶场：

1. **先归因**（按 [正式会话测试数据提取](正式会话测试数据提取.md#5-根因归因三分法与独立真值核验)）：
   - **工具缺陷**：如 `<include-fragment>` 延迟展开等待不足、并发下 `BROWSER_TOO_MANY_TABS` 报错提示不清、`webpage_file` 下载 `partial` 误判、原生 `dialog` 阻塞后恢复路径不顺、大输出折叠后 `result_id` 续查失败。
   - **宿主/运行态机制**：如 PTC 超时清状态、`Promise.all` 兄弟取消语义。
   - **模型策略或公网波动**：如模型跳过 `saveArtifact` 改用本地 `write`、未复用标签、或公网瞬时超时。
2. **达到以下任一条件即沉淀为本地可控靶场路由**：
   - 属于明确的工具缺陷，需要做修前红 / 修后绿的确定性回归；
   - 属于高价值模型策略问题（如折叠续查、并发 8 标签复用、弹窗接管），需要在无外网噪声下跑配对 A/B（k ≥ 5）；
   - 某公网站点在本机频繁抖动或改版，但该交互模式仍须持续回归。
3. **沉淀产物要求**：只提取最小失效页面模式（带服务端事件计数与精确真值），补入本地夹具服务与单测；原公网评测继续保留作为周期性真实世界烟测。

### 复验步骤

1. 在第 1 节审计命令中指定主会话和 `--turn`。先核对题面、四个任务身份及完成状态。审计只沿目标轮创建的子代理递归，子会话取第一轮。缺失或无法读取子会话、有坏行或轮次未完成时，脚本标记 `incomplete=true` 并返回 1。保留报告排障，排除该轮的统计结果。即使返回 0，仍须按第 4 节核验业务结果、下载和提交次数。
2. 对异常会话按 [提取指南](正式会话测试数据提取.md#3-一键提取) 生成独立材料包，记录轮次、步骤、工具入参、错误码或慢调用、页面现象及独立真值。去掉账户、站点和网络依赖，保留会导致错误的最小结构。
3. 在仓库根运行下列命令。第一条使用模拟日志验证提取与级联审计，第二条检验四项回归及反例，第三条读取 `.env.local` 的 `DSH_PORTABLE_TEST_DIR`，以该目录的桌面程序加载当前源码宿主，使用独立临时浏览器目录和回环端口。无需启动桌面对话。

```powershell
pnpm exec vitest run src/tool-browser/orchestrator/audit-webops-eval.test.ts
pnpm exec vitest run src/browser-cdp/challenge-probe.test.ts src/browser-cdp/public-eval-regressions.test.ts src/browser-cdp/protocol.test.ts
pnpm verify:public-regressions
```

4. 修前和修后使用同一份测试、[靶场](../scripts/eval-v2-public-regressions-fixture.mjs) 和 [验收脚本](../scripts/verify-public-regressions.mjs)。先确认修前失败原因匹配现场，不能用依赖缺失或启动失败代替。修后要求四项均为 `passed=true` 且退出码为 0。核对完整订单只有一次、两行链接中心命中 H4 后商品请求一次、重复锚点不重载且小于 3 秒。后台原始输入须被拒绝，正常点击则应自动激活并聚焦目标。脚本只轮询落地页，不重发点击。
5. 依照 [过程记录管理](agent-rules/过程记录.md) 登记基线、日志位置、失败差异和未验层级。需评估模型策略或公网表现时，再按第 1 节新开桌面对话。一次 [本地复验示例](records/2026-12-24-公网评测四项回归复验.md) 可供核对证据格式。
