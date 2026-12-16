# Feishu and Lark

Receive messages through event subscriptions and send replies through the REST API. Provide an HTTPS callback URL that the platform can reach, such as `https://your-domain.com/feishu`. Forward that path to the channel listener.

## Configuration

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

| Field | Default | Purpose |
| --- | --- | --- |
| `api_region` | `feishu` | Use `feishu` for mainland China (`open.feishu.cn`) or `lark` for international tenants (`open.larksuite.com`) |
| `app_id` | Required | Application ID |
| `app_secret` | Required | Application secret |
| `verification_token` | Unset | Check the token in the event |
| `encryption_key` | Unset | Verify request signatures and decrypt events |
| `webhook_path` | `/feishu` | Callback route |
| `host` | `0.0.0.0` | Listener address |
| `port` | `8083` | Listener port |
| `group_policy` | `mention` | Require a mention or set `all` to receive all group messages |
| `bot_open_id` | Unset | Bot Open ID for mention detection |

Set a verification token, an encryption key or both. With neither credential, the channel refuses to start and the callback handler rejects POST requests with HTTP 403. With both, both checks must pass. A reverse proxy must preserve the original body and the `X-Lark-Request-Timestamp`, `X-Lark-Request-Nonce` and `X-Lark-Signature` headers. The signature is the SHA-256 digest of the timestamp, nonce, key and original body in that order.

Runtime acknowledges business events after admission. If the queue rejects an event, the callback returns HTTP 503 so the platform can retry. Native message IDs identify the same persisted turn across restarts.

## Create an app and subscribe to events

1. Create an internal app on the [Feishu Open Platform](https://open.feishu.cn/app) or [Lark Developer](https://open.larksuite.com/).
2. Copy the App ID and App Secret from the credentials page and enable the bot capability.
3. Request messaging permissions such as `im:message` and the permissions for the conversations you need, including direct messages or group mentions. Check administrator approval and app availability.
4. Copy the Verification Token or Encrypt Key from event subscription settings. Replace the example values, remove unused optional credentials and start Runtime.
5. Set the callback URL and complete verification. Subscribe to `im.message.receive_v1`. Send a direct message, then mention the bot in a group it has joined. Verify that replies reach both conversations.

## Webhook callbacks

### URL verification

The platform sends a challenge during setup.

```json
{
  "challenge": "ajls384kdjx98XX",
  "token": "your-token",
  "type": "url_verification"
}
```

The endpoint returns the same challenge as JSON.

```json
{
  "challenge": "ajls384kdjx98XX"
}
```

### Message events

Here is a message event after decryption.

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

### Encrypted events

An encrypted request carries an `encrypt` field.

```json
{
  "encrypt": "encrypted-event-content-base64"
}
```

Runtime decrypts the payload with AES-256-CBC using the SHA-256 digest of `encryption_key` as the key.

### Tenant access token

Runtime requests a `tenant_access_token` for outgoing messages.

```text
POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal
{
  "app_id": "cli_example",
  "app_secret": "your-app-secret"
}
```

Runtime refreshes the token 300 seconds before the reported expiry. The fallback lifetime is 7,200 seconds. The `api_region` setting applies to token refreshes, messages, replies and media downloads.

## Capabilities

| Feature | Support |
| --- | --- |
| Text | Yes |
| Outgoing images | No |
| Outgoing files | No |
| Message edits | No |
| Reactions | No |
| Group chat | Controlled by `group_policy` |
| Real-time events | Event subscriptions |

## Message handling

### Deduplication

Repeated deliveries with the same `message_id` map to the existing turn. Compare IDs and delivery records when investigating duplicate replies.

### Replies

Runtime replies by `message_id` using the `reply` endpoint.

```text
POST https://open.feishu.cn/open-apis/im/v1/messages/{message_id}/reply
```

The default `receive_id_type` is `chat_id` for direct messages and groups.

### Group mentions

Under `mention`, Runtime compares `id.open_id` in the `mentions` list with `bot_open_id`. Set the bot’s Open ID explicitly. The fallback `app_id` may differ from the mention ID. A participant answering a pending clarification in the same group can omit the mention.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Challenge fails | Check callback reachability, the JSON challenge and `application/json` content type, credentials, signature headers and original request body. |
| No events arrive | Check approval, app availability, bot capability and the `im.message.receive_v1` subscription. |
| No group response | Check group membership, `group_policy` and `bot_open_id`. |
| Token request fails | Verify credentials, app status and network access to the API for your region. |
| Duplicate replies | Compare native IDs with the persisted turn and delivery records to distinguish redelivery from distinct messages. |
