# Echo Agent Runtime changelog

[中文](CHANGELOG.md)

This file records user-visible changes to Echo Agent Runtime. It follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- The `echo-agent-runtime/` directory contains the server, Dashboard, built-in skills, tests and component scripts for standalone download and deployment. The Python package name, import paths and CLI remain compatible.
- Source installation accepts local directories and extracted archives without Git. Remote installs use a sparse checkout of Runtime and prepare and verify the Dashboard.
- Release builds produce a wheel, an sdist with the complete frontend source and a standalone Runtime archive with a prebuilt Dashboard. CI covers builds outside the repository, archive installation and a live Gateway check.
- Gateway persists turn state. Attached clients can query `/status [event_id]` for `running`, `waiting_approval`, `waiting_clarification`, `completed`, `incomplete`, `failed` and `interrupted`. Clients consult these records first when recovering replies and final states after reconnecting.
- TUI `/save` supports `--format md|txt|json`. JSON includes local turns, hidden tool activity and status events. Credential fields and command-line secret arguments are redacted recursively.
- Gateway HTTP, WebSocket and Webhook requests support bounded idempotency records. Retries with the same scope, key and content reuse the original event and response. Changing the content causes a conflict. See [Idempotent retries](https://fuyuxiang.github.io/echo-agent/en/reference/gateway-api/#idempotent-retries) for `Idempotency-Key`, `X-Idempotency-Key`, scope, retention and storage failures.
- The Dashboard build checks initial bundle size and individual chunks to keep deferred routes out of the initial download.

### Changed

- Use `echo_agent.tools` for Python tool extensions. Existing plugins can continue importing from the compatibility module `echo_agent.agent.tools.base`.
- **Security and compatibility.** A2A tasks, running workers and sessions are isolated by the principal derived from the authenticated token. Different principals can reuse a custom task ID. Integrations that accessed or cancelled tasks across tokens must use the originating principal.
- The A2A capacity limit counts workers until they actually finish, including workers that ignore cancellation or outlive their expired task records.
- A2A documentation distinguishes the inbound service from outbound delegation through the Python `A2AClient`. The client does not use `net_guard` and is unavailable as a model-callable delegation tool.
- The deprecated `echo-agent service` alias is scheduled for removal in **v0.5.0**. Migrate scripts to `echo-agent gateway <action>`.
- All 12 Dashboard pages load by route. Initial JavaScript fell from 871 KiB to about 345 KiB, or 109 KiB compressed with gzip.
- Minimal installations now include `rich>=13.5` for CLI markup escaping. Previously `rich` arrived through `textual` with the `[tui]` extra. Version 13.5 of `rich.markup.escape` handles trailing backslashes in diffs, including macros, shell continuations and Windows paths.

### Fixed

- Weixin scheduled delivery recovers after losing conversation context. Runtime saves and backs up tokens atomically, displays recovery actions and resumes from the saved report and confirmed parts after a new message. Unknown outcomes still require verification.
- Runtime receipts track scheduled delivery, pending recovery, retries and optional report history reconciliation. Dashboard shows failure reasons, recovery guidance and authenticated downloads of saved reports.
- Checkpoints exclude large files, Runtime data and the snapshot repository before staging. This prevents recursive growth and excess disk use. Snapshots are skipped when space is low and staging no longer starts background Git garbage collection.
- Weixin accepts valid text and media receipts containing only `message_id`. Explicit error codes still indicate failure. Atomic token and polling-cursor updates preserve the last complete state on write failure.
- The `coding` tool profile and deployment templates include `cronjob`. Approvals, per-job authorization, public access restrictions and explicit denials still apply. `doctor` checks the actual data filesystem. Critical disk pressure now fails `/ready` even if SQLite remains connected.
- Queued live-log refreshes no longer overwrite newer searches, filters or historical pages. Refreshes merge while requests run, stop when disabled and resume with current data. Historical pages indicate paused updates. Search and page controls show busy state during requests and debouncing.
- **Security.** Updated Dashboard Vite, Vitest and affected transitive dependencies. Removed the old Vitest dependency on tinypool, shared version constraints across pnpm 10 and 11, added CI dependency audits and made constraint changes trigger source Dashboard rebuilds.
- Opening the logs page and immediately changing pages no longer returns to page one. Debounced searches update the query and pagination together.
- Initial setup preserves the enabled-by-default skill setting when the original YAML omits `skills`.
- Public Gateway setup configures both `allowed_hosts` and Dashboard `allowed_origins`. Normalizing origin case, default ports and trailing slashes fixes browser and WebView failures on WebSocket connections and channel controls.
- Inline CLI animations use prompt-toolkit incremental rendering instead of repeatedly redrawing the prompt with `patch_stdout` to prevent input and status bar flicker. Medium-width inline and TUI status bars show memory counts again.
- Session reset advances the persisted conversation epoch and clears in-process working memory, snapshots, episodes and unfinished plans under the session lock.
- **Security.** Context epochs use collision-free structured encoding. Gateway rejects reserved syntax from clients. Reset clears session and session-wide tool approvals while preserving explicit permanent approvals.
- **Security.** ToolRegistry validates names and rejects attempts to replace existing tools or reserved aliases implicitly. Trusted hot replacements require explicit declaration.
- Shutdown stops admission and drains queued and active turns before tearing down the agent. Restart leftovers, cancellations, rate limits and shutdown rejections leave `turn_runs` in terminal states. Each event ID has one atomic execution owner.
- `spawn_task` workers and one-shot local processes now release the whole process group on success, failure, timeout, cancellation or exception. `ProcessTool` and MCP stdio retain explicit ownership of long-running processes.
- Failed or cancelled plugin activation rolls back tools, hooks and subscriptions. Shutdown releases resources by instance in reverse dependency order. Unknown permissions and missing, cyclic or failed dependencies block activation. Runtime checks `tool.register` and `hook.register` before exposing resources.
- Gateway uses a bounded LRU cache for rate-limit buckets to prevent unbounded growth by chat ID.
- Gateway and Webhook persist idempotency records independently of the 500-turn session limit. Retries across processes replay results or detect conflicts. Requests are refused when storage is unavailable or unexpired records reach capacity.
- A replay synchronization failure now releases the claim instead of leaving the key `pending` for its one-hour lifetime. WebSocket readers handle storage failures, and cleanup preserves HTTP 503 responses.
- The dispatcher pauses dequeueing when concurrency slots fill, keeping `bus.maxQueueSize` effective. Previously, `publish_inbound` could accept all 5,000 requests in a test with a 50-entry queue. Interrupt and clarification cancellation commands still get through under load, and shutdown still drains pending work.
- Turns with partial answers after an iteration limit, truncation or interruption keep the answer. Telegram, Discord, Slack and Matrix use the success reaction. With `wait=true` the response is HTTP 200 with the outcome in `status`. `_error` indicates that no answer was produced.
- For idempotent message submission, HTTP 409 indicates reuse of a key with different content. Live responses and replay share status mapping. Incomplete WebSocket replays use `type: message` with `status` to preserve the answer.
- SQLite reads and writes use shared connection leases and serialized transactions. Migrations, lock contention, failed commits and repeated cancellations settle the transaction or discard the connection before releasing the lease. MCP Streamable HTTP handles split UTF-8 sequences, authentication and session expiry, reconnects and cleanup.
- The agent owns OpenTelemetry providers and exporters and can close them repeatedly. Partial initialization failures release background threads. Added failure tests for health checks, spans and metrics.
- `agent.maxIterations`, `multiAgent.maxIterations`, worker iteration limits and observability intervals now require positive values.
- Source and editable installs read their version from `pyproject.toml`. Wheels use distribution metadata. Stale editable metadata no longer reports 0.3.8 as 0.3.6.
- Documented intentional exception handling and added redacted debug diagnostics where needed. The scheduler closes its file descriptor even when unlocking fails.
- Dashboard WebSocket and asynchronous query tests no longer emit React `act()` timing warnings. The deployment guide includes the public Gateway notice and links to a stable SQLite restore anchor in strict builds.
- References such as “apply the changes above” use the immediately preceding conversation for retrieval and planning. Consolidation excludes one-off progress and completion states from persistent facts. Inferred task status no longer appears in snapshots, retrieval or memory tools.
- A model response with `finish_reason=length` retains partial text and marks the turn and plan `incomplete` and recoverable. Reflection no longer overwrites that result.
- Gateway pairing retains input type and length validation, identity digests and HTTP `429` feedback with `Retry-After`.

### Removed

- The base Runtime no longer installs `pydantic-settings`. Dependent packages should declare it. Install it in the Runtime environment for directory plugins that need it.
- Removed remaining changes from PRs #10, #11, #15, #16, #19, #20, #21 and #22, including Atlas Cloud and Cheaper Inference presets, Serply search, the optional Cohesivity skill, Weixin typing status, CI coverage flags, exception debug logging, pairing failure retention, IFS command expansion recognition and model endpoint credential isolation. Related tests and documentation were updated. Later pairing validation, identity digest and retry feedback changes remain. PRs #23 and #24 had already been reverted.
- **Breaking change.** Removed desktop-specific Gateway extensions for attachment uploads, WebSocket attachments and skill management, remote shutdown, stdout readiness signals and empty-text progress events. General HTTP and WebSocket messaging, Dashboard, attached terminals, messaging media and local document parsing remain available.
- Removed `desktop` from the built-in `gateway.known_platforms` list. The default `channels.stream_optimistic_channels` now contains only `gateway:cli`, which supports in-place rendering.

## [0.3.8] - 2026-08-26

### Added

- `models.providers.*.api_key_env` lets the host supply temporary credentials through a named environment variable. Explicit `api_key` values take precedence over `api_key_env`, followed by conventional names such as `OPENAI_API_KEY`. Existing configurations keep their behavior.
- `ECHO_AGENT_*` variables accept JSON for list and dictionary settings, including `ECHO_AGENT_GATEWAY__AUTH__ADMIN_TOKENS='["token"]'`.
- The task creation API forwards `parent_task_id` and `metadata` to `TaskManager.create` and returns HTTP 400 for non-object metadata.
- Published the Chinese and English documentation site with Material for MkDocs.
- The session history API separates readable history from model context. It omits injected compression summaries and marks tool calls and results as `internal` so Dashboard can collapse them.
- Skill scripts declare required credential variables in `metadata.echo.requires.env`. `skill_run` passes only the declared credential keys, keeping credentials out of command-line arguments.
- `skill_view` lists missing pip dependencies and unset environment variables before a script runs.
- `SkillStore.write_file_bytes()` supports binary assets such as images and fonts under `assets/`.
- `gateway.known_platforms` maps unrecognized client platform names to `ws` when constructing `gateway:{platform}`. The default includes implemented channels and the attached CLI, preserving platform-specific allowlists such as `feishu:123`, pairing records in `{platform}_approved.json` and streaming capabilities. An empty list disables normalization.

### Changed

- Skill listings in the system prompt have a budget of about 6,000 characters. The 35 built-in entries previously added about 1,200 tokens to every request, with no limit for extra skills. Runtime shortens descriptions first, then omits entries if needed. It reports the omitted count and directs the model to `skills_list`.
- Removed the unused `SkillManager` and its parallel `manifest.json`, `.status` and `config.json` layout. Only tests instantiated it. `app.py` already used `SkillStore`.
- **Breaking change.** Setting `tools.exec.enabled = false` also disables skill script execution.
- **Breaking change.** The `daemon` and `public_gateway` values of `security.profile` already restricted `exec`, `execute_code` and `process`. They now deny `skill_run` by default. Deployments that need it must review the policy and explicitly configure `tools.also_allow: [skill_run]`.
- **Breaking change.** The read-only `skill_view` no longer installs dependencies. `skill_run` handles installation after authorization. This removes implicit installation from the viewing path.
- Skill scripts receive an allowlisted environment with `PATH`, `HOME`, locale, proxy and TLS certificate settings, plus declared credential variables. This restores `requires.bins` lookup and credential-dependent skills such as `image-gen`.
- Persistent `skill_run` approval now applies to `skill_run:<skill>/<script>` in place of the previous `tool:skill_run` grant.
- The bundled `workflow-chain` parses commands with `shlex` and executes argument lists. Shell separators are literal arguments. Steps requiring a pipeline must invoke a shell explicitly.
- Both `POST` and `PATCH` validate `priority` as an integer excluding booleans, `labels` as an array of strings and `metadata` as an object. Invalid values return HTTP 400. `PATCH` only validates supplied fields, preventing invalid values from reaching `TaskRecord`.

### Fixed

- **Security.** The configuration loader normalizes camel-case keys before merging sources. Environment overrides such as `ECHO_AGENT_EXECUTION__NETWORK_POLICY=deny` now apply to `networkPolicy` in `default.yaml` and to wizard-generated keys such as `apiKey`, `apiBase`, `defaultModel`, `modelWindows`, `idleTimeoutMinutes` and `dailyResetHour`. Normalization leaves files untouched.
- Environment parsing chooses JSON based on schema field types. Literal strings such as `false`, `true` and `null` remain strings across the 121 affected text fields, including credentials.
- Media download tests close unused mock coroutines before falling back to `resp.read()`, eliminating unawaited coroutine warnings.
- **Security.** `skill_run` uses `proc_lifecycle.spawn_exec` and `terminate_tree` to clean up whole process groups on timeout or cancellation, including child processes started by skill scripts. This matches `shell`, `code_exec` and `process`.
- **Security.** Registered the missing execution capabilities, policy entries, risk classification and guards for `skill_run` so deployment profiles enforce `process.exec` and `code.exec` restrictions consistently.
- **Security.** `_find_skill_dir()` now enforces the same disabled state as `list_all()` for `read_skill`, `read_file` and `skill_run`, including skills disabled through `persist_disable()`. Administrative repair, removal and re-enabling remain available.
- **Security.** Gateway local import validates `name` and `category` as single path segments and verifies that the resolved destination stays inside `user_dir`.
- **Security.** `skill_install` validates remote sources, archive limits, member paths and the selected subdirectory before installation.
- **Security.** External skill manifests are scanned before their text enters the system prompt. Model-manipulation content blocks installation. Command-like documentation produces a warning.
- **Security.** Improved English instruction-injection detection for skill manifests and memory writes, including intervening words before `instructions`.
- **Security.** Audit redaction now handles arrays as well as dictionaries, including values following flags such as `--token`.
- Aligned `skill_run` timeout handling with its supported range of up to 600 seconds. The former 120-second outer timeout could cancel a valid long-running script and leave child processes behind.
- `skill_install` validates all files before writing and rolls back on failure. Binary assets such as PNG images and fonts no longer leave installations incomplete.
- A `name` override updates both the installation directory and manifest, so an alias such as `my-alias` uses the same name for listing, lookup and disabling.
- Malformed or non-UTF-8 `SKILL.md` files no longer hide every other skill from the model. A non-object front matter value no longer raises `AttributeError` in the catalog.
- `skills.enabled` controls both skill tool registration and prompt listing, consistent with `memory.enabled` and `knowledge.enabled`.
- `skill_install` combines `metadata.echo.install` with `requires.pip` and reports dependency installation failures.
- Corrected dependency selection and import order in built-in skills. `meme-gen` no longer requests the OCR stack. `ocr-document`, `calendar` and `file-convert` defer optional imports until `require()` can resolve dependencies. The DOCX path no longer requests `skill.excel-author`. The Markdown converter uses the correct feature key.
- Added the missing `eval` subcommand to the first `calculator` example.
- Skill documentation now describes how the model selects a skill from the supplied catalog.
- Session history validates `limit` in the range 1–500. `total` counts the entire history and `returned` counts entries in the current response.
- **Security.** Empty `gateway.host` and `::` are treated as wildcard bindings like `0.0.0.0`, so they require credentials.
- Centralized binding checks for setup, `_check_bind_safety`, startup warnings and `GatewayAuth` in `gateway/host_rules.py`. The wizard and Runtime recognize the entire `127.0.0.0/8` range and `[::1]` as loopback.
- `auth.allowed_hosts` entries are normalized for case, ports and IPv6 brackets. Wildcard addresses are excluded.
- With wildcard binding, setup suggests detected local addresses for `allowed_hosts` instead of copying a wildcard into the list.
- When switching back to loopback, setup offers to clear stale `allowed_hosts` entries that would otherwise cause HTTP 403 on local Dashboard management pages.

## [0.3.7] - 2026-08-16

### Fixed

- Fixed five P1 and four P2 channel security and data consistency issues.
- Addressed five remaining channel defects and usability issues.
- Fixed 13 P0, P1 and P2 channel security and data consistency issues.
- Fixed nine P0 and P1 Dashboard data consistency and security issues.

## 0.3.6 and earlier

Earlier release notes have yet to be compiled. Contributions based on the Git history are welcome.

[Unreleased]: https://github.com/fuyuxiang/echo-agent/compare/v0.3.8...HEAD
[0.3.8]: https://github.com/fuyuxiang/echo-agent/releases/tag/v0.3.8
[0.3.7]: https://github.com/fuyuxiang/echo-agent/releases/tag/v0.3.7
