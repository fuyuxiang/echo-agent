[中文](CONTRIBUTING.md) · [English](CONTRIBUTING.en.md)

# 贡献指南

感谢你愿意为 Echo Agent 出一份力。无论是修 bug、加功能，还是改文档，都欢迎。

## 搭建开发环境

```bash
git clone https://github.com/fuyuxiang/echo-agent.git   # 国内可用 https://gitee.com/fuyuxiang/echo-agent.git
cd echo-agent/echo-agent-runtime
uv venv venv --python 3.11 && source venv/bin/activate
uv pip install -e ".[all,dev]"
```

没有 `uv` 也可以用标准 venv：

```bash
python3.11 -m venv venv && source venv/bin/activate
pip install -e ".[all,dev]"
```

## 提交前检查

在 `echo-agent-runtime/` 下运行与 CI 对应的 lint 和测试命令。

```bash
ruff check . ../scripts --config pyproject.toml
python -m pytest tests/
```

修改 Runtime Dashboard 时，使用 Node.js 24，在同一目录执行以下命令。构建也会检查 TypeScript 和包体积。

```bash
(cd web && pnpm install --frozen-lockfile && pnpm build && pnpm test --run)
```

重构关键执行路径前，先用稳定的输入和测试确认现有输出、错误与副作用。涉及模型、消息通道或外部工具时，使用本地替身验证调用契约。修改配置、接口或默认行为时，在 PR 中说明兼容性影响。

## 提交 PR

- 从 `master` 切出特性分支，保持改动聚焦单一主题。
- commit message 只描述本次改动本身，保持干净。
- 涉及面向用户的改动时，同步更新中英文 README（`README.md` / `README.en.md`）。
- 改动配置项时，运行 `echo-agent config gen-docs` 重新生成配置参考文档。

## 参与方向

不知道从哪下手？这些地方很需要帮助：

- **通道适配器** — 接入更多消息平台
- **内置工具** — 扩充开箱即用的工具集
- **MCP 集成** — 对接更多 MCP server
- **技能示例** — 贡献可复用的技能样例
- **评测数据集** — 丰富自进化引擎的评测用例
- **文档完善** — 补充教程、示例与说明
- **部署模板** — Docker、Kubernetes、云厂商等部署方案

## 交流

- QQ 群：[47572014](https://qm.qq.com/q/JWOPDBNssw)
- [GitHub Issues](https://github.com/fuyuxiang/echo-agent/issues) — bug 反馈与功能建议
- [GitHub Discussions](https://github.com/fuyuxiang/echo-agent/discussions) — 设计讨论与使用问题

服务端源码、Dashboard 和内置技能都位于 `echo-agent-runtime/`。根目录保留仓库协作与文档配置。文档检查从仓库根目录执行：

```bash
python -m pip install -e "./echo-agent-runtime[docs,dev]"
python -m pytest scripts/tests/
python -m echo_agent.config.docgen --output-dir docs/reference --lang both
mkdocs build --strict
```
