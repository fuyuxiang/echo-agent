# CLI 命令参考

运行 `echo-agent --help` 查看 Runtime 命令列表，用 `echo-agent <command> --help` 查询已安装版本的参数。下文中 `[]` 表示可选项，`|` 分隔互斥选择，大写占位符需换成实际值。

## 全局用法

```text
echo-agent [--version] [-c CONFIG] [-w WORKSPACE] <command> ...
```

`-c/--config` 与 `-w/--workspace` 既可放在主命令前，也可放在支持它们的子命令后。

## 命令总览

| 命令 | 用途 |
|---|---|
| `run` | 前台启动完整 Agent |
| `setup` | 运行配置向导或单独配置一个区段 |
| `status` | 查看配置与运行能力摘要 |
| `doctor` | 离线检查工作区和 Runtime |
| `cost` | 查看成本归因与趋势 |
| `gateway` | 前台运行网关或管理后台服务 |
| `cli` | 连接本机网关的交互终端 |
| `dashboard build` | 构建完整 Web Dashboard |
| `cron` | 查看、授权或撤销定时任务 |
| `eval` | 运行评估数据集 |
| `plugin` | 管理插件 |
| `evolution` | 管理技能进化 |
| `skill` | 审批暂存技能 |
| `config` | 查看、解释、校验配置或生成文档 |
| `checkpoint` | 查看和恢复文件检查点 |
| `migrate` | 迁移 USER 记忆归属或导入旧记忆文件 |
| `deps` | 管理技能依赖 |
| `service` | 已弃用的 `gateway` 兼容别名 |

## run

```text
echo-agent run [-c CONFIG] [-w WORKSPACE] [--force]
```

同一工作区运行一个完整 Runtime。`--force` 会跳过工作区锁，可能造成重复回复和并发写入。连接已有 Gateway 时使用 `echo-agent cli`。

## setup

```text
echo-agent setup [SECTION] [-c CONFIG] [-w WORKSPACE]
                 [--lang en|zh|auto] [--flow quickstart|full] [--json]
```

- 省略 `SECTION` 时显示交互菜单；可用区段以 `echo-agent setup --help` 的实时列表为准。
- `--flow` 跳过菜单直接执行快速或完整流程。
- `--json` 仅用于 `doctor` 区段，输出无 ANSI 的机器可读结果。

下列命令分别演示不同用法，按需选择一条运行。

```bash
echo-agent setup
echo-agent setup gateway --lang zh
echo-agent setup --flow quickstart
echo-agent setup doctor --json
```

## status

```text
echo-agent status [-c CONFIG] [-w WORKSPACE] [--json]
```

展示当前配置、网关与关键能力状态。脚本可读取 `--json` 输出。

## doctor

```text
echo-agent doctor [-c CONFIG] [-w WORKSPACE] [--json]
```

离线检查选定工作区的存储、Harness、审计链和遥测等状态。检查安装向导中的配置项时，用 `echo-agent setup doctor`。

## cost

```text
echo-agent cost [-c CONFIG] [-w WORKSPACE] [--days N] [--json]
```

`--days` 默认 `7`。报告包含总成本、预算状态及模型和通道的费用明细。

## gateway

```text
# 前台运行
echo-agent gateway [-c CONFIG] [-w WORKSPACE] [--host HOST] [--port PORT]

# 后台服务生命周期
echo-agent gateway install|uninstall|start|stop|restart|status|logs
                   [-c CONFIG] [-w WORKSPACE] [--system] [--force] [-f|--follow]
```

- 省略 action 时只前台启动 Gateway，不会单独构造另一套 Agent。
- `--host`、`--port` 只覆盖本次前台运行。
- `--system` 在 Linux 上管理系统级而非用户级服务。
- `--force` 允许重新生成已安装的服务文件。
- `-f/--follow` 用于持续跟随日志。

## cli

```text
echo-agent cli [--port PORT] [--token TOKEN] [--user USER]
               [-c CONFIG] [-w WORKSPACE] [--inline | --tui]
```

- 默认使用保留原生终端 scrollback 的 `--inline` 界面。
- `--tui` 使用全屏 Textual 界面，需要安装 `echo-agent[tui]`。
- 客户端固定连接 loopback；远程使用应先建立 SSH 端口转发。
- 默认会话键为 `cli:local`，`--user` 会把它改为 `cli:<USER>`。
- 配置动态端口 `gateway.port: 0` 时，客户端会读取 workspace 中的运行时端点文件。
- 断线后可用 `/reconnect`；客户端会恢复权威 turn 状态，并补显示断线期间完成的回复。

交互命令、快捷键与审批操作见 [终端交互命令](tui-commands.md)。

## dashboard

```text
echo-agent dashboard build [--force]
```

构建 Dashboard。已有有效产物时会复用，`--force` 强制重建。

## cron

```text
echo-agent cron list [-c CONFIG] [-w WORKSPACE]
echo-agent cron authorize JOB_ID [-y] [-c CONFIG] [-w WORKSPACE]
echo-agent cron revoke JOB_ID [-y] [-c CONFIG] [-w WORKSPACE]
```

`authorize` / `revoke` 直接修改 scheduler 持久化文件，要求常驻实例停止，否则内存中的旧状态可能覆盖离线修改。服务运行期间请改用 Dashboard 或对话命令。`-y/--yes` 跳过确认。

## eval

```bash
echo-agent eval --offline
echo-agent eval --offline --benchmark-category compaction_boundary,memory_conflict
echo-agent eval -d /path/to/cases.yaml -t smoke -p 3 -o results.json
```

- `--offline` 使用本地固定用例，无需模型密钥。`--benchmark-category` 接受逗号分隔的 `compaction_boundary`、`memory_conflict`、`poisoning_redteam` 和 `crash_injection`。
- 数据集评测用 `-d/--dataset` 指定 YAML、JSON 文件或目录，缺省时使用 `evaluation.dataset_path`。`-t/--tag` 筛选用例，`-p/--parallel` 设置并发数（默认 3），`-o/--output` 指定输出路径。`-c` 和 `-w` 选择配置与工作区。详见[测试与评估](../development/testing-evaluation.md)。

## plugin

```text
echo-agent plugin list|check [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent plugin info|enable|disable NAME [--json] [-c CONFIG] [-w WORKSPACE]
```

## evolution

```text
echo-agent evolution status|run|list-candidates|show-candidate|promote|rollback|init-dataset
                     [TARGET] [--status STATUS] [-c CONFIG] [-w WORKSPACE]
```

`TARGET` 在 `show-candidate` / `promote` 中是 candidate id，在 `rollback` 中是技能名。

## skill

```text
echo-agent skill list-staged [-c CONFIG] [-w WORKSPACE]
echo-agent skill approve CANDIDATE_ID [-c CONFIG] [-w WORKSPACE]
echo-agent skill reject CANDIDATE_ID [--reason TEXT] [-c CONFIG] [-w WORKSPACE]
```

`skill list-staged` 列出待审核候选，已安装技能可在 Dashboard 查看。

## config

```text
echo-agent config dump [--format yaml|json] [-c CONFIG] [-w WORKSPACE]
echo-agent config explain DOTTED_KEY [-c CONFIG] [-w WORKSPACE]
echo-agent config validate [-c CONFIG] [-w WORKSPACE]
echo-agent config gen-docs [-c CONFIG] [-w WORKSPACE]
```

`dump` 默认输出 YAML。用 `explain gateway.port` 检查端口配置来源。

## checkpoint

```text
echo-agent checkpoint list [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent checkpoint show SHA [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent checkpoint restore SHA [-y] [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent checkpoint prune [--json] [-c CONFIG] [-w WORKSPACE]
```

检查点不包含数据库、会话、记忆和日志。恢复操作会改写工作区文件。省略 `-y/--yes` 时需要确认。

## migrate

```text
echo-agent migrate run|rollback|status|memory-md
                   [--dry-run] [--adopt-empty] [-y]
                   [-c CONFIG] [-w WORKSPACE]
```

`migrate` 迁移 USER 记忆归属或导入旧版 `MEMORY.*.md` 文件，SQLite 表结构在初始化时自动迁移。详见[升级与数据迁移](../operations/upgrade-migrations.md)。`--adopt-empty` 仅影响 `run`：把空 scope 的 USER 记忆收编到 owner key。

## deps

`deps` 的剩余参数会原样交给依赖管理器：

```text
echo-agent deps status [--json] [-w WORKSPACE]
echo-agent deps install FEATURE [-y] [--json] [-w WORKSPACE]
echo-agent deps refresh [-w WORKSPACE]
```

具体 feature 与状态以 `echo-agent deps --help` 为准。

## service（已弃用）

旧版 Linux 系统级服务脚本可使用 `service` 兼容命令。新脚本使用 `echo-agent gateway <action>`，弃用时间见已安装版本的命令行警告。

## 退出码

命令成功返回 `0`，参数解析错误通常返回 `2`，其他失败返回非零值。自动化脚本可以读取标准错误或命令提供的 `--json` 输出。
