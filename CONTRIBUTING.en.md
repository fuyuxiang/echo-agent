# Contributing

[中文](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md#contributor-covenant-code-of-conduct) · [Get help](SUPPORT.md)

We welcome fixes, examples, translations, and new features. Check [existing issues](https://github.com/fuyuxiang/echo-agent/issues) for related work and use [Discussions](https://github.com/fuyuxiang/echo-agent/discussions) for design questions. [Report vulnerabilities privately](SECURITY.md).

## Choose a starting point

| Goal | Guides |
| --- | --- |
| Improve a tutorial or translation | [Documentation](docs/development/documentation.en.md) |
| Fix Runtime or Dashboard | [Repository map](docs/development/repository-map.en.md) · [Development setup](docs/development/setup.en.md) · [Dashboard development](docs/development/dashboard-development.en.md) |
| Add an integration or extension | [Providers](docs/development/add-provider.en.md) · [Channels](docs/development/add-channel.en.md) · [Tools](docs/development/add-tool.en.md) · [Skills](docs/development/skill-authoring.en.md) |
| Work on the desktop app | [Build Desktop from source](docs/desktop/installation.en.md) |

## Verify your changes

Clone the repository or your fork. The project also has a [Gitee mirror](https://gitee.com/fuyuxiang/echo-agent). Create a branch from `master` and give it a name that describes your change.

```bash
git clone https://github.com/fuyuxiang/echo-agent.git
cd echo-agent
git switch -c docs/quickstart
```

Start each relevant command block at the repository root. For Python steps, activate a [Python 3.11+ virtual environment](docs/development/setup.en.md) first.

### Documentation

Update the relevant Chinese and English pages together. Keep both READMEs in sync when onboarding changes. Update bilingual schema descriptions for configuration changes. The configuration reference is generated.

```bash
python -m pip install -e "./echo-agent-runtime[docs,dev]"
python -m echo_agent.config.docgen --output-dir docs/reference --lang both
python scripts/generate-readme-diagrams.py --check
python -m pytest scripts/tests/test_docs_structure.py echo-agent-runtime/tests/test_docs_consistency.py
mkdocs build --strict
```

Use `mkdocs serve` to check both languages, examples, links, diagrams, and narrow layouts.

### Runtime

```bash
cd echo-agent-runtime
python -m pip install -e ".[all,dev]"
ruff check . ../scripts --config pyproject.toml
python -m pytest tests/
```

For critical paths, test expected results, errors, and side effects. Use local substitutes for models, messaging platforms, and external tools.

### Dashboard

Use Node.js 24 and the pnpm version in `web/package.json`. The build checks TypeScript and bundle size.

```bash
cd echo-agent-runtime/web
pnpm install --frozen-lockfile
pnpm build
pnpm test --run
```

## Open a pull request

- Focus on one problem. Describe why the change is needed, what users will see, and how you verified it.
- For bug fixes, include reproduction steps and a regression test. Redact sensitive data in screenshots of UI changes.
- Explain compatibility and upgrade steps for changes to configuration, APIs, or defaults. Update the [relevant component’s changelog](CHANGELOG.md).

You can also join [QQ group 47572014](https://qm.qq.com/q/JWOPDBNssw).
