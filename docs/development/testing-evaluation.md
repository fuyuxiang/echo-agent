# 测试与评估

以下命令和源码路径相对于 `echo-agent-runtime/`；先进入该目录。

## 测试框架

- **后端**：pytest + pytest-asyncio + pytest-cov
- **前端**：Vitest + @testing-library/react

## 运行测试

```bash
# 全部后端测试
python -m pytest tests/ -v --cov

# 只运行特定模块
python -m pytest tests/test_memory*.py -v

# 前端测试
(cd web && pnpm test --run)
```

## 测试结构

```
tests/
├── test_agent*.py          # Agent loop 相关
├── test_channels*.py       # 通道适配器
├── test_config*.py         # 配置系统
├── test_gateway*.py        # Gateway API
├── test_memory*.py         # 记忆系统
├── test_knowledge*.py      # 知识库
├── test_security*.py       # 安全策略
├── test_tools*.py          # 工具执行
├── test_evolution*.py      # 进化系统
├── test_eval*.py           # 评估框架
├── test_plugin*.py        # 插件系统
├── test_mcp*.py            # MCP 客户端
├── test_a2a*.py            # A2A 协议
├── test_docs*.py           # 文档一致性
└── fixtures/               # 测试夹具
```

## 覆盖率要求

本地运行 `python -m pytest tests/ --cov` 时，覆盖率检查按 `pyproject.toml` 统计语句与分支，综合覆盖率低于 75% 时返回失败。CI 的 Python 3.11 任务记录覆盖率，并将 XML 报告作为运行产物保留 30 天。CI 暂不强制覆盖率阈值，测试失败仍会使任务失败。

## 评估 Agent 行为

离线评测使用本地固定用例检查上下文压缩、记忆冲突、数据投毒和故障恢复，无需模型密钥。

```bash
echo-agent eval --offline
```

要评估已配置模型的表现，将下面的用例保存为 `cases.yaml`。这一步会调用模型，可能产生费用。

```yaml
- id: meeting_due_date
  input: "小周周五前提交方案。请只回复截止时间。"
  expected_contains: ["周五"]
  forbidden_tools: [exec, write_file]
  max_iterations: 3
  tags: [smoke]
```

```bash
echo-agent eval -d "$PWD/cases.yaml" -t smoke -o results.json
```

检查用例结果中的截止时间及工具调用列表。更多示例见[基线数据集](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/data/eval/baseline.yaml)。

### 评估指标

- `contains_all` — 输出包含预期内容
- `tool_usage_correctness` — 使用了正确的工具
- `iteration_efficiency` — 迭代次数在合理范围
- `response_quality` — 响应质量评分
- `forbidden_tools_check` — 未使用禁止的工具
- `semantic_quality` — 语义质量评估

### 评估报告

打开 `results.json`，查看通过率、各项指标得分和耗时统计。
