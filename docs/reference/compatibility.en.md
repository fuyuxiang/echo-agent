# Compatibility Reference

Runtime is in beta. Check the [changelog](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/CHANGELOG.md) and back up your workspace before upgrading.

## Python and platforms

| Component | Requirement or default |
| --- | --- |
| Python | 3.11+, tested on Ubuntu with 3.11 and 3.12 |
| Dashboard | Included in release wheels. CI builds with Node.js 24 and pnpm 10 or 11. The project pins pnpm 10.34.5 |
| Storage | SQLite |
| Gateway | `127.0.0.1:58123` by default, API prefix `/api/v1` |

For native dependencies, external tools, and browser setup, see [Installation](../getting-started/installation.md).

## Required dependencies

This list is generated from `project.dependencies` in `pyproject.toml`. The installer resolves transitive dependencies.

| Package | Version constraint |
|---|---|
| `pydantic` | `pydantic>=2.0` |
| `cryptography` | `cryptography>=41.0` |
| `regex` | `regex>=2024.11.6` |
| `pyyaml` | `pyyaml>=6.0` |
| `loguru` | `loguru>=0.7.2,<0.8` |
| `aiohttp` | `aiohttp>=3.9` |
| `aiohttp-socks` | `aiohttp-socks>=0.9` |
| `aiosqlite` | `aiosqlite>=0.20` |
| `croniter` | `croniter>=1.4` |
| `numpy` | `numpy>=1.24` |
| `Pillow` | `Pillow>=13.0.0,<14` |
| `huggingface-hub` | `huggingface-hub>=0.20,<2.0` |
| `mmh3` | `mmh3>=4.1.0,<6.0.0` |
| `numpy` | `numpy>=1.26; python_version == '3.12'` |
| `numpy` | `numpy>=2.1.0; python_version == '3.13'` |
| `numpy` | `numpy>=2.3.0; python_version >= '3.14'` |
| `onnxruntime` | `onnxruntime>=1.17.0,!=1.20.0,!=1.24.0,!=1.24.1; python_version < '3.13'` |
| `onnxruntime` | `onnxruntime>1.21.0,!=1.24.0,!=1.24.1; python_version == '3.13'` |
| `onnxruntime` | `onnxruntime>=1.24.2; python_version >= '3.14'` |
| `py-rust-stemmers` | `py-rust-stemmers>=0.1.0,<0.2` |
| `requests` | `requests>=2.31,<3` |
| `tokenizers` | `tokenizers>=0.15,<1.0` |
| `tqdm` | `tqdm>=4.66,<5` |
| `questionary` | `questionary>=2.0` |
| `prompt-toolkit` | `prompt-toolkit>=3.0` |
| `httpx` | `httpx>=0.23` |
| `rich` | `rich>=13.5` |

Plugins and downstream packages that use `pydantic-settings` should declare it in their own package metadata. For plugins copied into a directory, install their dependencies in the Python environment that runs the Runtime.

## Optional dependency groups

These names come from `project.optional-dependencies` in `pyproject.toml`. Install one with, for example, `pip install "echo-agent[browser]"`. `all` is an explicitly listed set of common optional packages; do not assume it includes every group added in the future.

| Group | Installation |
|---|---|
| `openai` | `pip install "echo-agent[openai]"` |
| `anthropic` | `pip install "echo-agent[anthropic]"` |
| `bedrock` | `pip install "echo-agent[bedrock]"` |
| `gemini` | `pip install "echo-agent[gemini]"` |
| `allproviders` | `pip install "echo-agent[allproviders]"` |
| `vector` | `pip install "echo-agent[vector]"` |
| `container` | `pip install "echo-agent[container]"` |
| `process` | `pip install "echo-agent[process]"` |
| `fal` | `pip install "echo-agent[fal]"` |
| `weixin` | `pip install "echo-agent[weixin]"` |
| `browser` | `pip install "echo-agent[browser]"` |
| `otel` | `pip install "echo-agent[otel]"` |
| `tokenizers` | `pip install "echo-agent[tokenizers]"` |
| `documents` | `pip install "echo-agent[documents]"` |
| `tui` | `pip install "echo-agent[tui]"` |
| `all` | `pip install "echo-agent[all]"` |
| `dev` | `pip install "echo-agent[dev]"` |
| `docs` | `pip install "echo-agent[docs]"` |
| `skills` | `pip install "echo-agent[skills]"` |

## Upgrades and data

SQLite schema migrations run automatically during connection initialization. `echo-agent migrate` only handles USER memory ownership and legacy `MEMORY.*.md` shards; it is not a database schema migration command. `checkpoint restore` does not restore databases, sessions, memory, or logs. For a cross-version rollback, stop the service and restore a full backup matching the target version. See [upgrade and data migration](../operations/upgrade-migrations.en.md).

## Providers and protocols

| Integration | Supported interface |
| --- | --- |
| Gemini | `google-genai>=2.32,<3`, provider names `gemini` and `google`. Use inline data URLs for images. Runtime handles tool execution |
| [MCP](../integrations/mcp.md) | Requests `2026-07-28`. Also accepts `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` |
| [A2A](../integrations/a2a.md) | Agent Card and JSON-RPC `tasks/send`, `tasks/get`, `tasks/cancel`. Gateway accepts text tasks and the Python client can delegate them |

The bundled FastEmbed `0.9.0+echo.1` includes a Pillow 13 compatibility patch. See the [vendor notes](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/echo_agent/_vendor/fastembed/VENDOR.md) for source, hash, and licensing. The `documents` extra requires PyMuPDF 1.x.
