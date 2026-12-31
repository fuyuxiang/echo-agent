# 两种 Echo 的启用、验收与回退

[v1.2 协作方案](echo-project-collaboration-plan.md) · [macOS 本机安装与离线验收](macos-document-render.md) · [组织服务部署手册](https://github.com/fuyuxiang/echo-agent-server/blob/main/docs/echo-project-deployment.md)

本文按 v1.2 主模型策略说明。旧版回归记录仅供历史比较。部署时以所发布的 `echo-agent-server` 提交中的 `docs/echo-project-deployment.md` 为准。真实组织、模型、安装包、微信和生产环境分别验收。

## 从哪里开始

- 侧栏或绑定微信里的个人助理代表当前用户处理任务，支持查询多个有权访问的项目。项目群只使用该项目可见的信息。本人会话、群讨论和交付物有各自的可见范围。[能力清单](echo-capabilities.md)列出直接操作、任务交办、桌面交互和未覆盖项。
- 要比较截图中的候选模型，在项目群粘贴截图，输入「@Echo 图中列了哪些型号？哪些适合开发代码？」。展开「附件分析」核对所选材料与接收方。旧附件需直接回复自己的消息再勾选。未选中的新附件仍会分享给成员，进入「群聊文件」。仅有写权限的原发送人可手动转为独立的「项目文档」。
- 要分析 PPTX，可指定「只看第 2 页」或「逐页核对版式」。发出后展开 Echo 回复的「阅读详情」，逐份检查范围与缺口。单轮上限 12 张图或渲染页，补读需重新选择文件。宏、内嵌工作簿等可能被安全扫描拒绝。
- 要制作报告，从消息菜单选「交给 Echo 执行」。核对要求、模型、目录、附件和报告受众后再创建并执行。群里查看进度，确认本机成功启动后可打开独立任务会话。团队任务的说明和公开报告对成员可见，文件先留在本机。「任务成果」中的送审、验收和发布各自确认。详见[群附件使用说明](project-collaboration.md#项目群和群附件)。

## 三个入口如何共用文档阅读

三个入口共用阅读策略。个人和本机项目在设备上解析，团队群问答在组织服务解析，文件交给授权设备执行需单独确认。解析正文与渲染页面由程序完成。只向当前入口获准的主模型发送所选内容，不调用辅助视觉模型或独立 OCR。团队执行工具只向本轮主模型的请求副本附加临时文档证据，聊天历史和工具钩子只保留回执。组织独立知识库的既有业务配置单独管理，项目文档入库也不能借用该路径识图。

| 入口 | 使用方式 | 授权边界 |
| --- | --- | --- |
| 个人 Echo | 在助理对话添加 PPTX、DOCX、XLSX、CSV、TXT、MD 或 PDF，选择「自动」「仅文字」「核对版式」 | 仅限本轮所选文件和显示的接收方。斜杠命令、编辑与任务交办沿用原流程。微信缺少交互确认时只回文字状态，需回桌面确认 |
| 本机项目 Echo | 引用本项目资料，单独提及 Echo，手动勾选「阅读」 | 校验账号、项目、文档、文件指纹和模型。图片识别、公开搜索、专家协作与文档选择分开进行 |
| 团队项目 Echo | 新上传或直接回复自己的群消息，勾选文件，确认范围和接收主机 | 文件随消息对项目成员可见。普通分享不触发附件分析。撤回会停止后续访问，无法收回已发给主模型的内容 |

原始文字能回答时可选择仅文字。指定页码会限制输入，例如「只看第 2 页，单号是什么」。请一次限定一个文件。扫描件无文字层时，仅文字模式可能没有可读结果。提问「检查第 2 页文字和图片是否重叠」需要整页图，独立嵌图或提取的文字无法证明布局。整页图已生成、主模型已接收、已核对是三个不同状态。主模型仅支持文字、尚未验证、验证已过期或暂时不可用时，只处理已授权的可用文字，说明未读的图像与页面。Word 的打印页码取决于转换器与字体。表格对比只重算可见、同名且单位一致的数值列，无法确定时请缩小范围。

### 桌面启用与回退

桌面进程只识别值 `1`。在现有应用的启动环境中设置，完整退出并重新启动后生效。不要写入仓库或向使用者分发模型密钥。各开关均默认关闭。

| 环境变量 | 操作 |
| --- | --- |
| `ECHO_DOCUMENT_PLANNER=1` | 启用个人与本机项目阅读。先用脱敏样本验证文字、表格、单页范围及本轮回执 |
| `ECHO_DIRECT_DOCUMENT_VISION=1` | 连接菜单选择「验证文档识图」，核对接收方后确认。个人连接使用合成样本，最多两次且可能计费。网关模型由组织端验证。能力未知或过期时不直接发图 |
| `ECHO_WORD_PAGE_RENDER=1` | Word 分页附加开关。当前仅 macOS Apple Silicon 构建提供隔离取页。PDF 使用包内助手，PPTX 和 DOCX 还需按[安装说明](macos-document-render.md)配置已核准签名的 arm64 LibreOffice 26.8.0.0。机型、字体、验签或文件预检不通过时只使用可用文字和允许的嵌图。指定页取不到时禁止改发全文 |
| `ECHO_SCOPED_FILE_INPUT` | 保持未设置。试验适配器只构造合成 PDF，不接收用户文档。没有通过保留期、可核实删除、费用和效果验收的正式连接 |

回退时先移除相应的桌面变量，完全退出后再启动。团队服务的 `true` 或 `false` 独立生效。切换前请等待在途任务完成。旧版继续支持原群分享，已经绑定新版权限的分析遇到旧协议、撤回或接收方变化时必须重新确认。

## 组织服务上线顺序

1. 停止新派发，等待在途任务。完整备份数据库、原始文件、配置与密钥，先在副本演练升级和恢复。服务启动自动应用迁移，本次目标为 42。旧库 033 到 036 的历史文件不会补授权，039 停止旧附件分析和重试。保留历史消息与回复，需重新选择材料。
2. 先部署组织 API、管理后台和隔离渲染容器，再更新桌面端。按服务端手册清理旧 `ECHO_REQUIRE_VLM`、`ECHO_REQUIRE_OCR` 与后台遗留的必需项，保留独立知识库所需依赖。登录后同时检查项目能力和群设置的 `projectEchoMainOnly=true`。下表为全功能测试环境示例。

| 配置 | 默认值 | 上线检查 |
|---|---|---|
| `ECHO_PROJECT_ANALYSIS=true`、`ECHO_PROJECT_ANALYSIS_DOCUMENTS=true` | 均关 | 检查 `projectEchoAnalysis`、`projectEchoDocuments` 和 `projectEchoRevision`。独立检查群文件列表 `projectChatFileList` 和文档状态 `projectDocumentStates` |
| `ECHO_DOCUMENT_PLANNER=true` | 关 | 核对 `documentPlanVersion=1`、群设置 `documentCapabilities` 和 V2 授权。新端对未声明主模型策略的旧服务保留正常分享，禁用不安全的分析、转存及可能触发识图的入库。新服务拒绝 V1 附件分析和带辅助授权的 V2 请求 |
| `ECHO_DIRECT_DOCUMENT_VISION=true` | 关 | 管理员按连接验证。仅 `status=verified` 且 `mainImages>0` 可发图。合成样本可能计费。成功记录按组织和连接保存 24 小时，重启不清空，接收端、模型或凭据变化需重新验证 |
| `ECHO_WORD_PAGE_RENDER=true` | 关 | 先部署含 Writer 的隔离渲染容器，核对 `documentParse`、`slideRender`、`wordRender` 分别就绪 |
| `ECHO_SCOPED_FILE_INPUT=false` | 关 | 合成 PDF 试验不接收用户原件 |
| `ECHO_PROJECT_CHAT_FILE_PROMOTION=true` | 开 | `projectChatFilePromotion` 控制新增转存，检查原消息撤回后已转存的独立副本仍可用 |
| `ECHO_PROJECT_TASK_CHAT_FILES=true`、`ECHO_PROJECT_TASK_REPLY_FILES=true` | 前者关、后者开 | `projectTaskChatFiles` 开放本人群文件交给本人负责的任务。另需 `projectTaskReplyFiles` 才能从 Echo 直接回复回选原附件。核对 `executionLeases`、`reviewDocuments` 和撤权 |
| `ECHO_PROJECT_SEARCH_URL`、可选 `ECHO_PROJECT_SEARCH_KEY_FILE` | 无地址 | 组织批准的 HTTPS 接口只接收单独确认的检索词 |

3. 按服务端手册使用 `deploy/docker-compose.slide-render.yml` 重建 API 和渲染容器，运行 `deploy/check-slide-render.mjs` 的 `--docker --word` 自检。检查 `schemaVersion`、`documentPolicy.mainOnly` 和 `documentPolicy.planner`。自检不会请求模型，转图成功后仍需用获准样本单独验证模型。
4. 发现跨项目引用、未经确认的外发、重复执行或重复发布时停止放量。可分别关闭转存、回复交办、Word 分页或图文直读，撤销未用设备授权并重建服务，保留历史记录。不得恢复辅助识图或重放旧队列。跨库版本降级须停写、另存新数据、在空目录恢复配套备份并对账增量。

## 测试对照

下表列出已覆盖的部分和需要补验的环节。模型及网络响应使用受控替身，真实文件按真实解析链处理。代码路径以桌面仓为准，服务端测试位于同级组织服务仓的 `test/`。

| 场景 | 本地覆盖 | 主要证据与限制 |
|---|---|---|
| A01 | 100 项目、同名项目、不同内容标记 | 服务端 `project-conversation.test.ts` 检查模型实际收到的文本 |
| A02 | 私人项目笔记与共享记忆分开检索 | 宿主 `project_personal_memory`、`project_shared_memory` 和服务端自动记忆测试 |
| A03 | 切号、换绑、旧草稿、重叠目录 | [项目记忆](../src/lib/__tests__/project-memory.test.ts)、宿主项目与组织绑定测试 |
| A04 | 聚合时对项目重新授权，部分失权时缩小结果 | [跨项目查询](../src-tauri/src/assistant/project_query.rs)，多端真实退出待验 |
| A05 | 附件内容不能改变收件人或增加工具，团队任务只读本轮选定输入 | [工具范围](../agent/crates/echo-agent-runtime/src/assistant_tools.rs)、[宿主确认](../src-tauri/src/assistant.rs)。需另验真实模型面对指令诱导的回答质量 |
| A06 | 现行、已替代决定与建议区分 | 组织决定修订及项目回答测试 |
| A07 | 专家分项目和成员隔离，分析文字授权单独复核 | 群记忆、专家和契约用例，多设备清理传播需实测 |
| B01 | 截图经已验证主模型的模拟接口逐字节核对 | 仓内使用合成图片。组织真实视觉模型和推荐质量未测 |
| B02 | 仅分享、取消、无新协议均不开始分析 | [群文件](../src/components/__tests__/ProjectChatFiles.test.tsx)与服务端请求计数 |
| B03 | 直接回复、逐项选择、重名文件和未选输入 | [联合测试](../scripts/project-server-contract.test.mjs)及服务端文件身份校验 |
| B04 | 处理中撤回、更改修订、人员或模型配置 | 组织服务撤权、迟到结果、重试回归 |
| B05 | 纯文字、未验证、临时错误、授权失效 | 旧辅助授权被拒绝，项目独立识图与 OCR 调用应为零。模糊图准确率待实测 |
| B06 | 12 页合成演示稿、页序、纯图页、图表、空白、隐藏项和备注 | 组织解析、本地预览和两套 Rust 读取。设备安装包和组织隔离渲染分别验证 |
| B07 | 可见明细重算、精度、混合 PDF、Word 表格和图片、不支持公式提示 | 服务端 `project-document-analysis.test.ts` 与 [原生读取](../src-tauri/tests/document_reading.rs) |
| B08 | 失效租约、页面恢复、临时结果清理 | 服务端页级恢复测试。跨主机临时文件缺失时允许重新识别 |
| C01 | 团队决定与一般建议分流 | 本机项目聊天和服务端对照测试 |
| C02 | 搜索词单独确认，关闭服务或配置变化即拒绝 | 本机与组织检索用例。用户自己输入的词仍需核对敏感信息 |
| C03 | 提问、提取、执行、重复确认、离线重连 | [项目工作区](../src/components/__tests__/ProjectUnifiedWorkspace.test.tsx)及服务端任务全流程测试 |
| C04 | 桌面和微信附件编号、来源、目标、通道、撤权 | [附件交办](../src-tauri/src/assistant/handoff.rs)，真实微信投递待验 |
| C05 | 成员角色、已用或过期设备授权、验收和发布 | 服务端 `project-chat-task.test.ts` 等，已发送的内容无法远程收回 |
| C06 | 本机与纯远端项目目录、父子目录和符号链接，工具及会话边界 | 共享执行限制终端、浏览器与连接器。普通私人任务仍使用本人的工作区授权 |
| C07 | 查项目、周报计划、审批回执、发布拒绝与送审路径 | [助理清单测试](../src/lib/__tests__/assistant-catalog.test.ts)。真实调度、账号、跨重启恢复另验 |
| C08 | 三代两端交叉组合，旧库升级、停用、备份恢复 | [兼容协议](../scripts/project-document-compat.test.mjs)、[服务契约](../scripts/project-server-contract.test.mjs)及[升级演练](../scripts/project-echo-upgrade.test.mjs)，未使用生产库 |

## 共享核心维护

唯一编辑源位于服务端 `src/documents/core/`。导出使用提交对象和固定依赖。审阅后只更新桌面导入脚本中的来源提交和清单摘要，重新导入。不要手改生成目录，打包时会校验清单和源码，额外文件或哈希不符都会停止构建。

```sh
# 在服务端根目录运行，保存两个输出值
snapshot="$(mktemp -d)/core"
node scripts/export-document-core.mjs "$snapshot" HEAD

# 在桌面仓根目录更新并审阅固定值后运行
node scripts/import-document-core.mjs "$snapshot"
node scripts/import-document-core.mjs --check
corepack pnpm office:test
corepack pnpm office:check
```

## 本地复验

使用匹配项目依赖的 Node 版本和独立目录。服务端构建需包含编译产物、同版 SQL 迁移以及可加载的 SQLite 依赖。旧库 v33 基线为 `271747c`，v36 基线为 `e85799c`。每次升级测试自行创建临时数据库。

```sh
# 在组织服务仓中
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vitest/vitest.mjs run --maxWorkers=2

# 在桌面仓中，四个变量分别指向独立构建的 dist
node node_modules/typescript/bin/tsc --noEmit
ECHO_TEST_PRE_DOCUMENT_SERVER_DIST="$PRE_DOCUMENT_SERVER/dist" ECHO_TEST_PRE_MAIN_ONLY_SERVER_DIST="$PRE_MAIN_ONLY_SERVER/dist" \
  ECHO_TEST_SERVER_DIST="$NEW_SERVER/dist" ECHO_TEST_LEGACY_SERVER_DIST="$LEGACY_SERVER/dist" \
  node node_modules/vitest/vitest.mjs run --maxWorkers=3
```

服务端目录 `PRE_DOCUMENT_SERVER`、`PRE_MAIN_ONLY_SERVER`、`NEW_SERVER` 分别使用 `95d3620`、`e85799c` 和当前构建，与桌面端 `4197ec4e8`、`b5be6b9ea` 和当前工作区组成九组。另设 `LEGACY_SERVER` 为 `271747c`。缺少变量时对应场景会跳过。测试使用临时数据库和模拟模型。原生测试签名和构建见[项目回归](project-collaboration.md#可重复验证)。

### 浏览器检查

以下脚本使用受控桌面调用和临时数据。群文件脚本在 1440、1280 和 420 像素视口中检查截图粘贴、草稿保留、接收服务展示、仅分享、勾选分析、无辅助识图选项，以及最终提交的输入清单。分工脚本额外比较加载前后的弹窗、知识选项和底部操作位置。

```sh
node scripts/validate-project-chat-files-ui.mjs
node scripts/validate-project-assignment-ui.mjs
node scripts/validate-project-workspace-ui.mjs
node scripts/validate-expert-project-ui.mjs
```

### 历史回归记录（2026-12-30，v1.2 之前）

当时另做过 macOS Vision 与 OCR 的样本对照，读出 7 个名称，另一 OCR 有两处字母误识别。补充识图勾选、空结果重试、036 迁移目标和当时的桌面渲染限制均属旧版本。现行发布以本文上方主模型策略、042 迁移和安装说明为准。

- 组织服务 58 个测试文件、504 项测试通过。新旧组合分别为新桌面与新服务 6 项、其余三种组合各 2 项，另有 1 项数据库升级恢复。
- 两端 TypeScript、文档预览类型、应用图标、桌面 Vite 生产构建和上述四组浏览器检查均通过。生产包存在较大分块提示。桌面构建直接执行既有依赖中的检查与打包程序，未重建依赖目录。
- 桌面端本次涉及的 29 个测试文件共 323 项通过，包含带服务端构建的联合测试。最终原生端定向回归 260 项通过，文档读取 19 项通过。桌面 Vitest 带两版服务端构建的完整回归 4,790 项通过、1 项失败，未跳过测试。
- 资源菜单键盘用例 `ResourceList.test.tsx` 连按两次 Enter 时偶发未触发回调。在改造前的桌面版本隔离运行 5 次也有 2 次同一断言失败。本次未修改该组件或放宽原测试。

## 放量前的真实验收

在专用账号与授权设备复核模型、微信、执行、验收和发布。建议至少准备 20 张脱敏截图、10 份 PPTX 和各 5 份混合 PDF、Word、Excel，双人核对关键字段。首轮清晰样本目标为 95% 以上。用相同负载对比纯文字请求的 P95，建议增幅不超过 15%。这些是验收建议，尚无生产实测结果。
