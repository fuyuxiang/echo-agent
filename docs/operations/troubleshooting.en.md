# Troubleshooting

Run these checks in the virtual environment used by Runtime. Remove credentials, private paths and message contents before sharing output.

```bash
echo-agent --version
echo-agent config validate
echo-agent config explain gateway.port
echo-agent doctor
echo-agent status
```

## Installation and startup

| Symptom | First check |
| --- | --- |
| `echo-agent` is missing | Activate the original environment. Run `python -m pip show echo-agent` and `python -m echo_agent --version`. |
| The setup model test fails | Verify the service URL, credential source, model ID and network. `config validate` only checks local configuration. |
| Workspace locked or port in use | Check the foreground terminal or `echo-agent gateway status`. Attach with `echo-agent cli` or open [Playground](http://127.0.0.1:58123/playground) if Gateway is already running. |

If setup started a service, follow [Runtime modes](runtime-modes.md) to switch to a foreground process. Use `echo-agent gateway logs --follow` to follow service logs.

## Gateway will not start

- Check startup errors and service logs for port conflicts.
- Run `echo-agent config validate`. Check the selected file, `gateway.host` and `gateway.port`. The default address is `127.0.0.1:58123`.
- Binding to `0.0.0.0`, `::` or another non-loopback address requires `gateway.auth.api_tokens`.
- The installed service stores the workspace and configuration paths. If these or the Python environment change, confirm the paths, run `echo-agent gateway install --force` and restart the service.
- SQLite schema migrations run at initialization. `echo-agent migrate` handles memory data and cannot repair the database.

## Terminal connection fails

```bash
echo-agent gateway status
curl -v http://127.0.0.1:58123/api/v1/health
curl -H 'X-Echo-Agent-Token: your-token' http://127.0.0.1:58123/api/v1/capabilities
```

Check the process and port with the health endpoint. Test API authentication with `capabilities` and a valid token. If you changed `gateway.port` or used `--port`, update both URLs. The terminal client connects to a local Gateway. Check `--port`, `--token` and the active instance. For browser requests, inspect `gateway.auth.allowed_hosts`, `allowed_origins` and the Host and Origin forwarded by the proxy.

## Dashboard and channels

| Symptom | What to check |
| --- | --- |
| HTTP 401 or 403 | Match the API token to `gateway.auth.api_tokens`. Use `admin_tokens` for management. The five-failure lockout applies only to pairing verification. |
| Blank page | Check the health endpoint and browser console. Run `echo-agent dashboard build` for a source installation missing its frontend bundle. |
| No incoming messages | Check `echo-agent status`, credentials, `allow_from`, connection logs and subscriptions. |
| Duplicate messages | Check for extra instances. Compare source message IDs, turn state and platform redeliveries. |

## Model errors and timeouts

Stop any background instance using this workspace before starting the foreground command. Press `Ctrl+C` after debugging, then inspect costs.

```bash
ECHO_AGENT_OBSERVABILITY__LOG_LEVEL=DEBUG echo-agent run
echo-agent cost
```

Verify provider settings, credential source, network and server errors. Debug logs may contain sensitive data. Check environment overrides with `echo-agent config explain gateway.port`. The general YAML loader leaves `${VAR}` literal. Rule out authentication errors before changing provider timeouts.

## Memory or knowledge retrieval fails

Check the workspace, user and session. Paths such as `storage.memory_dir` and `knowledge.docs_dir` may differ from the [default layout](../reference/filesystem-layout.md). Review `memory.enabled`, retrieval limits and embedding availability. For FAISS, run `python -m pip install "echo-agent[vector]"` in the original environment. If vector search fails, check the logs for a fallback to keyword retrieval.

Stop writes and check database integrity using the actual database path.

```bash
sqlite3 -readonly "$HOME/.echo-agent/data/echo_agent.db" "PRAGMA integrity_check;"
```

Restore damaged data from a matching [full backup](backup-restore.md). File checkpoints exclude databases, sessions, memories and logs.

## Configuration changes have no effect

```bash
echo-agent config validate
echo-agent config explain gateway.port
echo-agent config dump
```

The loader looks for `echo-agent.yaml`, `echo-agent.yml`, `config.yaml` and `config.yml` in that order within each search directory. Select a file with `-c/--config`. Use double underscores between levels, as in `ECHO_AGENT_GATEWAY__PORT`. A single underscore stays within a field name. Reinstall and start the service after changing its configuration path.

## Tools and approvals

Check `tools.profile`, `tools.exec.host`, `permissions.approval` and `echo-agent deps status`. The `sandbox` backend copies the working directory but runs commands on the host. Use a container or remote backend when OS isolation is required. See [Execution backends](../guides/execution-backends.md) and [Tools and permissions](../guides/tools-permissions.md).

For pending approvals, respond through the terminal client and review `permissions.approval.mode` (`manual`, `smart` or `off`) and `unattended_policy`.

## Disk space and shutdown

Check usage in the actual workspace, database, log, spill, artifact and checkpoint directories. Apply your retention policy. `echo-agent checkpoint prune` only removes file snapshots. Schedule a maintenance window and back up the database before running `VACUUM`.

The background service has a 60-second shutdown window. `echo-agent gateway status` reports service state only. If shutdown fails, inspect service manager logs, the process and outstanding writes.

## Startup fails after an upgrade

Inspect `echo-agent gateway logs` and run `echo-agent config validate`. If the new version cannot open existing data, stop the service and restore a compatible [pre-upgrade backup](backup-restore.md).

## Getting help

Search [existing issues](https://github.com/fuyuxiang/echo-agent/issues). Include your version, operating system, minimal reproduction steps and redacted excerpts of configuration and logs.
