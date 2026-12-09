"""Delivery router — cross-platform and cron output routing."""

from __future__ import annotations

from typing import Callable

from loguru import logger

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.delivery import DeliveryResult, DeliveryStage
from echo_agent.bus.queue import MessageBus


class DeliveryRouter:

    def __init__(self, bus: MessageBus):
        self._bus = bus
        self._rules: list[tuple[Callable[[OutboundEvent], bool], str, str]] = []
        self._subscribed = False
        self.subscribe()

    def subscribe(self) -> None:
        if not self._subscribed:
            self._bus.subscribe_outbound_global(self._on_outbound)
            self._subscribed = True

    def unsubscribe(self) -> None:
        if self._subscribed:
            self._bus.unsubscribe_outbound_global(self._on_outbound)
            self._subscribed = False

    def add_rule(
        self,
        predicate: Callable[[OutboundEvent], bool],
        target_channel: str,
        target_chat_id: str,
    ) -> None:
        self._rules.append((predicate, target_channel, target_chat_id))

    def add_cron_route(
        self,
        cron_session_key: str,
        target_channel: str,
        target_chat_id: str,
    ) -> None:
        def _match(event: OutboundEvent) -> bool:
            source = event.metadata.get("source_session_key", "")
            return source == cron_session_key or (
                source.startswith("cron:") and cron_session_key == "*"
            )

        self.add_rule(_match, target_channel, target_chat_id)
        logger.info(
            "Cron route: {} → {}:{}",
            cron_session_key, target_channel, target_chat_id,
        )

    def add_mirror_route(
        self,
        source_channel: str,
        target_channel: str,
        target_chat_id: str,
    ) -> None:
        def _match(event: OutboundEvent) -> bool:
            return event.channel == source_channel and not event.metadata.get("_routed")

        self.add_rule(_match, target_channel, target_chat_id)
        logger.info(
            "Mirror route: {} → {}:{}",
            source_channel, target_channel, target_chat_id,
        )

    async def _on_outbound(self, event: OutboundEvent) -> DeliveryResult:
        receipt = DeliveryResult(DeliveryStage.NO_HANDLER, event.channel)
        routes = []
        if event.metadata.get("_routed"):
            return receipt

        for predicate, target_channel, target_chat_id in self._rules:
            try:
                if not predicate(event):
                    continue
            except Exception as e:
                logger.debug("Route predicate failed: {}", e)
                continue

            routed = OutboundEvent(
                channel=target_channel,
                chat_id=target_chat_id,
                content=list(event.content),
                reply_to_id=event.reply_to_id,
                metadata={**event.metadata, "_routed": True},
                is_final=event.is_final,
                message_kind=event.message_kind,
                delivery_origin=event.delivery_origin,
            )
            result = await self._bus.publish_outbound(routed)
            if result.stage is DeliveryStage.NO_HANDLER:
                result = DeliveryResult(
                    DeliveryStage.FAILED, target_channel,
                    error=f"no handler for routed target {target_channel}:{target_chat_id}",
                )
            routes.append({
                "channel": target_channel, "chat_id": target_chat_id,
                "stage": result.stage.value, "error": result.error,
                "detail": dict(result.detail),
            })
            receipt = receipt.merge(result)
        if routes:
            receipt = DeliveryResult(receipt.stage, receipt.channel, receipt.error, {
                **receipt.detail, "routes": routes,
            })
        return receipt

    @property
    def rule_count(self) -> int:
        return len(self._rules)
