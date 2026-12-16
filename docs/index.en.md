# Echo Agent documentation

Turn meeting notes into an action list on your desktop, or schedule the same task on your server. Desktop and Runtime install independently and keep separate settings, sessions, and memory.

| Get started | Desktop | Runtime |
| --- | --- | --- |
| Where it runs | Work with local files, browsers, and apps on macOS or Windows | Run in a terminal or use Gateway to connect a web UI, messaging channels, and your own apps |
| What you need | [Install Desktop](desktop/installation.md), then choose a model and folder | Set up Python 3.11+ and a model service, then [choose an installation method](getting-started/installation.md) |
| First task | [Create an action list](desktop/quickstart.md) | [Start a conversation in the Playground](getting-started/quickstart.md) |

## Find a guide

| Goal | Guides |
| --- | --- |
| Edit project code and review changes | [Coding](desktop/coding.md) · [Tasks and permissions](desktop/tasks-permissions.md) |
| Create documents or work with a website | [Documents and knowledge](desktop/knowledge-memory.md) · [Browser and computer automation](desktop/automation.md) |
| Divide work among specialists or schedule reports | [Desktop collaboration](desktop/collaboration-scheduling.md) · [Runtime schedules](guides/scheduled-jobs.md) |
| Ask Runtime to read and cite files | [First workflow](guides/first-workflow.md) · [Knowledge base](guides/knowledge-base.md) · [Memory](guides/memory-management.md) |
| Integrate an agent with an existing system | [Channels](integrations/channels/index.md) · [Gateway](integrations/gateway/index.md) · [MCP](integrations/mcp.md) · [A2A](integrations/a2a.md) |
| Deploy, upgrade, or diagnose problems | [Operations](operations/index.md) · [Runtime troubleshooting](operations/troubleshooting.md) · [Desktop troubleshooting](desktop/operations.md) |

## Explore the project

- [Architecture](concepts/architecture.md) shows how each engine processes requests, calls tools, and stores results.
- [Reference](reference/index.md) lists Runtime commands, configuration defaults, and APIs.
- [Development](development/index.md) covers the repository, testing, and documentation contributions.

Desktop and Runtime ship separately. See the [changelogs](https://github.com/fuyuxiang/echo-agent/blob/master/CHANGELOG.md) or [get help](https://github.com/fuyuxiang/echo-agent/blob/master/SUPPORT.md). Echo Agent is licensed under [AGPL-3.0-only](https://github.com/fuyuxiang/echo-agent/blob/master/LICENSE).
