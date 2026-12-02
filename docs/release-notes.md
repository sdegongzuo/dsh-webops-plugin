## dsh-webops-plugin __TAG__ · 便携版图形启动器与实例隔离

内置 DSH 继续使用 __DSH_VERSION__。本版新增包根目录的图形启动器，补齐本地停启脚本的实例身份校验。

- 从资源管理器双击包根目录的 `DeepSeek Harness.exe` 即可启动。兼容入口 `启动.cmd` 转发到同一个启动器。启动器为当前包设置 `DSH_HOME`、代理和运行环境。
- 仓库里的 `portable:launch` 和 `mi:launch` 通过 Windows WMI 创建目标实例，使它能在发起启动的工具调用结束后继续运行。有 `DSH_HOME` 的调用者尝试跨实例停启时，脚本会拒绝并打印两边的路径。
- `mi:stop` 核验目标的实际 exe 路径、PID 和创建时间，再请求退出。启用了调试端口时，还会核验端口属于该进程后再发送退出请求。

### 安装与升级

首次安装时，将 __PORTABLE_ZIP__ 解压到较短的目录，双击包根目录的 `DeepSeek Harness.exe`。包内含 dsh-webops-plugin __VERSION__、dsh-context、dsh-better-sidebar、dsh-connect-workbuddy 与 dsh-coding-subscription-oauth。公开包不携带用户凭据或会话。

已有便携版完全退出后，先备份 `home` 和 `data`。将整包解压到新目录，再迁移原有会话、配置和浏览器数据。若从 0.2.31 或更早的宿主升级，先阅读 v0.2.32 发布说明中的会话库迁移须知。

宿主已是 __DSH_VERSION__ 时，可以只更新插件。将独立插件 ZIP 解压覆盖到 `home/profiles/desktop/node_modules/dsh-webops-plugin/`，不能直接解压到便携版根目录。将 __PLUGIN_TGZ__ 放入包根 `vendor`，再把 `home/profiles/desktop/package.json` 中本插件的登记改为 `file:../../../vendor/__PLUGIN_TGZ__`，保留其他依赖。包根图形启动器随完整便携包提供。

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| __PLUGIN_TGZ__ | __PLUGIN_TGZ_KB__ KB | __PLUGIN_TGZ_SHA__ |
| __PLUGIN_ZIP__ | __PLUGIN_KB__ KB | __PLUGIN_SHA__ |
| __PORTABLE_ZIP__ | __PORTABLE_KB__ KB | __PORTABLE_SHA__ |
