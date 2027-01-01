<p align="center"><img src="app-icon.png" width="88" height="88" alt="EchoPilot icon" /></p>

# EchoPilot

[简体中文](README.md) · [Quick start](#quick-start) · [Capabilities](#capabilities) · [Architecture](#architecture-and-data-flow) · [User guide (Chinese)](docs/README.md)

EchoPilot is an open-source desktop workspace for AI agents. Assign work in a real directory, follow the agent's plan and tool calls, handle approvals, and review file changes and deliverables in the same session.

The source version is **2.2.1**. Desktop distribution targets Windows x64, macOS on Apple Silicon, and macOS on Intel. [Version configuration](src-tauri/tauri.conf.json) · [GitHub Releases](https://github.com/fuyuxiang/echo-agent-desktop/releases)

![EchoPilot home screen with the Echo assistant, project and task counts, and the task composer with workspace, permission, and model controls](docs/images/echoagent-home.png)

## Quick start

1. Download the installer for your system architecture from GitHub Releases or follow the source instructions below.
2. Open **Settings → Models** and select **Add model**. Enter the service URL, model ID, and any required credentials, then test the connection. You can also use a model provided by your organization. Personal users can configure their own connection.
3. Select **New task** in the sidebar and choose a model and permission mode. Each standalone task gets its own folder by default. To work with existing files, select their working directory or add the files as attachments.
4. Send a goal such as “Summarize weekly hours by person from the attached file and create an Excel workbook.” While the task runs, you can answer questions, confirm the plan, and approve tool operations. When it finishes, open the generated file from **Deliverables and progress** at the top right of the session.

Model connections support OpenAI Responses, OpenAI-compatible Chat Completions, and Anthropic Messages. Local services with a compatible API can also be connected. Personal connections use HTTPS by default. Enabling HTTP requires explicit confirmation. Tool calling, image input, and reasoning options depend on the configured model.

### Run from source

The shared toolchain requires Node.js **22.23.4+ (22.x) or 24.22.1+ (24.x)**, pnpm **10.34.5**, stable Rust **1.96.0+**, and the Protocol Buffers compiler `protoc`. The Runtime source is included in the repository. [Node.js and pnpm configuration](package.json) · [Rust toolchain](rust-toolchain.toml)

**macOS** requires Xcode Command Line Tools. Use a Node.js build that matches the target architecture.

```bash
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm install --frozen-lockfile
pnpm tauri dev
```

**Windows x64** requires Visual Studio 2022 C++ desktop build tools, the Windows SDK, and WebView2. Speech asset preparation also needs Python. Put `python` on PATH or set `PYTHON` to the executable. Run these commands in PowerShell.

```powershell
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm install --frozen-lockfile
.\dev.bat
```

First launch prepares the bundled retrieval and speech assets, builds the Office Worker, and compiles the Rust host and Runtime. An uncached setup needs network access. Use `pnpm dev` to run the React interface with Vite. [Offline retrieval assets (Chinese)](docs/README.md#本地检索) · [Recording and speech assets (Chinese)](docs/README.md#录音与会议纪要)

## Capabilities

| Entry point | What you can do |
| --- | --- |
| **New task** | Follow plans, tool calls, and subagents as they run. Handle approvals and queued messages. If the recipient changes, review the model and attachments before resuming a queued message. Edit and resend an earlier prompt or start a continuation from a selected turn. |
| **Session workspace** | Open tasks, deliverables, files, changes, and web pages as tabs. Use a terminal or side chat. Inspect file diffs and preview Office and PDF files. Supported Word deliverables can be edited directly, revised by the agent, and restored to a saved document version. |
| **Projects** | Create a dedicated directory or bind an existing one, then organize tasks, references, and deliverables in the same project. Assign work to experts and track decisions and outputs in a local discussion. With a compatible organization service, share files in project chat, select material for handoffs, and submit, review, and publish versioned deliverables. [Team collaboration guide (Chinese)](docs/project-collaboration.md) |
| **Organization** | Sign in to a configured organization service to use its models, access shared documents, knowledge, and Skills within your permissions, and check publication status. |
| **Echo** | Open your personal assistant from the sidebar to check task status, find deliverables, start work, and handle pending items. Set preferences, follow work, and pair WeChat from the Echo conversation. Once paired, WeChat uses the same project and task permissions as Echo on your desktop. |
| **Experts, Skills, and Connectors** | Manage personal experts, Skills, MCP connectors, and plugins. Extract a Skill from a completed task reply, review and edit the draft, then save it to My Skills. |
| **Meeting notes** | Record the microphone, computer audio, or both where supported. Transcribe locally, play back by timestamp, and correct the transcript. Confirm the recipient before using a model to produce a summary, decisions, and action items. Export transcripts, subtitles, recordings, or notes. |
| **Knowledge base and memory** | Search local documents using keywords and semantic retrieval and bring relevant passages into answers. Save, inspect, correct, or disable memories scoped to your profile or project. |
| **Scheduled tasks** | Run tasks on local time and review the result and approvals for each run. The computer and app must be available. Enable background operation in **Settings → General** to return to running or pending tasks from the menu bar or system tray. |

- **Office output** supports Word, PDF, Excel, and PowerPoint. Files go to `EchoPilot成果/` in the task workspace by default. You can merge, split, and reorder pages in existing PDFs and check which visible text and ranges were read in task attachments. [Office guide (Chinese)](docs/README.md#办公文档与实时信息)
- **Browser and desktop control** can be enabled in **Settings → Security and permissions**. Describe the target page or application and the action you want. The agent selects Browser Use or Computer Use for the task. Available controls depend on the platform, browser connection, and system permissions. You can pause or take over. [Platform and control guide (Chinese)](docs/README.md#浏览器和电脑操作)
- **Working directories** are dedicated subdirectories by default. Standalone tasks get a folder under `Tasks/` and projects get a folder under `Projects/` in the default workspace. If you bind an existing directory, the task works in that directory. [Projects, experts, and Skills (Chinese)](docs/README.md#团队项目与-skill)

## Data and permissions

- **Files and account data.** The default application data directory is `~/.echo-agent/`. Set `ECHO_AGENT_HOME` before launch to use a different directory. Personal model connections and credentials are stored in `config.toml` there. Working files live in the directory bound to the task or project. **Settings → Data management** provides local backup and restore. [Backup and recovery (Chinese)](docs/desktop-recovery.md)
- **Task authorization.** Workspace scope, task permission mode, and operation approvals govern tool calls. Browser and desktop control are off by default. Once enabled, they still require task and system permissions. When an operation's status is unknown, verify the result before continuing. [Permissions and takeover (Chinese)](docs/README.md#浏览器和电脑操作)
- **Local processing and model requests.** Personal knowledge embeddings, reranking, and speech transcription run locally. Reference passages, web content, or screenshots needed for a task can be sent to the selected model provider. Generating meeting notes sends the meeting title and transcript to the confirmed recipient. [Local retrieval (Chinese)](docs/README.md#本地检索) · [Meeting notes (Chinese)](docs/README.md#录音与会议纪要)

## Architecture and data flow

The React interface uses Tauri commands and events to communicate with the Rust desktop host. The Desktop Harness coordinates sessions, permissions, and execution state and connects to the Agent Runtime through in-process ACP channels. The Runtime handles model streaming, tools, memory, and session persistence. The Office Worker uses bundled Node.js to generate documents. A bundled speech component transcribes recordings locally.

```mermaid
flowchart LR
    UI["React interface"] <-->|Tauri commands and events| Host["Rust desktop host"]
    Host <--> Harness["Desktop Harness"]
    Harness <-->|In-process ACP| Runtime["Agent Runtime"]
    Runtime --> Models["Model services"]
    Runtime --> Tools["Local tools and MCP"]
    Host --> Office["Office Worker"]
    Host --> Speech["Local speech component"]
```

| Source | Responsibility |
| --- | --- |
| [`src/`](src/) · [Agent client](src/lib/agent-client.ts) | React interface, session state, request dispatch, and event subscriptions. |
| [`src-tauri/src/`](src-tauri/src/) · [Desktop Harness](src-tauri/src/harness/) | Native windows, Tauri commands, and desktop services. |
| [`agent/`](agent/) · [Runtime crate](agent/crates/echo-agent-runtime/) | Rust Agent workspace, execution engine, and terminal entry points. |
| [`browser-extension/`](browser-extension/) · [Bundled capabilities (Chinese)](src-tauri/resources/desktop-capabilities/README.md) | Browser extension and experts and Skills shipped with the desktop app. |
| [`scripts/`](scripts/) · [`third-party/`](third-party/) | Build and validation scripts and maintained third-party dependencies. |

## Development and contributions

| Command | Purpose |
| --- | --- |
| `pnpm test` | Run frontend and script Vitest tests. |
| `pnpm build` | Type-check TypeScript and build production frontend assets. |
| `pnpm test:rust` · `pnpm test:runtime:rust` | Test the Rust desktop host and embedded Runtime, respectively. |
| `pnpm office:test` | Verify local Office generation and editable deliverables. |
| `pnpm dist:mac` · `pnpm dist:win` | Build installers on their respective platforms. |

Follow [AGENTS.md](AGENTS.md) for the checks that apply to your change and include the results in your pull request. Report problems on [GitHub Issues](https://github.com/fuyuxiang/echo-agent-desktop/issues).

[Development and validation (Chinese)](docs/testing.md) · [Desktop release process (Chinese)](docs/desktop-release.md) · [Dependency security (Chinese)](docs/dependency-security.md) · [Skill capability manifests (Chinese)](docs/skill-capability-manifest.md)

## License

The desktop application code is released under [AGPL-3.0-only](LICENSE). The embedded Agent Runtime is licensed under [Apache-2.0](agent/LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md) for licenses of bundled resources and other components.
