<!-- sharp-wish: done -->
# Sharp-Wish Spec: `webpage_execute` P2.5 评审修复收口

- **目标路径**：`.sharp-wish/webpage-execute-p25-fixes.md`
- **基线**：`0f8914a`（P2.5 SDK `v2.1` + 并发弹窗归属隔离）；当前分支已包含已交付的 P3 `f115f52`（SDK `v2.2`），本轮在其上补做 5 项修复，不回退 P3 功能或 SDK 版本
- **定位**：独立小修提交，不引入任何新功能；SDK 版本保持当前 `"2.2"`（P3 已交付，规格中的 `"2.1"` 为 P3 前基线）

## 1. 目标与边界

### 本次要做（In Scope）
仅修复 `cdc09da` / `0f8914a` 评审中定位到的 **5 个具体边界缺陷**：
1. `ops.ts`：`tab.enter` 中 `assertHeld()` 失败时的 `scope` 残留泄漏。
2. `worker.ts`：`waitForPopup` 的 `catch` 分支里 `popup.cancel` 失败时吞掉 `trigger()` 原始异常。
3. `diagnostics.ts`：`EXECUTE_OUTPUT_SCHEMA`（`additionalProperties: false`）中 `trace` 元素缺失可选 `tab` 字段声明。
4. `run.ts`：轮询步骤（`network.waitForResponse`、`popup.await`）连续报错被误豁免熔断，以及 `timeoutMs <= 0` 被静默钳制为 `1ms`。
5. `data.ts`：`network.getBody` 遇到 `base64Encoded: true` 且未传 `saveAs` 时直接按 UTF-8 解码输出乱码。

### 本次不做（Out of Scope）
- 不实现新的 P3 功能；不修改 L0 `description`、顶层输入参数 Schema、`help.ts` 或 `SDK_VERSION`。
- 不重构无关模块。

## 2. 修复契约

1. **`src/tool-browser/orchestrator/ops.ts`（`tab.enter` 回滚）**：
   - 进入 `tab.enter` 时，若目标尚无 `scope`，先创建并在 `assertHeld()` 通过后再写入 `scopes` 并执行 `scope.users++`；若 `assertHeld()` 抛错，立即调用 `scope.dispose?.()`（仅当本次新建时）且不递增 `users`，避免脚本用 `try/catch` 捕获后残留无效 `scope` 污染后续步骤。
2. **`src/tool-browser/orchestrator/worker.ts`（`popup.cancel` 不吞错）**：
   - `waitForPopup` 内 `catch (error)` 分支改为：
     ```js
     try { await rpc('popup.cancel', token); } catch {}
     throw error;
     ```
   - 保证外层始终收到 `trigger()` 的原始错误（宿主 `runScript().finally()` 仍兜底释放 `pending`）。
3. **`src/tool-browser/tools/diagnostics.ts`（`trace.tab` 输出 Schema）**：
   - 在 `EXECUTE_OUTPUT_SCHEMA` 的 `trace.items.properties` 中补齐可选字段 `tab: { type: 'string' }`，与 `run.ts` 实际输出结构严格对齐。
4. **`src/tool-browser/orchestrator/run.ts`（轮询熔断与 `timeoutMs` 校验）**：
   - `polling` 判定仅豁免**无错误（`!code`）**时的连续重复签名计数；当 `code` 非空且连续 `3` 次相同错误码时，照常触发 `BROWSER_EXECUTE_CIRCUIT_OPEN`。
   - 对传入的 `opts?.timeoutMs` 增加正数校验：`opts?.timeoutMs` 非空且 `(!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)` 直接抛 `BROWSER_INVALID_PARAMS`（同步校验 `ops.wait` 路径，避免静默钳制为 `1ms`；保留既有 `timeoutMs: null` 按默认处理）。
5. **`src/tool-browser/orchestrator/data.ts`（二进制响应提示）**：
   - `network.getBody` 在 `result.base64Encoded === true` 且未传 `saveAs` 时，不再执行 `Buffer.from(body, 'base64').toString('utf8')`，直接返回：
     ```ts
     { truncated: true, hint: 'Binary response; use saveAs to save as artifact' }
     ```

## 3. 改动文件清单（最小 Diff 范围）

| 文件路径 | 改动内容 |
|---|---|
| `src/tool-browser/orchestrator/ops.ts` | 修复 `tab.enter` 失败时 `scope` 回滚与清理 |
| `src/tool-browser/orchestrator/worker.ts` | `waitForPopup` 中 `popup.cancel` 外包 `try/catch` 防吞错 |
| `src/tool-browser/tools/diagnostics.ts` | `EXECUTE_OUTPUT_SCHEMA` 的 `trace` 元素补可选 `tab: string` 及严格步骤字段 |
| `src/tool-browser/orchestrator/run.ts` | 轮询步骤仅豁免成功态重复计数（连续 3 次同错照常熔断）；`timeoutMs <= 0` 抛 `BROWSER_INVALID_PARAMS` |
| `src/tool-browser/orchestrator/data.ts` | `base64Encoded` 响应未传 `saveAs` 返回二进制落盘提示 |
| `src/tool-browser/orchestrator/run.test.ts`、`script-data.test.ts`、`popup.test.ts`、`index.test.ts` | 为以上 5 项各补精准回归单测（输出 Schema 校验落在工具层既有测试台） |

## 4. 验收条款（Acceptance Criteria）

- **AC-1（`tab.enter` 失败无残留）**：脚本内 `try { await ops.withTab('bad-tab', ...) } catch {}` 后继续在主标签执行 `ops.query`，主标签正常成功，不因残留无效 `scope` 连坐报错。
- **AC-2（`popup.cancel` 不吞原始错）**：构造 `trigger()` 抛错且 `popup.cancel` 同步失败的场景，脚本捕获到的错误码与消息必须与 `trigger()` 原始异常一致。
- **AC-3（`trace.tab` 通过严格 Schema 校验）**：带 `withTab` 的执行结果 `trace` 包含 `tab` 字段，且整体输出通过 `EXECUTE_OUTPUT_SCHEMA`（`additionalProperties: false`）校验。
- **AC-4（轮询错误熔断与 `timeoutMs <= 0`）**：
  - `network.waitForResponse` 连续 3 次抛出相同错误码必触发 `BROWSER_EXECUTE_CIRCUIT_OPEN`；连续 6 次正常成功调用仍豁免熔断。
  - `timeoutMs: 0` 与 `timeoutMs: -100` 均报 `BROWSER_INVALID_PARAMS`（含 `ops.wait` 路径）。
- **AC-5（二进制响应不乱码）**：`base64Encoded: true` 响应未传 `saveAs` 时返回 `{ truncated: true, hint: ... }` 且不包含乱码 `text`；传 `saveAs` 时照常二进制落盘。
- **AC-6（全量回归绿灯）**：`pnpm typecheck`、`pnpm test`、`pnpm build` 全部通过。

## 5. 回归边界（Regression Boundaries）

1. `popup.test.ts` 全部并发弹窗归属用例与 `script-data.test.ts` 既有文本/JSON `getBody` 用例无退化。
2. 不改 `help.ts` / `SDK_VERSION` / L0 `description` / 顶层输入参数 Schema；`sdk_version` 保持当前 `"2.2"`。

## 6. 核实结论与证据

- 基线核实：5 项缺陷在 `f115f52` 上均仍可定位（`tab.enter` 先写 `scopes`/`users++` 后 `assertHeld`；`waitForPopup` catch 直接 `await rpc('popup.cancel')`；`trace` 仅 `{ type: 'json' }`；轮询熔断被 `!polling` 全豁免且 `ops.wait` 的 `timeoutMs <= 0` 被钳制；`getBody` 对 base64 做 UTF-8 解码）。
- 实现说明：`diagnostics.ts` 原 `trace: { type: 'json' }` 为无约束 JSON，本轮改为显式数组对象 Schema（`tab`、`step`、`op`、`ms`、`ok`、`err_code`，`additionalProperties: false`），`ExecuteOutput.trace` 类型同步为 `ExecuteTraceStep[]`；`run.ts` 的 `timeoutMs` 正数校验覆盖全部 `opts`（含 `ops.wait`、轮询与 `download.await`），保留 `null` 默认语义；`ops.ts` 新建 scope 在写入 `scopes` 前执行 `assertHeld()` 与 `scope.check()`，失败时 `dispose()` 且不递增 `users`。
- 反向验证：将 5 个源文件改动整体 `git apply -R` 后运行 6 条新增回归用例，6 条全部失败（`withTab` 回滚后 query 仍报 `bad-tab`；`popup.cancel` 失败吞掉原始错；`trace` Schema 校验失败；轮询熔断未触发/非正 `timeoutMs` 未拒绝；base64 返回乱码文本）；恢复补丁后全部通过。
- 验证命令与结果（2026-12-20，工作区 `f115f52` + 未提交改动）：
  - `pnpm exec vitest run src/tool-browser/orchestrator/run.test.ts src/tool-browser/orchestrator/script-data.test.ts src/tool-browser/orchestrator/popup.test.ts src/tool-browser/index.test.ts`：4 文件 / 194 用例全部通过。
  - `pnpm typecheck`：通过（`tsc --noEmit` 无输出）。
  - `pnpm test`：80 文件通过 / 2 文件跳过（live 组无 9222 监听），1623 用例通过 / 17 跳过。
  - `pnpm build`：通过（ESM/CJS 产物与静态资源复制完成）。
- 未验项：本轮仅覆盖单元测试与构建，未跑真实浏览器/打包态 GUI 验收；本次 5 项均为宿主编排逻辑修复，未新增 UI 或打包产物入口。
