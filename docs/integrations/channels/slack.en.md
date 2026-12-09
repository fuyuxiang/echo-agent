# Slack

**Scope: standalone Python Runtime.** For Desktop operations, see the [Desktop guide](../../desktop/index.md).

## Overview

Slack channel uses Socket Mode WebSocket (no public endpoint needed) with the Web API for messaging.

## Configuration

```yaml
channels:
  slack:
    enabled: true
    botToken: "xoxb-..."
    appToken: "xapp-..."
    allowFrom: []
    reactionsEnabled: true
```

## Credentials

1. Create a Slack App at [api.slack.com](https://api.slack.com/apps)
2. Enable Socket Mode → get App-Level Token (`xapp-`)
3. Install to workspace → get Bot Token (`xoxb-`)
4. Required scopes: `chat:write`, `reactions:write`, `app_mentions:read`, `im:history`, `im:read`

## Capabilities

| Capability | Supported |
|-----------|-----------|
| Edit messages | ✅ |
| Reactions | ✅ |
| File send | ❌ |
| Realtime | ✅ |
| Group chat | ✅ (threads) |

## Group Chat

Messages in channels use thread replies (`thread_ts`). The agent responds in the same thread.

Runtime acknowledges Socket Mode messages after admission. Slack can redeliver after its three-second acknowledgement window, and Runtime deduplicates using the source message identity.

## Reconnection

Reconnection uses a fixed backoff ladder, not exponential backoff. After each failure it waits **2 → 5 → 10 → 30 → 60 seconds** in turn, then stays at 60 rather than growing further:

- A successful connection resets the ladder immediately, so transient flapping does not accumulate into minute-long waits.
- Socket Mode connection requests respect Slack's `Retry-After` header, with a 300-second fallback when the header is unavailable or invalid.
- Reconnection continues for as long as the channel runs; there is no maximum retry count.

## Common Issues

**Not receiving messages?**
- Ensure Socket Mode is enabled
- Check App Token starts with `xapp-`
- Verify the bot subscribes to the relevant `message.im`, `message.channels`, `message.groups`, or `message.mpim` events.
