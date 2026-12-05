# 依赖安全维护

## 锁文件与升级

使用 [README 的工具链](../README.md#从源码运行) 和仓库指定的包管理器。处理依赖告警时，先核对默认分支和告警指向的具体锁文件，再根据公告和上游修复确认受影响范围。

| 范围 | 维护位置 |
| --- | --- |
| TypeScript、Office Worker 和本地前端包 | [package.json](../package.json)、[pnpm-lock.yaml](../pnpm-lock.yaml)、[pnpm-workspace.yaml](../pnpm-workspace.yaml) |
| 桌面与 Agent Runtime | [桌面 Cargo.lock](../src-tauri/Cargo.lock)、[Agent Cargo.lock](../agent/Cargo.lock) |
| 原生验收、文档、恢复和其他独立 Rust workspace | [审计脚本](../scripts/audit-dependencies.py)维护锁文件清单。`pnpm test:security` 对照 Git 跟踪的所有 Rust 锁文件校验覆盖 |

优先使用兼容的上游修复。修改直接依赖或 override 后，用对应包管理器生成锁文件，分别对受影响的 Rust workspace 执行 `--locked` 编译，并验证真实调用方。跨主版本变更要核对导出、参数、错误、流结束和取消行为。更新 Tauri 时同时检查前端 API、CLI 和 Rust SDK 的版本线，并复核 Windows 安装模板及稳定性验收工程。

## 本地补丁

[third-party/rust](../third-party/rust/) 下的补丁目录保留许可证和来源说明。各自的 `SOURCE.json` 记录上游来源、公告及补丁摘要。修改补丁时一并核实 Cargo 的选择结果、补丁摘要和对应回归用例。只有上游修复通过调用方及平台验证后，才移除本地补丁和配置。DOCX 预览的来源、许可与验证见 [本地预览包](../third-party/docx-preview/README.md)。

## 安全审计与回归

```sh
pnpm install --frozen-lockfile
pnpm test:security
pnpm security:audit --output /tmp/echo-dependency-audit
```

`pnpm test:security` 检查依赖兼容性和锁文件覆盖。`pnpm security:audit` 使用 Python 3.11+ 联网查询依赖公告，可用 `npm` 或 `rust` 子命令限定生态。退出码 `0` 表示完成且未检出安全发现，`1` 表示检出需处理的安全问题，`2` 表示本次扫描未完成。Rust 报告分别记录安全发现、停止维护公告，以及经精确版本复核的不受影响条目。使用 [依赖安全 CI 作业](../.github/workflows/ci.yml) 对照审计证据。

依赖验证还包括受影响的测试、生产构建及启动检查。更改 SDK、原生依赖或随包资源时，按 [开发与验收](testing.md) 执行相关模块验证，并按 [桌面发行流程](desktop-release.md) 检查适用的安装包。
