<p align="center"><img src="app-icon.png" width="88" height="88" alt="EchoPilot 图标" /></p>

# EchoPilot

[English](README.en.md) · [快速开始](#快速开始) · [主要能力](#主要能力) · [架构](#架构与数据流) · [使用指南](docs/README.md)

EchoPilot 是一个开源桌面 Agent 工作台。你可以在实际工作目录中交给 Agent 一项任务，查看计划和工具调用，处理权限请求，在同一会话中检查文件变更与成果。

当前源码版本为 **2.2.1**。桌面发行目标为 Windows x64、macOS Apple Silicon 和 macOS Intel。 [版本配置](src-tauri/tauri.conf.json) · [GitHub Releases](https://github.com/fuyuxiang/echo-agent-desktop/releases)

![EchoPilot 新建任务首页，左侧显示 Echo 助理、项目和任务计数，输入框下方可选择工作目录、权限和模型](docs/images/echoagent-home.png)

## 快速开始

1. 从 GitHub Releases 下载与系统架构匹配的安装包，或按下方步骤从源码启动。
2. 在「设置 → 模型」点「添加模型」，填写服务地址、模型 ID 和所需凭据，使用「测试连接」检查配置。也可以选用组织提供的模型。个人使用可直接配置自己的连接。
3. 点侧栏「新建任务」，选择模型和权限模式。默认创建专属任务文件夹。要处理现有文件时，选择对应工作目录，或在输入框添加所需附件。
4. 发送目标，例如「从附件中提取每周工时，按人员汇总并生成 Excel」。运行中可答复提问、确认方案和审批工具操作。完成后从会话右上角的「成果与进度」打开生成的文件。

模型连接支持 OpenAI Responses、OpenAI 兼容的 Chat Completions 和 Anthropic Messages。提供兼容接口的本机服务也可接入。个人连接默认使用 HTTPS，启用 HTTP 需单独确认。工具调用、图片输入和推理选项取决于配置的模型。

### 从源码运行

共用工具链为 Node.js **22.23.4+（22.x）或 24.22.1+（24.x）**、pnpm **10.34.5**、stable Rust **1.96.0+** 和 Protocol Buffers 编译器 `protoc`。Runtime 源码随仓库提供。 [Node.js 与 pnpm 配置](package.json) · [Rust 工具链](rust-toolchain.toml)

**macOS** 需要 Xcode Command Line Tools。请使用与目标架构一致的 Node.js。

```bash
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm install --frozen-lockfile
pnpm tauri dev
```

**Windows x64** 需要 Visual Studio 2022 的 C++ 桌面开发工具、Windows SDK 和 WebView2。准备语音资源时需要 Python，可在 PATH 中提供 `python`，或用 `PYTHON` 指定可执行文件。以下命令可在 PowerShell 中运行。

```powershell
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm install --frozen-lockfile
.\dev.bat
```

首次启动会准备随包检索和语音资源、构建 Office Worker，并编译 Rust 宿主及 Runtime。依赖缓存未就绪时需要联网。仅开发 React 界面时可用 `pnpm dev` 启动 Vite。 [离线资源准备](docs/README.md#本地检索) · [录音与语音资源](docs/README.md#录音与会议纪要)

## 主要能力

| 入口 | 可以做什么 |
| --- | --- |
| **新建任务** | 在流式会话中看计划、工具调用和子 Agent 的进度，处理审批和待发送消息。接收方变化时可核对模型和附件后恢复队列条目。可以编辑历史提问后重新发送，或从指定轮次开启接续对话。 |
| **会话工作区** | 在标签页中查看任务、成果、文件、变更和网页，打开终端或侧边聊天。可以检查文件 Diff、预览 Office 与 PDF 成果，以及对支持的 Word 成果手动编辑、让 Agent 修订并恢复文档版本。 |
| **项目** | 创建专属目录或绑定现有目录，将任务、参考资料和成果放在同一项目中。在本机讨论中让专家分工、跟踪决定与交付。连接支持项目协作的组织服务后，可在群里分享文件、选材交办，并按版本送审、验收和发布成果。 [团队协作指南](docs/project-collaboration.md) |
| **组织** | 登录已配置的组织服务后，可使用组织模型，访问有权限的共享文档、经验与技能，并查看发布进度。 |
| **Echo** | 从侧栏打开个人助理，查询任务状态和历史成果、发起工作和处理待确认事项。在 Echo 对话里修改助理偏好、跟进任务或扫码绑定微信。绑定后，微信沿用桌面 Echo 的项目和任务权限，无需逐个授权。 |
| **专家·技能·连接器** | 管理个人专家、Skills、MCP 连接器和插件。可从任务回复提炼技能，预览、编辑后保存到「我的技能」。 |
| **会议纪要** | 按设备能力录制麦克风、电脑声音或两者，在本机转写，按时间戳回听并校对。确认接收方后，可用所选模型整理摘要、结论和待办，导出原文、字幕、音频或纪要。 |
| **知识库与记忆** | 为本机文档做关键词与语义检索，在回答中使用相关资料。记忆可按个人或项目范围保存、查看来源、更正和停用。 |
| **定时任务** | 按本机时间执行任务，查看每次运行的结果和审批。电脑与应用须保持可用。可在「设置 → 通用」开启后台运行，从菜单栏或系统托盘回到正在执行或等待确认的任务。 |

- **办公交付**支持生成 Word、PDF、Excel 和 PowerPoint。文件默认写入任务工作区的 `EchoPilot成果/`。可以合并、拆分或重排已有 PDF，也可以对任务附件核对可见正文和未读范围。 [办公文档指南](docs/README.md#办公文档与实时信息)
- **网页与电脑操作**在「设置 → 安全与权限」开启后可用。描述目标网页或应用和要完成的操作，Agent 会按任务使用 Browser Use 或 Computer Use。可用方式取决于平台、浏览器连接和系统授权，操作中可暂停或接管。 [平台条件与操作说明](docs/README.md#浏览器和电脑操作)
- **工作目录**默认使用专属子目录。独立任务在默认工作区的 `Tasks/` 下建目录，项目在 `Projects/` 下建目录。绑定已有目录时，任务在所选目录中工作。 [项目、专家与 Skill](docs/README.md#团队项目与-skill)

## 数据与权限

- **文件和账户数据。** 默认应用数据目录是 `~/.echo-agent/`，可在启动前用 `ECHO_AGENT_HOME` 指定。个人模型连接和凭据保存在该目录的 `config.toml`。工作文件位于任务或项目绑定的目录。「设置 → 数据管理」提供本机备份与恢复。 [数据与故障恢复](docs/desktop-recovery.md)
- **任务授权。** 工作区范围、任务权限模式和操作授权共同约束工具调用。浏览器与电脑操作默认关闭，开启后仍受任务授权与系统权限约束。遇到状态不明的操作时，先核对已有结果，再决定是否继续。 [操作授权与接管](docs/README.md#浏览器和电脑操作)
- **本机处理和模型请求。** 个人知识库的向量生成、重排以及录音转写在本机完成。参与回答的资料、任务所需的网页内容或截图会随请求发给所选模型服务。生成纪要时会把会议标题与转写原文交给已确认的接收方。 [本地检索](docs/README.md#本地检索) · [会议纪要](docs/README.md#录音与会议纪要)

## 架构与数据流

React 界面通过 Tauri 命令和事件与 Rust 宿主交互。Desktop Harness 协调会话、权限与运行状态，通过进程内 ACP 通道连接 Agent Runtime。Runtime 负责模型流、工具调度、记忆和会话持久化。文档生成由 Office Worker 和随包 Node.js 承担，录音转写使用随包语音组件。

```mermaid
flowchart LR
    UI["React 界面"] <-->|Tauri 命令与事件| Host["Rust 桌面宿主"]
    Host <--> Harness["Desktop Harness"]
    Harness <-->|进程内 ACP| Runtime["Agent Runtime"]
    Runtime --> Models["模型服务"]
    Runtime --> Tools["本机工具与 MCP"]
    Host --> Office["Office Worker"]
    Host --> Speech["本机语音组件"]
```

| 源码入口 | 职责 |
| --- | --- |
| [`src/`](src/) · [前端 Agent 客户端](src/lib/agent-client.ts) | React 界面、会话状态以及发送与订阅。 |
| [`src-tauri/src/`](src-tauri/src/) · [Desktop Harness](src-tauri/src/harness/) | 原生窗口、Tauri 命令和桌面业务服务。 |
| [`agent/`](agent/) · [Runtime crate](agent/crates/echo-agent-runtime/) | Rust Agent workspace、执行引擎和终端入口。 |
| [`browser-extension/`](browser-extension/) · [内置能力](src-tauri/resources/desktop-capabilities/README.md) | 浏览器扩展以及随桌面应用分发的专家与技能。 |
| [`scripts/`](scripts/) · [`third-party/`](third-party/) | 构建与验收脚本及仓库内维护的第三方依赖。 |

## 开发与贡献

| 命令 | 用途 |
| --- | --- |
| `pnpm test` | 运行前端和脚本的 Vitest 测试。 |
| `pnpm build` | 检查 TypeScript 类型并构建前端生产资源。 |
| `pnpm test:rust` · `pnpm test:runtime:rust` | 分别验证桌面 Rust 宿主与内嵌 Runtime。 |
| `pnpm office:test` | 验证本机办公文档的生成和可编辑成果。 |
| `pnpm dist:mac` · `pnpm dist:win` | 在对应平台构建安装包。 |

贡献代码或文档时请按 [本地回归指南](docs/testing.md#本地回归) 运行适用检查，并在 PR 中说明验证结果。功能问题可在 [GitHub Issues](https://github.com/fuyuxiang/echo-agent-desktop/issues) 反馈。

[开发与验收](docs/testing.md) · [桌面发行流程](docs/desktop-release.md) · [依赖安全维护](docs/dependency-security.md) · [Skill 能力声明](docs/skill-capability-manifest.md)

## 许可证

桌面应用代码采用 [AGPL-3.0-only](LICENSE)。内嵌 Agent Runtime 采用 [Apache-2.0](agent/LICENSE)。随包资源与其他组件的许可证见 [第三方声明](THIRD_PARTY_NOTICES.md)。
