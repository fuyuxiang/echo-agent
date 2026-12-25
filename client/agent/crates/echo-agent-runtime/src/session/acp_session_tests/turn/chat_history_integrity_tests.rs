//! Chat-history integrity across mid-turn user-message injection.
//!
//! A `push_user_message` (system reminder, interjection, etc.) while an
//! assistant `tool_use` is committed but unanswered makes integrity repair
//! fabricate a `"cancelled by the user"` `tool_result`. If the tool then
//! runs and appends its real result, the conversation has **two**
//! `tool_result`s for one `tool_use_id`. Providers reject that shape with
//! HTTP 400 on every subsequent request — a permanently bricked session
//! with no in-band recovery.
//!
//! The concrete injector that first hit this was the action-stationarity
//! nudge (consecutive identical tool calls). The invariant is broader:
//! **no mid-turn user injection may leave duplicate results for one id.**
//! The nudge is only the driver that reaches the vulnerable window.
//!
//! This is intentionally *not* a unit test of `IdenticalToolCallRun`'s latch
//! (see `identical_tool_call_run_tests` in `turn.rs`). It drives a real
//! turn loop against a scripted model so a reordering that pushes the
//! reminder between `record_assistant_response` and `execute_tool_calls`
//! fails here.

use super::support::*;
use super::*;
use echo_agent_test_support::sse::{
    responses_api_reasoning_then_tool_call_events, responses_api_script_exact,
};
use echo_agent_test_support::{MockInferenceServer, ScriptedResponse};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

/// Derived from the harness's own thresholds so retuning them retunes this suite instead
/// of breaking it. The scripted tool is `todo_write`, which is in the
/// problematically-repeating tier, so this tracks that tier's constants. Script two more
/// calls than the hard stop allows, so the run always ends because the harness stopped it
/// rather than because the script ran dry.
const SCRIPTED_IDENTICAL_CALLS: usize =
    super::turn::MAX_CONSECUTIVE_IDENTICAL_PROBLEMATIC_TOOL_CALLS as usize + 2;
/// A run only reaches the injection window under test once the nudge fires.
const MIN_EXECUTED_IDENTICAL_CALLS: usize =
    super::turn::NUDGE_AFTER_IDENTICAL_PROBLEMATIC_TOOL_CALLS as usize;

const TODO_ARGS: &str = r#"{"todos":[{"id":"t1","content":"poll","status":"completed"}]}"#;

const CANCEL_MARKER: &str = "cancelled by the user";

/// Distinctive fragment of the action-stationarity reminder. Present in both
/// the rendered template and the unrendered fallback string.
const STATIONARITY_NUDGE_MARKER: &str = "stuck in a polling loop";

fn tool_call_sse(call_id: &str) -> ScriptedResponse {
    ScriptedResponse::sse(responses_api_reasoning_then_tool_call_events(
        "poll",
        call_id,
        "todo_write",
        TODO_ARGS,
        "test",
    ))
}

fn drain_gateway(mut rx: tokio::sync::mpsc::UnboundedReceiver<echo_agent_acp::AcpClientMessage>) {
    tokio::task::spawn_local(async move {
        while let Some(msg) = rx.recv().await {
            if let echo_agent_acp::AcpClientMessage::SessionNotification(args) = msg {
                let _ = args.response_tx.send(Ok(()));
            }
        }
    });
}

fn drain_persistence(mut rx: tokio::sync::mpsc::UnboundedReceiver<PersistenceMsg>) {
    tokio::task::spawn_local(async move {
        while let Some(msg) = rx.recv().await {
            if let PersistenceMsg::FlushAndAck { respond_to } = msg {
                let _ = respond_to.send(Ok(()));
            }
        }
    });
}

/// Group `ToolResult` bodies by `tool_call_id` across the whole conversation
/// (not just the contiguous run after an assistant message). Provider validation
/// is global; a user row between two results for the same id still 400s.
fn tool_results_by_call_id(conv: &[ConversationItem]) -> HashMap<String, Vec<String>> {
    let mut by_id: HashMap<String, Vec<String>> = HashMap::new();
    for item in conv {
        if let ConversationItem::ToolResult(tr) = item {
            by_id
                .entry(tr.tool_call_id.clone())
                .or_default()
                .push(item.text_content());
        }
    }
    by_id
}

async fn desktop_actor(
    server: &MockInferenceServer,
    existing_system_prompt: &str,
) -> (
    Arc<SessionActor>,
    tokio::sync::mpsc::UnboundedReceiver<SessionEvent>,
) {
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

    let (gateway_tx, gateway_rx) =
        tokio::sync::mpsc::unbounded_channel::<echo_agent_acp::AcpClientMessage>();
    drain_gateway(gateway_rx);
    let (persistence_tx, persistence_rx) = tokio::sync::mpsc::unbounded_channel::<PersistenceMsg>();
    drain_persistence(persistence_rx);

    let (mut actor, events) =
        create_test_actor_ex(0, 256_000, 85, gateway_tx, persistence_tx).await;
    actor.sampler_handle = sampler_handle;
    actor.client_identifier = Some("echo-agent-desktop".to_string());
    *actor.agent.borrow_mut() = test_echo_agent_build_agent_with_todo().await;
    assert_eq!(
        actor
            .chat_state_handle
            .replace_system_head(existing_system_prompt)
            .await,
        Some(true)
    );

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

    (actor, events)
}

/// Mid-turn system reminder (stationarity nudge after 8 identical tool calls)
/// must not fabricate a phantom cancel that duplicates a live tool's result.
///
/// Pre-fix this failed: the nudge was pushed after the assistant `tool_use`
/// was committed and before `execute_tool_calls`, so integrity repair wrote
/// a cancel result and the real result landed beside it under the same id.
#[tokio::test(flavor = "current_thread")]
async fn mid_turn_user_injection_must_not_duplicate_tool_results_for_one_tool_use_id() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let server = MockInferenceServer::start().await.expect("mock inference server");
            for i in 1..=SCRIPTED_IDENTICAL_CALLS {
                server.enqueue_response(
                    "/v1/responses",
                    tool_call_sse(&format!("stat-call-{i}")),
                );
            }
            server.enqueue_response(
                "/v1/responses",
                ScriptedResponse::sse(responses_api_script_exact("done", "test")),
            );

            let existing_system_prompt = "Existing desktop session instructions.";
            let (actor, _) = desktop_actor(&server, existing_system_prompt).await;

            let prompt_blocks = vec![acp::ContentBlock::Text(acp::TextContent::new(
                "keep polling the same todo".to_string(),
            ))];
            let outcome = tokio::time::timeout(
                Duration::from_secs(60),
                actor.handle_prompt(
                    "chat-history-integrity",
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
            .expect("turn must finish within timeout");
            assert!(
                outcome.is_ok(),
                "turn must not error: {outcome:?}"
            );

            let conv = actor.chat_state_handle.get_conversation().await;
            assert_eq!(conv[0].text_content(), existing_system_prompt);
            let requests: Vec<_> = server
                .requests()
                .into_iter()
                .filter(|request| request.header("x-echo-agent-turn-idx").is_some())
                .map(|request| request.body.expect("turn request body"))
                .collect();
            assert!(
                requests.len() > 1,
                "expected requests before and after tool calls"
            );
            for request in &requests {
                let system = &request["input"][0];
                assert_eq!(system["role"], "system");
                let prompt = system["content"].as_str().expect("system prompt content");
                assert!(prompt.starts_with(existing_system_prompt));
                assert!(prompt.contains("response language explicitly requested by the user"));
                assert!(prompt.contains("match the language of the user's current request"));
            }
            let by_id = tool_results_by_call_id(&conv);

            assert!(
                by_id.len() >= MIN_EXECUTED_IDENTICAL_CALLS,
                "expected at least {MIN_EXECUTED_IDENTICAL_CALLS} executed tool calls so the \
                 identical-call run trips the nudge; got {} distinct tool_call_ids. \
                 conversation={conv:#?}",
                by_id.len()
            );

            // Fewer executed than scripted proves the harness stopped the run at the
            // tight tier's limit, i.e. `todo_write` resolved to a problematically
            // repeating kind rather than falling through to the looser thresholds.
            assert!(
                by_id.len() <= super::turn::MAX_CONSECUTIVE_IDENTICAL_PROBLEMATIC_TOOL_CALLS
                    as usize,
                "`todo_write` must be classified in the problematically-repeating tier, so \
                 the run stops at its hard limit; executed {} of {SCRIPTED_IDENTICAL_CALLS} \
                 scripted calls",
                by_id.len()
            );

            for (tool_call_id, results) in &by_id {
                let synthetic = |r: &String| r.contains(CANCEL_MARKER) || r.contains("outcome is unknown");
                let has_cancel = results.iter().any(synthetic);
                let has_real = results.iter().any(|r| !synthetic(r));
                assert!(
                    !(has_cancel && has_real),
                    "tool_use_id `{tool_call_id}` has both a fabricated `{CANCEL_MARKER}` \
                     tool_result and a real execution result. The tool ran; integrity repair \
                     must not claim it was cancelled. A mid-turn user message was pushed while \
                     the tool_use was unanswered. results={results:?}"
                );
                assert_eq!(
                    results.len(),
                    1,
                    "tool_use_id `{tool_call_id}` has {} tool_results. \
                     Duplicate tool_results for one tool_use_id brick the session: the \
                     Anthropic Messages API (and siblings) reject the history with HTTP 400 \
                     on every subsequent request, and there is no in-band recovery. \
                     Mid-turn user messages (nudges, reminders, interjections) must not be \
                     pushed while a tool_use is unanswered — integrity repair fabricates a \
                     cancel result, then the live tool appends a second result. results={results:?}",
                    results.len()
                );
            }

            assert!(
                conv.iter()
                    .any(|item| item.text_content().contains(STATIONARITY_NUDGE_MARKER)),
                "action-stationarity nudge must still be delivered after the identical-call \
                 run; deleting the nudge is not a valid fix for chat-history corruption. \
                 conversation={conv:#?}"
            );
        })
        .await;
}

/// The ordinary chat path must finish after one response even when a future
/// filename or a business term is present. Strict JSON repairs are text only.
#[tokio::test(flavor = "current_thread")]
async fn desktop_text_is_streamed_once_and_json_repairs_never_repeat_tools() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let server = MockInferenceServer::start().await.unwrap();
            let (actor, mut events) = desktop_actor(&server, "Desktop test").await;
            let answer = "先核对口径，等你确认再创建文件。";
            let invalid = "invalid-json-draft";
            let valid = r#"{"status":"pending"}"#;
            let explain = "这是对输出格式的说明。";
            let rows = "{\"id\":1}\n{\"id\":2}";
            for response in [answer, explain, rows, invalid, valid, invalid, invalid, invalid, invalid, "普通回答"] {
                server.enqueue_response(
                    "/v1/responses",
                    ScriptedResponse::sse(responses_api_script_exact(response, "test")),
                );
            }
            for (id, prompt, expected) in [
                (
                    "chat-plan",
                    "生成报告.docx和汇总.xlsx，涉及增长、预算和缓冲。先给方案，等我确认再执行。",
                    1,
                ),
                ("chat-explain","仅输出JSON是什么意思？不要读全文，只给我处理思路",2),
                ("chat-jsonl","只返回JSONL，每行一条记录",3),
                ("chat-json", "说明当前状态", 5),
                ("json-exhausted", "再次说明状态", 9),
                ("ordinary", "查找工作区「报价」", 10),
            ] {
                let mut block = acp::TextContent::new(prompt.to_string());
                let mut meta = acp::Meta::new();
                meta.insert("echoDesktopTask".into(), serde_json::json!(true));
                meta.insert("displayText".into(), serde_json::json!(prompt));
                if matches!(id, "chat-explain" | "ordinary") {
                    meta.insert("echoAgentAttachments".into(),serde_json::json!(["unread.xlsx"]));
                }
                block.meta = Some(meta);
                let schema = matches!(id, "chat-json" | "json-exhausted").then(|| serde_json::json!({"type":"object","required":["status"],"properties":{"status":{"type":"string"}}}));
                tokio::time::timeout(
                    Duration::from_secs(60),
                    actor.handle_prompt(
                        id,
                        vec![acp::ContentBlock::Text(block)],
                        PromptMode::Agent,
                        None,
                        None,
                        None,
                        None,
                        true,
                        false,
                        schema,
                        None,
                        None,
                    ),
                )
                .await
                .expect("prompt timeout")
                .expect("desktop prompt failed");
                let requests = server
                    .requests()
                    .into_iter()
                    .filter(|r| r.header("x-echo-agent-turn-idx").is_some())
                    .collect::<Vec<_>>();
                assert_eq!(requests.len(), expected);
                if id == "ordinary" {
                    let body = requests.last().unwrap().body.as_ref().unwrap().to_string();
                    assert!(!body.contains("Correct the final output"));
                    assert!(!body.contains(invalid));
                    assert_eq!(body.matches("Neither filenames nor plans").count(), 1);
                }
                if id == "chat-json" {
                    let repair = requests.last().unwrap().body.as_ref().unwrap();
                    assert!(repair["tools"].as_array().is_none_or(|tools| tools.iter().all(|t|t["name"] == "StructuredOutput")));
                }
            }
            // send_update enqueues chunks for the replay buffer. The unit test
            // has no gateway forwarder, so observe that queue directly.
            let mut streamed = String::new();
            let mut indexed = String::new();
            while let Ok(event) = events.try_recv() {
                if let SessionEvent::Notification(SessionNotification::Acp(n)) = event
                    && let acp::SessionUpdate::AgentMessageChunk(chunk) = &n.update
                    && let acp::ContentBlock::Text(text) = &chunk.content
                {
                    streamed.push_str(&text.text);
                    if n.meta
                        .as_ref()
                        .is_some_and(|meta| meta.contains_key("chunkId"))
                    {
                        indexed.push_str(&text.text);
                    }
                }
            }
            assert_eq!(indexed, format!("{answer}{explain}{rows}普通回答"), "only ordinary prose should stream");
            assert_eq!(streamed.matches(answer).count(), 1, "{streamed}");
            assert_eq!(streamed.matches(valid).count(), 1, "{streamed}");
            assert!(!streamed.contains(invalid));
            let history = actor.chat_state_handle.get_conversation().await;
            let texts = history.iter().map(|i| i.text_content()).collect::<Vec<_>>();
            assert_eq!(
                texts.iter().filter(|text| text.as_str() == answer).count(),
                1
            );
            assert_eq!(
                texts.iter().filter(|text| text.as_str() == valid).count(),
                1
            );
            assert!(texts.iter().all(|text| !text.contains(invalid)));
            assert!(texts.iter().all(|text| !text.contains("Correct the final output") && !text.contains("Neither filenames nor plans")));

        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn missing_active_outputs_get_one_correction_and_one_disclosure() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let server = MockInferenceServer::start().await.unwrap();
            let (actor, mut events) = desktop_actor(&server, "Desktop test").await;
            let mut args: serde_json::Value = serde_json::from_str(TODO_ARGS).unwrap();
            args["expectedOutputs"] = serde_json::json!(["report.docx", "summary.xlsx"]);
            for (status, answer) in [("pending", "已登记。"), ("completed", "已生成。")] {
                args["todos"][0]["status"] = serde_json::json!(status);
                server.enqueue_response(
                    "/v1/responses",
                    ScriptedResponse::sse(responses_api_reasoning_then_tool_call_events(
                        "plan",
                        status,
                        "todo_write",
                        &args.to_string(),
                        "test",
                    )),
                );
                server.enqueue_response(
                    "/v1/responses",
                    ScriptedResponse::sse(responses_api_script_exact(answer, "test")),
                );
            }
            server.enqueue_response(
                "/v1/responses",
                ScriptedResponse::sse(responses_api_script_exact("暂未生成。", "test")),
            );
            server.enqueue_response(
                "/v1/responses",
                ScriptedResponse::sse(responses_api_script_exact("请假邮件正文。", "test")),
            );
            let mut request_count = 0;
            for (id, prompt, expected_answer, expected_requests) in [
                ("pending", "仅登记待办", "已登记。", 2),
                ("export", "生成两份文件", "暂未生成。", 3),
                ("mail", "写请假邮件", "请假邮件正文。", 1),
            ] {
                let mut block = acp::TextContent::new(prompt.to_owned());
                let mut meta = acp::Meta::new();
                meta.insert("echoDesktopTask".into(), serde_json::json!(true));
                block.meta = Some(meta);
                tokio::time::timeout(
                    Duration::from_secs(60),
                    actor.handle_prompt(
                        id,
                        vec![acp::ContentBlock::Text(block)],
                        PromptMode::Agent,
                        None,
                        None,
                        None,
                        None,
                        true,
                        false,
                        None,
                        None,
                        None,
                    ),
                )
                .await
                .unwrap()
                .unwrap();
                let requests = server.requests();
                let inference_requests = requests
                    .iter()
                    .filter(|r| r.header("x-echo-agent-turn-idx").is_some())
                    .collect::<Vec<_>>();
                request_count += expected_requests;
                assert_eq!(inference_requests.len(), request_count, "{id}");
                if id == "export" {
                    let repair = inference_requests.last().unwrap().body.as_ref().unwrap();
                    assert!(repair.to_string().contains("以下声明的交付文件尚未找到或无法打开"));
                }
                let mut text = String::new();
                while let Ok(event) = events.try_recv() {
                    if let SessionEvent::Notification(SessionNotification::Acp(n)) = event
                        && let acp::SessionUpdate::AgentMessageChunk(chunk) = &n.update
                        && let acp::ContentBlock::Text(item) = &chunk.content
                    {
                        text.push_str(&item.text);
                    }
                }
                assert!(text.contains(expected_answer), "{id}: {text}");
                for path in ["report.docx", "summary.xlsx"] {
                    assert_eq!(
                        text.matches(path).count(),
                        usize::from(id == "export"),
                        "{text}"
                    );
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn oversized_tool_output_stops_on_storage_failure_even_with_recovery() {
    use echo_agent_core::config::{CompletionRequirement, RecoveryPolicy};
    use echo_agent_tools::implementations::echo_agent_build::todo::TodoWriteTool;
    use echo_agent_tools::registry::types::{ToolConfig, ToolServerConfig};
    use echo_agent_tools::types::resources::SessionFolder;

    tokio::task::LocalSet::new()
        .run_until(async {
            for blocked in [true, false] {
                let server = MockInferenceServer::start().await.unwrap();
                let (actor, mut events) = desktop_actor(&server, "Desktop test").await;
                let mut definition = echo_agent_core::AgentDefinition::default_echo_agent_build();
                definition.completion_requirement = Some(CompletionRequirement {
                    tool: "todo_write".into(),
                    reminder: "retry".into(),
                    recovery: Some(RecoveryPolicy {
                        max_retries: 1,
                        base_delay_ms: 0,
                        max_delay_ms: 0,
                    }),
                });
                let agent = test_agent_from_config(
                    ToolServerConfig {
                        tools: vec![ToolConfig::for_tool::<TodoWriteTool>()],
                        behavior_preset: None,
                    },
                    definition,
                    Arc::new(echo_agent_tools::computer::local::LocalTerminalBackend::new()),
                )
                .await;
                *actor.agent.borrow_mut() = agent;
                let dir = tempfile::tempdir().unwrap();
                let results = dir.path().join("tool-results");
                if blocked {
                    std::fs::write(&results, "not a directory").unwrap();
                }
                actor
                    .tool_bridge_handle()
                    .update_resource(SessionFolder(dir.path().to_owned()))
                    .await;
                let args = TODO_ARGS.replace("poll", &"x".repeat(26_000));
                server.enqueue_response(
                    "/v1/responses",
                    ScriptedResponse::sse(responses_api_reasoning_then_tool_call_events(
                        "write",
                        "long-call",
                        "todo_write",
                        &args,
                        "test",
                    )),
                );
                server.enqueue_response(
                    "/v1/responses",
                    ScriptedResponse::sse(responses_api_script_exact("done", "test")),
                );
                let outcome = tokio::time::timeout(
                    Duration::from_secs(30),
                    actor.handle_prompt(
                        "large-tool",
                        vec![acp::ContentBlock::Text(acp::TextContent::new(
                            "Update the todo list",
                        ))],
                        PromptMode::Agent,
                        None,
                        None,
                        None,
                        None,
                        true,
                        false,
                        None,
                        None,
                        None,
                    ),
                )
                .await
                .expect("turn timeout");
                let requests = server
                    .requests()
                    .into_iter()
                    .filter(|r| r.header("x-echo-agent-turn-idx").is_some())
                    .count();
                assert_eq!(requests, if blocked { 1 } else { 2 }, "{outcome:?}");
                let conv = actor.chat_state_handle.get_conversation().await;
                let by_id = tool_results_by_call_id(&conv);
                let rows = &by_id["long-call"];
                assert_eq!(rows.len(), 1);
                assert!(rows[0].len() < 26_000);
                if blocked {
                    assert!(outcome.is_err());
                    assert!(rows[0].contains("could not be saved"), "{}", rows[0]);
                    assert!(!rows[0].contains("not executed"));
                } else {
                    assert!(outcome.is_ok(), "{outcome:?}");
                    assert!(rows[0].contains("Bounded tool preview"));
                    let files = std::fs::read_dir(results).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
                    assert_eq!(files.len(), 1);
                    assert!(actor.tool_result_files
                        .snapshot(actor.session_info.id.0.as_ref(), &files[0].path())
                        .await
                        .unwrap()
                        .is_some());
                }
                let mut completed = 0;
                while let Ok(event) = events.try_recv() {
                    if let SessionEvent::Notification(SessionNotification::Acp(n)) = event
                        && let acp::SessionUpdate::ToolCallUpdate(update) = &n.update
                        && update.tool_call_id.0.as_ref() == "long-call"
                        && update.fields.status == Some(acp::ToolCallStatus::Completed)
                    {
                        completed += 1;
                    }
                }
                assert_eq!(completed, 1);
            }
        })
        .await;
}
