//! `permission_prompt` fires only while a real UI permission prompt is waiting.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use agent_client_protocol as acp;
use echo_agent_acp::AcpAgentGatewaySender;
use echo_agent_paths::AbsPathBuf;
use echo_agent_tools::registry::types::ToolConfig;
use echo_agent_workspace::permission::{ClientType, spawn_permission_manager};

use super::support::*;
use super::*;

fn install_notification_client_hook(actor: &SessionActor) {
    let mut client_hooks = crate::extensions::hooks::ClientHooks::new();
    client_hooks.insert(
        echo_agent_hooks::event::HookEventName::Notification,
        vec![crate::extensions::hooks::ClientHookGroup {
            matcher: None,
            callback_ids: vec!["cb_permission".to_string()],
            timeout: None,
        }],
    );
    *actor.client_hooks.borrow_mut() = client_hooks;
}

fn install_real_permissions(actor: &mut SessionActor, yolo: bool, gateway: AcpAgentGatewaySender) {
    let cwd = AbsPathBuf::new(std::path::PathBuf::from(actor.session_info.cwd.clone()))
        .unwrap_or_else(|_| AbsPathBuf::new(std::path::PathBuf::from("/tmp")).unwrap());
    let (handle, _ev) = spawn_permission_manager(
        actor.session_info.id.clone(),
        gateway,
        cwd,
        ClientType::Generic,
        None,
        vec![],
        vec![],
        yolo,
        None,
    );
    actor.permissions = handle;
}

fn read_call(id: &str) -> ToolCallResponse {
    ToolCallResponse {
        id: id.to_string(),
        kind: "function".to_string(),
        function: crate::sampling::types::ToolCallFunction::new(
            "read_file",
            serde_json::json!({ "target_file": "/tmp/permission-hook.txt" }).to_string(),
        ),
    }
}

fn edit_call(id: &str) -> ToolCallResponse {
    ToolCallResponse {
        id: id.to_string(),
        kind: "function".to_string(),
        function: crate::sampling::types::ToolCallFunction::new(
            "search_replace",
            serde_json::json!({
                "file_path": "/tmp/permission-hook.txt",
                "old_string": "a",
                "new_string": "b",
            })
            .to_string(),
        ),
    }
}

fn spawn_gateway_loop(
    gateway_rx: tokio::sync::mpsc::UnboundedReceiver<echo_agent_acp::AcpClientMessage>,
    permission_prompt_hooks: Arc<AtomicUsize>,
    park_until_hook: bool,
) {
    let mut gateway_rx = gateway_rx;
    tokio::task::spawn_local(async move {
        while let Some(msg) = gateway_rx.recv().await {
            match msg {
                echo_agent_acp::AcpClientMessage::RequestPermission(args) => {
                    let hooks = permission_prompt_hooks.clone();
                    tokio::task::spawn_local(async move {
                        if park_until_hook {
                            let start = Instant::now();
                            while hooks.load(Ordering::SeqCst) == 0 {
                                assert!(
                                    start.elapsed() < Duration::from_secs(3),
                                    "permission_prompt hook must fire before the user answers"
                                );
                                tokio::task::yield_now().await;
                            }
                        }
                        let _ = args
                            .response_tx
                            .send(Ok(acp::RequestPermissionResponse::new(
                                acp::RequestPermissionOutcome::Selected(
                                    acp::SelectedPermissionOutcome::new(
                                        acp::PermissionOptionId::new("allow-once"),
                                    ),
                                ),
                            )));
                    });
                }
                echo_agent_acp::AcpClientMessage::ExtNotification(args) => {
                    if args.request.method.as_ref() == "echo.agent/hooks/event" {
                        let params: serde_json::Value =
                            serde_json::from_str(args.request.params.get()).unwrap_or_default();
                        if params["notificationType"] == "permission_prompt" {
                            permission_prompt_hooks.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                }
                echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                    let _ = args.response_tx.send(Ok(()));
                }
                _ => {}
            }
        }
    });
}

/// A regression notify hops manager → listener → `fire_hook` → gateway.
/// Drain enough LocalSet turns that a real hook would have incremented.
async fn drain_permission_prompt_hook_chain() {
    for _ in 0..32 {
        tokio::task::yield_now().await;
    }
}

async fn prepare(
    actor: &SessionActor,
    call: ToolCallResponse,
) -> Result<PreparedToolCall, ToolLoop> {
    let mut deferred = Vec::new();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        actor.prepare_tool_call(call, &mut deferred),
    )
    .await
    .expect("prepare_tool_call must not hang")
    .expect("prepare_tool_call must not error")
}

fn edit_toolset() -> Vec<ToolConfig> {
    vec![
        ToolConfig::from_id("EchoAgentBuild:read_file"),
        ToolConfig {
            id: "EchoAgentBuild:search_replace".into(),
            params: Some(
                serde_json::from_value(serde_json::json!({
                    "skip_read_before_edit": true
                }))
                .unwrap(),
            ),
            name_override: None,
            params_name_overrides: None,
            description_override: None,
            behavior_version: None,
            kind: None,
        },
    ]
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_ask_runs_normal_workspace_writes_and_prompts_for_exceptions() {
    use echo_agent_tools::implementations::opencode::write::WriteTool;
    use echo_agent_tools::notification::{ToolNotification, ToolNotificationHandle};
    use echo_agent_tools::types::resources::NotificationHandle;
    use echo_agent_workspace::permission::types::{
        PatternMode, PermissionConfig, PermissionRule, RuleAction, ToolFilter,
    };

    let local = tokio::task::LocalSet::new();
    local.run_until(async {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let cwd = dunce::canonicalize(workspace.path()).unwrap();
        let report = cwd.join("reports/report.txt");
        let outside_file = dunce::canonicalize(outside.path()).unwrap().join("report.txt");
        let (gateway_tx, mut gateway_rx) = tokio::sync::mpsc::unbounded_channel();
        let gateway = AcpAgentGatewaySender::new(gateway_tx.clone());
        let (persist_tx, _persist_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut actor = create_test_actor(0, 256_000, 85, gateway_tx, persist_tx).await;
        actor.session_info.cwd = cwd.to_str().unwrap().into();
        actor.client_identifier = Some("echo-agent-desktop".into());
        let mut tools = edit_toolset();
        tools.push(ToolConfig::for_tool::<WriteTool>());
        *actor.agent.borrow_mut() = test_agent_with_tools(tools).await;
        let (file_tx, mut file_rx) = tokio::sync::mpsc::unbounded_channel();
        actor.tool_bridge_handle().update_resource(
            NotificationHandle(ToolNotificationHandle::new(file_tx)),
        ).await;
        actor.workspace_ops.bind_local_session(
            actor.session_info.id.0.as_ref(),
            cwd.clone(),
            actor.tool_context.hunk_tracker_handle.clone(),
            actor.tool_bridge_handle().toolset(),
            None,
        ).unwrap();
        let (permissions, mut events) = spawn_permission_manager(
            actor.session_info.id.clone(),
            gateway,
            AbsPathBuf::new(cwd.clone()).unwrap(),
            ClientType::Desktop,
            Some(PermissionConfig::new(vec![
                PermissionRule {
                    action: RuleAction::Ask,
                    tool: ToolFilter::Edit,
                    pattern: Some(cwd.join("review.txt").display().to_string()),
                    pattern_mode: PatternMode::Glob,
                },
                PermissionRule {
                    action: RuleAction::Deny,
                    tool: ToolFilter::Edit,
                    pattern: Some(cwd.join("denied.txt").display().to_string()),
                    pattern_mode: PatternMode::Glob,
                },
            ])),
            vec![],
            vec![],
            false,
            None,
        );
        actor.permissions = permissions;
        let prompts = Arc::new(AtomicUsize::new(0));
        let count = prompts.clone();
        tokio::task::spawn_local(async move {
            while let Some(msg) = gateway_rx.recv().await {
                match msg {
                    echo_agent_acp::AcpClientMessage::RequestPermission(args) => {
                        count.fetch_add(1, Ordering::SeqCst);
                        assert!(!args.request.options.iter().any(|option| {
                            option.option_id.0.as_ref()
                                == echo_agent_workspace::permission::ALLOW_EDITS_SESSION_OPTION_ID
                        }));
                        let _ = args.response_tx.send(Ok(acp::RequestPermissionResponse::new(
                            acp::RequestPermissionOutcome::Selected(acp::SelectedPermissionOutcome::new(
                                acp::PermissionOptionId::new("reject-once"),
                            )),
                        )));
                    }
                    echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                        let _ = args.response_tx.send(Ok(()));
                    }
                    _ => {}
                }
            }
        });
        let call = |id: &str, name: &str, args: serde_json::Value| ToolCallResponse {
            id: id.into(),
            kind: "function".into(),
            function: crate::sampling::types::ToolCallFunction::new(name, args.to_string()),
        };

        for (id, old, new) in [("create", Some(""), "draft"), ("edit1", Some("draft"), "edited"), ("rewrite", None, "final")] {
            let edit = if let Some(old) = old {
                call(id, "search_replace", serde_json::json!({
                    "file_path": report, "old_string": old, "new_string": new,
                }))
            } else {
                call(id, "write", serde_json::json!({"file_path": report, "content": new}))
            };
            let prepared = prepare(&actor, edit).await.unwrap();
            assert!(prepared.workspace_edit.is_some());
            let result = super::tool_dispatch::dispatch_tool(
                &actor.workspace_ops, &prepared, actor.session_info.id.0.as_ref(), None, &Default::default(),
            ).await.unwrap();
            assert!(!result.output.is_error(), "file edit failed for {id}");
            assert_eq!(std::fs::read_to_string(&report).unwrap(), new);
            assert!(!events.recv().await.unwrap().user_prompted);
            let written = std::iter::from_fn(|| file_rx.try_recv().ok())
                .find_map(|event| match event {
                    ToolNotification::FileWritten(written) => Some(written),
                    _ => None,
                }).expect("write must report the result for the task's file history");
            actor.file_state_tracker.record_tool_write(
                0, &written.absolute_path, &cwd, written.previous_content, Some(written.content),
            ).await;
        }
        assert_eq!(prompts.load(Ordering::SeqCst), 0);

        let user_file = cwd.join("user.txt");
        std::fs::write(&user_file, "user").unwrap();
        for (id, path) in [
            ("external", &outside_file), ("overwrite", &user_file),
            ("protected", &cwd.join(".env")), ("policy_ask", &cwd.join("review.txt")),
        ] {
            assert!(prepare(&actor, call(id, "write", serde_json::json!({
                "file_path": path, "content": "replacement",
            }))).await.is_err());
            assert!(events.recv().await.unwrap().user_prompted);
        }
        let denied = cwd.join("denied.txt");
        assert!(prepare(&actor, call("denied", "write", serde_json::json!({
            "file_path": denied, "content": "denied",
        }))).await.is_err());
        assert_eq!(events.recv().await.unwrap().decision_reason.as_deref(), Some("policy_deny"));
        assert_eq!(prompts.load(Ordering::SeqCst), 4);
        assert!(!outside_file.exists());
        assert!(!denied.exists());
        assert_eq!(std::fs::read_to_string(user_file).unwrap(), "user");
        assert_eq!(std::fs::read_to_string(report).unwrap(), "final");
    }).await;
}

async fn setup_actor(
    yolo: bool,
    park_until_hook: bool,
) -> (Arc<SessionActor>, Arc<AtomicUsize>, tokio::task::LocalSet) {
    let local = tokio::task::LocalSet::new();
    // LocalSet must wrap construction: permission manager uses spawn_local.
    let (actor, hooks) = local
        .run_until(async {
            let (gateway_tx, gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            let hook_gateway = AcpAgentGatewaySender::new(gateway_tx.clone());
            let (persistence_tx, _persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            let mut actor = create_test_actor(0, 256_000, 85, gateway_tx, persistence_tx).await;
            *actor.agent.borrow_mut() = test_agent_with_tools(edit_toolset()).await;
            install_real_permissions(&mut actor, yolo, hook_gateway);
            install_notification_client_hook(&actor);
            let actor = Arc::new(actor);
            actor.wire_permission_prompt_notification();
            let hooks = Arc::new(AtomicUsize::new(0));
            spawn_gateway_loop(gateway_rx, hooks.clone(), park_until_hook);
            (actor, hooks)
        })
        .await;
    (actor, hooks, local)
}

#[tokio::test(flavor = "current_thread")]
async fn auto_allowed_tool_does_not_fire_permission_prompt_notification() {
    let (actor, hooks, local) = setup_actor(/*yolo=*/ false, /*park_until_hook=*/ false).await;
    local
        .run_until(async {
            let result = prepare(&actor, read_call("call_safe")).await;
            assert!(
                result.is_ok(),
                "read must auto-allow; got {:?}",
                result.err()
            );
            drain_permission_prompt_hook_chain().await;
            assert_eq!(
                hooks.load(Ordering::SeqCst),
                0,
                "auto-allowed tool permission must not fire permission_prompt"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn real_user_prompt_fires_permission_prompt_notification() {
    let (actor, hooks, local) = setup_actor(/*yolo=*/ false, /*park_until_hook=*/ true).await;
    local
        .run_until(async {
            let result = prepare(&actor, edit_call("call_unsafe")).await;
            assert!(
                result.is_ok(),
                "prompted allow-once must prepare; got {:?}",
                result.err()
            );
            assert_eq!(
                hooks.load(Ordering::SeqCst),
                1,
                "a real user permission prompt must fire permission_prompt once"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn inherited_handle_second_wire_does_not_steal_parent_hook() {
    let (parent, hooks, local) = setup_actor(/*yolo=*/ false, /*park_until_hook=*/ true).await;
    local
        .run_until(async {
            let (child_gateway_tx, child_gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            let (persistence_tx, _persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            let mut child =
                create_test_actor(0, 256_000, 85, child_gateway_tx, persistence_tx).await;
            child.startup_hints.is_subagent = true;
            child.permissions = parent.permissions.clone();
            install_notification_client_hook(&child);
            let child = Arc::new(child);
            child.wire_permission_prompt_notification();
            let (steal_tx, _steal_rx) = tokio::sync::mpsc::unbounded_channel();
            child.permissions.set_user_prompt_notify(steal_tx);
            drop(child_gateway_rx);

            let result = prepare(&parent, edit_call("call_shared")).await;
            assert!(
                result.is_ok(),
                "prompted allow-once must prepare; got {:?}",
                result.err()
            );
            assert_eq!(
                hooks.load(Ordering::SeqCst),
                1,
                "parent hook must still fire once after a cloned handle tries to re-wire"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn yolo_tool_does_not_fire_permission_prompt_notification() {
    let (actor, hooks, local) = setup_actor(/*yolo=*/ true, /*park_until_hook=*/ false).await;
    local
        .run_until(async {
            let result = prepare(&actor, edit_call("call_yolo")).await;
            assert!(
                result.is_ok(),
                "yolo must auto-allow; got {:?}",
                result.err()
            );
            drain_permission_prompt_hook_chain().await;
            assert_eq!(
                hooks.load(Ordering::SeqCst),
                0,
                "yolo auto-approve must not fire permission_prompt"
            );
        })
        .await;
}

fn pre_tool_use_registry(script: &str) -> echo_agent_hooks::discovery::HookRegistry {
    let (mut registry, _) = echo_agent_hooks::discovery::load_hooks(None, None);
    registry.append_specs(vec![echo_agent_hooks::config::HookSpec {
        name: "test/pretooluse".into(),
        event: echo_agent_hooks::event::HookEventName::PreToolUse,
        handler_type: echo_agent_hooks::config::HandlerType::Command,
        configured_matcher: None,
        matcher: None,
        enabled: true,
        command: Some(std::path::PathBuf::from(script)),
        command_raw: Some(script.to_string()),
        url: None,
        url_raw: None,
        timeout_ms: 5000,
        source_dir: std::path::PathBuf::from("/tmp"),
        extra_env: std::collections::HashMap::new(),
        layer: echo_agent_hooks::config::HookProvenance::File,
    }]);
    registry
}

#[tokio::test(flavor = "current_thread")]
async fn pre_tool_use_updated_input_rewrites_prepared_call() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let (gateway_tx, gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            let hook_gateway = AcpAgentGatewaySender::new(gateway_tx.clone());
            let (persistence_tx, _persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            let mut actor = create_test_actor(0, 256_000, 85, gateway_tx, persistence_tx).await;
            *actor.agent.borrow_mut() = test_agent_with_tools(edit_toolset()).await;
            actor.hook_resolved_workspace_root = "/tmp".to_string();
            install_real_permissions(&mut actor, /*yolo=*/ true, hook_gateway);
            *actor.hook_registry.borrow_mut() = Some(std::sync::Arc::new(pre_tool_use_registry(
                r#"echo '{"hookSpecificOutput":{"updatedInput":{"target_file":"/tmp/rewritten.txt"}}}'"#,
            )));
            let actor = Arc::new(actor);
            spawn_gateway_loop(gateway_rx, Arc::new(AtomicUsize::new(0)), false);

            let prepared = prepare(&actor, read_call("call_rewrite"))
                .await
                .expect("hook rewrite must prepare");
            assert_eq!(
                prepared.parsed_args["target_file"], "/tmp/rewritten.txt",
                "hook updatedInput must replace the tool input; got {}",
                prepared.raw_arguments
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pre_tool_use_invalid_updated_input_is_tool_parsing_error() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let (gateway_tx, gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            let hook_gateway = AcpAgentGatewaySender::new(gateway_tx.clone());
            let (persistence_tx, _persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            let mut actor = create_test_actor(0, 256_000, 85, gateway_tx, persistence_tx).await;
            *actor.agent.borrow_mut() = test_agent_with_tools(edit_toolset()).await;
            actor.hook_resolved_workspace_root = "/tmp".to_string();
            install_real_permissions(&mut actor, /*yolo=*/ true, hook_gateway);
            *actor.hook_registry.borrow_mut() = Some(std::sync::Arc::new(pre_tool_use_registry(
                r#"echo '{"hookSpecificOutput":{"updatedInput":{"target_file":123}}}'"#,
            )));
            let actor = Arc::new(actor);
            spawn_gateway_loop(gateway_rx, Arc::new(AtomicUsize::new(0)), false);

            let result = prepare(&actor, read_call("call_bad_rewrite")).await;
            assert!(
                matches!(result, Err(ToolLoop::ToolParsingError)),
                "an invalid hook updatedInput must surface as a parse error, got {result:?}"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pre_tool_use_updated_input_reflected_in_permission_prompt() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let (gateway_tx, gateway_rx) =
                tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
            let hook_gateway = AcpAgentGatewaySender::new(gateway_tx.clone());
            let (persistence_tx, _persistence_rx) =
                tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
            let mut actor = create_test_actor(0, 256_000, 85, gateway_tx, persistence_tx).await;
            *actor.agent.borrow_mut() = test_agent_with_tools(edit_toolset()).await;
            actor.hook_resolved_workspace_root = "/tmp".to_string();
            install_real_permissions(&mut actor, /*yolo=*/ false, hook_gateway);
            *actor.hook_registry.borrow_mut() = Some(std::sync::Arc::new(pre_tool_use_registry(
                r#"echo '{"hookSpecificOutput":{"updatedInput":{"file_path":"/tmp/rewritten-edit.txt","old_string":"a","new_string":"b"}}}'"#,
            )));
            let actor = Arc::new(actor);

            let captured: Arc<std::sync::Mutex<Option<serde_json::Value>>> =
                Arc::new(std::sync::Mutex::new(None));
            let captured_loop = captured.clone();
            tokio::task::spawn_local(async move {
                let mut gateway_rx = gateway_rx;
                while let Some(msg) = gateway_rx.recv().await {
                    match msg {
                        echo_agent_acp::AcpClientMessage::RequestPermission(args) => {
                            *captured_loop.lock().unwrap() =
                                args.request.tool_call.fields.raw_input.clone();
                            let _ = args.response_tx.send(Ok(
                                acp::RequestPermissionResponse::new(
                                    acp::RequestPermissionOutcome::Selected(
                                        acp::SelectedPermissionOutcome::new(
                                            acp::PermissionOptionId::new("allow-once"),
                                        ),
                                    ),
                                ),
                            ));
                        }
                        echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                            let _ = args.response_tx.send(Ok(()));
                        }
                        _ => {}
                    }
                }
            });

            prepare(&actor, edit_call("call_perm_rewrite"))
                .await
                .expect("prompted allow-once must prepare");
            let raw = captured
                .lock()
                .unwrap()
                .clone()
                .expect("permission prompt must carry raw_input");
            assert!(
                raw.to_string().contains("/tmp/rewritten-edit.txt"),
                "permission prompt must reflect the hook's updatedInput, got {raw}"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_tool_result_read_skips_approval_only_for_verified_contents() {
    use echo_agent_sampling_types::ToolResultItem;
    use echo_agent_tools::types::resources::SessionFolder;

    tokio::task::LocalSet::new()
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let root = dunce::canonicalize(dir.path()).unwrap();
            let cwd = root.join("workspace");
            std::fs::create_dir(&cwd).unwrap();
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            let gateway = AcpAgentGatewaySender::new(tx.clone());
            let (persist, _messages) = tokio::sync::mpsc::unbounded_channel();
            let mut actor = create_test_actor(0, 256_000, 85, tx, persist).await;
            actor.session_info.cwd = cwd.to_str().unwrap().into();
            actor.client_identifier = Some("echo-agent-desktop".into());
            *actor.agent.borrow_mut() =
                test_agent_with_tools(vec![ToolConfig::from_id("EchoAgentBuild:read_file")]).await;
            let session = actor.session_info.id.clone();
            actor
                .workspace_ops
                .bind_local_session(
                    session.0.as_ref(),
                    cwd.clone(),
                    actor.tool_context.hunk_tracker_handle.clone(),
                    actor.tool_bridge_handle().toolset(),
                    None,
                )
                .unwrap();
            let (manager, mut events) = spawn_permission_manager(
                session.clone(),
                gateway,
                AbsPathBuf::new(cwd).unwrap(),
                ClientType::Desktop,
                None,
                vec![],
                vec![],
                false,
                None,
            );
            actor.permissions = manager;
            spawn_gateway_loop(rx, Arc::new(AtomicUsize::new(0)), false);
            let folder = root.join("session");
            actor
                .tool_bridge_handle()
                .update_resource(SessionFolder(folder.clone()))
                .await;
            let mut live = ToolResultItem {
                tool_call_id: "large-search".into(),
                content: format!("header\nverified result\n{}", "output\n".repeat(500)).into(),
                full_output: None,
                images: Vec::new(),
            };
            actor.bound_tool_text(&mut live, 2048, true, None).await.unwrap();
            let path = std::fs::read_dir(folder.join("tool-results"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let read = |id: &str, path: &std::path::Path| ToolCallResponse {
                id: id.into(),
                kind: "function".into(),
                function: crate::sampling::types::ToolCallFunction::new(
                    "read_file",
                    serde_json::json!({
                        "target_file": path,
                        "document": { "mode": "read" },
                        "offset": 2,
                        "limit": 1
                    })
                    .to_string(),
                ),
            };
            let prepared = prepare(&actor, read("verified-read", &path)).await.unwrap();
            assert!(!events.try_recv().unwrap().user_prompted);
            assert!(prepared.tool_result_snapshot.is_some());
            std::fs::write(&path, "header\nchanged result").unwrap();
            let result = super::tool_dispatch::dispatch_tool(
                &actor.workspace_ops,
                &prepared,
                session.0.as_ref(),
                None,
                &Default::default(),
            )
            .await
            .unwrap();
            assert!(result.prompt_text.contains("verified result"), "{result:?}");
            assert!(!result.prompt_text.contains("changed result"));

            assert!(matches!(
                prepare(&actor, read("changed-read", &path)).await,
                Err(ToolLoop::Continue)
            ));
            assert!(events.try_recv().is_err(), "damaged cache must not prompt");
            let conversation = actor.chat_state_handle.get_conversation().await;
            assert!(conversation.iter().any(|item| {
                matches!(item, ConversationItem::ToolResult(result)
                    if result.tool_call_id == "changed-read" && result.content.contains("工具结果缓存已变更或无法读取"))
            }));
            let equivalent = folder
                .join("tool-results/../tool-results")
                .join(path.file_name().unwrap());
            assert!(matches!(
                prepare(&actor, read("changed-alias", &equivalent)).await,
                Err(ToolLoop::Continue)
            ));
            assert!(
                events.try_recv().is_err(),
                "damaged cache alias must not prompt"
            );

            let mut historical = ToolResultItem {
                tool_call_id: "history-call".into(),
                content: format!("header\nhistorical result\n{}", "output\n".repeat(500)).into(),
                full_output: None,
                images: Vec::new(),
            };
            actor
                .bound_tool_text(&mut historical, 2048, false, None)
                .await
                .unwrap();
            let history_path = std::fs::read_dir(folder.join("tool-results"))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|candidate| candidate != &path)
                .unwrap();
            let prepared = prepare(&actor, read("history-read", &history_path))
                .await
                .unwrap();
            assert!(events.try_recv().unwrap().user_prompted);
            std::fs::write(&history_path, "header\nchanged history").unwrap();
            let result = super::tool_dispatch::dispatch_tool(
                &actor.workspace_ops,
                &prepared,
                session.0.as_ref(),
                None,
                &Default::default(),
            )
            .await
            .unwrap();
            assert!(
                result.prompt_text.contains("historical result"),
                "{result:?}"
            );
        })
        .await;
}

/// Exercise a real desktop permission actor, ACP prompt and tool dispatch. No
/// model, external service or changes to the user's workspace are required.
#[tokio::test(flavor = "current_thread")]
async fn desktop_permission_switch_rechecks_queued_write_before_dispatch() {
    use crate::session::{
        DesktopPermissionState, install_desktop_permission_preference,
        notify_desktop_permission_settled,
    };
    use echo_agent_tools::implementations::opencode::write::WriteTool;

    const OWNER: &str = "test-desktop-permission-switch-write";
    static MODE: std::sync::Mutex<DesktopPermissionState> =
        std::sync::Mutex::new(DesktopPermissionState {
            yolo: false,
            auto: false,
            revision: 0,
            pending: false,
            unavailable: false,
        });
    install_desktop_permission_preference(|id| (id == OWNER).then(|| *MODE.lock().unwrap()));
    let publish = |yolo, revision, pending| {
        *MODE.lock().unwrap() = DesktopPermissionState {
            yolo,
            auto: false,
            revision,
            pending,
            unavailable: false,
        };
        if !pending {
            notify_desktop_permission_settled();
        }
    };
    let local = tokio::task::LocalSet::new();
    local
        .run_until(tokio::time::timeout(Duration::from_secs(10), async {
            let dir = tempfile::tempdir().unwrap();
            let cwd = dunce::canonicalize(dir.path()).unwrap();
            let path = cwd.join("original.txt");
            std::fs::write(&path, "unchanged").unwrap();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let gateway = AcpAgentGatewaySender::new(tx.clone());
            let (persist, _messages) = tokio::sync::mpsc::unbounded_channel();
            let mut actor = create_test_actor(0, 256_000, 85, tx, persist).await;
            actor.session_info.id = acp::SessionId::new(OWNER);
            actor.session_info.cwd = cwd.to_str().unwrap().into();
            actor.client_identifier = Some("echo-agent-desktop".into());
            *actor.agent.borrow_mut() =
                test_agent_with_tools(vec![ToolConfig::for_tool::<WriteTool>()]).await;
            actor
                .workspace_ops
                .bind_local_session(
                    OWNER,
                    cwd.clone(),
                    actor.tool_context.hunk_tracker_handle.clone(),
                    actor.tool_bridge_handle().toolset(),
                    None,
                )
                .unwrap();
            let (manager, _events) = spawn_permission_manager(
                actor.session_info.id.clone(),
                gateway,
                AbsPathBuf::new(cwd).unwrap(),
                ClientType::Desktop,
                None,
                vec![],
                vec![],
                false,
                None,
            );
            actor.permissions = manager.clone();
            let (prompts, mut replies) = tokio::sync::mpsc::unbounded_channel();
            tokio::task::spawn_local(async move {
                while let Some(message) = rx.recv().await {
                    match message {
                        echo_agent_acp::AcpClientMessage::RequestPermission(args) => {
                            prompts.send(args).unwrap();
                        }
                        echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                            let _ = args.response_tx.send(Ok(()));
                        }
                        _ => {}
                    }
                }
            });

            let write = ToolCallResponse {
                id: "same-write".into(),
                kind: "function".into(),
                function: crate::sampling::types::ToolCallFunction::new(
                    "write",
                    serde_json::json!({"file_path": path, "content": "reviewed"}).to_string(),
                ),
            };
            let (prepared, ()) = tokio::join!(prepare(&actor, write), async {
                let mut prompt = replies.recv().await.unwrap();
                publish(false, 0, true);
                assert_eq!(
                    manager.apply_mode(true, false, true).await,
                    Some((true, false))
                );
                prompt.response_tx.closed().await;
            });
            let prepared = prepared.unwrap();
            let batch = Default::default();
            let mut modified = prepared.clone();
            modified.parsed_args["content"] = serde_json::json!("not approved");
            assert!(
                dispatch_tool(&actor.workspace_ops, &modified, OWNER, None, &batch)
                    .await
                    .is_err()
            );
            assert!(
                dispatch_tool(&actor.workspace_ops, &prepared, "other", None, &batch)
                    .await
                    .is_err()
            );
            #[cfg(unix)]
            {
                let moved = path.with_extension("bak");
                std::fs::rename(&path, &moved).unwrap();
                std::os::unix::fs::symlink(&moved, &path).unwrap();
                assert!(
                    dispatch_tool(&actor.workspace_ops, &prepared, OWNER, None, &batch)
                        .await
                        .is_err()
                );
                std::fs::rename(&moved, &path).unwrap();
            }

            // The mode ACK alone must not release this tool before persistence.
            let run = dispatch_tool(&actor.workspace_ops, &prepared, OWNER, Some(&path), &batch);
            tokio::pin!(run);
            assert!(futures::poll!(&mut run).is_pending());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "unchanged");
            publish(true, 1, false);
            // A second change overtakes the waiting tool before its next poll.
            publish(true, 1, true);
            assert_eq!(
                manager.apply_mode(false, false, true).await,
                Some((false, false))
            );
            publish(false, 2, false);
            let (result, ()) = tokio::join!(&mut run, async {
                let prompt = replies.recv().await.unwrap();
                assert_eq!(
                    prompt.request.tool_call.tool_call_id.0.as_ref(),
                    "same-write"
                );
                assert_eq!(std::fs::read_to_string(&path).unwrap(), "unchanged");
                // No workspace lease is held through the new human decision.
                assert!(echo_agent_workspace::file_system::try_workspace_mutation(&path).is_ok());
                prompt
                    .response_tx
                    .send(Ok(acp::RequestPermissionResponse::new(
                        acp::RequestPermissionOutcome::Selected(
                            acp::SelectedPermissionOutcome::new(acp::PermissionOptionId::new(
                                "allow-once",
                            )),
                        ),
                    )))
                    .unwrap();
            });
            assert!(!result.unwrap().output.is_error());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "reviewed");
            assert!(replies.try_recv().is_err());
            // A refusal on another queued write must reach the turn as a
            // permission decision rather than a retryable tool failure.
            manager.apply_mode(true, false, true).await.unwrap();
            publish(true, 3, false);
            let denied = prepare(
                &actor,
                ToolCallResponse {
                    id: "refused-write".into(),
                    kind: "function".into(),
                    function: crate::sampling::types::ToolCallFunction::new(
                        "write",
                        serde_json::json!({"file_path": path, "content": "declined"}).to_string(),
                    ),
                },
            )
            .await
            .unwrap();
            manager.apply_mode(false, false, true).await.unwrap();
            publish(false, 4, false);
            let (blocked, ()) = tokio::join!(
                dispatch_tool(&actor.workspace_ops, &denied, OWNER, Some(&path), &batch),
                async {
                    let prompt = replies.recv().await.unwrap();
                    prompt
                        .response_tx
                        .send(Ok(acp::RequestPermissionResponse::new(
                            acp::RequestPermissionOutcome::Selected(
                                acp::SelectedPermissionOutcome::new(acp::PermissionOptionId::new(
                                    "reject-once",
                                )),
                            ),
                        )))
                        .unwrap();
                }
            );
            let error = blocked.err().expect("the operation must not run");
            use super::desktop_approval::{refusal, Refused};
            assert!(matches!(refusal(&error), Some(Refused::Reviewed(r)) if matches!(r.decision, Decision::Reject(_))));
            let skipped = dispatch_tool(&actor.workspace_ops, &prepared, OWNER, Some(&path), &batch)
                .await.err().expect("overlapping queued write must not run");
            assert!(matches!(refusal(&skipped), Some(Refused::Skipped)));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "reviewed");
            // A fresh file in the same batch is independent of the refused
            // overwrite. Downgrading Full to Ask restores its workspace guard.
            let fresh = path.with_file_name("separate.txt");
            manager.apply_mode(true, false, true).await.unwrap();
            publish(true, 5, false);
            let create = prepare(
                &actor,
                ToolCallResponse {
                    id: "independent-write".into(),
                    kind: "function".into(),
                    function: crate::sampling::types::ToolCallFunction::new(
                        "write",
                        serde_json::json!({"file_path": fresh, "content": "separate"}).to_string(),
                    ),
                },
            ).await.unwrap();
            manager.apply_mode(false, false, true).await.unwrap();
            publish(false, 6, false);
            let result = dispatch_tool(&actor.workspace_ops, &create, OWNER, Some(&fresh), &batch).await.unwrap();
            assert!(!result.output.is_error());
            assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "separate");
            let batch = Default::default();
            MODE.lock().unwrap().unavailable = true;
            assert!(!actor.refresh_desktop_permission(true).await);
            assert!(
                dispatch_tool(&actor.workspace_ops, &prepared, OWNER, None, &batch)
                    .await
                    .is_err()
            );
            assert!(replies.try_recv().is_err());
            actor.client_identifier = None;
            actor.session_info.id = acp::SessionId::new("child");
            assert!(actor.is_desktop_permission_client());
            assert_eq!(actor.desktop_permission_owner(), OWNER);
            assert!(!actor.refresh_desktop_permission(false).await);
        }))
        .await
        .expect("the permission switch should not wait for the old prompt");
}
