# IME 逐段组合、候选提交与取消保留原文

- **日期**：2026-12-22
- **进度**：已结束（实现、单测、真实 Chrome 无头自测通过；未更新固定测试实例、未跑真实模型复测）
- **对象**：本仓 main 本轮提交；构建后 `lib/`；本机 Chrome `159.0.8154.110` 无头 CDP

## 目标

处理第 4 项能力缺陷：确认 CDP/IME 信任边界，补齐 `webpage_input action=compose` 的逐段组合、候选选择、中途取消（提交前取消并保留原文）与回执，同时保留并明确无法通过 CDP 实现的边界。

## CDP 实验事实（Chrome 159.0.8154.110）

- `/json/protocol` 无 `imeCommitComposition`，直接调用返回 Method not found。
- `Input.insertText` 提交时 `compositionstart/update`、`beforeinput/input` 可信，`compositionend` 始终 `isTrusted=false`；失焦、切焦点、Tab 结束同样。
- 空 `Input.imeSetComposition({text:""})` 取消：`compositionend` 仍不可信；全选后取消会清空选区文本。若在开始组合前把光标折叠到原文末尾，取消后 textarea 与 contenteditable 均保留原文。
- 组合期间 Enter/空格/普通字符/VK229 Process 不会结束组合，只追加文本或产生普通按键事件；Escape 不取消组合且 value 不变；按键事件不能驱动 CDP 未暴露的候选控制器。
- 逐段 `imeSetComposition`（如 `ni` → `nihao` → `你好`）再 `Input.insertText("你好")` 产生每段可信 `compositionupdate/input`，最终值正确，最后的 `compositionend` 仍不可信。

## 实现摘要

- 新增 `src/browser/compose.ts` 共享 `planComposition` / `ComposeOptions` / `MAX_COMPOSE_STEPS=32`：统一校验 `steps` 非空 1–32 段，提交模式自动补齐最终 `value` 后候选总数仍 ≤32；取消模式不补最终候选。工具参数校验、脚本 ops 与 CDP provider 共用该计划。
- `compose` 支持 `steps[]` 逐段发送 `Input.imeSetComposition`，提交以 `Input.insertText(value)` 写入；`cancel:true` 发空 `imeSetComposition` 取消且不提交。cancel + 合法 steps 可省略 value（或传空字符串，采用末段作为准备文本）；无 steps 时 value 仍先作为候选发送再取消（只取消已列出的候选序列，要提前中止就把 steps 截到目标位置）。
- 准备脚本在取消模式把光标折叠到目标末尾、跳过 maxLength 预检；无法定位光标的输入类型返回 `cancel-unsupported`，派发前拒绝。提交模式仍按最终 value 检查 maxLength。
- provider 在首条 `imeSetComposition` 发出前即标记 composing，任一 imeSetComposition/insertText 失败都尝试补发空组合清理，清理失败不覆盖原错误。
- 工具与脚本参数、schema、帮助、系统提示同步；回执 `composition:{candidate_steps,outcome}`，`candidate_steps` 为实际派发的非空候选次数（含自动补齐的最终候选，不含取消空组合）。
- 文档更新：`docs/网页交互.md`、`docs/架构与实现.md`、`docs/CDP实测事实.md` §11、`docs/遗留问题.md`、`README.md`。

## Review 结果与处理

- **Standards 轴**：指出验收/过程记录缺失、mixed 文档中 G13–G15 未提交内容不可纳入本次提交、maxLength 校验对象错位、imeSetComposition 失败清理漏路径、校验重复、回执字段命名口径与测试缺口。已补记录与验收节；本次提交只暂存本任务内容；取消模式跳过 maxLength；失败清理与测试补齐；抽取共享 compose 计划；字段改为 `candidate_steps`；补工具层回执透传与取消不支持测试。`provider.test.ts` / `index.test.ts` 属仓库文件规模例外，共享夹具下沿用既有分组做小量扩展。
- **Spec 轴**：指出 cancel 仍要求 value、不能在某一步后中止、candidate 计数口径、32 段自动补齐可能到 33、遗留问题引用验收缺失。已支持 cancel+steps 省略 value；明确 steps 截断即提前中止；候选合计限制 32；口径改为 `candidate_steps` 并同步文档；补齐验收记录。
- **保留边界**：`compositionend isTrusted=false`、没有真实输入法候选窗与按键级候选交互，无法通过当前 CDP 伪造为可信；本轮不宣称跨越该边界。

## 验证

| 层级 | 命令/对象 | 结果 |
|---|---|---|
| 静态检查 | `pnpm typecheck` | 通过 |
| 单测 | `pnpm test` | 91 文件（89 passed、2 skipped）；1877 用例（1860 passed、17 skipped） |
| 构建 | `pnpm build` | exit 0 |
| 真实 Chrome 无头自测 | `node .probes/.probe-ime-controls.mjs`（构建后 CDP provider） | `.probes/ime-controls-selftest-report.json` **5/5 passed** |

真实 Chrome 自测覆盖：textarea steps 提交（候选 3 段、`candidateSteps=3`、`outcome=committed`、composition 事件可信/end 不可信）；textarea cancel（`candidateSteps=2`、`outcome=cancelled`、原文保留、未提交 value）；contenteditable cancel 保留原文；contenteditable steps 提交最终值；非法 steps 在派发前拒绝且原文不变。

**未验/跳过**：未更新固定测试实例 `D:/dsh-build/portable-test`，未跑真实模型复测；未在桌面客户端 GUI 复验新参数；非法 steps 超 32、cleanup 失败、取消不支持类型、maxLength 跳过等由单测覆盖，未逐项在真实 Chrome 复现；未对全部 input 类型逐一验证光标定位能力。正式实例 `D:/app/dsh` 未动。

## 证据与清理

- 真实 Chrome 探针：`.probes/.probe-ime-controls.mjs`、`.probes/ime-controls-selftest-report.json`（临时 profile 已清理，CDP 端口随机/临时）。
- 其它 CDP 实验脚本：`.probes/.probe-ime-protocol.mjs`、`.probe-ime-commit.mjs`、`.probe-ime-cancel.mjs`、`.probe-ime-cancel-caret.mjs`、`.probe-ime-controls.mjs`（均在忽略目录，不入库）。
- 提交范围：本任务源码、测试、相关长期文档与新增过程记录；保留工作区既有 G13–G15 未提交条目及 `.sharp-wish/*`、G13–G15/G1–G12 records 文件不动。

后续入口：长期说明见 [网页交互](../网页交互.md)、[CDP 实测事实](../CDP实测事实.md)、[遗留问题](../遗留问题.md)。