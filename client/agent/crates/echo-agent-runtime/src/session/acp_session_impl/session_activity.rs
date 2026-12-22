//! Activity checks for session retention and background memory extraction.
use super::*;
use echo_agent_tools::implementations::echo_agent_build::{
    scheduler::types::{ScheduledTask, SchedulerCommand, SchedulerHandle},
    task::types::SubagentEvent,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum ActivityCheck {
    Retention,
    MemoryFlush,
}

impl ActivityCheck {
    fn schedule_is_busy(self, task: &ScheduledTask, now: chrono::DateTime<chrono::Utc>) -> bool {
        // Future timers keep the session alive, but must allow memory extraction
        // between runs. Once dispatched, a turn or live child covers the work.
        task.pending_fire_at(now)
            .is_some_and(|due| self == Self::Retention || due <= now)
    }
}

impl SessionActor {
    /// Includes work that can survive a model turn: shells, children,
    /// schedules, goals, workflows and user interactions.
    pub(super) async fn has_live_tool_work(&self) -> bool {
        self.has_session_work(ActivityCheck::Retention).await
    }

    /// Run off the session command loop. Defer the job if a probe stalls.
    pub(super) async fn is_idle_for_memory_flush(&self) -> bool {
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            self.has_session_work(ActivityCheck::MemoryFlush),
        )
        .await
        .is_ok_and(|busy| !busy)
    }

    async fn has_session_work(&self, check: ActivityCheck) -> bool {
        if self.has_foreground_work(check).await {
            return true;
        }
        let bridge = self.tool_bridge_handle();
        if bridge
            .list_tasks()
            .await
            .unwrap_or_default()
            .iter()
            .any(|task| {
                task.is_outstanding()
                    && task
                        .owner_session_id
                        .as_deref()
                        .is_none_or(|owner| owner == self.session_info.id.0.as_ref())
            })
        {
            return true;
        }
        if let Some(tx) = &self.tool_context.subagent_event_tx {
            let (respond_to, response) = tokio::sync::oneshot::channel();
            if tx
                .send(SubagentEvent::HasLiveChildren {
                    parent_session_id: self.session_id_string(),
                    respond_to,
                })
                .is_err()
                || response.await.unwrap_or(true)
            {
                return true;
            }
        }
        let scheduler = {
            let toolset = bridge.toolset();
            let resources = toolset.resources.lock().await;
            resources.get::<SchedulerHandle>().cloned()
        };
        if let Some(scheduler) = scheduler {
            let (reply, response) = tokio::sync::oneshot::channel();
            if scheduler.0.send(SchedulerCommand::List { reply }).is_err() {
                return true;
            }
            let Ok(snapshot) = response.await else {
                return true;
            };
            let now = chrono::Utc::now();
            if snapshot
                .tasks
                .iter()
                .any(|task| check.schedule_is_busy(task, now))
            {
                return true;
            }
        }
        // A turn, wake reservation or user interaction can arrive during any probe.
        self.has_foreground_work(check).await
    }

    async fn has_foreground_work(&self, check: ActivityCheck) -> bool {
        let turn_busy = {
            let state = self.state.lock().await;
            state_is_busy(&state) || !state.pending_notifications.is_empty()
        };
        let goal_active = self.goal_tracker.lock().status()
            == Some(crate::session::goal_tracker::GoalStatus::Active);
        let needs_input = self
            .pending_interactions
            .lock()
            .map(|p| !p.is_empty())
            .unwrap_or(true);
        if turn_busy
            || goal_active
            || needs_input
            || self
                .tool_context
                .task_completion_reservations
                .as_ref()
                .is_some_and(|reservations| !reservations.snapshot().is_empty())
        {
            return true;
        }
        match check {
            ActivityCheck::Retention => self.workflow_manager.lock().await.has_live_runs(),
            ActivityCheck::MemoryFlush => {
                self.compaction.cancel.in_flight()
                    || !self.pending_interjections.is_empty()
                    || self.history_rewind_lock.try_lock().is_err()
                    || self
                        .workflow_manager
                        .try_lock()
                        .map_or(true, |mut manager| manager.has_live_runs())
            }
        }
    }
}

#[cfg(test)]
#[path = "session_activity_tests.rs"]
mod tests;
