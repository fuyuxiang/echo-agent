# Development Setup

This section primarily documents Python Runtime development. For Desktop build requirements and commands, see [Desktop source setup](../desktop/installation.md). The products have separate toolchains; contributions should be verified in the affected component.

## System Requirements

| Component | Minimum Version | Notes |
|-----------|----------------|-------|
| Python | 3.11 | Supports 3.11, 3.12 |
| Node.js | 24 | Dashboard frontend build |
| pnpm | 10 | Frontend package manager (pinned to 10.34.5 in package.json) |
| Git | 2.30+ | Version control |

## Backend Environment

### 1. Clone the Repository

```bash
git clone https://github.com/fuyuxiang/echo-agent.git
cd echo-agent/echo-agent-runtime
```

### 2. Create a Virtual Environment (Recommended)

**macOS / Linux**

```bash
python3 -m venv .venv
source .venv/bin/activate
```

**Windows PowerShell**

```powershell
py -m venv .venv
.\.venv\Scripts\Activate.ps1
```

### 3. Install Dependencies

```bash
# Install common optional packages listed in the all group plus dev tools
python -m pip install -e ".[all,dev]"
```

Available extras:

| Extra | Purpose |
|-------|---------|
| `all` | Common extras including model providers, vector storage, and TUI |
| `dev` | ruff (pinned 0.15.12), pytest, pytest-asyncio, pytest-cov |
| `docs` | mkdocs-material, mkdocs-static-i18n |
| `openai` | OpenAI Provider only |
| `anthropic` | Anthropic Provider only |
| `bedrock` | AWS Bedrock Provider |
| `gemini` | Google Gemini Provider |
| `browser` | Playwright browser tool |
| `tui` | Textual terminal UI |
| `skills` | Built-in Skill dependencies |

### 4. Verify Installation

```bash
# Lint check
ruff check .

# Run tests
python -m pytest tests/ -v --cov

# Check the CLI entry point
echo-agent --help
```

## Frontend Environment

### 1. Install pnpm

If you already have Corepack, activate the pnpm version pinned in `web/package.json`.

```bash
corepack enable
corepack prepare pnpm@10.34.5 --activate
```

If Corepack is unavailable, install pnpm with npm.

```bash
npm install -g pnpm@10.34.5
```

### 2. Install Frontend Dependencies

```bash
cd web
pnpm install --frozen-lockfile
```

### 3. Development Mode

Run the development server at [localhost:5173](http://localhost:5173).

```bash
pnpm dev
```

Stop the server with `Ctrl+C`, then build into `web/dist/` and run the tests.

```bash
pnpm build
pnpm test --run
```

## IDE Configuration

### VS Code Recommended Extensions

```json
{
  "recommendations": [
    "charliermarsh.ruff",
    "ms-python.python",
    "bradlc.vscode-tailwindcss",
    "dbaeumer.vscode-eslint"
  ]
}
```

### VS Code Settings

```json
{
  "python.defaultInterpreterPath": ".venv/bin/python",
  "[python]": {
    "editor.defaultFormatter": "charliermarsh.ruff",
    "editor.formatOnSave": true
  },
  "ruff.lineLength": 120
}
```

## Environment Variables

Common environment variables for development:

```bash
# Model API Keys (configure as needed)
export OPENAI_API_KEY="sk-..."
export ANTHROPIC_API_KEY="sk-ant-..."
export GOOGLE_API_KEY="..."

# Optional: AWS Bedrock
export AWS_ACCESS_KEY_ID="..."
export AWS_SECRET_ACCESS_KEY="..."
export AWS_REGION="us-east-1"
```

The repository ships no `.env.example` template: credentials normally go through the `echo-agent setup` wizard and the configuration file, with environment variables acting as overrides. For the full list, see the [environment variables reference](../reference/environment-variables.md).

## Troubleshooting

### FastEmbed installation

Runtime bundles FastEmbed. Its core dependencies include ONNX Runtime, even for an editable installation with only the `dev` extra. Check that a wheel exists for your Python version and architecture. See [Installation](../getting-started/installation.md) for platform options.

### Playwright browsers not installed

```bash
pip install -e ".[browser]"
python -m playwright install chromium
```

### ruff version mismatch

The project pins ruff==0.15.12 and CI uses the same version. Do not upgrade independently:

```bash
pip install -e ".[dev]"  # Automatically installs the pinned version
```
