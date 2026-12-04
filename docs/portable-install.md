# dsh-webops-plugin 独立插件包 · 安装说明

便携版 = **已经编译好的插件目录**。解压即可用，不需要 Node 工具链，也不需要
DeepSeek Harness 的源码 checkout。

## 一、更新已有插件（DSH 本体不变时）

下载 `dsh-webops-plugin-v<版本>.zip`，完全退出 DSH 后，将包内文件合并覆盖到**已安装的插件目录**，再重新启动 DSH。这个 ZIP 根目录就是插件内容，不要直接解压到便携版根目录。

便携版默认插件目录为 `<便携目录>\home\profiles\desktop\node_modules\dsh-webops-plugin`；自定义 DSH_HOME 或 profile 时，以实际加载的插件目录为准。通过 `dsh plugin add` 安装的用户覆盖当初登记的源目录。

覆盖后核对插件目录 `package.json` 的 version，再启动检查网页工具是否能实际调用。保留旧 chunk，无需清理；用户会话、设置及 profile 的 `package.json` 不在覆盖范围内。

**profile 登记（0.2.29 起）**：桌面端的「安装插件」动作（`install_bundle`）实际是 profile 目录里的 `pnpm add`，会全量解析 profile 的 `dependencies`。本插件是本地构建产物、不在 npm registry 上，所以出厂 profile 用 `file:` 相对路径指向包内不可变 tarball：

```json
"dependencies": {
  "dsh-webops-plugin": "file:../../../vendor/dsh-webops-plugin-0.2.29.tgz"
}
```

三步做完才算升级完成：

1. **放 tgz**：从 Release 页面下载 `dsh-webops-plugin-<版本>.tgz`，放到 `<便携目录>\vendor\`。**tgz 不在插件 ZIP 里**，要单独下载；完整便携包已自带，用 ZIP 升级的必须手动放。
2. **改登记**：编辑 `home\profiles\desktop\package.json`，只改 `dependencies` 里 `dsh-webops-plugin` **这一个键**（上面的示例是 0.2.29 的完整写法，把版本号换成 `vendor\` 下实际那个文件名）。**不要整块替换 `dependencies`** —— 那会连带抹掉你自己装过的其它插件。改之前先把这份 `package.json` 复制一份备份，改错了直接覆盖回来即可。
3. **重启**：改完关掉再开 DSH，核对插件目录 `package.json` 的 version。

要点：

- 路径相对 `home/profiles/desktop/`，指向便携包根 `vendor\` 里的 tgz，整个目录搬到别的盘也不失链；
- 这个 tgz 是插件管理器解析本插件的**事实来源，不要删**。只覆盖 `node_modules\` 只影响本次启动；下次 `install_bundle` 仍按 tgz 重新解析，tgz 和登记没同步就会被旧版覆盖回去；
- 若你的登记还是精确版本号（如 `"0.2.28"`），请在安装其它插件前改成上面的写法 —— 否则每次 `install_bundle` 都会因本插件不在 registry 而上抛 404；
- 发新版时换掉这个 tgz（文件名带版本号，登记也要同步改），后续重装会从新 tgz 复制文件；同一版本号不要重打 tgz。

本包包含完整插件运行时，不依赖上一版插件文件。DSH 与插件分别发版；DSH 本体不变且接口兼容时，只需更新插件。需要新宿主接口的版本应在 Release 说明列出兼容要求，旧 DSH 不自动获得新接口。

## 二、首次安装：解压

解压到任意位置，路径里**不要有中文或空格**（Windows 上 dsh 的 profile 依赖解析对
非 ASCII 路径不友好）。例如：

```
D:\tools\dsh-webops-plugin\
```

目录结构：

```
dsh-webops-plugin/
  lib/                 编译产物（host 四面 + 客户端 bundle + Electron 窗口宿主）
  cordis.patch.yml     bundle 配置层：把五行插进目标 profile
  package.json         声明 exports / dsh.bundle.patch / dsh.client
  INSTALL.md           本文件
  README.md
  LICENSE
```

## 三、装进 profile

```bat
dsh plugin --profile <你的 profile 名> add D:\tools\dsh-webops-plugin
```

`<profile>` 不存在时 dsh 会自动初始化。

> **注意**：`add` 之后不要再移动或删除这个目录 —— dsh 是把它 link 进 profile 的。

## 四、验证

```bat
dsh --profile <你的 profile 名> --dump-config
```

在输出里找到这一段，五行齐全即为装好：

```
# == dsh-webops-plugin
- dsh-webops-plugin/browser
- dsh-webops-plugin/browser-cdp
- dsh-webops-plugin/browser-electron
- dsh-webops-plugin/tool-browser
- dsh-webops-plugin
```

打开 `DSH_BROWSER_PLUGIN_DEBUG=1` 启动，能看到加载诊断：

```
[dsh-webops-plugin] root: client row registered
[dsh-webops-plugin] browser-cdp: endpoint=http://127.0.0.1:9333
[dsh-webops-plugin] browser-electron: enabled=true
[dsh-webops-plugin] webpage-tools: registered webpage_open, webpage_navigate, webpage_snapshot, webpage_screenshot, ...（共 16 个，前缀统一 `webpage_`）
```

## 五、选 provider

| provider | 环境变量 | 开的是什么 |
|---|---|---|
| `electron` | `DSH_BROWSER_PROVIDER=electron` | 桌面端自己的 `BrowserWindow` |
| `cdp` | `DSH_CDP_ENDPOINT=http://127.0.0.1:9333` | 你**自己开的**外部 Chrome 的标签页。⚠️ **出货默认关闭**（`cordis.patch.yml` 里 `browser-cdp: disabled: true`）：桌面端用 `electron` 就够，不装它。要连外部 Chrome，在插件页把 `browser-cdp` 那行开关打开（profile 层覆盖默认值） |

用 `cdp` 前必须先起一个带调试端口的 Chrome，**且必须用独立的 user-data-dir**，
否则它会复用你日常那个实例，而那个实例不会开调试端口：

```bat
"C:\Program Files\Google\Chrome\Application\chrome.exe" ^
  --remote-debugging-port=9333 --user-data-dir="%TEMP%\dsh-cdp-profile"
```

端口**别用 9222**：dsh 桌面端开发态的 Electron renderer 调试端口占着它，插件会连上
那个 Electron 而不是 Chrome，`/json/new` 必然失败。

### 网页登录态与数据保留

使用默认 `electron` provider 时，在 DSH 网页窗口中登录一次，后续访问同一网站通常可以复用登录态。各标签使用浏览器宿主的默认 session，没有按对话分隔 Cookie；换对话不等于切换网站账号，标签的操作归属仍按占用规则控制。关闭标签本身不会主动清除已保存的登录数据。

当前便携桌面壳将浏览器数据保存到 `<便携包根目录>\data\browser`。切换到使用该目录的新版本后，旧目录 `<便携包根目录>\data\temp\dsh-browser-electron-host` 不会自动导入，旧登录态不会自动带入，需在新网页窗口重新登录。旧目录保留原样，不会复制、清空或删除；若需回看或自行迁移，两个目录都包含敏感登录数据，不要当作普通缓存清理。

网页宿主通过独立 Electron `userData` 保存 Cookie、localStorage 与站点数据。关闭标签不会清除它们；便携实例内所有标签和对话共享同一浏览器 profile，切换对话不会切换账号。不同便携包各自使用包内目录，彼此不共享，也不会自动导入日常 Chrome、Edge 或 DSH 主界面的登录信息。运行时目录规则见[便携数据归属](打包机制参考.md#便携数据归属)。

升级便携桌面壳时保留原有 `home` 和 `data`。开发态 script 模式默认把浏览器数据放在当前 `DSH_HOME\data\browser`；显式设置 `DSH_BROWSER_USER_DATA_DIR` 时使用该位置。开发态旧版本曾回退到系统 temp，新目录不会自动带入旧 profile 的登录态。实现区别见[架构与实现](架构与实现.md#开发态-vs-便携版app-模式)。

登录数据保留不代表账号永久在线：网站可以让 Cookie 到期、撤销会话，或因退出账号、改密码、风控要求重新登录。清理或更换浏览器数据目录也会影响复用。数据目录包含敏感登录凭据，备份时应限制访问，不要当作普通测试产物公开分享，也不要承诺跨机器复制后仍可登录。

使用外部 `cdp` provider 时，登录态取决于连接的 Chrome profile；沿用同一 profile 才有机会复用，保留期限同样由网站和浏览器决定。

2026-10-16 已用真实 Electron 宿主和 localhost 页面验证关标签后 localStorage、持久 Cookie 与 session Cookie 保留，并验证正常退出、重启后 localStorage 和持久 Cookie 读回；session Cookie 是否跨重启保留由 Chromium 策略决定。真实网站账号、验证码、多因素登录和已安装版升级续用尚未验收，不能据此保证网站会话不会到期或要求重新登录。

### 下载网页视频

首次下载时，如果工具未配置，下载弹窗会打开「下载配置」。可从里面打开 [yt-dlp 下载页](https://github.com/yt-dlp/yt-dlp/releases) 和 [FFmpeg 下载页](https://ffmpeg.org/download.html)。选择已安装的 yt-dlp、FFmpeg 和 FFprobe 可执行文件，以及 D 盘上的可写暂存目录。FFmpeg 和 FFprobe 须放在同一目录。YouTube 提示需要 JavaScript 运行时时，可用「浏览」选择本机 Node.js。点「保存并继续」后回到当前视频的确认卡。以后可从下载弹窗右上角的「下载配置」更改。

面板配置随当前浏览器资料保存。环境变量优先，面板配置覆盖同名的 `.env.local` 设置。也可以手工配置，将完整便携包根目录的 `.env.local.example` 复制为 `.env.local` 后填写绝对路径。开发态在仓库根目录的 `.env.local` 配置相同的键。兼容运行时的示例为 `DSH_YTDLP_JS_RUNTIME=node:D:/tools/node/node.exe`。

在桌面网页窗口打开 YouTube 播放页或 X 视频帖子，点击「下载视频」。右上方弹窗显示识别到的标题、时长、清晰度、格式和保存位置。站点提供足够信息时还会显示文件大小或估算值。有多个视频时先选一个，等待对应信息更新，再点「确认下载」。

在 X 滚动到另一条视频后，可以重新点「下载视频」识别当前视口里的目标。确认时也会复核目标。如果当前视频已切换，弹窗会更新确认信息。确认卡上的来源帖子使用本次选中视频的实际归属地址，可以打开对应帖子。点保存位置旁的「更改」可选择目录，当前浏览器配置会记住这次选择。保存失败且 D 盘仍有完整文件时，可以换一个目录再保存，这一步只复制已下载的文件。下载完成后会记住这条记录。再次下载同一视频时，可以打开已有文件，或明确重新下载。文件被移走后，确认卡会说明原先的文件已不在保存位置。

地址栏右侧的下载图标可以随时打开弹窗。音视频分开提供时，下载器在可识别两条轨道的情况下并行传输，完成后合并成一个文件。列表显示进度、速率和可计算的剩余时间。下载完成后可直接打开视频或所在文件夹。首次使用默认保存到系统下载目录。

遇到需要登录的内容时，下载器独立判断能否访问，浏览器登录态留在网页窗口。下载未完成时，如需检查中间文件，查看配置的 D 盘暂存目录。

### 自动电脑操作（Windows x64）

1. 从同一版本的发布页下载 `dsh-cua-windows-helper-v<版本>-win-x64.zip`，完整解压到独立目录，例如 `D:\tools\dsh-cua\0.2.34`。保留 EXE 旁边的运行时文件。使用时无需安装 .NET SDK。
2. 退出目标桌面实例，在包根目录下打开 `home/profiles/desktop/cordis.patch.yml`，加入下方配置。已有 `id: cua-windows` 条目时，在其 `config` 下设置 `helperPath` 并保留现有字段。

```yaml
- id: cua-windows
  name: '@deepseek-ai/dsh-cua-windows'
  config:
    agentPreset: ptc
    helperPath: 'D:/tools/dsh-cua/0.2.34/dsh-cua-windows.exe'
```

3. 将示例替换成实际 EXE 的绝对路径。重开桌面客户端，在「插件 → 实验性插件 → 更多」中启用「自动电脑操作」，打开详情确认「Windows 自动电脑操作后端」为「运行中」。同机其他实例可填同一个路径。

## 六、卸载

```bat
dsh plugin --profile <你的 profile 名> remove dsh-webops-plugin
```
