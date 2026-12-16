# Echo Agent Runtime

[English](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/README.en.md) · [文档](https://fuyuxiang.github.io/echo-agent/) · [更新记录](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/CHANGELOG.md)

Echo Agent Runtime 是一个可以自托管的 Python 智能体。你可以在终端与它交互，通过 Gateway 将它接到应用和消息平台，或定时执行重复任务。工作区保存会话、记忆和运行记录。

## 快速开始

准备 Python 3.11+ 虚拟环境和一个 OpenAI 或兼容服务的模型。在向导中填写凭据和模型 ID，保存配置。本次在前台运行，若向导询问是否安装或启动后台服务，选「否」。

```bash
python -m pip install "echo-agent[openai]"
echo-agent setup --flow quickstart
echo-agent gateway
```

打开 [Playground](http://127.0.0.1:58123/playground)，发送「小林周三前整理反馈，小周周五前提交方案。请把这段记录整理成两行待办表格。」在 [Dashboard](http://127.0.0.1:58123/) 查看服务状态。

| 接下来想做什么 | 入口 |
| --- | --- |
| 从终端连接正在运行的 Gateway | 另开终端执行 `echo-agent cli`，参考[运行模式](https://fuyuxiang.github.io/echo-agent/operations/runtime-modes/) |
| 改用其他模型 | 将 `openai` 换成 `anthropic`、`gemini` 或 `bedrock`，详见[安装指南](https://fuyuxiang.github.io/echo-agent/getting-started/installation/) |
| 接收消息或定时更新报告 | [消息通道](https://fuyuxiang.github.io/echo-agent/integrations/channels/) · [定时任务](https://fuyuxiang.github.io/echo-agent/guides/scheduled-jobs/) |
| 提交任务、查看进度、补充信息 | [Dashboard 看板](https://fuyuxiang.github.io/echo-agent/guides/dashboard/) · [Gateway API](https://fuyuxiang.github.io/echo-agent/reference/gateway-api/) |
| 扩展工具和技能 | [集成与扩展](https://fuyuxiang.github.io/echo-agent/integrations/) · [技能进化](https://fuyuxiang.github.io/echo-agent/concepts/evolution-evaluation/) |

## 从源码安装

以下命令在 `echo-agent-runtime/` 中执行。该目录包含 Runtime、Dashboard、内置技能、配置和部署模板，可以单独下载。Git 源码构建需要 Node.js 和 pnpm，推荐 Node.js 24，pnpm 版本见 `web/package.json`。

```bash
python3 -m venv .venv
source .venv/bin/activate
(cd web && pnpm install --frozen-lockfile && pnpm build)
python -m pip install ".[openai]"
python -m pip check
```

发布压缩包 `echo-agent-runtime-<version>.tar.gz` 已包含 `web/dist/`，解压后可跳过前端构建。Python wheel 和 sdist 也内置 Dashboard。安装 Python 依赖和首次下载本地模型仍需要对应的软件源或缓存。

Windows PowerShell 的激活命令为 `.\.venv\Scripts\Activate.ps1`，前端命令请进入 `web/` 后逐条执行。Linux、macOS、WSL2 也可使用 `bash scripts/install.sh --source .` 安装本地源码。选项见 `bash scripts/install.sh --help`。

安装后按快速开始中的 `setup` 和 `gateway` 步骤运行。文件检查点需要 Git 2.25+。

## 部署与数据

将 `deploy/echo-agent.yaml.example` 复制到 `/srv/echo-agent/echo-agent.yaml`，限制文件访问权限，填写模型、独立的 API 令牌和管理令牌，并向服务进程提供 `OPENAI_API_KEY`。使用服务账号执行以下命令。

```bash
echo-agent config validate --config /srv/echo-agent/echo-agent.yaml
echo-agent gateway --config /srv/echo-agent/echo-agent.yaml --workspace /srv/echo-agent/workspace
```

验证前台服务后，先停止前台进程，再按[后台服务指南](https://fuyuxiang.github.io/echo-agent/operations/background-service/)注册同一配置和工作区。容器部署见 [Compose 模板](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/deploy/README.md)。

默认工作区为 `~/.echo-agent/`。将工作数据与源码分开存放。升级前[备份工作区](https://fuyuxiang.github.io/echo-agent/operations/backup-restore/)、配置和外部存储目录。用 `echo-agent doctor` 检查本地环境，遇到连接问题时查看[故障排查](https://fuyuxiang.github.io/echo-agent/operations/troubleshooting/)。

## 开发与验证

先按源码安装步骤准备前端，再执行相关检查。

```bash
python -m pip install -e ".[all,dev]"
ruff check .
python -m pytest tests/
(cd web && pnpm test --run)
```

运行 `python -m pip install build` 和 `bash scripts/build.sh`，在 `dist/` 中生成 wheel、sdist 及独立源码压缩包。复用已有前端产物时使用 `bash scripts/build.sh --prebuilt-dashboard`。详见[发布流程](https://fuyuxiang.github.io/echo-agent/development/release-process/)。

## 许可证

Echo Agent Runtime 采用 [AGPL-3.0-only](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/LICENSE) 开源。第三方组件保留各自的许可，内置 FastEmbed 的来源与补丁见 [VENDOR.md](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/echo_agent/_vendor/fastembed/VENDOR.md)。此前按其他许可证授予的权利不受影响。
