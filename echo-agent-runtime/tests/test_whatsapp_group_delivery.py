from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import ValidationError

from echo_agent.agent.tools.cronjob import CronjobTool
from echo_agent.agent.tools.message import MessageTool
from echo_agent.agent.turn_run_store import TurnRunStore
from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import SendResult
from echo_agent.channels.manager import ChannelManager
from echo_agent.channels.whatsapp import WhatsAppChannel
from echo_agent.config.schema import ChannelsConfig, WhatsAppChannelConfig
from echo_agent.scheduler.delivery import build_scheduled_job_handler, inbound_event_from_job, report_backup_route
from echo_agent.scheduler.output import ScheduledOutputs
from echo_agent.scheduler.service import ScheduledJob, Scheduler
from echo_agent.storage.sqlite import SQLiteBackend
from echo_agent.tools import ToolExecutionContext


def test_unknown_whatsapp_group_policy_is_rejected():
    with pytest.raises(ValidationError, match="groupPolicy"):
        WhatsAppChannelConfig.model_validate({"groupPolicy": "mentoin"})


@pytest.mark.asyncio
async def test_whatsapp_ignores_unmentioned_group_file_before_downloading():
    bus = MessageBus()
    channel = WhatsAppChannel(WhatsAppChannelConfig(), bus)
    channel._download_whatsapp_media = AsyncMock()
    await channel._process_message({
        "from": "15550100", "group_id": "group-id", "type": "document",
        "document": {"id": "document-id", "filename": "file.pdf"},
    }, {"metadata": {"display_phone_number": "+1 555-0101"}}, [])
    assert bus.pending_inbound == 0
    channel._download_whatsapp_media.assert_not_awaited()


@pytest.mark.asyncio
async def test_whatsapp_allows_unmentioned_group_answer_from_question_owner():
    bus = MessageBus()
    channel = WhatsAppChannel(WhatsAppChannelConfig(), bus)

    async def pending_question(name, group, sender, *, is_group):
        return (name, group, sender, is_group) == ("whatsapp", "group-id", "15550100", True)

    bus.has_clarification = pending_question
    callback = {"metadata": {"display_phone_number": "+1 555-0101"}}
    for sender in ("15550102", "15550100"):
        await channel._process_message({
            "from": sender, "group_id": "group-id", "type": "text", "text": {"body": "yes"},
        }, callback, [])
    assert bus.pending_inbound == 1
    assert bus._inbound_queue.get_nowait().sender_id == "15550100"


@pytest.mark.asyncio
@pytest.mark.parametrize("target,context,recipient,kind", [
    ("group-id", ToolExecutionContext(channel="whatsapp", chat_id="group-id", is_group=True), "group-id", "group"),
    ("group:group-id", ToolExecutionContext(channel="cli", chat_id="local"), "group-id", "group"),
    ("15550100", ToolExecutionContext(channel="whatsapp", chat_id="group-id", is_group=True), "15550100", None),
])
async def test_tool_delivery_resolves_whatsapp_target(target, context, recipient, kind):
    bus = MessageBus()
    manager = ChannelManager(ChannelsConfig(), bus)
    channel = WhatsAppChannel(WhatsAppChannelConfig(), bus)
    channel._session = MagicMock()
    channel._post_payload = AsyncMock(return_value=SendResult(success=True, message_id="receipt"))
    manager._channels["whatsapp"] = channel
    tool = MessageTool(bus.publish_outbound)
    result = await tool.execute({"channel": "whatsapp", "chat_id": target, "text": "message"}, context)
    assert result.success
    payload = channel._post_payload.await_args.args[1]
    assert payload["to"] == recipient
    assert payload.get("recipient_type") == kind


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit", [False, True])
async def test_scheduled_whatsapp_group_route_survives_storage(tmp_path, explicit):
    scheduler = Scheduler(tmp_path / "schedule.json")
    tool = CronjobTool(scheduler)
    params = {"action": "create", "name": "report", "schedule": "0 8 * * *", "command": "daily report"}
    context = ToolExecutionContext(channel="whatsapp", chat_id="group-id", is_group=True,
                                   session_key="whatsapp:group-id:user")
    if explicit:
        params.update(target_channel="whatsapp", target_chat_id="group:group-id")
        context = ToolExecutionContext(channel="cli", chat_id="local", session_key="cli:local")
    result = await tool.execute(params, context)
    assert result.success, result.error
    job = scheduler.list_jobs()[0]
    assert job.payload["deliver_chat_id"] == "group:group-id"
    source = inbound_event_from_job(ScheduledJob.from_dict(job.to_dict()))
    assert source.chat_id == "group-id"
    assert source.session_key == context.session_key
    adapter = WhatsAppChannel(WhatsAppChannelConfig(), MessageBus())
    adapter._session = MagicMock()
    adapter._post_payload = AsyncMock(return_value=SendResult(success=True, message_id="receipt"))
    outgoing = OutboundEvent.text_reply(source.channel, source.chat_id, "report", metadata=source.metadata)
    assert (await adapter.send(outgoing)).success
    payload = adapter._post_payload.await_args.args[1]
    assert (payload["to"], payload["recipient_type"]) == ("group-id", "group")
    assert report_backup_route("whatsapp", "group:group-id") == ("group-id", {"conversation_type": "group"})


@pytest.mark.asyncio
async def test_whatsapp_group_fixed_reminder_replays_its_durable_route(tmp_path):
    storage = SQLiteBackend(tmp_path / "runtime.db")
    await storage.initialize()
    store = TurnRunStore(storage)
    bus = MessageBus()
    bus.set_turn_run_store(store)
    scheduler = Scheduler(tmp_path / "schedule.json", on_job=build_scheduled_job_handler(bus))
    outputs = ScheduledOutputs(bus, scheduler, store, tmp_path)
    bus.scheduled_outputs = outputs
    channel = WhatsAppChannel(WhatsAppChannelConfig(), bus)
    channel._session = MagicMock()
    channel._post_payload = AsyncMock(return_value=SendResult(success=True, message_id="receipt"))
    bus.subscribe_outbound("whatsapp", channel.send)
    try:
        tool = CronjobTool(scheduler)
        result = await tool.execute({
            "action": "create", "name": "reminder", "schedule": "0 8 * * *", "delivery_text": "don't forget",
            "target_channel": "whatsapp", "target_chat_id": "group:group-id",
        })
        assert result.success, result.error
        job = scheduler.list_jobs()[0]
        assert await scheduler.trigger_job(job.id)
        run = job.run_history[-1]
        assert run["delivery_status"] == "delivered"
        stored = await store.get_outbound_event(run["deliveries"][0]["event_id"])
        assert stored.chat_id == "group-id"
        assert stored.metadata["conversation_type"] == "group"
        assert (await channel.send(stored)).success
        channel._post_payload.assert_awaited_once()
        payload = channel._post_payload.await_args.args[1]
        assert (payload["to"], payload["recipient_type"]) == ("group-id", "group")
    finally:
        await outputs.stop()
        await storage.close()
