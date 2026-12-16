# 飞书（Feishu/Lark）

通过事件订阅接收飞书或 Lark 消息，通过 REST API 发送回复。准备一个平台可访问的 HTTPS 回调地址，例如 `https://your-domain.com/feishu`，并把该路径转发给通道监听端口。

## 配置示例

```yaml
channels:
  feishu:
    enabled: true
    api_region: feishu
    app_id: "cli_example"
    app_secret: "your-app-secret"
    verification_token: "your-token"
    encryption_key: "your-key"
    webhook_path: "/feishu"
    host: "0.0.0.0"
    port: 8083
    group_policy: "mention"
    bot_open_id: "ou_example"
```

| 字段 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `api_region` | 否 | `feishu` | 中国版飞书使用 `feishu`（`open.feishu.cn`），国际版 Lark 使用 `lark`（`open.larksuite.com`） |
| `app_id` | 是 | — | 应用 App ID |
| `app_secret` | 是 | — | 应用 App Secret |
| `verification_token` | 二选一或同时配置 | — | 事件订阅验证 Token |
| `encryption_key` | 二选一或同时配置 | — | 事件加密密钥（推荐配置） |
| `webhook_path` | 否 | `/feishu` | 回调路径 |
| `host` | 否 | `0.0.0.0` | 监听地址 |
| `port` | 否 | `8083` | 监听端口 |
| `group_policy` | 否 | `mention` | 群聊策略：`mention` 仅 @机器人 时响应，`all` 响应全部 |
| `bot_open_id` | 否 | — | 机器人 open_id，用于 @提及 检测 |

回调必须配置 Verification Token 或 Encrypt Key；均为空时通道拒绝启动且 POST 返回 403。配置 Encrypt Key 后，对原始请求体校验 `X-Lark-Signature`（SHA256(timestamp + nonce + key + body)），配置 Verification Token 时同时校验消息中的 token。反向代理须保留 `X-Lark-Request-Timestamp`、`X-Lark-Request-Nonce`、`X-Lark-Signature` 和原始 body。

只有 Runtime 接收入站后才确认业务事件；队列拒绝返回 503，便于飞书重投递。原生消息 ID 绑定到既有持久化回合记录，重启后的重复消息不会以随机事件 ID 再执行一次。

## 创建应用与订阅事件

1. 登录[飞书开放平台](https://open.feishu.cn/app)或 [Lark 开放平台](https://open.larksuite.com/)，创建企业自建应用。
2. 从「凭证与基础信息」取得 App ID 和 App Secret，启用机器人能力。
3. 在权限管理中申请收发消息所需的权限，如 `im:message`。按单聊、群聊提及等使用场景选择接收权限，确认审批结果和应用可用范围。
4. 从事件订阅设置中取得 Verification Token 或 Encrypt Key，替换上面的示例值。删除未使用的可选凭据，启动 Runtime。
5. 在事件订阅中填写回调地址，完成验证后订阅 `im.message.receive_v1`。先私聊机器人，再在已加入的群内提及机器人，核对两处回复。

## 回调/Webhook 设置

### Challenge-Response 验证

飞书在配置回调 URL 时会发送验证请求：

```json
{
  "challenge": "ajls384kdjx98XX",
  "token": "your-token",
  "type": "url_verification"
}
```

正确响应：

```json
{
  "challenge": "ajls384kdjx98XX"
}
```

### 事件推送格式

消息事件推送示例（启用加密时需先解密）：

```json
{
  "schema": "2.0",
  "header": {
    "event_id": "unique-event-id",
    "event_type": "im.message.receive_v1",
    "create_time": "1234567890",
    "token": "your-token",
    "app_id": "cli_example"
  },
  "event": {
    "sender": {
      "sender_id": {
        "open_id": "ou_sender_open_id"
      }
    },
    "message": {
      "message_id": "om_abcdefg",
      "chat_id": "oc_chatid123",
      "chat_type": "p2p",
      "message_type": "text",
      "content": "{\"text\":\"hello\"}"
    }
  }
}
```

### 事件加密

当配置了 `encryption_key` 时，事件内容会被加密传输：

```json
{
  "encrypt": "encrypted-event-content-base64"
}
```

解密流程：AES-256-CBC，密钥为 SHA256(encryption_key) 的前 32 字节。

### Tenant Access Token

发送消息需要 `tenant_access_token`：

```text
POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal
{
  "app_id": "cli_example",
  "app_secret": "your-app-secret"
}
```

Runtime 按接口返回的有效期提前 300 秒刷新 `tenant_access_token`，未返回时使用 7200 秒。`api_region` 同时影响令牌、发消息、回复与媒体下载的地址。

## 能力矩阵

| 能力 | 支持 | 备注 |
|------|------|------|
| 发送文本 | ✅ | — |
| 发送图片 | ❌ | 当前未实现 |
| 发送文件 | ❌ | 当前未实现 |
| 编辑消息 | ❌ | 当前未实现 |
| 表情回应 | ❌ | 当前未实现 |
| 群聊 | ✅ | 通过 @提及 策略控制 |
| 实时消息 | ✅ | 事件订阅推送 |

## 技术细节

### 消息去重

重复投递时按 `message_id` 关联已有回合。排查重复回复时，先对比消息 ID 和投递记录。

### 回复方式

使用 `reply` 接口通过 `message_id` 进行回复：

```text
POST https://open.feishu.cn/open-apis/im/v1/messages/{message_id}/reply
```

`receive_id_type` 默认使用 `chat_id`，支持在单聊和群聊场景下统一处理。

### 群聊提及

`mention` 模式按消息中 `mentions` 列表的 `id.open_id` 匹配 `bot_open_id`。请显式设置机器人 Open ID，回退使用 `app_id` 可能无法匹配。用户在原群回答待澄清问题时可以省略提及。

## 常见问题

!!! question "Q: Challenge 验证失败？"
    1. 确认服务已启动且回调端口可被公网访问
    2. 检查响应格式是否正确（需返回 JSON 格式的 challenge 值）
    3. 确认 Content-Type 为 `application/json`
    4. 检查 `encryption_key` 是否与事件订阅设置一致，并确认反向代理完整转发签名头与原始请求体

!!! question "Q: 收不到事件推送？"
    1. 确认已添加 `im.message.receive_v1` 事件订阅
    2. 检查应用权限是否已审批通过
    3. 确认机器人能力已启用
    4. 确认用户/群组在应用的可用范围内

!!! question "Q: 群聊中机器人不响应？"
    1. 检查 `group_policy` 配置：`mention` 模式下需要 @机器人
    2. 确认 `bot_open_id` 配置正确
    3. 确认机器人已被添加到目标群组

!!! question "Q: tenant_access_token 获取失败？"
    1. 检查 `app_id` 和 `app_secret` 是否正确
    2. 确认应用状态为已启用
    3. 检查网络是否可访问飞书开放平台 API

!!! question "Q: 为什么收到重复消息回复？"
    飞书可能因超时重试事件推送。对照日志中的 `message_id` 和持久化回合记录，区分重复推送和两条独立消息。
