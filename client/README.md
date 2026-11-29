<p align="center"><img src="app-icon.png" width="88" height="88" alt="EchoAgent 图标" /></p>

<h1 align="center">EchoAgent</h1>

<p align="center"><strong>让 AI 在真实工作区中完成任务，并让每一步都可查看、可控制。</strong><br />源码开放、本地优先的桌面 Agent 工作台，集成对话、办公文档、知识管理、任务执行与交付。</p>

<p align="center"><a href="README.en.md">English</a> · <a href="#快速开始">快速开始</a> · <a href="#主要能力">主要能力</a> · <a href="#架构与数据流">架构</a> · <a href="#参与贡献">参与贡献</a> · <a href="https://github.com/fuyuxiang/echo-agent-desktop/issues">反馈问题</a></p>

<p align="center"><a href="https://github.com/fuyuxiang/echo-agent-desktop/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/fuyuxiang/echo-agent-desktop/ci.yml?branch=main&amp;label=CI" alt="CI 状态" /></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-2ea44f" alt="PolyForm Noncommercial 1.0.0 许可证" /></a> <img src="https://img.shields.io/badge/desktop-macOS%20%7C%20Windows-2563eb" alt="桌面平台：macOS、Windows" /> <img src="https://img.shields.io/badge/Tauri-2-24c8db" alt="Tauri 2" /></p>

<p align="center"><img src="docs/images/echoagent-home.png" width="100%" alt="EchoAgent 首页，包含任务输入框、模型选择、工作目录和权限模式" /></p>

EchoAgent 将会话绑定到实际工作目录。你可以选择模型和权限模式，提出目标，随后在同一桌面应用中查看 Agent 的计划、工具调用、文件变更和结果。应用状态主要保存在本机；模型推理及按需启用的外部服务仍需要网络连接。

## 主要能力

| 场景 | 当前实现 |
| --- | --- |
| **专家团** | 复用本地专家与已有专家团；支持中文 @成员、只读讨论、协作派发、成员结果汇总、权限审批、决定记录与交付物。 |
| **Agent 任务** | 流式对话、计划与任务、工具调用、权限审批、会话历史、回溯与分叉、子 Agent 状态。 |
| **浏览器与桌面操作** | Browser Use 支持会话内置浏览器、任务独立浏览器和浏览器扩展。内置浏览器的公网登录资料按账号共享，可暂停 Agent 并接手同一标签。Computer Use 支持 macOS AX / Windows UIA 原生控件与截图坐标后备，可按应用定向操作。能力由当前设备检测，实机验证状态见文档。 |
| **模型与扩展** | 个人模型连接与组织模型；支持 MCP、Skills、Plugins、连接器与专家。 |
| **知识与办公** | 本地知识索引、项目上下文、记忆；在任务中读取常见文件，并在本机生成 Word、PDF、Excel 和 PowerPoint。 |
| **持续工作** | 项目与工作项、定时任务、通知、会议录音与纪要，以及可选的微信远程会话和组织服务。 |

进一步了解：[Browser Use / Computer Use](docs/automation-platform-support.md) · [原生桌面控件与验收](docs/desktop-control/README.md) · [办公文档](docs/office-documents.md) · [实时信息](docs/live-information.md) · [微信远程会话](docs/weixin-remote.md) · [Skill 能力声明](docs/skill-capability-manifest.md)

完整专题导航见 [项目文档](docs/README.md)，共享交互和主题规则见 [产品体验约定](docs/product-experience.md) 与 [主题设计](docs/theme-design.md)。

## 快速开始

### 安装桌面应用

从项目的 [GitHub Releases](https://github.com/fuyuxiang/echo-agent-desktop/releases) 获取与你的系统和处理器架构匹配的安装包。桌面发行目标为 **Windows x86_64**、**macOS Apple Silicon** 和 **macOS Intel**。发行页没有适用安装包时，可按下文从源码运行。Linux 目前没有正式桌面发行包。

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

组织文档支持保留顶层文件夹、子目录和空目录上传；可通过面包屑浏览目录，搜索结果显示所在路径。已有文档保持在根目录。保留目录结构需要配套升级组织服务器；连接旧服务器时，已有文档浏览与普通文档上传保持兼容。

首次启动会构建并暂存Office Worker、随包 Node.js、检索与语音资源，并编译 Rust Runtime，可能需要较长时间。`pnpm tauri dev` 运行完整桌面应用；`pnpm dev` 只启动 Vite 前端。

### 创建第一个任务

1. 在首页选择工作目录、模型和权限模式。
2. 输入目标并发送；如果任务要读写文件，请选择实际要授权的目录。
3. 查看计划与工具执行过程，按需处理权限请求；有文件修改时检查 Diff 和验证结果。

使用前请在「设置 → 模型」中添加连接、模型并测试。自定义连接支持 OpenAI、Anthropic 及其兼容接口；模型的工具调用等能力取决于实际服务。个人模型配置保存在本机 `~/.echo-agent/config.toml`。

应用不再提供内置聊天模型。升级后会清除旧内置模型目录及相关默认选择，保留已有对话、文件、个人连接和组织模型。绑定旧模型的定时任务会暂停，并显示“待选模型”；请编辑任务明确选择可用模型或“跟随默认模型”，保存后再启用，不会自动换用其他服务。知识库与记忆检索服务不受影响。

<p align="center"><img src="docs/images/echoagent-task-flow.png" width="100%" alt="典型任务流程：选择目录、模型与模式，发送目标，执行计划与工具，审批操作，检查变更，验证并交付；检查后可返回继续迭代" /></p>

<p align="center"><sub>图示为涉及文件修改的典型路径；没有权限请求或文件变更时，可跳过相应步骤。</sub></p>

### 用自然语言操作电脑

直接在聊天中说明目标应用、操作和结果。例如在 macOS 发送：“请在 TextEdit 新建纯文本文稿，写入‘会议记录’，保存到桌面的‘会议记录.txt’。”Windows 可指定记事本。明确的电脑操作请求会自动接入 Computer Use；也可从工具菜单手动选择。普通讨论、代码评审和文件生成请求不会仅因提到应用名称而启动桌面操作。

- 任务内连续执行，无需逐步确认。发送“停一下”或 `/pause` 可暂停；在同一聊天发送“继续保存”或 `/resume` 可续做，暂停时也可点击“继续任务”。
- 保存位置、文件名等要求可继续在同一聊天补充。应用重启后任务以暂停状态保留，需要主动继续。
- 完成后核对实际保存路径和文件内容；点击保存或工具返回成功不等于文件已经正确保存。

macOS 首次使用需在系统设置中为实际运行的应用授予“辅助功能”和“屏幕录制”权限。Windows 需要可访问的交互桌面；锁屏、系统安全界面、密码和受保护控件可能需要用户接管。支持范围和验证结果见 [原生桌面控件与验收](docs/desktop-control/README.md)。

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
| [`scripts/`](scripts/) · [`docs/`](docs/) | 构建、验证、发行脚本与专题文档。 |

桌面组成、Agent 运行流程和业务服务见 [EchoAgent Desktop 架构](docs/architecture.md)。

插件可启用／禁用，按来源卸载受管理的安装包或移除用户配置路径。卸载前会列出同一安装包内受影响的插件，外部来源可打开目录管理。操作失败保留错误信息以便重试。

### 菜单栏与系统托盘

macOS 菜单栏和 Windows 托盘使用相同的任务菜单：最多显示三个入口，优先展示待确认、运行中和最近访问的任务；专家团按一个入口展示，内部成员与子任务不重复计数，已归档和隐藏任务不进入菜单。空闲时显示“最近任务”，首次使用没有记录时直接提供“新对话”“打开 EchoAgent”和“退出 EchoAgent”。“查看全部任务…”打开跨工作区搜索，也可查找专家团名称。

macOS 使用单色品牌标识，点击展开菜单；Windows 使用透明背景品牌图标，左键或双击恢复窗口，右键展开菜单。菜单打开期间保持条目稳定。点击任务恢复原会话与工作区，待确认任务定位到授权、提问或计划确认区域；窗口恢复和页面重新加载期间的点击会保留到界面能够处理。关闭窗口后的行为由“关闭窗口后继续运行”控制，有任务运行或等待确认时，退出应用前会提示中断影响。

退出保护独立读取后端实际执行与待确认状态，已归档、隐藏或专家团内部的会话仍受保护；界面恢复期间也不依赖菜单计数。状态读取失败或超时时，可选择继续运行或确认退出。异步打开专家团期间切换到其他任务或页面，以最后一次导航为准；后台审批初始化与实时事件合并同步。

### 本地知识检索

个人知识库和本地记忆使用客户端内置的 `BAAI/bge-base-zh-v1.5`（768 维）与 `BAAI/bge-reranker-base`，固定版本的 ONNX INT8 模型约占 400MB 安装空间。安装后直接读取应用资源，首次使用无需下载或复制模型，断网也可进行本地检索；检索文本不会发送给外网向量或重排服务。模型缺失或加载失败时，知识库会提示可继续使用关键词搜索，并提供「模型维护」入口；也可在设置中搜索「本地检索模型维护」，校验、修复或离线导入。仅修复缺失或损坏的文件时可能联网下载，修复文件存入用户数据目录，不修改安装资源；CPU 不支持时仍可使用关键词检索。

个人知识库结合中文双字词索引、英文关键词与向量召回，再筛选和重排相关段落；支持保留 Word 段落／表格、Excel 工作表／共享字符串和 PPT 实际展示顺序与页码。宽表按单元格地址保留全部非空值，避免空列展开或数据覆盖；模型维护操作失败时仍保留可用模型，并单独显示错误。长中文文本按 token 预算切分，并保留标题和重叠上下文。升级模型会在独立索引代次中准备，原始文档与旧索引保留。日常记忆自动回忆不运行重排，语义等待预算为 650ms，超时返回关键词结果；显式深度查询可重排。组织知识继续使用组织服务的模型、权限、范围和引用，不复用个人索引；知识来源会保存在会话中，阻止检索结论经自动整理变成个人事实。

向量生成和重排在本机完成；参与回答的资料和自动整理记忆的内容仍会交给当前对话模型。离线模型目录结构为 `embedding/{model.onnx,tokenizer.json}` 与 `reranker/{model.onnx,tokenizer.json}`；准确下载版本、文件名和 SHA256 在 `agent/crates/echo-agent-memory/src/model-assets.json`。原模型说明：[Embedding](https://huggingface.co/BAAI/bge-base-zh-v1.5)、[Reranker](https://huggingface.co/BAAI/bge-reranker-base)。

开发与打包时自动运行 `pnpm retrieval:prepare`，优先复用 `src-tauri/resources/retrieval-models/` 中已通过校验的模型。需要补齐时从固定的 [GitHub Release](https://github.com/fuyuxiang/echo-agent-desktop/releases/tag/retrieval-models-v1) 下载模型包，校验压缩包的 SHA256 后用系统 `tar` 解包，再逐文件校验。离线构建可运行 `pnpm retrieval:prepare --source /path/to/models`，或设置 `ECHO_RETRIEVAL_MODELS_SOURCE` 指向上述离线目录。`pnpm retrieval:check` 检查所有文件的 SHA256；Release 编译也会强制校验，缺失或损坏会中止构建。安装包携带模型与推理运行时的许可说明。

`pnpm test:retrieval-packaging` 验证资源准备与损坏处理；准备真实模型后，`pnpm test:retrieval-offline` 分别使用全新数据目录验证内置模型离线首用（不复制权重）和离线包导入（写入用户目录），覆盖真实向量生成、重排和文件校验。

### 记忆

“设置 → 记忆”集中管理总开关与记忆内容。任务完成后自动提取有依据的个人偏好、工作背景、项目事实和近期事项；提取失败或快速退出时保留待处理内容，重新打开工作区后重试。全局偏好跨项目使用，项目事实按工作区隔离；短期事项可标记完成或设置有效期。历史问题可由助手查找原对话，并读取来源消息核实。

支持添加、更正、遗忘、来源查看，以及粘贴其他 AI 的文本或 JSON 预览导入、复制导出。手动保存的内容不会被自动整理覆盖；更正和遗忘会排除旧事实及关联来源的再次使用。遗忘条目保留在“已停用”供检查，原聊天仍可在历史记录中查看。关闭总开关立即停止后续请求中的记忆使用和自动提取，已有内容仍可管理。排查状态与旧版文档按需展开，旧版关闭的独立策略保留并提供显式恢复入口。

### 可复用流程

在对话或定时结果中选择「保存为可复用流程」，编辑提取的草稿或直接编写步骤。默认任务把流程保存在共享的默认工作区，任务文件仍各自独立。指定工作区的任务使用该工作区的流程库。在「技能 → 可复用流程」可以查看保存位置、历史版本和来源。

用独立的输入和预期输出验证草稿。同一模型会分别生成对照与候选输出，再按文本或 JSON 规则检查。验证通过表示模型输出符合用例，验证过程中不运行工具或连接器。验证失败时，可以用首个失败用例生成改进草稿。通过后可启用为工作区技能，或在定时任务详情锁定版本。定时任务运行前会核对实际模型与验收模型，工作区后续启用的版本不会替换已绑定的版本。

各工作区可单独开启自动草稿。开启后，应用会将相关任务文字、结果和反馈发送给来源任务的模型，分析明确反馈或已绑定流程的定时工具失败。可确认的候选已有验收用例时会自动验证，启用和绑定由用户确认。

### 专家团

从侧栏“专家·技能·连接器”的“专家团”页签创建和管理专家团，或从会话的“团队”选择“以此团队创建专家团”。会话团队只管理当前会话的成员分工；专家团有独立的聊天、工作与决定记录。已经关联专家团的团队会显示“打开专家团”，归档后也打开原记录，不重复创建。已创建的专家团仍可从侧栏列表直接进入。选择 1–8 名本地专家、模型和工作区，协调员会自动加入。普通消息交给协调员；输入 `@成员名`、`@全体`，或回复某位成员，可直接确定收件人。只读讨论在 Runtime 中限制工具权限，适合先讨论目标和风险。

“专家团模板”管理页与创建页只展示通过“保存为模板”明确保存的成员、分工和模型，不自动收录会话团队，也不包含聊天记录。同名保存会更新模板，已建立的专家团保留自己的配置。模板支持刷新与删除；缺少专家或模型时会提示调整。创建时切回“自行选择专家”会清空模板带入的配置；刷新发现模板被删除时保留当前填写内容。删除会话会同步清理所属团队登记；升级启动时修复来源会话已不存在的历史登记，保留仍有会话存储的团队、个人专家和已保存模板。

侧栏“群聊”列表位于“项目”下方，与“任务”“项目”使用统一标题样式，可独立滚动、折叠和查看全部群聊。管理页卡片、侧栏条目和聊天顶部共用操作菜单，可重命名、置顶、保存模板、归档／恢复和永久删除。归档提供撤销；删除正在工作的专家团会先确认停止，清理失败保留记录并允许重试。永久删除会按归属记录清理内部执行历史（包括摘要损坏的记录）、关联记录、专家团成员记忆和本机草稿；本机存储失败可重试，重启后继续清理，个人专家、已保存模板与工作区文件保留。列表分批展示，轻量目录索引覆盖全部专家团，刷新列表不加载专家定义和决定修订史。回复时会明确显示实际收件人，可交给协调员汇总并保留引用。

专家团详情中的“工作 / 成果 / 群设置”集中展示实际执行状态、交付文件、成员分工、模型与工作区。可保存专家团模板、增减成员、刷新专家定义，并把消息记为专家团决定；模型提出的决定需要用户确认；决定可更正、作废和恢复，保留修改记录，作废内容不再作为后续工作依据；有效决定超过本轮上下文容量时会提示合并或作废过时决定，全部原记录保留。发送失败保留草稿，相同待发送消息重试使用同一个请求 ID。暂停只停止后续派发，准备中的工作保留在队列；停止会同时取消运行中的工作和待汇总工作。协调员派发后即使遇到模型异常，也会在成员结果到齐后继续汇总，避免重做已经完成的工作。重启中断的工作标为“需要检查”，检查已有结果后手动重试。

执行仍由当前内嵌 Agent Runtime 完成。每位成员拥有独立的原生执行会话和只读讨论会话；宿主的 `groups` 模块负责持久化消息、排队、依赖与结果回传，不另建推理内核。成员通过会话身份绑定的本地 MCP 工具派发工作，结果到齐后恢复请求方。默认每个专家团最多同时运行两名成员，同一工作区的执行工作串行；正常协作不设专家团 Token 预算、总调用次数、成员重复参与次数或派发层数上限；保留当前等待关系的循环检查、派发幂等、暂停和停止能力。只读讨论可以请求其他成员协助，子任务继承只读模式，结果整理回合同样由 Runtime 限制写入。

聊天区直接呈现专家公开发言，协调员或请求负责人收口后标注“本次结论”，可一键定位。思考、执行、等待和整理结果使用稳定的动态状态行；纯工具活动与空白正文不产生头像消息。工具记录按任务放在“工作”详情，交付文件仍可打开。运行状态和交付状态分别呈现；正常执行没有返回可读结果时，仅安排一次只读核对，基于已有记录补充回复；仍无结果时明确提示，允许手动重新整理，避免重做操作。历史记录中保留的正文可恢复展示，不生成虚构发言或重放工具。未读随公开正文和附件更新，离开页面后的流式结论也会提示；工具进度不反复产生未读。列表与聊天使用一致的交付状态，历史请求负责人不随协调员设置改变。手动重新整理会保留原任务的补充、附件和允许召回的知识摘录，并遵守遗忘规则。原生思考事件不进入群聊，文本中的推理标签在写入公共历史、工作结果和其他成员上下文前过滤，代码示例中的标签保留。升级时在事务中清理旧的模型公共输出，保留用户原文、已确认决定及修订历史，并保存私有迁移前快照供恢复，不重放模型调用。

输入区明确显示消息归属，可选择补充指定任务或开始新话题；新话题不会静默并入正在进行的任务。补充保持同一知识来源并标明原请求，派发暂停时仍可记录已有任务的补充并为所有指定成员排队，恢复后继续处理；回复消息会同步切换任务归属。旧客户端未指定归属时，兼容同一收件人、同一知识来源且只有一个进行中请求的接续方式。回复优先接续被引用的请求，不会串入该成员另一项进行中的任务；直接向执行中的子专家补充也会接续其原任务。定向补充送给指定成员；交给请求负责人的纠正也会送至其正在执行的协作成员，后续交付会带上补充内容；原生回合已消费的补充不会重复触发续跑，错过回合的补充由持久化工作接续。多个请求难以确定归属时保留明确的收件人路由。发送“停止当前任务”“停止任务”或“取消任务”优先停止被回复的任务，否则仅在全群有唯一进行中的请求时执行；无法确定目标会提示回复指定任务。“停止”“stop”“停止全部”会停止整个专家团。部分取消失败会继续尝试其他成员，并允许再次停止。失败重试保留原请求及补充中的附件、知识摘录和引用。模型提出新决定仍须确认；用户明确更正或撤回已确认决定时，成员可引用本次用户消息及原文依据更新决定，修改记录保留。

专家团存于数据根目录的 `collaboration.sqlite`，使用 SQLite 事务和 WAL；专家配置按专家团快照，记忆按专家团、成员和工作范围隔离。成员模型按“本群覆盖 → 本地专家指定 → 创建时执行模型”确定，保存实际生效的模型；刷新专家定义保留本群模型选择。更换模型或刷新定义会建立新上下文并保留当前成员记忆，更换工作区会隔离到新记忆代次。已有旧代次不会自动合并，避免混入其他工作区信息。

可直接请成员记住、更正或忘记明确的信息，原生 `memory_manage` 会更新记忆及召回排除规则；群历史和工作结果的召回也遵守同一规则；历史按当前成员水位及分页范围读取，每次读取使用一份最新规则快照，避免长历史逐条重复读取记忆文件。成员页“管理成员”支持清除某位成员的长期记忆并重建上下文，清除后停止自动召回其清除前的群聊；用户仍可主动引用历史，已确认的群决定与其他成员的独立记忆保留。当前会话、共享决定、成员记忆是不同来源，清除成员记忆不会删除聊天记录。来源私聊只有勾选引用后才共享；个人和组织知识由专家团自己的知识来源选择控制。专家团数据库、成员记忆、草稿和待发送消息均随应用数据备份，恢复不会自动重放中断的执行。

### 数据与权限边界

- 默认数据根目录是 `~/.echo-agent/`，可在启动前通过 `ECHO_AGENT_HOME` 调整。模型配置位于 `config.toml`，MCP 配置位于 `mcp.json`，会话等本机数据存放在该根目录下的对应子目录。[旧版工作台资料迁移](docs/desktop-recovery.md#旧版工作台数据)
- Provider API Key 保存在本机配置文件中。请保护该文件，避免将其提交到仓库或附在公开 Issue 中。个人模型连接默认要求 HTTPS；使用 HTTP 需要明确确认。
- “本地优先”不等于离线。发送给模型的任务内容，以及启用 Browser Use / Computer Use 后提供的网页内容或屏幕截图，会到达所选模型服务；MCP、通知、云存储和可选组织能力也可能访问外部服务。
- 工作区授权、权限模式与操作确认共同控制 Agent 行为。Browser Use 默认限制私网访问；Computer Use 从明确的用户任务启动，任务内连续操作，不逐步弹窗。暂停、停止、切换模式和重启撤销旧执行令牌；系统权限仍按操作系统要求授予。电脑任务范围是执行上下文，不是操作系统文件沙箱。

详细的平台条件与操作边界见 [自动化安全说明](docs/automation-platform-support.md)。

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

原生验收从 `scripts/validate-native-review.mjs` 开始，包含首次启动和重启检查。各专题驱动、隔离数据目录和测试模型配置见 [开发与验收](docs/testing.md#原生应用与真实模型)。定时任务验收会等待任务实际到点。

macOS 原生桌面任务使用 [`scripts/validate-native-desktop-controls.mjs`](scripts/validate-native-desktop-controls.mjs)，支持 `--smoke`、`--journey`、`--task-flow` 和 `--universal-flow`。桌面任务是否完成需结合真实 Runtime 日志、独立文件核验和界面证据判定；单元测试或 Windows 交叉编译通过不能替代实机验收。准备步骤和核验入口见 [桌面控制验收](docs/desktop-control/validation.md)，其他模块的验证层级及驱动见 [开发与验收](docs/testing.md)。

原生验收工具默认将报告写入系统临时目录。可通过各入口的 `NATIVE_*_REVIEW_OUTPUT` 环境变量指定保留位置，通用桌面和会议界面验收使用 `UI_REVIEW_OUTPUT`。WebDAV 验收需在独立 Python 环境安装 `WsgiDAV` 和 `cheroot`，再用 `WEBDAV_REVIEW_PYTHON` 指定该环境的 Python。需要显式设置依赖路径时使用 `WEBDAV_REVIEW_PYTHONPATH`。Office 内容独立核验脚本 `validate-native-office-content.py` 另需 `python-docx`、`openpyxl`、`python-pptx` 和 `pypdf`。报告、截图、安装包和用户运行数据保存在项目源码之外。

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

Linux 自动化后端已有部分平台适配，但项目目前没有正式 Linux 桌面安装包。平台条件见 [自动化安全说明](docs/automation-platform-support.md)。

</details>

## 许可证与致谢

本项目原创代码采用 [PolyForm Noncommercial License 1.0.0](LICENSE)，允许许可证规定的非商业用途。超出许可范围的商业用途需事先取得另行授权，请联系仓库维护者。

第三方组件保留各自的许可证。此前已按其他许可证授予的权利不受本次更新影响。

原 MIT 声明见 [LICENSES/MIT.txt](LICENSES/MIT.txt)。内嵌 Runtime、Node.js 和其他第三方组件遵循各自许可证，详见 [Third-Party Notices](THIRD_PARTY_NOTICES.md)。项目基于 [Tauri](https://tauri.app/)和 [React](https://react.dev/) 构建。


### 组织服务自动发布与设备回执

共享文档、经验与 Skill 经服务器安全检查后，按组织策略发布；需要人工复核的旧服务器仍沿用原有流程。客户端区分等待检查、检查中、检查未通过和待组织处理，提示需要人工审核时联系组织管理员，不预先承诺发布结果。经验的安全状态与可信状态分别展示；自动发布的经验保留「内容待验证」，不视为已经人工复核。

服务器声明支持 `clientReporting.version=1` 时，客户端每 60 秒向同一组织服务上报设备心跳。模型配置版本仅在本地配置与 Runtime 已同步后确认；技能回执仅在签名校验、文件和运行配置提交后记录，并区分安装、移除与失败。最终写入失败仅记录受影响版本的失败，不把已有正常版本误报为安装失败；本次同步仍标记为不完整。租约到期或本地状态变化后，不再确认旧的安装成功状态。心跳根据账号代际、完整安装状态及文件元数据复用校验证据；文件变化后重新验证，重校验在阻塞任务中执行，不占用技能事务锁，心跳最多等待校验证据 2 秒。回执不包含密钥、本地文件路径和会话内容，个人技能不向管理端上报。账户切换、注销或会话代际变化会清理待上报状态；部分技能同步失败不会冒充完整安装成功。旧服务器未声明协议时不调用此接口。

用户手动刷新模型时始终向 Runtime 请求重新加载并等待模型目录与认证确认，包含 Runtime 支持的受管配置和 requirements 配置层；后台相同本地配置的重复同步仍可合并。

组织服务是可选能力。未登录且无组织受管资产时，不建立心跳连接，也不额外重载模型或写入组织技能状态。已登录用户的临时网络或上报错误只延后重试；凭证被明确撤销时移除组织资源并自动同步本地 Runtime，个人模型连接和个人技能保留。凭证刷新会合并并发请求，调用方超时也不会丢弃已轮换的新凭证。个人知识查询读取本机已验证且未过期的组织策略，不在查询过程中连接组织服务器；未登录用户不受组织策略约束。

组织知识按每个任务选择的知识来源启用。组织模型作为可选连接提供：显式设置的个人默认模型优先，Auto 在没有个人默认选择时仍可选用组织模型。已安装的组织技能进入本机技能目录，组织强制规则继续生效；知识来源选择不会隐式改变模型、卸载技能或修改已有会话绑定。

既有安装版需要更新客户端才能上报新增回执；管理端的「未上报」不等同于设备离线。
