from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from aiohttp import web
from loguru import logger

from echo_agent.channels.manager import describe_channel_failure

if TYPE_CHECKING:
    from echo_agent.gateway.server import GatewayServer


class ChannelsAPI:
    def __init__(self, server: GatewayServer):
        self._server = server
        self._lifecycle_locks: dict[str, asyncio.Lock] = {}

    def _guard(self, request: web.Request, action: str) -> web.Response | None:
        return self._server._require_api_token(request, action=action)

    def _admin_guard(self, request: web.Request, action: str) -> web.Response | None:
        return self._server._require_admin_token(request, action=action)

    @staticmethod
    def _delivery_status(adapter, name: str) -> dict:
        """Optional adapter telemetry must not break the channel list.

        Validate and copy only public summary fields at the API boundary;
        plugins may return unsupported values or include private state.
        """
        status = {}
        for method in ("delivery_health", "delivery_recovery"):
            try:
                report = getattr(adapter, method, None)
                value = report() if callable(report) else None
                if method == "delivery_health":
                    if isinstance(value, str):
                        status[method] = value
                elif isinstance(value, dict):
                    keys = ("pending_conversations", "retry_at_ms", "retry_attempts")
                    if all(type(value.get(key)) is int and 0 <= value[key] <= 2**53 - 1 for key in keys):
                        status[method] = {key: value[key] for key in keys}
            except Exception:
                # Do not echo adapter errors, which may contain credentials.
                logger.warning("Could not read {} for channel {}", method, name)
        return status

    @staticmethod
    def _receive_status(adapter, name: str) -> dict:
        try:
            report = getattr(adapter, "receive_health", None)
            value = report() if callable(report) else None
            if isinstance(value, dict):
                status = value.get("status")
                count = value.get("pending_room_count")
                if status in ("normal", "recovering") and type(count) is int and 0 <= count <= 2**53 - 1:
                    return {"receive_health": {"status": status, "pending_room_count": count}}
                if name == "telegram" and status in ("normal", "connecting", "blocked"):
                    data = {"status": status}
                    code = value.get("error_code")
                    if code in ("telegram_webhook_conflict", "telegram_startup_rejected",
                                "telegram_migration_offset_unavailable"):
                        data["error_code"] = code
                    return {"receive_health": data}
        except Exception:
            logger.warning("Could not read receive health for channel {}", name)
        return {}

    async def list_channels(self, request: web.Request) -> web.Response:
        guard = self._guard(request, "channels_list")
        if guard is not None:
            return guard

        manager = self._server.channel_manager
        active = manager.active_channels

        channel_names = [
            "telegram",
            "discord",
            "webhook",
            "cron",
            "slack",
            "whatsapp",
            "weixin",
            "qqbot",
            "feishu",
            "dingtalk",
            "email",
            "wecom",
            "matrix",
        ]

        config = getattr(self._server._agent_loop, "config", None)
        channels_cfg = getattr(config, "channels", None) if config else None
        from echo_agent.config.schema import Config
        from echo_agent.gateway.api.config import ConfigAPI

        saved_channels = channels_cfg
        managed_paths = ConfigAPI._managed_paths(config) if isinstance(config, Config) else []
        if isinstance(config, Config):
            try:
                saved, _ = ConfigAPI(self._server)._saved_config(config)
                saved_channels = saved.channels
            except (OSError, ValueError):
                # Config management reports invalid saved files explicitly;
                # operational channel status remains available in that case.
                pass

        channels = []
        for name in channel_names:
            ch_cfg = getattr(channels_cfg, name, None) if channels_cfg else None
            if ch_cfg is None:
                continue
            saved_cfg = getattr(saved_channels, name, ch_cfg)
            enabled = getattr(saved_cfg, "enabled", False)
            entry: dict = {
                "name": name,
                "enabled": enabled,
                "running": name in active,
                "runtime_enabled": bool(getattr(ch_cfg, "enabled", False)),
                "restart_required": saved_cfg != ch_cfg,
                "enabled_managed": ConfigAPI._is_managed(f"channels.{name}.enabled", managed_paths),
            }
            adapter = manager.get_channel(name)
            entry.update(self._delivery_status(adapter, name))
            entry.update(self._receive_status(adapter, name))
            if enabled:
                startup_failure = getattr(manager, "startup_failure", None)
                failure = startup_failure(name) if callable(startup_failure) else None
                if isinstance(failure, tuple):
                    entry["startup_error"] = {"code": failure[0], "message": failure[1]}
                allow_from = getattr(ch_cfg, "allow_from", None)
                if isinstance(allow_from, (list, tuple)) and allow_from:
                    entry["allow_from_count"] = len(allow_from)
                group_policy = getattr(ch_cfg, "group_policy", None)
                if isinstance(group_policy, str) and group_policy:
                    entry["group_policy"] = group_policy
            channels.append(entry)

        for name in active:
            if name == "cli":
                continue
            if not any(c["name"] == name for c in channels):
                channels.append({"name": name, "enabled": True, "running": True})

        return web.json_response({"channels": channels})

    async def lifecycle(self, request: web.Request) -> web.Response:
        guard = self._admin_guard(request, "channels_lifecycle")
        if guard is not None:
            return guard
        name = request.match_info["name"]
        action = request.match_info["action"]
        if action not in {"start", "stop", "restart"}:
            return web.json_response({"error": "unknown lifecycle action"}, status=404)
        if name == "cli":
            return web.json_response(
                {"error": f"channel '{name}' is managed by the process lifecycle"},
                status=409,
            )
        manager = self._server.channel_manager
        channel_config = getattr(manager.config, name, None)
        if not isinstance(getattr(channel_config, "enabled", None), bool):
            return web.json_response({"error": f"unknown channel '{name}'"}, status=404)

        async with self._lifecycle_locks.setdefault(name, asyncio.Lock()):
            return await self._apply_lifecycle(name, action)

    async def _apply_lifecycle(self, name: str, action: str) -> web.Response:
        from echo_agent.config.schema import Config
        from echo_agent.gateway.api.config import ConfigAPI

        manager = self._server.channel_manager
        config = getattr(self._server._agent_loop, "config", None)
        previous = getattr(manager.config, name)
        updated = previous
        if isinstance(config, Config) and action != "stop":
            try:
                saved, _ = ConfigAPI(self._server)._saved_config(config)
            except (OSError, ValueError):
                return web.json_response(
                    {"error": "saved configuration is invalid; correct it before changing channel lifecycle"}, status=409,
                )
            updated = getattr(saved.channels, name)
            existing = manager.get_channel(name)
            if action == "start" and existing is not None and existing.is_running and previous != updated:
                return web.json_response(
                    {"error": "channel is running with different settings; restart it to apply the saved configuration"},
                    status=409,
                )
        if action != "stop" and not updated.enabled:
            return web.json_response({"error": f"channel '{name}' is disabled"}, status=409)

        try:
            if action == "stop":
                await manager.stop_channel(name)
                channel = manager.get_channel(name)
                # Stopping never depends on valid replacement settings. When
                # available, update only enabled to keep runtime status useful;
                # credentials/allowlists remain those of the stopped instance.
                if isinstance(config, Config):
                    try:
                        saved, _ = ConfigAPI(self._server)._saved_config(config)
                    except (OSError, ValueError):
                        # Stop already succeeded; invalid replacement settings
                        # must not turn that recovery action into a failure.
                        pass
                    else:
                        getattr(manager.config, name).enabled = getattr(saved.channels, name).enabled
            else:
                setattr(manager.config, name, updated)
                try:
                    if action == "restart":
                        channel = await manager.restart_channel(name)
                    else:
                        channel = await manager.start_channel(name)
                    if not channel.is_running:
                        await manager.stop_channel(name)
                        raise RuntimeError("adapter did not start")
                except BaseException:
                    active = manager.get_channel(name)
                    if active is None or not active.is_running:
                        setattr(manager.config, name, previous)
                    raise
        except Exception as exc:
            code, message = describe_channel_failure(exc, action)
            logger.warning("Channel {} {} failed ({}, {}): {}", name, action, code, type(exc).__name__, message)
            return web.json_response(
                {"error": message, "error_code": code},
                status=502,
            )
        return web.json_response(
            {
                "success": True,
                "channel": {
                    "name": name,
                    "enabled": bool(getattr(getattr(manager.config, name), "enabled", False)),
                    "running": bool(channel and channel.is_running),
                },
            }
        )
