//! Multi-provider API key configuration.
//!
//! The runtime config in `~/.echo-agent/config.toml` supports two separate
//! concepts that together model "one provider, many models":
//!
//!   - `[model_providers.<id>]` — a connection/auth profile (base_url,
//!     api_key, api_backend, auth_scheme, context_window, extra_headers).
//!   - `[model.<id>]` — a single model catalog entry that may reference a
//!     provider via `model_provider = "<id>"`, inheriting its connection
//!     config. The runtime merges the provider defaults into each model in
//!     `resolve_model_list` (see vendor/.../config.rs).
//!
//! This is the runtime's preferred shape for BYOK: one key/url stored once per
//! provider, shared by every model that points at it. We expose a typed façade
//! over that file so the frontend can list/save without learning TOML or
//! the underlying schema.
//!
//! Storage rules:
//!   - Keys live in owner-only `config.toml`; `api_key` is the runtime's
//!     highest-priority credential source.
//!   - We **merge** rather than overwrite: any keys we don't recognize are
//!     preserved, so a user who hand-edits config.toml doesn't lose tweaks.
//!   - **Lazy migration**: legacy `[model.*]` tables that still carry their
//!     own `api_key`/`base_url` (the old "one table per model" shape) are
//!     grouped for *display* by base_url+api_key into synthetic providers,
//!     but the disk file is only rewritten when the user actively saves.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use toml::map::Map;
use toml::{Table, Value};

use echo_agent_runtime::agent::model_capabilities::model_capability_profile;
use echo_agent_runtime::sampling::{ApiBackend, ReasoningEffort};
use futures::StreamExt;

pub(crate) mod documents;

const ORGANIZATION_PROVIDER_ID: &str = "echoagent-organization";
const ORGANIZATION_MODEL_PREFIX: &str = "organization/";
// Upgrade-only identifiers: retired models are never configured or served.
const REMOVED_PROVIDER_ID: &str = "echoagent-ojlab";
const REMOVED_MODEL_PREFIX: &str = "echoagent-ojlab/";
const MANAGED_BY_KEY: &str = "echoagent_managed_by";
const MANAGED_BY_ORGANIZATION: &str = "organization";
const REMOVED_MANAGED_BY: &str = "builtin";
const LABEL_KEY: &str = "echoagent_label";
const ALLOW_INSECURE_HTTP_KEY: &str = "echoagent_allow_insecure_http";
const SYNCED_AT_KEY: &str = "echoagent_synced_at";
const LEASE_UNTIL_KEY: &str = "echoagent_lease_until";
const ALLOW_INSECURE_LOOPBACK_HTTP_ENV: &str = "ECHO_AGENT_ALLOW_INSECURE_LOOPBACK_HTTP";
const MAX_PROVIDER_ERROR_BYTES: usize = 64 * 1024;
const MAX_INFERENCE_PROBE_BYTES: usize = 1024 * 1024;
const MAX_MODEL_LIST_BYTES: usize = 4 * 1024 * 1024;
const MAX_DISCOVERED_MODELS: usize = 10_000;
pub(crate) const MAX_RUNTIME_CONFIG_BYTES: u64 = 8 * 1024 * 1024;

fn insecure_loopback_http_enabled() -> bool {
    std::env::var(ALLOW_INSECURE_LOOPBACK_HTTP_ENV)
        .ok()
        .is_some_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true"))
}

fn validate_provider_base_url_with_policy(
    raw: &str,
    allow_insecure_loopback: bool,
) -> Result<url::Url, String> {
    validate_provider_base_url_with_options(raw, allow_insecure_loopback, false)
}

fn validate_provider_base_url_with_options(
    raw: &str,
    allow_insecure_loopback: bool,
    allow_explicit_http: bool,
) -> Result<url::Url, String> {
    let parsed =
        url::Url::parse(raw.trim()).map_err(|error| format!("Base URL 格式不正确：{error}"))?;
    if parsed.host_str().is_none() {
        return Err("Base URL 必须包含主机名".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Base URL 不得内嵌用户名或密码".into());
    }
    if parsed.fragment().is_some() {
        return Err("Base URL 不得包含 fragment".into());
    }
    if parsed
        .path()
        .strip_prefix("/:")
        .and_then(|path| path.split('/').next())
        .is_some_and(|segment| {
            !segment.is_empty() && segment.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        return Err(
            "端口号写在路径里了：请把 /:端口/ 改成 :端口/，例如 http://example.com:60100/v1".into(),
        );
    }
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            if allow_explicit_http {
                return Ok(parsed);
            }
            let exact_loopback = parsed.host_str().is_some_and(|host| {
                matches!(host, "localhost" | "127.0.0.1") || host.trim_matches(['[', ']']) == "::1"
            });
            if !exact_loopback {
                return Err("远程 Base URL 必须使用 HTTPS".into());
            }
            if !allow_insecure_loopback {
                return Err(format!(
                    "本机 HTTP 仅用于开发；如确有需要，启动前设置 {ALLOW_INSECURE_LOOPBACK_HTTP_ENV}=1"
                ));
            }
            Ok(parsed)
        }
        _ => Err("Base URL 必须使用 HTTPS".into()),
    }
}

fn validate_provider_base_url(raw: &str) -> Result<url::Url, String> {
    validate_provider_base_url_with_policy(raw, insecure_loopback_http_enabled())
}

fn validate_personal_provider_base_url(
    raw: &str,
    allow_insecure_http: bool,
) -> Result<url::Url, String> {
    validate_provider_base_url_with_options(
        raw,
        insecure_loopback_http_enabled(),
        allow_insecure_http,
    )
}

fn provider_http_client(timeout: std::time::Duration) -> Result<reqwest::Client, String> {
    // Provider credentials must never be replayed through an implicit redirect.
    // API base URLs are explicit configuration; callers can save the canonical
    // endpoint if their gateway intentionally lives elsewhere.
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("创建 HTTP 客户端失败：{error}"))
}

async fn provider_response_bytes(
    response: reqwest::Response,
    limit: usize,
) -> Result<(Vec<u8>, bool), String> {
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("读取 API 响应失败：{error}"))?;
        let remaining = limit.saturating_add(1).saturating_sub(bytes.len());
        if remaining == 0 {
            return Ok((bytes, true));
        }
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if bytes.len() > limit {
            bytes.truncate(limit);
            return Ok((bytes, true));
        }
    }
    Ok((bytes, false))
}

// ---------------------------------------------------------------------------
// Built-in presets (endpoint + wire protocol per provider_kind).
// ---------------------------------------------------------------------------

/// Built-in preset: endpoint + wire protocol + auth header style per provider.
/// `base_url` is None for "custom-like" kinds (custom / custom_anthropic) where
/// the user must supply the endpoint, but the protocol/auth are still preset.
struct ProviderPreset {
    base_url: Option<&'static str>,
    api_backend: &'static str,
    auth_scheme: &'static str,
}

fn preset(kind: &str) -> Option<ProviderPreset> {
    match kind {
        "anthropic" => Some(ProviderPreset {
            base_url: Some("https://api.anthropic.com/v1"),
            api_backend: "messages",
            auth_scheme: "x_api_key",
        }),
        "openai" => Some(ProviderPreset {
            base_url: Some("https://api.openai.com/v1"),
            // OpenAI's current model API and coding/reasoning models are
            // exposed through Responses. EchoAgent remains the only agent
            // runtime; this provider is transport/authentication only.
            api_backend: "responses",
            auth_scheme: "bearer",
        }),
        "minimax" => Some(ProviderPreset {
            base_url: Some("https://api.minimax.cn/v1"),
            api_backend: "chat_completions",
            auth_scheme: "bearer",
        }),
        "deepseek" => Some(ProviderPreset {
            base_url: Some("https://api.deepseek.com"),
            api_backend: "chat_completions",
            auth_scheme: "bearer",
        }),
        "qwen" => Some(ProviderPreset {
            // 通义千问 OpenAI-compatible endpoint.
            base_url: Some("https://dashscope.aliyuncs.com/compatible-mode/v1"),
            api_backend: "chat_completions",
            auth_scheme: "bearer",
        }),
        // Anthropic-compatible custom endpoint: protocol/auth locked to the
        // Anthropic wire shape, but the user must supply base_url.
        "custom_anthropic" => Some(ProviderPreset {
            base_url: None,
            api_backend: "messages",
            auth_scheme: "x_api_key",
        }),
        // `custom` (OpenAI-compatible) intentionally has no preset at all —
        // caller must supply every field.
        _ => None,
    }
}

/// Reverse-map a provider by sniffing base_url + api_backend. Falls back to
/// `custom` for anything unrecognized so we never silently drop a user's entry.
fn infer_provider_kind(table: &Map<String, Value>) -> String {
    let backend = table
        .get("api_backend")
        .and_then(Value::as_str)
        .unwrap_or("");
    let base = table.get("base_url").and_then(Value::as_str).unwrap_or("");
    match backend {
        "messages" => {
            if base.contains("api.anthropic.com") {
                "anthropic".into()
            } else {
                "custom_anthropic".into()
            }
        }
        "chat_completions" | "responses" => {
            if base.contains("api.openai.com") {
                "openai".into()
            } else if base.contains("api.minimax.cn") || base.contains("api.minimaxi.com") {
                "minimax".into()
            } else if base.contains("api.deepseek.com") {
                "deepseek".into()
            } else if base.contains("dashscope.aliyuncs.com") {
                "qwen".into()
            } else {
                "custom".into()
            }
        }
        _ => "custom".into(),
    }
}

/// Validate an api_backend value. Empty string (treat as "unset") is allowed.
fn validate_api_backend(v: &str) -> Result<(), String> {
    match v {
        "" | "chat_completions" | "responses" | "messages" => Ok(()),
        other => Err(format!(
            "invalid api_backend '{other}': must be chat_completions | responses | messages"
        )),
    }
}

/// Validate an auth_scheme value. Empty string (treat as "unset") is allowed.
fn validate_auth_scheme(v: &str) -> Result<(), String> {
    match v {
        "" | "bearer" | "x_api_key" => Ok(()),
        other => Err(format!(
            "invalid auth_scheme '{other}': must be bearer | x_api_key"
        )),
    }
}

// ---------------------------------------------------------------------------
// Config I/O (shared with sibling modules).
// ---------------------------------------------------------------------------

fn config_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("config.toml")
}

/// Serialize complete config read-modify-write transactions inside the desktop
/// process. Locking the individual read and write calls is insufficient: two
/// callers could otherwise both read the same snapshot and overwrite one
/// another's changes.
static CONFIG_TRANSACTION: OnceLock<Mutex<()>> = OnceLock::new();

fn config_transaction_lock() -> &'static Mutex<()> {
    CONFIG_TRANSACTION.get_or_init(|| Mutex::new(()))
}

/// Stable, secret-safe fingerprint of the model-related Runtime configuration.
///
/// The digest lets the desktop shell prove that the in-process Runtime has
/// acknowledged the exact configuration currently on disk. The source values
/// (including API keys) never cross the Tauri boundary or enter logs.
pub(crate) fn model_config_revision() -> String {
    // Unreadable snapshots can never match a previously published revision.
    checked_model_config_revision().unwrap_or_else(|_| uuid::Uuid::new_v4().to_string())
}

pub(crate) fn checked_model_config_revision() -> Result<String, String> {
    read_config_snapshot().map(|config| model_config_revision_of(&config))
}

/// Pure digest of the model-related sections of a config value.
fn model_config_revision_of(config: &Value) -> String {
    let mut relevant = Map::new();
    let table = config.as_table();
    // `internal/reload_models` refreshes Config::models (the whole `[models]`
    // table: default model, allowed/hidden/disabled filters, search and summary
    // model pins), Config::config_models and Config::model_providers. All three
    // must be part of the digest: a filter-only edit changes what the Runtime
    // catalog exposes, so a revision that ignored `[models]` could not prove the
    // Runtime had applied the configuration currently on disk. Other sections
    // are runtime/startup settings this endpoint never applies; including them
    // would permanently lock chat after an unrelated save.
    for key in ["model", "models", "model_providers"] {
        if let Some(value) = table.and_then(|table| table.get(key)) {
            let mut value = value.clone();
            if key == "model_providers" {
                if let Some(providers) = value.as_table_mut() {
                    for (_, provider) in providers
                        .iter_mut()
                        .filter(|(_, value)| is_organization_managed(value))
                    {
                        if let Some(provider) = provider.as_table_mut() {
                            // Renewing an offline lease or a display timestamp
                            // does not change Runtime model credentials/routing.
                            provider.remove(SYNCED_AT_KEY);
                            provider.remove(LEASE_UNTIL_KEY);
                        }
                    }
                }
            }
            relevant.insert(key.to_string(), value);
        }
    }
    let encoded = toml::to_string(&Value::Table(relevant)).unwrap_or_default();
    let digest = Sha256::digest(encoded.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn organization_model_config_revision() -> Option<String> {
    let config = read_config();
    let provider = config
        .get("model_providers")?
        .get(ORGANIZATION_PROVIDER_ID)?;
    let lease = provider.get(LEASE_UNTIL_KEY)?.as_integer()?;
    if lease <= chrono::Utc::now().timestamp_millis() || !is_organization_managed(provider) {
        return None;
    }
    let mut owned = Value::Table(Map::new());
    let providers = ensure_table(&mut owned, "model_providers").ok()?;
    providers.insert(ORGANIZATION_PROVIDER_ID.into(), provider.clone());
    let models = ensure_table(&mut owned, "model").ok()?;
    if let Some(configured) = config.get("model").and_then(Value::as_table) {
        models.extend(
            configured
                .iter()
                .filter(|(_, value)| is_organization_model(value))
                .map(|(id, value)| (id.clone(), value.clone())),
        );
    }
    Some(model_config_revision_of(&owned))
}

pub(crate) fn has_organization_model_config() -> bool {
    let config = read_config();
    ["model", "model_providers"].iter().any(|key| {
        config
            .get(*key)
            .and_then(Value::as_table)
            .is_some_and(|entries| entries.values().any(is_organization_managed))
    })
}

/// Read config.toml as a TOML value, or an empty table if missing/corrupt.
/// (Corrupt → back up to `config.toml.corrupt.<millis>` so we don't silently
/// clobber the user's file.)
///
/// Exposed `pub(crate)` so sibling modules (permission_config) can reuse the
/// same atomic read-modify-write pattern without each re-implementing it.
pub(crate) fn read_config() -> Value {
    let _guard = config_transaction_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = config_path();
    let _shared_transaction =
        match echo_agent_runtime::util::config::acquire_config_transaction_lock_at(&path) {
            Ok(transaction) => transaction,
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "failed to lock Runtime config for read");
                return Value::Table(Map::new());
            }
        };
    read_config_unlocked()
}

/// Read the last atomically published settings without waiting on a writer.
/// An unreadable or invalid snapshot is an error and is never rewritten here.
pub(crate) fn read_config_snapshot() -> Result<Value, String> {
    read_config_snapshot_at(&config_path())
}

fn read_config_snapshot_at(path: &std::path::Path) -> Result<Value, String> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Value::Table(Map::new()))
        }
        Err(error) => return Err(format!("无法读取配置：{error}")),
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err("配置不是普通文件".into())
        }
        Ok(_) => {}
    }
    let bytes = crate::shell_fs::read_regular_file_bounded(path, MAX_RUNTIME_CONFIG_BYTES)?;
    let text = std::str::from_utf8(&bytes).map_err(|error| format!("配置编码无效：{error}"))?;
    text.parse::<Value>()
        .map_err(|error| format!("配置无法解析，请修复后重试：{error}"))
}

pub(crate) fn read_config_checked() -> Result<Value, String> {
    update_config_checked(|config| Ok(config.clone()))
}

pub(crate) fn update_config_checked<T>(
    update: impl FnOnce(&mut Value) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = config_transaction_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let path = config_path();
    let _transaction = echo_agent_runtime::util::config::acquire_config_transaction_lock_at(&path)
        .map_err(|error| format!("无法锁定配置：{error}"))?;
    let mut config = read_config_snapshot()?;
    let original = config.clone();
    let result = update(&mut config)?;
    if config != original {
        write_config_unlocked(&config)?;
    }
    Ok(result)
}

fn read_config_unlocked() -> Value {
    read_config_snapshot().unwrap_or_else(|error| {
        tracing::warn!(%error, "Runtime configuration unavailable, preserving the original file");
        Value::Table(Map::new())
    })
}

fn write_config_unlocked(v: &Value) -> Result<(), String> {
    let path = config_path();
    let body = toml::to_string_pretty(v).map_err(|e| format!("serialize config: {e}"))?;
    if body.len() as u64 > MAX_RUNTIME_CONFIG_BYTES {
        return Err("Runtime config exceeds 8MB limit".into());
    }
    crate::paths::write_private_file(&path, body.as_bytes())
}

fn approved_insecure_http_urls(config: &Value) -> Vec<String> {
    config
        .get("model_providers")
        .and_then(Value::as_table)
        .into_iter()
        .flat_map(|providers| providers.iter())
        .filter_map(|(id, provider)| provider.as_table().map(|table| (id.as_str(), table)))
        .filter(
            |(id, provider)| match provider.get(MANAGED_BY_KEY).and_then(Value::as_str) {
                None => true,
                Some(MANAGED_BY_ORGANIZATION) => *id == ORGANIZATION_PROVIDER_ID,
                _ => false,
            },
        )
        .filter(|(_, provider)| {
            provider
                .get(ALLOW_INSECURE_HTTP_KEY)
                .and_then(Value::as_bool)
                == Some(true)
        })
        .filter_map(|(_, provider)| provider.get("base_url").and_then(Value::as_str))
        .filter(|url| {
            validate_provider_base_url_with_options(url, false, true)
                .is_ok_and(|parsed| parsed.scheme() == "http")
        })
        .map(str::to_owned)
        .collect()
}

fn sync_insecure_http_approvals_from_config(config: &Value) {
    echo_agent_sampler::replace_approved_insecure_http_urls(approved_insecure_http_urls(config));
}

pub(crate) fn sync_insecure_http_approvals() {
    sync_insecure_http_approvals_from_config(&read_config());
}

/// Atomically mutate the latest config snapshot while holding the process-wide
/// transaction lock across both the read and the replace. The upstream Runtime
/// and desktop writers also share an advisory file lock, so async MCP/settings
/// updates cannot overwrite a desktop-side synchronous update. Sibling modules
/// must use this API for every read-modify-write operation.
pub(crate) fn update_config<T>(
    update: impl FnOnce(&mut Value) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = config_transaction_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = config_path();
    let _shared_transaction =
        echo_agent_runtime::util::config::acquire_config_transaction_lock_at(&path)
            .map_err(|error| format!("lock Runtime config: {error}"))?;
    let mut config = read_config_snapshot()?;
    let original = config.clone();
    let result = update(&mut config)?;
    // Status/lease checks are frequent. Do not atomically replace config.toml
    // when their mutation is a no-op: besides needless disk churn, a replace
    // wakes Runtime config watchers even though the semantic revision is stable.
    if config != original {
        write_config_unlocked(&config)?;
    }
    sync_insecure_http_approvals_from_config(&config);
    Ok(result)
}

// ---------------------------------------------------------------------------
// Frontend-facing data model: providers + models.
// ---------------------------------------------------------------------------

/// One connection/auth profile as the frontend sees it. Written to
/// `[model_providers.<id>]`. `api_key`: None = unchanged, Some("") = cleared,
/// Some("x") = set. When read back it is masked as `"••••"`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProviderEntry {
    /// The `[model_providers.<id>]` key; models reference it via
    /// `model_provider = "<id>"`. Stable id derived from provider_kind.
    pub id: String,
    /// `anthropic` | `openai` | `deepseek` | `qwen` | `custom`.
    pub provider_kind: String,
    /// User-facing connection name. EchoAgent stores it as desktop metadata.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The secret. None = unchanged, Some("") = cleared, Some("x") = set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_scheme: Option<String>,
    /// Max context window in tokens. The runtime accepts this at the provider level
    /// (shared by all referencing models) — see ModelProviderConfig.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Personal connection opt-in for transmitting credentials and prompts via HTTP.
    #[serde(default)]
    pub allow_insecure_http: bool,
    /// `personal` | `organization` | `legacy`. Derived from stored metadata.
    #[serde(default)]
    pub source: String,
    /// Managed entries are read-only and can only be changed by org sync.
    #[serde(default)]
    pub managed: bool,
    /// Whether a usable credential is present without exposing the secret.
    #[serde(default)]
    pub credential_configured: bool,
    /// Organization sync timestamp in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced_at: Option<u64>,
    /// Original provider type sent by the organization server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_provider: Option<String>,
}

/// One model catalog entry as the frontend sees it. Written to
/// `[model.<model_id>]` with a `model_provider` reference.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    /// Stable local catalog key used by EchoAgent sessions and selectors.
    pub model_id: String,
    /// Exact upstream model slug sent in requests. Defaults to `model_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_model_id: Option<String>,
    /// References `[model_providers.<id>]`.
    pub provider_id: String,
    /// Human-readable display name (the runtime's `name` field, used in selectors).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Per-model context-window override (wins over the provider's value).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Maximum response length supported by this model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    /// Request-only flag: an omitted limit keeps the stored override; clearing it is explicit.
    #[serde(default, skip_serializing)]
    pub clear_max_output_tokens: bool,
    #[serde(default, skip_serializing)]
    pub capability_overrides: Option<DeclaredModelCapabilities>,
    #[serde(default)]
    pub managed: bool,
}

/// The list result: every provider + every model, joined by `provider_id`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderListModel {
    pub providers: Vec<ModelProviderEntry>,
    pub models: Vec<ModelEntry>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_capabilities: BTreeMap<String, DeclaredModelCapabilities>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub provider_capabilities: BTreeMap<String, DeclaredModelCapabilities>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredModelCapabilities {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing)]
    pub clear_reasoning_effort: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConnectionResult {
    pub provider_id: String,
    pub model_ids: Vec<String>,
}

/// Complete chat configuration downloaded after organization sign-in.
///
/// It is intentionally written through the same config.toml schema as a
/// provider/model created in Settings, so the embedded Runtime needs no
/// organization-specific sampling path.
pub(crate) struct OrganizationModelConfig {
    pub provider: String,
    pub models: Vec<OrganizationChatModel>,
    pub base_url: String,
    pub api_key: String,
    pub lease_until: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrganizationChatModel {
    pub id: String,
    pub context_window: Option<u64>,
}

// ---------------------------------------------------------------------------
// Read path (with lazy grouping of legacy per-model entries).
// ---------------------------------------------------------------------------

fn provider_api_key_env_names(table: &Map<String, Value>) -> Vec<&str> {
    match table.get("env_key") {
        Some(Value::String(name)) if !name.is_empty() => vec![name.as_str()],
        Some(Value::Array(names)) => names
            .iter()
            .filter_map(Value::as_str)
            .filter(|name| !name.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn resolved_provider_api_key(table: &Map<String, Value>) -> Option<String> {
    table
        .get("api_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(String::from)
        .or_else(|| {
            provider_api_key_env_names(table)
                .into_iter()
                .find_map(|name| {
                    std::env::var(name)
                        .ok()
                        .map(|value| value.trim().to_string())
                        .filter(|value| !value.is_empty())
                })
        })
}

/// Prefer explicit image support, then a documented model and endpoint match.
pub(crate) fn require_model_images_if_declared(model_id: &str) -> Result<(), String> {
    let config = read_config_checked()?;
    if project_images_supported(&config, model_id) == Some(false) {
        return Err("当前模型明确不支持图片输入，请切换支持视觉输入的模型或移除图片".into());
    }
    Ok(())
}

pub(crate) fn project_vision_access(
    model_id: &str,
    revision: &str,
) -> Result<ConfiguredModelAccess, String> {
    crate::harness::policy::require_model(model_id)?;
    let config = read_config_checked()?;
    if model_config_revision_of(&config) != revision {
        return Err("模型配置已变化，请刷新后重新授权图片".into());
    }
    if project_images_supported(&config, model_id) != Some(true) {
        return Err("尚未确认当前项目模型支持图片。请核对模型配置或切换已支持图片的模型。".into());
    }
    configured_model_access_from_config(&config, model_id)
}

fn project_images_supported(config: &Value, model_id: &str) -> Option<bool> {
    let (model, provider) = model_and_provider_tables(config, model_id);
    capabilities_from_tables(model, provider)
        .images
        .or_else(|| {
            let model = model?;
            let inherited = |key| {
                model.get(key).and_then(Value::as_str).or_else(|| {
                    provider
                        .and_then(|table| table.get(key))
                        .and_then(Value::as_str)
                })
            };
            let backend = match inherited("api_backend").unwrap_or("chat_completions") {
                "chat_completions" => ApiBackend::ChatCompletions,
                "responses" => ApiBackend::Responses,
                "messages" => ApiBackend::Messages,
                _ => return None,
            };
            let remote_id = model
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or(model_id);
            let base_url = inherited("api_base_url").or_else(|| inherited("base_url"))?;
            model_capability_profile(remote_id, base_url, &backend)?.images
        })
}

fn declared_model_capabilities(config: &Value, model_id: &str) -> DeclaredModelCapabilities {
    let (model, provider) = model_and_provider_tables(config, model_id);
    capabilities_from_tables(model, provider)
}

fn model_and_provider_tables<'a>(
    config: &'a Value,
    model_id: &str,
) -> (Option<&'a Table>, Option<&'a Table>) {
    let model = config
        .get("model")
        .and_then(Value::as_table)
        .and_then(|models| models.get(model_id))
        .and_then(Value::as_table);
    let provider = model
        .and_then(|model| model.get("model_provider"))
        .and_then(Value::as_str)
        .and_then(|id| {
            config
                .get("model_providers")
                .and_then(Value::as_table)?
                .get(id)
        })
        .and_then(Value::as_table);
    (model, provider)
}

fn capabilities_from_tables(
    model: Option<&Table>,
    provider: Option<&Table>,
) -> DeclaredModelCapabilities {
    let model_field = |key| model.and_then(|fields| fields.get(key));
    let provider_field = |key| provider.and_then(|fields| fields.get(key));
    let boolean = |key| {
        model_field(key)
            .and_then(Value::as_bool)
            .or_else(|| provider_field(key).and_then(Value::as_bool))
    };
    let effort_options = model_field("reasoning_efforts")
        .and_then(Value::as_array)
        .or_else(|| provider_field("reasoning_efforts").and_then(Value::as_array));
    let levels = effort_options.map(|values| {
        values
            .iter()
            .filter_map(read_reasoning_effort)
            .collect::<Vec<_>>()
    });
    let cleared_levels = levels.as_ref().is_some_and(Vec::is_empty);
    let use_request_default = cleared_levels
        || model_field("reasoning_effort_auto").and_then(Value::as_bool) == Some(true);
    let reasoning_effort = if use_request_default {
        None
    } else {
        model_field("reasoning_effort")
            .and_then(read_reasoning_effort)
            .or_else(|| provider_field("reasoning_effort").and_then(read_reasoning_effort))
            .or_else(|| {
                let values = effort_options?;
                values
                    .iter()
                    .filter(|value| value.get("default").and_then(Value::as_bool) == Some(true))
                    .find_map(read_reasoning_effort)
                    .or_else(|| values.iter().find_map(read_reasoning_effort))
            })
    };
    let has_effort = reasoning_effort.is_some() || levels.as_ref().is_some_and(|v| !v.is_empty());
    DeclaredModelCapabilities {
        tools: boolean("supports_tool_calls"),
        images: boolean("supports_images"),
        reasoning: boolean("supports_reasoning_effort")
            .or_else(|| cleared_levels.then_some(false))
            .or(has_effort.then_some(true)),
        reasoning_effort,
        reasoning_efforts: levels,
        ..Default::default()
    }
}

impl DeclaredModelCapabilities {
    fn has_declarations(&self) -> bool {
        self.tools.is_some()
            || self.images.is_some()
            || self.reasoning.is_some()
            || self.reasoning_effort.is_some()
            || self.reasoning_efforts.is_some()
    }
}

fn read_reasoning_effort(value: &Value) -> Option<ReasoningEffort> {
    value
        .as_str()
        .or_else(|| value.get("value").and_then(Value::as_str))?
        .parse()
        .ok()
}

/// Native-only model access for the bounded, tool-free inline completion path.
/// Never serialize this type: credentials stay on the Rust side.
pub(crate) struct ConfiguredModelAccess {
    pub api_key: String,
    pub endpoint: String,
    pub catalog_model_id: Option<String>,
    pub remote_model_id: String,
    pub api_backend: String,
    pub auth_scheme: String,
    pub extra_headers: Vec<(String, String)>,
}

pub(crate) fn configured_model_access(model_id: &str) -> Result<ConfiguredModelAccess, String> {
    crate::harness::policy::require_model(model_id)?;
    configured_model_access_from_config(&read_config_checked()?, model_id)
}

/// A local, one-shot approval can outlive this process. Pin its resolved route
/// and credentials, including environment overrides, without exposing them
/// or treating a renewed lease or unrelated model edit as a new recipient.
pub(crate) fn execution_recipient(
    grant_id: uuid::Uuid,
    model_id: &str,
    runtime_revision: &str,
) -> Option<String> {
    let config = read_config_checked().ok()?;
    if model_config_revision_of(&config) != runtime_revision {
        return None;
    }
    let access = configured_model_access_from_config(&config, model_id).ok()?;
    Some(execution_route_proof(grant_id, &access))
}

fn execution_route_proof(grant: uuid::Uuid, access: &ConfiguredModelAccess) -> String {
    let material = serde_json::json!([
        "project-execution/v1",
        grant,
        access.catalog_model_id,
        access.endpoint,
        access.remote_model_id,
        access.api_backend,
        access.auth_scheme,
        access.api_key,
        access.extra_headers
    ]);
    format!("{:x}", Sha256::digest(material.to_string().as_bytes()))
}

fn configured_model_access_from_config(
    config: &Value,
    model_id: &str,
) -> Result<ConfiguredModelAccess, String> {
    if is_removed_model_id(model_id) {
        return Err("原模型已移除，请选择可用模型".into());
    }
    let model = config
        .get("model")
        .and_then(Value::as_table)
        .and_then(|models| models.get(model_id))
        .and_then(Value::as_table)
        .ok_or("模型不存在，请在设置中选择可用模型")?;
    let mut connection =
        if let Some(provider_id) = model.get("model_provider").and_then(Value::as_str) {
            config
                .get("model_providers")
                .and_then(Value::as_table)
                .and_then(|providers| providers.get(provider_id))
                .and_then(Value::as_table)
                .ok_or("模型连接已被删除")?
                .clone()
        } else {
            Map::new()
        };
    // As in the Runtime, a model can supply its own credential or replace
    // the whole set of routing headers/query parameters from the connection.
    let has_own_api_key = model
        .get("api_key")
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty());
    let has_own_env_key = !provider_api_key_env_names(model).is_empty();
    if has_own_api_key || has_own_env_key || model.get("auth_provider").is_some() {
        connection.remove("api_key");
        connection.remove("env_key");
    }
    for (key, value) in model {
        if matches!(
            key.as_str(),
            "extra_headers" | "env_http_headers" | "query_params"
        ) && value.as_table().is_some_and(Map::is_empty)
        {
            continue;
        }
        if (key == "api_key" && !has_own_api_key) || (key == "env_key" && !has_own_env_key) {
            continue;
        }
        connection.insert(key.clone(), value.clone());
    }
    if connection.get(MANAGED_BY_KEY).and_then(Value::as_str) == Some(MANAGED_BY_ORGANIZATION) {
        let lease = connection
            .get(LEASE_UNTIL_KEY)
            .and_then(Value::as_integer)
            .unwrap_or(0);
        if lease <= chrono::Utc::now().timestamp_millis() {
            return Err("组织模型配置已过期，请重新同步".into());
        }
    }
    let base = connection
        .get("base_url")
        .and_then(Value::as_str)
        .ok_or("模型未配置 Base URL")?;
    let parsed = validate_provider_base_url_with_options(base, false, true)?;
    if parsed.scheme() == "http" {
        let approved_http = approved_insecure_http_urls(config).iter().any(|url| {
            url::Url::parse(url.trim()).is_ok_and(|approved| {
                approved.as_str().trim_end_matches('/') == parsed.as_str().trim_end_matches('/')
            })
        });
        if !approved_http {
            validate_provider_base_url(base)?;
        }
    }
    let backend = connection
        .get("api_backend")
        .and_then(Value::as_str)
        .unwrap_or("chat_completions");
    validate_api_backend(backend)?;
    let auth = connection
        .get("auth_scheme")
        .and_then(Value::as_str)
        .unwrap_or("bearer");
    validate_auth_scheme(auth)?;
    let api_key = resolved_provider_api_key(&connection).ok_or("模型没有可用凭据")?;
    let remote_model_id = model
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(model_id)
        .trim();
    if remote_model_id.is_empty() {
        return Err("模型 ID 为空".into());
    }
    let mut extra_headers = model_connection_pairs(&connection, "extra_headers");
    for (name, variable) in model_connection_pairs(&connection, "env_http_headers") {
        if let Ok(value) = std::env::var(variable) {
            let value = value.trim();
            if !value.is_empty()
                && HeaderName::try_from(name.as_str()).is_ok()
                && HeaderValue::try_from(value).is_ok()
            {
                extra_headers.push((name, value.to_owned()));
            }
        }
    }
    let query_params = model_connection_pairs(&connection, "query_params");
    Ok(ConfiguredModelAccess {
        api_key,
        endpoint: inference_endpoint_with_query(base, backend, &query_params)?,
        catalog_model_id: Some(model_id.into()),
        remote_model_id: remote_model_id.into(),
        api_backend: backend.into(),
        auth_scheme: auth.into(),
        extra_headers,
    })
}

fn model_connection_pairs(connection: &Map<String, Value>, key: &str) -> Vec<(String, String)> {
    connection
        .get(key)
        .and_then(Value::as_table)
        .into_iter()
        .flat_map(|values| values.iter())
        .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
        .collect()
}

impl ConfiguredModelAccess {
    pub(crate) fn authorize(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> Result<reqwest::RequestBuilder, String> {
        let header_value = |value: &str| {
            HeaderValue::try_from(value).map_err(|_| "模型认证或额外请求头配置无效".to_string())
        };
        let mut headers = HeaderMap::new();
        if !self.api_key.is_empty() && self.auth_scheme == "x_api_key" {
            headers.insert("x-api-key", header_value(&self.api_key)?);
            headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
        } else if !self.api_key.is_empty() {
            headers.insert(
                reqwest::header::AUTHORIZATION,
                header_value(&format!("Bearer {}", self.api_key))?,
            );
        }
        for (name, value) in &self.extra_headers {
            let name = HeaderName::try_from(name.as_str()).map_err(|_| "模型额外请求头名称无效")?;
            headers.insert(name, header_value(value)?);
        }
        Ok(builder.headers(headers))
    }

    pub(crate) fn response_text(&self, value: &serde_json::Value) -> Option<String> {
        model_response_text(value, &self.api_backend)
    }
}

pub(crate) fn model_response_text(value: &serde_json::Value, backend: &str) -> Option<String> {
    match backend {
        "responses" => value
            .get("output")
            .and_then(serde_json::Value::as_array)
            .map(|output| {
                output
                    .iter()
                    .filter(|item| item["type"] == "message")
                    .filter_map(|item| item.get("content").and_then(serde_json::Value::as_array))
                    .flatten()
                    .filter(|item| item["type"] == "output_text")
                    .filter_map(|item| item.get("text").and_then(serde_json::Value::as_str))
                    .collect::<String>()
            }),
        "messages" => value
            .get("content")
            .and_then(serde_json::Value::as_array)
            .map(|content| {
                content
                    .iter()
                    .filter(|item| item["type"] == "text")
                    .filter_map(|item| item.get("text").and_then(serde_json::Value::as_str))
                    .collect::<String>()
            }),
        _ => value
            .pointer("/choices/0/message/content")
            .and_then(serde_json::Value::as_str)
            .map(String::from),
    }
}

/// Mask helper: returns `Some("••••")` only when a static key or referenced
/// environment variable currently resolves to a non-empty credential.
fn masked_key(table: &Map<String, Value>) -> Option<String> {
    if resolved_provider_api_key(table).is_some() {
        Some("••••".into())
    } else {
        None
    }
}

/// Read a `[model_providers.<id>]` table into an entry. The api_key is masked.
fn provider_from_table(id: &str, table: &Map<String, Value>) -> ModelProviderEntry {
    let source = match table.get(MANAGED_BY_KEY).and_then(Value::as_str) {
        Some(MANAGED_BY_ORGANIZATION) => "organization",
        _ => "personal",
    };
    let managed = source != "personal";
    let api_key = masked_key(table);
    ModelProviderEntry {
        id: id.to_string(),
        provider_kind: infer_provider_kind(table),
        label: table
            .get(LABEL_KEY)
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| managed.then(|| "组织提供".to_string())),
        api_key: api_key.clone(),
        base_url: table
            .get("base_url")
            .and_then(Value::as_str)
            .map(String::from),
        api_backend: table
            .get("api_backend")
            .and_then(Value::as_str)
            .map(String::from),
        auth_scheme: table
            .get("auth_scheme")
            .and_then(Value::as_str)
            .map(String::from),
        context_window: table
            .get("context_window")
            .and_then(Value::as_integer)
            .map(|n| n as u64),
        allow_insecure_http: (!managed
            || source == "organization" && id == ORGANIZATION_PROVIDER_ID)
            && table.get(ALLOW_INSECURE_HTTP_KEY).and_then(Value::as_bool) == Some(true),
        source: source.into(),
        managed,
        credential_configured: api_key.is_some(),
        synced_at: table
            .get(SYNCED_AT_KEY)
            .and_then(Value::as_integer)
            .map(|n| n as u64),
        organization_provider: table
            .get("organization_provider")
            .and_then(Value::as_str)
            .map(String::from),
    }
}

/// Group legacy `[model.*]` entries (those carrying their own key/url, i.e. the
/// old per-model shape) into synthetic providers keyed by `base_url|api_key`.
/// Returns (synthetic_providers, synthetic_models). Disk is NOT modified.
///
/// Each group's id is derived from its provider_kind, de-duplicated against the
/// `taken_ids` set so two different custom endpoints don't collide.
fn group_legacy_models(
    models: &Map<String, Value>,
    taken_ids: &mut std::collections::HashSet<String>,
) -> (Vec<ModelProviderEntry>, Vec<ModelEntry>) {
    // group_key -> (provider_kind, base_url, first table for field inference)
    use std::collections::BTreeMap;
    let mut groups: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut group_order: Vec<String> = Vec::new();
    // group_key -> [model_id]
    let mut members: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for (model_id, v) in models {
        let Some(table) = v.as_table() else { continue };
        // Only legacy entries that carry their own connection config.
        let has_key = table.contains_key("api_key") || table.contains_key("env_key");
        let has_url = table.contains_key("base_url");
        if !has_key && !has_url {
            continue;
        }
        // Skip entries already migrated (they reference a provider).
        if table.contains_key("model_provider") {
            continue;
        }
        let base_url = table
            .get("base_url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        // Keep distinct credentials/protocols in distinct synthetic groups.
        // The full signature stays in memory only and is never returned to the
        // frontend or logged.
        let credential_sig = table
            .get("api_key")
            .map(Value::to_string)
            .or_else(|| table.get("env_key").map(Value::to_string))
            .unwrap_or_else(|| "nokey".into());
        let backend_sig = table
            .get("api_backend")
            .map(Value::to_string)
            .unwrap_or_default();
        let auth_sig = table
            .get("auth_scheme")
            .map(Value::to_string)
            .unwrap_or_default();
        let group_key = format!("{base_url}|{credential_sig}|{backend_sig}|{auth_sig}");
        if !groups.contains_key(&group_key) {
            let kind = infer_provider_kind(table);
            groups.insert(group_key.clone(), (kind, base_url.clone()));
            group_order.push(group_key.clone());
        }
        members
            .entry(group_key.clone())
            .or_default()
            .push(model_id.clone());
    }

    let mut providers = Vec::new();
    let mut out_models = Vec::new();
    for gk in group_order {
        let (kind, base_url) = groups[&gk].clone();
        let id = allocate_provider_id(&kind, taken_ids);
        // Determine representative fields from the first member's table.
        let first_table = members[&gk]
            .first()
            .and_then(|mid| models.get(mid))
            .and_then(Value::as_table);
        providers.push(ModelProviderEntry {
            id: id.clone(),
            provider_kind: kind,
            label: None,
            api_key: first_table.and_then(masked_key),
            base_url: Some(base_url),
            api_backend: first_table
                .and_then(|t| t.get("api_backend"))
                .and_then(Value::as_str)
                .map(String::from),
            auth_scheme: first_table
                .and_then(|t| t.get("auth_scheme"))
                .and_then(Value::as_str)
                .map(String::from),
            context_window: first_table
                .and_then(|t| t.get("context_window"))
                .and_then(Value::as_integer)
                .map(|n| n as u64),
            allow_insecure_http: first_table
                .and_then(|t| t.get(ALLOW_INSECURE_HTTP_KEY))
                .and_then(Value::as_bool)
                == Some(true),
            source: "legacy".into(),
            managed: false,
            credential_configured: first_table.and_then(masked_key).is_some(),
            synced_at: None,
            organization_provider: None,
        });
        for mid in &members[&gk] {
            let table = models
                .get(mid)
                .and_then(Value::as_table)
                .expect("checked above");
            out_models.push(ModelEntry {
                model_id: mid.clone(),
                remote_model_id: table.get("model").and_then(Value::as_str).map(String::from),
                provider_id: id.clone(),
                name: table.get("name").and_then(Value::as_str).map(String::from),
                context_window: table
                    .get("context_window")
                    .and_then(Value::as_integer)
                    .map(|n| n as u64),
                max_output_tokens: table
                    .get("max_completion_tokens")
                    .and_then(Value::as_integer)
                    .and_then(|n| u32::try_from(n).ok()),
                clear_max_output_tokens: false,
                capability_overrides: None,
                managed: false,
            });
        }
    }
    (providers, out_models)
}

/// Locate the connection fields and members behind one synthetic legacy
/// provider id. This lets the new editor test and migrate old per-model config
/// without sending the original secret through the webview.
fn legacy_provider_details(config: &Value, provider_id: &str) -> Option<(Value, Vec<ModelEntry>)> {
    let providers = config.get("model_providers").and_then(Value::as_table);
    let mut taken = providers
        .map(|providers| providers.keys().cloned().collect())
        .unwrap_or_default();
    let model_tables = config.get("model").and_then(Value::as_table)?;
    let (legacy_providers, legacy_models) = group_legacy_models(model_tables, &mut taken);
    if !legacy_providers
        .iter()
        .any(|provider| provider.id == provider_id)
    {
        return None;
    }
    let members = legacy_models
        .into_iter()
        .filter(|model| model.provider_id == provider_id)
        .collect::<Vec<_>>();
    let representative = members
        .first()
        .and_then(|model| model_tables.get(&model.model_id))
        .and_then(Value::as_table)?;
    let mut connection = Map::new();
    for key in [
        "base_url",
        "api_base_url",
        "api_key",
        "env_key",
        "api_backend",
        "auth_scheme",
        "extra_headers",
        "query_params",
        "env_http_headers",
        "auth_provider",
        "auth",
        "context_window",
    ] {
        if let Some(value) = representative.get(key) {
            connection.insert(key.into(), value.clone());
        }
    }
    Some((Value::Table(connection), members))
}

/// Produce a stable, human-readable provider id that isn't already taken.
/// `openai`, then `openai-2`, `openai-3`, ... Inserts the chosen id into
/// `taken` so successive calls within one read don't collide.
fn allocate_provider_id(kind: &str, taken: &mut std::collections::HashSet<String>) -> String {
    if !taken.contains(kind) {
        taken.insert(kind.to_string());
        return kind.to_string();
    }
    let mut n = 2;
    loop {
        let candidate = format!("{kind}-{n}");
        if !taken.contains(&candidate) {
            taken.insert(candidate.clone());
            return candidate;
        }
        n += 1;
    }
}

fn stored_model_slug(model_id: &str, value: &Value) -> String {
    value
        .as_table()
        .and_then(|table| table.get("model"))
        .and_then(Value::as_str)
        .unwrap_or(model_id)
        .to_string()
}

fn allocate_model_id(
    remote_model_id: &str,
    provider_id: &str,
    models: &Map<String, Value>,
) -> String {
    if let Some((id, _)) = models.iter().find(|(id, value)| {
        value
            .as_table()
            .and_then(|table| table.get("model_provider"))
            .and_then(Value::as_str)
            == Some(provider_id)
            && stored_model_slug(id, value) == remote_model_id
    }) {
        return id.clone();
    }
    if !models.contains_key(remote_model_id) {
        return remote_model_id.to_string();
    }
    let base = format!("{provider_id}/{remote_model_id}");
    if !models.contains_key(&base) {
        return base;
    }
    let mut suffix = 2;
    loop {
        let candidate = format!("{base}-{suffix}");
        if !models.contains_key(&candidate) {
            return candidate;
        }
        suffix += 1;
    }
}

fn remove_unselected_provider_models(
    models: &mut Map<String, Value>,
    provider_id: &str,
    selected: &std::collections::HashSet<String>,
) -> Vec<String> {
    let stale = models
        .iter()
        .filter_map(|(model_id, value)| {
            let belongs_to_provider = value
                .as_table()
                .and_then(|table| table.get("model_provider"))
                .and_then(Value::as_str)
                == Some(provider_id);
            (belongs_to_provider && !selected.contains(model_id) && !is_organization_model(value))
                .then(|| model_id.clone())
        })
        .collect::<Vec<_>>();
    for model_id in &stale {
        models.remove(model_id);
    }
    stale
}

fn validate_personal_provider_target(config: &Value, provider_id: &str) -> Result<(), String> {
    if provider_id == REMOVED_PROVIDER_ID {
        return Err("此连接已移除，请添加新的个人连接".into());
    }
    if provider_id == ORGANIZATION_PROVIDER_ID {
        return Err("组织托管连接不能由本地设置修改".into());
    }
    let existing = config
        .get("model_providers")
        .and_then(Value::as_table)
        .and_then(|providers| providers.get(provider_id));
    if existing.is_some_and(is_organization_managed) {
        return Err("组织托管连接不能由本地设置修改".into());
    }
    if existing.is_some_and(is_removed_provider) {
        return Err("此连接已移除，请添加新的个人连接".into());
    }
    Ok(())
}

fn validate_personal_model_target(config: &Value, model_id: &str) -> Result<(), String> {
    if model_id.starts_with(REMOVED_MODEL_PREFIX) {
        return Err("此模型已移除，请选择其他模型".into());
    }
    if model_id.starts_with(ORGANIZATION_MODEL_PREFIX) {
        return Err("组织模型目录不能由本地设置修改".into());
    }
    let existing = config
        .get("model")
        .and_then(Value::as_table)
        .and_then(|models| models.get(model_id));
    if existing.is_some_and(is_organization_model) {
        return Err("组织托管模型不能由本地设置修改".into());
    }
    if existing.is_some_and(is_removed_config_model) {
        return Err("此模型已移除，请选择其他模型".into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Write helpers.
// ---------------------------------------------------------------------------

/// Resolve a single field using the priority chain:
///   explicit (non-empty Some) > existing disk value > preset default > error.
fn resolve_field(
    explicit: &Option<String>,
    existing: Option<&Value>,
    preset_val: Option<&'static str>,
    field_name: &str,
    is_custom: bool,
) -> Result<String, String> {
    if let Some(v) = explicit {
        if !v.is_empty() {
            return Ok(v.clone());
        }
    }
    if let Some(v) = existing.and_then(Value::as_str) {
        return Ok(v.to_string());
    }
    if let Some(p) = preset_val {
        return Ok(p.to_string());
    }
    if is_custom {
        Err(format!(
            "custom provider is missing required field '{field_name}' (set it in the Advanced section)"
        ))
    } else {
        Err(format!("internal error: no preset for {field_name}"))
    }
}

const PROVIDER_CREDENTIAL_FIELDS: &[&str] = &[
    "api_key",
    "env_key",
    "extra_headers",
    "query_params",
    "env_http_headers",
    "auth_provider",
    "auth",
];

fn provider_origin_changed(existing: &Value, base_url: &url::Url) -> bool {
    existing
        .get("base_url")
        .and_then(Value::as_str)
        .or_else(|| existing.get("api_base_url").and_then(Value::as_str))
        .and_then(|old| url::Url::parse(old.trim()).ok())
        .is_none_or(|old| old.origin() != base_url.origin())
}

fn validate_provider_model_retarget(
    config: &Value,
    provider_id: &str,
    existing: Option<&Value>,
    rendered: &Value,
    legacy_models: &[ModelEntry],
) -> Result<(), String> {
    let Some(existing) = existing else {
        return Ok(());
    };
    let base_url = rendered["base_url"]
        .as_str()
        .and_then(|base| url::Url::parse(base.trim()).ok())
        .ok_or("Base URL 格式不正确")?;
    if !provider_origin_changed(existing, &base_url) {
        return Ok(());
    }
    let Some(models) = config.get("model").and_then(Value::as_table) else {
        return Ok(());
    };
    // Per-model overrides can either send the old credentials to the new
    // endpoint or send the newly entered key to a model's previous endpoint.
    let has_connection_override = models.iter().any(|(id, model)| {
        if model.get("model_provider").and_then(Value::as_str) == Some(provider_id) {
            return model.get("base_url").is_some()
                || model.get("api_base_url").is_some()
                || PROVIDER_CREDENTIAL_FIELDS
                    .iter()
                    .any(|key| model.get(*key).is_some());
        }
        legacy_models.iter().any(|entry| &entry.model_id == id)
            && PROVIDER_CREDENTIAL_FIELDS
                .iter()
                .any(|key| !matches!(*key, "api_key" | "env_key") && model.get(*key).is_some())
    });
    if has_connection_override {
        return Err("此连接的模型有独立的地址或认证配置。请为新地址添加连接。".into());
    }
    Ok(())
}

/// Render a `[model_providers.<id>]` table from an entry, preserving any
/// unrecognized keys already on disk.
fn provider_to_table(p: &ModelProviderEntry, existing: Option<&Value>) -> Result<Value, String> {
    let preset = preset(&p.provider_kind);
    // "Custom-like" kinds (custom / custom_anthropic) have no preset base_url,
    // so base_url must be user-supplied → a missing one is a hard error.
    let needs_base_url = preset.as_ref().and_then(|p| p.base_url).is_none();

    if let Some(b) = &p.api_backend {
        validate_api_backend(b)?;
    }
    if let Some(s) = &p.auth_scheme {
        validate_auth_scheme(s)?;
    }

    let mut table = match existing.and_then(Value::as_table) {
        Some(t) => t.clone(),
        None => Map::new(),
    };
    let existing_str = |key: &str| existing.and_then(Value::as_table).and_then(|t| t.get(key));

    let base_url = resolve_field(
        &p.base_url,
        existing_str("base_url"),
        preset.as_ref().and_then(|p| p.base_url),
        "base_url",
        needs_base_url,
    )?;
    let personal_http = p.allow_insecure_http && !p.managed && p.source != "organization";
    let organization_http = p.allow_insecure_http
        && p.managed
        && p.source == "organization"
        && p.id == ORGANIZATION_PROVIDER_ID;
    let allow_insecure_http = personal_http || organization_http;
    let parsed_base_url = validate_personal_provider_base_url(&base_url, allow_insecure_http)?;
    if existing.is_some_and(|old| provider_origin_changed(old, &parsed_base_url)) {
        let has_credentials = PROVIDER_CREDENTIAL_FIELDS
            .iter()
            .any(|key| table.contains_key(*key));
        let has_new_key = p
            .api_key
            .as_deref()
            .map(str::trim)
            .is_some_and(|key| !key.is_empty() && !key.starts_with('•'));
        if has_credentials && !has_new_key {
            return Err("服务地址已更换，请填写新地址的 API Key。".into());
        }
        for key in PROVIDER_CREDENTIAL_FIELDS {
            table.remove(*key);
        }
        table.remove("api_base_url");
    }
    let api_backend = resolve_field(
        &p.api_backend,
        existing_str("api_backend"),
        preset.as_ref().map(|p| p.api_backend),
        "api_backend",
        needs_base_url,
    )?;
    let auth_scheme = resolve_field(
        &p.auth_scheme,
        existing_str("auth_scheme"),
        preset.as_ref().map(|p| p.auth_scheme),
        "auth_scheme",
        needs_base_url,
    )?;

    table.insert("base_url".into(), Value::String(base_url));
    table.insert("api_backend".into(), Value::String(api_backend));
    table.insert("auth_scheme".into(), Value::String(auth_scheme));
    if allow_insecure_http && parsed_base_url.scheme() == "http" {
        table.insert(ALLOW_INSECURE_HTTP_KEY.into(), Value::Boolean(true));
    } else {
        table.remove(ALLOW_INSECURE_HTTP_KEY);
    }

    if let Some(label) = p.label.as_deref() {
        let label = label.trim();
        if label.is_empty() {
            table.remove(LABEL_KEY);
        } else {
            table.insert(LABEL_KEY.into(), Value::String(label.to_string()));
        }
    }

    if let Some(cw) = p.context_window {
        table.insert("context_window".into(), Value::Integer(cw as i64));
    } else {
        table.remove("context_window");
    }

    // Only touch api_key when the caller supplied one. Some("") clears it.
    if let Some(key) = &p.api_key {
        let key = key.trim();
        if key.is_empty() {
            table.remove("api_key");
        } else if key.starts_with('•') {
            // Mask coming back from the UI — treat as no-op.
        } else {
            table.insert("api_key".into(), Value::String(key.to_string()));
        }
    }

    Ok(Value::Table(table))
}

/// Render a `[model.<id>]` table from an entry. Connection config lives on the
/// provider now, so we strip any legacy base_url/api_key/api_backend/auth_scheme
/// the table may have carried (migration). Preserves unrecognized keys.
fn model_to_table(m: &ModelEntry, existing: Option<&Value>) -> Value {
    let mut table = match existing.and_then(Value::as_table) {
        Some(t) => t.clone(),
        None => Map::new(),
    };

    // The model slug the runtime will request. Defaults to the table key when absent.
    let remote_model_id = m
        .remote_model_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(&m.model_id);
    table.insert("model".into(), Value::String(remote_model_id.to_string()));
    // Reference the provider for connection/auth config.
    table.insert(
        "model_provider".into(),
        Value::String(m.provider_id.clone()),
    );

    if let Some(name) = &m.name {
        if name.is_empty() {
            table.remove("name");
        } else {
            table.insert("name".into(), Value::String(name.clone()));
        }
    } else {
        table.remove("name");
    }

    if let Some(cw) = m.context_window {
        table.insert("context_window".into(), Value::Integer(cw as i64));
    } else {
        // Per-model override cleared → fall back to provider's value.
        table.remove("context_window");
    }
    if m.clear_max_output_tokens {
        table.remove("max_completion_tokens");
    } else if let Some(max_output) = m.max_output_tokens {
        table.insert(
            "max_completion_tokens".into(),
            Value::Integer(i64::from(max_output)),
        );
    }
    if let Some(capabilities) = &m.capability_overrides {
        for (key, enabled) in [
            ("supports_tool_calls", capabilities.tools),
            ("supports_images", capabilities.images),
            ("supports_reasoning_effort", capabilities.reasoning),
        ] {
            if let Some(enabled) = enabled {
                table.insert(key.into(), Value::Boolean(enabled));
            }
        }
        if let Some(effort) = capabilities.reasoning_effort {
            table.insert(
                "reasoning_effort".into(),
                Value::String(effort.as_str().into()),
            );
            table.remove("reasoning_effort_auto");
        } else if capabilities.clear_reasoning_effort {
            table.remove("reasoning_effort");
            table.insert("reasoning_effort_auto".into(), Value::Boolean(true));
        }
        if let Some(levels) = &capabilities.reasoning_efforts {
            let previous = table.get("reasoning_efforts").and_then(Value::as_array);
            let values = levels
                .iter()
                .map(|level| {
                    previous
                        .and_then(|items| {
                            items
                                .iter()
                                .find(|item| read_reasoning_effort(item) == Some(*level))
                        })
                        .cloned()
                        .unwrap_or_else(|| Value::String(level.as_str().into()))
                })
                .collect();
            table.insert("reasoning_efforts".into(), Value::Array(values));
        }
    }

    // Migrate away legacy per-model connection fields (now on the provider).
    for k in [
        "base_url",
        "api_key",
        "api_backend",
        "auth_scheme",
        "env_key",
    ] {
        table.remove(k);
    }

    Value::Table(table)
}

fn validate_model_capability_overrides(
    model: &ModelEntry,
    provider: &Value,
    existing: Option<&Value>,
) -> Result<(), String> {
    let Some(overrides) = model.capability_overrides.as_ref() else {
        return Ok(());
    };
    let inherited_string = |key| {
        existing
            .and_then(|entry| entry.get(key))
            .or_else(|| provider.get(key))
            .and_then(Value::as_str)
    };
    let backend = match provider.get("api_backend").and_then(Value::as_str) {
        Some("responses") => ApiBackend::Responses,
        Some("messages") => ApiBackend::Messages,
        _ => ApiBackend::ChatCompletions,
    };
    let base_url = inherited_string("api_base_url")
        .or_else(|| provider.get("base_url").and_then(Value::as_str))
        .unwrap_or_default();
    let remote = model.remote_model_id.as_deref().unwrap_or(&model.model_id);
    let profile = model_capability_profile(remote, base_url, &backend);
    let allowed = |effort: ReasoningEffort| {
        (backend != ApiBackend::Messages
            || !matches!(effort, ReasoningEffort::None | ReasoningEffort::Minimal))
            && profile.is_none_or(|profile| profile.reasoning_efforts.contains(&effort))
    };
    if overrides
        .reasoning_efforts
        .as_ref()
        .is_some_and(|levels| levels.iter().any(|&effort| !allowed(effort)))
        || overrides.reasoning_effort.is_some_and(|effort| {
            !allowed(effort)
                || overrides
                    .reasoning_efforts
                    .as_ref()
                    .is_some_and(|levels| !levels.contains(&effort))
        })
    {
        return Err("当前模型或协议不支持所选思考档位，请重新选择。".into());
    }
    Ok(())
}

fn validate_model_limits(
    model: &ModelEntry,
    provider_context_window: Option<u64>,
    existing: Option<&Value>,
) -> Result<(), String> {
    if model.clear_max_output_tokens && model.max_output_tokens.is_some() {
        return Err("不能同时设置和清除最大输出".into());
    }
    if model.context_window == Some(0) || provider_context_window == Some(0) {
        return Err("上下文窗口必须大于 0".into());
    }
    let saved_max_output = existing
        .and_then(Value::as_table)
        .and_then(|table| table.get("max_completion_tokens"))
        .and_then(Value::as_integer)
        .and_then(|value| u32::try_from(value).ok());
    let effective_max_output = if model.clear_max_output_tokens {
        None
    } else {
        model.max_output_tokens.or(saved_max_output)
    };
    if let Some(max_output) = effective_max_output {
        if max_output == 0 {
            return Err("最大输出必须大于 0".into());
        }
        if model
            .context_window
            .or(provider_context_window)
            .is_some_and(|window| u64::from(max_output) > window)
        {
            return Err("最大输出不能超过上下文窗口".into());
        }
    }
    Ok(())
}

/// Ensure a top-level table exists in the config root, returning a mut ref.
fn ensure_table<'a>(
    config: &'a mut Value,
    key: &str,
) -> Result<&'a mut Map<String, Value>, String> {
    let root = config
        .as_table_mut()
        .ok_or_else(|| "config root not a table".to_string())?;
    if !root.contains_key(key) {
        root.insert(key.into(), Value::Table(Map::new()));
    }
    root.get_mut(key)
        .and_then(Value::as_table_mut)
        .ok_or_else(|| format!("config.{key} not a table"))
}

fn is_organization_managed(value: &Value) -> bool {
    value
        .as_table()
        .and_then(|table| table.get(MANAGED_BY_KEY))
        .and_then(Value::as_str)
        == Some(MANAGED_BY_ORGANIZATION)
}

fn is_organization_model(value: &Value) -> bool {
    is_organization_managed(value)
        || value
            .as_table()
            .and_then(|table| table.get("model_provider"))
            .and_then(Value::as_str)
            == Some(ORGANIZATION_PROVIDER_ID)
}

fn is_removed_provider(value: &Value) -> bool {
    value
        .as_table()
        .and_then(|table| table.get(MANAGED_BY_KEY))
        .and_then(Value::as_str)
        == Some(REMOVED_MANAGED_BY)
}

fn is_removed_config_model(value: &Value) -> bool {
    is_removed_provider(value)
        || value
            .as_table()
            .and_then(|table| table.get("model_provider"))
            .and_then(Value::as_str)
            == Some(REMOVED_PROVIDER_ID)
}

/// Reserved IDs only: personal models with similar names are untouched.
pub(crate) fn is_removed_model_id(id: &str) -> bool {
    id.starts_with(REMOVED_MODEL_PREFIX)
}

pub(crate) fn clear_removed_model_reference(value: &mut serde_json::Value) -> bool {
    if value.as_str().is_some_and(is_removed_model_id) {
        *value = serde_json::Value::Null;
        true
    } else {
        false
    }
}

/// Remove the retired catalog and its preferences without creating any model,
/// provider, credential, or replacement selection. Unknown user settings survive.
fn remove_retired_model_config(config: &mut Value) -> Result<(), String> {
    let Some(root) = config.as_table_mut() else {
        return Ok(());
    };
    let mut removed_providers = std::collections::HashSet::from([REMOVED_PROVIDER_ID.to_string()]);
    if let Some(providers) = root
        .get_mut("model_providers")
        .and_then(Value::as_table_mut)
    {
        removed_providers.extend(
            providers
                .iter()
                .filter(|(_, entry)| is_removed_provider(entry))
                .map(|(id, _)| id.clone()),
        );
        providers.retain(|id, _| !removed_providers.contains(id));
    }
    let mut removed_models = std::collections::HashSet::<String>::new();
    if let Some(models) = root.get_mut("model").and_then(Value::as_table_mut) {
        models.retain(|id, entry| {
            let removed = is_removed_model_id(id)
                || is_removed_config_model(entry)
                || entry
                    .get("model_provider")
                    .and_then(Value::as_str)
                    .is_some_and(|id| removed_providers.contains(id));
            if removed {
                removed_models.insert(id.to_owned());
            }
            !removed
        });
    }
    if let Some(selection) = root.get_mut("models").and_then(Value::as_table_mut) {
        selection.retain(|_, value| {
            !value
                .as_str()
                .is_some_and(|id| is_removed_model_id(id) || removed_models.contains(id))
        });
        for key in ["allowed_models", "hidden_models", "disabled_models"] {
            if let Some(patterns) = selection.get_mut(key).and_then(Value::as_array_mut) {
                let before = patterns.len();
                patterns.retain(|value| {
                    !value
                        .as_str()
                        .is_some_and(|id| is_removed_model_id(id) || removed_models.contains(id))
                });
                if before != 0 && patterns.is_empty() {
                    selection.remove(key);
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn remove_retired_models_before_runtime() -> Result<(), String> {
    update_config_checked(remove_retired_model_config)
}

/// Apply downloaded organization models to an in-memory config document.
/// Existing personal providers/models are preserved. A namespaced local model
/// id prevents a server model such as `gpt-4o` from replacing a user's own
/// entry. The nested `model` value is the model ID accepted by the gateway.
fn apply_organization_model_config(
    config: &mut Value,
    downloaded: &OrganizationModelConfig,
) -> Result<String, String> {
    let provider = downloaded.provider.trim();
    let first_model = downloaded
        .models
        .first()
        .ok_or("organization model config is incomplete")?;
    let default_model_id = format!("{ORGANIZATION_MODEL_PREFIX}{}", first_model.id);
    let base_url = downloaded.base_url.trim().trim_end_matches('/');
    let api_key = downloaded.api_key.trim();
    if provider.is_empty() || base_url.is_empty() || api_key.is_empty() {
        return Err("organization model config is incomplete".into());
    }
    let parsed_base_url = validate_provider_base_url_with_options(base_url, false, true)
        .map_err(|error| format!("invalid organization model Base URL: {error}"))?;

    let normalized_provider = provider.to_ascii_lowercase();
    let provider_kind = match normalized_provider.as_str() {
        "openai" => "openai",
        "anthropic" => "anthropic",
        "deepseek" => "deepseek",
        "qwen" | "dashscope" => "qwen",
        "minimax" => "minimax",
        "anthropic-compatible" | "anthropic_compatible" | "custom_anthropic" => "custom_anthropic",
        _ => "custom",
    };
    let provider_preset = preset(provider_kind);
    let api_backend = provider_preset
        .as_ref()
        .map(|preset| preset.api_backend)
        .unwrap_or("chat_completions");
    let auth_scheme = provider_preset
        .as_ref()
        .map(|preset| preset.auth_scheme)
        .unwrap_or("bearer");
    let synced_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let entry = ModelProviderEntry {
        id: ORGANIZATION_PROVIDER_ID.into(),
        provider_kind: provider_kind.into(),
        label: Some("组织提供".into()),
        api_key: Some(api_key.into()),
        base_url: Some(base_url.into()),
        api_backend: Some(api_backend.into()),
        auth_scheme: Some(auth_scheme.into()),
        context_window: None,
        source: "organization".into(),
        managed: true,
        allow_insecure_http: parsed_base_url.scheme() == "http",
        credential_configured: true,
        synced_at: Some(synced_at),
        organization_provider: Some(provider.into()),
    };
    {
        let providers = ensure_table(config, "model_providers")?;
        let existing = providers.get(ORGANIZATION_PROVIDER_ID);
        let mut rendered = provider_to_table(&entry, existing)?;
        let table = rendered
            .as_table_mut()
            .ok_or("organization provider config is not a table")?;
        table.insert(
            MANAGED_BY_KEY.into(),
            Value::String(MANAGED_BY_ORGANIZATION.into()),
        );
        table.insert(
            "organization_provider".into(),
            Value::String(provider.into()),
        );
        table.insert(SYNCED_AT_KEY.into(), Value::Integer(synced_at as i64));
        table.insert(
            LEASE_UNTIL_KEY.into(),
            Value::Integer(downloaded.lease_until as i64),
        );
        providers.insert(ORGANIZATION_PROVIDER_ID.into(), rendered);
    }

    let models = ensure_table(config, "model")?;
    models.retain(|_, value| !is_organization_model(value));
    for model in &downloaded.models {
        let model_id = format!("{ORGANIZATION_MODEL_PREFIX}{}", model.id);
        let rendered = model_to_table(
            &ModelEntry {
                model_id: model_id.clone(),
                remote_model_id: Some(model.id.clone()),
                provider_id: ORGANIZATION_PROVIDER_ID.into(),
                name: Some(model.id.clone()),
                context_window: model.context_window,
                max_output_tokens: None,
                clear_max_output_tokens: false,
                capability_overrides: None,
                managed: true,
            },
            None,
        );
        models.insert(model_id, rendered);
    }

    if let Some(defaults) = config
        .as_table_mut()
        .and_then(|root| root.get_mut("models"))
        .and_then(Value::as_table_mut)
    {
        if defaults
            .get("default")
            .and_then(Value::as_str)
            .is_some_and(|selected| {
                selected
                    .strip_prefix(ORGANIZATION_MODEL_PREFIX)
                    .is_some_and(|id| !downloaded.models.iter().any(|model| model.id == id))
            })
        {
            defaults.remove("default");
        }
    }

    Ok(default_model_id)
}

/// Persist downloaded organization models alongside the user's own models.
pub(crate) fn save_organization_model_config(
    downloaded: OrganizationModelConfig,
) -> Result<String, String> {
    update_config(|config| apply_organization_model_config(config, &downloaded))
}

/// Remove every organization-managed provider/model while preserving personal
/// connections. Used when the server disables chat configuration or the user
/// signs out, so downloaded credentials cannot outlive organization access.
pub(crate) fn remove_organization_model_config() -> Result<bool, String> {
    update_config(|config| Ok(remove_organization_model_config_from(config)))
}

fn remove_organization_model_config_from(config: &mut Value) -> bool {
    let mut changed = false;
    let mut removed_model_ids = Vec::new();

    if let Some(providers) = config
        .as_table_mut()
        .and_then(|root| root.get_mut("model_providers"))
        .and_then(Value::as_table_mut)
    {
        let stale = providers
            .iter()
            .filter(|(_, value)| is_organization_managed(value))
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in stale {
            changed |= providers.remove(&id).is_some();
        }
    }

    if let Some(models) = config
        .as_table_mut()
        .and_then(|root| root.get_mut("model"))
        .and_then(Value::as_table_mut)
    {
        let stale = models
            .iter()
            .filter(|(_, value)| is_organization_model(value))
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in stale {
            if models.remove(&id).is_some() {
                removed_model_ids.push(id);
                changed = true;
            }
        }
    }

    if !removed_model_ids.is_empty() {
        if let Some(defaults) = config
            .as_table_mut()
            .and_then(|root| root.get_mut("models"))
            .and_then(Value::as_table_mut)
        {
            let selected = defaults.get("default").and_then(Value::as_str);
            if selected.is_some_and(|id| removed_model_ids.iter().any(|removed| removed == id)) {
                defaults.remove("default");
                changed = true;
            }
        }
    }

    changed
}

/// Fail closed after the signed organization policy lease expires. Temporary
/// network failures may keep the last downloaded configuration only while its
/// last verified policy is still valid.
pub(crate) fn enforce_organization_model_lease() -> Result<bool, String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    update_config(|config| {
        let managed_provider = config
            .get("model_providers")
            .and_then(Value::as_table)
            .and_then(|providers| providers.get(ORGANIZATION_PROVIDER_ID))
            .filter(|provider| is_organization_managed(provider));
        let lease_until = managed_provider
            .and_then(Value::as_table)
            .and_then(|provider| provider.get(LEASE_UNTIL_KEY))
            .and_then(Value::as_integer)
            .map(|value| value as u64)
            .unwrap_or(0);
        Ok(if managed_provider.is_some() && lease_until <= now {
            remove_organization_model_config_from(config)
        } else {
            false
        })
    })
}

// ---------------------------------------------------------------------------
// Tauri commands.
// ---------------------------------------------------------------------------

/// List configured providers + models. Legacy per-model entries are grouped
/// into synthetic providers for display; disk is not modified.
#[tauri::command]
pub fn providers_list() -> Result<ProviderListModel, String> {
    let mut config = read_config_snapshot()?;
    let _ = remove_retired_model_config(&mut config);

    let mut providers = Vec::new();
    let mut models = Vec::new();
    let mut taken_ids = std::collections::HashSet::new();

    // 1) Real [model_providers.*] entries.
    if let Some(mps) = config
        .as_table()
        .and_then(|t| t.get("model_providers"))
        .and_then(Value::as_table)
    {
        for (id, v) in mps {
            let Some(table) = v.as_table() else { continue };
            taken_ids.insert(id.clone());
            providers.push(provider_from_table(id, table));
        }
    }

    // 2) Models that reference a provider.
    if let Some(mdls) = config
        .as_table()
        .and_then(|t| t.get("model"))
        .and_then(Value::as_table)
    {
        for (model_id, v) in mdls {
            let Some(table) = v.as_table() else { continue };
            if let Some(pid) = table.get("model_provider").and_then(Value::as_str) {
                models.push(ModelEntry {
                    model_id: model_id.clone(),
                    remote_model_id: table.get("model").and_then(Value::as_str).map(String::from),
                    provider_id: pid.to_string(),
                    name: table.get("name").and_then(Value::as_str).map(String::from),
                    context_window: table
                        .get("context_window")
                        .and_then(Value::as_integer)
                        .map(|n| n as u64),
                    max_output_tokens: table
                        .get("max_completion_tokens")
                        .and_then(Value::as_integer)
                        .and_then(|n| u32::try_from(n).ok()),
                    clear_max_output_tokens: false,
                    capability_overrides: None,
                    managed: is_organization_model(v) || is_removed_config_model(v),
                });
            }
        }
    }

    // 3) Legacy per-model entries → grouped synthetic providers (display only).
    if let Some(mdls) = config
        .as_table()
        .and_then(|t| t.get("model"))
        .and_then(Value::as_table)
    {
        let (mut synth_p, mut synth_m) = group_legacy_models(mdls, &mut taken_ids);
        providers.append(&mut synth_p);
        models.append(&mut synth_m);
    }

    let model_capabilities = models
        .iter()
        .filter_map(|model| {
            let declared = declared_model_capabilities(&config, &model.model_id);
            declared
                .has_declarations()
                .then(|| (model.model_id.clone(), declared))
        })
        .collect();
    let provider_tables = config.get("model_providers").and_then(Value::as_table);
    let provider_capabilities = providers
        .iter()
        .filter_map(|provider| {
            let table = provider_tables?.get(&provider.id)?.as_table()?;
            let declared = capabilities_from_tables(None, Some(table));
            declared
                .has_declarations()
                .then(|| (provider.id.clone(), declared))
        })
        .collect();
    Ok(ProviderListModel {
        providers,
        models,
        model_capabilities,
        provider_capabilities,
    })
}

/// Return models whose referenced connection has both a valid HTTP(S) endpoint
/// and a stored credential. This powers the shell readiness gate so a dangling
/// model table no longer produces a false "ready" state.
pub(crate) fn usable_model_ids() -> (Vec<String>, Option<String>) {
    let list = match providers_list() {
        Ok(list) => list,
        Err(error) => return (Vec::new(), Some(error)),
    };
    if list.models.is_empty() {
        return (
            Vec::new(),
            Some("尚未配置模型，请前往“设置 → 模型与连接”添加连接。".into()),
        );
    }
    let mut usable = Vec::new();
    for model in &list.models {
        let Some(provider) = list
            .providers
            .iter()
            .find(|provider| provider.id == model.provider_id)
        else {
            continue;
        };
        let endpoint_valid = provider.base_url.as_deref().is_some_and(|base_url| {
            validate_personal_provider_base_url(
                base_url,
                provider.source != "legacy" && provider.allow_insecure_http,
            )
            .is_ok()
        });
        let model_valid = !model
            .remote_model_id
            .as_deref()
            .unwrap_or(&model.model_id)
            .trim()
            .is_empty();
        if provider.credential_configured && endpoint_valid && model_valid {
            usable.push(model.model_id.clone());
        }
    }
    let reason = usable.is_empty().then(|| {
        "已有模型条目，但连接缺少有效的 Base URL 或 API Key，请在“设置 → 模型与连接”中修复。".into()
    });
    (usable, reason)
}

/// Save (merge) a provider into `[model_providers.<id>]`. Preserves unknown keys.
#[tauri::command]
pub fn providers_save_provider(
    state: State<'_, crate::harness::state::HarnessState>,
    provider: ModelProviderEntry,
) -> Result<(), String> {
    if provider.id.trim().is_empty() {
        return Err("provider id 不能为空".into());
    }
    update_config(|config| {
        validate_personal_provider_target(config, provider.id.trim())?;
        let existing = config
            .get("model_providers")
            .and_then(|providers| providers.get(&provider.id));
        let rendered = provider_to_table(&provider, existing)?;
        validate_provider_model_retarget(config, &provider.id, existing, &rendered, &[])?;
        let mps = ensure_table(config, "model_providers")?;
        mps.insert(provider.id.clone(), rendered);
        Ok(())
    })?;
    // The disk revision changed. Keep sends blocked until the in-process
    // Runtime acknowledges the new model catalog via the awaited reload path.
    state.mark_runtime_models_initializing();
    Ok(())
}

/// Atomically save a connection and the models selected during discovery.
/// An empty provider id allocates a collision-free id such as `custom-2`.
#[tauri::command]
pub fn providers_save_connection(
    state: State<'_, crate::harness::state::HarnessState>,
    mut provider: ModelProviderEntry,
    mut models: Vec<ModelEntry>,
    replace_models: bool,
) -> Result<SaveConnectionResult, String> {
    let result = update_config(|config| {
        let legacy = (provider.source == "legacy")
            .then(|| legacy_provider_details(config, provider.id.trim()))
            .flatten();
        let provider_id = if provider.id.trim().is_empty() {
            let mut taken = config
                .get("model_providers")
                .and_then(Value::as_table)
                .map(|providers| providers.keys().cloned().collect())
                .unwrap_or_default();
            allocate_provider_id(provider.provider_kind.trim(), &mut taken)
        } else {
            provider.id.trim().to_string()
        };
        if provider.provider_kind.trim().is_empty() {
            return Err("请选择接口类型".into());
        }
        validate_personal_provider_target(config, &provider_id)?;
        provider.id.clone_from(&provider_id);
        provider.managed = false;
        provider.source = "personal".into();

        let rendered_provider = {
            let existing = config
                .get("model_providers")
                .and_then(|providers| providers.get(&provider_id))
                .or_else(|| legacy.as_ref().map(|(connection, _)| connection));
            let rendered = provider_to_table(&provider, existing)?;
            let legacy_models = legacy
                .as_ref()
                .map_or(&[][..], |(_, models)| models.as_slice());
            validate_provider_model_retarget(
                config,
                &provider_id,
                existing,
                &rendered,
                legacy_models,
            )?;
            let credential_configured = rendered
                .as_table()
                .and_then(resolved_provider_api_key)
                .is_some();
            if !credential_configured {
                return Err("请填写 API Key".into());
            }
            ensure_table(config, "model_providers")?.insert(provider_id.clone(), rendered.clone());
            rendered
        };

        // Saving any part of a legacy connection migrates all of its existing
        // members unless the caller explicitly chose a replacement set.
        if !replace_models {
            if let Some((_, legacy_models)) = &legacy {
                let supplied = models
                    .iter()
                    .map(|model| model.model_id.clone())
                    .collect::<std::collections::HashSet<_>>();
                models.extend(
                    legacy_models
                        .iter()
                        .filter(|model| !supplied.contains(&model.model_id))
                        .cloned(),
                );
            }
        }

        let mut model_ids = Vec::with_capacity(models.len());
        let removed_model_ids = {
            let model_tables = ensure_table(config, "model")?;
            for mut model in models {
                let remote_model_id = model
                    .remote_model_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .or_else(|| {
                        let id = model.model_id.trim();
                        (!id.is_empty()).then_some(id)
                    })
                    .ok_or("模型 ID 不能为空")?
                    .to_string();
                let duplicate = model_tables.iter().any(|(id, value)| {
                    id != model.model_id.trim()
                        && value.get("model_provider").and_then(Value::as_str) == Some(&provider_id)
                        && stored_model_slug(id, value) == remote_model_id
                });
                let unchanged_slug = model_tables
                    .get(model.model_id.trim())
                    .is_some_and(|entry| {
                        stored_model_slug(model.model_id.trim(), entry) == remote_model_id
                    });
                if duplicate && !unchanged_slug && !replace_models {
                    return Err("此模型已添加到这个连接。".into());
                }
                let local_id = if model.model_id.trim().is_empty() {
                    allocate_model_id(&remote_model_id, &provider_id, model_tables)
                } else {
                    model.model_id.trim().to_string()
                };
                if local_id.starts_with(ORGANIZATION_MODEL_PREFIX)
                    || model_tables
                        .get(&local_id)
                        .is_some_and(is_organization_model)
                {
                    return Err("组织托管模型不能由本地设置修改".into());
                }
                if local_id.starts_with(REMOVED_MODEL_PREFIX)
                    || model_tables
                        .get(&local_id)
                        .is_some_and(is_removed_config_model)
                {
                    return Err("此模型已移除，请选择其他模型".into());
                }
                if let Some(other_provider) = model_tables
                    .get(&local_id)
                    .and_then(Value::as_table)
                    .and_then(|table| table.get("model_provider"))
                    .and_then(Value::as_str)
                    .filter(|existing| *existing != provider_id)
                {
                    return Err(format!(
                        "模型目录 ID「{local_id}」已属于连接「{other_provider}」"
                    ));
                }
                model.model_id.clone_from(&local_id);
                model.remote_model_id = Some(remote_model_id);
                model.provider_id.clone_from(&provider_id);
                model.managed = false;
                let existing = model_tables.get(&local_id);
                validate_model_limits(&model, provider.context_window, existing)?;
                validate_model_capability_overrides(&model, &rendered_provider, existing)?;
                let rendered = model_to_table(&model, existing);
                model_tables.insert(local_id.clone(), rendered);
                model_ids.push(local_id);
            }
            if replace_models {
                let selected = model_ids.iter().cloned().collect();
                remove_unselected_provider_models(model_tables, &provider_id, &selected)
            } else {
                Vec::new()
            }
        };

        if !removed_model_ids.is_empty() {
            if let Some(defaults) = config
                .as_table_mut()
                .and_then(|root| root.get_mut("models"))
                .and_then(Value::as_table_mut)
            {
                let selected = defaults.get("default").and_then(Value::as_str);
                if selected.is_some_and(|id| removed_model_ids.iter().any(|removed| removed == id))
                {
                    defaults.remove("default");
                }
            }
        }

        Ok(SaveConnectionResult {
            provider_id,
            model_ids,
        })
    })?;
    state.mark_runtime_models_initializing();
    Ok(result)
}

/// Save a model into `[model.<model_id>]` with a `model_provider` reference.
/// Migrates the entry away from legacy per-model connection fields.
#[tauri::command]
pub fn providers_save_model(
    state: State<'_, crate::harness::state::HarnessState>,
    mut model: ModelEntry,
) -> Result<String, String> {
    if model.provider_id.trim().is_empty() {
        return Err("provider_id 不能为空".into());
    }
    let local_id = update_config(|config| {
        validate_personal_provider_target(config, model.provider_id.trim())?;
        let provider = config
            .get("model_providers")
            .and_then(|providers| providers.get(model.provider_id.trim()))
            .cloned();
        let provider_context_window = provider
            .as_ref()
            .and_then(|provider| provider.get("context_window"))
            .and_then(Value::as_integer)
            .and_then(|window| u64::try_from(window).ok());
        let remote_model_id = model
            .remote_model_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .or_else(|| {
                let id = model.model_id.trim();
                (!id.is_empty()).then_some(id)
            })
            .ok_or("模型 ID 不能为空")?
            .to_string();
        let mdls = ensure_table(config, "model")?;
        let local_id = if model.model_id.trim().is_empty() {
            allocate_model_id(&remote_model_id, model.provider_id.trim(), mdls)
        } else {
            model.model_id.trim().to_string()
        };
        if local_id.starts_with(ORGANIZATION_MODEL_PREFIX)
            || mdls.get(&local_id).is_some_and(is_organization_model)
        {
            return Err("组织托管模型不能由本地设置修改".into());
        }
        if local_id.starts_with(REMOVED_MODEL_PREFIX)
            || mdls.get(&local_id).is_some_and(is_removed_config_model)
        {
            return Err("此模型已移除，请选择其他模型".into());
        }
        model.model_id.clone_from(&local_id);
        model.remote_model_id = Some(remote_model_id);
        model.managed = false;
        let existing = mdls.get(&local_id);
        validate_model_limits(&model, provider_context_window, existing)?;
        if let Some(provider) = &provider {
            validate_model_capability_overrides(&model, provider, existing)?;
        }
        let rendered = model_to_table(&model, existing);
        mdls.insert(local_id.clone(), rendered);
        Ok(local_id)
    })?;
    state.mark_runtime_models_initializing();
    Ok(local_id)
}

/// Delete a provider AND every model that references it.
#[tauri::command]
pub fn providers_delete_provider(
    state: State<'_, crate::harness::state::HarnessState>,
    id: String,
    only_if_empty: Option<bool>,
) -> Result<(), String> {
    let changed = update_config(|config| {
        validate_personal_provider_target(config, id.trim())?;

        if only_if_empty == Some(true)
            && config
                .get("model")
                .and_then(Value::as_table)
                .is_some_and(|models| {
                    models.values().any(|model| {
                        model.get("model_provider").and_then(Value::as_str) == Some(id.as_str())
                    })
                })
        {
            return Err("这条连接已有模型，请刷新列表后再操作。".into());
        }

        // Remove the provider table.
        let removed_provider = config
            .as_table_mut()
            .and_then(|t| t.get_mut("model_providers"))
            .and_then(Value::as_table_mut)
            .and_then(|m| m.remove(&id))
            .is_some();

        // Cascade: drop every [model.*] referencing it.
        let mut cascaded = 0usize;
        let mut removed_model_ids = Vec::new();
        if let Some(mdls) = config
            .as_table_mut()
            .and_then(|t| t.get_mut("model"))
            .and_then(Value::as_table_mut)
        {
            let stale: Vec<String> = mdls
                .iter()
                .filter_map(|(mid, v)| {
                    let refs = v
                        .as_table()
                        .and_then(|t| t.get("model_provider"))
                        .and_then(Value::as_str);
                    if refs == Some(id.as_str()) {
                        Some(mid.clone())
                    } else {
                        None
                    }
                })
                .collect();
            for mid in stale {
                if mdls.remove(&mid).is_some() {
                    removed_model_ids.push(mid);
                    cascaded += 1;
                }
            }
        }

        if let Some(defaults) = config
            .as_table_mut()
            .and_then(|root| root.get_mut("models"))
            .and_then(Value::as_table_mut)
        {
            let selected = defaults.get("default").and_then(Value::as_str);
            if selected.is_some_and(|model_id| removed_model_ids.iter().any(|id| id == model_id)) {
                defaults.remove("default");
            }
        }

        Ok(removed_provider || cascaded > 0)
    })?;
    if changed {
        state.mark_runtime_models_initializing();
    }
    Ok(())
}

/// Delete a single model entry.
#[tauri::command]
pub fn providers_delete_model(
    state: State<'_, crate::harness::state::HarnessState>,
    model_id: String,
) -> Result<(), String> {
    let removed = update_config(|config| {
        validate_personal_model_target(config, model_id.trim())?;
        let removed = config
            .as_table_mut()
            .and_then(|t| t.get_mut("model"))
            .and_then(Value::as_table_mut)
            .and_then(|m| m.remove(&model_id))
            .is_some();
        if removed {
            if let Some(defaults) = config
                .as_table_mut()
                .and_then(|root| root.get_mut("models"))
                .and_then(Value::as_table_mut)
            {
                if defaults.get("default").and_then(Value::as_str) == Some(model_id.as_str()) {
                    defaults.remove("default");
                }
            }
        }
        Ok(removed)
    })?;
    if removed {
        state.mark_runtime_models_initializing();
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Remote model discovery.
// ---------------------------------------------------------------------------

/// One model entry returned by a provider's `GET /models` endpoint.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedModel {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
}

/// Resolve the effective base_url for a fetch, given the provider kind and an
/// optional override. Presets provide the default; `custom` requires the caller
/// to supply `base_url`.
fn resolve_fetch_base_url(
    kind: &str,
    base_url: &Option<String>,
    allow_insecure_http: bool,
) -> Result<String, String> {
    let resolved = if let Some(url) = base_url {
        let trimmed = url.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return Err("base_url 不能为空".into());
        }
        trimmed.to_string()
    } else {
        match preset(kind).and_then(|p| p.base_url) {
            Some(b) => b.trim_end_matches('/').to_string(),
            None => return Err("自定义提供商必须填写 Base URL".into()),
        }
    };
    validate_personal_provider_base_url(&resolved, allow_insecure_http)?;
    Ok(resolved)
}

/// Fetch the list of available models from a provider's `/models` endpoint.
///
/// Works for any OpenAI-compatible endpoint (`GET {base_url}/models` returning
/// `{"data":[{"id":"...","owned_by":"..."}]}`) and for Anthropic (same path,
/// but requires `anthropic-version` header + `x-api-key` auth).
///
/// The `api_key` is used only for this single request — it is never persisted
/// or logged.
#[tauri::command]
pub async fn providers_fetch_models(
    provider_kind: String,
    api_key: String,
    base_url: Option<String>,
) -> Result<Vec<FetchedModel>, String> {
    fetch_models(&provider_kind, &api_key, &base_url, None, false).await
}

/// Fetch models using an already-saved provider credential. The secret stays
/// inside native code, so Settings never asks users to re-enter it or exposes
/// organization-managed keys to the webview.
#[tauri::command]
pub async fn providers_fetch_models_for_provider(
    provider_id: String,
) -> Result<Vec<FetchedModel>, String> {
    let config = read_config();
    let table = config
        .get("model_providers")
        .and_then(Value::as_table)
        .and_then(|providers| providers.get(provider_id.trim()))
        .and_then(Value::as_table)
        .ok_or("连接不存在")?;
    let provider_kind = infer_provider_kind(table);
    let api_key = resolved_provider_api_key(table).ok_or("该连接没有可用的已保存 API Key")?;
    let base_url = table
        .get("base_url")
        .and_then(Value::as_str)
        .map(String::from);
    let auth_scheme = table.get("auth_scheme").and_then(Value::as_str);
    let allow_insecure_http = table.get(MANAGED_BY_KEY).is_none()
        && table.get(ALLOW_INSECURE_HTTP_KEY).and_then(Value::as_bool) == Some(true);
    fetch_models(
        &provider_kind,
        &api_key,
        &base_url,
        auth_scheme,
        allow_insecure_http,
    )
    .await
}

/// Validate an unsaved connection draft. When editing and the key is blank or
/// masked, reuse the existing native-side secret without sending it to React.
#[tauri::command]
pub async fn providers_test_connection(
    provider: ModelProviderEntry,
) -> Result<Vec<FetchedModel>, String> {
    let config = read_config();
    if !provider.id.trim().is_empty() {
        validate_personal_provider_target(&config, provider.id.trim())?;
    }
    let legacy_existing = (provider.source == "legacy")
        .then(|| legacy_provider_details(&config, provider.id.trim()))
        .flatten()
        .map(|(connection, _)| connection);
    let existing = (!provider.id.trim().is_empty())
        .then(|| {
            config
                .get("model_providers")
                .and_then(Value::as_table)
                .and_then(|providers| providers.get(provider.id.trim()))
        })
        .flatten()
        .or(legacy_existing.as_ref());
    let rendered = provider_to_table(&provider, existing)?;
    let table = rendered.as_table().ok_or("连接配置无效")?;
    let provider_kind = infer_provider_kind(table);
    let api_key = resolved_provider_api_key(table).ok_or("请填写 API Key")?;
    let base_url = table
        .get("base_url")
        .and_then(Value::as_str)
        .map(String::from);
    let auth_scheme = table.get("auth_scheme").and_then(Value::as_str);
    let allow_insecure_http =
        table.get(ALLOW_INSECURE_HTTP_KEY).and_then(Value::as_bool) == Some(true);
    fetch_models(
        &provider_kind,
        &api_key,
        &base_url,
        auth_scheme,
        allow_insecure_http,
    )
    .await
}

/// Test the actual inference endpoint with a concrete model id. This is kept
/// separate from model discovery because many OpenAI/Anthropic-compatible
/// gateways intentionally do not expose `GET /models`.
#[tauri::command]
pub async fn providers_test_model_connection(
    provider: ModelProviderEntry,
    model_id: String,
) -> Result<(), String> {
    let model_id = model_id.trim();
    if model_id.is_empty() {
        return Err("请填写 Model ID".into());
    }

    let config = read_config();
    let stored = (!provider.id.trim().is_empty())
        .then(|| {
            config
                .get("model_providers")
                .and_then(Value::as_table)
                .and_then(|providers| providers.get(provider.id.trim()))
        })
        .flatten();

    // Organization-managed connections are tested exactly as downloaded;
    // never accept webview-provided overrides for their endpoint or secret.
    let rendered = if stored
        .is_some_and(|entry| is_organization_managed(entry) || is_removed_provider(entry))
    {
        stored.cloned().ok_or("连接不存在")?
    } else {
        if !provider.id.trim().is_empty() {
            validate_personal_provider_target(&config, provider.id.trim())?;
        }
        let legacy_existing = (provider.source == "legacy")
            .then(|| legacy_provider_details(&config, provider.id.trim()))
            .flatten()
            .map(|(connection, _)| connection);
        let existing = stored.or(legacy_existing.as_ref());
        provider_to_table(&provider, existing)?
    };

    let table = rendered.as_table().ok_or("连接配置无效")?;
    let provider_kind = infer_provider_kind(table);
    let api_key = resolved_provider_api_key(table).ok_or("请填写 API Key")?;
    let base_url = table
        .get("base_url")
        .and_then(Value::as_str)
        .map(String::from);
    let api_backend = table
        .get("api_backend")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            preset(&provider_kind)
                .map(|provider| provider.api_backend)
                .unwrap_or("chat_completions")
        });
    let auth_scheme = table.get("auth_scheme").and_then(Value::as_str);
    let allow_insecure_http = table.get(MANAGED_BY_KEY).is_none()
        && table.get(ALLOW_INSECURE_HTTP_KEY).and_then(Value::as_bool) == Some(true);
    let base = resolve_fetch_base_url(&provider_kind, &base_url, allow_insecure_http)?;
    let auth_scheme = auth_scheme
        .map(str::trim)
        .filter(|scheme| !scheme.is_empty())
        .map(str::to_string)
        .or_else(|| preset(&provider_kind).map(|provider| provider.auth_scheme.to_string()))
        .unwrap_or_else(|| "bearer".into());
    validate_auth_scheme(&auth_scheme)?;
    let mut access = ConfiguredModelAccess {
        api_key: api_key.trim().into(),
        endpoint: inference_endpoint(&base, api_backend)?,
        catalog_model_id: None,
        remote_model_id: model_id.into(),
        api_backend: api_backend.into(),
        auth_scheme,
        extra_headers: Vec::new(),
    };
    access.catalog_model_id = probe_catalog_identity(&config, provider.id.trim(), &access);
    test_model_inference(&access).await
}

/// Inference probes can be supplied as unsaved provider drafts. A wire model
/// ID by itself is insufficient to authorize one under an active policy.
fn probe_catalog_identity(
    config: &Value,
    provider_id: &str,
    probe: &ConfiguredModelAccess,
) -> Option<String> {
    if provider_id.is_empty() {
        return None;
    }
    let models = config.get("model")?.as_table()?;
    let legacy_members = if config
        .get("model_providers")
        .and_then(|providers| providers.get(provider_id))
        .is_none()
    {
        legacy_provider_details(config, provider_id).map(|(_, members)| members)
    } else {
        None
    };
    let mut matches = models.iter().filter(|(id, entry)| {
        let belongs_to_provider = entry.get("model_provider").and_then(Value::as_str)
            == Some(provider_id)
            || legacy_members.as_ref().is_some_and(|members| {
                members
                    .iter()
                    .any(|member| member.model_id.as_str() == id.as_str())
            });
        if !belongs_to_provider
            || entry
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or(id.as_str())
                .trim()
                != probe.remote_model_id
        {
            return false;
        }
        configured_model_access_from_config(config, id).is_ok_and(|saved| {
            saved.endpoint == probe.endpoint
                && saved.api_key == probe.api_key
                && saved.api_backend == probe.api_backend
                && saved.auth_scheme == probe.auth_scheme
                && saved.extra_headers == probe.extra_headers
        })
    });
    let (id, _) = matches.next()?;
    matches.next().is_none().then(|| id.clone())
}

pub(crate) async fn test_configured_model_connection(model_id: &str) -> Result<(), String> {
    let access = configured_model_access(model_id)?;
    test_model_inference(&access).await
}

/// Test a saved model by its catalog key, including its model-level overrides.
#[tauri::command]
pub async fn providers_test_saved_model_connection(model_id: String) -> Result<(), String> {
    let model_id = model_id.trim();
    if model_id.is_empty() {
        return Err("请填写 Model ID".into());
    }
    test_configured_model_connection(model_id).await
}

fn inference_endpoint(base: &str, api_backend: &str) -> Result<String, String> {
    inference_endpoint_with_query(base, api_backend, &[])
}

fn inference_endpoint_with_query(
    base: &str,
    api_backend: &str,
    query_params: &[(String, String)],
) -> Result<String, String> {
    validate_api_backend(api_backend)?;
    let path = match api_backend {
        "responses" => "responses",
        "messages" => "messages",
        _ => "chat/completions",
    };
    let mut url = url::Url::parse(base.trim()).map_err(|_| "Base URL 格式不正确")?;
    let retained = url
        .query_pairs()
        .filter(|(key, _)| {
            !query_params
                .iter()
                .any(|(override_key, _)| override_key == key.as_ref())
        })
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect::<Vec<_>>();
    url.set_query(None);
    let base = if api_backend == "messages" {
        echo_agent_sampler::client::normalize_messages_base_url(url.as_str())
    } else {
        std::borrow::Cow::Borrowed(url.as_str().trim_end_matches('/'))
    };
    let endpoint = if url
        .path()
        .trim_end_matches('/')
        .ends_with(&format!("/{path}"))
    {
        base.into_owned()
    } else {
        format!("{base}/{path}")
    };
    let mut url = url::Url::parse(&endpoint).map_err(|_| "模型请求地址格式不正确")?;
    if !retained.is_empty() || !query_params.is_empty() {
        url.query_pairs_mut()
            .extend_pairs(retained.iter().chain(query_params));
    }
    Ok(url.into())
}

async fn test_model_inference(access: &ConfiguredModelAccess) -> Result<(), String> {
    let key = access.api_key.as_str();
    if key.is_empty() {
        return Err("请先填写 API Key".into());
    }
    let api_backend = &access.api_backend;
    let payload =
        crate::provider_response::inference_probe_payload(api_backend, &access.remote_model_id);
    let client = provider_http_client(std::time::Duration::from_secs(30))?;
    let request = access.authorize(client.post(&access.endpoint).json(&payload))?;
    crate::harness::policy::require_model_identity(access.catalog_model_id.as_deref())?;
    let response = request
        .send()
        .await
        .map_err(|error| {
            let error = error.without_url();
            if error.is_connect() {
                format!("无法连接模型服务。请检查 Base URL、端口和网络；HTTPS 地址还需确认服务已启用 TLS。详情：{error}")
            } else if error.is_timeout() {
                format!("模型服务连接超时。请检查服务状态和网络。详情：{error}")
            } else {
                format!("请求模型失败：{error}")
            }
        })?;
    let status = response.status();
    let query_values: Vec<String> = response
        .url()
        .query_pairs()
        .filter_map(|(_, value)| (!value.is_empty()).then(|| value.into_owned()))
        .collect();
    let mut secrets = vec![key];
    for (_, value) in &access.extra_headers {
        secrets.push(value);
        if let Some((_, token)) = value.split_once(' ') {
            secrets.push(token);
        }
    }
    secrets.extend(query_values.iter().map(String::as_str));
    if status.is_success() {
        let (body, truncated) =
            provider_response_bytes(response, MAX_INFERENCE_PROBE_BYTES).await?;
        if truncated {
            return Err("模型测试响应超过 1MB 限制".into());
        }
        return crate::provider_response::validate_inference(&body, api_backend, &secrets);
    }

    let (body, truncated) = provider_response_bytes(response, MAX_PROVIDER_ERROR_BYTES)
        .await
        .unwrap_or_default();
    let snippet = crate::provider_response::error_detail(&body, &secrets, truncated, 300);
    Err(if snippet.trim().is_empty() {
        format!("模型接口返回 {status}")
    } else {
        format!("模型接口返回 {status}：{snippet}")
    })
}

fn retry_model_list_status(status: u16) -> bool {
    matches!(status, 502..=504)
}

pub(crate) fn configuration_has_no_models(revision: &str) -> bool {
    read_config_snapshot().is_ok_and(|config| {
        model_config_revision_of(&config) == revision
            && config
                .get("model")
                .is_none_or(|models| models.as_table().is_some_and(|table| table.is_empty()))
    })
}

async fn fetch_models(
    provider_kind: &str,
    api_key: &str,
    base_url: &Option<String>,
    explicit_auth_scheme: Option<&str>,
    allow_insecure_http: bool,
) -> Result<Vec<FetchedModel>, String> {
    let key = api_key.trim();
    let base = resolve_fetch_base_url(provider_kind, base_url, allow_insecure_http)?;
    if key.is_empty() {
        return Err("请先填写 API Key".into());
    }
    let auth_scheme = explicit_auth_scheme
        .map(str::trim)
        .filter(|scheme| !scheme.is_empty())
        .map(str::to_string)
        .or_else(|| preset(provider_kind).map(|p| p.auth_scheme.to_string()))
        .unwrap_or_else(|| "bearer".into());
    validate_auth_scheme(&auth_scheme)?;

    let url = format!("{base}/models");

    let client = provider_http_client(std::time::Duration::from_secs(15))?;

    let mut req = client.get(&url);
    // Auth header per the provider's scheme.
    if !key.is_empty() {
        req = match auth_scheme.as_str() {
            "x_api_key" => req
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01"),
            _ => req.header("Authorization", format!("Bearer {key}")),
        };
    }

    // Retry only this idempotent GET. Keep the same endpoint and auth
    // scheme. Never replay an inference or retry credentials/validation.
    let retry = req.try_clone();
    let mut result = req.send().await;
    let transient = match &result {
        Ok(response) => retry_model_list_status(response.status().as_u16()),
        Err(error) => error.is_timeout() || error.is_connect(),
    };
    if transient {
        if let Some(retry) = retry {
            drop(result);
            tokio::time::sleep(std::time::Duration::from_millis(350)).await;
            result = retry.send().await;
        }
    }
    let resp = result.map_err(|e| format!("请求失败：{}", e.without_url()))?;
    let status = resp.status();
    if !status.is_success() {
        let (body, truncated) = provider_response_bytes(resp, MAX_PROVIDER_ERROR_BYTES)
            .await
            .unwrap_or_default();
        let snippet = crate::provider_response::error_detail(&body, &[key], truncated, 200);
        return Err(format!("API 返回 {status}：{snippet}"));
    }

    // Parse the OpenAI-compatible `{ "data": [{ "id": "…", "owned_by": "…" }] }` shape.
    if resp
        .content_length()
        .is_some_and(|length| length > MAX_MODEL_LIST_BYTES as u64)
    {
        return Err("模型列表响应超过 4MB 限制".into());
    }
    let (body, truncated) = provider_response_bytes(resp, MAX_MODEL_LIST_BYTES).await?;
    if truncated {
        return Err("模型列表响应超过 4MB 限制".into());
    }
    let json: serde_json::Value =
        serde_json::from_slice(&body).map_err(|e| format!("解析响应失败（非 JSON）：{e}"))?;

    parse_fetched_models(&json)
}

fn parse_fetched_models(json: &serde_json::Value) -> Result<Vec<FetchedModel>, String> {
    let data = json
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| "响应缺少 data 数组（该端点可能不支持 /models 列表）".to_string())?;

    let models = data
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(|v| v.as_str())?.to_string();
            if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) {
                return None;
            }
            let owned_by = item
                .get("owned_by")
                .and_then(|v| v.as_str())
                .filter(|value| value.len() <= 512 && !value.chars().any(char::is_control))
                .map(|s| s.to_string());
            Some(FetchedModel { id, owned_by })
        })
        .take(MAX_DISCOVERED_MODELS)
        .collect::<Vec<_>>();

    Ok(models)
}

// ---------------------------------------------------------------------------
// Unit tests.
// ---------------------------------------------------------------------------

/// Each phase runs this test alone in a new process. The only shared state
/// is the temporary home, never a global env override in the parent.
#[cfg(test)]
pub(crate) fn phase5_restart(phases: &[&str]) -> Option<String> {
    let test = std::thread::current().name().unwrap().to_owned();
    let marker = ".phase5-isolated";
    if let Ok(phase) = std::env::var("ECHO_TEST_RESTART_PHASE") {
        let home = crate::paths::echo_agent_home_dir();
        assert_eq!(std::fs::read_to_string(home.join(marker)).unwrap(), test);
        assert!(phases.contains(&phase.as_str()));
        println!("isolated-start-{phase}");
        return Some(phase);
    }
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().canonicalize().unwrap();
    std::fs::write(dir.join(marker), &test).unwrap();
    for phase in phases {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test, "--nocapture"])
            .env("ECHO_AGENT_HOME", &dir)
            .env("HOME", &dir)
            .env("USERPROFILE", &dir)
            .env("ECHO_TEST_RESTART_PHASE", phase)
            .env("NO_PROXY", "localhost,127.0.0.1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains(&format!("isolated-start-{phase}")),
            "{test} {phase}: {stdout} {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn retry_only_transient_model_catalog_errors() {
        for status in [401, 403, 404, 422, 429, 500] {
            assert!(!super::retry_model_list_status(status));
        }
        for status in [502, 503, 504] {
            assert!(super::retry_model_list_status(status));
        }
    }

    use super::*;

    #[test]
    fn execution_grant_pins_the_actual_model_connection_across_restarts() {
        let config: Value = r#"
            [model_providers.alpha]
            base_url = "https://alpha.example/v1"
            api_key = "fixture-key"
            [model_providers.beta]
            base_url = "https://beta.example/v1"
            api_key = "fixture-key"
            [model."catalog/same"]
            model = "wire-model"
            model_provider = "alpha"
        "#
        .parse()
        .unwrap();
        let grant = uuid::Uuid::new_v4();
        let route =
            |config: &Value| configured_model_access_from_config(config, "catalog/same").unwrap();
        let proof = execution_route_proof(grant, &route(&config));
        assert!(!proof.contains("fixture"));
        assert_eq!(proof, execution_route_proof(grant, &route(&config)));
        assert_ne!(
            proof,
            execution_route_proof(uuid::Uuid::new_v4(), &route(&config))
        );
        let mut redirected = config.clone();
        redirected["model"]["catalog/same"]["model_provider"] = "beta".into();
        assert_ne!(proof, execution_route_proof(grant, &route(&redirected)));
        let mut changed = route(&config);
        changed.api_key = "replacement-key".into();
        assert_ne!(proof, execution_route_proof(grant, &changed));
        let mut changed = route(&config);
        changed.remote_model_id = "other-model".into();
        assert_ne!(proof, execution_route_proof(grant, &changed));
    }

    #[test]
    fn draft_probe_identity_requires_one_exact_saved_route() {
        let config: Value = r#"
            [model_providers.alpha]
            base_url = "https://alpha.example/v1"
            api_key = "fixture-key"
            [model_providers.beta]
            base_url = "https://beta.example/v1"
            api_key = "fixture-key"
            [model."catalog/alpha"]
            model = "shared-wire-model"
            model_provider = "alpha"
            [model."catalog/beta"]
            model = "shared-wire-model"
            model_provider = "beta"
        "#
        .parse()
        .unwrap();
        let mut draft = configured_model_access_from_config(&config, "catalog/alpha").unwrap();
        draft.catalog_model_id = None;
        assert_eq!(
            probe_catalog_identity(&config, "alpha", &draft).as_deref(),
            Some("catalog/alpha")
        );
        assert_eq!(probe_catalog_identity(&config, "beta", &draft), None);
        assert_eq!(probe_catalog_identity(&config, "", &draft), None);

        let mut ambiguous = config.clone();
        let models = ambiguous.get_mut("model").unwrap().as_table_mut().unwrap();
        models.insert("catalog/duplicate".into(), models["catalog/alpha"].clone());
        assert_eq!(probe_catalog_identity(&ambiguous, "alpha", &draft), None);

        draft.api_key = "different-fixture-key".into();
        assert_eq!(probe_catalog_identity(&config, "alpha", &draft), None);
    }

    #[test]
    fn catalog_capabilities_require_explicit_declarations() {
        let config: Value = r#"
            [model_providers.gateway]
            supports_images = true
            [model.custom]
            model_provider = "gateway"
            supports_images = false
            supports_tool_calls = true
            [model.unknown]
            supports_tool_calls = "yes"
        "#
        .parse()
        .unwrap();

        let custom = declared_model_capabilities(&config, "custom");
        assert_eq!(custom.tools, Some(true));
        assert_eq!(custom.images, Some(false));
        let unknown = declared_model_capabilities(&config, "unknown");
        assert_eq!(unknown.tools, None);
        assert_eq!(unknown.images, None);
    }

    #[test]
    fn removed_catalog_cleanup_preserves_personal_organization_and_retrieval_settings() {
        let mut config: Value = r#"
            [model_providers.echoagent-ojlab]
            base_url = "http://retired.invalid/v1"
            echoagent_managed_by = "builtin"
            [model_providers.mine]
            base_url = "https://mine.invalid/v1"
            api_key = "synthetic-key"
            [model_providers.echoagent-organization]
            echoagent_managed_by = "organization"
            [model."echoagent-ojlab/Echo Reed"]
            model_provider = "echoagent-ojlab"
            [model."echoagent-ojlab/chat-xc"]
            model_provider = "echoagent-ojlab"
            [model.alias]
            model_provider = "echoagent-ojlab"
            [model."mine/Echo Reed"]
            model_provider = "mine"
            model = "Echo Reed"
            [model."organization/team"]
            model_provider = "echoagent-organization"
            [models]
            default = "echoagent-ojlab/Echo Reed"
            small = "alias"
            allowed_models = ["echoagent-ojlab/*", "mine/Echo Reed"]
            hidden_models = ["echoagent-ojlab/chat-xc"]
            disabled_models = []
            [memory.embedding]
            model = "embed-pro"
            [unrelated]
            preserved = true
        "#
        .parse()
        .unwrap();
        let original = config.clone();
        remove_retired_model_config(&mut config).unwrap();
        assert_eq!(config["model_providers"].as_table().unwrap().len(), 2);
        assert_eq!(config["model"].as_table().unwrap().len(), 2);
        assert_eq!(
            config["model_providers"]["mine"],
            original["model_providers"]["mine"]
        );
        assert_eq!(
            config["model"]["mine/Echo Reed"],
            original["model"]["mine/Echo Reed"]
        );
        assert!(config["models"].get("default").is_none());
        assert!(config["models"].get("small").is_none());
        assert_eq!(
            config["models"]["allowed_models"].as_array().unwrap().len(),
            1
        );
        assert!(config["models"].get("hidden_models").is_none());
        assert_eq!(
            config["models"]["disabled_models"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert_eq!(config["memory"], original["memory"]);
        assert_eq!(config["unrelated"], original["unrelated"]);
        let cleaned = config.clone();
        remove_retired_model_config(&mut config).unwrap();
        assert_eq!(config, cleaned, "cleanup is idempotent");
        let mut empty = Value::Table(Map::new());
        remove_retired_model_config(&mut empty).unwrap();
        assert!(
            empty.as_table().unwrap().is_empty(),
            "fresh profiles receive no injected model"
        );
    }

    #[test]
    fn discovery_preserves_user_services_model_catalog() {
        let models = parse_fetched_models(
            &serde_json::json!({"data":[{"id":"my-model"},{"id":"Echo Reed"}]}),
        )
        .unwrap();
        assert_eq!(models.len(), 2);
    }

    // --- model_config_revision ---

    #[test]
    fn organization_lease_renewal_does_not_reload_unrelated_personal_models() {
        let mut config: Value = r#"
[model_providers.personal]
api_key = "personal-key"
[model.personal]
model_provider = "personal"
"#
        .parse()
        .unwrap();
        let mut downloaded = OrganizationModelConfig {
            provider: "openai".into(),
            models: vec![OrganizationChatModel {
                id: "shared".into(),
                context_window: None,
            }],
            base_url: "https://org.example.com/v1".into(),
            api_key: "org-key".into(),
            lease_until: 2_000,
        };
        apply_organization_model_config(&mut config, &downloaded).unwrap();
        let before = model_config_revision_of(&config);
        downloaded.lease_until = 3_000;
        apply_organization_model_config(&mut config, &downloaded).unwrap();
        assert_eq!(model_config_revision_of(&config), before);
        downloaded.api_key = "rotated-org-key".into();
        apply_organization_model_config(&mut config, &downloaded).unwrap();
        assert_ne!(model_config_revision_of(&config), before);
        assert_eq!(
            config["model_providers"]["personal"]["api_key"].as_str(),
            Some("personal-key")
        );
        remove_organization_model_config_from(&mut config);
        assert!(config["model"].get("personal").is_some());
        assert_eq!(
            config["model_providers"]["personal"]["api_key"].as_str(),
            Some("personal-key")
        );
    }

    #[test]
    fn phase5_config_transaction_recovers_without_replacing_an_unreadable_snapshot() {
        let Some(step) = phase5_restart(&["fault", "retry", "verify"]) else {
            return;
        };
        let path = config_path();
        if step == "fault" {
            assert!(read_config_checked()
                .unwrap()
                .as_table()
                .unwrap()
                .is_empty());
            // Valid TOML beyond the bounded reader is still the caller's file.
            let original = format!(
                "[models]\ndefault='kept'\n#{}",
                "a".repeat(MAX_RUNTIME_CONFIG_BYTES as usize)
            );
            std::fs::write(&path, &original).unwrap();
            assert!(checked_model_config_revision().is_err());
            assert_ne!(model_config_revision(), model_config_revision());
            assert!(read_config().as_table().unwrap().is_empty());
            assert!(update_config::<()>(|_| panic!("update after failed read")).is_err());
            assert!(
                update_config_checked::<()>(|_| panic!("checked update after failed read"))
                    .is_err()
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
            std::fs::write(path, "[models]\ndefault='kept'").unwrap();
        } else if step == "retry" {
            let before = checked_model_config_revision().unwrap();
            update_config(|config| {
                config["models"]["default"] = Value::String("renewed".into());
                Ok(())
            })
            .unwrap();
            assert_ne!(checked_model_config_revision().unwrap(), before);
        } else {
            assert_eq!(
                read_config_checked().unwrap()["models"]["default"].as_str(),
                Some("renewed")
            );
            assert_eq!(
                model_config_revision(),
                checked_model_config_revision().unwrap()
            );
        }
    }

    #[test]
    fn snapshot_failure_preserves_original_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("config.toml");
        assert!(read_config_snapshot_at(&file)
            .unwrap()
            .as_table()
            .unwrap()
            .is_empty());
        assert!(read_config_snapshot_at(dir.path()).is_err());
        for bytes in [b"[models".as_slice(), b"\xff".as_slice()] {
            std::fs::write(&file, bytes).unwrap();
            assert!(read_config_snapshot_at(&file).is_err());
            assert_eq!(std::fs::read(&file).unwrap(), bytes);
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        }
        std::fs::write(&file, "[models]\ndefault='fixture'").unwrap();
        assert_eq!(
            read_config_snapshot_at(&file).unwrap()["models"]["default"].as_str(),
            Some("fixture")
        );
    }

    /// `internal/reload_models` reloads the whole `[models]` table, so a filter
    /// edit must move the revision. Otherwise a stale Runtime catalog could be
    /// certified as synchronized against the new configuration.
    #[test]
    fn revision_tracks_model_filter_changes() {
        let base: Value = r#"
[models]
default = "model-a"
[model.model-a]
[model_providers.p1]
base_url = "https://example.com"
"#
        .parse()
        .expect("base config parses");
        let filtered: Value = r#"
[models]
default = "model-a"
hidden_models = ["model-a"]
[model.model-a]
[model_providers.p1]
base_url = "https://example.com"
"#
        .parse()
        .expect("filtered config parses");

        assert_ne!(
            model_config_revision_of(&base),
            model_config_revision_of(&filtered),
            "a [models] filter edit must change the revision"
        );
        assert_eq!(
            model_config_revision_of(&base),
            model_config_revision_of(&base.clone()),
            "the digest must be stable for identical input"
        );
    }

    /// Sections the reload endpoint never applies must not move the revision, or
    /// an unrelated save would lock chat until the next reload.
    #[test]
    fn revision_ignores_unrelated_sections() {
        let base: Value = "[models]\ndefault = \"model-a\"\n"
            .parse()
            .expect("base parses");
        let with_extra: Value = "[models]\ndefault = \"model-a\"\n[tui]\ntheme = \"dark\"\n"
            .parse()
            .expect("extended parses");
        assert_eq!(
            model_config_revision_of(&base),
            model_config_revision_of(&with_extra)
        );
    }

    // --- infer_provider_kind ---

    #[test]
    fn infer_anthropic_from_messages_backend() {
        let mut table = Map::new();
        table.insert("api_backend".into(), Value::String("messages".into()));
        table.insert(
            "base_url".into(),
            Value::String("https://api.anthropic.com/v1".into()),
        );
        assert_eq!(infer_provider_kind(&table), "anthropic");
    }

    #[test]
    fn infer_openai() {
        let mut table = Map::new();
        table.insert(
            "api_backend".into(),
            Value::String("chat_completions".into()),
        );
        table.insert(
            "base_url".into(),
            Value::String("https://api.openai.com/v1".into()),
        );
        assert_eq!(infer_provider_kind(&table), "openai");
    }

    #[test]
    fn infer_minimax_from_connection_url() {
        let mut table = Map::new();
        table.insert(
            "api_backend".into(),
            Value::String("chat_completions".into()),
        );
        table.insert(
            "base_url".into(),
            Value::String("https://api.minimax.cn/v1".into()),
        );
        assert_eq!(infer_provider_kind(&table), "minimax");
    }

    #[test]
    fn infer_custom_for_unknown() {
        let mut table = Map::new();
        table.insert(
            "api_backend".into(),
            Value::String("chat_completions".into()),
        );
        table.insert(
            "base_url".into(),
            Value::String("https://my-custom.api/v1".into()),
        );
        assert_eq!(infer_provider_kind(&table), "custom");
    }

    // --- allocate_provider_id ---

    #[test]
    fn allocate_id_first_use() {
        let mut taken = std::collections::HashSet::new();
        assert_eq!(allocate_provider_id("openai", &mut taken), "openai");
        assert!(taken.contains("openai"));
    }

    #[test]
    fn allocate_id_dedup_suffix() {
        let mut taken = std::collections::HashSet::new();
        taken.insert("custom".into());
        assert_eq!(allocate_provider_id("custom", &mut taken), "custom-2");
        assert_eq!(allocate_provider_id("custom", &mut taken), "custom-3");
    }

    // --- provider_to_table (new shape) ---

    #[test]
    fn provider_to_table_openai_uses_responses_transport() {
        let p = ModelProviderEntry {
            id: "openai".into(),
            provider_kind: "openai".into(),
            api_key: Some("sk-test".into()),
            ..Default::default()
        };
        let result = provider_to_table(&p, None).unwrap();
        let table = result.as_table().unwrap();
        assert_eq!(
            table["base_url"].as_str(),
            Some("https://api.openai.com/v1")
        );
        assert_eq!(table["api_backend"].as_str(), Some("responses"));
        assert_eq!(table["auth_scheme"].as_str(), Some("bearer"));
        assert!(!table.contains_key(ALLOW_INSECURE_HTTP_KEY));
    }

    #[test]
    fn personal_http_requires_opt_in_and_https_never_needs_it() {
        let mut provider = ModelProviderEntry {
            id: "custom".into(),
            provider_kind: "custom".into(),
            api_key: Some("test-key".into()),
            base_url: Some("http://example.com:60100/v1".into()),
            api_backend: Some("chat_completions".into()),
            auth_scheme: Some("bearer".into()),
            source: "personal".into(),
            ..Default::default()
        };
        assert!(provider_to_table(&provider, None).is_err());
        provider.allow_insecure_http = true;
        let approved = provider_to_table(&provider, None).expect("opted-in personal HTTP");
        let table = approved.as_table().unwrap();
        assert_eq!(
            table.get(ALLOW_INSECURE_HTTP_KEY).and_then(Value::as_bool),
            Some(true)
        );
        assert!(provider_from_table("custom", table).allow_insecure_http);
        assert_eq!(
            table.get("base_url").and_then(Value::as_str),
            Some("http://example.com:60100/v1")
        );

        provider.base_url = Some("https://example.com/v1".into());
        let secure = provider_to_table(&provider, Some(&approved)).expect("HTTPS is unaffected");
        assert!(!secure
            .as_table()
            .unwrap()
            .contains_key(ALLOW_INSECURE_HTTP_KEY));

        provider.base_url = Some("http://example.com:60100/v1".into());
        provider.source = "organization".into();
        provider.managed = true;
        assert!(provider_to_table(&provider, None).is_err());
    }

    #[test]
    fn personal_http_connection_requires_consent_and_explicit_protocol() {
        let mut provider = ModelProviderEntry {
            id: "custom".into(),
            provider_kind: "custom".into(),
            base_url: Some("http://example.com/v1".into()),
            api_backend: Some("chat_completions".into()),
            auth_scheme: Some("bearer".into()),
            source: "personal".into(),
            ..Default::default()
        };
        assert!(provider_to_table(&provider, None).is_err());
        provider.allow_insecure_http = true;
        let approved = provider_to_table(&provider, None).unwrap();
        assert_eq!(approved[ALLOW_INSECURE_HTTP_KEY].as_bool(), Some(true));
    }

    #[test]
    fn runtime_http_approval_uses_personal_and_canonical_organization_urls() {
        let config: Value = r#"
            [model_providers.personal]
            base_url = "http://approved.example:60100/v1"
            api_key = "synthetic-key"
            echoagent_allow_insecure_http = true
            echoagent_source = "personal"
            [model_providers.other]
            base_url = "http://other.example/v1"
            [model_providers.organization]
            base_url = "http://organization.example/v1"
            echoagent_allow_insecure_http = true
            echoagent_managed_by = "organization"
            [model_providers.echoagent-organization]
            base_url = "http://managed.example/v1"
            echoagent_allow_insecure_http = true
            echoagent_managed_by = "organization"
            [model_providers.builtin]
            base_url = "http://builtin.example/v1"
            echoagent_allow_insecure_http = true
            echoagent_managed_by = "builtin"
            [model."personal/approved"]
            model_provider = "personal"
            env_key = []
            [model."personal/override"]
            model_provider = "personal"
            base_url = "http://unapproved.example/v1"
        "#
        .parse()
        .unwrap();
        let approved = approved_insecure_http_urls(&config);
        assert_eq!(approved.len(), 2);
        assert!(approved.contains(&"http://approved.example:60100/v1".to_string()));
        assert!(approved.contains(&"http://managed.example/v1".to_string()));
        assert!(configured_model_access_from_config(&config, "personal/approved").is_ok());
        assert!(configured_model_access_from_config(&config, "personal/override").is_err());
    }

    #[test]
    fn provider_to_table_anthropic_preset() {
        let p = ModelProviderEntry {
            id: "anthropic".into(),
            provider_kind: "anthropic".into(),
            label: None,
            api_key: Some("sk-ant-test".into()),
            base_url: None,
            api_backend: None,
            auth_scheme: None,
            context_window: Some(200_000),
            ..Default::default()
        };
        let result = provider_to_table(&p, None).unwrap();
        let table = result.as_table().unwrap();
        assert_eq!(
            table["base_url"].as_str().unwrap(),
            "https://api.anthropic.com/v1"
        );
        assert_eq!(table["api_backend"].as_str().unwrap(), "messages");
        assert_eq!(table["auth_scheme"].as_str().unwrap(), "x_api_key");
        assert_eq!(table["api_key"].as_str().unwrap(), "sk-ant-test");
        assert_eq!(table["context_window"].as_integer().unwrap(), 200_000);
    }

    #[test]
    fn provider_to_table_masked_key_is_noop() {
        let mut existing = Map::new();
        existing.insert(
            "base_url".into(),
            Value::String("https://api.openai.com/v1".into()),
        );
        existing.insert(
            "api_backend".into(),
            Value::String("chat_completions".into()),
        );
        existing.insert("auth_scheme".into(), Value::String("bearer".into()));
        existing.insert("api_key".into(), Value::String("real-key".into()));

        let p = ModelProviderEntry {
            id: "openai".into(),
            provider_kind: "openai".into(),
            label: None,
            api_key: Some("••••".into()),
            base_url: None,
            api_backend: None,
            auth_scheme: None,
            context_window: None,
            ..Default::default()
        };
        let table = provider_to_table(&p, Some(&Value::Table(existing))).unwrap();
        assert_eq!(
            table.as_table().unwrap()["api_key"].as_str().unwrap(),
            "real-key"
        );
    }

    #[test]
    fn provider_credentials_do_not_follow_a_new_origin() {
        let existing: Value = r#"
base_url = "https://old.example/v1"
api_base_url = "https://old.example/alternate"
api_backend = "chat_completions"
auth_scheme = "bearer"
api_key = "synthetic-old-key"
env_key = ["SYNTHETIC_API_KEY"]
auth_provider = "old-helper"
extra_headers = { Authorization = "synthetic-old-header" }
query_params = { token = "synthetic-old-param" }
env_http_headers = { X-Token = "SYNTHETIC_HTTP_TOKEN" }
auth = { command = ["synthetic-helper"] }
custom_metadata = "keep"
"#
        .parse()
        .unwrap();
        let mut draft = ModelProviderEntry {
            id: "custom".into(),
            provider_kind: "custom".into(),
            base_url: Some("https://new.example/v1".into()),
            ..Default::default()
        };
        for key in [None, Some(" ".into()), Some("••••".into())] {
            draft.api_key = key;
            assert!(provider_to_table(&draft, Some(&existing))
                .unwrap_err()
                .contains("新地址"));
        }
        for base_url in ["https://old.example:444/v1", "http://old.example/v1"] {
            draft.base_url = Some(base_url.into());
            draft.allow_insecure_http = true;
            assert!(provider_to_table(&draft, Some(&existing))
                .unwrap_err()
                .contains("新地址"));
        }
        draft.base_url = Some("https://OLD.example:443/v2".into());
        let same_origin = provider_to_table(&draft, Some(&existing)).unwrap();
        for key in PROVIDER_CREDENTIAL_FIELDS {
            assert_eq!(same_origin.get(*key), existing.get(*key));
        }
        draft.base_url = Some("https://new.example/v1".into());
        draft.api_key = Some("synthetic-new-key".into());
        let retargeted = provider_to_table(&draft, Some(&existing)).unwrap();
        assert_eq!(retargeted["api_key"].as_str(), Some("synthetic-new-key"));
        assert_eq!(retargeted["custom_metadata"].as_str(), Some("keep"));
        assert!(retargeted.get("api_base_url").is_none());
        for key in PROVIDER_CREDENTIAL_FIELDS
            .iter()
            .filter(|key| **key != "api_key")
        {
            assert!(retargeted.get(*key).is_none(), "old credential field {key}");
        }
    }

    #[test]
    fn provider_origin_change_rejects_legacy_environment_credentials_and_model_overrides() {
        let config: Value = r#"
[model_providers.custom]
base_url = "https://old.example/v1"
api_backend = "chat_completions"
auth_scheme = "bearer"
env_key = "SYNTHETIC_UNUSED_API_KEY"

[model.one]
model_provider = "custom"
extra_headers = { X-Token = "old-model-token" }
"#
        .parse()
        .unwrap();
        let existing = config["model_providers"].get("custom");
        let mut draft = ModelProviderEntry {
            id: "custom".into(),
            provider_kind: "custom".into(),
            base_url: Some("https://new.example/v1".into()),
            ..Default::default()
        };
        assert!(provider_to_table(&draft, existing)
            .unwrap_err()
            .contains("新地址"));
        draft.api_key = Some("synthetic-new-key".into());
        let new_origin = provider_to_table(&draft, existing).unwrap();
        assert!(
            validate_provider_model_retarget(&config, "custom", existing, &new_origin, &[])
                .is_err()
        );
        draft.base_url = Some("https://old.example/v2".into());
        let same_origin = provider_to_table(&draft, existing).unwrap();
        assert!(
            validate_provider_model_retarget(&config, "custom", existing, &same_origin, &[])
                .is_ok()
        );
    }

    #[tokio::test]
    #[ignore = "requires an isolated ECHO_AGENT_HOME and two loopback provider endpoints"]
    async fn unsaved_provider_probes_never_send_an_inherited_key_to_another_origin() {
        use axum::{
            extract::State as AxumState,
            http::{HeaderMap, Uri},
            Json,
        };
        use serde_json::json;
        use std::sync::Arc;

        async fn endpoint() -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            let headers = Arc::new(Mutex::new(Vec::new()));
            let router = axum::Router::new().fallback(
                |AxumState(observed): AxumState<Arc<Mutex<Vec<String>>>>, headers: HeaderMap, uri: Uri| async move {
                    let key = headers.get("authorization").or_else(|| headers.get("x-api-key"))
                        .and_then(|value| value.to_str().ok()).unwrap_or_default();
                    let record = match headers.get("x-gateway-route") {
                        Some(route) => format!("{key} | {route:?} | {uri} | {}", headers.get_all("authorization").iter().count()),
                        None => key.to_owned(),
                    };
                    observed.lock().unwrap().push(record);
                    Json(json!({"data":[{"id":"fixture"}],"choices":[{"message":{"content":"ok"}}]}))
                }
            ).with_state(headers.clone());
            let worker = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            (base_url, headers, worker)
        }

        assert_eq!(
            std::env::var("ECHO_AGENT_REVIEW_ISOLATED").as_deref(),
            Ok("1")
        );
        assert!(crate::paths::redirected_data_home().is_some());
        let (a, seen_a, server_a) = endpoint().await;
        let (b, seen_b, server_b) = endpoint().await;
        let mut draft = ModelProviderEntry {
            id: "audit-origin".into(),
            provider_kind: "custom".into(),
            base_url: Some(a.clone()),
            api_key: Some("synthetic-old-key".into()),
            api_backend: Some("chat_completions".into()),
            auth_scheme: Some("bearer".into()),
            allow_insecure_http: true,
            ..Default::default()
        };
        update_config(|root| {
            ensure_table(root, "model_providers")?
                .insert(draft.id.clone(), provider_to_table(&draft, None)?);
            Ok(())
        })
        .unwrap();
        draft.api_key = None;
        assert_eq!(
            providers_test_connection(draft.clone()).await.unwrap()[0].id,
            "fixture"
        );
        providers_test_model_connection(draft.clone(), "fixture".into())
            .await
            .unwrap();
        assert_eq!(
            *seen_a.lock().unwrap(),
            ["Bearer synthetic-old-key", "Bearer synthetic-old-key"]
        );

        draft.base_url = Some(b);
        for key in [None, Some("••••".into())] {
            draft.api_key = key;
            assert!(providers_test_connection(draft.clone())
                .await
                .unwrap_err()
                .contains("新地址"));
            assert!(
                providers_test_model_connection(draft.clone(), "fixture".into())
                    .await
                    .unwrap_err()
                    .contains("新地址")
            );
        }
        assert!(seen_b.lock().unwrap().is_empty());
        draft.api_key = Some("synthetic-new-key".into());
        draft.auth_scheme = Some("x_api_key".into());
        assert_eq!(
            providers_test_connection(draft.clone()).await.unwrap()[0].id,
            "fixture"
        );
        providers_test_model_connection(draft, "fixture".into())
            .await
            .unwrap();
        assert_eq!(
            *seen_b.lock().unwrap(),
            ["synthetic-new-key", "synthetic-new-key"]
        );

        let saved_model: Value = r#"
            model = "fixture"
            model_provider = "audit-origin"
            [extra_headers]
            Authorization = "Bearer saved-routing-key"
            X-Gateway-Route = "isolated"
            [query_params]
            deployment = "test route"
        "#
        .parse()
        .unwrap();
        update_config(|root| {
            let catalog = ensure_table(root, "model")?;
            catalog.insert("audit-origin/allowed".into(), saved_model.clone());
            catalog.insert("audit-origin/blocked".into(), saved_model);
            Ok(())
        })
        .unwrap();
        let policy_path = crate::paths::redirected_data_home()
            .unwrap()
            .join("echoagent-policy.json");
        crate::paths::write_private_file(
            &policy_path,
            br#"{"rules":[{"type":"model-whitelist","value":["audit-origin/allowed"]}]}"#,
        )
        .unwrap();
        providers_test_saved_model_connection("audit-origin/allowed".into())
            .await
            .unwrap();
        assert!(
            providers_test_saved_model_connection("audit-origin/blocked".into())
                .await
                .unwrap_err()
                .contains("策略禁止")
        );
        assert_eq!(
            *seen_a.lock().unwrap(),
            [
                "Bearer synthetic-old-key",
                "Bearer synthetic-old-key",
                "Bearer saved-routing-key | \"isolated\" | /v1/chat/completions?deployment=test+route | 1",
            ]
        );
        server_a.abort();
        server_b.abort();
    }

    #[test]
    fn provider_to_table_custom_missing_field_errors() {
        let p = ModelProviderEntry {
            id: "custom".into(),
            provider_kind: "custom".into(),
            label: None,
            api_key: None,
            base_url: None,
            api_backend: None,
            auth_scheme: None,
            context_window: None,
            ..Default::default()
        };
        assert!(provider_to_table(&p, None).is_err());
    }

    // --- model_to_table (migration strips legacy connection fields) ---

    #[test]
    fn model_to_table_sets_reference_and_strips_legacy_fields() {
        let mut existing = Map::new();
        // Legacy per-model connection fields that must be removed on migration.
        existing.insert(
            "base_url".into(),
            Value::String("https://api.openai.com/v1".into()),
        );
        existing.insert("api_key".into(), Value::String("sk-old".into()));
        existing.insert(
            "api_backend".into(),
            Value::String("chat_completions".into()),
        );
        existing.insert("auth_scheme".into(), Value::String("bearer".into()));
        // Unrecognized key preserved.
        existing.insert("temperature".into(), Value::String("0.5".into()));

        let m = ModelEntry {
            model_id: "gpt-4o".into(),
            provider_id: "openai".into(),
            name: Some("GPT-4o".into()),
            context_window: None,
            ..Default::default()
        };
        let table = model_to_table(&m, Some(&Value::Table(existing)))
            .as_table()
            .unwrap()
            .clone();

        assert_eq!(table["model"].as_str().unwrap(), "gpt-4o");
        assert_eq!(table["model_provider"].as_str().unwrap(), "openai");
        assert_eq!(table["name"].as_str().unwrap(), "GPT-4o");
        // Legacy connection fields stripped.
        assert!(!table.contains_key("base_url"));
        assert!(!table.contains_key("api_key"));
        assert!(!table.contains_key("api_backend"));
        assert!(!table.contains_key("auth_scheme"));
        // Unrecognized key preserved.
        assert_eq!(table["temperature"].as_str().unwrap(), "0.5");
    }

    #[test]
    fn model_to_table_per_model_context_window_override() {
        let m = ModelEntry {
            model_id: "gpt-4o".into(),
            provider_id: "openai".into(),
            name: None,
            context_window: Some(128_000),
            max_output_tokens: Some(8_192),
            ..Default::default()
        };
        let table = model_to_table(&m, None).as_table().unwrap().clone();
        assert_eq!(table["context_window"].as_integer().unwrap(), 128_000);
        assert_eq!(table["max_completion_tokens"].as_integer(), Some(8_192));
    }

    #[test]
    fn model_capability_updates_preserve_other_declarations() {
        let existing = Value::Table(Map::from_iter([
            ("supports_tool_calls".into(), Value::Boolean(true)),
            ("supports_images".into(), Value::Boolean(true)),
        ]));
        let model = ModelEntry {
            model_id: "my-model".into(),
            provider_id: "my-provider".into(),
            capability_overrides: Some(DeclaredModelCapabilities {
                tools: None,
                images: Some(false),
                reasoning: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        };
        let saved = model_to_table(&model, Some(&existing));
        assert_eq!(saved["supports_tool_calls"].as_bool(), Some(true));
        assert_eq!(saved["supports_images"].as_bool(), Some(false));
        assert_eq!(saved["supports_reasoning_effort"].as_bool(), Some(true));
    }

    #[test]
    fn model_effort_preferences_override_and_reset_connection_defaults() {
        let mut config: Value = toml::from_str(
            r#"
            [model_providers.gateway]
            supports_tool_calls = true
            reasoning_effort = "low"
            reasoning_efforts = ["low", "high"]

            [model.sample]
            model_provider = "gateway"
            supports_images = false
        "#,
        )
        .unwrap();
        let model = |capability_overrides| ModelEntry {
            model_id: "sample".into(),
            provider_id: "gateway".into(),
            capability_overrides: Some(capability_overrides),
            ..Default::default()
        };
        let selected = model(DeclaredModelCapabilities {
            reasoning: Some(true),
            tools: Some(false),
            reasoning_effort: Some(ReasoningEffort::High),
            ..Default::default()
        });
        let table = config
            .get_mut("model")
            .and_then(Value::as_table_mut)
            .unwrap();
        table.insert(
            "sample".into(),
            model_to_table(&selected, table.get("sample")),
        );
        let capabilities = declared_model_capabilities(&config, "sample");
        assert_eq!(capabilities.tools, Some(false));
        assert_eq!(capabilities.images, Some(false));
        assert_eq!(capabilities.reasoning_effort, Some(ReasoningEffort::High));
        assert_eq!(
            capabilities.reasoning_efforts,
            Some(vec![ReasoningEffort::Low, ReasoningEffort::High])
        );

        let reset = model(DeclaredModelCapabilities {
            clear_reasoning_effort: true,
            reasoning_efforts: Some(Vec::new()),
            ..Default::default()
        });
        let table = config
            .get_mut("model")
            .and_then(Value::as_table_mut)
            .unwrap();
        table.insert("sample".into(), model_to_table(&reset, table.get("sample")));
        let cleared = declared_model_capabilities(&config, "sample");
        assert!(cleared.reasoning_effort.is_none());
        assert_eq!(cleared.reasoning_efforts, Some(Vec::new()));
    }

    #[test]
    fn official_minimax_rejects_an_unsupported_explicit_effort() {
        let mut model = ModelEntry {
            model_id: "MiniMax-M3.1-Flash".into(),
            capability_overrides: Some(DeclaredModelCapabilities {
                reasoning_effort: Some(ReasoningEffort::None),
                ..Default::default()
            }),
            ..Default::default()
        };
        let provider: Value = r#"
            base_url = "https://api.minimax.cn/anthropic/v1"
            api_backend = "messages"
        "#
        .parse()
        .unwrap();
        assert!(validate_model_capability_overrides(&model, &provider, None).is_err());
        model
            .capability_overrides
            .as_mut()
            .unwrap()
            .reasoning_effort = Some(ReasoningEffort::High);
        assert!(validate_model_capability_overrides(&model, &provider, None).is_ok());
        assert_eq!(
            inference_endpoint("https://api.minimax.cn/anthropic", "messages").unwrap(),
            "https://api.minimax.cn/anthropic/v1/messages"
        );
    }

    #[test]
    fn model_output_limit_can_be_preserved_or_explicitly_cleared() {
        let mut existing = Map::new();
        existing.insert("max_completion_tokens".into(), Value::Integer(8_192));
        let mut model = ModelEntry {
            model_id: "my-model".into(),
            provider_id: "my-provider".into(),
            ..Default::default()
        };
        assert_eq!(
            model_to_table(&model, Some(&Value::Table(existing.clone())))["max_completion_tokens"]
                .as_integer(),
            Some(8_192)
        );
        model.clear_max_output_tokens = true;
        assert!(model_to_table(&model, Some(&Value::Table(existing)))
            .get("max_completion_tokens")
            .is_none());
        model.max_output_tokens = Some(16_384);
        assert!(validate_model_limits(&model, Some(32_768), None).is_err());
        model.clear_max_output_tokens = false;
        model.max_output_tokens = None;
        model.context_window = Some(4_096);
        let existing = Value::Table(Map::from_iter([(
            "max_completion_tokens".into(),
            Value::Integer(8_192),
        )]));
        assert!(validate_model_limits(&model, Some(32_768), Some(&existing)).is_err());
    }

    #[test]
    fn model_output_clear_flag_is_request_only() {
        let model: ModelEntry = serde_json::from_value(serde_json::json!({
            "modelId": "my-model",
            "providerId": "my-provider",
            "clearMaxOutputTokens": true
        }))
        .unwrap();
        assert!(model.clear_max_output_tokens);
        assert!(serde_json::to_value(model)
            .unwrap()
            .get("clearMaxOutputTokens")
            .is_none());
    }

    #[test]
    fn model_to_table_keeps_local_id_separate_from_remote_slug() {
        let model = ModelEntry {
            model_id: "custom-2/shared-model".into(),
            remote_model_id: Some("shared-model".into()),
            provider_id: "custom-2".into(),
            ..Default::default()
        };
        let table = model_to_table(&model, None);
        assert_eq!(table["model"].as_str(), Some("shared-model"));
        assert_eq!(table["model_provider"].as_str(), Some("custom-2"));
    }

    #[test]
    fn allocate_model_id_namespaces_cross_provider_collision() {
        let mut models = Map::new();
        let mut first = Map::new();
        first.insert("model".into(), Value::String("shared-model".into()));
        first.insert("model_provider".into(), Value::String("first".into()));
        models.insert("shared-model".into(), Value::Table(first));

        assert_eq!(
            allocate_model_id("shared-model", "second", &models),
            "second/shared-model"
        );
    }

    #[test]
    fn replacing_connection_models_removes_only_unselected_models_from_that_connection() {
        let mut models = Map::new();
        for (local_id, provider_id) in [
            ("keep", "personal"),
            ("remove", "personal"),
            ("other", "other-provider"),
        ] {
            models.insert(
                local_id.into(),
                Value::Table(Map::from_iter([
                    ("model".into(), Value::String(local_id.into())),
                    ("model_provider".into(), Value::String(provider_id.into())),
                ])),
            );
        }

        let removed = remove_unselected_provider_models(
            &mut models,
            "personal",
            &std::collections::HashSet::from(["keep".to_string()]),
        );

        assert_eq!(removed, vec!["remove"]);
        assert!(models.contains_key("keep"));
        assert!(!models.contains_key("remove"));
        assert!(models.contains_key("other"));
    }

    #[test]
    fn organization_model_config_preserves_personal_entries_and_uses_exact_model_slug() {
        let mut root = Map::new();
        let mut personal_provider = Map::new();
        personal_provider.insert(
            "base_url".into(),
            Value::String("https://personal.example/v1".into()),
        );
        personal_provider.insert("api_key".into(), Value::String("sk-personal".into()));
        let mut providers = Map::new();
        providers.insert("personal".into(), Value::Table(personal_provider));
        root.insert("model_providers".into(), Value::Table(providers));

        let mut personal_model = Map::new();
        personal_model.insert("model".into(), Value::String("glm-5".into()));
        personal_model.insert("model_provider".into(), Value::String("personal".into()));
        let mut models = Map::new();
        models.insert("glm-5".into(), Value::Table(personal_model));
        root.insert("model".into(), Value::Table(models));

        let mut config = Value::Table(root);
        let local_id = apply_organization_model_config(
            &mut config,
            &OrganizationModelConfig {
                provider: "openai-compatible".into(),
                models: vec![OrganizationChatModel {
                    id: "glm-5".into(),
                    context_window: None,
                }],
                base_url: "https://organization.example/v1/".into(),
                api_key: "sk-organization".into(),
                lease_until: u64::MAX,
            },
        )
        .unwrap();

        assert_eq!(local_id, "organization/glm-5");
        let root = config.as_table().unwrap();
        let providers = root["model_providers"].as_table().unwrap();
        assert_eq!(
            providers["personal"]["api_key"].as_str(),
            Some("sk-personal")
        );
        let organization = providers[ORGANIZATION_PROVIDER_ID].as_table().unwrap();
        assert_eq!(
            organization["base_url"].as_str(),
            Some("https://organization.example/v1")
        );
        assert_eq!(organization["api_key"].as_str(), Some("sk-organization"));
        assert_eq!(
            organization["api_backend"].as_str(),
            Some("chat_completions")
        );
        assert_eq!(organization["auth_scheme"].as_str(), Some("bearer"));

        let models = root["model"].as_table().unwrap();
        assert!(models.contains_key("glm-5"));
        let organization_model = models["organization/glm-5"].as_table().unwrap();
        assert_eq!(organization_model["model"].as_str(), Some("glm-5"));
        assert_eq!(
            organization_model["model_provider"].as_str(),
            Some(ORGANIZATION_PROVIDER_ID)
        );
    }

    #[test]
    fn organization_http_model_approves_only_its_current_base_url() {
        let mut config = Value::Table(Map::new());
        apply_organization_model_config(
            &mut config,
            &OrganizationModelConfig {
                provider: "openai-compatible".into(),
                models: vec![OrganizationChatModel {
                    id: "MiniMax-M3".into(),
                    context_window: None,
                }],
                base_url: "http://123.56.188.16:60100/v1/".into(),
                api_key: "sk-organization".into(),
                lease_until: u64::MAX,
            },
        )
        .unwrap();
        let organization = config["model_providers"][ORGANIZATION_PROVIDER_ID]
            .as_table()
            .unwrap();
        assert_eq!(
            organization["base_url"].as_str(),
            Some("http://123.56.188.16:60100/v1")
        );
        assert_eq!(organization[ALLOW_INSECURE_HTTP_KEY].as_bool(), Some(true));
        assert!(provider_from_table(ORGANIZATION_PROVIDER_ID, organization).allow_insecure_http);
        assert_eq!(
            approved_insecure_http_urls(&config),
            vec!["http://123.56.188.16:60100/v1"]
        );

        apply_organization_model_config(
            &mut config,
            &OrganizationModelConfig {
                provider: "openai-compatible".into(),
                models: vec![OrganizationChatModel {
                    id: "MiniMax-M3".into(),
                    context_window: None,
                }],
                base_url: "https://managed.example/v1".into(),
                api_key: "sk-organization".into(),
                lease_until: u64::MAX,
            },
        )
        .unwrap();
        assert!(approved_insecure_http_urls(&config).is_empty());
        assert!(config["model_providers"][ORGANIZATION_PROVIDER_ID]
            .get(ALLOW_INSECURE_HTTP_KEY)
            .is_none());
    }

    #[test]
    fn organization_model_config_replaces_only_the_previous_downloaded_model() {
        let mut config = Value::Table(Map::new());
        for model in ["old-model", "new-model"] {
            apply_organization_model_config(
                &mut config,
                &OrganizationModelConfig {
                    provider: "openai".into(),
                    models: vec![OrganizationChatModel {
                        id: model.into(),
                        context_window: None,
                    }],
                    base_url: "https://api.openai.com/v1".into(),
                    api_key: format!("sk-{model}"),
                    lease_until: u64::MAX,
                },
            )
            .unwrap();
            if model == "old-model" {
                ensure_table(&mut config, "models").unwrap().insert(
                    "default".into(),
                    Value::String("organization/old-model".into()),
                );
            }
        }

        let models = config.get("model").and_then(Value::as_table).unwrap();
        assert!(!models.contains_key("organization/old-model"));
        assert!(models.contains_key("organization/new-model"));
        assert!(config["models"].get("default").is_none());
        let provider = config
            .get("model_providers")
            .and_then(Value::as_table)
            .and_then(|providers| providers.get(ORGANIZATION_PROVIDER_ID))
            .and_then(Value::as_table)
            .unwrap();
        assert_eq!(provider["api_key"].as_str(), Some("sk-new-model"));
    }

    #[test]
    fn organization_sync_keeps_all_downloaded_models_and_retains_valid_selection() {
        let mut config = Value::Table(Map::new());
        let mut downloaded = OrganizationModelConfig {
            provider: "openai-compatible".into(),
            models: vec![
                OrganizationChatModel {
                    id: "deepseek-v4-flash".into(),
                    context_window: Some(1_000_000),
                },
                OrganizationChatModel {
                    id: "glm-5.3".into(),
                    context_window: Some(1_000_000),
                },
            ],
            base_url: "https://organization.example/v1".into(),
            api_key: "device-key".into(),
            lease_until: u64::MAX,
        };
        let default = apply_organization_model_config(&mut config, &downloaded).unwrap();
        assert_eq!(default, "organization/deepseek-v4-flash");
        assert_eq!(config["model"].as_table().unwrap().len(), 2);
        let glm = &config["model"]["organization/glm-5.3"];
        assert_eq!(glm["model"].as_str(), Some("glm-5.3"));
        assert_eq!(glm["context_window"].as_integer(), Some(1_000_000));
        assert_eq!(
            glm["model_provider"].as_str(),
            Some(ORGANIZATION_PROVIDER_ID)
        );
        ensure_table(&mut config, "models").unwrap().insert(
            "default".into(),
            Value::String("organization/glm-5.3".into()),
        );

        apply_organization_model_config(&mut config, &downloaded).unwrap();
        assert_eq!(
            config["models"]["default"].as_str(),
            Some("organization/glm-5.3")
        );
        downloaded.models.truncate(1);
        apply_organization_model_config(&mut config, &downloaded).unwrap();
        assert_eq!(config["model"].as_table().unwrap().len(), 1);
        assert!(config["models"].get("default").is_none());
    }

    #[test]
    fn organization_cleanup_preserves_personal_entries_and_clears_default() {
        let mut config = Value::Table(Map::new());
        apply_organization_model_config(
            &mut config,
            &OrganizationModelConfig {
                provider: "openai".into(),
                models: vec![OrganizationChatModel {
                    id: "managed-model".into(),
                    context_window: None,
                }],
                base_url: "https://organization.example/v1".into(),
                api_key: "sk-managed".into(),
                lease_until: u64::MAX,
            },
        )
        .unwrap();
        config["model_providers"].as_table_mut().unwrap().insert(
            "personal".into(),
            Value::Table(Map::from_iter([
                (
                    "base_url".into(),
                    Value::String("https://personal.example/v1".into()),
                ),
                ("api_key".into(), Value::String("sk-personal".into())),
            ])),
        );
        config["model"].as_table_mut().unwrap().insert(
            "personal-model".into(),
            Value::Table(Map::from_iter([
                ("model".into(), Value::String("personal-model".into())),
                ("model_provider".into(), Value::String("personal".into())),
            ])),
        );
        config.as_table_mut().unwrap().insert(
            "models".into(),
            Value::Table(Map::from_iter([(
                "default".into(),
                Value::String("organization/managed-model".into()),
            )])),
        );

        assert!(remove_organization_model_config_from(&mut config));
        assert!(config["model_providers"].get("personal").is_some());
        assert!(config["model"].get("personal-model").is_some());
        assert!(config["model_providers"]
            .get(ORGANIZATION_PROVIDER_ID)
            .is_none());
        assert!(config["model"].get("organization/managed-model").is_none());
        assert!(config["models"].get("default").is_none());
    }

    // --- group_legacy_models (lazy migration, display only) ---

    #[test]
    fn group_legacy_merges_same_endpoint_into_one_provider() {
        let mut models = Map::new();
        for (mid, key) in [
            ("gpt-4o", "sk-aaa"),
            ("gpt-4o-mini", "sk-aaa"),
            ("claude-sonnet-4-5", "sk-ant-bbb"),
        ] {
            let mut entry = Map::new();
            let is_anthropic = mid.starts_with("claude");
            entry.insert(
                "base_url".into(),
                Value::String(
                    if is_anthropic {
                        "https://api.anthropic.com/v1"
                    } else {
                        "https://api.openai.com/v1"
                    }
                    .into(),
                ),
            );
            entry.insert(
                "api_backend".into(),
                Value::String(
                    if is_anthropic {
                        "messages"
                    } else {
                        "chat_completions"
                    }
                    .into(),
                ),
            );
            entry.insert("api_key".into(), Value::String(key.into()));
            models.insert(mid.into(), Value::Table(entry));
        }

        let mut taken = std::collections::HashSet::new();
        let (providers, out_models) = group_legacy_models(&models, &mut taken);

        // Two provider groups (openai + anthropic), three models total.
        assert_eq!(providers.len(), 2);
        assert_eq!(out_models.len(), 3);
        // Each model references one of the synthetic providers.
        let pids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
        assert!(pids.contains(&"openai".to_string()));
        assert!(pids.contains(&"anthropic".to_string()));
        // Models grouped under the matching provider.
        for m in &out_models {
            if m.model_id.starts_with("gpt") {
                assert_eq!(m.provider_id, "openai");
            } else {
                assert_eq!(m.provider_id, "anthropic");
            }
        }
        // Disk-like input map is unchanged (display-only grouping).
        assert_eq!(models.len(), 3);
        assert!(models["gpt-4o"].as_table().unwrap().contains_key("api_key"));
    }

    #[test]
    fn group_legacy_keeps_different_credentials_separate() {
        let mut models = Map::new();
        for (model_id, api_key) in [("model-a", "sk-a"), ("model-b", "sk-b")] {
            models.insert(
                model_id.into(),
                Value::Table(Map::from_iter([
                    (
                        "base_url".into(),
                        Value::String("https://gateway.example/v1".into()),
                    ),
                    ("api_key".into(), Value::String(api_key.into())),
                    (
                        "api_backend".into(),
                        Value::String("chat_completions".into()),
                    ),
                ])),
            );
        }

        let mut taken = std::collections::HashSet::new();
        let (providers, grouped_models) = group_legacy_models(&models, &mut taken);
        assert_eq!(providers.len(), 2);
        assert_eq!(grouped_models.len(), 2);
        assert_ne!(grouped_models[0].provider_id, grouped_models[1].provider_id);
    }

    #[test]
    fn legacy_provider_details_keeps_secret_native_for_transparent_migration() {
        let mut config = Value::Table(Map::new());
        config.as_table_mut().unwrap().insert(
            "model".into(),
            Value::Table(Map::from_iter([(
                "legacy-model".into(),
                Value::Table(Map::from_iter([
                    (
                        "base_url".into(),
                        Value::String("https://legacy.example/v1".into()),
                    ),
                    ("api_key".into(), Value::String("sk-legacy".into())),
                    (
                        "api_backend".into(),
                        Value::String("chat_completions".into()),
                    ),
                ])),
            )])),
        );

        let (connection, members) = legacy_provider_details(&config, "custom").unwrap();
        assert_eq!(connection["api_key"].as_str(), Some("sk-legacy"));
        assert_eq!(
            connection["base_url"].as_str(),
            Some("https://legacy.example/v1")
        );
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].model_id, "legacy-model");
    }

    #[test]
    fn group_legacy_skips_migrated_entries() {
        let mut models = Map::new();
        let mut migrated = Map::new();
        migrated.insert("model_provider".into(), Value::String("openai".into()));
        models.insert("gpt-4o".into(), Value::Table(migrated));

        let mut taken = std::collections::HashSet::new();
        let (providers, out_models) = group_legacy_models(&models, &mut taken);
        assert!(providers.is_empty());
        assert!(out_models.is_empty());
    }

    #[test]
    fn group_legacy_dedups_custom_ids() {
        let mut models = Map::new();
        for (mid, url) in [
            ("m1", "https://endpoint-a/v1"),
            ("m2", "https://endpoint-b/v1"),
        ] {
            let mut entry = Map::new();
            entry.insert("base_url".into(), Value::String(url.into()));
            entry.insert(
                "api_backend".into(),
                Value::String("chat_completions".into()),
            );
            entry.insert("api_key".into(), Value::String("k".into()));
            models.insert(mid.into(), Value::Table(entry));
        }
        let mut taken = std::collections::HashSet::new();
        let (providers, _) = group_legacy_models(&models, &mut taken);
        let ids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
        assert!(ids.contains(&"custom".to_string()));
        assert!(ids.contains(&"custom-2".to_string()));
    }

    // --- providers_list round-trip over a synthetic config ---

    #[test]
    fn providers_list_reads_new_format_and_legacy() {
        let mut config = Map::new();

        // New-format provider + referencing model.
        let mut mp = Map::new();
        mp.insert(
            "base_url".into(),
            Value::String("https://api.openai.com/v1".into()),
        );
        mp.insert(
            "api_backend".into(),
            Value::String("chat_completions".into()),
        );
        mp.insert("auth_scheme".into(), Value::String("bearer".into()));
        mp.insert("api_key".into(), Value::String("sk-xxx".into()));
        mp.insert("context_window".into(), Value::Integer(128_000));
        let mut mps = Map::new();
        mps.insert("openai".into(), Value::Table(mp));
        config.insert("model_providers".into(), Value::Table(mps));

        let mut model = Map::new();
        model.insert("model".into(), Value::String("gpt-4o".into()));
        model.insert("model_provider".into(), Value::String("openai".into()));
        model.insert("name".into(), Value::String("GPT-4o".into()));
        let mut mdls = Map::new();
        mdls.insert("gpt-4o".into(), Value::Table(model));

        // Legacy per-model entry (no model_provider).
        let mut legacy = Map::new();
        legacy.insert(
            "base_url".into(),
            Value::String("https://api.anthropic.com/v1".into()),
        );
        legacy.insert("api_backend".into(), Value::String("messages".into()));
        legacy.insert("api_key".into(), Value::String("sk-ant".into()));
        mdls.insert("claude-sonnet-4-5".into(), Value::Table(legacy));

        config.insert("model".into(), Value::Table(mdls));

        let v = Value::Table(config);
        // Reconstruct a ProviderListModel the same way providers_list does.
        let mut providers = Vec::new();
        let mut models = Vec::new();
        let mut taken = std::collections::HashSet::new();
        let root = v.as_table().unwrap();
        if let Some(mps) = root.get("model_providers").and_then(Value::as_table) {
            for (id, t) in mps {
                if let Some(tbl) = t.as_table() {
                    taken.insert(id.clone());
                    providers.push(provider_from_table(id, tbl));
                }
            }
        }
        if let Some(mdls) = root.get("model").and_then(Value::as_table) {
            for (mid, t) in mdls {
                let Some(tbl) = t.as_table() else { continue };
                if let Some(pid) = tbl.get("model_provider").and_then(Value::as_str) {
                    models.push(ModelEntry {
                        model_id: mid.clone(),
                        provider_id: pid.to_string(),
                        name: tbl.get("name").and_then(Value::as_str).map(String::from),
                        context_window: tbl
                            .get("context_window")
                            .and_then(Value::as_integer)
                            .map(|n| n as u64),
                        ..Default::default()
                    });
                }
            }
            let (mut sp, mut sm) = group_legacy_models(mdls, &mut taken);
            providers.append(&mut sp);
            models.append(&mut sm);
        }

        // One real provider (openai, with context_window) + one legacy group (anthropic).
        assert_eq!(providers.len(), 2);
        let openai = providers.iter().find(|p| p.id == "openai").unwrap();
        assert_eq!(openai.context_window, Some(128_000));
        assert_eq!(openai.api_key.as_deref(), Some("••••"));
        // gpt-4o references openai; claude-sonnet-4-5 references the legacy group.
        assert_eq!(models.len(), 2);
        let gpt = models.iter().find(|m| m.model_id == "gpt-4o").unwrap();
        assert_eq!(gpt.provider_id, "openai");
        assert_eq!(gpt.name.as_deref(), Some("GPT-4o"));
        let claude = models
            .iter()
            .find(|m| m.model_id == "claude-sonnet-4-5")
            .unwrap();
        assert_eq!(claude.provider_id, "anthropic");
    }

    // --- resolve_field ---

    #[test]
    fn resolve_field_explicit_wins() {
        let result = resolve_field(
            &Some("https://custom.api".into()),
            Some(&Value::String("https://old.api".into())),
            Some("https://preset.api"),
            "base_url",
            false,
        );
        assert_eq!(result.unwrap(), "https://custom.api");
    }

    #[test]
    fn resolve_field_preset_fallback() {
        let result = resolve_field(&None, None, Some("https://preset.api"), "base_url", false);
        assert_eq!(result.unwrap(), "https://preset.api");
    }

    #[test]
    fn resolve_field_custom_missing_errors() {
        let result = resolve_field(&None, None, None, "base_url", true);
        assert!(result.is_err());
    }

    // --- validate helpers ---

    #[test]
    fn validate_backend_and_scheme() {
        assert!(validate_api_backend("chat_completions").is_ok());
        assert!(validate_api_backend("graphql").is_err());
        assert!(validate_auth_scheme("bearer").is_ok());
        assert!(validate_auth_scheme("basic").is_err());
    }

    #[test]
    fn provider_urls_require_https_or_explicit_loopback_development_mode() {
        assert!(
            validate_provider_base_url_with_policy("https://api.example.com/v1", false).is_ok()
        );
        assert!(validate_provider_base_url_with_policy("http://api.example.com/v1", true).is_err());
        assert!(
            validate_provider_base_url_with_policy("http://example.com/:60100/v1", false)
                .unwrap_err()
                .contains("端口号写在路径里")
        );
        assert!(
            validate_provider_base_url_with_policy("http://127.0.0.1:11434/v1", false).is_err()
        );
        assert!(validate_provider_base_url_with_policy("http://127.0.0.1:11434/v1", true).is_ok());
        assert!(validate_provider_base_url_with_policy("http://localhost:11434/v1", true).is_ok());
        assert!(validate_provider_base_url_with_policy("http://[::1]:11434/v1", true).is_ok());
        assert!(validate_provider_base_url_with_policy("http://127.0.0.2:11434/v1", true).is_err());
        assert!(
            validate_provider_base_url_with_policy("https://user:pass@api.example.com", false)
                .is_err()
        );
    }

    #[test]
    fn preset_known_kinds() {
        assert!(preset("anthropic").is_some());
        assert!(preset("custom").is_none());
    }

    #[test]
    fn openai_preset_is_a_responses_model_provider() {
        let provider = preset("openai").expect("OpenAI has a built-in preset");
        assert_eq!(provider.base_url, Some("https://api.openai.com/v1"));
        assert_eq!(provider.api_backend, "responses");
        assert_eq!(provider.auth_scheme, "bearer");
    }

    #[test]
    fn preset_custom_anthropic_has_protocol_but_no_base_url() {
        // custom_anthropic locks protocol/auth to the Anthropic wire shape but
        // has no base_url preset (user must supply the endpoint).
        let p = preset("custom_anthropic").expect("custom_anthropic has a preset");
        assert_eq!(p.base_url, None);
        assert_eq!(p.api_backend, "messages");
        assert_eq!(p.auth_scheme, "x_api_key");
    }

    #[test]
    fn provider_to_table_custom_anthropic_requires_base_url() {
        // No base_url supplied and none in the preset → hard error.
        let p = ModelProviderEntry {
            id: "custom_anthropic".into(),
            provider_kind: "custom_anthropic".into(),
            label: None,
            api_key: Some("sk-ant-test".into()),
            base_url: None,
            api_backend: None,
            auth_scheme: None,
            context_window: None,
            ..Default::default()
        };
        assert!(provider_to_table(&p, None).is_err());
    }

    #[test]
    fn provider_to_table_custom_anthropic_with_base_url_uses_anthropic_protocol() {
        let p = ModelProviderEntry {
            id: "custom_anthropic".into(),
            provider_kind: "custom_anthropic".into(),
            label: None,
            api_key: Some("sk-ant-test".into()),
            base_url: Some("https://my-anthropic-proxy/v1".into()),
            api_backend: None, // should fall back to preset "messages"
            auth_scheme: None, // should fall back to preset "x_api_key"
            context_window: None,
            ..Default::default()
        };
        let table = provider_to_table(&p, None).unwrap();
        let t = table.as_table().unwrap();
        assert_eq!(
            t["base_url"].as_str().unwrap(),
            "https://my-anthropic-proxy/v1"
        );
        assert_eq!(t["api_backend"].as_str().unwrap(), "messages");
        assert_eq!(t["auth_scheme"].as_str().unwrap(), "x_api_key");
        assert_eq!(t["api_key"].as_str().unwrap(), "sk-ant-test");
    }

    #[test]
    fn inference_endpoint_uses_protocol_path_without_duplication() {
        assert_eq!(
            inference_endpoint("https://api.example.com/v1", "chat_completions").unwrap(),
            "https://api.example.com/v1/chat/completions"
        );
        assert_eq!(
            inference_endpoint(
                "https://api.example.com/v1/chat/completions/",
                "chat_completions"
            )
            .unwrap(),
            "https://api.example.com/v1/chat/completions"
        );
        assert_eq!(
            inference_endpoint("https://api.example.com/v1", "responses").unwrap(),
            "https://api.example.com/v1/responses"
        );
        assert_eq!(
            inference_endpoint("https://api.example.com/v1", "messages").unwrap(),
            "https://api.example.com/v1/messages"
        );
        assert!(inference_endpoint("https://api.example.com/v1", "graphql").is_err());
    }
}
