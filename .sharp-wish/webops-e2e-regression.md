<!-- sharp-wish: done -->
# 真实网页操作端到端回归

- G1 仓库里有可重复运行的真实网页操作回归：不调模型，用当前插件实现操作 Electron 网页，每条操作同时看工具回执和页面副作用。
- G2 另有按需运行的真实模型任务回归，复用固定测试实例的桌面新会话，不进日常命令。
- G3 每次执行对比上一份基线，输出成功率、假成功、重复操作、超时和 P95 操作耗时。
- AC1.1 四条浏览器命令可用，full 恰好 150 条。验证：`node e2e/run.mjs --suite full`。反例：只看工具 success。
- AC1.2 回执和页面事件分开判，工具报成功但页面没有对应副作用时 `falseSuccess=true`。
- AC1.3 驱动加载本仓库 `lib/`，Electron 用固定测试实例的 exe，用户数据不落在该实例的 `data`。
- AC2.1 `pnpm test:e2e:agent` 只在显式执行时连接已经开着的桌面。浏览器套件不调用它。
- AC3.1 没有基线时标明没有上一版本。`--update-baseline` 才写 `e2e/baseline.json`。
- C1 本机路径只从 `scripts/local-env.mjs` 来。
- C2 不改插件业务行为来迁就失败用例。
- C3 模型回归不进 `pnpm test` 和浏览器命令。
- R1 `pnpm test` 仍只跑 `src/**/*.test.ts`。`vitest.config.ts` 的 include 未改。
- 专家补充：判定沿用 2026-12-18 实测的夹具事件；回归打当前 `lib/`；基线不自动覆盖。
- 范围外：并进 CI、悬停/双击/iframe 新工具、生产实例、把当前 9 条失败改成产品修复。

## 规格与证据

| 编号 | 预期或边界 | 验证入口与输入 | 实际观察 | 结论 |
|---|---|---|---|---|
| AC1.1 | 150 条且命令能跑完 | `node e2e/run.mjs --suite full` | 150 条跑完，140 通过 / 10 失败。其后 R02 单独复跑通过 | 通过。完整 150 条没有在 R02 修正后重跑 |
| AC1.2 | 假成功单独标出 | full 回执 | 假成功 4：L14、I19、I20、I24。L09、I06 通过 | 通过 |
| AC1.3 | 当前 lib 与独立用户目录 | 启动日志 | exe 为 portable-test 的 DeepSeek Harness.exe，lib 为本仓库，用户数据为同级 webops-e2e | 通过 |
| AC2.1 | agent 不随浏览器套件运行 | full 日志与 `package.json` | full 没有连接桌面 CDP。agent 脚本存在且未执行 | 通过。agent 本身未跑 |
| AC3.1 | 无基线时不编造上一版本 | full 报告 | 写明没有上一版本基线。未执行 `--update-baseline` | 通过 |
| C1 | 无盘符字面量 | `e2e/` 检索 | 无 `D:` 字面量 | 通过 |
| R1 | 单测范围不变 | `vitest.config.ts` | include 仍是 `src/**/*.test.ts` | 通过 |

## 执行记录

- 基线材料：`docs/records/2026-12-18-真实桌面网页操作实测.md` 与临时目录里的 `run-l3.mjs`。运行入口改为仓库 `e2e/`。
- 高风险：独立 user-data-dir 未落入 `portable-test/data`。关闭竞争用例只在该用例内把 `provider.close` 推迟 400ms，结束后恢复。
- 自审。没有独立审查。
- 仍失败、按 C2 保留的用例：L14、I19、I20、I23、I24、D04、U01、U03、U13。
