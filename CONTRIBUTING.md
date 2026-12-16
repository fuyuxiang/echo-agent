# 贡献指南

[English](CONTRIBUTING.en.md) · [行为准则](CODE_OF_CONDUCT.md) · [获取帮助](SUPPORT.md)

欢迎提交修复、示例、翻译和新功能。先在 [Issues](https://github.com/fuyuxiang/echo-agent/issues) 查找相关讨论。需要讨论设计时可以使用 [Discussions](https://github.com/fuyuxiang/echo-agent/discussions)。安全问题请[私密报告](SECURITY.md)。

## 选择改动范围

| 想做的事 | 从这里开始 |
| --- | --- |
| 完善教程或翻译 | [文档贡献指南](docs/development/documentation.md) |
| 修复 Runtime 或 Dashboard | [仓库地图](docs/development/repository-map.md) · [开发环境](docs/development/setup.md) · [Dashboard 开发](docs/development/dashboard-development.md) |
| 接入服务或开发扩展 | [模型提供商](docs/development/add-provider.md) · [消息通道](docs/development/add-channel.md) · [工具](docs/development/add-tool.md) · [技能](docs/development/skill-authoring.md) |
| 修改桌面端 | [Desktop 源码运行](docs/desktop/installation.md) |

## 在本地验证

克隆仓库或自己的 Fork，也可以使用 [Gitee 镜像](https://gitee.com/fuyuxiang/echo-agent)。从 `master` 创建分支，分支名可以按改动内容调整。

```bash
git clone https://github.com/fuyuxiang/echo-agent.git
cd echo-agent
git switch -c docs/quickstart
```

以下各组命令均从仓库根目录开始，按改动范围选择。Python 相关步骤请先激活 [Python 3.11+ 虚拟环境](docs/development/setup.md)。

### 文档

同步修改相关中英文页面。涉及首页用法时更新两个 README，配置变更还需更新 schema 中的双语说明。配置参考由生成器维护。

```bash
python -m pip install -e "./echo-agent-runtime[docs,dev]"
python -m echo_agent.config.docgen --output-dir docs/reference --lang both
python scripts/generate-readme-diagrams.py --check
python -m pytest scripts/tests/test_docs_structure.py echo-agent-runtime/tests/test_docs_consistency.py
mkdocs build --strict
```

运行 `mkdocs serve` 预览两种语言，检查示例、链接、图表和窄屏显示。

### Runtime

```bash
cd echo-agent-runtime
python -m pip install -e ".[all,dev]"
ruff check . ../scripts --config pyproject.toml
python -m pytest tests/
```

关键执行路径的测试应覆盖正常结果、错误和副作用。模型、消息通道与外部工具可以用本地替身验证。

### Dashboard

使用 Node.js 24 和 `web/package.json` 指定的 pnpm 版本。构建包含 TypeScript 和包体积检查。

```bash
cd echo-agent-runtime/web
pnpm install --frozen-lockfile
pnpm build
pnpm test --run
```

## 提交 Pull Request

- 让每个 PR 聚焦一个问题，说明修改原因、用户可见的变化和验证结果。
- 修复问题时附上复现步骤和回归测试。界面改动可附脱敏截图。
- 配置、接口或默认行为发生变化时说明兼容性和升级步骤，并更新[对应组件的变更记录](CHANGELOG.md)。

交流也可以加入 [QQ 群 47572014](https://qm.qq.com/q/JWOPDBNssw)。
