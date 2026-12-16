"""A2A client — discover and delegate to remote agents."""

from __future__ import annotations

import asyncio
import time

import aiohttp

from echo_agent.a2a.models import AgentCard, A2ATask, A2AMessage, TaskState
from echo_agent.a2a.security import verify_agent_card
from echo_agent.a2a.state_machine import is_terminal


class A2AClientError(RuntimeError):
    def __init__(self, message: str, *, code: int | None = None) -> None:
        super().__init__(message)
        self.code = code


class A2AClient:
    def __init__(
        self,
        timeout: float = 60,
        *,
        token: str = "",
        signing_secret: str = "",
        require_signed_card: bool = False,
    ):
        self._timeout = timeout
        self._token = str(token or "")
        self._signing_secret = str(signing_secret or "")
        self._require_signed_card = bool(require_signed_card)

    def _headers(self) -> dict[str, str]:
        if not self._token:
            return {}
        return {"Authorization": f"Bearer {self._token}"}

    async def discover(self, base_url: str) -> AgentCard:
        url = f"{base_url.rstrip('/')}/.well-known/agent.json"
        async with aiohttp.ClientSession() as session:
            async with session.get(
                url, headers=self._headers(),
                timeout=aiohttp.ClientTimeout(total=self._timeout),
            ) as resp:
                data = await resp.json()
        if self._require_signed_card or (self._signing_secret and isinstance(data, dict) and data.get("signature")):
            if not verify_agent_card(data, self._signing_secret):
                raise A2AClientError("agent card signature verification failed")
        skills = data.get("skills", []) or []
        capability_ids = [s.get("id", "") for s in skills if isinstance(s, dict) and s.get("id")]
        return AgentCard(
            name=data.get("name", ""),
            description=data.get("description", ""),
            url=base_url,
            version=data.get("version", ""),
            capabilities=capability_ids,
        )

    async def _rpc(self, base_url: str, method: str, params: dict) -> dict:
        url = f"{base_url.rstrip('/')}/a2a"
        payload = {"jsonrpc": "2.0", "id": "1", "method": method, "params": params}
        async with aiohttp.ClientSession() as session:
            async with session.post(
                url, json=payload, headers=self._headers(),
                timeout=aiohttp.ClientTimeout(total=self._timeout),
            ) as resp:
                data = await resp.json()
        if isinstance(data, dict) and data.get("error"):
            error = data["error"] if isinstance(data["error"], dict) else {"message": str(data["error"])}
            raise A2AClientError(str(error.get("message", "A2A error")), code=error.get("code"))
        return data.get("result", {}) or {}

    async def send_task(self, base_url: str, message: str, task_id: str = "") -> A2ATask:
        result = await self._rpc(base_url, "tasks/send", {
            "id": task_id,
            "message": A2AMessage.text("user", message).to_dict(),
        })
        return A2ATask.from_dict(result)

    async def get_task(self, base_url: str, task_id: str) -> A2ATask:
        result = await self._rpc(base_url, "tasks/get", {"id": task_id})
        return A2ATask.from_dict(result)

    async def cancel_task(self, base_url: str, task_id: str) -> A2ATask:
        result = await self._rpc(base_url, "tasks/cancel", {"id": task_id})
        return A2ATask.from_dict(result)

    async def delegate_task(
        self,
        base_url: str,
        message: str,
        *,
        task_id: str = "",
        poll_interval: float = 0.5,
        wait_timeout: float = 120.0,
    ) -> A2ATask:
        """Return a terminal result, a clarification, or the last known state on timeout."""
        task = None
        deadline = time.monotonic() + max(0.0, float(wait_timeout))
        timer = asyncio.timeout(max(0.0, float(wait_timeout)))
        try:
            async with timer:
                task = await self.send_task(base_url, message, task_id=task_id)
                while not is_terminal(task) and task.state != TaskState.INPUT_REQUIRED:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    await asyncio.sleep(min(max(0.0, poll_interval), remaining))
                    if time.monotonic() >= deadline:
                        break
                    task = await self.get_task(base_url, task.id)
        except TimeoutError:
            if task is None or not timer.expired():
                raise
        return task
