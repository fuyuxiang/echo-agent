"""Task and workflow data models with state machine enforcement."""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any


# ── Task state machine ──────────────────────────────────────────────────────

class TaskStatus(str, Enum):
    PENDING = "pending"
    QUEUED = "queued"
    RUNNING = "running"
    BLOCKED = "blocked"
    REVIEW = "review"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"
    SUSPENDED = "suspended"


VALID_TASK_TRANSITIONS: dict[TaskStatus, set[TaskStatus]] = {
    TaskStatus.PENDING: {TaskStatus.QUEUED, TaskStatus.CANCELLED},
    TaskStatus.QUEUED: {TaskStatus.RUNNING, TaskStatus.CANCELLED},
    TaskStatus.RUNNING: {
        TaskStatus.REVIEW, TaskStatus.BLOCKED, TaskStatus.FAILED,
        TaskStatus.SUSPENDED, TaskStatus.CANCELLED,
    },
    TaskStatus.BLOCKED: {TaskStatus.QUEUED, TaskStatus.RUNNING, TaskStatus.CANCELLED},
    TaskStatus.REVIEW: {TaskStatus.SUCCESS, TaskStatus.QUEUED, TaskStatus.CANCELLED},
    TaskStatus.SUSPENDED: {TaskStatus.QUEUED, TaskStatus.RUNNING, TaskStatus.CANCELLED},
    TaskStatus.FAILED: {TaskStatus.QUEUED},  # retry
    TaskStatus.SUCCESS: set(),
    TaskStatus.CANCELLED: set(),
}

TERMINAL_TASK_STATUSES = {TaskStatus.SUCCESS, TaskStatus.FAILED, TaskStatus.CANCELLED}


def _gen_id(prefix: str = "t") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def _now() -> str:
    return datetime.now().isoformat()


def _now_ms() -> int:
    import time
    return int(time.time() * 1000)


class TaskCASConflict(Exception):
    """Raised when an optimistic-lock (version CAS) update lost the race after
    all retries. The caller must re-read the record and decide afresh — the DB
    state is authoritative, not the stale in-memory copy that tried to write."""

@dataclass
class TaskRecord:
    id: str = field(default_factory=lambda: _gen_id("t"))
    workflow_id: str = ""
    parent_task_id: str = ""
    board_id: str = "default"
    title: str = ""
    description: str = ""
    status: TaskStatus = TaskStatus.PENDING
    priority: int = 5
    labels: list[str] = field(default_factory=list)
    assignee: str = ""
    source: str = ""
    session_id: str = ""
    blocked_reason: str = ""
    review_summary: str = ""
    result: str = ""
    error: str = ""
    retry_count: int = 0
    max_retries: int = 3
    created_at: str = field(default_factory=_now)
    updated_at: str = field(default_factory=_now)
    started_at: str = ""
    completed_at: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)
    owner_id: str = ""
    lease_until_ms: int | None = None
    attempt_id: str = ""
    version: int = 0
    dispatch_after_ms: int = 0

    def clarification_reply(self) -> tuple[str, dict[str, Any]] | None:
        response = self.metadata.get("_clarification_response")
        if not isinstance(response, dict):
            return None
        answer, question = response.get("answer"), response.get("question")
        if (isinstance(answer, str) and isinstance(question, dict)
                and isinstance(question.get("question"), str) and isinstance(question.get("id"), str)
                and (question.get("options") is None or isinstance(question["options"], list))):
            return answer, question
        return None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id, "workflow_id": self.workflow_id,
            "parent_task_id": self.parent_task_id, "board_id": self.board_id,
            "title": self.title, "description": self.description,
            "status": self.status.value, "priority": self.priority,
            "labels": self.labels, "assignee": self.assignee,
            "source": self.source, "session_id": self.session_id,
            "blocked_reason": self.blocked_reason, "review_summary": self.review_summary,
            "result": self.result, "error": self.error,
            "retry_count": self.retry_count, "max_retries": self.max_retries,
            "created_at": self.created_at, "updated_at": self.updated_at,
            "started_at": self.started_at, "completed_at": self.completed_at,
            "metadata": self.metadata,
            "owner_id": self.owner_id, "lease_until_ms": self.lease_until_ms,
            "attempt_id": self.attempt_id, "version": self.version,
            "dispatch_after_ms": self.dispatch_after_ms,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> TaskRecord:
        return cls(
            id=d["id"], workflow_id=d.get("workflow_id", ""),
            parent_task_id=d.get("parent_task_id", ""),
            board_id=d.get("board_id", "default"),
            title=d.get("title", ""), description=d.get("description", ""),
            status=TaskStatus(d.get("status", "pending")),
            priority=d.get("priority", 5),
            labels=d.get("labels", []), assignee=d.get("assignee", ""),
            source=d.get("source", ""), session_id=d.get("session_id", ""),
            blocked_reason=d.get("blocked_reason", ""),
            review_summary=d.get("review_summary", ""),
            result=d.get("result", ""), error=d.get("error", ""),
            retry_count=d.get("retry_count", 0), max_retries=d.get("max_retries", 3),
            created_at=d.get("created_at", ""), updated_at=d.get("updated_at", ""),
            started_at=d.get("started_at", ""), completed_at=d.get("completed_at", ""),
            metadata=d.get("metadata", {}),
            owner_id=d.get("owner_id", ""),
            lease_until_ms=d.get("lease_until_ms"),
            attempt_id=d.get("attempt_id", ""),
            version=d.get("version", 0),
            dispatch_after_ms=d.get("dispatch_after_ms", 0),
        )


# ── Workflow state machine ──────────────────────────────────────────────────

class WorkflowStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    WAITING = "waiting"
    BLOCKED = "blocked"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"


VALID_WORKFLOW_TRANSITIONS: dict[WorkflowStatus, set[WorkflowStatus]] = {
    WorkflowStatus.PENDING: {WorkflowStatus.RUNNING, WorkflowStatus.CANCELLED},
    WorkflowStatus.RUNNING: {WorkflowStatus.WAITING, WorkflowStatus.BLOCKED, WorkflowStatus.SUCCESS, WorkflowStatus.FAILED, WorkflowStatus.CANCELLED},
    WorkflowStatus.WAITING: {WorkflowStatus.RUNNING, WorkflowStatus.CANCELLED},
    WorkflowStatus.BLOCKED: {WorkflowStatus.RUNNING, WorkflowStatus.CANCELLED},
    WorkflowStatus.SUCCESS: set(),
    WorkflowStatus.FAILED: {WorkflowStatus.PENDING},  # retry whole workflow
    WorkflowStatus.CANCELLED: set(),
}

TERMINAL_WORKFLOW_STATUSES = {WorkflowStatus.SUCCESS, WorkflowStatus.FAILED, WorkflowStatus.CANCELLED}


@dataclass
class StepDefinition:
    id: str = ""
    name: str = ""
    tool_name: str = ""
    tool_params: dict[str, Any] = field(default_factory=dict)
    depends_on: list[str] = field(default_factory=list)
    condition: str = ""
    retry_max: int = 0
    timeout_seconds: int = 300

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id, "name": self.name,
            "tool_name": self.tool_name, "tool_params": self.tool_params,
            "depends_on": self.depends_on, "condition": self.condition,
            "retry_max": self.retry_max, "timeout_seconds": self.timeout_seconds,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> StepDefinition:
        return cls(
            id=d.get("id", ""), name=d.get("name", ""),
            tool_name=d.get("tool_name", ""), tool_params=d.get("tool_params", {}),
            depends_on=d.get("depends_on", []), condition=d.get("condition", ""),
            retry_max=d.get("retry_max", 0), timeout_seconds=d.get("timeout_seconds", 300),
        )


@dataclass
class WorkflowRecord:
    id: str = field(default_factory=lambda: _gen_id("wf"))
    name: str = ""
    description: str = ""
    status: WorkflowStatus = WorkflowStatus.PENDING
    steps: list[StepDefinition] = field(default_factory=list)
    step_tasks: dict[str, str] = field(default_factory=dict)  # step_id -> task_id
    current_step: str = ""
    state: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=_now)
    updated_at: str = field(default_factory=_now)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id, "name": self.name, "description": self.description,
            "status": self.status.value,
            "steps": [s.to_dict() for s in self.steps],
            "step_tasks": self.step_tasks,
            "current_step": self.current_step,
            "state": self.state,
            "created_at": self.created_at, "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> WorkflowRecord:
        return cls(
            id=d["id"], name=d.get("name", ""), description=d.get("description", ""),
            status=WorkflowStatus(d.get("status", "pending")),
            steps=[StepDefinition.from_dict(s) for s in d.get("steps", [])],
            step_tasks=d.get("step_tasks", {}),
            current_step=d.get("current_step", ""),
            state=d.get("state", {}),
            created_at=d.get("created_at", ""), updated_at=d.get("updated_at", ""),
        )
