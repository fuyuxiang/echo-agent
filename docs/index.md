# Echo Agent 文档

在桌面上整理一份会议记录，或把同样的工作交给服务器定时完成。Desktop 和 Runtime 可以分别安装，各自保存配置、会话和记忆。

| 从哪里开始 | Desktop | Runtime |
| --- | --- | --- |
| 使用方式 | 在 macOS 或 Windows 上操作本机文件、浏览器和应用 | 在终端中运行，或用 Gateway 接入网页、消息通道和自己的应用 |
| 准备 | [下载安装包](desktop/installation.md)，选择模型和工作目录 | 准备 Python 3.11+ 和模型服务，[选择安装方式](getting-started/installation.md) |
| 第一次尝试 | [生成一份待办清单](desktop/quickstart.md) | [在 Playground 完成首次对话](getting-started/quickstart.md) |

## 按任务查找

| 我想…… | 从这里开始 |
| --- | --- |
| 修改项目代码并检查差异 | [代码任务](desktop/coding.md) · [任务与权限](desktop/tasks-permissions.md) |
| 生成办公文档或操作网页 | [文档与知识](desktop/knowledge-memory.md) · [浏览器与电脑操作](desktop/automation.md) |
| 让多位专家分工，按计划交付报告 | [桌面项目协作](desktop/collaboration-scheduling.md) · [Runtime 定时任务](guides/scheduled-jobs.md) |
| 让 Runtime 查阅文件、引用资料 | [第一个工作流](guides/first-workflow.md) · [知识库](guides/knowledge-base.md) · [记忆管理](guides/memory-management.md) |
| 把 Agent 接入现有系统 | [消息通道](integrations/channels/index.md) · [Gateway](integrations/gateway/index.md) · [MCP](integrations/mcp.md) · [A2A](integrations/a2a.md) |
| 部署、升级或排查问题 | [部署与运维](operations/index.md) · [Runtime 排障](operations/troubleshooting.md) · [桌面端排障](desktop/operations.md) |

## 深入了解

- [架构总览](concepts/architecture.md)介绍两个执行引擎如何处理请求、调用工具和保存结果。
- [参考手册](reference/index.md)列出 Runtime 命令、配置默认值和接口。
- [参与开发](development/index.md)介绍源码结构、测试和文档贡献流程。

Desktop 和 Runtime 分别发布。查看[更新记录](https://github.com/fuyuxiang/echo-agent/blob/master/CHANGELOG.md)或[获取帮助](https://github.com/fuyuxiang/echo-agent/blob/master/SUPPORT.md)。项目采用 [AGPL-3.0-only](https://github.com/fuyuxiang/echo-agent/blob/master/LICENSE) 开源。
