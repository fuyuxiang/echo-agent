# Message Channels

Runtime has 14 channels. Select a platform below to open its setup guide. For incoming callbacks, prepare an endpoint reachable from the platform. Polling and outbound WebSocket connections can run behind a firewall that permits the required outbound traffic.

## Channel capability matrix

✅ Supported · ❌ Unavailable · ⚠️ Depends on configuration

| Channel | Registry name | Connection | Msg Edit | Reactions | Send Files | Real-time |
|---------|---------------|-----------|----------|-----------|------------|:---------:|
| [Telegram](telegram.md) | `telegram` | Long Polling | ✅ | ✅ | ❌ | ✅ |
| [Discord](discord.md) | `discord` | WebSocket (Gateway) | ✅ | ✅ | ❌ | ✅ |
| [Slack](slack.md) | `slack` | Socket Mode (WebSocket) | ✅ | ✅ | ❌ | ✅ |
| [Matrix](matrix.md) | `matrix` | Client-Server API (long-polling sync) | ❌ | ✅ | ❌ | ✅ |
| [WeChat](weixin.md) | `weixin` | Long polling | ❌ | ❌ | ✅ | ✅ |
| [QQ Bot](qqbot.md) | `qqbot` | WebSocket (Gateway) | ❌ | ❌ | ⚠️ | ✅ |
| [WeCom (WeChat Work)](wecom.md) | `wecom` | Webhook callback | ❌ | ❌ | ❌ | ✅ |
| [DingTalk](dingtalk.md) | `dingtalk` | WebSocket | ❌ | ❌ | ✅ | ✅ |
| [Feishu / Lark](feishu.md) | `feishu` | Webhook event subscription | ❌ | ❌ | ❌ | ✅ |
| [WhatsApp](whatsapp.md) | `whatsapp` | Webhook callback | ❌ | ❌ | ✅ | ✅ |
| [Email](email.md) | `email` | IMAP polling / SMTP send | ❌ | ❌ | ❌ | ❌ |
| [Webhook](webhook.md) | `webhook` | HTTP POST | ❌ | ❌ | ❌ | ❌ |
| [CLI](cli.md) | `cli` | stdin/stdout | ❌ | ❌ | ❌ | ✅ |
| [Cron](cron.md) | `cron` | Internal scheduler trigger | ❌ | ❌ | ❌ | ❌ |

QQ Bot file delivery requires `channels.qqbot.media_enabled`. “Real-time” refers to the adapter’s `is_realtime` flag. Interactive choices are unavailable across these channels.

For Telegram, outgoing HTML special characters are escaped by default. Set `metadata["telegram_markup"] = True` only for trusted markup. For adapter lifecycle and delivery receipts, see [Add a channel](../../development/add-channel.md).

## Common Configuration

Most channels share the following base options (for the full per-field reference see the [configuration reference](../../reference/configuration.md), which is generated from the schema):

```yaml
channels:
  telegram:
    enabled: true                    # enable this channel
    token: "..."                     # platform credential; the field name varies by channel
    allow_from:                      # sender allowlist (empty = no restriction)
      - "user_id_1"
    group_policy: "mention"          # group chat policy: open | mention
```

For channel-specific fields (such as Telegram's `proxy`, `data_dir` and `reactions_enabled`), see that channel's own page.

### allow_from Allowlist

Controls which users can interact with the Agent; the check lives in `BaseChannel.is_allowed()`:

- Empty or unconfigured — accepts messages from all users
- Configured with a user ID list — only responds to listed users; everything else is silently discarded

### group_policy Group Chat Policy

Controls when the Agent replies in group chats. There are only two values:

| Policy | Behavior |
|--------|----------|
| `mention` | Only replies when @-mentioned (default) |
| `open` | Responds to all messages in the group |

To avoid handling group chats at all, restrict senders with the allowlist or disable the channel.

## Streaming & Progressive Delivery

`stream_channels` defaults to `cli`, `telegram`, `discord`, `slack`, and `gateway:*`. You can match channels with a `prefix:*` wildcard. The terminal and Gateway stream text directly. Messaging adapters with edit support can update an existing message as the response arrives.

### Flush Throttling

Every incremental update costs an edit API call on IM channels, so flushes are governed by both a character threshold and a time interval — whichever is hit first triggers a flush:

| Option | Default | Effect |
|--------|---------|--------|
| `stream_flush_chars` | 180 | Flush once this many characters have accumulated |
| `stream_flush_interval_ms` | 1500 | Maximum interval between flushes (ms) |
| `stream_paragraph_mode` | `true` | Prefer splitting on paragraph boundaries |

Local channels (`cli`, `gateway` websocket) face no rate limits and frames are cheap, so they get their own low-latency tier:

| Option | Default | Effect |
|--------|---------|--------|
| `stream_local_flush_chars` | 24 | Character threshold for local channels; `0` reuses the shared value |
| `stream_local_flush_interval_ms` | 100 | Maximum flush interval for local channels (ms) |

Raising the two shared values reduces edit calls and the chance of tripping platform rate limits, at the cost of a choppier-looking reply.
