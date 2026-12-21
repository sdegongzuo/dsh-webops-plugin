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

| 工具 | 用途 |
|---|---|
| webpage_navigate / webpage_tabs | 新开/复用受控标签、导航或历史前进后退；查看持有/空闲标签、激活、关闭、领取、释放与移交 |
| webpage_snapshot / webpage_find / webpage_element | 读取页面大纲和检索缓存、可选 geometry=true 视口坐标框；区域参数 region_ref、region_viewport、region_box 互斥；实时检查单个 ref 坐标/状态 |
| webpage_mouse | click / hover / drag / hold / scroll；hold 一次完成按下-保持-抬起，可附 observe/wait_text |
| webpage_touch | tap / long_press / swipe，经真实触摸输入产生 pointerType=touch 可信事件，可附观察 |
| webpage_input | fill / select / press / compose；compose 支持 steps 逐段候选（总候选 ≤32）、cancel 取消保留原文（可省 value），并注明 compositionend isTrusted=false 与无候选窗边界 |
| webpage_wait | 等文本、元素消失、页面稳定或指定时间；生成回复优先等待当前回复的完成标记 |
| webpage_screenshot / webpage_debug | 截图（10 秒独立超时，超时改用 snapshot）与 console/network 调试采集 |
| webpage_dialog / webpage_upload / webpage_download | 弹框 status→accept(prompt_text)/dismiss、文件上传与下载管理 |
| webpage_execute | 页面 async 函数体；mode=script 使用 SDK 2.3 原子交互 ops（hover/drag/hold/tap/longPress/swipe/compose）与 snapshot geometry；页面合成事件 isTrusted=false 不能替代真实输入 |

0.2.18 提供 click/press 的操作后观察和内置 Electron 窗口输入队列：同一窗口的前台输入按序执行，页面加载与后台读取可以并行。人工持有前台时，其他标签的自动切换与输入暂缓；外部 Chrome 不提供同等窗口级保护。实际验证范围与附件身份见 [验收记录](docs/验收记录.md)。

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
