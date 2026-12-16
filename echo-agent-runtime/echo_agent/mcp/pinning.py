"""MCP tool description/schema hash pinning (anti rug-pull).

The first time a server exposes a tool its description + input schema is pinned
to disk. Later discoveries compare fingerprints: an existing tool whose
description/schema changed is rejected unless explicitly approved. Newly added
or removed tools are recorded (configurable strictness via ``block_added``).
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable


class MCPToolPinningError(RuntimeError):
    """A previously pinned MCP tool changed its description or schema."""


def tool_fingerprint(tool: dict[str, Any]) -> str:
    payload = {
        "name": str(tool.get("name", "")),
        "description": str(tool.get("description", "") or ""),
        "inputSchema": tool.get("inputSchema", tool.get("parameters", {})) or {},
        "annotations": tool.get("annotations", {}) or {},
    }
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class PinCheckResult:
    server: str
    changed: list[str] = field(default_factory=list)
    added: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)

    @property
    def has_changes(self) -> bool:
        return bool(self.changed or self.added or self.removed)

    def to_dict(self) -> dict[str, Any]:
        return {
            "server": self.server,
            "changed": list(self.changed),
            "added": list(self.added),
            "removed": list(self.removed),
            "unchanged": list(self.unchanged),
        }


class ToolPinStore:
    """JSON-backed per-server tool fingerprint pin store."""

    def __init__(
        self,
        path: str | Path,
        *,
        approve_change: Callable[[str, str, str, str], bool] | None = None,
    ) -> None:
        self.path = Path(path)
        self._approve_change = approve_change
        self._data: dict[str, dict[str, str]] = {}
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        if isinstance(raw, dict):
            for server, pins in raw.items():
                if isinstance(pins, dict):
                    self._data[str(server)] = {str(k): str(v) for k, v in pins.items()}

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps(self._data, ensure_ascii=False, indent=2, sort_keys=True),
            encoding="utf-8",
        )

    def pins_for(self, server: str) -> dict[str, str]:
        return dict(self._data.get(server, {}))

    def verify(
        self,
        server: str,
        tools: list[dict[str, Any]],
        *,
        allow_changes: bool = False,
        block_added: bool = False,
    ) -> PinCheckResult:
        existing = self._data.get(server, {})
        fingerprints = {
            str(tool.get("name", "")): tool_fingerprint(tool)
            for tool in tools if isinstance(tool, dict) and tool.get("name")
        }
        result = PinCheckResult(server=server)
        for name, fp in fingerprints.items():
            old = existing.get(name)
            if old is None:
                result.added.append(name)
            elif old != fp:
                result.changed.append(name)
            else:
                result.unchanged.append(name)
        for name in existing:
            if name not in fingerprints:
                result.removed.append(name)
        if not allow_changes and (result.changed or (block_added and result.added)):
            rejected: list[str] = []
            for name in list(result.changed) + (list(result.added) if block_added else []):
                approved = False
                if self._approve_change is not None:
                    try:
                        approved = bool(self._approve_change(server, name, existing.get(name, ""), fingerprints[name]))
                    except Exception:
                        approved = False
                if not approved:
                    rejected.append(name)
            if rejected:
                raise MCPToolPinningError(
                    f"MCP server '{server}' changed pinned tool(s): {', '.join(sorted(rejected))}"
                )
            # Approved changes get re-pinned below.
        # Record the current directory (first discovery pins everything; removal
        # drops stale pins so a removed tool re-appearing is treated as new).
        self._data[server] = fingerprints
        self._save()
        return result

    def clear(self, server: str | None = None) -> None:
        if server is None:
            self._data.clear()
        else:
            self._data.pop(server, None)
        self._save()
