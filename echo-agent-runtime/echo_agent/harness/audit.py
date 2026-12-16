"""Tamper-evident, redacted append-only audit log.

Each record includes the SHA-256 hash of the previous record, so deleting or
altering any earlier line breaks verification of every later line. Payloads are
redacted before hashing/writing so secrets never enter the chain.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_SECRET_KEY_RE = re.compile(
    r"(?i)(password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|"
    r"private[_-]?key|credential|cookie|session[_-]?id|otp|pin)"
)
_SECRET_VALUE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)(sk-[a-z0-9]{12,})"), "[REDACTED_API_KEY]"),
    (re.compile(r"(?i)(ghp_[A-Za-z0-9]{20,})"), "[REDACTED_TOKEN]"),
    (re.compile(r"(?i)(AKIA[0-9A-Z]{16})"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}"), r"\1[REDACTED]"),
    (re.compile(r"(?i)((?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*)[^\s,;\"']+"), r"\1[REDACTED]"),
    (re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"), "[REDACTED_PRIVATE_KEY]"),
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), "[REDACTED_EMAIL]"),
    # International numbers, mainland mobile/landline and formatted NANP.
    # Bare project IDs and ISO dates are common in model-visible tool output.
    (re.compile(r"(?<!\d)(?:\+[1-9](?:[ -]?\d){7,14}|1[3-9]\d[ -]?\d{4}[ -]?\d{4}"
                r"|0\d{2,3}-\d{7,8}|\(?\d{3}\)?[ -]\d{3}[ -]\d{4})(?!\d)"), "[REDACTED_PHONE]"),
    (re.compile(r"(?i)(?:phone|mobile|tel|电话|手机)\s*[:=：]?\s*\d(?:[ -]?\d){6,14}(?!\d)"),
     "[REDACTED_PHONE]"),
]


def redact_value(value: Any) -> Any:
    if isinstance(value, dict):
        redacted: dict[str, Any] = {}
        for key, item in value.items():
            if isinstance(key, str) and key.lower() in {
                "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens", "total_tokens",
                "max_tokens", "max_input_tokens", "max_output_tokens", "cache_read_input_tokens",
                "cache_creation_input_tokens", "tokens_before", "tokens_after", "used_tokens",
            } and isinstance(item, (int, float)):
                redacted[key] = item
            elif isinstance(key, str) and _SECRET_KEY_RE.search(key):
                redacted[key] = "[REDACTED]"
            else:
                redacted[key] = redact_value(item)
        return redacted
    if isinstance(value, list):
        return [redact_value(item) for item in value]
    if isinstance(value, tuple):
        return [redact_value(item) for item in value]
    if isinstance(value, str):
        text = value
        for pattern, replacement in _SECRET_VALUE_PATTERNS:
            text = pattern.sub(replacement, text)
        return text
    return value


def sanitize_output(text: str) -> str:
    """Redact secrets/PII from model-visible tool output."""
    result: Any = redact_value(str(text or ""))
    return str(result)


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


class TamperEvidentAuditLog:
    """Hash-chained JSONL audit log with redaction and optional HMAC signing."""

    GENESIS_HASH = "0" * 64

    def __init__(self, path: str | Path, *, hmac_key: str = "") -> None:
        self.path = Path(path)
        self._hmac_key = hmac_key
        self._lock = threading.Lock()

    def _last_hash(self) -> str:
        if not self.path.exists():
            return self.GENESIS_HASH
        try:
            # Only the final non-empty line is needed. Do not read the entire
            # history on every tool invocation.
            with self.path.open("rb") as handle:
                pos = handle.seek(0, 2)
                tail = b""
                while pos:
                    size = min(pos, 4096)
                    pos -= size
                    handle.seek(pos)
                    tail = (handle.read(size) + tail).rstrip()
                    start = tail.rfind(b"\n")
                    if start >= 0 or not pos:
                        if tail:
                            return str(json.loads(tail[start + 1:])["hash"])
                        break
        except Exception:
            return self.GENESIS_HASH
        return self.GENESIS_HASH

    def _hash_record(self, record: dict[str, Any]) -> str:
        payload = canonical_json(record)
        if self._hmac_key:
            import hmac

            return hmac.new(self._hmac_key.encode(), payload.encode(), hashlib.sha256).hexdigest()
        return hashlib.sha256(payload.encode()).hexdigest()

    def append(self, event: str, payload: dict[str, Any] | None = None, *, actor: str = "") -> dict[str, Any]:
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            record: dict[str, Any] = {
                "ts": datetime.now(timezone.utc).isoformat(),
                "event": event,
                "actor": actor,
                "payload": redact_value(payload or {}),
                "prev_hash": self._last_hash(),
            }
            record["hash"] = self._hash_record(record)
            with self.path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False, sort_keys=True, default=str) + "\n")
            return record

    def verify(self) -> tuple[bool, str]:
        """Verify the full chain; returns (ok, reason)."""
        if not self.path.exists():
            return True, "empty"
        prev = self.GENESIS_HASH
        try:
            lines = self.path.read_text(encoding="utf-8").splitlines()
        except OSError as exc:
            return False, f"unreadable: {exc}"
        for index, line in enumerate(lines, start=1):
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                return False, f"line {index}: invalid JSON"
            if record.get("prev_hash") != prev:
                return False, f"line {index}: prev_hash mismatch"
            expected = record.get("hash")
            candidate = {key: value for key, value in record.items() if key != "hash"}
            if self._hash_record(candidate) != expected:
                return False, f"line {index}: hash mismatch"
            prev = str(expected or "")
        return True, "ok"
