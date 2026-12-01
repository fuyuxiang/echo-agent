"""Delivery receipt value objects: track an outbound event's real fate.

A published outbound event is not the same as a delivered one. This module
lets publish_outbound report which stage delivery actually reached so that
cron jobs / background tasks / HTTP waits stop reporting success for messages
that never left the process.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from echo_agent.channels.base import SendResult


class DeliveryStage(str, Enum):
    GENERATED = "generated"      # content produced, not yet on the bus
    ENQUEUED = "enqueued"        # accepted onto the bus/queue
    ACCEPTED = "accepted"        # a handler took it, but gave no platform receipt
    DELIVERED = "delivered"      # platform confirmed delivery
    FAILED = "failed"            # explicit failure
    NO_HANDLER = "no_handler"    # no subscriber; silently dropped


@dataclass
class DeliveryResult:
    stage: DeliveryStage
    channel: str
    error: str | None = None
    detail: dict = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        # Decision: ACCEPTED counts as success (conservative compatibility) —
        # handlers returning None have no receipt capability, so we cannot fault
        # them; only an explicit failure or exception is treated as failed.
        return self.stage in (DeliveryStage.DELIVERED, DeliveryStage.ACCEPTED)

    def merge(self, other: "DeliveryResult") -> "DeliveryResult":
        """Combine handlers/targets without losing failures or recovery context."""
        order = {
            DeliveryStage.FAILED: 3,
            DeliveryStage.DELIVERED: 2,
            DeliveryStage.ACCEPTED: 1,
            DeliveryStage.NO_HANDLER: 0,
        }
        best = self if order[self.stage] >= order[other.stage] else other
        routes = [*self.detail.get("routes", []), *other.detail.get("routes", [])]
        unknown = self.detail.get("delivery_unknown") or other.detail.get("delivery_unknown")
        if not routes and not unknown:
            return best
        detail = dict(best.detail)
        if routes:
            detail["routes"] = routes
        if unknown:
            # One uncertain target prevents an automatic replay of the entire
            # message, even when another target returned a definite failure.
            detail["delivery_unknown"] = True
        return DeliveryResult(best.stage, best.channel, best.error, detail)

    @classmethod
    def from_send_result(cls, sr: "SendResult", channel: str) -> "DeliveryResult":
        # A channel can intentionally skip a non-final event (for example an
        # uneditable channel suppressing a progress chunk). That is successful
        # handling, but it is not platform delivery. Preserve the historical
        # ``ok`` compatibility of ACCEPTED while letting callers that require a
        # real receipt (notably approval prompts) distinguish the two.
        if sr.skipped:
            detail = {"skipped": True}
            if sr.deferred:
                detail["deferred"] = True
            return cls(DeliveryStage.ACCEPTED, channel, detail=detail)
        if sr.success:
            detail = {"message_id": sr.message_id}
            if sr.message_ids:
                detail["message_ids"] = list(sr.message_ids)
            if sr.deferred:
                detail["deferred"] = True
            return cls(DeliveryStage.DELIVERED, channel, detail=detail)
        detail = {"deferred": True} if sr.deferred else {}
        if sr.delivery_unknown:
            detail["delivery_unknown"] = True
        if sr.message_ids:
            detail["message_ids"] = list(sr.message_ids)
        if sr.error_code:
            detail["error_code"] = sr.error_code
        if sr.recovery_action:
            detail["recovery_action"] = sr.recovery_action
        if getattr(sr, "retry_at_ms", 0):
            detail["retry_at_ms"] = sr.retry_at_ms
        if getattr(sr, "retry_attempts", 0):
            detail["retry_attempts"] = sr.retry_attempts
        return cls(
            DeliveryStage.FAILED,
            channel,
            error=sr.error or "send failed",
            detail=detail,
        )
