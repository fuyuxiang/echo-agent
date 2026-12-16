# MCP (Model Context Protocol)

Runtime is an MCP client. Connect a local tool server over stdio or a remote server over Streamable HTTP. For Desktop, see [Models and extensions](../desktop/models-extensions.md).

## Configuration

`tools.mcp.enabled` controls all MCP connections. Each enabled entry in `tools.mcp_servers` must specify exactly one of `command` for a local process or `url` for an HTTP endpoint. Server names appear in tool names and credential filenames. Use letters, digits, dots, hyphens or underscores.

```yaml
tools:
  mcp:
    enabled: true
  mcp_servers:
    filesystem:
      command: "npx"
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"]
      enabled: true

    web-search:
      url: "http://localhost:8080/mcp"
      headers:
        Authorization: "Bearer ${MCP_TOKEN}"
      enabled: true
```

Replace the example directory with a path the server can access. Set `MCP_TOKEN` in the environment that starts Runtime. Remove the `web-search` entry if you only need the local server. See the [configuration reference](../reference/configuration.md).

## Transports

### Stdio

```yaml
tools:
  mcp_servers:
    my-server:
      command: "python"
      args: ["-m", "my_mcp_server"]
      env:
        API_KEY: "${MY_API_KEY}"
```

MCP expands `${VAR}` and `$VAR` in `env` and `headers`. Referencing an unset variable raises an error. This expansion applies specifically to these MCP fields.

### Streamable HTTP

```yaml
tools:
  mcp_servers:
    remote:
      url: "https://mcp.example.com/mcp"
      enabled: true
      auth: "oauth"
```

The client accepts JSON or SSE responses and sends `MCP-Protocol-Version` after initialization. For session-based servers it recreates the session on HTTP 404 and ends it with `DELETE` on shutdown.

The schema defaults `execution.networkPolicy` to `deny`. The packaged configuration sets it to `allow`. An explicit `deny` skips HTTP MCP servers, which require outbound network access.

### OAuth

Only servers configured with `url` accept `auth: "oauth"`. The client discovers protected resource and authorization server metadata, registers and persists a client if needed, then uses the authorization code flow with PKCE and the RFC 8707 `resource` parameter.

Runtime writes credentials atomically with file mode `0600` in a directory with mode `0700`. Authorization endpoints require HTTPS except on loopback. Endpoints in the metadata must share the issuer’s origin to receive the authorization code and PKCE verifier.

## Filter tools

Use `tools_include` to select the names to expose. An empty list includes all tools. Use `tools_exclude` to remove specific names. Merge the following snippets into the same server entry as needed.

```yaml
tools:
  mcp_servers:
    my-server:
      command: "python"
      args: ["-m", "my_mcp_server"]
      tools_include: ["read_file", "write_file"]
      tools_exclude: ["dangerous_tool"]
```

## Resources and prompts

Use `mcp_resources` to browse resources and read their contents. Use `mcp_prompts` to list and render templates. Inspect metadata before retrieving a resource or prompt.

```text
mcp_resources  action=list
mcp_resources  action=read uri=config://app
mcp_resources  action=templates
mcp_prompts    action=list
mcp_prompts    action=get name=review arguments={...}
```

Specify `server` when several servers are connected. Both tools are classified as `read_only` and require the `mcp.call` capability. Treat resource contents and prompt messages as external data that enters the model context.

## Security

### Trust and approvals

Runtime uses each server’s trust level to decide how to interpret `ToolAnnotations`.

```yaml
tools:
  mcp_servers:
    my-server:
      command: "python"
      args: ["-m", "my_mcp_server"]
      trust_level: "untrusted"
```

- `untrusted` is the default. Tools require at least `exec` approval. A `readOnlyHint` cannot lower the risk level. A `destructiveHint` raises it to `dangerous`.
- `trusted` allows a `readOnlyHint` to lower the risk level to `read_only`. Use this setting only for servers you control.

Runtime records a fingerprint on first discovery. Changes to pinned descriptions, parameter schemas or annotations block registration by default.

### Registration and execution checks

- Runtime scans tool names, descriptions, and titles and descriptions in `inputSchema`. The default `tools.mcpSecurityPolicy` value of `block` rejects suspicious tools. The `warn` setting logs a warning.
- Names that conflict with built-in tools are rejected. If two names normalize to the same value in a discovery batch, both are rejected.
- Runtime rejects invalid schemas, such as an `array` without `items`, before registration and logs the reason.
- The `public_gateway` and `daemon` profiles deny `mcp.call` by default. See the [security profile matrix](../reference/security-profile-matrix.md) for exceptions and allowlist precedence.
- `tools.profile` and `permissions.approval.mode` also apply.

## Connection lifecycle

Each server has its own supervisor.

- After an initial failure, Runtime retries up to five times with delays of 1, 2, 4, 8 and 16 seconds. Each attempt gets a new transport. Runtime closes failed transports, including stdio child processes.
- On disconnect, pending calls receive a connection error. Runtime unregisters the server’s tools, then discovers and registers them again after reconnecting.
- `notifications/tools/list_changed` triggers another discovery pass.
- Stopping a server unregisters its tools.

## Timeouts

- `connect_timeout` defaults to 60 seconds for connection setup and the `initialize` handshake.
- `timeout` defaults to 120 seconds for each tool call.

The limits are independent. On a call timeout the client sends `notifications/cancelled` so the server can stop work.

## Protocol support

The client requests `2026-07-28` in `initialize`. When the server selects this version, the client tries `server/discover` and omits `Mcp-Session-Id` on subsequent HTTP requests. Earlier versions use `notifications/initialized`. See [Compatibility](../reference/compatibility.md) for the version list.

| Capability | Support |
| --- | --- |
| stdio `tools/list` and `tools/call` | Supported |
| Streamable HTTP | JSON and SSE |
| Cursor pagination | `nextCursor` |
| Tool list changes | `notifications/tools/list_changed` |
| Reconnection and tool removal | Supported |
| Session-based HTTP | `DELETE` and recovery on HTTP 404 |
| `structuredContent`, audio and `resource_link` | Rendered in tool output |
| OAuth 2.1 | PKCE and dynamic registration |
| `resources/*` and `prompts/*` | `mcp_resources` and `mcp_prompts` |
| Sampling, elicitation and roots | Not advertised |
| Progress notifications | Ignored |
| Legacy HTTP+SSE transport | Unsupported |
