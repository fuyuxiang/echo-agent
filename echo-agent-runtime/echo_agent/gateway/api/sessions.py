from __future__ import annotations

from typing import TYPE_CHECKING

from aiohttp import web

from echo_agent.session.manager import Session

#: Ceiling for the ``limit`` query parameter, taken from the model rather than
#: restated, so the endpoint's validation and the slice inside
#: ``get_display_history`` can never disagree.
MAX_HISTORY_LIMIT = Session.MAX_DISPLAY_MESSAGES

if TYPE_CHECKING:
    from echo_agent.gateway.server import GatewayServer


class SessionsAPI:
    def __init__(self, server: GatewayServer):
        self._server = server

    def _guard(self, request: web.Request, action: str) -> web.Response | None:
        return self._server._require_admin_token(request, action=action)

    async def list_sessions(self, request: web.Request) -> web.Response:
        guard = self._guard(request, "sessions_list")
        if guard is not None:
            return guard

        channel = request.query.get("channel")
        # 用 async 版:同步 list_sessions 在运行的事件循环里只能看到内存缓存,
        # 且 await 一个同步返回的 list 会抛 TypeError。
        sessions = await self._server.session_manager.list_sessions_async()

        if channel:
            sessions = [s for s in sessions if s.get("key", "").startswith(channel)]

        query = request.query.get("q", "").strip().casefold()
        if query:
            sessions = [s for s in sessions if query in str(s.get("key", "")).casefold()]

        total = len(sessions)
        # Preserve the legacy "return everything" behaviour when pagination is
        # omitted. The Dashboard opts into bounded pages; older API consumers do
        # not silently lose sessions after an upgrade.
        if "limit" not in request.query and "offset" not in request.query:
            return web.json_response({"sessions": sessions, "total": total})
        try:
            offset = int(request.query.get("offset", "0"))
            limit = int(request.query.get("limit", "100"))
        except (TypeError, ValueError):
            return web.json_response({"error": "invalid offset/limit parameter"}, status=400)
        if offset < 0 or not 1 <= limit <= 500:
            return web.json_response(
                {"error": "offset must be >= 0 and limit between 1 and 500"},
                status=400,
            )
        page = sessions[offset : offset + limit]
        return web.json_response(
            {
                "sessions": page,
                "total": total,
                "offset": offset,
                "limit": limit,
                "has_more": offset + len(page) < total,
            }
        )

    async def get_history(self, request: web.Request) -> web.Response:
        guard = self._guard(request, "sessions_history")
        if guard is not None:
            return guard

        key = request.match_info["key"]
        try:
            limit = int(request.query.get("limit", "100"))
            offset = int(request.query.get("offset", "0"))
        except (ValueError, TypeError):
            return web.json_response({"error": "invalid offset/limit parameter"}, status=400)
        # Reject out-of-range rather than silently clamping, so a client asking
        # for limit=0 or limit=-1 learns its request was wrong instead of getting
        # a page it did not ask for. Parsing alone used to be the only check, and
        # negative values then fell through to a Python slice: limit=0 returned
        # the *entire* history and limit=-1 all but the first message — the
        # opposite of a limit. Session.MAX_DISPLAY_MESSAGES is the ceiling, so
        # this bound and the model's own clamp cannot drift.
        if not 1 <= limit <= MAX_HISTORY_LIMIT:
            return web.json_response(
                {"error": f"limit must be between 1 and {MAX_HISTORY_LIMIT}"},
                status=400,
            )
        if offset < 0:
            return web.json_response({"error": "offset must be >= 0"}, status=400)

        # 只读取,不创建:此前用 get_or_create,查询一个不存在的 key 会真的建出一个
        # 空会话并写进 LRU 缓存(还可能连带驱逐、落盘另一个会话)——一个 GET 产生了
        # 持久化副作用,列表页因此会多出用户从未开启过的会话。
        session = await self._server.session_manager.get(key)
        if session is None:
            return web.json_response({"error": "not found"}, status=404)
        # Display view, NOT get_history: the latter returns only messages after
        # last_consolidated (the LLM's compact context), so a consolidated
        # session shows an empty history here. The display view reads the full
        # stored record and strips the entries that would misrepresent it to a
        # human — see Session.get_display_history.
        visible = session.display_messages()
        # Pages walk backwards from the newest message while each page remains in
        # chronological order. offset=0 is the newest page, offset=limit the page
        # immediately before it. This gives chat UIs a stable "load older" model
        # without reversing bubbles or changing the endpoint's legacy default.
        end = max(0, len(visible) - offset)
        start = max(0, end - limit)
        messages = visible[start:end]

        # ``total`` is the size of the whole transcript, not of this page: a
        # client needs it to know whether older history exists. It used to be
        # ``len(messages)``, which is the page size by definition and told a
        # client nothing. ``returned`` carries the page size, so the previous
        # field's meaning is still available under an honest name.
        return web.json_response(
            {
                "messages": messages,
                "total": len(visible),
                "returned": len(messages),
                "offset": offset,
                "limit": limit,
                "has_more": start > 0,
            }
        )

    def _turn_store(self):
        agent = self._server._agent_loop
        return getattr(agent, "turn_runs", None) if agent is not None else None

    async def get_turn(self, request: web.Request) -> web.Response:
        guard = self._guard(request, "turn_status")
        if guard is not None:
            return guard
        store = self._turn_store()
        if store is None:
            return web.json_response({"error": "turn status unavailable"}, status=503)
        turn = await store.get(request.match_info["event_id"])
        if turn is None:
            return web.json_response({"error": "not found"}, status=404)
        return web.json_response({"turn": turn})

    async def list_turns(self, request: web.Request) -> web.Response:
        guard = self._guard(request, "turn_status")
        if guard is not None:
            return guard
        store = self._turn_store()
        if store is None:
            return web.json_response({"error": "turn status unavailable"}, status=503)
        try:
            limit = int(request.query.get("limit", "20"))
        except (TypeError, ValueError):
            return web.json_response({"error": "invalid limit parameter"}, status=400)
        if not 1 <= limit <= 100:
            return web.json_response({"error": "limit must be between 1 and 100"}, status=400)
        key = request.match_info["key"]
        if request.query.get("include_active") == "1":
            turns, active, has_more = await store.list_session_with_active(key, limit=limit)
            return web.json_response({
                "turns": turns, "total": len(turns), "active_turns": active, "active_has_more": has_more,
            })
        turns = await store.list_session(key, limit=limit)
        return web.json_response({"turns": turns, "total": len(turns)})
