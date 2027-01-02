# 在 Echo 和任务会话中使用 GenUI

在 Echo 主对话或新任务的第一条消息里，直接描述希望操作的数据、控件和结果。支持工具调用的模型会按需选择 `render_ui`，也可从技能目录选用“交互式界面”。日常问答可以继续使用纯文字。Echo 接到交办指令后，生成的组件归实际执行任务的会话所有。

## 使用和数据范围

- 在卡片内操作、筛选、排序或计算，状态保存在本机会话目录。重置会恢复模型给出的初始值，重新加载会读取最近保存的值。打开工作区或全屏可以放大查看。
- “引用当前参数”把可分享状态加入输入区。“引用并修改”还会附上源内容。检查引用再发送即可继续讨论或生成新版本。旧版本保留在原回答中。组件提出的追问必须先由用户添加到引用并发送。
- 导出 HTML 会把组件和当前状态写到用户选择的文件。离线文件自带渲染器，浏览器打开后可以继续操作。离线更改只在该页有效。导出和项目保存可能包含仅在组件内部使用的数据，分享前请确认内容适合接收者。
- 微信和纯文本历史使用文字回答或摘要。项目会话读取和保存时沿用原生组织授权，任务备份包含组件和状态。已删除、不可访问或无法运行的组件会显示文字提示。

## 开发约定

工具参数和组件白名单由 [运行时模块](../agent/crates/echo-agent-runtime/src/session/genui.rs) 定义。模型使用说明见 [echo-genui](../src-tauri/resources/desktop-capabilities/skills/echo-genui/SKILL.md)。已有任务与项目列表的桌面直答使用授权查询返回的行生成表格，未向模型开放额外查询权限。

`declarative` 使用注册的 React 控件。数据引用为 `$key`，表达式为运算符数组，值不会被当作脚本执行。输入控件应给出稳定的 key 与 initialState。表格行使用字段相同的对象，图表行使用 label 和 value。

`sandbox` 使用 Worker 中的 QuickJS 和虚拟 DOM。脚本可使用原生事件、基本定时器、SVG、基础 Canvas 2D 和 `window.echo`。渲染器仅向无脚本的隔离帧投影允许的节点和绘制指令。脚本无法直接使用网络、Tauri、浏览器存储、外部资源、系统命令或真实浏览器布局测量。需要浏览器完整 API 的网页不适用。交互状态通过 `echo.setWidgetState({modelContent, privateContent})` 保存，引用时只选取可分享部分。

单个组件上限 512 KiB，状态上限 32 KiB，单会话组件文件上限 16 MiB。调用结果仅携带带版本的回执。读取按会话和回执精确匹配，状态保存核对 stateVersion，修改已有组件核对 baseWidgetId 与 baseRevision。组件随会话接续、回溯和备份处理。

## 沙箱构建

开发环境、桌面生产包和离线 HTML 共用 [同一个 DOM 构建入口](../scripts/genui-offline.ts)。构建时从 LinkeDOM 的 ESM 入口打包，生成的程序作为文本送入 QuickJS。请勿直接引用 `linkedom/worker`，它内嵌的依赖不会随项目锁文件更新。已导出的独立 HTML 需要重新导出才能使用更新后的程序。

LinkeDOM 0.18.15 仍依赖 htmlparser2 10。项目通过 pnpm 覆盖该依赖，使用 htmlparser2 11 和 domutils 4.2。升级 LinkeDOM 时，用 `pnpm why domutils` 同时核对解析器与选择器的实际依赖，确认上游已支持修复版本后再移除覆盖。构建还会检查 esbuild 的实际输入，拒绝预打包的 Worker 和低于 4.1.0 的 domutils。

## 验证

- `pnpm exec vitest run src/components/genui` 检查实时消息、回放、两个会话入口、引用与降级。
- `pnpm exec vitest run scripts/genui-bundle.test.mjs` 比较应用和离线 Worker 使用的 DOM 程序，并用 QuickJS 验证解析与选择器。
- 先启动本地 Vite 服务，再运行 `pnpm test:genui`。默认使用 127.0.0.1 的 1420 端口，可用 GENUI_TEST_ORIGIN 指向其他本地端口，GENUI_CHROMIUM 指向本机 Chromium。浏览器测试使用模拟的原生状态存储。
- `pnpm test:runtime-smoke` 包含使用隔离目录和回环模拟模型的首轮调用测试。桌面库测试中的 `genui_backup_roundtrip_checks_receipt_and_mutable_state` 检查备份与恢复。
