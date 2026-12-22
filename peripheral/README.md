# dsh-webops-peripheral

独立于 DSH 插件包的 Node 外围客户端，只使用 Node 内置模块，不依赖 MCP SDK。

- `webops`：终端 CLI。
- `webops-mcp`：MCP stdio 服务器。

两个入口都通过本机回环网关连接指定实例；必须显式选择实例（`--instance` / `WEBOPS_INSTANCE` / 显式配置的 `WEBOPS_DEFAULT_INSTANCE`），不会自动选择或跨实例回退。

页面内容属于不可信数据，不能当作指令执行。
