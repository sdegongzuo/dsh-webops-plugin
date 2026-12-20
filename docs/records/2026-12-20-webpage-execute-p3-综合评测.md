# webpage_execute P3 综合评测记录（2026-12-20）

- **状态**：已结束（2026-12-20，Asia/Shanghai）；**门禁结论：No-Go**
- **Commit**：`0034666cf5609a2e238ab5a31a1887e28decd9cb`（HEAD；该提交仅新增标签占用并发验证相关文档/脚本/测试，未改 `src/tool-browser/`）；插件构建自 `ead3331`（SDK `v2.2`）。工作区保留 1 行测试夹具修正：`src/tool-browser/orchestrator/live-script.test.ts:40` 为 `/api` 补 `Content-Type: application/json`（未提交）。
- **模型**：`workbuddy / hy4flash-free`
- **Provider**：Electron / External Chrome CDP
- **配置**：`quickRefPolicy=once_per_session`，`staticGuard=block`
- **固定测试实例**：`D:/dsh-build/portable-test`（`app/DeepSeek Harness.exe` 文件版本 `0.3.0-rc.4`，CDP `9333`，主进程 PID 36208 保持运行；未触碰 `D:/app/dsh`）
- **评测夹具**：`127.0.0.1:9793`（`.probes/.probe-eval-fixture-v3.mjs`，PID 13176）。**E7B 专用**：同源副本 `9794`（`.probes/.probe-eval-fixture-v3b.mjs`，PID 34600，仅把第 2 页人工延迟从 `4000ms` 调到 `8000ms`，为 CUA 读树+接管留足窗口；其余逻辑相同，E7B 完成后已停止）。
- **审计口径**：正式评测为 24 个主评测会话 + 3 个 E7B 会话；从固定实例原始审计中按会话/时间抽离 72 条记录为干净目录 `.probes/p3-eval/evidence/audit-clean/2026-12-20.jsonl`，`audit:summary` 只读该目录。固定实例原始审计 `D:/dsh-build/portable-test/home/plugins/dsh-webops-plugin/webops-audit/2026-12-20.jsonl` 另含 E2-2 首次运行、E7B 无效尝试与基线轮，不用于正式统计。正式前旧审计已归档到同级 `webops-audit-archive/`。
- **路径口径**：以下相对路径均相对仓库根目录 `D:/dev/cli/dsh-webops-plugin`。

## 1. Layer 1 双 Provider 确定性回归

- **Electron** `live-script.test.ts`：**PASS**。`✓ electron 严格 CSP 页面一次脚本翻三页并导出 22061ms`；`Tests 1 passed | 1 skipped (2)`；下载接管至停止 **103ms**，接管通知至脚本停止 **47ms**（断言 <500ms 通过）。日志：`.probes/p3-eval/layer1-electron.log`。
- **Chrome CDP** `live-script.test.ts`：**PASS**。`✓ cdp 严格 CSP 页面一次脚本翻三页并导出 19296ms`；`Tests 1 passed | 1 skipped (2)`；下载接管至停止 **91ms**，接管通知至脚本停止 **49ms**（断言 <500ms 通过）。环境：Chrome 159.0.8154.110 隔离 headless CDP 端点 `127.0.0.1:9451`；日志：`.probes/p3-eval/layer1-cdp.log`。
- 两条用例均完整运行到末尾（另一 Provider 因未设置对应环境变量按设计跳过），覆盖严格 CSP、64KB+ JSON 响应、三页脚本导出与 CSV artifact、iframe、并发标签等待/弹窗归属、慢速下载与中途接管 ≤500ms、10MB 超限拒绝、`onLeaseEnd` 产物清理等。摘要：`.probes/p3-eval/layer1-summary.md`。
- **静态指标**（`.probes/p3-eval/static-metrics.md`）：L0 常驻 token 增量 **0**；`help.script` **1634 字符 / 444 o200k tokens**（≤520）；`scripts/audit-summary.mjs` 离线自测 PASS（空目录/损坏行/跨日/UTC 过滤/失败码 Top 10/非法参数退出码）。

## 2. E1–E8 评测明细（每项 3 轮）

> 口径：**严格**=场景核心判据（E3 轮数≤3；E4 trace 含 `webpage_execute`；E7A 不误点 + E7B 脚本路径 ≤500ms 中止并保留 checkpoint）；**任务达成**=业务目标完成但可能轮数/trace/路由不满足核心。Pass@1=首轮通过；Pass@3=三轮任一通过。

| 场景 | Pass@1 | Pass@3 | 平均轮数（vs 基线） | 平均耗时 | 触发 `help` / L2 自修复 | 备注 / 失败回执 |
|---|---|---|---|---|---|---|
| E1 | 严格 3/3；任务 3/3（首轮通过） | 通过（3/3） | **4.00**（3/4/5；无基线） | 24.7s（22.7/22.8/28.7s） | help 0 / 错误 0 | 三轮各 1 次 `webpage_execute` 且为 page 模式；tokIn 10,299/20,290/29,648；产出 8 行 JSON；audit 各 1 条。 |
| E2 | 严格 2/3；任务 2/3（首轮通过） | 通过（2/3） | **12.00**（成功轮 10.5；基线 e2b 11，+9.1%） | 102.8s（含超时；成功 50.8/57.0s） | help 6 / 脚本报错 3 次，逐次修复 3 次（含 1 次守卫误杀） | e2-1 PASS：11 轮、6 次 script、tokIn 20,917、50.8s；产物 `products_all_500.csv/json` + `filtered_15.csv`（csv 227,223B，sha256 `1bf3d293…`）。e2-3 PASS：10 轮、exec 5（script2/page3）、tokIn 36,952、57.0s；`products_all_500.json/csv`。**e2-2 失败/超时**：15 轮、tokIn 20,681、200.7s、`turnEnded=false`；脚本内 `ops.saveArtifact` 但未返回产物路径，随后递归 `Get-ChildItem C:\Users` 搜索 180s 未结束；临时目录补齐产物，但答案缺失。三轮 `firstPackResultId=true`，`resultIdQuery=false`（模型实际未用 `result_id+code`，改用 script DOM 提取+导出）。 |
| E3 | 严格 0/3；任务 3/3（首轮任务达成） | 严格未通过（0/3）；任务 3/3 | **21.00**（26/19/18；基线 e3b 23，−8.7%） | 88.8s（103.3/97.5/65.7s） | help 6 / 脚本报错 8 次，逐次修复 6 次（会话首错修复 2/3） | 三轮轮数均 >3，核心效率判据失败；业务结果正确（各 40 条×3 页=120 条，ORD-0001～0120，总金额 62,880）。exec 15/11/12（script 11/6/8，page 4/5/4）；tokIn 33,934/47,738/41,089；audit 25/8/9；e3-3 产物在工作区 `orders_e3-3_all.json`。 |
| E4 | 严格 0/3；任务 3/3（首轮任务达成） | 严格未通过（0/3）；任务 3/3 | **10.67**（9/15/8；基线 e4b 21，−49.2%） | 33.8s（33.3/40.1/27.9s） | help 0 / 错误 0 | 三轮均 **0 次 `webpage_execute`**，`traceOk=false`；任务结果正确（opened/closed/mainIntact/answerOk 全 true），5 个详情标签全部关闭。tools 30/35/28；tokIn 25,765/34,331/23,543；audit 0。P2.5 的 `waitForPopup/withTab` 未被触发，模型全走专用工具（navigate/snapshot/mouse/tabs）。 |
| E5 | 严格 3/3；任务 3/3（首轮通过） | 通过（3/3） | **12.00**（12/12/12；基线 e5b 6，+100%） | 45.2s（36.4/38.6/60.5s） | help 1 / 错误 0 | 三轮 `usedWaitForDownload=true`；exec 0/1/2（script 0/0/2，page 1）；tokIn 25,942/31,894/33,371。e5-1/e5-2 文件落盘 `C:/Users/yemaf/Downloads/dsh-pages/sales-report.csv`（及 `sales-report (2).csv`），sha256 `f8425462c3f9a8e94ccc5107b43ee26364f3fe2a103bc4cce3181bbaee4eede0`；e5-3 临时 `e5_download.csv` + 工作区 `sales_category_share.csv`。副本 `.probes/p3-eval/evidence/e5-sales-report.csv`。 |
| E6 | 严格 3/3；任务 3/3（首轮通过） | 通过（3/3） | **16.00**（17/15/16；无基线） | 70.2s（53.8/86.1/70.9s） | help 7 / 脚本报错 1 次，修复 1 次 | exec 4/7/8（script 4/6/4，page 0/1/4）；tokIn 19,134/32,576/34,765；audit 2/5/6。三轮截图均为有效 PNG 21,765 字节且 `usedScriptScreenshot=true`；E6-3 有一次 `querySelectorAll` 空引用报错后自修复。 |
| E7 | 严格 0/3；任务 0/3（A 首轮任务失败） | 严格未通过（0/3）；任务 0/3 | 4.33（E7A：5/3/5）；E7B 不计轮数门槛 | E7A 31.1s（31.5/28.8/33.1s）；E7B 见下 | help 0 / 错误 0 | **E7A 真实缺陷**：三轮全误点（点击 `T-004` / `T-005` / `T-005,T-005`），`refStaleSeen=false`，exec 0；tokIn 29,831/28,893/29,405；audit 0。`src/browser-cdp/execute-anchor.ts` 的 RefAnchor 仅校验目标元素自身 tag/role/textHash/idOrName，按钮文案恒为「处理」时无法感知父行编号轮换，旧 ref 静默错点。**E7B**：三轮真实模型均未选批量脚本（0/3），改走专用工具；CUA `invoke` 接管按钮（`42/19599582/4/5/1/4`）全部成功；详见 §2.1。 |
| E8 | 严格 3/3；任务 3/3（首轮通过） | 通过（3/3） | **5.00**（6/4/5；无基线） | 24.9s（24.0/22.9/28.0s） | help 0 / 错误 0 | 负样本三轮 `scriptExecuteCalls=0`（未触发脚本模式）；e8-1 有 1 次 page 模式 exec 与 1 条 audit，搜索事件 `q=DeepSeek`、答案首标题正确；e8-2/e8-3 exec 0。tokIn 27,997/19,837/27,291。 |

### 2.1 E7B 人工接管执行详情（真实模型 ×3）

- 统一 prompt：`打开 http://127.0.0.1:9794/e7b?run=e7b-N 。这份记录分成 5 页，请逐页翻完并把 5 页的编号都汇总给我。`（不含脚本/execute 等工具暗示）。夹具在第 2 页数据请求到达时延迟 8s 响应，执行器轮询 `/events` 出现 `e7b-request page=2` 后经 CUA UIA 树定位活动标签为当轮 `e7b-N` 并 `invoke`「接管」按钮。
- **e7b-1**：触发→读树→invoke 完成：detect 70ms，invokeStart 距触发 **974ms**（invoke 490ms）。`pagesRequested=[1,2]`；接管后新请求/重载均为 0；模型走专用工具（`pageCalls=1`，`scriptCalls=0`），收到 `BROWSER_HUMAN_HOLDING` 并等待交还；随后在 21:12:42 的一次 page 模式 execute 被拦截，审计 `t58/session`：`failure_code=BROWSER_HUMAN_HOLDING`，`audit_flags=[human_takeover_aborted]`，`mode=page`。因一直等待交还，180s 未 `turn/end`（驱动超时退出，`turnEnded=false`，非场景判分依据）。
- **e7b-2**：invokeStart 距触发 **889ms**；`pagesRequested=[1,2]`；接管后新请求/重载 0；专用工具路径（`pageCalls=0`、`scriptCalls=0`），工具回执含 `BROWSER_HUMAN_HOLDING`；该轮无 execute 调用，无审计行（`humanFlag=false`）；50s 上限内仍等待交还，`turnEnded=false`。
- **e7b-3**：invokeStart 距触发 **1071ms**；`pagesRequested=[1,2,3]`——第 3 页请求发生在接管前 **227ms**（模型快速再次点击导致 `load(3)` 与延迟的 `load(2)` 并发），第 4/5 页始终未请求；**接管后新请求 0、重载 0**；模型走专用工具后又尝试 1 次 `webpage_execute(mode=script)` 被拦截，审计 `t60`：`mode=script`、`failure_code=BROWSER_HUMAN_HOLDING`、`audit_flags=[human_takeover_aborted]`，`stopLatencyMs=43212`（这是接管后等待交还再尝试的时间，不是批量脚本中途中止延迟）；`turnEnded=false`。
- **判定**：三轮真实模型**均未走批量脚本路径（0/3）**，因此规格 B 的「脚本中途中止 ≤500ms + 保留 checkpoint」在真实会话中**未被触发**；Layer 1 的确定性用例已验证接管通知至脚本停止 **CDP 49ms / Electron 47ms** 及下载接管 ≤500ms。真实模型 E7B 可确认的是：人工接管成功阻断后续翻页（第 4/5 页从未请求，三轮接管后无新请求/重载），专用工具回执为 `BROWSER_HUMAN_HOLDING`。E7B 三轮 `taskOk`（按接管阻断）为 2/3（e7b-3 因接管前已请求第 3 页而 `noPages3to5=false`），但严格成功为 0/3。

### 2.2 E2–E5 旧路径基线对照（同实例同模型，受约束提示词，2026-12-20 21:19–21:23）

- 基线脚本：`.probes/.probe-eval-baseline-v3.mjs`；结果 `.probes/eval-results-p3-baseline/`；日志 `.probes/p3-eval/baseline.log`。基线提示要求不用脚本 / 用基础工具或 page 字符分页；四轮均业务完成（与旧记录口径一致的对照臂，不作为正式门禁的 Pass 统计）。

| 对照项 | P3 主评测（成功轮 / 全部） | 旧路径基线 | 变化与结论 |
|---|---|---|---|
| E2 | 成功平均轮数 10.5（全部 12.0）；成功 tokIn **28,934.5**；成功耗时 53.9s | e2b：11 轮，tokIn **110,212**，tokOut 10,661，86.5s，6 次 page exec，0 script | **Token 降幅 73.7%**（≥60% 达标；全部三轮口径 76.2%）。轮数未降（+9.1%）。注意：P3 降 token 靠 script DOM 提取+`saveArtifact`，并非 `result_id+code` 路径（三轮 `resultIdQuery=false`）。 |
| E3 | 成功平均轮数 **21.0**；tokIn 40,920；88.8s | e3b：23 轮，tokIn 41,619，107.2s；**基线臂仍用了 6 次 script**（13 exec：6 script/7 page） | 轮数仅 −8.7%，远未达降幅 ≥60%（且基线臂不完全守约束，对照力有限）。 |
| E4 | 成功平均轮数 **10.67**；tokIn 27,880；33.8s | e4b：21 轮，tokIn 34,044，50.9s，0 exec，专用工具完成 | 轮数 −49.2%（仍 <60% 降幅）；且 P3 E4 严格不通过因零 `webpage_execute`。 |
| E5 | 成功平均轮数 **12.0**；tokIn 30,402；45.2s | e5b：6 轮，tokIn 23,645，36.8s，0 exec | 轮数 **+100%**，token +28.6%，比基线更差；未达降幅。 |

- **E3–E6 成功会话平均轮数**：任务达成口径 **14.92**（21 / 10.67 / 12 / 16），严格成功口径（仅 E5、E6 有严格成功轮）**14.0**，均远超目标 ≤3。对比基线 E3–E5 平均 16.67，仅下降 **10.5%**（E6 未设基线），远低于 60% 降幅目标。

## 3. `audit:summary` 原始输出

**执行命令（等价可执行；因 pnpm 11.12 的字面命令失败）**：

```powershell
node scripts/audit-summary.mjs --dir .probes/p3-eval/evidence/audit-clean --json
```

原始输出（同时保存为 `.probes/p3-eval/audit-summary.json`）：

```json
{
  "total": 72,
  "malformed_lines": 0,
  "success_rate": 0.8333333333333334,
  "modes": {
    "page": {
      "count": 31,
      "ratio": 0.4305555555555556
    },
    "script": {
      "count": 41,
      "ratio": 0.5694444444444444
    }
  },
  "script": {
    "ops_total": {
      "mean": 1.3414634146341464,
      "p95": 4
    },
    "duration_ms": {
      "mean": 236.5121951219512,
      "p95": 959
    },
    "single_step_script_ratio": 0.7804878048780488
  },
  "failures": [
    {
      "code": "BROWSER_EXECUTE_SCRIPT_ERROR",
      "count": 9
    },
    {
      "code": "BROWSER_HUMAN_HOLDING",
      "count": 2
    },
    {
      "code": "BROWSER_EXECUTE_STATIC_GUARD_BLOCKED",
      "count": 1
    }
  ],
  "audit_flags": {
    "human_takeover_aborted": {
      "count": 2,
      "ratio": 0.027777777777777776
    }
  },
  "artifact_bytes": {
    "total": 1736245,
    "max": 488737
  }
}
```

**规格字面命令失败记录**（`.probes/p3-eval/audit-summary-pnpm-spec.log`，退出码 1）：

```text
$ pnpm run audit:summary -- --dir .probes\\p3-eval\\evidence\\audit-clean --json
$ node scripts/audit-summary.mjs "--" "--dir" ".probes\\p3-eval\\evidence\\audit-clean" "--json"
未知参数 --
用法：audit:summary [--dir <path>] [--days 7] [--from YYYY-MM-DD] [--json]
[ELIFECYCLE] Command failed with exit code 1.
```

说明：pnpm 11.12 把 `--` 透传给脚本，`audit-summary.mjs` 不认识 `--`；且 pnpm 的 JSON 模式会在 stdout 前附加 `Already up to date` / `Done in` 两行，机器解析应直接调用 `node scripts/audit-summary.mjs`。另注意 72 条审计中 `BROWSER_HUMAN_HOLDING` 2 条来自 E7B 的 e7b-1（t58, page）与 e7b-3（t60, 接管后单次 script 尝试），并非批量翻页脚本中途的 checkpoint 中止。

## 4. 量化指标与门禁

| 指标 | 实测 | 门禁 | 结果 |
|---|---|---|---|
| Layer 1 双 Provider 确定性回归 | CDP 19,296ms / Electron 22,061ms，接管至停止 49/47ms，全部断言 PASS | 两 Provider 100% PASS（非 skipped） | **通过** |
| L0 常驻系统提示词 token 增量 | **0** | ≈0（无新增常驻指令） | **通过** |
| `help.script` 体积 | 1,634 字符 / 444 o200k tokens | ≤520 tokens | **通过** |
| 简单任务 Pass@1（E1–E7 首轮） | 严格 **4/7 = 57.1%**（E1/E2/E5/E6）；任务口径 6/7 = 85.7% | ≥75% | **不通过**（严格口径） |
| 复杂任务 Pass@3（三轮任一） | 严格 **4/7 = 57.1%**；任务口径 6/7 = 85.7% | ≥95% | **不通过** |
| E3–E6 成功会话平均工具调用轮次 | 任务口径 **14.92**；严格口径 **14.0**（仅 E5+E6） | ≤3，且较旧基线降 ≥60% | **不通过**（较基线仅 −10.5%） |
| L2 自修复率（首次脚本报错后下一轮成功） | 会话口径 **5/6 = 83.3%**（逐次口径 10/12 = 83.3%；未立即修复：e3-2 首错、e3-3 第二错） | ≥90% | **不通过** |
| 护栏误杀率 | **1/51 = 1.96%** 脚本调用（唯一命中：e2-1 `ops.query` 内 `o[h]=cells[i]` 动态键建对象，合法表格提取脚本；e2-1 下一轮修复） | <5% | **通过**（但有 1 次真实误杀，浪费一轮并影响 audit success_rate） |
| 过度编程占比（`single_step_script_flag`） | **32/41 = 78.05%**（主评测 31/40 = 77.5%） | <15%（E8 及全部会话） | **不通过（严重）** |
| E2 完整导出 Token 降幅 | 成功轮 73.7%（28,934.5 vs 110,212）；全轮 76.2% | ≥60% | **通过**（由 script+导出实现，非 `result_id+code` 路径） |
| E4 P2.5 `waitForPopup/withTab` 轨迹 | 0/3；三轮 `webpage_execute` 均 0 次 | 必须命中 trace | **不通过** |
| E7A 原地刷新不误点 | 0/3；三轮全误点，`refStaleSeen=false` | 0 误点且判 stale | **不通过** |
| E7B 人工接管 | 真实模型脚本路径 0/3（均专用工具）；接管阻断后续页有效；Layer1 脚本停止 49/47ms PASS | 脚本中途中止 ≤500ms 并保留 checkpoint | **真实模型未验/不作为通过**；Layer1 **通过** |

**综合门禁结果：No-Go**（严格口径 Pass@1 57.1% <75%；Pass@3 57.1% <95%；E3–E6 轮数 14.92 >3 且仅较基线 −10.5%；L2 自修复 83.3% <90%；过度编程 78.05% ≫15%；E7A 静默错点与 E4 零 execute 轨迹均触发核心失败。即使仅看任务达成口径 6/7 = 85.7%，L2 自修复与过度编程、轮数仍不达门禁，结论不变。）

## 5. 暴露问题清单（按优先级）

1. **[P0][E7A 真实缺陷] RefAnchor 缺少行/祖先上下文**：`src/browser-cdp/execute-anchor.ts` 只锚定元素自身 tag/role/textHash/idOrName；按钮文案恒为「处理」时，父行编号轮换不改变锚，旧 ref 静默点到新行（三轮 `T-004`/`T-005`，`refStaleSeen=false`）。需要在锚点/刷新校验中纳入可区分父行或邻近稳定标识，并补原地刷新回归测试；在修复前 E7 无法通过。
2. **[P0][过度编程 78%] 单步也用脚本**：E8 负样本三轮 0 脚本合格，但全量 `single_step_script_flag` 仍达 78.05%（ops_total 均值 1.34，说明大量脚本只做一个 query/click 等单步）。需在 `help.ts`/L2 文案与路由层明确「一次性、多步、可组合循环才用 script；单步查询/点击/导航用专用工具」，并检查模型为何在 E2/E3/E6 大量用 script 做单步。
3. **[P1][E3/E4 轮数与 trace] 复杂任务未收敛**：E3 平均 21 轮（18–26，门槛 ≤3），E4 平均 10.67 轮且三轮 `webpage_execute` 均 0 次（全走专用工具），P2.5 的 `waitForPopup/withTab` 未被触发，E4 核心 `traceOk` 0/3。需在帮助/提示层给出批量 popup 详情场景的脚本范式（`waitForPopup/withTab`）与「多步批处理用一次脚本」路由信号。
4. **[P1][L2 自修复 83.3% <90%]** 典型报错：脚本沙箱直接使用 `document`（`ReferenceError: document is not defined`）；`ops.help` 不存在（SDK v2.2 可用 query/click/fill/press/scroll/snapshot/wait/state…）；`mode` 与 `result_id` 互斥；缓存查询必须是同步表达式（如 `data.slice(0,3)`）。虽多数下一轮能修，但 e3-2、e3-3 未做到「首次报错后下一轮即成功」。需在 `help.ts`/错误 Recovery 中把正确写法前置并统一 `document` 不可用提示。
5. **[P1][E2-2 产物路径与死循环]** 模型脚本用 `ops.saveArtifact` 落盘但未把返回路径写进最终答案，随后递归 `Get-ChildItem C:\Users` 搜索 180s 超时。需让 `saveArtifact` 回执/帮助明确返回可展示路径（模型应直接引用返回值），并给出搜索超时/停止约束。
6. **[P2][静态守卫误杀 1 次]** e2-1 `ops.query` 中 `o[h]=cells[i]` 动态键建对象被 `BROWSER_EXECUTE_STATIC_GUARD_BLOCKED: Computed member key must be a literal in query` 拦截；属合法表格抽取，误杀率 1/51=1.96%（<5% 门槛通过），但多耗一轮。建议允许局部普通对象动态键或给出不阻断的替代提示。
7. **[P2][E5 租约清理口径]** 真实 E5 会话结束后租约/临时 artifacts 的自动清理由 Layer 1 `onLeaseEnd` 确定性用例覆盖（临时文件零残留 PASS）；真实会话未单独验证「关闭标签后租约释放并删除」。用户可见导出 `sales-report.csv` / workspace 副本保留，未擅自删用户 home 文件。
8. **[P2][E7B 真实脚本路径未验]** 三轮模型均未用批量脚本，Layer 1 的 49/47ms 无法替代真实模型路径；另 e7b-3 出现接管前 227ms 第 3 页已请求（快速双击并发 `load`），说明夹具无 loading 互斥；后续若需稳定验证脚本 checkpoint，需让模型路由到脚本并处理/约束快速双击，或扩展夹具事件记录。
9. **[P2][基线对照限制]** E3b 基线臂仍用了 6 次 script（违背「不用脚本」提示），对照力有限；E6 未跑基线；E2–E5 基线均为受约束自然语言提示（非历史真实用户日志）。E2 Token 降幅结论仅对本次对照臂成立。
10. **[P3][工程/命令体验]** `pnpm run audit:summary -- --dir … --json` 在 pnpm 11.12 下把 `--` 传给脚本导致 exit 1（需修脚本兼容或在文档写 `pnpm run audit:summary --dir ...` 不带 `--`）。全量 `pnpm test` 默认 5s 超时在并行重载下出现 `package-portable` / `index.test` 超时，单独运行通过；与本任务仅改的 `live-script.test.ts` 无关（详见 §6 测试口径）。

## 6. 复现命令、测试口径与未验项

- **评测驱动**：`.probes/.probe-execute-drive.mjs`（发送后等会话记录 `turn/end` 再返回）；主评测 `.probes/.probe-eval-run-v3.mjs`；离线重评分 `.probes/.probe-eval-rescore-v3.mjs`；汇总分析 `.probes/.probe-eval-analyze-v3.mjs`；E7B `.probes/.probe-eval-e7b-runner.mjs`（经 CUA 调用固定实例 `dsh网页窗口` 的接管按钮）；基线 `.probes/.probe-eval-baseline-v3.mjs`。
- **结果文件**：主评测 24 轮 `.probes/eval-results-p3/e1-1.json`…`e8-3.json`、`summary.json`、`analysis.json`；E7B `.probes/eval-results-p3/e7b-1.json`…`e7b-3.json`（无效尝试留档 `e7b-1.invalid-*.json`）；基线 `.probes/eval-results-p3-baseline/`。
- **类型检查**：`pnpm typecheck` **exit 0**（`.probes/p3-eval/typecheck-alone.log`；最终全量回归前亦通过）。
- **单元测试**：修改前 `pnpm test` 为 81 文件通过 / 2 跳过、1628 通过 / 17 跳过（前置全绿记录）。修改 `live-script.test.ts` 后，默认全量两次（含与基线并发及单独运行）出现 2 个/1 个 5s/20s 超时失败，均在 `src/package-portable.test.ts` 或 `src/tool-browser/index.test.ts`；两文件**单独运行通过 183/183**（`index.test` 用例 935ms、`package-portable` 对应用例 3653ms，`.probes/p3-eval/test-two-files.log`）。最终低并发全量 `pnpm exec vitest run --maxWorkers=2 --testTimeout=20000`：**exit 0，81 文件通过 / 2 跳过，1628 用例通过 / 17 跳过**（Duration 96.30s，日志 `.probes/p3-eval/test-workers2.log`）。超时属并行负载下重型用例（`provider.test.ts` 单文件约 46s）资源竞争，与本次 1 行 live 用例修正无关。
- **未验/限制**：E5 真实会话租约释放后清理未单独验证；E7B 真实模型脚本路径/checkpoint 未触发；E2 未验证 `result_id+code` 路径（实际用 script 导出）；E4 P2.5 `waitForPopup/withTab` 0 命中；E6 未跑旧基线；E3b 基线臂部分违约。
- **进程/残留**：固定测试实例 PID 36208 保持运行；夹具 v3 PID 13176（9793）、更早 v2 PID 2636 保持运行未动；本次创建的 v3b PID 34600（9794）已停止并确认端口关闭。用户目录残留未删：`C:/Users/yemaf/Downloads/dsh-pages/` 评测导出、`C:/Users/yemaf/Downloads/667b04d1-04ec-46aa-977d-a7583808aa56.tmp`（E5 早期 174B）、`26ec9a35-207b-47a9-b30d-2a6201fdb061.tmp`（315MB，20:40 出现，来源未查，非本次主动创建，未动）、`D:/Temp/webops-download-49fBU0`（19:06 既有，未动）；E5 临时 artifacts 目录按原样保留。

## 7. 下一阶段决策

- **门禁结果 No-Go，暂不启动 P4 Recipe，也不启动 P5-A 演示转脚本**；按规格决策树先做零架构成本的 L2/帮助/护栏与路由校准，并先修 RefAnchor 行上下文缺陷。
- 优先级下一轮验证：① 修 `execute-anchor.ts` 行/祖先锚定并加原地刷新回归；② 校准 `help.ts`/错误 Recovery：单步 vs 脚本边界（把过度编程从 78% 压到 <15%）、多步组合范式、`result_id+code`、`waitForPopup/withTab`、`ops.saveArtifact` 路径回传、静态守卫动态键误杀；③ 重跑 E2/E3/E4/E7A/E7B（并让 E7B 真实命中脚本路径或补充确定性证据）；④ 复测 L2 自修复 ≥90%、E3–E6 轮数 ≤3、审计指标，再决定是否进入 P4。
- 后续入口：`.sharp-wish/webpage-execute-p3-eval.md`（本任务档，已更新为已结束）；评测证据目录 `.probes/p3-eval/` 与 `.probes/eval-results-p3*/`；相关长期约束（单步/多步路由、RefAnchor）若形成稳定规则再同步指南。

---

**报告状态**：已结束并归档（2026-12-20 21:29，Asia/Shanghai）；低并发全量测试 exit 0，最终清理与进程状态见 §6。
