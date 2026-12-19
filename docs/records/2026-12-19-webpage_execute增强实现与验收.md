# webpage_execute 增强：ref 执行与错误定位（2026-12-19）

按 `docs/execute增强方案.md` 完成三个改动：可选 `ref` 参数的执行契约、统一使用指引、脚本报错定位。只改插件，未动 DSH 侧，未新增公开工具。

## 对象

- 基线：插件 `f018826`（main），DSH 22a53e17f6b 工作区。本工作落盘为提交 `29b220f`（本地 main，未推送）。
- 固定测试实例 `D:/dsh-build/portable-test`（DSH `0.3.0-rc.4`，CDP `9333`），插件以 `portable-dev.mjs refresh --skip-build` 刷新为本次构建后经 `graceful-stop-dsh-instance.py --end-session` 优雅重启验证。

## 实现

| 模块 | 内容 |
|---|---|
| `src/tool-browser/tools/execute-script.ts` | 包装器支持注入 `//# sourceURL=<marker>` 与 element 形参（`function(){...}`，`this` 即元素）；`__dshCapture` 额外承认原生 own `stack` getter（Chromium 159 的 `Error.prototype` 无 stack getter，own accessor 才是唯一来源）。 |
| `src/tool-browser/tools/execute-error-location.ts`（新增） | 纯函数定位：只认 marker 首帧、先剥 `${name}: ${message}` 头（防 message 内伪造帧）、行号 = 堆栈行 − 2（Node 26 与真实 Chromium 159 一致）、列 1-based UTF-16；越界/编译错误/外部首帧/抛字符串返回 undefined。`formatLimitedExecuteStack` 把 marker 换成可读名并限长 1200。 |
| `src/browser-cdp/page-nodes.ts` | `resolveExecuteElement`：当前纪元 ref 表解析 → 粗/细门 → 入口脚本再核 `isElement`/`isConnected`/主文档身份；iframe 元数据直接 TARGET_UNSUPPORTED；失败路径自行释放句柄。`assertPreActionGate` 与 `DOM.resolveNode` 支持共享超时预算，超预算在发下一条命令前抛结构化超时。 |
| `src/browser-cdp/provider.ts` | `executeOnElement`：解析 → 检查 → `Runtime.callFunctionOn`（returnByValue/awaitPromise/userGesture），`expectSelfNavigation` 在派发用户代码前记账；finally 释放句柄；导航检测/epoch/脏回执与旧路径一致。ref 只走内部字段，不混入 CDP params。 |
| `src/tool-browser/tools/diagnostics.ts` | `webpage_execute` 新增可选 `ref` 参数与统一使用指引；runtime 错误回执带行列号 + 片段 + 有限堆栈；解析期超时标 `dispatchState=not_dispatched`。 |
| 错误码 | 新增 `BROWSER_EXECUTE_TARGET_UNSUPPORTED`（action_sent=false, retry=reobserve），`BROWSER_ERROR_RECOVERY` 同步。 |

## 验证

| 层 | 命令 | 结果 |
|---|---|---|
| 类型 | `pnpm typecheck` | 通过 |
| 单测 | `pnpm test` | 1505 passed / 0 failed（含新增定位 30 例、provider ref 路径 7 例、PTC 批次屏障扩展、跨会话隔离、浏览器运行时越权） |
| 真实 Chromium | `DSH_CDP_ENDPOINT=http://127.0.0.1:9450 vitest run src/browser-cdp/live.test.ts`（headless Chrome 159） | 14/14，其中 execute(ref) 新增 4 例：同名双表只读目标行、旧纪元/无效/iframe/替换节点不运行用户代码（`window.__counts.run` 恒 0）、写入后抛错恰一次/超时后延迟写入恰两次且不自动重跑/软导航作废 ref、两条路径堆栈偏移一致与降级路径 |
| 桌面对话 | 新短会话 `session-049f0998`，单行 prompt 驱动真实 run_code（10 次嵌套调用） | 见 [验收记录](../验收记录.md#2026-12-19webpage_execute-增强ref-执行与错误定位) |

## 桌面验收要点（回执原文）

- `ref=e5` → `element.closest("table")` 只返回第二张表 12 个单元格（香蕉/21/B-ROW-1/查看/葡萄/22/B-ROW-2/查看），未串到同名第一张表（无 苹果/梨）。
- 故意抛错回执：`at code line 2, column 7 (phase=runtime)` + 片段 `> 2 | throw new Error("故意失败第2行")` + Stack（marker 已替换为 `webpage_execute`，包装器帧 `<anonymous>:30:37` 未参与定位）。
- 2500 元素数组：`BROWSER_EXECUTE_RESULT_UNSERIALIZABLE ... exceeds 18000 serialized characters`，明确失败而非 truncated；聚合调用（长度/首尾元素）成功。
- 副作用：`window.__readCounts()` = `writes:1, effects:[{tag:"X"}]`，抛错前写入恰一次且未回滚。

## 评审修正（2026-12-19 晚，评审意见全部核实成立）

外部评审对照已提交代码提出四条，逐条核实后修复：

1. **接管竞态（P1，成立）**：`executeOnElement` 解析含多次异步 CDP 往返，期间 `setHolder("human")` 会同步作废纪元，旧实现派发前不再重查，用户代码可能在人工持有期间执行。修复：派发前重查 `assertWritable` 与 `session.refs.resolve(ref)`；接管报 HUMAN_HOLDING、接管后交还报 SNAPSHOT_REQUIRED（均附未派发证明），单测以「入口节点检查时触发接管/交还」钉住，计数器证明用户代码零执行。重查到 CDP 发送之间的极小窗口按逃生舱口径接受（不占用窗口输入票）。
2. **恢复观察（P2，成立）**：`withLease` 的 recoverRefs 只有 locate 开启。execute 开启后，可信未派发失效（STALE_REF/SNAPSHOT_REQUIRED 且 not_dispatched、控制代次不变）随失败回执附一次完整观察；派发后失败（SCRIPT_ERROR）、超时与断连不带 not_dispatched，天然不触发。新增正反两条 browser 层测试。
3. **只读锚点（P2，成立）**：`resolveExecuteElement` 未拒 heading 锚点，而锚点只授予读权限。修复：就地报 BROWSER_READ_ONLY_ANCHOR（零 CDP 命令），单测 + 真实 Chromium 用例钉住。
4. **方案示例与措辞（P3，成立）**：row/table 属结构角色不发 ref，示例改为行内控件 + `element.closest("tr")` 并断言非空；「形参与局部声明重名按编译错误」修正为 let/const 冲突才编译错（var/function 允许并遮蔽），已用 Node 原生 AsyncFunction 验证。

修正后：typecheck 通过，provider 229 条、browser 85 条、全量单测与真实 Chromium live 14 例全绿。

## 限制

- 定位无法区分「伪造了与 name/message 完全一致堆栈头的普通对象」；可判定的伪造全部降级。
- 列号上界取 `line.length`（V8 实测运行时错误列均落在 1..length）。
- `executeOnElement` 不复用 `execute.ts` 的 `Runtime.evaluate` 信封路径，`exceptionDetails` 异常文本不带 `$` 路径定位（包装器信封路径不受影响）。
- 驱动脚本对桌面 composer 的富文本编辑器 `execCommand` 清空/插入不可靠，验收用 CDP `Input.insertText` 真实输入路径完成（探针留 `.probes/`，不入库）。
- 长结果暂存、iframe 内执行、取消后页面代码的撤销、ref 反向发号仍按方案留待后续。

## 证据

- 会话记录：`D:/dsh-build/portable-test/home/sessions/.../session-049f0998-9842-4ee0-a3b1-ccdf4844cc7a/session.v4.jsonl.zstd`（只读解析脚本 `.probes/.probe-execute-drive.mjs --records --json`）。
- 夹具：`.probes/.probe-execute-fixture.mjs`（`http://127.0.0.1:9791/`，说明见 `.probes/README-execute-acceptance.md`）。
- 增量包：`D:/dev/cli/dsh-portable/dist/dsh-webops-plugin-update-v0.2.36.zip`（sha256 `be381bd4…e83c63`）。
