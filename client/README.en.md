<p align="center"><img src="app-icon.png" width="88" height="88" alt="EchoAgent icon" /></p>

<h1 align="center">EchoAgent</h1>

<p align="center"><strong>Let AI finish work in a real workspace, with every step visible and under your control.</strong><br />A source-available, local-first desktop agent workspace for conversations, documents, knowledge, task execution, and reviewable delivery.</p>

<p align="center"><a href="README.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#capabilities">Capabilities</a> · <a href="#architecture-and-data-flow">Architecture</a> · <a href="#contributing">Contribute</a> · <a href="https://github.com/fuyuxiang/echo-agent-desktop/issues">Issues</a></p>

<p align="center"><a href="https://github.com/fuyuxiang/echo-agent-desktop/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/fuyuxiang/echo-agent-desktop/ci.yml?branch=main&amp;label=CI" alt="CI status" /></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-2ea44f" alt="AGPL-3.0-only license" /></a> <img src="https://img.shields.io/badge/desktop-macOS%20%7C%20Windows-2563eb" alt="Desktop platforms: macOS and Windows" /> <img src="https://img.shields.io/badge/Tauri-2-24c8db" alt="Tauri 2" /></p>

<p align="center"><img src="docs/images/echoagent-home.png" width="100%" alt="EchoAgent home screen with a task composer, model picker, workspace picker, and permission mode" /></p>

EchoAgent binds each conversation to a real working directory. Choose a model and permission mode, describe a goal, then inspect plans, tool calls, file changes, and results in one desktop app. Most application state stays on your computer; model inference and optional external services still require network access.

## Capabilities

| Area | Current implementation |
| --- | --- |
| **Projects and expert collaboration** | Ask experts to help in project discussions, delegate work, confirm decisions, and inspect deliverables. Share projects with organization members for discussion, delivery, and review. |
| **Agent tasks** | Streaming conversations, plans and tasks, tool calls, approvals, session history, editing and resending a message, rewinding or continuing from a past turn, and subagent status. |
| **Browser and desktop control** | Browser Use supports the built-in browser, isolated task profiles, and the browser extension. Built-in browser sign-ins on public sites are shared within the same EchoAgent account. Pause the agent to take over the same tab. Computer Use supports macOS AX and Windows UIA native controls, with screenshots and coordinates as a fallback. Availability depends on the device. |
| **Models and extensions** | Personal model connections and organization models; MCP, Skills, Plugins, connectors, and reusable experts. |
| **Knowledge and documents** | Local knowledge index, project context, memory, common-file reading, and local generation of Word, PDF, Excel, and PowerPoint files. |
| **Ongoing work** | Projects and work items, scheduled automations, notifications, meeting recordings and minutes, plus optional WeChat remote sessions and organization services. |

Instructions for documents, recordings, scheduling, and WeChat are in the [user and maintenance guide (Chinese)](docs/README.md). For executable Skills, see [Skill capability declarations (Chinese)](docs/skill-capability-manifest.md).

## Quick start

### Install the desktop app

Desktop release targets are **Windows x86_64**, **macOS Apple Silicon**, and **macOS Intel**. Public installers are listed on [GitHub Releases](https://github.com/fuyuxiang/echo-agent-desktop/releases). This guide describes the current source. To use the capabilities described here, use an installer built from the corresponding version or run from source as described below.

The installer and installed app are named EchoAgent. The desktop interface displays EchoPilot.

### Run from source

You need Node.js **22.23.4+ (22.x) or 24.22.1+ (24.x)**, pnpm **10**, Rust **1.96.0+** (stable), the Protocol Buffers compiler `protoc`, and your platform's native build tools. macOS requires Xcode Command Line Tools. Windows requires the Visual Studio 2022 C++ build tools and Windows SDK. The embedded Agent Runtime source is committed in this repository; no submodule initialization is needed.

**macOS**

```bash
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm setup:mac
pnpm install --frozen-lockfile
pnpm tauri dev
```

**Windows (PowerShell)**

Speech asset preparation requires Python. Put `python` on PATH or set `PYTHON` to its executable before starting. CI uses Python 3.12.

```powershell
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm setup:win
pnpm install --frozen-lockfile
.\dev.bat
```

The first launch prepares the Office worker, bundled Node.js, retrieval and speech assets, and compiles the Rust Runtime, so it can take longer than later builds. `pnpm tauri dev` starts the full desktop app; `pnpm dev` starts only the Vite frontend.

### Start your first task

1. Select a working directory, model, and permission mode on the home screen.
2. Describe your goal and send it. For file tasks, select the directory you intend to authorize.
3. Follow the plan and tool activity, handle approval requests when they appear, and inspect diffs and verification results for file changes.

Chat uses a configured personal model or a model provided by your organization. Add and test personal connections under **Settings → Models**. Custom connections support OpenAI, Anthropic, and compatible APIs. Tool use and other model features depend on the service. Personal model configuration is stored in `~/.echo-agent/config.toml`. If a scheduled task asks for a model, select an available model or choose **Automatically select a model** before enabling it.

### Control your desktop through chat

Enable **Allow computer and browser operations** under **Settings → Security and permissions**. In chat, describe the target app, action, and expected result. On macOS, for example: “Use the desktop to open TextEdit, create a plain-text document containing ‘Meeting notes’, and save it to the Desktop as ‘Meeting notes.txt’.” On Windows, specify Notepad. An explicit desktop request automatically selects Computer Use.

- The agent can work through multiple steps in one task. Send “停一下” or `/pause` to pause. Send a follow-up such as “continue saving” in the same chat or select “继续任务” (Continue task) to resume.
- Add a save location, filename, or other requirement in the same chat. After an application restart, the task stays paused until you explicitly continue.
- Check the actual saved path and file content. Clicking Save or receiving a successful tool response does not prove the file was saved correctly.

On macOS, grant Accessibility and Screen Recording permission to the app you run. Windows requires an accessible interactive desktop. Locked screens, system security interfaces, and protected controls may require manual intervention. [Platform and permission guide (Chinese)](docs/README.md#浏览器和电脑操作)

## Architecture and data flow

React 18 renders the interface. Tauri 2 and Rust manage native capabilities, state, and processes. The Desktop Harness coordinates runtime generations, session admission, permissions, and events over typed ACP channels. The in-process Agent Runtime runs turns, calls models and tools, and owns memory and session persistence. A local, task-bound MCP service provides browser and computer automation.

```mermaid
flowchart LR
    User --> UI["React interface"]
    UI <-->|Tauri commands and events| Host["Rust desktop host"]
    Host --> Harness["Desktop Harness"]
    Harness <-->|ACP Channel| Runtime["Embedded Agent Runtime"]
    Host --> Office["Office worker and bundled Node.js"]
    Host --> Workspace["Workspace and local data"]
    Runtime --> Workspace
    Runtime --> Services["Models, MCP, Skills, and desktop automation"]
```

| Directory | Responsibility |
| --- | --- |
| [`src/`](src/) | React UI, state management, and frontend domain logic. |
| [`src-tauri/`](src-tauri/) | Tauri host, platform integration, and product services. Desktop runtime control lives in [`src/harness/`](src-tauri/src/harness/). |
| [`agent/`](agent/) | Maintained Agent source and Cargo workspace. `crates/` contains the embedded Runtime and libraries. `terminal/` contains the terminal client. |
| [`third-party/`](third-party/) · [`LICENSES/`](LICENSES/) | Local third-party source and licenses for separately distributed resources. |
| [`scripts/`](scripts/) · [`docs/`](docs/README.md) | Build, verification, release scripts, and maintenance guides. |

Plugins can be enabled or disabled. The plugins page shows all affected plugins before uninstalling a managed package and can open the folder for an externally managed source.

### Menu bar and system tray

The macOS menu bar and Windows system tray show up to three tasks, prioritizing pending approvals, running tasks, and recently opened tasks. Project collaboration appears as one entry. Select a task to return to its conversation or project collaboration. Pending tasks open at the relevant permission request, question, or plan approval. Use **View all tasks** to search across workspaces.

Manage whether the app keeps running after you close the window under **Settings → General → Background operation**. If work is running or awaiting confirmation, the app asks for confirmation before quitting.

### Local retrieval models

Personal knowledge and local memory use bundled, pinned ONNX INT8 versions of `BAAI/bge-base-zh-v1.5` (768 dimensions) and `BAAI/bge-reranker-base` (about 400MB installed). The app reads its bundled files directly. Local retrieval works offline from first use. If models are missing, fail to load, or the device lacks support, Knowledge keeps keyword search available. Reinstalling the app can restore missing or damaged bundled files. Wide spreadsheets retain non-empty values with cell coordinates, and presentation citations follow the actual slide order. Automatic memory recall skips reranking and caps semantic waiting at 650ms. Organization knowledge retains its server-side scopes, authorization, citations and model pipeline. Retrieved evidence provenance survives conversation persistence and compaction, preventing automatic conversion into unrestricted personal memory.

Embeddings and reranking run locally. Evidence used to answer and content used for memory extraction still reach the selected chat model. Fixed model versions, offline paths and checksums are in `agent/crates/echo-agent-memory/src/model-assets.json`.

Tauri development and packaging run `pnpm retrieval:prepare`, which reuses verified files in `src-tauri/resources/retrieval-models/`. To fill in missing or corrupt files, it downloads the bundle from the pinned [GitHub Release](https://github.com/fuyuxiang/echo-agent-desktop/releases/tag/retrieval-models-v1), checks its SHA256, extracts it with the system `tar`, and verifies each model file. For offline builds, use `pnpm retrieval:prepare --source /path/to/models` or set `ECHO_RETRIEVAL_MODELS_SOURCE`. `pnpm retrieval:check` validates each file's SHA256. Release compilation also rejects incomplete or corrupt resources. Model and inference runtime license notices are included in the installer.

With verified model files available, `pnpm test:retrieval-offline` uses separate fresh profiles to test bundled first use without copying weights and offline package import into user data, including real embeddings, reranking and file verification.

### Memory

Manage the memory switch and records under **Settings → Memory**. Completed tasks can extract reusable preferences, work context, project facts, and recent follow-ups; pending extraction is retained for retry. Global preferences work across projects, while project facts stay scoped to their workspace. You can add, correct, forget, inspect sources, import text or JSON with a preview, and copy an export. Manually saved records are protected from automatic rewriting.

Corrections and forgetting exclude superseded facts and associated sources from subsequent use. Inactive records remain available for inspection, and original chats remain in history. Turning memory off stops its use and automatic extraction in subsequent requests while keeping existing records manageable.

### Reusable workflows

Choose **Save as reusable workflow** on a chat or scheduled result. Default tasks share a workflow library while keeping their task files separate. Tasks with a selected workspace use that workspace’s library. Open **Experts · Skills · Connectors → Skills → Reusable skills** to inspect versions, sources, and test results.

Verification compares model outputs against independent test cases. It runs without tools or connectors. You can enable a verified version as a workspace skill or pin it to a scheduled task. Scheduled runs check the actual model against the verified model and use the pinned instructions when the workspace publishes a newer revision.

Automatic drafting is optional per workspace. It sends relevant task text, results, and feedback to the source task’s model for analysis. Drafts with existing checks can be verified automatically. Publishing and binding require user action.

### Projects and expert collaboration

Set up personal experts and any required capabilities under **Experts · Skills · Connectors**, then add experts to the discussion in project details. Choose a workspace for the project and assign specific work to multiple experts in **Local discussion**. From the original message, inspect assignments, handle approvals, stop execution, and open deliverables. You can also propose decisions, create tasks from the discussion, and open the source of a decision or deliverable.

With an organization account, share projects with other members and switch between **Local discussion** and **Organization discussion**. Shared experts can analyze material in read-only mode. Create a collaboration task to write files or use connectors through the desktop app’s approval flow. Shared deliverables are available for review from the original discussion. [Project and Skill guide (Chinese)](docs/README.md#团队项目与-skill)

### Data and permission boundaries

- The default data root is `~/.echo-agent/`. Set `ECHO_AGENT_HOME` before launch to change it. Personal model connections are stored in `config.toml`. Manage MCP services in the connectors page. Sessions and other local data live under the data root. [Backup and recovery (Chinese)](docs/desktop-recovery.md#备份与恢复)
- Provider API keys are stored in a local configuration file. Protect it and do not commit it or attach it to a public issue. Personal model connections require HTTPS by default; HTTP requires explicit consent.
- The selected model service receives task content and any webpage content or screenshots needed for the operation. MCP, notifications, cloud storage, and optional organization features may also access external services.
- Workspace authorization, permission modes, and action confirmations govern Agent activity. Browser Use restricts private-network access by default. Computer Use starts from an explicit user task and executes continuously without per-step approval. Pausing, stopping, switching modes, or restarting revokes the old execution lease; operating-system permissions remain required.

## Development

| Command | Purpose |
| --- | --- |
| `pnpm tauri dev` | Start the full desktop app, preparing retrieval, speech, and Office resources automatically. |
| `pnpm test` | Run the frontend and `scripts/**/*.test.mjs` Vitest projects. |
| `pnpm test:scripts` | Verify browser labels, test signing, process cleanup, log redaction, native review guards, desktop task evidence, pagination, timing, and tool inputs; also run in CI. |
| `pnpm test:security` | Check frontend dependency compatibility, Rust lockfile coverage, Tauri versions, and the Office Node.js runtime version. |
| `pnpm security:audit` | Use Python 3.11+ and network access to audit frontend and all Rust lockfiles, retaining raw reports; also run in CI. |
| `pnpm test:native-guards` | On macOS, run synthetic native review report, isolation, and continuation regressions without starting the desktop app; this does not qualify real UI behavior. |
| `pnpm test:desktop-native` | Compile production native desktop modules independently and run regressions without starting the full Runtime or dispatching desktop input; macOS event-object tests require an accessible graphical session. |
| `pnpm test:task-recovery` | Verify webpage input and task recovery UI in real Chromium; requires Playwright and Chromium, configurable with `PLAYWRIGHT_MODULE` and `CHROME_BIN`. |
| `pnpm test:mermaid` | Verify actual diagram rendering, wrapping, preview, copy, download and failure recovery; also test native WKWebView on macOS. |
| `pnpm test:ui:contrast` | Check text, controls and status icons across themes, window sizes and font sizes, including overlays, plan approval, dirty-file counts, recording animation and edited fields. Unreadable reference cases verify the detector itself. |
| `pnpm test:ui:contrast:complex` / `pnpm test:ui:contrast:webkit` | Sample actual pixels behind text on gradients, illustrations and select controls, or verify native macOS WKWebView forms and theme changes. |
| `pnpm build` | Type-check TypeScript and build the production frontend. |
| `pnpm test:production-startup` | After building, serve production assets and check startup, script errors, and resource loading in an isolated browser; CI retains screenshots and reports. |
| `pnpm office:test` | Verify the built-in document generator. |
| `pnpm test:rust` | Run all Rust unit and integration tests with isolated data; locally sign this workspace's test harnesses on macOS before execution. |
| `pnpm test:memory:rust` | Run the memory dependency's complete unit suite with isolated data, including source logs, forgetting, archives and title corrections; locally sign its own harness on macOS. Runs in CI. |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check` | Check Rust formatting. |
| `cargo clippy --locked --manifest-path src-tauri/Cargo.toml --lib -- -D warnings` | Run Rust static analysis. |
| `pnpm dist:mac` / `pnpm dist:win` | Build an installer on the corresponding platform; production releases require platform signing. |

CI runs Rust formatting independently so formatting errors do not prevent static analysis and functional test results. Before committing, run `cargo fmt --manifest-path src-tauri/Cargo.toml` to format the code, then run the formatting check, Clippy and `pnpm test:rust` listed above.

Rust development and tests default to `debug = "line-tables-only"`, retaining file and line locations in backtraces while disabling incremental compilation to avoid large query caches and duplicate object files. This policy covers the desktop, embedded Runtime, speech worker and three standalone check workspaces; tests inherit the development profile. Cargo still reuses unchanged crates, but edited crates are recompiled, so repeated small edits may build more slowly. Release builds also disable incremental compilation and keep their existing optimization levels, panic strategies and packaging flow.

For Rust debugger sessions that need local variables or type information, temporarily enable full debug information (macOS/Linux):

```bash
CARGO_PROFILE_DEV_DEBUG=2 pnpm tauri dev
CARGO_PROFILE_TEST_DEBUG=2 pnpm test:rust
```

In PowerShell, set `$env:CARGO_PROFILE_DEV_DEBUG = "2"` or `$env:CARGO_PROFILE_TEST_DEBUG = "2"` before the corresponding command, then clear it with `Remove-Item Env:CARGO_PROFILE_DEV_DEBUG` or `Remove-Item Env:CARGO_PROFILE_TEST_DEBUG`. Full debug information increases artifact size; enable it as needed.

These profiles do not impose a size limit on `target/`. Toolchain, feature or debug-setting changes can leave old hashed artifacts. Once related builds and programs have stopped, clean individual profiles, for example:

```bash
cargo clean --manifest-path src-tauri/Cargo.toml --profile dev
cargo clean --manifest-path src-tauri/Cargo.toml --profile release
cargo clean --manifest-path scripts/desktop-native-check/Cargo.toml --profile dev
```

`pnpm dist:win` explicitly uses the `x86_64-pc-windows-msvc` target, placing release artifacts in `src-tauri/target/x86_64-pc-windows-msvc/release/` by default. Clean that directory separately:

```bash
cargo clean --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target/x86_64-pc-windows-msvc --profile release
```

For other builds using `--target`, point to the corresponding target directory. If `CARGO_TARGET_DIR` is set, replace the path in the command with the actual path.

Tests and development share `target/debug/`. Clean other standalone workspaces using their manifests and actual target directories; the custom stability fixture uses `--profile stability`. The speech script stores host build tools in `src-tauri/target/meeting-speech/release/` and target artifacts in `src-tauri/target/meeting-speech/<target-triple>/release/`. Clean the latter with `cargo clean --manifest-path src-tauri/meeting-speech/Cargo.toml --target-dir src-tauri/target/meeting-speech/<target-triple> --profile release`, replacing the placeholder with the actual target, such as `aarch64-apple-darwin`. Omit the target-triple path component from `--target-dir` to clean host build tools.

Cleaning by profile preserves downloaded models and dependencies. Avoid clearing all of `src-tauri/target/`: its `meeting-speech-assets/` directory caches speech resources needed for offline rebuilds.

For packaging, signing, and publishing, see the [desktop release guide (Chinese)](docs/desktop-release.md).

For dependency upgrades, compatibility patches, and lockfiles, see [dependency security maintenance (Chinese)](docs/dependency-security.md).

Native acceptance runners use a desktop executable with embedded frontend assets and isolated test data. See [native app and model testing (Chinese)](docs/testing.md#原生应用与真实模型) for setup and [real-device Computer Use testing (Chinese)](docs/testing.md#电脑操作实机验收) for file and UI verification.

Diagram checks use the root Playwright development dependency, or accept `PLAYWRIGHT_MODULE` pointing to an independently installed Playwright `index.mjs`. Browser tools are used only for development checks. The checks use an ephemeral local port and the production SVG image to verify text and node bounds, long circular labels, explicit line breaks, multiline Markdown, tree connections, configuration isolation between diagram kinds, preview, source, copy, download, and failure recovery. Set `CHROME_BIN` to select Chromium and `UI_REVIEW_OUTPUT` to choose the screenshot and geometry directory. Native WKWebView checks on macOS require Xcode Command Line Tools and cover the same label boundaries and configuration isolation. CI runs these checks on Windows, macOS, and Linux.

## Contributing

Contributions to issues, docs, tests, and code are welcome. Create a branch from `main`, run checks relevant to your change, and describe the change, risks, and verification in your pull request. Open an [issue](https://github.com/fuyuxiang/echo-agent-desktop/issues) to discuss larger features or architectural changes.

## FAQ

<details>
<summary>Can I use a local model?</summary>

Yes. Add a local service with an OpenAI- or Anthropic-compatible API as a custom connection. HTTP connections must be explicitly allowed under the app's connection policy. Tool use and multimodal support depend on the specific model.

</details>

<details>
<summary>Do I need an EchoAgent account for personal use?</summary>

No. Configure your own personal model connection. Organization services are optional.

</details>

<details>
<summary>Is Linux supported?</summary>

Linux is available for source builds. There is currently no official Linux desktop installer. [Platform requirements (Chinese)](docs/README.md#浏览器和电脑操作)

</details>

## License and acknowledgements

Original project code is available under the [AGPL-3.0-only](LICENSE). The embedded Runtime, Node.js, and other third-party components retain their respective licenses. [Third-party notices](THIRD_PARTY_NOTICES.md)

Built with [Tauri](https://tauri.app/) and [React](https://react.dev/).
