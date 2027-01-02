//! Personal assistant state. The Runtime owns transcripts and executes turns;
//! this module owns the channel scope, preferences and assistant operations.
mod chat_history;
mod handoff;
mod legacy_chat;
pub(crate) mod product;
mod project_dispatch;
mod project_query;

pub(crate) use handoff::{register_inputs, verify_handoff_inputs};
pub(crate) use project_dispatch::project_permission_label;

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener, Manager};
use uuid::Uuid;

use crate::{
    harness::{commands, state::HarnessState},
    session_workspace::{is_missing_directory, ManagedWorkspace},
    sessions::SessionSummary,
    shell_fs::FilesystemAccess,
};

pub(crate) const BACKUP_ENTRY: &str = "assistant.json";
const MAX_STATE_BYTES: u64 = 1024 * 1024;
const MAX_ACTIVITY: usize = 200;
static STATE_LOCK: Mutex<()> = Mutex::new(());
static RUNNING: OnceLock<Mutex<std::collections::HashMap<String, LivePrompts>>> = OnceLock::new();
// Serialize badge writes without holding the actor's promotion lock during disk I/O.
static STATUS_WRITES: Mutex<()> = Mutex::new(());
static SEND_LOCKS: OnceLock<
    Mutex<std::collections::HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
> = OnceLock::new();
static OPEN_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
// MCP discovery can run before agent_new_session returns. The serialized
// opener reserves the specific native session ID during that interval.
static OPENING: Mutex<Option<String>> = Mutex::new(None);

struct Opening;
impl Drop for Opening {
    fn drop(&mut self) {
        *OPENING.lock().unwrap() = None;
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Preferences {
    pub name: String,
    pub nickname: String,
    pub style: ReplyStyle,
    pub instructions: String,
    pub proactive: ProactiveMode,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReplyStyle {
    #[default]
    Default,
    Concise,
    Detailed,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProactiveMode {
    #[default]
    On,
    Followed,
    Off,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", deny_unknown_fields)]
enum PreferenceRequest {
    Read,
    Update {
        name: Option<String>,
        nickname: Option<String>,
        style: Option<ReplyStyle>,
        instructions: Option<String>,
        proactive: Option<ProactiveMode>,
    },
    AppendInstruction {
        instruction: String,
    },
    RemoveInstruction {
        instruction: String,
    },
    Reset,
}

impl From<Preferences> for PreferenceRequest {
    fn from(preferences: Preferences) -> Self {
        Self::Update {
            name: Some(preferences.name),
            nickname: Some(preferences.nickname),
            style: Some(preferences.style),
            instructions: Some(preferences.instructions),
            proactive: Some(preferences.proactive),
        }
    }
}

impl PreferenceRequest {
    fn apply_checked(
        self,
        current: Preferences,
        expected: Option<&Preferences>,
    ) -> Result<Preferences, String> {
        if expected.is_some_and(|previous| previous != &current) {
            return Err("助手偏好已更新，请重新打开编辑窗口后再保存".into());
        }
        self.apply(current)
    }

    fn apply(self, mut current: Preferences) -> Result<Preferences, String> {
        match self {
            Self::Read => return Ok(current),
            Self::Reset => return Ok(Preferences::default()),
            Self::AppendInstruction { instruction } => {
                let instruction = preference_text(&instruction, 4000, false)?;
                if instruction.is_empty() {
                    return Err("请输入要保存的长期指令".into());
                }
                if !current
                    .instructions
                    .lines()
                    .any(|line| line.trim() == instruction)
                {
                    let combined = if current.instructions.is_empty() {
                        instruction
                    } else {
                        format!("{}\n{instruction}", current.instructions)
                    };
                    current.instructions = preference_text(&combined, 4000, true)?;
                }
            }
            Self::RemoveInstruction { instruction } => {
                let instruction = preference_text(&instruction, 4000, false)?;
                if instruction.is_empty()
                    || !current
                        .instructions
                        .lines()
                        .any(|line| line.trim() == instruction)
                {
                    return Err("未找到这条长期指令，请先查看当前指令".into());
                }
                current.instructions = current
                    .instructions
                    .lines()
                    .filter(|line| line.trim() != instruction)
                    .collect::<Vec<_>>()
                    .join("\n");
            }
            Self::Update {
                name,
                nickname,
                style,
                instructions,
                proactive,
            } => {
                if let Some(name) = name {
                    current.name = preference_text(&name, 40, false)?;
                }
                if let Some(nickname) = nickname {
                    current.nickname = preference_text(&nickname, 40, false)?;
                }
                if let Some(style) = style {
                    current.style = style;
                }
                if let Some(instructions) = instructions {
                    current.instructions = preference_text(&instructions, 4000, true)?;
                }
                if let Some(proactive) = proactive {
                    current.proactive = proactive;
                }
            }
        }
        Ok(current)
    }
}

fn preference_text(text: &str, limit: usize, multiline: bool) -> Result<String, String> {
    let text = text.trim();
    if text.chars().count() > limit
        || text.chars().any(|character| {
            character.is_control() && !(multiline && matches!(character, '\n' | '\r' | '\t'))
        })
    {
        return Err(format!("偏好内容无效或超过 {limit} 个字符"));
    }
    Ok(text.into())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    audience: String,
    cwd: String,
    session_id: Option<String>,
    #[serde(default)]
    shared_project_sources: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    catalog_sources: Vec<crate::org::ProjectSessionBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    library_account: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Activity {
    pub(crate) title: String,
    pub(crate) status: String,
    pub(crate) session_id: Option<String>,
    pub(crate) at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Watch {
    id: String,
    session_id: String,
    audience: String,
    recurring: bool,
    last_prompt_id: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileWatch {
    id: String,
    audience: String,
    session_id: String,
    relative_path: String,
    digest: String,
    text_excerpt: String,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Store {
    preferences: Preferences,
    conversations: Vec<Conversation>,
    activity: Vec<Activity>,
    watches: Vec<Watch>,
    file_watches: Vec<FileWatch>,
    files: Vec<OwnedFile>,
    actions: Vec<Proposal>,
    // The persisted queue is bounded by MAX_STATE_BYTES together with the
    // watch cursors. Limit delivery per tick, never discard at admission.
    notices: Vec<Notice>,
    chat_updates: Vec<ChatUpdate>,
    ignored_discoveries: Vec<(String, String)>,
    discovery_receipts: Vec<DiscoveryReceipt>,
    schedules: Vec<DigestSchedule>,
    memories: Vec<Memory>,
}

fn store_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join(BACKUP_ENTRY)
}

fn read_store() -> Result<Store, String> {
    read_at(&store_path())
}

const ACCOUNT_NOTICE: &str = "echo-account";

pub(crate) fn adopt_bound_account_state(audience: &str) -> Result<(), String> {
    let store = read_store()?;
    if !store
        .memories
        .iter()
        .any(|entry| entry.audience == audience)
        && !store.watches.iter().any(|entry| entry.audience == audience)
        && !store
            .file_watches
            .iter()
            .any(|entry| entry.audience == audience)
        && !store
            .schedules
            .iter()
            .any(|entry| entry.audience == audience)
        && !store
            .ignored_discoveries
            .iter()
            .any(|(owner, _)| owner == audience)
    {
        return Ok(());
    }
    update(|store| {
        merge_bound_account_state(store, audience);
        Ok(())
    })
}

fn merge_bound_account_state(store: &mut Store, audience: &str) {
    fn merge<T, K: std::hash::Hash + Eq>(
        entries: &mut Vec<T>,
        audience: &str,
        owner: impl Fn(&mut T) -> &mut String,
        key: impl Fn(&T) -> K,
    ) {
        let mut seen = HashSet::new();
        entries.reverse();
        entries.retain_mut(|entry| {
            let origin = owner(entry);
            if origin == audience {
                *origin = "local".into();
            }
            origin != "local" || seen.insert(key(entry))
        });
        entries.reverse();
    }
    merge(
        &mut store.memories,
        audience,
        |entry| &mut entry.audience,
        |entry| entry.key.clone(),
    );
    merge(
        &mut store.watches,
        audience,
        |entry| &mut entry.audience,
        |entry| entry.session_id.clone(),
    );
    merge(
        &mut store.file_watches,
        audience,
        |entry| &mut entry.audience,
        |entry| (entry.session_id.clone(), entry.relative_path.clone()),
    );
    for schedule in &mut store.schedules {
        if schedule.audience == audience {
            schedule.audience = "local".into();
        }
    }
    let mut days: HashMap<String, Option<String>> = HashMap::new();
    store.schedules.retain_mut(|schedule| {
        if schedule.audience != "local" {
            return true;
        }
        if let Some(day) = days.get_mut(&schedule.time) {
            if schedule.last_day.as_ref() > day.as_ref() {
                *day = schedule.last_day.clone();
            }
            false
        } else {
            days.insert(schedule.time.clone(), schedule.last_day.clone());
            true
        }
    });
    for schedule in store
        .schedules
        .iter_mut()
        .filter(|entry| entry.audience == "local")
    {
        schedule.last_day = days.remove(&schedule.time).flatten();
    }
    merge(
        &mut store.ignored_discoveries,
        audience,
        |entry| &mut entry.0,
        |entry| entry.1.clone(),
    );
}

fn read_at(path: &Path) -> Result<Store, String> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Store::default()),
        Err(error) => Err(error.to_string()),
        Ok(_) => {
            let data = crate::shell_fs::read_regular_file_bounded(path, MAX_STATE_BYTES)?;
            serde_json::from_slice(&data).map_err(|error| format!("助理设置无法读取：{error}"))
        }
    }
}

pub(crate) fn portable_preferences(path: &Path) -> Result<Vec<u8>, String> {
    let source = read_at(path)?;
    serde_json::to_vec(&Store {
        preferences: source.preferences,
        memories: source
            .memories
            .into_iter()
            .filter(|item| item.audience == "local")
            .collect(),
        ..Store::default()
    })
    .map_err(|error| error.to_string())
}

pub(crate) fn prepare_restore(staged: &Path, current: &Path) -> Result<(), String> {
    let imported = read_at(staged)?;
    let mut result = read_at(current).unwrap_or_default();
    result.preferences = imported.preferences;
    result.memories.retain(|item| item.audience != "local");
    result.memories.extend(
        imported
            .memories
            .into_iter()
            .filter(|item| item.audience == "local"),
    );
    let data = serde_json::to_vec(&result).map_err(|error| error.to_string())?;
    if data.len() as u64 > MAX_STATE_BYTES {
        return Err("助理偏好恢复超过本机存储上限".into());
    }
    crate::paths::write_private_file(staged, &data)
}

fn update<T>(change: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
    let _guard = STATE_LOCK.lock().map_err(|_| "助理设置暂不可用")?;
    let mut store = read_store()?;
    let result = change(&mut store)?;
    let bytes = serde_json::to_vec(&store).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err("助理记录已达上限".into());
    }
    crate::paths::write_private_file(&store_path(), &bytes)?;
    Ok(result)
}

pub(crate) fn is_workspace(cwd: &Path) -> bool {
    let Some(parent) = cwd
        .parent()
        .filter(|parent| parent.file_name().is_some_and(|name| name == "Assistant"))
    else {
        return false;
    };
    crate::paths::default_workspace_dir()
        .ok()
        .and_then(|base| base.canonicalize().ok())
        .is_some_and(|base| parent == base.join("Assistant"))
}

pub(crate) fn is_assistant_session(session_id: &str) -> bool {
    read_store().is_ok_and(|store| {
        store
            .conversations
            .iter()
            .any(|entry| entry.session_id.as_deref() == Some(session_id))
    })
}

fn matches_tool_scope(
    scope: &Conversation,
    session_id: &str,
    cwd: &Path,
    opening: Option<&str>,
) -> bool {
    scope.audience == "local"
        && scope.session_id.as_deref().or(opening) == Some(session_id)
        && Path::new(&scope.cwd) == cwd
}

pub(crate) fn tool_scope(session_id: &str, cwd: &Path) -> bool {
    is_workspace(cwd)
        && read_store().is_ok_and(|store| {
            active_conversation(&store).is_some_and(|scope| {
                matches_tool_scope(scope, session_id, cwd, OPENING.lock().unwrap().as_deref())
            })
        })
}

pub(crate) fn is_current_conversation(session_id: &str) -> bool {
    current_session("local").is_ok_and(|id| id.as_deref() == Some(session_id))
}

fn conversation(session_id: &str) -> Result<Option<Conversation>, String> {
    Ok(read_store()?
        .conversations
        .into_iter()
        .find(|entry| entry.session_id.as_deref() == Some(session_id)))
}

pub(crate) fn audience_allows_session(session_id: &str, audience: &str) -> bool {
    current_session(audience).is_ok_and(|id| id.as_deref() == Some(session_id))
}

pub(crate) fn owns_previous_weixin_session(session_id: &str, audience: &str) -> bool {
    audience != "local"
        && conversation(session_id)
            .is_ok_and(|scope| scope.is_some_and(|scope| scope.audience == audience))
}

fn check_clock(value: &str) -> bool {
    value.is_empty()
        || (value.len() == 5 && chrono::NaiveTime::parse_from_str(value, "%H:%M").is_ok())
}

#[tauri::command]
pub(crate) fn assistant_preferences() -> Result<Preferences, String> {
    Ok(read_store()?.preferences)
}

#[tauri::command]
pub(crate) fn assistant_save_preferences(
    app: AppHandle,
    preferences: Preferences,
    expected: Preferences,
) -> Result<Preferences, String> {
    update_preferences(&app, preferences.into(), Some(&expected))
}

fn update_preferences(
    app: &AppHandle,
    request: PreferenceRequest,
    expected: Option<&Preferences>,
) -> Result<Preferences, String> {
    if matches!(&request, PreferenceRequest::Read) {
        return assistant_preferences();
    }
    let (preferences, cancelled) = update(|store| {
        store.preferences = request.apply_checked(store.preferences.clone(), expected)?;
        let mode = store.preferences.proactive;
        let cancelled = cancel_updates(store, |entry| {
            mode == ProactiveMode::Off
                || (mode == ProactiveMode::Followed && entry.related_session.is_some())
        });
        store.notices.retain(|entry| {
            mode != ProactiveMode::Off
                && (mode != ProactiveMode::Followed || entry.related_session.is_none())
        });
        Ok((store.preferences.clone(), cancelled))
    })?;
    settle_cancelled_updates(app, &cancelled);
    let _ = app.emit("assistant://preferences", &preferences);
    Ok(preferences)
}

#[tauri::command]
pub(crate) fn assistant_activity() -> Result<Vec<Activity>, String> {
    Ok(read_store()?.activity.into_iter().rev().collect())
}

pub(crate) fn record(
    title: String,
    status: &str,
    session_id: Option<String>,
) -> Result<(), String> {
    update(|store| {
        if store.activity.len() >= MAX_ACTIVITY {
            store.activity.remove(0);
        }
        store.activity.push(Activity {
            title: title.chars().take(256).collect(),
            status: status.into(),
            session_id,
            at: chrono::Utc::now().to_rfc3339(),
        });
        Ok(())
    })
}

pub(crate) fn current_session(audience: &str) -> Result<Option<String>, String> {
    if audience != "local" && crate::weixin::assistant_audience()?.as_deref() != Some(audience) {
        return Ok(None);
    }
    Ok(active_conversation(&read_store()?).and_then(|entry| entry.session_id.clone()))
}

fn active_conversation(store: &Store) -> Option<&Conversation> {
    store
        .conversations
        .iter()
        .find(|entry| entry.audience == "local")
}

pub(crate) fn catalog_assistant_session_ids() -> HashSet<String> {
    let Ok(store) = read_store() else {
        return HashSet::new();
    };
    store
        .conversations
        .into_iter()
        .filter_map(|entry| entry.session_id)
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantSessionView {
    #[serde(flatten)]
    session: SessionSummary,
    #[serde(flatten)]
    scope: AssistantSessionScope,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantSessionScope {
    history_only: bool,
    weixin_connected: bool,
}

#[tauri::command]
pub(crate) async fn assistant_session_scope(
    session_id: String,
) -> Result<Option<AssistantSessionScope>, String> {
    let Some(summary) = crate::sessions::find_session_summary(&session_id)? else {
        return Ok(None);
    };
    if !is_workspace(Path::new(&summary.cwd)) {
        return Ok(None);
    }
    let connected = crate::weixin::assistant_audience().ok().flatten();
    Ok(Some(AssistantSessionScope {
        history_only: !is_current_conversation(&session_id),
        weixin_connected: connected.is_some(),
    }))
}

#[tauri::command]
pub(crate) async fn assistant_open(app: AppHandle) -> Result<AssistantSessionView, String> {
    let session = open(&app).await?;
    Ok(AssistantSessionView {
        session,
        scope: AssistantSessionScope {
            history_only: false,
            weixin_connected: crate::weixin::assistant_audience().ok().flatten().is_some(),
        },
    })
}

fn recover_pending_workspace(
    entry: &Conversation,
    access: &FilesystemAccess,
) -> Result<(), String> {
    let cwd = Path::new(&entry.cwd);
    if entry.session_id.is_none() && is_missing_directory(cwd) {
        if let Some(workspace) = ManagedWorkspace::for_pending_assistant(cwd) {
            workspace.recreate(access)?;
        }
    }
    Ok(())
}

pub(crate) async fn open(app: &AppHandle) -> Result<SessionSummary, String> {
    let _open = OPEN_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if let Ok(Some(audience)) = crate::weixin::assistant_audience() {
        adopt_bound_account_state(&audience)?;
    }
    // Keep the desktop session stable across binding changes. The earlier
    // conversations still provide their original transcripts to the timeline.
    let pending = loop {
        let entry = active_conversation(&read_store()?).cloned();
        let Some(scope) = entry else { break None };
        let Some(session) = scope.session_id.as_deref() else {
            break Some(scope);
        };
        let summary = crate::sessions::find_session_summary(session)?
            .filter(|summary| !summary.hidden && summary.archived != Some(true));
        let history_allowed = history_access_current(app, &scope).await;
        if let Some(summary) = summary {
            if history_allowed {
                return Ok(summary);
            }
            if has_live_prompt(session) {
                return Err("Echo 正在结束上一轮，请稍后重试".into());
            }
        }
        update(|store| {
            if let Some(previous) = store.conversations.iter_mut().find(|item| {
                item.audience == "local" && item.session_id.as_deref() == Some(session)
            }) {
                previous.audience = if history_allowed {
                    format!("retired-local:{session}")
                } else {
                    format!("retired-restricted:{session}")
                };
            }
            Ok(())
        })?;
    };
    let cwd = if let Some(entry) = pending {
        recover_pending_workspace(&entry, &app.state::<FilesystemAccess>())?;
        entry.cwd
    } else {
        let base = crate::paths::default_workspace_dir()?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        let parent = base.join("Assistant");
        std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
        if parent.canonicalize().map_err(|e| e.to_string())? != parent {
            return Err("助理目录不能指向其他位置".into());
        }
        let path = parent.join(Uuid::now_v7().to_string());
        std::fs::create_dir(&path).map_err(|e| e.to_string())?;
        let cwd = path.to_string_lossy().into_owned();
        update(|store| {
            store.conversations.push(Conversation {
                audience: "local".into(),
                cwd: cwd.clone(),
                session_id: None,
                shared_project_sources: Vec::new(),
                catalog_sources: Vec::new(),
                library_account: None,
            });
            Ok(())
        })?;
        cwd
    };
    crate::weixin::ensure_runtime(app).await?;
    let state = app.state::<HarnessState>();
    let model = commands::assistant_default_model_id(app, &state).await?;
    let _opening = Opening;
    let id = commands::agent_new_session_with_reservation(
        app.clone(),
        state,
        cwd.clone(),
        Some(model),
        Some("ask".into()),
        None,
        None,
        None,
        Some(format!("assistant:{cwd}")),
        |session_id| {
            *OPENING.lock().unwrap() = Some(session_id.into());
            Ok(())
        },
    )
    .await?;
    update(|store| {
        let entry = store
            .conversations
            .iter_mut()
            .find(|entry| entry.cwd == cwd && entry.audience == "local")
            .ok_or("助理会话已变化")?;
        entry.session_id = Some(id.clone());
        Ok(())
    })?;
    commands::agent_rename_session(
        app.state::<HarnessState>(),
        id.clone(),
        "Echo".into(),
        Some(cwd),
    )
    .await?;
    crate::sessions::find_session_summary(&id)?.ok_or_else(|| "助理会话尚未保存，请重新打开".into())
}

pub(crate) async fn prompt_context(
    app: &AppHandle,
    session_id: &str,
    audience: Option<&str>,
) -> Result<Value, String> {
    let preferences = assistant_preferences()?;
    let style = match preferences.style {
        ReplyStyle::Default => "默认",
        ReplyStyle::Concise => "简洁，先给结论",
        ReplyStyle::Detailed => "详细，提供必要背景",
    };
    let updates = conversation_chat_updates(session_id, read_store()?.chat_updates, 6, false)?;
    let recent_updates: Vec<_> = readable_updates(app, updates).await
        .into_iter().rev()
        .take(6)
        .map(|mut entry| {
            for source in entry.source_session.iter().chain(&entry.related_session) {
                if crate::org::project_binding(source)?.is_some() {
                    remember_project_source(session_id, source)?;
                }
            }
            if let (Some(audience), Some(source)) = (audience, &entry.source_session) {
                if entry.id.starts_with("file-")
                    && !crate::weixin::assistant_authorization(audience)
                        .is_ok_and(|auth| auth.check_session(app, source).is_ok())
                {
                    entry.body = "你关注的任务有更新。".into();
                }
            }
            Ok(json!({"message": entry.body, "sourceTask": entry.source_session, "relatedTask": entry.related_session, "at": entry.at}))
        })
        .collect::<Result<_, String>>()?;
    Ok(json!({
        "recentProactiveMessages": recent_updates,
        "name": if preferences.name.is_empty() { "Echo" } else { &preferences.name },
        "nickname": if preferences.nickname.is_empty() { "你" } else { &preferences.nickname },
        "style": style,
        "instructions": preferences.instructions,
        "proactive": preferences.proactive,
        "rememberedPreferences": memory_values()?,
    }))
}

fn previous_conversations(store: &Store, session_id: &str) -> Vec<Conversation> {
    if active_conversation(store).and_then(|entry| entry.session_id.as_deref()) != Some(session_id)
    {
        return Vec::new();
    }
    store
        .conversations
        .iter()
        .filter(|entry| {
            entry
                .session_id
                .as_deref()
                .is_some_and(|id| id != session_id)
        })
        .cloned()
        .collect()
}

#[tauri::command]
pub(crate) async fn assistant_legacy_messages(
    app: AppHandle,
    session_id: String,
) -> Result<Vec<legacy_chat::Message>, String> {
    let sources = accessible_legacy_conversations(&app, &session_id, None).await?;
    tauri::async_runtime::spawn_blocking(move || legacy_chat::load(sources))
        .await
        .map_err(|error| error.to_string())?
}

pub(crate) async fn legacy_prompt_context(
    app: &AppHandle,
    session_id: &str,
    audience: Option<&str>,
) -> Result<Option<String>, String> {
    let sources = accessible_legacy_conversations(app, session_id, audience).await?;
    for account in sources
        .iter()
        .filter_map(|source| source.library_account.as_deref())
    {
        remember_library_account(session_id, account)?;
    }
    let task_sources = sources
        .iter()
        .flat_map(|entry| entry.shared_project_sources.iter());
    for source in task_sources {
        remember_project_source(session_id, source)?;
    }
    let catalog_sources: Vec<_> = sources
        .iter()
        .flat_map(|entry| entry.catalog_sources.clone())
        .collect();
    if !catalog_sources.is_empty() {
        save_catalog_sources(session_id, catalog_sources)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        legacy_chat::load(sources).map(|messages| legacy_chat::model_context(&messages))
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn accessible_legacy_conversations(
    app: &AppHandle,
    session_id: &str,
    audience: Option<&str>,
) -> Result<Vec<Conversation>, String> {
    let mut result = Vec::new();
    for entry in previous_conversations(&read_store()?, session_id) {
        let allowed = audience.is_none_or(|audience| {
            entry.audience == audience || entry.audience.starts_with("retired-local:")
        });
        if allowed
            && !entry.audience.starts_with("retired-restricted:")
            && history_access_current(app, &entry).await
        {
            result.push(entry);
        }
    }
    Ok(result)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeliveryFile {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) sha256: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnedFile {
    session_id: String,
    delivery: DeliveryFile,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileView {
    id: String,
    name: String,
    path: String,
    size: u64,
}

fn file_id(file: &DeliveryFile) -> String {
    use sha2::{Digest, Sha256};
    let value = (&file.path, &file.sha256);
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&value).expect("file identity serializable"))
    )
}

fn collect_files(app: &AppHandle, session_id: &str) -> Result<Vec<OwnedFile>, String> {
    let state = app.state::<HarnessState>();
    commands::trusted_session_history_cwd(&state, session_id, None)?;
    let mut owned = read_store()?
        .files
        .into_iter()
        .filter(|entry| entry.session_id == session_id)
        .collect::<Vec<_>>();
    for entry in crate::session_artifacts::session_exports_list(state, session_id.to_owned())? {
        let path = entry.receipt.path;
        let Some(name) = Path::new(&path)
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
        else {
            continue;
        };
        owned.push(OwnedFile {
            session_id: session_id.into(),
            delivery: DeliveryFile {
                path,
                name,
                sha256: Some(entry.receipt.sha256),
            },
            size: entry.receipt.byte_size,
        });
    }
    let mut seen = std::collections::HashSet::new();
    owned.retain(|entry| seen.insert(file_id(&entry.delivery)));
    Ok(owned)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum WeixinFileRequest<'a> {
    Any,
    Formats(&'static [&'static str]),
    Name(&'a str),
    Code(&'a str),
}

const FILE_CHOICE_CODE_LEN: usize = 12;

impl<'a> WeixinFileRequest<'a> {
    pub(crate) fn parse(text: &'a str) -> Option<Self> {
        let text = text.trim().trim_end_matches(['。', '！', '!', '？', '?']);
        let text = text.strip_prefix("请").unwrap_or(text).trim_start();
        let text = text.strip_prefix("帮我").unwrap_or(text).trim_start();
        let text = text.strip_prefix("把").unwrap_or(text).trim_start();
        let target = ["发给我一下", "发我一下", "发给我", "发我"]
            .into_iter()
            .find_map(|verb| text.strip_suffix(verb))
            .or_else(|| {
                ["发给我", "发我", "给我发一下", "给我发"]
                    .into_iter()
                    .find_map(|verb| text.strip_prefix(verb))
            })?
            .trim();
        if let Some(code) = target.strip_prefix('#') {
            return (code.len() == FILE_CHOICE_CODE_LEN
                && code.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .then_some(Self::Code(code));
        }
        let target = [
            "刚刚做的",
            "刚才做的",
            "刚做的",
            "刚生成的",
            "刚导出的",
            "刚才的",
            "刚刚的",
            "刚才那个",
            "这个",
            "那个",
            "这份",
            "那份",
        ]
        .into_iter()
        .find_map(|prefix| target.strip_prefix(prefix))
        .unwrap_or(target)
        .trim();
        let quoted = target
            .strip_prefix('《')
            .and_then(|name| name.strip_suffix('》'));
        if let Some(name) = quoted {
            return Self::is_filename(name).then_some(Self::Name(name));
        }
        match target.to_ascii_lowercase().as_str() {
            "" | "文件" | "附件" | "成果" => Some(Self::Any),
            "ppt" | "演示文稿" | "幻灯片" => Some(Self::Formats(&["pptx", "ppt"])),
            "word" | "word文档" | "word 文档" => Some(Self::Formats(&["docx", "doc"])),
            "excel" | "excel表格" | "excel 表格" => Some(Self::Formats(&["xlsx", "xls"])),
            "表格" => Some(Self::Formats(&["xlsx", "xls", "csv", "ods"])),
            "pdf" | "pdf文档" | "pdf 文档" | "pdf文件" | "pdf 文件" => {
                Some(Self::Formats(&["pdf"]))
            }
            "文档" => Some(Self::Formats(&[
                "docx", "doc", "pdf", "odt", "rtf", "txt", "md",
            ])),
            "图片" => Some(Self::Formats(&[
                "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tiff",
            ])),
            "音频" => Some(Self::Formats(&["wav", "mp3", "m4a", "ogg", "flac", "aac"])),
            "pptx" => Some(Self::Formats(&["pptx"])),
            "docx" => Some(Self::Formats(&["docx"])),
            "doc" => Some(Self::Formats(&["doc"])),
            "xlsx" => Some(Self::Formats(&["xlsx"])),
            "xls" => Some(Self::Formats(&["xls"])),
            "csv" => Some(Self::Formats(&["csv"])),
            "markdown" | "md" | "markdown文件" | "markdown 文件" => {
                Some(Self::Formats(&["md"]))
            }
            "txt" | "纯文本" | "文本文件" => Some(Self::Formats(&["txt"])),
            "json" | "json文件" | "json 文件" => Some(Self::Formats(&["json"])),
            _ if Self::is_filename(target)
                && Path::new(target)
                    .extension()
                    .is_some_and(|ext| !ext.is_empty()) =>
            {
                Some(Self::Name(target))
            }
            _ => None,
        }
    }

    fn is_filename(name: &str) -> bool {
        !name.trim().is_empty()
            && name.len() <= 255
            && !matches!(name, "." | "..")
            && !name.contains(['/', '\\'])
            && !name.chars().any(char::is_control)
    }

    fn matches(&self, file: &DeliveryFile) -> bool {
        match self {
            Self::Any => true,
            Self::Formats(extensions) => Path::new(&file.name)
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    extensions
                        .iter()
                        .any(|candidate| ext.eq_ignore_ascii_case(candidate))
                }),
            Self::Name(name) => file.name.eq_ignore_ascii_case(name),
            Self::Code(code) => file_id(file)[..FILE_CHOICE_CODE_LEN].eq_ignore_ascii_case(code),
        }
    }
}

fn select_weixin_file<'a>(
    files: &'a [OwnedFile],
    request: &WeixinFileRequest<'_>,
    workspace: &Path,
) -> Result<&'a DeliveryFile, String> {
    let matches = files
        .iter()
        .map(|file| &file.delivery)
        .filter(|file| request.matches(file))
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Err("当前会话里没有找到可发送的对应文件。".into()),
        [only] => Ok(only),
        multiple => {
            const DISPLAY_LIMIT: usize = 8;
            let mut reply = String::from("你要发哪一份？");
            for file in multiple.iter().take(DISPLAY_LIMIT) {
                let name = &file.name;
                let duplicate = multiple
                    .iter()
                    .filter(|other| name.eq_ignore_ascii_case(&other.name))
                    .nth(1)
                    .is_some();
                let label = if duplicate {
                    Path::new(&file.path)
                        .strip_prefix(workspace)
                        .ok()
                        .and_then(Path::to_str)
                        .unwrap_or(name)
                } else {
                    name
                };
                let label = crate::weixin::weixin_list_label(label, 110);
                if duplicate || label != *name || !WeixinFileRequest::is_filename(name) {
                    let id = file_id(file);
                    reply.push_str(&format!(
                        "\n《{label}》 回复“发给我 #{}”",
                        &id[..FILE_CHOICE_CODE_LEN]
                    ));
                } else {
                    reply.push_str(&format!("\n回复“发给我《{name}》”"));
                }
            }
            if multiple.len() > DISPLAY_LIMIT {
                reply.push_str("\n也可以回复其他文件的完整文件名。");
            }
            Err(reply)
        }
    }
}

pub(crate) async fn return_weixin_file(
    app: &AppHandle,
    session_id: &str,
    audience: &str,
    request: &WeixinFileRequest<'_>,
) -> Result<Option<String>, String> {
    crate::org::require_assistant_task_access(app, session_id).await?;
    check_weixin_delivery(app, session_id, audience).await?;
    let workspace = commands::trusted_session_history_cwd(&app.state(), session_id, None)?;
    let mut files = collect_files(app, session_id)?;
    files.retain(|file| {
        crate::document_verification::workspace_path(&workspace, &file.delivery.path).is_ok()
    });
    let file = match select_weixin_file(&files, request, dunce::simplified(&workspace)) {
        Ok(file) => file,
        Err(reply) => return Ok(Some(reply)),
    };
    crate::weixin::queue_authorized_file(app, session_id, file, audience).await?;
    Ok(None)
}

#[tauri::command]
pub(crate) fn assistant_files(app: AppHandle, session_id: String) -> Result<Vec<FileView>, String> {
    Ok(collect_files(&app, &session_id)?
        .into_iter()
        .map(|entry| FileView {
            id: file_id(&entry.delivery),
            name: entry.delivery.name,
            path: entry.delivery.path,
            size: entry.size,
        })
        .collect())
}

#[tauri::command]
pub(crate) async fn assistant_send_file(
    app: AppHandle,
    session_id: String,
    file_id: String,
    parts: Option<bool>,
) -> Result<usize, String> {
    let file = find_file(&app, &session_id, &file_id)?;
    crate::weixin::queue_desktop_file(&app, &session_id, &file, parts.unwrap_or(false)).await
}

#[tauri::command]
pub(crate) async fn assistant_send_artifact(
    app: AppHandle,
    session_id: String,
    path: String,
) -> Result<usize, String> {
    let catalog = collect_files(&app, &session_id)?;
    let file = if let Some(entry) = catalog.into_iter().find(|entry| {
        dunce::simplified(Path::new(&entry.delivery.path)) == dunce::simplified(Path::new(&path))
    }) {
        entry.delivery
    } else {
        let state = app.state::<HarnessState>();
        let cwd = commands::trusted_existing_session_cwd(&state, &app.state(), &session_id, None)?;
        let path = crate::document_verification::workspace_path(&cwd, &path)?;
        DeliveryFile {
            name: path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("文件名无效")?
                .into(),
            path: path.to_string_lossy().into_owned(),
            sha256: None,
        }
    };
    crate::weixin::queue_desktop_file(&app, &session_id, &file, true).await
}

#[tauri::command]
pub(crate) async fn assistant_pick_and_send(
    app: AppHandle,
    window: tauri::Window,
) -> Result<String, String> {
    let paths = crate::shell_fs::filesystem_pick_files(
        app.clone(),
        window,
        app.state(),
        Some("选择要发到绑定微信的文件".into()),
        None,
        Some(true),
        Some(10),
    )
    .await?;
    if paths.is_empty() {
        return Ok("已取消文件选择".into());
    }
    let mut queued = 0;
    let mut split = 0;
    let mut failed = Vec::new();
    for path in paths {
        let Some(name) = Path::new(&path)
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
        else {
            failed.push("有文件名不可用".to_string());
            continue;
        };
        let file = DeliveryFile {
            path,
            name: name.clone(),
            sha256: None,
        };
        match crate::weixin::queue_desktop_file(&app, "", &file, true).await {
            Ok(parts) => {
                queued += 1;
                split += usize::from(parts > 1);
            }
            Err(error) => failed.push(format!("{name}：{error}")),
        }
    }
    let mut receipt = format!("{queued} 个文件已加入微信发送队列");
    if split > 0 {
        receipt.push_str(&format!("，其中 {split} 个已分段或分卷"));
    }
    if !failed.is_empty() {
        receipt.push_str(&format!("。{}", failed.join("；")));
    }
    Ok(receipt)
}

pub(crate) fn find_file(
    app: &AppHandle,
    session_id: &str,
    id: &str,
) -> Result<DeliveryFile, String> {
    collect_files(app, session_id)?
        .into_iter()
        .find(|entry| file_id(&entry.delivery) == id)
        .map(|entry| entry.delivery)
        .ok_or_else(|| "没找到这个成果，请刷新后重新选择文件".into())
}

pub(crate) fn office_result(
    app: &AppHandle,
    session_id: &str,
    receipt: &crate::document_export::DocumentExportReceipt,
) {
    if let Some(name) = Path::new(&receipt.path)
        .file_name()
        .and_then(|name| name.to_str())
    {
        crate::weixin::attach_assistant_file(
            app,
            session_id,
            DeliveryFile {
                path: receipt.path.clone(),
                name: name.into(),
                sha256: Some(receipt.sha256.clone()),
            },
            crate::document_export::is_text_export_format(&receipt.format),
        );
    }
}

async fn list_tasks(app: &AppHandle, audience: &str) -> Result<Vec<SessionSummary>, String> {
    let tasks = if audience == "local" {
        list_local_tasks(app, false)?
    } else {
        crate::weixin::assistant_sessions(app, audience)?
    };
    authorized_project_tasks(app, tasks).await
}

pub(crate) fn task_workspace(access: &FilesystemAccess, cwd: &str) -> Result<PathBuf, String> {
    let path = access.require_workspace(cwd)?;
    if is_workspace(&path) {
        return Err("请选择任务工作区".into());
    }
    Ok(path)
}

// The picker shows known workspaces. A user-supplied cwd needs the same native
// grant, but does not need a prior session to appear in this list.
pub(crate) fn task_workspaces(app: &AppHandle) -> Vec<String> {
    let access = app.state::<FilesystemAccess>();
    crate::sessions::list_workspaces()
        .into_iter()
        .filter_map(|entry| task_workspace(&access, &entry.cwd).ok())
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

fn list_local_tasks(
    app: &AppHandle,
    include_archived: bool,
) -> Result<Vec<SessionSummary>, String> {
    let access = app.state::<FilesystemAccess>();
    Ok(crate::sessions::list_all_sessions(include_archived)?
        .into_iter()
        .filter(|entry| !entry.hidden && task_workspace(&access, &entry.cwd).is_ok())
        .collect())
}

async fn authorized_project_tasks(
    app: &AppHandle,
    tasks: Vec<SessionSummary>,
) -> Result<Vec<SessionSummary>, String> {
    let mut allowed = Vec::with_capacity(tasks.len());
    for task in tasks {
        if crate::org::require_assistant_task_access(app, &task.session_id)
            .await
            .is_ok()
        {
            allowed.push(task);
        }
    }
    Ok(allowed)
}

pub(crate) struct CatalogTask {
    pub(crate) summary: SessionSummary,
    pub(crate) project: Option<crate::org::ProjectSessionBinding>,
}

pub(crate) async fn catalog_tasks(
    app: &AppHandle,
    archived: bool,
) -> Result<Vec<CatalogTask>, String> {
    let reader = crate::org::AssistantProjectReader::current(app).await;
    let mut snapshots = HashMap::new();
    let mut results = Vec::new();
    for summary in list_local_tasks(app, archived)? {
        if (summary.archived == Some(true)) != archived {
            continue;
        }
        let Ok(project) = crate::org::project_binding(&summary.session_id) else {
            continue;
        };
        if let Some(binding) = &project {
            let Some(reader) = &reader else { continue };
            if !reader.can_read(binding, &mut snapshots).await {
                continue;
            }
        }
        results.push(CatalogTask { summary, project });
    }
    if let Some(reader) = reader {
        if reader.check_current().await.is_err() {
            results.retain(|task| task.project.is_none());
        }
    }
    Ok(results)
}

async fn catalog_task(app: &AppHandle, id: &str) -> Result<CatalogTask, String> {
    catalog_tasks(app, false)
        .await?
        .into_iter()
        .find(|entry| entry.summary.session_id == id)
        .ok_or_else(|| "找不到可查看的任务".into())
}

fn matches_task_state(task: &SessionSummary, archived: bool) -> bool {
    !task.hidden && !task.assistant_conversation && (task.archived == Some(true)) == archived
}

async fn target_task(
    app: &AppHandle,
    scope: &Conversation,
    session_id: &str,
) -> Result<SessionSummary, String> {
    checked_task(app, scope, session_id, false).await
}

async fn checked_task(
    app: &AppHandle,
    scope: &Conversation,
    session_id: &str,
    archived: bool,
) -> Result<SessionSummary, String> {
    let task = crate::sessions::find_session_summary(session_id)?
        .filter(|task| matches_task_state(task, archived))
        .ok_or(if archived {
            "没有找到该归档任务，或任务不在授权范围内"
        } else {
            "找不到目标任务"
        })?;
    task_workspace(&app.state::<FilesystemAccess>(), &task.cwd)?;
    if scope.audience != "local" {
        let auth = crate::weixin::assistant_authorization(&scope.audience)?;
        // Only restore can address an archived task. check_task requires an active one.
        if !archived {
            auth.check_task(app, session_id)?;
        }
    }
    if crate::org::require_assistant_task_access(app, session_id).await? {
        remember_project_source(
            scope.session_id.as_deref().ok_or("助理会话已失效")?,
            session_id,
        )?;
    }
    Ok(task)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields,
    tag = "kind"
)]
enum Action {
    Product {
        operation: Box<product::Operation>,
    },
    New {
        #[serde(default)]
        cwd: String,
        text: String,
        project_id: Option<String>,
    },
    Continue {
        target: String,
        text: String,
    },
    Stop {
        target: String,
        prompt_id: Option<String>,
    },
    Pause {
        target: String,
        prompt_id: Option<String>,
    },
    Rename {
        target: String,
        title: String,
    },
    Archive {
        target: String,
    },
    Pin {
        target: String,
        pinned: bool,
    },
    Watch {
        target: String,
        recurring: bool,
    },
    Unwatch {
        target: String,
    },
    WatchFile {
        target: String,
        path: String,
    },
    UnwatchFile {
        watch_id: String,
    },
    File {
        target: String,
        file_id: String,
    },
    Schedule {
        time: String,
    },
    Unschedule {
        schedule_id: String,
    },
    Restore {
        target: String,
    },
    LinkProject {
        target: String,
        project_id: String,
    },
    Remember {
        key: String,
        value: String,
    },
    Forget {
        key: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Proposal {
    id: String,
    session_id: String,
    title: String,
    detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permission_preview: Option<String>,
    created_at: i64,
    action: Action,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<project_dispatch::Destination>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    handoff: Option<handoff::Handoff>,
    #[serde(default)]
    audience: Option<String>,
    #[serde(default)]
    progress: ActionProgress,
    #[serde(default)]
    weixin_presented: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
enum ActionProgress {
    #[default]
    Pending,
    Approved,
    Applying {
        process: Uuid,
    },
    Creating {
        process: Uuid,
        dispatch: DispatchCheckpoint,
    },
    Ready {
        dispatch: DispatchCheckpoint,
    },
    Sending {
        process: Uuid,
        dispatch: DispatchCheckpoint,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct DispatchCheckpoint {
    target: String,
    prompt: String,
}

impl DispatchCheckpoint {
    fn matches(&self, target: &str, prompt: &str) -> bool {
        self.target == target && self.prompt == prompt
    }
}

fn action_process_id() -> Uuid {
    static PROCESS: OnceLock<Uuid> = OnceLock::new();
    *PROCESS.get_or_init(Uuid::now_v7)
}

fn created_task_exists(dispatch: &DispatchCheckpoint) -> Result<bool, String> {
    Ok(crate::sessions::find_session_summary(&dispatch.target)?
        .is_some_and(|task| !task.hidden && task.archived != Some(true)))
}

// The reservation callback runs before desktop metadata and Runtime creation.
// A nil process marks a failed or timed-out call, not a known restart.
fn unused_project_reservation(
    process: Uuid,
    id: &str,
    metadata: &crate::meta::EchoAgentState,
    history: std::io::Result<Vec<PathBuf>>,
) -> bool {
    !process.is_nil()
        && process != action_process_id()
        && Uuid::parse_str(id).is_ok()
        && !metadata.prepared_session_creations.contains(id)
        && !metadata.session_projects.contains_key(id)
        && !metadata.session_workspaces.contains_key(id)
        && !metadata.session_statuses.contains_key(id)
        && !metadata
            .archived_sessions
            .iter()
            .any(|archived| archived == id)
        && history.is_ok_and(|paths| paths.is_empty())
}

fn retryable_project_creation(
    app: &AppHandle,
    proposal: &Proposal,
    process: Uuid,
    id: &str,
) -> Result<bool, String> {
    if !matches!((&proposal.action, &proposal.project),
        (Action::New { project_id: Some(project_id), .. }, Some(project)) if project_id == &project.id)
    {
        return Ok(false);
    }
    let state = app.state::<HarnessState>();
    state.require_session_creation_finished(id)?;
    if state.session_workspace(id).is_ok()
        || crate::sessions::persisted_session_exists(id)?
        || crate::projects::session_project_id(id)?.is_some()
        || crate::org::project_binding(id)?.is_some()
    {
        return Ok(false);
    }
    let path = crate::paths::echo_agent_home_dir().join("echoagent-state.json");
    Ok(unused_project_reservation(
        process,
        id,
        &crate::meta::read_state_from(&path, true)?,
        echo_agent_runtime::session::persistence::session_history_paths(id, None),
    ))
}

#[derive(Serialize)]
pub(crate) struct ActionView {
    id: String,
    title: String,
    detail: String,
    status: &'static str,
    target: Option<String>,
    files: Vec<String>,
    product: bool,
}

#[tauri::command]
pub(crate) async fn assistant_actions(
    app: AppHandle,
    session_id: String,
) -> Result<Vec<ActionView>, String> {
    check_send_access(&app, &session_id, None).await?;
    Ok(read_store()?
        .actions
        .into_iter()
        .filter(|item| {
            item.session_id == session_id
                && !expired(item)
                && item.audience.as_deref().unwrap_or("local") == "local"
        })
        .map(|item| {
            let (status, target) = match item.progress {
                ActionProgress::Pending => ("pending", None),
                ActionProgress::Approved => ("ready", None),
                ActionProgress::Ready { dispatch } => ("ready", Some(dispatch.target)),
                ActionProgress::Applying { process } => (
                    if process == action_process_id() {
                        "running"
                    } else {
                        "unknown"
                    },
                    None,
                ),
                ActionProgress::Creating { process, dispatch } => {
                    if process == action_process_id() {
                        ("running", None)
                    } else if created_task_exists(&dispatch).unwrap_or(false) {
                        ("ready", Some(dispatch.target))
                    } else {
                        ("unknown", None)
                    }
                }
                ActionProgress::Sending { process, dispatch } => (
                    if process == action_process_id() {
                        "running"
                    } else {
                        "unknown"
                    },
                    Some(dispatch.target),
                ),
            };
            ActionView {
                product: status == "pending" && matches!(item.action, Action::Product { .. }),
                files: item
                    .handoff
                    .as_ref()
                    .filter(|_| status == "pending")
                    .and_then(|handoff| handoff.names(&session_id, "local").ok())
                    .unwrap_or_default(),
                id: item.id,
                title: item.title,
                detail: item.detail,
                status,
                target,
            }
        })
        .collect())
}

fn expired(action: &Proposal) -> bool {
    matches!(action.progress, ActionProgress::Pending)
        && (matches!(&action.action, Action::Product{operation} if !operation.current())
            || action.handoff.as_ref().is_some_and(|handoff| {
                handoff
                    .files(
                        &action.session_id,
                        action.audience.as_deref().unwrap_or("local"),
                    )
                    .is_err()
            })
            || chrono::Utc::now()
                .timestamp()
                .saturating_sub(action.created_at)
                > 30 * 60)
}

fn dispatch_preview(mode: &str, detail: &str) -> Result<String, String> {
    let label = match mode {
        "ask" => "操作前询问",
        "auto" => "自动判断",
        "always-approve" => "始终允许",
        _ => return Err("无法确认新任务权限，请重新选择".into()),
    };
    Ok(format!("新任务权限为{label}。\n{detail}"))
}

fn propose(
    scope: &Conversation,
    action: Action,
    project: Option<project_dispatch::Destination>,
    handoff: Option<handoff::Handoff>,
    title: String,
    detail: String,
) -> Result<Proposal, String> {
    let (permission_preview, detail) = if matches!(action, Action::New { .. }) {
        let mode = crate::harness::permission_config::resolve_new_session_permission_mode(None)?;
        let preview = dispatch_preview(&mode, &detail)?;
        (Some(mode), preview)
    } else {
        (None, detail)
    };
    let id = Uuid::now_v7().simple().to_string()[24..].to_ascii_uppercase();
    let session_id = scope.session_id.clone().ok_or("助理会话尚未就绪")?;
    update(|store| {
        store.actions.retain(|action| !expired(action));
        if (handoff.is_some() || matches!(action, Action::Product { .. }))
            && store.actions.iter().any(|previous| {
                previous.session_id == session_id
                    && previous.audience.as_deref().unwrap_or("local") == scope.audience
                    && (previous.handoff.is_some()
                        || matches!(previous.action, Action::Product { .. }))
                    && matches!(previous.progress, ActionProgress::Pending)
            })
        {
            return Err("已有操作等待本人确认，请先处理原申请".into());
        }
        if let Some(previous) = store.actions.iter().find(|previous| {
            previous.session_id == session_id
                && previous.project == project
                && previous.handoff == handoff
                && previous.title == title
                && previous.permission_preview == permission_preview
                && previous.detail == detail
                && previous.audience.as_deref().unwrap_or("local") == scope.audience
                && serde_json::to_value(&previous.action).ok() == serde_json::to_value(&action).ok()
        }) {
            return Ok(previous.clone());
        }
        if store.actions.len() >= 48 {
            return Err("助理操作过多，请先处理已有请求".into());
        }
        let proposal = Proposal {
            id,
            session_id,
            title,
            detail,
            permission_preview,
            created_at: chrono::Utc::now().timestamp(),
            action,
            project,
            handoff,
            audience: Some(scope.audience.clone()),
            progress: ActionProgress::Pending,
            weixin_presented: false,
        };
        store.actions.push(proposal.clone());
        Ok(proposal)
    })
}

#[tauri::command]
pub(crate) async fn assistant_resolve_action(
    app: AppHandle,
    session_id: String,
    id: String,
    approve: bool,
    attachment_indices: Option<Vec<usize>>,
) -> Result<String, String> {
    resolve_action(
        &app,
        Some(&session_id),
        None,
        &id,
        approve,
        attachment_indices.as_deref(),
    )
    .await
}

pub(crate) async fn resolve_action(
    app: &AppHandle,
    session_id: Option<&str>,
    audience: Option<&str>,
    id: &str,
    approve: bool,
    attachment_indices: Option<&[usize]>,
) -> Result<String, String> {
    let lookup = |store: &Store| -> Result<(usize, Conversation), String> {
        let mut matches = store
            .actions
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                item.id.eq_ignore_ascii_case(id)
                    && !expired(item)
                    && session_id.is_none_or(|id| id == item.session_id)
            })
            .filter_map(|(index, item)| {
                store
                    .conversations
                    .iter()
                    .find(|scope| scope.session_id.as_deref() == Some(&item.session_id))
                    .and_then(|scope| {
                        let scope = with_audience(scope.clone(), item.audience.as_deref());
                        (audience.unwrap_or("local") == scope.audience).then_some((index, scope))
                    })
            });
        let result = matches.next().ok_or("助理操作已失效或无法确认")?;
        if matches.next().is_some() {
            return Err("助理操作编号不唯一，请从桌面处理".into());
        }
        Ok(result)
    };
    let (_, scope) = lookup(&read_store()?)?;
    let scope_id = scope.session_id.as_deref().ok_or("助理会话尚未就绪")?;
    let lock = turn_lock(&format!("action:{scope_id}:{}", id.to_ascii_uppercase()));
    let _guard = lock.try_lock().map_err(|_| "助理正在处理此操作")?;
    if approve && !conversation_scope_current(app, &scope).await? {
        return Err("助理操作的授权范围已变化，请重新确认".into());
    }
    let proposal = update(|store| {
        let (index, current) = lookup(store)?;
        if current.audience != scope.audience {
            return Err("助理操作的授权范围已变化".into());
        }
        let item = &mut store.actions[index];
        if audience.is_some() && session_id.is_none() && !item.weixin_presented {
            return Err("请在桌面查看并确认这项操作".into());
        }
        if let Some(handoff) = &mut item.handoff {
            if approve {
                handoff.confirm(
                    &item.session_id,
                    &scope.audience,
                    attachment_indices.unwrap_or_default(),
                )?;
            }
        } else if attachment_indices.is_some() {
            return Err("该操作没有待交办的附件".into());
        }
        match item.progress {
            ActionProgress::Pending if approve => item.progress = ActionProgress::Approved,
            ActionProgress::Approved | ActionProgress::Ready { .. } if approve => {}
            ActionProgress::Applying { process }
            | ActionProgress::Creating { process, .. }
            | ActionProgress::Sending { process, .. }
                if process == action_process_id() =>
            {
                return Err("正在处理此操作，请查看原任务".into());
            }
            ActionProgress::Applying { .. } | ActionProgress::Sending { .. } if approve => {
                return Err("上次执行的结果待核验，请先打开任务查看".into());
            }
            _ => {}
        }
        Ok(item.clone())
    })?;
    if !approve {
        let target = match &proposal.progress {
            ActionProgress::Ready { dispatch }
            | ActionProgress::Creating { dispatch, .. }
            | ActionProgress::Sending { dispatch, .. } => Some(dispatch.target.as_str()),
            _ => None,
        };
        let status = match proposal.progress {
            ActionProgress::Applying { .. }
            | ActionProgress::Creating { .. }
            | ActionProgress::Sending { .. } => "用户已核对并关闭待核验记录",
            _ => "已取消助理操作",
        };
        finish_action(&proposal, status, target)?;
        return Ok(status.into());
    }

    if proposal.handoff.is_some() {
        check_send_access(app, scope_id, audience).await?;
        if let Err(error) = handoff::checked_files(app, &proposal, &scope) {
            finish_action(&proposal, &error, None)?;
            return Err(error);
        }
    }
    let checkpoint = match &proposal.progress {
        ActionProgress::Ready { dispatch } => Some(dispatch),
        ActionProgress::Creating { process, dispatch } => {
            if created_task_exists(dispatch)? {
                Some(dispatch)
            } else if retryable_project_creation(app, &proposal, *process, &dispatch.target)? {
                action_progress(&proposal, ActionProgress::Approved)?;
                None
            } else {
                return Err("任务创建结果待核验，请先查看桌面任务列表".into());
            }
        }
        _ => None,
    };
    let result = if let Some(checkpoint) = checkpoint {
        let text = match &proposal.action {
            Action::New { text, .. } | Action::Continue { text, .. } => text.clone(),
            _ => return Err("助理操作的派发记录无效".into()),
        };
        target_task(app, &scope, &checkpoint.target).await?;
        if let Some(project) = &proposal.project {
            // Recover a process interruption between native session creation and project binding.
            let prepared = project.prepare(app, &text).await?;
            if crate::projects::session_project_id(&checkpoint.target)?.as_deref()
                != Some(&prepared.local_id)
            {
                return Err("任务所属项目已变化，请核对原任务".into());
            }
            if app
                .state::<HarnessState>()
                .session_workspace(&checkpoint.target)
                .is_err()
            {
                let task = target_task(app, &scope, &checkpoint.target).await?;
                commands::agent_load_session(
                    app.clone(),
                    app.state(),
                    checkpoint.target.clone(),
                    task.cwd,
                )
                .await?;
            }
            prepared.register(app, &checkpoint.target, &text).await?;
        }
        dispatch(app, &scope, &proposal, checkpoint.clone(), text).await
    } else {
        execute_action(app, &scope, &proposal).await
    };
    let current = read_store()?
        .actions
        .into_iter()
        .find(|item| item.id == proposal.id && item.session_id == proposal.session_id);
    if let Some(current) = current {
        match (&current.progress, &result) {
            (ActionProgress::Applying { .. }, Ok(message)) => {
                finish_action(&proposal, message, None)?
            }
            (ActionProgress::Applying { .. }, Err(error)) => {
                finish_action(
                    &proposal,
                    &format!("操作未完成，请核对目标状态：{error}"),
                    None,
                )?;
            }
            _ => {}
        }
    }
    result
}

fn action_progress(proposal: &Proposal, progress: ActionProgress) -> Result<(), String> {
    update(|store| {
        let item = store
            .actions
            .iter_mut()
            .find(|item| item.id == proposal.id && item.session_id == proposal.session_id)
            .ok_or("助理操作已失效")?;
        item.progress = progress;
        Ok(())
    })
}

fn finish_action(proposal: &Proposal, status: &str, target: Option<&str>) -> Result<(), String> {
    update(|store| {
        let Some(index) = store
            .actions
            .iter()
            .position(|item| item.id == proposal.id && item.session_id == proposal.session_id)
        else {
            return Ok(());
        };
        if let ActionProgress::Sending { dispatch, .. } = &proposal.progress {
            if !matches!(&store.actions[index].progress, ActionProgress::Sending {dispatch: current, ..}
                if current.matches(&dispatch.target, &dispatch.prompt))
            {
                return Ok(());
            }
        }
        close_action_at(store, index, status, target);
        Ok(())
    })
}

fn close_action_at(store: &mut Store, index: usize, status: &str, target: Option<&str>) {
    let proposal = store.actions.remove(index);
    if store.activity.len() >= MAX_ACTIVITY {
        store.activity.remove(0);
    }
    store.activity.push(Activity {
        title: proposal.title,
        status: status.chars().take(1024).collect(),
        session_id: Some(target.unwrap_or(&proposal.session_id).into()),
        at: chrono::Utc::now().to_rfc3339(),
    });
}

fn record_dispatched_result(
    store: &mut Store,
    target: &str,
    prompt: &str,
    body: &str,
) -> Option<String> {
    let index = store.actions.iter().position(|item| {
        matches!(&item.progress, ActionProgress::Sending {dispatch, ..} if dispatch.matches(target, prompt))
    })?;
    let proposal = &store.actions[index];
    let audience = store
        .conversations
        .iter()
        .find(|scope| scope.session_id.as_deref() == Some(&proposal.session_id))
        .map(|scope| {
            proposal
                .audience
                .clone()
                .unwrap_or_else(|| scope.audience.clone())
        });
    if let Some(audience) = &audience {
        store.notices.push(Notice {
            id: format!("dispatch-{}", proposal.id),
            audience: audience.clone(),
            source_session: Some(target.into()),
            body: body.into(),
            related_session: None,
        });
    }
    close_action_at(store, index, body, Some(target));
    audience
}

pub(crate) fn finish_dispatched_action(target: &str, prompt: &str, status: &str) {
    if let Ok(mut store) = read_store() {
        let Some(index) = store.actions.iter().position(|item| {
            matches!(&item.progress, ActionProgress::Sending { dispatch, .. }
                if dispatch.matches(target, prompt))
        }) else {
            return;
        };
        close_action_at(&mut store, index, status, Some(target));
        if let Ok(bytes) = serde_json::to_vec(&store) {
            if bytes.len() as u64 <= MAX_STATE_BYTES {
                let _ = crate::paths::write_private_file(&store_path(), &bytes);
            }
        }
    }
}

pub(crate) fn mark_dispatch_uncertain(prompt: &str) {
    if !read_store().is_ok_and(|store| store.actions.iter().any(|item| {
        matches!(&item.progress, ActionProgress::Sending { dispatch, .. } if dispatch.prompt == prompt)
    })) {
        return;
    }
    if let Err(error) = update(|store| {
        for item in &mut store.actions {
            if let ActionProgress::Sending { process, dispatch } = &mut item.progress {
                if dispatch.prompt == prompt {
                    *process = Uuid::nil();
                    break;
                }
            }
        }
        Ok(())
    }) {
        tracing::warn!(%error, "could not checkpoint an uncertain assistant dispatch");
    }
}

async fn execute_action(
    app: &AppHandle,
    scope: &Conversation,
    proposal: &Proposal,
) -> Result<String, String> {
    let action = proposal.action.clone();
    let remote = (scope.audience != "local")
        .then(|| crate::weixin::assistant_authorization(&scope.audience))
        .transpose()?;
    let state = app.state::<HarnessState>();
    if !matches!(action, Action::New { .. } | Action::Continue { .. }) {
        action_progress(
            proposal,
            ActionProgress::Applying {
                process: action_process_id(),
            },
        )?;
    }
    match action {
        Action::Product { operation } => product::apply(app, scope, *operation).await,
        Action::New {
            cwd,
            text,
            project_id,
        } => {
            let expected = proposal
                .permission_preview
                .as_deref()
                .ok_or("请重新发起交办并确认新任务权限")?;
            // Check before preparing a project or copying inputs. Reservation
            // checks it again under the native permission transition lock.
            crate::harness::permission_config::require_new_session_permission_preview(
                crate::harness::permission_config::resolve_new_session_permission_mode(None),
                Some(expected),
            )?;
            let prepared = match &proposal.project {
                Some(project) => Some(project.prepare(app, &text).await?),
                None if project_id.is_some() => return Err("请重新查询项目后提交任务".into()),
                None => None,
            };
            let project_id = prepared.as_ref().map(|item| item.local_id.clone());
            let cwd = project_dispatch::workspace(app, &cwd, prepared.as_ref())?;
            check_catalog_audience(scope)?;
            let prompt = handoff::prompt_id(proposal);
            let id = commands::agent_new_session_with_reservation(
                app.clone(),
                state,
                cwd,
                prepared.as_ref().and_then(|item| item.model.clone()),
                None,
                Some(expected.to_owned()),
                None,
                project_id,
                Some(format!("{}:{}", proposal.session_id, proposal.id)),
                |target| {
                    action_progress(
                        proposal,
                        ActionProgress::Creating {
                            process: action_process_id(),
                            dispatch: DispatchCheckpoint {
                                target: target.into(),
                                prompt: prompt.clone(),
                            },
                        },
                    )
                },
            )
            .await;
            let id = match id {
                Ok(id) => id,
                Err(error) => {
                    if let Some(item) = read_store()?.actions.into_iter().find(|item| {
                        item.id == proposal.id && item.session_id == proposal.session_id
                    }) {
                        if let ActionProgress::Creating { dispatch, .. } = item.progress {
                            action_progress(
                                proposal,
                                ActionProgress::Creating {
                                    process: Uuid::nil(),
                                    dispatch,
                                },
                            )?;
                        }
                    }
                    return Err(error);
                }
            };
            let checkpoint = DispatchCheckpoint { target: id, prompt };
            if let Some(project) = &prepared {
                if let Err(error) = project.register(app, &checkpoint.target, &text).await {
                    // A retry must finish binding this same session before sending any text.
                    action_progress(
                        proposal,
                        ActionProgress::Creating {
                            process: Uuid::nil(),
                            dispatch: checkpoint,
                        },
                    )?;
                    return Err(error);
                }
            }
            let _ = app.emit(
                "assistant://task-updated",
                json!({"sessionId":checkpoint.target}),
            );

            action_progress(
                proposal,
                ActionProgress::Ready {
                    dispatch: checkpoint.clone(),
                },
            )?;
            dispatch(app, scope, proposal, checkpoint, text).await
        }
        Action::Continue { target, text } => {
            let task = target_task(app, scope, &target).await?;
            if matches!(
                task.status.as_deref(),
                Some(
                    "working"
                        | "planning"
                        | "awaiting_permission"
                        | "awaiting_answer"
                        | "awaiting_approval"
                )
            ) {
                return Err("目标任务仍在执行或等待确认，请处理当前回合后重试".into());
            }
            if state.session_workspace(&target).is_err() {
                commands::agent_load_session(app.clone(), state, target.clone(), task.cwd).await?;
            }
            stage_dispatch(app, scope, proposal, target, text).await
        }
        action @ (Action::Stop { .. } | Action::Pause { .. }) => {
            let (target, prompt_id, mode) = match action {
                Action::Stop { target, prompt_id } => (target, prompt_id, "stop"),
                Action::Pause { target, prompt_id } => (target, prompt_id, "pause"),
                _ => unreachable!(),
            };
            let _task = target_task(app, scope, &target).await?;
            let prompt_id = prompt_id
                .filter(|prompt| live_prompt(&target).as_ref() == Some(prompt))
                .ok_or("原回合已结束或已切换，请重新确认目标")?;
            commands::agent_cancel(
                state,
                target,
                Some(mode.into()),
                Some(prompt_id),
                None,
                None,
                None,
                None,
            )
            .await?;
            Ok(format!(
                "已收到宿主的{}回执",
                if mode == "stop" { "停止" } else { "暂停" }
            ))
        }
        Action::Rename { target, title } => {
            let _task = target_task(app, scope, &target).await?;
            commands::agent_rename_session(state, target, title, None).await?;
            Ok("任务已改名".into())
        }
        Action::Archive { target } => {
            let _task = target_task(app, scope, &target).await?;
            let archived =
                commands::agent_set_session_archived(app.clone(), target.clone(), true).await?;
            let _ = app.emit(
                "assistant://task-updated",
                json!({"sessionId":target, "archived":archived}),
            );
            Ok("任务已归档".into())
        }
        Action::Pin { target, pinned } => {
            let _task = target_task(app, scope, &target).await?;
            let pinned =
                commands::agent_set_session_pinned(app.clone(), target.clone(), pinned).await?;
            let _ = app.emit(
                "assistant://task-updated",
                json!({"sessionId":target, "pinned":pinned}),
            );
            Ok("任务置顶状态已更新".into())
        }
        Action::Watch { target, recurring } => {
            let task = catalog_task(app, &target).await?;
            update(|store| {
                store
                    .watches
                    .retain(|watch| !(watch.session_id == target && watch.audience == "local"));
                if store
                    .watches
                    .iter()
                    .filter(|watch| watch.audience == "local")
                    .count()
                    >= 100
                {
                    return Err("关注数量已达上限".into());
                }
                store
                    .ignored_discoveries
                    .retain(|(audience, id)| audience != "local" || id != &target);
                store.watches.push(Watch {
                    id: Uuid::now_v7().to_string(),
                    session_id: target,
                    audience: "local".into(),
                    recurring,
                    last_prompt_id: None,
                });
                Ok(())
            })?;
            Ok(format!("已关注《{}》", task.summary.title))
        }
        Action::Unwatch { target } => {
            let cancelled = update(|store| {
                store
                    .watches
                    .retain(|watch| !(watch.session_id == target && watch.audience == "local"));
                let cancelled: HashSet<_> = store
                    .notices
                    .iter()
                    .filter(|notice| {
                        is_account_notice(notice, &scope.audience)
                            && (notice.source_session.as_ref() == Some(&target)
                                || notice.related_session.as_ref() == Some(&target))
                    })
                    .map(|notice| notice.id.clone())
                    .collect();
                store
                    .notices
                    .retain(|notice| !cancelled.contains(&notice.id));
                store
                    .file_watches
                    .retain(|watch| watch.audience != "local" || watch.session_id != target);
                let cancelled = cancel_updates(store, |entry| {
                    entry.session_id == scope.session_id.as_deref().unwrap_or_default()
                        && (entry.source_session.as_ref() == Some(&target)
                            || entry.related_session.as_ref() == Some(&target))
                });
                let key = ("local".into(), target);
                if !store.ignored_discoveries.contains(&key) {
                    if store.ignored_discoveries.len() >= 200 {
                        store.ignored_discoveries.remove(0);
                    }
                    store.ignored_discoveries.push(key);
                }
                Ok(cancelled)
            })?;
            settle_cancelled_updates(app, &cancelled);
            Ok("已取消关注".into())
        }
        Action::WatchFile { target, path } => {
            let task = file_watch_task(app, scope, &target).await?;
            let (digest, text_excerpt) = file_watch_version(app, &task, &path)?;
            update(|store| {
                if store.file_watches.iter().any(|watch| {
                    watch.audience == "local"
                        && watch.session_id == target
                        && watch.relative_path == path
                }) {
                    return Ok(());
                }
                if store
                    .file_watches
                    .iter()
                    .filter(|watch| watch.audience == "local")
                    .count()
                    >= 20
                {
                    return Err("已达到文件关注数量上限".into());
                }
                store.file_watches.push(FileWatch {
                    id: Uuid::now_v7().to_string(),
                    audience: "local".into(),
                    session_id: target,
                    relative_path: path.clone(),
                    digest,
                    text_excerpt,
                });
                Ok(())
            })?;
            Ok(format!("已关注《{}》中的 {path}", task.title))
        }
        Action::UnwatchFile { watch_id } => {
            let cancelled = update(|store| {
                store
                    .file_watches
                    .retain(|watch| watch.id != watch_id || watch.audience != "local");
                let prefix = format!("file-{watch_id}-");
                store.notices.retain(|notice| {
                    !is_account_notice(notice, &scope.audience) || !notice.id.starts_with(&prefix)
                });
                Ok(cancel_updates(store, |entry| {
                    Some(entry.session_id.as_str()) == scope.session_id.as_deref()
                        && entry.id.starts_with(&prefix)
                }))
            })?;
            settle_cancelled_updates(app, &cancelled);
            Ok("已停止关注文件".into())
        }
        Action::Schedule { time } => {
            let when = chrono::NaiveTime::parse_from_str(&time, "%H:%M")
                .map_err(|_| "请指定本机时间 HH:MM")?;
            let schedule_id = Uuid::now_v7().to_string();
            let memo = when.format("%H:%M").to_string();
            update(|store| {
                if store
                    .schedules
                    .iter()
                    .any(|entry| entry.audience == "local" && entry.time == memo)
                {
                    return Ok(());
                }
                if store
                    .schedules
                    .iter()
                    .filter(|entry| entry.audience == "local")
                    .count()
                    >= 40
                {
                    return Err("定时汇总数量已达上限".into());
                }
                store.schedules.push(DigestSchedule {
                    id: schedule_id.clone(),
                    audience: "local".into(),
                    time: memo.clone(),
                    last_day: chrono::Local::now()
                        .date_naive()
                        .pred_opt()
                        .map(|day| day.to_string()),
                });
                Ok(())
            })?;
            Ok(format!("已设置每天 {memo}（本机时间）汇报任务"))
        }
        Action::Unschedule { schedule_id } => {
            let cancelled = update(|store| {
                let count = store.schedules.len();
                store
                    .schedules
                    .retain(|entry| entry.id != schedule_id || entry.audience != "local");
                if count == store.schedules.len() {
                    return Err("未找到这项定时汇总".into());
                }
                let prefix = format!("digest-{schedule_id}-");
                store
                    .notices
                    .retain(|notice| !notice.id.starts_with(&prefix));
                Ok(cancel_updates(store, |entry| entry.id.starts_with(&prefix)))
            })?;
            settle_cancelled_updates(app, &cancelled);
            Ok("已取消定时汇总".into())
        }
        Action::LinkProject { target, project_id } => {
            let task = target_task(app, scope, &target).await?;
            let project = allowed_project(scope, &project_id)?;
            crate::projects::attach_independent_session(&project_id, &task)?;
            let _ = app.emit("projects://assistant-updated", ());
            Ok(format!("任务已移入《{project}》"))
        }
        Action::Restore { target } => {
            checked_task(app, scope, &target, true).await?;
            let archived =
                commands::agent_set_session_archived(app.clone(), target.clone(), false).await?;
            let _ = app.emit(
                "assistant://task-updated",
                json!({"sessionId":target, "archived":archived}),
            );
            Ok("任务已恢复".into())
        }
        Action::Remember { key, value } => {
            update(|store| {
                store
                    .memories
                    .retain(|item| item.audience != "local" || item.key != key);
                if store
                    .memories
                    .iter()
                    .filter(|item| item.audience == "local")
                    .count()
                    >= 128
                {
                    return Err("助理记忆数量已达上限".into());
                }
                store.memories.push(Memory {
                    audience: "local".into(),
                    key,
                    value,
                });
                Ok(())
            })?;
            Ok("已保存这条助理记忆".into())
        }
        Action::Forget { key } => {
            update(|store| {
                store
                    .memories
                    .retain(|item| item.audience != "local" || item.key != key);
                Ok(())
            })?;
            Ok("已移除这条助理记忆".into())
        }
        Action::File { target, file_id } => {
            if scope.session_id.as_deref() != Some(&target) {
                let _task = target_task(app, scope, &target).await?;
            }
            let file = find_file(app, &target, &file_id)?;
            let parts = if remote.is_some() {
                crate::weixin::queue_authorized_file(app, &target, &file, &scope.audience).await?
            } else {
                crate::weixin::queue_desktop_file(app, &target, &file, true).await?
            };
            Ok(if parts > 1 {
                format!("文件已拆分为 {parts} 个附件并加入微信发送队列")
            } else {
                "文件已加入微信发送队列".into()
            })
        }
    }
}

async fn stage_dispatch(
    app: &AppHandle,
    scope: &Conversation,
    proposal: &Proposal,
    target: String,
    text: String,
) -> Result<String, String> {
    let checkpoint = DispatchCheckpoint {
        target,
        prompt: handoff::prompt_id(proposal),
    };
    action_progress(
        proposal,
        ActionProgress::Ready {
            dispatch: checkpoint.clone(),
        },
    )?;
    dispatch(app, scope, proposal, checkpoint, text).await
}

async fn dispatch(
    app: &AppHandle,
    scope: &Conversation,
    proposal: &Proposal,
    checkpoint: DispatchCheckpoint,
    text: String,
) -> Result<String, String> {
    let target = &checkpoint.target;
    let state = app.state::<HarnessState>();
    if state.session_workspace(target).is_err() {
        let task = target_task(app, scope, target).await?;
        commands::agent_load_session(app.clone(), state, target.clone(), task.cwd).await?;
    }
    let auth = (scope.audience != "local")
        .then(|| crate::weixin::assistant_authorization(&scope.audience))
        .transpose()?;
    if let Some(auth) = &auth {
        auth.check_task(app, target)?;
    }
    let attachments = handoff::stage(app, proposal, scope, target)?;
    let count = attachments.len();
    let input_receipt = if count > 0 {
        format!("随附 {count} 个已选附件，仅本人可见。")
    } else {
        String::new()
    };
    if let Err(error) = action_progress(
        proposal,
        ActionProgress::Sending {
            process: action_process_id(),
            dispatch: checkpoint.clone(),
        },
    ) {
        handoff::discard(&attachments);
        return Err(error);
    }
    if let Some(auth) = &auth {
        if let Err(error) = crate::weixin::submit_assistant_prompt(
            app,
            auth,
            target,
            text,
            attachments.clone(),
            checkpoint.prompt.clone(),
        ) {
            handoff::discard(&attachments);
            action_progress(
                proposal,
                ActionProgress::Ready {
                    dispatch: checkpoint.clone(),
                },
            )?;
            return Err(error);
        }
    } else {
        let app = app.clone();
        let checkpoint = checkpoint.clone();
        tauri::async_runtime::spawn(async move {
            let result = commands::agent_send(
                app.clone(),
                app.state::<HarnessState>(),
                checkpoint.target,
                text,
                Some(attachments),
                None,
                Some(checkpoint.prompt.clone()),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .await;
            if let Err(error) = result {
                tracing::warn!(%error, "assistant task dispatch result is uncertain");
            } else {
                // The Runtime response can precede the public completion event.
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
            mark_dispatch_uncertain(&checkpoint.prompt);
        });
    }
    if let Some(project) = &proposal.project {
        let label = project.label();
        let follow_up = if auth.is_some() {
            "完成后会在微信回复，你可以继续和 Echo 对话。"
        } else {
            "可在项目中查看进展。"
        };
        return Ok(format!(
            "已向{label}提交任务 #{}。{input_receipt}{follow_up}",
            crate::weixin::short_id(target)
        ));
    }
    Ok(format!(
        "已受理任务 #{target} 的提交请求。{input_receipt}请在原任务查看执行结果"
    ))
}

pub(crate) fn tools() -> Vec<Value> {
    let schema = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "name": name, "description": description,
            "inputSchema": {"type": "object", "additionalProperties": false,
                "properties": properties, "required": required}
        })
    };
    vec![
        product::tool(),
        schema(
            "assistant_preferences",
            "Read, update or reset persistent user preferences shared by desktop and WeChat. Use appendInstruction or removeInstruction with the instruction field for individual standing instructions. Update only when the user explicitly asks for an ongoing change. Use empty text to clear name, nickname or instructions. Apply a one-time style request to the current reply. Set proactive to followed when the user only wants explicitly followed items, or off when the user asks to stop proactive messages.",
            json!({
                "kind": {"enum":["read","update","appendInstruction","removeInstruction","reset"]}, "name":{"type":"string"}, "nickname":{"type":"string"}, "instruction":{"type":"string"},
                "style":{"enum":["default","concise","detailed"]}, "instructions":{"type":"string"},
                "proactive":{"enum":["on","followed","off"]}
            }),
            &["kind"],
        ),
        schema(
            "assistant_tasks",
            "Use projects=true to list current projects, including empty ones, IDs, scope and canDispatch. Add projectStats=true only for aggregate questions to get verified task counts per project. Report incomplete coverage, never infer totals from search snippets. Query the current directory before starting work. Otherwise search or inspect tasks by real session ID or status (working or waiting).",
            json!({
                "query": {"type":"string"}, "target": {"type":"string"}, "status": {"type":"string"}, "projectStats":{"type":"boolean"},
                "workspaces": {"type":"boolean"}, "watches": {"type":"boolean"}, "schedules":{"type":"boolean"}, "archived":{"type":"boolean"}, "memories":{"type":"boolean"}, "projects":{"type":"boolean"}
            }),
            &[],
        ),
        schema(
            "assistant_task_action",
            "Perform the requested task operation. For new project work use kind=new, the exact projectId from assistant_tasks(projects=true) and the task text. Omit cwd to use the project's workspace. Only start private work. Never publish or assign to members. Clarify ambiguous names. For new and continue, the host handles current-turn attachment selection with the user. Never pass paths or attachment contents in text. Report the actual receipt.",
            json!({
                "kind":{"enum":["new","continue","stop","pause","rename","archive","pin","watch","unwatch","watchFile","unwatchFile","schedule","unschedule","restore","linkProject","remember","forget"]},
                "target":{"type":"string"}, "cwd":{"type":"string"}, "text":{"type":"string"}, "title":{"type":"string"},
                "pinned":{"type":"boolean"}, "recurring":{"type":"boolean"}, "time":{"type":"string"}, "scheduleId":{"type":"string"}, "projectId":{"type":"string"}, "key":{"type":"string"}, "value":{"type":"string"}, "path":{"type":"string"}, "watchId":{"type":"string"}
            }),
            &["kind"],
        ),
        schema(
            "assistant_files",
            "List deliverable files in this conversation or an authorized task. Use returned file IDs for delivery.",
            json!({"target":{"type":"string"}}),
            &[],
        ),
        schema(
            "assistant_file_action",
            "Send the user-selected deliverable to the bound Weixin chat using the session permission mode. Only send the requested files. Files produced during an incoming Weixin request will already be queued on completion.",
            json!({
                "target":{"type":"string"}, "fileId":{"type":"string"}
            }),
            &["target", "fileId"],
        ),
        schema(
            "assistant_audio",
            "Generate a downloadable speech audio file from text using the current desktop's installed voice. Use for an explicit request for an audio file.",
            json!({
                "title":{"type":"string"}, "text":{"type":"string"}
            }),
            &["title", "text"],
        ),
    ]
}

pub(crate) async fn call_tool(
    app: &AppHandle,
    session_id: &str,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let (audience, origin_prompt) = RUNNING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .get(session_id)
        .and_then(|live| Some((live.weixin_audience.clone(), live.active.clone()?)))
        .ok_or("当前回合已结束")?;
    let scope = conversation_for_operation(session_id, audience.as_deref())?;
    let cwd = app.state::<HarnessState>().session_workspace(session_id)?;
    if !tool_scope(session_id, &cwd)
        || !echo_agent_runtime::assistant_tools::allowed(&format!("echoagent-office__{name}"))
    {
        return Err("当前会话无权调用此助理工具".into());
    }
    if !conversation_scope_current(app, &scope).await? {
        return Err("微信或组织项目范围已变化".into());
    }
    match name {
        "assistant_product" => product::call(app, &scope, origin_prompt, args).await,
        "assistant_preferences" => {
            let request = serde_json::from_value::<PreferenceRequest>(args.clone())
                .map_err(|error| format!("偏好参数无效：{error}"))?;
            if !matches!(&request, PreferenceRequest::Read) && !has_live_prompt(session_id) {
                return Err("当前回合已结束，偏好未修改".into());
            }
            Ok(json!(update_preferences(app, request, None)?))
        }
        "assistant_tasks" => task_context(app, &scope, args).await,
        "assistant_files" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .unwrap_or(session_id);
            if target != session_id {
                target_task(app, &scope, target).await?;
            }
            let files = collect_files(app, target)?;
            Ok(json!(files.iter().take(100).map(|file| json!({
                "id": file_id(&file.delivery), "name": file.delivery.name, "size": file.size, "sessionId": target
            })).collect::<Vec<_>>()))
        }
        "assistant_task_action" | "assistant_file_action" => {
            let mut action = if name == "assistant_file_action" {
                Action::File {
                    target: input(args, "target", 256)?,
                    file_id: input(args, "fileId", 128)?,
                }
            } else {
                serde_json::from_value::<Action>(args.clone())
                    .map_err(|error| format!("操作参数无效：{error}"))?
            };
            if let Action::Stop { target, prompt_id } | Action::Pause { target, prompt_id } =
                &mut action
            {
                target_task(app, &scope, target).await?;
                *prompt_id = Some(live_prompt(target).ok_or("当前任务没有可确认的活动回合")?);
            }
            let project = match &action {
                Action::New {
                    project_id: Some(id),
                    ..
                } => Some(project_dispatch::selected(session_id, id)?),
                _ => None,
            };
            let (title, detail) = action_details(app, &scope, &action, project.as_ref()).await?;
            if live_prompt(session_id).as_ref() != Some(&origin_prompt) {
                return Err("当前回合已变化，操作未执行".into());
            }
            let handoff =
                handoff::Handoff::prepare(session_id, &origin_prompt, &scope.audience, &action)?;
            let proposal = propose(&scope, action, project, handoff, title, detail)?;
            if let Some(handoff) = &proposal.handoff {
                if scope.audience == "local" {
                    app.emit("assistant://handoff", session_id)
                        .map_err(|e| e.to_string())?;
                } else {
                    let files = handoff.names(session_id, &scope.audience)?;
                    crate::weixin::request_handoff(
                        &scope.audience,
                        session_id,
                        &proposal.id,
                        &proposal.title,
                        &proposal.detail,
                        &files,
                    )?;
                    update(|store| {
                        let item = store
                            .actions
                            .iter_mut()
                            .find(|item| item.id == proposal.id && item.session_id == session_id)
                            .ok_or("交办申请已失效")?;
                        item.weixin_presented = true;
                        Ok(())
                    })?;
                }
                return Ok(
                    json!({"status":"pending","message":"已请求本人选择本轮附件，等待原入口确认，任务尚未提交。请勿重复发起。"}),
                );
            }
            // Runtime already gates use_tool/MCPTool through the ordinary
            // session permission policy before reaching this service. Keep the
            // durable checkpoint/deduplication, without a second UI approval.
            if !has_live_prompt(session_id) {
                return Err("当前回合已结束，操作未执行".into());
            }
            let message = resolve_action(
                app,
                Some(session_id),
                audience.as_deref(),
                &proposal.id,
                true,
                None,
            )
            .await?;
            Ok(json!({"message": message}))
        }
        "assistant_audio" => {
            let title = input(args, "title", 100)?;
            let text = input(args, "text", 12_000)?;
            make_audio(app, &scope, session_id, &title, &text).await
        }
        _ => Err("未知的助理工具".into()),
    }
}

fn input(args: &Value, key: &str, limit: usize) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.chars().count() <= limit && !text.contains('\0'))
        .map(str::to_owned)
        .ok_or_else(|| format!("{key} 参数为空或过长"))
}

async fn action_details(
    app: &AppHandle,
    scope: &Conversation,
    action: &Action,
    project: Option<&project_dispatch::Destination>,
) -> Result<(String, String), String> {
    let (verb, target, detail) = match action {
        Action::Product { .. } => return Err("请通过专用助理操作工具发起确认".into()),
        Action::New { cwd, text, .. } => {
            if text.trim().is_empty() || text.len() > 32_000 || cwd.len() > 4096 {
                return Err("任务内容或工作区无效".into());
            }
            let location = if cwd.is_empty() && project.is_some() {
                "使用项目默认工作区".into()
            } else {
                task_workspace(&app.state::<FilesystemAccess>(), cwd)?
                    .to_string_lossy()
                    .into_owned()
            };
            let label = project
                .map(|p| format!("{}\n", p.label()))
                .unwrap_or_default();
            return Ok(("新建任务".into(), format!("{label}{location}\n{text}")));
        }
        Action::Continue { target, text } => ("继续任务", target, text.clone()),
        Action::Stop { target, .. } => ("停止任务", target, String::new()),
        Action::Pause { target, .. } => ("暂停任务", target, String::new()),
        Action::Rename { target, title } => ("重命名任务", target, title.clone()),
        Action::Archive { target } => ("归档任务", target, String::new()),
        Action::Pin { target, pinned } => (
            if *pinned {
                "置顶任务"
            } else {
                "取消置顶"
            },
            target,
            String::new(),
        ),
        Action::Watch { target, recurring } => {
            let task = catalog_task(app, target).await?;
            track_catalog_sources(app, scope, task.project.into_iter().collect())?;
            let detail = if *recurring {
                "持续关注"
            } else {
                "下次结束时提醒"
            };
            return Ok((
                "关注任务".into(),
                format!("《{}》{detail}", task.summary.title),
            ));
        }
        Action::Unwatch { target } => return Ok(("取消关注".into(), format!("任务编号 {target}"))),
        Action::WatchFile { target, path } => {
            let task = file_watch_task(app, scope, target).await?;
            file_watch_path(app, &task, path)?;
            return Ok((
                "关注文件变化".into(),
                format!("《{}》中的 {path}", task.title),
            ));
        }
        Action::UnwatchFile { watch_id } => {
            let _file = read_store()?
                .file_watches
                .into_iter()
                .find(|watch| watch.id == *watch_id && watch.audience == "local")
                .ok_or("未找到这项文件关注")?;
            return Ok(("停止关注文件".into(), format!("关注编号 {watch_id}")));
        }
        Action::Schedule { time } => {
            if time.is_empty() || !check_clock(time) {
                return Err("请指定本机时间 HH:MM".into());
            }
            return Ok((
                "定时任务汇总".into(),
                format!("每天 {time}，按本机时区汇报"),
            ));
        }
        Action::Unschedule { schedule_id } => {
            let schedule = read_store()?
                .schedules
                .into_iter()
                .find(|entry| entry.id == *schedule_id && entry.audience == "local")
                .ok_or("未找到这项定时汇总")?;
            return Ok(("取消定时汇总".into(), format!("每天 {}", schedule.time)));
        }
        Action::LinkProject { target, project_id } => {
            let task = target_task(app, scope, target).await?;
            let project = allowed_project(scope, project_id)?;
            return Ok((
                "移入项目".into(),
                format!(
                    "《{}》→《{project}》\n任务编号 {}",
                    task.title, task.session_id
                ),
            ));
        }
        Action::Restore { target } => {
            let task = checked_task(app, scope, target, true).await?;
            return Ok((
                "恢复归档任务".into(),
                format!("《{}》\n任务编号 {}", task.title, task.session_id),
            ));
        }
        Action::Remember { key, value } => {
            if key.trim().is_empty()
                || key.chars().count() > 80
                || value.chars().count() > 1000
                || key.contains('\0')
                || value.contains('\0')
            {
                return Err("记忆名称或内容不合法".into());
            }
            return Ok(("保存助理记忆".into(), format!("{key}：{value}")));
        }
        Action::Forget { key } => return Ok(("移除助理记忆".into(), key.clone())),
        Action::File { target, file_id } => {
            let source = if scope.session_id.as_deref() != Some(target) {
                let task = target_task(app, scope, target).await?;
                format!("任务《{}》\n任务编号 {}", task.title, task.session_id)
            } else {
                "当前助理对话".into()
            };
            let file = find_file(app, target, file_id)?;
            return Ok(("发送到绑定微信".into(), format!("{}\n{source}", file.name)));
        }
    };
    if detail.len() > 32_000 || detail.contains('\0') {
        return Err("操作说明过长或无效".into());
    }
    let task = target_task(app, scope, target).await?;
    Ok((
        format!("{verb}《{}》", task.title),
        format!("任务编号 {}\n{detail}", task.session_id),
    ))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ReadQuery(ReadQueryKind);

#[derive(Debug, PartialEq, Eq)]
enum ReadQueryKind {
    Tasks(TaskListQuery),
    Projects(project_query::ProjectQuery),
}

impl ReadQuery {
    pub(crate) fn is_project(&self) -> bool {
        matches!(self.0, ReadQueryKind::Projects(_))
    }

    pub(crate) fn parse(message: &str) -> Option<Self> {
        TaskListQuery::parse(message)
            .map(ReadQueryKind::Tasks)
            .or_else(|| project_query::ProjectQuery::parse(message).map(ReadQueryKind::Projects))
            .map(Self)
    }

    /// Both entry points read the desktop account catalog. The audience scopes reply delivery.
    pub(crate) async fn reply(
        self,
        app: &AppHandle,
        session_id: &str,
        prompt_id: &str,
        audience: Option<&str>,
    ) -> Result<(String, Option<Value>), String> {
        match self.0 {
            ReadQueryKind::Tasks(query) => query.reply(app, session_id, prompt_id, audience).await,
            ReadQueryKind::Projects(query) => {
                query.reply(app, session_id, prompt_id, audience).await
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TaskListQuery {
    All,
    Running,
    Archived,
}

fn catalog_widget(title: &str, reply: &str, rows: Vec<Value>) -> Value {
    serde_json::json!({"title":title,"mode":"declarative","fallbackText":reply.chars().take(2000).collect::<String>(),
        "content":{"type":"table","rows":rows}})
}

fn task_status(task: &SessionSummary) -> &'static str {
    match task.status.as_deref() {
        Some("working") => "执行中",
        Some("completed") => "已完成",
        Some("failed") => "失败",
        Some("pending") => "待处理",
        Some("planning") => "规划中",
        Some("awaiting_permission") => "等待权限审批",
        Some("awaiting_answer") => "等待回答",
        Some("awaiting_approval") => "等待批准方案",
        Some("pausing") => "暂停中",
        Some("paused") => "已暂停",
        Some("stopping") => "停止中",
        Some("stopped") => "已停止",
        _ => "状态未知",
    }
}

impl TaskListQuery {
    fn parse(message: &str) -> Option<Self> {
        static TASK_QUERY: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^(?:请)?(?:帮我)?(?:看一下|看看|查一下|查查|查询一下|查询|列出|告诉我)?",
                r"(?:现在|当前|目前)?(?:(?:还有|有)?哪些任务(?<running>(?:还在|正在|在)?(?:执行|运行)(?:中)?)?",
                r"|(?<running_prefix>(?:正在|在)(?:执行|运行)(?:中)?的任务)(?:有哪些)?",
                r"|(?<archived>有哪些(?:已)?归档(?:的)?任务|(?:已)?归档(?:的)?任务(?:有哪些|列表|清单))",
                r"|(?:任务列表|任务清单|任务和状态))$"
            ))
            .expect("valid task list question pattern")
        });
        let question = message
            .trim()
            .trim_end_matches(['？', '?', '。', '！', '!'])
            .trim_end();
        let groups = TASK_QUERY.captures(question)?;
        Some(if groups.name("archived").is_some() {
            Self::Archived
        } else if groups
            .name("running")
            .or_else(|| groups.name("running_prefix"))
            .is_some()
        {
            Self::Running
        } else {
            Self::All
        })
    }

    async fn reply(
        self,
        app: &AppHandle,
        session_id: &str,
        prompt_id: &str,
        audience: Option<&str>,
    ) -> Result<(String, Option<Value>), String> {
        let scope = conversation_for_operation(session_id, audience)?;
        check_catalog_audience(&scope)?;
        let mut tasks = catalog_tasks(app, self == Self::Archived).await?;
        if self == Self::Running {
            tasks.retain(|task| task.summary.status.as_deref() == Some("working"));
        }
        let summaries: Vec<_> = tasks.iter().map(|task| &task.summary).collect();
        let (reply, shown) = self.format(summaries);
        let widget = (scope.audience == "local" && shown > 0).then(|| {
            let rows: Vec<_> = tasks.iter().take(shown).map(|task| {
                let task = &task.summary;
                serde_json::json!({"任务":crate::weixin::weixin_list_label(&task.title,160),"状态":task_status(task)})
            }).collect();
            catalog_widget("任务列表",&reply,rows)
        });
        if scope.audience != "local" {
            let projects = tasks
                .into_iter()
                .take(shown)
                .filter_map(|task| task.project)
                .collect();
            crate::weixin::scope_project_reply(
                app,
                session_id,
                prompt_id,
                &scope.audience,
                projects,
                true,
            )?;
        }
        Ok((reply, widget))
    }

    fn format(self, tasks: Vec<&SessionSummary>) -> (String, usize) {
        use std::fmt::Write;

        if tasks.is_empty() {
            let empty = match self {
                Self::All => "当前没有可查看的任务。",
                Self::Running => "当前可查看的任务中没有正在执行的任务。",
                Self::Archived => "当前没有可查看的归档任务。",
            };
            return (empty.into(), 0);
        }
        let kind = match self {
            Self::All => "可查看的任务",
            Self::Running => "正在执行的任务",
            Self::Archived => "归档任务",
        };
        let mut reply = format!("{kind}共 {} 个。\n", tasks.len());
        for (index, task) in tasks.iter().enumerate() {
            let title = crate::weixin::weixin_list_label(&task.title, 160);
            let title = if title.is_empty() {
                "未命名任务"
            } else {
                &title
            };
            let title = title.replace('<', "＜").replace('>', "＞");
            let status = task_status(task);
            let row = format!("\n- {title}（{status}）");
            if reply.len() + row.len() > crate::weixin::MAX_REPLY_BYTES - 128 {
                let _ = write!(reply, "\n\n本次显示前 {index} 个任务。");
                return (reply, index);
            }
            reply.push_str(&row);
        }
        (reply, tasks.len())
    }
}

async fn task_context(
    app: &AppHandle,
    scope: &Conversation,
    args: &Value,
) -> Result<Value, String> {
    if args.get("workspaces").and_then(Value::as_bool) == Some(true) {
        check_catalog_audience(scope)?;
        return Ok(json!({"workspaces": task_workspaces(app)}));
    }
    if args.get("watches").and_then(Value::as_bool) == Some(true) {
        let catalogue = catalog_tasks(app, false).await?;
        let known: HashSet<_> = catalogue
            .iter()
            .map(|task| task.summary.session_id.as_str())
            .collect();
        let store = read_store()?;
        let watches = store
            .watches
            .into_iter()
            .filter(|watch| watch.audience == "local" && known.contains(watch.session_id.as_str()))
            .collect::<Vec<_>>();
        let file_watches: Vec<_> = store.file_watches.into_iter()
            .filter(|watch| watch.audience == "local" && known.contains(watch.session_id.as_str()))
            .map(|watch| json!({"watchId": watch.id, "taskId": watch.session_id, "path": watch.relative_path}))
            .collect();
        let sources = catalogue
            .iter()
            .filter(|task| {
                watches
                    .iter()
                    .any(|watch| watch.session_id == task.summary.session_id)
                    || file_watches
                        .iter()
                        .any(|watch| watch["taskId"] == task.summary.session_id)
            })
            .filter_map(|task| task.project.clone())
            .collect();
        track_catalog_sources(app, scope, sources)?;
        return Ok(json!({"watches": watches, "fileWatches": file_watches}));
    }
    if args.get("schedules").and_then(Value::as_bool) == Some(true) {
        let schedules = read_store()?
            .schedules
            .into_iter()
            .filter(|entry| entry.audience == "local")
            .collect::<Vec<_>>();
        return Ok(json!({"schedules": schedules}));
    }
    if args.get("memories").and_then(Value::as_bool) == Some(true) {
        return Ok(json!({"memories": memory_values()?}));
    }
    if args.get("projects").and_then(Value::as_bool) == Some(true) {
        let session = scope.session_id.as_deref().ok_or("助理会话已失效")?;
        let prompt = live_prompt(session).ok_or("当前回合已结束")?;
        let (projects, targets) =
            project_query::catalog_metadata(app, args["projectStats"] == true).await?;
        let sources = targets
            .iter()
            .filter_map(|item| item.team.clone())
            .collect();
        track_catalog_sources(app, scope, sources)?;
        let mut running = RUNNING.get_or_init(Default::default).lock().unwrap();
        let live = running
            .get_mut(session)
            .filter(|live| live.active.as_ref() == Some(&prompt))
            .ok_or("当前回合已变化")?;
        live.projects = targets;
        return Ok(projects);
    }
    let tasks = catalog_tasks(app, args["archived"] == true).await?;
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if query.len() > 1024 {
        return Err("搜索词过长".into());
    }
    let target = args.get("target").and_then(Value::as_str);
    let status = args.get("status").and_then(Value::as_str);
    let hits = if query.is_empty() {
        Vec::new()
    } else {
        crate::agent_admin::session_search(
            app.state::<crate::shell_fs::FilesystemAccess>(),
            app.state::<HarnessState>(),
            query.into(),
            None,
            Some(100),
        )
        .await
        .unwrap_or_default()
    };
    if scope.audience != "local" {
        crate::weixin::assistant_authorization(&scope.audience)?;
    }
    let needle = query.to_lowercase();
    let suite = if target.is_some() || status == Some("waiting") {
        Some(
            commands::agent_list_pending_interactions(
                app.state(),
                app.state(),
                app.state(),
                app.state(),
                target.map(str::to_owned),
            )
            .await?,
        )
    } else {
        None
    };
    let mut results = Vec::new();
    let mut sources = Vec::new();
    for CatalogTask {
        summary: task,
        project,
    } in tasks.into_iter().filter(|entry| {
        let task = &entry.summary;
        target.is_none_or(|id| id == task.session_id)
            && status.is_none_or(|status| {
                if status == "waiting" {
                    matches!(
                        task.status.as_deref(),
                        Some("awaiting_permission" | "awaiting_answer" | "awaiting_approval")
                    )
                } else {
                    Some(status) == task.status.as_deref()
                }
            })
    }) {
        let hit = hits.iter().find(|hit| hit.session_id == task.session_id);
        let can_read_transcript = project.is_none()
            || ((hit.is_some() || target.is_some())
                && crate::org::require_assistant_task_access(app, &task.session_id)
                    .await
                    .is_ok());
        let snippet = if can_read_transcript && hit.is_some() {
            crate::sessions::public_task_reply(&task.session_id, &task.cwd, Some(query))
                .ok()
                .flatten()
        } else {
            None
        };
        if !query.is_empty()
            && !task.title.to_lowercase().contains(&needle)
            && !task.cwd.to_lowercase().contains(&needle)
            && snippet.is_none()
        {
            continue;
        }
        if project.is_some() && can_read_transcript && (snippet.is_some() || target.is_some()) {
            remember_project_source(
                scope.session_id.as_deref().ok_or("助理会话已失效")?,
                &task.session_id,
            )?;
        }
        sources.extend(project);
        let interactions = suite.as_ref().map(|suite| json!({
            "permissions": suite.permissions.iter().filter(|entry| entry.session_id == task.session_id).count(),
            "questions": suite.questions.iter().filter(|entry| entry.session_id == task.session_id).count(),
            "plans": suite.plan_approvals.iter().filter(|entry| entry.session_id == task.session_id).count(),
        }));
        let latest_reply = target
            .filter(|_| can_read_transcript)
            .map(|_| crate::sessions::public_task_reply(&task.session_id, &task.cwd, None))
            .transpose();
        let (latest_reply, history_error) = match latest_reply {
            Ok(reply) => (reply.flatten(), None),
            Err(error) => (None, Some(error)),
        };
        results.push(
            json!({"task": task, "snippet": snippet, "pending": interactions,
            "latestReply": latest_reply, "historyError": history_error}),
        );
        if results.len() == 30 {
            break;
        }
    }
    track_catalog_sources(app, scope, sources)?;
    Ok(json!({"tasks": results}))
}

fn track_catalog_sources(
    app: &AppHandle,
    scope: &Conversation,
    sources: Vec<crate::org::ProjectSessionBinding>,
) -> Result<(), String> {
    if sources.is_empty() {
        return Ok(());
    }
    let session = scope.session_id.as_deref().ok_or("助理会话已失效")?;
    if scope.audience != "local" {
        let prompt = live_prompt(session).ok_or("当前回合已结束")?;
        crate::weixin::scope_project_reply(
            app,
            session,
            &prompt,
            &scope.audience,
            sources.clone(),
            false,
        )?;
    }
    save_catalog_sources(session, sources)
}

fn save_catalog_sources(
    session: &str,
    sources: Vec<crate::org::ProjectSessionBinding>,
) -> Result<(), String> {
    update(|store| {
        let conversation = store
            .conversations
            .iter_mut()
            .find(|entry| entry.session_id.as_deref() == Some(session))
            .ok_or("助理会话已失效")?;
        for source in sources {
            if !conversation.catalog_sources.contains(&source) {
                conversation.catalog_sources.push(source);
            }
        }
        Ok(())
    })
}

async fn make_audio(
    app: &AppHandle,
    scope: &Conversation,
    session_id: &str,
    title: &str,
    text: &str,
) -> Result<Value, String> {
    use sha2::{Digest, Sha256};
    let cwd = commands::trusted_existing_session_cwd(
        &app.state::<HarnessState>(),
        &app.state(),
        session_id,
        Some(&scope.cwd),
    )?;
    let safe_title = crate::document_export::safe_file_title(title);
    let filename = format!("{safe_title}-{}.wav", Uuid::now_v7().simple());
    let path = cwd.join(&filename);
    let job = tempfile::tempdir().map_err(|error| error.to_string())?;
    crate::paths::harden_private_dir(job.path())?;
    let script_input = job.path().join("text.txt");
    let audio = job.path().join("speech.wav");
    crate::paths::write_private_file(&script_input, text.as_bytes())?;
    let chinese = text
        .chars()
        .any(|character| matches!(character, '\u{3400}'..='\u{9fff}'));
    synthesize(&script_input, &audio, chinese).await?;
    let bytes = crate::shell_fs::read_regular_file_bounded(&audio, 64 * 1024 * 1024)?;
    if bytes.len() < 44 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("语音合成没有生成有效的 WAV 文件".into());
    }
    crate::paths::write_private_file(&path, &bytes)?;
    let file = DeliveryFile {
        path: path.to_string_lossy().into_owned(),
        name: filename,
        sha256: Some(format!("{:x}", Sha256::digest(&bytes))),
    };
    save_file(OwnedFile {
        session_id: session_id.into(),
        delivery: file.clone(),
        size: bytes.len() as u64,
    })?;
    crate::weixin::attach_assistant_file(app, session_id, file.clone(), false);
    Ok(
        json!({"id":file_id(&file),"path":file.path,"name":file.name,"format":"wav","size":bytes.len()}),
    )
}

async fn synthesize(input: &Path, output: &Path, chinese: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = tokio::process::Command::new("/usr/bin/say");
        command
            .args(["--file-format=WAVE", "--data-format=LEI16@22050", "-f"])
            .arg(input)
            .arg("-o")
            .arg(output);
        if chinese {
            let mut voices = tokio::process::Command::new("/usr/bin/say");
            voices.args(["-v", "?"]).kill_on_drop(true);
            let result = tokio::time::timeout(std::time::Duration::from_secs(10), voices.output())
                .await
                .map_err(|_| "读取系统语音超时")?
                .map_err(|_| "无法读取系统语音")?;
            let catalog = String::from_utf8_lossy(&result.stdout);
            let voice = catalog
                .lines()
                .filter_map(|line| line.split_once("zh_CN").map(|(name, _)| name.trim()))
                .filter(|name| !name.is_empty())
                .min_by_key(|name| name.len())
                .ok_or("系统没有可用的普通话语音")?;
            command.args(["-v", voice]);
        }
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = tokio::process::Command::new("powershell.exe");
        command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; try { if ($env:ECHO_ASSISTANT_AUDIO_LANG -eq 'zh-CN') { $s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet, [System.Speech.Synthesis.VoiceAge]::NotSet, 0, [Globalization.CultureInfo]::GetCultureInfo('zh-CN')) }; $s.SetOutputToWaveFile($env:ECHO_ASSISTANT_AUDIO_OUTPUT); $s.Speak([IO.File]::ReadAllText($env:ECHO_ASSISTANT_AUDIO_INPUT)) } finally { $s.Dispose() }"])
            .env("ECHO_ASSISTANT_AUDIO_LANG", if chinese { "zh-CN" } else { "" })
            .env("ECHO_ASSISTANT_AUDIO_INPUT", input).env("ECHO_ASSISTANT_AUDIO_OUTPUT", output);
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = {
        let mut command = tokio::process::Command::new("espeak-ng");
        if chinese {
            command.args(["-v", "cmn"]);
        }
        command.arg("-f").arg(input).arg("-w").arg(output);
        command
    };
    command
        .kill_on_drop(true)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let status = tokio::time::timeout(std::time::Duration::from_secs(120), command.status())
        .await
        .map_err(|_| "语音合成超时")?
        .map_err(|_| "当前系统语音合成服务不可用")?;
    if status.success() {
        Ok(())
    } else {
        Err("系统语音合成失败，请检查已安装的语音".into())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DigestSchedule {
    id: String,
    audience: String,
    time: String,
    last_day: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    id: String,
    audience: String,
    source_session: Option<String>,
    body: String,
    #[serde(default)]
    related_session: Option<String>,
}

fn is_account_notice(notice: &Notice, audience: &str) -> bool {
    notice.audience == ACCOUNT_NOTICE || notice.audience == "local" || notice.audience == audience
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ChatDelivery {
    #[default]
    Desktop,
    Waiting,
    Queued,
    Sent,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatUpdate {
    id: String,
    session_id: String,
    source_session: Option<String>,
    #[serde(default)]
    related_session: Option<String>,
    body: String,
    at: String,
    delivery: ChatDelivery,
    delivery_error: Option<String>,
    #[serde(default)]
    read: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryReceipt {
    audience: String,
    project: String,
    prompt: String,
    created_at: chrono::DateTime<chrono::Utc>,
}

static CHAT_VISIBLE: AtomicBool = AtomicBool::new(false);
const MAX_ACTIVE_CHAT_UPDATES: usize = 160;

fn chat_history_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("assistant-chat-history.sqlite")
}

fn conversation_chat_updates(
    session_id: &str,
    mut active: Vec<ChatUpdate>,
    archive_limit: i64,
    mark_read: bool,
) -> Result<Vec<ChatUpdate>, String> {
    active.retain(|entry| entry.session_id == session_id);
    let Some(connection) = chat_history::open(&chat_history_path(), false)? else {
        return Ok(active);
    };
    if mark_read {
        chat_history::mark_read(&connection, session_id)?;
    }
    let mut history = chat_history::list(&connection, session_id, archive_limit)?;
    // The archive commits before the active state is rewritten. If the latter
    // failed, prefer the active receipt and show the message once.
    let active_ids: HashSet<_> = active.iter().map(|entry| entry.id.as_str()).collect();
    history.retain(|entry| !active_ids.contains(entry.id.as_str()));
    history.extend(active);
    history.sort_by(|left, right| left.at.cmp(&right.at));
    Ok(history)
}

fn archive_completed_chat_updates(store: &mut Store, path: &Path) -> Result<(), String> {
    let mut archived = Vec::new();
    while store.chat_updates.len() > MAX_ACTIVE_CHAT_UPDATES
        || serde_json::to_vec(store)
            .map_err(|error| error.to_string())?
            .len() as u64
            > MAX_STATE_BYTES
    {
        let index = store
            .chat_updates
            .iter()
            .position(|entry| matches!(entry.delivery, ChatDelivery::Desktop | ChatDelivery::Sent))
            .ok_or("等待投递的 Echo 消息已达上限")?;
        archived.push(store.chat_updates.remove(index));
    }
    if !archived.is_empty() {
        let mut connection = chat_history::open(path, true)?.ok_or("Echo 消息历史未创建")?;
        chat_history::save(&mut connection, &archived)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn assistant_chat_visible(visible: bool) {
    CHAT_VISIBLE.store(visible, Ordering::Relaxed);
}

pub(crate) fn chat_foreground(app: &AppHandle) -> bool {
    CHAT_VISIBLE.load(Ordering::Relaxed)
        && app.get_webview_window("main").is_some_and(|window| {
            window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false)
        })
}

#[tauri::command]
pub(crate) async fn assistant_chat_updates(
    app: AppHandle,
    session_id: String,
    mark_read: bool,
) -> Result<Vec<ChatUpdate>, String> {
    let entries = tauri::async_runtime::spawn_blocking(move || {
        let snapshot = read_store()?;
        let mut ids: Vec<_> = previous_conversations(&snapshot, &session_id)
            .into_iter()
            .filter_map(|entry| entry.session_id)
            .collect();
        ids.push(session_id);
        let selected = |entry: &ChatUpdate| ids.contains(&entry.session_id);
        let active = if mark_read
            && snapshot
                .chat_updates
                .iter()
                .any(|entry| selected(entry) && !entry.read)
        {
            update(|store| {
                Ok(store
                    .chat_updates
                    .iter_mut()
                    .filter(|entry| selected(entry))
                    .map(|entry| {
                        entry.read = true;
                        entry.clone()
                    })
                    .collect())
            })?
        } else {
            snapshot.chat_updates
        };
        let mut entries = Vec::new();
        for id in &ids {
            entries.extend(conversation_chat_updates(
                id,
                active.clone(),
                -1,
                mark_read,
            )?);
        }
        entries.sort_by(|a, b| a.at.cmp(&b.at));
        Ok::<_, String>(entries)
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(readable_updates(&app, entries).await)
}

async fn readable_updates(app: &AppHandle, entries: Vec<ChatUpdate>) -> Vec<ChatUpdate> {
    let reader = crate::org::AssistantProjectReader::current(app).await;
    let mut snapshots = HashMap::new();
    let mut visible = Vec::new();
    for entry in entries {
        let mut contains_team_content = false;
        let mut allowed = true;
        for session in entry.source_session.iter().chain(&entry.related_session) {
            match crate::org::project_binding(session) {
                Ok(Some(binding)) => {
                    contains_team_content = true;
                    let Some(reader) = &reader else {
                        allowed = false;
                        break;
                    };
                    if !reader.can_read(&binding, &mut snapshots).await
                        || snapshots[&binding.project_id]
                            .as_ref()
                            .is_none_or(|project| project["role"] == "viewer")
                    {
                        allowed = false;
                        break;
                    }
                }
                Ok(None) => {}
                Err(_) => {
                    allowed = false;
                    break;
                }
            }
        }
        if allowed {
            visible.push((entry, contains_team_content));
        }
    }
    let account_changed = match reader {
        Some(reader) => reader.check_current().await.is_err(),
        None => false,
    };
    visible
        .into_iter()
        .filter_map(|(entry, team)| (!account_changed || !team).then_some(entry))
        .collect()
}

#[tauri::command]
pub(crate) fn assistant_unread_count() -> Result<usize, String> {
    let snapshot = read_store()?;
    let Some(session) =
        active_conversation(&snapshot).and_then(|entry| entry.session_id.as_deref())
    else {
        return Ok(0);
    };
    let mut ids: Vec<_> = previous_conversations(&snapshot, session)
        .into_iter()
        .filter(|entry| !entry.audience.starts_with("retired-restricted:"))
        .filter_map(|entry| entry.session_id)
        .collect();
    ids.push(session.into());
    let active: std::collections::HashMap<_, _> = snapshot
        .chat_updates
        .iter()
        .filter(|entry| ids.contains(&entry.session_id))
        .map(|entry| (entry.id.as_str(), entry.read))
        .collect();
    let unread = active.values().filter(|read| !**read).count();
    let Some(connection) = chat_history::open(&chat_history_path(), false)? else {
        return Ok(unread);
    };
    let mut unread = unread;
    for id in ids {
        unread += chat_history::unread_ids(&connection, &id)?
            .into_iter()
            .filter(|id| !active.contains_key(id.as_str()))
            .count();
    }
    Ok(unread)
}

pub(crate) fn turn_lock(session_id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let mut locks = SEND_LOCKS.get_or_init(Default::default).lock().unwrap();
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(session_id).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    let lock = std::sync::Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(session_id.into(), std::sync::Arc::downgrade(&lock));
    lock
}

/// A posted request counts as busy, but only the actor's promotion chooses
/// the stop target. A follow-up may still be rejected before it starts.
#[derive(Default)]
struct LivePrompts {
    posted: std::collections::HashMap<String, Uuid>,
    file_creations: std::collections::HashMap<String, Vec<&'static str>>,
    account_generations: HashMap<String, u64>,
    weixin_audience: Option<String>,
    projects: Vec<project_dispatch::Destination>,
    active: Option<String>,
    last_terminal: Option<&'static str>,
}

impl LivePrompts {
    fn promote(&mut self, prompt: &str, token: Uuid) -> bool {
        if self.posted.get(prompt) != Some(&token) {
            return false;
        }
        self.projects.clear();
        self.active = Some(prompt.into());
        self.last_terminal = None;
        true
    }

    fn settle(&mut self, prompt: &str, status: &'static str) -> Option<&'static str> {
        self.posted.remove(prompt)?;
        self.account_generations.remove(prompt);
        self.file_creations.remove(prompt);
        if self.active.as_deref() == Some(prompt) {
            self.projects.clear();
            self.active = None;
            self.last_terminal = Some(status);
        }
        self.posted
            .is_empty()
            .then(|| self.last_terminal.take().unwrap_or(status))
    }
}

pub(crate) fn has_live_prompt(session_id: &str) -> bool {
    RUNNING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .contains_key(session_id)
}

pub(crate) fn prompt_audience(session_id: &str) -> Option<String> {
    RUNNING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .get(session_id)
        .and_then(|live| live.weixin_audience.clone())
}

fn requested_creation_formats(text: &str) -> Vec<&'static str> {
    let text = text.trim().to_ascii_lowercase();
    let text = text.strip_prefix("请").unwrap_or(&text).trim_start();
    let text = ["帮我", "给我"]
        .into_iter()
        .find_map(|prefix| text.strip_prefix(prefix))
        .unwrap_or(text)
        .trim_start();
    let starts_creation = ["做", "制作", "生成", "新建", "创建", "写"]
        .iter()
        .any(|verb| text.starts_with(verb));
    let veto = [
        "不要",
        "不用",
        "无需",
        "先别",
        "禁止",
        "覆盖",
        "替换",
        "删除",
        "先确认",
    ];
    if !starts_creation
        || text.contains(['\n', '；', ';'])
        || veto.iter().any(|word| text.contains(word))
    {
        return Vec::new();
    }
    let words = text
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .collect::<Vec<_>>();
    [
        (
            "pptx",
            words.contains(&"ppt")
                || words.contains(&"pptx")
                || text.contains("演示文稿")
                || text.contains("幻灯片"),
        ),
        ("md", words.contains(&"markdown") || words.contains(&"md")),
        (
            "txt",
            words.contains(&"txt") || text.contains("纯文本") || text.contains("文本文件"),
        ),
        ("csv", words.contains(&"csv")),
        ("json", words.contains(&"json")),
    ]
    .into_iter()
    .filter_map(|(format, requested)| requested.then_some(format))
    .collect()
}

pub(crate) fn permits_requested_creation(app: &AppHandle, session_id: &str, format: &str) -> bool {
    let audience = {
        let running = RUNNING.get_or_init(Default::default).lock().unwrap();
        running.get(session_id).and_then(|live| {
            let formats = live.file_creations.get(live.active.as_deref()?)?;
            formats
                .contains(&format)
                .then(|| live.weixin_audience.clone())
        })
    };
    audience.is_some_and(|audience| {
        audience.is_none_or(|audience| {
            crate::weixin::assistant_authorization(&audience)
                .is_ok_and(|authorization| authorization.check_session(app, session_id).is_ok())
        })
    })
}

pub(crate) fn live_prompt(session_id: &str) -> Option<String> {
    RUNNING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .get(session_id)
        .and_then(|live| live.active.clone())
}

pub(crate) fn clear_running() {
    let _write = STATUS_WRITES.lock().unwrap();
    RUNNING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .clear();
    handoff::invalidate(None);
}

pub(crate) fn post_prompt<T>(
    session_id: &str,
    prompt: &str,
    token: Uuid,
    weixin_audience: Option<String>,
    assistant_request: Option<&str>,
    enqueue: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut running = RUNNING.get_or_init(Default::default).lock().unwrap();
    let live = running.entry(session_id.into()).or_default();
    if !live.posted.is_empty() && (live.weixin_audience.is_some() || weixin_audience.is_some()) {
        return Err("Echo 正在处理上一条消息，请稍后重试".into());
    }
    if live.posted.contains_key(prompt) {
        return Err("该消息正在处理，请等待当前发送结束".into());
    }
    live.weixin_audience = weixin_audience;
    live.posted.insert(prompt.into(), token);
    if let Some(request) = assistant_request {
        live.account_generations
            .insert(prompt.into(), crate::org::knowledge_account_generation());
        let formats = requested_creation_formats(request);
        if !formats.is_empty() {
            live.file_creations.insert(prompt.into(), formats);
        }
    }
    // Only the synchronous, unbounded ACP send runs inside this critical
    // section. No completion or promotion can slip past registration.
    match enqueue() {
        Ok(response) => Ok(response),
        Err(error) => {
            live.posted.remove(prompt);
            live.file_creations.remove(prompt);
            live.account_generations.remove(prompt);
            if live.posted.is_empty() {
                running.remove(session_id);
            }
            Err(error)
        }
    }
}

pub(crate) fn promote_prompt(session_id: &str, prompt: &str, token: Uuid, commit: impl FnOnce()) {
    let mut running = RUNNING.get_or_init(Default::default).lock().unwrap();
    if running
        .get_mut(session_id)
        .is_some_and(|live| live.promote(prompt, token))
    {
        commit();
    }
}

pub(crate) fn observe_posted(session_id: &str, prompt: &str, token: Uuid) {
    let _write = STATUS_WRITES.lock().unwrap();
    let running = RUNNING.get_or_init(Default::default).lock().unwrap();
    if running.get(session_id).is_some_and(|live| {
        live.active.as_deref().is_none_or(|active| active == prompt)
            && live.posted.get(prompt) == Some(&token)
    }) {
        drop(running);
        persist_task_status(session_id, "working");
    }
}

/// The response path owns failures and requests removed without a public
/// completion. A late response must not remove a new posting with the same id.
pub(crate) fn settle_posting(
    session_id: &str,
    prompt: &str,
    token: Option<Uuid>,
    status: &'static str,
) {
    let _write = STATUS_WRITES.lock().unwrap();
    let mut running = RUNNING.get_or_init(Default::default).lock().unwrap();
    let Some(live) = running.get_mut(session_id) else {
        return;
    };
    if let Some(token) = token {
        if live.posted.get(prompt) != Some(&token)
            || (status == "stopped" && live.active.as_deref() == Some(prompt))
        {
            return;
        }
    }
    if status != "completed" {
        if let Some(token) = live.posted.get(prompt) {
            handoff::invalidate(Some(*token));
        }
    }
    if let Some(terminal) = live.settle(prompt, status) {
        running.remove(session_id);
        drop(running);
        persist_task_status(session_id, terminal);
    }
}

fn persist_task_status(session_id: &str, status: &str) {
    if let Err(error) =
        crate::meta::set_session_status(session_id, status, &chrono::Utc::now().to_rfc3339())
    {
        tracing::debug!(%error, %session_id, "could not persist native task status");
    }
}

pub(crate) fn observe_completion(
    app: &AppHandle,
    complete: &crate::harness::bridge::CompleteEvent,
    status: &'static str,
) {
    settle_posting(&complete.session_id, &complete.prompt_id, None, status);
    let tracked = read_store().is_ok_and(|store| {
        store
            .watches
            .iter()
            .any(|watch| watch.session_id == complete.session_id)
            || store.actions.iter().any(|item| {
                matches!(&item.progress, ActionProgress::Sending {dispatch, ..}
                    if dispatch.matches(&complete.session_id, &complete.prompt_id))
            })
    });
    if !tracked {
        return;
    }
    let body = match status {
        "completed" => {
            crate::weixin::completed_reply_excerpt(app, &complete.session_id, &complete.prompt_id)
                .map(|text| format!("最近一轮已完成。结果摘录：\n{text}"))
                .unwrap_or_else(|| "最近一轮已完成，可以打开任务查看成果。".into())
        }
        "stopped" => "最近一轮已停止。".into(),
        "paused" => "最近一轮已暂停，可以打开任务继续。".into(),
        _ => "最近一轮未能完成，可以打开任务查看原因。".into(),
    };
    let result = update(|store| {
        let owner =
            record_dispatched_result(store, &complete.session_id, &complete.prompt_id, &body);
        for watch in store.watches.iter_mut().filter(|watch| {
            watch.session_id == complete.session_id
                && watch.last_prompt_id.as_deref() != Some(&complete.prompt_id)
        }) {
            watch.last_prompt_id = Some(complete.prompt_id.clone());
            if owner.is_none() && watch.audience == "local" {
                store.notices.push(Notice {
                    id: Uuid::now_v7().to_string(),
                    audience: ACCOUNT_NOTICE.into(),
                    source_session: Some(complete.session_id.clone()),
                    body: body.clone(),
                    related_session: None,
                });
            }
        }
        store.watches.retain(|watch| {
            watch.audience != "local" || watch.recurring || watch.session_id != complete.session_id
        });
        Ok(())
    });
    if let Err(error) = result {
        tracing::warn!(%error, "could not record assistant watch notice");
    }
}

fn task_is_open(task: &SessionSummary) -> bool {
    matches!(
        task.status.as_deref(),
        Some(
            "working"
                | "planning"
                | "paused"
                | "awaiting_permission"
                | "awaiting_answer"
                | "awaiting_approval"
        )
    )
}

fn points_to_task(result: &str, title: &str) -> bool {
    let key = |text: &str| {
        text.chars()
            .filter(|character| character.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    let title = key(title);
    title.chars().count() >= 5 && key(result).contains(&title)
}

pub(crate) async fn observe_project_result(
    app: &AppHandle,
    session_id: &str,
    prompt: &str,
    result: &str,
) -> Result<(), String> {
    let snapshot = read_store()?;
    if snapshot.preferences.proactive != ProactiveMode::On {
        return Ok(());
    }
    let Some(source) = crate::sessions::find_session_summary(session_id)?
        .filter(|task| !task.hidden && task.archived != Some(true))
    else {
        return Ok(());
    };
    let Some(project) = source
        .project_id
        .as_deref()
        .filter(|project| !project.is_empty())
    else {
        return Ok(());
    };
    let audience = crate::weixin::assistant_audience()?.unwrap_or_else(|| "local".into());
    if current_session(&audience)?.is_none()
        || snapshot
            .watches
            .iter()
            .any(|watch| watch.audience == "local" && watch.session_id == session_id)
        || snapshot.notices.iter().any(|notice| {
            is_account_notice(notice, &audience)
                && notice.source_session.as_deref() == Some(session_id)
        })
    {
        return Ok(());
    }
    let tasks = list_tasks(app, &audience).await?;
    if !tasks.iter().any(|task| task.session_id == session_id) {
        return Ok(());
    }
    let fresh_since = chrono::Utc::now() - chrono::Duration::days(7);
    let ignored = |id: &str| {
        snapshot
            .ignored_discoveries
            .iter()
            .any(|(scope, target)| scope == "local" && target == id)
    };
    let Some(target) = tasks
        .iter()
        .filter(|task| task.session_id != session_id && task.project_id.as_deref() == Some(project))
        .filter(|task| {
            task_is_open(task) && !ignored(&task.session_id) && points_to_task(result, &task.title)
        })
        .filter(|task| {
            task.updated_at
                .as_deref()
                .and_then(|stamp| chrono::DateTime::parse_from_rfc3339(stamp).ok())
                .is_some_and(|stamp| stamp >= fresh_since)
        })
        .max_by(|left, right| left.updated_at.cmp(&right.updated_at))
        .filter(|_| !ignored(session_id))
    else {
        return Ok(());
    };
    let excerpt: String = result.trim().chars().take(280).collect();
    if excerpt.chars().count() < 24 {
        return Ok(());
    }
    let now = chrono::Utc::now();
    update(|store| {
        if store.preferences.proactive != ProactiveMode::On
            || store.ignored_discoveries.iter().any(|(scope, id)| {
                scope == "local" && (id == session_id || id == &target.session_id)
            })
            || store.discovery_receipts.iter().any(|item| {
                item.audience == audience
                    && (item.prompt == prompt
                        || (item.project == project
                            && now - item.created_at < chrono::Duration::hours(12)))
            })
        {
            return Ok(());
        }
        if store.discovery_receipts.len() >= 200 {
            store.discovery_receipts.remove(0);
        }
        store.discovery_receipts.push(DiscoveryReceipt {
            audience: audience.clone(),
            project: project.into(),
            prompt: prompt.into(),
            created_at: now,
        });
        store.notices.push(Notice {
            id: Uuid::now_v7().to_string(), audience,
            source_session: Some(session_id.into()), related_session: Some(target.session_id.clone()),
            body: format!("有了新结果。以下是任务输出摘录：\n{excerpt}\n\n同一项目的《{}》还没收尾。需要我看看这份结果是否能帮它推进吗？", target.title),
        });
        Ok(())
    })
}

fn interaction_audiences(store: &Store, session_id: &str) -> HashSet<String> {
    let mut audiences: HashSet<_> = store
        .watches
        .iter()
        .filter(|watch| watch.session_id == session_id && watch.audience == "local")
        .map(|_| ACCOUNT_NOTICE.into())
        .collect();
    for action in &store.actions {
        if matches!(&action.progress, ActionProgress::Sending { dispatch, .. } if dispatch.target == session_id)
        {
            if let Some(scope) = store
                .conversations
                .iter()
                .find(|scope| scope.session_id.as_deref() == Some(&action.session_id))
            {
                audiences.insert(scope.audience.clone());
            }
        }
    }
    audiences
}

pub(crate) fn start(app: &AppHandle) {
    for (event, status, body) in [
        ("agent://permission", "awaiting_permission", "等待权限审批"),
        ("agent://question", "awaiting_answer", "等待用户回答"),
        ("agent://plan-approval", "awaiting_approval", "等待批准方案"),
    ] {
        app.listen(event, move |event| {
            let Ok(payload) = serde_json::from_str::<Value>(event.payload()) else {
                return;
            };
            let (Some(session_id), Some(request_id)) = (
                payload.get("sessionId").and_then(Value::as_str),
                payload.get("requestId").and_then(Value::as_str),
            ) else {
                return;
            };
            persist_task_status(session_id, status);
            if !read_store()
                .is_ok_and(|store| !interaction_audiences(&store, session_id).is_empty())
            {
                return;
            }
            let body = payload
                .pointer("/questions/0/question")
                .and_then(Value::as_str)
                .filter(|question| !question.trim().is_empty())
                .map(|question| {
                    format!("{body}：{}", question.chars().take(240).collect::<String>())
                })
                .unwrap_or_else(|| format!("{body}。可以打开任务处理。"));
            if let Err(error) = update(|store| {
                for audience in interaction_audiences(store, session_id) {
                    let id = format!("interaction-{audience}:{request_id}");
                    if !store.notices.iter().any(|notice| notice.id == id) {
                        store.notices.push(Notice {
                            id,
                            audience,
                            source_session: Some(session_id.into()),
                            body: body.clone(),
                            related_session: None,
                        });
                    }
                }
                Ok(())
            }) {
                tracing::warn!(%error, %request_id, "Echo could not save the interaction update");
            }
        });
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut timer = tokio::time::interval(std::time::Duration::from_secs(15));
        loop {
            timer.tick().await;
            if let Err(error) = tick(&app).await {
                tracing::debug!(%error, "assistant scheduler tick failed");
            }
        }
    });
}

const NOTICE_BATCH: usize = 200;

fn notice_batch(store: &mut Store) -> std::vec::IntoIter<Notice> {
    let count = store.notices.len().min(NOTICE_BATCH);
    let batch = store.notices[..count].to_vec();
    // Rotate pending records so one unavailable connection cannot block later messages.
    store.notices.rotate_left(count);
    batch.into_iter()
}

fn next_notices() -> Result<std::vec::IntoIter<Notice>, String> {
    let mut snapshot = read_store()?;
    if snapshot.notices.len() <= NOTICE_BATCH {
        return Ok(notice_batch(&mut snapshot));
    }
    update(|store| Ok(notice_batch(store)))
}

async fn file_watch_task(
    app: &AppHandle,
    scope: &Conversation,
    target: &str,
) -> Result<SessionSummary, String> {
    let task = target_task(app, scope, target).await?;
    // Watching an arbitrary path keeps reading the file after the turn ends.
    if scope.audience != "local" {
        crate::weixin::assistant_authorization(&scope.audience)?.check_session(app, target)?;
    }
    Ok(task)
}

fn file_watch_path(
    app: &AppHandle,
    task: &SessionSummary,
    relative: &str,
) -> Result<PathBuf, String> {
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let root = access.require_workspace(&task.cwd)?;
    let relative_path = Path::new(relative);
    if relative.len() > 512
        || relative_path.components().next().is_none()
        || !relative_path
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err("请输入任务工作区内的相对文件路径".into());
    }
    let file = access.require_authorized_file(&root.join(relative_path))?;
    if !file.starts_with(&root) {
        return Err("只能关注当前任务工作区内的文件".into());
    }
    Ok(file)
}

fn file_watch_version(
    app: &AppHandle,
    task: &SessionSummary,
    relative: &str,
) -> Result<(String, String), String> {
    use sha2::{Digest, Sha256};
    let file = file_watch_path(app, task, relative)?;
    let bytes = crate::shell_fs::read_regular_file_bounded(&file, 8 * 1024 * 1024)?;
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let excerpt = std::str::from_utf8(&bytes)
        .ok()
        .filter(|value| !value.contains('\0'))
        .map(|value| value.chars().take(1800).collect())
        .unwrap_or_default();
    Ok((digest, excerpt))
}

async fn check_file_watches(app: &AppHandle, watches: Vec<FileWatch>) -> Result<(), String> {
    let catalogue = catalog_tasks(app, false).await?;
    for watch in watches
        .into_iter()
        .filter(|watch| watch.audience == "local")
    {
        let Some(task) = catalogue
            .iter()
            .find(|entry| entry.summary.session_id == watch.session_id)
        else {
            continue;
        };
        if crate::org::require_assistant_task_access(app, &watch.session_id)
            .await
            .is_err()
        {
            continue;
        }
        let Ok((digest, text_excerpt)) =
            file_watch_version(app, &task.summary, &watch.relative_path)
        else {
            continue;
        };
        if digest == watch.digest {
            continue;
        }
        let new_line = text_excerpt.lines().map(str::trim).find(|line| {
            !line.is_empty() && !watch.text_excerpt.lines().any(|old| old.trim() == *line)
        });
        let mut body = format!("你关注的文件 {} 已更新。", watch.relative_path);
        if let Some(line) = new_line {
            body.push_str(&format!(
                "\n新增或修改的内容：{}",
                line.chars().take(180).collect::<String>()
            ));
        }
        body.push_str("\n需要我核对这次修改对任务的影响吗？");
        update(|store| {
            let Some(entry) = store
                .file_watches
                .iter_mut()
                .find(|entry| entry.id == watch.id && entry.digest == watch.digest)
            else {
                return Ok(());
            };
            entry.digest = digest;
            entry.text_excerpt = text_excerpt;
            let prefix = format!("file-{}-", watch.id);
            store
                .notices
                .retain(|notice| !notice.id.starts_with(&prefix));
            store.notices.push(Notice {
                id: format!("{prefix}{}", Uuid::now_v7()),
                audience: ACCOUNT_NOTICE.into(),
                source_session: Some(watch.session_id),
                related_session: None,
                body,
            });
            Ok(())
        })?;
    }
    Ok(())
}

async fn tick(app: &AppHandle) -> Result<(), String> {
    let bound_audience = crate::weixin::assistant_audience().ok().flatten();
    if let Some(audience) = &bound_audience {
        adopt_bound_account_state(audience)?;
    }
    let snapshot = read_store()?;
    if snapshot.preferences.proactive != ProactiveMode::Off && !snapshot.file_watches.is_empty() {
        check_file_watches(app, snapshot.file_watches).await?;
    }
    let now = chrono::Local::now();
    let today = now.date_naive().to_string();
    let time = now.format("%H:%M").to_string();
    for schedule in snapshot.schedules.into_iter().filter(|entry| {
        entry.audience == "local" && snapshot.preferences.proactive != ProactiveMode::Off
    }) {
        if schedule.last_day.as_ref() == Some(&today) || time < schedule.time {
            continue;
        }
        let Ok(tasks) = catalog_tasks(app, false).await else {
            continue;
        };
        let total = tasks.len();
        let mut counts = std::collections::BTreeMap::new();
        for task in tasks {
            *counts
                .entry(task.summary.status.unwrap_or_else(|| "unknown".into()))
                .or_insert(0) += 1;
        }
        let count = |key: &str| counts.get(key).copied().unwrap_or(0);
        let body = format!(
            "任务汇总：共 {total} 项，运行中 {}，待处理 {}，最近一轮已结束 {}，失败 {}，状态未知 {}。",
            count("working") + count("planning"),
            count("awaiting_permission") + count("awaiting_answer") + count("awaiting_approval"),
            count("completed"),
            count("failed"),
            count("unknown")
        );
        update(|store| {
            if let Some(live) = store
                .schedules
                .iter_mut()
                .find(|item| item.id == schedule.id && item.last_day.as_ref() != Some(&today))
            {
                live.last_day = Some(today.clone());
                {
                    store.notices.push(Notice {
                        id: format!("digest-{}-{today}", schedule.id),
                        audience: ACCOUNT_NOTICE.into(),
                        source_session: None,
                        body,
                        related_session: None,
                    });
                }
            }
            Ok(())
        })?;
    }
    for mut notice in next_notices()? {
        let shared = notice.audience == ACCOUNT_NOTICE;
        if shared {
            notice.audience = bound_audience.clone().unwrap_or_else(|| "local".into());
            if let (Some(audience), Some(session)) = (&bound_audience, &notice.source_session) {
                if !crate::weixin::assistant_authorization(audience)
                    .is_ok_and(|auth| auth.check_session(app, session).is_ok())
                {
                    notice.body = "你关注的任务有更新。".into();
                }
            }
        }
        let prefs = &snapshot.preferences;
        if prefs.proactive == ProactiveMode::Off
            || (notice.related_session.is_some() && prefs.proactive != ProactiveMode::On)
        {
            delete_notice(&notice.id)?;
            continue;
        }
        if let Some(target) = notice.related_session.as_deref() {
            let target_open = crate::sessions::find_session_summary(target)?.is_some_and(|task| {
                !task.hidden && task.archived != Some(true) && task_is_open(&task)
            });
            if !target_open
                || crate::org::require_assistant_task_access(app, target)
                    .await
                    .is_err()
            {
                delete_notice(&notice.id)?;
                continue;
            }
        }
        if let (Some(session), Some((_, request))) =
            (notice.source_session.as_deref(), notice.id.split_once(':'))
        {
            use crate::harness::bridge::{Permissions, PlanApprovals, Questions};
            let pending = app
                .state::<Permissions>()
                .list(Some(session))
                .await
                .iter()
                .any(|item| item.request_id == request)
                || app
                    .state::<Questions>()
                    .list(Some(session))
                    .await
                    .iter()
                    .any(|item| item.request_id == request)
                || app
                    .state::<PlanApprovals>()
                    .list(Some(session))
                    .await
                    .iter()
                    .any(|item| item.request_id == request);
            if !pending {
                update(|store| {
                    store.notices.retain(|item| item.id != notice.id);
                    Ok(())
                })?;
                continue;
            }
        }
        let remote = notice.audience != "local";
        if remote
            && crate::weixin::assistant_audience()
                .is_ok_and(|audience| audience.as_ref() != Some(&notice.audience))
        {
            update(|store| {
                store.notices.retain(|item| item.id != notice.id);
                Ok(())
            })?;
            continue;
        }
        let message = if let Some(id) = &notice.source_session {
            let Some(task) = crate::sessions::find_session_summary(id)?
                .filter(|task| !task.hidden && task.archived != Some(true))
            else {
                update(|store| {
                    store.notices.retain(|item| item.id != notice.id);
                    Ok(())
                })?;
                continue;
            };
            if crate::org::require_assistant_task_access(app, id)
                .await
                .is_err()
            {
                continue;
            }
            if remote
                && !shared
                && crate::weixin::assistant_authorization(&notice.audience)
                    .is_ok_and(|authorization| authorization.check_session(app, id).is_err())
            {
                update(|store| {
                    store.notices.retain(|item| item.id != notice.id);
                    Ok(())
                })?;
                continue;
            }
            format!("《{}》{}", task.title, notice.body)
        } else {
            notice.body.clone()
        };
        deliver_notice(app, notice, message).await?;
    }
    Ok(())
}

fn delete_notice(id: &str) -> Result<(), String> {
    update(|store| {
        store.notices.retain(|entry| entry.id != id);
        if let Some(entry) = store.chat_updates.iter_mut().find(|entry| entry.id == id) {
            if entry.delivery == ChatDelivery::Waiting {
                entry.delivery = ChatDelivery::Desktop;
                entry.delivery_error = None;
            }
        }
        Ok(())
    })
}

async fn deliver_notice(app: &AppHandle, notice: Notice, message: String) -> Result<(), String> {
    let Some(session) = current_session(&notice.audience)? else {
        return Ok(());
    };
    if check_read_access(&session, Some(&notice.audience)).is_err() {
        return delete_notice(&notice.id);
    }
    let foreground = chat_foreground(app);
    let entry = update(|store| {
        if !store.notices.iter().any(|pending| pending.id == notice.id) {
            return Ok(None);
        }
        if let Some(existing) = store
            .chat_updates
            .iter()
            .find(|entry| entry.id == notice.id)
        {
            return Ok(Some(existing.clone()));
        }
        let history_path = chat_history_path();
        if let Some(connection) = chat_history::open(&history_path, false)? {
            if let Some(existing) = chat_history::find(&connection, &notice.id)? {
                return Ok(Some(existing));
            }
        }
        let entry = ChatUpdate {
            id: notice.id.clone(),
            session_id: session,
            source_session: notice.source_session.clone(),
            related_session: notice.related_session.clone(),
            body: message.clone(),
            at: chrono::Utc::now().to_rfc3339(),
            delivery: if notice.audience != "local" && !foreground {
                ChatDelivery::Waiting
            } else {
                ChatDelivery::Desktop
            },
            delivery_error: None,
            read: false,
        };
        store.chat_updates.push(entry.clone());
        archive_completed_chat_updates(store, &history_path)?;
        Ok(Some(entry))
    })?;
    let Some(entry) = entry else {
        return Ok(());
    };
    let _ = app.emit("assistant://chat-updated", &entry.session_id);
    if entry.delivery != ChatDelivery::Waiting {
        return delete_notice(&notice.id);
    }
    let projects = notice
        .source_session
        .iter()
        .chain(&notice.related_session)
        .map(|session| crate::org::project_binding(session))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .flatten()
        .collect();
    let result = crate::weixin::notify_assistant(
        &notice.audience,
        &notice.id,
        Some(&entry.session_id),
        &message,
        Some(projects),
    )
    .await;
    update(|store| {
        if let Some(entry) = store
            .chat_updates
            .iter_mut()
            .find(|entry| entry.id == notice.id)
        {
            if entry.delivery == ChatDelivery::Waiting {
                if result.is_ok() {
                    entry.delivery = ChatDelivery::Queued;
                }
                entry.delivery_error = result
                    .as_ref()
                    .err()
                    .map(|error| error.chars().take(160).collect());
            }
        }
        if result.is_ok() {
            store.notices.retain(|item| item.id != notice.id);
        }
        Ok(())
    })?;
    let _ = app.emit("assistant://chat-updated", &entry.session_id);
    Ok(())
}

fn cancel_updates(store: &mut Store, should_cancel: impl Fn(&ChatUpdate) -> bool) -> Vec<String> {
    store
        .chat_updates
        .iter_mut()
        .filter(|entry| {
            matches!(entry.delivery, ChatDelivery::Waiting | ChatDelivery::Queued)
                && should_cancel(entry)
        })
        .map(|entry| {
            entry.delivery = ChatDelivery::Desktop;
            entry.delivery_error = None;
            entry.id.clone()
        })
        .collect()
}

fn settle_cancelled_updates(app: &AppHandle, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    if let Err(error) = crate::weixin::cancel_assistant_updates(ids) {
        tracing::warn!(%error, "Echo could not cancel queued Weixin messages");
    }
    let _ = app.emit("assistant://chat-updated", ());
}

pub(crate) fn report_weixin_delivery(app: &AppHandle, id: &str, result: Result<(), &str>) {
    let error = result
        .err()
        .map(|text| text.chars().take(160).collect::<String>());
    if !read_store().is_ok_and(|store| {
        store.chat_updates.iter().any(|entry| {
            entry.id == id
                && entry.delivery != ChatDelivery::Sent
                && (entry.delivery_error != error || error.is_none())
        })
    }) {
        return;
    }
    let changed = update(|store| {
        let Some(entry) = store.chat_updates.iter_mut().find(|entry| entry.id == id) else {
            return Ok(None);
        };
        if entry.delivery != ChatDelivery::Desktop && entry.delivery != ChatDelivery::Sent {
            if error.is_none() {
                entry.delivery = ChatDelivery::Sent;
            } else {
                entry.delivery = ChatDelivery::Queued;
            }
            entry.delivery_error = error;
            return Ok(Some(entry.session_id.clone()));
        }
        Ok(None)
    });
    if let Ok(Some(session)) = changed {
        let _ = app.emit("assistant://chat-updated", &session);
    }
}

#[derive(Deserialize)]
struct FileManifest {
    name: String,
    sha256: String,
    size: u64,
    parts: Vec<String>,
}

#[tauri::command]
pub(crate) async fn assistant_restore_parts(
    app: AppHandle,
    window: tauri::Window,
    session_id: String,
) -> Result<String, String> {
    let scope = conversation(&session_id)?.ok_or("请在我的助理中重组分卷")?;
    let paths = crate::shell_fs::filesystem_pick_files(
        app.clone(),
        window,
        app.state(),
        Some("同时选择分卷清单和全部分卷".into()),
        None,
        Some(true),
        Some(20),
    )
    .await?;
    if paths.is_empty() {
        return Ok("已取消分卷选择".into());
    }
    let cwd = commands::trusted_existing_session_cwd(
        &app.state::<HarnessState>(),
        &app.state(),
        &session_id,
        Some(&scope.cwd),
    )?;
    let owned =
        tauri::async_runtime::spawn_blocking(move || merge_parts(&cwd, &session_id, &paths))
            .await
            .map_err(|error| error.to_string())??;
    let name = owned.delivery.name.clone();
    save_file(owned)?;
    Ok(format!("已校验并重组{name}，可在交付物中打开"))
}

fn valid_part_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|character| character.is_control() || matches!(character, '/' | '\\' | ':'))
}

fn merge_parts(cwd: &Path, session_id: &str, paths: &[String]) -> Result<OwnedFile, String> {
    use sha2::{Digest, Sha256};
    let mut selected = std::collections::HashMap::new();
    for path in paths {
        let path = Path::new(path);
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("分卷文件名无效")?;
        if selected.insert(name, path).is_some() {
            return Err("选中的分卷文件名重复".into());
        }
    }
    let mut manifests = selected
        .iter()
        .filter(|(name, _)| name.ends_with(".echo-parts.json"));
    let (_, manifest) = manifests.next().ok_or("请选中 .echo-parts.json 清单")?;
    if manifests.next().is_some() {
        return Err("每次只能选择一份分卷清单".into());
    }
    let bytes = crate::shell_fs::read_regular_file_bounded(manifest, 65_536)?;
    let manifest: FileManifest = serde_json::from_slice(&bytes).map_err(|_| "分卷清单格式无效")?;
    if !valid_part_name(&manifest.name)
        || manifest.parts.is_empty()
        || manifest.parts.len() > 20
        || manifest.size > 200 * 1024 * 1024
        || manifest.sha256.len() != 64
    {
        return Err("分卷清单超限或不完整".into());
    }
    let mut result = Vec::new();
    for name in manifest.parts {
        if !valid_part_name(&name) {
            return Err("分卷清单包含无效文件名".into());
        }
        let path = selected
            .remove(name.as_str())
            .ok_or_else(|| format!("缺少分卷：{name}"))?;
        let remaining = manifest.size.saturating_sub(result.len() as u64);
        let bytes = crate::shell_fs::read_regular_file_bounded(
            path,
            remaining.min(crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES),
        )?;
        result.extend(bytes);
    }
    if result.len() as u64 != manifest.size
        || format!("{:x}", Sha256::digest(&result)) != manifest.sha256
    {
        return Err("重组内容校验失败，请检查分卷是否完整且来自同一次发送".into());
    }
    let root = cwd.join(format!("recovered-{}", Uuid::now_v7().simple()));
    let path = root.join(&manifest.name);
    crate::paths::write_private_file(&path, &result)?;
    Ok(OwnedFile {
        session_id: session_id.into(),
        size: manifest.size,
        delivery: DeliveryFile {
            path: path.to_string_lossy().into_owned(),
            name: manifest.name,
            sha256: Some(manifest.sha256),
        },
    })
}

fn save_file(file: OwnedFile) -> Result<(), String> {
    let receipt = crate::document_export::DocumentExportReceipt {
        path: file.delivery.path.clone(),
        format: Path::new(&file.delivery.name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("file")
            .to_ascii_lowercase(),
        byte_size: file.size,
        sha256: file.delivery.sha256.ok_or("成果缺少内容校验记录")?,
        editable_source_warning: None,
    };
    crate::session_artifacts::record(&file.session_id, receipt, &file.delivery.name)
}

// Older assistant-generated audio and recovered files used a separate list.
// Move their receipts through the owning catalog before the ordinary session
// panel reads them; retain the legacy data and any newer catalog receipt.
pub(crate) fn migrate_session_files(session_id: &str) -> Result<(), String> {
    for file in read_store()?
        .files
        .into_iter()
        .rev()
        .filter(|file| file.session_id == session_id)
    {
        if !crate::session_artifacts::has_export_path(session_id, Path::new(&file.delivery.path))? {
            save_file(file)?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Memory {
    audience: String,
    key: String,
    value: String,
}

fn memory_values() -> Result<std::collections::BTreeMap<String, String>, String> {
    Ok(read_store()?
        .memories
        .into_iter()
        .filter(|item| item.audience == "local")
        .rev()
        .take(16)
        .map(|item| (item.key, item.value))
        .collect())
}

fn allowed_project(scope: &Conversation, id: &str) -> Result<String, String> {
    check_catalog_audience(scope)?;
    let project = crate::projects::load_local_project(id)?.ok_or("目标项目不存在")?;
    local_project_target(&project).map(str::to_owned)
}

fn local_project_target(project: &Value) -> Result<&str, String> {
    // Creating or attaching a local session does not establish an organization binding.
    if !project["originShared"].is_null() {
        return Err("请选择本地项目，团队项目请从项目页面创建任务".into());
    }
    Ok(project["name"].as_str().unwrap_or("项目"))
}

pub(crate) async fn check_conversation_access(
    app: &AppHandle,
    session_id: &str,
) -> Result<(), String> {
    if !has_assistant_workspace(app, session_id) {
        return Ok(());
    }
    check_send_access(app, session_id, prompt_audience(session_id).as_deref()).await
}

fn has_assistant_workspace(app: &AppHandle, session_id: &str) -> bool {
    app.state::<HarnessState>()
        .session_workspace(session_id)
        .ok()
        .or_else(|| crate::meta::session_workspace(session_id))
        .as_deref()
        .is_some_and(is_workspace)
}

fn with_audience(mut scope: Conversation, audience: Option<&str>) -> Conversation {
    if let Some(audience) = audience {
        scope.audience = audience.into();
    }
    scope
}

fn conversation_for_operation(
    session_id: &str,
    audience: Option<&str>,
) -> Result<Conversation, String> {
    let store = read_store()?;
    let scope = active_conversation(&store)
        .filter(|scope| scope.session_id.as_deref() == Some(session_id))
        .ok_or("请从侧栏打开当前的 Echo 对话")?;
    Ok(with_audience(scope.clone(), audience))
}

fn check_catalog_audience(scope: &Conversation) -> Result<(), String> {
    if scope.audience != "local" {
        crate::weixin::assistant_authorization(&scope.audience)?;
    }
    Ok(())
}

pub(crate) fn check_read_access(session_id: &str, audience: Option<&str>) -> Result<(), String> {
    check_catalog_audience(&conversation_for_operation(session_id, audience)?)
}

pub(crate) async fn check_send_access(
    app: &AppHandle,
    session_id: &str,
    audience: Option<&str>,
) -> Result<(), String> {
    let scope = conversation_for_operation(session_id, audience)?;
    if !conversation_scope_current(app, &scope).await? {
        return Err("微信或组织项目范围已变化，请从侧栏重新打开助理".into());
    }
    Ok(())
}

pub(crate) async fn check_weixin_delivery(
    app: &AppHandle,
    session_id: &str,
    audience: &str,
) -> Result<(), String> {
    if !has_assistant_workspace(app, session_id) {
        return Ok(());
    }
    let scope = conversation(session_id)?.ok_or("助理会话已失效")?;
    if scope.audience == audience && conversation_scope_current(app, &scope).await? {
        return Ok(());
    }
    check_send_access(app, session_id, Some(audience)).await
}

/// Queued deliveries must distinguish a revoked scope from a temporary
/// inability to read the project. Preserve the original local audience gate.
pub(crate) async fn queued_weixin_access(
    app: &AppHandle,
    session_id: &str,
    audience: &str,
) -> Result<bool, String> {
    if !has_assistant_workspace(app, session_id) {
        return Ok(true);
    }
    let Some(mut scope) = conversation(session_id)? else {
        return Ok(false);
    };
    if scope.audience != audience {
        let Ok(current) = conversation_for_operation(session_id, Some(audience)) else {
            return Ok(false);
        };
        scope = current;
    }
    if check_catalog_audience(&scope).is_err() {
        return Ok(false);
    }
    check_history_access(app, &scope).await
}

async fn conversation_scope_current(app: &AppHandle, scope: &Conversation) -> Result<bool, String> {
    check_catalog_audience(scope)?;
    Ok(history_access_current(app, scope).await)
}

fn remember_library_account(session: &str, account: &str) -> Result<(), String> {
    update(|store| {
        let scope = store
            .conversations
            .iter_mut()
            .find(|entry| entry.session_id.as_deref() == Some(session) && entry.audience == "local")
            .ok_or("助理会话已变化")?;
        if scope
            .library_account
            .as_deref()
            .is_some_and(|id| id != account)
        {
            return Err("知识库所属账号已变化".into());
        }
        scope.library_account = Some(account.into());
        Ok(())
    })
}

async fn history_access_current(app: &AppHandle, scope: &Conversation) -> bool {
    check_history_access(app, scope).await.unwrap_or(false)
}

async fn check_history_access(app: &AppHandle, scope: &Conversation) -> Result<bool, String> {
    if let Some(account) = &scope.library_account {
        let current =
            crate::org::knowledge_result_account_id(crate::org::knowledge_account_generation())
                .await?;
        if current != *account {
            return Ok(false);
        }
    }
    for source in &scope.shared_project_sources {
        if !crate::org::assistant_project_source_access(app, source).await? {
            return Ok(false);
        }
    }
    if scope.catalog_sources.is_empty() {
        return Ok(true);
    }
    let reader = crate::org::AssistantProjectReader::current(app)
        .await
        .ok_or("暂时无法核对项目账号")?;
    let mut snapshots = HashMap::new();
    for source in &scope.catalog_sources {
        if !reader.check_read(source, &mut snapshots).await? {
            return Ok(false);
        }
    }
    reader.check_current().await?;
    Ok(true)
}

fn remember_project_source(session: &str, source: &str) -> Result<(), String> {
    if conversation(session)?
        .is_some_and(|entry| entry.shared_project_sources.iter().any(|id| id == source))
    {
        return Ok(());
    }
    update(|store| {
        let live = store
            .conversations
            .iter_mut()
            .find(|entry| entry.session_id.as_deref() == Some(session))
            .ok_or("助理组织范围已变化")?;
        if !live.shared_project_sources.iter().any(|id| id == source) {
            if live.shared_project_sources.len() >= 256 {
                return Err("助理已引用较多组织任务，无法继续扩大本轮访问范围".into());
            }
            live.shared_project_sources.push(source.into());
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn shared_execution_reads_only_the_bound_input_during_its_turn() {
        use echo_agent_runtime::assistant_tools::shared_read;
        let root = tempfile::tempdir().unwrap();
        let selected = root.path().join("picked.txt");
        let other = root.path().join("other.txt");
        std::fs::write(&selected, "OK").unwrap();
        std::fs::write(&other, "PRIVATE").unwrap();
        let request = |path: &std::path::Path| json!({"target_file": path}).to_string();
        let inputs = echo_agent_tools::desktop_outputs::bind_inputs(
            "task-a",
            &[selected.to_string_lossy().into_owned()],
        );
        assert!(shared_read("task-a", &request(&selected)));
        assert!(!shared_read("task-b", &request(&selected)));
        assert!(!shared_read("task-a", &request(&other)));
        assert!(!shared_read("task-a", r#"{"target_file":"picked.txt"}"#));
        drop(inputs);
        assert!(!shared_read("task-a", &request(&selected)));
    }

    #[test]
    fn dispatched_tasks_bind_the_permission_mode_shown_at_confirmation() {
        use crate::harness::permission_config::require_new_session_permission_preview;
        assert!(dispatch_preview("unknown", "任务").is_err());
        for (mode, label) in [
            ("ask", "询问"),
            ("auto", "自动"),
            ("always-approve", "始终允许"),
        ] {
            let detail = dispatch_preview(mode, "方案").unwrap();
            assert!(detail.contains(label) && detail.contains("方案"));
            assert!(require_new_session_permission_preview(Ok(mode.into()), Some(mode)).is_ok());
        }
        assert!(
            require_new_session_permission_preview(Ok("always-approve".into()), Some("ask"))
                .is_err()
        );
    }

    #[test]
    fn retry_only_unused_project_reservations_from_a_previous_process() {
        let id = Uuid::now_v7().to_string();
        let previous = Uuid::now_v7();
        let mut state = crate::meta::EchoAgentState::default();
        let unused = |process, metadata: &crate::meta::EchoAgentState| {
            unused_project_reservation(process, &id, metadata, Ok(vec![]))
        };
        assert!(unused(previous, &state));
        assert!(!unused(action_process_id(), &state));
        assert!(!unused(Uuid::nil(), &state));
        assert!(!unused_project_reservation(
            previous,
            &id,
            &state,
            Ok(vec![PathBuf::from("partial")])
        ));
        assert!(!unused_project_reservation(
            previous,
            &id,
            &state,
            Err(std::io::ErrorKind::PermissionDenied.into())
        ));
        state.prepared_session_creations.insert(id.clone());
        assert!(!unused(previous, &state));
        state.prepared_session_creations.clear();
        state.session_projects.insert(id.clone(), "project".into());
        assert!(!unused(previous, &state));
        state.session_projects.clear();
        state
            .session_workspaces
            .insert(id.clone(), "/workspace".into());
        assert!(!unused(previous, &state));
    }

    #[test]
    fn explicit_creation_is_scoped_to_the_formats_in_the_active_request() {
        use super::{requested_creation_formats, LivePrompts};
        use uuid::Uuid;

        let screenshot = "帮我写一份关于agent介绍的markdown文件";
        assert_eq!(requested_creation_formats(screenshot), ["md"]);
        assert_eq!(
            requested_creation_formats("请生成 TXT、CSV 和 JSON 文件"),
            ["txt", "csv", "json"]
        );
        assert_eq!(
            requested_creation_formats("帮我做一份 PPT 发给我"),
            ["pptx"]
        );
        assert!(requested_creation_formats("把 Markdown 发给我").is_empty());
        assert!(requested_creation_formats("生成 JSON 并覆盖已有文件").is_empty());
        assert!(requested_creation_formats("解释 md5 和 jsonl").is_empty());

        let mut prompts = LivePrompts::default();
        let token = Uuid::now_v7();
        prompts.posted.insert("next".into(), token);
        prompts
            .file_creations
            .insert("next".into(), requested_creation_formats(screenshot));
        assert!(prompts.active.is_none());
        assert!(prompts.promote("next", token));
        assert_eq!(
            prompts.file_creations[prompts.active.as_deref().unwrap()],
            ["md"]
        );
        prompts.settle("next", "completed");
        assert!(prompts.file_creations.is_empty());
    }

    #[test]
    fn weixin_file_delivery_matches_formats_and_resolves_ambiguity() {
        use super::{file_id, select_weixin_file, DeliveryFile, OwnedFile, WeixinFileRequest};
        use std::path::Path;

        let file = |path: &str, name: &str| OwnedFile {
            session_id: "example".into(),
            delivery: DeliveryFile {
                path: path.into(),
                name: name.into(),
                sha256: None,
            },
            size: 1,
        };
        let files = [
            file("/work/brief.docx", "brief.docx"),
            file("/work/report.xlsx", "report.xlsx"),
            file("/work/invoice.pdf", "invoice.pdf"),
            file("/work/slide.pptx", "slide.pptx"),
            file("/work/archive.zip", "archive.zip"),
            file("/work/other/invoice.pdf", "invoice.pdf"),
        ];
        let workspace = Path::new("/work");

        for (message, expected) in [
            ("把刚做的 Word 发给我", "brief.docx"),
            ("发给我Excel表格", "report.xlsx"),
            ("PPT发给我", "slide.pptx"),
            ("请把《archive.zip》发给我。", "archive.zip"),
        ] {
            let request = WeixinFileRequest::parse(message).unwrap();
            assert_eq!(
                select_weixin_file(&files, &request, workspace)
                    .unwrap()
                    .name,
                expected
            );
        }

        let request = WeixinFileRequest::parse("发给我").unwrap();
        assert_eq!(
            select_weixin_file(&files[..1], &request, workspace)
                .unwrap()
                .name,
            "brief.docx"
        );
        assert!(select_weixin_file(&[], &request, workspace).is_err());
        let choices = select_weixin_file(&files, &request, workspace).unwrap_err();
        assert!(choices.contains("brief.docx") && choices.contains("report.xlsx"));

        let request = WeixinFileRequest::parse("把 PDF 发给我").unwrap();
        let choices = select_weixin_file(&files, &request, workspace).unwrap_err();
        assert!(choices.contains("other/invoice.pdf"));
        let id = file_id(&files[5].delivery);
        let reply = format!("发给我 #{}", &id[..super::FILE_CHOICE_CODE_LEN]);
        assert!(choices.contains(&reply));
        let request = WeixinFileRequest::parse(&reply).unwrap();
        assert_eq!(
            select_weixin_file(&files, &request, workspace)
                .unwrap()
                .path,
            files[5].delivery.path
        );

        for message in [
            "把Word发给同事",
            "不要把PDF发给我",
            "发给我《../brief.docx》",
            "发给我《/tmp/brief.docx》",
            "如何把PDF发给我",
        ] {
            assert!(WeixinFileRequest::parse(message).is_none(), "{message}");
        }
    }

    use super::*;

    #[test]
    fn task_actions_require_the_requested_archive_state_and_a_visible_task() {
        let mut task: SessionSummary = serde_json::from_value(json!({
            "sessionId":"task", "title":"任务", "cwd":"/work", "permissionMode":"ask"
        }))
        .unwrap();
        assert!(matches_task_state(&task, false));
        assert!(!matches_task_state(&task, true));
        task.archived = Some(true);
        assert!(!matches_task_state(&task, false));
        assert!(matches_task_state(&task, true));
        task.hidden = true;
        assert!(!matches_task_state(&task, true));
        task.archived = Some(false);
        assert!(!matches_task_state(&task, false));
        task.hidden = false;
        task.assistant_conversation = true;
        assert!(!matches_task_state(&task, false));
    }

    #[test]
    fn task_workspace_supports_granted_directories_without_a_session() {
        let access = FilesystemAccess::default();
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().to_string_lossy();
        assert!(task_workspace(&access, &cwd).is_err());
        let granted = access.authorize_workspace(&cwd).unwrap();
        assert_eq!(task_workspace(&access, &cwd).unwrap(), granted);
    }

    #[test]
    fn empty_local_projects_accept_a_first_task_but_team_mirrors_are_not_local_targets() {
        let empty = json!({"id":"empty", "name":"新项目", "tasks":[], "conversations":[]});
        assert_eq!(local_project_target(&empty).unwrap(), "新项目");
        let mirror = json!({
            "id":"mirror", "name":"旧团队项目",
            "originShared":{"account":"other", "projectId":"remote"}
        });
        assert!(local_project_target(&mirror).is_err());
    }

    #[test]
    fn verified_binding_adopts_account_state_once_and_keeps_unrelated_records_separate() {
        let mut store: Store = serde_json::from_value(json!({
            "memories": [
                {"audience":"local", "key":"name", "value":"old"},
                {"audience":"bound", "key":"name", "value":"current"},
                {"audience":"other", "key":"name", "value":"unrelated"}
            ],
            "watches": [
                {"id":"desktop", "sessionId":"task", "audience":"local", "recurring":false},
                {"id":"phone", "sessionId":"task", "audience":"bound", "recurring":true}
            ],
            "fileWatches": [
                {"id":"file", "audience":"bound", "sessionId":"task", "relativePath":"notes.md",
                 "digest":"before", "textExcerpt":""}
            ],
            "schedules": [
                {"id":"desktop", "audience":"local", "time":"09:00"},
                {"id":"phone", "audience":"bound", "time":"09:00", "lastDay":"2026-12-21"},
                {"id":"other", "audience":"other", "time":"09:00"}
            ],
            "ignoredDiscoveries": [["local", "task"], ["bound", "task"]]
        }))
        .unwrap();
        merge_bound_account_state(&mut store, "bound");
        let migrated = serde_json::to_value(&store).unwrap();
        merge_bound_account_state(&mut store, "bound");
        assert_eq!(serde_json::to_value(&store).unwrap(), migrated);
        assert_eq!(
            store
                .memories
                .iter()
                .find(|entry| entry.audience == "local")
                .unwrap()
                .value,
            "current"
        );
        assert_eq!(
            store
                .memories
                .iter()
                .find(|entry| entry.audience == "other")
                .unwrap()
                .value,
            "unrelated"
        );
        assert_eq!(store.watches.len(), 1);
        assert!(store.watches[0].recurring);
        assert_eq!(store.file_watches[0].audience, "local");
        assert_eq!(store.schedules.len(), 2);
        assert_eq!(store.schedules[0].last_day.as_deref(), Some("2026-12-21"));
        assert_eq!(
            store.ignored_discoveries,
            [("local".to_owned(), "task".to_owned())]
        );
    }

    #[test]
    fn running_task_lookup_only_matches_direct_status_questions() {
        let query = TaskListQuery::parse("帮我看看有哪些任务").unwrap();
        assert_eq!(query, TaskListQuery::All);
        assert_eq!(TaskListQuery::parse("帮我查查有哪些任务"), Some(query));
        assert_eq!(
            TaskListQuery::parse("帮我查查有哪些已归档的任务"),
            Some(TaskListQuery::Archived)
        );
        assert_eq!(TaskListQuery::parse("归档任务"), None);
        let tasks: Vec<SessionSummary> = serde_json::from_value(json!([
            {"sessionId":"one", "title":"月报整理", "cwd":"/work", "permissionMode":"ask", "status":"working"},
            {"sessionId":"two", "title":"上传归档", "cwd":"/work", "permissionMode":"ask", "status":"completed"},
            {"sessionId":"three", "title":"复核数据", "cwd":"/work", "permissionMode":"ask", "status":"awaiting_permission"},
            {"sessionId":"four", "title":"旧任务", "cwd":"/work", "permissionMode":"ask"}
        ])).unwrap();
        assert_eq!(query.format(tasks.iter().collect()), (
            "可查看的任务共 4 个。\n\n- 月报整理（执行中）\n- 上传归档（已完成）\n- 复核数据（等待权限审批）\n- 旧任务（状态未知）".into(),
            4
        ));
        assert_eq!(
            query.format(Vec::new()),
            ("当前没有可查看的任务。".into(), 0)
        );
        for text in [
            "帮我看看有哪些任务在执行？",
            "请帮我查一下当前有哪些任务正在运行？",
            "目前正在执行的任务有哪些?",
        ] {
            assert_eq!(
                TaskListQuery::parse(text),
                Some(TaskListQuery::Running),
                "{text}"
            );
        }
        for text in [
            "帮我看看有哪些任务在执行，然后停止它们",
            "帮我看看有哪些任务，然后归档已完成的任务",
            "帮我看看有哪些任务，发给小王",
            "帮我看看有哪些项目在执行",
            "不用查询正在执行的任务",
            "把‘帮我看看有哪些任务在执行？’翻译成英文",
        ] {
            assert_eq!(TaskListQuery::parse(text), None, "{text}");
        }
    }

    #[test]
    fn echo_history_keeps_completed_messages_after_buffer_rollover() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.sqlite");
        let mut store = Store::default();
        for index in 0..MAX_ACTIVE_CHAT_UPDATES + 3 {
            let entry = ChatUpdate {
                id: format!("message-{index}"),
                session_id: "echo-desktop".into(),
                source_session: None,
                related_session: None,
                body: format!("主动消息 {index}"),
                at: format!("{index:04}"),
                delivery: if index == 0 {
                    ChatDelivery::Waiting
                } else {
                    ChatDelivery::Desktop
                },
                delivery_error: None,
                read: false,
            };
            store.chat_updates.push(entry);
            archive_completed_chat_updates(&mut store, &path).unwrap();
        }
        assert_eq!(store.chat_updates.len(), MAX_ACTIVE_CHAT_UPDATES);
        assert!(store.chat_updates[0].delivery == ChatDelivery::Waiting);

        let mut reopened = chat_history::open(&path, false).unwrap().unwrap();
        let archived = chat_history::list(&reopened, "echo-desktop", -1).unwrap();
        assert_eq!(
            archived
                .iter()
                .map(|entry| entry.body.as_str())
                .collect::<Vec<_>>(),
            ["主动消息 1", "主动消息 2", "主动消息 3"]
        );
        assert!(chat_history::list(&reopened, "echo-weixin", -1)
            .unwrap()
            .is_empty());
        chat_history::mark_read(&reopened, "echo-desktop").unwrap();
        // Retrying after a failed active-state write must preserve the read receipt.
        chat_history::save(&mut reopened, &archived).unwrap();
        assert!(chat_history::unread_ids(&reopened, "echo-desktop")
            .unwrap()
            .is_empty());
        assert!(
            chat_history::find(&reopened, "message-1")
                .unwrap()
                .unwrap()
                .read
        );
    }

    #[test]
    fn pending_assistant_workspace_recovery() {
        let home = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "assistant::tests::isolated_pending_assistant_workspace",
                "--exact",
                "--nocapture",
            ])
            .env("ECHO_PENDING_ASSISTANT_TEST", "1")
            .env("ECHO_AGENT_HOME", home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn isolated_pending_assistant_workspace() {
        if std::env::var("ECHO_PENDING_ASSISTANT_TEST").as_deref() != Ok("1") {
            return;
        }
        let base = crate::paths::default_workspace_dir().unwrap();
        let assistant = base.join("Assistant");
        let directory_id = Uuid::now_v7().to_string();
        let cwd = assistant.join(&directory_id);
        let pending = json!({
            "conversations": [{ "audience": "local", "cwd": cwd, "sessionId": null }]
        });
        std::fs::write(store_path(), pending.to_string()).unwrap();
        let entry = read_store().unwrap().conversations.pop().unwrap();
        assert!(!assistant.exists());
        let access = FilesystemAccess::default();
        assert!(access.require_workspace(&entry.cwd).is_err());

        recover_pending_workspace(&entry, &access).unwrap();
        assert_eq!(access.require_workspace(&entry.cwd).unwrap(), cwd);
        assert!(task_workspace(&access, &entry.cwd).is_err());
        let existing_file = cwd.join("keep.txt");
        std::fs::write(&existing_file, "keep").unwrap();
        recover_pending_workspace(&entry, &access).unwrap();
        assert_eq!(std::fs::read_to_string(existing_file).unwrap(), "keep");
        assert_eq!(
            std::fs::read_to_string(store_path()).unwrap(),
            pending.to_string()
        );

        let unrelated = crate::paths::echo_agent_home_dir()
            .join("elsewhere")
            .join("Assistant")
            .join(directory_id);
        let other_entry = Conversation {
            cwd: unrelated.to_string_lossy().into_owned(),
            ..entry
        };
        recover_pending_workspace(&other_entry, &access).unwrap();
        assert!(!unrelated.exists());
    }

    #[test]
    fn posted_followup_never_replaces_an_active_turn_or_its_terminal_status() {
        for first_finishes_first in [false, true] {
            let mut live = LivePrompts::default();
            let first = Uuid::now_v7();
            live.posted.insert("a".into(), first);
            assert!(live.promote("a", first));
            live.posted.insert("b".into(), Uuid::now_v7());
            assert_eq!(live.active.as_deref(), Some("a"));
            if first_finishes_first {
                assert_eq!(live.settle("a", "completed"), None);
                assert!(live.active.is_none());
                assert_eq!(live.settle("b", "failed"), Some("completed"));
            } else {
                assert_eq!(live.settle("b", "failed"), None);
                assert_eq!(live.active.as_deref(), Some("a"));
                assert_eq!(live.settle("a", "completed"), Some("completed"));
            }
            assert!(!live.promote("a", first));
            assert!(live.posted.is_empty());
            assert_eq!(live.settle("a", "failed"), None);
        }
    }

    #[test]
    fn completion_and_posting_tokens_are_scoped_to_their_target() {
        let mut live = LivePrompts::default();
        let first = Uuid::now_v7();
        let second = Uuid::now_v7();
        live.posted.insert("a".into(), first);
        live.posted.insert("b".into(), second);
        assert!(live.promote("a", first));
        assert!(live.promote("b", second));
        assert_eq!(live.settle("a", "stopped"), None);
        assert_eq!(live.active.as_deref(), Some("b"));
        assert_eq!(live.settle("b", "completed"), Some("completed"));
        live.posted.insert("a".into(), Uuid::now_v7());
        assert!(!live.promote("a", first));
        let action = DispatchCheckpoint {
            target: "task".into(),
            prompt: "a".into(),
        };
        assert!(!action.matches("other", "a"));
        assert!(!action.matches("task", "b"));
        assert!(action.matches("task", "a"));
    }

    #[test]
    fn failed_enqueue_rolls_back_only_the_generated_prompt() {
        let sid = "assistant-enqueue-rollback";
        let req = crate::harness::agent_runtime::prepare_mode_prompt(
            sid,
            "test",
            &[],
            None,
            None,
            false,
            None,
        )
        .unwrap();
        let id = req.meta.as_ref().unwrap()["promptId"]
            .as_str()
            .unwrap()
            .to_string();
        let (client, actor) = echo_agent_acp::acp_channels();
        drop(actor);
        let result = post_prompt(sid, &id, Uuid::now_v7(), None, None, || {
            crate::harness::agent_runtime::enqueue_prepared_prompt(&client.tx, req)
                .map_err(|err| err.to_string())
        });
        assert!(result.is_err());
        assert!(!has_live_prompt(sid));
    }

    #[test]
    fn notices_preserve_order_across_bounded_batches() {
        let mut store = Store::default();
        for index in 0..202 {
            store.notices.push(Notice {
                id: index.to_string(),
                audience: "local".into(),
                source_session: None,
                body: "任务更新".into(),
                related_session: None,
            });
        }
        assert_eq!(notice_batch(&mut store).count(), 200);
        let restored = serde_json::to_vec(&store).unwrap();
        let mut restored: Store = serde_json::from_slice(&restored).unwrap();
        assert_eq!(notice_batch(&mut restored).next().unwrap().id, "200");
    }

    #[test]
    fn preference_editor_validates_and_preserves_intervening_chat_edits() {
        let original = Preferences::default();
        let mut draft = Preferences {
            name: " 小回 ".into(),
            instructions: "第一行\n第二行".into(),
            style: ReplyStyle::Detailed,
            proactive: ProactiveMode::Off,
            ..Default::default()
        };
        let edited = PreferenceRequest::from(draft.clone())
            .apply_checked(original.clone(), Some(&original))
            .unwrap();
        assert_eq!(edited.name, "小回");
        assert_eq!(edited.instructions, draft.instructions);
        assert_eq!(edited.style, draft.style);
        assert_eq!(edited.proactive, ProactiveMode::Off);
        assert!(PreferenceRequest::from(original.clone())
            .apply_checked(edited, Some(&original))
            .unwrap_err()
            .contains("重新打开"));
        draft.nickname = "长".repeat(41);
        assert!(PreferenceRequest::from(draft).apply(original).is_err());
    }

    #[test]
    fn conversational_preferences_patch_and_reset() {
        let request: PreferenceRequest = serde_json::from_value(json!({
            "kind": "update", "name": " 小回 ", "style": "concise", "proactive": "followed",
        }))
        .unwrap();
        let initial = Preferences {
            nickname: "小傅".into(),
            ..Default::default()
        };
        let next = request.apply(initial).unwrap();
        assert_eq!(next.name, "小回");
        assert_eq!(next.nickname, "小傅");
        assert!(matches!(next.style, ReplyStyle::Concise));
        assert_eq!(next.proactive, ProactiveMode::Followed);
        assert!(PreferenceRequest::Reset
            .apply(next)
            .unwrap()
            .nickname
            .is_empty());
        assert!(preference_text("坏\0名字", 40, false).is_err());
    }

    #[test]
    fn discovery_requires_a_reference_to_the_other_task() {
        assert!(points_to_task(
            "新题库适用于 ECHO 与 WorkBuddy 评测。",
            "Echo 与 WorkBuddy 评测",
        ));
        assert!(!points_to_task(
            "同一个项目完成了财务报表。",
            "Echo 与 WorkBuddy 评测",
        ));
    }

    #[test]
    fn cancelling_unsent_updates_preserves_conversation_and_sent_receipts() {
        let pending = ChatUpdate {
            id: "pending".into(),
            session_id: "conversation".into(),
            source_session: Some("task".into()),
            related_session: None,
            body: "已经找到新进展".into(),
            at: "2026-12-19T12:00:00Z".into(),
            delivery: ChatDelivery::Queued,
            delivery_error: Some("暂时离线".into()),
            read: false,
        };
        let mut sent = pending.clone();
        sent.id = "sent".into();
        sent.delivery = ChatDelivery::Sent;
        let mut store = Store {
            chat_updates: vec![pending, sent],
            ..Store::default()
        };
        assert_eq!(cancel_updates(&mut store, |_| true), ["pending"]);
        assert!(store.chat_updates[0].delivery == ChatDelivery::Desktop);
        assert!(store.chat_updates[0].delivery_error.is_none());
        assert!(store.chat_updates[1].delivery == ChatDelivery::Sent);
        assert_eq!(store.chat_updates[0].body, "已经找到新进展");
    }

    #[test]
    fn merging_requires_the_exact_parts_and_preserves_original_bytes() {
        use sha2::{Digest, Sha256};
        let directory = tempfile::tempdir().unwrap();
        let part1 = directory.path().join("报告.pptx.part01");
        let part2 = directory.path().join("报告.pptx.part02");
        let manifest = directory.path().join("报告.pptx.echo-parts.json");
        std::fs::write(&part1, b"proof ").unwrap();
        std::fs::write(&part2, b"of content").unwrap();
        let original = b"proof of content";
        std::fs::write(
            &manifest,
            serde_json::to_vec(&json!({
                "name": "报告.pptx", "sha256": format!("{:x}", Sha256::digest(original)),
                "size": original.len(), "parts": ["报告.pptx.part01", "报告.pptx.part02"]
            }))
            .unwrap(),
        )
        .unwrap();
        let paths = [&part2, &manifest, &part1].map(|path| path.to_string_lossy().into_owned());
        assert!(merge_parts(directory.path(), "task", &paths[..2]).is_err());
        let recovered = merge_parts(directory.path(), "task", &paths).unwrap();
        assert_eq!(std::fs::read(recovered.delivery.path).unwrap(), original);
        std::fs::write(part2, b"of changed").unwrap();
        assert!(merge_parts(directory.path(), "task", &paths).is_err());
    }

    #[test]
    fn only_the_registered_session_can_discover_personal_tools() {
        let cwd = Path::new("/assistant/123");
        let mut scope = Conversation {
            audience: "local".into(),
            cwd: cwd.to_string_lossy().into_owned(),
            session_id: None,
            shared_project_sources: vec![],
            catalog_sources: vec![],
            library_account: None,
        };
        assert!(!matches_tool_scope(&scope, "task", cwd, None));
        assert!(matches_tool_scope(&scope, "echo", cwd, Some("echo")));
        assert!(!matches_tool_scope(&scope, "task", cwd, Some("echo")));
        scope.session_id = Some("echo".into());
        assert!(matches_tool_scope(&scope, "echo", cwd, None));
        assert!(!matches_tool_scope(&scope, "task", cwd, Some("task")));
        assert!(!matches_tool_scope(
            &scope,
            "echo",
            Path::new("/other"),
            None
        ));
        scope.audience = "retired-local:echo".into();
        assert!(!matches_tool_scope(&scope, "echo", cwd, None));
    }

    #[test]
    fn assistant_dispatch_requests_host_selection_and_rejects_model_paths() {
        let description = tools()
            .into_iter()
            .find(|tool| tool["name"] == "assistant_task_action")
            .unwrap();
        assert!(description["description"]
            .as_str()
            .unwrap()
            .contains("attachment selection"));
        for action in [
            json!({"kind":"new","projectId":"project","text":"review","attachments":["/other/secret"]}),
            json!({"kind":"continue","target":"task","text":"review","attachmentIndices":[1]}),
        ] {
            assert!(serde_json::from_value::<Action>(action).is_err());
        }
    }

    #[test]
    fn assistant_action_fields_use_the_tool_protocol_names() {
        let action = serde_json::from_value::<Action>(json!({
            "kind":"unschedule","scheduleId":"schedule-1"
        }))
        .unwrap();
        assert!(matches!(action, Action::Unschedule{schedule_id} if schedule_id == "schedule-1"));
    }
}
