# QQ Bot

Runtime opens an outbound WebSocket to receive QQ events and sends replies through the REST API. You can use direct messages, group mentions and guild channels without a public webhook URL.

## Configuration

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
```

Replace the example OpenID with your test account. An empty `allow_from` list allows all senders. Use `sandbox: true` to connect to the test environment.

| Field | Default | Description |
| --- | --- | --- |
| `app_id` | Required | Bot application ID |
| `app_secret` | Required | Application secret |
| `sandbox` | `false` | Select the test environment |
| `markdown_support` | `true` | Request native Markdown on supported routes |
| `media_enabled` | `true` | Enable media delivery |
| `media_max_file_size_mb` | `20` | Maximum upload size in MB |
| `media_upload_cache_size` | `500` | Maximum number of cached upload references |
| `media_parse_tags` | `true` | Parse media tags in outgoing text |
| `allow_from` | `[]` | Allowlisted sender OpenIDs |

## Setup

1. Create a bot on the [QQ Bot Platform](https://q.qq.com/) and set `app_id` and `app_secret`.
2. Enable the events for your use case. For example, use `C2C_MESSAGE_CREATE` for direct messages and `GROUP_AT_MESSAGE_CREATE` for group mentions. Use `PUBLIC_GUILD_MESSAGES` or `GUILD_MESSAGES` for the corresponding guild channel events.
3. Start Runtime. From an allowed account, send a direct message or mention the bot in a group. Check that the reply reaches the same conversation.

Runtime obtains an access token and the gateway address, then authenticates and maintains the connection with heartbeats.

## Deduplication

Runtime uses recent message IDs to filter duplicate events after reconnects.

## Capabilities

| Feature | Direct messages and groups | Guild channels |
| --- | --- | --- |
| Text | Yes | Yes |
| Native Markdown | Requires `markdown_support` and permission | Plain text |
| Images, videos, audio and files | Requires `media_enabled` and permission | No media upload |
| Message edits and reactions | No | No |

## Markdown fallback

The adapter uses `msg_type=0` for text, `msg_type=2` for Markdown and `msg_type=7` for media. Runtime splits long outgoing text into chunks of up to 4,000 characters. If QQ returns HTTP 400 or 403 and the response indicates a Markdown permission denial, Runtime retries once as plain text. It uses plain text for that destination for 24 hours before trying Markdown again.

## Media delivery

For media uploads, `media_max_file_size_mb` defaults to 20. The upload cache can reuse `file_info` references and holds 500 entries by default. With media enabled, `media_parse_tags` controls how the adapter reads media tags in outgoing text.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No reply to a group mention | Confirm the event subscription, the sender OpenID and the bot mention. |
| Replies arrive as plain text | Check the destination type, Markdown permission and the 24-hour fallback window. |
| File delivery fails | Check `media_enabled`, the destination, the upload size and media permissions. |
| Repeated disconnects | Review gateway heartbeat and token refresh logs. |
