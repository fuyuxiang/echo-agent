# Using Plugins

**Scope: standalone Python Runtime.** For Desktop operations, see the [Desktop guide](../../desktop/index.md).

Guide to installing and managing Echo Agent plugins.

---

## Overview

Plugins extend Echo Agent with additional tools, hooks, and integrations beyond the built-in capabilities.

## Configuration

```yaml
plugins:
  enabled: true
  allow: []            # allowlist (empty = allow all)
  deny: []             # blocklist
  extraDirs: []        # additional plugin directories
  trustedPlugins: []   # bypass manifest registration-permission checks
  permissionMode: compat  # strict | compat
  config:
    my-plugin:
      apiKey: "..."
```

## CLI Commands

```bash
echo-agent plugin list          # List all plugins
echo-agent plugin info <name>   # Show plugin details
echo-agent plugin enable <name>  # Enable a plugin
echo-agent plugin disable <name> # Disable a plugin
echo-agent plugin check          # Verify all plugins
```

## Installing Plugins

### From Directory

Place the plugin folder in the plugins directory or add to `extraDirs`:

```yaml
plugins:
  extraDirs: ["/path/to/my-plugins"]
```

#### Restore a directory plugin that uses `pydantic-settings` { #restore-directory-plugin-dependencies }

The base Runtime install no longer includes `pydantic-settings`. If a directory plugin reports `No module named 'pydantic_settings'` after a clean install or a virtual environment rebuild, install the dependency in the Python environment that runs Gateway. A plugin listed under `plugins.required` will stop Runtime startup if it fails to load.

For a systemd user service, run `systemctl --user cat echo-agent` and find the Python path in `ExecStart`. Use `systemctl cat echo-agent` for a system service. On macOS, use the first `ProgramArguments` entry in `~/Library/LaunchAgents/com.echo-agent.gateway.plist`. For foreground or container deployments, use the same Python environment that starts the Runtime.

Replace the example path with the actual one. For installations created by the source installer, Python is typically at `venv/bin/python` under the install directory.

```bash
runtime_python=/path/to/venv/bin/python
uv pip install --python "$runtime_python" 'pydantic-settings>=2.0'
"$runtime_python" -m echo_agent plugin check
```

If the environment uses pip, run `"$runtime_python" -m pip install 'pydantic-settings>=2.0'` for the install step. Pass the service's `--workspace` and `--config` to the plugin check if it uses custom paths. Once the check reports `OK` for the plugin, restart the Runtime, confirm activation in the Gateway logs, and try one of the plugin's features. Packaged plugins should declare their dependencies in their own package metadata.

### From Python Package

Install the package that declares the `echo_agent.plugins` entry point:

```bash
pip install echo-agent-plugin-example
```

## Allow/Deny Lists

Control which plugins load:

```yaml
plugins:
  allow: [trusted-plugin-1, trusted-plugin-2]  # only these load
  deny: [unwanted-plugin]  # these never load
```

A non-empty `allow` restricts loading to the listed plugins. When a plugin appears in both lists, **`deny` wins** — filtering checks the blocklist first and skips the plugin without consulting the allowlist.

!!! danger "Python plugins are trusted in-process code"
    Plugins run in the same Python process as Echo Agent. The permission mechanism enforces `tool.register` and `hook.register` when a plugin registers capabilities; `network`, `subprocess`, and `filesystem.*` are advisory manifest metadata, not an OS-level sandbox. Install only trusted plugins. Run untrusted code in a separate process or container and expose it through MCP. `trustedPlugins` only bypasses registration-permission checks; it does not add or remove code isolation.
