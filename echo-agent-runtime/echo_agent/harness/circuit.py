"""Sliding-window circuit breakers for providers, MCP servers and tools.

The design mirrors ``client/agent/crates/echo-agent-circuit-breaker``:
a live time window records successes/failures, and the breaker trips only when
there are at least ``min_samples`` outcomes and the error rate reaches
``error_rate_threshold``.  After ``open_timeout_seconds`` the breaker enters
HALF_OPEN and allows a bounded number of probe requests.
"""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum
from typing import Any


class BreakerState(str, Enum):
    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


@dataclass(frozen=True)
class BreakerConfig:
    window_seconds: float = 60.0
    min_samples: int = 5
    error_rate_threshold: float = 0.5
    open_timeout_seconds: float = 30.0
    half_open_max_requests: int = 1


class SlidingWindowCircuitBreaker:

    def __init__(
        self,
        name: str = "",
        config: BreakerConfig | None = None,
        *,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.name = name
        self.config = config or BreakerConfig()
        self._clock = clock or time.monotonic
        self._events: deque[tuple[float, bool]] = deque()
        self._state = BreakerState.CLOSED
        self._opened_at = 0.0
        self._half_open_in_flight = 0
        self._half_open_successes = 0
        self._total_requests = 0
        self._total_failures = 0

    @property
    def state(self) -> BreakerState:
        self._waypoint()
        return self._state

    def _waypoint(self) -> None:
        now = float(self._clock())
        if self._state == BreakerState.OPEN and self.config.open_timeout_seconds >= 0:
            if now - self._opened_at >= self.config.open_timeout_seconds:
                self._state = BreakerState.HALF_OPEN
                self._half_open_in_flight = 0
                self._half_open_successes = 0

    def _prune(self, now: float) -> None:
        cutoff = now - max(0.1, float(self.config.window_seconds))
        while self._events and self._events[0][0] < cutoff:
            self._events.popleft()

    def _error_rate(self) -> tuple[int, float]:
        if not self._events:
            return 0, 0.0
        failures = sum(1 for _, ok in self._events if not ok)
        return len(self._events), failures / len(self._events)

    def peek_allow(self) -> bool:
        """Read-only availability probe that consumes no half-open ticket."""
        self._waypoint()
        if self._state == BreakerState.CLOSED:
            return True
        if self._state == BreakerState.OPEN:
            return False
        return self._half_open_in_flight < self.config.half_open_max_requests

    def allow(self) -> bool:
        """Admit a real request, consuming a half-open probe ticket if needed."""
        self._waypoint()
        self._total_requests += 1
        if self._state == BreakerState.CLOSED:
            return True
        if self._state == BreakerState.OPEN:
            return False
        if self._half_open_in_flight >= self.config.half_open_max_requests:
            return False
        self._half_open_in_flight += 1
        return True

    def release_probe(self) -> None:
        """A cancelled call carries no verdict and releases its half-open ticket."""
        if self._state == BreakerState.HALF_OPEN and self._half_open_in_flight > 0:
            self._half_open_in_flight -= 1

    def record_success(self) -> None:
        now = float(self._clock())
        self._prune(now)
        self._waypoint()
        if self._state == BreakerState.HALF_OPEN:
            self._half_open_in_flight = max(0, self._half_open_in_flight - 1)
            self._half_open_successes += 1
            if self._half_open_successes >= self.config.half_open_max_requests:
                self._state = BreakerState.CLOSED
                self._events.clear()
                self._half_open_successes = 0
                self._half_open_in_flight = 0
            return
        if self._state == BreakerState.OPEN:
            return
        self._events.append((now, True))
        self._prune(now)

    def record_failure(self) -> None:
        now = float(self._clock())
        self._prune(now)
        self._waypoint()
        self._total_failures += 1
        if self._state == BreakerState.HALF_OPEN:
            self._half_open_in_flight = max(0, self._half_open_in_flight - 1)
            self._trip(now)
            return
        if self._state == BreakerState.OPEN:
            return
        self._events.append((now, False))
        self._prune(now)
        samples, error_rate = self._error_rate()
        if samples >= self.config.min_samples and error_rate >= self.config.error_rate_threshold:
            self._trip(now)

    def _trip(self, now: float) -> None:
        self._state = BreakerState.OPEN
        self._opened_at = now
        self._half_open_in_flight = 0
        self._half_open_successes = 0

    def reset(self) -> None:
        self._events.clear()
        self._state = BreakerState.CLOSED
        self._opened_at = 0.0
        self._half_open_in_flight = 0
        self._half_open_successes = 0
        self._total_requests = 0
        self._total_failures = 0

    def snapshot(self) -> dict[str, Any]:
        now = float(self._clock())
        self._prune(now)
        samples, error_rate = self._error_rate()
        return {
            "name": self.name,
            "state": self.state.value,
            "samples": samples,
            "error_rate": round(error_rate, 4),
            "total_requests": self._total_requests,
            "total_failures": self._total_failures,
            "half_open_in_flight": self._half_open_in_flight,
        }


class BreakerRegistry:
    """Keyed registry of sliding-window breakers."""

    def __init__(
        self,
        *,
        default_config: BreakerConfig | None = None,
        configs: dict[str, BreakerConfig] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._default_config = default_config or BreakerConfig()
        self._configs = dict(configs or {})
        self._clock = clock or time.monotonic
        self._breakers: dict[str, SlidingWindowCircuitBreaker] = {}
        self.telemetry: Any = None

    def _report(self, key: str) -> None:
        if self.telemetry is not None:
            component, _, name = key.partition(":")
            self.telemetry.record_breaker(component=component, state=self.breaker(key).state.value, key=name)

    def breaker(self, key: str) -> SlidingWindowCircuitBreaker:
        existing = self._breakers.get(key)
        if existing is None:
            config = self._configs.get(key, self._default_config)
            existing = SlidingWindowCircuitBreaker(key, config, clock=self._clock)
            self._breakers[key] = existing
        return existing

    def peek_allow(self, key: str) -> bool:
        return self.breaker(key).peek_allow()

    def allow(self, key: str) -> bool:
        return self.breaker(key).allow()

    def release_probe(self, key: str) -> None:
        self.breaker(key).release_probe()

    def record_success(self, key: str) -> None:
        self.breaker(key).record_success()
        self._report(key)

    def record_failure(self, key: str) -> None:
        self.breaker(key).record_failure()
        self._report(key)

    def reset(self, key: str | None = None) -> None:
        if key is None:
            for breaker in self._breakers.values():
                breaker.reset()
            return
        target = self._breakers.get(key)
        if target is not None:
            target.reset()

    def snapshot(self) -> dict[str, dict[str, Any]]:
        return {key: breaker.snapshot() for key, breaker in sorted(self._breakers.items())}
