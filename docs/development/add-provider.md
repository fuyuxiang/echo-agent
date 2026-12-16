# 新增 Provider 指南

服务兼容 OpenAI 接口时，安装 `echo-agent[openai]`，在 [Runtime 配置文件](../reference/configuration-guide.md)中添加模型服务。未在 `_PROVIDER_MAP` 注册的名称会使用 OpenAI 适配器。请指定 `api_base`，在 `models.defaultModel` 或服务的 `models` 列表中填写模型 ID。替换示例地址和模型后，在环境中设置 `MY_SERVICE_KEY`。

```yaml
models:
  providers:
    - name: my-service
      api_base: https://api.example.com/v1
      api_key_env: MY_SERVICE_KEY
      models: ["my-model-v1"]
```

如果服务使用专有认证流程、消息格式或工具协议，在 `echo-agent-runtime/` 下按以下步骤实现适配器。示例用模拟的 Mistral 客户端离线验证适配逻辑。接入实际服务时，请核对所用 SDK 版本和响应类型。

## 架构概述

```
echo_agent/models/
├── provider.py          # LLMProvider 抽象基类
├── providers/
│   ├── __init__.py      # 工厂函数 + _PROVIDER_MAP 注册表
│   ├── openai_provider.py   # 参考实现
│   └── your_provider.py     # ← 你的新 Provider
```

所有 Provider 继承 `LLMProvider`，实现 `chat()` 和 `get_default_model()` 方法。系统通过 `_PROVIDER_MAP` 字典按名称路由到具体实现。

## 步骤一：创建 Provider 类

在 `echo_agent/models/providers/` 下新建文件，例如 `mistral_provider.py`：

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
        """发送聊天补全请求。"""
        # 构建请求参数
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
        """将 SDK 响应转为统一的 LLMResponse。"""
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

## 步骤二：注册到 Provider Map

在 `echo_agent/models/providers/__init__.py` 的两个字典定义后添加以下条目。第一行注册适配器，第二行指定默认读取凭据的环境变量。

```python
_PROVIDER_MAP["mistral"] = "echo_agent.models.providers.mistral_provider.MistralProvider"
_API_KEY_ENV["mistral"] = ("MISTRAL_API_KEY",)
```

## 步骤三：添加可选依赖

在 `pyproject.toml` 已有的 `[project.optional-dependencies]` 中加入可选依赖。版本范围按实际测试结果填写。

```toml
mistral = ["mistralai>=1.0"]
```

并将其加入 `all` 集合和 `allproviders`。

## 步骤四：编写测试

在 `tests/` 下创建测试文件：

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

从 `echo-agent-runtime/` 运行测试。测试在初始化前替换 SDK 客户端，无需连接模型服务。

```bash
python -m pytest -q tests/test_mistral_provider.py
```

## Provider 方法

| 方法 | 必须 | 说明 |
|------|------|------|
| `chat()` | 是 | 非流式聊天补全 |
| `get_default_model()` | 是 | 返回默认模型标识 |
| `chat_stream()` | 否 | 用于原生流式响应。继承的默认实现会抛出 `StreamingUnsupported`，由 `chat_stream_with_retry()` 转调 `chat_with_retry()`。 |
| `embed()` | 否 | 嵌入向量生成 |
| `supports_embed()` | 否 | 声明是否支持 embed |
| `aclose()` | 否 | 清理 SDK 客户端资源 |

## LLMResponse 字段规范

直接使用 `echo_agent.models.provider` 中的 `LLMResponse`。用 `finish_reason` 表示执行状态，必要时用 `raw_finish_reason` 保留服务商原始状态，在 `usage` 中记录用量。

```python
from echo_agent.models.provider import LLMResponse

response = LLMResponse(
    content="Hello!",
    finish_reason="stop",
    usage={"input_tokens": 10, "output_tokens": 5},
    model="mistral-large-latest",
)
```

## 检查清单

- [ ] 继承 `LLMProvider`，实现 `chat()` + `get_default_model()`
- [ ] 在 `_PROVIDER_MAP` 注册
- [ ] 在 `_API_KEY_ENV` 注册（如适用）
- [ ] `pyproject.toml` 添加可选依赖
- [ ] SDK 通过延迟 import 引入（`ImportError` 提示安装方式）
- [ ] 错误处理：API 异常返回 `finish_reason="error"`，不抛异常
- [ ] 编写单元测试（mock SDK 调用）
- [ ] Tool calls 正确转为 `ToolCallRequest` 格式
- [ ] Usage 统计正确填充（影响成本追踪）
