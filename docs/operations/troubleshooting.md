# 故障排查

在 Runtime 所在的虚拟环境执行以下命令。分享输出前，先移除密钥、令牌、私人路径和消息正文。

```bash
echo-agent --version
echo-agent config validate
echo-agent config explain gateway.port
echo-agent doctor
echo-agent status
```

## 安装与启动

| 现象 | 首先检查 |
| --- | --- |
| 找不到 `echo-agent` | 激活原虚拟环境，执行 `python -m pip show echo-agent` 和 `python -m echo_agent --version` |
| 向导测试模型失败 | 核对服务地址、凭据、模型 ID 和网络连接。`config validate` 检查的是本地配置 |
| 工作区已锁定或端口被占用 | 查看前台终端，后台服务用 `echo-agent gateway status` 检查。已有 Gateway 时直接使用 `echo-agent cli` 或打开 [Playground](http://127.0.0.1:58123/playground) |

向导已启动后台服务时，按[运行模式](runtime-modes.md)切换到前台。后台日志可用 `echo-agent gateway logs --follow` 查看。

## Gateway 无法启动

- 查看启动错误和服务日志，确认监听端口没有被占用。
- 运行 `echo-agent config validate`；检查 `gateway.host`、`gateway.port` 及生效的配置文件。默认监听地址是 `127.0.0.1:58123`。
- 绑定 `0.0.0.0`、`::` 或其他非回环地址时，至少要配置 `gateway.auth.api_tokens`；否则启动会被拒绝。
- 后台服务安装时会固化工作区和配置路径。若路径或 Python 环境改变，确认路径后运行 `echo-agent gateway install --force` 并重启服务。
- SQLite 表结构迁移在数据库初始化时自动执行；`echo-agent migrate` 不是数据库修复或表结构升级命令。

## CLI 连接失败

```bash
echo-agent gateway status
curl -v http://127.0.0.1:58123/api/v1/health
curl -H 'X-Echo-Agent-Token: your-token' http://127.0.0.1:58123/api/v1/capabilities
```

健康接口可检查端口和进程；`capabilities` 可检查配置了令牌时的 API 认证。若端口被 `gateway.port` 或 `--port` 改写，应同步修改 URL。`echo-agent cli` 连接本机 Gateway；检查 `--port`、`--token` 和正在运行的实例。浏览器请求被拒绝时，还要核对 `gateway.auth.allowed_hosts`、`allowed_origins` 以及代理传来的 Host/Origin。

## Dashboard 与消息通道

| 现象 | 检查方法 |
| --- | --- |
| 返回 401 或 403 | 确认 API 令牌在 `gateway.auth.api_tokens` 中。管理操作使用 `admin_tokens`。配对验证连续失败五次的锁定仅针对配对。 |
| 页面空白 | 先检查健康接口和浏览器控制台。源码部署缺少前端产物时运行 `echo-agent dashboard build`。 |
| 通道没有收到消息 | 用 `echo-agent status` 检查启用状态。核对凭据、`allow_from`、连接日志和事件订阅。 |
| 收到重复消息 | 排查重复运行的实例，对照原消息 ID、回合状态与平台重投记录。 |

## 模型请求失败或超时

以下命令会启动前台实例，启动前先停止同一工作区中的后台实例。结束调试后按 `Ctrl+C`，再查看费用。

```bash
ECHO_AGENT_OBSERVABILITY__LOG_LEVEL=DEBUG echo-agent run
echo-agent cost
```

检查模型提供商配置、密钥来源、网络连接和服务端错误信息。调试日志可能含敏感信息。`echo-agent config explain gateway.port` 可用于定位环境变量对 YAML 的覆盖；配置文件中的 `${VAR}` 不会自动展开。更改超时前，先核对具体模型提供商的配置项与错误类型，避免把鉴权失败当成超时。

## 记忆或知识检索不到内容

确认当前实例使用了预期工作区、用户与会话身份；`storage.memory_dir`、`knowledge.docs_dir` 可能已被配置改写。默认位置和存储内容见[文件系统布局](../reference/filesystem-layout.md)。核对 `memory.enabled`、检索条数和嵌入模型状态。使用 FAISS 时可在原虚拟环境运行 `python -m pip install "echo-agent[vector]"`。向量服务不可用时检查是否回退到关键词检索。

停止写入后，使用实际数据库路径检查完整性。

```bash
sqlite3 -readonly "$HOME/.echo-agent/data/echo_agent.db" "PRAGMA integrity_check;"
```

若存储文件损坏，从对应的完整备份恢复。`echo-agent checkpoint` 排除数据库、会话、记忆与日志，不能替代[备份与恢复](backup-restore.md)。

## 配置修改没有生效

```bash
echo-agent config validate
echo-agent config explain gateway.port
echo-agent config dump
```

加载器在搜索目录中按 `echo-agent.yaml`、`echo-agent.yml`、`config.yaml`、`config.yml` 查找。`-c/--config` 可指定文件。环境变量覆盖的路径层级使用双下划线，例如 `ECHO_AGENT_GATEWAY__PORT`；单下划线只属于字段名本身。变更后台服务使用的配置路径后，应重新安装并启动服务。

## 工具执行失败

检查 `tools.profile`、`tools.exec.host`、`permissions.approval` 及具体工具的外部依赖。`echo-agent deps status` 列出依赖状态。默认 `sandbox` 执行后端使用工作目录副本，但仍在主机进程中执行命令，不提供操作系统级隔离；需要隔离时应配置容器或远端后端。细节见[执行后端](../guides/execution-backends.md)与[工具权限](../guides/tools-permissions.md)。

审批挂起时，在终端客户端处理提示，并检查 `permissions.approval.mode`（`manual`、`smart` 或 `off`）和 `unattended_policy`。

## 磁盘空间或停机问题

先查看实际工作区及数据库、日志、溢写、产物和检查点目录的占用，再按数据保留策略清理。`echo-agent checkpoint prune` 只清理工作区文件快照；它不会清理数据库或日志。运行 `VACUUM` 前应安排合适的维护窗口并备份数据库。

后台服务有 60 秒停止超时，这是服务管理器的退出窗口，不是活跃任务查询结果。`echo-agent gateway status` 只报告服务状态。若停止失败，查看服务管理器日志，确认进程状态及数据写入情况后再决定如何处理。

## 升级后无法启动

检查 `echo-agent gateway logs`，执行 `echo-agent config validate`。若新版本无法读取原数据，停止服务后从兼容的[升级前备份](backup-restore.md)恢复。

## 获取帮助

先查找[已有问题](https://github.com/fuyuxiang/echo-agent/issues)。提交报告时附上版本、操作系统、最短复现步骤和脱敏后的配置与日志片段。
