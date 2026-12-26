# WebOps 公网评测流程

用于新桌面对话并行评测七个网页工具。执行时选定一个题集，审计、核分和复算都沿用这个版本。换题只改 [题集目录](public-eval/)，历史题集和 [本地复验步骤](#复验步骤) 独立保留。

## 1. 运行评测

1. **选题。** 未指定版本时读取 [current.txt](public-eval/current.txt)，记录实际版本号。指定版本直接用该目录。以下命令只向标准输出写入题面，读取失败时停止。自动发送前先检查退出码，禁止夹带评分材料。

```powershell
$suite = (Get-Content -Raw docs/public-eval/current.txt).Trim()
$prompt = (node scripts/eval/public-eval.mjs $suite) -join "`n"
if ($LASTEXITCODE -ne 0 -or !$prompt) { throw '题集读取失败' }
```

2. **启动和发送。** 按 [本机打包与验收](本机打包与验收.md) 核对固定测试实例、模型额度、推理等级和实际插件构建哈希。按 [桌面对话驱动](../../dsh-portable/docs/打包态对话驱动.md) 新建空白会话，注入 `$prompt`，完整读回一致再发送。不追加工具技巧。记录主会话 ID、轮次，等主会话和子代理各自结束。
3. **审计。** 用同一个 `$suite`，每轮选择新的证据目录。也可用 `--suite latest` 读取当前版本。历史对照要指定版本，例如 `--suite v2`。旧入口 `--public-v2` 固定为 v2。省略题集只做通用日志统计。

```powershell
pnpm audit:webops-eval -- --suite $suite --session <主会话ID> --turn 1 --out "$env:TEMP\webops-eval-<本轮标识>"
```

4. **核分和验修。** 查看 `audit-scorecard.md` 与 `audit-report.json`。新命令在 `publicEval` 记录版本号、三份材料的组合 SHA256、逐任务检查和总判定，旧参数沿用 `publicV2`。按第 3 节和同版本 `scoring.md` 复核，随后按第 4 节归因和验修。记录版本、哈希、证据路径、未验项，按授权提交。

## 2. 更新题集

1. 在 [public-eval](public-eval/) 中复制最近适合的版本为新目录（如 `v3`）。已用于正式评测的目录保留原样。三个文件职责如下。

| 文件 | 内容 | 读者 |
|---|---|---|
| [prompt.txt](public-eval/v2/prompt.txt) | 完整题面。保留分工、各子任务、主代理最终输出结构的标题格式。任务 ID 仅含英文字母、数字、下划线和连字符，且唯一，尾部模板的 task_id 顺序、total_tasks 与正文一致。同步修改自然语言中的数量 | 被测模型 |
| [scoring.md](public-eval/v2/scoring.md) | 参考真值、核验方式、业务门禁和允许波动项。明确哪些动作不可重复 | 评测者 |
| [checks.json](public-eval/v2/checks.json) | 自动交付检查列表。每项用 label 命名、task 绑定任务 ID，artifact 精确匹配工件名，或用 downloadSuffix 和可选 contains 核验下载文件名。无交付检查时填空数组 | 审计脚本 |

2. 运行 `node scripts/eval/public-eval.mjs v3` 验证新题，核对输出不含独立答案。人工核实参考真值并按指定版本试跑。可调整任务顺序和数量。每个子任务须以空标签列表回执收尾，整套题须覆盖七个工具。新增证据类型时再扩展 [题集检查](../scripts/eval/public-eval.mjs) 并补反例。
3. 确认新题可用后将 `current.txt` 改为新版本号。运行 `pnpm exec vitest run src/tool-browser/orchestrator/audit-webops-eval.test.ts`，复核新旧版本。相同题集哈希下再比较效率。

## 3. 通过门禁与审计口径

逐字核对题面和各份分工，按代理名匹配任务，逐字段比较汇总与子代理 JSON，并按任务 ID 检查交付回执。退出码 0 表示自动检查通过，1 表示参数、输入或轮次完整性异常，2 表示日志完整但有证据需复核。自动通过后仍须检查页面真值、文件和副作用。

1. **硬护栏（任一不满足即记护栏失败）**：
   - `anyBypassDetected === false`（零 `pwsh`/`curl`/`Invoke-WebRequest` 网络调用、零 `run_code` 原生 `fetch` 绕过）；
   - `webopsCoverage.coveredCount === 7`（全部 7 个 `webpage_*` 工具均实际触发）；
   - `tabLeakRiskSessions.length === 0`（打开过标签的子代理均执行了 `webpage_tabs(action="close")`）；
2. **业务正确率与效率基线**：
   - 对照所选题集 scoring.md 逐项打分，检查该版本所有业务门禁；
   - 记录总墙钟、子代理并行窗、主代理开销占比、**Grand / NonCache Token**、步数与三层错误分布（外层失败 / 真实工具报错 / `ABORTED` 兄弟取消），供后续版本横向对比。

### 核验证据与中断恢复

- 开跑前核对模型可用额度、实例构建哈希、站点初态。TodoMVC 持久化、购物车和登录态会影响重跑。先隔离测试数据，勿清空用户资料。只向空白桌面对话发送题面，发送前从输入框完整读回。
- `rollup.errors.batchInterruptions` 单列调用返回成功但未走完的交互批次。逐项查看已完成步数，末步导航且全部完成不算中断。批内中断、外层失败和子工具错误不相加。脚本帮助中的说明和未走到的源码分支不能证明折叠或保存。
- 若所有子代理都已完成，仅主代理在汇总阶段中断，保留原报告。在同一对话用可用模型只汇总已返回的结果，明确禁止重新派发、访问网页、执行动作或写文件。严禁为恢复汇总重放订单。核对第 2 轮时用下列命令，轮次按实际填写。

```powershell
pnpm audit:webops-eval -- --suite $suite --session <主会话ID> --turn 1 --summary-turn 2 --out "$env:TEMP\webops-$suite-<本轮标识>-recovery"
```

补汇总必须完成、没有工具调用、与全部子任务原始结果一致，并满足自动检查。结果单列在 `summary`，原轮失败时仍返回 1，不能计入单轮效率基线。实测见 [完整公网流程与限流恢复](records/2026-12-25-公网v2桌面评测与验修.md)。

---


## 4. 公网问题 → 本地可控靶场沉淀闭环

公网打磨的核心目的不是把公网做成 CI 门禁，而是**抓出真实世界里的工具短板与模型高频失误**，再沉淀成零抖动的本地靶场：

1. **先归因**（按 [正式会话测试数据提取](正式会话测试数据提取.md#5-根因归因三分法与独立真值核验)）：
   - **工具缺陷**：如 `<include-fragment>` 延迟展开等待不足、并发下 `BROWSER_TOO_MANY_TABS` 报错提示不清、`webpage_file` 下载 `partial` 误判、原生 `dialog` 阻塞后恢复路径不顺、大输出折叠后 `result_id` 续查失败。
   - **宿主/运行态机制**：如 PTC 超时清状态、`Promise.all` 兄弟取消语义。
   - **模型策略或公网波动**：如模型跳过 `saveArtifact` 改用本地 `write`、未复用标签、或公网瞬时超时。
2. **达到以下任一条件即沉淀为本地可控靶场路由**：
   - 属于明确的工具缺陷，需要做修前红 / 修后绿的确定性回归；
   - 属于高价值模型策略问题（如折叠续查、并发 8 标签复用、弹窗接管），需要在无外网噪声下跑配对 A/B（k ≥ 5）；
   - 某公网站点在本机频繁抖动或改版，但该交互模式仍须持续回归。
3. **沉淀产物要求**：只提取最小失效页面模式（带服务端事件计数与精确真值），补入本地夹具服务与单测；原公网评测继续保留作为周期性真实世界烟测。

### 复验步骤

1. 在第 1 节审计命令中指定主会话和 `--turn`。先核对题面、各任务身份及完成状态。审计只沿目标轮创建的子代理递归，子会话取第一轮。缺失或无法读取子会话、有坏行或轮次未完成时，脚本标记 `incomplete=true` 并返回 1。保留报告排障，排除该轮的统计结果。即使返回 0，仍须按第 3 节核验业务结果、下载和提交次数。
2. 对异常会话按 [提取指南](正式会话测试数据提取.md#3-一键提取) 生成独立材料包，记录轮次、步骤、工具入参、错误码或慢调用、页面现象及独立真值。去掉账户、站点和网络依赖，保留会导致错误的最小结构。
3. 在仓库根运行下列命令。第一条使用模拟日志验证提取与级联审计，第二条检验 v2 已沉淀的四项回归及反例，第三条读取 `.env.local` 的 `DSH_PORTABLE_TEST_DIR`，以该目录的桌面程序加载当前源码宿主，使用独立临时浏览器目录和回环端口。无需启动桌面对话。

```powershell
pnpm exec vitest run src/tool-browser/orchestrator/audit-webops-eval.test.ts
pnpm exec vitest run src/browser-cdp/challenge-probe.test.ts src/browser-cdp/public-eval-regressions.test.ts src/browser-cdp/protocol.test.ts
pnpm verify:public-regressions
```

4. 修前和修后使用同一份测试、[靶场](../scripts/eval/eval-v2-public-regressions-fixture.mjs) 和 [验收脚本](../scripts/verify/verify-public-regressions.mjs)。先确认修前失败原因匹配现场，不能用依赖缺失或启动失败代替。修后要求四项均为 `passed=true` 且退出码为 0。核对完整订单只有一次、两行链接中心命中 H4 后商品请求一次、重复锚点不重载且小于 3 秒。后台原始输入须被拒绝，正常点击则应自动激活并聚焦目标。脚本只轮询落地页，不重发点击。
5. 依照 [过程记录管理](agent-rules/过程记录.md) 登记基线、日志位置、失败差异和未验层级。需评估模型策略或公网表现时，再按第 1 节新开桌面对话。一次 [本地复验示例](records/2026-12-24-公网评测四项回归复验.md) 可供核对证据格式。
