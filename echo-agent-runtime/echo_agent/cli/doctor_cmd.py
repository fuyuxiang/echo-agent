"""Standalone ``echo-agent doctor`` diagnostics.

Extends the shared health probes with Harness Runtime, SQLite migrations,
audit hash chain, SandboxBackend availability, MCP pin store and telemetry
checks. Read-only and side-effect free: no network calls, no DB writes.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

from echo_agent.cli.health import FAIL, OK, WARN, run_health_checks


def _load_config_dict(config_path: str | None, workspace: str | None) -> dict[str, Any]:
    try:
        from echo_agent.cli.workspace import load_config_and_workspace

        config, ws = load_config_and_workspace(config_path, workspace)
        return {**config.model_dump(by_alias=False), "workspace": str(ws)}
    except Exception as exc:
        return {"_load_error": f"{type(exc).__name__}: {exc}"}


def _resolve_workspace(config: dict[str, Any]) -> Path:
    raw = config.get("workspace") or "~/.echo-agent"
    path = Path(str(raw)).expanduser()
    if not path.is_absolute():
        path = (Path.cwd() / path).resolve()
    return path


def collect_doctor_checks(
    config_path: str | None = None,
    workspace: str | None = None,
    *,
    config: Any = None,
) -> list[dict[str, Any]]:
    """Run all doctor checks and return uniform {name,status,detail} dicts."""
    if config is None:
        cfg = _load_config_dict(config_path, workspace)
    elif isinstance(config, dict):
        cfg = config
    else:
        cfg = config.model_dump(by_alias=False)
    checks: list[dict[str, Any]] = []
    if cfg.get("_load_error"):
        checks.append({"name": "config", "status": FAIL,
                       "detail": f"configuration could not be loaded: {cfg['_load_error']}"})
        return checks
    checks.append({"name": "config", "status": OK, "detail": "configuration loaded and validated"})
    if workspace:
        cfg = {**cfg, "workspace": str(Path(workspace).expanduser().resolve())}
    checks.extend(run_health_checks(cfg, probe_gateway=False))

    ws = _resolve_workspace(cfg)

    harness = cfg.get("harness") or {}
    enabled = bool(harness.get("enabled", True))
    budget = harness.get("budget") or {}
    checks.append({
        "name": "harness",
        "status": OK if enabled else WARN,
        "detail": (
            f"enabled={enabled}; budgets max_steps={budget.get('max_steps', 0)}, "
            f"max_wall_time_sec={budget.get('max_wall_time_sec', 0)}; "
            f"tool_pipeline={harness.get('tool_pipeline_enabled', True)}"
        ),
    })

    db_rel = (cfg.get("storage") or {}).get("database_path", "data/echo_agent.db")
    db_path = Path(str(db_rel)).expanduser()
    if not db_path.is_absolute():
        db_path = ws / db_path
    if not db_path.exists():
        checks.append({"name": "sqlite_migrations", "status": WARN,
                       "detail": f"database not created yet: {db_path}"})
    else:
        try:
            connection = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            try:
                row = connection.execute("SELECT MAX(version) FROM schema_migrations").fetchone()
                version = int(row[0] or 0) if row else 0
                tables = {
                    r[0] for r in connection.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    ).fetchall()
                }
            finally:
                connection.close()
            harness_tables = {"harness_run_events", "harness_tool_receipts", "harness_approvals"}
            missing = sorted(harness_tables - tables)
            checks.append({
                "name": "sqlite_migrations",
                "status": OK if not missing else WARN,
                "detail": (
                    f"schema version {version}"
                    + (f"; missing harness tables: {', '.join(missing)}" if missing else "; harness tables present")
                ),
            })
        except Exception as exc:
            checks.append({"name": "sqlite_migrations", "status": FAIL,
                           "detail": f"cannot inspect database: {type(exc).__name__}: {exc}"})

    logs_dir = (cfg.get("storage") or {}).get("logs_dir", "logs")
    audit_path = ws / str(logs_dir) / "audit_chain.jsonl"
    if not audit_path.exists():
        checks.append({"name": "audit_chain", "status": OK,
                       "detail": "no audit chain file yet (will be created on first audited tool call)"})
    else:
        try:
            from echo_agent.harness.audit import TamperEvidentAuditLog

            valid, reason = TamperEvidentAuditLog(
                audit_path, hmac_key=str(harness.get("audit_chain_hmac_key") or ""),
            ).verify()
            checks.append({
                "name": "audit_chain",
                "status": OK if valid else FAIL,
                "detail": f"{audit_path}: {reason}",
            })
        except Exception as exc:
            checks.append({"name": "audit_chain", "status": FAIL,
                           "detail": f"verification error: {type(exc).__name__}: {exc}"})

    try:
        from echo_agent.harness.sandbox import ContainerSandboxBackend, LocalOSIsolationBackend

        local = LocalOSIsolationBackend()
        preferred = getattr(local, "_mode", lambda: "unavailable")()
        checks.append({
            "name": "sandbox_backend",
            "status": OK if local.is_available() else WARN,
            "detail": (
                f"local OS isolation={preferred}; docker="
                f"{'available' if ContainerSandboxBackend().is_available() else 'unavailable'}"
            ),
        })
    except Exception as exc:
        checks.append({"name": "sandbox_backend", "status": WARN, "detail": str(exc)})

    pins_path = ws / "data" / "mcp_tool_pins.json"
    if pins_path.exists():
        try:
            pins = json.loads(pins_path.read_text(encoding="utf-8"))
            servers = len(pins) if isinstance(pins, dict) else 0
            tools = sum(len(v) for v in pins.values() if isinstance(v, dict)) if isinstance(pins, dict) else 0
            checks.append({"name": "mcp_pins", "status": OK,
                           "detail": f"{servers} server(s), {tools} pinned tool(s)"})
        except Exception as exc:
            checks.append({"name": "mcp_pins", "status": WARN, "detail": f"unreadable: {exc}"})
    else:
        checks.append({"name": "mcp_pins", "status": OK, "detail": "no MCP tool pins yet"})

    obs = cfg.get("observability") or {}
    otel_enabled = bool(obs.get("otel_enabled", False))
    try:
        import opentelemetry  # noqa: F401

        otel_installed = True
    except Exception:
        otel_installed = False
    if otel_enabled and not otel_installed:
        status, detail = WARN, "otel_enabled=true but opentelemetry package is not installed (graceful fallback)"
    else:
        status = OK
        detail = f"otel_enabled={otel_enabled}, installed={otel_installed}, endpoint={obs.get('otel_endpoint', '') or 'console'}"
    checks.append({"name": "telemetry", "status": status, "detail": detail})
    return checks


def run_doctor(
    *,
    config_path: str | None = None,
    workspace: str | None = None,
    as_json: bool = False,
) -> int:
    checks = collect_doctor_checks(config_path=config_path, workspace=workspace)
    failed = sum(1 for c in checks if c["status"] == FAIL)
    warned = sum(1 for c in checks if c["status"] == WARN)
    if as_json:
        print(json.dumps({
            "ok": failed == 0,
            "failed": failed,
            "warned": warned,
            "checks": checks,
        }, ensure_ascii=False, indent=2))
    else:
        for check in checks:
            mark = {"ok": "[OK]", "warn": "[WARN]", "fail": "[FAIL]"}.get(check["status"], "[?]")
            print(f"{mark:<7} {check['name']:<20} {check['detail']}")
        print(f"\n{failed} failed, {warned} warned, {len(checks)} total")
    return 0 if failed == 0 else 1
