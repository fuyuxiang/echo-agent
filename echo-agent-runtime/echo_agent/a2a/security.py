"""A2A signed agent cards (HMAC-SHA256) and card verification."""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any

SIGNATURE_ALGORITHM = "HMAC-SHA256"
SIGNATURE_FIELD = "signature"


def _canonical(payload: dict[str, Any]) -> bytes:
    unsigned = {key: value for key, value in payload.items() if key != SIGNATURE_FIELD}
    return json.dumps(unsigned, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sign_agent_card(card: dict[str, Any], secret: str, *, key_id: str = "") -> dict[str, Any]:
    """Return a copy of the card dict with an HMAC signature block."""
    if not secret:
        raise ValueError("signing secret is required")
    signed = {key: value for key, value in card.items() if key != SIGNATURE_FIELD}
    digest = hmac.new(secret.encode("utf-8"), _canonical(signed), hashlib.sha256).hexdigest()
    signed[SIGNATURE_FIELD] = {
        "algorithm": SIGNATURE_ALGORITHM,
        "keyId": key_id,
        "value": digest,
    }
    return signed


def verify_agent_card(card: dict[str, Any], secret: str) -> bool:
    """Verify a signed card; False on missing signature, wrong algorithm or mismatch."""
    if not secret or not isinstance(card, dict):
        return False
    signature = card.get(SIGNATURE_FIELD)
    if not isinstance(signature, dict):
        return False
    if signature.get("algorithm") != SIGNATURE_ALGORITHM:
        return False
    expected = hmac.new(secret.encode("utf-8"), _canonical(card), hashlib.sha256).hexdigest()
    return hmac.compare_digest(str(signature.get("value", "")), expected)


#: Safe default tool allowlist for remote A2A tenant sessions.
DEFAULT_TENANT_ALLOWED_TOOLS = frozenset({
    "read_file", "list_dir", "search_files", "read_document", "attachment_list",
    "send_file", "knowledge_search", "skills_list", "skill_view", "load_skill",
    "session_search", "todo", "clarify", "message", "notify",
})
