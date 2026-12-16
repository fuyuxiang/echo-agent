# A2A 智能体间任务

通过 Gateway 接收其他智能体的文本任务，或在 Python 应用中把任务交给远端智能体。两种方式使用相同的 Agent Card 和 JSON-RPC 接口。

| 入口 | 用途 |
| --- | --- |
| Gateway | 发布 Agent Card，接收、查询和取消任务 |
| Python `A2AClient` | 发现服务、提交任务、等待结果和处理追问 |
| Runtime 内置 `delegate_task` 工具 | 分派给[本地 Worker](../concepts/multi-agent.md)。跨服务委派由 Python 调用方发起，CLI 和模型工具不提供出站 A2A 操作 |

## 发现服务

完成 [Runtime 快速开始](../getting-started/quickstart.md)，保持 Gateway 运行。`a2a.enabled` 默认为 `true`，Gateway 在 Agent 可用时注册以下两个根路径。

| 请求 | 返回内容 |
| --- | --- |
| `GET /.well-known/agent.json` | Agent Card，包含名称、版本、技能标签和协议能力 |
| `POST /a2a` | JSON-RPC 的 `result` 或 `error` |

```bash
curl http://127.0.0.1:58123/.well-known/agent.json
```

默认名称是 `echo-agent`。可用 `a2a.agent_name`、`a2a.agent_description` 和 `a2a.capabilities` 修改对外信息。能力标签出现在卡片的 `skills` 中。协议使用同步文本请求，`streaming` 与 `pushNotifications` 均为 `false`。

## 用 Python 提交任务

在已安装 Runtime 的环境中运行。示例使用本机 Gateway。启用令牌认证时，将 API 令牌放在示例读取的 `ECHO_DEMO_TOKEN` 环境变量中。请使用由应用维护的可信服务地址，客户端不会通过 Runtime 的网络策略逐跳检查重定向。

```python
import asyncio
import os

from echo_agent.a2a import A2AClient


async def main():
    peer = "http://127.0.0.1:58123"
    client = A2AClient(token=os.getenv("ECHO_DEMO_TOKEN", ""))
    card = await client.discover(peer)
    print(card.name, card.capabilities)
    task = await client.delegate_task(peer, "Reply with the word ready.")
    print(task.id, task.state.value)
    if task.messages:
        print(task.messages[-1].text_content)


asyncio.run(main())
```

正常完成时可以看到任务 ID、`completed` 和回复。模型请求可能产生费用。

## 跟进任务

| JSON-RPC 方法 | Python 方法 | 用途 |
| --- | --- | --- |
| `tasks/send` | `send_task` | 提交消息。状态为 `input-required` 时用相同的 `task_id` 补充信息 |
| `tasks/get` | `get_task` | 查询状态和消息，终态为 `completed`、`failed` 或 `canceled` |
| `tasks/cancel` | `cancel_task` | 请求取消进行中的任务 |

`delegate_task` 封装发送与轮询，遇到终态或追问即返回。`wait_timeout` 默认 120 秒，覆盖首次发送和后续轮询。总时限耗尽时返回最后一次已知状态，首次响应前到期则抛出 `TimeoutError`。单次 HTTP 请求另有超时，默认 60 秒。等待超时不会发出取消请求，断连也可能中止执行。需要重试时，建议事先指定任务 ID，先查询原任务。

## 身份、签名与保留时间

- Gateway 按 API 令牌区分调用方，分别管理任务、会话和取消请求。不同调用方可使用相同任务 ID。查询其他调用方的任务会得到 `Task not found`。无令牌模式下所有请求共用一个身份。
- 设置 `a2a.card_signing_secret` 可用 HMAC-SHA256 签名。客户端设置 `signing_secret` 和 `require_signed_card=True`，并在委派前调用 `discover` 验签。`delegate_task` 不会自动执行发现步骤。
- `a2a.tenant_sandbox_enabled` 默认启用入站工具白名单。`a2a.tenant_allowed_tools` 为空时使用内置集合。进程和工作区隔离见[安全模型](../concepts/security-model.md)。
- 任务保存在内存中，重启后清空。`max_tasks` 默认 1000，容量紧张时优先回收最早的终态任务。`task_ttl_seconds` 默认 3600 秒，未结束任务的保留上限 `active_task_ttl_seconds` 默认 86400 秒。这些值控制存储回收，执行时限单独管理。
