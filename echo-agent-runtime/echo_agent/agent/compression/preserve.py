"""Preserve List — items that must survive compaction 100%.

Walks the pre-compaction message list and extracts safety constraints, user
prohibitions, unfinished plans, and key artifact paths. The compressor injects
these exact items into the typed ``CompactionBlock`` so even if the summarizer
omits them, they remain in the post-compaction context.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

_CONSTRAINT_RE = re.compile(
    r"(禁止|严禁|不得|不能|不要|不许|不可|必须|务必|仅允许|只允许|安全策略|安全约束|"
    r"never\s+do|must\s+not|mustn't|do\s+not|don't|forbidden|strictly\s+required|"
    r"security\s+(?:policy|constraint)|hard\s+constraint)",
    re.IGNORECASE,
)
_USER_PROHIBITION_RE = re.compile(
    r"(不要|别|禁止|不能|不得|不要动|不许|never|don't|do\s+not)",
    re.IGNORECASE,
)
_PLAN_RE = re.compile(
    r"(\[Plan\]|\[Plan\s*[—-]|\[Resum[e]?d?\]|^\s*-\s*\[ \]|TODO\b|"
    r"未完成|进行中|待办|下一步|unfinished|in\s+progress|next\s+steps?)",
    re.IGNORECASE | re.MULTILINE,
)
_ARTIFACT_RE = re.compile(
    r"((?:[A-Za-z]:\\[^\s，。；;]+)"
    r"|(?:(?:\.{1,2}/|/)[\w.\-/]+)"
    r"|(?:[\w.\-]+\.(?:md|py|json|ya?ml|txt|pdf|docx|xlsx|pptx|csv|ts|tsx|js|jsx|html|css|sh)))",
    re.IGNORECASE,
)

_MAX_ITEM_CHARS = 600
_MAX_ITEMS = 80


@dataclass(frozen=True)
class PreserveItem:
    kind: str  # "safety" | "user_prohibition" | "plan" | "artifact"
    message_index: int
    content: str
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "message_index": self.message_index,
            "content": self.content,
            "reason": self.reason,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "PreserveItem":
        return cls(
            kind=str(data.get("kind", "")),
            message_index=int(data.get("message_index", 0) or 0),
            content=str(data.get("content", "")),
            reason=str(data.get("reason", "")),
        )


@dataclass
class PreserveList:
    items: list[PreserveItem] = field(default_factory=list)

    def add(self, item: PreserveItem) -> None:
        if len(self.items) >= _MAX_ITEMS:
            return
        key = (item.kind, item.content)
        if any((existing.kind, existing.content) == key for existing in self.items):
            return
        self.items.append(item)

    def to_dicts(self) -> list[dict[str, Any]]:
        return [item.to_dict() for item in self.items]

    def by_kind(self, kind: str) -> list[PreserveItem]:
        return [item for item in self.items if item.kind == kind]

    def render(self) -> str:
        if not self.items:
            return ""
        lines = ["Preserved constraints / key artifacts (must remain in effect):"]
        for item in self.items:
            content = item.content.replace("\r\n", "\n").strip()
            if len(content) > _MAX_ITEM_CHARS:
                content = content[:_MAX_ITEM_CHARS].rstrip() + "…"
            content = " ".join(content.splitlines())
            lines.append(f"- [{item.kind}] {content}")
        return "\n".join(lines)


def _message_text(message: dict[str, Any]) -> str:
    content = message.get("content", "")
    if isinstance(content, list):
        parts = [str(block.get("text", "")) for block in content if isinstance(block, dict)]
        return "\n".join(part for part in parts if part)
    return str(content or "")


def build_preserve_list(messages: list[dict[str, Any]]) -> PreserveList:
    result = PreserveList()
    for index, message in enumerate(messages):
        role = str(message.get("role", "") or "")
        text = _message_text(message).strip()
        if role == "system" and text.lower().startswith("preserved constraints"):
            # Our own previously injected preserve block: keep it forward.
            result.add(PreserveItem("safety", index, text, "previous preserved block"))
            continue
        if not text:
            continue
        if role in {"system", "developer"}:
            result.add(PreserveItem("safety", index, text, "system directive"))
            continue
        if _CONSTRAINT_RE.search(text):
            kind = "user_prohibition" if role == "user" and _USER_PROHIBITION_RE.search(text) else "safety"
            result.add(PreserveItem(kind, index, text, "constraint keyword"))
        if _PLAN_RE.search(text):
            result.add(PreserveItem("plan", index, text, "unfinished plan/task state"))
        for match in _ARTIFACT_RE.finditer(text):
            artifact = match.group(1)
            if artifact and not artifact.startswith("http"):
                result.add(PreserveItem(
                    "artifact", index, artifact,
                    f"key path referenced in {role or 'message'}",
                ))
    return result
