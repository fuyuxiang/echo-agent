# WhatsApp

Runtime receives messages from the WhatsApp Business Cloud API through a webhook.

## Configuration

```yaml
channels:
  whatsapp:
    enabled: true
    phoneNumberId: "your-phone-number-id"
    accessToken: "your-access-token"
    appSecret: "your-meta-app-secret"
    verifyToken: "your-verify-token"
    webhookPath: "/whatsapp"
    host: "0.0.0.0"
    port: 8085
```

## Capabilities

| Capability | Supported |
|-----------|-----------|
| Edit messages | ❌ |
| Reactions | ❌ |
| File send | ✅ |
| Realtime | ✅ |
| Group chat | ✅ |

Group chat requires Meta Cloud API Groups support on the business number. Group messages and replies use the group ID, while the sender allowlist checks the participant's number. By default, `group_policy: mention` requires `@` followed by the bot's full number, optionally with a leading `+`. A participant can answer their pending clarification in the same group or use an approval command without mentioning the bot. Set `group_policy: all` to accept all group messages from allowed senders. Each channel instance uses one `phoneNumberId`.

Messages and scheduled tasks that target the current group keep its group route. For an explicit primary or backup target in another group, use `group:<group ID>`. Use a phone number for an individual recipient.

## Setup

1. Create an app at [Meta for Developers](https://developers.facebook.com/)
2. Add WhatsApp product
3. Obtain the Phone Number ID, access token and app secret. Runtime verifies the `X-Hub-Signature-256` header on each POST with the app secret.

## Webhook configuration

1. Set the callback URL to `https://your-domain/whatsapp`.
2. Set Verify Token to match `verifyToken` in your configuration.
3. Subscribe to `messages` events.

Both `verifyToken` (subscription setup) and `appSecret` (POST HMAC authentication) are required. The channel refuses to start without these credentials and rejects unauthenticated callbacks. Admission failure returns 503, and a native redelivery retains its server event identity.

Local files are uploaded first and sent by the returned media ID. HTTP(S) media can use links. Text and attachments share durable part receipts. Server errors, transport failures and missing message IDs remain unknown outcomes, with automatic replay withheld until the platform result is resolved in Dashboard delivery recovery.

## Troubleshooting

- **No messages arrive.** Check that Meta can reach the callback URL, that the verify token matches and that you subscribed to `messages`.
- **Sending fails.** Check the access token expiry and include the international country code in the recipient’s phone number.
