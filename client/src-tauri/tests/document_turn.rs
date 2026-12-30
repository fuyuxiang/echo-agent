//! The desktop host reply rail must not feed document material into the next ACP prompt.
use agent_client_protocol::{self as acp, Agent};
use axum::{routing::post, Json, Router};
use echo_agent_acp::{acp_channels, AcpAgentGatewaySender, AcpClientMessage};
use echo_agent_runtime::{
    agent::{config::Config, mvp_agent::MvpAgent},
    auth::{AuthManager, EchoAgentComConfig},
    session::helpers::host_prompt_admission::HostPromptAdmission,
};
use serde_json::{json, Value};
use std::{
    rc::Rc,
    sync::{Arc, Mutex},
    time::Duration,
};

#[tokio::test(flavor = "current_thread")]
async fn document_turn_preserves_the_user_bubble_but_never_replays_ephemeral_material() {
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("ECHO_AGENT_HOME", home.path().join("agent"));
    std::env::set_var("ECHO_AGENT_MANAGED_CONFIG", "false");
    let work = home.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = requests.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener,Router::new().route("/v1/chat/completions",post(move|Json(body):Json<Value>|{
            seen.lock().unwrap().push(body);
            async move {
                let chunk=json!({"id":"next","object":"chat.completion.chunk","created":1,"model":"document-review",
                     "choices":[{"index":0,"delta":{"role":"assistant","content":"noted"},"finish_reason":null}]});
                let end=json!({"id":"next","object":"chat.completion.chunk","created":1,"model":"document-review",
                     "choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":25,"completion_tokens":5,"total_tokens":30}});
                ([("content-type","text/event-stream")],format!("data: {chunk}\n\ndata: {end}\n\ndata: [DONE]\n\n"))
            }
        }))).await.unwrap();
    });
    let result = tokio::time::timeout(
        Duration::from_secs(45),
        tokio::task::LocalSet::new().run_until(async {
            let config = format!(
                r#"
[models]
default = "document-review"
[endpoints]
models_base_url = "http://{address}/v1"
[model.document-review]
model = "document-review"
base_url = "http://{address}/v1"
api_key = "test-only"
context_window = 200000
max_completion_tokens = 4096
agent_type = "echo-agent-build"
[features]
remote_fetch = false
managed_config = false
telemetry = "disabled"
title_refresh = false
compaction_mode = "summary"
image_gen = false
video_gen = false
"#
            );
            std::fs::create_dir_all(home.path().join("agent")).unwrap();
            std::fs::write(home.path().join("agent/config.toml"), config).unwrap();
            let raw = echo_agent_runtime::util::config::load_effective_config().unwrap();
            let mut cfg = Config::new_from_toml_cfg(&raw).unwrap();
            cfg.remote_settings = Some(Default::default());
            cfg.default_yolo_mode = true;
            let auth = Arc::new(AuthManager::new(
                &home.path().join("auth"),
                EchoAgentComConfig::default(),
            ));
            let (mut client, agent_channel) = acp_channels();
            let agent = Rc::new(
                MvpAgent::new(
                    AcpAgentGatewaySender::new(agent_channel.tx),
                    &cfg,
                    auth,
                    None,
                )
                .unwrap(),
            );
            let updates = Arc::new(Mutex::new(Vec::new()));
            let captured = updates.clone();
            let drain = tokio::task::spawn_local(async move {
                while let Some(message) = client.rx.recv().await {
                    match message {
                        AcpClientMessage::SessionNotification(args) => {
                            captured
                                .lock()
                                .unwrap()
                                .push(serde_json::to_value(&args.request.update).unwrap());
                            let _ = args.response_tx.send(Ok(()));
                        }
                        AcpClientMessage::ExtNotification(args) => {
                            captured
                                .lock()
                                .unwrap()
                                .push(serde_json::from_str(args.request.params.get()).unwrap());
                            let _ = args.response_tx.send(Ok(()));
                        }
                        other => panic!("Unexpected client capability request: {other:?}"),
                    }
                }
            });
            agent
                .initialize(
                    acp::InitializeRequest::new(acp::ProtocolVersion::V1)
                        .client_capabilities(acp::ClientCapabilities::new()).meta(Some(serde_json::from_value(json!({"clientType":"echo_agent_desktop","clientIdentifier":"echo-agent-desktop"})).unwrap())),
                )
                .await
                .unwrap();
            let session = agent
                .new_session(
                    acp::NewSessionRequest::new(work.clone()).meta(Some(
                        serde_json::from_value::<acp::Meta>(json!({"modelId":"document-review"}))
                            .unwrap(),
                    )),
                )
                .await
                .unwrap();

            let question="只看第二页的单号";
            let content=acp::TextContent::new(question).meta(serde_json::from_value::<acp::Meta>(json!({
                "displayText":question,"echoAgentAttachments":["/selected/report.pptx"]
            })).unwrap());
            let ticket=HostPromptAdmission::begin(&session.session_id.0,"doc-test").unwrap();
            let mut request=acp::PromptRequest::new(session.session_id.clone(),vec![acp::ContentBlock::Text(content)])
                .meta(Some(serde_json::from_value(json!({"promptId":"doc-test"})).unwrap()));
            ticket.attach(&mut request);
            let ephemeral = "EPHEMERAL_IMAGE_AND_RAW_TEXT".to_string();
            ticket.respond_with(question.into(),async move {
                assert!(!ephemeral.is_empty());
                Ok("单号为 REF-231（第 2 页）".into())
            },true);
            agent.prompt(request).await.unwrap();
            assert!(requests.lock().unwrap().is_empty());
            agent.prompt(acp::PromptRequest::new(session.session_id,vec![acp::ContentBlock::Text(acp::TextContent::new("下一个问题"))])).await.unwrap();
            agent.flush_all_sessions_checked(Duration::from_secs(5)).await.unwrap();
            let events=serde_json::to_string(&*updates.lock().unwrap()).unwrap();
            assert!(events.contains("REF-231"));
            assert!(!events.contains("EPHEMERAL_IMAGE_AND_RAW_TEXT"));
            let replay=walkdir::WalkDir::new(home.path()).into_iter().filter_map(Result::ok)
              .filter(|i|i.file_name()=="updates.jsonl").map(|i|std::fs::read_to_string(i.path()).unwrap()).collect::<String>();
            assert!(replay.contains(question));
            assert!(replay.contains("/selected/report.pptx"),"selected file should be restored on replay");
            assert!(!replay.contains("EPHEMERAL_IMAGE_AND_RAW_TEXT"));
            let bodies=requests.lock().unwrap();
            assert!(!bodies.is_empty());
            for body in bodies.iter() {
                let wire=body.to_string();
                assert!(!wire.contains("EPHEMERAL_IMAGE_AND_RAW_TEXT"));
                assert!(!wire.contains("/selected/report.pptx"));
                assert!(!wire.contains("REF-231"));
            }
            drain.abort();
        })
    ).await;
    server.abort();
    result.expect("ACP document test timed out");
}
