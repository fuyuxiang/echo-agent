# Deployment

The standalone `echo-agent-runtime/` project includes complete Dashboard sources in `web/`, bundled skills and `deploy/` templates. Pure sources require a frontend build; official Runtime archives and Python packages include prebuilt assets. See the [Runtime README](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/README.en.md).

Echo Agent can run in the foreground or as a registered Gateway service. The default workspace is `~/.echo-agent`; use `echo-agent config dump` to inspect the effective paths.

## Choose a deployment

| Goal | Method | Verification |
| --- | --- | --- |
| Try Runtime on this computer | [Quickstart](../getting-started/quickstart.md) | Send a message in the Playground |
| Keep it running under systemd or launchd | [Background service](background-service.md) | Check `echo-agent gateway status` and the logs |
| Build and run a container | [Docker Compose template](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/deploy/README.en.md) | Check `docker compose ps` and the readiness endpoint |
| Deploy on a server without a GUI | Follow the walkthrough below | Verify a read-only tool call |

## Docker Compose

The template builds the Dashboard and Runtime from source. Its published port is bound to host loopback. Set separate API and admin tokens before starting. Mount project directories explicitly if tasks need them.

## Reverse proxy

For HTTPS or domain access, follow the [Gateway reverse proxy](../integrations/gateway/reverse-proxy.en.md) examples. Preserve the original Host and authentication headers and support WebSocket upgrades. The default health path is `/api/v1/health`.

## Multiple instances

Use a separate configuration, workspace, listen port, and service identity for each instance. Do not have multiple Agent processes write the same SQLite database or memory files. This is not a shared-database load-balancing configuration.

```bash
echo-agent gateway --config /srv/agent-a/echo-agent.yaml --workspace /srv/agent-a
echo-agent gateway --config /srv/agent-b/echo-agent.yaml --workspace /srv/agent-b
```

Set different `gateway.port` values in the two files, and plan credentials, backups, and process management separately.

## Headless server deployment and first tool task

Use a test workspace and a Python 3.11+ wheel. Replace the sample wheel path, model ID, and tokens with your own. Provide the model key through the service environment.

```bash
python3.11 -m venv /srv/echo-agent/venv
/srv/echo-agent/venv/bin/python -m pip install '/absolute/path/echo_agent-0.3.8-py3-none-any.whl[openai]'
/srv/echo-agent/venv/bin/python -m pip check
mkdir -p /srv/echo-agent/workspace
```

Save the following as `/srv/echo-agent/echo-agent.yaml` and restrict access to the service user (mode `0600`).

```yaml
workspace: /srv/echo-agent/workspace
security:
  profile: daemon
models:
  default_model: YOUR_MODEL_ID
  providers:
    - name: openai
      api_key_env: OPENAI_API_KEY
      models: [YOUR_MODEL_ID]
      # For compatible services include the API prefix, e.g. http://127.0.0.1:8000/v1
      # api_base: http://127.0.0.1:8000/v1
gateway:
  host: 127.0.0.1
  port: 58123
  auth:
    mode: allowlist
    api_tokens: [REPLACE_WITH_RANDOM_API_TOKEN]
    admin_tokens: [REPLACE_WITH_DIFFERENT_RANDOM_ADMIN_TOKEN]
    allowed_users: ["api:operator", "cli:local", "ws:local"]
# This example only needs a read-only file tool.
tools:
  profile: coding
  restrict_to_workspace: true
```

Set `OPENAI_API_KEY` in the process environment, then validate the configuration and start Gateway.

```bash
/srv/echo-agent/venv/bin/echo-agent config validate --config /srv/echo-agent/echo-agent.yaml
/srv/echo-agent/venv/bin/echo-agent gateway --config /srv/echo-agent/echo-agent.yaml --workspace /srv/echo-agent/workspace
```

In a second terminal on the server, set `ECHO_API_TOKEN` to the API token, then run

```bash
curl --fail http://127.0.0.1:58123/api/v1/health
curl --fail http://127.0.0.1:58123/api/v1/ready
curl --fail-with-body http://127.0.0.1:58123/api/v1/message \
  -H "Authorization: Bearer $ECHO_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: first-tool-task-001' \
  --data '{"platform":"api","user_id":"operator","chat_id":"operator","text":"Call list_dir on the workspace and summarize the result.","wait":true,"timeout_seconds":120}'
```

Check the response for `status: completed` and inspect the `list_dir` tool record. `health` checks service availability. `ready` checks local dependencies and configuration. The tool task also tests the model connection. Use the same idempotency key only for retries with identical content.

For interactive approvals and clarification, use [the terminal client](runtime-modes.md) in the authorized session. For downloadable results, see [artifact tools](../reference/tools.md). The HTTP response includes tool deliveries in `reply.tool_deliveries` and the final answer in `reply.text`.

Stop the foreground process before installing the [background service](background-service.md). Configure the service user’s environment separately from the SSH shell. After starting the service, repeat the checks above with a fresh task key.

## Validate skill execution and web access

`deploy/echo-agent.yaml.example` uses `security.profile: daemon`, `tools.profile: coding`,
and explicit `also_allow: [web_fetch, skill_run, cronjob]`. Coding alone excludes web and execution tools.
These additions retain execution and dependency-install approval and do not enable a general shell.
A nonempty `tools.allow` is exclusive: add required names there; `also_allow` cannot extend it.
Explicit `deny` takes priority. `tools.web.enabled` controls construction, and
`execution.network_policy: deny` still blocks native web tools.

Run `echo-agent status --json` for the policy reasons for `skill_run`, `web_fetch`, and `web_search`.
Native search still requires a Brave/Tavily/SerpAPI key or a SearXNG base URL. Approved web-search and deep-research scripts share text search through
360 (Chinese first), Bing RSS, then DDGS. News and images use DDGS only. External endpoints can time out,
challenge clients, or change markup; verify original links and article content before using results.

An empty user `data/skills` does not mean bundled skills are absent. Read the actual Linked files using
`skill_view(name="web-search", file_path="scripts/web_search.py")` and execute using `skill_run`.
Paths are relative to the skill root, which can be outside the workspace. Viewing a skill never installs
packages.

### Upgrade model caches

Both Embedder and Reranker expand `~` once at initialization and pin relative paths to the initial cwd.
An empty path retains library defaults. Under systemd, home expansion follows the service user;
prefer an absolute writable cache path. Upgrades do not move or delete existing models automatically.

For a cache under a literal `~/.echo-agent/models/fastembed` directory inside the workspace, stop the
specific instance, record the old path, and back up its configuration. Set the correct absolute path.
Only if the destination is absent, move the whole cache there, preserving its contents and permissions.
If it already exists, stop and compare manually; never overwrite it or redownload the entire model.
Restart and check model-loading logs. To roll back, stop the instance, move the directory back to the
recorded location, and restore the configuration backup.

### Package acceptance

Build with the full Dashboard. CI validates editable base, direct wheel `[skills]`, and sdist-rebuilt
wheel `[all]` installs outside the checkout. Each uses an empty user skill directory, reads the three
bundled skills, executes `print(6 * 7)`, and checks policy restrictions. Run
`scripts/validate-installed-skills.py` with the installed Python and `-I`.
`scripts/validate-server-process.py` also drives Gateway tools through a local controlled model,
saving results, model tool records, and SQLite quick_check evidence. Deterministic tests need no public
network or production credentials.

## Related documentation

- [Gateway authentication](../integrations/gateway/authentication.en.md)
- [Backup and restore](backup-restore.en.md)
- [Security hardening](security-hardening.en.md)
