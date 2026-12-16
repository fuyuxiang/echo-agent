"""Scheduled job delivery helpers."""

from __future__ import annotations

from typing import Any, Awaitable, Callable

from echo_agent.bus.events import ContentBlock, ContentType, EventType, InboundEvent
from echo_agent.channels.targets import whatsapp_target
from echo_agent.scheduler.authorization import verify as verify_authorization


# Native adapters that address a recipient without a reply ID or an inbound
# HTTP/WebSocket waiter. Personal Weixin needs context from an inbound message.
REPORT_BACKUP_CHANNELS = frozenset({
    "telegram", "discord", "slack", "whatsapp", "qqbot", "feishu",
    "dingtalk", "email", "wecom", "matrix",
})


def target_from_session_key(session_key: str) -> tuple[str, str]:
    if not session_key or ":" not in session_key:
        return "", ""
    if session_key.startswith("gateway:"):
        parts = session_key.split(":", 2)
        if len(parts) == 3 and parts[1] and parts[2]:
            return f"gateway:{parts[1]}", parts[2]
        return "", ""
    # 普通通道键为 channel:chat_id，或群聊 per_user 的 channel:chat_id:sender_id。
    # 投递目标始终是群/会话本身(chat_id)，需剥离末段 sender 后缀。
    # 前提(trusted-operator)：group-capable 通道的 chat_id 不含冒号。
    parts = session_key.split(":")
    channel = parts[0]
    chat_id = parts[1] if len(parts) >= 2 else ""
    return (channel, chat_id) if channel and chat_id else ("", "")


def report_fallback_target(payload: dict) -> tuple[str, str]:
    channel = payload.get("fallback_channel")
    chat_id = payload.get("fallback_chat_id")
    return (
        channel.strip() if isinstance(channel, str) else "",
        chat_id.strip() if isinstance(chat_id, str) else "",
    )


def report_backup_receipt(run: dict) -> dict:
    backup = run.get("fallback_delivery") or {}
    channel, _ = report_fallback_target(run.get("fallback_target") or {})
    if (channel in REPORT_BACKUP_CHANNELS and backup.get("channel") == channel
            and backup.get("event_id") == f"scheduled-backup:{run.get('run_id')}"):
        return backup
    return {}


def report_backup_route(channel: str, recipient: str) -> tuple[str, dict[str, str]]:
    if channel == "whatsapp":
        chat_id, is_group = whatsapp_target(recipient)
        if not chat_id:
            raise ValueError("WhatsApp group delivery needs group:<ID>")
        return chat_id, {"conversation_type": "group"} if is_group else {}
    if channel == "qqbot":
        # Bare IDs were accepted previously and keep the group's default route.
        kind, separator, chat_id = recipient.partition(":")
        if not separator:
            return recipient, {"msg_type": "group"}
        if kind not in {"c2c", "group", "channel"} or not chat_id.strip() or ":" in chat_id:
            raise ValueError("QQ Bot backup needs group:<ID>, c2c:<ID> or channel:<ID>")
        return chat_id.strip(), {"msg_type": kind}
    return recipient, {}


def scheduled_delivery_target(payload: dict) -> tuple[str, str]:
    source = str(payload.get("source_session_key") or payload.get("session_key") or "").strip()
    source_channel, source_chat_id = target_from_session_key(source)
    return (str(payload.get("deliver_channel") or payload.get("channel") or "").strip() or source_channel,
            str(payload.get("deliver_chat_id") or payload.get("chat_id") or "").strip() or source_chat_id)


def inbound_event_from_job(job: Any) -> InboundEvent:
    payload = job.payload if isinstance(job.payload, dict) else {}
    command = str(payload.get("command") or payload.get("message") or "").strip()
    if not command:
        raise ValueError(f"Scheduled job {job.id} has no command payload")

    source_session_key = str(payload.get("source_session_key") or payload.get("session_key") or "").strip()
    target_channel, target_chat_id = scheduled_delivery_target(payload)
    route = {}
    if target_channel == "whatsapp" and target_chat_id:
        target_chat_id, route = report_backup_route(target_channel, target_chat_id)

    session_key_override = source_session_key or None
    if not target_channel or not target_chat_id:
        target_channel = "cron"
        target_chat_id = f"cron:{job.id}"
        session_key_override = f"cron:{job.id}"

    # A scheduled job runs with no human at the keyboard, so mark it unattended
    # (otherwise the approval gate would route EXEC/DANGEROUS calls to a manual
    # prompt that never gets answered — the job would hang or fail at fire time).
    #
    # Whether it may actually DO unattended WRITE/EXEC work is a separate
    # question, answered by the per-job authorization: a grant issued by a human
    # and bound to this job's current content. This used to read a payload key
    # that defaulted to True, so existing in the store was treated as proof of
    # consent — which it is not for jobs created through the REST API. A job with
    # no valid grant still fires; its privileged tool calls are what get denied.
    authorized = verify_authorization(job)

    is_group = bool(payload.get("is_group", False))

    fallback_channel, fallback_chat_id = report_fallback_target(payload)
    return InboundEvent(
        event_type=EventType.CRON,
        channel=target_channel,
        sender_id="cron",
        chat_id=target_chat_id,
        content=[ContentBlock(type=ContentType.TEXT, text=command)],
        session_key_override=session_key_override,
        # Trust signals go on the typed fields, not metadata: this is the only
        # producer allowed to grant them, and putting them on first-class fields
        # means no external channel payload can forge them (base._build_event
        # never sets these). The approval gate reads event.unattended /
        # event.cron_authorized directly.
        unattended=True,
        cron_authorized=bool(authorized),
        is_group=is_group,
        # Typed lane hint (never metadata): scheduled work always belongs to
        # the isolated cron lane, independent of its target/session key.
        lane="cron",
        metadata={
            "job_id": job.id,
            "run_id": str(getattr(job, "run_id", "") or ""),
            "job_name": job.name,
            "source_session_key": source_session_key or session_key_override or "",
            "deliver_channel": target_channel,
            "deliver_chat_id": target_chat_id,
            "fallback_channel": fallback_channel,
            "fallback_chat_id": fallback_chat_id,
            **route,
        },
    )


def build_scheduled_job_handler(bus: Any, *, inspection_runner: Any = None) -> Callable[[Any], Awaitable[str | None]]:
    async def _on_job(job: Any) -> str | None:
        payload = job.payload if isinstance(job.payload, dict) else {}
        if payload.get("_inspection_tick") and inspection_runner is not None:
            await inspection_runner()
            return "inspection"
        if payload.get("delivery_mode") == "reminder":
            from echo_agent.scheduler.reminders import deliver_reminder
            return await deliver_reminder(bus, job)
        admission = getattr(job, "_admission", None)
        if admission is not None:
            admission.guarded = True
        event = inbound_event_from_job(job)
        outputs = getattr(bus, "scheduled_outputs", None)

        def admit() -> bool:
            if admission is not None and not admission.claim():
                return False
            if outputs is not None:
                outputs.register(event)
            return True

        if admission is None:
            admit()
            accepted = await bus.publish_inbound(event)
        else:
            accepted = await bus.publish_inbound(event, admit=admit)
        if not accepted:
            if admission is not None and not admission.is_current():
                return "skipped"
            raise RuntimeError(
                f"Scheduled job {job.id} was rejected by the bus (queue full or shutting down)"
            )
        # "queued", not "success": at this point the event is only accepted onto
        # the bus; the agent run and any user-facing delivery happen
        # asynchronously afterwards. The loop later calls
        # Scheduler.record_run_outcome to overwrite this with the terminal
        # "completed"/"error" once the turn finishes, so a job that never runs
        # or crashes downstream is no longer masked as a success.
        return "queued"

    return _on_job
