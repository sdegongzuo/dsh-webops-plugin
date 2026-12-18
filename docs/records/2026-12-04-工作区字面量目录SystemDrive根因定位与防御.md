# 2026-12-04 工作区出现字面量目录「%SystemDrive%」：根因定位、复现与本仓库防御

状态：已结束（根因已实证并闭环复现；本仓库防御已落地并测过；上游白名单为遗留项）。

## 对象

- 实例：`D:\app\dsh\app\DeepSeek Harness.exe`（非便携，documents=`D:\app\dsh\data\documents`）。主进程 PID 36324（PPID 8296，启动后已退出）→ desktop-host PID 9960 → 浏览器宿主 PID 12708（`--user-data-dir=D:\app\dsh\data\browser`）。
- 症状目录：`D:\app\dsh\data\documents\deepseek-harness\default-workspace\%SystemDrive%`，创建于 2026-12-04 13:20:01，只含 `ProgramData\Microsoft\Windows\Caches\` 下 4 个 .db（`cversions.2.db` + 3 个 `{GUID}.2.ver0x0000000000000001.db`，Windows 属性系统缓存库）。开始排查时该目录已被用户删除，全盘搜索（`D:/app/dsh`、`D:/dsh-build/wt-*`、`portable-test`、本仓库、`C:/Users/yemaf` 三层）均无字面量目录。
- 上游实现 checkout：`D:\app\dsh\app\resources\dsh\`（只读）。

## 根因（实证）

### 1. 触发者：13:20:01 在 `run_code` 里直接 `execFileSync('pwsh')`

解压 `D:\app\dsh\home\sessions\--D-app-dsh-data-documents-deepseek-harness-default-workspace--\session-6bda9122-2296-4754-a02e-957b76f72c49\session.v4.jsonl.zstd`（标题「Computer Use 调用测试」，cwd=`default-workspace`），seq 187，13:20:01.532：

```json
{"name":"run_code","arguments":{"code":"const { execFileSync } = await import(\"node:child_process\");\nconst out = execFileSync(\"pwsh\", [\"-NoProfile\", \"-Command\", \"dotnet --version; $PSVersionTable.PSVersion.ToString()\"], { encoding: \"utf8\", timeout: 60000 }).trim();\ninspect(out);","description":"Check dotnet via pwsh environment"}}
```

未传 `cwd`/`env`：继承 run_code 执行体的 env 与 cwd（= 会话工作区）。回执 13:20:02.387 输出 `dotnet: not recognized` 与 `7.6.3`。同会话 seq 182（13:19:58）`execFileSync("where", …)` 两次 `INFO: Could not find files for the given pattern(s)`，与 PATH 缺失一致。

同时段另一个会话 `session-5b41bd03…`（「测试网页视频下载功能」）在 13:19:10–13:20:07 只调用了 `webpage_open`/`webpage_snapshot`，**没有**启动 yt-dlp（首次 yt-dlp 相关调用在 13:20:13 之后）；该会话 17 次 tool/call 中 0 次 ptc-dispatch。所以 yt-dlp 与浏览器宿主都不是触发者。

### 2. 为什么 pwsh 的 env 没有 SystemDrive：PTC 运行时白名单

- `@deepseek-ai/dsh-ptc-runtime-node/src/environment.ts:5`：`STARTUP_ENVIRONMENT_NAMES = new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','TEMP','TMP'])`；`process.js:7763` 在 `runNodeMain` 开头调用 `clearProgramEnvironment(processState)`，删掉其余全部变量。`index.js:1373` 启动 PTC 子进程时同样按该白名单把 `process.env` 其它键置 `undefined`。
- 本会话 run_code 执行体实测：`Object.keys(process.env).length === 0`，`process.env.SystemDrive === undefined`（连 6 个白名单键都为空）。
- 对照：`pwsh` 工具子进程（PID 25748，PPID 9960，经 `dsh-subprocess-local/lib/runner.js`，`execve(file, argv, request.env, …)`）env 83 个键，含 `SystemDrive=C:` —— 工具子进程走 desktop-host 环境，**不缺**。

### 3. 浏览器宿主链没有白名单，正常启动链含 SystemDrive（排除）

- `app.asar/lib/main.js:22908-22913`：`readDesktopLoginShellEnvironment` 在 `win32` 直接返回 `{ environment: base }`；`:17747-17748` desktop-host 以 `cwd: projectDir`、`env: desktopNodeEnvironment(..., environment)` 启动。本仓库 `bridge.ts resolveHostLaunch` 为 `{...process.env}`。
- WMI 启动实验（本仓库 `launchPortableProcess` 同路径）：`Invoke-CimMethod Win32_Process Create → cmd /c set` 输出 63 个变量，含 `SystemDrive=C:`、`ProgramData=C:\ProgramData`、`SystemRoot`、`windir`、`LOCALAPPDATA`、`USERPROFILE`（文件 `D:\Temp\dsh-wmi-env-5e04ad90.txt`）。→ 「WMI 启动丢 env」假设否定，启动脚本无需改。

### 4. 机制闭环复现（全部在 run_code 执行体内、env 为空的同一条件）

| 实验 | env | 结果 |
|---|---|---|
| `execFileSync('pwsh', ['-NoProfile','-Command', …])`，cwd=新建 scratch | 继承（空） | 输出 `SystemDrive=[] ProgramData=[]`；**创建** `scratch\%SystemDrive%\ProgramData\Microsoft\Windows\Caches\`，4 个 .db 与用户工作区完全一致 |
| 同上，显式 env 只给 PTC 6 键（PATH 指向 pwsh 目录） | 6 键 | **创建** `%SystemDrive%`（`D:\Temp\dsh-sysdrv-pwsh-ctl3-stripped-…`） |
| 同上，6 键 + `SystemDrive=C:` + `ProgramData=C:\ProgramData` | 8 键 | **不创建**（`…-control-…`） |
| yt-dlp（`D:\app\yt-dlp\yt-dlp.exe` 2026.11.23）`--version`、`--skip-download` 真实 YouTube 探测 | 去 SystemDrive/ProgramData；仅 6 键 | 均 status 0，scratch 为空 → 本机 yt-dlp **不是**触发者 |
| 真实 Electron 浏览器宿主（`DSH_BROWSER_ELECTRON_HOST=` 已安装 host.cjs，cwd=scratch，去 SystemDrive/ProgramData，TCP 握手 `list` 成功） | 继承 | 不创建 |
| Electron 自身 `dialog.showOpenDialog` 探针 | — | 打包 exe 忽略 argv 脚本，探针未执行，**未验** |

机制：注册表多处路径写作 `%SystemDrive%\ProgramData\Microsoft\Windows\Caches\…`，变量缺失时 `ExpandEnvironmentStrings` 不展开，Win32 把 `%SystemDrive%\…` 当相对路径落到 cwd；PowerShell 启动期（模块分析/WinRT）触碰属性系统缓存库即落盘。

## 本仓库改动（防御，不是根因修复）

| 文件 | 改动 |
|---|---|
| `src/browser-electron/child-environment.cjs`（新） | `completeChildEnvironment(env, {platform})`：Windows 下补 SystemRoot/windir（互相回落，缺则 `C:\Windows`）、SystemDrive（由 SystemRoot 取盘符）、ProgramData（`SystemDrive\ProgramData`）；非空已有值不覆盖，空串按缺失且**写回原键名**（不新增大小写变体）；非 Windows 原样返回 |
| `src/browser-electron/video-download-runner.cjs` | `startChild` 的 env 先经 helper 再 spawn；TEMP→workspace 语义保留 |
| `src/browser-electron/bridge.ts` | `resolveHostLaunch` 在删 `ELECTRON_RUN_AS_NODE` 后经 helper 补全（CJS 用 `createRequire` 加载，类型在本地声明不开 allowJs） |
| `scripts/copy-assets.mjs` | 登记 `child-environment.cjs`（漏搬 = 打包态 require 失败；`index.test.ts` 的资产清单断言守住） |
| `scripts/portable-launcher.mjs:38` | `process.env.SystemRoot` 补 `?? 'C:\\Windows'` 回落，与 `local-multi-instance-lib` 的 `systemExe` 对齐 |
| 测试 | 新增 `child-environment.test.ts`（6 用例：空/6 键补全、windir/SystemRoot 互推、已有不覆盖、空串写回原键名、非 Windows、接线断言）；`index.test.ts` 新增 `resolveHostLaunch` env 用例 |

`video-download-runner.cjs:650` 的 `taskkill` 用 `process.env.SystemRoot` 拼路径（白名单内总存在，缺则 spawn 报错回退 `child.kill()`），未改。

## 同类问题清单（spawn 点 env 构造方式）

与 spawn-auditor（task-2）结论一致：本仓库 src/scripts/patch 内**没有**白名单裁剪，全部 `{...process.env}` 原样继承或未指定 env；唯一裁剪在上游 PTC 运行时。

| 位置 | 启动什么 | env 构造 | 处置 |
|---|---|---|---|
| `src/browser-electron/video-download-runner.cjs:100` startChild | yt-dlp/ffmpeg（Python 系 exe，cwd=暂存目录） | `{...process.env}` + TEMP 覆盖 | **已应用 helper** |
| `src/browser-electron/bridge.ts:126` resolveHostLaunch | Electron 浏览器宿主 | `{...process.env}` | **已应用 helper** |
| `scripts/verify-portable.mjs:682` | 无头外部 Chrome（CLI 脚本） | 未指定 env（继承脚本进程） | 不改：脚本只从独立终端/CI 运行，不经 PTC |
| `scripts/dev-desktop.mjs:214` | 开发态 Electron | `{...process.env}` 组装 DSH_* | 不改：CLI 脚本 |
| `scripts/probe-host-launch.mjs:173`、`probe-input-swallow.mjs:34`、`run-packaged-host.mjs:189` | 探针/宿主 | 继承或 `{...process.env}` | 不改：诊断脚本 |
| `scripts/portable-process.mjs:61` | WMI 创建桌面进程 | 不传 env（WMI 用父环境，实测含 SystemDrive） | 不改 |
| `video-download-runner.cjs:650` | taskkill | 未指定 env | 不改（白名单内） |

## 测试与检查

- `pnpm exec vitest run src/browser-electron` → 9 文件 149 用例通过。
- `pnpm exec vitest run`（全量）→ 56 文件通过、1 跳过；1466 用例通过、10 跳过。
- `pnpm typecheck`（`tsc --noEmit`）→ 无输出通过。本仓库无 lint 脚本。
- 未验：打包态（未重新打包安装）；`verify-portable` 未跑。开发中一次失败：`resolveHostLaunch` 用例按 `environment.SystemRoot` 取值为 undefined —— Windows 上 `process.env` 键名以实际存储大小写为准（`SYSTEMROOT`），改为不区分大小写取值；由此发现 helper 对「已有键但空串」会新增大小写变体，已改为写回原键名并加用例。

## 打包态验收（2026-12-04 15:31–15:40，固定测试实例）

- **构建与安装**：`tsdown --no-clean --out-dir D:\dsh-build\build-sysdrv-defense` + `copy-assets`，产物 14 个资产齐全（含 `child-environment.cjs` 3642 字节）。覆盖安装到 `D:\dsh-build\portable-test\home\profiles\desktop\node_modules\dsh-webops-plugin\lib\`。首装失误一次：误把产物拷到插件根目录（exports 指向 `./lib/`，运行时仍会加载旧文件），已纠正层级并清理误拷文件。
- **宿主启动（关键回归点）**：实例重启后浏览器宿主 PID 47732 于 15:31:10 由新代码启动，`bridge.ts` 经 `createRequire` 加载 `child-environment.cjs` 的链路在打包态工作正常，`webpage_open`/快照全链路可用。
- **真实对话回执**（CDP 连渲染页 `dsh-app://app/`，短会话「打开本地网页并截取快照」）：
  - 第 1 条（15:36，夹具未起）：`webpage_open` 报 `net::ERR_CONNECTION_REFUSED`，模型另用工具查证端口未监听后如实回报 —— 工具链路通，夹具问题。
  - 第 2 条（15:40，夹具 9788 起后）：网页打开成功，回执标题「离线夹具页 · 交付测试」、H1/说明/4 链接/按钮文案与夹具一致，用时 17 秒。
- **工作区核查**：验收前后全树搜索 `portable-test`（深度 8）均无 `%SystemDrive%` 字面量目录；期间模型在 `run_code` 里跑过 pwsh（走工具子进程，env 经 desktop-host），未复现。
- **驱动踩坑补充**（打包态对话驱动 §5 可参考）：`execCommand('insertText')` 全选替换后**须等两帧再读回**（`requestAnimationFrame` × 2），立即读是 React 状态未落 DOM 的旧值，会误判「注入不一致」而重复追加。
- 停启记录：正常退出经 `graceful-stop-dsh-instance.py --end-session` 完成（清 `DSH_HOME` 以独立终端身份运行）；启动用 `portable-dev.mjs launch --cdp 9333`（同样清 `DSH_HOME`）。一次因 PTC VM 子进程（`--experimental-vm-modules`）命令行不含 `CHILD_MARKERS` 被误判为第二个主进程而拒关，改按精确 PID `taskkill /T /F`（沿用 2026-10-10 验收记录的先例）。

## 临时文件与清理

本轮**未删除任何文件**。新建的临时目录/文件（用户可手动删）：

- `D:\Temp\dsh-sysdrv-*`（scratch：`-mx8mf3n0`、`-probe-*`、`-min-*`、`-ff-*`、`-host-*`、`-real-*`、`-dlg-*`、`-pwsh-mx8msanh`、`-pwsh-ctl3-stripped-*`、`-pwsh-ctl3-control-*`、`-pwsh-ctl2-*`、`-sessions/`（解压的 17 个会话 jsonl））
- `D:\Temp\dsh-sysdrv-*.cjs` / `.ps1`（探针脚本）、`D:\Temp\dsh-sysdrv-dlg\`、`D:\Temp\dsh-wmi-env-5e04ad90.txt`、`D:\Temp\nodeopt-*`
- 本仓库工作区下 `.ptc-sysdrv-probe-mx8mli69\`、`.ptc-sysdrv-probe2-mx8mls9j\`（run_code cwd 在此）

PowerShell（用户自行执行）：

```powershell
Remove-Item -LiteralPath 'D:\Temp\dsh-sysdrv-sessions' -Recurse
Remove-Item -LiteralPath 'D:\Temp\dsh-sysdrv-dlg' -Recurse
Remove-Item -LiteralPath 'D:\dev\cli\dsh-webops-plugin\.ptc-sysdrv-probe-mx8mli69' -Recurse
Remove-Item -LiteralPath 'D:\dev\cli\dsh-webops-plugin\.ptc-sysdrv-probe2-mx8mls9j' -Recurse
```

其余 `D:\Temp\dsh-sysdrv-*`、`D:\Temp\nodeopt-*`、`D:\Temp\dsh-wmi-env-5e04ad90.txt` 为零散小文件，按名字逐个核对后删除。

## 后续入口

- 上游白名单与 run_code 直接 spawn 的后续见 [已关闭](../遗留/已关闭.md#systemdrive)。打包态复验见 [待验收](../遗留/待验收.md#真实回执)。
- 用户工作区的 `%SystemDrive%` 目录已由用户删除；若再次出现，先查该会话日志里 `run_code` 内是否直接 `execFileSync`/`spawn` 了 pwsh/Electron/Python 工具。
