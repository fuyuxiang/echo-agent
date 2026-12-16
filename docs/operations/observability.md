# 可观测性

Echo Agent 提供 stderr 日志、Gateway 内存日志查询、执行轨迹文件、OpenTelemetry 追踪提供器与成本统计。各功能使用不同的存储和查询入口。

## 日志

`observability.log_level` 默认 `INFO`。`echo_agent/app.py` 的 `configure_logging()` 把 Loguru 日志输出到 stderr，并安装供 Dashboard 查询的内存环形缓冲区；它没有自动创建 `echo-agent.log` 及归档文件。`storage.logs_dir`（默认 `data/logs`）用于执行轨迹、工具和记忆审计等文件，而非普通 Loguru 日志文件。

```bash
ECHO_AGENT_OBSERVABILITY__LOG_LEVEL=DEBUG echo-agent run
echo-agent gateway logs --follow
```

Gateway 的 `GET /api/v1/logs` 从进程内缓冲区读取日志，接受 `level`（精确级别）、`q`（消息子串）、`limit`（默认 200）和 `offset`（默认 0）；最新记录排在前面。此接口要求 API 令牌（如果配置了令牌）：

```bash
curl -H "X-Echo-Agent-Token: $TOKEN" \
  "http://127.0.0.1:58123/api/v1/logs?limit=100&level=WARNING"
```

`observability.trace_enabled` 控制内部执行轨迹文件，`observability.max_trace_files` 默认保留最多 500 个文件。这些文件与 OpenTelemetry 导出是不同机制。

## OpenTelemetry

安装 `echo-agent[otel]` 后，`observability.otel_enabled`（默认 `true`）会初始化追踪和指标提供器。配置 `otel_endpoint` 时使用 OTLP gRPC 导出；默认端点为空，此时 `echo_agent/observability/telemetry.py` 使用控制台导出器。缺少可选依赖或初始化失败时，遥测会停用并记录日志。

```yaml
observability:
  otel_enabled: true
  otel_endpoint: http://127.0.0.1:4317
  otel_service_name: echo-agent
  otel_export_interval_ms: 5000
```

用追踪记录查看单次调用，用指标观察趋势。可以按问题选择要查看的指标。

| 想了解什么 | 指标 |
| --- | --- |
| 模型调用次数和耗时 | `echo_agent.llm.calls`、`echo_agent.llm.duration_ms` |
| Token 用量与估算费用 | `echo_agent.llm.tokens`、`echo_agent.llm.cost_usd` |
| 工具调用次数和耗时 | `echo_agent.tool.calls`、`echo_agent.tool.duration_ms` |

离线分析时，Python 应用可用 `echo_agent.observability.RawTraceExporter` 导出脱敏的 JSONL 记录。对外分享前请检查文件内容。

## 成本与健康状态

```bash
echo-agent cost --days 7
echo-agent cost --days 30 --json
curl http://127.0.0.1:58123/api/v1/health
```

成本由内置跟踪器汇总，并可通过 Dashboard 及 `/api/v1/analytics/tokens`、`/api/v1/analytics/skills`、`/api/v1/analytics/channels` 查询。健康接口根据状态返回 HTTP 200 或 503。详见[Gateway API](../reference/gateway-api.md)与[成本控制](../guides/cost-control.md)。
