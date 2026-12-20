<!-- sharp-wish: done -->
# webpage_execute v1.1
基线 d2f8278，需求见下载目录同名 md 第 2–8 节。P2.5 属后续。
- AC0 严格 CSP、行列、进度、类型规范化和 mint 防复用。单测及双 provider 实测。
- AC1 分级、缓存离线计算、导出及 frame 隔离。核对租约、文件和大数据。
- AC2 SDK、Worker、接管、审计与教学。验证第 8.2 节指标。
- C 保留宿主隔离和前台队列。R 旧 ref、日志、分页与错误定位可用。
- 风险审查：当前包装器依赖动态编译，直接嵌入须防止函数体提前闭合，检查包装偏移。缓存归工具层，ref 归 provider。Worker 不可传宿主引用，接管须覆盖挂起操作。逐项反例复审后再交付。
## 2026-12-20 验证
- AC0 新测试先红两项。改为宿主预编译后，真实 Chrome 15 例含行列、旧 ref、同进程 frame_id 及列表节点复用拒点。无稳定标识时角色或文本任一变化即拒绝，优先满足 §8.2 的同角色换文案反例。
- AC1 Chrome 与 Electron 执行严格 CSP 的开放 Shadow DOM 查询，读取 100k+ JSON 缓存、1,200,000 字节文件与跨站子框架 ref，释放租约核对文件消失。缓存查询单测核对浏览器调用计数未增加。o200k_base 估算旧/新工具名、描述、参数为 143/186 tokens。1300 行样本 103277 字符，完整 JSON 49005 tokens，摘要与 data.filter(x=>x.price>1298) 三条结果 305 tokens。未计协议包装，不代表目标模型实测。
- AC2 双 provider 真实脚本单次调用 15 个 RPC，3 次 snapshot、6 次 query、5 次点击、1 次 saveArtifact，逐页展开，导出 JSON 和 CSV。接管在 setHolder 入口注入通知，挂起 wait 后没有 click，末轮 64/69 ms，未点击桌面按钮。日志 D:/Temp/webops-execute-probe/webops-audit/2026-12-20.jsonl，Electron 44.11.5 独立探测 probe.json。pnpm typecheck、pnpm build、启用双 provider 的 pnpm exec vitest run 共 76 文件 1547 项通过。
- 限制：Network.requestWillBeSent 只能事后发现跨源写，仓库禁止 Fetch.enable。页面执行上下文彻底销毁后不能从信封取回进度。真实模型重试、修复率与线上短脚本分布没有采样。未部署到桌面实例。下一步复核独立审查结果。
## 2026-12-20 独立审查发现与处置
- 审查方式：只读代码路径推导，主代理核对后用失败测试锁定，四项交付风险逐项修复并重验；未重跑真实浏览器/桌面 GUI。
- 已修：脚本 settle/abort 后不再派发排队动作（worker pump 闸门、abort 清 queue/pending、run 失败标志），空串异常与非字符串异常均按 SCRIPT_ERROR；输入单步超时改为 provider 前台预算 +1000ms（默认 16s），人工占前台回 BROWSER_EXECUTE_FOREGROUND_BUSY；Electron 宿主注入 humanForegroundAllows，普通动作和 agent 自动展示不切人工前台，open 不再把前台拒绝降级为无票展示；checkpoint 写入即通过独立进度消息回传，并把共享槽扩到 24003 字以容纳 4000 字符值的 JSON 转义；restore 清掉同名动态 ref 的 retired 记录；ops 统一用文本特征识别普通 URL 上的验证码/登录墙。
- 反例证据：run.test.ts 7+2 项（含前台预算、非字符串异常、两处 checkpoint 边界）、ops.test.ts 6 项、refs.test.ts 新增 1 项、provider.test.ts 与 window-input-queue.test.ts 各新增反例，均先红后绿；全量 77 文件 1546 通过 / 17 跳过，typecheck 通过。
- 二次修复（残余场景已闭合）：`try { throw } finally { await ops.click() }` 原本仍派发点击。改为在 worker 内做轻量词法插桩：throw 立即置失败标志（按语句边界包成 `{ __markFailure(); throw ... }`，避免破坏 if/else 与 do/while 绑定），catch 清标志，ops 浅拷贝包装在未清标志前拒绝所有 RPC。插桩只处理代码态，字符串/注释/正则/模板原样保留；全部在沙箱内完成，不向脚本暴露宿主对象。
- 反例补充：finally 中 await 点击、catch 后恢复、catch 再抛仍阻断、字符串/注释里的 throw 字样不误插桩、条件 throw 不破坏 else 绑定，共 5 条先红后绿。run.test.ts 共 14 项；全量 77 文件 1553 通过 / 17 跳过，typecheck 通过；worker.ts 254 行。
- 残余边界：checkpoint 序列化上限按 JSON 长度计为 24002；插桩对 `obj.throw` 属性名、模板字符串 `${}` 内的 throw 不做处理；字符串/正则 scanner 是轻量词法而非完整 parser。真机 GUI 与真实浏览器组本轮未重跑。
- 下一步：真实浏览器/GUI 复验后结项。
- 2026-12-20 第二轮代码审查（基于已推送 b9e0aa3）：逐项核查后，真红并修复 4 项 —— saveArtifact 文件名在 ops 层对齐 ExecuteArtifacts 口径（拒 . / .. / 含 .. / 结尾点），EEXIST 转 BROWSER_INVALID_PARAMS；静态守卫剥掉注释、剥掉 `const/let/var location` 声明，并补上 `el['click']()` / `el['value']=` 下标写法。另加固 `Number.isFinite` 超时回退，熔断签名对 >16K 值取首尾与长度，单测锁定 help 优先于 code/session_id。
- 审查中两项与实测不符：`ops.query` 不传 arg 时，Worker 的 JSON 序列化把 undefined 变 null，实际生成合法 `JSON.parse("null")`；`ms:'5s'` 的非法参数在 `await` 前同步抛出，1ms 假超时盖不过它。#4 的 pending 空守卫上一轮已加，#6 的脚本 saveArtifact 字节已由 ops.ts 的 `audit.bytes +=` 计入，export_as 是另一份文件、不构成重复计数。
- 反例证据：ops.test.ts 新增 6 条（4 真红 + 2 核查为本来绿的守卫）均绿；parameter-validation.test.ts 新增 help 优先 1 条。全量 77 文件 1560 通过 / 17 跳过，typecheck 通过。
- 下一步：真实浏览器/GUI 复验后结项；仍未提交本轮修复。
## 2026-12-20 AST 根因修复与复验
- 用户要求从根因修复而非继续打补丁。根因：用正则/手写词法扫描判定任意 JS 的运行时行为，无法完整区分字面量与代码、也无法判定动态拼出的下标。DSH 自带 acorn 但未导出服务、插件解析不到，故插件新增 acorn@8.19.2 依赖，构建时由 tsdown 内联进 lib（体积 +174 kB），不写死本机路径。
- ops.ts 静态守卫改为 acorn AST：计算成员访问的键必须是字面量，动态变量键/拼接键/模板插值键一律拒；危险调用与 value 写入、网络/导航、注释与局部变量 location 等按 AST 判定。worker.ts 的 instrumentScript 改为 AST：只在真正 ThrowStatement 处插桩、catch 清标志；对象属性名/成员访问/方法名/解构/字面量文本里的 throw 不再误插桩。
- 反例先红后绿：ops.test.ts 26/26 通过，throw-instrument.test.ts 15/15 通过；全量 pnpm exec vitest run 76 文件 1589 通过 / 17 跳过（0 失败），pnpm typecheck 与 pnpm build 通过。
- 真实浏览器复验（当前工作树源码 + 隔离 Chrome 159 / CDP 9450）：三轮原探针 17/17 + 20/20 + 7/7，新增动态下标专项 6/6，合计 49/49 PASS。此前两条动态拼下标绕过（el[kw]() 传 click、el[`cl`+`ick`]()）现均被 BROWSER_EXECUTE_STATIC_GUARD_BLOCKED 拒绝；合法静态下标未误杀；既有修复无回归。
- 取舍/限制：合法动态下标（arr[i] 等）被刻意一律拒绝；守卫与插桩仅覆盖 acorn 可解析脚本语法，解析失败时 query 拒绝、插桩 best-effort；守卫只作用于 ops.query 函数参数。当时尚未做桌面 GUI；该项已在下一节补齐。修复未提交。
- 打包态桌面 GUI 复验已通过：固定测试实例刷新含 acorn 新构建并重启（PID 24548，CDP 9333），新建短会话用真实输入框发 prompt，仅用 webpage_execute 得到三项回执：动态下标 `document.body[k]()` 报 `BROWSER_EXECUTE_STATIC_GUARD_BLOCKED`（Computed member key must be a literal in query blocked）；静态 `document.body["tagName"]` 的 query ok:true；`const obj={throw:1}; return obj.throw` 返回 1。证据见 docs/records/2026-12-20-webpage-execute修复复验.md。任务结项。

## 2026-12-20 合入复审

- 以《并发网页操作》第 7 条为准，撤回上文全窗口阻塞的接线。普通动作按标签隔离，脚本通过 deferHuman 等待，显式前台拒绝不降级。
- 同址导航按新 loaderId 和文档完成状态判定。补齐静态网络成员、更新表达式、嵌套异常及工件文件名回归，补充指定文件名的导出指引。
- 全量 1596 通过、17 跳过，类型检查、构建、窗口队列检查通过。未重跑桌面模型评测，不能据此推定四轮未完成任务或三轮导出均已恢复。
