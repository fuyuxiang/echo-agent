# CLI Command Reference

Use `echo-agent --help` to list Runtime commands and `echo-agent <command> --help` for the options in your installed version. Brackets (`[]`) mark optional arguments, `|` separates alternatives and uppercase placeholders stand for your own values.

## Global options

```text
echo-agent [--version] [-c CONFIG] [-w WORKSPACE] <command> ...
```

`-c/--config` and `-w/--workspace` can precede the main command or follow subcommands that support them.

## Commands

| Command | Purpose |
|---|---|
| `run` | Start the full agent in the foreground |
| `setup` | Run configuration flows or a specific setup section |
| `status` | Show configuration and runtime capability summary |
| `doctor` | Check the workspace and Runtime offline |
| `cost` | Show cost attribution and trends |
| `gateway` | Run the Gateway or manage its background service |
| `cli` | Connect an interactive terminal to the local Gateway |
| `dashboard build` | Build the Web Dashboard |
| `cron` | List, authorize, or revoke scheduled jobs |
| `eval` | Run an evaluation dataset |
| `plugin` | Inspect or toggle plugins |
| `evolution` | Manage skill evolution |
| `skill` | Review staged skills |
| `config` | Inspect, explain, validate, or document configuration |
| `checkpoint` | Inspect and restore workspace file checkpoints |
| `migrate` | Migrate USER memory ownership or import legacy memory shards |
| `deps` | Manage skill dependencies |
| `service` | Deprecated compatibility alias for Gateway service commands |

## run

```text
echo-agent run [-c CONFIG] [-w WORKSPACE] [--force]
```

Run one full Runtime per workspace. `--force` skips the workspace lock and can cause duplicate replies and concurrent writes. Use `echo-agent cli` to connect to an existing Gateway.

## setup

```text
echo-agent setup [SECTION] [-c CONFIG] [-w WORKSPACE]
                 [--lang en|zh|auto] [--flow quickstart|full] [--json]
```

- Omit `SECTION` to open the interactive menu. Run `echo-agent setup --help` for the available sections.
- `--flow` starts the quick or full workflow directly.
- `--json` applies to the `doctor` section and prints machine-readable output without ANSI formatting.

Each line below is a separate example.

```bash
echo-agent setup
echo-agent setup gateway --lang en
echo-agent setup --flow quickstart
echo-agent setup doctor --json
```

## status

```text
echo-agent status [-c CONFIG] [-w WORKSPACE] [--json]
```

Inspect configuration, Gateway and capability status. Use `--json` in scripts.

## doctor

```text
echo-agent doctor [-c CONFIG] [-w WORKSPACE] [--json]
```

Inspect storage, Harness, audit chain and telemetry in the selected workspace offline. Run `echo-agent setup doctor` for the setup wizard’s configuration checks.

## cost

```text
echo-agent cost [-c CONFIG] [-w WORKSPACE] [--days N] [--json]
```

The default for `--days` is `7`. The report covers total cost, budget status and a breakdown by model and channel.

## gateway

```text
# Foreground
echo-agent gateway [-c CONFIG] [-w WORKSPACE] [--host HOST] [--port PORT]

# Service management
echo-agent gateway install|uninstall|start|stop|restart|status|logs
                   [-c CONFIG] [-w WORKSPACE] [--system] [--force] [-f|--follow]
```

- Omit the action to run Gateway in the foreground.
- `--host` and `--port` override settings for this foreground run only.
- `--system` manages the system-level service on Linux.
- `--force` allows regeneration of an installed service file.
- `-f/--follow` follows service logs.

## cli

```text
echo-agent cli [--port PORT] [--token TOKEN] [--user USER]
               [-c CONFIG] [-w WORKSPACE] [--inline | --tui]
```

- The default `--inline` interface preserves native terminal scrollback.
- `--tui` selects the full-screen Textual interface and requires `echo-agent[tui]`.
- The client connects to loopback. Use SSH port forwarding for a remote Gateway.
- `--user` changes the session key from `cli:local` to `cli:<USER>`.
- With `gateway.port: 0` the client reads the runtime endpoint file in the workspace.
- Use `/reconnect` to recover the recorded turn status and display replies completed during a disconnect.

See [Terminal commands](tui-commands.md) for shortcuts and approvals.

## dashboard

```text
echo-agent dashboard build [--force]
```

Build the Dashboard. If a valid bundle exists, the command reuses it unless you supply `--force`.

## cron

```text
echo-agent cron list [-c CONFIG] [-w WORKSPACE]
echo-agent cron authorize JOB_ID [-y] [-c CONFIG] [-w WORKSPACE]
echo-agent cron revoke JOB_ID [-y] [-c CONFIG] [-w WORKSPACE]
```

Stop the resident service before `authorize` or `revoke`. These commands edit persisted scheduler state, which a running instance could overwrite. Use Dashboard or conversation commands while the service runs. `-y/--yes` skips confirmation.

## eval

```bash
echo-agent eval --offline
echo-agent eval --offline --benchmark-category compaction_boundary,memory_conflict
echo-agent eval -d /path/to/cases.yaml -t smoke -p 3 -o results.json
```

- `--offline` runs local fixtures without a model key. `--benchmark-category` accepts a comma-separated list of `compaction_boundary`, `memory_conflict`, `poisoning_redteam` and `crash_injection`.
- Use `-d/--dataset` for a YAML or JSON file or dataset directory. It defaults to `evaluation.dataset_path`. Filter cases with `-t/--tag`, choose concurrency with `-p/--parallel` (default 3) and set the report path with `-o/--output`. Use `-c` and `-w` for configuration and workspace. See [Testing and evaluation](../development/testing-evaluation.md).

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

`TARGET` is the candidate ID for `show-candidate` and `promote`, or the skill name for `rollback`.

## skill

```text
echo-agent skill list-staged [-c CONFIG] [-w WORKSPACE]
echo-agent skill approve CANDIDATE_ID [-c CONFIG] [-w WORKSPACE]
echo-agent skill reject CANDIDATE_ID [--reason TEXT] [-c CONFIG] [-w WORKSPACE]
```

`skill list-staged` shows candidates awaiting review. Installed skills appear in Dashboard.

## config

```text
echo-agent config dump [--format yaml|json] [-c CONFIG] [-w WORKSPACE]
echo-agent config explain DOTTED_KEY [-c CONFIG] [-w WORKSPACE]
echo-agent config validate [-c CONFIG] [-w WORKSPACE]
echo-agent config gen-docs [-c CONFIG] [-w WORKSPACE]
```

`dump` defaults to YAML. Use `echo-agent config explain gateway.port` to check where the port setting came from.

## checkpoint

```text
echo-agent checkpoint list [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent checkpoint show SHA [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent checkpoint restore SHA [-y] [--json] [-c CONFIG] [-w WORKSPACE]
echo-agent checkpoint prune [--json] [-c CONFIG] [-w WORKSPACE]
```

Checkpoints exclude the database, sessions, memory and logs. Restore changes workspace files and requires confirmation unless you supply `-y/--yes`.

## migrate

```text
echo-agent migrate run|rollback|status|memory-md
                   [--dry-run] [--adopt-empty] [-y]
                   [-c CONFIG] [-w WORKSPACE]
```

Migrate USER memory ownership or import legacy `MEMORY.*.md` files. SQLite schema migrations run automatically at initialization. See [Upgrade and data migration](../operations/upgrade-migrations.md). For `run`, `--adopt-empty` assigns USER memories with an empty scope to the owner key.

## deps

The CLI forwards remaining arguments to the dependency manager.

```text
echo-agent deps status [--json] [-w WORKSPACE]
echo-agent deps install FEATURE [-y] [--json] [-w WORKSPACE]
echo-agent deps refresh [-w WORKSPACE]
```

Run `echo-agent deps --help` to check available features and status options.

## Deprecated service alias

`service` retains Linux system-level behavior for older scripts. Use `echo-agent gateway <action>` in new scripts. The installed CLI warning gives the deprecation timeline.

## Exit codes

Success returns `0`. Argument parsing errors typically return `2`. Other errors return a nonzero value. Scripts can inspect standard error or use `--json` where available.
