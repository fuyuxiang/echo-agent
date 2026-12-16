# Developing plugins

Build a local plugin that returns a configurable greeting. Create `plugins/my-plugin/` under the Runtime workspace and add these two files.

## Manifest

Save the following as `plugin.yaml`.

```yaml
name: my-plugin
version: "1.0.0"
description: "Return a greeting"
provides:
  tools: [example_greet]
  hooks: [on_agent_start]
kind: integration
config_key: my_plugin
depends_on: []
permissions: [tool.register, hook.register]
```

## Entry point

Save the following as `__init__.py`.

```python
import logging

from echo_agent.plugins import PluginContext
from echo_agent.tools import Tool, ToolResult


class Greeting(Tool):
    name = "example_greet"
    description = "Return the configured greeting."
    parameters = {"type": "object", "properties": {}}
    risk_level = "read_only"

    def __init__(self, greeting):
        self.greeting = greeting

    async def execute(self, params, ctx=None):
        return ToolResult(output=self.greeting)


async def on_start(*args, **kwargs):
    logging.getLogger(__name__).info("Greeting plugin ready")


async def activate(ctx: PluginContext):
    ctx.register_tool(Greeting(ctx.plugin_config.get("greeting", "Hello")))
    ctx.register_hook("on_agent_start", on_start)
```

## PluginContext

| Member | Purpose |
| --- | --- |
| `ctx.config` | Runtime configuration |
| `ctx.workspace` | Workspace path |
| `ctx.publish_outbound(...)` | Publish an outbound event |
| `ctx.subscribe_inbound(...)` | Subscribe to inbound events until deactivation |
| `ctx.register_tool(...)` | Register a tool until deactivation |
| `ctx.register_hook(...)` | Register a lifecycle hook |
| `ctx.plugin_config` | Settings under `plugins.config.{config_key}` |

## Permission modes

```yaml
plugins:
  permissionMode: strict
```

| Mode | Behavior |
|------|----------|
| `strict` | Reject tool/hook registration without the matching declaration |
| `compat` | Give declaration-free legacy plugins default tool/hook registration permissions; explicit declarations are still checked |

!!! warning "Permission declarations are not process isolation"
    Python plugins are trusted in-process code. Only `tool.register` and `hook.register` are enforced at registration; `network`, `subprocess`, and `filesystem.*` are advisory metadata.

## Distribution

1. **Local directory** — place in plugins dir or `plugins.extraDirs`
2. **Python package** — register via `[project.entry-points."echo_agent.plugins"]` in pyproject.toml

## Verify the plugin

Use the [example configuration](using-plugins.md) and run these commands from the same Runtime environment.

```bash
echo-agent plugin list
echo-agent plugin info my-plugin
echo-agent plugin check
```

After activation, ask the agent to call `example_greet`. Expect `Hello` or the value of `plugins.config.my_plugin.greeting`. Use `echo-agent plugin disable my-plugin` to disable the plugin and `echo-agent plugin enable my-plugin` to enable it again.

## Lifecycle

Runtime calls an optional `deactivate(ctx)` at shutdown. Release any resources the plugin owns there.

```mermaid
flowchart TD
    S([Start]) --> A[Discover plugins]
    A --> B{Allowed?}
    B -->|No| X[Skip]
    B -->|Yes| C[Order dependencies]
    C --> D[Load and activate]
    D --> E{Activated?}
    E -->|No| F[Record failure]
    E -->|Yes| G[Run registered tools and hooks]
    G --> H[Deactivate on shutdown]
    X --> T([End])
    F --> T
    H --> T
```
