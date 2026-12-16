"""A2A task state machine (v1.0 delegation lifecycle)."""

from __future__ import annotations

from echo_agent.a2a.models import A2ATask, TaskState

TERMINAL_STATES = frozenset({TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELED})
ALLOWED_TRANSITIONS: dict[TaskState, frozenset[TaskState]] = {
    TaskState.SUBMITTED: frozenset({TaskState.WORKING, TaskState.INPUT_REQUIRED, TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELED}),
    TaskState.WORKING: frozenset({TaskState.INPUT_REQUIRED, TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELED}),
    TaskState.INPUT_REQUIRED: frozenset({TaskState.WORKING, TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELED}),
    TaskState.COMPLETED: frozenset(),
    TaskState.FAILED: frozenset(),
    TaskState.CANCELED: frozenset(),
}


class InvalidTaskTransition(ValueError):
    pass


def can_transition(current: TaskState, target: TaskState) -> bool:
    if current == target:
        return True
    return target in ALLOWED_TRANSITIONS.get(current, frozenset())


def transition_task(task: A2ATask, target: TaskState, *, reason: str = "") -> A2ATask:
    if not can_transition(task.state, target):
        raise InvalidTaskTransition(f"{task.state.value} -> {target.value}")
    task.state = target
    if reason:
        task.metadata["transition_reason"] = reason
    return task


def is_terminal(task: A2ATask | TaskState) -> bool:
    state = task.state if isinstance(task, A2ATask) else task
    return state in TERMINAL_STATES
