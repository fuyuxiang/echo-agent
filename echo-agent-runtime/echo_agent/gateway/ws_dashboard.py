"""Dashboard WebSocket endpoint — real-time event subscription for UI clients.

Provides `/ws/dashboard` with token auth, channel subscribe/unsubscribe,
and a broadcast helper callable from other modules.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, TYPE_CHECKING

import aiohttp
from aiohttp import web, WSMsgType
from loguru import logger

from echo_agent.gateway import ws_common

if TYPE_CHECKING:
    from echo_agent.gateway.server import GatewayServer

_BROADCAST_SEND_TIMEOUT_SECONDS = 2.0


class DashboardWebSocket:
    def __init__(self, server: GatewayServer):
        self._server = server
        # Authenticated subscribers — the only sockets `broadcast()` walks.
        self._clients: dict[str, _DashboardClient] = {}
        # Pre-auth sockets the message loop still owns. They live outside
        # `_clients` so an unauthenticated peer cannot receive a broadcast,
        # but `close_all()` must reach them too — otherwise a peer that
        # hangs mid-handshake keeps the aiohttp handler alive and stalls
        # `runner.cleanup()` until aiohttp's shutdown timeout.
        self._pending: dict[str, _DashboardClient] = {}
        self._counter = 0
        self._unauthenticated = 0
        # Per-socket write serializer (bindings and broadcasts share a socket).
        self._ws_sends = ws_common.SocketSendGuard()

    async def handle(self, request: web.Request) -> web.StreamResponse:
        """Origin gate → upgrade → authenticated handshake → message loop.

        The gate runs before prepare(): a cross-site page whose socket has been
        upgraded already sees onopen succeed, so refusing inside the loop leaks
        the fact that the endpoint exists and holds a connection slot.
        """
        rejected = ws_common.reject_cross_site(request, self._server.auth, action="dashboard_ws_auth")
        if rejected is not None:
            return rejected

        if self._unauthenticated >= ws_common.MAX_UNAUTHENTICATED_CLIENTS:
            self._server.auth.audit(
                "dashboard_ws_auth",
                ok=False,
                reason=f"too many unauthenticated clients ({self._unauthenticated})",
            )
            return web.json_response({"error": "too many unauthenticated connections"}, status=503)

        # Reserve the pre-auth slot BEFORE awaiting ws.prepare(). The cap
        # check above and the increment below used to straddle that await,
        # so a burst of concurrent upgrades could all observe
        # `_unauthenticated < MAX` while none of them had bumped the counter
        # yet — afterwards every one of them holds a pre-auth reservation,
        # which is the very thing the cap was supposed to forbid.
        self._unauthenticated += 1

        # Same server-driven heartbeat as the main WS: without it a client on a
        # stalled TCP connection dies unnoticed and keeps receiving nothing.
        hb = getattr(self._server._config, "ws_heartbeat_seconds", 0)
        ws = web.WebSocketResponse(heartbeat=hb if hb and hb > 0 else None)
        try:
            await ws.prepare(request)
        except BaseException:
            # The reservation above is only released once we know the
            # upgrade actually landed. If it failed, give the slot back so a
            # misbehaving client does not silently shrink the cap for the
            # next legitimate one.
            self._unauthenticated -= 1
            raise

        client_id = f"dash_{self._counter}"
        self._counter += 1
        client = _DashboardClient(client_id, ws)
        authenticated = False
        # Track every upgraded socket from the very first frame so
        # ``close_all()`` can reach pre-auth peers too, not just
        # subscribers that made it past the handshake.
        self._pending[client_id] = client
        # Absolute bound on the pre-auth window rather than a per-frame idle
        # timeout: the old form restarted its clock on every frame, so an
        # anonymous peer could hold one of the MAX_UNAUTHENTICATED_CLIENTS slots
        # indefinitely just by chattering. With only 8 slots, 8 such peers deny
        # the dashboard to everyone. See ws_common.AuthDeadline.
        auth_deadline = ws_common.AuthDeadline()

        try:
            while True:
                try:
                    # Once authenticated the client is a legitimate long-lived
                    # subscriber and must be able to sit idle between events.
                    msg = await asyncio.wait_for(
                        ws.receive(),
                        timeout=auth_deadline.remaining(),
                    )
                except asyncio.TimeoutError:
                    self._server.auth.audit("dashboard_ws_auth", ok=False, reason="authentication timeout")
                    await ws.close()
                    break

                if msg.type != WSMsgType.TEXT:
                    if msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING):
                        break
                    continue

                try:
                    data = json.loads(msg.data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(data, dict):
                    await self._ws_sends.send_json(ws, {"type": "error", "message": "JSON body must be an object"})
                    continue

                msg_type = data.get("type")

                if msg_type == "auth":
                    if authenticated:
                        await self._ws_sends.send_json(ws, {"type": "error", "message": "already authenticated"})
                        continue
                    token = data.get("token", "")
                    if isinstance(token, str) and self._server.auth.authenticate_token(token):
                        if not authenticated:
                            authenticated = True
                            client.is_admin = self._server.auth.authenticate_admin_token(token)
                            self._unauthenticated -= 1
                            auth_deadline.mark_authenticated()
                        # Move out of pre-auth bookkeeping now that we are
                        # a long-lived subscriber. ``close_all()`` reaches
                        # the socket via either store; the move just keeps
                        # the two stores' meanings disjoint.
                        if client_id in self._pending:
                            self._pending.pop(client_id, None)
                            self._clients[client_id] = client
                        self._server.auth.audit("dashboard_ws_auth", ok=True)
                        await self._ws_sends.send_json(ws, {"type": "auth_ok"})
                    else:
                        self._server.auth.audit("dashboard_ws_auth", ok=False, reason="invalid token")
                        await self._ws_sends.send_json(ws, {"type": "auth_error", "message": "invalid token"})
                        await ws.close()
                        break

                elif not authenticated:
                    await self._ws_sends.send_json(ws, {"type": "error", "message": "not authenticated"})

                elif msg_type == "subscribe":
                    requested = data.get("channels") or []
                    if not isinstance(requested, list) or any(not isinstance(c, str) for c in requested):
                        await self._ws_sends.send_json(ws, {"type": "error", "message": "channels must be a list of strings"})
                        continue
                    known = set(self._EVENT_CHANNEL_MAP.values())
                    # Session/turn HTTP reads require admin scope. Their live
                    # events contain transcript text too and need the same gate.
                    forbidden = [c for c in requested if c == "sessions" and not client.is_admin]
                    accepted = [c for c in requested if c in known and c not in forbidden]
                    unknown = [c for c in requested if c not in known]
                    client.subscriptions.update(accepted)
                    if unknown or forbidden:
                        # Silently accepting an unknown channel produced a
                        # subscription that could never deliver anything, which
                        # the UI could not distinguish from an idle one.
                        await self._ws_sends.send_json(ws,
                            {
                                "type": "subscribe_error",
                                "channels": sorted(accepted),
                                "unknown": unknown,
                                "forbidden": forbidden,
                                "message": "unknown or forbidden channel(s)",
                            }
                        )
                    else:
                        await self._ws_sends.send_json(ws,
                            {
                                "type": "subscribed",
                                "channels": sorted(client.subscriptions),
                            }
                        )

                elif msg_type == "unsubscribe":
                    channels = data.get("channels") or []
                    if not isinstance(channels, list) or any(not isinstance(c, str) for c in channels):
                        await self._ws_sends.send_json(ws, {"type": "error", "message": "channels must be a list of strings"})
                        continue
                    client.subscriptions -= set(channels)
                    await self._ws_sends.send_json(ws, {"type": "unsubscribed", "channels": channels})
        finally:
            if not authenticated:
                self._unauthenticated -= 1
            self._clients.pop(client_id, None)
            self._pending.pop(client_id, None)
            self._ws_sends.forget(ws)

        return ws

    # Event prefix → subscription channel. Every declared channel has a live
    # producer wired at the composition root or in GatewayServer.
    _EVENT_CHANNEL_MAP: dict[str, str] = {
        "task": "tasks",
        "cron": "cron",
        "session": "sessions",
        "memory": "memory",
        "skill": "skills",
        "channel": "channels",
        "log": "logs",
        "analytics": "analytics",
        "knowledge": "knowledge",
    }

    async def broadcast(self, event_type: str, payload: dict[str, Any], channel: str | None = None) -> None:
        """Broadcast an event to all subscribed dashboard clients.

        Channel is resolved from a static mapping of event prefix → subscription
        channel name, unless explicitly provided.
        """
        if channel:
            ch = channel
        else:
            prefix = event_type.split("_")[0] if "_" in event_type else event_type
            ch = self._EVENT_CHANNEL_MAP.get(prefix, prefix)
        message = json.dumps({"type": event_type, "payload": payload})
        subscribers = [
            (cid, client)
            for cid, client in list(self._clients.items())
            if ch in client.subscriptions and (ch != "sessions" or client.is_admin)
        ]

        async def _send(cid: str, client: _DashboardClient) -> None:
            try:
                # Read tokens can refresh aggregate memory counts, but must not
                # receive cross-principal entry identifiers or scope metadata.
                frame = message
                if ch == "memory" and not client.is_admin:
                    frame = json.dumps({"type": event_type, "payload": {"changed": True}})
                await asyncio.wait_for(
                    self._ws_sends.send_str(client.ws, frame),
                    timeout=_BROADCAST_SEND_TIMEOUT_SECONDS,
                )
            except Exception:
                # Removing a subscriber alone leaves the browser on an open
                # socket that will never deliver another event. Disconnect it
                # so the normal reconnect path restores its subscriptions.
                client.subscriptions.clear()
                try:
                    await asyncio.wait_for(
                        client.ws.close(code=aiohttp.WSCloseCode.TRY_AGAIN_LATER, drain=False),
                        timeout=_BROADCAST_SEND_TIMEOUT_SECONDS,
                    )
                except Exception as exc:
                    logger.debug("Could not close stalled Dashboard socket ({})", type(exc).__name__)
                finally:
                    if client.ws.closed:
                        self._clients.pop(cid, None)

        await asyncio.gather(*(_send(cid, client) for cid, client in subscribers))

    async def close_all(self) -> None:
        """Close every dashboard socket, for gateway shutdown.

        GatewayServer.stop() closed only its own _ws_clients, so an authenticated
        dashboard socket kept the aiohttp handler alive and runner.cleanup() sat
        waiting on it — shutdown could hang for aiohttp's shutdown timeout (~60s
        by default) with an open browser tab. Closing here is the same courtesy
        the main WS already got: the client sees a GOING_AWAY frame rather than a
        connection that dies without explanation.

        Pre-auth sockets live in ``_pending`` (not ``_clients``); walking
        only ``_clients`` left a peer hanging mid-handshake to occupy the
        handler for the same length of time, so we sweep both stores.
        """
        clients = [*self._clients.values(), *self._pending.values()]
        await asyncio.gather(
            *(
                client.ws.close(code=aiohttp.WSCloseCode.GOING_AWAY, message=b"shutdown", drain=False)
                for client in clients
            ),
            return_exceptions=True,
        )
        self._clients.clear()
        self._pending.clear()


class _DashboardClient:
    __slots__ = ("id", "ws", "subscriptions", "is_admin")

    def __init__(self, client_id: str, ws: web.WebSocketResponse):
        self.id = client_id
        self.ws = ws
        self.subscriptions: set[str] = set()
        self.is_admin = False
