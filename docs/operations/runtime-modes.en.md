# Runtime Modes

Start a new Runtime with `run` or `gateway`. Use `cli` to connect to an existing Gateway.

| Command | Gateway | Process management | Use |
|---|---|---|---|
| `echo-agent run` | Enabled when `gateway.enabled: true` | Current terminal | Local use and debugging |
| `echo-agent gateway` | Enabled | Current terminal | Foreground Gateway |
| `echo-agent gateway install`, `start` | Enabled | systemd or launchd | Background service |
| `echo-agent cli` | Connects to existing Gateway | Current terminal | Additional terminal clients |

## One Runtime per workspace

`run` and `gateway` hold the same workspace lock to protect the database and avoid duplicate replies. If setup already started Gateway, open the [Playground](http://127.0.0.1:58123/playground) or use `echo-agent cli`. Check an installed service with `echo-agent gateway status`.

Before switching modes, stop the foreground process with `Ctrl+C` or the managed service with `echo-agent gateway stop`. For separate instances, use [different workspaces and ports](deployment.md).

## Local run

```bash
echo-agent run
```

Enter a task at the prompt. Non-interactive standard input disables the local CLI channel. Set logging level through `observability.log_level` or `ECHO_AGENT_OBSERVABILITY__LOG_LEVEL`. See [filesystem layout](../reference/filesystem-layout.en.md) for configuration lookup.

## Gateway service

To run in the foreground, use `echo-agent gateway`. To register and start a background service instead, run the following in your activated environment.

```bash
echo-agent gateway install
echo-agent gateway start
echo-agent gateway status
echo-agent gateway logs --follow
```

The Gateway defaults to `127.0.0.1:58123` and an HTTP API prefix of `/api/v1`. It accepts WebSocket sessions and Dashboard connections. Management endpoints and message ingestion have different authorization checks. `gateway.auth.mode` (`open`, `allowlist`, or `pairing`) controls user authorization; `gateway.auth.api_tokens` controls API-token checks. An ordinary API token does not create full multi-tenant resource isolation. See [Gateway authentication](../integrations/gateway/authentication.en.md) and the [security model](../concepts/security-model.en.md).

See [background service](background-service.en.md) for install paths, stop timeout, and environment handling.

## CLI client

```bash
echo-agent cli
echo-agent cli --tui
echo-agent cli --port 58123 --token your-api-token
```

The CLI client connects to a local Gateway over WebSocket; it does not run another Agent. The inline terminal UI is the default; `--tui` selects the full-screen UI. Start the Gateway first. SSH port forwarding can expose a remote deployment through local loopback.
