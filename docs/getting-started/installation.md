# Runtime 安装指南

首次使用可以直接按[快速开始](quickstart.md)完成对话。需要切换模型提供商、从源码构建或增加可选功能时，在这里选择安装方式。

## 系统要求

Runtime 需要 Python 3.11+。CI 在 Ubuntu 上测试 Python 3.11 和 3.12。其他系统请核对所用功能的二进制依赖和外部命令。内存和磁盘需求取决于本地模型与任务量，详见[兼容性](../reference/compatibility.md)。

## 安装方式

=== "pip"

    激活虚拟环境后，按模型服务选择依赖。使用 OpenAI 或兼容服务时执行

    ```bash
    python -m pip install "echo-agent[openai]"
    ```

    使用其他提供商时，把 `openai` 换成 `anthropic`、`gemini` 或 `bedrock`。多个依赖组用逗号组合，例如 `echo-agent[openai,browser]`。`echo-agent[all]` 包含多组常用依赖，基础包名为 `echo-agent`。

=== "源码安装"

    ```bash
    git clone --filter=blob:none --sparse https://github.com/fuyuxiang/echo-agent.git
    cd echo-agent
    git sparse-checkout set echo-agent-runtime
    cd echo-agent-runtime
    python3 -m venv .venv
    source .venv/bin/activate
    (cd web && pnpm install --frozen-lockfile && pnpm build)
    python -m pip install ".[openai]"
    ```

    开发模式额外安装开发依赖：

    ```bash
    python -m pip install -e ".[all,dev]"
    ```

    本目录包含完整 Dashboard 源码及锁文件。已单独下载 `echo-agent-runtime/` 时直接进入它执行安装，无需 Git。正式 `echo-agent-runtime-<version>.tar.gz` 已含前端产物，可跳过 Node/pnpm 和前端构建；Python 依赖仍需安装。

=== "一键安装脚本"

    适用于 Linux / macOS / WSL2：

    ```bash
    curl -fsSL https://raw.githubusercontent.com/fuyuxiang/echo-agent/master/scripts/install.sh | bash
    ```

    脚本会检测环境，在需要时准备 Python 和 `uv`，安装 Runtime 依赖并准备 Dashboard。已有源码时进入 `echo-agent-runtime/` 运行 `bash scripts/install.sh --source .`，不会克隆或更新 Git；预构建资源存在时不需要 Node。

    !!! note "脚本行为"
        - 检测 Python 3.11+，按平台提供安装或选择流程
        - 默认将源码安装到 `~/.echo-agent/echo-agent`，虚拟环境在其 `venv/` 下；可用 `ECHO_INSTALL_DIR` 改写
        - 远程安装只检出 Runtime；本地源码和解压目录使用 `--source PATH`
        - 使用 `uv` 将 Runtime 安装到虚拟环境；选用的 extra 取决于安装流程
        - 默认构建并检查 Dashboard；`--skip-dashboard` 明确跳过，之后可手动构建
        - 将 `echo-agent` 命令链接到 `~/.local/bin`

---

## 可选依赖（extras）

| Extra | 说明 | 包含的关键依赖 |
|-------|------|----------------|
| `openai` | OpenAI / 兼容端点 | openai, httpx[socks] |
| `anthropic` | Anthropic Claude | anthropic, httpx[socks] |
| `bedrock` | AWS Bedrock | anthropic, boto3 |
| `gemini` | Google Gemini | google-genai |
| `allproviders` | 所有模型提供商 | 以上全部 |
| `vector` | 向量检索 | faiss-cpu |
| `browser` | 浏览器自动化 | playwright |
| `weixin` | 微信通道 | cryptography, pilk |
| `container` | 容器沙箱 | docker |
| `documents` | 文档解析 | pymupdf, python-docx, openpyxl |
| `tui` | 终端 UI | textual |
| `tokenizers` | Token 计数 | tiktoken |
| `otel` | OpenTelemetry 追踪 | opentelemetry-* |
| `skills` | 内置技能依赖 | ddgs, trafilatura 等 |
| `all` | 包内预列的常用可选依赖集合 | 具体列表以 `pyproject.toml` 为准，不自动包含每个独立 extra |

---

## Windows 原生安装

建议先安装模型提供商所需的依赖组。核心包内置 FastEmbed，依赖 ONNX Runtime。`vector` 和 `all` 还会安装 `faiss-cpu`。若缺少二进制 wheel，核对 Python 版本和平台架构，或使用 WSL2。需要 Tesseract 等外部工具的技能需另行安装对应程序。注册后台服务需要 Linux 的 systemd 或 macOS 的 launchd。

## Dashboard 构建

| 安装来源 | 前端准备 |
| --- | --- |
| 正式 wheel、Python sdist 或 Runtime 发布压缩包 | 已包含 Dashboard 产物 |
| Git 源码，使用 `pip install .` | 安装前按上面的源码步骤构建 `web/dist/` |
| 开发模式，使用 `pip install -e .` | 需要完整界面时执行 `echo-agent dashboard build`。没有前端产物时 Gateway 提供 Playground |

前端开发环境见 [Dashboard 开发](../development/dashboard-development.md)。

## Playwright 浏览器依赖

如果你需要使用浏览器自动化相关技能：

```bash
# 安装 playwright 浏览器
playwright install chromium

# 或安装所有浏览器
playwright install

# 安装系统依赖（Linux）
playwright install-deps chromium
```

!!! note "按需安装"
    浏览器依赖仅在使用 `browser` 相关技能时需要，不影响 Agent 核心运行。

---

## 验证安装

```bash
# 检查版本
echo-agent --version

# 检查运行状态
echo-agent status

# 运行安装检查
echo-agent deps status
```

`echo-agent deps status` 会检查依赖管理器登记的可选功能，并报告缺失项；未登记的其他 extra 仍需按 `pyproject.toml` 自行确认。

!!! tip "安装成功标志"
    看到版本号输出即表示安装成功。接下来请阅读 [快速上手](quickstart.md) 完成首次配置。
