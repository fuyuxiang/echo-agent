"""OpenAI provider — chat completions via the openai SDK."""

from __future__ import annotations

import json
from typing import Any

from loguru import logger

from echo_agent.models.provider import (
    LLMProvider,
    LLMResponse,
    StreamDeltaCallback,
    StreamReasoningCallback,
    ToolCallRequest,
    _invoke_stream_callback,
    describe_unparseable_response,
)


class OpenAIProvider(LLMProvider):

    def __init__(self, api_key: str = "", api_base: str = "", default_model: str = "", **kwargs: Any):
        super().__init__(api_key=api_key, api_base=api_base)
        self._default_model = default_model
        self._extra_headers: dict[str, str] = kwargs.get("extra_headers", {})
        # Whether to request `stream_options={"include_usage": True}` on streaming
        # calls (needed for token counts / cost frames). Some OpenAI-compatible
        # endpoints reject the field outright; set stream_include_usage=False for
        # those. Default True preserves usage reporting on real OpenAI. Even when
        # True, chat_stream retries once WITHOUT the field before giving up on
        # streaming, so a rejecting endpoint still streams (just without usage).
        self._stream_include_usage: bool = bool(kwargs.get("stream_include_usage", True))
        self._client = self._build_client()

    def _build_client(self) -> Any:
        try:
            from openai import AsyncOpenAI
        except ImportError:
            raise ImportError("openai SDK required: pip install echo-agent[openai]")

        kwargs: dict[str, Any] = {}
        if self.api_key:
            kwargs["api_key"] = self.api_key
        if self.api_base:
            kwargs["base_url"] = self.api_base
        if self._extra_headers:
            kwargs["default_headers"] = self._extra_headers
        return AsyncOpenAI(**kwargs)

    @property
    def embedding_endpoint(self) -> str:
        """The resolved endpoint, including the SDK's environment default."""
        return str(self._client.base_url)

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        tool_choice: str | dict | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        params = self._build_params(messages, tools, model, tool_choice, **kwargs)
        # Parsing sits INSIDE the boundary. It used to be one line below the
        # try, so a response the SDK returned but we could not read raised out
        # of chat() and was caught by chat_with_retry's blanket handler, which
        # logged nothing and reported the bare AttributeError text to the user.
        try:
            resp = await self._client.chat.completions.create(**params)
            return self._parse_response(resp)
        except Exception as e:
            logger.error("OpenAI API error: {}", e)
            return LLMResponse(content=f"Error: {e}", finish_reason="error")

    async def embed(self, text: str, model: str | None = None) -> list[float] | None:
        try:
            resp = await self._client.embeddings.create(
                input=text,
                model=model or "text-embedding-3-small",
            )
            return resp.data[0].embedding
        except Exception as e:
            # DEBUG, not WARNING: many OpenAI-compatible endpoints serve chat only
            # and have no /embeddings at all, so the startup probe failing here is
            # an EXPECTED step of `memory.embedding_backend=auto` before it falls
            # back to the local model. The caller owns the visible reporting — an
            # INFO line naming the chosen backend, and a WARNING once the failure
            # circuit trips. Warning here just meant a scary line on every boot of
            # a perfectly healthy deployment.
            logger.debug("Embedding API error: {}", e)
            return None

    async def chat_stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        tool_choice: str | dict | None = None,
        on_delta: StreamDeltaCallback | None = None,
        on_reasoning: StreamReasoningCallback | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        params = self._build_params(messages, tools, model, tool_choice, **kwargs)
        params["stream"] = True
        # OpenAI-compatible streaming omits `usage` unless include_usage is set;
        # without it the final chunk carries no token counts, so cost/context/
        # model status frames never surface. A caller may override stream_options
        # explicitly (honored by _build_params); otherwise default it on unless
        # this provider was configured with stream_include_usage=False.
        if "stream_options" not in params and self._stream_include_usage:
            params["stream_options"] = {"include_usage": True}

        try:
            stream = await self._client.chat.completions.create(**params)
        except Exception as e:
            # Some OpenAI-compatible endpoints reject stream_options. Before
            # abandoning streaming entirely, retry the stream once without that
            # field — this keeps token-by-token output for such endpoints (only
            # usage/cost frames are lost). Only worth retrying if we actually
            # sent stream_options; otherwise go straight to the non-stream path.
            if params.pop("stream_options", None) is not None:
                logger.warning("OpenAI stream init failed, retrying stream without stream_options: {}", e)
                try:
                    stream = await self._client.chat.completions.create(**params)
                except Exception as e2:
                    logger.warning("OpenAI stream retry failed, falling back to non-streaming: {}", e2)
                    return await self.chat(messages, tools, model, tool_choice, **kwargs)
            else:
                logger.warning("OpenAI stream init failed, falling back to non-streaming: {}", e)
                return await self.chat(messages, tools, model, tool_choice, **kwargs)

        # Same non-JSON-200 hazard as the unary path: the SDK hands back a plain
        # str instead of an async iterator, and `async for` over it reports
        # "'str' object is not async iterable" — accurate and useless. Retrying
        # without streaming would just hit the same wrong path, so report the
        # cause here instead of spending a second request on it.
        unparseable = describe_unparseable_response(stream, "__aiter__")
        if unparseable:
            logger.error("OpenAI stream not parseable: {}", unparseable)
            return LLMResponse(content=f"Error: {unparseable}", finish_reason="error")

        text_parts: list[str] = []
        reasoning_parts: list[str] = []
        tool_parts: dict[int, dict[str, Any]] = {}
        finish_reason = "stop"
        usage: dict[str, int] = {}
        response_model = params.get("model", model or self._default_model)

        try:
            async for chunk in stream:
                if getattr(chunk, "model", None):
                    response_model = chunk.model or response_model

                chunk_usage = getattr(chunk, "usage", None)
                if chunk_usage:
                    usage["prompt_tokens"] = getattr(chunk_usage, "prompt_tokens", 0) or usage.get("prompt_tokens", 0)
                    usage["completion_tokens"] = getattr(chunk_usage, "completion_tokens", 0) or usage.get("completion_tokens", 0)

                choice = chunk.choices[0] if getattr(chunk, "choices", None) else None
                if not choice:
                    continue
                if choice.finish_reason:
                    finish_reason = choice.finish_reason

                delta = choice.delta
                if not delta:
                    continue

                content = self._delta_text(delta)
                if content:
                    text_parts.append(content)
                    await _invoke_stream_callback(on_delta, content)

                reasoning_delta = self._delta_reasoning(delta)
                if reasoning_delta:
                    reasoning_parts.append(reasoning_delta)
                    # Forwarded as it arrives so the client can show thinking
                    # while it happens. Deltas are still accumulated: the whole
                    # trace is needed on the response for _promote_reasoning and
                    # for consumers that never subscribed to the callback.
                    await _invoke_stream_callback(on_reasoning, reasoning_delta)

                for tc in getattr(delta, "tool_calls", None) or []:
                    self._merge_tool_delta(tool_parts, tc)
        except Exception as e:
            logger.error("OpenAI streaming error: {}", e)
            return LLMResponse(content=f"Error: {e}", finish_reason="error")

        tool_calls = self._finalize_tool_calls(tool_parts)
        if finish_reason == "stop" and tool_calls:
            finish_reason = "tool_calls"

        reasoning_text = "".join(reasoning_parts) if reasoning_parts else None
        content_text = "".join(text_parts) if text_parts else None
        content_text, reasoning_text = self._promote_reasoning(content_text, reasoning_text, finish_reason)

        return LLMResponse(
            content=content_text,
            tool_calls=tool_calls,
            finish_reason=finish_reason,
            raw_finish_reason=finish_reason,
            usage=usage,
            reasoning_content=reasoning_text,
            model=response_model or "",
        )

    def get_default_model(self) -> str:
        return self._default_model

    def _build_params(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str | None,
        tool_choice: str | dict | None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        clean_msgs = self._clean_messages(messages)
        params: dict[str, Any] = {
            "model": model or self._default_model,
            "messages": clean_msgs,
            "temperature": kwargs.get("temperature", self.generation.temperature),
            "max_tokens": kwargs.get("max_tokens", self.generation.max_tokens),
        }
        if tools:
            params["tools"] = tools
        if tool_choice and tools:
            params["tool_choice"] = tool_choice
        if self.generation.top_p < 1.0:
            params["top_p"] = self.generation.top_p
        for key in ("extra_body", "extra_headers", "stream_options"):
            if key in kwargs:
                params[key] = kwargs[key]
        return params

    def _clean_messages(self, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        cleaned = []
        for msg in messages:
            m = {"role": msg["role"]}
            if "content" in msg and msg["content"] is not None:
                m["content"] = msg["content"]
            if "tool_calls" in msg:
                m["tool_calls"] = msg["tool_calls"]
            if "tool_call_id" in msg:
                m["tool_call_id"] = msg["tool_call_id"]
            if "name" in msg:
                m["name"] = msg["name"]
            cleaned.append(m)
        return cleaned

    def _parse_response(self, resp: Any) -> LLMResponse:
        # Gate before touching attributes: on a 200 with a non-JSON body the SDK
        # hands back a plain str, and reaching for .choices on it produced an
        # AttributeError that hid both the cause (usually an apiBase missing its
        # /v1 suffix) and the response body. Report both instead.
        unparseable = describe_unparseable_response(resp, "choices")
        if unparseable:
            logger.error("OpenAI response not parseable: {}", unparseable)
            return LLMResponse(content=f"Error: {unparseable}", finish_reason="error")

        choice = resp.choices[0] if resp.choices else None
        if not choice:
            return LLMResponse(content="No response from model", finish_reason="error")

        msg = choice.message
        tool_calls: list[ToolCallRequest] = []
        if msg.tool_calls:
            for tc in msg.tool_calls:
                try:
                    args = json.loads(tc.function.arguments)
                except (json.JSONDecodeError, TypeError):
                    args = {"raw": tc.function.arguments}
                tool_calls.append(ToolCallRequest(id=tc.id, name=tc.function.name, arguments=args))

        usage: dict[str, int] = {}
        if resp.usage:
            usage["prompt_tokens"] = resp.usage.prompt_tokens or 0
            usage["completion_tokens"] = resp.usage.completion_tokens or 0

        reasoning = getattr(msg, "reasoning_content", None)
        finish_reason = choice.finish_reason or "stop"
        content, reasoning = self._promote_reasoning(msg.content, reasoning, finish_reason)

        return LLMResponse(
            content=content,
            tool_calls=tool_calls,
            finish_reason=finish_reason,
            raw_finish_reason=finish_reason,
            usage=usage,
            reasoning_content=reasoning,
            model=resp.model or "",
        )

    @staticmethod
    def _delta_text(delta: Any) -> str:
        content = getattr(delta, "content", None)
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = []
            for item in content:
                text = getattr(item, "text", None)
                if text:
                    parts.append(text)
            return "".join(parts)
        return ""

    @staticmethod
    def _delta_reasoning(delta: Any) -> str:
        reasoning = getattr(delta, "reasoning_content", None)
        return reasoning if isinstance(reasoning, str) else ""

    @staticmethod
    def _promote_reasoning(
        content: str | None, reasoning: str | None, finish_reason: str,
    ) -> tuple[str | None, str | None]:
        # Some third-party proxies put the final answer into reasoning_content
        # while leaving content empty. Recover it — but only when content is
        # truly empty, so a real reasoning model's thinking trace is never
        # mistaken for the answer when actual content exists. "length" is
        # included: a reasoning model that burned its whole token budget on
        # reasoning leaves content empty, and the truncated reasoning is the
        # only recoverable answer material for the turn.
        # Returns (content, reasoning). On promotion the reasoning slot is
        # cleared: the same text must not surface twice downstream (once as a
        # thinking event, once as the answer body).
        if not content and finish_reason in ("stop", "length") and reasoning:
            return reasoning, None
        return content, reasoning

    @staticmethod
    def _merge_tool_delta(tool_parts: dict[int, dict[str, Any]], tc: Any) -> None:
        index = getattr(tc, "index", None)
        if index is None:
            index = len(tool_parts)
        entry = tool_parts.setdefault(index, {"id": "", "name": "", "arguments": []})
        if getattr(tc, "id", None):
            entry["id"] = tc.id
        fn = getattr(tc, "function", None)
        if fn is not None:
            if getattr(fn, "name", None):
                entry["name"] = fn.name
            if getattr(fn, "arguments", None):
                entry["arguments"].append(fn.arguments)

    @staticmethod
    def _finalize_tool_calls(tool_parts: dict[int, dict[str, Any]]) -> list[ToolCallRequest]:
        tool_calls: list[ToolCallRequest] = []
        for index in sorted(tool_parts):
            entry = tool_parts[index]
            raw_args = "".join(entry["arguments"])
            try:
                args = json.loads(raw_args) if raw_args else {}
            except (json.JSONDecodeError, TypeError):
                args = {"raw": raw_args}
            tool_calls.append(ToolCallRequest(
                id=entry["id"] or f"call_{index}",
                name=entry["name"],
                arguments=args,
            ))
        return tool_calls
