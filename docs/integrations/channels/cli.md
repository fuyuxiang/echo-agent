# 终端交互

| 目标 | 命令 | 连接方式 |
| --- | --- | --- |
| 直接在终端运行 Runtime | `echo-agent run` | 当前进程读取终端输入 |
| 在另一个终端使用已运行的 Gateway | `echo-agent cli` | 通过 WebSocket 连接本机 Gateway |
| 使用全屏终端界面 | `echo-agent cli --tui` | 连接同一 Gateway，需要 `tui` 依赖 |

## 本地 CLI 通道

在交互式终端中运行 `echo-agent run`，看到提示符后输入任务。CLI 通道默认开启，支持实时文本输出。通过管道或后台服务启动时，非交互式标准输入会停用这个通道。

```yaml
channels:
  cli:
    enabled: true
```

## 连接 Gateway

Gateway 运行时，在另一个终端激活同一虚拟环境，执行 `echo-agent cli`。输入 `/help` 查看命令，`/reconnect` 用于重连，`/quit` 退出客户端。默认界面保留终端滚动历史。

端口、令牌和运行方式见[运行模式](../../operations/runtime-modes.md)。会话和审批命令见[终端交互命令](../../reference/tui-commands.md)。
