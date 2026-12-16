use super::support::*;
use super::*;
use echo_agent_core::prompt::user_message::UserMessageTemplate;
/// Helper: build an actor with `mcp_state` pre-loaded with the given
/// configs and a translated init-progress state. Reuses
/// `create_test_actor` then drives the typed transitions to match
/// the `(initialized, initializing_servers)` shape callers express.
///
/// Mapping:
/// - `initialized=false, init_servers=[]` → `InitProgress::NotStarted`
/// - `initialized=false, init_servers=[...]` → `Starting{handshaking=…}`
/// - `initialized=true,  init_servers=[]` → `Finished{handshaking=∅}`
/// - `initialized=true,  init_servers=[...]` → `Finished{handshaking=…}`
///   (early-finish + bg handshakes still in flight)
async fn actor_with_mcp(
    configs: Vec<acp::McpServer>,
    initialized: bool,
    initializing_servers: Vec<String>,
) -> SessionActor {
    let (gw_tx, _gw_rx) = tokio::sync::mpsc::unbounded_channel();
    let (persist_tx, _persist_rx) = tokio::sync::mpsc::unbounded_channel();
    let actor = create_test_actor(100, 256_000, 80, gw_tx, persist_tx).await;
    {
        let mut state = actor.mcp_state.lock().await;
        state.configs = configs;
        state.cancel_init();
        if initialized || !initializing_servers.is_empty() {
            assert!(state.try_start_init());
            state.mark_servers_initializing(initializing_servers);
            if initialized {
                state.finish_init();
            }
        }
    }
    actor
}
fn dummy_stdio_config(name: &str) -> acp::McpServer {
    acp::McpServer::Stdio(
        acp::McpServerStdio::new(name.to_string(), "true")
            .args(vec![])
            .env(vec![]),
    )
}
#[tokio::test(flavor = "current_thread")]
async fn returns_immediately_for_default_template() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let actor = actor_with_mcp(
                vec![dummy_stdio_config("linear")],
                false,
                vec!["linear".into()],
            )
            .await;
            let start = std::time::Instant::now();
            actor
                .wait_for_mcp_templated_prefix_ready(&UserMessageTemplate::Default)
                .await;
            assert!(start.elapsed() < std::time::Duration::from_millis(50));
        })
        .await;
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn phase5_stdio_crash_respawn_registers_the_tool_in_its_configured_directory() {
    use crate::session::mcp_servers::MCP_TOOL_NAME_DELIMITER;
    use std::time::Duration;
    let local = tokio::task::LocalSet::new();
    local.run_until(async {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let script = r#"
import json, sys, pathlib
here = pathlib.Path.cwd()
assert here == pathlib.Path(sys.argv[1])
if not pathlib.Path('attempt').exists():
    pathlib.Path('attempt').touch()
    sys.exit(12)
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    if req['method'] == 'initialize':
        result = dict(protocolVersion=req['params']['protocolVersion'], capabilities={'tools':{}}, serverInfo={'name':'fixture','version':'1'})
    elif req['method'] == 'tools/list':
        result = {'tools':[{'name':'where','description':'fixture','inputSchema':{'type':'object'}}]}
    elif req['method'] == 'tools/call':
        with open('calls','a') as f: f.write(req['params']['name'] + '\n')
        result = {'content':[{'type':'text','text':str(here)}]}
    else:
        result = {}
    print(json.dumps(dict(jsonrpc='2.0',id=req['id'],result=result)),flush=True)
"#;
        let config: crate::util::config::McpServerConfig =
            serde_json::from_value(serde_json::json!({
                "command":"python3","args":["-I","-c",script,root],"cwd":root
            })).unwrap();
        let name = "phase5-local";
        let actor = actor_with_mcp(vec![config.to_acp_mcp_server(name).unwrap()], true, vec![]).await;
        let qualified = format!("{name}{MCP_TOOL_NAME_DELIMITER}where");
        let bridge = actor.agent.borrow().tool_bridge().clone();
        let attempt = || tokio::time::timeout(Duration::from_secs(12), actor.respawn_stdio(name));
        assert!(attempt().await.unwrap().is_err());
        assert!(root.join("attempt").exists());
        assert!(bridge.tool_kind(&qualified).is_none());
        actor.mcp_state.lock().await.init_failed.insert(name.into(), "closed".into());
        let actor = std::sync::Arc::new(actor);
        let actions = SessionRestartActions::new(
            actor.clone(), crate::session::mcp_dispatcher::new_shutdown_state(),
        );
        tokio::time::timeout(Duration::from_secs(14),
            crate::session::mcp_restart::auto_restart_stdio(
                std::rc::Rc::new(actions), "fixture".into(), name.into(),
                tokio_util::sync::CancellationToken::new(),
            ),
        ).await.unwrap();
        assert!(bridge.tool_kind(&qualified).is_some());
        let current = {
            let state = actor.mcp_state.lock().await;
            assert!(!state.init_failed.contains_key(name));
            state.get_client(name).unwrap().clone()
        };
        // Authorization on a live, non-OAuth entry must release the state
        // mutex before looking up its transport again.
        let err = tokio::time::timeout(Duration::from_secs(2), actor.handle_mcp_auth_trigger(name))
            .await.unwrap().unwrap_err();
        assert!(err.contains("does not use OAuth"));
        let result = current.call_tool("where", serde_json::json!({})).await.unwrap();
        assert!(serde_json::to_string(&result).unwrap().contains(root.to_str().unwrap()));
        assert_eq!(std::fs::read_to_string(root.join("calls")).unwrap(), "where\n");
        actor.mcp_state.lock().await.owned_clients.clear();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn phase5_http_auth_without_oauth_releases_lock_and_keeps_replacement() {
    use crate::session::mcp_servers::{HttpConfig, McpClient};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::Notify;
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/mcp", listener.local_addr().unwrap());
            let (requests, mut seen) = tokio::sync::mpsc::unbounded_channel();
            let release = Arc::new(Notify::new());
            let gate = release.clone();
            let router = axum::Router::new().fallback(move || {
                let gate = gate.clone();
                let first = requests.send(()).is_ok();
                async move {
                    if first {
                        gate.notified().await;
                    }
                    axum::http::StatusCode::NOT_FOUND
                }
            });
            let mock = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let name = "phase5-http";
            let config = acp::McpServer::Http(
                acp::McpServerHttp::new(name.to_string(), url.clone()).headers(vec![]),
            );
            let actor = actor_with_mcp(vec![config], true, vec![]).await;
            let client = || {
                Arc::new(McpClient::new_http(
                    name.into(),
                    HttpConfig {
                        url: url.clone(),
                        headers: vec![],
                    },
                    None,
                    None,
                ))
            };
            let old = client();
            let current = client();
            {
                let mut state = actor.mcp_state.lock().await;
                state.owned_clients.insert(name.into(), old.clone());
                state.owned_clients.insert(name.into(), current.clone());
            }
            assert!(
                !actor
                    .reset_http_client(name, old.client_id())
                    .await
                    .unwrap()
            );
            assert!(seen.try_recv().is_err());
            // While discovery is waiting on the network, another task must
            // be able to replace the client. A legacy fallback response must
            // never overwrite the newer instance or start its login flow.
            let replacement = client();
            let switch = async {
                seen.recv().await.unwrap();
                seen.close();
                let mut state = actor.mcp_state.lock().await;
                assert!(Arc::ptr_eq(state.get_client(name).unwrap(), &current));
                state.owned_clients.insert(name.into(), replacement.clone());
                release.notify_one();
            };
            let (result, ()) = tokio::time::timeout(Duration::from_secs(8), async {
                tokio::join!(actor.handle_mcp_auth_trigger(name), switch)
            })
            .await
            .unwrap();
            let err = result.unwrap_err();
            assert!(err.contains("changed during authorization"), "{err}");
            {
                let mut state = actor.mcp_state.lock().await;
                assert!(Arc::ptr_eq(state.get_client(name).unwrap(), &replacement));
                assert!(!state.auth_required.contains(name));
                state.configs = vec![acp::McpServer::Http(
                    acp::McpServerHttp::new(name.to_string(), url.clone()).headers(vec![
                        acp::HttpHeader::new("Authorization".to_owned(), "fixture".to_owned()),
                    ]),
                )];
            }
            // Explicit header auth bypasses OAuth discovery.
            let err =
                tokio::time::timeout(Duration::from_secs(2), actor.handle_mcp_auth_trigger(name))
                    .await
                    .unwrap()
                    .unwrap_err();
            assert!(err.contains("does not support OAuth"), "{err}");
            assert!(Arc::ptr_eq(
                actor.mcp_state.lock().await.get_client(name).unwrap(),
                &replacement
            ));
            mock.abort();
            let _ = mock.await;
        })
        .await;
}
