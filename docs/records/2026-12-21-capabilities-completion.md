# 网页能力补齐：触摸/按住/IME、瞬态浮层、原子脚本、几何与截图超时

- **对象**：本仓 `D:/dev/cli/dsh-webops-plugin`（`main`，插件 `0.2.36`）；不改 G1–G15 既有证据与默认工作区既有报告。
- **日期**：2026-12-21。
- **结果**：源码、单测、构建、真实 Chrome 集成自测与固定测试实例真实模型复测全部通过；尚未推送远端。

## 1. 改动范围

- **可信输入原语**：`pointer-dispatch.ts` 新增 `dispatchHold` / `dispatchTouch`；`pointer-actions.ts` 新增 `performHold` / `performTouch`；`provider.ts` 新增 `compose`（`Input.imeSetComposition` + `Input.insertText`）；`page-scripts.ts` 新增 `COMPOSE_PREP_FUNCTION` 与 `TRANSIENT_OVERLAY_PROBE_EXPRESSION`。
- **工具层**：新增 `webpage_touch`（tap/long_press/swipe）；`webpage_mouse` 新增 `hold`/`duration_ms`；`webpage_input` 新增 `compose`；`webpage_snapshot` 新增 `geometry=true`；新增配置键 `hold`/`touch`/`compose`（默认 true）；统一参数校验、输出文案、系统提示（能力矩阵、合成事件 isTrusted=false、阻塞停止规则、dialog status→accept/dismiss、截图超时回退）同步更新；工具总数 15→16，披露基础组加入 `webpage_touch`。
- **观察与可靠性**：动作后局部观察遇到小尺寸 menu/listbox/dialog/alertdialog/alert/tooltip、`dialog[open]`、`aria-modal`、`:popover-open`、body 顶层高 z-index 交互 portal 时回退全页 `scope_reason=global_overlay`；显式区域快照不触发该守卫。`locateInMainViewport` 为 iframe 内 ref 加上父 iframe content 原点，几何返回主视口 CSS px 框（最多 32 项，单项失败跳过，未传 geometry 无额外逐 ref 往返）。截图增加独立 10 秒超时（可配 `screenshotTimeoutMs`），超时报 `BROWSER_CDP_COMMAND_TIMEOUT` 并提示改用 `webpage_snapshot`。
- **脚本 SDK 2.3**：新增 `ops.hover` / `ops.drag` / `ops.hold` / `ops.tap` / `ops.longPress` / `ops.swipe` / `ops.compose`，`ops.snapshot({regionRef?, geometry?})`；策略关闭对应能力时派发前报 `BROWSER_EXECUTE_POLICY_BLOCKED`，触摸类映射 `touch` 配置；长按/按住/滑动步超时覆盖动作时长；未知 op 提示 SDK 2.3 可用项。
- **文档**：更新 `docs/网页交互.md`、`docs/快照与上下文.md`、`docs/架构与实现.md`、`docs/CDP实测事实.md`、`docs/遗留问题.md`、`README.md`；任务档案 `.sharp-wish/capability-completion.md` 结项并清理 AGENTS 锚点，保留 AGENTS 用户注释行与 G13–G15 未提交文件/条目。

## 2. 自动化验证

- `pnpm typecheck`：通过（exit 0）。
- `pnpm test`：`89 passed | 2 skipped (91)` 文件，`1844 passed | 17 skipped (1861)` 用例。
- `pnpm build`：通过（exit 0），产物 `lib/` 与安装副本核心文件 SHA256 一致。
- 覆盖：`pointer-dispatch.test.ts`、`page-scripts.test.ts`、`provider.test.ts`（新输入/IME/几何/截图超时注入 25ms）、`capability-output.test.ts`、`parameter-validation.test.ts`、`index.test.ts`、`disclosure.test.ts`、`orchestrator/ops.test.ts`、`orchestrator/help.test.ts`。
- 预算守卫随第 16 个基础工具 `webpage_touch` 与能力矩阵文案更新：schema 全集 14000、初始 2500、基础 9500、公共提示 8000、提示+全集 22000 字符。

## 3. 真实 Chrome 集成自测

- 脚本：`.probes/.probe-capabilities-selftest.mjs`；夹具：`.probes/.probe-capabilities-fixture.mjs`（主站 9810，跨源 iframe 9811）；报告：`.probes/capabilities-selftest-report.json`；截图：`.probes/capabilities-final.png`、`.probes/capabilities-marks.png`。
- 环境：无头 Chrome 152，`--remote-debugging-port=9340`，1280×800，DPR=1，不启用 `Emulation.setTouchEmulationEnabled`；直接加载构建后的 `lib/browser-cdp/index.js` provider。
- 结果：**16/16 通过**。覆盖悬停打开 body portal 后显式区域不回退、guardGlobal 回退 `scope=full`+`global_overlay` 含 `Confirm Action`；触摸长按 800ms 与触摸点击 portal；触摸 swipe 路径；鼠标按住 350ms；IME compose 写入“你好世界”且 compositionstart/update/input 可信、compositionend isTrusted=false；自定义滑块拖拽；plain snapshot 无 geometry；geometry 与 DOM 视口框一致并包含跨源 iframe 偏移；跨源 iframe 点击服务端计数 1；普通与 marks 截图返回 PNG 与编号。

## 4. 固定测试实例真实模型复测

- 实例：`D:/dsh-build/portable-test`（CDP 9333，插件 0.2.36）；未触碰 `D:/app/dsh`。按规则仅更新已安装插件 `lib/` 后重启实例：旧 PID 32016 树停止，新主进程 PID 34448；`lib/tool-browser/index.js` SHA256 `75C744F0CD6A7E1A7EB398B4FBBB19C3F21B51F662A8D2E57ADD823295C163D8` 与仓库构建一致。
- 基线：`.probes/capabilities-baseline.json`（默认工作区 182 个既有文件 SHA256 + 旧插件库 36 个文件）；复测后 `.probes/capabilities-baseline-diff.json` 显示 182 个文件哈希全部未变、仅新增 `capabilities-report.json`。
- 驱动：`.probes/.probe-capabilities-drive.mjs`，在默认工作区新建短会话 `session-9c2e16b2-da01-42f4-b92a-4309acd8fb40`，模型 `DeepSeek V4.1 Flash (MaaS) High`，一轮 23 步、77.132 秒完成。
- 摘要：`.probes/capabilities-session-summary.json`、`.probes/capabilities-session-trace.json`；UI 日志/元数据/截图：`.probes/capabilities-model-ui.log`、`.probes/capabilities-model-meta.json`、`.probes/capabilities-model-final.png`；服务端遥测：`.probes/capabilities-server-state.json`；模型报告：默认工作区 `capabilities-report.json`。
- 模型实际调用（dispatch 名称）：`webpage_navigate`×1、`webpage_mouse`×6（hover、click、hold 350ms、drag 等）、`webpage_touch`×2（long_press 800ms、tap）、`webpage_input`×1（compose“你好世界”）、`webpage_snapshot`×2（含 geometry=true）、`webpage_execute`×5（只读页面状态/日志，无合成输入）、`webpage_debug`×2、write/present。
- 服务端遥测客观证据：`hover-enter` / `action-confirm` / `touch-hold-down` / `touch-hold-up` / `touch-longpress-fired` / `touch-confirm-click` / `hold-down` / `hold-up`（duration≈356.2ms）/ `ime-compositionstart`+`compositionupdate`+`ime-input` / `slider-down`+`slider-up`（moves=12，value=85）全部 `isTrusted=true`；触摸事件 `pointerType=touch`；唯一 `ime-compositionend` 为 `isTrusted=false`；`frameClicks=1`。模型报告字段 `completed=true`、`slider_value=85`、`ime_value=你好世界`、`iframe_frame_clicks=1`、`geometry` 为 Custom Slider `(63,460,320,44)` 与 Frame Confirm `(80,559,141,46)`。
- 结论：真实模型正确选择新工具与参数，页面、服务端遥测与报告三方一致；无 shell/curl 或合成事件绕过。

## 5. 限制与未验项

- 未在真实触摸屏/移动设备上测试；CDP 触摸为浏览器输入事件模拟，可信标志与坐标已由页面验证。
- IME 的 `compositionend` 由 CDP 产生时 `isTrusted=false` 是浏览器固定边界，文档与工具回执已明确，不能宣称全部 IME 事件可信。
- 截图 10 秒超时由单测注入 25ms 验证；未在真实页面制造 10 秒真实挂起。
- 瞬态浮层探测对无角色、低 z-index（<1000000）的常驻 fixed 元素不做回退；显式区域快照不会触发守卫。
- 真实 Chrome 自测使用无头 Chrome 152；固定测试实例使用 Electron 44.11.5。两者输入/几何/IME 实测一致，但未覆盖所有 Chromium 版本与第三方站点的框架特例。

## 6. 清理与隔离

- 能力夹具后台服务（pwsh job `pwsh-6ec2118d3d524709`）已停止，复查 9810/9811/9340 无监听、无残留 node 夹具进程。
- 自测无头 Chrome 与临时 profile 由脚本退出清理；固定测试实例保持运行（主进程 PID 34448，CDP 9333）。旧插件库备份 `.probes/plugin-before-capabilities-lib/` 仅作回滚证据留在 git 忽略的 `.probes/`。
- 未提交 `.sharp-wish/` 任务档案与 G13–G15 既有未提交记录/文档改动；本轮只提交本任务源码、测试、文档、过程记录与验收记录新增行。