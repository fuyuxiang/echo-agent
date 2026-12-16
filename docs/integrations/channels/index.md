# 消息通道

Runtime 提供 14 个通道。点击表中的平台名称查看配置方法。回调方式需要平台能访问的地址，长轮询和主动建立的 WebSocket 连接只需允许相应的出站流量。

## 通道能力矩阵

✅ 支持 · ❌ 不支持 · ⚠️ 取决于配置

| 通道 | 注册名 | 连接方式 | 消息编辑 | 表情回应 | 发送文件 | 实时 |
|------|--------|----------|----------|----------|----------|------|
| [Telegram](telegram.md) | `telegram` | Long Polling | ✅ | ✅ | ❌ | ✅ |
| [Discord](discord.md) | `discord` | WebSocket (Gateway) | ✅ | ✅ | ❌ | ✅ |
| [Slack](slack.md) | `slack` | Socket Mode (WebSocket) | ✅ | ✅ | ❌ | ✅ |
| [Matrix](matrix.md) | `matrix` | Client-Server API (长轮询 sync) | ❌ | ✅ | ❌ | ✅ |
| [微信](weixin.md) | `weixin` | 长轮询 | ❌ | ❌ | ✅ | ✅ |
| [QQ 机器人](qqbot.md) | `qqbot` | WebSocket (Gateway) | ❌ | ❌ | ⚠️ | ✅ |
| [企业微信](wecom.md) | `wecom` | Webhook 回调 | ❌ | ❌ | ❌ | ✅ |
| [钉钉](dingtalk.md) | `dingtalk` | WebSocket | ❌ | ❌ | ✅ | ✅ |
| [飞书 / Lark](feishu.md) | `feishu` | Webhook 事件订阅 | ❌ | ❌ | ❌ | ✅ |
| [WhatsApp](whatsapp.md) | `whatsapp` | Webhook 回调 | ❌ | ❌ | ✅ | ✅ |
| [Email](email.md) | `email` | IMAP 轮询 / SMTP 发送 | ❌ | ❌ | ❌ | ❌ |
| [Webhook](webhook.md) | `webhook` | HTTP POST | ❌ | ❌ | ❌ | ❌ |
| [CLI](cli.md) | `cli` | stdin/stdout | ❌ | ❌ | ❌ | ✅ |
| [定时任务](cron.md) | `cron` | 内部调度触发 | ❌ | ❌ | ❌ | ❌ |

QQ 机器人发送文件需要开启 `channels.qqbot.media_enabled`。「实时」对应适配器的 `is_realtime` 标志。各通道均不支持交互式选项。

Telegram 默认转义 HTML 特殊字符。只有发送可信标记时才设置 `metadata["telegram_markup"] = True`。适配器生命周期和发送回执见[新增通道](../../development/add-channel.md)。

## 通用配置

大多数通道共享以下基础配置项（完整逐项说明见[配置参考](../../reference/configuration.md)，该页由 schema 自动生成）：

```yaml
channels:
  telegram:
    enabled: true                    # 是否启用该通道
    token: "..."                     # 平台凭据，字段名随通道而异
    allow_from:                      # 发送者白名单（空 = 不限制）
      - "user_id_1"
    group_policy: "mention"          # 群聊策略: open | mention
```

各通道的专有字段（如 Telegram 的 `proxy`、`data_dir`、`reactions_enabled`）请查阅对应的通道页面。

### allow_from 白名单

控制哪些用户可以与 Agent 交互，判定逻辑在 `BaseChannel.is_allowed()`：

- 留空或不配置 — 接受所有用户消息
- 配置用户 ID 列表 — 只响应列表内的用户，其余静默丢弃

### group_policy 群聊策略

控制 Agent 在群聊中的触发条件，取值只有两个：

| 策略 | 行为 |
|------|------|
| `mention` | 仅在被 @提及 时回复（默认） |
| `open` | 响应群内所有消息 |

不想处理群聊时，用白名单限制发送者，或直接关闭该通道。

## 流式输出与渐进式投递

`stream_channels` 默认包含 `cli`、`telegram`、`discord`、`slack` 和 `gateway:*`，支持 `prefix:*` 通配。终端和 Gateway 直接输出增量文本，支持编辑的消息平台可以持续更新已发送的消息。

### 推送节流

每次增量更新对 IM 通道都意味着一次编辑 API 调用，因此推送受字符阈值与时间间隔双重控制，满足任一条件即推送一段：

| 配置项 | 默认值 | 作用 |
|--------|--------|------|
| `stream_flush_chars` | 180 | 累计字符数达到阈值即推送 |
| `stream_flush_interval_ms` | 1500 | 两次推送之间的最大间隔（毫秒） |
| `stream_paragraph_mode` | `true` | 优先在段落边界切分 |

本地通道（`cli`、`gateway` websocket）没有 API 限频压力，帧成本极低，因此单独走一档低延迟参数：

| 配置项 | 默认值 | 作用 |
|--------|--------|------|
| `stream_local_flush_chars` | 24 | 本地通道字符阈值，设为 `0` 则复用通用配置 |
| `stream_local_flush_interval_ms` | 100 | 本地通道最大推送间隔（毫秒） |

调大通用档的两个值可以减少编辑调用、降低触发平台限频的概率，代价是回复看起来更"卡顿"。
