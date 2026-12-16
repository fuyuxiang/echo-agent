<div align="center">

<h1><img src="docs/assets/readme/hero.svg" alt="Echo Agent" width="100%" /></h1>

**Echo Agent** is an open-source AI agent for working with files, code, and messages.

Use **Desktop** to review changes in a project folder or run **Runtime** on your own server to handle messages and scheduled tasks.

<p>
  <a href="#desktop"><img src="docs/assets/readme/desktop-button.svg" alt="Desktop quickstart" width="164" height="44" /></a>
  &nbsp;
  <a href="#runtime"><img src="docs/assets/readme/runtime-button.svg" alt="Runtime quickstart" width="164" height="44" /></a>
</p>

[![PyPI](https://img.shields.io/pypi/v/echo-agent)](https://pypi.org/project/echo-agent/)
[![CI](https://github.com/fuyuxiang/echo-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/fuyuxiang/echo-agent/actions/workflows/ci.yml)
[![AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/fuyuxiang/echo-agent?style=flat)](https://github.com/fuyuxiang/echo-agent/stargazers)

<!-- Download badges are refreshed by .github/workflows/download-stats.yml. -->
![Runtime total downloads](.github/badges/runtime-downloads.svg)
![Desktop total downloads](.github/badges/desktop-downloads.svg)
[![Statistics updated](.github/badges/stats-updated.svg)](https://github.com/fuyuxiang/echo-agent/actions/workflows/download-stats.yml)

[Docs](https://fuyuxiang.github.io/echo-agent/en/) · [Architecture](docs/concepts/architecture.en.md) · [中文](README.md)

</div>

## Quickstart

Desktop and Runtime run independently. Pick one to turn a meeting note into an action list.

### Desktop

1. [Download EchoAgent](https://www.ojlab.com/download) for macOS (Apple Silicon or Intel) or Windows x64.
2. Under **Settings → Models**, add and test a model connection or select a model from your organization.
3. On the home screen, choose an empty folder, select **Request approval**, and send this prompt.

> Meeting notes: Lin will summarize feedback by Wednesday. Jo will submit the proposal by Friday. Create a table with owner, task, and due date. Save it as actions.md.

Review and approve the write request. Open `actions.md` in your folder and check both rows.

### Runtime

Install Runtime in a Python 3.11+ virtual environment. In the wizard, select OpenAI or a compatible service, enter your model and credentials, and save the configuration. For this foreground run, choose **No** if asked to install or start a background service.

```bash
python -m pip install "echo-agent[openai]"
echo-agent setup --flow quickstart
echo-agent gateway
```

Leave the terminal open. In the [Playground](http://127.0.0.1:58123/playground), send “Lin will summarize feedback by Wednesday. Jo will submit the proposal by Friday. Turn these notes into a two-row action table.” Once you see the table, check service status in the [Dashboard](http://127.0.0.1:58123/).

[Create a virtual environment](https://fuyuxiang.github.io/echo-agent/en/getting-started/quickstart/) · [Other models](https://fuyuxiang.github.io/echo-agent/en/guides/models/) · [Terminal and service modes](https://fuyuxiang.github.io/echo-agent/en/operations/runtime-modes/)

## Features

| Use case | What you can do |
| --- | --- |
| Documents and code | Create and preview Office documents and PDFs in Desktop, review [code changes](docs/desktop/coding.en.md), and choose which actions need [approval](docs/desktop/tasks-permissions.en.md). |
| Project collaboration | Keep instructions and reference files in a project, [assign work to specialists](docs/desktop/collaboration-scheduling.en.md), and schedule recurring reports. |
| Memory and skills | Recall [project context and preferences](docs/concepts/memory-system.en.md) in new sessions. With [skill evolution](docs/concepts/evolution-evaluation.en.md) enabled in Runtime, compare skill versions on the same test cases, review changes, and roll them back. |
| Messaging and automation | Connect Runtime to [14 channels](docs/integrations/channels/index.en.md), including WeChat, Feishu, DingTalk, Slack, and webhooks. Integrate your app through [Gateway](docs/integrations/gateway/index.en.md). |
| Run history and budgets | Inspect Runtime tool receipts and approvals, and set [step, time, and spending limits](docs/concepts/architecture.en.md). |

Both products connect to external tools through MCP. Runtime includes [35 skills](docs/integrations/skills/catalog.en.md) and a [plugin API](docs/development/plugin-api.en.md). [A2A](docs/integrations/a2a.en.md) accepts text tasks from other agents and supports outbound delegation via `A2AClient.delegate_task` in Python.

<details>
<summary>Preview the Desktop project workspace and Runtime Dashboard</summary>

[![Desktop project with tasks, reference files, and a report ready for review](docs/assets/readme/desktop-project.png)](docs/assets/readme/desktop-project.png)

[![Runtime Dashboard showing active sessions, task counts, and channel status](docs/assets/readme/runtime-dashboard.en.png)](docs/assets/readme/runtime-dashboard.en.png)

</details>

## Documentation and community

- **Desktop** · [First task](docs/desktop/quickstart.en.md) · [Browser and computer automation](docs/desktop/automation.en.md) · [Documents and knowledge](docs/desktop/knowledge-memory.en.md)
- **Runtime** · [First workflow](docs/guides/first-workflow.en.md) · [Security model](docs/concepts/security-model.en.md) · [Deployment and operations](docs/operations/index.en.md)
- **Community** · [Contributing](CONTRIBUTING.en.md) · [Changelogs](CHANGELOG.md) · [Get help](SUPPORT.md) · [Report a vulnerability privately](SECURITY.md) · [QQ group](https://qm.qq.com/q/JWOPDBNssw)

## License

Echo Agent is licensed under [AGPL-3.0-only](LICENSE).
