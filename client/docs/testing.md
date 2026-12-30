# 开发与验收

## 本地回归

使用 [README 的工具链](../README.md#从源码运行)，按锁文件安装依赖。提交前按改动范围运行下表中适用的检查，并记录验证结果。

| 范围 | 入口 |
| --- | --- |
| 普通文档和注释 | 核对改动中引用的链接、命令和事实。 |
| 前端、脚本与生产启动 | `pnpm test`、`pnpm test:scripts`、`pnpm build`、`pnpm test:production-startup` |
| Rust 宿主与 Runtime | `pnpm test:rust`、`pnpm test:runtime:rust`、`pnpm test:runtime-smoke` |
| 记忆与恢复 | `pnpm test:memory:rust`、`pnpm test:memory-shutdown`、`pnpm test:stability`、`pnpm test:stability:native` |
| 办公文档、录音与语音推理 | `pnpm office:test`、`pnpm test:document-workspace`、`pnpm test:ui:office-workbench`、`pnpm test:ui:meetings`、`pnpm test:meeting-speech` |
| 浏览器与电脑操作 | `pnpm test:desktop-browser`、`pnpm test:desktop-native`、`pnpm test:desktop-helper`、`pnpm test:ui:computer-task` |
| 项目讨论、项目内专家协作与定时任务 | `pnpm test:ui:project-workspace`、`pnpm test:ui:expert-project`、`pnpm test:ui:scheduled-tasks` |
| 项目 Echo 附件选择、范围和两仓协议 | `pnpm exec vitest run src/components/__tests__/ProjectChatFiles.test.tsx src/lib/__tests__/project-memory.test.ts`，再按[两仓联调说明](project-collaboration.md#可重复验证)运行带服务端构建的协议测试。另见[新旧版本联调、升级与回退](echo-rollout.md) |
| 主聊天与侧边聊天 | `pnpm test:ui:side-chat`（输入区对齐、独立权限与用量、主题、窄窗口、大字号、恢复与滚动）、`node scripts/validate-workspace-presentation.mjs`（发送、停止、审批、引用、附件和会话隔离） |
| 依赖与安装包 | `pnpm test:security`、`pnpm test:windows-packaging`、[三平台发行验收](desktop-release.md#构建与验收) |

浏览器验收使用 Playwright。需要准备浏览器时运行 `pnpm exec playwright install chromium`。可用 `PLAYWRIGHT_MODULE` 指定独立安装的 `playwright/index.mjs`，用 `CHROME_BIN` 指定浏览器。日常 CI 的作业、平台和产物定义见 [ci.yml](../.github/workflows/ci.yml)。

用 `pnpm exec vitest list --filesOnly` 查看实际发现的测试文件。`pnpm test` 包含 `src` 中的 Vitest 测试和 `scripts/**/*.test.mjs`。`pnpm test:scripts` 运行 `package.json` 显式列出的 Node 测试。原生驱动保护走 `pnpm test:native-guards`，依赖契约走 `pnpm test:security`，Python 测试由 CI 另行收集。`pnpm test:task-recovery` 在 `ui-checks` 作业中验证浏览器输入及受控 IPC 下的任务续做和权限回执。

前端覆盖率使用 `pnpm test:coverage`，执行 Vitest 的 `ui` 项目。用 `AUDIT_COVERAGE_DIR` 为每次运行指定独立的输出目录，并记录 Git 版本。统计包含未被测试导入的前端 TypeScript 源码和 `src/experimental` 适配器，覆盖率报告可按文件核对语句、行、函数和分支。实验适配器的独立测试仅代表适配器行为。工具配置见 [vite.config.ts](../vite.config.ts)。

调整对话的执行阶段或结果提示时，先用单元测试固定有重叠的状态、终态回执和旧会话回放行为，再运行 `pnpm test:ui:execution-progress` 和 `pnpm test:ui:execution-outcome`，核对受控 IPC 下的记录、提示和继续操作。

### Rust 测试入口

| 入口 | 执行范围 |
| --- | --- |
| `pnpm test:rust` | 桌面宿主的 `--lib --tests`、ONNX 库 staging，以及单独的 resident Skill 热加载。macOS 运行前核对 Cargo 声明的宿主测试目标与实际编译的测试产物。 |
| `pnpm test:runtime:rust` | Runtime 与 ChatState 库的全部默认单测（含压缩后记忆隔离）、Runtime 会话存储集成目标、Core 的模板与 Skill、Tools 的任务提醒与特定 Skill 状态，以及 Sampler 的流终止与模型策略集成目标。 |
| `pnpm test:memory:rust` | Memory crate 的默认库测试。离线模型资源需要通过 `pnpm test:retrieval-offline` 验证。 |
| `pnpm test:runtime-smoke`、`pnpm test:memory-shutdown` | 通过宿主测试程序运行显式选择的真实 Runtime 场景，使用隔离配置及本机合成服务。 |

用 `cargo metadata --no-deps --locked --format-version 1 --manifest-path agent/Cargo.toml` 查看 workspace 目标和 `required-features`。按功能选择 crate、目标与 feature，用 `cargo test … -- --list` 和 `cargo test … -- --ignored --list` 核对数量和运行条件。宿主启用 Runtime 的 `desktop`，发行构建另外启用 `tauri/custom-protocol`。终端 PTY、`test-support`、`loom` 及原生平台验收使用各自的入口。 [Runtime 维护说明](../agent/README.md#validation)

macOS 或 Windows 在 `CARGO_NET_OFFLINE=true` 下首次构建宿主测试时，需要提前准备 ONNX Runtime。联网运行 `node scripts/setup-onnx-runtime.mjs` 校验当前平台的归档，随后将输出的归档路径设为 `ORT_ARCHIVE` 再执行宿主测试。

## 原生应用与真实模型

在可用的图形会话中测试原生应用。先准备运行资源并构建包含前端的可执行文件。

```sh
pnpm retrieval:prepare
pnpm meeting:speech:prepare
pnpm office:build
pnpm build
cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin echoagent -j 2
```

普通原生驱动以可执行文件路径为参数，创建隔离数据目录和合成工作区。使用真实模型时，将 `NATIVE_REVIEW_MODEL_CONFIG` 指向所有者专用目录内的普通 JSON 文件。目录权限为 `0700`，文件权限为 `0600`。字段 `baseUrl`、`model`、`protocol`、`apiKey` 的可接受值见 [模型资源校验](../scripts/lib/native-review-model.mjs)。

| 场景 | 驱动 | 核对内容 |
| --- | --- | --- |
| 原生总入口 | [`validate-native-review.mjs`](../scripts/validate-native-review.mjs) | 应用启动与重启 |
| 会话与权限 | [`validate-native-core-review.mjs`](../scripts/validate-native-core-review.mjs) | 取消回执、审批身份、接续与成果 |
| Browser Use | [`validate-native-browser-review.mjs`](../scripts/validate-native-browser-review.mjs) | 合成站点、下载字节、暂停和清理 |
| 项目与组织服务 | [`validate-native-project-review.mjs`](../scripts/validate-native-project-review.mjs) | 真实账号、实际成果、调度到点、服务端状态与重启恢复 |
| 共享项目双账号 | [`validate-two-account-project.mjs`](../scripts/validate-two-account-project.mjs) | 讨论、专家回复、桌面执行、成果下载比对、独立验收及 Echo 引用 |
| 共享项目双账号桌面界面 | [`validate-two-account-project-ui.mjs`](../scripts/validate-two-account-project-ui.mjs) | 界面讨论与建任务、真实专家及执行、发布、系统保存、验收和点击来源引用 |
| 扩展与知识 | [`validate-native-extensions-review.mjs`](../scripts/validate-native-extensions-review.mjs)、[`validate-native-knowledge-review.mjs`](../scripts/validate-native-knowledge-review.mjs) | 工具的取消与允许、来源撤销、引用与重启 |
| 自动记忆与生命周期 | [`validate-native-memoryauto-review.mjs`](../scripts/validate-native-memoryauto-review.mjs)、[`validate-native-lifecycle-review.mjs`](../scripts/validate-native-lifecycle-review.mjs) | 自动提取、恢复、全新会话召回、退出和持续运行 |

项目联调先让本次构建用 `--data-home` 打开专用数据目录，在应用中用获授权的测试账号登录后退出。按上文设置 `NATIVE_REVIEW_MODEL_CONFIG`，再运行 `pnpm test:project:native <程序> <专用目录中的 organization-profile.json>`。驱动在真实服务上创建验收项目和合成成果，等待调度实际到点。

共享项目双账号验收在 macOS 上运行，使用两个获授权的组织测试账号、已启用 `projectConversation`、`taskIdentity` 和 `projectUnread` 的组织服务，以及至少一个已配置的真实组织模型。部署条件见 [组织服务配置](README.md#组织服务配置)。将 `origin` 和两个 `accounts` 对象写入专用私有 JSON，账号字段为 `username` 和 `password`。目录权限为 `0700`，文件权限为 `0600`。可选字段 `projectModelId` 和 `knowledgeScopeIds` 用于指定获批准的对话模型和知识范围。仅测试本机服务时可显式设置 `allowLoopbackHttp` 为 `true`。使用随桌面应用分发的组织 CA 时，给 Node 提供相同的信任证书。

```sh
NODE_EXTRA_CA_CERTS="$PWD/src-tauri/certs/echo-agent-server-ca.pem" \
  node scripts/validate-two-account-project.mjs src-tauri/target/debug/echoagent --prepare-owner "$PRIVATE_PLAN"
```

`--prepare-owner` 通过桌面组织登录服务创建独立的测试配置。也可用已完成登录的全新专用配置文件替换此参数。第一个测试账号交付合成成果，第二个账号下载后完成验收。驱动保留创建的验收项目，并在只限所有者访问的临时目录输出 `result.json`。

双账号桌面界面验收在已解锁的 macOS 图形会话运行。使用相同的私有验收配置和真实模型，组织服务须应用到 023 迁移或以上。驱动依次打开两套隔离的桌面配置，经正常项目界面完成协作操作，并核对第二个账号通过系统保存窗口下载的文件字节。构建时启用专用的 `project-ui-review` 特性。

```sh
cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol,project-ui-review --bin echoagent -j 2
NODE_EXTRA_CA_CERTS="$PWD/src-tauri/certs/echo-agent-server-ca.pem" \
  node scripts/validate-two-account-project-ui.mjs src-tauri/target/debug/echoagent "$PRIVATE_PLAN"
```

驱动在权限为 `0700` 的临时目录记录 `result.json` 与各阶段证据。重试未完成的验收时，将该目录作为最后一个参数，继续使用同一组账号与验收项目。已登记的桌面执行通过运行状态和成果对账，已提交的验收通过任务修订、组织事件和下载哈希对账。执行已尝试派发但没有可核验运行时，驱动停止并保留证据。

## 电脑操作实机验收

macOS 驱动需要已解锁的图形会话，为实际验收程序授予辅助功能和屏幕录制权限。Windows 在实际交互桌面验收原生输入、文件对话框和暂停恢复。

```sh
node scripts/validate-native-desktop-controls.mjs src-tauri/target/debug/echoagent --task-flow
node scripts/verify-native-desktop-task-flow.mjs "$ACCEPTANCE_HOME"
```

`ACCEPTANCE_HOME` 使用驱动打印的 `home`。`--smoke` 检查短任务，`--journey` 记录多个合成场景，`--task-flow` 验证从空文稿创建到同任务续做和保存，`--universal-flow` 再加入浏览器输入和系统文件选择。`--opaque-flow` 检查自绘控件。只传可执行文件路径时，检查只读工具接入、分页及暂停。

验证时将 Runtime 原始记录与当前会话、模型和工具调用对应，确认文稿确实新建、读回逐字一致、停止后静默、续做发生在同一任务，且真实保存文件的路径和内容符合要求。跨应用场景还要核对所选文件字节和目标应用状态。使用微信实发模式前须授权，启用条件和接收范围以 [驱动](../scripts/validate-native-desktop-controls.mjs) 为准。

## 主题与图标

- 界面沿用 [语义变量](../src/styles/tokens.css)，分别表达主操作、已选、禁用和业务状态。普通活动文字按 4.5:1 检查，必要的图形和焦点按 3:1 检查。验证键盘焦点、浅深主题、大字号、最小窗口及长内容。
- 焦点外框统一使用 `--echo-focus-outline-width` 和 `--echo-focus-ring`：指针操作不显示外框，键盘操作保留中性色提示；文本输入框始终保留编辑指示，错误状态继续使用错误色。菜单和弹窗保留自动聚焦、键盘导航及关闭后的焦点返回。运行 `pnpm test:ui:focus` 验证浅深主题、窄窗口、大字号和输入方式切换；macOS 上运行 `pnpm test:ui:focus:webkit`，在隔离的 WKWebView 页面向验收程序自己的窗口发送鼠标与键盘事件。
- 主题入口为 `pnpm test:ui:theme-states`、`pnpm test:ui:contrast`、`pnpm test:ui:theme-lifecycle` 和 `pnpm test:ui:brand-palette`。主操作的固定浅深色契约由 [颜色验收脚本](../scripts/ui-primary-action-audit.mjs) 核对。
- 资源卡片和列表复用现有组件，关键状态和操作在窄窗口及放大字号时仍可访问。相关入口是 `pnpm test:ui:resource-collections` 和 `pnpm test:ui:product-experience`。
- 图标来源为根目录 [app-icon.png](../app-icon.png)。macOS 菜单栏使用 [单色模板](../src-tauri/icons/tray/mark.svg)。更新后执行 `pnpm icons:generate`、`pnpm icons:check`、`pnpm test:icons` 和 `pnpm test:ui:app-icons`。

## 验收证据

- 记录源码版本、实际二进制和平台、测试数据、参数、退出码及未覆盖项。区分单元测试、受控 IPC 的浏览器、真实 Runtime、实机应用和安装包。
- 原生结果按会话、回合和工具调用身份与独立产物核对。取消后检查是否有副作用，定时任务核对实际到点，重启后核对数据结果和重复派发。跨编译结果按编译验证记录。
- 报告和截图留在系统临时目录、被忽略的 `ci-artifacts/` 或 CI artifacts。上传前清理凭据和私人数据。常用输出变量为 `UI_REVIEW_OUTPUT`、`NATIVE_LOCAL_REVIEW_OUTPUT` 和 `PRODUCTION_SMOKE_OUTPUT`。
