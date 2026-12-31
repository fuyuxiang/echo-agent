# EchoPilot 项目群协作 v1.2 验证记录

2026-12-31 · 桌面端和组织服务本地联调

[改造方案及 Figma 入口](echo-project-collaboration-plan.md) · [群聊与交付使用说明](project-collaboration.md) · [启用和回退](echo-rollout.md) · [macOS 分页与验签](macos-document-render.md)

桌面端从 `b5be6b9ea` 开始，纳入开工时已有的 13 份与本方案相关的草稿。组织服务从 `e85799c` 开始。下表中的提交分别位于两个仓库的本地 main 分支。本次未推送、部署或向线上群聊发送测试材料。桌面阅读功能仍需显式启用，组织服务需要先升级，具体开关见[启用和回退](echo-rollout.md)。

## 变更与验证

| 阶段与编号 | 主要提交 | 验证内容 |
| --- | --- | --- |
| 一 · 01 | 服务端 `24c932b` | 保存、可检索范围、图像阅读分开记录。未识别内容不产生虚假索引 |
| 一 · 02 | 服务端 `b42a14b`、`ff49fc7`、`e54c5ba`、`ffb8340` | 限定主模型。校验旧授权、排队恢复、过期、换接收端、能力验证和逐文件回执 |
| 一 · 03 | 桌面端 `dfbe53380`、`339611002`、`8e4ce19cc` | 共享核心固定到服务端 `ff49fc7`。逐项勾选、仅文字、未知与临时不可用、未读页和材料失效 |
| 一 · 04 | 桌面端 `4b8806c83`、`0660b5988`、`87c9e65f0` | 成组删除提及、撤销、中文相邻文字、截图和文件混贴、附件置顶、正文与引用位置 |
| 二 · 05 | 服务端 `2f37c33` | 在计数和分页前校验消息可见性，核对换人、撤回、搜索及翻页 |
| 二 · 06 | 服务端 `2b0af2b` | 独立副本、同名、重复请求、并发、撤回先后顺序和索引重试 |
| 二 · 07 | 桌面端 `174180fb4`、`29d02b06d`、`6d6293964`、`edc4c3d9e`、`345ce9a07` | 两处入口共用三页签。核对转存确认、权限变更、返回原消息、筛选和滚动位置 |
| 三 · 08 | 服务端 `27b2240`。桌面端 `1c657201d`、`081e8071c`、`7e0d5fe92`、`9613b24cb` | 原摘要与任务要求分开。只取本人直接被引用的附件，校验目录、权限与来源修订。取消保留草稿和焦点 |
| 三 · 09 | 服务端 `3639900`、`914b7e8`。桌面端 `a41cb9a37`、`81a8e98ff`、`6f6f521d5`、`0f47f911f`、`097d0f0f1`、`df19a7c45`、`358c3439d` | 接手回执丢失、恢复执行、单张进度卡、同名同大小文件被替换、私密送审、验收与独立发布 |
| 三 · 10 | 桌面端 `959ee5353`、`f9a81a850`、`7f45b1b97`、`7290e139d` | Apple Silicon 的 PDF 取页、PPTX 可见页、DOCX 分页与中文字体、隔离进程和缺少依赖时的降级 |
| 三 · 11 | 桌面端 `7e0d5fe92`、`d46ee7e4e` | 本轮授权的只读材料、指定页读取、主模型交付、重复读取和临时文件清理 |
| 三 · 12 | 服务端 `bba6268`。桌面端 `95dae9145`、`366082401`、`d0ec1ce91`、`e083413b3`、`a0534cd40`、`a4ba7ea1f` | 升级、备份恢复、跨版本联调、主题、成员邀请和上线手册 |

## 复测入口与结果

| 环境 | 结果与复测方法 |
| --- | --- |
| 桌面端 | `pnpm test` 通过 378 个文件、4,895 项。另有 3 个文件的 19 项依赖外部构建，已单独运行通过。`pnpm build` 成功，Vite 仍有大文件提醒 |
| 服务端与后台 | 服务端 `npm test -- --maxWorkers=2` 通过 621 项，后台 `npm --prefix web test` 通过 65 项，`npm run build:all` 成功 |
| 跨版本 | 使用不同提交的真实构建和临时数据库。经 Fastify 请求实际路由，模型网络层与 Tauri 桥使用替身。三版桌面端与三版服务端共九种组合，另验证 v33 备份恢复和 v36 旧授权不重放 |
| 界面 | 在桌面仓执行 `node scripts/validate-project-chat-files-ui.mjs`、`node scripts/validate-project-handoff-ui.mjs`、`node scripts/validate-project-assignment-ui.mjs` 和 `node scripts/validate-project-workspace-ui.mjs`。使用实际前端组件与受控项目数据，覆盖浅深色、窄窗、放大字号、键盘及弹窗。`node scripts/validate-enterprise-theme.mjs` 核对 288 个界面状态，溢出和对比度检查通过 |
| 原生宿主 | 在 src-tauri 运行 `cargo test --locked --lib -- --test-threads=4`，1,559 项通过，26 项按默认设置跳过。另运行 `cargo test --test document_reading`，19 项通过。重新打包后从只读挂载卷另跑 10 项渲染和沙箱检查，全部通过 |
| macOS WebKit | `node scripts/validate-project-handoff-webkit.mjs` 两次通过。1440 像素浅色与 420 像素深色验证双向删除提及、混合附件、三页签、交办取消不写入。使用隔离 WKWebView 和合成输入，不读取系统剪贴板 |
| 文档 | `node scripts/import-document-core.mjs --check`、`pnpm office:test` 和 `pnpm office:check` 通过。本机转换按 [macOS 手册](macos-document-render.md)单独验证。服务端运行 `node deploy/check-slide-render.mjs --docker --word`，11 项通过。真实容器调用 Impress、Writer，ClamAV 的 PING 响应用替身 |

### 单独复跑 19 项

下列变量指向各自检出的组织服务构建产物，需能从对应目录解析其 Node 依赖。桌面仓还需保留 `4197ec4e8` 和 `b5be6b9ea` 两版源码的 Git 对象。测试会创建并移除隔离数据库，不需要在线账号。

```sh
export ECHO_TEST_SERVER_DIST=/path/to/bba6268/dist
export ECHO_TEST_PRE_MAIN_ONLY_SERVER_DIST=/path/to/e85799c/dist
export ECHO_TEST_PRE_DOCUMENT_SERVER_DIST=/path/to/95d3620/dist
export ECHO_TEST_LEGACY_SERVER_DIST=/path/to/271747c/dist
pnpm exec vitest run scripts/project-document-compat.test.mjs \
  scripts/project-server-contract.test.mjs scripts/project-echo-upgrade.test.mjs --maxWorkers 1
```

## 对照第 16 节的验收样本

- **A1、A2、A11**　在 360、420、444、680、1280 和 1440 像素窗口按群聊 B 版核对消息顺序、批量附件、删除与撤销、无附件授权时的普通分享。交办弹窗在 360、420、1280 和 1440 像素窗口验证居中、保留群宽、草稿和焦点，最大字号 18。键盘、粘贴和输入法事件包含合成输入，真实 Finder 剪贴板和第三方中文输入法仍应在发行包人工复核。
- **A3**　合成 PNG 的字节、接收方、请求次数、纯文字与未知能力分支已核验。未对七型号截图调用线上主模型。
- **A4**　原两页《海风书屋募书简报》离线检查。仅文字读取能找到 250 册目标，未附图片。询问图表是否达标时，读取目标文字并选择第 2 页图表。整页检查选择两页，限定第 2 页时，受限任务工具只返回第 2 页文字与一张页图。第 1 页右侧四本书和第 2 页图内 285 册、REEF-863 可在页图核对。超出 35 册，完成率 114%。这是对本次渲染输出的核对，线上模型回复质量仍待验证。
- **A5**　真实格式样本覆盖 Word 表格、嵌图与强制分页、扫描和文本 PDF，13 个可见幻灯片只选前 12 页并提示遗漏。签名跨页覆盖请求规划，真实签名判断待实测。
- **A6–A10**　不同授权组合、失效引用、切换账号或项目、离线、目录重叠、转存并发、旧请求重试与送审隔离由界面、原生及服务契约分层验证。界面使用测试交付物核对预览、取消、确认送审、验收、发布、按来源回查。真实两台设备、两种角色和真实模型制作 Word、退回修改再发布仍需上线前演练。

### 整页版式的补充检查

首次输出时，Core Graphics 将较小的页面按原始尺寸居中，导致 960 × 540 的内容周围额外出现白边。修复后使用裁切框与旋转方向等比缩放，分别检查大小两种纸张、四种旋转方向以及非零起点。重新打包的应用渲染原募书 PPT 时两页均为 1600 × 900，四角保留原背景。完整渲染的第 2 页、单独取第 2 页和受限任务工具取得的第 2 页逐字节一致。

## 发布前核对

1. 组织服务按同级仓库 `echo-agent-server/docs/echo-project-deployment.md` 备份并验证可恢复性，停旧进程，应用 037–042 到库版本 42。保留独立知识库的业务依赖。核对主模型策略、群设置、项目能力、渲染健康检查及真实杀毒服务。
2. 桌面端本次使用 Apple Silicon 的本地临时签名调试 DMG，在挂载卷内运行。PDF 使用系统框架。PPTX、DOCX 分页需要另行安装指定的已签名 LibreOffice 26.8.0.0。正式签名、公证与 Gatekeeper 尚待发行验证。Intel Mac、Windows 的整页能力未开放，保留安全文本和允许的嵌图读取。
3. 经授权后再用测试组织和实际主模型逐一验证图文、仅文字和能力过期。核对真实材料的页数、遗漏提示和答复准确性。上线后如需关闭功能，遵循[回退说明](echo-rollout.md)，保留已形成的文档、任务及交付记录，不重放历史授权。
