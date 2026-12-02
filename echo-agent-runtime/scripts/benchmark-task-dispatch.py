"""Compare board scheduling overhead with a preloaded SQLite queue.

Run from the Runtime directory with PYTHONPATH=. python scripts/benchmark-task-dispatch.py.
The sink acknowledges admission immediately and holds all attempts open. No model,
tools, or channel SDKs run. Database creation and seeding are outside the timed scan.
"""

import argparse
import asyncio
import platform
import sqlite3
import statistics
import tempfile
import time
from pathlib import Path

from loguru import logger

from echo_agent.storage.sqlite import SQLiteBackend
from echo_agent.tasks.dispatcher import TaskDispatcher
from echo_agent.tasks.manager import TaskManager
from echo_agent.tasks.models import TaskRecord, TaskStatus


class AdmissionSink:
    def __init__(self, capacity):
        self.capacity = capacity
        self.times = []
        self.full = asyncio.Event()

    async def publish_inbound(self, _event):
        self.times.append(time.perf_counter())
        if len(self.times) == self.capacity:
            self.full.set()
        return True


async def measure(backlog, concurrency, samples):
    with tempfile.TemporaryDirectory() as directory:
        storage = SQLiteBackend(Path(directory) / "runtime.db")
        await storage.initialize()
        manager = TaskManager(storage)
        try:
            for index in range(backlog):
                task = TaskRecord(title=f"task {index}", status=TaskStatus.QUEUED)
                await storage.store_task(task.id, task.to_dict())
            timings = []
            for _ in range(samples):
                sink = AdmissionSink(min(backlog, concurrency))
                dispatcher = TaskDispatcher(
                    sink, manager, max_concurrent=concurrency, stop_grace_sec=0,
                )
                try:
                    start = time.perf_counter()
                    await dispatcher._scan_once()
                    scan = time.perf_counter() - start
                    outstanding = len(dispatcher._dispatch_tasks)
                    await asyncio.wait_for(sink.full.wait(), timeout=10)
                    probes = []
                    for _ in range(5):
                        probe_start = time.perf_counter()
                        await dispatcher._scan_once()
                        probes.append(time.perf_counter() - probe_start)
                    timings.append((
                        1000 * scan, 1000 * (sink.times[0] - start),
                        1000 * (sink.times[-1] - start),
                        1000 * statistics.median(probes), outstanding,
                    ))
                finally:
                    await dispatcher.stop()
                for task in await manager.list_by_status(TaskStatus.RUNNING):
                    await manager.requeue_dispatch_failed(task.id)
            return timings
        finally:
            await storage.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backlog", type=int, nargs="+", default=[3, 1000])
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--samples", type=int, default=9)
    args = parser.parse_args()
    if min(*args.backlog, args.concurrency, args.samples) < 1:
        parser.error("backlog, concurrency and samples must be positive")
    logger.remove()
    print(f"{platform.system()} {platform.machine()}, Python {platform.python_version()}, SQLite {sqlite3.sqlite_version}")
    for backlog in args.backlog:
        observations = asyncio.run(measure(backlog, args.concurrency, args.samples))
        medians = " ".join(
            f"{name}={statistics.median(values):.3f}"
            for name, values in zip(
                ("scan_ms", "first_ms", "fill_ms", "busy_scan_ms", "coroutines"),
                zip(*observations, strict=True), strict=True,
            )
        )
        print(f"backlog={backlog} concurrency={args.concurrency} samples={args.samples} {medians}")


if __name__ == "__main__":
    main()
