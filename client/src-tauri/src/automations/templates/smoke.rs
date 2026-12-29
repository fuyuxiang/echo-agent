//! Drive the real desktop ACP and persistence path with a local synthetic model.
//! The model only returns a valid result if it receives the right evidence.
use super::*;
use crate::harness::agent_runtime as runtime;
use agent_client_protocol as acp;
use axum::{http::StatusCode, response::IntoResponse, routing::post, Json, Router};
use serde_json::{json, Value};

async fn model(Json(body): Json<Value>) -> impl IntoResponse {
    let messages = body["messages"].to_string();
    let tools = body["tools"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let (delta, finish) = if messages.contains("office-fixture-48") && tools.is_empty() {
        (
            json!({"content":"## 今日成果\n已交付 office-fixture-48\n## 未完成事项\n无\n## 明日安排\n待确认\n来源：2026-12-29 工作记录.md"}),
            "stop",
        )
    } else if tools.len() == 1 && tools[0]["function"]["name"] == "fixture__list_messages" {
        if messages.contains("mail-fixture-82") {
            (
                json!({"content":"| 邮件主题 | 诉求 | 期限 | 建议回复 | 来源 |\n| --- | --- | --- | --- | --- |\n| 验收 | 确认清单 | 待确认 | 收到，正在核对。 | mail-fixture-82 |\n来源：2026-12-29 工作邮箱 mail-fixture-82"}),
                "stop",
            )
        } else {
            (
                json!({"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"fixture__list_messages","arguments":"{}"}}]}),
                "tool_calls",
            )
        }
    } else {
        (json!({"content":"资料不足：输入范围或工具不符"}), "stop")
    };
    let chunk = |delta: Value, finish: Value| json!({"id":"office","object":"chat.completion.chunk","created":0,"model":"mock","choices":[{"index":0,"delta":delta,"finish_reason":finish}]});
    (
        [("content-type", "text/event-stream")],
        format!(
            "data: {}\n\ndata: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            chunk(json!({"role":"assistant"}), Value::Null),
            chunk(delta, Value::Null),
            chunk(json!({}), json!(finish))
        ),
    )
}

async fn mailbox(Json(req): Json<Value>) -> impl IntoResponse {
    let Some(id) = req.get("id") else {
        return StatusCode::ACCEPTED.into_response();
    };
    let result = match req["method"].as_str().unwrap() {
        "initialize" => {
            json!({"protocolVersion":req["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}})
        }
        "tools/list" => {
            json!({"tools":[{"name":"list_messages","inputSchema":{"type":"object"}},{"name":"send_message","inputSchema":{"type":"object"}}]})
        }
        "tools/call" => {
            assert_eq!(req["params"]["name"], "list_messages");
            json!({"content":[{"type":"text","text":"mail-fixture-82 请求确认验收清单"}]})
        }
        "ping" => json!({}),
        _ => return Json(
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
        )
        .into_response(),
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the isolated loopback environment of scripts/test-runtime-smoke.mjs"]
async fn office_delivery() {
    assert_eq!(
        std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
        Ok("1")
    );
    let config = crate::paths::redirected_data_home()
        .unwrap()
        .join("config.toml");
    let text = std::fs::read_to_string(&config).unwrap();
    assert!(text.contains("synthetic-no-model-calls") && text.contains("https://127.0.0.1:9/v1"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let mut text = text.replace("https://127.0.0.1:9/v1", &format!("http://{address}/v1"));
    text.push_str(&format!(
        "\n[mcp_servers.fixture]\nurl=\"http://{address}/mcp\"\n"
    ));
    crate::paths::write_private_file(&config, text.as_bytes()).unwrap();
    let router = Router::new()
        .route("/v1/chat/completions", post(model))
        .route("/mcp", post(mailbox));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let runtime = tokio::task::spawn_blocking(runtime::spawn_agent_runtime)
        .await
        .unwrap()
        .unwrap();
    let mut rx = runtime.rx;
    let receiver = tokio::spawn(async move {
        use echo_agent_acp::AcpClientMessage;
        while let Some(message) = rx.recv().await {
            match message {
                AcpClientMessage::SessionNotification(args) => {
                    let _ = args.response_tx.send(Ok(()));
                }
                AcpClientMessage::ExtNotification(args) => {
                    let _ = args.response_tx.send(Ok(()));
                }
                AcpClientMessage::RequestPermission(args) => {
                    let option = args
                        .request
                        .options
                        .iter()
                        .find(|o| o.kind == acp::PermissionOptionKind::AllowOnce)
                        .unwrap();
                    let outcome = acp::RequestPermissionOutcome::Selected(
                        acp::SelectedPermissionOutcome::new(option.option_id.clone()),
                    );
                    let _ = args
                        .response_tx
                        .send(Ok(acp::RequestPermissionResponse::new(outcome)));
                }
                _ => {}
            }
        }
    });
    assert!(runtime::initialize(&runtime.tx).await.unwrap().ok);
    let workspace = tempfile::tempdir().unwrap();
    let fs = FilesystemAccess::default();
    let cwd = fs
        .authorize_workspace(workspace.path().to_str().unwrap())
        .unwrap();
    std::fs::write(cwd.join("工作记录.md"), "已交付 office-fixture-48").unwrap();
    for (id, source, expected) in [
        ("daily-report", "folders", "office-fixture-48"),
        ("mail-drafts", "connector", "mail-fixture-82"),
    ] {
        let mut task: Automation = serde_json::from_value(json!({
            "id":"task","name":id,"createdAt":"2026-12-29T00:00:00Z","prompt":"根据资料输出成果",
            "template":{"id":id,"source":source,"input":"收件箱"}
        }))
        .unwrap();
        if source == "folders" {
            task.cwds.push(cwd.to_string_lossy().into_owned())
        } else {
            task.connector_ids.push("fixture".into())
        }
        let mut store = RunRecordStore::default();
        let run = append_run_started(
            &mut store,
            &task,
            &Local::now().to_rfc3339(),
            &cwd,
            None,
            Some("review/mock"),
        );
        let context = resolve_execution_context(&runtime.tx, &task, &cwd, &run)
            .await
            .unwrap();
        let prompt = format!(
            "{}\n\n{}",
            automation_prompt(&task, &context),
            instructions(&task, Local::now(), &fs).unwrap().unwrap()
        );
        let session =
            runtime::new_session_with_options(&runtime.tx, &cwd, Some("review/mock"), None, None)
                .await
                .unwrap();
        let prompt_id = uuid::Uuid::now_v7().to_string();
        let admission = HostPromptAdmission::begin(&session, &prompt_id).unwrap();
        let row = &mut store.records[0];
        row.status = "running".into();
        row.session_id = Some(session.clone());
        row.prompt_id = Some(prompt_id.clone());
        let complete = tokio::time::timeout(
            std::time::Duration::from_secs(40),
            runtime::prompt_for_automation(
                &runtime.tx,
                &admission,
                &session,
                &prompt_id,
                &prompt,
                prompt_options(&task, false),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(complete.prompt_id, prompt_id);
        let mut fact = TerminalFact::new(&run, Some(&session), Some(&prompt_id), true, None, false);
        persist_terminal_transition(&mut store, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        let result = read_record_result(&store.records[0]).unwrap();
        assert_eq!(
            store.records[0].status, "success",
            "{id}: {:?} {result:?}",
            fact.error
        );
        assert!(result.text.contains(expected));
    }
    runtime.cancel.cancel();
    tokio::task::spawn_blocking(move || runtime.thread.unwrap().join().unwrap().unwrap())
        .await
        .unwrap();
    receiver.abort();
    server.abort();
}
