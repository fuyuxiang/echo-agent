# 集成与扩展

Runtime 可以从外部系统接收任务，也可以调用外部工具。接入方式取决于谁发起请求、由谁执行工作。

| 目标 | 选择 | 从这里开始 |
| --- | --- | --- |
| 在聊天或邮件中接收请求 | [消息通道](channels/index.md) | 按平台选择适配器，配置凭据和发送者范围 |
| 在自己的应用中发消息、管理会话 | [Gateway](gateway/index.md) | 了解[认证](gateway/authentication.md)，选择 [HTTP](../reference/gateway-api.md) 或 [WebSocket](../reference/websocket-protocol.md) |
| 让 Agent 调用现有工具服务 | [MCP](mcp.md) | 在 `tools.mcp_servers` 中配置本地命令或远程地址 |
| 在智能体服务间传递文本任务 | [A2A](a2a.md) | 通过 Gateway 接收任务，或使用 Python 客户端委派任务 |
| 复用已有工作方法 | [技能](skills/using-skills.md) | 浏览 [35 个内置技能](skills/catalog.md)，检查所需依赖 |
| 注册新工具、监听生命周期事件 | [插件](plugins/using-plugins.md) | 了解[插件开发](plugins/developing-plugins.md)和[插件 API](../development/plugin-api.md) |

## 第一次接入消息平台

1. 在[消息通道](channels/index.md)中打开目标平台的配置页，准备凭据。先用测试账号限制可发起任务的用户范围。
2. 保存配置，运行 `echo-agent config validate`。在 [Dashboard](../guides/dashboard.md) 中启动或重启对应通道。
3. 发送一条测试消息，在原平台检查回复。收不到消息时，分别检查适配器状态、发送者权限和投递记录。

## 选择扩展的运行环境

技能提供操作说明，MCP 连接单独运行的工具服务。Python 插件作为受信任的进程内代码运行，安装前请检查来源与依赖。隔离与授权见[安全模型](../concepts/security-model.md)。在桌面端配置 MCP 或技能，见 [Desktop 模型与扩展](../desktop/models-extensions.md)。
