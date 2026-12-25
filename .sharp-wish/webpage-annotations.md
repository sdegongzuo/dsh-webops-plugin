<!-- sharp-wish: verifying -->
# 桌面端网页标记评论并回传对话（一期）

- **G1**：用户在桌面端独立网页窗口（`browser-electron`）中可进入批注模式，悬停高亮并点选页面元素（支持空评论标记或填写修改意见，支持连续批注与编辑/删除），且**不污染网页 DOM / AX 快照 / `Page.captureScreenshot`**。
- **G2**：批注内容为**精简结构化文本**（含页面 URL、元素 tag/selector/role/name、可选原文摘录、用户评论），明确将网页文本标为不可信外部引用数据，并对常见敏感字段做脱敏；不做截图裁剪或图片附件。
- **G3**：**DSH 内部会话标签**点「写入输入框」后，文本经 `connection.rpc` 推回桌面主窗口，写入当前会话输入框草稿（**可见、可改、不覆盖已有文字**）。
- **G4**：**外部 MCP 归属标签**走 **A1 一键复制**，主按钮切换为「复制批注」，直接写入系统剪贴板并提示用户；不新增第 8 个 MCP 工具，不修改 MCP 协议/schema，不做 pending 拉取队列。

## 范围与决策

- 项目：`dsh-webops-plugin`（当前基线 `36c9696`，版本 `0.2.36`）
- **已确认范围**：
  1. 只做桌面端 `browser-electron`（不改 `browser-cdp`）。
  2. 回传方式选「可见可改」（客户端 `conversation.input.dock` 的 `inputActions.insertText` + `captureInsertion()`，失败兜底 `setDraft`）。
  3. 只要精简文本（不做元素裁图/图片附件）。
  4. MCP 交互选 **A1 一键复制**（不改 MCP 工具面、不做 A2 pending 拉取）。
- **范围外**：
  - 外部 Chrome（`browser-cdp`）批注 UI
  - 自动裁图 / 图片附件 / `report.md` 落盘
  - MCP pending 拉取队列 / `elicitation` 反向推送 / 第 8 个 MCP 工具
  - 跨源 iframe 内部元素穿透与 closed Shadow DOM 穿透（按外层载体给出边界提示）
- **关键架构决策**：
  - 复用 `src/browser-electron/action-overlay.cjs` + `action-overlay.html` 透明原生覆盖层渲染高亮框、编号针、浮动评论卡与底部操作条，确保网页 DOM / AX 树 / `Page.captureScreenshot` 零污染。
  - 暂停交互采用「释放覆盖层鼠标拦截 + 保留 `tabbar` 批注计数与继续按钮」，避免 Windows 透明窗口异形点击穿透不稳定。
  - 批注模式同时允许 `holder: agent` 与 `holder: human` 使用（人主动点击工具栏按钮进入）；活跃拾取期间复用既有 `pickBlocksCommand` 阻止 agent 写命令争抢页面。
  - 外部 MCP 归属标签（`ownerId.startsWith('ext:')`）禁止向任意 DSH 内部会话草稿投递；无活跃 DSH 会话或投递无消费者时自动回退剪贴板并提示。

## 规格与证据

| 编号 | 预期或边界 | 验证入口与输入 | 实际观察 | 结论 |
| --- | --- | --- | --- | --- |
| AC1.1 | `#navbar` 新增「批注网页」按钮与条数徽章；点击进入/退出批注模式，`Esc` 按「评论卡 → 退出模式」逐层关闭 | `tabbar.html` / `action-overlay.test.ts` / 真实 Electron 窗口实测 | 代码与 `node --check` 已过；待桌面端打包/重启后实点验收 | 待真机验 |
| AC1.2 | 悬停时 `action-overlay` 绘制高亮框与精简元素标签；点击弹出评论卡，支持空评论保存、带评论保存、连续批注、编辑与删除；支持暂停交互浏览网页再继续 | `annotate-probe.test.ts` + `annotate-controller.test.ts` + `action-overlay.test.ts` + Electron E2E | 单测全过（覆盖 hover/pick/save/pause/resume/delete）；待真实 Electron 窗口实测视觉定位与失焦/滚动行为 | 待真机验 |
| AC1.3 | 批注模式激活、高亮、保存编号针期间，网页 DOM 属性数、AX 快照与 `Page.captureScreenshot` 不出现批注 UI 元素 | 静态审查 + Electron E2E | 全部 UI 与事件均在独立透明覆盖窗 `action-overlay.{cjs,html}` 内，页面内仅只读 `Runtime.evaluate`；待真机截图对比 | 待真机验 |
| AC2.1 | 输出精简结构化文本：保留 URL（脱敏敏感 query）、标题、选择器、role/name、用户评论（不截断）、简短引用原文（标为不可信外部数据）；password/敏感值脱敏；不含图片 | `src/browser/annotations.test.ts` + `annotate-controller.test.ts` | 通过（含 URL query/hash/password 与 Bearer/api_key 脱敏、跳过 form value、长评论不截断、空评论标记、不可信声明） | 通过 |
| AC3.1 | DSH 内部会话标签点击「写入输入框」后，批注通过 host `annotationQueue` + `connection.rpc` 到达目标会话 `BrowserDock`，调用 `insertText`（失败兜底 `setDraft`）写入输入框且不覆盖已有草稿；发送前可见可改 | `annotation-queue.test.ts` + `annotations-insert.test.ts` + `tsc --noEmit` + 桌面实测 | 单测与类型检查全过（已修正 `session.sessionId` 与 `input.draft` 字符串契约）；待桌面端 `portable-test` 端到端实测 | 待真机验 |
| AC4.1 | 外部 MCP 归属标签（`attribution.source !== 'DSH'`）打开批注时主按钮显示「复制批注」；点击写入系统剪贴板、清空已提交条数、不投递给任何 DSH 会话；MCP 7 工具 schema 不变 | `annotate-controller.test.ts` + `annotation-queue.test.ts` + `src/gateway/architecture.test.ts` | 通过（外部 `ext:*` 严格拒绝入队、主按钮切 `copy` 走 `clipboard.writeText`、7 工具不变） | 通过 |
| C1 | 不污染网页 DOM / AX / 截图（沿用独立透明覆盖窗口） | 静态审查 + 待 E2E | 已按透明覆盖窗口实现，无 DOM 注入 | 单测/审查通过，待真机 |
| C2 | 跨会话与外部 MCP 隔离：不向错误会话或外部 MCP 借道投递；RPC 仅接受 `owner` principal | `annotation-queue.test.ts` + `browser-electron/index.ts` | 通过 | 通过 |
| R1 | 既有 `pickElement`（`PICK_ELEMENT` / `armPick` / `disarmPick`）、人工接管 `BROWSER_HUMAN_HOLDING`、全页光晕与窗口队列行为不回退 | `pnpm test` + `pnpm check:tab-lease` | `pnpm test` 131 passed / 3 skipped（2243 passed / 21 skipped）；`pnpm check:tab-lease` 0 故障、8/8 变异检出；`pnpm build` 50 文件清单通过 | 通过 |

## 执行记录

- **基线**：`36c9696`（`dsh-webops-plugin` `0.2.36`），调研记录见 `docs/records/2026-12-26-网页批注插件调研与WebOps实测.md`。
- **关键核验与修复**：
  - `deepseek-harness` `0.4.0-alpha.1` `InputActions` 已原生提供 `captureInsertion()` + `insertText(text, span)`（revision-guarded、可撤销）、`insertQuote(text, summary)` 与 `setDraft(text)`。
  - `tsc --noEmit` 捕获两处关键类型失配并已修正：`SessionSnapshot.sessionId`（非 `id`）与 `InputState.draft` 为 `string`（非 `{ text }`）。
  - 全部 `.cjs` 语法检查通过；定向单测 113/113、全量 `pnpm test` 2243/2243、`pnpm check:tab-lease` 0 故障（8/8 变异捕获）、`pnpm build`（50 文件清单 `87ece7b6…`）全部通过。
- **高风险项与待复审点**：
  - `action-overlay` 透明窗口同时承担「agent 静态光晕拦截层」与「用户批注浮层/输入框」，单测已验证退出后恢复 `focusable=false` 与 agent 光晕，仍需 Windows 真机核验输入法、失焦、缩放及滚动重算。
  - 批注队列跨进程投递：待更新到 `portable-test` 并重启后，在短新桌面对话中实测「标 2 条 → 写入输入框 → 修改后发送」与「外部 MCP 标签 → 复制批注」。
- **下一步**：如需更新到固定测试实例 `portable-test` 做真机桌面 GUI 与外部 MCP 复制闭环验收，请确认后执行打包增量安装与重启实测；验收通过后标记 `done` 并清理 `AGENTS.md` 锚点。
