# 使用插件

插件可以注册工具、订阅消息并响应生命周期事件。`provides.commands` 是保留字段，Runtime 不会据此注册命令。

!!! warning "仅安装可信代码"
    Python 插件是受信任的进程内代码。Runtime 在注册时检查 `tool.register` 和 `hook.register`。`network`、`subprocess`、`filesystem.*` 是清单元数据，无法隔离系统资源。需要进程隔离时，可在独立进程或容器中运行服务，通过 [MCP](../mcp.md) 连接。

## 安装与发现

在运行 Runtime 的 Python 环境中安装插件包，或把含有 `plugin.yaml` 和 `__init__.py` 的插件目录放在搜索路径下。Runtime 按以下顺序扫描，清单中 `name` 相同时采用最后发现的条目。

1. Python 包声明的 `echo_agent.plugins` 入口点。
2. 用户目录 `~/.echo-agent/plugins/`。
3. 当前工作区的 `plugins/` 目录。
4. `plugins.extra_dirs` 中列出的目录。

## 配置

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

| 字段 | 作用 |
| --- | --- |
| `enabled` | 设为 `false` 关闭插件系统 |
| `extra_dirs` | 增加搜索目录 |
| `allow` | 非空时只加载指定名称。空列表不限制名称 |
| `deny` | 排除指定名称，优先于 `allow` |
| `trusted_plugins` | 跳过指定插件的注册权限预检，不改变进程隔离方式 |
| `permission_mode` | `strict` 要求声明权限，`compat` 兼容未声明权限的旧插件 |
| `config` | 按清单的 `config_key` 或插件名称提供配置 |
| `required` | 列出的插件未能激活时阻止 Runtime 启动 |

## 启动与验证

Runtime 先过滤插件，按 `depends_on` 对依赖排序，再加载模块并调用 `activate(ctx)`。插件可以在 `plugin.yaml` 声明需要的环境变量。

```yaml
requires_env:
  - MY_API_KEY
```

缺少变量会阻止激活。在启动 Gateway 的环境中运行以下命令，将 `my-plugin` 换成清单中的名称。

```bash
echo-agent plugin list
echo-agent plugin info my-plugin
echo-agent plugin check
```

使用 `echo-agent plugin enable my-plugin` 或 `echo-agent plugin disable my-plugin` 更改启用状态。重启后在日志中确认激活结果，再让智能体调用一个已注册工具并核对输出。

## 常见问题

- **插件未激活**。检查清单格式、模块导入、环境变量、名称过滤和依赖。依赖缺失或循环引用都会影响激活。
- **工具名称冲突**。注册表拒绝重复名称及内置工具保留别名。原工具保持不变，冲突插件激活失败。建议给工具加上插件前缀。

### 目录插件缺少 `pydantic-settings` { #restore-directory-plugin-dependencies }

Runtime 基础安装已移除 `pydantic-settings`。如果全新安装或重建虚拟环境后，原有目录插件报 `No module named 'pydantic_settings'`，请在运行 Gateway 的 Python 环境中补装。`plugins.required` 中的插件如果加载失败，Runtime 会中止启动。

systemd 用户服务可通过 `systemctl --user cat echo-agent` 查看 `ExecStart` 中的 Python 路径。系统级服务用 `systemctl cat echo-agent`。macOS 可在 `~/Library/LaunchAgents/com.echo-agent.gateway.plist` 的 `ProgramArguments` 第一项找到路径。前台或容器运行时，使用启动 Runtime 的环境中的 Python。

将下列路径替换成实际值。使用源码安装脚本时，通常是安装目录下的 `venv/bin/python`。

```bash
runtime_python=/path/to/venv/bin/python
uv pip install --python "$runtime_python" 'pydantic-settings>=2.0'
"$runtime_python" -m echo_agent plugin check
```

如果该环境使用 pip 管理依赖，可改用 `"$runtime_python" -m pip install 'pydantic-settings>=2.0'`。服务如使用了自定义 `--workspace` 或 `--config`，插件检查也应传入相同参数。检查显示目标插件为 `OK` 后，重启 Runtime，在 Gateway 日志中确认插件已激活，再试用它提供的一项功能。通过 Python 包发布的插件应在自己的包元数据中声明依赖。

## 下一步

参阅[插件开发指南](developing-plugins.md)或[插件 API](../../development/plugin-api.md)。
