"""Runtime-enforced hard budgets for a single durable run.

All limits are checked by deterministic runtime code, not by prompt wording.
Wall time uses a monotonic clock (injectable for deterministic tests), and a
halt captures accounting information for diagnosis.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager, nullcontext
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class BudgetLimits:
    max_steps: int = 40
    max_input_tokens: int = 0
    max_output_tokens: int = 0
    max_cost_usd: float = 0.0
    max_wall_time_sec: float = 0.0

    @classmethod
    def from_mapping(cls, data: Any, *, default_steps: int = 40) -> "BudgetLimits":
        if not isinstance(data, dict):
            max_steps = getattr(data, "max_steps", default_steps)
            max_input = getattr(data, "max_input_tokens", 0)
            max_output = getattr(data, "max_output_tokens", 0)
            max_cost = getattr(data, "max_cost_usd", 0.0)
            max_wall = getattr(data, "max_wall_time_sec", 0.0)
        else:
            max_steps = data.get("max_steps", default_steps)
            max_input = data.get("max_input_tokens", 0)
            max_output = data.get("max_output_tokens", 0)
            max_cost = data.get("max_cost_usd", 0.0)
            max_wall = data.get("max_wall_time_sec", 0.0)

        def _int(value: Any, fallback: int) -> int:
            if isinstance(value, bool) or not isinstance(value, int):
                return fallback
            return max(0, value)

        def _float(value: Any, fallback: float) -> float:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return fallback
            return max(0.0, float(value))

        steps = _int(max_steps, default_steps)
        return cls(
            max_steps=steps if steps > 0 else default_steps,
            max_input_tokens=_int(max_input, 0),
            max_output_tokens=_int(max_output, 0),
            max_cost_usd=_float(max_cost, 0.0),
            max_wall_time_sec=_float(max_wall, 0.0),
        )


class HardBudgetExceeded(Exception):
    """Raised when a runtime-enforced budget limit is crossed."""

    def __init__(
        self,
        kind: str,
        *,
        limit: float,
        actual: float,
        message: str = "",
        checkpoint: dict[str, Any] | None = None,
    ) -> None:
        self.kind = kind
        self.limit = limit
        self.actual = actual
        self.checkpoint = checkpoint or {}
        self.message = message or (
            f"run budget exceeded: {kind} limit={limit} actual={actual}"
        )
        super().__init__(self.message)


class RunBudget:
    """Per-run counters and hard enforcement."""

    def __init__(
        self,
        limits: BudgetLimits | None = None,
        *,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.limits = limits or BudgetLimits()
        self._clock = clock or time.monotonic
        self.started_at = float(self._clock())
        self.steps = 0
        self.input_tokens = 0
        self.output_tokens = 0
        self.cost_usd = 0.0
        self._model_lock = asyncio.Lock()
        self.halted = False
        self.halt_reason: dict[str, Any] | None = None

    def elapsed(self) -> float:
        return max(0.0, float(self._clock()) - self.started_at)

    def _exceed(self, kind: str, limit: float, actual: float) -> None:
        self.halted = True
        self.halt_reason = {"kind": kind, "limit": limit, "actual": actual}
        checkpoint = self.checkpoint()
        raise HardBudgetExceeded(
            kind,
            limit=limit,
            actual=actual,
            message=(
                f"运行预算已耗尽（{kind}: 已用 {actual}，上限 {limit}），本轮已停止，请核对已完成的操作。"
            ),
            checkpoint=checkpoint,
        )

    def check(self) -> None:
        """Enforce every limit; raises :class:`HardBudgetExceeded` on violation."""
        if self.halted and self.halt_reason:
            self._exceed(**self.halt_reason)
        limits = self.limits
        if limits.max_steps > 0 and self.steps > limits.max_steps:
            self._exceed("max_steps", float(limits.max_steps), float(self.steps))
        if limits.max_input_tokens > 0 and self.input_tokens > limits.max_input_tokens:
            self._exceed("max_input_tokens", float(limits.max_input_tokens), float(self.input_tokens))
        if limits.max_output_tokens > 0 and self.output_tokens > limits.max_output_tokens:
            self._exceed("max_output_tokens", float(limits.max_output_tokens), float(self.output_tokens))
        if limits.max_cost_usd > 0 and self.cost_usd > limits.max_cost_usd:
            self._exceed("max_cost_usd", float(limits.max_cost_usd), float(self.cost_usd))
        if limits.max_wall_time_sec > 0 and self.elapsed() >= limits.max_wall_time_sec:
            self._exceed("max_wall_time_sec", float(limits.max_wall_time_sec), float(self.elapsed()))

    def remaining_seconds(self) -> float | None:
        limit = self.limits.max_wall_time_sec
        if limit <= 0:
            return None
        return max(0.0, limit - self.elapsed())

    @asynccontextmanager
    async def model_window(self, messages: Any, tools: Any) -> AsyncIterator[int | None]:
        """Bound the wait and request together. Settle usage before admitting
        the next worker when multiple calls draw on a finite shared balance.
        """
        from echo_agent.harness.context_budget import estimate_text_tokens
        from echo_agent.harness.events import canonical_json

        limits = self.limits
        metered = limits.max_input_tokens or limits.max_output_tokens or limits.max_cost_usd
        deadline = asyncio.timeout(self.remaining_seconds())
        try:
            async with deadline:
                async with self._model_lock if metered else nullcontext():
                    self.check()
                    if limits.max_input_tokens:
                        estimate = estimate_text_tokens(canonical_json({"messages": messages, "tools": tools}))
                        if self.input_tokens + estimate > limits.max_input_tokens:
                            self._exceed("max_input_tokens", limits.max_input_tokens, self.input_tokens + estimate)
                    if limits.max_cost_usd and self.cost_usd >= limits.max_cost_usd:
                        self._exceed("max_cost_usd", limits.max_cost_usd, self.cost_usd)
                    cap = None
                    if limits.max_output_tokens:
                        cap = limits.max_output_tokens - self.output_tokens
                        if cap <= 0:
                            self._exceed("max_output_tokens", limits.max_output_tokens, self.output_tokens)
                    yield cap
        except TimeoutError:
            if deadline.expired():
                self._exceed("max_wall_time_sec", limits.max_wall_time_sec, self.elapsed())
            raise

    def begin_step(self) -> int:
        self.steps += 1
        self.check()
        return self.steps

    def check_wall_time(self) -> None:
        limit = self.limits.max_wall_time_sec
        if limit > 0 and self.elapsed() >= limit:
            self._exceed("max_wall_time_sec", float(limit), float(self.elapsed()))

    def record_llm_usage(
        self,
        *,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cost_usd: float = 0.0,
    ) -> None:
        self.input_tokens += max(0, int(input_tokens or 0))
        self.output_tokens += max(0, int(output_tokens or 0))
        self.cost_usd += max(0.0, float(cost_usd or 0.0))
        self.check()

    def snapshot(self) -> dict[str, Any]:
        return {
            "limits": {
                "max_steps": self.limits.max_steps,
                "max_input_tokens": self.limits.max_input_tokens,
                "max_output_tokens": self.limits.max_output_tokens,
                "max_cost_usd": self.limits.max_cost_usd,
                "max_wall_time_sec": self.limits.max_wall_time_sec,
            },
            "steps": self.steps,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cost_usd": round(self.cost_usd, 8),
            "elapsed_sec": round(self.elapsed(), 6),
            "halted": self.halted,
        }

    def checkpoint(self) -> dict[str, Any]:
        return {"budget": self.snapshot(), "halt_reason": self.halt_reason}
