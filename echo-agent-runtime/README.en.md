# Echo Agent Runtime

[中文](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/README.md) · [Documentation](https://fuyuxiang.github.io/echo-agent/en/) · [Changelog](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/CHANGELOG.en.md)

Echo Agent Runtime is a self-hosted Python agent. Chat in a terminal, connect your application or messaging platform through Gateway, or schedule recurring tasks. The workspace stores sessions, memory, and run history.

## Quickstart

Use a Python 3.11+ virtual environment and a model from OpenAI or a compatible service. Enter your credentials and model ID in the wizard and save the configuration. For this foreground run, choose **No** if asked to install or start a background service.

```bash
python -m pip install "echo-agent[openai]"
echo-agent setup --flow quickstart
echo-agent gateway
```

Open the [Playground](http://127.0.0.1:58123/playground) and send “Lin will summarize feedback by Wednesday. Jo will submit the proposal by Friday. Turn these notes into a two-row action table.” Check service status in the [Dashboard](http://127.0.0.1:58123/).

| Next step | Where to start |
| --- | --- |
| Attach a terminal to Gateway | Run `echo-agent cli` in a second terminal. See [Runtime modes](https://fuyuxiang.github.io/echo-agent/en/operations/runtime-modes/) |
| Choose another model | Replace `openai` with `anthropic`, `gemini`, or `bedrock`. See [Installation](https://fuyuxiang.github.io/echo-agent/en/getting-started/installation/) |
| Receive messages or schedule reports | [Channels](https://fuyuxiang.github.io/echo-agent/en/integrations/channels/) · [Scheduled jobs](https://fuyuxiang.github.io/echo-agent/en/guides/scheduled-jobs/) |
| Submit work, follow progress, and answer questions | [Dashboard board](https://fuyuxiang.github.io/echo-agent/en/guides/dashboard/) · [Gateway API](https://fuyuxiang.github.io/echo-agent/en/reference/gateway-api/) |
| Extend tools and skills | [Integrations](https://fuyuxiang.github.io/echo-agent/en/integrations/) · [Skill evolution](https://fuyuxiang.github.io/echo-agent/en/concepts/evolution-evaluation/) |

## Install from source

Run these commands in `echo-agent-runtime/`. You can download this directory on its own. It contains Runtime, Dashboard, bundled skills, configuration, and deployment templates. Git checkouts require Node.js and pnpm to build the frontend. Use Node.js 24 and the pnpm version pinned in `web/package.json`.

```bash
python3 -m venv .venv
source .venv/bin/activate
(cd web && pnpm install --frozen-lockfile && pnpm build)
python -m pip install ".[openai]"
python -m pip check
```

The `echo-agent-runtime-<version>.tar.gz` release archive includes `web/dist/`, so skip the frontend build after extraction. Python wheels and sdists also include Dashboard. Installing dependencies and downloading local models still require access to a package source or cache.

In Windows PowerShell, activate with `.\.venv\Scripts\Activate.ps1` and run frontend commands individually inside `web/`. On Linux, macOS, or WSL2, you can also install local sources with `bash scripts/install.sh --source .`. See `bash scripts/install.sh --help` for options.

After installation, run the `setup` and `gateway` steps from the quickstart. File checkpoints require Git 2.25+.

## Deployment and data

Copy `deploy/echo-agent.yaml.example` to `/srv/echo-agent/echo-agent.yaml`, restrict file access, set the model and separate API and admin tokens, and supply `OPENAI_API_KEY` to the service process. Run the following commands as the service user.

```bash
echo-agent config validate --config /srv/echo-agent/echo-agent.yaml
echo-agent gateway --config /srv/echo-agent/echo-agent.yaml --workspace /srv/echo-agent/workspace
```

After verifying the foreground service, stop it and register the same configuration and workspace using the [background service guide](https://fuyuxiang.github.io/echo-agent/en/operations/background-service/). For containers, see the [Compose template](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/deploy/README.en.md).

The default workspace is `~/.echo-agent/`. Keep production data separate from source files. Before upgrading, [back up the workspace](https://fuyuxiang.github.io/echo-agent/en/operations/backup-restore/), configuration, and external storage paths. Use `echo-agent doctor` to inspect the local environment and [troubleshooting](https://fuyuxiang.github.io/echo-agent/en/operations/troubleshooting/) to diagnose connection problems.

## Development and verification

Prepare the frontend as shown in the source installation steps and run the relevant checks.

```bash
python -m pip install -e ".[all,dev]"
ruff check .
python -m pytest tests/
(cd web && pnpm test --run)
```

Run `python -m pip install build` and `bash scripts/build.sh` to create a wheel, an sdist, and a standalone source archive in `dist/`. Use `bash scripts/build.sh --prebuilt-dashboard` to reuse a trusted frontend build. See the [release process](https://fuyuxiang.github.io/echo-agent/en/development/release-process/).

## License

Echo Agent Runtime is licensed under [AGPL-3.0-only](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/LICENSE). Third-party components retain their respective licenses. See [VENDOR.md](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/echo_agent/_vendor/fastembed/VENDOR.md) for FastEmbed provenance and patches. Rights previously granted under other licenses remain unchanged.
