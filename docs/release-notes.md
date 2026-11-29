## dsh-webops-plugin __TAG__ · DSH 本体升到 0.2.3-alpha.3，随包插件跟进

**本版是整包替换级升级：内置 DSH 从 `0.2.3-alpha.2` 换到 `0.2.3-alpha.3`（上游 `841f76d3c51966375ebed9b25512ebce4ac02079`，即 `master` 与最新 tag）。** 桌面补丁按新基线重基、`runtime-lock/pnpm-lock.yaml` 全量重新生成，插件版本 0.2.31 → **0.2.32**。

### 本体变更要点

上游这一跳跨 1,150 个提交（5,092 个文件，+223,197 / −26,860，不含锁文件与文档）。对我们有实际影响的是三条：

| 变更 | 对本插件的影响 |
| --- | --- |
| **客户端运行时升到 React 19** | `react` 18.2 → **19.3.1**、`@types/react` 18.3 → **19.3.3**；`tsdown` 的客户端外部化清单无需改动（上游 `PLATFORM_MODULES` 仍是 `react` / `react/jsx-runtime` / `react-dom` / `react-dom/client`） |
| **工具注册表改为「根注册表」模型** | `ctx.tools.get()` 在没有根注册表时**抛** `TOOL_REGISTRY_UNAVAILABLE`（原为静默返回 `undefined`）。本插件每轮组装系统提示词都要调它，抛错会把整段 `tool:browser` 打掉 —— 已改为**留痕降级**：按「工具不可见」处理，每对话只警示一次 |
| **客户端包改为 `immediately` 动态包** | `@deepseek-ai/dsh-client-ui-slots` / `-primitives` / `-dockkit` 的包根在 Node 里只剩空 `apply`，类型入口是 `<包名>/client`。本插件的类型引用已全部改到这层子路径 |

`cordis` 4.2.0-alpha.1 → **4.2.0-alpha.2**、`schemastery` 3.20.0-alpha.1 → **3.20.0-alpha.2**，均跟随上游 vendor 实际版本。

上游另有一批包改名（`dsh-tool-office` → `dsh-tool-document`，工具名 `office_*` → `document_*`），**打包链不受影响**（上游仍 `import { selectOfficeEngine }`、仍找 `@deepseek-ai/libreoffice-kit-<engine>`），本仓脚本与路径判据照旧；只是验收记录里以后要按新工具名记。

### 桌面补丁与运行时锁

- **桌面补丁**：按 alpha.3 重基，仍是 **39 文件**。重基时只有两处冲突 —— `apps/desktop/src/main.ts` 上游新增了 `frameReceiverPath`（已与运行时外置、`nativeRoot` 并列保留），`PermissionRow.tsx` 上游改用 `/client` 子路径（三方合并取上游写法并保留我们的 `AUTO_REVIEW_PRESET` / `confirming`）。**规范化比对（忽略 hunk 偏移与 blob 哈希）与旧补丁 0 差异**，即补丁内容本身没有实质变化。
- **运行时锁**：1,157,618 字节、5,208 处 `0.2.3-alpha.3`、纯 LF。包集从 341 → **359** 个：新增 21 个（`dsh-client-script-realm`、`dsh-client-ui-{connectors,dockkit,office-frame-forwarding,primitives,read-aloud,responsive,slots}` 等），移除 3 个（`dsh-tool-executor-native`、`-ptc`、`dsh-tool-office`，后者的能力并入 `dsh-tool-document`）。旧的 alpha.2 锁命中数 4,985 → **0**。

> 上游 24 小时发布窗口的顾虑经实测不成立：alpha.3 各包 `2026-11-28T12:08–12:35Z` 发布，锁在本地 `2026-11-29 20:04` 解析成功，没有触发 `minimumReleaseAge` 拦截，也没有做任何策略放宽。

### 随包插件

| 插件 | 上一版 | 本版 |
| --- | --- | --- |
| `dsh-context` | 0.87.2 | **0.88.0** |
| `dsh-connect-workbuddy` | 5.32.2 | **5.34.3** |
| `dsh-better-sidebar` | 0.33.0 | 0.33.0（未变） |
| `dsh-coding-subscription-oauth` | 0.8.8 | 0.8.8（未变） |

两个新 tgz 的 sha512 与 registry `dist.integrity` 逐字节一致，旧 tgz 继续留在 `vendor/plugins/` 里作为回归夹具。

- `dsh-context` 0.88.0 在 alpha.3 下无新的宿主适配要求。
- `dsh-connect-workbuddy` 5.34.3 的四处「300K 上下文档」UI 补丁判据逐条命中且各只命中一次（宿主 bundle 换了文件名 `host-heartbeat-CrEzSc1a.js`，由正则定位）。`@earendil-works/pi-ai` 仍是 `1.3.0`，隔离运行时锁不重建。
- `dsh-better-sidebar` 0.34.0-alpha.1 **没有**跟进：它只在 `alpha` dist-tag 上、cordis peer 是 `^4.2.0-alpha.1`、栅栏有功能退化，0.33.0 在 alpha.3 下无需补丁即可用。

### 已知限制（本版未修）

`dsh-coding-subscription-oauth@0.8.8` 的**客户端半边**（设置页「账户与模型」卡片）在 0.2.3 线上无法激活：

```
web boot: warning: 1 entry did not activate
dsh-coding-subscription-oauth: failed: Error: cannot get property "root" without inject
```

它的 host 半边靠 `dsh-0.2.3-compat-v1` 补丁活着（`ctx.root` 改走 `Symbol.for("cordis.root")`），但 `lib/client.js` 里另有一处 `e.root ?? e` 没有兜底。**这不是本版引入的回归** —— 在 0.2.31 的 alpha.2 实例上复现结果完全相同，从 alpha.2 起就一直如此。设置页显示为「插件管理」里一条失败记录，不影响 Grok/GPT 等路由的后端能力与账号登录，只是那张卡看不到。

### 版本对照

| | 上一版 0.2.31 | 本版 __VERSION__ |
| --- | --- | --- |
| 内置 DSH | 0.2.3-alpha.2 | **0.2.3-alpha.3** |
| 桌面补丁 | 39 文件 | 39 文件（重基，内容无实质变化） |
| `runtime-lock` | alpha.2 基线 | **重新生成**（359 包） |
| `dsh-webops-plugin` | 0.2.31 | **__VERSION__** |
| `dsh-context` | 0.87.2 | **0.88.0** |
| `dsh-better-sidebar` | 0.33.0 | 0.33.0（未变） |
| `dsh-connect-workbuddy` | 5.32.2 | **5.34.3** |
| `dsh-coding-subscription-oauth` | 0.8.8 | 0.8.8（未变） |
| `react` / `@types/react` | 18.2.0 / 18.3.31 | **19.3.1 / 19.3.3** |
| `cordis` / `schemastery` | 4.2.0-alpha.1 / 3.20.0-alpha.1 | **4.2.0-alpha.2 / 3.20.0-alpha.2** |

### 登记机制（自 0.2.29 起）

- **出厂 profile 登记**：`home/profiles/desktop/package.json` 里本插件一项是 `"file:../../../vendor/__PLUGIN_TGZ__"`；第三方随包插件仍在 npm 上，保持精确版本登记。
- **包内携带**：便携包根 `vendor\__PLUGIN_TGZ__`（不可变 tarball）。profile 里那条相对路径就是指向它，**这个文件不要删**。
- 为什么不用精确版本号：宿主的「安装插件」就是 profile 目录里的 `pnpm add <spec>`，会全量解析 `dependencies`；本插件从未发布到 npm registry，写精确版本会让任何一次安装其它插件都 404。

### 升级须知

- **本版必须换整包**：内置 DSH 本体变了，插件 peer 精确指向 `^0.2.3-alpha.3`，独立插件包覆盖到旧宿主上不会被接受。已有会话、凭据请先备份。
- **tgz 不在独立插件 ZIP 里**：它是 Release 的独立附件，要单独下载。只下 ZIP 的用户请先下载 `__PLUGIN_TGZ__` 放到包根 `vendor\`。
- **会话库格式变了**：alpha.3 把 SQLite 会话存储改成每事件一行，首次打开时**自动升级且不可逆**（早期版本无法再打开升级后的库）。升级前请把整个 `home\` 备份一份，别指望用旧版回退读同一个库。
- 完整便携包会替换 `home` 的出厂内容；已有会话、凭据请先备份。

### 更新已有安装

完全退出 DSH，按需选择：

1. **换整包（本版唯一推荐）**：备份现有 `home\`（会话 / 设置 / 凭据都在里面）→ 下载 `__PORTABLE_ZIP__` 解压到新目录 → 把备份的 `home\`、`data\` 拷进新包根目录（目录契约不变）→ 启动。
2. **只换插件**：仅适用于宿主已经是 `__DSH_VERSION__` 的安装。把包里 `home\profiles\desktop\node_modules\` 下的 `dsh-context`、`dsh-connect-workbuddy` 两个目录覆盖到现有安装的同名位置，同时更新 `home\profiles\desktop\package.json` 里对应的两个版本号与 `dsh-webops-plugin` 的 tgz 名。
3. 启动后核对设置页「通用设置 → 版本与更新」显示的当前版本是 `__DSH_VERSION__`，并实际用一次侧边栏与网页工具。

独立插件 ZIP 仍然提供，但**只适用于宿主已经是 `__DSH_VERSION__` 的安装**：完全退出 DSH，把包内文件覆盖到 `home/profiles/desktop/node_modules/dsh-webops-plugin/`（包根目录是插件内容，不能直接解压到便携版根目录），重启后核对 `package.json` 的 version。它**不能单独完成升级**。

首次安装下载 `__PORTABLE_ZIP__`，解压后双击启动.cmd；内置本次插件、dsh-context、dsh-better-sidebar、dsh-connect-workbuddy 与 dsh-coding-subscription-oauth 五个插件。DSH 本体版本为 __DSH_VERSION__，插件版本为 __VERSION__。公开包不含任何模型 provider 与 API Key，也不含凭据或会话数据。

每次发布都提供完整便携包；插件包只用于 peer 匹配的同宿主更新。其他宿主版本的兼容性以实测为准。

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| __PLUGIN_TGZ__ | __PLUGIN_TGZ_KB__ KB | __PLUGIN_TGZ_SHA__ |
| __PLUGIN_ZIP__ | __PLUGIN_KB__ KB | __PLUGIN_SHA__ |
| __PORTABLE_ZIP__ | __PORTABLE_KB__ KB | __PORTABLE_SHA__ |
