//! In-process EchoAgent runtime bridge.
//!
//! The agent (`MvpAgent` from `echo-agent-runtime`) is `!Send` (all fields are
//! `Rc`/`RefCell`), so it must live on one OS thread driven by a
//! current-thread tokio runtime + `LocalSet`. We spawn that thread once at
//! app startup and communicate with the agent purely through the typed ACP
//! mpsc channels from `echo-agent-acp::acp_channels()`.
//!
//! Pattern A (direct dispatch) from `echo-agent-pager/src/acp/spawn.rs`: the
//! gateway receiver calls `MvpAgent`'s `acp::Agent` methods directly over
//! `Rc<MvpAgent>` — no byte streams, no line framing, no WebSocket.
//!
//! `ClientCapabilities` advertise NO fs/terminal support, so the agent uses
//! its own built-in tool implementations (read_file, run_terminal_command,
//! etc.) rather than round-tripping them back to us. We only need to handle
//! `session/update` (streaming + tool calls) and `session/request_permission`.

use std::fs::OpenOptions;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use agent_client_protocol as acp;
use anyhow::{anyhow, Result};
use base64::Engine;
use serde::Serialize;
use tokio_util::sync::CancellationToken;

use echo_agent_acp::{
    acp_channels, acp_send, AcpAgentGatewaySender, AcpAgentTx, AcpClientRx, AcpGatewayReceiver,
};
use echo_agent_runtime::agent::init::bootstrap;
use echo_agent_runtime::agent::mvp_agent::MvpAgent;
use echo_agent_runtime::auth::{AuthManager, EchoAgentComConfig};
use echo_agent_runtime::session::helpers::host_prompt_admission::HostPromptAdmission;
use echo_agent_runtime::util::config::load_effective_config;

// Re-aliased to mirror EchoAgent's own internal import style.
use echo_agent_runtime::agent::config::{Config as AgentConfig, RuntimeResolutionContext};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

const MAX_IMAGE_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;
pub(crate) const DESKTOP_CLIENT_IDENTIFIER: &str = "echo-agent-desktop";
pub(crate) const MEMORY_EMBEDDING_ENDPOINT: &str = "local://retrieval/embeddings";
pub(crate) const MEMORY_EMBEDDING_MODEL: &str = echo_agent_memory::local::EMBEDDING_MODEL;
pub(crate) const MEMORY_EMBEDDING_DIMENSIONS: usize = echo_agent_memory::local::DIMENSIONS;
pub(crate) const MEMORY_RERANK_ENDPOINT: &str = "local://retrieval/rerank";
pub(crate) const MEMORY_RERANK_MODEL: &str = echo_agent_memory::local::RERANK_MODEL;

fn configure_memory_retrieval(cfg: &mut AgentConfig) {
    crate::retrieval_models::initialize();
    let Some(memory) = cfg.memory_config.as_mut() else {
        return;
    };

    memory.embedding.provider = "local".to_owned();
    memory.embedding.model = Some(MEMORY_EMBEDDING_MODEL.to_owned());
    memory.embedding.dimensions = MEMORY_EMBEDDING_DIMENSIONS;
    memory.embedding.endpoint = Some(MEMORY_EMBEDDING_ENDPOINT.to_owned());
    // Session startup falls back to the chat model's API key when this is None.
    // An explicit empty key prevents chat credentials entering retrieval config.
    memory.embedding.api_key = Some(String::new());
    memory.embedding.send_dimensions = false;
    memory.initial_injection.min_score = Some(0.6);

    // The model-based reranker becomes the final ordering stage. The runtime's
    // lightweight Jaccard MMR remains available as the inference-failure fallback
    // ordering but is not applied before a successful model rerank.
    memory.search.reranker.enabled = true;
    memory.search.reranker.endpoint = Some(MEMORY_RERANK_ENDPOINT.to_owned());
    memory.search.reranker.model = Some(MEMORY_RERANK_MODEL.to_owned());
    memory.search.reranker.api_key = None;
}

/// One end of the ACP channel pair that lives on the Tauri (multi-thread) side.
/// The client sends requests to the agent via `tx` (`AcpAgentTx`) and receives
/// responses/notifications from the agent via `rx` (`AcpClientRx`). The agent
/// thread holds the other end.
pub struct AgentHandle {
    pub tx: AcpAgentTx,
    pub rx: AcpClientRx,
    pub cancel: CancellationToken,
    /// Becomes true only after live session actors have completed their
    /// graceful shutdown hooks and the ACP gateway has stopped.
    pub shutdown_complete: tokio::sync::watch::Receiver<bool>,
    /// Most recent final persistence failure while the worker retains its
    /// LocalSet for retry. The host includes it in a recoverable exit error.
    pub shutdown_failure: Arc<Mutex<Option<String>>>,
    /// Reports a failed gateway before its still-live persistence actors finish.
    pub gateway_failure: tokio::sync::watch::Receiver<Option<String>>,
    /// JoinHandle for the agent OS thread. Used to detect unexpected exits
    /// (panics, crashes) so the frontend can show a "restart agent" prompt.
    pub thread: Option<std::thread::JoinHandle<Result<()>>>,
}

async fn stop_gateway_before_flushing(
    mut task: tokio::task::JoinHandle<()>,
    cancel: &CancellationToken,
) -> Result<()> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            // Close inbound ACP admission even when a host operation still
            // holds a cloned sender. Already dispatched handlers and reverse
            // messages can continue while the session actors save and exit.
            task.abort();
            let _ = task.await;
            Ok(())
        }
        result = &mut task => Err(anyhow!("ACP gateway exited unexpectedly: {result:?}")),
    }
}

/// Accept only an absolute http(s) URL, mirroring `providers::usable_model_ids`.
fn usable_base_url(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let parsed = url::Url::parse(trimmed).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| trimmed.to_string())
}

/// Pick the first usable BYOK inference base URL, provider entries first.
///
/// Split from the raw-TOML walk so the selection rule is unit-testable without
/// constructing a Runtime config: `provider_base_urls` comes from
/// `[model_providers.*].base_url` (the format the settings UI writes) and
/// `model_base_urls` from per-model `base_url` keys (the legacy format).
/// Providers win because a UI-configured model carries no `base_url` of its own.
fn pick_byok_base_url<'a>(
    provider_base_urls: impl IntoIterator<Item = &'a str>,
    model_base_urls: impl IntoIterator<Item = &'a str>,
) -> Option<String> {
    provider_base_urls
        .into_iter()
        .find_map(usable_base_url)
        .or_else(|| model_base_urls.into_iter().find_map(usable_base_url))
}

/// Per-model `base_url` values from the legacy config format.
fn legacy_model_base_urls(cfg: &AgentConfig) -> Vec<&str> {
    cfg.config_models
        .values()
        .filter_map(|model| model.base_url.as_deref())
        .collect()
}

// Observe the actual provider adapter without keeping its gateway alive.
// Read from the same blocking worker that ran the constructor.
#[cfg(test)]
std::thread_local! {
    static SPAWNED_AUTH: std::cell::RefCell<std::sync::Weak<AuthManager>> = std::cell::RefCell::default();
}

/// Spawn the EchoAgent runtime in-process on a dedicated thread.
///
/// Sessions bind to the working directory supplied at creation or recovery.
/// Model credentials come exclusively from provider configuration; the
/// upstream auth adapter is intentionally empty.
///
/// EchoAgent intentionally skips the upstream startup remote-settings/models
/// prefetch (the synchronous `start_early_prefetch` join inside `bootstrap`).
/// That call hits upstream remote backends and can block first launch for tens of seconds
/// on slow networks; BYOK users only need local `config.toml` models. We seed
/// an empty `RemoteSettings` so bootstrap treats remote config as already
/// supplied and never opens the network path.
pub fn spawn_agent_runtime() -> Result<AgentHandle> {
    echo_agent_runtime::config::validate_requirements()
        .map_err(|_| anyhow!("bootstrap: invalid requirements version_overrides"))?;
    super::policy::install_model_dispatch_guard();
    crate::mcp::install_desktop_dispatch_guard();
    echo_agent_runtime::session::install_desktop_permission_preference(
        super::permission_config::desktop_turn_permission_mode,
    );
    crate::sessions::clear_removed_models_before_runtime()
        .map_err(|error| anyhow!("migrate saved task models: {error}"))?;
    crate::providers::remove_retired_models_before_runtime()
        .map_err(|error| anyhow!("remove retired model catalog: {error}"))?;

    // 0. Pin off the Runtime's upstream model-catalog fetch before the config is
    // read, so the load below already sees it. BYOK-only: the remote catalog adds
    // nothing but would merge upstream-branded model ids into the picker. A
    // failure here is not fatal — the branded-id filters downstream still hold —
    // so it is logged rather than propagated.
    match crate::harness::agent_config::ensure_remote_fetch_disabled() {
        Ok(true) => tracing::info!("BYOK: pinned [features] remote_fetch = false"),
        Ok(false) => {}
        Err(error) => {
            tracing::warn!(%error, "could not pin [features] remote_fetch; continuing")
        }
    }

    // 1. Load + resolve config (~/.echo-agent/config.toml; defaults if absent).
    let raw = load_effective_config().map_err(|e| anyhow!("load config: {e}"))?;
    let mut cfg = AgentConfig::new_from_toml_cfg(&raw).map_err(|e| anyhow!("parse config: {e}"))?;
    // `default_yolo_mode` is a launch-only field (`serde(skip)`) and
    // `default_auto_mode` is not derived by `new_from_toml_cfg`. Seed both from
    // the desktop's canonical permission reader before runtime resolution so
    // managed requirements can still clamp them in the safe direction.
    let permission_mode = crate::harness::permission_config::read_permission_mode();
    let (default_yolo_mode, default_auto_mode) =
        crate::harness::permission_config::permission_mode_flags(&permission_mode);
    cfg.default_yolo_mode = default_yolo_mode;
    cfg.default_auto_mode = default_auto_mode;
    // The embedded Runtime ships memory as an opt-in feature. EchoAgent is a
    // local Agent workspace, so memory is a first-class feature and defaults
    // on unless the user explicitly disables `[memory].enabled`.
    // `raw` is the embedded Runtime's toml 0.9 value while the desktop
    // settings module intentionally uses its direct toml 0.8 dependency.
    // Read this host override in-place instead of crossing those crate types.
    // Keep the backend available while disabled so settings can take effect
    // in existing sessions. Each memory operation checks the live policy.
    let memory_enabled = true;
    // Local settings only. Must be set both here (runtime
    // resolution) and on `cfg.remote_settings` before bootstrap (see below).
    let mut local_remote_settings = echo_agent_runtime::util::config::RemoteSettings::default();
    // A hint has lower precedence than an explicit preference and Runtime can
    // ignore it when model filters exclude it. Never write Auto to disk.
    let configured = cfg.config_models.keys().cloned().collect::<Vec<_>>();
    local_remote_settings.default_model =
        super::agent_config::effective_configured_model_id(&configured, &configured, None);
    if cfg
        .models
        .default
        .as_deref()
        .is_some_and(|id| id.trim().is_empty())
    {
        cfg.models.default = None;
    }
    cfg.resolve_runtime_fields(&RuntimeResolutionContext {
        raw_config: &raw,
        remote_settings: Some(&local_remote_settings),
        is_headless: true,
        cli_subagents: Some(false),
        cli_web_search_model: None,
        cli_session_summary_model: None,
        memory_enabled_override: Some(memory_enabled),
        disable_web_search: false,
        todo_gate: false,
        laziness_debug_log: None,
        storage_mode: None,
    });
    configure_memory_retrieval(&mut cfg);
    tracing::info!(
        permission_mode,
        default_yolo_mode = cfg.default_yolo_mode,
        default_auto_mode = cfg.default_auto_mode,
        "resolved desktop permission mode for agent launch"
    );

    // Skip bootstrap's shell-level remote_settings fallback fetch
    // (`start_early_prefetch` + thread join). See module comment above.
    cfg.remote_settings = Some(local_remote_settings);

    // BYOK model isolation: if the user has any BYOK connection with a custom
    // base_url, set endpoints.models_base_url so the runtime's `has_custom_endpoint()`
    // returns true → skips loading built-in default models. Those built-ins route
    // through an upstream proxy that requires upstream credentials, so selecting one
    // in a BYOK-only setup yields 401 — and their upstream-branded ids would surface
    // in the desktop UI (model picker, About dialog, usage table).
    //
    // `raw` is the embedded Runtime's toml 0.9 value while this crate pins its
    // own toml 0.8, so it is walked through inherent methods without naming the
    // type — the same in-place approach as the `[memory] enabled` read above.
    if cfg.endpoints.models_base_url.is_none() {
        let provider_urls: Vec<&str> = raw
            .get("model_providers")
            .and_then(|providers| providers.as_table())
            .into_iter()
            .flat_map(|providers| providers.values())
            .filter_map(|provider| provider.get("base_url")?.as_str())
            .collect();
        let model_urls = legacy_model_base_urls(&cfg);
        if let Some(first_byok_url) = pick_byok_base_url(provider_urls, model_urls) {
            tracing::info!("BYOK: using the configured endpoint to skip built-in default models");
            cfg.endpoints.models_base_url = Some(first_byok_url);
        }
    }

    // 2. The upstream agent constructor requires an AuthManager even for
    // provider-configured models. Isolate it from legacy auth.json and disable
    // inline/alternate upstream credentials so it remains an inert adapter.
    let provider_runtime_home = crate::paths::echo_agent_home_dir().join(".provider-runtime");
    let auth_manager = Arc::new(AuthManager::for_providers(
        &provider_runtime_home,
        EchoAgentComConfig::default(),
    ));

    #[cfg(test)]
    SPAWNED_AUTH.with(|slot| slot.replace(Arc::downgrade(&auth_manager)));

    // 3. Bootstrap: telemetry, bundled files, ModelsManager.
    // Network catalog prefetch is skipped because remote_settings is already Some.
    let (cfg, models_manager) =
        bootstrap(&cfg, &auth_manager, None).map_err(|e| anyhow!("bootstrap: {e}"))?;

    // 4. Typed ACP channel pair.
    let (acp_client, acp_agent) = acp_channels();
    let cancel = CancellationToken::new();

    // 5. Agent thread (!Send → own OS thread + current_thread runtime + LocalSet).
    let cancel_for_thread = cancel.clone();
    let (shutdown_complete_tx, shutdown_complete_rx) = tokio::sync::watch::channel(false);
    let shutdown_failure = Arc::new(Mutex::new(None));
    let failure_for_thread = shutdown_failure.clone();
    let (gateway_failure_tx, gateway_failure_rx) = tokio::sync::watch::channel(None);
    let thread_handle = std::thread::Builder::new()
        .name("echo-agent-runtime".into())
        .spawn(move || -> Result<()> {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            let local = tokio::task::LocalSet::new();
            local.block_on(&rt, async move {
                let client_tx = acp_agent.tx.clone();
                // The gateway sender implements `acp::Client` and forwards the
                // agent's reverse-direction calls onto our mpsc channel.
                // `AcpAgentGatewaySender` = `AcpGatewaySender<acp::AgentSide>`,
                // whose OutMessage is `AcpClientMessage` — matching what
                // `acp_agent.tx` (Sender<AcpClientMessage>) accepts.
                let gateway = AcpAgentGatewaySender::new(client_tx);
                let mut agent = MvpAgent::with_models(gateway, &cfg, auth_manager, models_manager);
                // `with_models` deliberately leaves MvpAgent::memory_config as None.
                // Upstream launchers apply the already-resolved configuration with
                // `set_memory_config`; the desktop's direct-dispatch launcher must do
                // the same or every session starts without a memory backend.
                if let Some(memory_config) = cfg.memory_config.clone() {
                    agent.set_memory_config(memory_config);
                }
                let agent_rc = Rc::new(agent);

                // Direct dispatch: the receiver calls MvpAgent's `acp::Agent`
                // methods directly (Pattern A from spawn_echo_agent_shell). Use the
                // generic AcpGatewayReceiver (not the AcpAgentGatewayReceiver
                // alias, which fixes C = AgentSideConnection).
                let shutdown_agent = agent_rc.clone();
                // The gateway's verbose traces serialize complete ACP payloads,
                // including MCP authorization headers and private user messages.
                let gw_rx = AcpGatewayReceiver::new(acp_agent.rx, agent_rc);
                let gateway_task = tokio::task::spawn_local(gw_rx.run());

                // The gateway is the actual ACP event loop. Supervising it is
                // essential: if it exits because the embedded agent panics or
                // its channel closes, waiting only for the cancellation token
                // would leave the desktop with a permanently dead sender that
                // still appears initialized.
                let outcome = stop_gateway_before_flushing(gateway_task, &cancel_for_thread).await;
                if let Err(error) = &outcome {
                    let _ = gateway_failure_tx.send(Some(error.to_string()));
                }
                // A gateway failure also needs a durable session barrier;
                // its LocalSet can still contain healthy persistence actors.
                loop {
                    match shutdown_agent.flush_all_sessions_checked(std::time::Duration::from_secs(10)).await {
                        Ok(()) => break,
                        Err(error) => {
                            tracing::warn!(%error, "retaining Runtime until final session persistence can be retried");
                            *failure_for_thread.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(error);
                            // A cached negative ACK may return immediately.
                            // Yield so the actor's final-write retry can run.
                            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        }
                    }
                }
                *failure_for_thread.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                let _ = shutdown_complete_tx.send(true);
                outcome
            })
        })?;

    Ok(AgentHandle {
        tx: acp_client.tx,
        rx: acp_client.rx,
        cancel,
        shutdown_complete: shutdown_complete_rx,
        shutdown_failure,
        gateway_failure: gateway_failure_rx,
        thread: Some(thread_handle),
    })
}

// ---------- ACP lifecycle helpers ----------

/// Outcome of `initialize`. Provider authentication is configured separately.
#[derive(Debug, Serialize, Clone)]
pub struct InitOutcome {
    pub ok: bool,
    pub default_model_id: Option<String>,
    pub agent_version: Option<String>,
}

/// Run `initialize` against the agent. Advertises NO fs/terminal capability
/// so the agent runs its own tools.
pub async fn initialize(tx: &AcpAgentTx) -> Result<InitOutcome> {
    let req = acp::InitializeRequest::new(acp::ProtocolVersion::V1)
        .client_capabilities(
            // Advertise NO fs and NO terminal capability → the agent uses its
            // own built-in file/shell tools and never round-trips those
            // requests back to us. (ClientCapabilities::new() defaults to
            // both disabled; folder-trust is an EchoAgent extension capability
            // and must live under clientCapabilities._meta.)
            desktop_client_capabilities(),
        )
        .meta(Some(desktop_client_meta()));
    let resp: acp::InitializeResponse = acp_send(req, tx)
        .await
        .map_err(|e| anyhow!("initialize: {e:?}"))?;

    Ok(InitOutcome {
        ok: true,
        // EchoAgent's modelState uses `currentModelId` (not `defaultModelId`) for
        // the active model. Try both keys defensively in case of version skew.
        default_model_id: resp
            .meta
            .as_ref()
            .and_then(|m| m.get("modelState"))
            .and_then(|v| v.get("currentModelId").or_else(|| v.get("defaultModelId")))
            .and_then(|v| v.as_str())
            .map(String::from),
        agent_version: resp
            .meta
            .as_ref()
            .and_then(|m| m.get("agentVersion"))
            .and_then(|v| v.as_str())
            .map(String::from),
    })
}

fn desktop_client_meta() -> serde_json::Map<String, serde_json::Value> {
    serde_json::json!({
        // Runtime's ClientType serde spelling is underscored; the stable
        // product identifier is also supplied for origin/session scoping.
        "clientType": "echo_agent_desktop",
        "clientIdentifier": DESKTOP_CLIENT_IDENTIFIER,
        "clientVersion": env!("CARGO_PKG_VERSION"),
    })
    .as_object()
    .cloned()
    .expect("desktop client metadata is an object")
}

fn desktop_client_capabilities() -> acp::ClientCapabilities {
    let meta = serde_json::json!({
        "echo.agent/folderTrust": { "interactive": true },
    });
    acp::ClientCapabilities::new()
        .terminal(false)
        .meta(meta.as_object().cloned())
}

/// Create a new session bound to `cwd`. Returns the new session id.
///
/// If `model_id` is supplied, it is passed as `_meta.modelId` so EchoAgent binds
/// the session to that model from the very start. This avoids the
/// new_session → set_session_model two-step, which could leave the session's
/// sampling config pinned to EchoAgent's default model (`echo-agent-build`, which has
/// no key in a BYOK-only setup) before the switch lands.
///
/// The client supplies the current desktop MCP endpoints. Knowledge sources
/// are attached separately from the user's task selection before sending.
/// Reasoning effort and permission mode are also session-owned. Automations
/// persist the legacy `modelIsThinking` switch; mapping it to `high` makes that
/// switch affect the actual runtime instead of being dead metadata.
pub async fn new_session_with_options(
    tx: &AcpAgentTx,
    cwd: &Path,
    model_id: Option<&str>,
    reasoning_effort: Option<&str>,
    permission_mode_override: Option<&str>,
) -> Result<String> {
    let permission_mode = permission_mode_override
        .map(str::to_string)
        .unwrap_or_else(crate::harness::permission_config::permission_mode_for_session);
    let req = new_session_request(
        cwd,
        model_id,
        reasoning_effort,
        &permission_mode,
        current_desktop_mcp_servers(),
    );
    send_new_session(tx, req).await
}

pub(crate) async fn new_desktop_session(
    tx: &AcpAgentTx,
    session_id: &str,
    cwd: &Path,
    model_id: Option<&str>,
    permission_mode: &str,
    profile: Option<&serde_json::Value>,
) -> Result<String> {
    let mut req = new_session_request(
        cwd,
        model_id,
        None,
        permission_mode,
        current_desktop_mcp_servers(),
    );
    let meta = req.meta.get_or_insert_with(Default::default);
    meta.insert("sessionId".into(), session_id.into());
    add_assistant_tool_metadata(session_id, cwd, meta);
    if let Some(profile) = profile {
        meta.insert("agentProfile".into(), profile.clone());
    }
    let created = send_new_session(tx, req).await?;
    if created != session_id {
        return Err(anyhow!("Agent Runtime 返回的会话 ID 与创建请求不一致"));
    }
    crate::harness::permission_config::sync_runtime_session_permission_mode(
        tx,
        session_id,
        permission_mode,
    )
    .await
    .map_err(|error| anyhow!(error))?;
    Ok(created)
}

async fn send_new_session(tx: &AcpAgentTx, req: acp::NewSessionRequest) -> Result<String> {
    let model = req
        .meta
        .as_ref()
        .and_then(|meta| meta.get("modelId"))
        .and_then(serde_json::Value::as_str);
    tracing::info!(cwd = %req.cwd.display(), model_id = model, "echoagent: new_session send");
    let resp: acp::NewSessionResponse = acp_send(req, tx).await.map_err(|e| {
        tracing::error!(error = ?e, "echoagent: new_session FAILED");
        let message = format!("new_session: {e:?}");
        anyhow::Error::new(e).context(message)
    })?;
    tracing::info!(session_id = %resp.session_id.0, "echoagent: new_session OK");
    Ok(resp.session_id.0.to_string())
}

/// Local service addresses and bearer tokens rotate with this desktop process.
/// New and restored sessions must receive this same current client-layer seed,
/// before the Runtime merges the previously persisted TOML registrations.
fn current_desktop_mcp_servers() -> Vec<acp::McpServer> {
    desktop_mcp_servers_from_registration([
        crate::automation::server_config(),
        crate::office_mcp::server_config(),
        crate::live_info_mcp::server_config(),
    ])
}

fn add_assistant_tool_metadata(session_id: &str, cwd: &Path, meta: &mut acp::Meta) {
    if crate::assistant::is_workspace(cwd) {
        let tools = if crate::assistant::tool_scope(session_id, cwd) {
            assistant_integration_tools()
        } else {
            // Retired sessions and unrelated tasks in a reserved directory
            // must never fall back to the general filesystem and shell tools.
            Vec::new()
        };
        meta.insert(
            "echoagent.assistant".into(),
            serde_json::json!({"tools": tools}),
        );
    }
}

fn assistant_integration_tools() -> Vec<String> {
    let catalogs = [
        (
            crate::office_mcp::MCP_SERVER_NAME,
            crate::office_mcp::assistant_tools(),
        ),
        (
            crate::live_info_mcp::MCP_SERVER_NAME,
            crate::live_info_mcp::tools_list(),
        ),
    ];
    catalogs
        .iter()
        .flat_map(|(server, catalog)| {
            catalog["tools"]
                .as_array()
                .expect("built-in MCP tool array")
                .iter()
                .map(move |tool| {
                    let name = tool["name"].as_str().expect("built-in MCP tool name");
                    format!("{server}__{name}")
                })
        })
        .collect()
}

fn desktop_mcp_servers_from_registration(
    registrations: [Option<(String, String)>; 3],
) -> Vec<acp::McpServer> {
    let [automation, office, live] = registrations;
    let mut servers = Vec::new();
    if let Some((url, authorization)) = automation {
        servers.push(authenticated_automation_mcp_server(url, authorization));
    }
    if let Some((url, authorization)) = office {
        servers.push(acp::McpServer::Http(
            acp::McpServerHttp::new(crate::office_mcp::MCP_SERVER_NAME, url).headers(vec![
                acp::HttpHeader::new("Authorization", authorization),
                acp::HttpHeader::new(crate::office_mcp::SESSION_HEADER, "${session_id}"),
            ]),
        ));
    }
    if let Some((url, authorization)) = live {
        servers.push(acp::McpServer::Http(
            acp::McpServerHttp::new(crate::live_info_mcp::MCP_SERVER_NAME, url)
                .headers(vec![acp::HttpHeader::new("Authorization", authorization)]),
        ));
    }
    servers
}

fn new_session_request(
    cwd: &Path,
    model_id: Option<&str>,
    reasoning_effort: Option<&str>,
    permission_mode: &str,
    servers: Vec<acp::McpServer>,
) -> acp::NewSessionRequest {
    let mut meta = permission_mode_meta(permission_mode);
    if let Some(mid) = model_id.filter(|s| !s.is_empty()) {
        meta.insert("modelId".into(), serde_json::Value::String(mid.into()));
    }
    if let Some(effort) = reasoning_effort.filter(|s| !s.is_empty()) {
        meta.insert(
            "reasoningEffort".into(),
            serde_json::Value::String(effort.into()),
        );
    }
    acp::NewSessionRequest::new(cwd.to_path_buf())
        .mcp_servers(servers)
        .meta(Some(meta))
}

fn authenticated_automation_mcp_server(url: String, authorization: String) -> acp::McpServer {
    acp::McpServer::Http(
        acp::McpServerHttp::new(crate::automation::MCP_SERVER_NAME, url).headers(vec![
            acp::HttpHeader::new(crate::automation::AUTH_HEADER, authorization),
            // The Runtime expands this placeholder from its authoritative
            // session actor. The model never chooses the automation session.
            acp::HttpHeader::new(crate::automation::SESSION_HEADER, "${session_id}"),
        ]),
    )
}

/// Resume an existing session by replaying its persisted history.
pub async fn load_session(
    tx: &AcpAgentTx,
    session_id: &str,
    cwd: &Path,
    permission_mode: &str,
) -> Result<Option<String>> {
    load_session_attachment(tx, session_id, cwd, permission_mode, None, None)
        .await
        .map(|attachment| attachment.model_id)
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAttachment {
    pub model_id: Option<String>,
    pub active_prompt_id: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cursor_rejected: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub history_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resident_session_id: Option<uuid::Uuid>,
}

pub async fn load_session_attachment(
    tx: &AcpAgentTx,
    session_id: &str,
    cwd: &Path,
    permission_mode: &str,
    cursor: Option<&str>,
    resident_session_id: Option<uuid::Uuid>,
) -> Result<SessionAttachment> {
    load_session_with_servers(
        tx,
        session_id,
        cwd,
        permission_mode,
        current_desktop_mcp_servers(),
        cursor,
        resident_session_id,
    )
    .await
}

async fn load_session_with_servers(
    tx: &AcpAgentTx,
    session_id: &str,
    cwd: &Path,
    permission_mode: &str,
    servers: Vec<acp::McpServer>,
    cursor: Option<&str>,
    resident_session_id: Option<uuid::Uuid>,
) -> Result<SessionAttachment> {
    crate::sessions::require_migrated_model(session_id, cwd).map_err(|error| anyhow!(error))?;
    let mut req = acp::LoadSessionRequest::new(
        acp::SessionId::new(session_id.to_string()),
        cwd.to_path_buf(),
    )
    .mcp_servers(servers)
    .meta(Some(permission_mode_meta(permission_mode)));
    add_assistant_tool_metadata(
        session_id,
        cwd,
        req.meta.get_or_insert_with(Default::default),
    );
    if let Some(cursor) = cursor {
        let meta = req.meta.get_or_insert_with(Default::default);
        meta.insert("cursor".into(), serde_json::json!(cursor));
        meta.insert("desktopCatchup".into(), serde_json::json!(true));
        if let Some(id) = resident_session_id {
            meta.insert(
                "echo.agent/desktopResidentSessionId".into(),
                serde_json::json!(id),
            );
        }
    }
    if let Some(profile) =
        crate::agents_store::session_profile(session_id).map_err(|e| anyhow!(e))?
    {
        req.meta
            .get_or_insert_with(Default::default)
            .insert("agentProfile".into(), profile);
    }
    let response: acp::LoadSessionResponse = acp_send(req, tx)
        .await
        .map_err(|e| anyhow!("load_session: {e:?}"))?;
    let active_prompt_id = response
        .meta
        .as_ref()
        .and_then(|meta| meta.get("echo.agent/runningPromptId"))
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control))
        .map(str::to_owned);
    let cursor_rejected = response
        .meta
        .as_ref()
        .and_then(|meta| meta.get("echo.agent/desktopCursorRejected"))
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    let resident_session_id = response
        .meta
        .as_ref()
        .and_then(|meta| meta.get("echo.agent/desktopResidentSessionId"))
        .and_then(serde_json::Value::as_str)
        .and_then(|id| uuid::Uuid::parse_str(id).ok());
    Ok(SessionAttachment {
        model_id: response
            .models
            .map(|models| models.current_model_id.0.to_string()),
        active_prompt_id,
        cursor_rejected,
        history_only: false,
        resident_session_id,
    })
}

fn permission_mode_meta(mode: &str) -> serde_json::Map<String, serde_json::Value> {
    let (yolo_mode, auto_mode) = crate::harness::permission_config::permission_mode_flags(mode);
    serde_json::Map::from_iter([
        ("yoloMode".into(), serde_json::Value::Bool(yolo_mode)),
        ("autoMode".into(), serde_json::Value::Bool(auto_mode)),
    ])
}

/// Group sessions use the same ACP transport and session actor as ordinary
/// tasks. Their profile and memory namespace are supplied on both lifecycle
/// paths; a restore must never silently become the default assistant.
pub(crate) struct GroupSessionRequest<'a> {
    pub cwd: &'a Path,
    pub model: &'a str,
    pub profile: &'a serde_json::Value,
    pub group_id: &'a str,
    pub member_id: &'a str,
    pub generation: u64,
    pub discussion: bool,
    pub permission_mode: &'a str,
    pub existing: Option<&'a str>,
}

pub(crate) async fn group_session(
    tx: &AcpAgentTx,
    request: GroupSessionRequest<'_>,
) -> Result<String> {
    let GroupSessionRequest {
        cwd,
        model,
        profile,
        group_id,
        member_id,
        generation,
        discussion,
        permission_mode,
        existing,
    } = request;
    let mut meta = permission_mode_meta(permission_mode);
    meta.insert("modelId".into(), serde_json::json!(model));
    meta.insert("agentProfile".into(), profile.clone());
    meta.insert(
        "echoagent.group".into(),
        serde_json::json!({"groupId":group_id,"memberId":member_id,"generation":generation,"readOnly":discussion}),
    );
    meta.insert("noReplay".into(), serde_json::json!(true));
    let mut servers = current_desktop_mcp_servers();
    if let Some((url, authorization)) = crate::team_mcp::server_config() {
        servers.push(acp::McpServer::Http(
            acp::McpServerHttp::new(crate::team_mcp::MCP_SERVER_NAME, url).headers(vec![
                acp::HttpHeader::new(crate::team_mcp::AUTH_HEADER, authorization),
                acp::HttpHeader::new(crate::team_mcp::SESSION_HEADER, "${session_id}"),
                acp::HttpHeader::new("X-EchoAgent-Group-Id", group_id),
                acp::HttpHeader::new("X-EchoAgent-Member-Id", member_id),
            ]),
        ));
    }
    let sid = if let Some(sid) = existing {
        crate::sessions::require_migrated_model(sid, cwd).map_err(|error| anyhow!(error))?;
        let req =
            acp::LoadSessionRequest::new(acp::SessionId::new(sid.to_string()), cwd.to_path_buf())
                .mcp_servers(servers)
                .meta(Some(meta));
        let _: acp::LoadSessionResponse = acp_send(req, tx)
            .await
            .map_err(|e| anyhow!("恢复群成员会话失败：{e:?}"))?;
        sid.to_string()
    } else {
        let req = acp::NewSessionRequest::new(cwd.to_path_buf())
            .mcp_servers(servers)
            .meta(Some(meta));
        let response: acp::NewSessionResponse = acp_send(req, tx)
            .await
            .map_err(|e| anyhow!("创建群成员会话失败：{e:?}"))?;
        response.session_id.0.to_string()
    };
    // Explicitly apply both ON and OFF, including resident reconnects. The
    // native manager may have seeded Auto from compatibility settings before
    // this point; metadata alone cannot prove the selected mode took effect.
    if let Err(error) = crate::harness::permission_config::sync_group_session_permission_modes(
        tx,
        std::slice::from_ref(&sid),
        permission_mode,
    )
    .await
    {
        crate::groups::retain_unready_session(&sid, group_id, member_id);
        return Err(anyhow!("成员权限同步失败，尚未开始执行：{error}"));
    }
    crate::harness::permission_config::mark_session_permission_mode_synced(&sid, permission_mode);
    Ok(sid)
}

#[cfg(test)]
pub(crate) async fn group_prompt(
    tx: &AcpAgentTx,
    session: &str,
    prompt_id: &str,
    text: &str,
    attachments: &[String],
) -> Result<crate::harness::bridge::CompleteEvent> {
    begin_group_prompt(
        tx,
        GroupPromptRequest {
            session,
            prompt_id,
            text,
            attachments,
        },
    )?
    .complete()
    .await
}

pub(crate) struct GroupPromptRequest<'a> {
    pub session: &'a str,
    pub prompt_id: &'a str,
    pub text: &'a str,
    pub attachments: &'a [String],
}

pub(crate) struct GroupPrompt {
    session: String,
    prompt_id: String,
    response: tokio::sync::oneshot::Receiver<Result<acp::PromptResponse, acp::Error>>,
}

impl GroupPrompt {
    pub(crate) async fn complete(self) -> Result<crate::harness::bridge::CompleteEvent> {
        let response = self
            .response
            .await
            .map_err(|_| anyhow!("群成员执行通道已关闭"))?
            .map_err(|e| anyhow!("群成员执行失败：{e:?}"))?;
        completion_from_prompt_response(response, &self.session, &self.prompt_id)
    }
}

/// Enqueue synchronously so the host can serialize prompt dispatch with Stop.
/// Waiting for the model is deliberately outside that short dispatch boundary.
pub(crate) fn begin_group_prompt(
    tx: &AcpAgentTx,
    request: GroupPromptRequest<'_>,
) -> Result<GroupPrompt> {
    let GroupPromptRequest {
        session,
        prompt_id,
        text,
        attachments,
    } = request;
    let blocks = build_prompt_blocks(text, attachments, None)?;
    let req = acp::PromptRequest::new(session.to_string(), blocks).meta(Some(
        acp::Meta::from_iter([("promptId".into(), serde_json::json!(prompt_id))]),
    ));
    let (response_tx, response) = tokio::sync::oneshot::channel();
    tx.send(
        echo_agent_acp::AcpArgs {
            request: req,
            response_tx,
        }
        .into(),
    )
    .map_err(|_| anyhow!("群成员执行通道已关闭"))?;
    Ok(GroupPrompt {
        session: session.into(),
        prompt_id: prompt_id.into(),
        response,
    })
}

/// Ask the embedded Runtime for the model catalog it currently exposes over
/// ACP. This is deliberately queried after `internal/reload_models`; disk
/// configuration alone is not evidence that the in-memory catalog changed.
pub async fn model_ids(tx: &AcpAgentTx) -> Result<Vec<String>> {
    let params = crate::ext::raw_params(&serde_json::json!({}));
    let resp: acp::ExtResponse =
        acp_send(acp::ExtRequest::new("echo.agent/models/list", params), tx)
            .await
            .map_err(|e| anyhow!("models/list: {e:?}"))?;
    let state: acp::SessionModelState =
        crate::ext::parse_ext_response(&resp).map_err(|e| anyhow!("models/list: {e}"))?;
    let mut ids = state
        .available_models
        .into_iter()
        .map(|model| model.model_id.0.to_string())
        .collect::<Vec<_>>();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub(crate) fn image_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn read_image_attachment(path: &Path) -> Result<Vec<u8>> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| anyhow!("attachment {}: {error}", path.display()))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(anyhow!(
            "image attachment must be a regular file: {}",
            path.display()
        ));
    }
    if metadata.len() > MAX_IMAGE_ATTACHMENT_BYTES {
        return Err(anyhow!("image attachment exceeds 20MB: {}", path.display()));
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = options
        .open(path)
        .map_err(|error| anyhow!("read attachment {}: {error}", path.display()))?;
    if !file
        .metadata()
        .map_err(|error| anyhow!("read attachment {}: {error}", path.display()))?
        .is_file()
    {
        return Err(anyhow!(
            "image attachment changed while opening: {}",
            path.display()
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_IMAGE_ATTACHMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| anyhow!("read attachment {}: {error}", path.display()))?;
    if bytes.len() as u64 > MAX_IMAGE_ATTACHMENT_BYTES {
        return Err(anyhow!("image attachment exceeds 20MB: {}", path.display()));
    }
    Ok(bytes)
}

#[test]
fn prompt_blocks_preserve_literal_reference_markers() {
    let text = "请原样输出 <reference_data>样例</reference_data>（数据范围开始）";
    let blocks = build_prompt_blocks(text, &[], None).unwrap();
    let acp::ContentBlock::Text(block) = &blocks[0] else {
        panic!("expected text")
    };
    assert_eq!(block.text, text);
    assert_eq!(block.meta.as_ref().unwrap()["displayText"], text);
}

/// Build a typed ACP prompt. `displayText` and the original attachment paths
/// live in content metadata so history replay can restore the exact user-facing
/// bubble without exposing injected project/expert context.
pub(crate) fn build_prompt_blocks(
    text: &str,
    attachments: &[String],
    display_text: Option<&str>,
) -> Result<Vec<acp::ContentBlock>> {
    let mut referenced = Vec::new();
    let mut images = Vec::new();
    for raw in attachments {
        let path = PathBuf::from(raw);
        if let Some(mime) = image_mime(&path) {
            let bytes = read_image_attachment(&path)?;
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            images.push(acp::ContentBlock::Image(
                acp::ImageContent::new(encoded, mime).uri(Some(raw.clone())),
            ));
        }
        referenced.push(format!("- @{raw}"));
    }
    let prompt_text = if referenced.is_empty() {
        text.to_owned()
    } else {
        format!(
            "{text}\n\n附件（图片已随消息提供，其他文件可按本次请求的范围按需查阅）：\n{}",
            referenced.join("\n")
        )
    };
    let mut text_meta = acp::Meta::new();
    text_meta.insert("echoDesktopTask".into(), serde_json::Value::Bool(true));
    text_meta.insert(
        "echoAgentUserInput".into(),
        serde_json::Value::String(display_text.unwrap_or(text).to_owned()),
    );
    text_meta.insert(
        "displayText".into(),
        serde_json::Value::String(display_text.unwrap_or(text).to_string()),
    );
    if !attachments.is_empty() {
        text_meta.insert(
            "echoAgentAttachments".into(),
            serde_json::json!(attachments),
        );
    }
    let text_block = acp::ContentBlock::Text(acp::TextContent::new(prompt_text).meta(text_meta));
    let mut blocks = vec![text_block];
    blocks.extend(images);
    Ok(blocks)
}

#[derive(Default)]
pub(crate) struct AutomationPromptOptions {
    pub(crate) document_report: bool,
    pub(crate) lookup: Option<String>,
    pub(crate) checkpoint: bool,
    pub(crate) recovering: bool,
    pub(crate) local_project: bool,
    pub(crate) project_report: bool,
}

/// Send a scheduled ACP prompt with its recovery metadata.
pub(crate) async fn prompt_for_automation(
    tx: &AcpAgentTx,
    admission: &HostPromptAdmission,
    session_id: &str,
    prompt_id: &str,
    text: &str,
    options: AutomationPromptOptions,
) -> Result<crate::harness::bridge::CompleteEvent> {
    let stopped_before_send = || {
        crate::harness::bridge::parse_complete_event(&serde_json::json!({
            "sessionId": session_id,
            "promptId": prompt_id,
            "stopReason": "cancelled",
            "cancelTrigger": "stop",
            "agentResult": "本次运行已停止，未发送任务消息",
        }))
    };
    if admission.withdrawn() {
        return Ok(stopped_before_send());
    }
    let mut blocks = if options.project_report {
        build_prompt_blocks(text, &[], Some("生成项目周报"))?
    } else if options.document_report {
        build_prompt_blocks(text, &[], Some("根据定时任务指定的资料生成办公成果"))?
    } else {
        build_session_prompt_blocks(session_id, text, &[], None)?
    };
    if let Some(acp::ContentBlock::Text(block)) = blocks.first_mut() {
        let meta = block.meta.get_or_insert_with(Default::default);
        meta.insert("desktopScheduledTurn".into(), serde_json::Value::Bool(true));
        if options.local_project && !options.project_report && !options.document_report {
            use echo_agent_runtime::session::helpers::host_prompt_context::{
                LOCAL_PROJECT, PROJECT_CONTEXT_KEY,
            };
            // Keep the existing automation evidence in the prompt. The host
            // marker supplies only the project memory and writer boundary.
            meta.insert(
                PROJECT_CONTEXT_KEY.into(),
                serde_json::json!(format!("{LOCAL_PROJECT}</echo_local_project>")),
            );
        }
        if let Some(scope) = options.lookup {
            meta.insert(
                "desktopAutomation".into(),
                serde_json::json!(format!("lookup:{scope}")),
            );
        } else if options.checkpoint
            || options.recovering
            || options.project_report
            || options.document_report
        {
            meta.insert(
                "desktopAutomation".into(),
                serde_json::json!(if options.project_report {
                    "report"
                } else if options.document_report {
                    "documentReport"
                } else if options.recovering {
                    "finish"
                } else {
                    "run"
                }),
            );
        }
    }
    let meta = serde_json::Map::from_iter([("promptId".into(), serde_json::json!(prompt_id))]);
    let mut req = acp::PromptRequest::new(session_id.to_string(), blocks).meta(Some(meta));
    admission.attach(&mut req);
    match acp_send(req, tx).await {
        Ok(response) => completion_from_prompt_response(response, session_id, prompt_id),
        Err(_) if admission.withdrawn() => Ok(stopped_before_send()),
        Err(error) => Err(anyhow!("prompt: {error:?}")),
    }
}

pub(crate) fn completion_from_prompt_response(
    response: acp::PromptResponse,
    session_id: &str,
    prompt_id: &str,
) -> Result<crate::harness::bridge::CompleteEvent> {
    let mut payload = serde_json::to_value(&response.meta)?
        .as_object()
        .cloned()
        .unwrap_or_default();
    payload.insert("sessionId".into(), serde_json::json!(session_id));
    payload.insert("promptId".into(), serde_json::json!(prompt_id));
    payload.insert(
        "stopReason".into(),
        serde_json::to_value(response.stop_reason)?,
    );
    Ok(crate::harness::bridge::parse_complete_event(
        &serde_json::Value::Object(payload),
    ))
}

/// ACP resolves this request after the complete model turn. Streamed updates
/// arrive earlier on the client rx channel. Rate limiting belongs inside the
/// runtime sampler because resubmitting a prompt persists another user turn.
#[cfg(test)]
pub async fn prompt_with_attachments(
    tx: &AcpAgentTx,
    session_id: &str,
    text: &str,
    attachments: &[String],
    display_text: Option<&str>,
    prompt_id: Option<&str>,
    send_now: bool,
) -> Result<()> {
    prompt_with_mode_and_attachments(
        tx,
        session_id,
        text,
        attachments,
        display_text,
        prompt_id,
        send_now,
        None,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub async fn prompt_with_mode_and_attachments(
    tx: &AcpAgentTx,
    session_id: &str,
    text: &str,
    attachments: &[String],
    display_text: Option<&str>,
    prompt_id: Option<&str>,
    send_now: bool,
    mode: Option<&str>,
) -> Result<()> {
    let request = prepare_mode_prompt(
        session_id,
        text,
        attachments,
        display_text,
        prompt_id,
        send_now,
        mode,
    )?;
    enqueue_prepared_prompt(tx, request)?.await.map(|_| ())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_mode_prompt(
    session_id: &str,
    text: &str,
    attachments: &[String],
    display_text: Option<&str>,
    prompt_id: Option<&str>,
    send_now: bool,
    mode: Option<&str>,
) -> Result<acp::PromptRequest> {
    let prompt_id = prompt_id
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
    let blocks = build_session_prompt_blocks(session_id, text, attachments, display_text)?;
    let mut meta = acp::Meta::new();
    meta.insert(
        "promptId".into(),
        serde_json::Value::String(prompt_id.clone()),
    );
    if let Some(mode) = mode {
        if !matches!(mode, "ask" | "plan" | "agent") {
            return Err(anyhow!("invalid prompt mode"));
        }
        meta.insert("mode".into(), serde_json::json!(mode));
    }
    if send_now {
        meta.insert("sendNow".into(), serde_json::Value::Bool(true));
    }
    let req = acp::PromptRequest::new(session_id.to_string(), blocks).meta(Some(meta));
    Ok(req)
}

pub(crate) fn enqueue_prepared_prompt(
    tx: &AcpAgentTx,
    request: acp::PromptRequest,
) -> Result<impl std::future::Future<Output = Result<acp::PromptResponse>> + use<>> {
    let response =
        echo_agent_acp::acp_enqueue(request, tx).map_err(|error| anyhow!("prompt: {error:?}"))?;
    Ok(async move { response.await.map_err(|error| anyhow!("prompt: {error:?}")) })
}

pub(crate) fn build_session_prompt_blocks(
    session_id: &str,
    text: &str,
    attachments: &[String],
    display_text: Option<&str>,
) -> Result<Vec<acp::ContentBlock>> {
    let mut blocks = build_prompt_blocks(text, attachments, display_text)?;
    if text.starts_with("<echoagent_personal_knowledge>") {
        if let Some(acp::ContentBlock::Text(block)) = blocks.first_mut() {
            block.meta.get_or_insert_with(Default::default).insert(
                "echoAgentKnowledgeContext".into(),
                serde_json::json!("personal-knowledge"),
            );
        }
    }
    if let Some(boundary) = crate::org_mcp::organization_retrieval_boundary(session_id) {
        if let Some(acp::ContentBlock::Text(block)) = blocks.first_mut() {
            block.meta.get_or_insert_with(Default::default).insert(
                "echoAgentKnowledgeContext".into(),
                serde_json::json!(boundary),
            );
        }
    }
    Ok(blocks)
}

/// Switch the model used by an existing session. Maps to EchoAgent's
/// `session/set_model` ACP method (`SetSessionModelRequest`). EchoAgent will
/// re-derive sampling config, sync the API key, and broadcast a
/// `ModelChanged` notification.
///
/// Caveat: if the session has existing turns and the new model requires a
/// different agent harness, EchoAgent rejects this with
/// `MODEL_SWITCH_INCOMPATIBLE_AGENT` — surface that error to the caller so
/// the UI can prompt for a new session.
pub async fn set_session_model(tx: &AcpAgentTx, session_id: &str, model_id: &str) -> Result<()> {
    set_session_model_with_effort(tx, session_id, model_id, None).await
}

pub async fn set_session_model_with_effort(
    tx: &AcpAgentTx,
    session_id: &str,
    model_id: &str,
    reasoning_effort: Option<&str>,
) -> Result<()> {
    tracing::info!(session_id, model_id, "echoagent: set_session_model send");
    let mut req = acp::SetSessionModelRequest::new(
        acp::SessionId::new(session_id.to_string()),
        acp::ModelId::new(std::sync::Arc::from(model_id)),
    );
    if let Some(effort) = reasoning_effort.filter(|value| !value.is_empty()) {
        req = req.meta(Some(serde_json::Map::from_iter([(
            "reasoningEffort".into(),
            serde_json::Value::String(effort.into()),
        )])));
    }
    let _: acp::SetSessionModelResponse = acp_send(req, tx).await.map_err(|e| {
        tracing::error!(session_id, model_id, error = ?e, "echoagent: set_session_model FAILED");
        anyhow!("set_session_model: {e:?}")
    })?;
    tracing::info!(session_id, model_id, "echoagent: set_session_model OK");
    Ok(())
}

/// Set (never toggle) the authoritative ACP session mode. The Runtime emits a
/// `CurrentModeUpdate` that the frontend consumes; callers must not infer the
/// resulting mode from stale local state.
pub async fn set_session_mode_id(tx: &AcpAgentTx, session_id: &str, mode_id: &str) -> Result<()> {
    if !matches!(
        mode_id,
        "default" | "plan" | "ask" | "browser_use" | "computer_use"
    ) {
        return Err(anyhow!("unsupported session mode: {mode_id}"));
    }
    tracing::info!(session_id, mode_id, "echoagent: set_session_mode send");
    let request = acp::SetSessionModeRequest::new(
        acp::SessionId::new(session_id.to_string()),
        acp::SessionModeId::new(mode_id),
    );
    let _: acp::SetSessionModeResponse = acp_send(request, tx).await.map_err(|error| {
        tracing::error!(session_id, mode_id, error = ?error, "echoagent: set_session_mode FAILED");
        anyhow!("set_session_mode: {error:?}")
    })?;
    Ok(())
}

/// Compatibility adapter for the existing plan-mode toggle API.
pub async fn set_session_mode(tx: &AcpAgentTx, session_id: &str, enabled: bool) -> Result<()> {
    set_session_mode_id(tx, session_id, if enabled { "plan" } else { "default" }).await
}

/// Cancel the in-flight prompt for a session.
///
/// Cancel the active turn and wait until the session actor has applied it.
///
/// ACP models cancel as a notification, but the in-process gateway still owns a
/// response channel. EchoAgent completes that channel only after the session
/// actor has torn down the running turn, giving the desktop a trustworthy UI
/// boundary instead of merely acknowledging channel enqueue.
pub async fn cancel(
    tx: &AcpAgentTx,
    session_id: &str,
    cancel_trigger: &str,
    prompt_id: Option<&str>,
) -> Result<()> {
    cancel_with_receipt(tx, session_id, cancel_trigger, prompt_id, None, false).await
}

pub(crate) async fn cancel_from_user(
    tx: &AcpAgentTx,
    session_id: &str,
    cancel_trigger: &str,
    prompt_id: Option<&str>,
) -> Result<()> {
    cancel_with_receipt(tx, session_id, cancel_trigger, prompt_id, None, true).await
}

#[derive(Debug)]
pub(crate) struct StalePromptCancel;

impl std::fmt::Display for StalePromptCancel {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("所选消息已结束或切换，请在当前回合重试")
    }
}

impl std::error::Error for StalePromptCancel {}

pub(super) async fn cancel_with_receipt(
    tx: &AcpAgentTx,
    session_id: &str,
    cancel_trigger: &str,
    prompt_id: Option<&str>,
    previous_prompt_id: Option<&str>,
    report_stale: bool,
) -> Result<()> {
    use echo_agent_acp::{AcpAgentMessage, AcpArgs};
    let mut meta = serde_json::Map::new();
    meta.insert(
        "cancelTrigger".to_string(),
        serde_json::Value::String(cancel_trigger.to_string()),
    );
    if let Some(prompt_id) = prompt_id {
        meta.insert(
            "promptId".to_string(),
            serde_json::Value::String(prompt_id.to_string()),
        );
        if report_stale {
            if let Some(previous) = previous_prompt_id.filter(|id| *id != prompt_id) {
                meta.insert("previousPromptId".into(), serde_json::json!(previous));
            }
            meta.insert(
                "reportStalePrompt".to_string(),
                serde_json::Value::Bool(true),
            );
        }
    }
    let notif =
        acp::CancelNotification::new(acp::SessionId::new(session_id.to_string())).meta(Some(meta));
    let (response_tx, response_rx) = tokio::sync::oneshot::channel();
    let msg = AcpAgentMessage::Cancel(AcpArgs {
        request: notif,
        response_tx,
    });
    tx.send(msg).map_err(|e| anyhow!("cancel send: {e}"))?;
    let response = tokio::time::timeout(std::time::Duration::from_secs(12), response_rx)
        .await
        .map_err(|_| anyhow!("cancel acknowledgement timed out"))?
        .map_err(|_| anyhow!("cancel acknowledgement channel closed"))?;
    response.map_err(|error| {
        if report_stale
            && error
                .data
                .as_ref()
                .and_then(|data| data.get("kind"))
                .and_then(|kind| kind.as_str())
                == Some("stale_prompt_cancel")
        {
            anyhow::Error::new(StalePromptCancel)
        } else {
            anyhow!("cancel: {error:?}")
        }
    })
}

/// Rename a session by calling EchoAgent's `echo.agent/session/rename` extension method.
///
/// This is the canonical path (see `echo-agent-runtime/src/extensions/session_admin.rs:60`):
/// it writes `summary.json`'s `generated_title` with `title_is_manual=true`,
/// refreshes the FTS search index, and broadcasts `SessionSummaryGenerated`.
/// **Do not** edit `summary.json` directly — the agent holds the Summary in
/// memory and flushes periodically, so a direct write would be clobbered.
///
/// `cwd` is optional but recommended: EchoAgent uses it to narrow the summary scan
/// when locating the session on disk.
pub async fn rename_session(
    tx: &AcpAgentTx,
    session_id: &str,
    title: &str,
    cwd: Option<&str>,
) -> Result<()> {
    let params = crate::ext::raw_params(&serde_json::json!({
        "sessionId": session_id,
        "title": title,
        // `cwd` null is fine — EchoAgent treats it as "search all sessions".
        "cwd": cwd,
    }));
    let _: acp::ExtResponse =
        crate::ext::call_ext_value(tx, "echo.agent/session/rename", params).await?;
    Ok(())
}

/// Delete a session's persisted history by calling EchoAgent's
/// `echo.agent/session/delete` extension method (session_admin.rs:230).
///
/// Removes the on-disk session directory, drops it from the FTS index, and
/// if the session is live in memory, requests a graceful shutdown. The
/// sidebar's local entry is removed by the frontend on success.
pub async fn delete_session(tx: &AcpAgentTx, session_id: &str, cwd: Option<&str>) -> Result<()> {
    let params = crate::ext::raw_params(&serde_json::json!({
        "sessionId": session_id,
        "cwd": cwd,
    }));
    let _: acp::ExtResponse =
        crate::ext::call_ext_value(tx, "echo.agent/session/delete", params).await?;
    Ok(())
}

/// Stop all work owned by a session and release its transports, preserving
/// persisted history. Ordinary turn cancellation deliberately keeps background
/// tasks alive and is insufficient for an expired automated run.
pub async fn close_session(tx: &AcpAgentTx, session_id: &str) -> Result<()> {
    #[derive(serde::Deserialize)]
    struct CloseResult {
        success: bool,
        outcome: String,
    }
    let result: CloseResult = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        crate::ext::call_ext(
            tx,
            "echo.agent/session/close",
            crate::ext::raw_params(&serde_json::json!({"sessionId": session_id})),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("关闭任务会话超时"))??;
    if result.success && matches!(result.outcome.as_str(), "closed" | "notResident") {
        Ok(())
    } else {
        Err(anyhow::anyhow!("任务会话未关闭：{}", result.outcome))
    }
}

/// Optional next-message text returned by the read-only prediction extension.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptSuggestionResponse {
    pub suggestion: Option<String>,
    pub generation: u64,
}

/// Uses the existing tool-free prediction extension, without admitting a turn.
pub async fn suggest_prompt(
    tx: &AcpAgentTx,
    session_id: &str,
    generation: u64,
    model: Option<&str>,
) -> Result<PromptSuggestionResponse> {
    let params = crate::ext::raw_params(&serde_json::json!({
        "sessionId": session_id, "generation": generation, "model": model,
    }));
    tokio::time::timeout(
        std::time::Duration::from_secs(48),
        crate::ext::call_ext(tx, "echo.agent/suggestPrompt", params),
    )
    .await
    .map_err(|_| anyhow::anyhow!("生成输入建议超时"))?
}

/// Fetch the context-window snapshot owned by the Runtime wire protocol.
pub async fn session_info(tx: &AcpAgentTx, session_id: &str) -> Result<serde_json::Value> {
    let params = crate::ext::raw_params(&serde_json::json!({
        "sessionId": session_id,
    }));
    let resp: serde_json::Value =
        crate::ext::call_ext(tx, "echo.agent/session/info", params).await?;
    // Unlike most echo.agent/* methods, session/info wraps its payload in
    // `ExtMethodResult { result, error? }` (session/result.rs) — and reports
    // "session not live" as success({}) rather than an error. Unwrap the
    // envelope so the frontend always sees the bare SessionInfoResponse.
    if let Some(result) = resp.get("result") {
        return Ok(result.clone());
    }
    Ok(resp)
}

/// Fetch a session's cumulative token usage via EchoAgent's `echo.agent/session/usage`
/// extension method (extensions/usage.rs). The response's `usage` field is a
/// `PromptUsage` whose totals include `inputTokens` and `cachedReadTokens` —
/// the frontend derives the average cache hit rate from those two.
pub async fn session_usage(tx: &AcpAgentTx, session_id: &str) -> Result<serde_json::Value> {
    let params = crate::ext::raw_params(&serde_json::json!({
        "sessionId": session_id,
    }));
    crate::ext::call_ext(tx, "echo.agent/session/usage", params).await
}

#[cfg(test)]
mod tests {
    //! End-to-end smoke test for the embedded EchoAgent runtime (no model call):
    //! spawn the agent thread, run the ACP `initialize` handshake, create a
    //! session, and verify EchoAgent connects to the team MCP server. `new_session`
    //! exercises the full `AgentBuilder::build` path — including the client
    //! side MCP merge (team_mcp.rs) — so an echo-agent-build upgrade that breaks
    //! toolset assembly or the MCP handshake fails here rather than at first
    //! chat in the GUI. Marked `#[ignore]` because it starts a real Runtime
    //! and local MCP service. Run `pnpm test:runtime-smoke`: that entry owns a
    //! fresh data home, empty legacy/compatibility homes and synthetic model
    //! config, cleans inherited credentials, and never sends a model prompt.
    use super::*;

    #[tokio::test]
    async fn retirement_closes_the_gateway_before_waiting_for_dispatched_work() {
        let cancel = CancellationToken::new();
        let (host, mut inbound) = tokio::sync::mpsc::unbounded_channel::<()>();
        let stale_sender = host.clone();
        let (started, dispatched) = tokio::sync::oneshot::channel();
        let (release, persistence) = tokio::sync::oneshot::channel();
        let gateway = tokio::spawn(async move {
            inbound
                .recv()
                .await
                .expect("request submitted before retirement");
            let handler = tokio::spawn(async move { persistence.await });
            started.send(handler).unwrap();
            while inbound.recv().await.is_some() {}
        });

        host.send(()).unwrap();
        let handler = dispatched.await.unwrap();
        cancel.cancel();
        stop_gateway_before_flushing(gateway, &cancel)
            .await
            .unwrap();
        assert!(stale_sender.send(()).is_err());
        assert!(!handler.is_finished());
        release.send(()).unwrap();
        handler.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn desktop_creation_requires_the_prepared_session_identity_in_the_ack() {
        let id = uuid::Uuid::now_v7().to_string();
        let other = uuid::Uuid::now_v7().to_string();
        let profile = serde_json::json!({"promptBody": "review"});
        for (ack_id, accept_mode) in [(&id, true), (&id, false), (&other, false)] {
            let (client, mut agent) = acp_channels();
            let create = new_desktop_session(
                &client.tx,
                &id,
                Path::new("/workspace"),
                Some("explicit-model"),
                "ask",
                Some(&profile),
            );
            let acknowledge = async {
                let Some(echo_agent_acp::AcpAgentMessage::NewSession(request)) =
                    agent.rx.recv().await
                else {
                    panic!("expected a creation request");
                };
                let meta = request.request.meta.unwrap();
                assert_eq!(meta["sessionId"].as_str(), Some(id.as_str()));
                assert_eq!(&meta["agentProfile"], &profile);
                request
                    .response_tx
                    .send(Ok(acp::NewSessionResponse::new(acp::SessionId::new(
                        ack_id.as_str(),
                    ))))
                    .unwrap();
                if ack_id == &id {
                    let Some(echo_agent_acp::AcpAgentMessage::ExtNotification(mode)) =
                        agent.rx.recv().await
                    else {
                        panic!("expected scoped mode sync")
                    };
                    assert_eq!(mode.request.method.as_ref(), "echo.agent/yolo_mode_changed");
                    let params: serde_json::Value =
                        serde_json::from_str(mode.request.params.get()).unwrap();
                    assert_eq!(params["sessionIds"], serde_json::json!([id]));
                    assert_eq!(params["permission_mode"], "ask");
                    let ack = if accept_mode {
                        Ok(())
                    } else {
                        Err(acp::Error::internal_error())
                    };
                    mode.response_tx.send(ack).unwrap();
                }
            };
            let (result, ()) = tokio::join!(create, acknowledge);
            if accept_mode {
                assert_eq!(result.unwrap(), id);
            } else if ack_id == &id {
                assert!(result.unwrap_err().to_string().contains("权限同步失败"));
            } else {
                assert!(result.unwrap_err().to_string().contains("会话 ID"));
            }
        }
    }

    #[tokio::test]
    async fn withdrawn_scheduled_prompt_never_reaches_the_runtime_channel() {
        use echo_agent_runtime::session::helpers::host_prompt_admission::withdraw;

        let session_id = "scheduled-withdrawn-session";
        let prompt_id = "scheduled-withdrawn-prompt";
        let admission = HostPromptAdmission::begin(session_id, prompt_id).unwrap();
        assert!(withdraw(session_id, prompt_id, false));
        let (client, mut agent) = acp_channels();

        let completion = prompt_for_automation(
            &client.tx,
            &admission,
            session_id,
            prompt_id,
            "Synthetic task",
            AutomationPromptOptions::default(),
        )
        .await
        .unwrap();

        assert_eq!(completion.session_id, session_id);
        assert_eq!(completion.prompt_id, prompt_id);
        assert_eq!(completion.stop_reason, "cancelled");
        assert_eq!(completion.cancel_trigger.as_deref(), Some("stop"));
        assert!(matches!(
            agent.rx.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn withdrawal_after_posting_is_reported_as_a_stop_when_the_runtime_rejects_admission() {
        use echo_agent_runtime::session::helpers::host_prompt_admission::withdraw;

        let session_id = "scheduled-withdrawn-after-posting";
        let prompt_id = "scheduled-prompt-after-posting";
        let admission = HostPromptAdmission::begin(session_id, prompt_id).unwrap();
        let (client, mut agent) = acp_channels();
        let submit = prompt_for_automation(
            &client.tx,
            &admission,
            session_id,
            prompt_id,
            "Synthetic task",
            AutomationPromptOptions::default(),
        );
        let refuse = async {
            let echo_agent_acp::AcpAgentMessage::Prompt(request) = agent.rx.recv().await.unwrap()
            else {
                panic!("expected prompt request");
            };
            assert!(withdraw(session_id, prompt_id, false));
            request
                .response_tx
                .send(Err(acp::Error::invalid_params()))
                .unwrap();
        };
        let (result, ()) = tokio::join!(submit, refuse);
        let completion = result.unwrap();
        assert_eq!(completion.prompt_id, prompt_id);
        assert_eq!(completion.stop_reason, "cancelled");
        assert_eq!(completion.cancel_trigger.as_deref(), Some("stop"));
    }

    #[tokio::test]
    async fn only_named_user_cancel_requests_opt_in_to_stale_prompt_errors() {
        for (from_user, prompt_id) in [(true, Some("old")), (false, Some("old")), (true, None)] {
            let (client, mut agent) = echo_agent_acp::acp_channels();
            let request = async {
                if from_user {
                    cancel_with_receipt(
                        &client.tx,
                        "session",
                        "stop",
                        prompt_id,
                        Some("prior"),
                        true,
                    )
                    .await
                } else {
                    cancel(&client.tx, "session", "stop", prompt_id).await
                }
            };
            let respond = async {
                let echo_agent_acp::AcpAgentMessage::Cancel(request) =
                    agent.rx.recv().await.expect("cancel notification")
                else {
                    panic!("expected cancel notification");
                };
                let meta = request.request.meta.expect("cancel metadata");
                let opted_in = from_user && prompt_id.is_some();
                assert_eq!(
                    meta.get("promptId").and_then(|value| value.as_str()),
                    prompt_id
                );
                assert_eq!(
                    meta.get("reportStalePrompt")
                        .and_then(|value| value.as_bool()),
                    opted_in.then_some(true)
                );
                assert_eq!(
                    meta.get("previousPromptId")
                        .and_then(|value| value.as_str()),
                    opted_in.then_some("prior")
                );
                let outcome = if opted_in {
                    Err(acp::Error::invalid_params().data(serde_json::json!({
                        "kind": "stale_prompt_cancel"
                    })))
                } else {
                    Ok(())
                };
                request.response_tx.send(outcome).expect("cancel receipt");
            };
            let (outcome, ()) = tokio::join!(request, respond);
            if from_user && prompt_id.is_some() {
                assert!(outcome
                    .unwrap_err()
                    .to_string()
                    .contains("所选消息已结束或切换"));
            } else {
                outcome.unwrap();
            }
        }
    }

    #[test]
    fn desktop_advertises_interactive_folder_trust_under_capability_meta() {
        let value = serde_json::to_value(desktop_client_capabilities())
            .expect("serialize client capabilities");
        assert_eq!(
            value["_meta"]["echo.agent/folderTrust"]["interactive"],
            true
        );
        assert_eq!(value["terminal"], false);
    }

    #[test]
    fn desktop_initialize_identity_matches_runtime_client_type() {
        let meta = desktop_client_meta();
        assert_eq!(meta["clientType"], "echo_agent_desktop");
        assert_eq!(meta["clientIdentifier"], DESKTOP_CLIENT_IDENTIFIER);
        assert_eq!(meta["clientVersion"], env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn session_permission_meta_explicitly_covers_every_mode() {
        let ask = permission_mode_meta("ask");
        assert_eq!(ask["yoloMode"], false);
        assert_eq!(ask["autoMode"], false);

        let auto = permission_mode_meta("auto");
        assert_eq!(auto["yoloMode"], false);
        assert_eq!(auto["autoMode"], true);

        let always = permission_mode_meta("always-approve");
        assert_eq!(always["yoloMode"], true);
        assert_eq!(always["autoMode"], false);
    }

    #[test]
    fn injected_automation_mcp_server_is_authenticated_and_session_bound() {
        let value = serde_json::to_value(authenticated_automation_mcp_server(
            "http://127.0.0.1:4321/mcp".into(),
            "Bearer automation-token".into(),
        ))
        .expect("serialize automation MCP server");
        let encoded = value.to_string();
        assert!(encoded.contains(crate::automation::AUTH_HEADER));
        assert!(encoded.contains("Bearer automation-token"));
        assert!(encoded.contains(crate::automation::SESSION_HEADER));
        assert!(encoded.contains("${session_id}"));
    }

    #[tokio::test]
    async fn restored_session_receives_the_same_fresh_local_mcp_seed_as_new_sessions() {
        let registrations = std::array::from_fn(|index| {
            Some((
                format!("http://127.0.0.1:{}/mcp", 62001 + index),
                format!("Bearer current-process-{index}"),
            ))
        });
        let servers = desktop_mcp_servers_from_registration(registrations);
        let new_request = new_session_request(
            Path::new("/workspace"),
            Some("model-a"),
            Some("high"),
            "auto",
            servers.clone(),
        );
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move {
            load_session_with_servers(
                &client.tx,
                "restored-session",
                Path::new("/workspace"),
                "auto",
                servers,
                None,
                None,
            )
            .await
        });
        let message = agent.rx.recv().await.expect("load request");
        let echo_agent_acp::AcpAgentMessage::LoadSession(arguments) = message else {
            panic!("expected LoadSession request")
        };
        assert_eq!(arguments.request.session_id.0.as_ref(), "restored-session");
        assert_eq!(arguments.request.cwd, Path::new("/workspace"));
        assert_eq!(
            serde_json::to_value(&arguments.request.mcp_servers).unwrap(),
            serde_json::to_value(&new_request.mcp_servers).unwrap()
        );
        assert_eq!(arguments.request.mcp_servers.len(), 3);
        let meta = arguments
            .request
            .meta
            .as_ref()
            .expect("load permission metadata");
        assert_eq!(meta, &permission_mode_meta("auto"));
        let new_meta = new_request.meta.as_ref().unwrap();
        assert_eq!(new_meta["modelId"], "model-a");
        assert_eq!(new_meta["reasoningEffort"], "high");
        for (index, server) in arguments.request.mcp_servers.iter().enumerate() {
            let acp::McpServer::Http(server) = server else {
                panic!("local server must be HTTP")
            };
            assert_eq!(
                server.url,
                format!("http://127.0.0.1:{}/mcp", 62001 + index)
            );
            assert!(server
                .headers
                .iter()
                .any(|header| header.name == "Authorization"
                    && header.value == format!("Bearer current-process-{index}")));
            if server.name == crate::office_mcp::MCP_SERVER_NAME
                || server.name == crate::automation::MCP_SERVER_NAME
            {
                let expected_header = if server.name == crate::office_mcp::MCP_SERVER_NAME {
                    crate::office_mcp::SESSION_HEADER
                } else {
                    crate::automation::SESSION_HEADER
                };
                assert!(server.headers.iter().any(
                    |header| header.name == expected_header && header.value == "${session_id}"
                ));
            }
        }
        arguments
            .response_tx
            .send(Ok(acp::LoadSessionResponse::new()))
            .expect("load response");
        let attachment = task.await.expect("load task").expect("load success");
        assert!(attachment.model_id.is_none());
        assert!(attachment.active_prompt_id.is_none());
    }

    #[tokio::test]
    async fn desktop_recovery_uses_the_saved_cursor_and_attaches_the_runtime_prompt() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move {
            load_session_with_servers(
                &client.tx,
                "restored-session",
                Path::new("/workspace"),
                "ask",
                Vec::new(),
                Some("restored-session-55"),
                None,
            )
            .await
        });
        let message = agent.rx.recv().await.expect("load request");
        let echo_agent_acp::AcpAgentMessage::LoadSession(call) = message else {
            panic!("expected LoadSession request");
        };
        let meta = call.request.meta.as_ref().unwrap();
        assert_eq!(meta["cursor"], "restored-session-55");
        assert_eq!(meta["desktopCatchup"], true);
        call.response_tx
            .send(Ok(acp::LoadSessionResponse::new().meta(Some(
                serde_json::Map::from_iter([(
                    "echo.agent/runningPromptId".into(),
                    serde_json::json!("active-prompt"),
                )]),
            ))))
            .unwrap();
        assert_eq!(
            task.await.unwrap().unwrap().active_prompt_id.as_deref(),
            Some("active-prompt")
        );
    }

    #[test]
    fn echo_catalog_includes_office_live_information_and_task_dispatch() {
        let tools = assistant_integration_tools();
        for tool in [
            "echoagent-office__office_create",
            "echoagent-office__office_revise_docx",
            "echoagent-office__office_calculate",
            "echoagent-office__assistant_task_action",
            "echoagent-live-info__weather_forecast",
            "echoagent-live-info__search_web",
        ] {
            assert!(tools.iter().any(|name| name == tool), "missing {tool}");
        }
        assert!(tools
            .iter()
            .all(|name| { echo_agent_runtime::assistant_tools::allowed(name) }));
    }

    #[test]
    fn unregistered_local_mcp_services_are_not_faked_by_the_shared_seed() {
        assert!(desktop_mcp_servers_from_registration([None, None, None]).is_empty());
        let servers = desktop_mcp_servers_from_registration([
            None,
            Some((
                "http://127.0.0.1:63000/mcp".into(),
                "Bearer office-only".into(),
            )),
            None,
        ]);
        assert_eq!(servers.len(), 1);
        let acp::McpServer::Http(server) = &servers[0] else {
            panic!("expected HTTP")
        };
        assert_eq!(server.name, crate::office_mcp::MCP_SERVER_NAME);
    }

    #[tokio::test]
    async fn set_session_mode_sends_idempotent_standard_acp_request() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move { set_session_mode(&client.tx, "s-1", true).await });
        let message = agent.rx.recv().await.expect("set mode request");
        let echo_agent_acp::AcpAgentMessage::SetSessionMode(arguments) = message else {
            panic!("expected SetSessionMode request")
        };
        assert_eq!(arguments.request.session_id.0.as_ref(), "s-1");
        assert_eq!(arguments.request.mode_id.0.as_ref(), "plan");
        arguments
            .response_tx
            .send(Ok(acp::SetSessionModeResponse::default()))
            .expect("set mode response");
        task.await
            .expect("set mode task")
            .expect("set mode success");
    }

    #[tokio::test]
    async fn set_session_mode_id_preserves_native_ask_mode() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task =
            tokio::spawn(async move { set_session_mode_id(&client.tx, "s-ask", "ask").await });
        let message = agent.rx.recv().await.expect("set mode request");
        let echo_agent_acp::AcpAgentMessage::SetSessionMode(arguments) = message else {
            panic!("expected SetSessionMode request")
        };
        assert_eq!(arguments.request.session_id.0.as_ref(), "s-ask");
        assert_eq!(arguments.request.mode_id.0.as_ref(), "ask");
        arguments
            .response_tx
            .send(Ok(acp::SetSessionModeResponse::default()))
            .expect("set mode response");
        task.await
            .expect("set mode task")
            .expect("set mode success");
    }

    #[tokio::test]
    async fn prompt_rate_limit_does_not_resubmit_the_whole_user_turn() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let tx = client.tx;
        let task = tokio::spawn(async move {
            prompt_with_attachments(&tx, "session-1", "hello", &[], None, None, false).await
        });

        let message = agent.rx.recv().await.expect("prompt request");
        let echo_agent_acp::AcpAgentMessage::Prompt(arguments) = message else {
            panic!("expected Prompt request");
        };
        arguments
            .response_tx
            .send(Err(
                acp::Error::new(-32003, "rate limited").data(serde_json::json!({ "status": 429 }))
            ))
            .expect("rate-limit response");

        let result = tokio::time::timeout(std::time::Duration::from_millis(250), task)
            .await
            .expect("prompt handler must return instead of scheduling a whole-turn retry")
            .expect("prompt task");
        assert!(result.is_err());
        assert!(
            agent.rx.try_recv().is_err(),
            "prompt must be sent exactly once"
        );
    }

    #[tokio::test]
    async fn prompt_send_now_stamps_atomic_replacement_metadata() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let tx = client.tx;
        let task = tokio::spawn(async move {
            prompt_with_attachments(
                &tx,
                "session-1",
                "2",
                &[],
                Some("2"),
                Some("01990f7d-0000-7000-8000-000000000001"),
                true,
            )
            .await
        });

        let message = agent.rx.recv().await.expect("prompt request");
        let echo_agent_acp::AcpAgentMessage::Prompt(arguments) = message else {
            panic!("expected Prompt request");
        };
        let meta = arguments.request.meta.as_ref().expect("prompt metadata");
        assert_eq!(
            meta.get("promptId").and_then(serde_json::Value::as_str),
            Some("01990f7d-0000-7000-8000-000000000001")
        );
        assert_eq!(
            meta.get("sendNow").and_then(serde_json::Value::as_bool),
            Some(true)
        );
        arguments
            .response_tx
            .send(Ok(acp::PromptResponse::new(acp::StopReason::EndTurn)))
            .expect("prompt response");
        task.await.expect("prompt task").expect("prompt success");
    }

    #[tokio::test]
    async fn model_ids_reads_the_runtime_catalog() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move { model_ids(&client.tx).await });

        let message = agent.rx.recv().await.expect("models/list request");
        let echo_agent_acp::AcpAgentMessage::ExtMethod(arguments) = message else {
            panic!("expected ExtMethod");
        };
        assert_eq!(arguments.request.method.as_ref(), "echo.agent/models/list");
        let model_state = acp::SessionModelState::new(
            "model-a",
            vec![
                acp::ModelInfo::new("model-b", "Model B"),
                acp::ModelInfo::new("model-a", "Model A"),
            ],
        );
        arguments
            .response_tx
            .send(Ok(acp::ExtResponse::new(crate::ext::raw_params(
                &serde_json::json!({ "result": model_state }),
            ))))
            .expect("models/list response");

        assert_eq!(
            task.await.expect("model list task").expect("model list"),
            vec!["model-a".to_string(), "model-b".to_string()]
        );
    }

    #[tokio::test]
    async fn prompt_prediction_preserves_scope_and_never_sends_a_prompt() {
        for wrapped in [false, true] {
            let (client, mut agent) = echo_agent_acp::acp_channels();
            let task = tokio::spawn(async move {
                suggest_prompt(&client.tx, "中文会话", 42, Some("configured-small")).await
            });
            let echo_agent_acp::AcpAgentMessage::ExtMethod(arguments) =
                agent.rx.recv().await.unwrap()
            else {
                panic!("prediction must use an extension, never admit a prompt");
            };
            assert_eq!(
                arguments.request.method.as_ref(),
                "echo.agent/suggestPrompt"
            );
            let params: serde_json::Value =
                serde_json::from_str(arguments.request.params.get()).unwrap();
            assert_eq!(
                params,
                serde_json::json!({"sessionId":"中文会话", "generation":42, "model":"configured-small"})
            );
            let payload = serde_json::json!({"suggestion":"按这个方案实现", "generation":42});
            let response = if wrapped {
                serde_json::json!({"result":payload})
            } else {
                payload
            };
            arguments
                .response_tx
                .send(Ok(acp::ExtResponse::new(crate::ext::raw_params(&response))))
                .unwrap();
            let result = task.await.unwrap().unwrap();
            assert_eq!(result.suggestion.as_deref(), Some("按这个方案实现"));
            assert_eq!(result.generation, 42);
            assert!(agent.rx.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn close_session_checks_owned_cleanup_outcome() {
        for (outcome, succeeds) in [
            ("closed", true),
            ("notResident", true),
            ("superseded", false),
        ] {
            let (client, mut agent) = echo_agent_acp::acp_channels();
            let task = tokio::spawn(async move { close_session(&client.tx, "expired-run").await });
            let echo_agent_acp::AcpAgentMessage::ExtMethod(request) =
                agent.rx.recv().await.unwrap()
            else {
                panic!("timeout cleanup must close the session, including background work");
            };
            assert_eq!(request.request.method.as_ref(), "echo.agent/session/close");
            let params: serde_json::Value =
                serde_json::from_str(request.request.params.get()).unwrap();
            assert_eq!(params["sessionId"], "expired-run");
            request
                .response_tx
                .send(Ok(acp::ExtResponse::new(crate::ext::raw_params(
                    &serde_json::json!({"result": {"success": true, "outcome": outcome}}),
                ))))
                .unwrap();
            assert_eq!(task.await.unwrap().is_ok(), succeeds);
        }
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move { close_session(&client.tx, "expired-run").await });
        let echo_agent_acp::AcpAgentMessage::ExtMethod(request) = agent.rx.recv().await.unwrap()
        else {
            panic!()
        };
        request
            .response_tx
            .send(Ok(acp::ExtResponse::new(crate::ext::raw_params(
                &serde_json::json!({"result": null, "error": "cleanup failed"}),
            ))))
            .unwrap();
        assert!(task
            .await
            .unwrap()
            .unwrap_err()
            .to_string()
            .contains("cleanup failed"));
    }

    #[test]
    fn document_attachment_keeps_model_reference_and_replay_metadata() {
        let attachments = vec!["/tmp/AI数据集平台-数据回流方案.docx".to_string()];
        let blocks = build_prompt_blocks(
            "<system-reminder>hidden</system-reminder>\n\n请优化文档",
            &attachments,
            Some("请优化文档"),
        )
        .expect("document attachment should not require reading the file");

        let acp::ContentBlock::Text(text) = &blocks[0] else {
            panic!("first prompt block must be text");
        };
        assert!(text.text.contains("- @/tmp/AI数据集平台-数据回流方案.docx"));
        let meta = text.meta.as_ref().expect("replay metadata");
        assert_eq!(
            meta.get("displayText"),
            Some(&serde_json::json!("请优化文档"))
        );
        assert_eq!(
            meta.get("echoAgentAttachments"),
            Some(&serde_json::json!(attachments)),
        );
    }

    #[test]
    fn image_attachment_is_bounded_before_encoding() {
        let dir = tempfile::tempdir().expect("temp dir");
        let image = dir.path().join("large.png");
        let file = std::fs::File::create(&image).expect("create image");
        file.set_len(MAX_IMAGE_ATTACHMENT_BYTES + 1)
            .expect("make sparse image");
        let error = build_prompt_blocks("inspect", &[image.to_string_lossy().into_owned()], None)
            .expect_err("oversized image must be rejected");
        assert!(error.to_string().contains("exceeds 20MB"));
    }

    #[cfg(unix)]
    #[test]
    fn image_attachment_rejects_symbolic_links() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().expect("temp dir");
        let target = dir.path().join("target.png");
        let link = dir.path().join("link.png");
        std::fs::write(&target, b"image").expect("write image");
        symlink(&target, &link).expect("create link");
        let error = build_prompt_blocks("inspect", &[link.to_string_lossy().into_owned()], None)
            .expect_err("image symlink must be rejected");
        assert!(error.to_string().contains("regular file"));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "two fresh processes, an isolated profile, and an operator-supplied model endpoint"]
    async fn automation_runtime_recovery_real_model() {
        use echo_agent_acp::AcpClientMessage;
        use std::time::Duration;
        const COMMAND: &str =
            "/usr/bin/printf 'ECHO_RECOVERY_EXTERNAL\\n' | /usr/bin/tee -a recovery-proof.txt";
        let home = crate::paths::redirected_data_home().expect("isolated data home");
        assert!(home.starts_with("/private/tmp") || home.starts_with("/tmp"));
        assert!(home
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("echo-runtime-recovery-"));
        let phase = std::env::var("ECHO_AUTOMATION_RECOVERY_PHASE").unwrap();
        assert!(matches!(phase.as_str(), "first" | "resume"));
        let cwd = home.join("workspace");
        let mut handle = spawn_agent_runtime().unwrap();
        let mut rx = std::mem::replace(&mut handle.rx, echo_agent_acp::acp_channels().0.rx);
        let first = phase == "first";
        let updates = tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                match message {
                    AcpClientMessage::SessionNotification(args) => {
                        let _ = args.response_tx.send(Ok(()));
                    }
                    AcpClientMessage::ExtNotification(args) => {
                        let _ = args.response_tx.send(Ok(()));
                    }
                    AcpClientMessage::RequestPermission(args) => {
                        let command = args
                            .request
                            .tool_call
                            .fields
                            .raw_input
                            .as_ref()
                            .and_then(|input| input.get("command"))
                            .and_then(serde_json::Value::as_str);
                        let approved = if first && command == Some(COMMAND) {
                            args.request
                                .options
                                .iter()
                                .find(|option| option.kind == acp::PermissionOptionKind::AllowOnce)
                        } else {
                            None
                        };
                        let outcome =
                            approved.map_or(acp::RequestPermissionOutcome::Cancelled, |option| {
                                acp::RequestPermissionOutcome::Selected(
                                    acp::SelectedPermissionOutcome::new(option.option_id.clone()),
                                )
                            });
                        let _ = args
                            .response_tx
                            .send(Ok(acp::RequestPermissionResponse::new(outcome)));
                    }
                    _ => {}
                }
            }
        });
        let init = initialize(&handle.tx).await.unwrap();
        let model_id = init.default_model_id.as_deref().unwrap();
        assert_eq!(model_id, "recovery/real");
        let proof = cwd.join("recovery-proof.txt");
        let binding = home.join("first-session");
        if first {
            let catalog = crate::providers::providers_list().unwrap();
            let eligible = catalog
                .models
                .iter()
                .map(|model| model.model_id.as_str())
                .collect();
            let candidates = crate::harness::commands::automation_route(
                &catalog,
                "recovery/unavailable",
                &eligible,
                4096,
                true,
                true,
            );
            let verified_model =
                crate::harness::commands::verify_automation_model_route(candidates)
                    .await
                    .unwrap();
            assert_eq!(verified_model, model_id);
            let session_id = new_session_with_options(
                &handle.tx,
                &cwd,
                Some(&verified_model),
                None,
                Some("default"),
            )
            .await
            .unwrap();
            let prompt_id = uuid::Uuid::now_v7().to_string();
            let admission = HostPromptAdmission::begin(&session_id, &prompt_id).unwrap();
            std::fs::write(&binding, format!("{session_id}\n{prompt_id}")).unwrap();
            let prompt = format!(
                "Use the shell tool exactly once with the exact command from the following line:\n{COMMAND}\nWhen the command returns, report ECHO_RECOVERY_EXTERNAL."
            );
            let completion = tokio::time::timeout(
                Duration::from_secs(110),
                prompt_for_automation(
                    &handle.tx,
                    &admission,
                    &session_id,
                    &prompt_id,
                    &prompt,
                    AutomationPromptOptions {
                        checkpoint: true,
                        ..Default::default()
                    },
                ),
            )
            .await;
            panic!("first Runtime was expected to be terminated by the driver at the durable checkpoint: timeout={}", completion.is_err());
        } else {
            let binding = std::fs::read_to_string(&binding).unwrap();
            let (session_id, original_prompt_id) = binding.split_once('\n').unwrap();
            let paths = echo_agent_runtime::session::persistence::session_history_paths(
                session_id,
                cwd.to_str(),
            )
            .unwrap();
            assert_eq!(paths.len(), 1);
            assert_eq!(
                std::fs::read_to_string(paths[0].join("desktop-automation-checkpoint")).unwrap(),
                original_prompt_id
            );
            assert_eq!(
                std::fs::read_to_string(&proof).unwrap(),
                "ECHO_RECOVERY_EXTERNAL\n"
            );
            load_session(&handle.tx, session_id, &cwd, "default")
                .await
                .unwrap();
            set_session_model(&handle.tx, session_id, model_id)
                .await
                .unwrap();
            let prompt_id = uuid::Uuid::now_v7().to_string();
            let admission = HostPromptAdmission::begin(session_id, &prompt_id).unwrap();
            let completion = tokio::time::timeout(Duration::from_secs(80), prompt_for_automation(
                &handle.tx, &admission, session_id, &prompt_id,
                "The original turn was interrupted. From the previous command result, return the exact marker that it wrote. Do not use tools.",
                AutomationPromptOptions {
                    recovering: true,
                    ..Default::default()
                },
            )).await.unwrap().unwrap();
            assert_eq!(
                crate::harness::bridge::completion_disposition(&completion),
                crate::harness::bridge::CompletionDisposition::Success
            );
            assert_eq!(
                std::fs::read_to_string(&proof).unwrap(),
                "ECHO_RECOVERY_EXTERNAL\n"
            );
            let transcript = std::fs::read_to_string(paths[0].join("updates.jsonl")).unwrap();
            let output = transcript
                .lines()
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                .filter_map(|entry| {
                    let params = &entry["params"];
                    if params["_meta"]["promptId"].as_str() != Some(prompt_id.as_str())
                        || params["update"]["sessionUpdate"] != "agent_message_chunk"
                    {
                        return None;
                    }
                    params["update"]["content"]["text"]
                        .as_str()
                        .map(str::to_owned)
                })
                .collect::<String>();
            assert!(
                output.contains("ECHO_RECOVERY_EXTERNAL"),
                "the resumed model did not recover the tool result"
            );
        }
        handle.cancel.cancel();
        if let Some(thread) = handle.thread.take() {
            tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap())
                .await
                .unwrap();
        }
        updates.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "explicit isolated home and stalled loopback model; run scripts/test-memory-shutdown.mjs"]
    async fn memory_shutdown_checkpoints_and_cancels_a_stalled_model() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        let home = crate::paths::redirected_data_home().expect("isolated data home");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config_path = home.join("config.toml");
        let config = std::fs::read_to_string(&config_path).unwrap();
        assert!(config.contains("synthetic-no-model-calls"));
        std::fs::write(
            &config_path,
            config.replace(
                "http://127.0.0.1:9/v1",
                &format!("http://{}/v1", listener.local_addr().unwrap()),
            ),
        )
        .unwrap();
        let (started, request_started) = tokio::sync::oneshot::channel();
        let stalled = tokio::spawn(async move {
            let mut extraction_attempts = 0;
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut bytes = [0u8; 4096];
                loop {
                    let n = socket.read(&mut bytes).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&bytes[..n]);
                    assert!(request.len() < 1024 * 1024);
                    if let Some(end) = request.windows(4).position(|v| v == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                let (key, value) = line.split_once(':')?;
                                key.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                if String::from_utf8_lossy(&request).contains("Now write the memory summary") {
                    extraction_attempts += 1;
                    if extraction_attempts == 1 {
                        // A completed model response with invalid extraction data
                        // fails the job without provoking HTTP/provider retries.
                        let body = concat!(
                            "data: {\"id\":\"review\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"invalid memory extraction\"},\"finish_reason\":null}]}\n\n",
                            "data: {\"id\":\"review\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n"
                        );
                        socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
                        continue;
                    }
                    let _ = started.send(());
                    // Stall the idle retry: this session received no new chat.
                    while socket.read(&mut bytes).await.unwrap_or(0) > 0 {}
                    break;
                }
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}").await.unwrap();
            }
        });
        // Memory skips ephemeral CWDs. Keep only this synthetic workspace in
        // the repository's ignored Cargo target; all agent data uses TempDir.
        let target = std::env::current_dir().unwrap().join("target");
        std::fs::create_dir_all(&target).unwrap();
        let workspace = tempfile::Builder::new()
            .prefix("memory-shutdown-")
            .tempdir_in(target)
            .unwrap();
        let cwd = workspace.path();
        let launch = || tokio::task::spawn_blocking(spawn_agent_runtime);
        let mut first = launch().await.unwrap().unwrap();
        let init = initialize(&first.tx).await.unwrap();
        let sid =
            new_session_with_options(&first.tx, cwd, init.default_model_id.as_deref(), None, None)
                .await
                .unwrap();
        let storage = echo_agent_memory::MemoryStorage::new(cwd, None);
        assert!(!storage.is_ephemeral());
        // Simulate a concurrent writer in the real memory index. The final
        // session write is required, but an optional chunk-count metric must
        // never keep the persistence acknowledgement waiting for SQLite.
        let index = rusqlite::Connection::open_with_flags(
            storage.index_path(),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )
        .unwrap();
        index
            .query_row("SELECT COUNT(*) FROM chunks", [], |row| {
                row.get::<_, i64>(0)
            })
            .expect("the fixture must lock the initialized memory index");
        index
            .execute_batch("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;")
            .unwrap();
        first.cancel.cancel();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            first.shutdown_complete.wait_for(|done| *done),
        )
        .await
        .expect("shutdown did not acknowledge durable session saves while the index was locked")
        .unwrap();
        index.execute_batch("ROLLBACK;").unwrap();
        drop(index);
        if let Some(thread) = first.thread.take() {
            tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap())
                .await
                .unwrap();
        }
        let job = echo_agent_runtime::session::memory::pending::PendingMemory {
            source_id: sid.clone(),
            history: vec![echo_agent_runtime::sampling::ConversationItem::user(
                "Remember this synthetic project preference for the shutdown regression.",
            )],
            conversation_len: 1,
            queued_at: chrono::Utc::now().timestamp(),
            trigger: None,
        };
        echo_agent_runtime::session::memory::pending::checkpoint(&storage, &job).unwrap();
        let mut second = launch().await.unwrap().unwrap();
        initialize(&second.tx).await.unwrap();
        load_session(&second.tx, &sid, cwd, "default")
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), request_started)
            .await
            .expect("failed recovery was not retried in an unchanged session")
            .unwrap();
        let started = std::time::Instant::now();
        second.cancel.cancel();
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            second.shutdown_complete.wait_for(|done| *done),
        )
        .await
        .expect("shutdown waited for the stalled memory model")
        .unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(3));
        if let Some(thread) = second.thread.take() {
            tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap())
                .await
                .unwrap();
        }
        tokio::time::timeout(std::time::Duration::from_secs(2), stalled)
            .await
            .expect("memory HTTP request survived Runtime shutdown")
            .unwrap();
        assert_eq!(
            std::fs::read_dir(storage.workspace_dir().join("pending"))
                .unwrap()
                .count(),
            1
        );
        assert_eq!(
            echo_agent_memory::records::activity(&storage).outcome,
            "queued"
        );
    }

    fn receive_no_model_notifications(mut rx: AcpClientRx) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                match message {
                    echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                        let _ = args.response_tx.send(Ok(()));
                    }
                    echo_agent_acp::AcpClientMessage::ExtNotification(args) => {
                        let _ = args.response_tx.send(Ok(()));
                    }
                    unexpected => panic!("unexpected no-model client request: {unexpected:?}"),
                }
            }
        })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires isolated data and a synthetic loopback model; run pnpm test:runtime-smoke"]
    async fn resident_runtime_enforces_model_policy_at_dispatch() {
        use axum::{
            extract::State, http::HeaderMap, response::Redirect, routing::post, Json, Router,
        };
        use echo_agent_tools::implementations::web_search::{
            client::WebSearchClient, WebSearchConfig,
        };
        use serde_json::Value;

        const BLOCKED_PROMPT: &str = "blocked-model-policy-fixture";
        const BLOCKED_SEARCH: &str = "blocked-model-policy-search";
        const PREDICTOR_ID: &str = "review/predict";
        const PREDICTION: &str = "核对生成结果";
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        let home = crate::paths::redirected_data_home().expect("isolated data home");
        let config_path = home.join("config.toml");
        let config = std::fs::read_to_string(&config_path).unwrap();
        assert!(config.contains("synthetic-no-model-calls"));
        assert!(config.contains("https://127.0.0.1:9/v1"));

        async fn reply(
            State(requests): State<Arc<Mutex<Vec<Value>>>>,
            Json(body): Json<Value>,
        ) -> impl axum::response::IntoResponse {
            requests.lock().unwrap().push(body);
            (
                [("content-type", "text/event-stream")],
                concat!(
                    "data: {\"id\":\"policy-fixture\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"allowed model fixture\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"id\":\"policy-fixture\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n"
                ),
            )
        }

        async fn search(
            State(requests): State<Arc<Mutex<Vec<Value>>>>,
            Json(body): Json<Value>,
        ) -> Redirect {
            requests.lock().unwrap().push(body);
            Redirect::temporary("/v1/chat/completions")
        }

        async fn predict(
            State(requests): State<Arc<Mutex<Vec<Value>>>>,
            headers: HeaderMap,
            Json(body): Json<Value>,
        ) -> impl axum::response::IntoResponse {
            assert_eq!(headers["x-api-key"], "synthetic-prediction-key");
            assert!(!headers.contains_key("authorization"));
            assert_eq!(body["model"], "small-predictor");
            assert!(body.to_string().contains("allowed-model-policy-fixture"));
            requests.lock().unwrap().push(body);
            (
                [("content-type", "text/event-stream")],
                concat!(
                    "data: {\"type\":\"message_start\",\"message\":{\"id\":\"pred_fixture\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"model\":\"small-predictor\",\"stop_reason\":null,\"usage\":{\"input_tokens\":10,\"output_tokens\":0}}}\n\n",
                    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"核对生成结果\"}}\n\n",
                    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\n",
                    "data: {\"type\":\"message_stop\"}\n\n"
                ),
            )
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let base_url = format!("http://{address}/v1");
        let mut config = config.replace("https://127.0.0.1:9/v1", &base_url);
        config.push_str(&format!(
            r#"
[model_providers.prediction]
provider_kind = "custom"
base_url = "http://{address}/prediction/v1"
api_key = "synthetic-prediction-key"
api_backend = "messages"
auth_scheme = "x_api_key"
[model."{PREDICTOR_ID}"]
model = "small-predictor"
model_provider = "prediction"
max_completion_tokens = 1024
"#
        ));
        crate::paths::write_private_file(&config_path, config.as_bytes()).unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/v1/chat/completions", post(reply))
            .route("/v1/responses", post(search))
            .route("/prediction/v1/messages", post(predict))
            .with_state(Arc::clone(&requests));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let policy = home.join("echoagent-policy.json");
        let save_whitelist = |models: &[&str]| {
            let policy_body = serde_json::json!({
                "rules": [{ "type": "model-whitelist", "value": models }]
            });
            crate::paths::write_private_file(&policy, policy_body.to_string().as_bytes()).unwrap();
        };
        save_whitelist(&["review/mock", PREDICTOR_ID]);

        let workspace = tempfile::tempdir().unwrap();
        let handle = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .unwrap();
        let receiver = receive_no_model_notifications(handle.rx);
        let init = initialize(&handle.tx).await.unwrap();
        assert_eq!(init.default_model_id.as_deref(), Some("review/mock"));
        let session_id = new_session_with_options(&handle.tx, workspace.path(), None, None, None)
            .await
            .unwrap();
        let send = |text| {
            let request =
                prepare_mode_prompt(&session_id, text, &[], None, None, false, Some("ask"))
                    .unwrap();
            tokio::time::timeout(
                std::time::Duration::from_secs(25),
                enqueue_prepared_prompt(&handle.tx, request).unwrap(),
            )
        };
        let allowed = send("allowed-model-policy-fixture").await.unwrap().unwrap();
        assert_eq!(allowed.stop_reason, acp::StopReason::EndTurn);
        assert!(requests.lock().unwrap().iter().any(|body| {
            body["model"] == "mock" && body.to_string().contains("allowed-model-policy-fixture")
        }));
        let suggestion = suggest_prompt(&handle.tx, &session_id, 7, Some(PREDICTOR_ID))
            .await
            .unwrap();
        assert_eq!(suggestion.generation, 7);
        assert_eq!(suggestion.suggestion.as_deref(), Some(PREDICTION));
        save_whitelist(&["review/mock"]);
        let blocked_suggestion = suggest_prompt(&handle.tx, &session_id, 8, Some(PREDICTOR_ID))
            .await
            .unwrap();
        assert_eq!(blocked_suggestion.generation, 8);
        assert!(blocked_suggestion.suggestion.is_none());
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|body| body["model"] == "small-predictor")
                .count(),
            1,
        );
        let web_search = WebSearchClient::new(
            &WebSearchConfig::Enabled {
                api_key: "synthetic-no-model-calls".into(),
                base_url,
                model: "mock".into(),
                catalog_model_id: Some("review/mock".into()),
                extra_headers: Default::default(),
                alpha_test_key: None,
                allowed_domains: None,
                excluded_domains: None,
            },
            None,
        )
        .unwrap();
        let redirect = web_search
            .search("allowed-model-policy-search", None)
            .await
            .unwrap_err();
        assert!(redirect.to_string().contains("307"), "{redirect}");
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|body| {
                    body["model"] == "mock" && body["input"] == "allowed-model-policy-search"
                })
                .count(),
            1,
            "web search must reach only its resolved route"
        );

        save_whitelist(&[]);
        let error = send(BLOCKED_PROMPT).await.unwrap().unwrap_err();
        assert!(
            error.to_string().contains("模型请求未通过当前使用策略")
                && error.to_string().contains("消息尚未发送"),
            "{error:#}"
        );
        let search_error = web_search
            .search_with_titles(BLOCKED_SEARCH, None)
            .await
            .unwrap_err();
        assert!(
            search_error
                .to_string()
                .contains("模型请求未通过当前使用策略"),
            "{search_error}"
        );
        assert!(requests.lock().unwrap().iter().all(|body| {
            let body = body.to_string();
            !body.contains(BLOCKED_PROMPT) && !body.contains(BLOCKED_SEARCH)
        }));
        save_whitelist(&["review/mock"]);
        let restored = send("same-resident-model-restored").await.unwrap().unwrap();
        assert_eq!(restored.stop_reason, acp::StopReason::EndTurn);
        assert!(requests.lock().unwrap().iter().any(|body| {
            body["model"] == "mock" && body.to_string().contains("same-resident-model-restored")
        }));

        handle.cancel.cancel();
        tokio::task::spawn_blocking(move || handle.thread.unwrap().join().unwrap().unwrap())
            .await
            .unwrap();
        receiver.abort();
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires isolated review/mock and a synthetic loopback provider"]
    async fn genui_first_turn_and_replay_in_echo_and_tasks() {
        use echo_agent_runtime::session::{genui, info::Info, persistence::session_dir};
        use serde_json::{json, Value};
        use tokio::time::{timeout, Duration};

        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        let home = crate::paths::redirected_data_home().expect("isolated runtime");
        assert!(std::fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .contains("review/mock"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        crate::providers::update_config(|config| {
            config["model_providers"]["review"]["base_url"] =
                toml::Value::String(format!("http://{address}/v1"));
            Ok(())
        })
        .unwrap();
        let route = axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
            let available = body["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|t| t["function"]["name"] == "render_ui"));
            let done = body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["role"] == "tool");
            let (delta, stop) = if available && !done {
                let args = json!({"mode":"declarative","title":"面板","fallbackText":"交互结果","content":{"type":"text","value":"genui-source-marker"}});
                (
                    json!({"role":"assistant","tool_calls":[{"index":0,"id":"call_panel","type":"function",
                    "function":{"name":"render_ui","arguments":args.to_string()}}]}),
                    "tool_calls",
                )
            } else {
                assert!(!body.to_string().contains("genui-source-marker"));
                (json!({"role":"assistant","content":"测试完成"}), "stop")
            };
            let chunk = |delta: Value, finish: Value| {
                json!({"id":"test","object":"chat.completion.chunk",
                "created":0,"model":"mock","choices":[{"index":0,"delta":delta,"finish_reason":finish}]})
            };
            let stream = format!(
                "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                chunk(delta, Value::Null),
                chunk(json!({}), json!(stop))
            );
            ([("content-type", "text/event-stream")], stream)
        });
        let router = axum::Router::new().route("/v1/chat/completions", route);
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let handle = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .unwrap();
        let mut rx = handle.rx;
        let (tx, mut widgets) = tokio::sync::mpsc::unbounded_channel();
        let events = tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                match message {
                    echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                        let body = serde_json::to_value(&args.request).unwrap();
                        if body["update"]["rawOutput"]["echoGenUI"].is_object() {
                            tx.send(body).unwrap();
                        }
                        let _ = args.response_tx.send(Ok(()));
                    }
                    echo_agent_acp::AcpClientMessage::ExtNotification(args) => {
                        let _ = args.response_tx.send(Ok(()));
                    }
                    _ => panic!("presentation should never require an external tool or permission"),
                }
            }
        });
        assert!(initialize(&handle.tx).await.unwrap().ok);
        let mut receipts = Vec::new();
        for assistant in [false, true] {
            let workspace = tempfile::tempdir().unwrap();
            let cwd = workspace.path().canonicalize().unwrap();
            let mut req = new_session_request(
                &cwd,
                Some("review/mock"),
                None,
                &crate::harness::permission_config::permission_mode_for_session(),
                vec![],
            );
            if assistant {
                req.meta.get_or_insert_with(Default::default).insert(
                    "echoagent.assistant".into(),
                    json!({"tools":assistant_integration_tools()}),
                );
            }
            let sid = send_new_session(&handle.tx, req).await.unwrap();
            let pid = uuid::Uuid::now_v7().to_string();
            let ticket = HostPromptAdmission::begin(&sid, &pid).unwrap();
            let mut prompt = prepare_mode_prompt(
                &sid,
                "创建一个交互面板",
                &[],
                None,
                Some(&pid),
                false,
                Some("ask"),
            )
            .unwrap();
            ticket.attach(&mut prompt);
            ticket.enable_genui();
            let response = enqueue_prepared_prompt(&handle.tx, prompt).unwrap();
            assert_eq!(
                timeout(Duration::from_secs(60), response)
                    .await
                    .unwrap()
                    .unwrap()
                    .stop_reason,
                acp::StopReason::EndTurn
            );
            let event = timeout(Duration::from_secs(5), widgets.recv())
                .await
                .expect("missing render_ui receipt")
                .unwrap();
            assert_eq!(event["sessionId"], sid);
            let receipt = &event["update"]["rawOutput"]["echoGenUI"];
            assert_eq!(receipt["promptId"], pid);
            assert_eq!(
                event["update"]["_meta"]["echo.agent/tool"]["name"],
                "render_ui"
            );
            let dir = session_dir(&Info {
                id: acp::SessionId::new(sid),
                cwd: cwd.to_string_lossy().into_owned(),
            });
            let data = genui::access(&dir, receipt, None).unwrap();
            assert_eq!(data.spec["content"]["value"], "genui-source-marker");
            if let Some(previous) = receipts.first() {
                assert!(genui::access(&dir, previous, None).is_err());
            }
            receipts.push(receipt.clone());
            let log = std::fs::read_to_string(dir.join("updates.jsonl")).unwrap();
            assert!(log.contains("echoGenUI"));
            assert!(!log.contains("genui-source-marker"));
        }
        handle.cancel.cancel();
        let thread = handle.thread.unwrap();
        tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap())
            .await
            .unwrap();
        events.await.unwrap();
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires isolated review/mock and a synthetic loopback provider"]
    async fn phase5_admitted_prompts_match_acp_history_and_durable_terminals_after_stop() {
        use crate::agent_admin::{
            kill_running_task, prompt_history_for_bound_workspace, RunningTaskSource,
        };
        use crate::harness::bridge::{
            completion_disposition, parse_complete_event, parse_live_durable_completion,
            CompletionDisposition,
        };
        use echo_agent_runtime::session::{info::Info, persistence::session_dir};
        use serde_json::Value;
        use std::time::Duration;
        use tokio::time::timeout;

        const NORMAL: &str = "phase5-finish-normal";
        const STALL: &str = "phase5-hold-until-stop";
        const ANSWER: &str = "phase5-model-output";
        const WAIT: Duration = Duration::from_secs(30);
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        let home = crate::paths::redirected_data_home().expect("isolated runtime");
        assert!(std::fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .contains("review/mock"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        crate::providers::update_config(|config| {
            config["model_providers"]["review"]["base_url"] =
                toml::Value::String(format!("http://{address}/v1"));
            Ok(())
        })
        .unwrap();
        let blocked = Arc::new(tokio::sync::Notify::new());
        let started = blocked.clone();
        let route = axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let started = started.clone();
            async move {
                assert_eq!(body["model"], "mock");
                if body.to_string().contains(STALL) {
                    started.notify_one();
                    std::future::pending::<()>().await;
                }
                (
                    [("content-type", "text/event-stream")],
                    concat!(
                        "data: {\"id\":\"review\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"phase5-model-output\"},\"finish_reason\":null}]}\n\n",
                        "data: {\"id\":\"review\",\"object\":\"chat.completion.chunk\",\"created\":0,\"model\":\"mock\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                        "data: [DONE]\n\n"
                    ),
                )
            }
        });
        let router = axum::Router::new().route("/v1/chat/completions", route);
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let handle = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .unwrap();
        let mut rx = handle.rx;
        let events = tokio::spawn(async move {
            let mut updates = Vec::new();
            let mut completed = Vec::new();
            while let Some(message) = rx.recv().await {
                match message {
                    echo_agent_acp::AcpClientMessage::SessionNotification(args) => {
                        updates.push(serde_json::to_value(&args.request).unwrap());
                        let _ = args.response_tx.send(Ok(()));
                    }
                    echo_agent_acp::AcpClientMessage::ExtNotification(args) => {
                        let params: Value =
                            serde_json::from_str(args.request.params.get()).unwrap();
                        match args.request.method.as_ref() {
                            "echo.agent/session/prompt_complete" => {
                                completed.push(parse_complete_event(&params))
                            }
                            "echo.agent/session_notification" | "echo.agent/session/update" => {
                                updates.push(params)
                            }
                            _ => {}
                        }
                        let _ = args.response_tx.send(Ok(()));
                    }
                    _ => panic!("unexpected ACP request in text-only fixture"),
                }
            }
            (updates, completed)
        });
        assert!(initialize(&handle.tx).await.unwrap().ok);
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().canonicalize().unwrap();
        let create = || new_session_with_options(&handle.tx, &cwd, Some("review/mock"), None, None);
        let sid = create().await.unwrap();
        let other = create().await.unwrap();
        let state = crate::harness::state::HarnessState::default();
        *state.tx.lock().unwrap() = Some(handle.tx.clone());
        for id in [&sid, &other] {
            state.record_session_workspace(id, &cwd).unwrap();
        }
        assert!(prompt_history_for_bound_workspace(&state, None)
            .await
            .unwrap()
            .is_empty());
        let (promoted, mut promotions) = tokio::sync::mpsc::unbounded_channel();
        let submit = |id: &str, text: &str| {
            let ticket = HostPromptAdmission::begin(&sid, id).unwrap();
            let mut prompt =
                prepare_mode_prompt(&sid, text, &[], None, Some(id), false, Some("ask")).unwrap();
            ticket.attach(&mut prompt);
            let notify = promoted.clone();
            let key = (sid.clone(), id.to_owned());
            ticket.on_promote(move || {
                notify.send(key).unwrap();
            });
            (ticket, enqueue_prepared_prompt(&handle.tx, prompt).unwrap())
        };
        let first = uuid::Uuid::now_v7().to_string();
        let second = uuid::Uuid::now_v7().to_string();
        let (ticket, response) = submit(&first, NORMAL);
        assert_eq!(
            timeout(WAIT, response).await.unwrap().unwrap().stop_reason,
            acp::StopReason::EndTurn
        );
        assert_eq!(promotions.try_recv().unwrap(), (sid.clone(), first.clone()));
        drop(ticket);
        let (ticket, response) = submit(&second, STALL);
        timeout(WAIT, blocked.notified())
            .await
            .expect("second prompt never reached model");
        assert_eq!(
            promotions.try_recv().unwrap(),
            (sid.clone(), second.clone())
        );
        // Neither a mismatched task parent nor a stale prompt may stop this actual turn.
        assert_eq!(
            kill_running_task(
                &handle.tx,
                other.clone(),
                sid.clone(),
                RunningTaskSource::Subagent
            )
            .await
            .unwrap_err(),
            "任务已结束或不存在"
        );
        assert!(cancel_from_user(&handle.tx, &sid, "esc", Some(&first))
            .await
            .unwrap_err()
            .is::<StalePromptCancel>());
        cancel_from_user(&handle.tx, &sid, "esc", Some(&second))
            .await
            .unwrap();
        assert_eq!(
            timeout(WAIT, response).await.unwrap().unwrap().stop_reason,
            acp::StopReason::Cancelled
        );
        drop(ticket);
        assert!(promotions.try_recv().is_err());
        assert_eq!(
            prompt_history_for_bound_workspace(&state, None)
                .await
                .unwrap(),
            [STALL, NORMAL]
        );
        assert_eq!(
            prompt_history_for_bound_workspace(&state, Some(1))
                .await
                .unwrap(),
            [STALL]
        );

        handle.cancel.cancel();
        let thread = handle.thread.unwrap();
        timeout(
            WAIT,
            tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap()),
        )
        .await
        .unwrap()
        .unwrap();
        let (live, completions) = timeout(WAIT, events).await.unwrap().unwrap();
        server.abort();
        let info = Info {
            id: acp::SessionId::new(sid.clone()),
            cwd: cwd.to_string_lossy().into_owned(),
        };
        let persisted = std::fs::read_to_string(session_dir(&info).join("updates.jsonl")).unwrap();
        let disk = persisted
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["params"].clone())
            .collect::<Vec<_>>();
        assert_eq!(completions.len(), 2);
        for updates in [&live, &disk] {
            let chunk = updates
                .iter()
                .find(|item| {
                    item["update"]["sessionUpdate"] == "agent_message_chunk"
                        && item["update"]["content"]["text"] == ANSWER
                })
                .expect("missing synthetic model chunk");
            assert_eq!(chunk["sessionId"], sid);
            assert_eq!(chunk["_meta"]["promptId"], first);
            let event_id = chunk["_meta"]["eventId"].as_str().unwrap();
            assert!(event_id.starts_with(&format!("{sid}-")));
            assert!(
                chunk["_meta"]["chunkId"].is_number() || chunk["_meta"]["chunkIdRange"].is_array()
            );
            assert!(disk
                .iter()
                .any(|entry| entry["_meta"]["eventId"] == event_id
                    && entry["_meta"]["promptId"] == first
                    && entry["update"] == chunk["update"]));
            let durable = updates
                .iter()
                .filter(|item| item["update"]["sessionUpdate"] == "turn_completed")
                .map(|item| {
                    parse_live_durable_completion(
                        item["sessionId"].as_str().unwrap(),
                        item,
                        &item["update"],
                    )
                    .unwrap()
                })
                .collect::<Vec<_>>();
            assert_eq!(durable.len(), 2);
            for pair in [&durable, &completions] {
                assert_eq!(pair[0].session_id, sid);
                assert_eq!(pair[0].prompt_id, first);
                assert_eq!(
                    completion_disposition(&pair[0]),
                    CompletionDisposition::Success
                );
                assert_eq!(pair[1].session_id, sid);
                assert_eq!(pair[1].prompt_id, second);
                assert_eq!(pair[1].cancel_trigger.as_deref(), Some("esc"));
                assert_eq!(
                    completion_disposition(&pair[1]),
                    CompletionDisposition::Stopped
                );
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires isolated review/mock and a loopback MCP server"]
    async fn phase5_mcp_tool_activation_is_local_until_global_extension_request() {
        use axum::{http::StatusCode, response::IntoResponse, Json};
        use serde_json::{json, Value};
        use std::time::Duration;

        async fn assert_tools(tx: &AcpAgentTx, id: &str, local: bool, global: bool) {
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    let list = crate::mcp::mcp_list_with_tx_cache(tx, Some(id.into()), false)
                        .await
                        .unwrap();
                    if let Some(server) = list.iter().find(|entry| entry.name == "fixture") {
                        let enabled = |name| {
                            server
                                .tools
                                .iter()
                                .find(|tool| tool.name == name)
                                .map(|tool| tool.enabled)
                        };
                        if enabled("local") == Some(local) && enabled("global") == Some(global) {
                            return;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .expect("MCP listing did not converge to the requested tool state");
        }

        let home = crate::paths::redirected_data_home().expect("isolated runtime");
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        let config_path = home.join("config.toml");
        assert!(std::fs::read_to_string(&config_path)
            .unwrap()
            .contains("review/mock"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = format!("http://{}/mcp", listener.local_addr().unwrap());
        let route = axum::routing::post(|Json(request): Json<Value>| async move {
            let Some(id) = request.get("id") else {
                return StatusCode::ACCEPTED.into_response();
            };
            let result =
                match request["method"].as_str().unwrap() {
                    "server/discover" => return Json(json!({
                        "jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}
                    }))
                    .into_response(),
                    "initialize" => json!({"protocolVersion":request["params"]["protocolVersion"],
                    "capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}),
                    "tools/list" => json!({"tools":[
                        {"name":"local","inputSchema":{"type":"object"}},
                        {"name":"global","inputSchema":{"type":"object"}}
                    ]}),
                    "ping" => json!({}),
                    method => panic!("unexpected tool execution: {method}"),
                };
            Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
        });
        let router = axum::Router::new().route("/mcp", route);
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        crate::providers::update_config(|config| {
            config.as_table_mut().unwrap().insert(
                "mcp_servers".into(),
                format!("[fixture]\nurl = {target:?}\nheaders = {{ Authorization = 'Bearer mock-fixture' }}")
                    .parse().unwrap(),
            );
            Ok(())
        }).unwrap();
        let runtime = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .unwrap();
        let receiver = receive_no_model_notifications(runtime.rx);
        assert!(initialize(&runtime.tx).await.unwrap().ok);
        let workspace = tempfile::tempdir().unwrap();
        let create = || {
            new_session_with_options(
                &runtime.tx,
                workspace.path(),
                Some("review/mock"),
                None,
                None,
            )
        };
        let a = create().await.unwrap();
        let state = crate::harness::state::HarnessState::default();
        state
            .record_session_workspace(&a, workspace.path())
            .unwrap();
        *state.tx.lock().unwrap() = Some(runtime.tx.clone());
        assert_tools(&runtime.tx, &a, true, true).await;
        let baseline = std::fs::read(&config_path).unwrap();
        crate::mcp::toggle_session_tool(&state, a.clone(), "fixture".into(), "local".into(), false)
            .await
            .unwrap();
        assert_tools(&runtime.tx, &a, false, true).await;
        assert_eq!(std::fs::read(&config_path).unwrap(), baseline);
        let b = create().await.unwrap();
        assert_tools(&runtime.tx, &b, true, true).await;

        // A non-desktop caller omitting session_only changes just its own
        // preference, even in an actor which already has a local override.
        let params = crate::ext::raw_params(&json!({
            "session_id":a,"server_name":"fixture","tool_name":"global","enabled":false
        }));
        let response: Value =
            crate::ext::call_ext(&runtime.tx, "echo.agent/mcp/toggle_tool", params)
                .await
                .unwrap();
        assert_eq!(response["ok"], true);
        let config = crate::providers::read_config_snapshot().unwrap();
        let disabled = config["disabled_mcp_tools"]["fixture"].as_array().unwrap();
        assert_eq!(disabled.len(), 1);
        assert_eq!(disabled[0].as_str(), Some("global"));
        assert_tools(&runtime.tx, &a, false, false).await;
        let c = create().await.unwrap();
        assert_tools(&runtime.tx, &c, true, false).await;
        let before = std::fs::read(&config_path).unwrap();
        state
            .record_session_workspace(&c, workspace.path())
            .unwrap();
        crate::mcp::toggle_session_tool(&state, c.clone(), "fixture".into(), "global".into(), true)
            .await
            .unwrap();
        assert_tools(&runtime.tx, &c, true, true).await;
        assert_eq!(std::fs::read(&config_path).unwrap(), before);
        runtime.cancel.cancel();
        let thread = runtime.thread.unwrap();
        tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap())
            .await
            .unwrap();
        receiver.abort();
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires a fresh isolated Runtime smoke profile with review/mock"]
    async fn phase5_invalid_requirements_then_two_provider_only_runtime_lifecycles() {
        use echo_agent_runtime::auth::{read_api_key, store_api_key, AuthError};
        use std::time::Duration;
        let home = crate::paths::redirected_data_home().expect("isolated runtime");
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        assert!(std::fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .contains("review/mock"));
        let requirements = home.join("requirements.toml");
        assert!(!requirements.exists());
        std::fs::write(
            &requirements,
            r#"fail_closed = true
[[version_overrides]]
minimum_version = "invalid-private-version"
"#,
        )
        .unwrap();
        let error = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .err()
            .expect("invalid fail-closed policy started a worker");
        assert_eq!(
            error.to_string(),
            "bootstrap: invalid requirements version_overrides"
        );
        assert!(!home.join("sessions").exists());
        std::fs::write(&requirements, "fail_closed = true").unwrap();

        let provider_home = home.join(".provider-runtime");
        std::fs::create_dir_all(&provider_home).unwrap();
        assert!(std::env::var_os("ECHO_AGENT_API_KEY").is_none());
        for root in [&home, &provider_home] {
            assert!(!root.join("auth.json").exists());
            store_api_key(root, "synthetic-root-key").unwrap();
            let auth = root.join("auth.json");
            let mut entries: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&auth).unwrap()).unwrap();
            entries[EchoAgentComConfig::default().auth_scope()] =
                entries["echoagent::api_key"].clone();
            crate::paths::write_private_file(&auth, &serde_json::to_vec(&entries).unwrap())
                .unwrap();
            assert_eq!(read_api_key(root).as_deref(), Some("synthetic-root-key"));
        }
        for _ in 0..2 {
            let (handle, adapter) = tokio::task::spawn_blocking(|| {
                let handle = spawn_agent_runtime().unwrap();
                (handle, SPAWNED_AUTH.with(|slot| slot.take()))
            })
            .await
            .unwrap();
            let receiver = receive_no_model_notifications(handle.rx);
            let init = initialize(&handle.tx).await.unwrap();
            assert_eq!(init.default_model_id.as_deref(), Some("review/mock"));
            assert!(matches!(
                adapter.upgrade().unwrap().auth().await,
                Err(AuthError::NotLoggedIn)
            ));
            assert!(std::env::var_os("ECHO_AGENT_API_KEY").is_none());
            handle.cancel.cancel();
            let thread = handle.thread.unwrap();
            tokio::time::timeout(
                Duration::from_secs(30),
                tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap()),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(*handle.shutdown_complete.borrow());
            assert!(handle.tx.is_closed());
            tokio::time::timeout(Duration::from_secs(5), receiver)
                .await
                .expect("retired runtime retained the ACP client sender")
                .unwrap();
            assert!(
                adapter.upgrade().is_none(),
                "retired provider adapter still held"
            );
            for root in [&home, &provider_home] {
                assert_eq!(read_api_key(root).as_deref(), Some("synthetic-root-key"));
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "run through the isolated no-model Runtime smoke harness"]
    async fn persisted_sessions_survive_clock_skew_on_initialize_and_load() {
        use echo_agent_runtime::sampling::ConversationItem;
        use echo_agent_runtime::session::{
            info::Info,
            persistence::session_dir,
            storage::{JsonlStorageAdapter, SessionUpdate, StorageAdapter},
        };
        use std::fs::{self, FileTimes, OpenOptions};
        use std::time::{Duration, SystemTime};

        let home = crate::paths::redirected_data_home().expect("isolated session store");
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(
            config.contains("cleanup_ttl_days = 1"),
            "include the legacy setting"
        );
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().canonicalize().unwrap();
        let storage = JsonlStorageAdapter::with_root(home);
        let now = SystemTime::now();
        let year = Duration::from_secs(365 * 86_400);
        let fixtures = [
            ("retained-old", now - year),
            ("retained-archived", now - Duration::from_secs(3 * 86_400)),
            ("retained-future", now + year),
        ];
        let mut protected_files = Vec::new();
        for (id, modified) in fixtures {
            let info = Info {
                id: acp::SessionId::new(id),
                cwd: cwd.to_str().unwrap().into(),
            };
            storage
                .init_session(&info, acp::ModelId::new("review/mock"))
                .await
                .unwrap();
            storage
                .append_chat_message(&info, &ConversationItem::user(id))
                .await
                .unwrap();
            storage
                .append_update(
                    &info,
                    &SessionUpdate::Acp(Box::new(acp::SessionNotification::new(
                        info.id.clone(),
                        acp::SessionUpdate::UserMessageChunk(acp::ContentChunk::new(
                            acp::ContentBlock::Text(acp::TextContent::new(id)),
                        )),
                    ))),
                )
                .await
                .unwrap();

            let directory = session_dir(&info);
            for name in ["summary.json", "chat_history.jsonl", "updates.jsonl"] {
                let path = directory.join(name);
                OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .unwrap()
                    .set_times(FileTimes::new().set_modified(modified))
                    .unwrap();
                let contents = fs::read(&path).unwrap();
                protected_files.push((id, path, contents));
            }
        }
        assert!(crate::meta::set_archived("retained-archived", true).unwrap());
        assert!(crate::meta::set_pinned("retained-old", true).unwrap());

        let handle = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .unwrap();
        let receiver = receive_no_model_notifications(handle.rx);
        assert!(initialize(&handle.tx).await.unwrap().ok);
        let history_payload = || {
            serde_json::to_value(crate::sessions::list_session_history_page(None, true).unwrap())
                .unwrap()
        };
        let payload = history_payload();
        let sessions = payload["sessions"].as_array().unwrap();
        assert!(sessions
            .iter()
            .any(|entry| entry["sessionId"] == "retained-old" && entry["pinned"] == true));
        assert!(sessions
            .iter()
            .any(|entry| entry["sessionId"] == "retained-future" && entry["archived"] == false));
        assert!(sessions
            .iter()
            .any(|entry| entry["sessionId"] == "retained-archived" && entry["archived"] == true));
        for (_, path, expected) in &protected_files {
            assert!(
                fs::read(path).unwrap() == *expected,
                "initialization changed {}",
                path.display()
            );
        }

        assert!(!crate::meta::set_archived("retained-archived", false).unwrap());
        assert!(history_payload()["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["sessionId"] == "retained-archived" && entry["archived"] == false));
        let model = load_session(&handle.tx, "retained-archived", &cwd, "default")
            .await
            .unwrap();
        assert_eq!(model.as_deref(), Some("review/mock"));

        handle.cancel.cancel();
        let thread = handle.thread.unwrap();
        tokio::task::spawn_blocking(move || thread.join().unwrap().unwrap())
            .await
            .unwrap();
        receiver.abort();
        for (id, path, expected) in protected_files {
            let contents = fs::read(&path).unwrap();
            if id != "retained-archived" {
                assert!(contents == expected, "loading changed {}", path.display());
            } else if path.ends_with("summary.json") {
                serde_json::from_slice::<serde_json::Value>(&contents).unwrap();
            } else {
                // Loading may add system context. The original history and
                // replay update must still be present after shutdown.
                assert!(
                    contents
                        .split_inclusive(|byte| *byte == b'\n')
                        .any(|line| line == expected.as_slice()),
                    "original record missing from {}",
                    path.display()
                );
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires an explicit isolated ECHO_AGENT_HOME and local MCP port (~10s)"]
    async fn spawn_smoke_spawn_initialize_new_session() {
        assert!(
            crate::paths::redirected_data_home().is_some(),
            "Set ECHO_AGENT_HOME to an isolated directory before running this smoke test"
        );
        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1"),
            "Use pnpm test:runtime-smoke to prevent discovery of real HOME configuration"
        );
        let workspace = tempfile::tempdir().expect("isolated smoke workspace");
        let cwd = workspace.path().to_path_buf();

        // Start the collaboration endpoint so this checks the normal session
        // seed omits it even while the service is available.
        crate::team_mcp::serve();

        // 1. Spawn: config load → resolve_runtime_fields → bootstrap →
        //    MvpAgent thread.
        let handle = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            tokio::task::spawn_blocking(spawn_agent_runtime),
        )
        .await
        .expect("spawn_agent_runtime timed out (60s)")
        .expect("spawn task join failed")
        .expect("spawn_agent_runtime failed");
        // Real clients acknowledge replay notifications before LoadSession
        // returns. The no-UI acceptance must provide the same receiver.
        let receiver = receive_no_model_notifications(handle.rx);

        // 2. ACP initialize handshake: protocol version + auth methods.
        let init = tokio::time::timeout(std::time::Duration::from_secs(30), initialize(&handle.tx))
            .await
            .expect("initialize timed out (30s)")
            .expect("initialize failed");
        assert!(init.ok, "initialize reported not-ok");
        let preferred = crate::harness::permission_config::read_defaults().default_model;
        let runtime_ids = model_ids(&handle.tx).await.expect("Runtime model catalog");
        let (configured, _) = crate::providers::usable_model_ids();
        assert_eq!(
            init.default_model_id,
            crate::harness::agent_config::effective_configured_model_id(
                &configured,
                &runtime_ids,
                (!preferred.trim().is_empty()).then_some(preferred.as_str())
            ),
            "Runtime uses the local Auto hint without persisting it as a preference"
        );
        assert!(runtime_ids
            .iter()
            .all(|id| !crate::providers::is_removed_model_id(id)));
        assert!(runtime_ids.iter().any(|id| id == "review/mock"));
        // 3. Create and reconnect a normal session.
        let session_id = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            new_session_with_options(
                &handle.tx,
                &cwd,
                init.default_model_id.as_deref(),
                None,
                None,
            ),
        )
        .await
        .expect("new_session timed out (60s)")
        .expect("new_session failed");
        assert!(!session_id.is_empty(), "empty session id");
        set_session_model(&handle.tx, &session_id, "review/mock")
            .await
            .expect("select isolated personal model");
        assert_eq!(
            tokio::time::timeout(
                std::time::Duration::from_secs(30),
                load_session(&handle.tx, &session_id, &cwd, "default"),
            )
            .await
            .expect("reconnect replay timed out")
            .unwrap()
            .as_deref(),
            Some("review/mock"),
        );
        if let Some(default_model) = init.default_model_id.as_deref() {
            set_session_model(&handle.tx, &session_id, default_model)
                .await
                .expect("restore isolated test default");
        }

        assert!(
            !crate::team_mcp::client_connected(),
            "ordinary sessions must not connect to the collaboration MCP endpoint"
        );

        // 5. Exercise the actual ACP actor without an inference request or
        // desktop input. The regular tool inventory must return even for plan,
        // whose handler exits before the ordinary mode prompt rewrite.
        let baseline = session_info(&handle.tx, &session_id)
            .await
            .expect("regular tool inventory");
        let regular_tools = baseline["context"]["toolDefinitionsCount"]
            .as_u64()
            .expect("tool count");
        assert!(
            regular_tools > 3,
            "regular mode must provide more than discovery/MCP tools"
        );
        for automation in ["computer_use", "browser_use"] {
            for target in ["plan", "ask", "default"] {
                set_session_mode_id(&handle.tx, &session_id, automation)
                    .await
                    .expect("enter automation");
                let restricted = session_info(&handle.tx, &session_id)
                    .await
                    .expect("restricted inventory");
                let restricted_count = restricted["context"]["toolDefinitionsCount"]
                    .as_u64()
                    .expect("automation tool count");
                assert!(
                    restricted_count < regular_tools,
                    "automation must remove regular tools: {restricted}"
                );
                set_session_mode_id(&handle.tx, &session_id, target)
                    .await
                    .expect("leave automation");
                let restored = session_info(&handle.tx, &session_id)
                    .await
                    .expect("restored inventory");
                assert_eq!(
                    restored["context"]["toolDefinitionsCount"].as_u64(),
                    Some(regular_tools),
                    "{automation} -> {target}: {restored}"
                );
                assert_ne!(restored["agentName"], automation.replace('_', "-"));
            }
        }

        // Verify host task and project replies finish and persist in both conversation modes
        // with the fixture's unreachable model and no permission responder.
        let mut read_replies = Vec::new();
        for (question, mode, desktop_only, answer) in [
            (
                "帮我看看有哪些任务",
                "agent",
                true,
                "可查看的任务共 1 个。\n\n- 桌面任务（执行中）",
            ),
            (
                "帮我看看有哪些任务",
                "ask",
                false,
                "可查看的任务共 1 个。\n\n- 微信已授权任务（已完成）",
            ),
            (
                "帮我看看有哪些项目",
                "agent",
                true,
                "可查看的项目共 1 个。\n\n**月报整理**（个人项目）\n已验收 1/3 项 · 进行中 0 项 · 待办 1 项 · 阻塞或等待处理 1 项",
            ),
            (
                "帮我看看有哪些项目",
                "ask",
                false,
                "可查看的项目共 1 个。\n\n**发布准备**（团队项目，仅已授权任务）\n已验收 0/1 项 · 进行中 0 项 · 待办 0 项 · 阻塞或等待处理 1 项",
            ),
        ] {
            assert!(crate::assistant::ReadQuery::parse(question).is_some());
            let id = uuid::Uuid::now_v7().to_string();
            let admission = HostPromptAdmission::begin(&session_id, &id).unwrap();
            let mut request = prepare_mode_prompt(
                &session_id,
                question,
                &[],
                None,
                Some(&id),
                false,
                Some(mode),
            )
            .unwrap();
            admission.attach(&mut request);
            admission.respond_with(
                question.into(),
                async move { Ok(answer.into()) },
                desktop_only,
            );
            let response = enqueue_prepared_prompt(&handle.tx, request).unwrap();
            assert_eq!(
                tokio::time::timeout(std::time::Duration::from_secs(10), response)
                    .await
                    .unwrap()
                    .unwrap()
                    .stop_reason,
                acp::StopReason::EndTurn,
            );
            read_replies.push((id, desktop_only, answer));
        }

        // 6. Clean shutdown: cancel the agent thread and join it.
        handle.cancel.cancel();
        if let Some(thread) = handle.thread {
            tokio::task::spawn_blocking(move || thread.join())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        }
        receiver.abort();
        if let Err(error) = receiver.await {
            assert!(error.is_cancelled(), "client receiver failed: {error}");
        }

        // Restore a genuine persisted actor from an old built-in selection.
        // Do this only after shutdown, exactly as an application upgrade does.
        let root = crate::paths::echo_agent_home_dir().join("sessions");
        let summary_path = std::fs::read_dir(root)
            .unwrap()
            .flatten()
            .map(|entry| entry.path().join(&session_id).join("summary.json"))
            .find(|path| path.is_file())
            .expect("persisted smoke summary");
        let updates =
            std::fs::read_to_string(summary_path.with_file_name("updates.jsonl")).unwrap();
        for (id, desktop_only, answer) in read_replies {
            let reply = updates
                .lines()
                .find(|line| {
                    line.contains(&id)
                        && line.contains("agent_message_chunk")
                        && line.contains(answer.lines().next().unwrap())
                })
                .expect("host reply should persist for its own prompt");
            assert!(reply.contains(answer.lines().last().unwrap()), "{reply}");
            assert_eq!(reply.contains("\"desktopOnlyReply\":true"), desktop_only);
        }
        let mut summary: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&summary_path).unwrap()).unwrap();
        summary["current_model_id"] = serde_json::json!("echoagent-ojlab/chat-qwen");
        crate::paths::write_private_file(&summary_path, &serde_json::to_vec(&summary).unwrap())
            .unwrap();
        let restored = tokio::task::spawn_blocking(spawn_agent_runtime)
            .await
            .unwrap()
            .unwrap();
        let receiver = receive_no_model_notifications(restored.rx);
        initialize(&restored.tx).await.unwrap();
        assert_eq!(
            tokio::time::timeout(
                std::time::Duration::from_secs(30),
                load_session(&restored.tx, &session_id, &cwd, "default"),
            )
            .await
            .expect("upgraded task replay timed out")
            .unwrap()
            .as_deref(),
            Some("review/mock"),
            "removed binding uses the configured personal default without rewriting history"
        );
        restored.cancel.cancel();
        if let Some(thread) = restored.thread {
            tokio::task::spawn_blocking(move || thread.join())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        }
        receiver.abort();
        if let Err(error) = receiver.await {
            assert!(error.is_cancelled(), "client receiver failed: {error}");
        }
    }
}

/// Pure unit tests for the BYOK endpoint-isolation rule. Unlike the smoke test
/// above these spawn nothing and always run.
#[cfg(test)]
mod byok_isolation_tests {
    use super::{pick_byok_base_url, usable_base_url};

    #[test]
    fn accepts_http_and_https_only() {
        assert_eq!(
            usable_base_url("https://api.deepseek.com"),
            Some("https://api.deepseek.com".to_string())
        );
        assert_eq!(
            usable_base_url("http://127.0.0.1:11434/v1"),
            Some("http://127.0.0.1:11434/v1".to_string())
        );
        for rejected in [
            "",
            "   ",
            "not-a-url",
            "ftp://example.com",
            "file:///etc/hosts",
        ] {
            assert_eq!(
                usable_base_url(rejected),
                None,
                "{rejected:?} must be rejected"
            );
        }
    }

    #[test]
    fn trims_surrounding_whitespace() {
        assert_eq!(
            usable_base_url("  https://api.openai.com/v1  "),
            Some("https://api.openai.com/v1".to_string())
        );
    }

    /// The regression this whole change exists for: a connection saved by the
    /// settings UI keeps `base_url` on `[model_providers.<id>]`, so the model
    /// entry carries none. Scanning models alone found nothing and the bundled
    /// upstream catalog leaked into the picker.
    #[test]
    fn provider_base_url_is_found_when_models_carry_none() {
        assert_eq!(
            pick_byok_base_url(["https://api.deepseek.com"], std::iter::empty()),
            Some("https://api.deepseek.com".to_string())
        );
    }

    #[test]
    fn legacy_per_model_base_url_still_works() {
        assert_eq!(
            pick_byok_base_url(std::iter::empty(), ["https://legacy.example.com/v1"]),
            Some("https://legacy.example.com/v1".to_string())
        );
    }

    #[test]
    fn providers_win_over_legacy_model_entries() {
        assert_eq!(
            pick_byok_base_url(
                ["https://provider.example.com"],
                ["https://legacy.example.com"]
            ),
            Some("https://provider.example.com".to_string())
        );
    }

    #[test]
    fn skips_unusable_entries_before_settling_on_a_valid_one() {
        assert_eq!(
            pick_byok_base_url(
                ["", "not-a-url", "https://third.example.com"],
                std::iter::empty()
            ),
            Some("https://third.example.com".to_string())
        );
    }

    #[test]
    fn falls_back_to_models_when_every_provider_url_is_unusable() {
        assert_eq!(
            pick_byok_base_url(["", "ftp://nope"], ["https://model.example.com"]),
            Some("https://model.example.com".to_string())
        );
    }

    /// No configured connection yet (first launch): nothing to isolate against.
    /// This is the one case where the bundled catalog can still load, which is
    /// why the branded-id filters downstream are not optional.
    #[test]
    fn no_configuration_yields_none() {
        assert_eq!(
            pick_byok_base_url(std::iter::empty(), std::iter::empty()),
            None
        );
    }
}

#[cfg(test)]
mod session_title_policy_tests {
    use super::*;
    use echo_agent_runtime::session::info::Info;
    use echo_agent_runtime::session::storage::{JsonlStorageAdapter, StorageAdapter};

    #[test]
    fn desktop_keeps_initial_titles_even_with_legacy_refresh_enabled() {
        for enabled in [false, true] {
            let raw = serde_json::from_value(serde_json::json!({
                "features": { "title_refresh": enabled, "turn_summary": true }
            }))
            .unwrap();
            let mut config = AgentConfig::new_from_toml_cfg(&raw).unwrap();
            assert!(!config.is_title_refresh_enabled_for_client(Some(DESKTOP_CLIENT_IDENTIFIER)));
            assert_eq!(config.features.title_refresh, Some(enabled));
            assert!(
                config.is_feature_enabled(echo_agent_runtime::agent::config::Feature::TurnSummary)
            );
            config
                .requirements
                .title_refresh
                .pin(true, echo_agent_runtime::config::RequirementSource::Unknown);
            assert!(!config.is_title_refresh_enabled_for_client(Some(DESKTOP_CLIENT_IDENTIFIER)));
        }
    }

    #[tokio::test]
    async fn persisted_title_survives_followups_and_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let info = Info {
            id: acp::SessionId::new("stable-title"),
            cwd: "/test".into(),
        };
        let storage = JsonlStorageAdapter::with_explicit_session_dir(dir.path().to_path_buf());
        storage
            .init_session(&info, acp::ModelId::new("test-model"))
            .await
            .unwrap();
        assert!(storage
            .set_generated_title_if_absent(&info, "首问任务".into())
            .await
            .unwrap());
        for turn in 2..=8 {
            let reopened = JsonlStorageAdapter::with_explicit_session_dir(dir.path().to_path_buf());
            assert!(!reopened
                .regenerate_generated_title(&info, format!("第 {turn} 轮新话题"))
                .await
                .unwrap());
            reopened
                .set_last_recap(&info, Some(format!("第 {turn} 轮进展")))
                .await
                .unwrap();
        }
        let summary = storage.load_summary(&info).await.unwrap();
        assert_eq!(summary.display_title(), "首问任务");
        assert_eq!(summary.last_recap.as_deref(), Some("第 8 轮进展"));
    }

    #[tokio::test]
    async fn manual_title_wins_against_late_initial_and_refresh_results() {
        let dir = tempfile::tempdir().unwrap();
        let info = Info {
            id: acp::SessionId::new("manual-title"),
            cwd: "/test".into(),
        };
        let storage = JsonlStorageAdapter::with_explicit_session_dir(dir.path().to_path_buf());
        storage
            .init_session(&info, acp::ModelId::new("test-model"))
            .await
            .unwrap();
        let (automatic, manual) = tokio::join!(
            storage.set_generated_title_if_absent(&info, "首问自动标题".into()),
            storage.update_session_title(&info, "用户指定名称".into()),
        );
        automatic.unwrap();
        manual.unwrap();
        assert!(!storage
            .regenerate_generated_title(&info, "后续话题".into())
            .await
            .unwrap());
        assert!(!storage
            .set_generated_title_if_absent(&info, "迟到的自动标题".into())
            .await
            .unwrap());
        let summary = storage.load_summary(&info).await.unwrap();
        assert_eq!(summary.display_title(), "用户指定名称");
        assert!(summary.title_is_manual);
    }
}

#[cfg(test)]
mod memory_retrieval_tests {
    use super::*;

    #[test]
    fn retrieval_always_uses_builtin_service() {
        let raw = serde_json::from_value(serde_json::json!({})).unwrap();
        let mut config = AgentConfig::new_from_toml_cfg(&raw).unwrap();
        config.memory_config = Some(Default::default());
        let memory = config.memory_config.as_mut().unwrap();
        memory.embedding.provider = "api".into();
        memory.embedding.endpoint = Some("https://custom.example/v1/embeddings".into());
        memory.embedding.api_key = Some("preserve-key".into());
        memory.embedding.model = Some("custom-model".into());
        memory.search.reranker.enabled = true;
        memory.search.reranker.endpoint = Some("https://custom.example/rerank".into());
        configure_memory_retrieval(&mut config);
        let memory = config.memory_config.as_ref().unwrap();
        assert_eq!(memory.embedding.provider, "local");
        assert_eq!(memory.embedding.api_key.as_deref(), Some(""));
        assert_eq!(
            memory.embedding.endpoint.as_deref(),
            Some(MEMORY_EMBEDDING_ENDPOINT)
        );
        assert_eq!(
            memory.embedding.model.as_deref(),
            Some(MEMORY_EMBEDDING_MODEL)
        );
        assert_eq!(memory.embedding.dimensions, MEMORY_EMBEDDING_DIMENSIONS);
        assert!(memory.search.reranker.enabled);
        assert_eq!(
            memory.search.reranker.endpoint.as_deref(),
            Some(MEMORY_RERANK_ENDPOINT)
        );
        assert_eq!(
            memory.search.reranker.model.as_deref(),
            Some(MEMORY_RERANK_MODEL)
        );
    }

    #[test]
    fn builtin_embedding_never_uses_a_network_provider_or_chat_key() {
        use echo_agent_memory::embedding::ConfiguredEmbeddingProvider;
        let raw = serde_json::from_value(serde_json::json!({})).unwrap();
        let mut config = AgentConfig::new_from_toml_cfg(&raw).unwrap();
        config.memory_config = Some(Default::default());
        configure_memory_retrieval(&mut config);
        let embedding = &config.memory_config.as_ref().unwrap().embedding;
        assert_eq!(embedding.provider, "local");
        assert_eq!(embedding.api_key.as_deref(), Some(""));
        let provider = ConfiguredEmbeddingProvider::from_session(
            embedding,
            "https://chat.example/v1".into(),
            "model-secret".into(),
        );
        assert!(!matches!(
            provider,
            Some(ConfiguredEmbeddingProvider::Api(_))
        ));
    }
}
#[cfg(test)]
#[test]
fn desktop_registry_exposes_workspace_tools_without_the_language_server_tool() {
    use echo_agent_tools::registry::types::ToolRegistryBuilder;

    let registry = ToolRegistryBuilder::new();
    for id in [
        "EchoAgentBuild:read_file",
        "EchoAgentBuild:list_dir",
        "EchoAgentBuild:search_replace",
        "EchoAgentBuild:run_terminal_cmd",
        "EchoAgentBuild:task",
    ] {
        assert!(registry.has_tool_id(id), "missing shared tool {id}");
    }
    assert!(!registry.has_tool_id("EchoAgentBuild:lsp"));
}
