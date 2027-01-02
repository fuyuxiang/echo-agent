# Echo 动作清单

[v1.2 协作方案](echo-project-collaboration-plan.md) · [macOS 本机安装与离线验收](macos-document-render.md) · [组织服务部署手册](https://github.com/fuyuxiang/echo-agent-server/blob/main/docs/echo-project-deployment.md)

本文按 v1.2 的功能入口与授权范围说明。2026-12-30 的 M0.3、M5 盘点基于桌面仓 `6b75fdae1` 和组织服务仓 `271747c`。当时的独立 OCR、辅助视觉和旧发布流程只用于历史对照。线上开关、真实模型和设备状态需分别核验。

**已直达**表示当前对话有专用工具或指令，仍受会话权限控制。**需派发**表示由目标任务执行。**需原生交互**表示用户要在桌面、系统或手机完成操作。**尚未接入**表示没找到对应的助理工具，即使产品界面已有这个功能。

## 个人助理

桌面侧栏 Echo 与已绑定微信的助理会话共用下表。微信切到具体任务后，普通消息交给该任务，发送「返回助理」可切回。下表的 `kind` 均指 `assistant_task_action` 的动作参数。

| 用户意图 | 接入状态与调用入口 | 确认条件与可核验回执 |
|---|---|---|
| 查项目、比较进度、待办或阻塞 | 已直达 · `ProjectQuery`、`assistant_tasks(projects=true)`，统计加 `projectStats=true` | 依据项目 ID 和个人或团队范围核对同名项。返回项目、可派发标记、各状态数量及 `incomplete`。部分项目无法复核时只报已核对范围 |
| 查任务、归档、工作区及进展 | 已直达 · `assistant_tasks` | 按当前身份筛选，凭真实会话 ID 查看标题、状态和可用摘录。微信也可用「任务」「工作区」「切换 #编号」「状态」 |
| 改名、置顶、归档、恢复、移入本机项目 | 已直达 · `rename / pin / archive / restore / linkProject` | 核对目标会话、归档状态及项目。按宿主回执重新读取任务列表。移入仅适用于可关联的本机项目 |
| 暂停或停止任务 | 已直达 · `pause / stop` | 锁定原活动回合，回合已变则拒绝。收到宿主回执后查任务终态 |
| 关注任务或工作区文件，设置每日汇总 | 已直达 · `watch / unwatch / watchFile / unwatchFile / schedule / unschedule` | 文件限定在目标工作区。用 `assistant_tasks` 的 `watches`、`schedules` 回读登记项。汇总按本机时间，实际通知另核投递状态 |
| 设置称呼、风格、长期指令或主动沟通，记住或忘记事实 | 已直达 · `assistant_preferences`、`remember / forget` | 持久修改需明确意图。回读偏好或 `assistant_tasks(memories=true)`。作用域为个人助理 |
| 在会话中生成[交互内容](genui.md) | 已直达 · `render_ui` | Echo 主对话与任务会话共用。可在本地调参、筛选、计算、运行离线原型，用户选择引用后再提交给模型。 |
| 查天气或公开网页 | 已直达 · `weather_forecast / search_web` | 以工具实际返回的来源、天气或搜索结果为准。联网失败需说明 |
| 制作文件、改 Word、核验文档 | 已直达 · `office_create / office_revise_docx / office_document_read / office_document_update / office_verify` | 限获准附件与会话目录。可生成 DOCX、PDF、XLSX、PPTX、MD、TXT、CSV、JSON。改可编辑稿核对修订号，另存副本核对输出路径，内容通过核验结果确认 |
| 算指标、核发票、生成朗读音频 | 已直达 · `office_calculate / office_check_invoice_amounts / assistant_audio` | 核对计算值、差额与匹配结果。语音需本机可用音色，返回 WAV 文件 ID、名称和大小 |
| 找交付物、发给本人绑定微信 | 已直达 · `assistant_files / assistant_file_action` | 按会话和文件 ID 核验。微信「/文件 相对路径」还需任务交接或工作区读取授权。入队后依据发送结果判定成功或失败，收件人是否已读另计 |
| 新建或继续本人任务，交给项目处理 | 需派发 · `new / continue` | 指定项目先查本轮目录和 `canDispatch`。团队项目中只建本人任务。带附件时先返回 `pending`，桌面勾选，微信回复「确认助理 确认号 1,2」或「拒绝助理 确认号」。原渠道确认后复核文件和目标，核对任务编号、附件数及后续执行结果 |
| 改代码、跑命令、操作网页或电脑、调用专用技能和连接器 | 需派发 · 目标任务的 `agent_send` 与 Runtime 工具 | 受工作区、工具策略、设备授权和审批约束。按工具结果、变更、测试或交付物验收。提交请求只证明已受理 |

## 项目 Echo

| 入口与意图 | 接入状态与实际路径 | 确认条件与可核验回执 |
|---|---|---|
| 本机项目讨论，提问或请专家分析 | 已直达 · `project_conversation_send`、`project_conversation_snapshot` | 仅当前本机项目。按消息、决定、任务及支持的资料文字回答。核对回复和有效引用。只向已确认支持视觉的本机所选模型发送手动选择的项目图片。公开搜索另行确认搜索词 |
| 团队群，问项目事实、一般建议或分析附件 | 已直达 · 组织服务 `POST /conversation`。分析需服务声明主模型策略与阅读能力，且明确 @Echo | 可取消预选的新附件，也可手动选本人直接回复的原消息文件。普通分享不分析。展开「阅读详情」查文字位置、图像是否送达及核对结果。搜索只发单独确认的词，专家只复核另行授权的公开分析文字 |
| 项目文件，查找与转存 | 需原生交互 · 「项目文档」「群聊文件」「任务成果」 | 聊天上传只进入群聊文件。有写权限的原发送人可手动转为独立项目文档。撤回原消息后已转存副本保留。成果按任务和审核权限可见 |
| 整理讨论或分工 | 问答可直接回复。提取分工用本机 `project_conversation_plan_tasks` 或团队 `/assignments/plan` | 草案可修改，确认后才创建任务。群内整理不会启动设备 |
| 从消息交给 Echo 执行 | 需原生交互后派发 · 消息菜单、单项 `/assignments`、接手与本机会话 | 群文件另选，限本人负责的任务和本人原消息。支持回复交办时可从 Echo 摘要回选直接引用的本人附件。确认要求、执行模型、目录和受众后核对任务 ID、会话与运行记录。仅建单不能证明已启动 |
| 送审、退回、验收、发布 | 需原生交互 · 项目任务页的 `deliveries / reviews / publish` | 文件先留在本机，确认送审后提交人与指定审核人可见，未指定时由管理员审核。退回后按新版本再提交。任务和交付均通过后再单独发布。复用已共享文档保留原范围 |

项目内的本人会话走私人任务路径。团队群不能借发言者身份检索其他项目或私人会话，也没有个人助理的全局工具。跨项目查询留在个人入口。

交办新任务时显示本机实际权限。提交时复核该模式和组织策略。变更后需重新确认。项目目录重叠不会扩大访问权限，需另选独立目录。

### 文档阅读的判断依据

个人 Echo 和本机项目在设备上解析，团队群问答由组织服务解析。正文提取、表格处理和按页渲染均由程序完成。用户可要求仅文字、指定页或核对版式。macOS Apple Silicon 的 PDF 助手随应用提供，PPTX 和 Word 分页另需[受管理的 Office 转换器](macos-document-render.md)。部署服务端渲染不会给桌面安装组件。

图片和整页图只交给本轮有授权且图文验证有效的主模型。缺少验证、只支持文字或暂时不可用时保留授权范围内的可读文字，说明图片或扫描页未读。缺少指定页时不改发全文，只有嵌图不能确认整页布局。项目入库、附件分析和执行不调用辅助视觉模型或独立 OCR。独立知识库的管理配置仍按自身业务核验。团队执行工具向主模型提交本轮请求的副本时才附加临时文档证据，工具钩子和会话历史只保留回执。

## 个人助理的产品操作

桌面助理和本人已绑定并激活的微信使用同一组业务动作。工具 `assistant_product` 的 [登记表](../src/lib/assistant-products/catalog.json) 定义参数，[宿主](../src-tauri/src/assistant/product.rs) 校验来源、账号代次和一次性确认，[主窗口](../src/lib/assistant-products/index.ts) 只调用指定的业务接口。模型不能提交 Tauri 命令、确认令牌、凭据或本机路径。项目群与群内专家不获得这些工具。

**确认规则**　只读操作在当前权限内直接查询。写入、删除、外发、测试连接、改权限及打开原生流程会显示对应对象和影响。桌面在当前助理会话确认，微信回复「确认助理 确认号」或「拒绝助理 确认号」。批准前无写入，批准时重新加载目标，核对请求、账号、入口、项目和目标版本。换号、失去权限、版本改变、确认过期或用过都会中止。原生选文件、输入密码、系统授权、安装重启另由本人完成。撤销或超时需重新核对实际结果。

**如何读表**　未另注的动作均可由两个个人入口申请。写操作按原入口回报业务消息，桌面可查看回执，微信依赖当前连接及可投递状态。需要选择器或系统授权时，微信确认后仍需桌面在场。`pending` 表示待确认，`waitingDesktop` 表示等待桌面操作，`submitted` 表示已提交，不据此判断下游完成。读取被截断时按 `partial`、`truncated` 或分页信息核对覆盖范围。下表末列是代表性的回归文件，位于 [src/lib/__tests__](../src/lib/__tests__)，文件名为 `assistant-模块.test.ts`。这些测试使用替身，覆盖业务分支和拒绝路径的样例，未逐一验证所有设备和线上服务。

| 产品入口与用户意图 | 已登记动作 | 适用身份、调用与验收 | 测试模块 |
|---|---|---|---|
| 项目页 · 新建、查看、改名、目标与删除 | `createProject`、`createTeamProject`、`projectDetails`、`renameProject`、`projectGoal`、`deleteProject` | 本机项目核 `projects_save` 持久化与项目 ID。团队通过 `org_project_request` 核对账号、项目角色和修订，管理限管理员。关联共享关系的本机删除须从项目页处理 | products |
| 项目页 · 成员与项目决定 | `inviteMember`、`changeRole`、`removeMember`、`projectDecision`、`retireDecision` | 成员限团队管理员，核对用户名或成员号、角色及当前快照，不能移除所有者。本机与团队决定分开读写，团队修改已有决定限管理员 | products |
| 待办与共享任务 · 建单、接手、分配、状态 | `projectTask`、`sharedTask`、`claimTask`、`assignTask`、`taskStatus` | 本机待办落项目记录。明确共享并有编辑权限才走团队接口，核对任务编号、负责人或状态。建单和接手均不代表执行设备已启动 | products |
| 项目任务页 · 送审、退回、验收、发布 | `submitDelivery`、`returnDelivery`、`acceptDelivery`、`publishDelivery` | 负责人可将当前项目内已就绪资料提交审核。按任务页和组织接口核验角色，核对交付 ID、文件版本、修订和可见范围，验收与发布分别确认。返回快照须对应同一交付和新状态 | products |
| 项目页 · 分工草案、设备执行、本机文件送审、设置与长期自动化 | `projectWorkspace` | 确认后按项目 ID 定位讨论、资料、设置或定时工作，执行与送审额外核对任务 ID，团队按当前组织边界重载有效任务。等待本人在桌面操作，执行前核对工作区和附件。用 `projectDetails` 查任务与交付状态 | native、ProjectsPanel |
| 自动化页 · 列表、创建、调整与删除 | `listAutomations`、`createAutomation`、`weeklyReport`、`rescheduleAutomation`、`pauseAutomation`、`resumeAutomation`、`deleteAutomation` | 仅本人默认范围或指定本机项目。`automations_snapshot`、`automations_save`、`automations_set_status`、`automations_delete` 核对计划编号、启停及下次运行。周报按本机时区重新读项目登记记录，不复用本轮附件 | automation、catalog |
| 自动化页 · 运行、停止与输出 | `runAutomation`、`stopAutomation`、`resultAutomation` | `automations_run` 返回运行编号，停止需再查记录，`automation_run_result` 成功后在桌面读取有限文本。微信仅查运行状态，不返回输出正文 | automation |
| 知识库 · 本人本机资料 | `personalKnowledge`、`reindexKnowledge` | 限本机获准的个人知识。核对检索片段、行号或索引状态和文件数 | library |
| 项目资料 · 添加、读取和导出 | `projectImport`、`projectRead`、`projectExport` | 本机 `project_assets_import`、`project_assets_use` 校验资料版本，只读已登记的 TXT、MD、CSV、JSON。团队按当前项目角色查有效文档或新版本。添加及团队导出需桌面文件选择，核对文档 ID、版本或取消 | library |
| 组织知识库 · 范围、文档、比较与提交记录 | `libraryScopes`、`libraryDocuments`、`libraryRead`、`libraryCompare`、`librarySubmissions` | 限当前账号获准的范围，`org_list_documents` 和 `org_fetch_document` 核验编号。对照同一范围同一页的两个文档摘录，不能据此声称已读全部版本 | library、library-identity |
| 组织知识库 · 上传、换版、导出 | `libraryUpload`、`libraryVersion`、`libraryExport` | `org_submit_document`、`org_new_document_version`、`org_download_document` 需桌面选文件或保存位置。显示范围与可见性，核提交号、版本、状态或取消 | library |
| 组织知识库 · 发布、归档与撤回 | `libraryPublish`、`libraryArchive`、`libraryWithdraw` | `org_publish_document` 从个人范围发往指定非个人范围，核对提交状态，待审不能报已发布。归档限本人个人资料，撤回限本人待审项，按回执判断 | library、library-identity |
| 录音转写页 · 查记录、启停、继续 | `meetingList`、`meetingStart`、`meetingPause`、`meetingResume`、`meetingStop` | 本机 `meetingRecorder` 核对录制 ID、输入源和状态。微信启动只打开录音页，桌面用户需选择并启动录音。再次查询活动录音确认实际状态 | meetings |
| 录音转写页 · 查转写、提取待办、纪要和文件 | `meetingRead`、`meetingTranscribe`、`meetingMinutes`、`meetingExport`、`meetingRename`、`meetingDelete` | 本机 `meeting_process`、纪要目标及 `meeting_export`。分段转写附时间戳供整理待办。生成纪要核对模型接收方与版本，导出需本机选位置。删除后重查列表 | meetings |
| 设置 · 全局个人记忆及偏好 | `memoryRecords`、`memoryCorrect`、`memoryForget`、`memoryConfig`、`memoryEnabled` | `memory_records_get`、`memory_record_save`、`memory_record_retire` 仅限本人全局记录，展示来源和修订。停用开关保留已有记录 | memory |
| 项目讨论 · 专家范围及记忆 | `memoryProjectExperts`、`memoryClearExpert`、`memoryExpertMode` | 本机 `project_conversation_snapshot` 与项目专家命令，团队走组织项目接口，变更限管理员。仅指定项目与专家，核对命令结果和参与模式 | memory |
| 模型设置与任务 · 测试、默认模型和用量 | `modelList`、`modelTest`、`modelDefault`、`sessionModel`、`sessionUsage` | `providers_list`、已保存模型测试、`agents_defaults_save`、`agent_set_model`、`agent_session_usage`。回报模型名、实际绑定和用量是否完整。添加凭据须桌面安全输入 | capabilities、session |
| 专家目录与任务 · 创建、删除、安装和绑定 | `expertList`、`expertCreate`、`expertInstall`、`expertDelete`、`sessionExpert` | `agents_save`、`agents_delete`、内置安装和 `agent_set_session_expert`。删除限本人自建，绑定复核定义和任务摘要，绑定不代表执行 | capabilities、session |
| 技能与插件 · 安装和启停 | `skillList`、`skillInstall`、`skillToggle`、`pluginList`、`sessionPlugin` | `skills_list`、`skills_toggle`、`plugins_action` 读取实际启用状态。组织托管技能受限，插件须先受信任，启停可能影响其他任务 | capabilities |
| 连接器 · 查询、启停、删除和授权 | `connectorList`、`connectorToggle`、`connectorDelete`、`sessionConnectorAuth` | 本人可编辑连接器通过 `mcp_list`、`mcp_toggle`、`mcp_delete` 复核名称、保存和热加载状态。授权经 `mcp_auth_trigger` 及原生浏览器，回报真实授权状态 | capabilities |
| 历史任务 · 永久删除 | `sessionDelete` | 仅空闲、未归档、未绑定项目的本人任务。桌面原有级联删除调用 `agent_delete_session`，侧边聊天和草稿一并删除，核对任务摘要已消失 | session |
| 通用设置 · 关闭行为与通知预览 | `devicePreferences`、`deviceTray`、`deviceNotificationPreview` | `desktop_preferences_get`、`desktop_preferences_save` 和通知预览保存后重读本机设置 | device |
| 安全设置 · 默认审批与电脑权限 | `deviceSecurity`、`devicePermission`、`deviceAccess` | `permission_mode_get`、`desktop_permission_mode_set` 核对修订及有效模式。仅询问或自动，完全访问须本人另行操作。`automation_request_computer_permissions` 后查控制状态，系统授权须桌面处理 | device |
| 通知设置 · 渠道与测试投递 | `deviceNotifyChannels`、`deviceNotifyToggle`、`deviceNotifyTest`、`deviceDesktopNotify` | `notify_channels_list`、`notify_channel_set_enabled`、`notify_channel_test` 绑定渠道及接收端版本。测试单独确认，投递失败照实返回，不展示 Webhook 与密钥 | device |
| 组织与微信 · 登录、扫码和解绑 | `deviceAccount`、`deviceSignIn`、`deviceWeixin`、`deviceBind`、`deviceDisconnect` | `org_session`、`weixin_status` 查询实际状态。登录需桌面输入。微信绑定、解绑只允许桌面助理发起，扫码和激活后重查。换号后原授权失效，不向旧渠道发送新账号资料 | device |
| 数据管理 · 备份、恢复、迁移 | `deviceBackup`、`deviceRestore`、`deviceData`、`deviceMigration` | `backup_export` 由本人选保存位置，取消单独回报。恢复与迁移仅打开桌面原生流程。选定具体备份后，桌面重新校验、确认覆盖及重启。`backup_acknowledge_ui` 只证明本次启动已接收界面数据。可查错误、延期归档和待核验数，不能据此证明指定备份已完整恢复 | device、backup-client |
| 关于 · 版本检查、下载和重启 | `deviceUpdate`、`deviceDownload`、`deviceInstall` | `app_update_check`、`app_update_download` 核对指定版本和下载字节。安装仅转桌面，由本人核对版本并重启，再查实际运行版本 | device |
| 其他设置和功能入口 · 打开指定页面 | `deviceSettings` | 只允许现有设置子页及专家、技能、插件、连接器、知识库、录音和自动化入口。回执只说明已请求打开，凭据由桌面安全输入，随后可重查相应目录和状态 | device |

### 第 07 节场景验收

1. **查 123 的进度。** 本轮从 `assistant_tasks` 选择唯一项目，`projectDetails` 区分同名项目和可见范围。已用两个同名项目验证只返回所选记录。
2. **用本轮 Excel 生成周报。** 建立或继续本人任务，按桌面勾选或微信编号确认；由本人任务处理附件，按任务和文件编号核对产物。附件选择、目标变化和授权拒绝有独立测试，未使用真实微信和模型完成整条业务链。
3. **周五下午自动生成。** `weeklyReport` 明确本机项目、时区、时间和每次取数范围。保存后核实计划编号与下次运行时间。跨入口、改项目、加入本轮附件和挪用确认发布均拒绝。未真实等待调度执行。
4. **先发给本人。** 计划默认不推送微信，不直接发团队。需要共享时，按独立交付版本另外验收与发布。微信消息是否实际收到、用户是否阅读，需单独核验。

### 部分接入与仍需产品界面处理

- **微信**可接收符合授权的查询与写入回执。实际投递受桌面在线、连接、激活与消息时限约束。涉及录音启动、文件选择、账号登录、浏览器授权、恢复迁移和安装重启，无法仅凭微信完成。旧确认不在新账号或重启后生效，需重新查询并明确下一步。不能把打开页面计作完成。
- **项目与任务**可定位批量分工、设备执行和提交本机文件的原生入口，仍需本人核对和执行。所有项目归档操作尚未逐一接入。任务级配置限获准的非组织会话。团队定时周报、任意外部取数和长期保存临时附件权限未接入。
- **资料和会议**的完整版本历史、多格式全文差异、原生输入设备细选及直接发布会议待办需从原流程办理。本机项目导出可在原资料页处理。
- **设置与数据**的新凭据、新连接器、新通知端点、完整技能与插件管理、所有快捷键和个性化配置、任意历史任务删除、备份成果选择以及恢复后匹配某一特定文件，仍需由桌面对应功能处理。重启后的状态需在当前身份下主动查询，未实现跨重启自动续办。

## 核对依据与待验

- 工具与宿主入口见 [助理注册和执行](../src-tauri/src/assistant.rs)、[集成工具目录](../src-tauri/src/harness/agent_runtime.rs)、[Office](../src-tauri/src/office_mcp.rs)、[微信](../src-tauri/src/weixin.rs)、[宿主命令](../src-tauri/src/lib.rs)及[设置导航](../src/components/SettingsPanel.tsx)。
- 项目和交办的自动化用例见 [项目查询](../src-tauri/src/assistant/project_query.rs)、[附件交接](../src-tauri/src/assistant/handoff.rs)、[桌面确认](../src/components/__tests__/AssistantHandoff.test.tsx)、[群聊](../src/components/__tests__/ProjectConversation.test.tsx)与[团队任务](../src/components/__tests__/ProjectTaskWorkflow.test.tsx)。服务端对应 `test/project-conversation.test.ts`、`test/project-document-analysis.test.ts`。
- 本清单按源码核对。仍需专用账号和设备实测微信收发、换号或撤权后的拒绝、模型降级、组织执行与审核发布。未逐项完成所有界面的端到端验收。
