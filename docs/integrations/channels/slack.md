# Slack

Runtime 主动建立 Socket Mode WebSocket 连接接收消息，通过 Web API 回复。无需公开 Webhook 地址。

## 配置示例

```yaml
channels:
  slack:
    enabled: true
    bot_token: "xoxb-your-bot-token"
    app_token: "xapp-your-app-token"
    allow_from: ["U01ABCDEF23"]
    reactions_enabled: true
```

将 `allow_from` 换成测试账号的 Slack 用户 ID 列表。空列表不限制发送者。`reactions_enabled` 默认开启，控制表情的添加与移除。

## 创建应用并获取凭据

1. 在 [Slack Apps](https://api.slack.com/apps) 选择 **Create New App → From scratch**，填写名称并选择工作区。
2. 开启 **Socket Mode**，创建带 `connections:write` 的 App-Level Token，填入 `app_token`（`xapp-`）。
3. 在 **OAuth & Permissions → Bot Token Scopes** 中选择下表需要的权限，在 **Event Subscriptions → Subscribe to bot events** 中添加对应消息事件。
4. 通过 **Install App → Install to Workspace** 授权，将 Bot User OAuth Token 填入 `bot_token`（`xoxb-`）。

| 用途 | Bot scope | 订阅事件 | `channel_type` |
| --- | --- | --- | --- |
| 发送消息 | `chat:write` | — | — |
| 添加与移除表情 | `reactions:write` | — | — |
| 公共频道 | `channels:history` | `message.channels` | `channel` |
| 私有频道 | `groups:history` | `message.groups` | `group` |
| 私信 | `im:history` | `message.im` | `im` |
| 多人私信 | `mpim:history` | `message.mpim` | `mpim` |

两种令牌都需要。也可以从启动 Runtime 的环境注入，先设置 `SLACK_BOT_TOKEN` 和 `SLACK_APP_TOKEN`。

```bash
export ECHO_AGENT_CHANNELS__SLACK__BOT_TOKEN="$SLACK_BOT_TOKEN"
export ECHO_AGENT_CHANNELS__SLACK__APP_TOKEN="$SLACK_APP_TOKEN"
```

## 验证收发与线程

启动 Runtime，将机器人邀请到测试频道（`/invite @bot-name`），以允许的用户发送一条消息。在回复线程中追问，确认回复留在同一线程。

- 通道通过 `apps.connections.open` 获取连接地址。Runtime 接纳 `events_api` 中的消息后发送确认，超过三秒可能重投，按原消息标识去重。
- 已有线程沿用 `thread_ts`。非私信的新消息使用原消息的 `ts` 开启线程，不同线程分别保持上下文。
- 表情操作使用 `reactions.add` 和 `reactions.remove`。通道处理入站 `message` 事件，`reaction_added` 不会触发新对话。

## 能力矩阵

| 功能 | 行为 |
| --- | --- |
| 消息更新与删除 | `chat.update`、`chat.delete` |
| 表情回应 | 由 `reactions_enabled` 控制 |
| 文件发送 | 暂不支持 |
| 实时通信 | Socket Mode |
| 长文本 | 适配器按每段最多 4,000 字符拆分 |

## 断线重连

连接失败后依次等待 2、5、10、30、60 秒，之后每次等待 60 秒，直到成功或通道停止。连接成功时重置等待时间。请求连接地址遇到限流时遵循 `Retry-After`，缺少有效值时等待 300 秒。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 已连接但没有消息 | 检查订阅事件、频道成员资格和 `allow_from` 中的发送者 ID |
| 回复位置错误 | 对比原消息和回复的 `thread_ts`，核对 `channel_type` |
| Socket Mode 权限不足 | 在 **Basic Information → App-Level Tokens** 确认 `xapp-` 令牌带有 `connections:write` |
