<!-- sharp-wish: draft -->
# 网页插件能力补齐：触摸/按住/IME、瞬态浮层观察、原子脚本与可靠性

- **对象**：`D:/dev/cli/dsh-webops-plugin`（`main`，当前 `0.2.36`），`src/browser`、`src/browser-cdp`、`src/tool-browser` 及对应测试与文档；不改既有 G1–G15 证据与默认工作区既有报告。
- **目标**：把 G13–G15 复盘指出的缺口一次补齐，使插件能完成可信触摸/长按、鼠标按住、IME 组合输入、瞬态浮层局部观察、单次脚本原子交互、快照几何与截图超时降级，并把能力边界与停止规则写进工具说明和文档。
- **日期**：2026-12-21 开始。
- **状态**：`done`（用户已授权开发、文档、提交与复测；2026-12-21 完成）。

## 范围（对应 G13–G15 改进意见）

1. **可信触摸**：新增 `webpage_touch`，支持 `tap`、`long_press`（`duration_ms`）、`swipe`（`to_ref` 或 `delta_x/delta_y`）；通过 `Input.dispatchTouchEvent` 派发，保证 `isTrusted=true`、`pointerType=touch`，沿用现有窗口输入租约、遮挡检查、iframe 坐标与超时清理；新增配置 `touch`（默认 true）。
2. **鼠标按住**：`webpage_mouse` 新增 `action="hold"` 与 `duration_ms`，原子完成按下-保持-抬起，异常/取消/超时补抬起；新增配置 `hold`（默认 true）。
3. **IME 组合输入**：`webpage_input` 新增 `action="compose"` 与 `value`，聚焦目标后通过 `Input.imeSetComposition` + `Input.insertText` 产生可信 `compositionstart/compositionupdate/input` 并提交文本；文档注明 CDP 的 `compositionend` 为 `isTrusted=false` 的边界。
4. **能力矩阵与停止规则**：更新 `webpage_mouse`、`webpage_touch`、`webpage_input`、`webpage_execute` 描述、系统提示与文档：列出可信输入/不支持项；明确 `webpage_execute` 页面内合成事件 `isTrusted=false` 不能替代真实输入；要求页面依赖不支持的可信输入/硬件时如实报告阻塞，不探测宿主进程/源码/CDP；补 `webpage_dialog status → accept(prompt_text)` 指引。
5. **瞬态浮层观察**：动作后局部观察（`guardGlobal`）识别并回退全页的范围扩展到小尺寸菜单/浮层/弹框（`role=menu/listbox/dialog/alertdialog/alert/tooltip`、`<dialog>`、`aria-modal=true`、fixed/absolute 高 z-index 的 body 末尾 portal），返回 `scope_reason=global_overlay` 与完整 portal 节点，不再漏掉 G13/G15 型菜单。
6. **脚本模式原子交互**：`webpage_execute mode="script"` 新增 `ops.hover`、`ops.drag`、`ops.hold`、`ops.tap`、`ops.longPress`、`ops.swipe`、`ops.compose`，让一次 `run_code` 内可完成 hover→读取→点击→拖拽；更新 SDK 版本/help/策略检查/步超时。
7. **快照几何**：`webpage_snapshot` 新增可选 `geometry=true`，为可操作 ref 返回视口坐标框（主视口坐标，含 iframe 偏移，上限 32 项，失败项跳过），避免自定义滑块额外两次 `webpage_element`。
8. **截图超时降级**：截图 CDP 命令使用独立较短超时（10s），超时报明确可读错误并提示改用 `webpage_snapshot`/稍后重试，不占用 30s；保留既有截图正常路径。
9. **文档**：更新任务档案、`docs/网页交互.md`、`docs/快照与上下文.md`、`docs/架构与实现.md`、`docs/遗留问题.md`（如适用）、`README.md`（如列工具/能力）；完成后写过程记录与验收记录，按需提交。

## 验收标准 AC

- **AC1 触摸**：`webpage_touch` 的 `tap`、`long_press`、`swipe` 在真实 Chrome 页面产生 `isTrusted=true`、`pointerType=touch` 的 pointer/touch 事件；`long_press` 按住时长落在请求值容差内；`swipe` 路径经过中间点；取消/超时/失败会清理触点；跨源 iframe 目标可用；禁用配置时拒绝且不派发。
- **AC2 鼠标按住**：`webpage_mouse action="hold"` 原子按下-保持-抬起，保持时长可测；中途失败/取消会补抬起并诚实报告按钮状态。
- **AC3 IME**：`webpage_input action="compose"` 在输入框/可编辑区产生 `compositionstart/compositionupdate` 与 `input` 且写入最终 `value`；空值、不可编辑目标、禁用配置拒绝且不改动；文档说明 `compositionend` 信任边界。
- **AC4 能力边界**：系统提示与工具描述明确列出支持的可信输入、合成事件无效、缺失能力时的阻塞报告规则与 dialog 用法；`webpage_execute` 描述含合成事件警告。
- **AC5 瞬态浮层**：动作后局部观察遇到 G13/G15 型 `role=menu` 小菜单或 `role=dialog` 底部面板时自动回退全页（`scope_reason=global_overlay`），大纲/refs 含 portal 内按钮；显式区域快照不被无关常驻 fixed 元素误触发；既有全屏浮层识别不回归。
- **AC6 脚本 ops**：`mode="script"` 中可调用新增 ops，单个脚本完成 hover→snapshot→click→drag/touch/compose 等组合，步数与超时计数正确；禁用配置拒绝；未知 op 报错列出可用项；`help="script"` 更新。
- **AC7 几何**：`webpage_snapshot(geometry=true)` 返回与 `webpage_element` 一致的可操作控件视口框（含 iframe 内 ref）；未传 `geometry` 时输出与性能路径不变；上限/失败不使快照失败。
- **AC8 截图**：截图命令超时上限不超过 10s，超时错误提示改用 snapshot/重试；正常截图与带 marks 截图不回归。
- **AC9 质量门**：`pnpm typecheck`、`pnpm test`、`pnpm build` 通过；新增/修改测试覆盖 AC1–AC8；真实 Chrome 集成验证通过；固定测试实例复测（触摸/长按、IME、浮层观察等）通过。
- **AC10 交付**：过程记录/验收记录/文档已更新；只提交本任务文件（保留他人未提交改动与 G1–G15 既有证据）；未推送远端。

## 硬约束 C 与原因

- **C1 只动本任务文件**：保留 AGENTS.md 用户已有“注释”改动、既有 `.sharp-wish/g13-g15`、G13–G15 过程记录与默认工作区既有报告；未授权不切分支、不推送。
- **C2 可信输入不降级**：所有新输入必须走真实 CDP 输入事件，不用页面脚本合成事件替代；命中遮挡/不可见/禁用沿用既有拒绝语义。
- **C3 不破坏既有契约**：既有工具名/参数/回执字段向后兼容；`webpage_mouse`、`webpage_input` 既有行为与测试不回归；快照默认输出体积/格式不变（除新可选字段）。
- **C4 清理与诚实**：异常/取消/超时清理触点与鼠标按钮；回执区分已派发/未派发/结果未知；文档如实写 CDP `compositionend` 信任边界与未覆盖范围。
- **C5 本机路径与文档中文**：文档/注释/提交说明中文；脚本不写死本机路径；临时夹具与证据放 `.probes/`。

## 保护既有行为 R

- R1 既有 `webpage_mouse` click/hover/drag/scroll、`webpage_input` fill/select/press、dialog/upload/download/execute 行为与测试不回归。
- R2 既有全屏浮层识别、`scope=ref:`/`tail`/`viewport` 区域语义、`scope_reason` 既有值不回归；显式区域快照不因常驻元素误回退。
- R3 既有 G1–G15 记录、报告哈希与文档文件不被覆盖/删除。
- R4 性能：未传 `geometry` 时 snapshot 不新增额外逐 ref CDP 往返；截图超时不改变正常截图时延。

## 重要假设与验证方式

- 假设 Chrome/Electron 的 `Input.dispatchTouchEvent` 不依赖触摸模拟即可产生可信事件（已用无头 Chrome 实验验证）；真实测试实例仍需复测。
- 假设 `webpage_touch` 作为基础工具在导航后与 `webpage_mouse` 同时解锁（加入 disclosure 基础键）；如渐进披露测试要求更新，一并更新断言。
- 验证：单元测试（provider/pointer/ops/overlay/tool schema）+ `pnpm typecheck` + `pnpm test` + `pnpm build` + 真实 Chrome 集成脚本 + 固定测试实例真实模型复测；证据保存 `.probes/` 并写过程记录。

## 验收结果（2026-12-21）

- **AC1 触摸**：通过。`webpage_touch` tap/long_press/swipe 在无头 Chrome 152 与固定实例 Electron 44.11.5 真实页面产生 `isTrusted=true`、`pointerType=touch`；长按 800ms、滑动路径与跨源 iframe 可用；失败/取消清理已由单测覆盖；配置关闭拒绝由工具/脚本测试覆盖。
- **AC2 鼠标按住**：通过。真实 Chrome 测得按住 350ms 请求约 356.2ms，抬起后 buttonState=up；异常/取消补抬起由 provider 单测覆盖。
- **AC3 IME**：通过。`compose` 产生可信 compositionstart/compositionupdate/input 并写入“你好世界”；`compositionend isTrusted=false` 已写入回执/文档/系统提示；空值/不可编辑/禁用由单测覆盖。
- **AC4 能力边界**：通过。系统提示、工具描述与 docs/网页交互.md 含能力矩阵、合成事件警告、阻塞停止规则与 dialog status→accept(prompt_text)/dismiss 指引；测试断言通过。
- **AC5 瞬态浮层**：通过。真实 Chrome 自测 G13 型 hover body menu 回退 `scope=full`、`scope_reason=global_overlay` 且含 Confirm Action；显式区域快照不回退；模型轮 touch 长按菜单同样命中 `global_overlay`；高 z-index portal 与探针单测通过。
- **AC6 脚本 ops**：通过。SDK 2.3 新增 hover/drag/hold/tap/longPress/swipe/compose 与 snapshot geometry；ops/help 单测通过；禁用配置报 BROWSER_EXECUTE_POLICY_BLOCKED；未知 op 列出可用项。
- **AC7 几何**：通过。无头 Chrome 自测 geometry 与 DOM 视口框误差 ≤3px，并含跨源 iframe 主视口偏移；未传 geometry 时无该字段；上限 32、失败跳过由实现与单测覆盖。
- **AC8 截图**：通过。单测注入 25ms 验证 10s 独立超时错误与 snapshot 回退提示；真实 Chrome 普通/marks 截图正常返回。
- **AC9 质量门**：通过。`pnpm typecheck`、`pnpm test`（1844 passed / 17 skipped）、`pnpm build` 通过；真实 Chrome 自测 16/16；固定测试实例真实模型复测通过（session-9c2e16b2、23 步、77.132s、服务端遥测一致）。
- **AC10 交付**：通过。文档/过程记录/验收记录已更新；仅提交本任务文件；G13–G15 未提交条目与既有 182 个报告哈希保留；未 push。
- **证据**：`.probes/capabilities-selftest-report.json`、`.probes/capabilities-server-state.json`、`.probes/capabilities-session-summary.json`、`.probes/capabilities-baseline-diff.json`；过程记录 `docs/records/2026-12-21-capabilities-completion.md`。
- **下一步**：无（已结项）；未推送远端。
