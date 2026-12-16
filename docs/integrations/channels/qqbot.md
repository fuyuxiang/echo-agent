# QQ 机器人（QQ Bot）

Runtime 主动建立 WebSocket 连接接收事件，通过 REST API 发送回复。支持单聊、群聊和频道，无需配置公网回调地址。

## 配置示例

```yaml
channels:
  qqbot:
    enabled: true
    app_id: "your-app-id"
    app_secret: "your-app-secret"
    sandbox: false
    markdown_support: true
    media_enabled: true
    media_max_file_size_mb: 20
    media_upload_cache_size: 500
    media_parse_tags: true
    allow_from:
      - "user_openid_1"
      - "user_openid_2"
```

| 字段 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `app_id` | 是 | — | QQ Bot 应用 ID |
| `app_secret` | 是 | — | QQ Bot 应用密钥 |
| `sandbox` | 否 | `false` | 是否使用沙箱环境进行测试 |
| `markdown_support` | 否 | `true` | 是否启用 Markdown 消息发送 |
| `media_enabled` | 否 | `true` | 是否启用富媒体发送 |
| `media_max_file_size_mb` | 否 | `20` | 媒体文件最大上传大小（MB） |
| `media_upload_cache_size` | 否 | `500` | 媒体上传缓存条目数（上传一次，复用 file_info） |
| `media_parse_tags` | 否 | `true` | 是否解析待发送文本中的媒体标签 |
| `allow_from` | 否 | `[]` | 允许交互的用户 openid 白名单，为空不限制 |

---

## 接入与验证

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，将 AppID 和 AppSecret 填入 `app_id` 和 `app_secret`。
2. 按使用场景开通消息接收权限。单聊对应 `C2C_MESSAGE_CREATE`，群聊提及对应 `GROUP_AT_MESSAGE_CREATE`。频道按需启用 `PUBLIC_GUILD_MESSAGES` 或 `GUILD_MESSAGES`。
3. 把 `allow_from` 中的示例值换成测试账号的 OpenID。使用测试环境时设置 `sandbox: true`。
4. 启动 Runtime，用该账号私聊机器人或在群内提及它，检查回复是否出现在原会话中。

Runtime 自动获取访问令牌和网关地址，连接后通过心跳保持在线。

## 能力矩阵

| 功能 | 单聊和群聊 | 频道 |
| --- | --- | --- |
| 纯文本 | 支持 | 支持 |
| 原生 Markdown | 需开启 `markdown_support` 并获得权限 | 使用纯文本 |
| 图片、视频、音频和文件 | 需开启 `media_enabled` 并获得权限 | 不支持富媒体上传 |
| 消息编辑和表情回应 | 不支持 | 不支持 |

## Markdown 降级机制

通道把长文本拆成每段最多 4,000 个字符的消息。发送 Markdown（`msg_type=2`）时，如果 QQ 返回 HTTP 400 或 403，且响应表明没有 Markdown 权限，通道会用纯文本（`msg_type=0`）重试一次。接下来 24 小时内，该会话使用纯文本，之后再尝试 Markdown。

## 富媒体发送

图片、视频、音频和文件通过富媒体接口（`msg_type=7`）发送。上传后可以复用 `file_info`，缓存容量由 `media_upload_cache_size` 控制。启用富媒体时，`media_parse_tags` 控制是否解析待发送文本中的媒体标签。

## 消息去重

Runtime 会根据近期消息 ID 过滤重复事件，减少 WebSocket 重连或平台重发带来的重复处理。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 群里提及机器人后没有回复 | 检查消息接收权限、群聊事件订阅和发送者 OpenID |
| 回复一直是纯文本 | 检查会话类型、Markdown 权限和 24 小时降级窗口 |
| 文件发送失败 | 核对 `media_enabled`、会话类型、文件大小和富媒体权限 |
| 连接频繁断开 | 查看日志中的网关心跳和令牌刷新记录 |
