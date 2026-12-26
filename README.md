# dsh-webops-plugin

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供网页操作与调试：独立浏览器窗口、多标签、可访问性快照、ref 操作、控制台与网络采集，以及人工接管。

插件在自己的仓库维护，通过 cordis.patch.yml 接入 profile。桌面端默认使用 Electron provider；外部 Chrome 使用 CDP provider，出厂配置默认关闭，启用方式见安装说明。

![桌面端浏览器面板](docs/desktop-dock.png)

## 安装与更新

从 [GitHub Releases](https://github.com/sdegongzuo/dsh-webops-plugin/releases) 按使用方式选择产物：

| 使用方式 | 产物 | 操作 |
|---|---|---|
| 首次使用桌面端 | dsh-webops-desktop-v&lt;插件发布版本&gt;-win-x64-portable.zip | 解压后双击包根目录的 `DeepSeek Harness.exe` |
| 更新已有插件 | dsh-webops-plugin-v&lt;版本&gt;.zip + dsh-webops-plugin-&lt;版本&gt;.tgz | 覆盖插件目录、把 tgz 放进 `vendor\`、改 profile 登记、再重启 |
| 已有自己的 dsh | dsh-webops-plugin-v&lt;版本&gt;.zip | 按 [插件安装说明](docs/portable-install.md) 装入 profile |

每次发布提供插件 tarball、独立插件包与完整便携包三件产物。**更新插件不能只换插件目录**：tgz 是 profile `file:` 登记的事实来源，还要把它放到便携包根 `vendor\` 并同步 `home\profiles\desktop\package.json`（做法见 [插件安装说明](docs/portable-install.md)），否则下次在桌面端安装其它插件会 404。完整包内置 WebOps、Context、Better Sidebar、WorkBuddy 连接与 Grok 订阅五个插件，release-manifest.json 分别记录插件和 DSH 本体版本。下载后核对 SHA256；插件版本取插件目录中的 package.json。

## 工具与权限

当前对外暴露收拢后的 7 个工具（与 `src/gateway/static-catalog.ts` 一致，变更后运行 `node --import tsx scripts/generate-gateway-catalog.ts` 同步）：

| 工具 | 用途 |
|---|---|
| webpage_navigate | 省略 `session_id` 新开/复用受控标签（`new_tab=true` 保留原标签），或传 `session_id` + `url` / `history` 导航；支持 `observe`、`view="content"`、`section`、`query` 同调用取首屏或检索缓存 |
| webpage_snapshot | 只读观察与检索：默认首屏大纲预览、区域快照（`region`）、正文视图（`view="content"`）、缓存续读（`read`）、缓存检索（`query`）、元素检查（`inspect_ref`）与等待条件（`wait`） |
| webpage_interact | 统一页面交互：鼠标（click/hover/drag/hold/scroll）、输入/键盘（fill/select/press/compose）、触摸（tap/long_press/swipe）；支持 `steps` 顺序批处理（1–5 步）及按需附带观察（`observe`/`wait_text`/`region_ref`） |
| webpage_execute | `mode="script"` 在 Worker 中用 `ops.fetch`（`Promise.all` 并发）批量跨 URL 采集并返回精简 JSON；`mode="page"` 在页面内执行 async 函数体；折叠结果用 `result_id` + `code`/`offset` 续查 |
| webpage_tabs | 受控标签管理：`list`（含 `[foreground]`、`[human-taking-over]`、`[needs-snapshot]`）、`claim`、`release`、`handoff`（一次性移交码）、`activate`、`close`、`records` |
| webpage_debug | 调试与取证：`console`、`network_list`、`network_body`、`network_mark`、`network_wait`、`screenshot`、`dialog`（`status`/`accept`/`dismiss`）、`highlight`；调试输出支持随机盐脱敏指纹 `redaction_fingerprint` |
| webpage_file | 文件操作：`upload` 上传本机绝对路径文件（选择文件不提交表单）；`listen` / `status` / `cancel` / `reveal` / `save_link` 管理下载 |

内置 Electron 窗口使用输入队列：同一窗口的前台输入按序执行，页面加载与后台读取可以并行。人工持有前台时，其他标签的自动切换与输入暂缓；外部 Chrome 不提供同等窗口级保护。`compose` 支持 `steps` 逐段候选（总候选 ≤32）与 `cancel` 取消保留原文（受 CDP 限制，`compositionend` 为 `isTrusted=false` 且无系统候选窗）。实际验证范围与附件身份见 [验收记录](docs/验收记录.md)。

每个受控标签同时最多由一个对话占用；弹窗继承家族归属。释放保留页面，移交使用一次性码。人工接管期间 agent 不能操作，交还后重新取得有效 ref。重启不会恢复旧对话权限。页面内容按不可信数据处理。

## 开发与验证

先读 [AGENTS.md](AGENTS.md)，本机路径配置使用 .env.local 与 scripts/local-env.mjs。日常命令、Chrome live 测试和开发态联调见 [开发指南](docs/开发指南.md)。构建、暂存与测试证据放 D 盘；脚本是否删除或覆盖文件必须执行前核对。

发布步骤与门禁见 [打包与发版](docs/打包与发版.md)。插件 tarball 和独立插件包在本仓打包。预装插件、按目录隔离多实例的便携版在同级 `dsh-portable` 重编和组装，固定测试实例和 `portable:*` / `mi:*` 也在那里。三件附件仍上传到本仓 Release，便携包文件名仍是 `dsh-webops-desktop-v<版本>-win-x64-portable.zip`。Release 附件存在和 Actions 成功分别核对，报告同时包含两者。

## 文档导航

| 任务 | 文档 |
|---|---|
| 多任务并行开发、开或收 worktree 与分支 | [并行开发](docs/并行开发.md) |
| 改实现或排查模块 | [架构与实现](docs/架构与实现.md)、[CDP 实测事实](docs/CDP实测事实.md) |
| 维护对话标签归属 | [页面归属与接管](docs/页面归属与接管.md) |
| 窗口并发、人工前台与取消恢复 | [并发网页操作](docs/并发网页操作.md) |
| 改点击、浮层、导航和 execute | [网页交互](docs/网页交互.md) |
| 优化工具描述、快照与上下文预算 | [快照与上下文](docs/快照与上下文.md)、[测量口径](docs/上下文膨胀-测量口径.md) |
| 运行真实工具场景 | [用户故事](docs/用户故事与实测场景.md)、[打包态对话驱动](../dsh-portable/docs/打包态对话驱动.md) |
| 查看版本验证结果与限制 | [验收记录](docs/验收记录.md) |
| 查本仓缺陷与优化 | [遗留问题](docs/遗留问题.md) |

## License

MIT
