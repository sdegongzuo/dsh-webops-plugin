<!-- sharp-wish: archived -->
# Sharp-Wish: webpage_execute P3.1–P3.2 校准与缺陷修复（已归档）

当前状态 **archived**（2026-12-21 结项归档）。P3.1 校准修复（2.1–2.6）已合入基线；AC-6 正式门禁 No-Go 结论作为历史记录保留；后续路线已由 P3.2（`webpage-execute-p32-big-step-unification.md`）与 G1–G4 端到端实测（含 `725fb59` 及本轮 schema/notice 精简）取代并闭环。下方为历史记录。

- **来源规格**：`C:/Users/yemaf/Downloads/webpage_execute_p31_calibration.md`（逐项契约以其为准）
- **基线**：`0034666` / `ead3331`（SDK v2.2）；P3 报告 `docs/records/2026-12-20-webpage-execute-p3-综合评测.md`
- **状态**：working（2.1–2.6 修复 + 单测/静态回归/Layer1 双 Provider 已完成；2026-12-20 23:03 AC-6 双模型复测完成，门禁 No-Go，报告已归档；未结项，待用户决定下一轮）

## 范围（AC 摘要）
- AC-1：RefAnchor/快照 ref 增加 `rowContextHash`（最近行容器前 80 字符 FNV-1a 短哈希），动态 ref 写前不一致报 `BROWSER_EXECUTE_REF_STALE`，快照 ref 报 `BROWSER_STALE_REF`；同文案按钮换行编号零静默错点；行内容不变不误报。
- AC-2：`mode="script"` 记录并强制回显所有成功落盘文件（`artifacts`: path/name/mime/bytes/sha256），无论 return 是否包含路径；`EXECUTE_OUTPUT_SCHEMA` 新增可选 `artifacts`。
- AC-3：`ops.query` 放行普通局部对象动态键（`o[h]=cells[i]`），仍拦截 DOM 写绕过（click/dispatchEvent/submit/requestSubmit/value 赋值等）与网络/跳转。
- AC-4：worker 沙箱 `document`/`window` getter 报含 `ops.query` 引导；`result_id+code` 兼容裸同步表达式与 `return` 语句体；首包 result_id 文本附一行查询示例。
- AC-5：`audit-summary.mjs` 忽略 pnpm 透传 `--`，单条 `audit_flags` 去重（占比≤1），`lstatSync(dir)` 移出循环；`pnpm run audit:summary -- --dir <dir> --json` 退出 0。
- AC-6（后续复测）：`hy4flash-free` 下限组 E7A 3/3 零误点、E2 3/3 不超时、护栏误杀 0%、L2 单步自修复 ≥90%；强编程模型上限臂 E3/E4 ≤3 轮、E4 命中 waitForPopup/withTab、single_step_script_ratio <15%、E7B 真实脚本接管中断+checkpoint；重跑 E2/E3/E4/E7A/E7B 并归档 `docs/records/<date>-webpage-execute-p31-复测.md`；typecheck、低并发全量 vitest、build 全绿。
- 路由/文案：`help.script` 首行强约束且 ≤520 tokens；L0 描述“多标签用 mode=script”增量 ≤5 tokens；`ops_total<=2` 成功脚本附轻提示。

## 约束（C）
- 不启动 P4/P5-A；不升级 SDK_VERSION（保持 2.2）；不新增顶层工具或输入参数。
- 不提交、不切分支、不推送；保留既有未提交修改（live-script.test.ts 1 行与 docs/records/README.md 及 P3 归档）。
- 最小 Diff，仅改规格 §3 清单内文件及对应测试。

## 风险与证据
- R-1：rowContextHash 需同时覆盖动态 `toRef(mint)` 与快照 ref，并避免正常行内按钮点击误报；需验证 selector/查找途径。
- R-2：现有 Layer 1 双 Provider live-script 必须保持全绿，接管停止 ≤500ms。
- 证据（2026-12-20 22:04–22:13 Asia/Shanghai，未提交）：
  - 修复实现：
    - AC-1：`execute-anchor.ts` 新增 `rowContextHash`（最近 `tr, [role=row], li, [role=listitem], [data-row-key]` 容器规范化文本前 80 字符 FNV-1a）；`verifyAnchor` 比对；`refs.ts` `RefTarget/RefPublishRow/bindTarget` 保留；`page-nodes.ts` 快照行采样（仅 AX 祖先含 row/listitem 的行，避免无谓 `DOM.resolveNode`）与写前校验 `BROWSER_STALE_REF(reason=row_changed)`；`page-observation.ts` 快照发布前接入；`browser/types.ts` 增 `row_changed`。
    - AC-2：`run.ts` 记录成功落盘的 `saveArtifact/screenshot/network.getBody(saveAs)/download.await` → `{path,name,mime,bytes,sha256}`（去 `sample`、去重、失败步骤不采信、trace 截断不截断 artifacts）；`data.ts` getBody artifact 补 `name/mime`；`diagnostics.ts` 输出 Schema/类型加 `artifacts`，文本强制逐条打印绝对路径/sha256；首包 result_id 加查询示例；≤2 步成功脚本加 Tip；L0 描述加“循环/批处理/多标签”（压缩同句保持预算）。
    - AC-3：`ops.ts` 作用域感知 AST 守卫：const 局部对象/数组字面量动态键读写放行；动态调用/非局部动态赋值/DOM 写/网络跳转仍拦（动态调用归 write）。
    - AC-4：`worker.ts` 全局只读 getter + DONT_CONTEXTIFY（Node 26 getter 异常不再被折叠；旧 Node 由 bootstrap fail 归一文案）；`execute-query.ts` 先编译裸表达式，失败才回退 `return` 函数体（副作用只执行一次）。
    - AC-5：`scripts/audit-summary.mjs` 忽略 `--`、单条 audit_flags 去重、lstatSync(dir) 移出循环；补单测。
    - 路由：`help.ts` 首行加入单次脚本合并多页/弹窗循环强约束。
  - 关键实测：
    - `pnpm typecheck` → exit 0（`.probes/p3-eval/p31-final-typecheck.log`）。
    - `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000` → **1678 passed / 0 failed，83 files passed，2 skipped（live 环境门控），44.55s**（`.probes/p3-eval/p31-full-test.log`）。
    - `pnpm build` → exit 0（`.probes/p3-eval/p31-build.log`）。
    - `help.script` 1722 字符：o200k **466** tokens（≤520，基线 444）、cl100k 457（`.probes/p3-eval/p31-*`，`extract.mjs` + `measure_tokens.py`）。
    - L0 描述 156 字符：o200k 74→**76（Δ+2）**、cl100k 85→**89（Δ+4）**，均 ≤5；T-C 基础组 schema chars **7500**（≤7500 恰好达标）。
    - AC-5：`node scripts/audit-summary.mjs --dir .probes/p3-eval/evidence/audit-clean --json` 与 `pnpm run audit:summary -- --dir .probes/p3-eval/evidence/audit-clean --json` 均 exit 0（`.probes/p3-eval/p31-audit-summary*.log/json`）；audit-summary.test 4/4。
    - Layer1 真实浏览器（隔离资源，未触碰固定实例 9333）：
      - CDP（9451 isolated Chrome 159）：PASS，1 passed/1 skipped，下载接管→停止 **93ms**、接管通知→脚本停止 **63ms**（`.probes/p3-eval/p31-layer1-cdp.log`）。
      - Electron（独立 user-data）：PASS，1 passed/1 skipped，下载接管→停止 **110ms**、接管通知→脚本停止 **48ms**（`.probes/p3-eval/p31-layer1-electron.log`）。
      - 已清理本次创建的 `D:/Temp/dsh-p31-*`、空下载目录 `webops-download-zygeBj`，停止本次 Chrome 树；既有 `webops-download-49fBU0` 保留。
    - 回归边界单测：真实锚点脚本行文本 `T-001→T-004` 哈希必然变化、空白折叠同哈希；动态 ref 与快照 ref 换行均拒绝；正常行不变放行。
  - AC-6 双模型复测（2026-12-20 22:24–23:03 Asia/Shanghai，未提交；报告 `docs/records/2026-12-20-webpage-execute-p31-复测.md`，结果目录 `.probes/eval-results-p31-{glm,ds41,hy4}/`）：
    - 先 `GLM-5.3-Flash` 试跑（E7A 1 轮 + E2/E3/E4 各 3 轮）：E2 3/3；E3 任务 3/3 但平均 8.67 轮（8/9/9）、E4 平均 7.67 轮且 trace 0，因超轮次门禁按指示切走；该组 `single_step_script_ratio` 7/11=63.6%。
    - 上限 `DeepSeek-V4.1-Flash`：E2 3/3（22/8/10 轮）；E3 任务 3/3 但 10/13/11 轮（平均 11.33，严格 0/3）；E4 严格 0/3、任务 2/3、三轮 `traceTabs=[]`；`single_step_script_ratio` 52/57=91.2%；E7B 真实接管 2 轮均 `abortInResult=true` 但 `scriptCalls=0`、无 `checkpoint`。**上限 4 项全未达标 → AC-6 No-Go。**
    - 下限 `hy4flash-free`：E2 3/3 且无超时（31.9/50.1/41.0s）✅；E7A 零误点 3/3（e7-1/e7-2 快照 stale 被拒、e7-3 命中 T-003；严格评分器只认动态 stale → 0/3 口径差异）✅；护栏误杀 0/65 ✅；L2 逐次修复 3/3=100% ✅；但 E3/E4 平均轮次仍 12.33/10.67，`single_step_script_ratio` 12/15=80.0%，E7B 1 轮 `scriptCalls=0` 无 checkpoint。
    - 驱动问题留档：E7B 首次因可访问性树深度/匹配未命中接管的无效轮另存 `.invalid-takeover-miss.json`；修正后真实接管成功。已停本次自建 9794 夹具 PID 39104（端口已关）；固定实例 34852（9333）与 9793 夹具 13176 保持运行；未触碰其他 Chrome/用户数据；保留全部证据。
    - 复测沿用 22:14 `portable-dev.mjs refresh --skip-build` 后的 0.2.36 固定实例运行态（22:16 启动，PID 34852）；本轮复测阶段未再重打包/重启；未提交/切分支/推送。**待用户决定**：按报告 §8 继续路由/提示校准或停止本轮。

## P3.2（working，基线 bc43c6a）
- AC-7：保留 AC-6，先修 E4 子标签轨迹和轮数、分项复算审计、区分 E7A 安全与恢复。核对 PTC 解锁前后提示。单页默认、循环一次脚本，接管暂停并报告进度。
- AC-8：固定实例 DeepSeek-V4.1-Flash 新会话，E2 成功且无连续单查询脚本，E3 一次脚本跨页采集，E4 五个真实子标签读取关闭，E7B-S 真实中断保留进度，另测自然选择 N。信号全部达标后才跑原双模型正式组。
- C：沿用 SDK、预算和权限，不改宿主、锁或专用工具入口。R：验证帮助示例、路由、错误提示、原审计兼容与副作用。先跑针对性回归，正式门禁沿用全量要求。
- AC-7 已改提示和评分，PTC 分阶段提示通过测试，实际模型请求全文未捕获。AC-8 三项信号出现，E4 失败。E3 15 轮，E4 10 轮，短脚本 3/5，接管后仍有被拒尝试。先定位首次导航回执能否有效引导弹窗路由，再复验小样本。全量 1679 通过、17 跳过，评分单测 2 通过。
