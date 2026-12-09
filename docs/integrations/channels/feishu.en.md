# Feishu (Lark)

**Scope: standalone Python Runtime.** For Desktop operations, see the [Desktop guide](../../desktop/index.md).

## Overview

The Feishu channel connects via Event Subscription webhook and REST API for sending messages.

## Configuration

```yaml
channels:
  feishu:
    enabled: true
    apiRegion: feishu  # feishu | lark
    appId: "cli_xxx"
    appSecret: "your-app-secret"
    verificationToken: "your-verification-token"
    encryptionKey: "your-encryption-key"
    webhookPath: "/feishu"
    host: "0.0.0.0"
    port: 8083
    groupPolicy: mention  # mention | all
    botOpenId: "ou_xxx"
```

Use `apiRegion: feishu` for mainland China Feishu (`open.feishu.cn`) and `apiRegion: lark` for global Lark (`open.larksuite.com`). The setting applies to token refresh, sending, replies, and media downloads.

## Capabilities

| Capability | Supported |
|-----------|-----------|
| Edit messages | ❌ |
| Reactions | ❌ |
| File send | ❌ |
| Realtime | ✅ |
| Group chat | ✅ (mention policy) |

## Setup

1. Create an app on the platform for your tenant. [Feishu Open Platform](https://open.feishu.cn/) · [Lark Developer](https://open.larksuite.com/)
2. Get App ID and App Secret
3. Configure Event Subscription URL: `https://your-domain:8083/feishu`
4. Get Verification Token and Encryption Key from event subscription settings
5. Subscribe to `im.message.receive_v1` event

## Authentication

Uses tenant_access_token (auto-refreshed from App ID + Secret).

Inbound callbacks require a Verification Token or Encrypt Key. An empty configuration fails startup and returns 403. Encrypt Key enables raw-body SHA256 signature verification over timestamp + nonce + key + body; a configured Verification Token must also match. Reverse proxies must preserve all `X-Lark-*` signature headers and the original body.

Business events are acknowledged only after Runtime admission; busy/rejected admission returns 503. Native message IDs retain the existing durable turn identity across adapter restarts.

## Common Issues

**Webhook verification fails?**
- Check `verificationToken` matches Feishu console
- Ensure `encryptionKey` is set if encryption is enabled
