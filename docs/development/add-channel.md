# 新增 Channel 指南

本指南介绍如何为 Echo Agent 开发新的消息通道适配器，接入新的 IM 平台或通信协议。

## 架构概述

```
echo_agent/channels/
├── base.py              # BaseChannel 抽象基类
├── manager.py           # ChannelManager — 统一管理
├── telegram.py          # 参考实现：Telegram
├── webhook.py           # 参考实现：通用 Webhook
└── your_channel.py      # ← 你的新通道
```

消息流：

```
用户消息 → Channel.start() 监听
         → 构造 InboundEvent
         → bus.publish_inbound(InboundEvent)
         → AgentLoop 处理
         → OutboundEvent
         → Channel.send(OutboundEvent) → 用户
```

## BaseChannel 接口

```python
class BaseChannel(ABC):
    # 类属性声明
    name: str = "base"                        # 通道唯一标识
    supports_edit: bool = False               # 是否支持消息编辑
    supports_reactions: bool = False           # 是否支持表情回应
    is_realtime: bool = True                  # False 表示异步通道（email/cron）
    supports_interactive_choices: bool = False # 是否支持交互式选择
    supports_files: bool = False              # 是否支持文件上传

    def __init__(self, config: Any, bus: MessageBus):
        self.config = config
        self.bus = bus

    @abstractmethod
    async def start(self) -> None:
        """启动监听。"""

    @abstractmethod
    async def stop(self) -> None:
        """停止并清理资源。"""

    @abstractmethod
    async def send(self, event: OutboundEvent) -> SendResult | None:
        """发送消息到该通道。"""
```

## 步骤一：创建通道适配器

创建 `echo_agent/channels/line.py`。示例实现文本传输与回调处理。接收真实事件还需将处理函数绑定到 HTTP 监听路由。

```python
"""LINE Messaging API channel adapter."""

from __future__ import annotations

import hmac
import hashlib
from typing import Any

import aiohttp
from aiohttp import web
from loguru import logger

from echo_agent.bus.events import InboundEvent, OutboundEvent, ContentBlock, ContentType
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, SendResult


class LineChannel(BaseChannel):
    name = "line"
    supports_edit = False
    supports_reactions = False
    is_realtime = True
    supports_files = False
    authenticated_ingress = True

    def __init__(self, config: Any, bus: MessageBus):
        super().__init__(config, bus)
        self._token: str = config.channel_token or ""
        self._secret: str = config.channel_secret or ""
        self._webhook_path: str = "/webhook/line"
        self._session: aiohttp.ClientSession | None = None

    async def start(self) -> None:
        """创建出站 HTTP 会话。"""
        if not self._token or not self._secret:
            raise ValueError("Configure channel_token and channel_secret")
        self._session = aiohttp.ClientSession(
            headers={"Authorization": f"Bearer {self._token}"}
        )
        self._running = True
        logger.info("LINE outbound session ready")

    async def stop(self) -> None:
        """关闭 HTTP 会话。"""
        self._running = False
        if self._session:
            await self._session.close()
            self._session = None

    async def handle_webhook(self, request: aiohttp.web.Request) -> aiohttp.web.Response:
        """处理 LINE Webhook 回调。"""
        body = await request.read()

        # 验证签名
        if not self._verify_signature(body, request.headers.get("X-Line-Signature", "")):
            return aiohttp.web.Response(status=403)

        data = await request.json()
        for event in data.get("events", []):
            if event["type"] == "message" and event["message"]["type"] == "text":
                try:
                    inbound = self._build_event(
                        sender_id=event["source"]["userId"],
                        chat_id=event["source"]["userId"],
                        text=event["message"]["text"],
                        metadata={"message_id": event["message"]["id"]},
                        event_id=self._native_event_id(event["source"]["userId"], event["message"]["id"]),
                    )
                except PermissionError:
                    continue
                if not await self.bus.publish_inbound(inbound):
                    return web.Response(status=503)


        return aiohttp.web.Response(status=200)

    async def send(self, event: OutboundEvent) -> SendResult | None:
        """通过 LINE Push API 发送消息。"""
        if not self.should_deliver(event):
            return SendResult(success=True, skipped=True)

        if not self._session:
            return SendResult(success=False, error="Session not initialized")

        payload = {
            "to": event.chat_id,
            "messages": [{"type": "text", "text": event.text}],
        }

        try:
            async with self._session.post(
                "https://api.line.me/v2/bot/message/push",
                json=payload,
            ) as resp:
                if resp.status == 200:
                    return SendResult(success=True)
                return SendResult(
                    success=False, error=f"LINE HTTP {resp.status}",
                    delivery_unknown=resp.status >= 500,
                )
        except (aiohttp.ClientError, TimeoutError) as exc:
            return SendResult(success=False, error=type(exc).__name__, delivery_unknown=True)

    def _verify_signature(self, body: bytes, signature: str) -> bool:
        """验证 LINE Webhook 签名。"""
        digest = hmac.new(
            self._secret.encode(),
            body,
            hashlib.sha256,
        ).digest()
        import base64
        expected = base64.b64encode(digest).decode()
        return hmac.compare_digest(signature, expected)
```

## 步骤二：注册通道

在 `echo_agent/channels/manager.py` 导入适配器，向已有的 `_CHANNEL_REGISTRY` 添加 `"line": LineChannel`，等价写法如下。

```python
from echo_agent.channels.line import LineChannel

_CHANNEL_REGISTRY["line"] = LineChannel
```

## 步骤三：配置通道

`start_all()` 以注册名查找 `ChannelsConfig` 中的同名字段，跳过缺失或未启用的项。在 `echo_agent/config/schema.py` 定义配置类，将 `line` 字段加入已有的 `ChannelsConfig`。为每个字段提供双语 `json_schema_extra` 元数据，供 `echo_agent.config.docgen` 生成[配置参考](../reference/configuration.md)。

```python
class LineChannelConfig(_Base):
    enabled: bool = Field(default=False, json_schema_extra={
        "status": "effective", "ref": "channels/manager.py:start_all",
        "desc_zh": "启用 LINE 通道", "desc_en": "Enable LINE",
    })
    channel_token: str = Field(default="", json_schema_extra={
        "status": "effective", "ref": "channels/line.py:LineChannel",
        "desc_zh": "通道令牌", "desc_en": "Channel token",
    })
    channel_secret: str = Field(default="", json_schema_extra={
        "status": "effective", "ref": "channels/line.py:LineChannel",
        "desc_zh": "通道密钥", "desc_en": "Channel secret",
    })
    allow_from: list[str] = Field(default_factory=list, json_schema_extra={
        "status": "effective", "ref": "channels/base.py:is_allowed",
        "desc_zh": "允许的发送者", "desc_en": "Allowed senders",
    })


# Inside the existing ChannelsConfig class:
line: LineChannelConfig = Field(default_factory=LineChannelConfig)
```

LINE 是示例扩展。添加适配器和配置类后，配置一个测试账号。

```yaml
channels:
  line:
    enabled: true
    channel_token: "replace-me"
    channel_secret: "replace-me"
    allow_from: ["test-user-id"]
```

## 步骤四：可选功能

只启用适配器已经实现的能力。以下方法签名供实现时参考。

### 消息编辑

流式更新需要 `supports_edit = True` 并实现 `edit_message`。仅限关键字的 `finalize` 参数标记本轮最后一次更新。

```python
async def edit_message(
    self, chat_id: str, message_id: str, text: str, *,
    metadata: dict[str, Any] | None = None, finalize: bool = False,
) -> SendResult: ...
```

### 表情回应

设置 `supports_reactions = True`，实现以下两个方法。

```python
async def send_reaction(
    self, chat_id: str, message_id: str, emoji: str,
    metadata: dict[str, Any] | None = None,
) -> SendResult: ...

async def remove_reaction(
    self, chat_id: str, message_id: str, emoji: str,
    metadata: dict[str, Any] | None = None,
) -> SendResult: ...
```

### 其他可选方法

| 方法 | 返回值 |
| --- | --- |
| `send_typing(chat_id, metadata=None)` | `None` |
| `stop_typing(chat_id)` | `None` |
| `send_read_receipt(chat_id, message_id, metadata=None)` | `None` |
| `send_poll(chat_id, poll, metadata=None)` (`PollRequest`) | `SendResult` |
| `delete_message(chat_id, message_id, metadata=None)` | `SendResult` |
| `send_voice(chat_id, audio_source, metadata=None)` | `SendResult` |

### 文件发送

在 `send(event)` 中实现文件投递，设置 `supports_files = True`。`send_file` 工具在投递前检查这个标记。

## should_deliver 机制

`BaseChannel` 内置了消息过滤逻辑：

- `supports_edit=True` 的通道：接收所有消息（中间结果可被后续编辑覆盖）
- `supports_edit=False` 的通道：只接收 `is_final=True` 的消息 + heartbeat + approval_prompt

你无需重写此逻辑，除非有特殊需求。

## SendResult 规范

从 `echo_agent.channels.base` 导入 `SendResult`。按结果填写 `success`、`message_id`、`error` 和 `skipped`。`deferred` 表示暂存，`message_ids` 记录已确认的部分，`delivery_unknown` 表示投递结果未确定。

## 步骤五：编写测试

```python
"""tests/test_line_channel.py"""

import pytest
from unittest.mock import AsyncMock, MagicMock

from echo_agent.channels.line import LineChannel
from echo_agent.bus.events import OutboundEvent


@pytest.fixture
def channel():
    config = MagicMock()
    config.channel_token = "test-token"
    config.channel_secret = "test-secret"
    config.allow_from = []
    bus = MagicMock()
    return LineChannel(config, bus)


@pytest.mark.asyncio
async def test_send_success(channel):
    channel._session = MagicMock()
    mock_resp = MagicMock()
    mock_resp.status = 200
    channel._session.post = MagicMock(
        return_value=AsyncMock(__aenter__=AsyncMock(return_value=mock_resp))
    )

    event = OutboundEvent.text_reply(channel="line", chat_id="user123", text="Hello")
    result = await channel.send(event)
    assert result.success


@pytest.mark.asyncio
async def test_non_final_is_not_delivered(channel):
    event = OutboundEvent.text_reply(
        channel="line", chat_id="user123", text="thinking...", is_final=False
    )
    assert channel.should_deliver(event) is False
```

!!! warning "构造事件用 text_reply()，不要直接传 text="
    `OutboundEvent` 与 `InboundEvent` 的正文字段是 `content: list[ContentBlock]`，没有 `text` 构造参数 —— `OutboundEvent(text="hi")` 会抛 `TypeError`。发送方向用类方法 `OutboundEvent.text_reply(channel=..., chat_id=..., text=...)`；读取方向用 `event.text` 属性，它会把内容块拼成字符串。

    接收方向不要自己构造 `InboundEvent`：调用基类的 `self._build_event(sender_id=..., chat_id=..., text=...)`，它会执行 `allow_from` 白名单校验，并剥掉外部传入的 `_` 前缀内部控制键（如 `_cron_authorized`）。绕过它等于把审批闸门交给外部输入。

## 适配器示例的边界

以上 LINE 示例展示接口结构，尚需为单聊文本消息绑定 Webhook 监听路由、校验配置并测试启停。创建 `ClientSession` 只会打开出站客户端。启动失败时释放已经申请的资源。经签名验证的原生消息应使用 `_native_event_id` 绑定持久化回合身份，并声明 `authenticated_ingress`；Runtime 拒收时不能提前向平台确认。调用 `_build_event` 保留白名单与 metadata 清洗，不直接构造外部 InboundEvent。

对于发送超时、HTTP 5xx 或缺回执，使用既有投递账本记录 UNKNOWN/部分发送，不能把异常文本当成明确未送达后盲重试；逐段已确认的部分不能重发。`stop()` 应取消并 await 所有拥有的后台任务，再关闭连接。

## 检查清单

- [ ] 继承 `BaseChannel`，实现 `start()`、`stop()`、`send()`
- [ ] 设置 `name`（唯一标识）
- [ ] 正确声明 `supports_edit` / `supports_files` / `is_realtime`
- [ ] Webhook 签名验证（安全性）
- [ ] 正确构造 `InboundEvent` 并发布到 bus
- [ ] `send()` 中调用 `self.should_deliver()` 过滤
- [ ] 返回正确的 `SendResult`（含 message_id 以支持编辑）
- [ ] 在 ChannelManager 注册
- [ ] 添加配置字段
- [ ] 资源清理（stop 中关闭 session）
- [ ] 编写单元测试

## 关于外部通道包

`echo_agent.channels.manager` 导出了 `register_channel_type(name, cls)`，可在运行时向注册表插入通道类型。但插件系统目前没有接线到这个入口——仓库内没有任何调用方，插件的 entry-point 也不会自动注册通道。

这意味着新增通道的实际路径仍是改动本仓库：把通道类加入 `_CHANNEL_REGISTRY`，并在配置 schema 中添加对应字段。第三方以独立包分发通道需要自行在包的初始化代码中调用 `register_channel_type()`，且要自行处理配置字段的注入——这条路径未经支持，也没有测试覆盖。
