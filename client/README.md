<p align="center"><img src="app-icon.png" width="88" height="88" alt="EchoAgent 图标" /></p>

<h1 align="center">EchoAgent</h1>

<p align="center"><strong>让 AI 在真实工作区中完成任务，并让每一步都可查看、可控制。</strong><br />源码开放、本地优先的桌面 Agent 工作台，集成对话、办公文档、知识管理、任务执行与交付。</p>

<p align="center"><a href="README.en.md">English</a> · <a href="#快速开始">快速开始</a> · <a href="#主要能力">主要能力</a> · <a href="#架构与数据流">架构</a> · <a href="#参与贡献">参与贡献</a> · <a href="https://github.com/fuyuxiang/echo-agent-desktop/issues">反馈问题</a></p>

<p align="center"><a href="https://github.com/fuyuxiang/echo-agent-desktop/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/fuyuxiang/echo-agent-desktop/ci.yml?branch=main&amp;label=CI" alt="CI 状态" /></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-2ea44f" alt="AGPL-3.0-only 许可证" /></a> <img src="https://img.shields.io/badge/desktop-macOS%20%7C%20Windows-2563eb" alt="桌面平台：macOS、Windows" /> <img src="https://img.shields.io/badge/Tauri-2-24c8db" alt="Tauri 2" /></p>

<p align="center"><img src="docs/images/echoagent-home.png" width="100%" alt="EchoAgent 首页，包含任务输入框、模型选择、工作目录和权限模式" /></p>

EchoAgent 将会话绑定到实际工作目录。你可以选择模型和权限模式，提出目标，随后在同一桌面应用中查看 Agent 的计划、工具调用、文件变更和结果。应用状态主要保存在本机；模型推理及按需启用的外部服务仍需要网络连接。

## 主要能力

| 场景 | 当前实现 |
| --- | --- |
| **项目与专家协作** | 在项目讨论中调用专家、分派工作、确认决定和查看成果。共享项目可与组织成员讨论、交付和验收。 |
| **Agent 任务** | 流式对话、计划与任务、工具调用、权限审批、会话历史、编辑后重发、回溯与从历史轮次接续、子 Agent 状态。 |
| **浏览器与桌面操作** | Browser Use 支持会话内置浏览器、任务独立浏览器和浏览器扩展。内置浏览器的公网登录资料按账号共享，可暂停 Agent 并接手同一标签。Computer Use 支持 macOS AX / Windows UIA 原生控件与截图坐标后备，可按应用定向操作。能力由当前设备检测。 |
| **模型与扩展** | 个人模型连接与组织模型；支持 MCP、Skills、Plugins、连接器与专家。 |
| **知识与办公** | 本地知识索引、项目上下文、记忆；在任务中读取常见文件，并在本机生成 Word、PDF、Excel 和 PowerPoint。 |
| **持续工作** | 项目与工作项、定时任务、通知、会议录音与纪要，以及可选的微信远程会话和组织服务。 |

办公文档、录音、定时任务和微信接入见 [使用与维护指南](docs/README.md)。编写可执行 Skill 可参考 [Skill 能力声明](docs/skill-capability-manifest.md)。

## 快速开始

### 安装桌面应用

桌面发行目标为 **Windows x86_64**、**macOS Apple Silicon** 和 **macOS Intel**。公开安装包见 [GitHub Releases](https://github.com/fuyuxiang/echo-agent-desktop/releases)。本文档对应当前源码。要使用这里介绍的能力，请使用对应版本的安装包，或按下文从源码运行。

安装包和应用名称为 EchoAgent，打开后窗口内显示 EchoPilot。

### 从源码运行

构建需要 Node.js **22.23.4+（22.x）或 24.22.1+（24.x）**、pnpm **10**、Rust **1.96.0+**（stable）、Protocol Buffers 编译器 `protoc`，以及对应平台的原生工具链。macOS 需要 Xcode Command Line Tools；Windows 需要 Visual Studio 2022 C++ 构建工具和 Windows SDK。完整的内嵌 Agent Runtime 源码已经随仓库提交，无需初始化 submodule。

**macOS**

```bash
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm setup:mac
pnpm install --frozen-lockfile
pnpm tauri dev
```

**Windows（PowerShell）**

准备语音资源需要 Python。将 `python` 加入 PATH，或在启动前通过 `PYTHON` 指定其可执行文件。CI 使用 Python 3.12。

```powershell
git clone https://github.com/fuyuxiang/echo-agent-desktop.git
cd echo-agent-desktop
pnpm setup:win
pnpm install --frozen-lockfile
.\dev.bat
```

首次启动会构建并暂存 Office Worker、随包 Node.js、检索与语音资源，并编译 Rust Runtime，可能需要较长时间。`pnpm tauri dev` 运行完整桌面应用。`pnpm dev` 启动 Vite 前端。

### 创建第一个任务

1. 在首页选择工作目录、模型和权限模式。
2. 输入目标并发送；如果任务要读写文件，请选择实际要授权的目录。
3. 查看计划与工具执行过程，按需处理权限请求；有文件修改时检查 Diff 和验证结果。

聊天使用已配置的个人模型或组织提供的模型。在「设置 → 模型」中添加并测试个人连接。自定义连接支持 OpenAI、Anthropic 及其兼容接口，工具调用等能力取决于实际服务。个人模型配置保存在本机 `~/.echo-agent/config.toml`。定时任务显示「待选模型」时，在任务中选定可用模型或「自动选择模型」后再启用。

### 用自然语言操作电脑

先在「设置 → 安全与权限」开启「允许电脑和浏览器操作」，再在聊天中说明目标应用、操作和结果。例如在 macOS 发送：“请在 TextEdit 新建纯文本文稿，写入‘会议记录’，保存到桌面的‘会议记录.txt’。”Windows 可指定记事本。明确的电脑操作请求会自动接入 Computer Use。

- 任务内连续执行。发送「停一下」或 `/pause` 可暂停，在同一聊天发送「继续保存」或点击「继续任务」可续做。
- 保存位置、文件名等要求可继续在同一聊天补充。应用重启后任务以暂停状态保留，需要主动继续。
- 完成后核对实际保存路径和文件内容；点击保存或工具返回成功不等于文件已经正确保存。

macOS 需要在系统设置中为实际运行的应用授予「辅助功能」和「屏幕录制」权限。Windows 需要可访问的交互桌面。锁屏、系统安全界面和受保护控件可能需要用户接管。 [平台与权限说明](docs/README.md#浏览器和电脑操作)

## 架构与数据流

EchoAgent 使用 React 18 构建界面，Tauri 2 与 Rust 负责桌面能力、状态和进程管理。Desktop Harness 协调运行代次、会话、权限与事件，通过类型化 ACP Channel 调用同进程的 Agent Runtime。Runtime 负责多轮执行、模型调用、工具、记忆和会话持久化。浏览器和电脑操作由当前任务绑定的本地 MCP 服务提供。

```mermaid
flowchart LR
    User["用户"] --> UI["React 界面"]
    UI <-->|Tauri 命令与事件| Host["Rust 桌面宿主"]
    Host --> Harness["Desktop Harness"]
    Harness <-->|ACP Channel| Runtime["内嵌 Agent Runtime"]
    Host --> Office["Office Worker 与随包 Node.js"]
    Host --> Workspace["工作目录与本地数据"]
    Runtime --> Workspace
    Runtime --> Services["模型、MCP、Skills 与桌面自动化"]
```

| 目录 | 职责 |
| --- | --- |
| [`src/`](src/) | React 界面、状态管理与前端领域逻辑。 |
| [`src-tauri/`](src-tauri/) | Tauri 宿主与平台、业务服务。桌面运行控制位于 [`src/harness/`](src-tauri/src/harness/)。 |
| [`agent/`](agent/) | 自主维护的 Agent 源码与 Cargo workspace。内嵌 Runtime 在 `crates/`，终端客户端在 `terminal/`。 |
| [`third-party/`](third-party/) · [`LICENSES/`](LICENSES/) | 本地维护的第三方源码及独立分发资源的许可。 |
| [`scripts/`](scripts/) · [`docs/`](docs/README.md) | 构建、验证、发行脚本与维护指南。 |

插件可启用／禁用，按来源卸载受管理的安装包或移除用户配置路径。卸载前会列出同一安装包内受影响的插件，外部来源可打开目录管理。操作失败保留错误信息以便重试。

### 菜单栏与系统托盘

macOS 菜单栏和 Windows 系统托盘最多展示三个任务入口，优先显示待确认、运行中和最近访问的任务。项目协作按一项显示。点击任务可回到原会话或项目协作，待确认任务会定位到相应的授权、提问或计划确认。点「查看全部任务…」可跨工作区搜索任务。

在「设置 → 通用 → 后台运行」控制关闭窗口后是否继续运行。退出应用时，如有工作正在执行或等待确认，客户端会提示确认。

### 本地知识检索

个人知识库和本地记忆使用客户端内置的 `BAAI/bge-base-zh-v1.5`（768 维）与 `BAAI/bge-reranker-base`，固定版本的 ONNX INT8 模型约占 400MB 安装空间。安装后直接读取应用资源，首次使用无需下载或复制模型，断网也可进行本地检索；检索文本不会发送给外网向量或重排服务。模型缺失、加载失败或设备不支持本地语义检索时，知识库会提示可继续使用关键词搜索。内置模型文件缺失或损坏时，可重新安装客户端恢复安装资源。

个人知识库结合中文双字词索引、英文关键词与向量召回，再筛选和重排相关段落；支持保留 Word 段落／表格、Excel 工作表／共享字符串和 PPT 实际展示顺序与页码。宽表按单元格地址保留全部非空值，避免空列展开或数据覆盖。长中文文本按 token 预算切分，并保留标题和重叠上下文。升级模型会在独立索引代次中准备，原始文档与旧索引保留。日常记忆自动回忆不运行重排，语义等待预算为 650ms，超时返回关键词结果；显式深度查询可重排。组织知识继续使用组织服务的模型、权限、范围和引用，不复用个人索引；知识来源会保存在会话中，阻止检索结论经自动整理变成个人事实。

向量生成和重排在本机完成；参与回答的资料和自动整理记忆的内容仍会交给当前对话模型。离线模型目录结构为 `embedding/{model.onnx,tokenizer.json}` 与 `reranker/{model.onnx,tokenizer.json}`；准确下载版本、文件名和 SHA256 在 `agent/crates/echo-agent-memory/src/model-assets.json`。原模型说明：[Embedding](https://huggingface.co/BAAI/bge-base-zh-v1.5)、[Reranker](https://huggingface.co/BAAI/bge-reranker-base)。

开发与打包时自动运行 `pnpm retrieval:prepare`，优先复用 `src-tauri/resources/retrieval-models/` 中已通过校验的模型。需要补齐时从固定的 [GitHub Release](https://github.com/fuyuxiang/echo-agent-desktop/releases/tag/retrieval-models-v1) 下载模型包，校验压缩包的 SHA256 后用系统 `tar` 解包，再逐文件校验。离线构建可运行 `pnpm retrieval:prepare --source /path/to/models`，或设置 `ECHO_RETRIEVAL_MODELS_SOURCE` 指向上述离线目录。`pnpm retrieval:check` 检查所有文件的 SHA256；Release 编译也会强制校验，缺失或损坏会中止构建。安装包携带模型与推理运行时的许可说明。

`pnpm test:retrieval-packaging` 验证资源准备与损坏处理；准备真实模型后，`pnpm test:retrieval-offline` 分别使用全新数据目录验证内置模型离线首用（不复制权重）和离线包导入（写入用户目录），覆盖真实向量生成、重排和文件校验。

### 记忆

“设置 → 记忆”集中管理总开关与记忆内容。任务完成后自动提取有依据的个人偏好、工作背景、项目事实和近期事项；提取失败或快速退出时保留待处理内容，重新打开工作区后重试。全局偏好跨项目使用，项目事实按工作区隔离；短期事项可标记完成或设置有效期。历史问题可由助手查找原对话，并读取来源消息核实。

支持添加、更正、遗忘、来源查看，以及粘贴其他 AI 的文本或 JSON 预览导入、复制导出。手动保存的内容不会被自动整理覆盖；更正和遗忘会排除旧事实及关联来源的再次使用。遗忘条目保留在“已停用”供检查，原聊天仍可在历史记录中查看。关闭总开关立即停止后续请求中的记忆使用和自动提取，已有内容仍可管理。

### 可复用流程

在对话或定时结果中选择「保存为可复用流程」，编辑提取的草稿或直接编写步骤。默认任务把流程保存在共享的默认工作区，任务文件仍各自独立。指定工作区的任务使用该工作区的流程库。在「专家·技能·连接器 → 技能 → 可复用技能」可以查看保存位置、版本和来源。

用独立的输入和预期输出验证草稿。同一模型会分别生成对照与候选输出，再按文本或 JSON 规则检查。验证通过表示模型输出符合用例，验证过程中不运行工具或连接器。验证失败时，可以用首个失败用例生成改进草稿。通过后可启用为工作区技能，或在定时任务详情锁定版本。定时任务运行前会核对实际模型与验收模型，工作区后续启用的版本不会替换已绑定的版本。

各工作区可单独开启自动草稿。开启后，应用会将相关任务文字、结果和反馈发送给来源任务的模型，分析明确反馈或已绑定流程的定时工具失败。可确认的候选已有验收用例时会自动验证，启用和绑定由用户确认。

### 项目与专家协作

在「专家·技能·连接器」配置个人专家和所需能力，再到项目详情为讨论添加专家。为项目选择工作区后，可在「本机讨论」向多位专家分配明确的工作，在原消息下查看分工、处理审批、停止执行和打开成果。项目对话也可提议决定、从讨论创建任务，以及查看决定和成果的来源。

登录组织服务后，可把项目共享给组织成员，并在「本机讨论」与「组织讨论」之间切换。共享专家可以在组织讨论中做只读分析。需要写文件或调用连接器时，可创建协作任务，经权限审批后在桌面执行。共享成果可以回到原讨论查看和验收。 [项目与 Skill 使用指南](docs/README.md#团队项目与-skill)

### 数据与权限边界

- 默认数据根目录是 `~/.echo-agent/`，可在启动前通过 `ECHO_AGENT_HOME` 调整。个人模型连接配置保存在 `config.toml`。MCP 服务可在连接器页面管理，会话等本机数据存放在该根目录下的对应子目录。 [备份与恢复](docs/desktop-recovery.md#备份与恢复)
- Provider API Key 保存在本机配置文件中。请保护该文件，避免将其提交到仓库或附在公开 Issue 中。个人模型连接默认要求 HTTPS；使用 HTTP 需要明确确认。
- 任务内容及操作所需的网页内容、屏幕截图会发送给所选模型服务。MCP、通知、云存储和可选组织能力也可能访问外部服务。
- 工作区授权、权限模式与操作确认共同控制 Agent 行为。Browser Use 默认限制私网访问；Computer Use 从明确的用户任务启动，任务内连续操作，不逐步弹窗。暂停、停止、切换模式和重启撤销旧执行令牌；系统权限仍按操作系统要求授予。

## 开发

| 命令 | 用途 |
| --- | --- |
| `pnpm tauri dev` | 启动完整桌面应用，并自动准备检索、语音及 Office 资源。 |
| `pnpm test` | 运行前端和 `scripts/**/*.test.mjs` 两个 Vitest 项目。 |
| `pnpm test:coverage` | 执行全部 ui project 测试，采集前端生产 TS/TSX 的 V8 覆盖率，包含未导入模块；scripts project 仍由 `pnpm test` 执行。报告位于 `coverage/`。 |
| `pnpm test:scripts` | 验证浏览器快照标签、测试签名范围、进程回收、日志脱敏、原生验收条件，以及桌面任务证据、分页、计时和工具入参；CI 自动运行。 |
| `pnpm test:security` | 验证前端依赖兼容性、锁文件覆盖、Tauri 版本和办公 Node.js 版本。 |
| `pnpm security:audit` | 使用 Python 3.11+ 联网审计前端与全部 Rust 锁文件，保留原始报告；CI 自动运行。 |
| `pnpm test:native-guards` | 在 macOS 运行原生验收工具的合成报告、隔离和续跑条件回归；不启动桌面应用，也不代表真实界面验收。 |
| `pnpm test:desktop-native` | 独立编译生产原生桌面模块并运行回归，不启动完整 Runtime 或派发桌面输入；macOS 事件对象测试需要可访问的图形会话。 |
| `pnpm test:task-recovery` | 在真实 Chromium 中验证网页输入和任务恢复界面；需可用的 Playwright 与 Chromium，可用 `PLAYWRIGHT_MODULE`、`CHROME_BIN` 指定。 |
| `pnpm test:mermaid` | 验证真实图表渲染、换行、预览、复制、下载及失败恢复；macOS 同时检查原生 WKWebView。 |
| `pnpm test:ui:contrast` | 检查亮暗主题、窗口与字号组合中的文字、控件和状态图标；包含弹层、计划审批、未保存计数、录音标记及编辑后的表单内容，并用不可读反例验证检查器。 |
| `pnpm test:ui:contrast:complex` / `pnpm test:ui:contrast:webkit` | 分别检查渐变、插画和原生下拉框背景上的真实像素对比度，以及 macOS 原生 WKWebView 表单与主题切换。 |
| `pnpm build` | TypeScript 类型检查与前端生产构建。 |
| `pnpm test:production-startup` | 构建后用静态服务和隔离浏览器检查真实生产资源启动、脚本错误及资源加载；日常 CI 自动运行并保留截图、报告。 |
| `pnpm office:test` | 验证内置文档生成器。 |
| `pnpm test:rust` | 在新临时数据目录运行全部 Rust 单元与集成测试；macOS 先对本仓库的测试程序作本地 ad hoc 签名，避免大型未签名测试程序的子进程启动延迟。 |
| `pnpm test:memory:rust` | 单独运行记忆依赖库自身的完整单测，覆盖来源日志、遗忘、归档和标题更正；使用隔离数据目录，macOS 对自有测试程序作本地签名，CI 自动运行。 |
| `pnpm test:runtime-smoke` | 显式运行隔离的 Runtime 启动、历史会话、常驻技能、MCP 和模型连接验收。使用合成配置和本机回环服务，不请求真实模型。 |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check` | 检查 Rust 格式。 |
| `cargo clippy --locked --manifest-path src-tauri/Cargo.toml --lib -- -D warnings` | 运行 Rust 静态检查。 |
| `pnpm dist:mac` / `pnpm dist:win` | 在对应平台构建发行安装包；正式发行需平台签名。 |

CI 的原生 Runtime 验收分别运行在 Windows x64、macOS Intel（`macos-15-intel`）和 macOS Apple Silicon（`macos-15`）。每个平台执行隔离的全部 Rust 单元与集成测试，以及不调用模型的 Runtime/MCP/常驻技能刷新验收；macOS 测试程序使用本地 ad hoc 签名。恢复稳定性测试同样覆盖这三个客户端。原生作业会校验宿主架构，避免以交叉编译检查替代实际运行。

CI 的 Rust 格式检查独立运行，格式错误不会阻止静态检查与功能测试提供结果。提交前可运行 `cargo fmt --manifest-path src-tauri/Cargo.toml` 修正格式，再执行上表中的格式检查、Clippy 和 `pnpm test:rust`。

Rust 开发和测试默认使用 `debug = "line-tables-only"`，保留回溯中的文件和行号，关闭增量编译以避免大型查询缓存和重复对象文件持续累积。桌面、内嵌 Runtime、语音组件及三个独立检查工作区均采用这一策略；测试继承开发配置。Cargo 仍复用未变更 crate 的编译结果，但修改过的 crate 需要重新编译，连续小改动可能比开启增量编译时更慢。发行构建也关闭增量编译，沿用现有优化级别、panic 策略和打包流程。

需要在 Rust 调试器中查看局部变量或类型时，可临时恢复完整调试信息（macOS/Linux）：

```bash
CARGO_PROFILE_DEV_DEBUG=2 pnpm tauri dev
CARGO_PROFILE_TEST_DEBUG=2 pnpm test:rust
```

PowerShell 中先设置 `$env:CARGO_PROFILE_DEV_DEBUG = "2"` 或 `$env:CARGO_PROFILE_TEST_DEBUG = "2"`，运行对应命令后用 `Remove-Item Env:CARGO_PROFILE_DEV_DEBUG` 或 `Remove-Item Env:CARGO_PROFILE_TEST_DEBUG` 撤销。完整调试信息会增加产物体积，适合按需开启。

配置不会为 `target/` 设置容量上限。升级工具链、切换 feature 或调试配置后，旧哈希产物仍可能残留；停止相关构建和程序后，可按 profile 清理，例如：

```bash
cargo clean --manifest-path src-tauri/Cargo.toml --profile dev
cargo clean --manifest-path src-tauri/Cargo.toml --profile release
cargo clean --manifest-path scripts/desktop-native-check/Cargo.toml --profile dev
```

`pnpm dist:win` 显式使用 `x86_64-pc-windows-msvc` 目标，默认发行产物位于 `src-tauri/target/x86_64-pc-windows-msvc/release/`，需要单独清理：

```bash
cargo clean --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target/x86_64-pc-windows-msvc --profile release
```

其他使用 `--target` 构建的产物也应指向对应的目标目录；如果设置了 `CARGO_TARGET_DIR`，请将命令中的路径替换为实际路径。

`test` 与 `dev` 共用 `target/debug/`；其他独立工作区按其 manifest 和实际 target 目录清理，自定义稳定性 fixture 使用 `--profile stability`。语音脚本在 `src-tauri/target/meeting-speech/release/` 保存宿主构建工具，在 `src-tauri/target/meeting-speech/<构建目标>/release/` 保存目标产物。可用 `cargo clean --manifest-path src-tauri/meeting-speech/Cargo.toml --target-dir src-tauri/target/meeting-speech/<构建目标> --profile release` 清理后者，将占位符替换为实际目标（例如 `aarch64-apple-darwin`）；清理前者时从 `--target-dir` 中去掉目标这一层。

上述按 profile 清理保留模型和依赖下载；不要直接清空整个 `src-tauri/target/`，其中的 `meeting-speech-assets/` 保存离线重建需要的语音资源缓存。

发行步骤见 [桌面发行说明](docs/desktop-release.md)。

依赖升级、兼容补丁来源和锁文件更新步骤见 [依赖安全维护](docs/dependency-security.md)。

原生验收使用包含前端资源的可执行文件和隔离数据目录。启动、重启与模型配置见 [原生应用与真实模型](docs/testing.md#原生应用与真实模型)，真实文件和界面结果核验见 [电脑操作实机验收](docs/testing.md#电脑操作实机验收)。

原生验收工具默认将报告写入系统临时目录。可通过各入口的 `NATIVE_*_REVIEW_OUTPUT` 环境变量指定保留位置，通用桌面和会议界面验收使用 `UI_REVIEW_OUTPUT`。WebDAV 验收需在独立 Python 环境安装 `WsgiDAV` 和 `cheroot`，再用 `WEBDAV_REVIEW_PYTHON` 指定该环境的 Python。需要显式设置依赖路径时使用 `WEBDAV_REVIEW_PYTHONPATH`。Office 内容独立核验脚本 `validate-native-office-content.py` 另需 `python-docx`、`openpyxl`、`python-pptx` 和 `PyMuPDF`。报告、截图、安装包和用户运行数据保存在项目源码之外。

图表验收默认使用根开发依赖中的 Playwright，也可通过 `PLAYWRIGHT_MODULE` 指向独立安装的 Playwright `index.mjs`。浏览器工具仅用于开发验证。验收使用随机本地端口和实际生产 SVG 图片，检查文字与节点边界、长圆形标签、显式换行、Markdown 多行、树连接、图表类型切换后的配置隔离，以及预览、源码、复制、下载和失败恢复。可用 `CHROME_BIN` 指定 Chromium 可执行文件、`UI_REVIEW_OUTPUT` 指定截图与几何数据目录；macOS 需要 Xcode Command Line Tools，原生 WKWebView 也会检查这些标签边界及配置隔离。CI 在 Windows、macOS 和 Linux 上运行该检查。

## 参与贡献

欢迎提交问题、文档、测试和代码改进：从 `main` 创建分支，运行相关检查，并在 Pull Request 中说明改动、风险与验证结果。较大的功能或架构调整可先开 [Issue](https://github.com/fuyuxiang/echo-agent-desktop/issues) 讨论。

## 常见问题

<details>
<summary>可以使用本地模型吗？</summary>

可以。添加提供 OpenAI 或 Anthropic 兼容接口的本地服务作为自定义连接。HTTP 连接需按应用的连接策略显式允许；工具调用和多模态能力由具体模型决定。

</details>

<details>
<summary>个人使用需要 EchoAgent 账户吗？</summary>

不需要。可自行配置个人模型连接；组织服务是可选功能。

</details>

<details>
<summary>支持 Linux 吗？</summary>

Linux 可尝试从源码运行。目前没有正式 Linux 桌面安装包。 [平台条件](docs/README.md#浏览器和电脑操作)

</details>

## 许可证与致谢

本项目原创代码采用 [AGPL-3.0-only](LICENSE)。内嵌 Runtime、Node.js 和其他第三方组件遵循各自许可证。 [第三方声明](THIRD_PARTY_NOTICES.md)

项目使用 [Tauri](https://tauri.app/) 和 [React](https://react.dev/)。
