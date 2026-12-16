"""Deterministic fakes for harness tests (no network, no real API keys)."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from echo_agent.models.provider import LLMProvider, LLMResponse
from echo_agent.tools import Tool, ToolExecutionContext, ToolResult


class FakeClock:
    """Controllable monotonic/epoch clock for budgets, breakers and approvals."""

    def __init__(self, start: float = 1000.0) -> None:
        self.now = float(start)

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += float(seconds)
        return self.now

    def set(self, value: float) -> None:
        self.now = float(value)


class RecordedLLMProvider(LLMProvider):
    """Replays a recorded script of LLM responses and records every request."""

    def __init__(
        self,
        script: list[LLMResponse] | None = None,
        *,
        model: str = "recorded-model",
        on_call: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
    ) -> None:
        super().__init__()
        self._script = list(script or [])
        self._model = model
        self.requests: list[dict[str, Any]] = []
        self._on_call = on_call

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        tool_choice: str | dict | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        self.requests.append({
            "messages": messages,
            "tools": tools,
            "model": model,
            "tool_choice": tool_choice,
            "kwargs": kwargs,
        })
        if self._on_call is not None:
            maybe = self._on_call(self.requests[-1])
            if asyncio.iscoroutine(maybe):
                await maybe
        if not self._script:
            return LLMResponse(content="done", finish_reason="stop", model=self._model)
        return self._script.pop(0)

    async def chat_stream_with_retry(self, **kwargs: Any) -> LLMResponse:  # type: ignore[override]
        return await self.chat(
            kwargs.get("messages") or [],
            tools=kwargs.get("tools"),
            model=kwargs.get("model"),
            tool_choice=kwargs.get("tool_choice"),
        )

    def get_default_model(self) -> str:
        return self._model


class RecordedToolProvider:
    """Deterministic tool executor with call accounting and optional failure hooks."""

    def __init__(
        self,
        *,
        outputs: dict[str, str] | None = None,
        fail_tools: set[str] | None = None,
        on_execute: Callable[[str, dict[str, Any], int], Awaitable[None] | None] | None = None,
    ) -> None:
        self.outputs = dict(outputs or {})
        self.fail_tools = set(fail_tools or set())
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self._on_execute = on_execute

    async def execute(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        self.calls.append((name, dict(arguments)))
        if self._on_execute is not None:
            maybe = self._on_execute(name, arguments, len(self.calls))
            if asyncio.iscoroutine(maybe):
                await maybe
        if name in self.fail_tools:
            return ToolResult(success=False, error=f"recorded failure for {name}", error_kind="dependency")
        return ToolResult(success=True, output=self.outputs.get(name, f"{name}:ok"))


class CountingTool(Tool):
    """Real Tool subclass used to exercise ToolRegistry's durable boundary."""

    def __init__(
        self,
        name: str,
        *,
        effect: str = "",
        read_only: bool = False,
        replay_safe: bool = False,
        fail_first: bool = False,
    ) -> None:
        self.name = name
        self.description = f"counting tool {name}"
        self.parameters = {"type": "object", "properties": {"value": {"type": "string"}}}
        self.effect = effect
        self.replay_safe = replay_safe
        self._read_only = read_only
        self.fail_first = fail_first
        self.calls: list[dict[str, Any]] = []

    def execution_mode(self, params: dict[str, Any]) -> str:
        return "read_only" if self._read_only else "side_effect"

    async def execute(
        self, params: dict[str, Any], ctx: ToolExecutionContext | None = None,
    ) -> ToolResult:
        self.calls.append(dict(params))
        if self.fail_first and len(self.calls) == 1:
            return ToolResult(success=False, error="first call failed", error_kind="business")
        return ToolResult(success=True, output=f"{self.name}:{len(self.calls)}")
