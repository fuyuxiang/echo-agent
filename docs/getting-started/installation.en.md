# Runtime installation

For a first conversation, follow the [quickstart](quickstart.md). Use this page to choose provider packages, build from source, or install optional features.

## System requirements

Runtime requires Python 3.11+. CI runs on Ubuntu with Python 3.11 and 3.12. On other systems, check the availability of binary packages and external tools for the features you plan to use. Memory and disk usage depend on local models and workload. See [Compatibility](../reference/compatibility.md).

## Installation methods

=== "pip"

    Activate a virtual environment and install the extra for your provider. For OpenAI or a compatible service, run

    ```bash
    python -m pip install "echo-agent[openai]"
    ```

    Replace `openai` with `anthropic`, `gemini`, or `bedrock` for another provider. Combine extras with commas, for example `echo-agent[openai,browser]`. Use `echo-agent[all]` for a broader set of common dependencies. The base package is `echo-agent`.

=== "From Source"

    ```bash
    git clone --filter=blob:none --sparse https://github.com/fuyuxiang/echo-agent.git
    cd echo-agent
    git sparse-checkout set echo-agent-runtime
    cd echo-agent-runtime
    python3 -m venv .venv
    source .venv/bin/activate
    (cd web && pnpm install --frozen-lockfile && pnpm build)
    python -m pip install ".[openai]"
    ```

    For development, also install dev dependencies:

    ```bash
    python -m pip install -e ".[all,dev]"
    ```

    This directory includes the complete Dashboard sources and lockfile. A separately downloaded `echo-agent-runtime/` needs no Git. Official `echo-agent-runtime-<version>.tar.gz` archives include prebuilt frontend assets: skip Node/pnpm and the frontend build, but install Python dependencies.

=== "One-line Install Script"

    For Linux / macOS / WSL2:

    ```bash
    curl -fsSL https://raw.githubusercontent.com/fuyuxiang/echo-agent/master/scripts/install.sh | bash
    ```

    The script prepares dependencies and the Dashboard. With local sources, enter `echo-agent-runtime/` and run `bash scripts/install.sh --source .` without cloning or Git updates. Remote installs use a sparse Runtime checkout. Prebuilt archives need no Node.

    !!! note "Script Behavior"
        - Checks for Python 3.11+ and follows platform-specific installation or selection steps
        - Installs source to `~/.echo-agent/echo-agent` by default, with `venv/` inside it; `ECHO_INSTALL_DIR` can change this
        - Uses `uv` to install Runtime into the virtual environment; selected extras depend on the installation flow
        - Prepares and checks the Dashboard by default; `--skip-dashboard` explicitly defers this step
        - Symlinks the `echo-agent` command to `~/.local/bin`

---

## Optional Dependencies (extras)

| Extra | Purpose | Key Packages |
|-------|---------|--------------|
| `openai` | OpenAI / compatible endpoints | openai, httpx[socks] |
| `anthropic` | Anthropic Claude | anthropic, httpx[socks] |
| `bedrock` | AWS Bedrock | anthropic, boto3 |
| `gemini` | Google Gemini | google-genai |
| `allproviders` | All model providers | All of the above |
| `vector` | Vector search | faiss-cpu |
| `browser` | Browser automation | playwright |
| `weixin` | WeChat channel | cryptography, pilk |
| `container` | Container sandbox | docker |
| `documents` | Document parsing | pymupdf, python-docx, openpyxl |
| `tui` | Terminal UI | textual |
| `tokenizers` | Token counting | tiktoken |
| `otel` | OpenTelemetry tracing | opentelemetry-* |
| `skills` | Built-in skill deps | ddgs, trafilatura, etc. |
| `all` | Explicitly listed common optional packages | See `pyproject.toml`; it does not automatically include every separate extra |

---

## Native Windows

Start with the provider extra you need. The core package includes FastEmbed and requires ONNX Runtime. The optional `vector` and `all` extras add `faiss-cpu`. If binary wheels are unavailable, check your Python version and platform or use WSL2. Install external tools such as Tesseract separately for the skills that use them. For service registration, use Linux with systemd or macOS with launchd.

## Dashboard builds

| Installation source | Frontend preparation |
| --- | --- |
| Published wheel, Python sdist, or Runtime release archive | Dashboard assets are included |
| Git checkout with `pip install .` | Build `web/dist/` before installation using the source instructions above |
| Editable checkout with `pip install -e .` | Run `echo-agent dashboard build` when you need the full UI. Gateway serves the Playground as a fallback |

For frontend development, see [Dashboard development](../development/dashboard-development.md).

## Playwright Browser Dependencies

If you need browser automation skills:

```bash
# Install Playwright browsers
playwright install chromium

# Or install all browsers
playwright install

# Install system dependencies (Linux)
playwright install-deps chromium
```

!!! note "Install on Demand"
    Browser dependencies are only needed for `browser`-related skills and do not affect core Agent operation.

---

## Verify Installation

```bash
# Check version
echo-agent --version

# Check status
echo-agent status

# Run dependency check
echo-agent deps status
```

`echo-agent deps status` checks optional features registered with the dependency manager and reports missing packages. Check other extras against `pyproject.toml` separately.

!!! tip "Success Indicator"
    Seeing the version number confirms a successful installation. Next, read the [Quickstart](quickstart.en.md) to complete initial configuration.
