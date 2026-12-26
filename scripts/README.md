# scripts/ 目录与统一入口

按职责分目录存放，避免把一次性探针和长期维护脚本混在顶层。日常优先走 `package.json` 的 `pnpm` 脚本；直接调用文件路径前先核对本表。

## 顶层共享入口

| 文件 | 职责 |
|---|---|
| `scripts/local-env.mjs` | 统一读取 `.env.local` 与环境变量（三条语义见 `docs/agent-rules/开发.md`） |
| `scripts/generate-gateway-catalog.ts` | 由 `src/tool-browser` 同一定义重生成 `src/gateway/static-catalog.ts` |

## 子目录职责

| 目录 | 内容 | 常用入口 |
|---|---|---|
| `scripts/build/` | 构建资产复制、构建哈希 manifest、插件 ZIP / tarball / 增量包打包、`zip-stage.py`、`plugin-registration.mjs`、`release-age-override.mjs` | `pnpm build`、`pnpm package:portable`、`pnpm package:plugin-update` |
| `scripts/verify/` | 并发与窗口队列检查、升级基线核对、页面审计、Electron/CDP 冒烟、打包更新、标准化疑难靶场与公网回归验收 | `pnpm check:tab-lease`、`pnpm check:window-input`、`pnpm audit:webpage`、`pnpm smoke:*`、`pnpm verify:plugin-update`、`pnpm verify:public-regressions`、`pnpm verify:lab`、`pnpm lab:serve` |
| `scripts/eval/` | 公网题集导出、会话提取与审计、失败轨迹转最小回归夹具、离线反事实回放、本地靶场/评分/配对统计、MCP 会话桥 | `pnpm audit:summary`、`pnpm audit:webops-eval`、`pnpm extract:session-review`、`pnpm extract:regression-fixture`、`node scripts/eval/public-eval.mjs <suite>` |
| `scripts/eval/step0/` | `step0*` / `step05*` 专项升级验收套件（与 `.sharp-wish/` 活跃任务对应） | `node scripts/eval/step0/step0-run.mjs`、`node --import tsx scripts/eval/step0/step05-run.mjs` |
| `scripts/probes/` | 仍维护的诊断探针（含 `input-swallow-probe/` Electron 小宿主） | `pnpm probe:input`、`pnpm probe:p4`、`pnpm probe:stale-node`、`pnpm probe:within-doc`、`pnpm probe:p2-dirty` |

## 维护约定

- 新增脚本直接放入对应职责子目录；不要在 `scripts/` 顶层新增平铺脚本。
- 一次性排障探针验证完毕即删除（不提交或随结项清理）；git 历史可找回旧探针。
- 跨仓依赖：同级 `dsh-portable` 直接调用 `scripts/build/{copy-assets,package-plugin-tarball,package-plugin-update}.mjs`、`scripts/verify/verify-plugin-update.mjs` 及测试读取 `scripts/build/package-portable.mjs`。改动这些路径前必须同步 `dsh-portable`。
