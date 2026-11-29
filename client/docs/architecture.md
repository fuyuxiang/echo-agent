# EchoAgent Desktop 架构

EchoAgent Desktop 由 React WebView、Tauri Rust 宿主和内嵌的 Agent Runtime 组成。WebView 通过 Tauri IPC 调用宿主。宿主中的 Desktop Harness 通过进程内类型化 ACP 通道调用 Runtime，Runtime 在专用线程上运行，可同时承载多个会话。定时任务和微信接入也可从宿主发起 Agent 运行。

```mermaid
flowchart TB
    Web["React WebView"]
    subgraph Host["Tauri 宿主进程"]
        Harness["Desktop Harness"]
        Runtime["Agent Runtime · SessionActor"]
        Services["桌面业务服务"]
        Platform["窗口、托盘与平台集成"]
        Harness <-->|"进程内 ACP"| Runtime
        Services -->|"发起任务"| Harness
        Runtime <-->|"本机 MCP"| Services
    end
    Web <-->|"Tauri IPC 和事件"| Host
    Runtime <-->|"模型请求与流式响应"| Models["配置的模型 API"]
    Runtime --> Sessions["会话、工作区与记忆"]
    Services --> BusinessData["桌面业务数据"]
    Services --> Workers["Office Worker 与会议语音子进程"]
```

## 桌面应用

| 模块 | 当前职责 | 源码入口 |
| --- | --- | --- |
| WebView | React 和 TypeScript 实现界面，Zustand 管理交互与会话状态，Vite 构建前端。IPC 客户端发出请求，状态与组件根据宿主事件更新。文档预览按需加载 DOCX、PDF、PPTX 和 XLSX 渲染组件。 | [应用入口](../src/main.tsx)、[Agent IPC 客户端](../src/lib/agent-client.ts)、[Office 预览加载器](../src/lib/office-preview-loaders.ts) |
| Tauri 宿主 | 初始化本机数据目录、应用状态和命令，管理窗口、托盘、单实例、应用更新、文件访问和原生子进程。启动时注册可用的本机 MCP 服务。 | [宿主入口](../src-tauri/src/lib.rs)、[Tauri 配置](../src-tauri/tauri.conf.json) |
| Desktop Harness | 管理 Runtime 实例及其代次、已确认的模型配置和会话绑定。校验桌面请求的工作区与权限，转发 ACP 请求，并将运行事件和交互请求送回界面。 | [命令](../src-tauri/src/harness/commands.rs)、[运行状态](../src-tauri/src/harness/state.rs)、[Runtime 启动](../src-tauri/src/harness/agent_runtime.rs)、[事件桥接](../src-tauri/src/harness/bridge.rs) |

## Agent Runtime

宿主通过 Cargo 的本地路径依赖编入 `echo-agent-runtime`，启用其 `desktop` feature。首次初始化时，Harness 装配模型和记忆配置，在专用线程的 Tokio `LocalSet` 上启动 `MvpAgent`。ACP 在同一进程内传递请求和响应，由 `MvpAgent` 创建或接回会话。桌面宿主和 Agent 各自有 Cargo workspace。终端客户端和 PTY 入口位于 `agent/terminal/`，与 Agent 库共用 Agent workspace。[宿主依赖](../src-tauri/Cargo.toml)、[Agent workspace](../agent/Cargo.toml)、[终端入口](../agent/terminal/)

| 模块 | 当前职责 | 源码入口 |
| --- | --- | --- |
| 会话与输入队列 | `SessionActor` 协调回合、输入准入、取消和通知。Chat State Actor 管理对话状态，Prompt Queue crate 定义队列交互使用的数据类型。 | [Runtime](../agent/crates/echo-agent-runtime/)、[会话 Actor](../agent/crates/echo-agent-runtime/src/session/acp_session.rs)、[Chat State](../agent/crates/echo-agent-chat-state/)、[Prompt Queue](../agent/crates/echo-agent-prompt-queue/) |
| 模型与采样 | 模型库提供模型目录，采样模块处理模型请求、流式响应、取消及错误。 | [Models](../agent/crates/echo-agent-models/)、[Sampler](../agent/crates/echo-agent-sampler/) |
| Agent 定义与工具 | Core 装配 Agent 定义、提示词与能力。Tools 提供工具实现，Runtime 调度工具、MCP 调用、工作流与子 Agent。 | [Core](../agent/crates/echo-agent-core/)、[Tools](../agent/crates/echo-agent-tools/)、[MCP](../agent/crates/echo-agent-mcp/)、[Workflow](../agent/crates/echo-agent-workflow/) |
| 上下文与本机数据 | Runtime 组装会话上下文。独立 crate 处理上下文压缩、记忆提取与检索、工作区文件与进程，以及工具执行隔离。 | [Compaction](../agent/crates/echo-agent-compaction/)、[Memory](../agent/crates/echo-agent-memory/)、[Workspace](../agent/crates/echo-agent-workspace/)、[Sandbox](../agent/crates/echo-agent-sandbox/) |

## 请求、事件与恢复

1. **启动与打开会话。** WebView 启动时请求 `agent_init`，Harness 初始化或复用健康的 Runtime。创建或加载会话时，Harness 校验工作区及会话作用域，并通过 ACP 调用 Runtime。[前端启动](../src/App.tsx)、[会话创建](../src-tauri/src/harness/session_creation.rs)
2. **发送与执行。** WebView 通过 IPC 提交或取消输入。前端队列记录待发送项和确认状态，Runtime 决定输入何时进入回合。会话 Actor 组装上下文、消费模型输出并调度工具，将准入、进度和完成结果经 Harness 返回界面。[输入队列状态](../src/stores/message-queue-store.ts)、[Runtime 输入队列](../agent/crates/echo-agent-runtime/src/session/prompt_queue.rs)、[会话界面状态](../src/stores/session-store.ts)
3. **交互回执。** 运行中需要工具授权、用户回答、计划审批或目录信任时，Harness 将请求转换成 Tauri 事件。界面通过 IPC 提交选择，Harness 将回执交给对应的运行请求。[事件桥接](../src-tauri/src/harness/bridge.rs)、[Agent IPC 客户端](../src/lib/agent-client.ts)
4. **保存与恢复。** Runtime 持久化会话和可回放的事件，桌面宿主保存会话索引、工作区绑定及界面恢复所需的元数据。WebView 重建时可复用健康的 Runtime。宿主重启后可从已保存的数据载入会话并回放更新，定时任务则根据自己的运行记录处理未完成的执行。[会话持久化](../agent/crates/echo-agent-runtime/src/session/persistence.rs)、[桌面会话索引](../src-tauri/src/sessions.rs)、[桌面恢复](desktop-recovery.md)、[定时任务](scheduled-tasks.md)

## 桌面业务与平台能力

| 能力 | 运行方式 | 源码或专题 |
| --- | --- | --- |
| 项目、专家团与定时任务 | 宿主管理项目、团队成员、调度和运行记录。需要 Agent 执行的任务经 Harness 提交，团队工具通过本机 MCP 提供给 Runtime。 | [项目](../src-tauri/src/projects.rs)、[专家团](team-projects.md)、[定时任务](scheduled-tasks.md) |
| 文档与 Office | WebView 显示和编辑文档，宿主管理文档存储、版本和导出。Office 生成由随应用分发的 Node.js Worker 执行，Agent 可以通过本机 Office MCP 调用。 | [文档工作区](../src-tauri/src/document_workspace.rs)、[Office MCP](../src-tauri/src/office_mcp.rs)、[Office 文档](office-documents.md) |
| 会议录音与转写 | 宿主协调录音、音频文件和转写任务，独立语音进程运行本机识别。 | [录音服务](../src-tauri/src/meeting_capture.rs)、[语音进程](../src-tauri/src/meeting_speech.rs)、[录音与转写](recording-transcription.md) |
| 知识、组织与记忆 | 宿主管理个人知识索引及组织服务接入，Runtime 处理会话记忆。个人知识与记忆各自保存业务数据，可共用本机嵌入和重排推理资源。 | [个人知识](../src-tauri/src/personal_knowledge.rs)、[组织服务](../src-tauri/src/org.rs)、[记忆处理](memory-recovery.md) |
| 浏览器与电脑操作 | 宿主按任务绑定权限和工具入口，通过本机 MCP 提供给 Runtime。平台实现对接系统网页视图、浏览器扩展或原生桌面接口。 | [自动化服务](../src-tauri/src/automation/)、[自动化平台说明](automation-platform-support.md)、[原生桌面控件](desktop-control/README.md) |

发行构建将 WebView 产物、Rust 宿主与内嵌 Runtime、Office Worker、语音程序和本机模型资源打包在一起。当前桌面安装包面向 macOS Apple Silicon、macOS Intel 和 Windows x86_64。[Tauri 打包配置](../src-tauri/tauri.conf.json)、[桌面发行](desktop-release.md)
