# Upgrade and Data Migration

Read the [Changelog](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/CHANGELOG.md), check compatibility changes, and back up the workspace before upgrading. The commands below assume the default `~/.echo-agent` workspace and an installed user-level Gateway service. Use the actual paths for deployments with a custom `--workspace` or `--config`.

## Upgrade an installed package

Keep the extras you use. The example uses `openai`. Pause new requests and let active tasks finish before stopping the service.

```bash
echo-agent gateway stop
tar -czf "$HOME/echo-agent-backup-$(date +%Y%m%d).tar.gz" -C "$HOME" .echo-agent
python -m pip install --upgrade "echo-agent[openai]"
python -m pip check
echo-agent config validate
echo-agent gateway start
echo-agent gateway status
```

If no background service is installed, stop the foreground `echo-agent run` or `echo-agent gateway` process before upgrading, then restart it. Stop writes before backing up the SQLite database. See [backup and restore](backup-restore.en.md) for other methods.

SQLite schema migrations run automatically when `echo_agent/storage/sqlite.py` initializes the database connection. **`echo-agent migrate` does not migrate the database schema.** If startup fails, inspect the error log before deciding whether to restore the pre-upgrade backup.

When moving to a new machine or rebuilding the Runtime virtual environment, check any directory plugins you are keeping before starting Gateway. Plugins that use `pydantic-settings` need it installed separately. See [how to locate the service's Python environment and verify the plugin](../integrations/plugins/using-plugins.en.md#restore-directory-plugin-dependencies).

## What `migrate` does

The CLI `migrate` command handles USER memory ownership keys and imports legacy `MEMORY.*.md` shards:

| Command | Effect |
|---|---|
| `echo-agent migrate status` | Counts old `source_session` values matching `memory.principal_bindings` and optionally adoptable empty-scope USER entries; shows the latest memory backup |
| `echo-agent migrate run --dry-run` | Previews USER memory owner-key changes |
| `echo-agent migrate run` | After confirmation, backs up `user_memory.json` and changes matching owner keys |
| `echo-agent migrate run --adopt-empty` | Also adopts non-global USER entries with an empty scope; preview and verify the target owner first |
| `echo-agent migrate memory-md` | Imports facts from legacy `MEMORY.*.md` shards into memory storage |
| `echo-agent migrate rollback` | Restores the latest `user_memory.json.migbak-*` backup; **does not roll back SQLite schema** |

Run these commands only when a Changelog entry or an operations plan calls for memory ownership migration. `status` neither reports a database version nor lists pending SQL migrations.

## Roll back a release

`checkpoint restore` restores workspace file snapshots, excluding the database, sessions, memory, and logs. Downgrading the Python package does not reverse database changes. To restore pre-upgrade data:

1. Stop the Gateway or foreground process.
2. Keep a copy of the current data for diagnosis or another upgrade attempt.
3. Install the target older version and restore its matching full workspace backup.
4. Run `echo-agent config validate`, start the service, and inspect logs and critical features.

For full recovery steps, see [Backup and restore](backup-restore.md). Review the changelog for each release you cross.

## Checks for older workspaces

| Area | What to verify |
| --- | --- |
| Backups | Include consistent SQLite data, scheduler state, skills and disabled entries, memory, knowledge sources, artifacts, OAuth files, `.credential_key`, and storage outside the workspace. Restrict access to the backup |
| Dependencies | Check the [compatibility table](../reference/compatibility.md) for provider packages. Directory plugins may need separate dependencies |
| Scheduled jobs | Check interrupted runs and external effects before retrying. A manual trigger returns 404 for an unknown job and 409 for a state or capacity conflict. Preserve damaged files and restore from a known good backup |
| Native messages | Runtime deduplicates stable event IDs across restarts. Review platform replays from versions that used random IDs |
| MCP OAuth | Tokens are bound to the full resource URL. For legacy credentials or a changed URL, authorize again in an interactive terminal in the same workspace before restarting the service |
| Dashboard | Review saved and running values and `restart_required`. Start or restart a channel to apply its settings. Restart Runtime for other changes |
| Skill evaluation | Review inconclusive results and retained history. Older `evolution_trajectories` records may contain plaintext previews even after upgrading |

After restart, check `/api/v1/health` and `/api/v1/ready`, adjusting the API prefix as needed. Run a [tool task](deployment.md) and confirm the result, history, and delivery.
