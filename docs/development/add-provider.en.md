# Adding a Provider

For an OpenAI-compatible endpoint, install `echo-agent[openai]` and configure a provider in your [Runtime configuration](../reference/configuration-guide.md). Runtime uses the OpenAI adapter for names outside `_PROVIDER_MAP`. Set `api_base` and supply a model in `models.defaultModel` or in the provider’s `models` list. Replace the address and model below, then set `MY_SERVICE_KEY` in the environment.

```yaml
models:
  providers:
    - name: my-service
      api_base: https://api.example.com/v1
      api_key_env: MY_SERVICE_KEY
      models: ["my-model-v1"]
```

For a different authentication flow, message format or tool protocol, follow the steps below from `echo-agent-runtime/`. The example uses a mock Mistral client to test the adapter offline. Check the SDK version and response types before connecting a real service.

## Architecture Overview

```
echo_agent/models/
├── provider.py          # LLMProvider abstract base class
├── providers/
│   ├── __init__.py      # Factory function + _PROVIDER_MAP registry
│   ├── openai_provider.py   # Reference implementation
│   └── your_provider.py     # ← Your new Provider
```

All Providers inherit from `LLMProvider` and implement `chat()` and `get_default_model()`. The system routes to concrete implementations via the `_PROVIDER_MAP` dictionary by name.

## Step 1: Create the Provider Class

Create a new file under `echo_agent/models/providers/`, e.g., `mistral_provider.py`:

```python
"""Mistral provider — chat completions via the Mistral SDK."""

from __future__ import annotations

import json
from typing import Any

from loguru import logger

from echo_agent.models.provider import (
    LLMProvider,
    LLMResponse,
    ToolCallRequest,
)


class MistralProvider(LLMProvider):

    def __init__(self, api_key: str = "", api_base: str = "", default_model: str = "", **kwargs: Any):
        super().__init__(api_key=api_key, api_base=api_base)
        self._default_model = default_model or "mistral-large-latest"
        self._client = self._build_client()

    def _build_client(self) -> Any:
        try:
            from mistralai import Mistral
        except ImportError:
            raise ImportError("mistral SDK required: pip install mistralai")
        return Mistral(api_key=self.api_key)

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        tool_choice: str | dict | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        """Send a chat completion request."""
        params: dict[str, Any] = {
            "model": model or self._default_model,
            "messages": messages,
        }
        if tools:
            params["tools"] = tools
        if tool_choice:
            params["tool_choice"] = tool_choice

        try:
            resp = await self._client.chat.complete_async(**params)
            return self._parse_response(resp)
        except Exception as e:
            logger.error("Mistral request failed: {}", type(e).__name__)
            return LLMResponse(content=f"Request failed: {type(e).__name__}", finish_reason="error")

    def get_default_model(self) -> str:
        return self._default_model

    def _parse_response(self, resp: Any) -> LLMResponse:
        """Convert SDK response to unified LLMResponse."""
        choice = resp.choices[0]
        tool_calls = []
        for tc in choice.message.tool_calls or []:
            args = tc.function.arguments
            if isinstance(args, str):
                args = json.loads(args)
            if not isinstance(args, dict):
                raise ValueError("Expected a JSON object for tool arguments")
            tool_calls.append(ToolCallRequest(id=tc.id, name=tc.function.name, arguments=args))

        return LLMResponse(
            content=choice.message.content or "",
            tool_calls=tool_calls,
            finish_reason=choice.finish_reason or "stop",
            usage={
                "input_tokens": resp.usage.prompt_tokens,
                "output_tokens": resp.usage.completion_tokens,
            },
            model=resp.model or self._default_model,
        )
```

## Step 2: Register in the Provider Map

Add both entries after the existing dictionaries in `echo_agent/models/providers/__init__.py`. The first maps the provider name to the class. The second enables credential lookup by environment variable.

```python
_PROVIDER_MAP["mistral"] = "echo_agent.models.providers.mistral_provider.MistralProvider"
_API_KEY_ENV["mistral"] = ("MISTRAL_API_KEY",)
```

## Step 3: Add Optional Dependency

Add the extra under the existing `[project.optional-dependencies]` section in `pyproject.toml`. Use the SDK version range you have tested.

```toml
mistral = ["mistralai>=1.0"]
```

Also add it to the `all` and `allproviders` collections.

## Step 4: Write Tests

Create a test file under `tests/`:

```python
"""tests/test_mistral_provider.py"""

import pytest
from unittest.mock import AsyncMock, patch, MagicMock

from echo_agent.models.providers.mistral_provider import MistralProvider


@pytest.fixture
def provider():
    with patch("echo_agent.models.providers.mistral_provider.MistralProvider._build_client"):
        p = MistralProvider(api_key="test-key")
        p._client = MagicMock()
        return p


@pytest.mark.asyncio
async def test_chat_success(provider):
    mock_resp = MagicMock()
    mock_resp.choices = [MagicMock()]
    mock_resp.choices[0].message.content = "Hello!"
    mock_resp.choices[0].message.tool_calls = None
    mock_resp.choices[0].finish_reason = "stop"
    mock_resp.usage.prompt_tokens = 10
    mock_resp.usage.completion_tokens = 5
    mock_resp.model = "mistral-large-latest"

    provider._client.chat.complete_async = AsyncMock(return_value=mock_resp)

    result = await provider.chat([{"role": "user", "content": "Hi"}])
    assert result.content == "Hello!"
    assert result.finish_reason == "stop"
    assert result.usage == {"input_tokens": 10, "output_tokens": 5}

    call = MagicMock(id="call_1")
    call.function.name = "lookup"
    call.function.arguments = '{"city": "Shanghai"}'
    mock_resp.choices[0].message.tool_calls = [call]
    mock_resp.choices[0].finish_reason = "tool_calls"
    result = await provider.chat_stream_with_retry([{"role": "user", "content": "Weather?"}])
    assert result.tool_calls[0].arguments == {"city": "Shanghai"}


@pytest.mark.asyncio
async def test_chat_error(provider):
    provider._client.chat.complete_async = AsyncMock(side_effect=Exception("API down"))
    result = await provider.chat([{"role": "user", "content": "Hi"}])
    assert result.finish_reason == "error"
```

Run the tests from `echo-agent-runtime/`. The mock replaces the SDK client before initialization.

```bash
python -m pytest -q tests/test_mistral_provider.py
```

## Provider methods

| Method | Required | Description |
|--------|----------|-------------|
| `chat()` | Yes | Non-streaming chat completion |
| `get_default_model()` | Yes | Return default model identifier |
| `chat_stream()` | No | Implement native streaming here. The inherited method raises `StreamingUnsupported` so `chat_stream_with_retry()` can call `chat_with_retry()`. |
| `embed()` | No | Embedding vector generation |
| `supports_embed()` | No | Declare embedding support |
| `aclose()` | No | Clean up SDK client resources |

## LLMResponse Field Specification

Import `LLMResponse` from `echo_agent.models.provider`. Set `finish_reason` for agent control flow, retain the original status in `raw_finish_reason` when needed and use `usage` for token counts.

```python
from echo_agent.models.provider import LLMResponse

response = LLMResponse(
    content="Hello!",
    finish_reason="stop",
    usage={"input_tokens": 10, "output_tokens": 5},
    model="mistral-large-latest",
)
```

## Checklist

- [ ] Inherit `LLMProvider`, implement `chat()` + `get_default_model()`
- [ ] Register in `_PROVIDER_MAP`
- [ ] Register in `_API_KEY_ENV` (if applicable)
- [ ] Add optional dependency to `pyproject.toml`
- [ ] SDK imported lazily (`ImportError` with install instructions)
- [ ] Error handling: API exceptions return `finish_reason="error"`, never throw
- [ ] Write unit tests (mock SDK calls)
- [ ] Tool calls correctly converted to `ToolCallRequest` format
- [ ] Usage statistics properly populated (affects cost tracking)
