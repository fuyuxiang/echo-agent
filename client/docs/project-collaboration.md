# 桌面项目协作与组织接口

## 入口和存储

| 入口 | 权威数据与写入路径 |
| --- | --- |
| 讨论 | 本机沿用 `project_chat.rs` 的项目 SQLite，团队沿用组织 `conversation`。两套草稿、引用、已读进度分别维护。 |
| 从讨论分工 | `project-assignment.ts` 校验候选人、资料、来源消息和依赖。个人提取通过 `project_conversation_plan_tasks` 复查选中的消息修订并使用配置的项目模型。团队使用 `POST /assignments/plan`，由组织服务按所选消息版本构建模型输入。模型不支持或结果无效时可人工编辑。用户确认前不创建任务。 |
| 任务与工作记录 | `projects-store.ts` 延续项目 JSON，`projectTaskRows` 按任务、会话、账号和共享映射合并历史会话。`projectTaskState` 结合执行、审核与依赖推导显示状态。团队任务状态以服务端快照为准。 |
| 执行 | 个人执行沿用原会话入口。团队执行沿用 `handleStartTeamWork` 的模型、配额、工作目录、本机授权、组织身份、`claimTask` 修订校验和会话绑定。提到某位专家或指定协作专家不会取得其工具权限。 |
| 文件 | 新项目副本在导入时计算 SHA-256。`project_assets_use` 在原有项目归属、路径、文件类型与大小校验后，按需核对 `expectedRevisions`。共享资料还要重新核对项目、文档 ID、处理状态和版本。旧文件无摘要时沿用原有校验。 |
| 审核与发布 | 本机关联提交文件或保存可核验的当轮执行成果副本，再记审核历史。新版团队确切绑定提交人、审核人、文件和版本。私密送审与团队发布分别确认。选用已共享资料时保留原有可见范围。 |
| 决定与定时工作 | 沿用项目决定与定时引擎。讨论、已完成任务可作为用户编辑的起点。只有已生效决定可作为项目依据。新建计划需保存，使用本机运行环境，不自动发布团队文件。 |

`conversation` 进入讨论，`overview` 与 `task` 进入任务并保留发起任务入口，`asset` 进入资料与成果，`activity` 打开活动面板。工作摘要收在讨论页。侧栏导航协议保留。预览、任务和成员共用右侧区域，窄窗使用抽屉。旧个人草稿仍用原键。团队执行草稿按本机项目、组织账号、共享项目分开，旧的未标注范围草稿不会自动带入团队。

`TaskItem` 新增的来源、分工、成员、期望交付、输入修订、依赖、交付、审核历史均可选。旧记录读取时保留原 ID、会话和归档状态，无需重写全部数据。个人工作备份仅投影允许导出的本机字段。组织执行、组织文档副本及账号映射不充当个人项目资料。

本机任务启动时，以已选消息、可读的关联任务和已生效的关联决定构建有长度限制的摘录。讨论、文件和检索数据没有指令权限。任务详情区分计划引用、已交给执行会话的项目文件和无法核对的版本。仅在本次附件准备和会话启动均成功后记录 `executionInputs`，它不表示模型读完了整个文件。团队执行使用本机附件的，保留本机标记，不把文件登记为共享文档。组织文档按文件族和版本跟踪，查看新版后可将其用于新任务。无法核对时不按文件名自动匹配。

## 对应服务与兼容规则

桌面端通过 `src-tauri/src/org.rs` 和 `org/project_workflow.rs` 的白名单调用同级 `echo-agent-server`。服务端的 `src/routes/projects.ts` 复用组织认证、成员角色、会话与事件记录。`src/projects` 下的 `assignments.ts`、`execution.ts`、`deliveries.ts` 分别处理分工、执行和文件。以下 URL 以 `/api/v1/projects/{projectId}` 为前缀。

新增迁移沿用服务器已有的迁移机制，仅在启动新版服务的数据库时执行。本次开发使用测试库，未对线上数据执行迁移。

| 迁移 | 内容 |
| --- | --- |
| `028_project_assignments.sql` | 批次回执、来源修订、工作项上下文和前置任务关系。旧工作项无须补造分工历史。 |
| `029_project_deliveries.sql` | 文件版本、审核结果、发布关系和请求回执。尚未发布的二进制文件保存在 `private/project-deliveries` 分区。 |
| `030_project_execution.sql` | 单次授权与执行占用记录。任务修订或成员角色变化时清理失效授权。 |

`GET /api/v1/projects/capabilities` 保留协议版本 6，项目快照同步返回能力标志。各能力独立判断。未声明 `assignmentBatches` 时可手动分工并按单项同步。旧服务的依赖及交付关联保留在发起设备。没有 `executionLeases` 时只能明确手动启动。没有 `reviewDocuments` 时旧流程涉及的共享文件对全体项目成员可见，界面提示共享范围。旧任务和旧会话继续按原 ID 打开。旧请求键若为 64 位十六进制字符串，发送前稳定映射为 UUID。群聊写入使用 `mentionIds`，读取同时兼容 `mentions` 和 `mentionIds`。旧版任务更新回执 `{updated:true}` 通过重新读取快照核对。

### 从讨论确认分工

1. `POST /assignments/plan` 接收 `sources: [{id,revision}]`。服务端复查消息、附件、可选成员、启用的专家、项目模型及上下文版本，返回 `{tasks,projectRevision}`。该操作不创建工作项，模型不可用时保留人工路径。
2. `POST /assignments` 接收 `{clientRequestId,mode,sources,tasks}`。`mode` 默认 `batch`，手动建单项用 `single`。每项携带 `id,title,description,acceptance,assigneeId,reviewerId,executor,sourceMessageIds,collaboratorIds,expertIds,dueAt,expectedOutputs,dependencyIds,inputResources`。文件使用 `{id,title,version}`。依赖使用批内项 ID 或已有共享任务 ID。服务端一次事务验证所有引用、角色、文件与无环依赖，返回 `{id,tasks:[{itemId,id}]}`。同一组消息修订对应一个分工批次，跨成员重复确认返回同一映射，内容冲突返回 409。
3. `PATCH /tasks/{id}/dependencies` 以 `expectedRevision` 替换 `dependencyIds` 和可选的 `inputResources`。仅能修改未启动或已阻塞且没有活跃运行的任务。`PATCH /tasks/{id}` 增补 `id,revision,status,assigneeId`，保留 `updated`。新分工通过版本化交付接口验收。
4. `GET /events?after={cursor}` 提供项目内变动游标、修订和未读状态。通知不传文件内容和私密意见。桌面端收到更高修订后刷新有权限的快照，并保留定期刷新与窗口恢复时的校准。

### 执行和恢复

`POST /tasks/{id}/grant` 接收 `clientRequestId,deviceId,expectedRevision`，返回 `id,deviceId,revision,expiresAt`。仅待开始的 Echo 任务负责人可以授权。`DELETE` 同一路径携带 `grantId` 取消授权。本机只保存本次同意对应的账号、项目、任务、执行模型和授权标识，不持久化服务令牌。其他设备读到远端授权也不能自动代为启动。

授权期为 24 小时。应用级队列仅在当前账号仍有授权时检查任务，无需保持项目页打开。应用关闭、离线时等待恢复。自动启动要求「询问」模式、实际可用的配置模型与配额，使用独立任务目录。工具仍走原生权限校验。前置任务必须全部验收、发布且对应文档版本已就绪。桌面仅准备显式引用及前置发布版，重新校验版本和项目副本摘要。任务版本变化、账号失效或执行结果不明确时不会反复启动。

`POST /tasks/{id}/claim` 核验 `expectedRevision,sessionId`，自动启动还需 `grantId,deviceId`。预占 120 秒，登记 `POST /runs` 后本轮占用最长 2 小时。并发请求按任务修订和会话排他。运行结束按运行 ID 释放占用，旧结果无法覆盖新的负责人或新一轮任务。长时间离线或超时后应核对现有会话再接手，服务端不会代替本机执行工具。

### 送审、退回与明确发布

- `POST /tasks/{id}/deliveries` 支持一个本机授权文件的 multipart 上传，或用 `documentId` 引用当前可读的既有团队文件。附带 `expectedRevision,clientRequestId,note`，返回 `{delivery,revision}`。相同内容的请求重复提交复用回执。已共享资料的原件不会因送审被隐藏。HTML 简报保留原文件，按文本扫描和索引，在桌面端按代码预览，下载返回附件。
- `GET /tasks/{id}/deliveries/{deliveryId}/file` 重新核对项目与参与人权限，以私密、禁缓存的二进制响应供预览或另存。默认只有提交人与指定审核人可读私密稿，未指定时由项目管理员审核。其他成员只能看到流转状态。
- `POST /tasks/{id}/deliveries/{deliveryId}/reviews` 按修订提交 `decision` 和 `note`。退回 `returned` 需说明原因。修订后再提交会生成下一版，旧版及意见保留给有权访问的参与人。验收 `accepted` 后仍需提交人或审核人确认发布。
- `POST /tasks/{id}/deliveries/{deliveryId}/publish` 将已审核版本加入项目资料，或复用已有文档。讨论系统消息引用任务、文件和原消息。入库尚未就绪、文档已经更新或权限变化时不作为前置输入。
- 每次审核及发布都需带 `clientRequestId,expectedRevision`。任务、文档或角色变化后需刷新，不应以普通任务状态更新绕过文件审核。

## 可重复验证

- 在服务端执行 `npm run build` 和 `node node_modules/vitest/vitest.mjs run test/projects.test.ts test/project-*.test.ts`。用例通过 Fastify 注入、临时 SQLite 和测试账号验证多成员分工、权限、资料、运行、审核与发布。结构化模型响应由测试桩提供。

- 两仓联合测试可用 `ECHO_TEST_SERVER_DIST=../echo-agent-server/dist node node_modules/vitest/vitest.mjs run scripts/project-server-contract.test.mjs`。先构建同级服务端，使用与其 SQLite 依赖匹配并支持加载 ESM 的 Node 版本。测试将 Tauri 调用映射到 Fastify 本地请求，使用真实桌面分工及执行授权逻辑，以启动回调验证接手。不会启动真人会话或调用模型。未配置该变量时跳过这一项。
- `pnpm build` 检查类型、文档预览依赖与生产包。
- `node node_modules/vitest/vitest.mjs run --maxWorkers=3 project Project Sidebar work-backup` 覆盖项目、侧栏、备份与关联逻辑。
- `cargo check --locked --manifest-path src-tauri/Cargo.toml` 检查原生模块。运行项目、组织与备份回归时，可先用 `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib --no-run` 编译。将输出中的测试程序路径赋给 `test_bin`，再运行以下命令，让测试使用临时目录，避免读取日常桌面配置。

  ```bash
  test_home="$(mktemp -d)" &&
    mkdir -p "$test_home/.echo-agent" &&
    HOME="$test_home" CFFIXED_USER_HOME="$test_home" ECHO_AGENT_HOME="$test_home/.echo-agent" \
      "$test_bin" --test-threads=1 project org:: backup::
  ```
- `node scripts/validate-project-workspace-ui.mjs`、`node scripts/validate-expert-project-ui.mjs`、`node scripts/validate-project-assignment-ui.mjs` 使用隔离的浏览器与 IPC 测试数据，覆盖个人项目和团队操作。可用 `CHROME_BIN` 指定安装的 Chrome。
- 原生项目和双账号测试的环境要求见 [测试说明](testing.md)。真实组织测试会修改专用测试项目，需要独立验收配置与授权的两个测试身份。浏览器场景不能证明真实组织服务、模型输出或多设备互斥执行成功。
