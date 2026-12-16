# Using plugins

Plugins can register tools, subscribe to messages and respond to lifecycle events. Runtime reserves `provides.commands` for future use and does not register commands from this field.

!!! warning "Install only plugins you trust"
    Python plugins run as trusted in-process code. Runtime checks `tool.register` and `hook.register` at registration. The `network`, `subprocess` and `filesystem.*` declarations are metadata and provide no OS isolation. For isolation, run a separate process or container and connect through [MCP](../mcp.md).

## Installation and discovery

Install the package in the Python environment that runs Runtime, or put a directory containing `plugin.yaml` and `__init__.py` under a search path. Runtime scans these sources in order and keeps the last entry for each manifest `name`.

1. The `echo_agent.plugins` entry points in installed packages.
2. The user directory `~/.echo-agent/plugins/`.
3. The `plugins/` directory in the current workspace.
4. Directories listed in `plugins.extra_dirs`.

## Configuration

```yaml
plugins:
  enabled: true
  extra_dirs: ["./my-plugins"]
  allow: ["my-plugin"]
  deny: []
  trusted_plugins: []
  permission_mode: strict
  config:
    my_plugin:
      greeting: "Hello"
```

| Field | Effect |
| --- | --- |
| `enabled` | Set to `false` to disable plugins globally |
| `extra_dirs` | Add search paths |
| `allow` | A nonempty list restricts loading to these names. An empty list allows all names |
| `deny` | Block these names even if they also appear in `allow` |
| `trusted_plugins` | Skip registration permission prechecks for these plugins. Process isolation stays the same |
| `permission_mode` | `strict` requires explicit permissions. `compat` accommodates older plugins without declarations |
| `config` | Supply settings under the manifest’s `config_key` or the plugin name |
| `required` | Stop startup if a listed plugin fails to activate |

## Startup and verification

Runtime filters plugins, orders dependencies using `depends_on`, loads the modules and calls `activate(ctx)`. A plugin can declare environment variables in `plugin.yaml`.

```yaml
requires_env:
  - MY_API_KEY
```

Missing variables prevent activation. Run these commands in the Gateway environment, replacing `my-plugin` with the manifest name.

```bash
echo-agent plugin list
echo-agent plugin info my-plugin
echo-agent plugin check
```

Use `echo-agent plugin enable my-plugin` or `echo-agent plugin disable my-plugin` to change the setting. After restarting, check the activation log and ask the agent to call a registered tool. Verify the tool result.

## Troubleshooting

- **Plugin inactive.** Check manifest syntax, imports, environment variables, name filters and dependencies. Look for missing dependencies or cycles.
- **Tool name conflict.** The registry rejects duplicate names and reserved built-in aliases. The original tool stays registered and the conflicting plugin fails activation. Prefix tool names with the plugin name.

### Restore a directory plugin that uses `pydantic-settings` { #restore-directory-plugin-dependencies }

The base Runtime install no longer includes `pydantic-settings`. If a directory plugin reports `No module named 'pydantic_settings'` after a clean install or a virtual environment rebuild, install the dependency in the Python environment that runs Gateway. A plugin listed under `plugins.required` will stop Runtime startup if it fails to load.

For a systemd user service, run `systemctl --user cat echo-agent` and find the Python path in `ExecStart`. Use `systemctl cat echo-agent` for a system service. On macOS, use the first `ProgramArguments` entry in `~/Library/LaunchAgents/com.echo-agent.gateway.plist`. For foreground or container deployments, use the same Python environment that starts the Runtime.

Replace the example path with the actual one. For installations created by the source installer, Python is typically at `venv/bin/python` under the install directory.

```bash
runtime_python=/path/to/venv/bin/python
uv pip install --python "$runtime_python" 'pydantic-settings>=2.0'
"$runtime_python" -m echo_agent plugin check
```

If the environment uses pip, run `"$runtime_python" -m pip install 'pydantic-settings>=2.0'` for the install step. Pass the service's `--workspace` and `--config` to the plugin check if it uses custom paths. Once the check reports `OK` for the plugin, restart the Runtime, confirm activation in the Gateway logs, and try one of the plugin's features. Packaged plugins should declare their dependencies in their own package metadata.

## Next steps

See [Developing plugins](developing-plugins.md) or the [plugin API](../../development/plugin-api.md).
