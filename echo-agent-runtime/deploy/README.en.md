# Deploy Runtime with Docker Compose

[中文](README.md) · [Install the Python package directly](../README.en.md)

The [Compose file](compose.yaml) builds an image from the Runtime sources with Dashboard and the OpenAI provider extra. Prepare Docker, Compose, and a model service. Run the commands in `echo-agent-runtime/deploy/`.

## 1. Prepare the configuration

For a new installation, copy the [example](echo-agent.yaml.example). Back up an existing configuration before replacing it.

```bash
cp echo-agent.yaml.example echo-agent.yaml
```

- Replace both occurrences of `YOUR_MODEL_ID`. Set `api_base` for compatible endpoints as needed. Provide `OPENAI_API_KEY` in the Compose environment.
- Generate separate random tokens for `api_tokens` and `admin_tokens`. Adjust `allowed_users` for your callers.
- Set `gateway.host` to `0.0.0.0` inside the container. Compose publishes the port only on the host’s `127.0.0.1` by default.
- The configuration is mounted read-only. Grant read access to container UID 10001 and restrict other users’ access.

## 2. Start and verify

```bash
docker compose config --quiet
docker compose up --build -d
docker compose ps
curl --fail http://127.0.0.1:58123/api/v1/ready
```

Wait for startup and check that readiness returns HTTP 200. Open the [Playground](http://127.0.0.1:58123/playground) and send a message using an allowed identity and token to verify the model connection. If startup fails, inspect `docker compose logs -f echo-agent`.

## 3. Manage jobs and data

The template enables the scheduler and explicitly adds `web_fetch`, `skill_run`, and `cronjob` to the `coding` tool profile. Check the next run and unattended authorization, trigger a trial run, and verify delivery. Tool approval, explicit denies, and exclusive allowlists still apply.

| Data | Location |
| --- | --- |
| Configuration | `./echo-agent.yaml` on the host |
| Workspace | `echo-agent-data` volume mounted at `/data/workspace` |
| Model cache | `/home/echoagent/.echo-agent/models` inside the container. Mount this separately to retain it across replacements |

Stop writes before backing up the workspace, configuration, and external paths for an upgrade or migration. Check free space as the service user. Use `docker compose stop` to stop the service and `docker compose start` to resume. See the [deployment guide](https://fuyuxiang.github.io/echo-agent/en/operations/deployment/).
