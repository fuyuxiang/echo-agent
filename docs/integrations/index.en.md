# Integrations and extensions

Runtime can receive tasks from other systems and call external tools. Pick an interface based on who initiates the request and where the work runs.

| Goal | Interface | First step |
| --- | --- | --- |
| Receive messages in chat or email | [Channels](channels/index.md) | Choose an adapter, provide credentials, and limit senders |
| Send messages and manage sessions from your app | [Gateway](gateway/index.md) | Review [authentication](gateway/authentication.md) and choose [HTTP](../reference/gateway-api.md) or [WebSocket](../reference/websocket-protocol.md) |
| Call an external tool service | [MCP](mcp.md) | Configure a local command or remote endpoint in `tools.mcp_servers` |
| Exchange text tasks with other agents | [A2A](a2a.md) | Receive tasks through Gateway or delegate from Python |
| Reuse a procedure | [Skills](skills/using-skills.md) | Browse the [35 bundled skills](skills/catalog.md) and check dependencies |
| Register tools or observe lifecycle events | [Plugins](plugins/using-plugins.md) | Read [plugin development](plugins/developing-plugins.md) and the [plugin API](../development/plugin-api.md) |

## Connect a messaging platform

1. Open the platform guide in [Channels](channels/index.md) and prepare credentials. Start with a test account and limit who can send requests.
2. Save your configuration and run `echo-agent config validate`. Start or restart the channel in the [Dashboard](../guides/dashboard.md).
3. Send a test message and look for a reply on the same platform. If it fails, check adapter status, sender permissions, and delivery records separately.

## Choose where an extension runs

Skills provide instructions. MCP connects to a separate tool service. Python plugins run as trusted in-process code, so review their sources and dependencies before installation. See [Security model](../concepts/security-model.md) for isolation and authorization. For MCP or skills in Desktop, see [Desktop models and extensions](../desktop/models-extensions.md).
