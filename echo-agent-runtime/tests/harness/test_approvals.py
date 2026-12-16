"""Durable approval gate tests: artifact hash, expiry, restart recovery."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import pytest

from echo_agent.agent.approval_gate import ApprovalGate
from echo_agent.bus.queue import MessageBus
from echo_agent.config.schema import Config
from echo_agent.harness import HarnessRuntime
from echo_agent.harness.approvals import (
    ApprovalArtifactMismatch,
    ApprovalStore,
    compute_artifact_hash,
)
from echo_agent.permissions.manager import ApprovalManager, ApprovalStatus
from echo_agent.storage.sqlite import SQLiteBackend
from tests.harness.fakes import FakeClock


@pytest.mark.asyncio
async def test_durable_approval_survives_restart_and_binds_artifact_hash(tmp_path: Path) -> None:
    db = tmp_path / "approvals.db"
    clock = FakeClock(1000.0)
    storage1 = SQLiteBackend(db)
    await storage1.initialize()
    args = {"command": "rm -rf build"}
    try:
        store1 = ApprovalStore(storage=storage1, clock=clock)
        record = await store1.create_request(
            tool_name="exec", arguments=args, run_id="run-1", step_id=4,
            session_key="cli:c1", action="exec", ttl_seconds=300,
        )
        assert record.decision == "pending"
        assert record.artifact_hash == compute_artifact_hash("exec", args)
        assert record.approver == ""
        approved = await store1.resolve(
            record.approval_id, "approved", approver="alice",
            expected_artifact_hash=record.artifact_hash,
        )
        assert approved.decision == "approved"
        assert approved.approver == "alice"
        assert approved.decided_at
    finally:
        await storage1.close()

    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        store2 = ApprovalStore(storage=storage2, clock=clock)
        valid, reason, record2 = await store2.check_approval(
            record.approval_id,
            expected_artifact_hash=compute_artifact_hash("exec", args),
        )
        assert valid is True and reason == "approved"
        assert record2 is not None and record2.approver == "alice"

        # Modified artifact must be rejected even though the approval id exists.
        changed = await store2.check_approval(
            record.approval_id,
            expected_artifact_hash=compute_artifact_hash("exec", {"command": "rm -rf /"}),
        )
        assert changed[0] is False and changed[1] == "artifact_hash_mismatch"

        # Expiry is enforced by policy deadline.
        clock.advance(301)
        expired = await store2.check_approval(
            record.approval_id,
            expected_artifact_hash=compute_artifact_hash("exec", args),
        )
        assert expired[0] is False and expired[1] == "expired"
        assert (await store2.get(record.approval_id)).decision == "expired"

        with pytest.raises(ApprovalArtifactMismatch):
            await store2.resolve(
                record.approval_id, "approved", approver="bob",
                expected_artifact_hash="deadbeef",
            )
    finally:
        await storage2.close()


@pytest.mark.asyncio
async def test_pending_approval_and_runtime_check_survive_restart(tmp_path: Path) -> None:
    """Cut point: human approved, process restarted before the tool executed."""
    db = tmp_path / "approval-runtime.db"
    clock = FakeClock(2000.0)
    storage1 = SQLiteBackend(db)
    await storage1.initialize()
    args = {"command": "git push origin main"}
    try:
        runtime1 = HarnessRuntime(storage=storage1, clock=clock)
        handle = await runtime1.start_run(session_key="s", trace_id="t", model="m")
        pending = await runtime1.request_approval(
            handle.run_id, 3, "exec", args,
            action="exec", session_key="s", ttl_seconds=120, policy_version="p1",
        )
        assert pending.decision == "pending"
        record = await runtime1.resolve_approval(
            pending.approval_id, "approved", "alice",
            expected_artifact_hash=pending.artifact_hash,
        )
        assert record.decision == "approved"
    finally:
        await storage1.close()

    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        runtime2 = HarnessRuntime(storage=storage2, clock=clock)
        valid, reason, rec = await runtime2.check_approval(
            pending.approval_id, "exec", args,
            run_id=handle.run_id, step_id=3,
        )
        assert valid is True and reason == "approved" and rec is not None

        # Artifact hash changed -> old approval is invalid.
        changed_args = {"command": "git push --force origin main"}
        valid2, reason2, _ = await runtime2.check_approval(
            pending.approval_id, "exec", changed_args,
            run_id=handle.run_id, step_id=3,
        )
        assert valid2 is False and reason2 == "artifact_hash_mismatch"

        # Approval event stream reflects request + resolution.
        state = await runtime2.replay(handle.run_id)
        assert pending.approval_id in state.approvals
        assert state.approvals[pending.approval_id]["decision"] == "approved"
        assert state.approvals[pending.approval_id]["approver"] == "alice"

        clock.advance(121)
        valid3, reason3, _ = await runtime2.check_approval(
            pending.approval_id, "exec", args,
            run_id=handle.run_id, step_id=3,
        )
        assert valid3 is False and reason3 == "expired"
    finally:
        await storage2.close()


def test_pending_approval_listed_after_restart(tmp_path: Path) -> None:
    db = tmp_path / "pending.db"

    async def _run() -> None:
        clock = FakeClock(500.0)
        storage = SQLiteBackend(db)
        await storage.initialize()
        try:
            store = ApprovalStore(storage=storage, clock=clock)
            rec = await store.create_request(
                tool_name="exec", arguments={"command": "ls"}, run_id="r1",
                session_key="s1", ttl_seconds=60,
            )
            assert len(await store.list_pending("r1")) == 1
        finally:
            await storage.close()

        clock.advance(61)
        storage2 = SQLiteBackend(db)
        await storage2.initialize()
        try:
            store2 = ApprovalStore(storage=storage2, clock=clock)
            assert await store2.list_pending("r1") == []
            expired = await store2.get(rec.approval_id)
            assert expired is not None and expired.decision == "expired"
        finally:
            await storage2.close()

    import asyncio
    asyncio.run(_run())


def test_approval_manager_persists_artifact_hash_and_rejects_drift(tmp_path: Path) -> None:
    clock = FakeClock(3000.0)
    store_path = tmp_path / "approvals.json"
    manager = ApprovalManager(
        require_approval=["exec"], default_policy="ask",
        store_path=store_path, clock=clock,
    )
    args = {"command": "echo hi"}
    req = manager.request_approval(
        "exec", tool_name="exec", params=args, user_id="u1",
        session_key="s1", require=True, expires_in_seconds=60,
    )
    assert req.status == ApprovalStatus.PENDING
    assert req.artifact_hash == compute_artifact_hash("exec", args)
    assert manager.approve(req.id, level="", decided_by="alice") is True

    reloaded = ApprovalManager(
        require_approval=["exec"], default_policy="ask",
        store_path=store_path, clock=clock,
    )
    valid, reason, record = reloaded.check_reusable(req.id, args, tool_name="exec")
    assert valid is True and reason == "approved" and record is not None
    assert record.decided_by == "alice" and record.decided_at

    valid_changed, reason_changed, _ = reloaded.check_reusable(
        req.id, {"command": "echo bye"}, tool_name="exec",
    )
    assert valid_changed is False
    assert reason_changed == "artifact_hash_mismatch"

    clock.advance(61)
    valid_expired, reason_expired, _ = reloaded.check_reusable(
        req.id, args, tool_name="exec",
    )
    assert valid_expired is False and reason_expired == "expired"


def test_gate_verify_artifact_approval_delegates_to_manager(tmp_path: Path) -> None:
    clock = FakeClock(4000.0)
    manager = ApprovalManager(require_approval=["exec"], default_policy="ask", clock=clock)
    args = {"command": "echo ok"}
    req = manager.request_approval("exec", tool_name="exec", params=args, user_id="u1", require=True)
    assert manager.approve(req.id, decided_by="alice") is True
    gate = ApprovalGate(
        config=Config(), approval=manager, inference=MagicMock(), bus=MessageBus(),
    )
    assert gate.verify_artifact_approval(req.id, "exec", args) == (True, "approved")
    assert gate.verify_artifact_approval(req.id, "exec", {"command": "rm x"})[0] is False


@pytest.mark.asyncio
async def test_approval_gate_journals_request_and_resolution(tmp_path: Path) -> None:
    import asyncio

    from echo_agent.bus.events import ContentBlock, ContentType, InboundEvent
    from echo_agent.channels.base import SendResult
    from echo_agent.storage.sqlite import SQLiteBackend

    storage = SQLiteBackend(tmp_path / "gate-journal.db")
    await storage.initialize()
    clock = FakeClock(5000.0)
    try:
        runtime = HarnessRuntime(storage=storage, clock=clock)
        handle = await runtime.start_run(session_key="weixin:c1", trace_id="t", model="m")
        manager = ApprovalManager(
            require_approval=["exec"], default_policy="ask",
            durable_store=runtime.approvals, clock=clock,
        )
        bus = MessageBus()

        async def _deliver(_event):
            return SendResult(success=True, message_id="prompt-1")

        bus.subscribe_outbound_global(_deliver)
        gate = ApprovalGate(
            config=Config(), approval=manager, inference=MagicMock(),
            bus=bus, provider=None, harness_runtime=runtime,
        )
        event = InboundEvent(
            channel="weixin", sender_id="u1", chat_id="c1",
            content=[ContentBlock(type=ContentType.TEXT, text="run command")],
        )
        args = {"command": "echo hi"}

        async def _approve_when_pending() -> None:
            for _ in range(200):
                pending = manager.get_pending()
                if pending:
                    manager.approve(pending[0].id, decided_by="alice")
                    return
                await asyncio.sleep(0.01)
            raise AssertionError("approval prompt never opened")

        approver = asyncio.create_task(_approve_when_pending())
        check = await gate.check(
            "exec", args, "u1", channel="weixin", event=event,
            running=True, run_id=handle.run_id, step_id=7,
        )
        await approver
        assert check.denial is None
        state = await runtime.replay(handle.run_id)
        assert len(state.approvals) == 1
        approval_id, record = next(iter(state.approvals.items()))
        assert record["decision"] == "approved"
        assert record["approver"] == "alice"
        assert record["artifact_hash"] == compute_artifact_hash("exec", args, action="exec")
        events = [e.type.value for e in await runtime.journal.events(handle.run_id)]
        assert "ApprovalRequested" in events
        assert "ApprovalResolved" in events
        valid, reason, stored = await runtime.check_approval(
            approval_id, "exec", args, run_id=handle.run_id, step_id=7,
        )
        assert valid is True and reason == "approved" and stored is not None
        assert stored.approver == "alice"
    finally:
        await storage.close()
