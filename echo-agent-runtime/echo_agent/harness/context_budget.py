"""Layered token-budget assembly for the context stage (Phase 2).

Allocates a hard token budget across named context layers (system, tools,
memory, skills, retrieval, history) with fixed shares and priorities. Each
layer has an independent ceiling so a noisy layer (huge skill inventory, long
retrieval, long history) cannot crowd out the rest; overflow is trimmed inside
that layer instead of failing the whole prompt.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

TRUNCATION_MARKER = "\n...[truncated by context budget]...\n"

# Shares sum to 1.0. Priorities are informational (higher = more protected)
# and drive the order layers are fitted when ``HARD_TOTAL`` overflow handling
# runs; per-layer caps are the primary mechanism.
DEFAULT_LAYER_SHARES: dict[str, float] = {
    "system": 0.30,
    "tools": 0.15,
    "memory": 0.12,
    "skills": 0.08,
    "retrieval": 0.10,
    "history": 0.25,
}
DEFAULT_LAYER_PRIORITIES: dict[str, int] = {
    "system": 100,
    "tools": 90,
    "skills": 80,
    "memory": 70,
    "retrieval": 60,
    "history": 40,
}


def estimate_text_tokens(text: str) -> int:
    if not text:
        return 0
    return len(text) // 4 + 4


@dataclass
class LayerUsage:
    name: str
    limit: int
    used: int = 0
    truncated: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "limit": self.limit,
            "used": self.used,
            "truncated": self.truncated,
        }


@dataclass
class LayeredTokenBudget:
    """Token budget split into independent named layers."""

    total_tokens: int
    shares: dict[str, float] = field(default_factory=lambda: dict(DEFAULT_LAYER_SHARES))
    priorities: dict[str, int] = field(default_factory=lambda: dict(DEFAULT_LAYER_PRIORITIES))
    caps: dict[str, int] = field(default_factory=dict)
    estimator: Callable[[str], int] = estimate_text_tokens
    _usage: dict[str, LayerUsage] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.total_tokens = max(0, int(self.total_tokens))
        for name, share in self.shares.items():
            if name in self.caps:
                limit = max(1, int(self.caps[name]))
            else:
                limit = max(1, int(self.total_tokens * float(share)))
            self._usage[name] = LayerUsage(name=name, limit=limit)

    @property
    def unlimited(self) -> bool:
        return self.total_tokens <= 0

    def limit(self, layer: str) -> int:
        if self.unlimited:
            return 10**12
        if layer in self.caps:
            limit = max(1, int(self.caps[layer]))
            usage = self._usage.get(layer)
            if usage is None:
                self._usage[layer] = LayerUsage(name=layer, limit=limit)
            else:
                usage.limit = limit
            return limit
        usage = self._usage.get(layer)
        if usage is None:
            usage = LayerUsage(name=layer, limit=max(1, int(self.total_tokens * 0.1)))
            self._usage[layer] = usage
        return usage.limit

    def fits(self, layer: str, text: str) -> bool:
        return self.estimator(text) <= self.limit(layer)

    def fit_text(self, layer: str, text: str, *, preserve_tail: bool = False) -> str:
        """Trim ``text`` to the layer's token ceiling."""
        if not text or self.unlimited:
            if text:
                self._record(layer, self.estimator(text), False)
            return text
        limit = self.limit(layer)
        tokens = self.estimator(text)
        if tokens <= limit:
            self._record(layer, tokens, False)
            return text

        marker = TRUNCATION_MARKER if self.estimator(TRUNCATION_MARKER) <= limit else ""
        low, high = 0, len(text)
        trimmed = marker
        while low <= high:
            n = (low + high) // 2
            tail = n - n // 3 if preserve_tail else 0
            candidate = text[:n - tail] + marker + (text[-tail:] if tail else "")
            if self.estimator(candidate) <= limit:
                trimmed = candidate
                low = n + 1
            else:
                high = n - 1
        self._record(layer, self.estimator(trimmed), True)
        return trimmed

    def fit_messages(
        self,
        layer: str,
        messages: list[dict[str, Any]],
        *,
        message_estimator: Callable[[dict[str, Any]], int] | None = None,
    ) -> list[dict[str, Any]]:
        """Keep the newest messages that fit the layer's ceiling."""
        if self.unlimited or not messages:
            if messages:
                self._record(
                    layer,
                    sum(self._estimate_message(m, message_estimator) for m in messages),
                    False,
                )
            return list(messages)
        limit = self.limit(layer)
        est = message_estimator or self._default_message_tokens
        # A turn is indivisible. In particular, do not detach tool responses
        # from their assistant or the acknowledgement from its summary.
        turns: list[list[dict[str, Any]]] = []
        costs: list[int] = []
        summary = -1
        for message in messages:
            if not turns and message.get("role") == "tool":
                continue
            if not turns or message.get("role") == "user":
                turns.append([])
                costs.append(0)
            if message.get("compaction_block") or str(message.get("content", "")).startswith(
                "[Conversation Summary — Reference Material]"
            ):
                summary = len(turns) - 1
            turns[-1].append(message)
            try:
                costs[-1] += max(0, int(est(message)))
            except (TypeError, ValueError):
                costs[-1] += self._default_message_tokens(message)
        selected: set[int] = set()
        used = 0
        if summary >= 0 and costs[summary] <= limit:
            selected.add(summary)
            used = costs[summary]
        for i in reversed(range(len(turns))):
            if i in selected:
                continue
            if used + costs[i] > limit:
                break
            selected.add(i)
            used += costs[i]
        kept = [m for i, turn in enumerate(turns) if i in selected for m in turn]
        self._record(layer, used, len(kept) < len(messages))
        return kept

    def account_tokens(self, layer: str, tokens: int) -> None:
        """Record externally measured usage for a layer (e.g. tool schemas)."""
        if self.unlimited:
            return
        usage = self._usage.get(layer)
        if usage is None:
            usage = LayerUsage(name=layer, limit=self.limit(layer))
            self._usage[layer] = usage
        usage.used += max(0, int(tokens))
        if usage.used > usage.limit:
            usage.truncated = True

    def snapshot(self) -> dict[str, Any]:
        return {
            "total_tokens": self.total_tokens,
            "layers": {
                name: usage.to_dict()
                for name, usage in self._usage.items()
            },
        }

    def _record(self, layer: str, tokens: int, truncated: bool) -> None:
        if self.unlimited:
            return
        usage = self._usage.get(layer)
        if usage is None:
            usage = LayerUsage(name=layer, limit=self.limit(layer))
            self._usage[layer] = usage
        try:
            amount = max(0, int(tokens))
        except (TypeError, ValueError):
            amount = 0
        usage.used += amount
        usage.truncated = usage.truncated or truncated

    def _estimate_message(self, message: dict[str, Any], estimator: Callable[[dict[str, Any]], int] | None) -> int:
        if estimator is not None:
            return estimator(message)
        return self._default_message_tokens(message)

    @staticmethod
    def _default_message_tokens(message: dict[str, Any]) -> int:
        content = message.get("content", "")
        if isinstance(content, list):
            text = " ".join(str(block.get("text", "")) for block in content if isinstance(block, dict))
        else:
            text = str(content or "")
        tokens = len(text) // 4 + 4
        for tc in message.get("tool_calls", []) or []:
            func = tc.get("function", {}) if isinstance(tc, dict) else {}
            args = func.get("arguments", "")
            tokens += (len(str(func.get("name", ""))) + len(str(args))) // 4
        return tokens
