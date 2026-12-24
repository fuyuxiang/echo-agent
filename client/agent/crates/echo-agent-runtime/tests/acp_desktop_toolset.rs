//! Checks the tool definitions actually sent to a model after ACP lifecycle operations.
mod acp_harness;

use acp_harness::{
    AutoApproveClient, RPC_TIMEOUT, connect_and_auth, new_session, prompt_turn, run_agent_test,
};
use agent_client_protocol::{self as acp, Agent as _};
use echo_agent_test_support::{MockInferenceServer, MockModelEntry};
use serde_json::{Value, json};

fn assert_model_request(mock: &MockInferenceServer, model: &str, prompt: &str) -> Vec<String> {
    let request = mock
        .request_bodies()
        .into_iter()
        .rev()
        .find(|body| body["tools"].is_array() && body["messages"].to_string().contains(prompt))
        .expect("the prompt must reach the model with tool definitions");
    assert_eq!(request["model"], model);
    request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn desktop_uses_echo_agent_tools_through_new_switch_and_cold_restore() {
    run_agent_test(|cwd, mock| async move {
        // This binary runs one test and the mock HTTP worker does not read the environment.
        unsafe { std::env::set_var("ECHO_AGENT_AGENT", "opencode") };
        mock.set_models(vec![
            MockModelEntry::with_agent_type("test-model", "opencode"),
            MockModelEntry::with_agent_type("second-model", "codex"),
        ]);
        let (conn, _) = connect_and_auth(AutoApproveClient, "echo_agent_desktop").await;
        let session = new_session(&conn, &cwd).await;
        prompt_turn(&conn, &session, "new desktop session").await;
        let tools = assert_model_request(&mock, "test-model", "new desktop session");
        for name in ["read_file", "list_dir", "grep", "search_replace", "write"] {
            assert!(tools.iter().any(|tool| tool == name), "{tools:?}");
        }
        assert!(
            !tools
                .iter()
                .any(|tool| matches!(tool.as_str(), "read" | "glob" | "edit" | "bash"))
        );

        tokio::time::timeout(
            RPC_TIMEOUT,
            conn.set_session_model(acp::SetSessionModelRequest::new(
                session.clone(),
                acp::ModelId::new("second-model"),
            )),
        )
        .await
        .unwrap()
        .unwrap();
        prompt_turn(&conn, &session, "model changed on desktop").await;
        assert_eq!(
            assert_model_request(&mock, "second-model", "model changed on desktop"),
            tools
        );

        for (prompt, profile) in [
            ("cold restore OpenCode preference", Value::Null),
            (
                "cold restore legacy expert",
                json!({
                    "name": "legacy-expert",
                    "description": "Previously saved expert",
                    "promptBody": "Continue the legacy expert role.",
                    "injectDefaultTools": false,
                    "strictTools": true,
                    "tools": ["Codex:read_file", "Codex:apply_patch"],
                    "disallowedTools": ["Codex:grep_files"],
                    "toolConfig": { "tools": [
                        { "id": "Codex:read_file" },
                        { "id": "Codex:grep_files" },
                        { "id": "Codex:apply_patch" }
                    ]}
                }),
            ),
        ] {
            tokio::time::timeout(
                RPC_TIMEOUT,
                conn.close_session(acp::CloseSessionRequest::new(session.clone())),
            )
            .await
            .unwrap()
            .unwrap();
            let mut meta = acp::Meta::new();
            if !profile.is_null() {
                meta.insert("agentProfile".into(), profile.clone());
            }
            tokio::time::timeout(
                RPC_TIMEOUT,
                conn.load_session(
                    acp::LoadSessionRequest::new(session.clone(), cwd.clone()).meta(Some(meta)),
                ),
            )
            .await
            .unwrap()
            .unwrap();
            prompt_turn(&conn, &session, prompt).await;
            let restored_tools = assert_model_request(&mock, "second-model", prompt);
            if profile.is_null() {
                assert_eq!(restored_tools, tools);
            } else {
                // The host can also advertise its existing read-only search of this conversation.
                let expected: Vec<_> = std::iter::once("read_file")
                    .chain(
                        tools
                            .iter()
                            .map(String::as_str)
                            .filter(|name| *name == "search_current_conversation"),
                    )
                    .collect();
                assert_eq!(restored_tools, expected);
            }
        }
    });
}
