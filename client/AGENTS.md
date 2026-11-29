# EchoAgent Desktop 协作规范

## 代码归属

- `src/` 维护 React 界面、前端状态和交互逻辑。主会话 IPC 入口在 `src/lib/agent-client.ts`，其他业务沿用各自的客户端。架构见 [README](README.md#架构与数据流)。
- `src-tauri/` 维护 Tauri 宿主、原生能力和桌面业务服务。`src-tauri/src/harness/` 协调 Runtime 代次、会话、权限和事件，通过进程内 ACP 接入 Runtime。
- `agent/crates/` 维护内置 Runtime、模型流、工具调度、记忆和会话持久化。`agent/terminal/` 是终端入口。调整 Runtime 源码布局或 Cargo 路径时，运行 `node scripts/verify-agent-source.mjs`。
- `third-party/` 保存随项目维护的第三方源码。更新补丁或依赖时，按 [依赖安全维护](docs/dependency-security.md) 核对受影响的锁文件、来源、许可证和调用方。

## 实现约束

- 从用户入口追踪到负责行为的模块。新增任务执行或协作能力优先接入现有 Harness、Runtime 和业务服务。修改 Tauri 命令、ACP 调用或事件时，核对注册与实现、参数和返回类型、事件消费者及相关测试。
- 通过拥有状态的服务修改会话、配置和持久化数据，保持内存、磁盘、索引和事件一致。例如会话改名走 Runtime 接口，直接写 `summary.json` 会被内存状态覆盖。调整持久化格式或资源路径时，核对旧数据兼容和受影响平台。
- 修改发送、审批、取消或恢复流程时，保留 Runtime 代次、会话和回合标识、工作区绑定及去重逻辑。宿主或 Runtime 按实际任务校验权限和文件访问。已派发任务的停止以宿主回执和执行状态为准。恢复时区分未派发、有可验证检查点和结果未知三种情况，结果未知的操作不得自动重发。详见 [数据与故障恢复](docs/desktop-recovery.md)。
- 界面优先复用现有组件、图标和 `src/styles/tokens.css`，用布局和分组突出当前任务、结果和主操作。精简入口时保留能力、权限确认和错误恢复路径。按改动验证主题、窄窗口和键盘操作。
- 保留用户已有的工作区和暂存区改动。未经授权不得清理数据、覆盖用户改动或执行其他破坏性操作。提交中不得包含凭据、用户数据或本地验收产物。

## 提交前检查

**按改动范围执行适用的本地检查。提交内容、相关依赖和工具链未变时，推送前复用已通过的结果。** 提交前核对暂存范围和差异，运行 `git diff --cached --check`。工具链按仓库配置和工作流选用。依赖变动或本次检查所需依赖未就绪时，执行 `pnpm install --frozen-lockfile`。

| 改动范围 | 本地验证 |
| --- | --- |
| 普通文档和注释 | 核对改动中引用的链接、命令和事实。提示词、生成模板和测试夹具按实际使用链路验证 |
| 前端逻辑与交互 | `pnpm exec tsc --noEmit` 和相关测试，影响范围较广时运行 `pnpm test`。界面改动跑对应的 `pnpm test:ui:*`，必要时检查实际界面 |
| Rust 宿主 | `cargo fmt --manifest-path src-tauri/Cargo.toml --check`、`node scripts/check-rust-desktop.mjs` 和 `pnpm test:rust` |
| Runtime、记忆与恢复 | 按范围运行 `pnpm test:runtime:rust`、`pnpm test:memory:rust` 或启停和恢复专项检查，核对实际覆盖的 crate。跨宿主与 Runtime 的变更兼顾两端。入口见 [开发与验收](docs/testing.md) |
| 工程脚本与 Office | 工程脚本跑对应测试，涉及公共流程时运行 `pnpm test:scripts`。Office 生成改动跑 `pnpm office:test`，预览或编辑改动补对应的文档链路验证 |
| 依赖、生产构建与打包 | 依赖改动按 [依赖安全维护](docs/dependency-security.md) 执行对应审计。影响生产资源或启动时运行 `pnpm build` 及相关启动检查。打包改动按 [桌面发行流程](docs/desktop-release.md#构建与验收) 做对应预检 |
| GitHub Actions | `actionlint -shellcheck= -pyflakes=`，并验证受影响的工作流步骤 |

- 跨层重构、核心流程变更或发布前，按风险扩大回归。本次改动导致的适用检查失败，修复并重跑通过后再提交。原因未明时先定位。已证实无关的既有失败，记录依据和影响。
- 受控 IPC 的浏览器测试、真实 Runtime、实机和安装包验收各自报告。实机测试使用隔离数据目录和获授权的测试环境。交付说明实际验证、结果和待验证项。

## 推送与发布

- 日常推送以适用的本地检查、远端接受推送和所需同步核验为完成条件。推送后报告对应提交当时可查的 CI 状态，默认无需等待。已证实与本次改动无关的既有 CI 失败不阻塞日常推送和交付。
- 已知本次改动导致 CI 失败时，核对作业并修复验证。用户明确要求等待 CI 时，跟进对应提交。遵守远端分支保护和规则集，推送被拒绝时报告实际原因。
- 正式发布前，核对同一提交的日常 CI 和 `desktop-validation` 的 Windows x64、macOS Apple Silicon、macOS Intel 安装包验收均通过，并按 [桌面发行流程](docs/desktop-release.md) 完成预检。路径过滤导致安装包流程未触发时，补跑目标提交。

## Git 与双仓库同步

本节仅适用于 `origin` 指向 `fuyuxiang/echo-agent-desktop` 的源仓库。`client/` 中同步过去的副本不得触发递归同步。

1. 在现有 `main` 上工作，不新建或切换分支。仅按用户授权提交或推送。提交前核对工作区、暂存区、当前分支和远端，只提交任务范围内的改动。禁止强推或破坏性重置。
2. 用户要求提交并推送时，默认同步到 `fuyuxiang/echo-agent` 的 `master:client/`。从源提交的完整 Git 跟踪快照同步，并沿用提交信息。`pnpm git:push` 仅推送当前仓库。仅本地提交或取消同步按用户当次要求执行。
3. 以目标远端最新状态为基准更新 `client/`。保留目标独有文件和仓库其他目录。删除、重命名或覆盖目标同名文件前，核对历史同步记录或 Git 差异。归属不明或存在独立修改冲突时，保留目标内容并报告。
4. 核对两边远端实际提交和同步结果，报告两个提交号。任一环节失败时说明已完成事项及原因。重试前检查远端状态，目标内容已一致时报告现有提交。不得擅自回滚已推送的提交。
