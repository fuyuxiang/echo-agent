# 参与开发

按改动内容选择开发环境。桌面端从[源码运行](../desktop/installation.md)开始，文档修改可以直接查看[预览与验证步骤](documentation.md)。下表列出 Runtime 的开发与发布指南。

| 文档 | 说明 |
|------|------|
| [开发环境搭建](setup.md) | Python/Node 环境、依赖安装、IDE 配置 |
| [仓库地图](repository-map.md) | 按子系统介绍目录结构与模块职责 |
| [新增 Provider](add-provider.md) | 接入新的 LLM 服务商 |
| [新增 Tool](add-tool.md) | 为 Agent 添加新工具 |
| [新增 Channel](add-channel.md) | 开发新的消息通道适配器 |
| [Skill 开发](skill-authoring.md) | 编写 SKILL.md 格式的技能 |
| [Plugin API](plugin-api.md) | 插件清单、生命周期钩子、manifest 权限准入 |
| [Dashboard 前端开发](dashboard-development.md) | React SPA 架构、组件开发、测试 |
| [测试与评估](testing-evaluation.md) | pytest、评估框架、覆盖率门禁 |
| [文档贡献指南](documentation.md) | 文档站架构、i18n、本地预览 |
| [发布流程](release-process.md) | 版本号、构建、发布检查清单 |

## Runtime 开发

```bash
# 克隆仓库
git clone https://github.com/fuyuxiang/echo-agent.git
cd echo-agent/echo-agent-runtime

# 后端：安装常用依赖（含 dev 工具）
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e ".[all,dev]"

# 前端：安装 Dashboard 依赖
cd web && pnpm install --frozen-lockfile && cd ..

# 验证环境
ruff check .
python -m pytest tests/ -v --cov
cd web && pnpm build && pnpm test --run
```

## 开发原则

- **测试先行** — 新功能需附带对应测试用例
- **类型安全** — 使用 Pydantic model 和 type hints
- **最小依赖** — 可选功能通过 extras 隔离（如 `[openai]`、`[browser]`）
- **兼容性说明** — 配置或数据格式变更应更新 Changelog，并提供可验证的升级与回退步骤
