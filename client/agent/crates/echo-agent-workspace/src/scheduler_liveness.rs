//! Keeps the sandbox awake while a `/loop` is alive: polls each session's scheduler and
//! feeds [`crate::activity::ActivityTracker::record_scheduler_polls`].

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use echo_agent_tools::implementations::echo_agent_build::scheduler::types::{
    ScheduledTask, SchedulerCommand, SchedulerHandle,
};
use tokio::sync::mpsc::WeakUnboundedSender;

use crate::activity::{ScheduledPoll, now_ms};
use crate::session::WorkspaceShared;

/// How often the poll runs. Well under the tracker's 5-minute poll max age.
const POLL_INTERVAL: Duration = Duration::from_secs(30);

/// How long one scheduler gets to answer a `List` before the poll moves on.
const REPLY_TIMEOUT: Duration = Duration::from_secs(5);

/// One scheduler's answer to a poll.
#[derive(Debug, PartialEq)]
enum SchedulerAnswer {
    /// The scheduler replied with its earliest coming run or confirmed it has none.
    Alive(Option<ScheduledPoll>),
    /// The command channel is closed: the scheduler is dead.
    Dead,
    /// No reply within the wait. The scheduler may be busy firing, so this is not proof of death.
    NoReply,
}

struct ObservedSchedule {
    sender: WeakUnboundedSender<SchedulerCommand>,
    poll: ScheduledPoll,
}

/// Start the poll task, once per workspace. Reconnects call this again and return early, and a
/// zero keep-awake window turns the whole subsystem off. The task exits when the workspace drops.
pub(crate) fn spawn_scheduler_liveness_poll(shared: &Arc<WorkspaceShared>) {
    if shared.status_config.scheduled_task_keep_awake.is_zero() {
        return;
    }
    if shared.scheduler_poll_started.swap(true, Ordering::SeqCst) {
        return;
    }

    let weak = Arc::downgrade(shared);
    tokio::spawn(async move {
        let mut observed = Vec::new();
        loop {
            let Some(shared) = weak.upgrade() else { return };
            poll_schedulers_once(&shared, &mut observed).await;
            drop(shared);

            tokio::time::sleep(POLL_INTERVAL).await;
        }
    });
}

/// Ask each distinct channel once. Forks may share the parent's scheduler.
async fn poll_schedulers_once(shared: &Arc<WorkspaceShared>, observed: &mut Vec<ObservedSchedule>) {
    let handles = {
        let sessions = shared.sessions.read();
        let mut handles = Vec::<SchedulerHandle>::with_capacity(sessions.len());
        for session in sessions.values() {
            let toolset = session.read_toolset();
            if let Some(handle) = toolset.scheduler()
                && !handles
                    .iter()
                    .any(|current| current.0.same_channel(&handle.0))
            {
                handles.push(handle.clone());
            }
        }
        handles
    };

    let answers = futures::future::join_all(handles.iter().map(poll_scheduler_handle)).await;

    // Hold current toolsets and the session map through publication. An actor may
    // still be current through a different session than the one that supplied it.
    let sessions = shared.sessions.read();
    let toolsets: Vec<_> = sessions
        .values()
        .map(|session| session.read_toolset())
        .collect();
    let current_answers = handles.into_iter().zip(answers).filter(|(handle, _)| {
        !handle.0.is_closed()
            && toolsets
                .iter()
                .filter_map(|toolset| toolset.scheduler())
                .any(|current| current.0.same_channel(&handle.0))
    });
    update_schedules(observed, current_answers, now_ms());
    shared
        .activity_tracker
        .record_scheduler_polls(observed.iter().map(|schedule| schedule.poll).collect());
}

/// Combine per-scheduler answers and keep a recent answer during that same actor's silence.
/// Missing sessions, replaced channels and explicit empty replies discard the old answer.
fn update_schedules(
    observed: &mut Vec<ObservedSchedule>,
    answers: impl IntoIterator<Item = (SchedulerHandle, SchedulerAnswer)>,
    now: u64,
) {
    let previous = std::mem::take(observed);
    for (handle, answer) in answers {
        let schedule = match answer {
            SchedulerAnswer::Alive(Some(poll)) => Some(ObservedSchedule {
                sender: handle.0.downgrade(),
                poll,
            }),
            SchedulerAnswer::NoReply => previous
                .iter()
                .find(|schedule| {
                    schedule.poll.is_fresh(now)
                        && schedule
                            .sender
                            .upgrade()
                            .is_some_and(|sender| sender.same_channel(&handle.0))
                })
                .map(|schedule| ObservedSchedule {
                    sender: handle.0.downgrade(),
                    poll: schedule.poll,
                }),
            SchedulerAnswer::Alive(None) | SchedulerAnswer::Dead => None,
        };
        if let Some(schedule) = schedule {
            observed.push(schedule);
        }
    }
}

/// Ask one scheduler for its earliest coming run.
async fn poll_scheduler_handle(handle: &SchedulerHandle) -> SchedulerAnswer {
    let (reply, rx) = tokio::sync::oneshot::channel();
    if handle.0.send(SchedulerCommand::List { reply }).is_err() {
        return SchedulerAnswer::Dead;
    }

    match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
        Err(_elapsed) => SchedulerAnswer::NoReply,
        Ok(Err(_closed)) => SchedulerAnswer::Dead,
        Ok(Ok(snapshot)) => {
            let now = chrono::Utc::now();
            SchedulerAnswer::Alive(earliest_pending_fire(&snapshot.tasks, now).map(
                |next_fire_ms| ScheduledPoll {
                    next_fire_ms,
                    seen_at_ms: now.timestamp_millis().max(0) as u64,
                },
            ))
        }
    }
}

/// The earliest run still to come (epoch ms), by the scheduler's own rules.
fn earliest_pending_fire(
    tasks: &[ScheduledTask],
    now: chrono::DateTime<chrono::Utc>,
) -> Option<u64> {
    tasks
        .iter()
        .filter_map(|task| task.pending_fire_at(now))
        .map(|fire| fire.timestamp_millis().max(0) as u64)
        .min()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn earliest_pending_fire_skips_expired_and_fired_one_shots() {
        let now = chrono::Utc::now();

        let hourly = ScheduledTask::new(3600, "p".into(), true, false);
        let minutely = ScheduledTask::new(60, "p".into(), true, false);
        let mut expired = ScheduledTask::new(60, "p".into(), true, false);
        expired.expires_at = Some(now - chrono::Duration::seconds(1));
        let mut fired_one_shot = ScheduledTask::new(60, "p".into(), false, false);
        fired_one_shot.last_fired_at = Some(now - chrono::Duration::minutes(9));
        let due_unfired_one_shot = ScheduledTask::new(0, "p".into(), false, false);

        assert_eq!(
            earliest_pending_fire(&[expired.clone(), fired_one_shot.clone()], now),
            None,
            "expired tasks and one-shots that already ran can never run again"
        );
        assert!(
            earliest_pending_fire(&[due_unfired_one_shot], now).is_some(),
            "a due one-shot that never ran still has a run coming"
        );

        let earliest = earliest_pending_fire(
            &[hourly.clone(), minutely.clone(), expired, fired_one_shot],
            now,
        )
        .expect("live recurring tasks have a run coming");
        assert_eq!(
            earliest,
            minutely.next_fire_at().timestamp_millis() as u64,
            "the earliest coming run wins"
        );
        assert!(earliest < hourly.next_fire_at().timestamp_millis() as u64);
    }

    #[tokio::test]
    async fn dead_scheduler_actor_answers_dead() {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        drop(rx);

        assert_eq!(
            poll_scheduler_handle(&SchedulerHandle(tx)).await,
            SchedulerAnswer::Dead,
            "a closed command channel is a dead scheduler"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn silent_scheduler_answers_no_reply_not_dead() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        // Hold the List reply open without answering, like a scheduler that is busy firing.
        let holder = tokio::spawn(async move {
            let Some(SchedulerCommand::List { reply }) = rx.recv().await else {
                return;
            };
            tokio::time::sleep(Duration::from_secs(3600)).await;
            drop(reply);
        });

        assert_eq!(
            poll_scheduler_handle(&SchedulerHandle(tx)).await,
            SchedulerAnswer::NoReply,
            "no reply within the wait is not proof of death"
        );

        holder.abort();
    }

    fn run(next_fire_ms: u64, seen_at_ms: u64) -> SchedulerAnswer {
        SchedulerAnswer::Alive(Some(ScheduledPoll {
            next_fire_ms,
            seen_at_ms,
        }))
    }

    #[test]
    fn scheduler_silence_preserves_each_fresh_run_and_its_original_receipt() {
        use crate::activity::SCHEDULER_POLL_MAX_AGE_MS;

        let (near_tx, _near_rx) = tokio::sync::mpsc::unbounded_channel();
        let (far_tx, _far_rx) = tokio::sync::mpsc::unbounded_channel();
        let near = |answer| (SchedulerHandle(near_tx.clone()), answer);
        let far = |answer| (SchedulerHandle(far_tx.clone()), answer);
        let mut observed = Vec::new();
        update_schedules(&mut observed, [near(run(70, 1)), far(run(90, 2))], 2);
        assert_eq!(observed.len(), 2);

        let boundary = SCHEDULER_POLL_MAX_AGE_MS + 1;
        update_schedules(
            &mut observed,
            [near(SchedulerAnswer::NoReply), far(run(91, boundary))],
            boundary,
        );
        assert_eq!(observed.len(), 2);
        assert_eq!(
            observed[0].poll,
            ScheduledPoll {
                next_fire_ms: 70,
                seen_at_ms: 1
            }
        );

        update_schedules(
            &mut observed,
            [
                near(SchedulerAnswer::NoReply),
                far(SchedulerAnswer::NoReply),
            ],
            boundary + 1,
        );
        assert_eq!(observed.len(), 1);
        assert_eq!(
            observed[0].poll,
            ScheduledPoll {
                next_fire_ms: 91,
                seen_at_ms: boundary
            }
        );
    }

    #[test]
    fn removed_or_replaced_schedulers_do_not_keep_prior_runs() {
        let (first_tx, _first_rx) = tokio::sync::mpsc::unbounded_channel();
        let (second_tx, _second_rx) = tokio::sync::mpsc::unbounded_channel();
        let first = |answer| (SchedulerHandle(first_tx.clone()), answer);
        let second = |answer| (SchedulerHandle(second_tx.clone()), answer);
        let mut observed = Vec::new();
        update_schedules(&mut observed, [first(run(70, 1))], 1);
        update_schedules(&mut observed, [second(SchedulerAnswer::NoReply)], 2);
        assert!(observed.is_empty());
        update_schedules(&mut observed, [second(run(80, 3))], 3);
        update_schedules(&mut observed, [second(SchedulerAnswer::Alive(None))], 4);
        assert!(observed.is_empty());
        update_schedules(&mut observed, [second(run(70, 5))], 5);
        update_schedules(&mut observed, [second(SchedulerAnswer::Dead)], 6);
        assert!(observed.is_empty());
        update_schedules(&mut observed, [first(run(70, 7))], 7);
        update_schedules(&mut observed, [], 8);
        assert!(observed.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_shared_scheduler_is_polled_once_and_cannot_publish_after_its_last_owner_drops() {
        use crate::capability::CapabilityMode;
        use echo_agent_tool_protocol::IdleWithholdReason;

        let workspace = crate::handle::WorkspaceHandle::for_test();
        let (tx, mut requests) = tokio::sync::mpsc::unbounded_channel();
        for name in ["parent", "child"] {
            workspace
                .create_session_with_config(name, None, None, CapabilityMode::All, None, false)
                .expect("create session");
        }
        let real_toolset = workspace.session("parent").unwrap().toolset();
        let scheduler = real_toolset.scheduler().expect("real parent scheduler");
        create_pending_task(scheduler).await;
        let (reply, receive) = tokio::sync::oneshot::channel();
        scheduler.0.send(SchedulerCommand::List { reply }).unwrap();
        let snapshot = receive.await.unwrap();
        assert_eq!(snapshot.tasks.len(), 1);
        for name in ["parent", "child"] {
            attach_fixture_scheduler(&workspace, name, SchedulerHandle(tx.clone()));
        }

        let task = tokio::spawn({
            let shared = workspace.shared.clone();
            async move {
                let mut observed = Vec::new();
                poll_schedulers_once(&shared, &mut observed).await;
                observed
            }
        });
        let Some(SchedulerCommand::List { reply }) = requests.recv().await else {
            panic!("list expected");
        };
        workspace
            .create_session_with_config("successor", None, None, CapabilityMode::All, None, false)
            .expect("create successor");
        attach_fixture_scheduler(&workspace, "successor", SchedulerHandle(tx));
        workspace.drop_session("parent", "parent").unwrap();
        workspace.drop_session("child", "child").unwrap();
        reply.send(snapshot.clone()).unwrap();
        let mut observed = task.await.unwrap();
        assert_eq!(observed.len(), 1);
        assert!(
            requests.try_recv().is_err(),
            "a shared physical scheduler receives one list request"
        );
        assert_eq!(
            workspace.shared.activity_tracker.snapshot().withhold_reason,
            Some(IdleWithholdReason::ScheduledTask)
        );

        let task = tokio::spawn({
            let shared = workspace.shared.clone();
            async move {
                poll_schedulers_once(&shared, &mut observed).await;
                observed
            }
        });
        let Some(SchedulerCommand::List { reply }) = requests.recv().await else {
            panic!("list expected");
        };
        workspace.drop_session("successor", "successor").unwrap();
        reply.send(snapshot).unwrap();
        assert!(task.await.unwrap().is_empty());
        assert_ne!(
            workspace.shared.activity_tracker.snapshot().withhold_reason,
            Some(IdleWithholdReason::ScheduledTask)
        );
    }

    fn attach_fixture_scheduler(
        workspace: &crate::handle::WorkspaceHandle,
        id: &str,
        scheduler: SchedulerHandle,
    ) {
        let session = workspace.session(id).unwrap();
        let factory = &workspace.shared.session_factory;
        let mut context = factory.build_session_context(
            id,
            workspace.root_cwd().unwrap(),
            session.session_env().clone(),
            session.terminal_backend().clone(),
        );
        context.parent_scheduler_handle = Some(scheduler);
        let config = session.effective_tool_config();
        let toolset = factory
            .registry_builder()
            .finalize((*config).clone(), context)
            .expect("finalize session with an inherited scheduler");
        session.replace(config, Arc::new(toolset));
    }

    #[tokio::test]
    async fn poll_finds_a_live_scheduler_through_a_real_session() {
        let handle = crate::handle::WorkspaceHandle::for_test();
        let mut observed = Vec::new();
        handle
            .create_session_with_config(
                "main",
                None,
                None,
                crate::capability::CapabilityMode::All,
                None,
                false,
            )
            .expect("create session");

        // Alive with no tasks: the poll records a clear.
        poll_schedulers_once(&handle.shared, &mut observed).await;
        assert!(
            observed.is_empty(),
            "a live scheduler with nothing to run must clear the hold"
        );

        // Create a real task through the session's own scheduler actor.
        let scheduler = {
            let session = handle.session("main").expect("session exists");
            session
                .toolset()
                .scheduler()
                .cloned()
                .expect("session scheduler")
        };
        create_pending_task(&scheduler).await;

        poll_schedulers_once(&handle.shared, &mut observed).await;
        assert_eq!(observed.len(), 1, "a live loop must record its coming run");
        assert!(observed[0].poll.next_fire_ms > chrono::Utc::now().timestamp_millis() as u64);
    }

    async fn create_pending_task(scheduler: &SchedulerHandle) {
        let (reply, rx) = tokio::sync::oneshot::channel();
        scheduler
            .0
            .send(SchedulerCommand::Create {
                task: ScheduledTask::new(3600, "p".into(), true, false),
                reply,
            })
            .expect("scheduler alive");
        rx.await.expect("actor replies").expect("task created");
    }
}
