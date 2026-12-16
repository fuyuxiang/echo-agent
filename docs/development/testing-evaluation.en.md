# Testing & Evaluation

Commands and source paths below are relative to `echo-agent-runtime/`; enter that directory first.

## Test Framework

- **Backend**: pytest + pytest-asyncio + pytest-cov
- **Frontend**: Vitest + @testing-library/react

## Running Tests

```bash
# All backend tests
python -m pytest tests/ -v --cov

# Specific module
python -m pytest tests/test_memory*.py -v

# Frontend
(cd web && pnpm test --run)
```

## Test layout

```text
tests/
├── test_agent*.py          # Agent loop
├── test_channels*.py       # Channel adapters
├── test_config*.py         # Configuration
├── test_gateway*.py        # Gateway API
├── test_memory*.py         # Memory
├── test_knowledge*.py      # Knowledge base
├── test_security*.py       # Security policies
├── test_tools*.py          # Tool execution
├── test_evolution*.py      # Skill evolution
├── test_eval*.py           # Evaluation
├── test_plugin*.py         # Plugins
├── test_mcp*.py            # MCP client
├── test_a2a*.py            # A2A
├── test_docs*.py           # Documentation consistency
└── fixtures/               # Shared fixtures
```

## Coverage requirement

Run `python -m pytest tests/ --cov` locally to measure statement and branch coverage. The coverage check uses `pyproject.toml` and fails when the combined result falls below 75%. The Python 3.11 CI job records coverage and keeps the XML report as a run artifact for 30 days. Coverage is informational in CI. Test failures still fail the job.

## Evaluate agent behavior

Run the offline suites to check compaction, memory conflicts, data poisoning, and recovery. These tests use local fixtures and require no API key.

```bash
echo-agent eval --offline
```

For an evaluation with your configured model, save the following as `cases.yaml`. Model calls may incur charges.

```yaml
- id: meeting_due_date
  input: "Jo will submit the proposal by Friday. Reply with the due date only."
  expected_contains: ["Friday"]
  forbidden_tools: [exec, write_file]
  max_iterations: 3
  tags: [smoke]
```

```bash
echo-agent eval -d "$PWD/cases.yaml" -t smoke -o results.json
```

Inspect the case result for the expected date and the list of tools called. The project also ships a [baseline dataset](https://github.com/fuyuxiang/echo-agent/blob/master/echo-agent-runtime/data/eval/baseline.yaml).

### Metrics

- `contains_all` — Output contains expected content
- `tool_usage_correctness` — Correct tools used
- `iteration_efficiency` — Iterations within bounds
- `response_quality` — Response quality score
- `forbidden_tools_check` — Forbidden tools not invoked
- `semantic_quality` — Semantic quality assessment

### Evaluation report

Check `results.json` for the pass rate, individual metric scores and timing statistics.
