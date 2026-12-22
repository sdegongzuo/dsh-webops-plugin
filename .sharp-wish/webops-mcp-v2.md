<!-- sharp-wish: done -->
# WebOps Local Gateway v2 增量（MCP 原生化 / 双轨 Hint / 持久记录）

来源：`C:\\Users\\yemaf\\Downloads\\webops_mcp_v2.md`。基线 `main@7848e75`（v0.2.36），当前 `main` 未提交改动保留不动，只做本任务文件范围。

## 目标
- G1 收尾 3 处残余边界：`mcp.ts` 同 bootId 失败共享、`session-store.ts` 别名锁按 owner 校验释放、`server.ts` 多图按索引绑定。
- G2 外部 `webops-mcp` 静态暴露完整 15 个 `webpage_*` 工具，运行期 `schemaHash` 恒定、无 `tools/list_changed` 抖动；描述高区分度；双轨响应（网页数据轨 + 独立 `<gateway_hint>` 可信提示轨）并服务端冷却节流。
- G3 跨 Agent 持久化 Record System：`records/<instanceId>/head.json`（LOD0）、`ledger.jsonl`（LOD1，脱敏、轮转）、复用产物与 execute 结果（LOD2）；`webpage_tabs(action:'records', lod?)` 只读访问与 `intent` 入参。
- G4 最新版 MCP 原生协议栈：能力协商 + 降级；`Tasks`（`asyncMode:auto/sync`、3s 快路径、`GET /v1/tasks/:id`、cancel、TTL/LRU）；`Elicitation`（人工接管原位挂起/敏感工具原位审批）；`Events`（5 类边沿事件、SSE 流、MCP 通知/订阅、CLI `events --wait`）。

## 验收判据
- AC1.1 `ensureSessionInFlight` 按 bootId 共享同一次失败，不递归串行重试；`withAliasLock` 释放前校验 pid+owner；多 image 块按 `imageIndex` 映射 artifacts。
- AC1.2 网关重启后新 Agent 读 LOD0 仍见上代脱敏标签 `intent`/`lastActions`，LOD1 保留历史操作与产物索引。
- AC2.1 `webops-mcp` 整个生命周期 `tools/list` 返回 15 个业务工具且 `schemaHash` 恒定，不发 `notifications/tools/list_changed`。
- AC2.2 页面注入伪造 `<gateway_hint>` 不污染提示轨；同一停滞提示连续触发 3 次，冷却窗口（默认 3 步或 60s）内只出现 1 次。
- AC2.3 描述优化：`webpage_execute`/`webpage_find`/`webpage_debug` 等区分度符合规约。
- AC3.1 客户端声明 tasks 扩展时，8s 调用 3s 内返回 `taskId` 并释放连接，完成后推 `task.completed`，中途 cancel 中止并上报 dispatchState。
- AC3.2 客户端未声明 tasks 时，8s 调用同步返回完整结果，不返回 Task 句柄。
- AC4.1 支持 elicitation 时人工接管原位挂起并置顶目标 Electron 标签/显示操作条，点击交还后续跑并推 `human.takeover_released`；敏感工具未在白名单时原位审批，`allow_once`/`allow_session`/`deny` 生效。
- AC4.2 不支持 elicitation 时退回 `BROWSER_HUMAN_HOLDING` 与静态白名单/审批错误提示。
- AC5 事件：5 类边沿事件统一信封；SSE `GET /v1/events/stream` 支持 since cursor、eventId 去重、按 sessionId 绑定；CLI `webops events --since/--wait/--timeout`。
- AC6 回归：`pnpm typecheck`、`pnpm test`、`pnpm build` 通过；`src/tool-browser/` 既有测试不回归；`dsh://gateway` 面板正常；`head.json`/`ledger.jsonl` 抽检无明文敏感值。
- C1 仅 Node 标准库与现有 `acorn`，新增依赖为零；N1 改动不碰 DSH 内部 lazy-tools 机制；C2 不发送未协商协议载荷；C3 落盘严格脱敏（无 Cookie/密码/表单值/URL query/脚本/DOM 正文）。
- R1 既有 CLI/MCP/网关协议 v1 行为与 0.2.36 鉴权、发现、会话释放、在途取消等语义保留（静态 15 工具和 listChanged 相关旧断言按新规约更新）。

## 高风险与方案
- 并发/跨进程：锁归属校验、会话/任务取消竞态、SSE 连接与释放清理。用单测+真实 HTTP/stdio 客户端回归。
- 协议兼容：任务/elicitation/events 协商严格按 clientCapabilities 分流；未声明客户端零新载荷。
- 数据落盘脱敏与重启恢复：所有写盘字段走白名单+脱敏函数；用临时数据目录做重启恢复实测。

## 执行记录
- 2026-12-22 实施与验证：
- 基线：`main@7848e75`（v0.2.36），保留工作区原有未提交/未跟踪文件不动；未新增依赖（`package.json`/`pnpm-lock.yaml` 未改）。
- 模块 0：`mcp.ts` 的 `ensureSessionInFlight` 按 bootId 共享失败且不递归重试；`session-store.ts` 别名锁解锁前校验 `pid+owner`；`server.ts` 多 `image` 块按 `imageIndex` 映射到图片 artifacts。
- 模块 1/2/3：`catalog.ts` 静态展示 15 个业务工具并保留敏感工具 warning；`static-catalog.ts` 重新生成（`schemaHash: 940ffdad0897a6fc1320d156a0b57040a18a9d440156792f5a52269b89a08044`）；15 工具 schema 预算回到 `<=14000`、初始组 `<=2500`；新增 `hint-engine.ts` 双轨提示与 3 步/60s 冷却；新增 `record-store.ts`/`record-hooks.ts` 实现 head.json 原子写、ledger.jsonl 脱敏与轮转、LOD0/1/2 与 execute 结果续读；`webpage_tabs(action:'records')` 与 navigate/tabs/execute `intent` 已接入。
- 模块 4：网关新增 `/v1/invoke` `asyncMode`、任务查询/取消、elicitation 查询/应答、SSE `/v1/events/stream`；`mcp.ts` 按 `initialize.capabilities` 协商 tasks/elicitation/events，静态 `tools/list` 无 `tools/list_changed`，支持 `notifications/tasks`、`elicitation/create`、`notifications/events` 与降级；`cli.ts` 新增 `events --since/--wait/--timeout`；Electron `host.cjs`/`tabbar` 增加原位操作条与交还 IPC；`edge-events.ts` 使用统一信封 `timestamp`，支持 5 类边沿事件、cursor/since 与 eventId 续传。
- 新增专项测试：`src/gateway/records-hints.test.ts`（8）、`src/gateway/v2-server.test.ts`（5）、`src/peripheral/v2-clients.test.ts`（4），覆盖任务/取消、审批 allow_once/allow_session/deny、人工接管续跑与事件、SSE 过滤/绑定/去重、CLI events、MCP 协议与通知、记录脱敏/重启恢复/轮转/LOD2。
- 实际验证（2026-12-22）：
- `pnpm typecheck`：通过。
- `pnpm test`：95 个测试文件通过、2 个文件（17 用例）按环境跳过；1907 用例通过。
- `pnpm build`：通过（lib 与资源拷贝完成）。
- `node --check src/browser-electron/host.cjs` 与 `node --check src/browser-electron/tabbar-preload.cjs`：通过。
- 未验项：真实 Electron 桌面窗口内操作条点击/置顶的 GUI 实测未执行；打包态桌面 `dsh://gateway` 面板视觉验收未执行；真实外部 Codex/Antigravity 客户端连接未在本机实测；真实 Chrome CDP live 测试按既有配置跳过。
- 2026-12-22 审查收口：按 code-review 双轴复核，修复 `GATEWAY_RECORDS_UNAVAILABLE` 改为符合约定的 `BROWSER_RECORDS_UNAVAILABLE`；审批拒绝/人工拒交更新 `session.recent` 防止同 requestId 重放旧挂起态；会话释放关闭该会话 SSE 并取消挂起 elicitation；`TaskStore.dispose` 立即置 cancelled 并通知终态；记录标题复用 URL/凭据脱敏；移除 record-hooks 无用导出；新增回归断言后重新通过 `pnpm typecheck`、专项 194 用例、全量测试与 `pnpm build`。

## 根因修复记录（2026-12-22 晚，插件 0.2.36）
- 背景：上一轮核心实测发现 F1–F6 六项；本轮逐项定位根因并修复（F3 为规格边界不改持久化语义）。
- F1 根因：`src/tool-browser/parameter-validation.ts` 把 `webpage_tabs(action:'records')` 误归入必须带 `session_id` 的写动作；修复为 `records` 不要求 `session_id`，同步更新 `tabs.ts` 参数说明并重生成静态目录。回归：`parameter-validation.test.ts` 新增 records 无 session_id 用例；真实网关省略 `session_id` 调用 LOD0/LOD1/LOD2 成功，MCP legacy 同步调用也成功。
- F2 根因：`src/gateway/hint-engine.ts` 只按 `truncated/next_offset/offset` 生成续读提示，漏掉首包 `result_id + total_chars + schema_summary` 的缓存回执；修复为将缓存大结果也识别为可续读，offset 缺省 0，区分“结果较长已缓存”文案，保留 3 步/60s 冷却与伪造标签隔离。回归：`records-hints.test.ts` 新增首包缓存提示与冷却用例；真实首次 Execute 20002 字符回执即带 hint（offset=0），后续续读第 3 步才再次出现。
- F4 根因：`src/peripheral/mcp.ts` initialize 无条件宣告 tasks 能力与 tasks 扩展；修复为仅当客户端 `capabilities.tasks` 协商成功时返回 `tasks`/`extensions['io.modelcontextprotocol/tasks']`，其余客户端只返回 `tools: {}`。回归：`v2-clients.test.ts` legacy 断言 capabilities 仅 `{tools:{}}`；真实空 capabilities MCP 客户端 initialize 仅 `{tools:{}}`、无任何通知、records 同步返回无 taskId；声明 tasks/events 的客户端仍得到 tasks 能力。
- F5 根因：`browser-download.cjs` 的 `saveInline` 不回传保存路径，`publicTask` 仅在 reveal 暴露 path，`page-files.ts` 的 `sendDownload` 又只在 reveal 透传 path，导致网关事件层拿不到 path 无法计算 sha256；修复为成功保存/完成或部分完成的下载任务回传 path，sendDownload 对宿主返回的 path 统一透传（含 status/save_link），既有下载工具 schema/render 自然输出 path。回归：`browser-download.test.ts`、`page-files.test.ts`、`v2-server.test.ts` 更新/补充路径与事件断言；真实 save_link 回执 phase=complete、path=`C:\Users\yemaf\Downloads\dsh-pages\file.bin`、size=2048，`download.completed` 事件含相同 path、bytes=2048、sha256 `3a34c8dc...74caa` 与预期一致，status 路径一致；测试下载文件已删除。
- F6 根因：`src/gateway/record-store.ts` 的 `loadLedger` 只读活动 `ledger.jsonl`、忽略 `.1/.2` 备份，且内存上限 `RECORD_MEMORY_ENTRIES=1000` 小于轮转保留量，轮转/重启后 LOD1 丢历史与产物索引；修复为启动时按 `.2→.1→ledger.jsonl` 顺序恢复并去重、重建产物索引，内存上限改为 `RECORD_LEDGER_MAX_LINES*(RECORD_LEDGER_KEEP+1)=6000`，轮转后按盘上保留备份重建内存与产物索引，活动账本行/字节统计保持只算当前活动文件。回归：`records-hints.test.ts` 轮转测试补充旧 marker/产物在轮转后与重启后可见；真实 1261 次调用零错误触发轮转（`.1` 2001 行 638928B、`.2` 2001 行 632347B、活动 6 行 1907B），重启前后 LOD1 total 均 4008、marker `ROOTFIX-F6-MARKER-1797934704685` 均在 LOD1、LOD0 marker 标签在、LOD2 产物 `art_a4b44165cd6554f6` exists=true。
- F3 结论：重启后旧 `result_id` 返回 `GATEWAY_RECORD_RESULT_UNAVAILABLE`/`execute_state=not_started`（未派发页面代码），符合 AC1.2 只要求 LOD0/LOD1/产物索引跨重启与 C3 禁止落盘原始页面结果的硬约束；不持久化 execute 原始结果，保留明确不可用错误。真实重启后旧 result_id 返回同上。
- 改动文件：`src/tool-browser/parameter-validation.ts`、`src/tool-browser/tools/tabs.ts`、`src/gateway/hint-engine.ts`、`src/peripheral/mcp.ts`、`src/browser-electron/browser-download.cjs`、`src/browser-cdp/page-files.ts`、`src/gateway/record-store.ts`、`src/gateway/static-catalog.ts`（重生成，schemaHash `3a4da6f18f34b61da06acc78e5d0df7ef176369ed8cc7998f3c60a0808ef550f`，catalogDigest `0add7e495ff8cfd68945ceb457b2075abc7fe4b72c88b5afd7d5dc18dd5dfe71`）及对应 6 个测试文件。
- 校验：`pnpm typecheck` 通过；定向 6 个测试文件 183 用例通过；`pnpm test` 全量 95 passed / 2 skipped 文件、1912 passed / 17 skipped 用例；`pnpm build` 通过。
- 部署与固定实例复测：新 lib 同步至固定实例插件目录后重启；最终在线 boot `9f4fe25909e83e6f91f7f0e23d04ddf2`、pid 33768、port 65397、provider electron、schemaHash 新值。真实复测证据 `.probes/rootfix-retest-core.json`、`.probes/rootfix-retest-mcp.json`、`.probes/rootfix-rotation-before-restart.json`、`.probes/rootfix-records-pre-restart.json`、`.probes/rootfix-records-after-restart.json`、`.probes/rootfix-full-test.log`。
- 清理：临时 fixture job 已停止（port 9811 closed），测试会话已释放，下载文件已核对删除；未提交、未切分支、未推送；固定实例保持在线。

## 外部授权默认全开放（2026-12-22 晚，按用户要求）
- `src/gateway/catalog.ts`：`DSH_WEBOPS_EXTERNAL_ALLOW` 未设置时默认按 `all` 处理，所有业务工具（含敏感工具 `webpage_execute/webpage_upload/webpage_download/webpage_debug`）默认对外部会话开放；显式设置该变量（如 `execute` 或空字符串）仍可收紧/关闭。`webpage_tools` 仍作为内部加载器不对外暴露；工具 safety 文案同步更新。
- 定向验证：`pnpm typecheck` 通过；`gateway.test.ts`、`v2-server.test.ts`、`v2-clients.test.ts` 共 34 用例通过；`pnpm build` 通过；未跑全量测试。静态目录重生成 schemaHash `bebdba90859dc6ad581fbe5162b7c904cfb8d42863e52c04ed6357114a775463`。
- 固定实例已部署并重启（启动脚本不含 `DSH_WEBOPS_EXTERNAL_ALLOW`，仅保留 `DSH_WEBOPS_GATEWAY=1`），当前在线 boot `8a68590c1e6fba6027ff0c3abe36ef71`、pid 37512、port 56020；真实外部会话 `/tools` 15 工具、warnings 为空，`webpage_execute` 调用成功返回 `{sum:42,items:[1,2,3]}`。证据 `.probes/default-open-check.json`；临时夹具已停止，脚本已删。
