# A2A agent tasks

Receive text tasks from another agent through Gateway, or delegate work to a remote agent from a Python application. Both use Agent Cards and JSON-RPC.

| Interface | Purpose |
| --- | --- |
| Gateway | Publish an Agent Card and accept task submissions, queries, and cancellation requests |
| Python `A2AClient` | Discover a service, send tasks, wait for results, and respond to clarification requests |
| Built-in `delegate_task` tool | Assign work to [local workers](../concepts/multi-agent.md). Remote delegation is available through the Python client only. The CLI and model-facing tools have no outbound A2A action |

## Discover a service

Complete the [Runtime quickstart](../getting-started/quickstart.md) and leave Gateway running. With an agent available and `a2a.enabled` set to its default of `true`, Gateway registers two paths at the server root.

| Request | Response |
| --- | --- |
| `GET /.well-known/agent.json` | Agent Card with name, version, skill tags, and protocol capabilities |
| `POST /a2a` | JSON-RPC `result` or `error` |

```bash
curl http://127.0.0.1:58123/.well-known/agent.json
```

The default name is `echo-agent`. Customize the card with `a2a.agent_name`, `a2a.agent_description`, and `a2a.capabilities`. Tags appear under `skills`. The protocol uses synchronous text requests with `streaming` and `pushNotifications` set to `false`.

## Submit a task from Python

Run this example in the environment where you installed Runtime. It calls the local Gateway. For token authentication, set the example’s `ECHO_DEMO_TOKEN` environment variable to your API token. Use trusted endpoints managed by your application. The client does not apply Runtime’s network checks to each redirect.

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

On success you’ll see a task ID, `completed`, and a reply. Model usage may incur charges.

## Follow a task

| JSON-RPC method | Python method | Purpose |
| --- | --- | --- |
| `tasks/send` | `send_task` | Send a message. For `input-required`, provide the answer with the same `task_id` |
| `tasks/get` | `get_task` | Retrieve status and messages. Terminal states are `completed`, `failed`, and `canceled` |
| `tasks/cancel` | `cancel_task` | Request cancellation of an active task |

`delegate_task` sends the message and polls until a terminal state or clarification request. The default `wait_timeout` of 120 seconds covers the initial send and subsequent polls. When that deadline expires, the client returns the last known state or raises `TimeoutError` if the first response is still pending. Individual HTTP requests have a separate timeout of 60 seconds by default. A timeout sends no cancellation request. A disconnect may interrupt execution. For retries, choose a task ID up front and check its status first.

## Identity, signatures, and retention

- Gateway scopes tasks, sessions, and cancellation to the caller’s API token. Separate callers can reuse a task ID. Requests for another caller’s task return `Task not found`. Without tokens, callers share a single identity.
- Set `a2a.card_signing_secret` to sign cards with HMAC-SHA256. Configure the client with `signing_secret` and `require_signed_card=True`, then call `discover` to verify the card before delegating. `delegate_task` does not call `discover` automatically.
- `a2a.tenant_sandbox_enabled` enables an inbound tool allowlist by default. An empty `a2a.tenant_allowed_tools` selects the built-in set. For process and workspace isolation, see the [security model](../concepts/security-model.md).
- The in-memory task store resets on restart. `max_tasks` defaults to 1,000. The oldest terminal tasks are evicted first under pressure. `task_ttl_seconds` defaults to 3,600 seconds for terminal tasks and `active_task_ttl_seconds` to 86,400 seconds for unfinished tasks. These settings govern retention. Execution deadlines are managed separately.
