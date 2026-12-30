# 两种 Echo 的启用、验收与回退

适用于桌面端与组织服务的分阶段文档阅读改造。本文记录开发环境覆盖范围。真实组织、模型、微信和生产环境需单独验收。

## 从哪里开始

- 侧栏或绑定微信里的个人助理代表当前用户处理任务，支持查询多个有权访问的项目。项目群只使用该项目可见的信息。本人会话、群讨论和交付物有各自的可见范围。[能力清单](echo-capabilities.md)列出直接操作、任务交办、桌面交互和未覆盖项。
- 要比较截图中的候选模型，在项目群粘贴截图，输入「@Echo 图中列出了哪些型号？哪些适合开发代码？」，核对本次选中的附件。发送历史截图时，直接回复自己原来的消息并手动勾选。未选中的文件仍分享给群成员。群设置显示组织接收服务，个人连接的模型名无法证明群内支持视觉。
- 要分析 PPTX，同样选中附件，说明目标或勾选「逐项分析」。先看回复中的页号和未读部分。单次上限 12 张图或渲染页，指定要补读的页码时需重新授权原文件。宏、内嵌工作簿等可能被安全扫描拒绝。普通资料入库、个人任务的结构提取与群内整页识别的能力有差异。
- 要生成报告，选「交给 Echo 执行」。在确认卡核对模型、目录、附件、报告受众，再决定是否执行。共享任务会公开执行报告，文件需走独立的送审、验收和发布流程。详见[群附件使用说明](project-collaboration.md#项目群和群附件)。

## 三个入口如何共用文档阅读

团队服务的部署手册在服务端仓库 `docs/echo-project-deployment.md`。先升级该仓的 API、管理后台和隔离渲染容器。桌面应用单独更新，个人和本机项目不把文件转交团队服务器做格式转换。

| 入口 | 使用方式 | 授权边界 |
| --- | --- | --- |
| 个人 Echo | 在助理对话添加 PPTX、DOCX、XLSX、CSV、TXT、MD 或 PDF，选择「自动」「仅文字」「核对版式」 | 仅限本轮所选文件和显示的接收方。斜杠命令、编辑与任务交办沿用原流程。微信缺少交互确认时只回文字状态，需回桌面确认 |
| 本机项目 Echo | 引用本项目资料，单独提及 Echo，手动勾选「阅读」 | 校验账号、项目、文档、文件指纹和模型。图片识别、公开搜索、专家协作与文档选择分开进行 |
| 团队项目 Echo | 新上传或直接回复自己的群消息，勾选文件，确认范围和接收主机 | 文件随消息对项目成员可见。取消分析只会取消本次模型输入。辅助识图和额外 OCR 单独确认。撤回不能收回已发送到模型的内容 |

原始文字能回答时可选择仅文字。指定页码会限制输入，例如「只看第 2 页，单号是什么」。请一次限定一个文件。扫描件无文字层时，仅文字模式可能没有可读结果。提问「检查第 2 页文字和图片是否重叠」需要整页图，独立嵌图或 OCR 无法证明布局。查看末尾的材料来源和本次未核对项。Word 的打印页码取决于转换器与字体。表格对比只重算可见、同名且单位一致的数值列，无法确定时请缩小范围。

### 桌面启用与回退

桌面进程只识别值 `1`。在现有应用的启动环境中设置，完整退出并重新启动后生效。不要写入仓库或向使用者分发模型密钥。各开关均默认关闭。

| 环境变量 | 操作 |
| --- | --- |
| `ECHO_DOCUMENT_PLANNER=1` | 启用个人与本机项目阅读。先用脱敏样本验证文字、表格、单页范围及本轮回执 |
| `ECHO_DIRECT_DOCUMENT_VISION=1` | 连接菜单选择「验证文档识图」，核对接收方后确认。个人连接使用合成样本，最多两次且可能计费。网关模型由组织端验证。能力未知或过期时不直接发图 |
| `ECHO_WORD_PAGE_RENDER=1` | 仅对已通过安装包、字体、隔离验收的平台生效。当前发布白名单为空，普通安装包保留安全正文、表格和允许的嵌图，不宣称已核对 PPTX、Word、PDF 整页。开发机上的隔离转图测试无法替代正式安装包验收 |
| `ECHO_SCOPED_FILE_INPUT` | 保持未设置。试验适配器只构造合成 PDF，不接收用户文档。没有通过保留期、可核实删除、费用和效果验收的正式连接 |

回退时先移除相应的桌面变量，完全退出后再启动。团队服务的 `true` 或 `false` 独立生效。切换前请等待在途任务完成。旧版继续支持原群分享，已经绑定新版权限的分析遇到旧协议、撤回或接收方变化时必须重新确认。

## 组织服务上线顺序

1. 先以 SQLite 在线备份或停服方式备份，保存版本与恢复副本。在隔离副本上应用 034、035、036，验证 `PRAGMA user_version` 为 36。禁止从已有群附件推断授权。
2. 先部署新服务，再更新桌面端。按下表逐项开启并重启服务。使用已登录的项目能力接口和群设置核对版本、开关和接收主机。文档处理的新开关在生产配置均默认关闭。

| 配置 | 启用内容 | 上线检查 |
|---|---|---|
| `ECHO_PROJECT_ANALYSIS=true` | 群问答分流、图片、授权专家复核 | 能力响应含 `projectEchoAnalysis`、`projectEchoRevision`。检查 `projectEchoVision` 为 vision、ocr 或 none。只用合成图实测。独立 OCR 补充识别需额外勾选且主机不同 |
| `ECHO_PROJECT_ANALYSIS_DOCUMENTS=true` | 在上一项基础上处理文档 | 检查 `projectEchoDocuments`。有隔离渲染时核对版式，无渲染时核对结构和未读提示 |
| `ECHO_DOCUMENT_PLANNER=true` | V2 阅读授权 | 核对 `documentPlanVersion=1`、群设置的 `documentCapabilities`、项目和网关修订 |
| `ECHO_DIRECT_DOCUMENT_VISION=true` | 经过验证的主模型直接看图 | 每条已保存连接单独验证。变更连接、重启或证据失效后重新核对 |
| `ECHO_WORD_PAGE_RENDER=true` | 服务端 Word 隔离分页 | 先部署包含 Writer 的渲染容器，验证 `documentParse`、`slideRender`、`wordRender` 分别就绪 |
| `ECHO_SCOPED_FILE_INPUT=false` | 文件试验保持关闭 | 禁止用真实原件代替合成试验 |
| `ECHO_PROJECT_TASK_CHAT_FILES=true` | 单独授权本人群文件交给本人负责的 Echo 任务 | 检查 `projectTaskChatFiles`、执行租约、撤回、重试及失权。授权过期需重新确认 |
| `ECHO_PROJECT_SEARCH_URL` 和可选的 `ECHO_PROJECT_SEARCH_KEY_FILE` | 组织批准的 HTTPS 搜索接口 | 通过服务端请求记录核对只发单独填写的搜索词。移除地址后不应产生搜索请求 |

3. 组织服务的 Docker 部署沿用 `deploy/docker-compose.slide-render.yml` 隔离容器，按服务端手册重建两端并使用 `deploy/check-slide-render.mjs --docker --word`。不要依赖在 API 容器内临时安装 Office。转换超时、存在外链、页数异常或沙箱不可用时核对降级提示。临时目录放在受限可回收的卷上。模型和 OCR 结果按任务清理，已登记的异常残留保留上限为 24 小时，硬中断遗留的未登记转换目录需由系统清理。
4. 逐步放量，观察错误、延迟、额度拒绝、单页成本、取消后计量和重复接手。发生越权、跨项目引用、误发、未确认写入、重复执行或重复发布时停止放量。先关对应开关、撤销尚未使用的设备授权并重启。保留新版的鉴权及历史展示。必须降级程序时，旧版只打开配套备份，并另行对账备份后的新增数据。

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
| B01 | 原始截图经隔离接口字节一致，macOS Vision 读出 7 个名称，另一 OCR 有两处字母误识别 | 仓内使用合成图片。组织真实视觉模型和推荐质量未测 |
| B02 | 仅分享、取消、无新协议均不开始分析 | [群文件](../src/components/__tests__/ProjectChatFiles.test.tsx)与服务端请求计数 |
| B03 | 直接回复、逐项选择、重名文件和未选输入 | [联合测试](../scripts/project-server-contract.test.mjs)及服务端文件身份校验 |
| B04 | 处理中撤回、更改修订、人员或模型配置 | 组织服务撤权、迟到结果、重试回归 |
| B05 | OCR 限制、空结果补识别、无服务、超时或超额 | OCR 补充接收方变更需再授权。模糊图识别准确率待实测 |
| B06 | 12 页合成演示稿、页序、纯图页、图表、空白、隐藏项和备注 | 组织解析、本地预览和两套 Rust 读取。macOS 已实测隔离渲染，Linux 待验 |
| B07 | 可见明细重算、精度、混合 PDF、Word 表格和图片、不支持公式提示 | 服务端 `project-document-analysis.test.ts` 与 [原生读取](../src-tauri/tests/document_reading.rs) |
| B08 | 失效租约、页面恢复、临时结果清理 | 服务端页级恢复测试。跨主机临时文件缺失时允许重新识别 |
| C01 | 团队决定与一般建议分流 | 本机项目聊天和服务端对照测试 |
| C02 | 搜索词单独确认，关闭服务或配置变化即拒绝 | 本机与组织检索用例。用户自己输入的词仍需核对敏感信息 |
| C03 | 提问、提取、执行、重复确认、离线重连 | [项目工作区](../src/components/__tests__/ProjectUnifiedWorkspace.test.tsx)及服务端任务全流程测试 |
| C04 | 桌面和微信附件编号、来源、目标、通道、撤权 | [附件交办](../src-tauri/src/assistant/handoff.rs)，真实微信投递待验 |
| C05 | 成员角色、已用或过期设备授权、验收和发布 | 服务端 `project-chat-task.test.ts` 等，已发送的内容无法远程收回 |
| C06 | 本机与纯远端项目目录、父子目录和符号链接，工具及会话边界 | 共享执行限制终端、浏览器与连接器。普通私人任务仍使用本人的工作区授权 |
| C07 | 查项目、周报计划、审批回执、发布拒绝与送审路径 | [助理清单测试](../src/lib/__tests__/assistant-catalog.test.ts)。真实调度、账号、跨重启恢复另验 |
| C08 | 新旧两端四种组合，旧库升级、停用、备份恢复 | [兼容协议](../scripts/project-server-contract.test.mjs)及[升级演练](../scripts/project-echo-upgrade.test.mjs)，未使用生产库 |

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

使用匹配项目依赖的 Node 版本和独立目录。服务端构建需包含编译产物、同版 SQL 迁移以及可加载的 SQLite 依赖。旧版服务基线为 `271747c`，旧桌面端基线为 `6b75fdae1`。每次升级测试自行创建临时数据库。

```sh
# 在组织服务仓中
node node_modules/typescript/bin/tsc --noEmit
node node_modules/vitest/vitest.mjs run --maxWorkers=2

# 在桌面仓中，三个变量分别指向独立构建的 dist
node node_modules/typescript/bin/tsc --noEmit
ECHO_TEST_PRE_DOCUMENT_SERVER_DIST="$PRE_DOCUMENT_SERVER/dist" ECHO_TEST_SERVER_DIST="$NEW_SERVER/dist" ECHO_TEST_LEGACY_SERVER_DIST="$LEGACY_SERVER/dist" \
  node node_modules/vitest/vitest.mjs run --maxWorkers=3
```

文档协议对照使用 `95d3620` 的独立构建作为 `PRE_DOCUMENT_SERVER`，桌面旧版从 `4197ec4e8` 读取。不要代替 v33 迁移样本。三项环境变量未提供时，常规测试会跳过联调和升级场景。旧服务只运行兼容子集，筛选 `connects real desktop|sends local chat drafts`。旧桌面端用原版协议测试分别连接两版服务。原生测试签名和构建见[项目回归](project-collaboration.md#可重复验证)。

### 浏览器检查

以下脚本使用受控桌面调用和临时数据。群文件脚本在 1440、1280 和 420 像素视口中检查截图粘贴、草稿保留、接收服务展示、仅分享、勾选分析、取消后清空补充 OCR 同意，以及最终提交的输入清单。分工脚本额外比较加载前后的弹窗、知识选项和底部操作位置。

```sh
node scripts/validate-project-chat-files-ui.mjs
node scripts/validate-project-assignment-ui.mjs
node scripts/validate-project-workspace-ui.mjs
node scripts/validate-expert-project-ui.mjs
```

### 上一版回归记录（2026-12-30）

- 组织服务 58 个测试文件、504 项测试通过。新旧组合分别为新桌面与新服务 6 项、其余三种组合各 2 项，另有 1 项数据库升级恢复。
- 两端 TypeScript、文档预览类型、应用图标、桌面 Vite 生产构建和上述四组浏览器检查均通过。生产包存在较大分块提示。桌面构建直接执行既有依赖中的检查与打包程序，未重建依赖目录。
- 桌面端本次涉及的 29 个测试文件共 323 项通过，包含带服务端构建的联合测试。最终原生端定向回归 260 项通过，文档读取 19 项通过。桌面 Vitest 带两版服务端构建的完整回归 4,790 项通过、1 项失败，未跳过测试。
- 资源菜单键盘用例 `ResourceList.test.tsx` 连按两次 Enter 时偶发未触发回调。在改造前的桌面版本隔离运行 5 次也有 2 次同一断言失败。本次未修改该组件或放宽原测试。

## 放量前的真实验收

在专用账号与授权设备复核模型、微信、执行、验收和发布。建议至少准备 20 张脱敏截图、10 份 PPTX 和各 5 份混合 PDF、Word、Excel，双人核对关键字段。首轮清晰样本目标为 95% 以上。用相同负载对比纯文字请求的 P95，建议增幅不超过 15%。这些是验收建议，尚无生产实测结果。
