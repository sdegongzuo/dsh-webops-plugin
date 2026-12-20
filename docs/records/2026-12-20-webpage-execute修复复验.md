# webpage_execute 修复后真实浏览器针对性复验（2026-12-20）

- 状态：已结束；发现 3 个真实边界问题，未改源码。
- 对象：当前工作树未提交修复（b9e0aa3 之后，14 文件），非测试实例已装 0.2.36。

## 方法

- 隔离 Chrome headless=new，CDP 9450，独立 user-data-dir。
- 探针 .probes/.probe-fix-live.ts、.probe-fix-round2.ts、.probe-fix-round3.ts，用 pnpm exec tsx 加载当前源码，经 CdpBrowserProvider + registerExecute 在真实 Chrome 执行。
- 未刷新测试实例插件、未做桌面 GUI；结论只针对当前工作树源码 + 真实 Chrome。

## 已确认生效的修复

- saveArtifact 文件名：.、..、a..b、trail.、a/b、129 字符、-lead、.hidden 全拒绝；a.b.json 可写；同名重复报 BROWSER_INVALID_PARAMS。
- 静态守卫剥注释：行尾与块注释里的 click 不再误杀；局部变量 location 不误杀。
- 单/双引号下标写法 el["click"]()、el["value"]= 被 STATIC_GUARD_BLOCKED 拦下。
- ms:"5s" 报 Invalid wait duration；timeoutMs:NaN 回退后 query 正常。
- checkpoint 4000、24002 通过，24003 报 exceeds 24002。
- throw/finally 中 ops.click 被阻断，页面点击计数 0→0；控制组点击生效。
- script 模式读到 verify you are human 报 POLICY_BLOCKED，带 captcha_or_login_wall_detected。
- help 压过 code/session_id 返回 SDK 2.0。
- 并发 5 脚本均成功；接管中止保留 checkpoint 且点击计数不变；重复步骤与超预算报 CIRCUIT_OPEN；导航中脚本报明确错误。
- 100k 字符 query 返回 result_id + total_chars + schema_summary，非静默截断。

## 新发现的真实问题

1. 静态守卫误杀字符串内容：ops.query 里返回含 .click( 的字符串会被 STATIC_GUARD_BLOCKED；守卫只剥注释、不剥字符串/模板字面量。
2. 静态守卫可被反引号下标绕过：document.body[`click`]() 未被拦截，单/双引号下标却被拦。下标正则只覆盖单双引号，漏了模板字面量；这是绕过真实输入队列的口子，建议优先修。
3. 未加引号的 throw 属性被插桩破坏：const obj={throw:1}; return obj.throw 报 SCRIPT_ERROR: Invalid script or output limit exceeded；写成带引号的 throw 后正常。与任务档案“对 obj.throw 属性名不处理”的预期不符。

## 探针误判（已排除）

- 第一轮 3 个 FAIL 均为断言写法问题；第二轮 ms:0 本就非法、checkpoint 24002 指序列化长度、fetch 返回 POLICY_BLOCKED；第三轮大结果用 value 取值不对，实际返回 result_id。

## 限制与下一步

- 未刷新测试实例插件、未做桌面 GUI；修复仍未提交。
- 未重跑全量单测（任务档案记载此前 77 文件 1560 通过 / 17 跳过、typecheck 通过）。
- 下一步：确认是否修这 3 项；修后补反例单测并重跑探针，再做桌面 GUI 复验后结项。

## 证据

- 探针：.probes/.probe-fix-live.ts、.probe-fix-round2.ts、.probe-fix-round3.ts、.probe-fix-diag3.ts、.probe-large-diag.ts。
- 对照：.sharp-wish/webpage-execute.md。

## 修复后复验追加（2026-12-20，任务 task-3）

- 状态：**修复有效**。三轮真实浏览器探针全绿，typecheck 与全量单测通过；未改 `src/` 任何源码，未改 `.sharp-wish/`。
- 口径：当前工作树源码（fix-guard 与 fix-throw 已完成），隔离 Chrome 159 / CDP 9450，`DSH_EXECUTE_TEST_DIR=D:/Temp/dsh-fix-live-data`；未刷新测试实例插件、未做桌面 GUI。
- 探针修正（仅 `.probes/` 内断言/辅助函数，非产品问题）：
  - `.probe-fix-live.ts`：注释用例补顶层 `return`；throw/finally 改比回执 `value`（整对象含波动的 `durationMs`）；验证码用例改用 `mode:"script"` + `ops.query`。
  - `.probe-fix-round2.ts`：`fetch` 预期改为 `POLICY_BLOCKED`；`ms:0` 改为应拒绝；checkpoint 边界改为 24000（序列化 24002 通过）/24001（序列化 24003 拒绝）；`P` 辅助函数补 `e={}` 透传 help。
  - `.probe-fix-round3.ts`：大结果改按 `result_id` + `offset`/`next_offset` 拼 `chunk` 校验，而非取 `value`。

### 三轮逐项结果

**第一轮 17/17 PASS**（原 3 个 FAIL 均为探针断言写法问题，修正后通过，产品行为无回归）：help 优先级；saveArtifact 文件名（`.`/`..`/`a..b`/`trail.`/`a/b`/129 字符/`-lead`/`.hidden`/`a..` 全拒，`a.b.json` 可写，同名重复 `BROWSER_INVALID_PARAMS`）；注释内 click 不误杀；局部变量 `location` 不误杀；单/双引号下标拦截；非法 `ms` 报错；`timeoutMs:NaN` 回退；throw/finally 点击计数 0→0 且控制组点击生效；checkpoint 4000；验证码文本 `POLICY_BLOCKED`。

**第二轮 20/20 PASS**（此前 3 个真问题全部转绿）：
- `ops.query` 返回含 `.click(` 的字符串：返回 `"el.click() in string"`，不再被静态守卫误杀。
- 反引号下标：``document.body[`dispatchEvent`](`click`)`` 与 ``document.body[`value`] =`` 均被 `BROWSER_EXECUTE_STATIC_GUARD_BLOCKED` 拦下；补测 ``document.body[`click`]()`` 同样被拦。
- `const obj={throw:1}; return obj.throw`：正常返回 `1`，不再被插桩破坏。
- 原有修复未回归：行尾/块注释 click、正则含 click、if/else 与 do/while 绑定、非法文件名拒绝、ms 边界、checkpoint 序列化边界、help 压过 code/session_id。

**第三轮 7/7 PASS**：并发 5 脚本都返回 `round3`；接管中止保留 checkpoint 且点击计数 0→0（`BROWSER_HUMAN_HOLDING`）；重复步骤与超预算报 `BROWSER_EXECUTE_CIRCUIT_OPEN`；导航调用有明确结果（`BROWSER_NAVIGATION_FAILED`，15s 未加载完）、导航中脚本有明确结果（`BROWSER_EXECUTE_BUDGET_EXCEEDED`）；大结果首回执 `total_chars=100002`，按 offset 续读拼回 100002 字符，未静默截断。

### 单测与 typecheck

- `pnpm typecheck`：exit 0（`$ tsc --noEmit`，无输出）。
- `pnpm exec vitest run`：exit 0；`Test Files 76 passed | 2 skipped (78)`，`Tests 1573 passed | 17 skipped (1590)`，耗时 45.61s。对比上一轮记录的 1560 通过/17 跳过，用例数增加且无失败。

### 仍未解决的限制

- **动态拼下标仍绕过静态守卫**（本轮实测）：``ops.query((kw) => document.body[kw](), `click`)`` 与 ``document.body[`cl` + `ick`]()`` 均成功执行、无 `STATIC_GUARD_BLOCKED`；字面量反引号下标已拦，但运行时拼出的键无法静态判定。
- **正则字面量边界未穷举**：`/click/`、`/['"]/` 实测未误杀，但 `guardSource` 的状态机对复杂正则（转义、字符类嵌套等）未做穷举验证。
- 未刷新测试实例插件、未做桌面 GUI 验收；当前工作树修复未提交。本结论仅覆盖当前源码 + 真实 Chrome 159 + CDP 9450。

### 证据

- 命令：`$env:DSH_CDP_ENDPOINT="http://127.0.0.1:9450"; $env:DSH_EXECUTE_TEST_DIR="D:/Temp/dsh-fix-live-data"; pnpm exec tsx .probes/.probe-fix-live.ts`（另两个探针同理）。
- 临时诊断探针 `.probes/.probe-live-diag.ts`、`.probes/.probe-limits-diag.ts` 已核对绝对路径后删除，结论已并入上文。

## 修复后复验追加（2026-12-20，任务 task-7 · AST 根因修复）

 - 状态：**根因已堵，全部回归通过**。task-5（acorn AST 静态守卫）与 task-6（acorn AST throw 插桩）完成后，用当前工作树源码重跑三轮真实浏览器探针 + 新增动态下标专项探针，全绿；typecheck、全量单测、build 均通过。未改 `src/`、`package.json`、`tsdown.config.ts`、`.sharp-wish/`，仅在 `.probes/` 新增 1 个探针、在本文档追加结论。
 - 口径：隔离 Chrome 159 / CDP 9450，`DSH_EXECUTE_TEST_DIR=D:/Temp/dsh-fix-live-data`；未刷新测试实例插件、未做桌面 GUI；结论只覆盖当前源码 + 真实 Chrome。

### 根因修复确认（此前未解决项转绿）

 - 此前实测绕过的两条动态拼下标，现在均被 `BROWSER_EXECUTE_STATIC_GUARD_BLOCKED` 拒绝，报错文案 `Computed member key must be a literal in query blocked`：
   - `ops.query((kw)=>document.body[kw](), `click`)`
   - `ops.query(() => document.body[`cl`+`ick`]())`
   - 补测动态变量下标 `const idx = 0; return [1,2][idx]` 同样被拒。
 - 合法静态下标未误杀：数字字面量 `[10,20,30][1]` → `20`；字符串字面量 `document.body['tagName']` → `BODY`；无插值模板 `document.body[`tagName`]` → `BODY`。专项探针 6/6 PASS。
 - 实现口径：`inspectQueryFunction` 用 acorn 解析 query 函数，凡 computed 成员键不是字面量（含无插值模板）即判为绕过并拒绝；解析失败按既有策略拒绝。throw 插桩改为 AST 改写 `throw`/`catch`，`obj.throw` 之类属性名不再被破坏。

### 三轮逐项结果（当前源码重跑）

 - **第一轮 17/17 PASS**：help 优先级；saveArtifact 文件名（`.`/`..`/`a..b`/`trail.`/`a/b`/129 字符/`-lead`/`.hidden`/`a..` 全拒，`a.b.json` 可写，同名重复 `BROWSER_INVALID_PARAMS`）；注释内 click 不误杀；局部变量 `location` 不误杀；单/双引号下标拦截；非法 `ms` 报错；`timeoutMs:NaN` 回退；throw/finally 点击计数 0→0 且控制组点击生效；checkpoint 4000 字符；验证码文本 `POLICY_BLOCKED`。
 - **第二轮 20/20 PASS**：行尾/块注释 click、字符串含 click、正则含 click 均不误杀（字符串误杀问题已消除）；`const obj={throw:1}; return obj.throw` → `1`（throw 属性问题已消除）；if/else、do/while 绑定正常；反引号字面量下标 `dispatchEvent`/`value` 与 `fetch` 直写分别被 `STATIC_GUARD_BLOCKED`/`POLICY_BLOCKED` 拦下；文件名边界、`ms=0/-1`、checkpoint 24000/24001 边界、help 压过 code/session_id 全部符合预期。
 - **第三轮 7/7 PASS**：并发 5 脚本均返回 `round3`；接管中止保留 checkpoint 且点击计数 0→0（`BROWSER_HUMAN_HOLDING`）；重复步骤与超预算报 `BROWSER_EXECUTE_CIRCUIT_OPEN`；导航调用 `BROWSER_NAVIGATION_FAILED`、导航中脚本 `BROWSER_EXECUTE_BUDGET_EXCEEDED`；大结果 `total_chars=100002`，按 offset 续读拼回 100002 字符。
 - **新增动态下标专项 6/6 PASS**（见上）。三轮合计 43/43，加专项 6/6，共 49/49。

### 单测 / typecheck / build

 - `pnpm typecheck`：exit 0（`$ tsc --noEmit`，无输出）。
 - `pnpm exec vitest run`：exit 0；`Test Files 76 passed | 2 skipped (78)`，`Tests 1589 passed | 17 skipped (1606)`，耗时 45.43s。较上一轮记录（1573 通过/17 跳过）用例增加，无失败。
 - `pnpm build`：exit 0；tsdown 0.22.2 / rolldown 1.1.5，10 个 ESM 产物 + client CJS，均成功。
 - **acorn 内联确认**：构建日志明确 `Detected dependencies in bundle: - acorn`；递归扫描 `lib/**/*.js` 无 `from "acorn"` / `require("acorn")` 外部引用；`lib/tool-browser/index.js` 内含 `//#region node_modules/.pnpm/acorn@8.19.2/.../acorn.mjs`、`Parser.acorn = {` 等内联标记。体积：`lib/tool-browser/index.js` 由 295,692 B 增至 473,961 B（+178,269 B，约 +174 kB），即 acorn 被打进产物；其余产物体积不变，client.js 147,760 B 未变。

### 仍有限制 / 取舍

 - **合法动态下标被拒是刻意取舍**：AST 守卫把所有非字面量 computed 键（如 `arr[i]`、`Object.keys(o)[0]`、函数参数下标）一律判为绕过并拒绝，避免运行时拼键绕过输入队列。若业务确实需要动态下标读取，需改用静态键或 `ops.query` 外的脚本代码；本轮未放宽。
 - **仅覆盖脚本语法**：守卫与插桩都基于 acorn `ecmaVersion:'latest'`；解析失败时 query 按既有策略拒绝、插桩则原样返回（best-effort）。非常规/非标准语法可能不被插桩。
 - 正则/字符串内容不再误杀（AST 结构性判定），但守卫只作用于 `ops.query` 的函数参数，脚本主体里的动态写法不在该守卫范围内。
 - 未刷新测试实例插件、未做桌面 GUI 验收；当前工作树修复未提交。结论只覆盖当前源码 + 真实 Chrome 159 + CDP 9450。

### 证据

 - 命令：`$env:DSH_CDP_ENDPOINT="http://127.0.0.1:9450"; $env:DSH_EXECUTE_TEST_DIR="D:/Temp/dsh-fix-live-data"; pnpm exec tsx .probes/.probe-fix-live.ts`（另两个探针与新增探针同理）。
 - 探针：`.probes/.probe-fix-live.ts`、`.probes/.probe-fix-round2.ts`、`.probes/.probe-fix-round3.ts`、新增 `.probes/.probe-fix-ast-dynamic.ts`。
 - 对照：`.sharp-wish/webpage-execute.md`。

## 打包态桌面 GUI 复验（2026-12-20，结项轮）

- 固定测试目录 `D:/dsh-build/portable-test`，插件 0.2.36 已刷新为含 acorn 内联的新构建；旧实例 PID 26528 在取得用户确认后强制结束，由 `portable:launch --cdp 9333` 在独立环境重启，新主进程 PID 24548，CDP 9333 正常，已核对 exe 路径与命令行。
- 在桌面客户端新建短会话「网页脚本三项检查」，用 CDP 连 `dsh-app://app/` 经真实输入框注入并发送 prompt（`.probes/.probe-chat-input-20261104.mjs`），只使用 `webpage_execute`，逐项回读工具回执：
  1. `const k="click"; await ops.query(() => document.body[k]())` → `[BROWSER_EXECUTE_STATIC_GUARD_BLOCKED] Computed member key must be a literal in query blocked`，动态下标绕过在打包态被拦。
  2. `await ops.query(() => document.body["tagName"])` → `has_value=false`，`trace.op=query ok:true`，静态下标不误杀。
  3. `const obj={throw:1}; return obj.throw` → `has_value=true, value:1`，插桩回归已消除。
- 模型共 6 次工具调用（3 次失败为预期守卫拦截），回复耗时 21 秒；页面回执与工具回执均来自本轮新会话。
- 结论：AST 根因修复在打包态桌面客户端生效，任务档案可结项。仍未提交本轮修复；提交需另行授权。
