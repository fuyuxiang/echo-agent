"""Async message bus with pub/sub for event routing."""

from __future__ import annotations

import asyncio
import weakref
from collections import Counter, defaultdict
from typing import TYPE_CHECKING, Any, Awaitable, Callable

from loguru import logger

from echo_agent.bus.delivery import DeliveryResult, DeliveryStage
from echo_agent.bus.events import EventType, InboundEvent, OutboundEvent
from echo_agent.bus.rate_limiter import SessionRateLimiter

if TYPE_CHECKING:
    from echo_agent.channels.base import SendResult

InboundHandler = Callable[[InboundEvent], Awaitable[None]]
InboundRejectionHandler = Callable[[InboundEvent, str], Awaitable[None]]
OutboundHandler = Callable[[OutboundEvent], Awaitable["SendResult | DeliveryResult | None"]]


class _InboundQueue(asyncio.Queue[InboundEvent]):
    """Allow a producer to revalidate a pending submission when a slot opens."""

    def __init__(self, maxsize: int):
        super().__init__(maxsize)
        self._space_available = asyncio.Event()

    def put_nowait(self, item: InboundEvent) -> None:
        super().put_nowait(item)
        if self.full():
            self._space_available.clear()

    def get_nowait(self) -> InboundEvent:
        item = super().get_nowait()
        self._space_available.set()
        return item

    async def put_if(self, item: InboundEvent, admit: Callable[[], bool]) -> bool:
        while self.full():
            await self._space_available.wait()
        # No suspension between the producer's final check and accepting the event.
        if not admit():
            return False
        self.put_nowait(item)
        return True


class MessageBus:
    """Central event bus that decouples channels from the agent loop.

    Channels publish inbound events; the agent loop subscribes.
    The agent loop publishes outbound events; channels subscribe.
    """

    def __init__(self, max_queue_size: int = 1000, max_concurrency: int = 50):
        self._inbound_queue = _InboundQueue(max_queue_size)
        # Trusted control events use a separate ingress lane.  A single FIFO
        # cannot provide a real escape hatch: once its dispatcher is waiting for
        # normal-work capacity, a cancel queued behind that work can no longer be
        # observed.  Control handlers are deliberately cheap and do not acquire
        # the normal concurrency semaphore, so this lane has its own bounded
        # queue and independent dispatcher.
        self._control_queue: asyncio.Queue[InboundEvent] = asyncio.Queue(
            maxsize=max_queue_size,
        )
        self._outbound_handlers: dict[str, list[OutboundHandler]] = defaultdict(list)
        self._clarification_checker = None

        self._global_outbound_handlers: list[OutboundHandler] = []
        self._inbound_subscribers: list[InboundHandler] = []
        self._inbound_rejection_handlers: list[InboundRejectionHandler] = []
        self._running = False
        self._accepting = True
        self._dispatch_task: asyncio.Task | None = None
        self._control_dispatch_task: asyncio.Task | None = None
        self._inflight_inbound: set[asyncio.Task] = set()
        self._inflight_events: dict[asyncio.Task, InboundEvent] = {}
        self._lifecycle_lock = asyncio.Lock()
        # Admission has a separate short-held lock: publish_inbound must not
        # hold the lifecycle lock while back-pressured on queue.put(), but stop
        # still needs an atomic barrier against a publisher that observed
        # accepting=True and has not enqueued yet.
        self._admission_lock = asyncio.Lock()
        self._active_publishers = 0
        self._publishers_idle = asyncio.Event()
        self._publishers_idle.set()
        self._concurrency_sem = asyncio.Semaphore(max_concurrency)
        # Controls bypass normal-work capacity, but not every resource bound.
        # A separate small pool prevents an authenticated interrupt burst (or a
        # slow plugin subscriber) from creating unbounded handler tasks.
        self._control_concurrency_sem = asyncio.Semaphore(
            max(1, min(max_concurrency, 16)),
        )
        self._rate_limiter: SessionRateLimiter | None = None
        self._turn_run_store = None
        self._delivery_locks = weakref.WeakValueDictionary()
        self._tracked_outbound: set[str] = set()
        self._weixin_replies: Counter[str] = Counter()
        self.scheduled_outputs = None
        self._lane_scheduler: Any = None

    def set_lane_scheduler(self, lane_scheduler: Any) -> None:
        """Route non-control inbound events through isolated lanes."""
        self._lane_scheduler = lane_scheduler

    @staticmethod
    def _lane_for_event(event: InboundEvent) -> str:
        hinted = (event.lane or "").strip()
        if hinted in {"cron", "subagent", "maintenance"} or hinted.startswith("session:"):
            return hinted
        if event.event_type == EventType.CRON or event.metadata.get("job_id"):
            return "cron"
        return f"session:{event.session_key}"

    def _reject_lane_saturated(self, event: InboundEvent) -> None:
        reply = OutboundEvent.text_reply(
            channel=event.channel,
            chat_id=event.chat_id,
            text="服务繁忙，请稍后再试。",
            reply_to_id=event.reply_to_id,
            is_final=True,
            message_kind="final",
        )
        reply.metadata = dict(event.metadata)
        reply.metadata["_inbound_event_id"] = event.event_id
        reply.metadata["_error"] = True
        reply.metadata["_error_reason"] = "lane saturated"
        reply.metadata["_http_status"] = 429
        reply.metadata["_turn_status"] = "failed"
        self._track_inbound(asyncio.create_task(
            self._reject_and_publish(event, "lane saturated", reply),
        ), event)

    def weixin_reply_pending(self, chat_id: str) -> bool:
        return bool(self._weixin_replies[chat_id])

    def _finish_weixin_reply(self, event: InboundEvent) -> None:
        if event.channel != "weixin" or event.event_type != EventType.MESSAGE:
            return
        chat_id = event.chat_id
        if self._weixin_replies[chat_id] > 1:
            self._weixin_replies[chat_id] -= 1
        elif self._weixin_replies.pop(chat_id, 0):
            self.notify_channel_ready("weixin", chat_id)

    def notify_channel_ready(self, channel: str, chat_id: str) -> None:
        if self.scheduled_outputs is not None and self._accepting:
            self.scheduled_outputs.channel_ready(channel, chat_id)

    @property
    def has_durable_outbound_storage(self) -> bool:
        return self._turn_run_store is not None

    def delivery_lock(self, key: str) -> asyncio.Lock:
        lock = self._delivery_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._delivery_locks[key] = lock
        return lock

    def track_outbound(self, event_id: str) -> None:
        self._tracked_outbound.add(event_id)

    def set_clarification_checker(self, checker) -> None:
        self._clarification_checker = checker

    async def has_clarification(self, channel: str, chat_id: str, sender_id: str,
                                *, is_group: bool = False) -> bool:
        if self._clarification_checker is None:
            return False
        return await self._clarification_checker(channel, chat_id, sender_id, is_group=is_group)

    def set_rate_limiter(self, limiter: SessionRateLimiter) -> None:
        self._rate_limiter = limiter

    def set_turn_run_store(self, store) -> None:
        """Expose the durable ingress ledger through a narrow bus-owned seam."""
        self._turn_run_store = store

    async def get_turn_run(self, event_id: str) -> dict | None:
        store = self._turn_run_store
        if store is None:
            return None
        return await store.get(event_id)

    async def get_outbound_part(self, part_id: str) -> dict | None:
        if self._turn_run_store is None:
            return None
        return await self._turn_run_store.get_outbound_part(part_id)

    async def claim_outbound_part(self, part_id: str, fingerprint: str) -> dict:
        """Long replies require restart-safe delivery checkpoints."""
        if self._turn_run_store is None:
            raise RuntimeError("durable outbound storage is unavailable")
        return await self._turn_run_store.claim_outbound_part(part_id, fingerprint)

    async def finish_outbound_part(self, part_id: str, message_id: str | None) -> None:
        if self._turn_run_store is None:
            raise RuntimeError("durable outbound storage is unavailable")
        await self._turn_run_store.finish_outbound_part(part_id, message_id)

    async def release_turn_acceptance(self, event_id: str, session_key: str) -> bool | None:
        store = self._turn_run_store
        if store is None:
            return None
        return await store.release_acceptance(event_id, session_key)

    async def claim_durable_idempotency(
        self,
        event_id: str,
        *,
        namespace: str,
        fingerprint: str,
        session_key: str,
    ) -> dict:
        store = self._turn_run_store
        if store is None:
            raise RuntimeError("durable idempotency storage is unavailable")
        return await store.claim_idempotency(
            event_id,
            namespace=namespace,
            fingerprint=fingerprint,
            session_key=session_key,
        )

    async def mark_durable_idempotency_admitted(self, event_id: str) -> None:
        store = self._turn_run_store
        if store is None:
            raise RuntimeError("durable idempotency storage is unavailable")
        await store.mark_idempotency_admitted(event_id)

    async def release_durable_idempotency(self, event_id: str) -> bool:
        store = self._turn_run_store
        if store is None:
            raise RuntimeError("durable idempotency storage is unavailable")
        return await store.release_idempotency(event_id)

    async def sync_durable_idempotency(self, row: dict) -> None:
        store = self._turn_run_store
        if store is None:
            raise RuntimeError("durable idempotency storage is unavailable")
        await store.sync_idempotency_from_turn(row)

    async def publish_inbound(self, event: InboundEvent, *, admit: Callable[[], bool] | None = None) -> bool:
        async with self._admission_lock:
            if not self._accepting:
                admitted = False
            else:
                admitted = True
                self._active_publishers += 1
                self._publishers_idle.clear()
        if not admitted:
            logger.warning("Bus is shutting down, rejecting event from {}:{}", event.channel, event.chat_id)
            return False
        if event.channel == "weixin" and event.event_type == EventType.MESSAGE:
            self._weixin_replies[event.chat_id] += 1
        queued = False
        try:
            if event.is_control:
                # Never make an interrupt compete for space with the work it is
                # intended to stop.  ``is_control`` is a trusted typed field set
                # by internal gateway/channel code, not copied from metadata.
                if admit is not None:
                    if self._control_queue.full():
                        raise asyncio.QueueFull
                    if not admit():
                        return False
                self._control_queue.put_nowait(event)
            elif admit is not None:
                async with asyncio.timeout(5.0):
                    queued = await self._inbound_queue.put_if(event, admit)
                    return queued
            else:
                await asyncio.wait_for(self._inbound_queue.put(event), timeout=5.0)
            queued = True
            return True
        except (asyncio.TimeoutError, asyncio.QueueFull):
            logger.error(
                "{} inbound queue full, rejecting event from {}:{}",
                "Control" if event.is_control else "Normal",
                event.channel,
                event.chat_id,
            )
            return False
        finally:
            if not queued:
                self._finish_weixin_reply(event)
            async with self._admission_lock:
                self._active_publishers -= 1
                if self._active_publishers == 0:
                    self._publishers_idle.set()

    async def publish_outbound(self, event: OutboundEvent) -> DeliveryResult:
        if self.scheduled_outputs is not None:
            await self.scheduled_outputs.prepare(event)
        result = await self._dispatch_outbound(event)
        if event.is_scheduled_backup and (result.stage == DeliveryStage.ACCEPTED or result.detail.get("deferred")):
            result = DeliveryResult(DeliveryStage.FAILED, event.channel, error="Backup channel did not confirm delivery",
                                    detail={"delivery_unknown": True})
        if self._turn_run_store is not None and event.event_id in self._tracked_outbound:
            try:
                await self._turn_run_store.update_outbound(
                    event.event_id, "delivered" if result.ok else
                    "unknown" if result.detail.get("delivery_unknown") else
                    "awaiting_context" if result.detail.get("recovery_action") in {"send_message", "relogin", "retry_later"}
                    else "failed", result.error or "", detail=result.detail,
                )
            except Exception:
                logger.warning("Could not update outbound recovery summary for {}", event.event_id)
            if result.ok or event.is_scheduled_backup:
                self._tracked_outbound.discard(event.event_id)
        if self.scheduled_outputs is not None:
            await self.scheduled_outputs.record(event, result)
        return result

    async def _dispatch_outbound(self, event: OutboundEvent) -> DeliveryResult:
        if not self._global_outbound_handlers and event.channel not in self._outbound_handlers:
            logger.warning("No outbound handler for channel={}", event.channel)
            return DeliveryResult(DeliveryStage.NO_HANDLER, event.channel)

        # Snapshot handler lists before iterating so a handler that mutates the list
        # (e.g. subscribes/unsubscribes) won't trigger "list changed size" errors.
        global_handlers = list(self._global_outbound_handlers)
        global_results = await asyncio.gather(
            *(handler(event) for handler in global_handlers),
            return_exceptions=True,
        )
        agg = self._aggregate(event.channel, global_results)

        if event.metadata.get("_drop"):
            return agg

        specific_handlers = list(self._outbound_handlers.get(event.channel, []))
        if specific_handlers:
            specific_results = await asyncio.gather(
                *(handler(event) for handler in specific_handlers),
                return_exceptions=True,
            )
            agg = self._merge(agg, self._aggregate(event.channel, specific_results))
        return agg

    def _aggregate(self, channel: str, results: list) -> DeliveryResult:
        from echo_agent.channels.base import SendResult

        best = DeliveryResult(DeliveryStage.NO_HANDLER, channel)
        for i, result in enumerate(results):
            if isinstance(result, BaseException):
                logger.error("Outbound handler {} for channel {} failed: {}", i, channel, result)
                best = self._merge(best, DeliveryResult(DeliveryStage.FAILED, channel, error=str(result)))
            elif isinstance(result, SendResult):
                best = self._merge(best, DeliveryResult.from_send_result(result, channel))
            elif isinstance(result, DeliveryResult):
                # Global routers/observers can explicitly abstain with
                # NO_HANDLER. Legacy channel callbacks returning None retain
                # their historical ACCEPTED contract.
                best = self._merge(best, result)
            else:  # None
                best = self._merge(best, DeliveryResult(DeliveryStage.ACCEPTED, channel))
        return best

    @staticmethod
    def _merge(a: DeliveryResult, b: DeliveryResult) -> DeliveryResult:
        return a.merge(b)

    def subscribe_inbound(self, handler: InboundHandler) -> None:
        self._inbound_subscribers.append(handler)

    def unsubscribe_inbound(self, handler: InboundHandler) -> None:
        try:
            self._inbound_subscribers.remove(handler)
        except ValueError:
            # Unsubscribe is intentionally idempotent; absence already means the
            # handler cannot receive another inbound delivery.
            pass

    def subscribe_inbound_rejected(self, handler: InboundRejectionHandler) -> None:
        """Observe events the bus accepted but will not dispatch to handlers."""
        if handler not in self._inbound_rejection_handlers:
            self._inbound_rejection_handlers.append(handler)

    def unsubscribe_inbound_rejected(self, handler: InboundRejectionHandler) -> None:
        try:
            self._inbound_rejection_handlers.remove(handler)
        except ValueError:
            # Rejection-handler removal is idempotent for independent teardown
            # paths that may both release the same subscription.
            pass

    def subscribe_outbound(self, channel: str, handler: OutboundHandler) -> None:
        self._outbound_handlers[channel].append(handler)

    def unsubscribe_outbound(self, channel: str, handler: OutboundHandler) -> None:
        handlers = self._outbound_handlers.get(channel)
        if handlers:
            try:
                handlers.remove(handler)
            except ValueError:
                # The requested outbound subscription is already absent, which
                # is the desired result of unsubscribe.
                pass
            if not handlers:
                del self._outbound_handlers[channel]

    def subscribe_outbound_global(self, handler: OutboundHandler) -> None:
        self._global_outbound_handlers.append(handler)

    def unsubscribe_outbound_global(self, handler: OutboundHandler) -> None:
        try:
            self._global_outbound_handlers.remove(handler)
        except ValueError:
            # Global unsubscribe is idempotent across repeated lifecycle cleanup.
            pass

    async def start(self) -> None:
        async with self._lifecycle_lock:
            if self._running:
                return
            self._running = True
            async with self._admission_lock:
                self._accepting = True
            self._dispatch_task = asyncio.create_task(self._dispatch_loop())
            self._control_dispatch_task = asyncio.create_task(self._control_dispatch_loop())
        logger.info("MessageBus started")

    async def stop(self, drain_timeout: float = 10.0) -> None:
        async with self._lifecycle_lock:
            async with self._admission_lock:
                self._accepting = False
            # Publishers admitted before the barrier own a place in this drain.
            # Wait for their queue.put/rejection lifecycle before cancelling the
            # dispatcher and taking the final queue snapshot. Without this, a
            # delayed put could land after stop returned and truthfully report
            # neither rejection nor delivery.
            await self._publishers_idle.wait()
            self._running = False
            if self._dispatch_task:
                self._dispatch_task.cancel()
                try:
                    await self._dispatch_task
                except asyncio.CancelledError:
                    # stop() issued this cancellation and only awaits it here to
                    # ensure the dispatcher no longer owns a queued event.
                    pass
                self._dispatch_task = None
            if self._control_dispatch_task:
                self._control_dispatch_task.cancel()
                try:
                    await self._control_dispatch_task
                except asyncio.CancelledError:
                    # Symmetric with the normal dispatcher: stop owns this
                    # cancellation and waits until no control event is local to
                    # the dispatcher.
                    pass
                self._control_dispatch_task = None
            # The dispatcher may not have observed every item accepted just
            # before shutdown. Hand the remaining bounded queue to tracked tasks
            # while subscribers (especially AgentLoop) are still alive; dropping
            # them here used to strand Gateway's already-written `accepted`
            # ledger rows forever.
            for queue in (self._control_queue, self._inbound_queue):
                while not queue.empty():
                    try:
                        event = queue.get_nowait()
                    except asyncio.QueueEmpty:  # pragma: no cover - single-loop race guard
                        break
                    self._schedule_inbound(event, allow_lane=False)
            # Give in-flight turns a chance to finish (and persist their
            # sessions) before hard-cancelling them.
            if self._inflight_inbound:
                tasks = list(self._inflight_inbound)
                done, pending = await asyncio.wait(tasks, timeout=drain_timeout)
                if pending:
                    logger.warning(
                        "{} in-flight event(s) did not finish within {}s, cancelling",
                        len(pending), drain_timeout,
                    )
                    rejected = [
                        self._inflight_events[task]
                        for task in pending
                        if task in self._inflight_events
                    ]
                    for task in pending:
                        task.cancel()
                    await asyncio.gather(*pending, return_exceptions=True)
                    if rejected:
                        await asyncio.gather(
                            *(self._notify_inbound_rejected(event, "shutdown") for event in rejected),
                            return_exceptions=True,
                        )
                self._inflight_inbound.clear()
                self._inflight_events.clear()
            if not self._inbound_queue.empty():
                dropped = self._inbound_queue.qsize()
                logger.warning("Discarding {} queued inbound event(s) on shutdown", dropped)
                rejected = []
                while not self._inbound_queue.empty():
                    try:
                        rejected.append(self._inbound_queue.get_nowait())
                    except asyncio.QueueEmpty:  # pragma: no cover - single-loop race guard
                        break
                await asyncio.gather(
                    *(self._notify_inbound_rejected(event, "shutdown") for event in rejected),
                    return_exceptions=True,
                )
        if self.scheduled_outputs is not None:
            await self.scheduled_outputs.stop()
        logger.info("MessageBus stopped")

    async def _dispatch_loop(self) -> None:
        while self._running:
            try:
                event = await asyncio.wait_for(self._inbound_queue.get(), timeout=1.0)
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                break

            # Internal control commands (e.g. clarify-cancel synthesized on ws
            # disconnect) MUST bypass the session rate limiter: they exist to
            # wake a parked turn, and a user who just flooded the session is
            # exactly the case where the escape valve is needed most. Gated on
            # the trusted typed field, never a forgeable metadata key.
            # Control commands also bypass the concurrency semaphore entirely.
            # They exist to wake or stop a parked/running turn, and those turns
            # are exactly what occupies the concurrency slots — a Ctrl+C
            # interrupt or clarify-cancel that had to queue behind full slots
            # could never reach the turn holding them (a hard deadlock when every
            # slot is a clarify wait). Control handlers return early before the
            # session lock. Their separate bounded semaphore keeps the escape
            # hatch responsive without turning a burst into unbounded tasks.
            self._schedule_inbound(event)

            # Backpressure lives here, in the dispatcher, and nowhere else. The
            # bounded queue only pushes back while it is FULL, so the dispatcher
            # must stop draining once every concurrency slot is busy — otherwise
            # it converts a bounded queue into unbounded parked tasks and
            # publish_inbound accepts without limit.
            #
            # Waiting *after* scheduling is deliberate: the event is already
            # tracked, so a stop() during this wait cannot lose it. The task we
            # just spawned re-acquires the same semaphore, so this wait only
            # paces the loop and cannot deadlock against it.
            if not event.is_control:
                await self._wait_for_capacity()

    async def _control_dispatch_loop(self) -> None:
        """Dispatch trusted control events independently of normal capacity.

        This must remain a separate wait loop.  Merely putting control events in
        a priority queue is insufficient when the consumer is already blocked
        waiting for a normal-work semaphore slot.
        """
        while self._running:
            await self._control_concurrency_sem.acquire()
            try:
                event = await self._control_queue.get()
            except asyncio.CancelledError:
                self._control_concurrency_sem.release()
                break
            task = asyncio.create_task(self._dispatch_control_reserved(event))
            self._track_inbound(task, event)
            # Give the cheap handler a chance to publish its interrupt flag
            # before consuming the next burst item.
            await asyncio.sleep(0)

    async def _dispatch_control_reserved(self, event: InboundEvent) -> None:
        try:
            await self._dispatch_inbound_event(event)
        finally:
            self._control_concurrency_sem.release()

    async def _dispatch_control_guarded(self, event: InboundEvent) -> None:
        await self._control_concurrency_sem.acquire()
        await self._dispatch_control_reserved(event)

    async def _wait_for_capacity(self) -> None:
        """Block the dispatcher while every concurrency slot is occupied."""
        await self._concurrency_sem.acquire()
        self._concurrency_sem.release()

    def _schedule_inbound(self, event: InboundEvent, *, allow_lane: bool = True) -> None:
        """Transfer one dequeued event into lifecycle-tracked work."""
        if event.is_control:
            # Used by shutdown draining after the dedicated dispatcher stops.
            # Keep the same independent-but-bounded control concurrency.
            task = asyncio.create_task(self._dispatch_control_guarded(event))
            self._track_inbound(task, event)
            return

        if self._rate_limiter and not self._rate_limiter.try_acquire(event.session_key):
            logger.warning("Rate limited session {}", event.session_key)
            rate_limit_reply = OutboundEvent.text_reply(
                channel=event.channel,
                chat_id=event.chat_id,
                text="请求过于频繁，请稍后再试。",
                reply_to_id=event.reply_to_id,
                is_final=True,
                message_kind="final",
            )
            rate_limit_reply.metadata = dict(event.metadata)
            rate_limit_reply.metadata["_inbound_event_id"] = event.event_id
            # Set directly rather than via stamp_turn_outcome: this is an
            # admission rejection, not a turn outcome. No turn ran, so it is a
            # genuine error, and 429 is the truthful status rather than the
            # outcome table's 500.
            rate_limit_reply.metadata["_error"] = True
            rate_limit_reply.metadata["_error_reason"] = "rate limited"
            rate_limit_reply.metadata["_http_status"] = 429
            rate_limit_reply.metadata["_turn_status"] = "failed"
            # Send the reply off-loop: a slow outbound handler must not stall
            # inbound dispatch for every other session.
            self._track_inbound(asyncio.create_task(
                self._reject_and_publish(event, "rate limited", rate_limit_reply),
            ), event)
            return

        if allow_lane and self._lane_scheduler is not None:
            lane = self._lane_for_event(event)
            try:
                lane_task = self._lane_scheduler.submit(
                    lane,
                    lambda: self._dispatch_inbound_guarded(event),
                )
            except Exception as e:
                logger.warning("Lane '{}' saturated for event {}: {}", lane, event.event_id, e)
                self._reject_lane_saturated(event)
                return
            self._track_inbound(lane_task, event)
            return

        # Acquire inside the tracked task. The old dispatcher awaited the
        # semaphore itself, leaving one dequeued event in an untracked local
        # variable that vanished when stop() cancelled the dispatcher.
        self._track_inbound(
            asyncio.create_task(self._dispatch_inbound_guarded(event)), event,
        )

    def _track_inbound(self, task: asyncio.Task, event: InboundEvent | None = None) -> None:
        self._inflight_inbound.add(task)
        if event is not None:
            self._inflight_events[task] = event

        def _done(done: asyncio.Task) -> None:
            self._inflight_inbound.discard(done)
            self._inflight_events.pop(done, None)
            if event is not None:
                self._finish_weixin_reply(event)

        task.add_done_callback(_done)

    async def _reject_and_publish(
        self, event: InboundEvent, reason: str, reply: OutboundEvent,
    ) -> None:
        await self._notify_inbound_rejected(event, reason)
        await self._publish_outbound_logged(reply)

    async def _notify_inbound_rejected(self, event: InboundEvent, reason: str) -> None:
        handlers = list(self._inbound_rejection_handlers)
        results = await asyncio.gather(
            *(handler(event, reason) for handler in handlers),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                logger.error(
                    "Inbound rejection handler failed for event {}: {}",
                    event.event_id, result,
                )

    async def _dispatch_inbound_guarded(self, event: InboundEvent) -> None:
        await self._concurrency_sem.acquire()
        try:
            await self._dispatch_inbound_event(event)
        finally:
            self._concurrency_sem.release()

    async def _publish_outbound_logged(self, event: OutboundEvent) -> None:
        try:
            await self.publish_outbound(event)
        except Exception as e:
            logger.error("Failed to publish outbound event for {}: {}", event.channel, e)

    async def _dispatch_inbound_event(self, event: InboundEvent) -> None:
        # Snapshot subscribers list to be safe against concurrent (un)subscriptions.
        subscribers = list(self._inbound_subscribers)
        results = await asyncio.gather(
            *(handler(event) for handler in subscribers),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, Exception):
                logger.error("Inbound handler failed for event {}: {}", event.event_id, result)

    @property
    def pending_inbound(self) -> int:
        return self._inbound_queue.qsize() + self._control_queue.qsize()
