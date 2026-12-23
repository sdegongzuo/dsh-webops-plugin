<!-- sharp-wish: verifying -->
# WebOps 本机网关方案

**状态**　已实现并通过本轮完整候选包 R3 门禁；在固定实例完成主要 CLI/MCP、桌面外调页、接管/交还、内部↔外部双向移交、三页并发、真实双实例/崩溃恢复、长任务续期、在途释放与取消/未知结果实测。本轮补齐真实打包态浏览器宿主的 GUI 断线/恢复重连、旧发现令牌与旧会话令牌 401、重复释放幂等及外调页高频渲染合并（505 次推送实测 2173ms→605ms）。并完成 6 条外部审查意见的最小修复与回归测试。仅 R1「内部对话中单独触发截图并目检附件图」保留为人工目检项，任务保持 verifying。基线为 `dsh-webops-plugin` 的 `main@450724b`。本文取代原稿中的接口和验收设计，原稿保留。

## 1. 用户路径与范围

- **G1 接入**　用户在选定的 DSH 桌面实例启用网关。终端通过 `webops`、IDE 通过 `webops-mcp` 操作该实例中的 Electron 网页。重启及端口、凭据变化无需改客户端配置。
- **G2 协作**　DSH 内部对话、MCP 和 CLI 可各自持有标签、操作弹窗、移交页面。用户能随时接管指定标签，其他标签继续工作。
- **G3 观察**　用户在网页窗口看到当前标签的归属，点击「外部调用」进入独立二级页面，查看本实例 MCP 和 CLI 的调用记录。即使没有打开 DSH 对话也能查看。
- **G4 兼容**　首期提供一套工具目录，按宿主实际启用和授权的能力返回。沿用现有工具名、参数、错误语义及网页内容安全提示。

本期不做 compact 模式、模式切换或上下文成本评测。不开远程访问，不新增独立常驻服务，不提供跨机器同步。DSH Dock 继续只显示当前对话，外部调用不写入聊天记录。

## 2. 网页窗口与外部调用页

### 2.1 入口与返回

在[网页窗口工具栏](../src/browser-electron/tabbar.html)的历史、下载入口附近增加「外部调用」。网关关闭时隐藏。运行中显示数量，归零后保留入口。标签归属区显示来源及短会话标识，例如「Codex · 7K2」或「CLI · 9F3」。人工接管时优先显示「你正在操作」，保留原归属信息。

点击入口打开由桌面壳管理的只读二级页面，提供「返回网页」。页面独立于被控网页，不能通过网页导航、快照或工具列表访问。打开、刷新和返回不会新增受控标签、改变租约、激活其他标签、触发接管或使原 ref 失效。返回时遵循当前实际活动标签，原标签已关闭时不重开。网页侧的自然变化仍按现有规则更新 ref。

### 2.2 展示与交互

```text
← 返回网页     外部调用                        运行中 1
来源 [全部 ▾]    状态 [全部 ▾]    标签 [全部 ▾]
时间       来源          标签    工具                状态       耗时
14:03:19   Codex · 7K2   #3      webpage_execute     运行中     1.2 s
14:03:17   CLI · 9F3     #5      webpage_input       人工接管   32 ms
14:03:12   Codex · 7K2   #3      webpage_snapshot    成功       96 ms
```

- 默认按开始时间倒序。展开一行显示请求编号、脱敏操作摘要、派发状态、错误码及恢复建议。结果未知单独标识，不提供一键重试。
- 空记录、筛选无结果、连接中断分别提示。断线时保留已显示记录并标注数据时间，恢复后补齐。切换 DSH 对话不改变列表。
- 首期只保留本次宿主启动期间的记录。建议保留最近 500 条已结束调用，运行中单独存放，结束后转入历史。截断时提示可见范围，重启清空。

### 2.3 数据来源与实现边界

[BrowserDock](../src/client/BrowserDock.tsx) 从聊天快照读取调用，外部请求没有对应消息。网关在鉴权通过后记录请求，工具运行时补充派发状态和终态，浏览器服务发布归属、移交与接管变化。

事件由宿主按实例保存，包含 `bootId、seq、requestId、来源、会话短标识、标签、工具、时间、状态、错误码`。同一次调用按请求编号更新一行。打开页面先取快照及序号，再订阅后续事件。缺号时重取快照，启动代次变化时清空旧视图。禁止传递凭据、移交码、完整网址参数、脚本、表单值、原始返回、截图和本机文件路径。来源名称限长、清洗并按纯文本展示。

沿用工具栏已有的 `window.dshTabBar` 通信方式，新增受限的打开、返回、读取与订阅能力。桌面壳只向可信内部页面开放记录，普通网页无权读取。先核对插件、preload、主进程和静态资源的装配位置。若需要修改同级 `dsh-portable` 的桌面补丁，纳入同轮候选包并验收，不假设改 HTML 就能取得事件。无需改上游 Harness 源码。

## 3. 共享工具运行时

```text
DSH 对话 ── DSH 工具适配 ─────────────────┐
MCP stdio ─┐                             ├─ 共享工具定义与执行 ─ ctx.browser ─ Electron
           ├─ 共享客户端 ─ 回环网关 ─ 外部适配 ┘
CLI ───────┘                  └─ 脱敏事件 ─ 网页窗口二级页面
```

| 边界 | 职责与复用点 |
| --- | --- |
| 工具层 | 从[注册入口](../src/tool-browser/index.ts)提取可复用的注册与执行路径。复用[参数校验及错误恢复](../src/tool-browser/tool-runtime.ts)、快照、Execute 编排、结果续读、停滞提示和操作回执 |
| DSH 适配 | 保留 agent 身份、批次、系统提示、渐进披露、渲染及 attachment。内部工具在网关关闭时也能独立工作 |
| 网关适配 | 注入宿主签发的调用身份、取消信号、能力策略、截图输出和事件接收器。禁止伪造 DSH 对话或另写一套浏览器操作分发 |
| 浏览器服务 | 复用同一个实例的归属、标签家族、同标签排队、前台输入队列、人工接管和 ref 纪元。后台并发沿用现有能力边界 |
| 外围客户端 | MCP 和 CLI 共用实例发现、协议校验、会话续期和错误转换。MCP SDK 只进入外围产物 |

建议先用导航、快照、一次交互和截图验证共享路径。对照内部与外部回执，确认错误恢复、提示、截图和取消均可复用后再扩展。若现有工具强依赖 DSH 上下文，按依赖逐项提取接口，保留单一执行实现。

**工具目录**　以[能力表](../src/tool-browser/config.ts)的 15 个业务工具为基线。打开页面调用 `webpage_navigate`，省略 `session_id`，需要保留原页时传 `new_tab: true`。CLI 的 `open` 只是快捷命令。DSH 专用加载器 `webpage_tools` 留在内部。外部指引随目录返回，并进入 MCP 初始化说明和 CLI 帮助，明确页面内容属于不可信数据。

## 4. 网关启动与实例发现

1. Electron 桌面实例默认开启（可通过插件配置 `gatewayEnabled` 或外调页右上角「对外监听」开关热启停，选择持久化在 `%LOCALAPPDATA%\dsh-webops\preferences\<instanceId>.json`；环境变量 `DSH_WEBOPS_GATEWAY=1/0` 优先级最高并锁定界面开关）。仅当 Electron 提供方就绪后监听 `127.0.0.1:0`。启动失败给出诊断，内部浏览器继续可用。
2. 沿用[多实例方案](../../dsh-portable/docs/本地多实例测试方案.md)的实例隔离。持久实例标识绑定独立数据目录，与 PID、端口分离。示例别名为 `daily`、`portable-test`，实际映射在装配时核对。每次启动新建随机 `bootId` 和 32 字节随机网关凭据。
3. Windows 默认在用户私有目录 `%LOCALAPPDATA%\dsh-webops\gateways\<instanceId>.json` 发布发现文件。允许覆盖发现根目录以隔离测试。实例名只允许受限字符，不接受路径。临时文件与目标使用相同私有权限，同目录原子替换。
4. 文件字段为 `protocolVersion、pluginVersion、schemaHash、instanceId、bootId、pid、port、provider、startedAt、token`。客户端固定连接回环地址，校验端口和版本，禁止跟随重定向。日志与诊断隐藏 token。
5. 同一实例用独占写入机制串行完成检查、发布和清理。结合进程状态与经认证的实例身份探测判断残留。存活冲突或身份不确定时拒绝覆盖。退出仅移除本代记录，防止旧进程删除新记录。
6. 选择顺序为 CLI `--instance`、`WEBOPS_INSTANCE`、显式配置的默认实例。未配置时即使只有一个实例也提示选择，避免测试实例意外成为默认。目标离线时禁止跨实例回退。
7. 退出先停止接收新调用，取消排队项并处理在途调用，关闭连接、清理本代发现记录。客户端下次请求重新发现同一实例。旧会话、旧标签句柄和旧 ref 不得自动映射到新代。

## 5. 协议与会话

### 5.1 接口

所有接口校验本机 Host 和对应凭据。发现凭据用于健康检查、目录和创建会话。会话凭据绑定实例、启动代次、权限和宿主生成的归属者，仅用于当前会话。请求体不得指定 `ownerId`。

| 接口 | 输入 | 输出或行为 |
| --- | --- | --- |
| `GET /health` | 发现凭据 | 实例、代次、协议及插件版本、提供方、目录摘要 |
| `GET /tools` | 发现凭据 | 宿主启用且允许对外提供的工具名、说明、Schema、安全指引 |
| `POST /sessions` | 客户端类型、展示名称 | 外部会话编号、独立随机凭据、代次、续期间隔和过期时间 |
| `POST /sessions/current/heartbeat` | 会话凭据 | 续期结果和新过期时间 |
| `POST /invoke` | 会话凭据、requestId、tool、args、可选截图策略 | 操作回执、数据或错误、产物引用 |
| `DELETE /sessions/current` | 会话凭据 | 已释放、待释放、失败的标签及原因。待处理时返回 202，重复释放幂等 |

外部会话编号与工具参数 `session_id` 分开，后者仍表示浏览器标签。宿主只在内部生成 `ext:` 归属键。客户端名称只用于展示。网页移交继续使用现有单次移交码。

### 5.2 生命周期

- MCP 每个 stdio 连接独立建会话。建议空闲时每 15 秒续期，60 秒失联进入回收。标准输入关闭或收到退出信号时限时主动释放，异常退出由宿主兜底。
- CLI 通过 `--session` 或 `WEBOPS_SESSION_ID` 选择本地别名。首次调用创建，后续命令按实例、代次和别名读取私有会话凭据。同名并发创建要串行化。缺少别名时提示指定，避免多个终端共用隐式身份。建议空闲 30 分钟回收，长任务执行期间续期，支持显式 `release`。
- 会话从活跃进入回收后拒绝新操作，撤销未派发请求，等待在途调用结束后按标签家族释放，保留网页并遵循既有空闲页策略。异常卡住时记录待处理状态，禁止在旧操作仍可写入时把页面交给新调用方。
- [现有 releaseCaller](../src/browser/index.ts) 只返回数量，[租约释放](../src/browser/lease.ts)要求家族空闲。补充可核验的逐项结果及空闲后重试，不能根据调用前列表推断成功。清理提示、缓存、结果引用、计时器和订阅，避免影响新归属者。

### 5.3 取消、断线与副作用

每次调用生成唯一 `requestId`，回执包含 `ok、requestId、dispatchState、data、artifacts、error`。错误保留业务码、恢复提示、已有 `action_sent` 和 `execute_state`。传输状态不能覆盖业务回执。

| 情况 | 客户端行为 |
| --- | --- |
| 确认未派发 | 标记 `not_dispatched`，允许调用方按错误建议修正或重试 |
| 已派发且结果明确 | 标记 `dispatched`，返回实际业务结果，包括部分完成 |
| 响应丢失、执行超时且无法确认 | 标记 `unknown`，禁止自动重放，提示先查看页面和记录 |

MCP 取消、CLI 中断、HTTP 断开传播到同一 `AbortSignal`。取消等待无法撤销已发生的操作。宿主按会话缓存近期请求编号，重复编号不能再次派发。重新发现仅恢复后续连接，跨代不得重试未决写操作。

## 6. 权限、输出与交付

- **C1 本机信任边界**　仅回环监听，校验实际端口对应的 Host，拒绝带 Origin 的请求，不启用跨域。凭据先校验格式和长度，再做等长常量时间比较。限制请求体为 2 MiB，设置读取超时与并发上限。分别验证 401、403、413。能读取同一账户私有文件的程序仍处于共同信任域。
- **C2 能力控制**　宿主从实际启用能力与外部授权取交集。先核对 DSH 原有授权路径，无法等价执行授权的能力默认不开放。文件上传、下载、调试数据和脚本执行需明确授权。检查 Execute 内部操作及组合工具的真实动作，不能仅靠隐藏工具名。不能可靠限制的入口整体禁用。
- **C3 截图**　DSH 保持 attachment。MCP 默认返回图像内容，CLI 默认仅返回文件路径，显式要求时才两者都给。宿主在专用私有目录生成文件名，按实例管理容量和过期时间，只清理本功能生成且已到期的文件。限制单次图像大小，超限报明原因。
- **C4 交付隔离**　Host 只用 Node 内置模块实现网关。外围提供 `webops`、`webops-mcp` 两个可执行入口，独立安装产物和依赖图。核对插件包实际包含的 `lib` 文件，避免将 SDK 打入便携包。CLI 配套简短 SKILL.md 和帮助，不自动写入用户全局配置。
- **C5 离线可用**　构建时从同一工具定义生成静态目录和摘要。MCP 的 stdout 仅输出协议帧。DSH 离线时初始化和列举仍可用，调用返回 `isError: true` 和目标实例提示。恢复后刷新实际目录，客户端支持时通知列表变化。旧目录不能越权，协议不兼容时明确提示升级。

示例采用已安装的外围命令，实例别名仅作演示。

```powershell
webops --instance portable-test health
webops --instance portable-test --session qa1 open https://example.com
webops --instance portable-test --session qa1 tabs
webops --instance portable-test --session qa1 release
```

```json
{
  "mcpServers": {
    "dsh_webops": {
      "command": "webops-mcp",
      "env": { "WEBOPS_INSTANCE": "portable-test" }
    }
  }
}
```

## 7. 验收与回归

以下为验收判据，实际结果与证据见第 9 节。桌面验收优先复用固定测试实例，双实例场景使用隔离测试数据。只在打包态 DeepSeek Harness.exe 中验证窗口和接管。涉及 DSH 对话时新建短会话。保存候选版本、实例代次、脱敏请求编号、页面前后状态和实际副作用证据。

| 编号 | 目标 | 操作与通过条件 |
| --- | --- | --- |
| AC1 | G1 | Electron 实例默认开启（配置 `gatewayEnabled: false`、偏好关闭或 `DSH_WEBOPS_GATEWAY=0` 时无监听与发现文件）；外调页开关支持热启停并持久化，切换后重启、换端口、换凭据，旧会话失效 |
| AC2 | G1 | 双实例同时运行，分别操作不同测试页。退出、崩溃、旧代迟到清理均不影响另一实例。目标离线时不串连 |
| AC3 | G1 / C1 | 覆盖缺失或错误凭据、非法 Host、Origin、超限请求。核对拒绝状态及零页面操作，诊断无秘密 |
| AC4 | G1 / C5 | 真实 MCP 客户端先于宿主启动，离线列举、调用报错、上线刷新、导航、快照和图像显示均符合预期 |
| AC5 | G1 / C3 | CLI 跨进程连续打开、快照、Execute、截图、释放。核对同一标签、文件可读、终端无 Base64 及过期清理范围 |
| AC6 | G2 | 内部对话、MCP 和 CLI 并发操作三页，核对输入值、焦点和顺序。另一会话不能冒用归属、续读结果或释放标签 |
| AC7 | G2 | 弹窗继承家族，内部与外部双向移交成功。移交码重用失败，原调用方不能继续操作 |
| AC8 | G2 | 正常退出、异常断连、CLI 空闲及执行中释放均验证最终归属。待释放准确可见，释放后页面仍可查看，重复释放无额外影响 |
| AC9 | G2 | 人工接管当前标签，受限调用被拦截，其他页可用。交还后旧 ref 被拒，重新观察后恢复 |
| AC10 | G2 | 在有提交计数器的测试页分别模拟派发前取消和提交后丢响应。实际计数分别为 0 和 1，未知结果不自动重放 |
| AC11 | G3 | 无对话时从网页窗口打开二级页，观察两种来源、运行中转终态、失败和筛选。断线补齐不重复，切换对话不丢记录 |
| AC12 | G3 | 打开和返回前后比较标签列表、归属、焦点与静态页面 ref。记录页不进入受控列表，普通网页不可读，Dock 与聊天无外部记录 |
| AC13 | G3 | 超过历史容量并反复建销会话，运行中记录可见，已结束记录按上限淘汰，无敏感数据、持续增长的订阅或残留租约 |
| AC14 | G4 / C2 | 禁用能力后验证目录、直接调用、Execute 组合操作及旧客户端缓存，核对网页和文件系统均无被禁副作用 |
| AC15 | G4 | 用真实客户端完成查询、表单、弹窗和错误恢复，逐项核对页面结果、回执、二级页来源及截图，不以 HTTP 成功代替任务成功 |
| R1 | G4 | 对比原有业务工具、加载器、系统提示、错误恢复和截图附件。内部 Dock 继续显示当前对话及嵌套调用 |
| R2 | G4 / C4 | 插件仓执行 `pnpm typecheck`、`pnpm test`、`pnpm build`。涉及租约时运行 `pnpm check:tab-lease`。核对外围两个入口能独立运行 |
| R3 | G4 / C4 | 在同级 dsh-portable 对本轮候选产物运行 `pnpm run verify:card` 和 `pnpm run verify:portable`，检查 Host 无 MCP SDK、出货包无 fake-llm 补丁 |

## 8. 实施顺序与风险复审

1. **共享路径验证**　先在固定测试实例用 CLI 验证第 3 节最小闭环，同时确认桌面壳二级页接线位置和授权边界。若出现两套执行语义，先修正共享层。
2. **身份与并发**　落实发现、会话、回收、权限、取消和归属。复审跨实例误连、在途操作移交及未知结果重放，针对 AC2、AC6 至 AC10、AC14 做故障注入。
3. **网页窗口与 MCP**　完成事件通道、二级页面和 MCP 适配。复审内部页面隔离、焦点干扰和敏感信息，执行 AC4、AC11 至 AC13。
4. **候选包验收**　完成全目录、CLI 帮助和安装说明，在实际桌面候选包复验 AC1 至 AC15、R1 至 R3。出现串实例、重复提交、权限绕过或内部回归时停止出货，关闭网关，必要时回退插件与配套桌面补丁。

**本轮记录**　已对照原稿、仓库工具注册、租约释放、Dock 数据来源和网页工具栏修订规格。二级页面位置及首期单一目录按用户反馈确定。保留条数、心跳和空闲期限为建议初值。实现与验收记录见第 9 节。

## 9. 实施与验收记录（2026-12-22）

**实现范围**　新增 `src/gateway/`（目录与授权、事件脱敏、截图私有产物、实例发现、工具适配、回环 HTTP 服务、运行时、共享客户端、CLI 会话存储、静态目录）与 `src/peripheral/`（`webops` CLI、`webops-mcp` stdio MCP、参数 schema、独立外围包与 `SKILL.md` / `README.md`）。接入 `src/browser/lease.ts`、`src/browser/index.ts` 的释放明细与归属快照、`tool-browser` 注册收集与截图落盘钩子、Electron 桥接/工具栏/二级页（`gateway-host.cjs`、`gateway-panel.html`、`gateway-channel.ts`）及构建/资源拷贝。

**固定测试实例**　插件 `0.2.36`，部署至 `D:\dsh-build\portable-test\home\profiles\desktop\node_modules\dsh-webops-plugin`；本轮最终运行代次 `16b38ef6880976d0ba406d831bbb210f`（历史验收代次含 `376b2116…`、`46d1b24c…`、`8f8528e3…`、`3ce7db85…`），schemaHash `62dc187da8c3bfea34b06db725689aab7254366c85e12395f787d6ef2a17fff7`，协议 v1，提供方 electron。启动使用临时 WMI 包装命令注入 `DSH_WEBOPS_GATEWAY=1`、`DSH_WEBOPS_EXTERNAL_ALLOW=execute,upload,download,debug`、`DSH_WEBOPS_INSTANCE_ID=portable-test`、`DSH_WEBOPS_CLI_IDLE_MS=15000`。验收用临时 fixture 服务（9781）已停止，临时脚本 `.probe-fixture.cjs`、`.probe-mcp*.cjs`、`.probe-abort.cjs`、`.probe-truncate.cjs`、`.probe-gateway-probe.mts` 及临时双实例目录 `D:\dsh-build\portable-second`、调试日志、shim 均已删除；桌面保留最终构建的外调页（2 条本次启动记录）与已释放的 `t3` 标签。

**已验证**

- R2：最终源码 `pnpm exec tsc --noEmit` 通过；`pnpm test` 为 91 passed / 2 skipped 文件，1882 passed / 17 skipped 用例（`src/gateway/gateway.test.ts` 19 项、新增 `src/browser-electron/gateway-host.test.ts` 3 项全部通过）；`pnpm build` 通过；`pnpm check:tab-lease` 全部变异检查 caught 并通过。
- AC1 部分：不设 `DSH_WEBOPS_GATEWAY` 启动时无发现文件，`webops health` 返回离线；启用后重启 bootId 变化、旧发现文件清理、CLI 按新代创建会话。旧会话令牌直接 401 未单独实测。
- AC3：真实固定实例 HTTP 探针验证健康 200、缺失/错误/格式不符凭据 401、非法 Host/Origin 403、2 MiB 超限 413、非法 JSON 400、未知路径 404；未授权调用不进入页面操作。发现文件字段齐全、token 为 32 字节 base64url，服务日志脱敏；Windows ACL 继承当前用户目录权限（同账户程序处于共同信任域）。
- AC4：真实 stdio MCP 客户端离线启动，初始化成功、`tools/list` 返回 15 项、`tools/call` 返回 `isError:true` 与目标实例提示；宿主上线后 18 秒内恢复，真实导航与内容快照成功；在线另测 MCP 截图返回 `image/png` base64 内容块，stdin 关闭后会话释放（CLI 新会话确认 0 持有标签）。
- AC5 部分：CLI 跨进程 `open → snapshot → input fill → mouse click → dialog status/accept → execute → screenshot → release` 全通过；页面结果 `hello Ada`、`accepted`，截图 PNG 文件落盘可读且默认终端仅输出路径、无 Base64；释放后页面保留为 available，新 CLI 会话 0 持有标签；截图 24h 过期/容量清理由单测覆盖，未做真实 24h 等待。
- AC14 部分：目录默认 11 项、未授权敏感工具给出警告、直接调用返回 403 `GATEWAY_TOOL_FORBIDDEN`；单测覆盖。未在本轮逐项实测所有组合工具的副作用。
- AC15 部分：真实 CLI/MCP 完成查询、表单、弹窗、错误恢复与截图，核对页面结果与回执。
- AC11/AC12 界面（2026-12-22 最终构建实测）：外调页为桌面壳管理的 `isGatewayTab` 内部标签页（`dsh://gateway`、`tabbar-preload.cjs`、禁用导航/弹窗、不发送 opened/closed、不进受控列表、不休眠），非 overlay；顶栏/860px 卡片/配色对齐历史记录。工具栏「外调」按钮胶囊宽度正常，与「下载」「历史」无重叠。运行中：真实 CLI `webpage_wait 18000ms` 期间 UIA 显示入口 `helpText="外部调用（1 运行中）"`、页头 `运行中 1`、首行蓝色「运行中 1.2 s」，结束后自动转「成功 18.0 s」且入口角标消失；CLI 心跳让 18s 调用跨过 `CLI_IDLE_MS=15000` 成功完成。来源同时出现 `CLI · ...` 与 `UiMCP · ...`；状态实测覆盖成功、失败、人工接管、结果未知。筛选：状态选「运行中」且当前无运行项时显示 `0 / 9 条` 与「当前筛选条件下没有匹配记录」，恢复「全部」后恢复 `共 9 条`。历史容量：原始 HTTP 连续 505 次 `webpage_tabs/list`，UI 最终显示 `共 500 条` 与黄色提示「仅保留最近 500 条已结束调用；重启后清空。」（高频推送时 DOM 更新有约 4s 排队，最终一致）。展开行显示请求编号、操作摘要、派发状态、错误码、错误信息、恢复建议、执行状态。普通 fixture 页面内 `webpage_execute` 返回 `tabBar/gatewayOpen/require/electron` 均为 `undefined`；`webpage_navigate dsh://gateway` 返回 `BROWSER_INVALID_PARAMS`、`not_dispatched`。关闭原标签返回：在外调页打开时用 CLI 关闭原标签 `t1`，点「← 返回网页」后外调页关闭并激活剩余的 `t2`（`?second=1`），`webops tabs --scope available` 只剩 `t2`，未重开 `t1`。未实测：断线提示/恢复重连的 GUI 画面、切换 DSH 对话列表是否不变、Dock/聊天无外部记录的真实桌面逐项对照（架构上外调页为独立内部标签页，不写入 Dock/会话消息）。
- AC7 双向移交/AC9（真实固定实例 + 真实内部对话）：外部—外部移交见上（`refqa`→`recvqa`，旧持有者 `BROWSER_TAB_NOT_HELD`，code 重用 `BROWSER_HANDOFF_INVALID`）。内部→外部：在固定实例主窗口新建对话，真实内部 agent 用内部工具 `webpage_navigate/input/mouse` 操作 fixture 得到 `clicked Internal`（Dock 显示 5 次调用完成）；内部对持有标签 `t6` 执行 handoff 并返回一次性码，外部 CLI `recvInternal` 用码 claim 成功、归属变为 `CLI · 7AL`，内部 agent 再用 `webpage_snapshot t6` 被拒 `BROWSER_TAB_NOT_HELD`（state: held）。外部→内部：CLI 对 `t6` 生成新一次性码并立即验证旧持有者 snapshot 被拒（state: handoff），把码交给内部对话后，内部 agent `webpage_tabs claim` + snapshot + fill `InternalBack` + click 成功返回 `clicked InternalBack`；Dock 显示 12 次调用 / 1 次失败，仅有内部调用。
- AC6 并发/归属：内部对话持有 `t6` 操作期间，真实 stdio MCP 客户端（`WEBOPS_INSTANCE=portable-test`，initialize `ConcMCP`/`HoldMCP`）打开并操作 `t9/t10`，CLI `concqa`/`intruder` 操作 `t8/t11`；最终三路结果分别为 `clicked Internal2`、`clicked MCP`/`clicked MCPHOLD`、`clicked CLI`/`clicked CLIHOLD`。MCP 持有 `t10` 期间其他 CLI `claim` 被拒 `BROWSER_TAB_OCCUPIED`、snapshot 被拒 `BROWSER_TAB_NOT_HELD`（state: held），同 CLI 自有标签照常可写；内部旧持有者被拒同样验证。MCP 22s 持有跨越 `CLI_IDLE_MS` 由 MCP 自身心跳保活。
- AC2 真实双实例：复制独立便携目录 `D:\dsh-build\portable-second` 启动第二实例（独立 home/data、CDP 9433、`WEBOPS_INSTANCE_ID=portable-second`），两实例同时在线（booId 分别 `250068c9…` 与 `56b0a54b…`），发现文件 `portable-test.json`/`portable-second.json` 独立；第二实例打开 `?second-instance=1` 操作得 `clicked Second`，第一实例 `tabs` 不出现第二实例的 `t1`。正常关闭第二实例（CDP `Browser.close`）后其发现文件清掉，`webops --instance portable-second health` 返回 `GATEWAY_OFFLINE` 且明确「不会回退到其他实例」，第一实例仍在线并可 claim/读取 `t8` 的 `clicked CLI`。强杀第二实例 15 个进程后第一实例继续在线可操作；第二实例重启时发现并修复真实缺陷：崩溃遗留的旧发现记录 PID 已死，但其旧端口在 Electron 下探测超时/无响应，`probeGateway` 返回 `uncertain` 导致永久拒绝重启；修复为探测失败按记录 PID 是否存活区分 `dead`/`uncertain`（`src/gateway/discovery.ts`），新增黑hole 端口死 PID 回归测试，重启后成功发布新代 `aac8a2e6…`；临时第二实例目录与日志已删除。
- AC11 空态/最终构建：重启固定实例最终构建（`376b2116…`）后还未发生外部调用时打开外调页显示「暂无外部调用记录」；随后 CLI 打开 `?final=1` 并执行得 `clicked Final`，外调页自动更新为 2 条成功记录（`webpage_navigate 677 ms`、`webpage_execute 9 ms`）。离线提示：浏览器宿主是网关主进程子进程，未人为断链做 GUI 断线截图；`gateway-host.test.ts` 单测覆盖 6s 无推送转 `connected:false`、保留事件与 `updatedAt`、新推送恢复、禁用关闭内部页及不可信 sender 读不到状态。
- R1：真实内部对话在同一桌面窗口执行了真实内部网页工具调用，聊天显示内部工具结果，Dock 只显示当前内部对话的「网页操作 N 次调用」；外部 CLI/MCP 同时调用及外部记录未出现在聊天/Dock。未再单独做附件截图视觉对照。
- R3（尝试与外部限制）：同级 `dsh-portable` 原始 `pnpm run verify:portable -- --dir D:/dsh-build/portable-test` 因该仓 `scripts/verify-portable.mjs:349 PORTABLE_ROOT is not defined` 提前退出；用临时 shim 注入该变量后完成全部 5 步，产物完整性/运行时校验与插件热启动客户端 bundle 等通过，但固定测试目录本身不是新候选包，3 项与出厂 profile/候选一致性相关的断言失败：固定目录 profile 缺 `dsh-auto-memory`/`meow-memory` 出厂 bundles，以及固定目录 `vendor/dsh-webops-plugin-0.2.36.tgz` 与手工更新后的 `node_modules/dsh-webops-plugin/lib/index.js` 不一致（5 项失败）。`verify:card` 需要带 `fake-llm` 的 `dev:desktop`，未对固定便携实例运行；本轮未组装新发布候选包。已在最终构建中核对 Host `lib` 无 `@modelcontextprotocol` 引用，MCP SDK 仅在外围产物，固定实例 profile patch 与依赖无 `fake-llm`/`llm/stream`。
- 基线后修复的缺陷（补充）：`probeGateway` 对死 PID 记录的旧端口超时/非健康响应误判 `uncertain`，修复为按 PID 存活区分 `dead`/`uncertain`，并增加死 PID+黑洞端口回归测试；新增 `gateway-host.test.ts` 覆盖断线计时/恢复与 IPC 隔离。此前修复：`GatewayClient` 心跳/释放透传真实 HTTP 状态（202 待释放不再误报成功）；会话存储 `heartbeatIntervalMs` 持久化，CLI 在 invoke 在途期间按服务端间隔续期，修复长任务被空闲回收；工具目录取消 500ms 缓存使撤销权限立即反映到 `/tools` 与 `/health`；HTTP 响应增加 `res.destroyed` 与 `error` 防护；invoke 结果按 `dispatchState/execute_state/action_sent` 判定 unknown；外调页详情按终态/executeState/dispatchState 显示结果未知警示。

**续做补齐（2026-12-22 下午）**

- R3 最终候选产物：用新鲜 lib `D:\dsh-build\webops-lib-20261222-final`（`tsdown --no-clean` + `copy-assets.mjs`）打出最终插件包与完整便携候选包，位于 `D:\dsh-build\webops-candidate-20261222-final`：
  - `dsh-webops-plugin-0.2.36.tgz`：465920 字节，sha256 `3ac1daa845ea63b076631175fe951a1c0b61594ae2869fc6299cc12d66d26594`（出货 lib 已过滤 `fake-llm`）；
  - `webops-plugin-0.2.36.zip`：490774 字节，sha256 `54ede704cbc43f4a2376185de9081512ac6c540759e877d1c28f222211682419`；
  - `webops-portable-0.2.36.zip`：461175933 字节，sha256 `a9f4637d5b9e3a446e12950ba293c1d8340d2266a6286961f48ae9678c34b40b`，暂存 `D:\dsh-build\webops-release-stage-final-20261222\release-portable-DzyXB9`；桌面回执为固定实例已有 app：dshVersion `0.3.0-rc.4`，patchSha256 `d5d7f194…`，asarSha256 `df304523…`，runtimeSha256 `7753a8c6…`。
  - 对最终候选实际运行：`pnpm run verify:portable -- --dir <最终暂存>` 全部通过（不再使用 shim）；`node scripts/verify-ptc.mjs --dir <最终暂存>`、`node scripts/verify-settings.mjs --dir <最终暂存>`、`node scripts/verify-browser-host.mjs --dir <最终暂存> --out …` 全部 exit 0；`verify-browser-host` 在包内 app 真开窗口、快照、截图（`verify-browser-host.png`）。
  - 同级 `dsh-portable` 修复并保留未提交改动：`scripts/verify-portable.mjs` 将未定义的 `PORTABLE_ROOT` 改为 `packageRoot`；`scripts/verify-card.mjs` 优先选 `dsh-app://app/`、工具名更新为 `webpage_navigate/snapshot/find/mouse/wait/input` 并断言 `webpage_open`→`webpage_navigate`；`scripts/dev-desktop.mjs` 曾修 `pluginRoot` 静态导入问题但因 harness 工作区缺少 electron 二进制（`apps/desktop/node_modules/electron/dist/electron.exe` 不存在）无法走完整 `dev:desktop`，已撤回该文件改动。R3 的真实工具卡片验证改用最终候选包临时开发副本（仅副本内加 dev-only `fake-llm`、导出及 overlay；不进发布包），`node scripts/verify-card.mjs` exit 0：`webpage_navigate/snapshot/find/mouse/wait/input` 卡片全部 `state=ok`，Google 首页→AI 模式→fill/press 全链路 PASS；证据 `verify-card.log`、`verify-card.png`、`verify-card-clean.png`、`verify-card-dock-open.png`（最终 lib 重建后重跑，11 张卡片均 ok、Dock「网页操作 11 次调用完成」）。dev-only `src/fake-llm/index.ts` 修复：不再用过期 ref / 并行 fill+press，改为顺序 `wait → snapshot → fill → snapshot → press`，新增 `searchRef(history)` 从最近快照解析当前 combobox/textbox ref，`PROMPT_FIND_QUERY` 改为「搜索」，补单测。
- AC11 真实 GUI 断线与恢复（打包态 Electron 真实浏览器窗口）：用最终候选包 `host.cjs` 在已授权固定 app 可执行文件上启动独立打包态浏览器宿主（`DSH_BROWSER_WINDOW_KEEP_ALIVE=1`，独立 userData；用真实网关状态行协议经回环 TCP 推送状态并打开 fixture 页）。面板在线显示 2 条成功记录；断开状态通道后宿主 6s 计时器真实触发，面板显示红条「连接中断，已保留记录；数据时间 13:08:11，恢复后自动补齐。」且原 2 条记录保留（截图 `verify-disconnect-offline.png`，CUA 真实窗口截图）；重新接入状态通道并心跳推送含第 3 条 `webpage_snapshot` 的新状态后，红条消失、自动补齐为 3 条（`verify-disconnect-recovered.png`）。说明：浏览器宿主是网关主进程子进程；强杀主进程时 Windows/Electron 进程树同时退出，无法在同一主进程窗口内造断线，因此用同包真实宿主 + 真实网关状态协议完成 GUI 画面与恢复验证；`gateway-host.test.ts` 单测仍覆盖状态机。
- AC1 旧令牌真实 HTTP：重启固定实例后旧代发现令牌 `46d1b24c…` 对新代 `8f8528e3…` 的 `GET /health` 与 `GET /tools` 均返回 `401 GATEWAY_UNAUTHORIZED`（`凭据缺失或错误`），新代 CLI `health` 正常；再用新代创建 CLI 会话（心跳 200），重启至 `3ce7db85…` 后用旧会话令牌调用 `POST /invoke` 与 `POST /sessions/current/heartbeat` 均返回 `401 GATEWAY_UNAUTHORIZED`（`会话凭据缺失或错误`）。最终固定实例已重新部署最终 lib 并运行于 `16b38ef6880976d0ba406d831bbb210f`（pid 26780，port 51411，`webops health` 在线）。
- AC8 重复释放真实 HTTP：在 `8f8528e3…` 代对同一已释放 CLI 会话连续两次 `DELETE /sessions/current`，两次均 `200`、`{"state":"released","released":[],"pending":[],"failed":[]}`，无额外影响（此前在途 202 幂等与取消/未知结果已由真实 CLI/单测覆盖）。
- 性能遗留修复：`src/browser-electron/gateway-panel.html` 的 `applyView` 不再逐事件全量 `render()`，新增 `scheduleRender()` 以 16ms 定时器合并 DOM 重建（展开/筛选/刷新保持即时可见语义，初始与终态最终一致）。同一真实打包态宿主 + CDP 实测：连续推送 505 个完整状态（每次 `events.slice(-500)`），旧逐事件版（`verify2` lib）从开始推送到 DOM 出现 500 行/「共 500 条」/末行 `webpage_perf_505` 用时 `2173ms`（发送 43ms）；合并版用时 `605ms`（发送 50ms），约 3.6 倍改善且无积压丢失。相关单测：`pnpm exec tsc --noEmit`、`pnpm build`、`pnpm test` 通过（91 passed / 2 skipped 文件，1883 passed / 17 skipped 用例；`fake-llm` 10 项、`gateway-host` 3 项、`gateway` 19 项），`pnpm check:tab-lease` 通过。
- R1 真实内部对话视觉：最终 lib 的临时候选开发副本中 fake-llm 触发 11 次内部网页工具调用，DOM 检查 11 张 `data-dsh-browser-row` 卡片全部 `state=ok`，截图显示聊天、内部「网页操作 11 次调用完成」Dock 及展开面板（`verify-card-clean.png`、`verify-card-dock-open.png`）；外部 CLI/MCP 记录仍不写入聊天/Dock。未在内部对话中单独调用 `webpage_screenshot` 并目检其附件图（截图落盘可读/过期单测见 AC5、AC15 记录）。
- 清理：临时 dev 副本 `D:\dsh-build\webops-card-stage-20261222`、旧候选/旧 lib/旧 stage/临时 fixture/状态脚本/日志/独立宿主数据目录、为 dev 尝试临时建的 4 个 harness node_modules junction 均已按绝对路径核对删除；未触碰固定实例以外的用户数据。固定实例最终部署：将最终 lib（排除 dev-only `fake-llm`）复制到固定插件 lib，核对 `gateway-panel.html` 哈希一致后以正常环境重启，最终在线。同步对 `D:\app\dsh\home\profiles\desktop` 的一次误写已立即从 dev-desktop 自动备份完整恢复并核对哈希。

**审查意见修复（2026-12-22 下午二轮）**

- 已核实 6 条审查意见均成立并修复：
  1. `src/gateway/server.ts`：`/invoke` 在 `await readBody()` 后重新检查网关 `disposed/closing`（503 `GATEWAY_CLOSING`）与会话状态（已释放 410、回收中 409），防止读体期间释放/过期后派发僵尸操作并泄漏新租约；新增“请求体只发一半时释放会话，最终 410 且未执行 execute”回归测试。
  2. `src/peripheral/mcp.ts`：`refreshOnline()` 用通用 `singleFlight` 单飞，`ensureSession()` 用独立在途 Promise 单飞并在 bootId 不匹配时复用/重试，避免初始化与重连并发创建孤儿会话和归属分裂；新增 `singleFlight` 并发回归测试。
  3. `src/peripheral/mcp.ts`：`tools/call` 的 `arguments` 省略时归一为 `{}`，仅对 null/数组/标量返回 -32602；新增可测试 helper `normalizeToolCallArguments` 与回归测试（`src/peripheral/mcp.test.ts`）。
  4. `src/gateway/session-store.ts`、`src/gateway/discovery.ts`：锁文件改为单次 `writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 })` 带内容创建；对不可读锁文件若 mtime 在 500ms 宽限期内只等待/拒绝而不删除抢占，超过宽限期才按残留锁恢复；`publishDiscovery` 异常清理只在锁 `bootId` 匹配本代时删除。新增新鲜空锁等待宽限后再恢复、旧残留锁立即恢复、发现锁新鲜空锁拒绝覆盖的回归测试。
  5. `src/gateway/artifact-store.ts`、`src/gateway/server.ts`、`src/gateway/tool-adapter.ts`：截图目录按 `dataRoot/shots/<instanceId>` 隔离（构造器新增可选 `instanceId`，保持旧单测默认 `root/shots` 兼容）；清理适配器无用的 `savedArtifacts`/`onImageSaved`/`attachSavedImage` 死路径，并从真实落盘产物同步响应 image 块的 `mimeType` 与 `artifactPath`；新增 JPEG 截图真实 MIME/实例路径测试与跨实例容量清理隔离测试。
  6. `tsdown.config.ts`：删除重复的 `src/fake-llm/index.ts` 入口声明。
- 校验：`pnpm exec tsc --noEmit`、`pnpm build`、`pnpm test`（92 passed / 2 skipped 文件，1890 passed / 17 skipped 用例）与 `pnpm check:tab-lease` 全部通过。固定实例重新部署本次构建并正常重启，最终在线代次 `196a60ff8e77f9492732d4a1c561ec9b`（pid 39040，port 53835，`webops health` 正常）。

**未完成 / 下一步（截至 2026-12-22 续做后）**

1. R1 内部附件截图视觉对照：如需把「在内部对话中调用 `webpage_screenshot` 后附件缩略图/图片消息外观」纳入出货目检，需在带 `fake-llm` 或真实模型的候选开发副本再跑一次截图型内部会话；当前已验证内部工具卡片 11 张、Dock 与展开面板，以及外部/CLI 截图落盘可读。
2. 同级 `dsh-portable` 的 `dev:desktop` 仍受该工作区自身缺少 Electron 二进制/部分依赖链接阻塞，未在本轮修复（R3 已用候选开发副本完成等价的真实工具卡片与候选包门禁）。

**核心功能全量实测（2026-12-22 傍晚，插件 0.2.36）**

- 固定实例 `portable-test` 真实 Electron 桌面 + 真实网关：先以 boot `568e8b981b210364293c8d0ada5d084e` 完成模型会话、MCP 协议/审批/下载/人工接管/原始回执测试，后优雅重启到 boot `f3aa91f5edd15c4309642c7fc1a1910f`（port 64935）复测记录持久化、CLI 记录、MCP 任务与账本轮转；实例当前在线。
- 实测通过：真实桌面模型会话（57.3s，records_count=1、哨兵 `RECORDS_SENTINEL_6813`、LOD2 chunk 12000 / next_offset 12000 / total 20049、URL 脱敏 true；首次 records 缺 session_id 失败 1 次后重试成功）；外调页 GUI 真实显示（运行中 0、共 12 条、来源/标签/工具/状态/耗时）；MCP 15 工具 / descTotal 5855 / protocol 2025-06-18 / 离线不回退；form elicitation 的 deny/allow_once/allow_session；人工接管原位操作条（MCP 挂起 `webpage_wait` → 点击「完成后点击交还 Agent」→ 原调用续跑成功并含「页面已交还」→ 事件 `evt_568e8b98_24` → 操作条消失、control 恢复「接管」）；无 elicitation 客户端收到 `BROWSER_HUMAN_HOLDING`（action_sent=false retry=never）；下载成功/失败与 `download.completed`/`download.failed`；MCP tasks 完成/取消与 `notifications/tasks`、`notifications/events` 两轨；SSE 跨会话拒绝、cursor/lastEventId 去重、session.expiring/tab.crashed/human.takeover_released；页面伪造 `<gateway_hint>` 不污染可信 hints；LOD0/LOD1/LOD2、脱敏、重启后 LOD0/LOD1/产物索引保留（旧 result_id 返回 `GATEWAY_RECORD_RESULT_UNAVAILABLE`）；账本真实轮转（1893 次调用，ledger.jsonl.1 2001 行，活动账本 7 行，脱敏 0 命中）。
- 发现：F1 records 查询强制 session_id（真实模型首次失败摩擦）；F2 首次大结果 execute 不触发截断 `gateway_hint`（hints=null，续读时按 3 步冷却出现）；F3 重启后旧 result_id 内存缓存不可用；F4 MCP initialize 对所有客户端均宣告 tasks 能力（legacy 实际同步返回，待确认协商细节）；F5 下载事件不含 path/sha；F6 轮转后 LOD1 内存上限 1000 条。均未发现串实例、权限绕过、伪造提示注入或落盘泄密。
- 未验：真实第三方 Codex/Antigravity MCP 客户端（本轮为自写真实 stdio 客户端 + 真实网关闭环）；url elicitation 模式；tasks/list；截图 24h 过期/容量/多图分段等边界（单测覆盖）；发布包本轮未重打（未改源码）。
- 数据与证据：`.probes/v2-core-test-summary.json`（汇总 JSON）、`.probes/v2-core-test-report.md`（中文报告）、`.probes/v2-core-mcp.json`、`.probes/v2-core-raw.json`、`.probes/v2-mcp-tasks-real.json`、`.probes/v2-human-takeover.json`、`.probes/v2-no-elicitation-fallback.json`、`.probes/v2-records-before.json`、`.probes/v2-records-after.json`、`.probes/v2-records-rotation.json`、`.probes/v2-cli-after-restart.json`、`.probes/v2-ui-elicitation-bar.png`、`.probes/v2-ui-after-handback.png`、`.probes/v2-ui-gateway-panel.png`、`.probes/v2-records-model-final.png`。
- 清理：临时夹具进程已停止（job `pwsh-45b488c746394651` 已终止），测试会话已 release，测试下载文件 `C:\Users\yemaf\Downloads\dsh-pages\file.bin` 已核对并删除；未改源码/未提交/未推送；测试实例保留在线。

**根因修复复测（2026-12-22 晚，插件 0.2.36）**
- 对上一轮核心实测 F1–F6 逐项根因修复：F1 `webpage_tabs records` 参数校验不再强制 `session_id`；F2 首包带 `result_id+total_chars+schema_summary` 的缓存大结果也触发续读 `gateway_hint`（保留 3 步/60s 冷却）；F4 MCP initialize 能力按客户端 `capabilities.tasks` 门控，legacy 仅 `{tools:{}}`；F5 下载完成/部分保存回传 path 并由 `sendDownload` 统一透传，`download.completed` 事件含 path/sha256；F6 `loadLedger` 按 `.2→.1→ledger.jsonl` 恢复历史与产物索引、内存上限 6000 并在轮转后按保留备份重建。F3 重启后旧 execute `result_id` 不可用属 AC1.2/C3 规格边界（不落盘原始网页结果），明确报 `GATEWAY_RECORD_RESULT_UNAVAILABLE`，未改变缓存边界。
- 回归与构建：`pnpm typecheck` 通过；`pnpm test` 全量 95 passed / 2 skipped 文件、1912 passed / 17 skipped 用例；`pnpm build` 通过；静态目录重生成 schemaHash `3a4da6f18f34b61da06acc78e5d0df7ef176369ed8cc7998f3c60a0808ef550f`、catalogDigest `0add7e495ff8cfd68945ceb457b2075abc7fe4b72c88b5afd7d5dc18dd5dfe71`。
- 真实固定实例复测：新 lib 部署并优雅重启；最终在线 boot `9f4fe25909e83e6f91f7f0e23d04ddf2`、pid 33768、port 65397（electron，schemaHash 新值）。F1 省略 session_id 查询 LOD0/LOD1/LOD2 成功（MCP legacy 同步无 taskId）；F2 首包 20002 字符 hints 含 result_id/offset=0，后续第 3 步冷却重现；F4 legacy capabilities 仅 `{tools:{}}`、无通知，完整客户端仍见 tasks；F5 save_link 回执与 `download.completed` 事件 path=`C:\Users\yemaf\Downloads\dsh-pages\file.bin`、bytes=2048、sha256 `3a34c8dc...74caa` 一致，status 路径一致；F6 1261 次真实调用零错误触发轮转（`.1` 2001 行 638928B、`.2` 2001 行 632347B、活动 6 行 1907B），重启前后 LOD1 total 4008、marker 与 LOD0 标签及 LOD2 产物 `art_a4b44165cd6554f6` exists=true 均保留。
- 未验项：不改变上一轮未验项（真实第三方 Codex/Antigravity 客户端、url elicitation、tasks/list、截图 24h 过期/容量/多图分段边界；单测覆盖）；本轮未重打发布包。证据 `.probes/rootfix-retest-core.json`、`.probes/rootfix-retest-mcp.json`、`.probes/rootfix-rotation-before-restart.json`、`.probes/rootfix-records-pre-restart.json`、`.probes/rootfix-records-after-restart.json`、`.probes/rootfix-full-test.log`。
- 清理：临时 fixture job 已停止（port 9811 closed）、测试会话已释放、测试下载文件已按绝对路径删除；未提交、未切分支、未推送；固定实例保持在线。

## 外部授权默认全开放（2026-12-22 晚，按用户要求）
- `src/gateway/catalog.ts`：`DSH_WEBOPS_EXTERNAL_ALLOW` 未设置时默认按 `all` 处理，所有业务工具（含敏感工具 `webpage_execute/webpage_upload/webpage_download/webpage_debug`）默认对外部会话开放；显式设置该变量（如 `execute` 或空字符串）仍可收紧/关闭。`webpage_tools` 仍作为内部加载器不对外暴露；工具 safety 文案同步更新。
- 定向验证：`pnpm typecheck` 通过；`gateway.test.ts`、`v2-server.test.ts`、`v2-clients.test.ts` 共 34 用例通过；`pnpm build` 通过；未跑全量测试。静态目录重生成 schemaHash `bebdba90859dc6ad581fbe5162b7c904cfb8d42863e52c04ed6357114a775463`。
- 固定实例已部署并重启（启动脚本不含 `DSH_WEBOPS_EXTERNAL_ALLOW`，仅保留 `DSH_WEBOPS_GATEWAY=1`），当前在线 boot `8a68590c1e6fba6027ff0c3abe36ef71`、pid 37512、port 56020；真实外部会话 `/tools` 15 工具、warnings 为空，`webpage_execute` 调用成功返回 `{sum:42,items:[1,2,3]}`。证据 `.probes/default-open-check.json`；临时夹具已停止，脚本已删。

## 网页结果交付与主文档 HTTP 状态统一（2026-12-23，插件 0.2.36）

**本轮判据**

- 批量采集：9 批次目录/库存由一次 `webpage_execute` 脚本 `ops.fetch` + `map/filter` 去重提取精简 JSON（5 种共 391 件），不返回全页原文；结果折叠时带预览总数/已展示/剩余计数、`result_id` 与可直接执行的缓存查询回执，按回执 `result_id+code` 续读不得产生网页请求；MCP 纯文本与 structuredContent 两条路径一致，有损摘要必须带 `result_id+code/query_hint`，无 `result_id` 不静默截断。
- 主文档 HTTP 状态：L0 与 L1 统一分类，2xx 成功、403/503→`HTTP_ERROR`、429→`RATE_LIMITED`、302→最终状态；失败不保留整页错误正文，保留 `status/title/diagnostic/errorCode`，不误报成功；网络失败与无响应状态显式 `NETWORK_ERROR`/`status_unknown`；iframe 与子资源不污染主文档状态；同一标签前后导航不复用上一页状态。
- 挑战与暂停：目标页先观察挑战不当作成功；无人工挑战自解并收到 2xx 最终响应后成功并读取最新状态（响应仍非 2xx 时按 HTTP 错误返回，不误报成功）；持续挑战超时 `CHALLENGE_UNRESOLVED`；明确真人交互（含探测 `weak` 但标题/文案明确要求人机验证）立即 `CHALLENGE_UNRESOLVED` 且不自动交互；同源首探针挑战后其余同源页面在 L0/L1 均直接 `SITE_CHALLENGE_PAUSED` 且不访问，其他源继续；后台标签挑战自解与前台一致。
- 导航回执与引导：导航完成时 `webpage_navigate` 回执显示 `http_status`/`status_unknown`/`redirects`/`final_url`，会话返回网络错误时带 `navigation_error`，复用已有标签导航同样携带；导航失败保持既有 `BROWSER_NAVIGATION_FAILED` 错误契约，不伪造成功回执；工具描述与帮助引导先取目录、一次批量提取精简结果、折叠后按 `result_id+code` 查缓存，不重复访问页面。

**实现**

- `src/tool-browser/tools/execute-fold.ts`、`diagnostics.ts`、`src/peripheral/mcp.ts`：按字符预算生成字段预览及 `preview_total/preview_shown/preview_remaining`（数组、字符串与顶层对象折叠均带计数），折叠回执给出实际可复制的 `Query cached data: webpage_execute({ session_id, result_id, code })`；MCP `dataSummary` 汇总页面状态计数与编码查询示例，普通对象保留键值渲染并显示字段预览计数，无 `result_id` 时完整输出不静默截断。
- `src/browser/types.ts`、`navigation.ts`、`challenge-flow.ts`、`index.ts`：新增导航响应/重定向类型与状态分类；`observeChallenge` 复用统一挑战标题/文案判定并保留真人类型，`weak` 不再压制明确人机验证文案；`OriginFetchGate` 同源探针/暂停/放行，L0 与 L1 均接入；L0/L1 状态分类、诊断摘要、挑战处理、并发暂停与 `succeeded/failed/not_started/remaining` 列表；L0/L1 网络失败显式 `status_unknown`；`webpage_navigate` 复用标签路径携带导航状态。
- `src/browser-cdp/navigation-response.ts`、`provider.ts`、`provider-session.ts`、`src/browser-electron/host.cjs`：按主 frame 的 `Document` 跟踪响应与重定向链，忽略 iframe/子资源/取消请求，按 loaderId/mark 防复用上一页（含同 loaderId 旧响应），导航前清空旧状态，`performance` 兜底；后台标签 `backgroundThrottling:false`；L0 错误分类保留。
- `src/tool-browser/common-output.ts`、`tools/observation.ts`、`system-prompt.ts`、`gateway/types.ts`、`orchestrator/help.ts`：回执 schema/文本状态行与精简引导。
- 测试补充：`src/browser/fetch-status.test.ts`（18）、`src/browser-cdp/navigation-response.test.ts`（5）、`src/browser/challenge.test.ts`（5）、`src/tool-browser/common-output.test.ts`（3）；原有折叠/诊断/MCP/客户端/帮助回归同步更新；审查轮补充对象预览计数、`weak` 非标题人机文案、同 loaderId 旧响应不复用与 L0 同源暂停测试。

**验证命令**

- `pnpm exec tsc --noEmit` 通过。
- `pnpm exec vitest run`：112 passed / 3 skipped 文件，2044 passed / 21 skipped 用例。
- `pnpm check:tab-lease`：全部变异 caught，状态/随机探索 0 故障。
- `pnpm build` 通过；`schemaHash=cc18fa560a3cc70be0317d7e871371e24bfc947adfaedc5ca172aabaa229e747`，插件 0.2.36。

**真实固定实例验收（2026-12-23）**

- 固定实例 `portable-test`：最终部署审查修复后的 lib（排除 dev-only `fake-llm`，保留旧 hash chunk），重启后在线 boot `3b476beb7b7f499e5b83d915493b1217`、pid `11540`、port `64662`、provider `electron`；`D:\app\dsh` 默认实例未触碰。最终元数据与关键文件哈希见 `.probes/acceptance-instance.json`；下方主验收证据采集于前一代 boot `e94e760bee0c9a6b56d04a317510d2a3`，审查修复路径另有最终构建真实冒烟证据。
- MCP 主场景（`.probes/acceptance-mcp.json`）：真实 stdio MCP 客户端 5 次工具调用完成：`webpage_navigate` → `webpage_execute` 一次 `ops.fetch` 9 批次 JSON 库存，返回 5 种 SKU、总数 391、9 页全部成功且每页仅请求 1 次；`webpage_execute` 返回 400 行大结果折叠（`preview_total=400/preview_shown=21/preview_remaining=379`）并带可执行 `Query cached data: webpage_execute({ session_id: ..., result_id: ..., code: "data.slice(0, 10)" })`；按回执 `result_id+code` 续读得到前 5 行且夹具总请求增量为 0；关闭标签成功；纯文本 `content` 包含 391 结果与查询示例，`structuredContent.data.value` 保留完整结构化结果。`tools/list` 7 项，`webpage_execute` 描述含 `ops.fetch+map+filter` 引导。
- 真实 Electron 状态与挑战场景（`.probes/acceptance-fetch.json`，原始回执 `.probes/acceptance-fetch-receipt.json`）：L1 `403→HTTP_ERROR`、`429→RATE_LIMITED`、`503→HTTP_ERROR` 均返回诊断摘要且不保留整页正文；`302→200` 保留 `finalUrl`；同一 URL 首次 503、第二次 200 正确更新；`iframe-mixed` 主文档 200（夹具记录其 iframe 请求 403 与脚本请求 503 各一次，未污染主文档）；后台标签挑战页 1.2s JS 自解后 `tab_escalated` 成功，标题「自动放行库存」且正文含「挑战已自动通过」；持续挑战返回 `CHALLENGE_UNRESOLVED`，同源后续页面 `SITE_CHALLENGE_PAUSED` 且夹具计数为 0，`localhost` 其他源页面 200 且仅请求 1 次；人机验证页在探测 `weak` 时立即返回 `CHALLENGE_UNRESOLVED`（`human interaction`），未等待超时。
- 导航回执（`.probes/acceptance-navigate.json`，原始回执 `.probes/acceptance-nav-503-receipt.json`、`.probes/acceptance-nav-redirect-receipt.json`）：`open` 503 页面文本含 `http_status=503 Service Unavailable`；同一会话复用已有标签 `open` 重定向页面回执带 `http_status=200`、`final_url` 及 `redirects=302` 链——重定向链来自真实 Electron Network 事件跟踪器，而非仅 performance 兜底。
- 网络失败/状态未知（`.probes/acceptance-network.json`，原始回执 `.probes/acceptance-network-receipt.json`）：不可达端口 `http://127.0.0.1:1/unreachable` 的 L1 与 L0 均返回 `ok:false`、`errorCode:NETWORK_ERROR`、`status_unknown:true`、无 `status`、`retryable:true`。
- 审查修复真实冒烟（`.probes/review-fix-smoke.json`，原始回执 `.probes/review-fix-smoke-receipt.json`）：`transport:"auto"` 下 `127.0.0.1` 首探针挑战后同源 `/a/ok` 被 `SITE_CHALLENGE_PAUSED`，夹具统计 `/a/ok` 无请求；`localhost` 其他源 `/b/ok` 200 走 L0；`/weak` 返回 200 但明确人机文案立即 `CHALLENGE_UNRESOLVED (human interaction)`；同源健康路径 `/b/ok`、`/b/ok2` 均走 L0 成功且各请求 1 次（`/b/ok` 含前述其他源调用共 2 次）。
- 清理：本地 HTTP 夹具进程均已停止（端口 53221、50897 已关闭）；最终受控测试标签已 claim 后 close（avail=0）；审查轮临时脚本与 `.probes/check-hash.mts` 已按绝对路径核对删除，保留 `.probes/acceptance-*.json`、`acceptance-*-receipt.json` 与 `review-fix-smoke*.json` 证据；仅提交本任务文件，未切分支、未推送。

**未验项/边界**：本地确定性夹具模拟挑战页，不等同于真实第三方 Cloudflare/人机厂商页面的全部变体；未重复跑旧轮动态报价/遮挡等旧场景；本轮未重打发布包；此前记录中的 R1 内部附件截图目检、真实第三方 MCP 客户端等既有未验项保持不变。任务状态保持 `verifying`。
