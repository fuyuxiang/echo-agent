# 开发插件

在 Runtime 工作区创建 `plugins/my-plugin/`，添加以下两个文件，实现一个返回问候语的本地工具。

## 插件清单

将以下内容保存为 `plugin.yaml`。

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

## 入口模块

将以下内容保存为 `__init__.py`。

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

通过 `ctx` 可访问：

| 属性 | 说明 |
|------|------|
| `ctx.config` | 全局 Echo Agent 配置 |
| `ctx.workspace` | 工作区路径 |
| `ctx.publish_outbound(...)` | 发布出站事件 |
| `ctx.subscribe_inbound(...)` | 订阅入站事件，停用时自动解除 |
| `ctx.register_tool(...)` | 注册工具，停用时由 PluginManager 回收 |
| `ctx.register_hook(...)` | 注册生命周期钩子 |
| `ctx.plugin_config` | 本 Plugin 配置（来自 `plugins.config.{config_key}`） |

## 权限模式

```yaml
plugins:
  permissionMode: strict  # strict | compat
```

| 模式 | 行为 |
|------|------|
| `strict` | 缺少 `tool.register` / `hook.register` 声明时拒绝对应注册 |
| `compat` | 未声明任何权限的旧插件默认获得工具/钩子注册权限；显式声明时仍按声明检查 |

!!! warning "权限声明不是进程隔离"
    Python 插件是受信任的进程内代码。只有 `tool.register` 与 `hook.register` 在注册时强制执行；`network`、`subprocess` 和 `filesystem.*` 只是声明性元数据。

## 分发方式

1. **本地目录** — 放置在 plugins 目录或 `plugins.extraDirs` 指定的路径
2. **Python 包** — 通过 pyproject.toml 的 `[project.entry-points."echo_agent.plugins"]` 注册

## 验证插件

使用[示例配置](using-plugins.md)，在同一个 Runtime 环境运行以下命令。

```bash
echo-agent plugin list
echo-agent plugin info my-plugin
echo-agent plugin check
```

激活后，请智能体调用 `example_greet`。结果应为 `Hello` 或 `plugins.config.my_plugin.greeting` 的值。使用 `echo-agent plugin disable my-plugin` 禁用插件，使用 `echo-agent plugin enable my-plugin` 重新启用。

## 生命周期

Runtime 关闭时会调用插件可选的 `deactivate(ctx)`，可在其中释放插件持有的资源。

```mermaid
flowchart TD
    S([开始]) --> A[发现插件]
    A --> B{策略允许？}
    B -->|否| X[跳过插件]
    B -->|是| C[排列依赖顺序]
    C --> D[加载并激活]
    D --> E{激活成功？}
    E -->|否| F[记录失败]
    E -->|是| G[运行已注册能力]
    G --> H[停止时停用]
    X --> T([结束])
    F --> T
    H --> T
```
