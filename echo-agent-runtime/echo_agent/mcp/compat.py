"""MCP protocol compatibility (2026-07-28 stateless Streamable HTTP).

Keeps the version matrix in one place so client initialize, transport headers
and discovery helpers agree. Backward compatible with 2025-11-25 and
2025-06-18 (and older 2025-03-26 / 2024-11-05).
"""

from __future__ import annotations

from typing import Any

PROTOCOL_2026_07_28 = "2026-07-28"
PROTOCOL_2025_11_25 = "2025-11-25"
PROTOCOL_2025_06_18 = "2025-06-18"
PROTOCOL_2025_03_26 = "2025-03-26"
PROTOCOL_2024_11_05 = "2024-11-05"

# Ordered newest → oldest.
SUPPORTED_VERSIONS: tuple[str, ...] = (
    PROTOCOL_2026_07_28,
    PROTOCOL_2025_11_25,
    PROTOCOL_2025_06_18,
    PROTOCOL_2025_03_26,
    PROTOCOL_2024_11_05,
)
DISCOVER_METHOD = "server/discover"
STATELESS_VERSIONS = frozenset({PROTOCOL_2026_07_28})


def is_supported(version: str) -> bool:
    return version in SUPPORTED_VERSIONS


def is_stateless(version: str) -> bool:
    return version in STATELESS_VERSIONS


def negotiate_protocol_version(server_versions: Any, *, requested: str = PROTOCOL_2026_07_28) -> str:
    """Pick the newest revision both sides speak, preferring ours."""
    if is_supported(requested) and (not server_versions or requested in server_versions):
        return requested
    for version in SUPPORTED_VERSIONS:
        if server_versions and version in server_versions:
            return version
    return requested if is_supported(requested) else PROTOCOL_2025_06_18


def uses_session_header(version: str) -> bool:
    """Stateless 2026-07-28 sends no Mcp-Session-Id header."""
    return not is_stateless(version)


def build_discover_request(request_id: int | str = 1, *, client_info: dict[str, Any] | None = None) -> dict[str, Any]:
    params: dict[str, Any] = {}
    if client_info:
        params["clientInfo"] = client_info
    return {"jsonrpc": "2.0", "id": request_id, "method": DISCOVER_METHOD, "params": params}


def parse_discover_response(result: Any) -> dict[str, Any]:
    """Normalize a server/discover result (capabilities, tools, versions)."""
    if not isinstance(result, dict):
        return {"capabilities": {}, "tools": [], "protocol_versions": list(SUPPORTED_VERSIONS)}
    versions = result.get("protocolVersions") or result.get("supportedVersions") or []
    if isinstance(versions, str):
        versions = [versions]
    return {
        "server_info": result.get("serverInfo", {}) or {},
        "capabilities": result.get("capabilities", {}) or {},
        "tools": result.get("tools", []) or [],
        "protocol_versions": list(versions),
        "raw": result,
    }
