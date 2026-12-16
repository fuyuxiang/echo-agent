# Environment variables

The configuration loader in `echo_agent/config/loader.py` maps `ECHO_AGENT_` variables to configuration fields. Some modules also read specific variables directly.

## Configuration overrides

### Naming rules

`_env_overrides()` interprets a name in three steps.

1. Remove the `ECHO_AGENT_` prefix.
2. Lowercase the remaining name.
3. Split on double underscores (`__`) to descend through the configuration.

```bash
export ECHO_AGENT_GATEWAY__PORT=9000
export ECHO_AGENT_TOOLS__PROFILE=coding
export ECHO_AGENT_SECURITY__PROFILE=daemon
```

Keep single underscores in field names. For example, `gateway.api_prefix` becomes `ECHO_AGENT_GATEWAY__API_PREFIX`. The name `ECHO_AGENT_GATEWAY_PORT` maps to the unknown top-level field `gateway_port` and is ignored.

### Find a valid configuration path

The [configuration reference](configuration.md) lists paths under sections including `attachments`, `harness`, `models` and `gateway`. Run `echo-agent config validate` to check overrides and `echo-agent config dump` to inspect the merged configuration.

| Configuration path | Variable | Purpose or default |
| --- | --- | --- |
| `gateway.host` | `ECHO_AGENT_GATEWAY__HOST` | Bind address, `127.0.0.1` |
| `gateway.port` | `ECHO_AGENT_GATEWAY__PORT` | Listener port, `58123` |
| `gateway.api_prefix` | `ECHO_AGENT_GATEWAY__API_PREFIX` | API prefix, `/api/v1` |
| `tools.profile` | `ECHO_AGENT_TOOLS__PROFILE` | Tool profile, `full` |
| `security.profile` | `ECHO_AGENT_SECURITY__PROFILE` | Deployment profile, `personal_cli` |
| `permissions.approval.mode` | `ECHO_AGENT_PERMISSIONS__APPROVAL__MODE` | Approval mode, `smart` |
| `execution.network_policy` | `ECHO_AGENT_EXECUTION__NETWORK_POLICY` | Outbound network policy |
| `models.default_model` | `ECHO_AGENT_MODELS__DEFAULT_MODEL` | Default model ID |

The packaged configuration sets `execution.default_executor` to `local` and `execution.network_policy` to `allow`. Their schema defaults are `sandbox` and `deny` respectively. The separate `tools.exec.host` field defaults to `sandbox`.

### Scalar values

Pydantic converts strings to the declared types during validation. Use digits for integers and `true` or `false` for booleans. Invalid conversions produce a configuration error at startup.

```bash
export ECHO_AGENT_GATEWAY__PORT=9000
export ECHO_AGENT_CHANNELS__TELEGRAM__ENABLED=false
```

String fields keep their literal values, even if a token looks like `false`, `null` or `[]`.

```bash
export ECHO_AGENT_CHANNELS__TELEGRAM__TOKEN=false
```

### Lists and nested objects

The loader parses JSON for list and dictionary fields based on their schema type. Invalid JSON remains a string until validation identifies the offending field.

```bash
export ECHO_AGENT_GATEWAY__AUTH__ADMIN_TOKENS='["ephemeral-token"]'
export ECHO_AGENT_TOOLS__DENY='["exec", "process"]'
export ECHO_AGENT_MODELS__MODEL_WINDOWS='{"gpt-4": 128000}'
```

For dictionaries of nested models such as `tools.mcp_servers` and `gateway.platforms`, supply a whole JSON object or address individual entries by key.

```bash
export ECHO_AGENT_TOOLS__MCP_SERVERS__MYSRV__COMMAND=python
export ECHO_AGENT_TOOLS__MCP_SERVERS__MYSRV__ARGS='["-m", "myserver"]'
```

Use YAML for keys containing `__` because the environment parser treats it as a path separator.

## Loading precedence

`load_config()` merges four sources in this order. Later values override matching fields and leave sibling fields intact.

1. Packaged defaults in `echo_agent/config/default.yaml`.
2. The user configuration file.
3. Environment variables with the `ECHO_AGENT_` prefix.
4. Explicit overrides supplied by the caller.

The loader normalizes `networkPolicy` and `network_policy` to the same key in memory. It leaves the file untouched. Within each search directory it checks `echo-agent.yaml`, `echo-agent.yml`, `config.yaml` and `config.yml` in that order.

## Direct runtime variables

| Variable | Purpose |
| --- | --- |
| `ECHO_AGENT_CREDENTIAL_KEY` | Default key variable for credential encryption. Change its name with `credentials.encryption_key_env`. |
| `ECHO_AGENT_DISABLE_LAZY_INSTALLS` | Set to `1` to disable on-demand installation of dependencies. |
| `ECHO_AGENT_SETUP_HANDLES_SERVICE` | The installer sets this to `1`. When running as root on Linux, the wizard leaves system service registration to the installer. |

## Provider credentials

The `_API_KEY_ENV` mapping in `echo_agent/models/providers/__init__.py` provides these conventional names.

| Provider | Variable |
| --- | --- |
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `gemini` / `google` | `GOOGLE_API_KEY` or `GEMINI_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |

`bedrock` / `aws` use the AWS SDK credential chain. Relevant settings include `AWS_ACCESS_KEY_ID`, `AWS_REGION`, `AWS_PROFILE` and `AWS_WEB_IDENTITY_TOKEN_FILE`. FAL.ai image generation uses `FAL_KEY`.

### Select a custom variable

Set `api_key_env` on the provider and replace the example model ID.

```yaml
models:
  providers:
    - name: openai
      api_key_env: MY_HOST_INJECTED_KEY
      models: ["my-model-id"]
```

An explicit `api_key` (`apiKey`) takes precedence over `api_key_env` (`apiKeyEnv`), then provider-specific discovery. Whether a key is optional depends on the provider.

!!! warning "Literal strings in YAML"
    The general loader treats `api_key: "${ANTHROPIC_API_KEY}"` literally. Use `api_key_env` or automatic discovery. If you store a key in a file, restrict access to the owner (`chmod 600`).

## Examples

### Docker Compose

These fields are an excerpt from the [deployment template](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/deploy/compose.yaml). Keep its build, volume and authentication settings. Compose expands `${OPENAI_API_KEY}`. The container listens on `0.0.0.0` while the host publishes the port on loopback. See [Security hardening](../operations/security-hardening.md) before allowing remote connections.

```yaml
services:
  echo-agent:
    environment:
      ECHO_AGENT_GATEWAY__HOST: "0.0.0.0"
      ECHO_AGENT_GATEWAY__PORT: "58123"
      ECHO_AGENT_SECURITY__PROFILE: public_gateway
      OPENAI_API_KEY: ${OPENAI_API_KEY}
    ports:
      - "127.0.0.1:58123:58123"
```

### systemd

```ini
[Service]
Environment=ECHO_AGENT_SECURITY__PROFILE=daemon
Environment=ECHO_AGENT_GATEWAY__PORT=58123
EnvironmentFile=/etc/echo-agent/credentials.env
```

### Override a single invocation

```bash
ECHO_AGENT_TOOLS__PROFILE=minimal echo-agent run
```

## Related pages

- [Configuration reference](configuration.md)
- [Security profile matrix](security-profile-matrix.md)
