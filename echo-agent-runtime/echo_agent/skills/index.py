"""Unified, budget-aware Skill Index for progressive disclosure.

Tier 0 (this index) lists skill metadata under a typed character/token budget.
Tier 1 is loading the full SKILL.md through the ``load_skill`` tool (or the
legacy ``skill_view`` tool). The index is deterministic and format-compatible
with the system-prompt skills section.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

DEFAULT_MAX_CHARS = 6000
DEFAULT_DESC_LIMIT = 100
NOTICE_RESERVE = 120


@dataclass(frozen=True)
class SkillIndexEntry:
    name: str
    description: str = ""
    category: str = ""
    version: str = "1.0.0"
    tags: tuple[str, ...] = ()
    path: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "category": self.category,
            "version": self.version,
            "tags": list(self.tags),
            "path": self.path,
        }


class SkillIndex:
    """Immutable snapshot of available skills for prompt indexing and lookup."""

    def __init__(self, entries: list[SkillIndexEntry] | None = None):
        self._entries = list(entries or [])
        self._by_name = {entry.name: entry for entry in self._entries}

    @classmethod
    def from_store(cls, skill_store: Any) -> "SkillIndex":
        if skill_store is None:
            return cls([])
        try:
            metas = skill_store.list_all()
        except Exception:
            return cls([])
        return cls.from_metadata(metas)

    @classmethod
    def from_metadata(cls, metas: Any) -> "SkillIndex":
        entries: list[SkillIndexEntry] = []
        seen: set[str] = set()
        for meta in metas or []:
            name = str(getattr(meta, "name", "") or "").strip()
            if not name or name in seen:
                continue
            seen.add(name)
            tags = getattr(meta, "tags", []) or []
            entries.append(SkillIndexEntry(
                name=name,
                description=str(getattr(meta, "description", "") or "").strip(),
                category=str(getattr(meta, "category", "") or ""),
                version=str(getattr(meta, "version", "1.0.0") or "1.0.0"),
                tags=tuple(str(tag) for tag in tags),
                path=str(getattr(meta, "path", "") or ""),
            ))
        return cls(entries)

    def __len__(self) -> int:
        return len(self._entries)

    @property
    def entries(self) -> list[SkillIndexEntry]:
        return list(self._entries)

    def get(self, name: str) -> SkillIndexEntry | None:
        return self._by_name.get(name)

    def names(self) -> list[str]:
        return [entry.name for entry in self._entries]

    def render(
        self,
        *,
        guidance: str = "",
        can_list: bool = True,
        max_chars: int = DEFAULT_MAX_CHARS,
        desc_limit: int = DEFAULT_DESC_LIMIT,
    ) -> str:
        """Render the Tier-0 index within ``max_chars`` characters.

        Over budget: truncate descriptions first, then drop tail entries with an
        explicit "N more" notice pointing at ``skills_list``.
        """
        if not self._entries:
            return f"{guidance}\n\nNo skills available yet." if guidance else ""
        header = [guidance, "", "Available skills:"] if guidance else ["Available skills:"]
        raw = [(e.name, f" [{e.category}]" if e.category else "", e.description) for e in self._entries]
        body = _render_entries(raw, desc_limit=None)
        if _joined_len(header, body) > max_chars:
            body = _render_entries(raw, desc_limit=desc_limit)
        if _joined_len(header, body) <= max_chars:
            return "\n".join(header + body)
        dropped = 0
        while body and _joined_len(header, body) > max_chars - NOTICE_RESERVE:
            body.pop()
            dropped += 1
        if dropped:
            hint = " — call `skills_list` for the complete inventory." if can_list else "."
            body.append(f"  … and {dropped} more skill(s) not listed here{hint}")
        return "\n".join(header + body)


def _render_entries(entries: list[tuple[str, str, str]], *, desc_limit: int | None) -> list[str]:
    lines: list[str] = []
    for name, tag, desc in entries:
        if desc_limit is not None and len(desc) > desc_limit:
            desc = desc[:desc_limit].rstrip() + "…"
        lines.append(f"  - {name}{tag}: {desc}" if desc else f"  - {name}{tag}")
    return lines


def _joined_len(header: list[str], body: list[str]) -> int:
    return len("\n".join(header + body))
