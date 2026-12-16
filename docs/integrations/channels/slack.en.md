# Slack

Runtime opens an outbound Socket Mode WebSocket to receive messages and replies through the Web API. No public webhook is required.

## Configuration

```yaml
channels:
  slack:
    enabled: true
    bot_token: "xoxb-your-bot-token"
    app_token: "xapp-your-app-token"
    allow_from: ["U01ABCDEF23"]
    reactions_enabled: true
```

Replace `allow_from` with a list of Slack user IDs for testing. An empty list permits all senders. The `reactions_enabled` setting controls adding and removing reactions and defaults to true.

## Create the app and obtain credentials

1. In [Slack Apps](https://api.slack.com/apps), select **Create New App → From scratch**. Enter a name and choose a workspace.
2. Enable **Socket Mode**. Create an app-level token with `connections:write` and set `app_token` to this `xapp-` token.
3. In **OAuth & Permissions → Bot Token Scopes**, grant the scopes for the conversations you need. Add the matching message events under **Event Subscriptions → Subscribe to bot events**.
4. Authorize the app through **Install App → Install to Workspace**. Set `bot_token` to the `xoxb-` bot user OAuth token.

| Purpose | Bot scope | Event | `channel_type` |
| --- | --- | --- | --- |
| Send messages | `chat:write` | — | — |
| Add or remove reactions | `reactions:write` | — | — |
| Public channel | `channels:history` | `message.channels` | `channel` |
| Private channel | `groups:history` | `message.groups` | `group` |
| Direct message | `im:history` | `message.im` | `im` |
| Group direct message | `mpim:history` | `message.mpim` | `mpim` |

Both tokens are required. To supply them from the environment that starts Runtime, first set `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`.

```bash
export ECHO_AGENT_CHANNELS__SLACK__BOT_TOKEN="$SLACK_BOT_TOKEN"
export ECHO_AGENT_CHANNELS__SLACK__APP_TOKEN="$SLACK_APP_TOKEN"
```

## Verify delivery and threading

Start Runtime, invite the bot to a test channel with `/invite @bot-name` and send a message from an allowed account. Follow up in the reply thread and confirm that the conversation stays there.

- The channel uses `apps.connections.open` to obtain the connection URL. Runtime acknowledges messages in `events_api` envelopes after admission. Slack may retry after three seconds. Runtime deduplicates by source message identity.
- Replies reuse the existing `thread_ts`. Outside one-to-one DMs, a new message starts a thread using its `ts`. Each thread has its own context.
- The adapter uses `reactions.add` and `reactions.remove` for outgoing reactions. It processes inbound `message` events. A `reaction_added` event does not start a conversation.

## Capabilities

| Feature | Behavior |
| --- | --- |
| Edit and delete messages | `chat.update` and `chat.delete` |
| Reactions | Controlled by `reactions_enabled` |
| Outgoing files | Unsupported |
| Real-time messages | Socket Mode |
| Long text | The adapter splits messages into chunks of up to 4,000 characters |

## Reconnection

Connection failures trigger delays of 2, 5, 10, 30 and 60 seconds. Retries continue at 60 seconds until the channel connects or stops. A successful connection resets the delay. When Slack rate-limits connection requests, Runtime honors `Retry-After` or waits 300 seconds if the header is missing or invalid.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Connected but no messages | Check subscriptions, channel membership and sender IDs in `allow_from`. |
| Replies appear in the wrong place | Compare `thread_ts` on the original and reply. Check `channel_type`. |
| Socket Mode permission error | Under **Basic Information → App-Level Tokens**, check that the `xapp-` token has `connections:write`. |
