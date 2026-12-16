# Security hardening

Configure sender identity, API access, tool permissions and data protection separately. The examples start with a background service listening on loopback.

## Deployment checklist

| Check | How to verify |
| --- | --- |
| Identity and tokens | Check allowed users and verify API and management operations with their respective tokens. |
| Network | Review listener addresses, proxy, TLS, Host and browser origins. |
| Tools | Confirm both profiles, denied tools and unattended policy. |
| Storage | Restrict workspace and key access. Test restore from backup. |
| Operations | Review readiness, approval records, terminal task states and delivery receipts. |

## Authentication modes

`gateway.auth.mode` controls platform and user identity. Configured API and admin token checks apply independently.

| Mode | Use case | Behavior |
| --- | --- | --- |
| `open` | Isolated local development | Allows sender identities while retaining configured token checks |
| `allowlist` | Known users | Accepts identities in `allowed_users` or supported local identities |
| `pairing` | Enroll users on demand | Binds a platform and user with a temporary code and retains the allowlist as a fallback |

### Pairing

```yaml
gateway:
  auth:
    mode: pairing
    pairing_ttl_seconds: 300
    allowed_users: ["cli:local"]
```

In this example a code lasts 300 seconds. Pairing binds an identity without issuing an API token. The five-failure lockout applies to pairing verification. Membership in `admin_users` does not replace an HTTP admin token.

### Tokens

Generate distinct random values for `api_tokens` and `admin_tokens`. The default header is `X-Echo-Agent-Token`. Change it with `token_header`. API tokens cover reads and chat. Configuration changes and service management require admin tokens.

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Store tokens in a protected configuration file or the service environment. The following examples show the JSON list syntax for environment overrides. Replace the placeholders and keep real values out of shell history, logs and version control.

```bash
export ECHO_AGENT_GATEWAY__AUTH__API_TOKENS='["replace-with-random-read-token"]'
export ECHO_AGENT_GATEWAY__AUTH__ADMIN_TOKENS='["replace-with-random-admin-token"]'
```

## Listener and browser origins

The default listener is `127.0.0.1:58123`. Use SSH forwarding for remote administration. For a reverse proxy, terminate TLS at the ingress, limit access and list the browser-facing hostnames in `allowed_hosts`. For cross-origin frontends include the scheme and any nondefault port in `allowed_origins`.

```yaml
gateway:
  auth:
    allowed_hosts: ["localhost", "127.0.0.1", "agent.example.com"]
    allowed_origins: ["https://dashboard.example.com"]
```

Non-loopback listeners require `api_tokens`. A proxy’s loopback address does not establish the end user’s identity. Native clients without an Origin or browser source markers still face token and identity checks. See [Gateway authentication](../integrations/gateway/authentication.md) and [reverse proxy](../integrations/gateway/reverse-proxy.md).

## Tool and approval policy

### Deployment profile

`security.profile` adds restrictions by tool name and capability to the selected tools.

| Value | Use case |
| --- | --- |
| `personal_cli` | Single-user local access, the default |
| `daemon` | Background service. Denies process execution, skill scripts and MCP calls by default |
| `public_gateway` | Exposed gateway. Adds restrictions on file writes, scheduling and workflows |

### Tool selection

| `tools.profile` | Scope |
| --- | --- |
| `minimal` | Basic queries and reads |
| `messaging` | Adds memory and media generation |
| `coding` | Adds file writes, orchestration and scheduling |
| `full` | Default. Includes all registered tools subject to other policies |

`tools.deny` blocks named tools first. A nonempty `tools.allow` replaces the profile list. Otherwise `tools.also_allow` extends it. This example disables `cronjob`. See the [security profile matrix](../reference/security-profile-matrix.md) for the complete decision order.

```yaml
tools:
  profile: coding
  deny: [cronjob, exec, execute_code]
  also_allow: [web_search]
```

### Risk and approval

- `READ_ONLY`, `WRITE`, `EXEC` and `DANGEROUS` describe tool risk. Allowed tools still undergo path, guard and approval checks at execution. `auto_deny` takes precedence over earlier approvals, trusted channels and `mode: off`.
- `coding` includes `cronjob`. When scheduling is enabled, check each job’s content and destination before authorizing unattended execution. Dangerous operations cannot approve themselves. Keep a terminal client available for approvals and clarifications.
- Smart Approval rejects unavailable, truncated or filtered judgments. See [Tools and permissions](../guides/tools-permissions.md).

The `sandbox` backend copies the working directory. Python plugins run in the Runtime process. Use a suitable container or remote environment for OS isolation. Network policy filters tool capabilities. Enforce controls for arbitrary shell and SDK traffic in the deployment environment.

## File permissions and recovery

On Linux or macOS, these commands assume the current user owns the workspace. Adjust the paths and ensure the service account retains access.

```bash
chmod 700 ~/.echo-agent ~/.echo-agent/data
chmod 600 ~/.echo-agent/echo-agent.yaml
ls -ld ~/.echo-agent ~/.echo-agent/data ~/.echo-agent/echo-agent.yaml
```

CredentialManager requires encryption by default. Supply the key through the configured environment variable or keep it in `.credential_key`. Preserve the matching key in backups. Credentials in YAML remain unencrypted and the general loader leaves `${VAR}` literal. See [Environment variables](../reference/environment-variables.md) and [Security model](../concepts/security-model.md).

File checkpoints cover only part of the data. Take a consistent SQLite backup alongside memory, source documents, skills, configuration and keys. See [Backup and restore](backup-restore.md).

## Background service example

Merge this fragment into your configuration with the token settings above. Adjust `allowed_users` for your identities.

```yaml
security:
  profile: daemon
tools:
  profile: coding
  restrict_to_workspace: true
gateway:
  host: 127.0.0.1
  port: 58123
  auth:
    mode: allowlist
    allowed_users: ["cli:local"]
    allowed_hosts: ["localhost", "127.0.0.1"]
permissions:
  approval:
    mode: manual
    cli_auto_approve: false
    unattended_policy: deny
```

## Monitoring

Validate the configuration with `echo-agent config validate`. After startup, review readiness, authentication and tool audit failures, terminal task states and delivery recovery. Cost controls require `cost.enabled` and a nonzero budget. Configure ingress rate limits and resource alerts in the deployment environment as needed.
