import asyncio
import json
import smtplib
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio

from echo_agent.agent.turn_run_store import TurnRunStore
from echo_agent.bus.events import ContentBlock, ContentType, OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import SendResult
from echo_agent.channels.dingtalk import DingTalkChannel
from echo_agent.channels.email import EmailChannel
from echo_agent.channels.qqbot import QQBotChannel
from echo_agent.channels.wecom import WeComChannel
from echo_agent.channels.weixin import WeixinChannel
from echo_agent.channels.manager import ChannelManager
from echo_agent.config.schema import (
    ChannelsConfig, DingTalkChannelConfig, EmailChannelConfig, QQBotChannelConfig, WeComChannelConfig, WeixinChannelConfig,
)
from echo_agent.gateway.api.deliveries import DeliveriesAPI
from echo_agent.scheduler.delivery import build_scheduled_job_handler
from echo_agent.scheduler.output import ScheduledOutputs
from echo_agent.scheduler.service import ScheduledJob, Scheduler, TriggerKind
from echo_agent.storage.sqlite import SQLiteBackend


@pytest_asyncio.fixture
async def runtime(tmp_path, monkeypatch):
    storage = SQLiteBackend(tmp_path / "runtime.db")
    await storage.initialize()
    store, bus = TurnRunStore(storage), MessageBus()
    bus.set_turn_run_store(store)
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(bus))
    outputs = ScheduledOutputs(bus, scheduler, store, tmp_path)
    bus.scheduled_outputs = outputs
    channel = WeixinChannel(WeixinChannelConfig(
        account_id="test@im.bot", token="secret", data_dir=str(tmp_path / "weixin")), bus)
    channel._send_session = MagicMock()
    channel._handle_message = AsyncMock()
    channel._running = True
    channel._send_file = AsyncMock(return_value=SendResult(True, message_id="file-receipt"))
    transport = AsyncMock(return_value={"message_id": 123})
    monkeypatch.setattr("echo_agent.channels.weixin._send_message", transport)
    bus.subscribe_outbound("weixin", channel.send)
    job = scheduler.add_job(ScheduledJob(name="Daily report", trigger=TriggerKind.CRON, cron_expr="30 6 * * *",
        payload={"command": "Generate a report", "deliver_channel": "weixin", "deliver_chat_id": "user",
                 "report_history_path": "reports/history.json"}))
    assert await scheduler.trigger_job(job.id)
    source = await bus._inbound_queue.get()
    report = tmp_path / "report.md"
    report.write_text("A real, finalized report")

    def outbound(caption="Daily report", *, artifact=True):
        event = OutboundEvent(channel="weixin", chat_id="user", content=[ContentBlock(type=ContentType.TEXT, text=caption)])
        event.metadata["_inbound_event_id"] = source.event_id
        if artifact:
            event.metadata.update(_tool_delivery=True, _artifact_id="artifact-one")
            event.content.append(ContentBlock(type=ContentType.FILE, url=str(report)))
        return event

    try:
        yield SimpleNamespace(**locals())
    finally:
        await outputs.stop()
        await storage.close()


async def refresh(runtime):
    runtime.channel._handle_message.side_effect = WeixinChannel._handle_message.__get__(runtime.channel)
    await runtime.channel._process_message({"from_user_id": "user", "message_id": "fresh-message",
        "context_token": "fresh-context", "item_list": [{"type": 1, "text_item": {"text": "你好"}}]})
    assert runtime.bus.weixin_reply_pending("user")
    runtime.bus._schedule_inbound(runtime.bus._inbound_queue.get_nowait())
    await asyncio.gather(*list(runtime.bus._inflight_inbound))
    await asyncio.wait_for(asyncio.gather(*list(runtime.outputs._recoveries.values())), 3)


@pytest.mark.asyncio
async def test_rejected_report_automatically_recovers_without_a_user_message(runtime):
    from echo_agent.channels.weixin_recovery import WeixinDeliveryRecovery
    from echo_agent.channels.weixin import _atomic_write_json

    r = runtime
    now = [100_000.0]
    r.channel._delivery_recovery._clock = lambda: now[0]
    r.channel._token_store.set("test@im.bot", "user", "saved-context")
    r.transport.return_value = {"ret": -2, "errmsg": "prepare failed"}
    first = await r.bus.publish_outbound(r.outbound())
    assert not first.ok and first.detail["recovery_action"] == "retry_later"
    run_id = r.job.run_history[-1]["run_id"]
    await r.scheduler.record_run_outcome(r.job.id, "completed", run_id=run_id)
    assert r.job.last_status == "delivery_pending"
    # Restore the channel's disk state as a new process would. Restarting cannot
    # spend another send attempt or permanently lose the recovery deadline.
    r.channel._delivery_recovery = WeixinDeliveryRecovery(
        r.channel._data_dir, "test@im.bot", "secret", _atomic_write_json, clock=lambda: now[0])
    await r.outputs.resume_waiting(lambda _: r.channel)
    assert not r.outputs._recoveries
    r.transport.assert_awaited_once()
    now[0] = first.detail["retry_at_ms"] / 1000 + 1
    r.transport.return_value = {"message_id": 456}
    r.outputs.recovery_interval_seconds = 0.01
    # Exercise the real background scanner, not just a manual recovery call.
    r.outputs._recovery_loop.cancel()
    await asyncio.gather(r.outputs._recovery_loop, return_exceptions=True)
    r.outputs._recovery_loop = None
    await r.outputs.resume_waiting(lambda _: r.channel)
    for _ in range(100):
        if not await r.store.list_outbound():
            break
        await asyncio.sleep(0.01)
    assert await r.store.list_outbound() == []
    assert r.job.last_status == "delivery_recovered"
    assert r.channel.delivery_health() == "ready"
    assert r.channel._token_store.get("test@im.bot", "user") == "saved-context"
    assert r.transport.await_count == 2
    await r.outputs._scan_waiting(lambda _: r.channel)
    assert r.transport.await_count == 2


@pytest.mark.asyncio
async def test_automatic_scanner_never_replays_an_unknown_send(runtime):
    r = runtime
    r.channel._token_store.set("test@im.bot", "user", "saved-context")
    r.transport.side_effect = TimeoutError("receipt lost")
    await r.bus.publish_outbound(r.outbound())
    await r.outputs.resume_waiting(lambda _: r.channel)
    await r.outputs._scan_waiting(lambda _: r.channel)
    assert not r.outputs._recoveries
    r.transport.assert_awaited_once()


@pytest.mark.asyncio
async def test_uncertain_part_overrides_an_older_automatic_recovery_hint(runtime):
    r = runtime
    r.channel._token_store.set("test@im.bot", "user", "saved-context")
    r.transport.return_value = {"ret": -2, "errmsg": "prepare failed"}
    event = r.outbound()
    await r.bus.publish_outbound(event)
    part_id = f"weixin:{event.event_id}:blocks:0"
    await r.store.claim_outbound_part(part_id, "fingerprint")
    await r.store.mark_outbound_unknown(part_id)
    server = SimpleNamespace(_agent_loop=SimpleNamespace(_turn_runs=r.store),
                             channel_manager=SimpleNamespace(get_channel=lambda _: r.channel),
                             _require_admin_token=lambda *a, **kw: None)
    row = json.loads((await DeliveriesAPI(server).list_messages(MagicMock())).text)["messages"][0]
    assert row["unknown_parts"] == 1
    assert not row["auto_retry"] and not row["recovery_action"]
    await r.outputs._scan_waiting(lambda _: r.channel)
    assert not r.outputs._recoveries


@pytest.mark.asyncio
async def test_automatic_recovery_remains_available_after_a_scan_failure(runtime, monkeypatch):
    r = runtime
    r.outputs.recovery_interval_seconds = 0.01
    await r.outputs.resume_waiting(lambda _: r.channel)
    scan = AsyncMock(side_effect=[OSError("temporary storage failure"), None, None, None])
    monkeypatch.setattr(r.outputs, "_scan_waiting", scan)
    for _ in range(50):
        if scan.await_count >= 2:
            break
        await asyncio.sleep(0.01)
    assert scan.await_count >= 2 and not r.outputs._recovery_loop.done()


@pytest.mark.asyncio
async def test_finalization_archives_before_send_and_history_contains_report_sources(runtime):
    from echo_agent.artifacts.store import ArtifactStore
    from echo_agent.agent.tools.artifact import ArtifactFinalizeTool, ArtifactDeliverTool
    from echo_agent.tools import ToolExecutionContext
    from echo_agent.gateway.api.cron_api import CronAPI

    r = runtime
    store = ArtifactStore(r.tmp_path, "artifacts", max_chunk_chars=3000, max_artifact_mb=1, allowed_extensions=[".md"])
    created = await store.create(r.source.session_key, filename="report.md", title="日报")
    artifact = created["artifact_id"]
    text = "# 日报\n\n## 新技术\n\n### 技术一\nhttps://example.com/paper\n"
    await store.append(r.source.session_key, artifact, sequence=0, content=text)
    finalized = await store.finalize(r.source.session_key, artifact)
    await r.outputs.artifact_progress(r.source, ArtifactFinalizeTool(store), finalized)
    run = r.job.run_history[-1]
    assert run["generation_status"] == "ready"
    assert (r.tmp_path / run["report_file"]).read_text() == text
    history = json.loads((r.tmp_path / "reports/history.json").read_text())
    assert history["reports"][0]["status"] == "pending_delivery"
    assert history["reports"][0]["sources"] == ["https://example.com/paper"]
    assert history["meta"]["reports_count"] == 1 and history["meta"]["last_run"]
    tool = ArtifactDeliverTool(store, r.bus.publish_outbound, lambda _: r.channel)
    result = await tool.execute({"artifact_id": artifact}, ToolExecutionContext(
        session_key=r.source.session_key, channel="weixin", chat_id="user", inbound_event_id=r.source.event_id))
    assert not result.success and not result.is_infra_failure and result.metadata["delivery_pending"]
    assert not result.metadata["delivered"]
    await r.scheduler.record_run_outcome(r.job.id, "completed", run_id=run["run_id"])
    assert run["status"] == "delivery_pending" and run["execution_status"] == "completed"
    server = SimpleNamespace(_workspace=r.tmp_path, _agent_loop=SimpleNamespace(scheduler=r.scheduler),
                             _require_admin_token=lambda *a, **kw: None)
    api = CronAPI(server)
    request = MagicMock(match_info={"id": r.job.id, "run_id": run["run_id"]})
    download = await api.download_report(request)
    assert download.status == 200 and download._path.read_text() == text
    assert download.headers["Cache-Control"] == "no-store"
    run["report_file"] = "/etc/passwd"
    assert (await api.download_report(request)).status == 404


@pytest.mark.asyncio
async def test_archive_never_overwrites_an_earlier_daily_report(runtime):
    r = runtime
    first = r.job.run_history[-1]
    a = await r.outputs._archive(r.job, first, r.report)
    second = {**first, "run_id": "different-run"}
    r.report.write_text("A newer report")
    b = await r.outputs._archive(r.job, second, r.report)
    assert a["report_file"] != b["report_file"]
    assert (r.tmp_path / a["report_file"]).read_text() == "A real, finalized report"
    assert (r.tmp_path / b["report_file"]).read_text() == "A newer report"


@pytest.mark.asyncio
async def test_report_supplies_missing_dedup_entries_with_receipt_backed_dates(runtime):
    r = runtime
    run = r.job.run_history[-1]
    run.update(report_items=[{"name": "Paper One", "sources": ["https://arxiv.org/abs/2610.12345"]}],
               report_file="reports/report.md")
    path = r.tmp_path / "reports/history.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"technologies": []}))
    await r.outputs._history(r.job, run, "pending_delivery")
    item = json.loads(path.read_text())["technologies"][0]
    assert "last_pushed" not in item and item["pending_push_date"]
    assert item["paper_id"] == "arXiv:2610.12345"
    await r.outputs._history(r.job, run, "success")
    data = json.loads(path.read_text())
    assert len(data["technologies"]) == 1
    assert data["technologies"][0]["last_pushed"] == data["reports"][0]["date"]


@pytest.mark.asyncio
async def test_late_history_does_not_clear_newer_delivery_or_overwrite_same_day_run(runtime):
    r = runtime
    old = r.job.run_history[-1]
    new = {**old, "run_id": "newer", "ts": old["ts"] + 1000}
    await r.outputs._history(r.job, new, "success")
    path = r.tmp_path / "reports/history.json"
    data = json.loads(path.read_text())
    day = data["reports"][0]["date"]
    data["technologies"] = [{"name": "old-paper", "first_seen": day, "last_pushed": "2099-01-01"}]
    path.write_text(json.dumps(data))
    await r.outputs._history(r.job, old, "success")
    await r.outputs._history(r.job, old, "pending_delivery")
    data = json.loads(path.read_text())
    assert len(data["reports"]) == 2
    assert data["meta"]["last_run_ms"] == new["ts"] and data["meta"]["last_run_status"] == "success"
    assert data["technologies"][0]["last_pushed"] == "2099-01-01"


@pytest.mark.asyncio
async def test_missing_context_retains_report_and_fresh_message_recovers_exactly_once(runtime):
    r = runtime
    event = r.outbound()
    result = await r.bus.publish_outbound(event)
    assert not result.ok and result.detail["error_code"] == "weixin_context_required"
    r.transport.assert_not_awaited()
    await r.scheduler.record_run_outcome(r.job.id, "error", "delivery failed", run_id=r.source.metadata["run_id"])
    await r.outputs.finished(r.source)
    assert r.job.last_status == "delivery_pending"
    await refresh(r)
    assert await r.store.list_outbound() == []
    assert r.job.last_status == "delivery_recovered"
    assert r.job.run_count == 1  # Recovery never re-executes the agent/tools.
    r.channel._send_file.assert_awaited_once()
    await r.outputs._recover("weixin", "user")
    r.channel._send_file.assert_awaited_once()
    history = json.loads((r.tmp_path / "reports/history.json").read_text())
    assert history["reports"][0]["status"] == "success"
    assert history["reports"][0]["pushed_at"]


@pytest.mark.asyncio
async def test_weixin_reply_is_sent_before_latest_report_and_older_report_is_kept(runtime):
    r = runtime
    old = r.outbound("First report")
    assert not (await r.bus.publish_outbound(old)).ok
    await r.scheduler.record_run_outcome(r.job.id, "completed", run_id=r.source.metadata["run_id"])
    assert await r.scheduler.trigger_job(r.job.id)
    source = r.bus._inbound_queue.get_nowait()
    latest = r.outbound("Latest report")
    latest.metadata["_inbound_event_id"] = source.event_id
    assert not (await r.bus.publish_outbound(latest)).ok

    async def reply(event):
        await r.outputs._recover("weixin", "user")  # a background scan during the user's turn
        r.transport.assert_not_awaited()
        assert (await r.bus.publish_outbound(OutboundEvent.text_reply("weixin", "user", "Current reply"))).ok

    r.bus.subscribe_inbound(reply)
    await refresh(r)
    assert [call.kwargs["text"] for call in r.transport.await_args_list] == ["Current reply", "Latest report"]
    await r.outputs._recover("weixin", "user")
    assert [row["event_id"] for row in await r.store.list_outbound()] == [old.event_id]


@pytest.mark.asyncio
async def test_report_uses_configured_backup_after_definite_failure(runtime):
    r = runtime
    adapter = WeComChannel(WeComChannelConfig(), r.bus)
    adapter._session = MagicMock()
    adapter._ensure_token = AsyncMock()
    backup = adapter._session.post
    backup.return_value = json_response({"errcode": 0, "msgid": "backup-receipt"})
    run = await setup_backup(r, adapter, "operator")
    await r.outputs.finished(r.source)
    await r.outputs.finished(r.source)
    await asyncio.gather(*r.outputs._fallbacks.values())
    backup.assert_called_once()
    payload = backup.call_args.kwargs["json"]
    assert payload["touser"] == "operator" and r.report.read_text() in payload["text"]["content"]
    assert run["delivery_status"] == "awaiting_context"
    assert run["fallback_delivery"]["status"] == "delivered"
    assert json.loads((r.tmp_path / "reports/history.json").read_text())["reports"][0]["status"] == "success"
    # A restart between the durable receipt and the run-history write must
    # reconcile the original attempt without sending it again.
    run.pop("fallback_delivery")
    restarted = ScheduledOutputs(r.bus, r.scheduler, r.store, r.tmp_path)
    await restarted._send_report_fallback(r.job, run)
    assert run["fallback_delivery"]["status"] == "delivered"
    backup.assert_called_once()
    await refresh(r)
    r.transport.assert_not_awaited()


async def setup_backup(runtime, adapter, recipient):
    r = runtime
    manager = ChannelManager(ChannelsConfig(), r.bus)
    manager._channels[adapter.name] = adapter
    r.bus.channel_lookup = manager.get_channel
    r.job.payload.update(fallback_channel=adapter.name, fallback_chat_id=recipient)
    r.source.metadata.update(fallback_channel=adapter.name, fallback_chat_id=recipient)
    r.outputs.register(r.source)
    assert not (await r.bus.publish_outbound(r.outbound())).ok
    await r.scheduler.record_run_outcome(r.job.id, "completed", run_id=r.source.metadata["run_id"])
    adapter._running = True
    return r.job.run_history[-1]


def json_response(payload):
    response = MagicMock(status=200)
    response.json = AsyncMock(return_value=payload)
    context = MagicMock()
    context.__aenter__.return_value = response
    return context


@pytest.mark.asyncio
@pytest.mark.parametrize(("kind", "endpoint"), [("c2c", "v2/users"), ("group", "v2/groups"), ("channel", "channels")])
async def test_qq_backup_routes_without_cached_inbound_and_keeps_the_report(runtime, kind, endpoint):
    r = runtime
    adapter = QQBotChannel(QQBotChannelConfig(media_enabled=True, markdown_support=False), r.bus)
    adapter._session = MagicMock()
    adapter._ensure_token = AsyncMock()
    adapter._session.post.return_value = json_response({"id": "qq-receipt"})
    run = await setup_backup(r, adapter, f"{kind}:operator")
    await r.outputs.finished(r.source)
    await asyncio.gather(*r.outputs._fallbacks.values())
    adapter._session.post.assert_called_once()
    call = adapter._session.post.call_args
    assert call.args[0].endswith(f"/{endpoint}/operator/messages")
    payload = call.kwargs["json"]
    assert "msg_id" not in payload and r.report.read_text() in payload["content"]
    assert run["fallback_delivery"]["status"] == "delivered"


@pytest.mark.asyncio
async def test_dingtalk_backup_sends_markdown_as_text(runtime):
    r = runtime
    adapter = DingTalkChannel(DingTalkChannelConfig(), r.bus)
    adapter._session = MagicMock()
    adapter._access_token, adapter._token_expires = "test", float("inf")
    adapter._ensure_token = AsyncMock()
    adapter._session.post.return_value = json_response({"processQueryKey": "receipt"})
    run = await setup_backup(r, adapter, "cid-room")
    await r.outputs.finished(r.source)
    await asyncio.gather(*r.outputs._fallbacks.values())
    adapter._session.post.assert_called_once()
    call = adapter._session.post.call_args
    payload = json.loads(call.kwargs["data"])
    assert call.args[0].endswith("/groupMessages/send")
    assert payload["openConversationId"] == "cid-room" and payload["msgKey"] == "sampleText"
    assert r.report.read_text() in json.loads(payload["msgParam"])["content"]
    assert run["fallback_delivery"]["status"] == "delivered"


@pytest.mark.asyncio
async def test_slow_backup_does_not_delay_finish_or_an_unrelated_send(runtime):
    r = runtime
    adapter = WeComChannel(WeComChannelConfig(), r.bus)
    entered, release = asyncio.Event(), asyncio.Event()

    async def send(event):
        if event.is_scheduled_backup:
            entered.set()
            await release.wait()
        return SendResult(True, message_id="receipt")

    adapter.send = AsyncMock(side_effect=send)
    run = await setup_backup(r, adapter, "operator")
    await asyncio.wait_for(r.outputs.finished(r.source), 1)
    await asyncio.wait_for(entered.wait(), 1)
    ordinary = await asyncio.wait_for(r.bus.publish_outbound(OutboundEvent.text_reply("wecom", "active-conversation", "reply")), 1)
    assert ordinary.ok
    assert "fallback_delivery" not in run
    release.set()
    await asyncio.gather(*r.outputs._fallbacks.values())
    assert run["fallback_delivery"]["status"] == "delivered"


@pytest.mark.asyncio
async def test_offline_backup_is_sent_when_channel_returns(runtime):
    r = runtime
    adapter = WeComChannel(WeComChannelConfig(), r.bus)
    adapter.send = AsyncMock(return_value=SendResult(True, message_id="receipt"))
    run = await setup_backup(r, adapter, "operator")
    adapter._running = False
    await r.outputs.finished(r.source)
    await asyncio.gather(*r.outputs._fallbacks.values())
    assert run["fallback_delivery"]["status"] == "waiting_channel"
    adapter.send.assert_not_awaited()
    r.outputs.recovery_interval_seconds = 0.01
    await r.outputs.resume_waiting(r.bus.channel_lookup)
    adapter._running = True
    for _ in range(100):
        if run["fallback_delivery"]["status"] == "delivered":
            break
        await asyncio.sleep(0.01)
    assert run["fallback_delivery"]["status"] == "delivered"
    adapter.send.assert_awaited_once()


@pytest.mark.asyncio
async def test_backup_status_requires_a_bound_outbound_event(runtime):
    r = runtime
    adapter = WeComChannel(WeComChannelConfig(), r.bus)
    adapter.send = AsyncMock(return_value=SendResult(True, message_id="receipt"))
    run = await setup_backup(r, adapter, "operator")
    unrelated = OutboundEvent.text_reply("wecom", "operator", "Ordinary reply",
        metadata={"scheduled_backup": True, "job_id": r.job.id, "run_id": run["run_id"]})
    assert (await r.bus.publish_outbound(unrelated)).ok
    assert "fallback_delivery" not in run
    assert r.outputs.latest_weixin_report_runs()[r.job.id] == run["run_id"]


@pytest.mark.asyncio
async def test_unknown_primary_receipt_does_not_start_the_backup(runtime):
    r = runtime
    r.channel._token_store.set("test@im.bot", "user", "saved-context")
    r.transport.side_effect = TimeoutError("receipt lost")
    adapter = WeComChannel(WeComChannelConfig(), r.bus)
    adapter.send = AsyncMock()
    run = await setup_backup(r, adapter, "operator")
    await r.outputs.finished(r.source)
    assert run["delivery_status"] == "unknown"
    assert not r.outputs._fallbacks
    adapter.send.assert_not_awaited()


@pytest.mark.asyncio
async def test_weixin_reply_priority_does_not_count_as_a_primary_failure(runtime):
    r = runtime
    r.channel._token_store.set("test@im.bot", "user", "saved-context")
    r.bus._weixin_replies["user"] = 1
    adapter = WeComChannel(WeComChannelConfig(), r.bus)
    adapter.send = AsyncMock()
    run = await setup_backup(r, adapter, "operator")
    await r.outputs.finished(r.source)
    assert run["deliveries"][0]["error_code"] == "weixin_reply_priority"
    assert not r.outputs._fallbacks
    r.bus._weixin_replies.clear()
    await r.outputs._recover("weixin", "user")
    assert run["delivery_status"] == "delivered"
    adapter.send.assert_not_awaited()


@pytest.mark.asyncio
async def test_old_callback_only_backup_receipt_cannot_suppress_weixin_recovery(runtime):
    r = runtime
    assert not (await r.bus.publish_outbound(r.outbound())).ok
    run = r.job.run_history[-1]
    run.update(fallback_target={"fallback_channel": "webhook", "fallback_chat_id": "callback"},
               fallback_delivery={"channel": "webhook", "event_id": f"scheduled-backup:{run['run_id']}",
                                  "status": "delivered"})
    await refresh(r)
    r.transport.assert_awaited_once()
    assert run["delivery_status"] == "delivered"


@pytest.mark.asyncio
@pytest.mark.parametrize("interruption", ["restart", "disconnect"])
async def test_backup_with_unknown_smtp_receipt_requires_confirmation(runtime, interruption):
    r = runtime
    adapter = EmailChannel(EmailChannelConfig(), r.bus)
    smtp = MagicMock()
    adapter._send_smtp = smtp
    run = await setup_backup(r, adapter, "operator@example.invalid")
    event_id = f"scheduled-backup:{run['run_id']}"
    if interruption == "restart":
        event = OutboundEvent.text_reply("email", "operator@example.invalid", r.report.read_text(), event_id=event_id,
            metadata={"scheduled_backup": True, "job_id": r.job.id, "run_id": run["run_id"]})
        await r.store.register_outbound(event)
        await adapter.send(event)
        await r.store.reconcile_orphaned()
        await r.outputs._send_report_fallback(r.job, run)
    else:
        smtp.side_effect = smtplib.SMTPServerDisconnected()
        await r.outputs.finished(r.source)
        await asyncio.gather(*r.outputs._fallbacks.values())
        smtp.side_effect = None
    assert run["fallback_delivery"]["status"] == "unknown"
    await refresh(r)
    r.transport.assert_not_awaited()
    assert await r.store.outbound_parts(event_id, "email") == []
    api = DeliveriesAPI(SimpleNamespace(
        _agent_loop=SimpleNamespace(_turn_runs=r.store, restore_delivered_clarification=AsyncMock()),
        _bus=r.bus, channel_manager=SimpleNamespace(get_channel=r.bus.channel_lookup),
        _require_admin_token=lambda *args, **kwargs: None))
    request = MagicMock()
    request.match_info = {"id": event_id}
    request.json = AsyncMock(return_value={"action": "retry"})
    assert (await api.recover(request)).status == 409
    smtp.assert_called_once()
    request.json.return_value["confirmed_not_delivered"] = True
    assert (await api.recover(request)).status == 200
    assert smtp.call_count == 2
    assert run["fallback_delivery"]["status"] == "delivered"


@pytest.mark.asyncio
async def test_upstream_rejection_cools_down_and_caption_changes_do_not_duplicate_report(runtime):
    r = runtime
    r.channel._token_store.set("test@im.bot", "user", "old-context")
    r.transport.return_value = {"ret": -2, "errmsg": "prepare failed"}
    first = r.outbound()
    result = await r.bus.publish_outbound(first)
    assert result.detail["recovery_action"] == "retry_later"
    second = r.outbound("Another caption chosen by the model")
    result = await r.bus.publish_outbound(second)
    assert not result.ok and first.event_id == second.event_id
    r.transport.assert_awaited_once()
    assert len(await r.store.list_outbound()) == 1
    r.transport.return_value = {"message_id": 456}
    await refresh(r)
    assert r.transport.await_count == 2
    assert await r.store.list_outbound() == []


@pytest.mark.asyncio
async def test_unknown_send_is_never_automatically_replayed(runtime):
    r = runtime
    r.channel._token_store.set("test@im.bot", "user", "old-context")
    r.transport.side_effect = asyncio.TimeoutError()
    event = r.outbound()
    result = await r.bus.publish_outbound(event)
    assert result.detail["delivery_unknown"]
    await refresh(r)
    r.transport.assert_awaited_once()
    records = await r.store.list_outbound()
    assert len(records) == 1 and records[0]["status"] == "unknown"


@pytest.mark.asyncio
async def test_receipts_override_premature_model_history_and_failure_summary_is_not_replayed(runtime):
    r = runtime
    await r.bus.publish_outbound(r.outbound())
    path = r.tmp_path / "reports/history.json"
    data = json.loads(path.read_text())
    day = data["reports"][0]["date"]
    data["reports"][0].update(status="success", pushed_at="invented")
    data["technologies"] = [{"name": "paper", "last_pushed": day}]
    path.write_text(json.dumps(data))
    await r.outputs.finished(r.source)
    data = json.loads(path.read_text())
    assert data["reports"][0]["status"] == "pending_delivery"
    assert data["reports"][0]["pushed_at"] is None
    assert data["technologies"][0]["last_pushed"] is None
    notice = r.outbound("Delivery failed. Please continue.", artifact=False)
    notice.delivery_origin = r.source
    notice.metadata["_turn_status"] = "incomplete"
    await r.bus.publish_outbound(notice)
    assert len(await r.store.list_outbound()) == 1
    await refresh(r)
    assert r.channel._send_file.await_count == 1
    assert (await r.store._storage.fetch_sql("SELECT status FROM outbound_messages WHERE event_id=?", (notice.event_id,)))[0]["status"] != "delivered"


@pytest.mark.asyncio
async def test_recovery_survives_process_restart_and_does_not_cross_chat_boundaries(runtime):
    r = runtime
    await r.bus.publish_outbound(r.outbound())
    await r.outputs.finished(r.source)
    r.bus.scheduled_outputs = ScheduledOutputs(r.bus, r.scheduler, r.store, r.tmp_path)
    await r.bus.scheduled_outputs._recover("weixin", "different-user")
    r.transport.assert_not_awaited()
    r.channel._token_store.set("test@im.bot", "user", "fresh-context")
    await r.bus.scheduled_outputs._recover("weixin", "user")
    assert await r.store.list_outbound() == []
    r.channel._send_file.assert_awaited_once()


@pytest.mark.asyncio
async def test_dashboard_explains_required_action_and_prevents_useless_retry(runtime):
    r = runtime
    event = r.outbound()
    await r.bus.publish_outbound(event)
    server = SimpleNamespace(_agent_loop=SimpleNamespace(_turn_runs=r.store), _bus=r.bus,
        channel_manager=SimpleNamespace(get_channel=lambda _: r.channel),
        _require_admin_token=lambda *a, **kw: None)
    api = DeliveriesAPI(server)
    request = MagicMock(query={})
    row = json.loads((await api.list_messages(request)).text)["messages"][0]
    assert row["recovery_action"] == "send_message" and row["auto_retry"] and not row["can_retry"]
    request.match_info = {"id": event.event_id}
    request.json = AsyncMock(return_value={"action": "retry"})
    response = await api.recover(request)
    assert response.status == 409
    assert json.loads(response.text)["error_code"] == "weixin_context_required"
    r.transport.assert_not_awaited()


@pytest.mark.asyncio
async def test_late_recovery_does_not_overwrite_a_newer_run(runtime):
    r = runtime
    await r.bus.publish_outbound(r.outbound())
    old_run_id = r.source.metadata["run_id"]
    await r.scheduler.record_run_outcome(r.job.id, "error", "delivery failed", run_id=old_run_id)
    await r.outputs.finished(r.source)
    assert await r.scheduler.trigger_job(r.job.id)
    new_source = await r.bus._inbound_queue.get()
    await r.scheduler.record_run_outcome(r.job.id, "incomplete", "new run incomplete", run_id=new_source.metadata["run_id"])
    await refresh(r)
    assert r.job.last_status == "incomplete" and r.job.last_error == "new run incomplete"
    assert r.job.run_history[0]["status"] == "delivery_recovered"


@pytest.mark.asyncio
async def test_startup_recovery_uses_saved_context_and_receipts(runtime):
    r = runtime
    await r.bus.publish_outbound(r.outbound())
    r.channel._token_store.set("test@im.bot", "user", "fresh-context")
    outputs = ScheduledOutputs(r.bus, r.scheduler, r.store, r.tmp_path)
    r.bus.scheduled_outputs = outputs
    await outputs.resume_waiting(lambda _: r.channel)
    await asyncio.wait_for(asyncio.gather(*list(outputs._recoveries.values())), 3)
    r.channel._send_file.assert_awaited_once()
    assert await r.store.list_outbound() == []
    await outputs.stop()


@pytest.mark.asyncio
async def test_real_channel_manager_preserves_durable_report_identity_across_restart(runtime):
    from echo_agent.config.schema import ChannelsConfig
    r = runtime
    manager = ChannelManager(ChannelsConfig(), r.bus)
    manager._channels["weixin"] = r.channel
    r.bus.subscribe_outbound_global(manager._filter_and_dispatch)
    event = r.outbound()
    assert not (await r.bus.publish_outbound(event)).ok
    r.bus.scheduled_outputs = ScheduledOutputs(r.bus, r.scheduler, r.store, r.tmp_path)
    r.channel._token_store.set("test@im.bot", "user", "fresh")
    await r.bus.scheduled_outputs._recover("weixin", "user")
    assert await r.store.list_outbound() == []
    assert r.job.run_history[-1]["deliveries"][0]["artifact_id"] == "artifact-one"
    r.channel._send_file.assert_awaited_once()


@pytest.mark.asyncio
async def test_saved_report_download_stays_inside_workspace_and_requires_admin(runtime):
    r = runtime
    event = r.outbound()
    await r.bus.publish_outbound(event)
    server = SimpleNamespace(_workspace=r.tmp_path, _agent_loop=SimpleNamespace(_turn_runs=r.store),
        _require_admin_token=lambda *a, **kw: None)
    api = DeliveriesAPI(server)
    request = MagicMock(match_info={"id": event.event_id, "index": "0"})
    response = await api.download_file(request)
    assert response.status == 200 and "attachment" in response.headers["Content-Disposition"]
    assert response.headers["Cache-Control"] == "no-store"
    request.match_info["index"] = "-1"
    assert (await api.download_file(request)).status == 404
    assert api._local_file("https://example.com/report.md") is None
    assert api._local_file("/etc/passwd") is None
    link = r.tmp_path / "outside"
    link.symlink_to("/etc/passwd")
    assert api._local_file(str(link)) is None
    from aiohttp import web
    server._require_admin_token = lambda *a, **kw: web.json_response({"error": "admin only"}, status=403)
    assert (await api.download_file(request)).status == 403


@pytest.mark.asyncio
async def test_saved_report_download_indexes_match_detail_order(tmp_path):
    local = tmp_path / "report.md"
    local.write_text("Saved report")
    event = OutboundEvent(channel="weixin", chat_id="user", content=[
        ContentBlock(type=ContentType.FILE, url="https://example.com/remote.md"),
        ContentBlock(type=ContentType.TEXT, text="Report caption"),
        ContentBlock(type=ContentType.FILE, url=str(local)),
        ContentBlock(type=ContentType.FILE, url="missing.md"),
    ])
    api = DeliveriesAPI(SimpleNamespace(
        _workspace=tmp_path,
        _agent_loop=SimpleNamespace(_turn_runs=SimpleNamespace(get_outbound_event=AsyncMock(return_value=event))),
        _require_admin_token=lambda *args, **kwargs: None,
    ))
    request = MagicMock(match_info={"id": event.event_id})

    detail = await api.message_detail(request)
    assert json.loads(detail.text) == {
        "text": "Report caption",
        "files": ["remote.md", "report.md", "missing.md"],
        "downloadable_files": [1],
    }
    for index, expected_status in enumerate([404, 200, 404]):
        request.match_info["index"] = str(index)
        assert (await api.download_file(request)).status == expected_status


@pytest.mark.asyncio
async def test_recovery_completes_all_text_fallback_parts_and_artifact_manifest(runtime):
    from echo_agent.artifacts.store import ArtifactStore
    from echo_agent.agent.tools.artifact import ArtifactDeliverTool
    from echo_agent.tools import ToolExecutionContext

    r = runtime
    store = ArtifactStore(r.tmp_path, "artifacts", max_chunk_chars=10000, max_artifact_mb=1, allowed_extensions=[".md"])
    created = await store.create(r.source.session_key, filename="long-report.md")
    artifact_id = created["artifact_id"]
    content = "# Report\n\n" + "All paragraphs must arrive.\n" * 25
    await store.append(r.source.session_key, artifact_id, sequence=0, content=content)
    await store.finalize(r.source.session_key, artifact_id)
    r.channel.supports_files = False
    tool = ArtifactDeliverTool(store, r.bus.publish_outbound, lambda _: r.channel, text_fallback_chunk_chars=100)
    r.outputs.artifact_deliver = tool
    ctx = ToolExecutionContext(session_key=r.source.session_key, channel="weixin", chat_id="user", inbound_event_id=r.source.event_id)
    assert not (await tool.execute({"artifact_id": artifact_id}, ctx)).success
    await r.scheduler.record_run_outcome(r.job.id, "error", "delivery failed", run_id=r.source.metadata["run_id"])
    # Simulate a changed runtime default after a restart. Recovery must keep
    # the original part boundaries and immutable delivery identity.
    tool._text_fallback_chunk_chars = 200
    await refresh(r)
    assert r.job.run_history[-1]["delivery_status"] == "delivered"
    assert r.transport.await_count == 8
    _, manifest = await store.finalized_path(r.source.session_key, artifact_id)
    assert manifest["deliveries"][0]["completed_parts"] == 8
    assert manifest["deliveries"][0]["delivered_at"]
    assert await r.store.list_outbound() == []
