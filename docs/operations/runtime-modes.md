# 运行方式

用 `run` 或 `gateway` 启动 Runtime，已有 Gateway 时用 `cli` 连接。

| 命令 | Gateway | 进程管理 | 用途 |
|---|---|---|---|
| `echo-agent run` | 配置 `gateway.enabled: true` 时启用 | 当前终端 | 本地运行与调试 |
| `echo-agent gateway` | 启用 | 当前终端 | 前台网关服务 |
| `echo-agent gateway install`、`start` | 启用 | systemd 或 launchd | 后台服务 |
| `echo-agent cli` | 连接已有 Gateway | 当前终端 | 多终端接入 |

## 每个工作区运行一个实例

`run` 和 `gateway` 共用工作区锁，防止并发写库和重复回复。向导已经启动 Gateway 时，直接打开 [Playground](http://127.0.0.1:58123/playground) 或用 `echo-agent cli` 连接。后台服务的状态可用 `echo-agent gateway status` 查看。

切换运行方式前，前台进程用 `Ctrl+C` 停止，后台服务用 `echo-agent gateway stop` 停止。需要多个实例时，[分别指定工作区和端口](deployment.md)。

## 本地运行

```bash
echo-agent run
```

在交互式终端看到提示符后输入任务。非交互式标准输入会停用本地 CLI 通道。日志级别由 `observability.log_level` 或 `ECHO_AGENT_OBSERVABILITY__LOG_LEVEL` 设置。配置文件搜索规则见[文件系统布局](../reference/filesystem-layout.md)。

## Gateway 服务

在前台运行时执行 `echo-agent gateway`。选择后台服务时，在已激活的虚拟环境中执行以下命令。

```bash
echo-agent gateway install
echo-agent gateway start
echo-agent gateway status
echo-agent gateway logs --follow
```

Gateway 默认监听 `127.0.0.1:58123`，HTTP API 前缀默认为 `/api/v1`。它支持 WebSocket 会话和 Dashboard 连接。管理接口与消息接入具有不同的认证检查；`gateway.auth.mode`（`open`、`allowlist`、`pairing`）控制用户授权，`gateway.auth.api_tokens` 则控制 API 令牌检查。普通 API 令牌不构成完整的多租户资源隔离。配置细节见[Gateway 认证](../integrations/gateway/authentication.md)和[安全模型](../concepts/security-model.md)。

后台服务的安装路径、停止超时和环境变量传递见[后台服务](background-service.md)。

## CLI 客户端

```bash
echo-agent cli
echo-agent cli --tui
echo-agent cli --port 58123 --token your-api-token
```

CLI 客户端通过 WebSocket 连接本机 Gateway，不启动另一套 Agent 逻辑。默认使用终端内联界面，`--tui` 选择全屏界面。连接前应先启动 Gateway；远程部署可通过 SSH 端口转发接入本机回环地址。
