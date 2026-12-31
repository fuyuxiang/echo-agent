use super::durable_update_tests::{checked_flush_ack, flush_ack, test_actor};
use super::*;
use crate::session::plan_mode::{PlanModeSnapshot, PlanModeState};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

fn test_info(directory: &Path, id: &str) -> Info {
    Info {
        id: acp::SessionId::new(id),
        cwd: directory.to_string_lossy().into_owned(),
    }
}

fn chat_texts(history: &[ConversationItem]) -> Vec<String> {
    history.iter().map(ConversationItem::text_content).collect()
}

fn physical_chat_lines(directory: &Path) -> usize {
    std::fs::read_to_string(directory.join("chat_history.jsonl"))
        .unwrap()
        .lines()
        .count()
}

#[tokio::test]
async fn failed_chat_appends_retain_user_and_assistant_in_fifo_order() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "chat-fifo-retry");
    let blocked = Arc::new(AtomicBool::new(false));
    let blocked_for_probe = blocked.clone();
    let storage = Arc::new(JsonlStorageAdapter::with_chat_append_probe(
        directory.path().to_path_buf(),
        move || {
            if blocked_for_probe.load(Ordering::SeqCst) {
                Err(io::Error::other("chat writes blocked"))
            } else {
                Ok(())
            }
        },
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    storage
        .append_chat_message(&info, &ConversationItem::user("older user"))
        .await
        .unwrap();
    let actor = test_actor(info.clone(), storage.clone());

    blocked.store(true, Ordering::SeqCst);
    actor
        .handle
        .tx
        .send(PersistenceMsg::Chat(ConversationItem::user("latest user")))
        .unwrap();
    actor
        .handle
        .tx
        .send(PersistenceMsg::Chat(ConversationItem::assistant(
            "latest assistant",
        )))
        .unwrap();
    assert!(flush_ack(&actor.handle).await.is_err());
    assert!(checked_flush_ack(&actor.handle).await.is_err());
    assert_eq!(physical_chat_lines(directory.path()), 1);
    assert_eq!(
        chat_texts(&storage.load_session(&info).await.unwrap().chat_history),
        ["older user"],
        "the nonempty old cache must not hide the failed latest turn",
    );

    blocked.store(false, Ordering::SeqCst);
    checked_flush_ack(&actor.handle).await.unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    let restored = storage.load_session(&info).await.unwrap();
    assert_eq!(
        chat_texts(&restored.chat_history),
        ["older user", "latest user", "latest assistant"]
    );
    assert!(matches!(
        &restored.chat_history[1],
        ConversationItem::User(_)
    ));
    assert!(matches!(
        &restored.chat_history[2],
        ConversationItem::Assistant(_)
    ));
    assert_eq!(physical_chat_lines(directory.path()), 3);
    actor.stop().await;
}

#[tokio::test]
async fn committed_chat_error_retries_sync_without_reappending_the_user() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "chat-committed-retry");
    let append_attempts = Arc::new(AtomicUsize::new(0));
    let observed_attempts = append_attempts.clone();
    let storage = Arc::new(JsonlStorageAdapter::with_chat_append_probe(
        directory.path().to_path_buf(),
        move || {
            observed_attempts.fetch_add(1, Ordering::SeqCst);
            Ok(())
        },
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    storage
        .append_chat_message(&info, &ConversationItem::user("older user"))
        .await
        .unwrap();
    append_attempts.store(0, Ordering::SeqCst);
    let summary_path = directory.path().join("summary.json");
    let original_summary = std::fs::read(&summary_path).unwrap();
    std::fs::remove_file(&summary_path).unwrap();
    std::fs::create_dir(&summary_path).unwrap();
    let actor = test_actor(info.clone(), storage.clone());

    actor
        .handle
        .tx
        .send(PersistenceMsg::Chat(ConversationItem::user("latest user")))
        .unwrap();
    actor
        .handle
        .tx
        .send(PersistenceMsg::Chat(ConversationItem::assistant(
            "latest assistant",
        )))
        .unwrap();
    assert!(flush_ack(&actor.handle).await.is_err());
    assert!(checked_flush_ack(&actor.handle).await.is_err());
    assert_eq!(append_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(physical_chat_lines(directory.path()), 2);

    std::fs::remove_dir(&summary_path).unwrap();
    std::fs::write(&summary_path, original_summary).unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    assert_eq!(
        append_attempts.load(Ordering::SeqCst),
        2,
        "retry syncs the committed user and appends only the still-pending assistant"
    );
    assert_eq!(physical_chat_lines(directory.path()), 3);
    assert_eq!(
        chat_texts(&storage.load_session(&info).await.unwrap().chat_history),
        ["older user", "latest user", "latest assistant"],
    );
    actor.stop().await;
}

fn plan_snapshot(reminder_count: u32, awaiting_plan_approval: bool) -> PlanModeSnapshot {
    PlanModeSnapshot {
        state: PlanModeState::Active,
        was_previously_active: true,
        reminder_count,
        pending_exit_reminder: false,
        awaiting_plan_approval,
    }
}

#[tokio::test]
async fn failed_plan_mode_snapshots_preserve_old_state_and_retry_in_fifo_order() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "plan-mode-fifo-retry");
    let plan_path = directory.path().join("plan_mode.json");
    let observed_path = plan_path.clone();
    let blocked = Arc::new(AtomicBool::new(false));
    let blocked_for_probe = blocked.clone();
    let previous_states = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed_states = previous_states.clone();
    let storage = Arc::new(JsonlStorageAdapter::with_plan_mode_write_probe(
        directory.path().to_path_buf(),
        move || {
            if let Ok(bytes) = std::fs::read(&observed_path) {
                let previous: PlanModeSnapshot = serde_json::from_slice(&bytes).unwrap();
                observed_states
                    .lock()
                    .unwrap()
                    .push(previous.reminder_count);
            }
            if blocked_for_probe.load(Ordering::SeqCst) {
                Err(io::Error::other("plan mode writes blocked"))
            } else {
                Ok(())
            }
        },
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    storage
        .write_plan_mode_state(&info, &plan_snapshot(0, false))
        .await
        .unwrap();
    let old_bytes = std::fs::read(&plan_path).unwrap();
    let actor = test_actor(info.clone(), storage.clone());

    blocked.store(true, Ordering::SeqCst);
    actor
        .handle
        .tx
        .send(PersistenceMsg::PlanModeState(plan_snapshot(1, false)))
        .unwrap();
    actor
        .handle
        .tx
        .send(PersistenceMsg::PlanModeState(plan_snapshot(2, true)))
        .unwrap();
    assert!(flush_ack(&actor.handle).await.is_err());
    assert!(checked_flush_ack(&actor.handle).await.is_err());
    assert_eq!(
        std::fs::read(&plan_path).unwrap(),
        old_bytes,
        "failed writes must leave the old atomic snapshot intact"
    );
    let old = storage
        .load_session(&info)
        .await
        .unwrap()
        .plan_mode_state
        .unwrap();
    assert_eq!(old.reminder_count, 0);
    assert!(!old.awaiting_plan_approval);
    {
        let attempted_states = previous_states.lock().unwrap();
        assert!(!attempted_states.is_empty());
        assert!(attempted_states.iter().all(|count| *count == 0));
    }

    previous_states.lock().unwrap().clear();
    blocked.store(false, Ordering::SeqCst);
    checked_flush_ack(&actor.handle).await.unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    assert_eq!(
        *previous_states.lock().unwrap(),
        [0, 1],
        "the second snapshot must follow the older queued snapshot"
    );
    let restored = storage
        .load_session(&info)
        .await
        .unwrap()
        .plan_mode_state
        .unwrap();
    assert_eq!(restored.state, PlanModeState::Active);
    assert_eq!(restored.reminder_count, 2);
    assert!(restored.was_previously_active);
    assert!(!restored.pending_exit_reminder);
    assert!(
        restored.awaiting_plan_approval,
        "resume must restore the outstanding plan approval"
    );
    actor.stop().await;
}

#[tokio::test]
async fn chat_appends_cannot_overtake_a_failed_history_rewrite() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "chat-rewrite-fifo-retry");
    let append_attempts = Arc::new(AtomicUsize::new(0));
    let observed_attempts = append_attempts.clone();
    let storage = Arc::new(JsonlStorageAdapter::with_chat_append_probe(
        directory.path().to_path_buf(),
        move || {
            observed_attempts.fetch_add(1, Ordering::SeqCst);
            Ok(())
        },
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    storage
        .append_chat_message(&info, &ConversationItem::user("older user"))
        .await
        .unwrap();
    let chat_path = directory.path().join("chat_history.jsonl");
    let old_bytes = std::fs::read(&chat_path).unwrap();
    append_attempts.store(0, Ordering::SeqCst);
    std::fs::remove_file(&chat_path).unwrap();
    std::fs::create_dir(&chat_path).unwrap();
    let actor = test_actor(info.clone(), storage.clone());

    actor
        .handle
        .tx
        .send(PersistenceMsg::ReplaceChatHistory(vec![
            ConversationItem::user("compacted user"),
            ConversationItem::assistant("compacted assistant"),
        ]))
        .unwrap();
    actor
        .handle
        .tx
        .send(PersistenceMsg::Chat(ConversationItem::user("latest user")))
        .unwrap();
    actor
        .handle
        .tx
        .send(PersistenceMsg::Chat(ConversationItem::assistant(
            "latest assistant",
        )))
        .unwrap();
    assert!(flush_ack(&actor.handle).await.is_err());
    assert!(checked_flush_ack(&actor.handle).await.is_err());
    assert_eq!(
        append_attempts.load(Ordering::SeqCst),
        0,
        "later chat appends must wait for the earlier rewrite"
    );

    std::fs::remove_dir(&chat_path).unwrap();
    std::fs::write(&chat_path, old_bytes).unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    assert_eq!(append_attempts.load(Ordering::SeqCst), 2);
    assert_eq!(physical_chat_lines(directory.path()), 4);
    assert_eq!(
        chat_texts(&storage.load_session(&info).await.unwrap().chat_history),
        [
            "compacted user",
            "compacted assistant",
            "latest user",
            "latest assistant"
        ],
        "the rewrite must land before either latest chat item and leave no duplicates",
    );
    actor.stop().await;
}

#[tokio::test]
async fn failed_model_and_goal_writes_keep_only_latest_state_across_restart() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "state-retry");
    let storage = Arc::new(JsonlStorageAdapter::with_explicit_session_dir(
        directory.path().to_owned(),
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    let actor = test_actor(info.clone(), storage.clone());
    let summary = directory.path().join("summary.json");
    let saved = directory.path().join("original");
    let goal = directory
        .path()
        .join(crate::session::storage::GOAL_STATE_FILE);
    std::fs::rename(&summary, &saved).unwrap();
    std::fs::create_dir(&summary).unwrap();
    std::fs::create_dir_all(&goal).unwrap();
    for id in ["first", "latest"] {
        actor
            .handle
            .tx
            .send(PersistenceMsg::CurrentModel {
                model_id: acp::ModelId::new(id),
                agent_name: Some(id.into()),
                reasoning_effort: None,
            })
            .unwrap();
        let mut snapshot = crate::session::goal_tracker::make_base_orchestration();
        snapshot.goal_id = id.into();
        actor
            .handle
            .tx
            .send(PersistenceMsg::GoalModeState(snapshot))
            .unwrap();
        assert!(flush_ack(&actor.handle).await.is_err());
    }
    std::fs::remove_dir(&summary).unwrap();
    std::fs::rename(&saved, &summary).unwrap();
    assert!(checked_flush_ack(&actor.handle).await.is_err());
    std::fs::remove_dir(&goal).unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    let tx = actor.handle.tx.clone();
    actor.stop().await;
    assert!(tx.send(PersistenceMsg::Flush).is_err());
    let restored = storage.load_session(&info).await.unwrap();
    assert_eq!(
        restored.summary.current_model_id,
        acp::ModelId::new("latest")
    );
    assert_eq!(restored.goal_mode_state.unwrap().goal_id, "latest");
}

#[tokio::test]
async fn clearing_a_goal_fences_a_failed_snapshot_before_the_next_flush() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "goal-delete-fence");
    let storage = Arc::new(JsonlStorageAdapter::with_explicit_session_dir(
        directory.path().to_owned(),
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    let actor = test_actor(info.clone(), storage.clone());
    let goal = directory
        .path()
        .join(crate::session::storage::GOAL_STATE_FILE);
    std::fs::create_dir_all(&goal).unwrap();
    actor
        .handle
        .tx
        .send(PersistenceMsg::GoalModeState(
            crate::session::goal_tracker::make_base_orchestration(),
        ))
        .unwrap();
    assert!(flush_ack(&actor.handle).await.is_err());
    std::fs::remove_dir(&goal).unwrap();
    let (respond_to, result) = tokio::sync::oneshot::channel();
    actor
        .handle
        .tx
        .send(PersistenceMsg::DeleteGoalModeState { respond_to })
        .unwrap();
    result.await.unwrap().unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    actor.stop().await;
    assert!(
        storage
            .load_session(&info)
            .await
            .unwrap()
            .goal_mode_state
            .is_none()
    );
}

#[tokio::test]
async fn rejected_model_switch_never_becomes_active_on_later_flush() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "rejected-switch");
    let storage = Arc::new(JsonlStorageAdapter::with_explicit_session_dir(
        directory.path().to_owned(),
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    let actor = test_actor(info.clone(), storage.clone());
    let path = directory.path().join("summary.json");
    let old = directory.path().join("old");
    std::fs::rename(&path, &old).unwrap();
    std::fs::create_dir(&path).unwrap();
    let (respond_to, result) = tokio::sync::oneshot::channel();
    actor
        .handle
        .tx
        .send(PersistenceMsg::CommitCurrentModel {
            model_id: acp::ModelId::new("rejected"),
            agent_name: "agent".into(),
            reasoning_effort: None,
            respond_to,
        })
        .unwrap();
    assert!(result.await.unwrap().is_err());
    std::fs::remove_dir(&path).unwrap();
    std::fs::rename(&old, &path).unwrap();
    checked_flush_ack(&actor.handle).await.unwrap();
    actor.stop().await;
    assert_eq!(
        storage
            .load_session(&info)
            .await
            .unwrap()
            .summary
            .current_model_id,
        default_model_id()
    );
}

#[tokio::test]
async fn plan_mode_write_retries_after_idle_without_another_user_action() {
    let directory = tempfile::tempdir().unwrap();
    let info = test_info(directory.path(), "plan-idle-retry");
    let attempts = Arc::new(AtomicUsize::new(0));
    let probe = attempts.clone();
    let storage = Arc::new(JsonlStorageAdapter::with_plan_mode_write_probe(
        directory.path().to_owned(),
        move || {
            if probe.fetch_add(1, Ordering::SeqCst) == 0 {
                Err(io::Error::other("temporary failure"))
            } else {
                Ok(())
            }
        },
    ));
    storage
        .init_session(&info, default_model_id())
        .await
        .unwrap();
    let actor = test_actor(info.clone(), storage.clone());
    actor
        .handle
        .tx
        .send(PersistenceMsg::PlanModeState(plan_snapshot(7, true)))
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while !directory.path().join("plan_mode.json").is_file() {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("must retry the last write even without a flush");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    actor.stop().await;
    assert_eq!(
        storage
            .load_session(&info)
            .await
            .unwrap()
            .plan_mode_state
            .unwrap()
            .reminder_count,
        7
    );
}
