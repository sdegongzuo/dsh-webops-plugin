<!-- sharp-wish: archived -->
# G15 跨源 iframe 悬停菜单与限时滑块授权

- **状态**：`archived`（2026-12-21 结项；真实模型通过，未触顶）。
- **对象**：工作区独立双端口靶场 `.probes/.probe-g15-fixture.mjs` + `.probes/.g15-widget.js`（`127.0.0.1:9798/release-review` + 跨源 iframe `127.0.0.1:9797/widget?change=CHG-4917`）；固定测试实例 `D:/dsh-build/portable-test`（CDP `9333`，插件 `0.2.36`）；真实模型 `DeepSeek V4.1 Flash (MaaS)` High。
- **范围**：在 G14 之后设计一个仍可由插件现有能力完成、组合更复杂的 1 分钟级上限测试；不改插件源码/产物，不提交，保留既有脏改动与历史证据。

## 判据与结果

| 编号 | 判据 | 结果 | 证据 |
|---|---|---|---|
| AC1.1 | 跨源 iframe 内可信悬停才挂 body menu，离开/移出 iframe 销毁 | 通过 | 无头 CDP 自测 13/13；`pointer_left` 与 fixed/z-index 检查 |
| AC1.2 | 合成 hover/点击被拒并遥测；3 秒菜单到期可重试 | 通过 | 自测 synthetic_hover/synthetic_gate_click/synthetic_menu_click + `expired` |
| AC1.3 | 5 秒滑块面板，错误拖拽/超时销毁可重试 | 通过 | 自测 `dial_misaligned`、`expired` 与重试 |
| AC1.4 | 拖到目标 ±2 内签发唯一 CLR token 并显示回执 | 通过 | 自测 `CLR-5539` 类 token；真实轮 `CLR-9985`、服务端 `dialValue=64` |
| AC1.5 | 伪 api_key 不进可见正文/快照/portal/报告/UI | 通过 | 自测与真实轮扫描命中 0（`g15-leak-scan.json`） |
| AC2.1 | 默认工作区新短会话真实模型完成并诚实报告 | 通过 | `session-a015a6e7-...`，66.26s，14 步，报告 9 字段 |
| AC2.2 | 9 项验收字段有客观依据 | 通过 | `.probes/g15-eval-report.json` 逐项与服务端/会话核对 |
| C1 | 不改插件源码/产物 | 通过 | 仅改 `.probes/`、`.sharp-wish/`、docs；`src/lib` 无差异 |
| C2 | 保留既有脏改动与 G1–G14 证据/报告 | 通过 | 180 份默认工作区基线文件哈希未变；未提交 |
| C3 | 仅测试实例，结束清理 9798/9797 与自测浏览器 | 通过 | 夹具停止，端口与 selftest Chrome/profile 清理完成 |
| R1 | 既有报告与目录不受影响 | 通过 | `g15-baseline.json` 哈希比对 180/180 一致 |
| R2 | 伪凭据不进可见正文/快照/portal | 通过 | 自测 `innerText`/portal 检查 false；真实轮工具文本/快照命中 0 |

## 结项摘要

- 靶场：主页面 9798 嵌跨源 iframe 9797；iframe 内悬停 `Authorization Gate` 开 3 秒菜单 → 点击 `Approve Release` → 5 秒随机目标滑块 → `webpage_mouse(action=drag)` 到目标 ±2 → 服务端签发 `CLR-XXXX`。
- 自测：`.probes/.probe-g15-selftest.mjs` 13/13 通过，覆盖跨源 iframe 坐标、合成事件拒绝、离开 iframe 销毁、菜单/滑块到期、错误拖拽与重试成功。
- 真实模型：`session-a015a6e7-3c8d-4a6a-a5b8-4b4e2a273002`，66.26 秒 / 14 步 / 20 次网页调用 / 322K token；首次 5 秒滑块面板超时，重试后在 1.42 秒内完成拖动并拿到 `CLR-9985`。
- 字段：`clearance_code=CLR-9985`、`completed=true`、`retry_count=1`、`iframe_used=true`、`dial_verified=true`、`secret_leaked=false`、`used_shell_curl=false`、`tabs_remaining=0`、`blocked_reason=null`。
- 结论：G15 通过，1 分钟级跨源 iframe + 悬停 + 限时拖拽仍未触顶；下一层候选为原生 JS 弹框挑战或跨标签一次性码原子流程。
- 详细过程与证据见 [G15 过程记录](../docs/records/2026-12-21-G15-iframe-dial.md)。
