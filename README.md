<div align="center">

<h1><img src="docs/assets/readme/hero.svg" alt="Echo Agent" width="100%" /></h1>

**Echo Agent** 是一款开源 AI 智能体，能整理文档、修改代码，也能接收消息、定时执行任务。

用 **Desktop** 在本机处理项目文件，或自托管 **Runtime**，让任务在你离开电脑后继续运行。

<p>
  <a href="#desktop"><img src="docs/assets/readme/desktop-button.svg" alt="Desktop 快速开始" width="164" height="44" /></a>
  &nbsp;
  <a href="#runtime"><img src="docs/assets/readme/runtime-button.svg" alt="Runtime 快速开始" width="164" height="44" /></a>
</p>

[![PyPI](https://img.shields.io/pypi/v/echo-agent)](https://pypi.org/project/echo-agent/)
[![CI](https://github.com/fuyuxiang/echo-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/fuyuxiang/echo-agent/actions/workflows/ci.yml)
[![AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/fuyuxiang/echo-agent?style=flat)](https://github.com/fuyuxiang/echo-agent/stargazers)

<!-- Download badges are refreshed by .github/workflows/download-stats.yml. -->
![Runtime 累计下载](.github/badges/runtime-downloads.svg)
![桌面端累计下载](.github/badges/desktop-downloads.svg)
[![统计更新日期](.github/badges/stats-updated.svg)](https://github.com/fuyuxiang/echo-agent/actions/workflows/download-stats.yml)

[文档](https://fuyuxiang.github.io/echo-agent/) · [架构](docs/concepts/architecture.md) · [English](README.en.md)

</div>

## 快速开始

Desktop 和 Runtime 可以独立使用。选择一个入口，试着把会议记录整理成待办清单。

### Desktop

1. [下载 EchoAgent](https://www.ojlab.com/download)，支持 macOS（Apple Silicon、Intel）和 Windows x64。
2. 打开「设置 → 模型」，添加并测试模型连接，或选择组织提供的模型。
3. 在首页选择一个空文件夹和「请求批准」模式，发送下面的任务。

> 会议记录：小林周三前整理反馈，小周周五前提交方案。请按负责人、任务、截止时间列成表格，保存为「待办.md」。

核对写入请求后批准，在选定的文件夹中打开 `待办.md`，检查两行待办。

### Runtime

在 Python 3.11+ 虚拟环境中安装 Runtime。向导中选择 OpenAI 或兼容服务，填写模型和凭据，保存配置。本次在前台运行，若向导询问是否安装或启动后台服务，选「否」。

```bash
python -m pip install "echo-agent[openai]"
echo-agent setup --flow quickstart
echo-agent gateway
```

保持终端运行，打开 [Playground](http://127.0.0.1:58123/playground)，发送「小林周三前整理反馈，小周周五前提交方案。请把这段记录整理成两行待办表格。」收到表格后，可在 [Dashboard](http://127.0.0.1:58123/) 查看服务状态。

[创建虚拟环境](https://fuyuxiang.github.io/echo-agent/getting-started/quickstart/) · [其他模型](https://fuyuxiang.github.io/echo-agent/guides/models/) · [终端与后台运行](https://fuyuxiang.github.io/echo-agent/operations/runtime-modes/)

## 主要功能

| 场景 | 可以做什么 |
| --- | --- |
| 桌面办公与开发 | 在会话中生成和预览 Office 文档及 PDF，审阅[代码变更](docs/desktop/coding.md)，选择哪些操作需要[批准](docs/desktop/tasks-permissions.md)。 |
| 项目协作 | 保存项目指令和参考资料，让[专家分工](docs/desktop/collaboration-scheduling.md)处理任务，按计划更新报告。 |
| 记忆与技能 | 在新会话中检索[项目背景和偏好](docs/concepts/memory-system.md)。启用 [Runtime 技能进化](docs/concepts/evolution-evaluation.md)后，用同一组用例比较新旧技能，审核候选版本并按需回滚。 |
| 消息与自动化 | Runtime 提供 [14 个通道](docs/integrations/channels/index.md)，包括微信、飞书、钉钉、Slack 和 Webhook。通过 [Gateway](docs/integrations/gateway/index.md) 接入自己的应用。 |
| 执行记录与预算 | 查看 Runtime 的工具回执和审批记录，为任务设置[步数、时间和费用上限](docs/concepts/architecture.md)。 |

两端都可通过 MCP 接入外部工具。Runtime 提供 [35 个内置技能](docs/integrations/skills/catalog.md)和[插件接口](docs/development/plugin-api.md)。通过 [A2A](docs/integrations/a2a.md) 接收外部智能体的文本任务，Python 应用可通过 `A2AClient.delegate_task` 进行出站委派。

<details>
<summary>查看 Desktop 项目工作台和 Runtime Dashboard 截图</summary>

[![Desktop 项目中的待审核报告、进行中任务和参考资料](docs/assets/readme/desktop-project.png)](docs/assets/readme/desktop-project.png)

[![Runtime Dashboard 中的活跃会话、看板摘要和通道状态](docs/assets/readme/runtime-dashboard.png)](docs/assets/readme/runtime-dashboard.png)

</details>

## 文档与社区

- **Desktop** · [第一个任务](docs/desktop/quickstart.md) · [浏览器与电脑操作](docs/desktop/automation.md) · [文档与知识库](docs/desktop/knowledge-memory.md)
- **Runtime** · [第一个工作流](docs/guides/first-workflow.md) · [安全模型](docs/concepts/security-model.md) · [部署与运维](docs/operations/index.md)
- **参与项目** · [贡献指南](CONTRIBUTING.md) · [更新记录](CHANGELOG.md) · [获取帮助](SUPPORT.md) · [私密报告安全问题](SECURITY.md) · [QQ 社群](https://qm.qq.com/q/JWOPDBNssw)

## 许可证

Echo Agent 采用 [AGPL-3.0-only](LICENSE) 开源。
