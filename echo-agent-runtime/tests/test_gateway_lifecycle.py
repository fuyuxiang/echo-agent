"""Exercise lifecycle ownership with a real loopback listener and workspace."""

import asyncio
import errno

import aiohttp
from aiohttp import web
import pytest

from echo_agent.bus.delivery import DeliveryStage
from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import SendResult
from echo_agent.channels.manager import ChannelManager
from echo_agent.cli.workspace import read_runtime_endpoint, write_runtime_endpoint
from echo_agent.config.schema import Config
from echo_agent.gateway.server import GatewayServer
from echo_agent.session.manager import SessionManager


def _gateway(workspace):
    config = Config()
    config.gateway.port = 0
    bus = MessageBus()
    return GatewayServer(
        config.gateway, bus, ChannelManager(config.channels, bus),
        SessionManager(workspace / "sessions"), workspace,
    )


@pytest.mark.asyncio
async def test_concurrent_starts_and_stops_leave_one_listener_and_one_stop_hook(tmp_path):
    gateway = _gateway(tmp_path)
    lifecycle = []

    async def on_start():
        lifecycle.append("start")

    async def on_stop():
        lifecycle.append("stop")

    gateway.hooks.register("gateway_start", on_start)
    gateway.hooks.register("gateway_stop", on_stop)
    try:
        await asyncio.gather(gateway.start(), gateway.start())
        port = gateway.actual_port
        assert read_runtime_endpoint(tmp_path)["port"] == port
        async with aiohttp.ClientSession() as client:
            async with client.get(f"http://127.0.0.1:{port}/meta") as response:
                assert response.status == 200
        await asyncio.gather(gateway.stop(), gateway.stop())
        assert lifecycle == ["start", "stop"]
        assert read_runtime_endpoint(tmp_path) is None
        assert not gateway.is_running
        async with aiohttp.ClientSession() as client:
            with pytest.raises(aiohttp.ClientConnectorError):
                await client.get(f"http://127.0.0.1:{port}/meta")
    finally:
        await gateway.stop()


@pytest.mark.asyncio
async def test_cancelled_start_releases_listener_and_workspace_endpoint(tmp_path):
    gateway = _gateway(tmp_path)
    entered = asyncio.Event()

    async def on_start():
        entered.set()
        await asyncio.Future()

    gateway.hooks.register("gateway_start", on_start)
    startup = asyncio.create_task(gateway.start())
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        port = read_runtime_endpoint(tmp_path)["port"]
        startup.cancel()
        with pytest.raises(asyncio.CancelledError):
            await startup
        assert read_runtime_endpoint(tmp_path) is None
        assert not gateway.is_running
        async with aiohttp.ClientSession() as client:
            with pytest.raises(aiohttp.ClientConnectorError):
                await client.get(f"http://127.0.0.1:{port}/meta")
    finally:
        startup.cancel()
        await asyncio.gather(startup, return_exceptions=True)
        await gateway.stop()


@pytest.mark.asyncio
async def test_failed_bind_does_not_clear_an_endpoint_this_gateway_never_published(tmp_path, monkeypatch):
    write_runtime_endpoint(tmp_path, host="127.0.0.1", port=58123, pid=42, ws_path="/ws")
    gateway = _gateway(tmp_path)

    async def fail_start(_site):
        raise OSError(errno.EADDRINUSE, "test port is busy")

    with monkeypatch.context() as patch:
        patch.setattr(web.TCPSite, "start", fail_start)
        with pytest.raises(RuntimeError, match="已被占用"):
            await gateway.start()
        await gateway.stop()

    assert not gateway.is_running
    assert read_runtime_endpoint(tmp_path)["pid"] == 42


@pytest.mark.asyncio
async def test_shutdown_closes_interactive_and_dashboard_sockets_before_auth(tmp_path):
    gateway = _gateway(tmp_path)
    await gateway.start()
    url = f"http://127.0.0.1:{gateway.actual_port}"
    try:
        async with aiohttp.ClientSession() as client:
            async with client.ws_connect(f"{url}/ws") as interactive, client.ws_connect(f"{url}/ws/dashboard") as dashboard:
                await asyncio.wait_for(gateway.stop(), timeout=2)
                for socket in (interactive, dashboard):
                    closed = await asyncio.wait_for(socket.receive(), timeout=2)
                    assert closed.type == aiohttp.WSMsgType.CLOSE
                    assert closed.data == aiohttp.WSCloseCode.GOING_AWAY
    finally:
        await gateway.stop()


@pytest.mark.asyncio
async def test_gateway_stop_detaches_routes_from_shared_bus_until_restart(tmp_path):
    gateway = _gateway(tmp_path)
    gateway.delivery_router.add_mirror_route("source", "sink", "room")
    received = []

    async def sink(event):
        received.append(event.text)
        return SendResult(success=True)

    gateway._bus.subscribe_outbound("sink", sink)

    async def publish(text):
        return await gateway._bus.publish_outbound(OutboundEvent.text_reply("source", "room", text))

    try:
        await gateway.start()
        assert (await publish("first")).stage is DeliveryStage.DELIVERED
        await gateway.stop()
        assert (await publish("stopped")).stage is DeliveryStage.NO_HANDLER
        assert gateway._remember_delivery_scope not in gateway._bus._inbound_subscribers
        assert gateway._handle_outbound not in gateway._bus._global_outbound_handlers
        await gateway.start()
        assert (await publish("restarted")).stage is DeliveryStage.DELIVERED
        assert received == ["first", "restarted"]
    finally:
        await gateway.stop()
