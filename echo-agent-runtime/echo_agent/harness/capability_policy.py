"""Capability declarations and policy evaluation for the unified tool pipeline.

Evaluates a tool call against declared capabilities plus optional operator
allowlists:
  * workspace path allowlist (filesystem tools)
  * network domain allowlist (network tools)
  * command allow / ask / deny rules (process/code execution tools)
"""

from __future__ import annotations

import shlex
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from echo_agent.security.capabilities import tool_capabilities

_PATH_TOOLS = frozenset({
    "read_file", "write_file", "edit_file", "patch", "list_dir", "search_files",
    "read_document", "send_file", "read_spill", "attachment_list", "attachment_delete",
    "knowledge_index",
})
_NETWORK_TOOLS = frozenset({"web_fetch", "web_search", "image_generate", "text_to_speech"})
_COMMAND_TOOLS = frozenset({"exec", "process", "execute_code", "skill_run"})
_PATH_KEYS = ("path", "paths", "file_path", "cwd", "workspace", "root", "target")
_NETWORK_KEYS = ("url", "urls", "endpoint", "base_url")
_COMMAND_KEYS = ("command", "cmd", "script", "code")


@dataclass(frozen=True)
class CapabilityDecision:
    allowed: bool
    action: str  # "allow" | "ask" | "deny"
    reason: str = ""
    capability: str = ""
    detail: dict[str, Any] = field(default_factory=dict)


class CapabilityPolicy:
    """Deterministic capability policy shared by tool pipeline and tests."""

    def __init__(
        self,
        *,
        workspace_root: str | Path | None = None,
        allowed_paths: list[str] | tuple[str, ...] | None = None,
        network_domains: list[str] | tuple[str, ...] | None = None,
        command_allowlist: list[str] | tuple[str, ...] = (),
        command_asklist: list[str] | tuple[str, ...] = (),
        command_denylist: list[str] | tuple[str, ...] = (),
        default_command_policy: str = "allow",
        denied_capabilities: set[str] | frozenset[str] = frozenset(),
    ) -> None:
        self.workspace_root = Path(workspace_root).resolve() if workspace_root else None
        self.allowed_paths = [Path(p).resolve() for p in (allowed_paths or [])]
        self.network_domains = [d.strip().lower() for d in network_domains] if network_domains is not None else None
        self.command_allowlist = [c.strip() for c in command_allowlist]
        self.command_asklist = [c.strip() for c in command_asklist]
        self.command_denylist = [c.strip() for c in command_denylist]
        self.default_command_policy = default_command_policy if default_command_policy in {"allow", "ask", "deny"} else "allow"
        self.denied_capabilities = frozenset(denied_capabilities)

    def evaluate(self, tool_name: str, arguments: dict[str, Any] | None) -> CapabilityDecision:
        args = dict(arguments or {})
        caps = tool_capabilities(tool_name)
        for cap in caps:
            if cap in self.denied_capabilities:
                return CapabilityDecision(False, "deny", f"capability '{cap}' is denied by policy", cap)

        if "fs.read" in caps or "fs.write" in caps or tool_name in _PATH_TOOLS:
            decision = self._check_paths(tool_name, args, write="fs.write" in caps)
            if decision is not None:
                return decision

        if "network.outbound" in caps or tool_name in _NETWORK_TOOLS:
            decision = self._check_network(tool_name, args)
            if decision is not None:
                return decision

        if "process.exec" in caps or "code.exec" in caps or tool_name in _COMMAND_TOOLS:
            decision = self._check_command(tool_name, args)
            if decision is not None:
                return decision

        return CapabilityDecision(True, "allow", "allowed", "")

    # ── path allowlist ────────────────────────────────────────────────────
    def _allowed_roots(self) -> list[Path]:
        roots: list[Path] = []
        if self.workspace_root is not None:
            roots.append(self.workspace_root)
        roots.extend(self.allowed_paths)
        return roots

    def _is_path_allowed(self, raw_path: str) -> bool:
        roots = self._allowed_roots()
        if not roots:
            return True
        target = Path(raw_path).expanduser()
        if not target.is_absolute():
            target = (self.workspace_root or Path.cwd()) / target
        try:
            resolved = target.resolve()
        except OSError:
            resolved = target
        for root in roots:
            try:
                resolved.relative_to(root)
                return True
            except ValueError:
                continue
        # A write outside the workspace/allowlist is always rejected; reads are
        # also restricted when an explicit allowlist/workspace root is present.
        return False

    def _check_paths(self, tool_name: str, args: dict[str, Any], *, write: bool) -> CapabilityDecision | None:
        if not self._allowed_roots():
            return None
        for key in _PATH_KEYS:
            if key not in args:
                continue
            values = args[key]
            items = values if isinstance(values, (list, tuple)) else [values]
            for value in items:
                if not isinstance(value, (str, Path)) or not str(value).strip():
                    continue
                text = str(value)
                # Skip clearly non-path params such as content keys; path tools
                # only carry actual path arguments.
                if not self._is_path_allowed(text):
                    return CapabilityDecision(
                        False, "deny",
                        f"path '{text}' is outside the workspace/allowlist",
                        "fs.write" if write else "fs.read",
                        {"path": text},
                    )
        return None

    # ── network domain allowlist ──────────────────────────────────────────
    def _check_network(self, tool_name: str, args: dict[str, Any]) -> CapabilityDecision | None:
        if self.network_domains is None:
            return None
        urls: list[str] = []
        for key in _NETWORK_KEYS:
            value = args.get(key)
            if isinstance(value, str) and value.strip():
                urls.append(value)
            elif isinstance(value, (list, tuple)):
                urls.extend(str(v) for v in value if str(v).strip())
        if not urls:
            # Search/query tools have no explicit URL; domain allowlist cannot
            # be enforced for them, treat as ask when allowlist is empty.
            return CapabilityDecision(
                True, "ask", "network target cannot be determined", "network.outbound",
            )
        for url in urls:
            parsed = urlparse(url if "://" in url else f"https://{url}")
            host = (parsed.hostname or "").lower()
            if not host or not self._domain_allowed(host):
                return CapabilityDecision(
                    False, "deny",
                    f"network domain '{host or url}' is not in the allowlist",
                    "network.outbound",
                    {"domain": host},
                )
        return None

    def _domain_allowed(self, host: str) -> bool:
        for pattern in self.network_domains or []:
            if pattern in {"*", host}:
                return True
            if pattern.startswith("*.") and host.endswith(pattern[1:]):
                return True
            if pattern.startswith(".") and (host == pattern[1:] or host.endswith(pattern)):
                return True
        return False

    # ── command allow / ask / deny ────────────────────────────────────────
    def _command_text(self, args: dict[str, Any]) -> str:
        for key in _COMMAND_KEYS:
            value = args.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
            if isinstance(value, (list, tuple)):
                return " ".join(str(v) for v in value)
        return ""

    def _check_command(self, tool_name: str, args: dict[str, Any]) -> CapabilityDecision | None:
        command = self._command_text(args)
        if not command:
            return None
        for rule in self.command_denylist:
            if _rule_matches(rule, command):
                return CapabilityDecision(
                    False, "deny", f"command matches deny rule '{rule}'",
                    "process.exec", {"command": command},
                )
        for rule in self.command_asklist:
            if _rule_matches(rule, command):
                return CapabilityDecision(
                    True, "ask", f"command matches ask rule '{rule}'",
                    "process.exec", {"command": command},
                )
        for rule in self.command_allowlist:
            if _rule_matches(rule, command):
                return CapabilityDecision(True, "allow", "command allowed", "process.exec")
        if self.default_command_policy == "deny":
            return CapabilityDecision(False, "deny", "command not in allowlist", "process.exec")
        if self.default_command_policy == "ask":
            return CapabilityDecision(True, "ask", "command requires confirmation", "process.exec")
        return CapabilityDecision(True, "allow", "allowed", "process.exec")


def _rule_matches(rule: str, command: str) -> bool:
    rule = rule.strip()
    if not rule:
        return False
    try:
        tokens = shlex.split(command)
    except ValueError:
        tokens = command.split()
    first = tokens[0] if tokens else ""
    if rule.endswith("*"):
        prefix = rule[:-1]
        return command.startswith(prefix) or first.startswith(prefix)
    return first == rule or command == rule or command.startswith(rule + " ")
