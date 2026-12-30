use super::support::*;
use super::*;
use echo_agent_test_support::sse::{
    responses_api_reasoning_then_tool_call_events, responses_api_script_exact,
};
use echo_agent_test_support::{MockInferenceServer, ScriptedResponse};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

/// `SessionActor` turn futures overflow the default test thread stack.
fn block_on_session(f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(f)
        .expect("spawn large-stack test thread")
        .join()
        .expect("test thread");
}

fn current_thread_local<F>(f: F)
where
    F: Future<Output = ()> + 'static,
{
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime");
    tokio::task::LocalSet::new().block_on(&rt, f);
}

const TODO_ARGS: &str = r#"{"todos":[{"id":"t1","content":"poll","status":"completed"}]}"#;

fn drain_gateway(mut rx: tokio::sync::mpsc::UnboundedReceiver<echo_agent_acp::AcpClientMessage>) {
    tokio::task::spawn_local(async move {
        while let Some(msg) = rx.recv().await {
            if let echo_agent_acp::AcpClientMessage::SessionNotification(args) = msg {
                let _ = args.response_tx.send(Ok(()));
            }
        }
    });
}

/// Acks like [`drain_gateway`] and captures hook events.
fn capture_hook_events(
    mut rx: tokio::sync::mpsc::UnboundedReceiver<echo_agent_acp::AcpClientMessage>,
) -> std::rc::Rc<std::cell::RefCell<Vec<serde_json::Value>>> {
    let fired = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink = fired.clone();
    tokio::task::spawn_local(async move {
        while let Some(msg) = rx.recv().await {
            match msg {
                echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                    let _ = args.response_tx.send(Ok(()));
                }
                echo_agent_acp::AcpClientMessage::ExtNotification(args)
                    if args.request.method.as_ref() == "echo.agent/hooks/event" =>
                {
                    sink.borrow_mut()
                        .push(serde_json::from_str(args.request.params.get()).unwrap());
                }
                _ => {}
            }
        }
    });
    fired
}

fn drain_persistence_flush_enospc(mut rx: tokio::sync::mpsc::UnboundedReceiver<PersistenceMsg>) {
    tokio::task::spawn_local(async move {
        while let Some(msg) = rx.recv().await {
            if let PersistenceMsg::FlushAndAck { respond_to } = msg {
                let _ = respond_to.send(Err(std::io::Error::from(std::io::ErrorKind::StorageFull)));
            }
        }
    });
}

async fn actor_with_mock_sampler(
    server: &MockInferenceServer,
    persistence_tx: tokio::sync::mpsc::UnboundedSender<PersistenceMsg>,
    gateway_tx: tokio::sync::mpsc::UnboundedSender<echo_agent_acp::AcpClientMessage>,
    max_turns: Option<usize>,
) -> Arc<SessionActor> {
    let sampling_cfg = echo_agent_sampler::SamplerConfig {
        api_key: Some("test-key".to_string()),
        base_url: server.url(),
        model: "test".to_string(),
        api_backend: echo_agent_sampler::ApiBackend::Responses,
        context_window: 256_000,
        max_retries: Some(0),
        idle_timeout_secs: Some(30),
        ..Default::default()
    };
    let (sampler_event_tx, sampler_event_rx) =
        tokio::sync::mpsc::unbounded_channel::<echo_agent_sampler::SamplingEvent>();
    let sampler_handle = echo_agent_sampler::SamplerActor::spawn(
        sampling_cfg,
        echo_agent_sampler::RetryPolicy {
            max_retries: 0,
            rate_limit_retry_threshold: 0,
            ..Default::default()
        },
        sampler_event_tx,
    );

    let (mut actor, events) =
        create_test_actor_ex(0, 256_000, 85, gateway_tx, persistence_tx).await;
    drop(observe_turn_events(events));
    actor.sampler_handle = sampler_handle;
    actor.max_turns = max_turns;
    *actor.agent.borrow_mut() = test_echo_agent_build_agent_with_todo().await;

    let mut cfg = actor
        .chat_state_handle
        .get_sampling_config()
        .await
        .expect("test actor has sampling config");
    cfg.base_url = server.url();
    cfg.api_backend = echo_agent_sampling_types::ApiBackend::Responses;
    cfg.model = "test".to_string();
    actor.chat_state_handle.update_sampling_config(cfg);
    let mut creds = actor.chat_state_handle.get_credentials().await;
    creds.api_key = Some("test-key".to_string());
    actor.chat_state_handle.update_credentials(creds);

    actor
        .workspace_ops
        .bind_local_session(
            &actor.session_id_string(),
            actor.tool_context.cwd.as_path().to_path_buf(),
            actor.tool_context.hunk_tracker_handle.clone(),
            actor.agent.borrow().tool_bridge().toolset(),
            None,
        )
        .expect("bind_local_session");

    let actor = Arc::new(actor);
    {
        let drainer = actor.clone();
        let mut sampler_event_rx = sampler_event_rx;
        tokio::task::spawn_local(async move {
            while let Some(event) = sampler_event_rx.recv().await {
                drainer.handle_sampling_event(event).await;
            }
        });
    }
    actor
}

async fn run_prompt(
    actor: &Arc<SessionActor>,
    prompt_id: &str,
) -> Result<crate::session::commands::PromptTurnOk, acp::Error> {
    let prompt_blocks = vec![acp::ContentBlock::Text(acp::TextContent::new(
        "hello".to_string(),
    ))];
    tokio::time::timeout(
        Duration::from_secs(60),
        actor.handle_prompt(
            prompt_id,
            prompt_blocks,
            PromptMode::Agent,
            None,
            None,
            None,
            None,
            true,
            /* send_now */ false,
            None,
            None,
            None,
        ),
    )
    .await
    .expect("turn must finish within timeout")
}

fn listen_for_failure(actor: &SessionActor) {
    let mut hooks = crate::extensions::hooks::ClientHooks::new();
    hooks.insert(
        echo_agent_hooks::event::HookEventName::StopFailure,
        vec![crate::extensions::hooks::ClientHookGroup {
            matcher: None,
            callback_ids: vec!["cb".to_string()],
            timeout: None,
        }],
    );
    *actor.client_hooks.borrow_mut() = hooks;
}

/// A real turn into `StopFailure`: deleting the report in the
/// turn's error arm leaves a host that watched the turn start waiting forever.
#[test]
fn completed_turn_flush_enospc_returns_error_and_reports_stop_failure() {
    block_on_session(|| {
        current_thread_local(async {
            let server = MockInferenceServer::start()
                .await
                .expect("mock inference server");
            server.enqueue_response(
                "/v1/responses",
                ScriptedResponse::sse(responses_api_script_exact("done", "test")),
            );

            let (gateway_tx, gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            let fired = capture_hook_events(gateway_rx);
            let (persistence_tx, persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            drain_persistence_flush_enospc(persistence_rx);

            let actor = actor_with_mock_sampler(&server, persistence_tx, gateway_tx, None).await;
            listen_for_failure(&actor);
            let queue = super::turn_end_hooks::TurnEndQueue::spawn(actor.clone());

            let error = run_prompt(&actor, "disk-full-completed")
                .await
                .expect_err("completed turn must fail when flush hits ENOSPC");
            queue.drain().await;

            assert_eq!(error.message, "No space left on device");
            assert_eq!(
                error.data.as_ref().unwrap()["code"],
                "FS_DISK_QUOTA_EXCEEDED"
            );
            let (_, detail) = crate::sampling::error::prompt_complete_fields(&Err(error));
            assert!(detail.as_str().unwrap().contains("磁盘空间不足"));
            let fired = fired.borrow();
            assert_eq!(fired.len(), 1);
            assert_eq!(fired[0]["hookEventName"], "stop_failure");
        });
    });
}

#[test]
fn completed_turn_requires_a_history_ack_even_when_disk_is_not_full() {
    block_on_session(|| {
        current_thread_local(async {
            use std::io::{Error, ErrorKind};
            for (case, kind) in [
                ("readonly", Some(ErrorKind::PermissionDenied)),
                ("lost-ack", None),
                ("closed", None),
            ] {
                let server = MockInferenceServer::start().await.unwrap();
                server.enqueue_response(
                    "/v1/responses",
                    ScriptedResponse::sse(responses_api_script_exact("already ran", "test")),
                );
                let (gateway_tx, gateway_rx) = tokio::sync::mpsc::unbounded_channel();
                drain_gateway(gateway_rx);
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                if case == "closed" {
                    drop(rx);
                } else {
                    tokio::task::spawn_local(async move {
                        while let Some(msg) = rx.recv().await {
                            if let PersistenceMsg::FlushAndAck { respond_to } = msg
                                && let Some(kind) = kind
                            {
                                let _ = respond_to.send(Err(Error::from(kind)));
                            }
                        }
                    });
                }
                let actor = actor_with_mock_sampler(&server, tx, gateway_tx, None).await;
                let error = run_prompt(&actor, case).await.expect_err(case);
                let (reason, detail) = crate::sampling::error::prompt_complete_fields(&Err(error));
                assert_eq!(reason, "error");
                assert!(detail.as_str().unwrap().contains("保存"), "{detail}");
                assert_eq!(server.requests().len(), 1, "must not rerun on {case}");
            }
        });
    });
}

#[test]
fn desktop_admission_requires_pending_writes_and_replay_requires_its_own_ack() {
    block_on_session(|| {
        current_thread_local(async {
            use std::io::ErrorKind;
            let (gateway, _gateway_rx) = tokio::sync::mpsc::unbounded_channel();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let (mut actor, events) = create_test_actor_ex(0, 256_000, 85, gateway, tx).await;
            actor.client_identifier = Some("echo-agent-desktop".into());
            drop(events);
            let writer = tokio::task::spawn_local(async move {
                for result in [Err(ErrorKind::PermissionDenied.into()), Ok(()), Ok(())] {
                    loop {
                        if let PersistenceMsg::FlushAndAck { respond_to } = rx.recv().await.unwrap()
                        {
                            respond_to.send(result).unwrap();
                            break;
                        }
                    }
                }
            });
            // A non-ENOSPC error on a retained write prevents the next desktop
            // request. Once that write succeeds the same actor can continue.
            let error = actor.ensure_session_disk_writable().await.unwrap_err();
            assert_eq!(error.data.unwrap()["code"], "FS_PERMISSION_DENIED");
            actor.ensure_session_disk_writable().await.unwrap();
            // The writer can drain, but a missing upstream batch is still an error.
            assert_eq!(
                actor.flush_to_disk().await.unwrap_err().kind(),
                ErrorKind::BrokenPipe
            );
            writer.await.unwrap();
            // The thin session contract doesn't require a live persistence actor.
            actor.is_chat_kind = true;
            actor.ensure_session_disk_writable().await.unwrap();
        });
    });
}

#[test]
fn cancelled_turn_flush_enospc_still_reports_cancellation() {
    block_on_session(|| {
        current_thread_local(async {
            let server = MockInferenceServer::start()
                .await
                .expect("mock inference server");
            server.enqueue_response(
                "/v1/responses",
                ScriptedResponse::sse(responses_api_reasoning_then_tool_call_events(
                    "poll",
                    "disk-full-cancel-call",
                    "todo_write",
                    TODO_ARGS,
                    "test",
                )),
            );

            let (gateway_tx, gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            drain_gateway(gateway_rx);
            let (persistence_tx, persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            drain_persistence_flush_enospc(persistence_rx);

            let actor = actor_with_mock_sampler(&server, persistence_tx, gateway_tx, Some(0)).await;
            let ok = run_prompt(&actor, "disk-full-cancelled")
                .await
                .expect("cancel/max-turns must not become a disk-full error");
            assert_eq!(ok.stop_reason, acp::StopReason::Cancelled);
        });
    });
}

#[test]
fn failed_schema_and_unconfirmed_desktop_receipt_notify_failure_listeners_once() {
    block_on_session(|| {
        current_thread_local(async {
            for schema_failure in [true, false] {
                let (gateway, gateway_rx) = tokio::sync::mpsc::unbounded_channel();
                let fired = capture_hook_events(gateway_rx);
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                tokio::task::spawn_local(async move {
                    while let Some(msg) = rx.recv().await {
                        match msg {
                            PersistenceMsg::FlushAndAck { respond_to } => {
                                let _ = respond_to.send(Ok(()));
                            }
                            PersistenceMsg::AppendUpdateDurablyAndAck { respond_to, .. } => {
                                // Simulate a lost ACK after a normal model outcome.
                                drop(respond_to);
                            }
                            _ => {}
                        }
                    }
                });
                let server = MockInferenceServer::start().await.unwrap();
                let actor = if schema_failure {
                    for _ in 0..4 {
                        server.enqueue_response(
                            "/v1/responses",
                            ScriptedResponse::sse(responses_api_script_exact("invalid", "test")),
                        );
                    }
                    actor_with_mock_sampler(&server, tx, gateway, None).await
                } else {
                    let (mut actor, _events) =
                        create_test_actor_ex(0, 256_000, 85, gateway, tx).await;
                    actor.client_identifier = Some("echo-agent-desktop".into());
                    Arc::new(actor)
                };
                listen_for_failure(&actor);
                let queue = super::turn_end_hooks::TurnEndQueue::spawn(actor.clone());
                if schema_failure {
                    let result = actor
                        .handle_prompt(
                            "schema",
                            vec![acp::ContentBlock::Text(acp::TextContent::new("hello"))],
                            PromptMode::Agent,
                            None,
                            None,
                            None,
                            None,
                            true,
                            false,
                            Some(serde_json::json!({"type":"object","required":["valid"]})),
                            None,
                            None,
                        )
                        .await
                        .unwrap();
                    assert!(matches!(result.structured_output, Some(Err(_))));
                    assert_eq!(server.requests().len(), 4);
                } else {
                    let (input, reply) = super::turn_completion_emit_tests::pending_input("late");
                    actor.state.lock().await.pending_inputs.push_back(input);
                    actor
                        .handle_completion(
                            "late".into(),
                            crate::session::commands::ok_end_turn(0, None),
                            async {},
                        )
                        .await
                        .unwrap()
                        .unwrap_err();
                    assert!(reply.await.unwrap().is_err());
                }
                queue.drain().await;
                // Hook delivery is fire-and-forget. Fence the gateway as
                // well as the hook worker before checking the exact count.
                actor
                    .notifications
                    .gateway
                    .send(acp::SessionNotification::new(
                        actor.session_info.id.clone(),
                        acp::SessionUpdate::SessionInfoUpdate(acp::SessionInfoUpdate::new()),
                    ))
                    .await
                    .unwrap();
                let fired = fired.borrow();
                assert_eq!(fired.len(), 1, "schema failure = {schema_failure}");
                assert_eq!(fired[0]["hookEventName"], "stop_failure");
                assert_eq!(
                    fired[0]["promptId"],
                    if schema_failure { "schema" } else { "late" }
                );
            }
        });
    });
}

#[test]
fn desktop_receipt_observation_preserves_readonly_and_prior_stop_claims() {
    block_on_session(|| {
        current_thread_local(async {
            let (gateway, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let (tx, _persistence) = tokio::sync::mpsc::unbounded_channel();
            let (mut actor, _events) = create_test_actor_ex(0, 256_000, 85, gateway, tx).await;
            actor.client_identifier = Some("echo-agent-desktop".into());
            listen_for_failure(&actor);
            let (mut input, _reply) = super::turn_completion_emit_tests::pending_input("lost");
            let error = acp::Error::internal_error();
            assert!(!actor.is_hook_execution_allowed());
            input.prompt_mode = PromptMode::Ask;
            actor.notify_desktop_receipt_failure(&input, &error);
            input.prompt_mode = PromptMode::Agent;
            *actor.turn_start_prompt_mode.lock() = PromptMode::Plan;
            actor.notify_desktop_receipt_failure(&input, &error);
            *actor.turn_start_prompt_mode.lock() = PromptMode::Agent;
            let claim = actor
                .turn_report
                .claim_at(actor.turn_report.epoch())
                .unwrap();
            assert_eq!(claim.commit(), CommitOutcome::Reported);
            actor.notify_desktop_receipt_failure(&input, &error);
            assert!(rx.try_recv().is_err());
            actor.turn_report.start_next_turn();
            actor.notify_desktop_receipt_failure(&input, &error);
            actor.notify_desktop_receipt_failure(&input, &error);
            assert!(matches!(
                rx.try_recv(),
                Ok(echo_agent_acp::AcpClientMessage::ExtNotification(_))
            ));
            assert!(rx.try_recv().is_err());
            assert!(!actor.is_hook_execution_allowed());
            assert!(actor.current_prompt_id.lock().unwrap().is_none());
            drop(rx);
            actor.turn_report.start_next_turn();
            actor.notify_desktop_receipt_failure(&input, &error);
            assert!(
                actor
                    .turn_report
                    .claim_at(actor.turn_report.epoch())
                    .is_some(),
                "a closed gateway did not accept the report"
            );
        });
    });
}

#[test]
fn desktop_failure_observation_survives_scope_release_without_running_an_old_command() {
    block_on_session(|| {
        current_thread_local(async {
            use echo_agent_hooks::event::StopFailureKind;
            let mut cases = Vec::new();
            for transition in ["same", "next", "reused", "idle"] {
                let (gateway, mut rx) = tokio::sync::mpsc::unbounded_channel();
                let (tx, _persistence) = tokio::sync::mpsc::unbounded_channel();
                let (mut actor, _events) = create_test_actor_ex(0, 256_000, 85, gateway, tx).await;
                actor.client_identifier = Some("echo-agent-desktop".into());
                let root = tempfile::tempdir().unwrap();
                actor.hook_resolved_workspace_root = root.path().to_string_lossy().into_owned();
                #[cfg(unix)]
                {
                    *actor.hook_registry.borrow_mut() = Some(Arc::new(
                        super::client_hooks_tests::file_registry_with_spec(
                            echo_agent_hooks::event::HookEventName::StopFailure,
                            "echo observed >> observed.txt",
                        ),
                    ));
                }
                listen_for_failure(&actor);
                let actor = Arc::new(actor);
                *actor.current_prompt_id.lock().unwrap() = Some("a".into());
                let queue = super::turn_end_hooks::TurnEndQueue::spawn(actor.clone());
                assert_eq!(
                    actor.report_turn_end(
                        "a",
                        TurnEnd::Failed {
                            error: StopFailureKind::ServerError,
                            error_details: None,
                            last_assistant_message: None,
                        }
                    ),
                    super::turn_end_hooks::ReportOutcome::Queued
                );
                // No yield until promotion or release: the worker sees the new state.
                if transition == "next" || transition == "reused" {
                    actor.turn_report.start_next_turn();
                    if transition == "next" {
                        *actor.current_prompt_id.lock().unwrap() = Some("b".into());
                    }
                } else if transition == "idle" {
                    *actor.current_prompt_id.lock().unwrap() = None;
                }
                // Wait for the worker itself, independently of the short
                // teardown budget. A timed-out hook is not a negative result.
                let (tx, done) = tokio::sync::oneshot::channel();
                assert!(
                    actor
                        .turn_end_tx
                        .borrow()
                        .as_ref()
                        .unwrap()
                        .send(super::turn_end_hooks::QueueItem::Barrier(tx))
                        .is_ok()
                );
                tokio::time::timeout(Duration::from_secs(10), done)
                    .await
                    .unwrap()
                    .unwrap();
                queue.drain().await;
                let mut observed = Vec::new();
                while let Ok(message) = rx.try_recv() {
                    if let echo_agent_acp::AcpClientMessage::ExtNotification(args) = message
                        && args.request.method.as_ref() == "echo.agent/hooks/event"
                    {
                        let payload: serde_json::Value =
                            serde_json::from_str(args.request.params.get()).unwrap();
                        observed.push(payload["promptId"].clone());
                    }
                }
                let writes = std::fs::read_to_string(root.path().join("observed.txt"))
                    .unwrap_or_default()
                    .lines()
                    .count();
                cases.push((transition, observed, writes));
            }
            for (case, observed, writes) in &cases {
                assert_eq!(observed, &vec![serde_json::json!("a")], "{cases:?}");
                assert_eq!(
                    *writes,
                    usize::from(cfg!(unix) && *case == "same"),
                    "{cases:?}"
                );
            }
        });
    });
}
