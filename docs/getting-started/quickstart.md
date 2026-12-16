# Runtime 快速开始

在本机启动 Gateway，用浏览器把一段会议记录整理成表格。准备 Python 3.11+、一个 OpenAI 或兼容服务的模型 ID 和凭据。其他提供商见[安装指南](installation.md)。

## 1. 创建虚拟环境并安装

在一个空目录中打开终端，按系统选择命令。

=== "Linux / macOS / WSL2"

    ```bash
    python3 -m venv .venv
    source .venv/bin/activate
    python -m pip install "echo-agent[openai]"
    ```

=== "Windows PowerShell"

    ```powershell
    python -m venv .venv
    .\.venv\Scripts\Activate.ps1
    python -m pip install "echo-agent[openai]"
    ```

## 2. 连接模型

```bash
echo-agent setup --flow quickstart
```

选择提供商，按提示填写凭据和模型 ID。使用兼容服务时填写该服务的 API 地址。完成连接测试，确认工具权限并保存配置。此次练习使用前台进程，向导询问是否安装或启动后台服务时选“否”。

## 3. 启动 Gateway

```bash
echo-agent gateway
```

保持终端运行，在同一台电脑打开 [Playground](http://127.0.0.1:58123/playground)。

## 4. 发送消息并追问

> 小林周三前整理反馈，小周周五前提交方案。请按负责人、任务、截止时间列成表格。

收到两行待办后，在同一会话发送「把小周的截止时间改成周四，其他内容保持不变」。检查第二次回复中小林的截止时间仍是周三，小周的截止时间变为周四。

可以在 [Dashboard](http://127.0.0.1:58123/) 查看会话。练习结束后，在运行 Gateway 的终端按 `Ctrl+C` 停止服务。

## 下一步

- [读取示例文件并核对结果](../guides/first-workflow.md)
- [从终端连接 Gateway 或独立运行](../operations/runtime-modes.md)
- [排查连接、启动或模型错误](../operations/troubleshooting.md)
