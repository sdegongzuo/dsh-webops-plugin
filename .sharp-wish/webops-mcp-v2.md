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
