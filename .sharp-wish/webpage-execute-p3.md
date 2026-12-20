<!-- sharp-wish: done -->
已交付并关闭。基线 main 0f8914a；SDK 2.2 新增 `ops.screenshot` 与 `ops.waitForDownload`（双 Provider 10 MB 限制、标签隔离、超时/接管清理），新增离线 `scripts/audit-summary.mjs` 与 `audit:summary`，同步文档/测试。独立复审发现均已处理（H1/H2/M1-M4/L1-L6，L3 因兼容既有测试不改语义），并补充 `script-download.test.ts` 等单测。最终验证：`pnpm typecheck` 通过；`pnpm test` 80 文件通过/2 跳过，1617 测试通过/17 跳过；`pnpm build` 通过；`help.script` o200k 444 tokens（≤520）；CDP 9450 live 通过（下载接管至停止 102 ms）、Electron live 通过（此前 89 ms）。未验：桌面客户端 GUI 打包态与真实用户操作；所有改动未提交。
# Sharp-Wish Spec: `webpage_execute` P3（下载/视觉闭环与离线审计统计）

- **目标路径**：`.sharp-wish/webpage-execute-p3.md`
- **前置基线**：完成 `.sharp-wish/webpage-execute-p25-fixes.md` 后的 `main` 分支（SDK `v2.1`）
- **升级版本**：`sdk_version: "2.1"` → `"2.2"`（向后完全兼容）
- **实施拆分**：P3-A（`ops.screenshot` + 双端 `ops.waitForDownload`）→ P3-B（`scripts/audit-summary.mjs` 离线审计统计）→ SDK `v2.2` 文档与双端验证

## 1. 目标与边界

### 本次要做（In Scope）
1. **P3-A（视觉与原生下载闭环）**：在 `mode="script"` 新增 `ops.screenshot` 与 `ops.waitForDownload`，所有产出统一落盘到会话 Artifact 目录并受 `10MB/50MB` 配额与 `onLeaseEnd` 回收约束，绝不向 Worker 堆传递大二进制/base64。
2. **P3-B（离线审计汇总）**：新增 `scripts/audit-summary.mjs` 及 `package.json` 脚本 `audit:summary`，直接消费 `<pluginDataDir>/webops-audit/*.jsonl` 支撑模型评测与阈值校准。

### 本次不做（Out of Scope）
- 不混入 P2.5 评审修复项（已在 `.sharp-wish/webpage-execute-p25-fixes.md` 独立处理）。
- 不做 P4 的跨会话站点 Recipe 沉淀与自愈。
- 不向模型暴露任何新的顶层工具（审计统计仅限本地 CLI 脚本）；不修改 `webpage_execute` 的 L0 `description` 与顶层输入参数 Schema（保持 **0 新增常驻 Token**）。
- 不支持百 MB 级大文件/流式视频下载（单文件硬顶维持 `10 MB`，超限主动取消下载）。

## 2. 施工契约与硬约束

### 2.1 P3-A：`ops.screenshot` 与 `ops.waitForDownload`（SDK `v2.2`）

```ts
interface OpsArtifactMeta {
  path: string;
  name: string;
  mime: string;
  bytes: number;
  sha256: string;
}

// 挂在 ops 上（SDK v2.2 新增）
// 1) 脚本内按需截图：复用现有 screenshot 能力（传 ref 时执行 RefAnchor 校验）；
//    宿主直接落盘 PNG 到会话 Artifact 目录，不向 Worker 传 base64；默认文件名 shot-<step>.png
screenshot(opts?: {
  ref?: string;
  saveAs?: string;
}): Promise<OpsArtifactMeta>;

// 2) 原生下载捕获：复用 0f8914a 的父标签触发归属模式：
//    - Worker 先发 RPC download.begin -> 执行 trigger()（必须在本标签派发真实输入）-> 发 RPC download.await
//    - 默认超时 15_000ms，上限 30_000ms（受总 timeout_ms 约束）；每 250ms 查 signal.aborted
//    - 仅支持单文件 <= 10 MB，超限立即取消下载并抛 BROWSER_EXECUTE_RESULT_TOO_LARGE
waitForDownload(
  trigger: () => Promise<unknown>,
  opts?: { saveAs?: string; timeoutMs?: number }
): Promise<OpsArtifactMeta>;
```

- **双 Provider 下载实现约束**：
  - **Electron provider（`src/browser-electron/host.cjs`、`bridge.ts`）**：
    - 在目标窗口 `webContents.session` 监听 `will-download`，仅认领发起方 `webContents` 与当前 `sessionId` 匹配且处于活跃 `download.begin` 窗口的下载项（防并发标签互相抢下载）。
    - 若 `item.getTotalBytes() > 10_000_000` 或接收过程累计字节超过 `10_000_000`，立即 `item.cancel()` 并报错。
    - 写入会话专属临时目录（`0o700`），完成后移交给 `execute-artifacts.ts` 完成文件名消毒、`0o600` 权限、symlink 检查与 `sha256` 计算。
  - **Chrome CDP provider（`src/browser-cdp/provider.ts`、`protocol.ts`）**：
    - 在 `download.begin` 时通过 `Browser.setDownloadBehavior({ behavior: 'allowAndName', downloadPath, eventsEnabled: true })` 定向到当前会话临时下载目录（结束后恢复/清理），监听 `Browser.downloadWillBegin` 与 `Browser.downloadProgress`。
    - 仅匹配当前目标 frame/target 触发的下载；若 `totalBytes` / `receivedBytes > 10_000_000`、超时或触发人工接管，立即调用 `Browser.cancelDownload` 并删除残留临时文件（含 `.crdownload`）。
- **并发与中断护栏**：
  - 同标签重叠调用 `waitForDownload` 直接抛 `BROWSER_TAB_BUSY`（与 `waitForPopup` 一致）。
  - `trigger()` 未在本标签派发真实输入时，`download.await` 抛 `BROWSER_INVALID_PARAMS`（`Download trigger must send input on this tab`）。
  - `worker.ts` 中 `trigger()` 抛错时 `try { await rpc('download.cancel', token); } catch {}`，不吞原始异常；宿主 `runScript().finally()` 兜底取消在途下载并清理未完成文件。
  - `ops.screenshot` 与 `ops.waitForDownload` 产出均计入 `audit.artifact_bytes`，并在 `onLeaseEnd` 时统一清理。

### 2.2 P3-B：离线审计统计脚本（`scripts/audit-summary.mjs`）

- **命令入口**：`pnpm run audit:summary -- [--dir <path>] [--days 7] [--from YYYY-MM-DD] [--json]`
- **默认日志目录**：优先 `--dir`，其次读取 `DSH_WEBOPS_AUDIT_DIR` 或 `<DSH_HOME>/plugins/dsh-webops-plugin/webops-audit`。
- **输出指标**：
  1. 样本总数、`mode="page"` vs `mode="script"` 占比；
  2. `mode="script"` 的平均/P95 `ops_total`、平均/P95 `duration_ms`、`single_step_script_flag` 占比；
  3. 一次成功率（无 `failure_code` 占比）、`failure_code` Top 10 排行；
  4. `audit_flags` 各标记命中次数与占比（用于观测静态守卫/熔断误杀与前台暂缓频次）；
  5. `artifact_bytes` 总量与单次最大值。
- **兼容性**：遇到空目录、坏行（单行损坏 JSON）时跳过并计入 `malformed_lines`，不中断整体统计。

### 2.3 SDK `v2.2` 教学更新

- `SDK_VERSION` 升至 `'2.2'`。
- `worker.ts` 未知属性提示更新为包含 `screenshot, waitForDownload`。
- `help.ts` 补充 `screenshot` 与 `waitForDownload` 紧凑签名及 1 个 4 行导出下载范例，整体控制在 `≤ 520 tokens`。

## 3. 改动文件清单（最小 Diff 范围）

| 文件路径 | 改动内容 |
|---|---|
| `src/tool-browser/orchestrator/ops.ts` | 新增 `screenshot`、`download.begin`/`download.await`/`download.cancel` 处理逻辑 |
| `src/tool-browser/orchestrator/run.ts` | 纳入 `download.await` 等待类单步超时与 `finally` 兜底取消；汇总 `screenshot`/`waitForDownload` 字节数 |
| `src/tool-browser/orchestrator/worker.ts` | 挂接 `screenshot`、`waitForDownload`（含 `download.cancel` 防吞错）；更新 SDK `v2.2` 提示 |
| `src/tool-browser/orchestrator/help.ts` | 升级 `SDK_VERSION = '2.2'`，补充 `screenshot` / `waitForDownload` 签名与范例 |
| `src/browser/index.ts`、`types.ts`、`src/browser-cdp/provider.ts`、`src/browser-electron/host.cjs`、`bridge.ts` | 补齐双 Provider 最小下载捕获桥接与并发归属隔离 |
| `scripts/audit-summary.mjs`、`package.json` | 新增离线审计统计脚本与 `audit:summary` 命令 |
| `src/tool-browser/orchestrator/run.test.ts`、`script-data.test.ts`、`live-script.test.ts` | 补齐 P3-A 单测与双 Provider 真机下载/截图用例 |
| `docs/架构与实现.md`、`docs/网页交互.md` | 同步更新 SDK `v2.2` 契约与双端下载限制说明 |

## 4. 验收条款（Acceptance Criteria）

- **AC-1（`ops.screenshot`）**：
  - 视口截图与带 `ref` 的元素截图均落盘至会话 Artifact 目录并返回 `{ path, name, mime, bytes, sha256 }`；
  - 节点复用换壳后传旧 `mint` ref 必报 `BROWSER_EXECUTE_REF_STALE`；
  - 字节数计入 `audit.artifact_bytes`，`onLeaseEnd` 自动删除文件。
- **AC-2（`ops.waitForDownload` 双端闭环与安全门禁）**：
  - 点击 `<a download>` 或后端 `Content-Disposition: attachment` 触发下载，捕获完整文件并校验 `sha256` 与内容一致；
  - 只读 `trigger()` 抛 `BROWSER_INVALID_PARAMS`；同标签重叠调用抛 `BROWSER_TAB_BUSY`；
  - 超过 `10 MB` 的下载被主动取消并抛 `BROWSER_EXECUTE_RESULT_TOO_LARGE`，不留 `.crdownload` 残余；
  - 下载等待期间触发人工接管或超时，≤ 500ms 内取消下载、保留 `checkpoint` 并清理临时文件。
- **AC-3（并发下载隔离）**：
  - 两个并发标签同时操作时，A 标签的 `waitForDownload` 不会误认 B 标签触发的下载。
- **AC-4（`scripts/audit-summary.mjs`）**：
  - 对含正常记录、多天滚动文件与损坏 JSON 行的测试目录运行 `pnpm run audit:summary -- --json`，准确输出全部统计项且退出码为 `0`。
- **AC-5（零常驻膨胀与全量绿灯）**：
  - `diagnostics.ts` L0 `description` 与顶层输入参数键集合与 P2 基线完全一致；`help="script"` 返回 `sdk_version: "2.2"` 且长度 ≤ 520 tokens；
  - `pnpm typecheck`、`pnpm test`、`pnpm build` 全绿，且 `live-script.test.ts` 的 P3 下载与截图用例在 Electron 与外部 Chrome 双端通过。

## 5. 回归边界（Regression Boundaries）

1. `mode="page"`、`result_id+code`、`toRef` 锚点校验与 `export_as` 无回归。
2. P2.5 的 `ops.network`、`ops.console`、`ops.waitForPopup`、`ops.withTab` 及其并发弹窗隔离（`popup.test.ts`）全部通过。
3. 释放租约（`onLeaseEnd`）时，会话下载暂存目录与 Artifact 目录均被彻底回收，无句柄或临时文件泄漏。