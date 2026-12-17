## dsh-webops-plugin __TAG__ · Windows 子进程启动修复

- 桌面便携包升级至 DSH __DSH_VERSION__，网页插件同步更新宿主依赖声明。
- 修复 Windows 上通过 PTC 直接启动 PowerShell 时缺少系统路径、可能在工作目录生成 `%SystemDrive%` 目录的问题。修复随桌面本体交付，已有用户请更新完整便携包。
- 插件与桌面分仓构建，完整便携包沿用同次构建的独立插件和 tarball。

### 安装与升级

首次安装时，将 __PORTABLE_ZIP__ 解压到较短的目录，双击包根目录的 `DeepSeek Harness.exe`。包内含 dsh-webops-plugin __VERSION__、dsh-context、dsh-better-sidebar、dsh-connect-workbuddy 与 dsh-coding-subscription-oauth。公开包不携带用户凭据或会话。

已有便携版完全退出后，先备份 `home` 和 `data`。将整包解压到新目录，再迁移原有会话、配置和浏览器数据。若从 0.2.31 或更早的宿主升级，先阅读 v0.2.32 发布说明中的会话库迁移须知。

宿主已是 __DSH_VERSION__ 时，可以只更新插件。将独立插件 ZIP 解压覆盖到 `home/profiles/desktop/node_modules/dsh-webops-plugin/`，不能直接解压到便携版根目录。将 __PLUGIN_TGZ__ 放入包根 `vendor`，再把 `home/profiles/desktop/package.json` 中本插件的登记改为 `file:../../../vendor/__PLUGIN_TGZ__`，保留其他依赖。包根图形启动器随完整便携包提供。

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| __PLUGIN_TGZ__ | __PLUGIN_TGZ_KB__ KB | __PLUGIN_TGZ_SHA__ |
| __PLUGIN_ZIP__ | __PLUGIN_KB__ KB | __PLUGIN_SHA__ |
| __PORTABLE_ZIP__ | __PORTABLE_KB__ KB | __PORTABLE_SHA__ |
