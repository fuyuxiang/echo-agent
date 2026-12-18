//! Personal assistant state. The Runtime owns transcripts and executes turns;
//! this module owns the channel scope, preferences and assistant operations.
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener, Manager};
use uuid::Uuid;

use crate::{
    harness::{commands, state::HarnessState},
    sessions::SessionSummary,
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

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Preferences {
    pub name: String,
    pub nickname: String,
    pub style: ReplyStyle,
    pub instructions: String,
    pub configured: bool,
    pub desktop_reminders: bool,
    pub weixin_reminders: bool,
    pub quiet_start: String,
    pub quiet_end: String,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            name: String::new(),
            nickname: String::new(),
            style: ReplyStyle::Default,
            instructions: String::new(),
            configured: false,
            desktop_reminders: true,
            weixin_reminders: true,
            quiet_start: String::new(),
            quiet_end: String::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReplyStyle {
    #[default]
    Default,
    Concise,
    Detailed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    audience: String,
    cwd: String,
    session_id: Option<String>,
    #[serde(default)]
    shared_project_sources: Vec<String>,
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

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Store {
    preferences: Preferences,
    conversations: Vec<Conversation>,
    activity: Vec<Activity>,
    watches: Vec<Watch>,
    files: Vec<OwnedFile>,
    actions: Vec<Proposal>,
    // The persisted queue is bounded by MAX_STATE_BYTES together with the
    // watch cursors. Limit delivery per tick, never discard at admission.
    notices: Vec<Notice>,
    schedules: Vec<DigestSchedule>,
    memories: Vec<Memory>,
}

fn store_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join(BACKUP_ENTRY)
}

fn read_store() -> Result<Store, String> {
    read_at(&store_path())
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

fn conversation(session_id: &str) -> Result<Option<Conversation>, String> {
    Ok(read_store()?
        .conversations
        .into_iter()
        .find(|entry| entry.session_id.as_deref() == Some(session_id)))
}

pub(crate) fn audience_allows_session(session_id: &str, audience: &str) -> bool {
    conversation(session_id)
        .is_ok_and(|entry| entry.is_some_and(|entry| entry.audience == audience))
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
    mut preferences: Preferences,
) -> Result<Preferences, String> {
    preferences.name = preferences.name.trim().to_owned();
    preferences.nickname = preferences.nickname.trim().to_owned();
    preferences.instructions = preferences.instructions.trim().to_owned();
    if preferences.name.chars().count() > 40
        || preferences.nickname.chars().count() > 40
        || preferences.instructions.chars().count() > 4000
        || preferences.name.chars().any(char::is_control)
        || preferences.nickname.chars().any(char::is_control)
        || !check_clock(&preferences.quiet_start)
        || !check_clock(&preferences.quiet_end)
        || preferences.quiet_start.is_empty() != preferences.quiet_end.is_empty()
    {
        return Err("请检查称呼、长期指令或免打扰时间".into());
    }
    preferences.configured = true;
    update(|store| {
        store.preferences = preferences.clone();
        Ok(preferences)
    })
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
    Ok(read_store()?
        .conversations
        .into_iter()
        .find(|entry| entry.audience == audience)
        .and_then(|entry| entry.session_id))
}

pub(crate) fn catalog_assistant_session_ids() -> HashSet<String> {
    let Ok(store) = read_store() else {
        return HashSet::new();
    };
    let connected = crate::weixin::assistant_audience().ok().flatten();
    store
        .conversations
        .into_iter()
        .filter(|entry| {
            entry.audience == "local" || connected.as_deref() == Some(entry.audience.as_str())
        })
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
    local_only: bool,
    history_only: bool,
    weixin_connected: bool,
}

#[tauri::command]
pub(crate) async fn assistant_session_scope(
    app: AppHandle,
    session_id: String,
) -> Result<Option<AssistantSessionScope>, String> {
    let Some(summary) = crate::sessions::find_session_summary(&session_id)? else {
        return Ok(None);
    };
    if !is_workspace(Path::new(&summary.cwd)) {
        return Ok(None);
    }
    let scope = conversation(&session_id)?;
    let connected = crate::weixin::assistant_audience().ok().flatten();
    let audience = scope.as_ref().map(|scope| scope.audience.as_str());
    let history_only = match scope.as_ref() {
        Some(scope) => !conversation_scope_current(&app, scope).await?,
        None => true,
    };
    Ok(Some(AssistantSessionScope {
        local_only: audience == Some("local"),
        history_only,
        weixin_connected: connected.is_some(),
    }))
}

#[tauri::command]
pub(crate) async fn assistant_open(
    app: AppHandle,
    local_only: Option<bool>,
) -> Result<AssistantSessionView, String> {
    let prefer_shared = local_only != Some(true);
    let connected = if local_only == Some(false) {
        Some(crate::weixin::assistant_audience()?.ok_or("请先在设置中绑定微信")?)
    } else {
        crate::weixin::assistant_audience().ok().flatten()
    };
    let audience = connected
        .as_deref()
        .filter(|_| prefer_shared)
        .unwrap_or("local");
    let session = open(&app, audience).await?;
    Ok(AssistantSessionView {
        session,
        scope: AssistantSessionScope {
            local_only: audience == "local",
            history_only: false,
            weixin_connected: connected.is_some(),
        },
    })
}

pub(crate) async fn open(app: &AppHandle, audience: &str) -> Result<SessionSummary, String> {
    let _open = OPEN_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let mut entry = read_store()?
        .conversations
        .into_iter()
        .find(|entry| entry.audience == audience);
    if let Some(session) = entry.as_ref().and_then(|entry| entry.session_id.clone()) {
        let scope = entry.as_ref().expect("mapped session has an entry");
        if conversation_scope_current(app, scope).await? {
            if let Some(summary) = crate::sessions::find_session_summary(&session)?
                .filter(|summary| !summary.hidden && summary.archived != Some(true))
            {
                return Ok(summary);
            }
        }
        update(|store| {
            if let Some(previous) = store
                .conversations
                .iter_mut()
                .find(|item| item.session_id.as_deref() == Some(&session))
            {
                previous.audience = format!("retired:{session}");
            }
            Ok(())
        })?;
        entry = None;
    }
    let cwd = if let Some(entry) = entry {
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
            store
                .conversations
                .retain(|entry| entry.audience != audience);
            store.conversations.push(Conversation {
                audience: audience.into(),
                cwd: cwd.clone(),
                session_id: None,
                shared_project_sources: Vec::new(),
            });
            Ok(())
        })?;
        cwd
    };
    crate::weixin::ensure_runtime(app).await?;
    if audience != "local" && crate::weixin::assistant_audience()?.as_deref() != Some(audience) {
        return Err("微信连接或授权已变化，请重新打开助理".into());
    }
    let state = app.state::<HarnessState>();
    let id = commands::agent_new_session(
        app.clone(),
        state,
        cwd.clone(),
        None,
        Some("ask".into()),
        None,
        None,
        None,
    )
    .await?;
    update(|store| {
        let entry = store
            .conversations
            .iter_mut()
            .find(|entry| entry.cwd == cwd && entry.audience == audience)
            .ok_or("助理会话已变化")?;
        entry.session_id = Some(id.clone());
        Ok(())
    })?;
    commands::agent_rename_session(
        app.state::<HarnessState>(),
        id.clone(),
        "我的助理".into(),
        Some(cwd),
    )
    .await?;
    crate::sessions::find_session_summary(&id)?.ok_or_else(|| "助理会话尚未保存，请重新打开".into())
}

pub(crate) fn prompt_context(session_id: &str) -> Result<Value, String> {
    let scope = conversation(session_id)?.ok_or("助理会话已失效，请从侧栏重新打开")?;
    let preferences = assistant_preferences()?;
    let style = match preferences.style {
        ReplyStyle::Default => "默认",
        ReplyStyle::Concise => "简洁，先给结论",
        ReplyStyle::Detailed => "详细，提供必要背景",
    };
    Ok(json!({
        "name": if preferences.name.is_empty() { "我的助理" } else { &preferences.name },
        "nickname": if preferences.nickname.is_empty() { "你" } else { &preferences.nickname },
        "style": style,
        "instructions": preferences.instructions,
        "rememberedPreferences": memory_values(&scope.audience)?,
    }))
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

fn find_file(app: &AppHandle, session_id: &str, id: &str) -> Result<DeliveryFile, String> {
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
        );
    }
}

async fn list_tasks(app: &AppHandle, audience: &str) -> Result<Vec<SessionSummary>, String> {
    let tasks = if audience == "local" {
        let access = app.state::<crate::shell_fs::FilesystemAccess>();
        crate::sessions::list_all_sessions(false)?
            .into_iter()
            .filter(|entry| {
                !entry.hidden
                    && !is_workspace(Path::new(&entry.cwd))
                    && access.require_workspace(&entry.cwd).is_ok()
            })
            .collect()
    } else {
        crate::weixin::assistant_sessions(app, audience)?
    };
    authorized_project_tasks(app, tasks).await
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

async fn target_task(
    app: &AppHandle,
    scope: &Conversation,
    session_id: &str,
) -> Result<SessionSummary, String> {
    let task = crate::sessions::find_session_summary(session_id)?
        .filter(|task| {
            !task.hidden && task.archived != Some(true) && !is_workspace(Path::new(&task.cwd))
        })
        .ok_or("找不到目标任务")?;
    if scope.audience == "local" {
        app.state::<crate::shell_fs::FilesystemAccess>()
            .require_workspace(&task.cwd)?;
    } else {
        crate::weixin::assistant_authorization(&scope.audience)?.check_session(app, session_id)?;
    }
    if crate::org::require_assistant_task_access(app, session_id).await? {
        remember_project_source(scope, session_id)?;
    }
    Ok(task)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
enum Action {
    New {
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
    created_at: i64,
    action: Action,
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

#[derive(Serialize)]
pub(crate) struct ActionView {
    id: String,
    title: String,
    detail: String,
    status: &'static str,
    target: Option<String>,
}

#[tauri::command]
pub(crate) fn assistant_actions(session_id: String) -> Result<Vec<ActionView>, String> {
    Ok(read_store()?
        .actions
        .into_iter()
        .filter(|item| item.session_id == session_id && !expired(item))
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
        && chrono::Utc::now()
            .timestamp()
            .saturating_sub(action.created_at)
            > 30 * 60
}

fn propose(
    scope: &Conversation,
    action: Action,
    title: String,
    detail: String,
) -> Result<Proposal, String> {
    let id = Uuid::now_v7().simple().to_string()[24..].to_ascii_uppercase();
    let session_id = scope.session_id.clone().ok_or("助理会话尚未就绪")?;
    update(|store| {
        store.actions.retain(|action| !expired(action));
        if let Some(previous) = store.actions.iter().find(|previous| {
            previous.session_id == session_id
                && previous.title == title
                && previous.detail == detail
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
            created_at: chrono::Utc::now().timestamp(),
            action,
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
) -> Result<String, String> {
    resolve_action(&app, Some(&session_id), None, &id, approve).await
}

pub(crate) async fn resolve_action(
    app: &AppHandle,
    session_id: Option<&str>,
    audience: Option<&str>,
    id: &str,
    approve: bool,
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
                    .find(|scope| {
                        scope.session_id.as_deref() == Some(&item.session_id)
                            && audience.is_none_or(|audience| audience == scope.audience)
                    })
                    .map(|scope| (index, scope.clone()))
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
        if audience.is_some() && !item.weixin_presented {
            return Err("请在桌面查看并确认这项操作".into());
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

    let checkpoint = match &proposal.progress {
        ActionProgress::Ready { dispatch } => Some(dispatch),
        ActionProgress::Creating { dispatch, .. } => {
            if !created_task_exists(dispatch)? {
                return Err("任务创建结果待核验，请先查看桌面任务列表".into());
            }
            Some(dispatch)
        }
        _ => None,
    };
    let result = if let Some(checkpoint) = checkpoint {
        let text = match &proposal.action {
            Action::New { text, .. } | Action::Continue { text, .. } => text.clone(),
            _ => return Err("助理操作的派发记录无效".into()),
        };
        target_task(app, &scope, &checkpoint.target).await?;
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
        store.actions.remove(index);
        if store.activity.len() >= MAX_ACTIVITY {
            store.activity.remove(0);
        }
        store.activity.push(Activity {
            title: proposal.title.clone(),
            status: status.chars().take(1024).collect(),
            session_id: Some(target.unwrap_or(&proposal.session_id).into()),
            at: chrono::Utc::now().to_rfc3339(),
        });
        Ok(())
    })
}

pub(crate) fn finish_dispatched_action(target: &str, prompt: &str, status: &str) {
    if let Ok(store) = read_store() {
        for item in store.actions {
            if let ActionProgress::Sending { dispatch, .. } = &item.progress {
                if dispatch.matches(target, prompt) {
                    let _ = finish_action(&item, status, Some(&dispatch.target));
                    break;
                }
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
        Action::New {
            cwd,
            text,
            project_id,
        } => {
            let access = app.state::<crate::shell_fs::FilesystemAccess>();
            let cwd = access
                .require_workspace(&cwd)?
                .to_string_lossy()
                .into_owned();
            if is_workspace(Path::new(&cwd)) {
                return Err("请选择任务工作区".into());
            }
            if remote.is_some()
                && !crate::weixin::assistant_workspaces(&scope.audience)?.contains(&cwd)
            {
                return Err("该工作区未授权微信访问".into());
            }
            if let Some(project) = &project_id {
                allowed_project(app, scope, project).await?;
            }
            let linked_to_project = project_id.is_some();
            let prompt = Uuid::now_v7().to_string();
            let id = commands::agent_new_session_with_reservation(
                app.clone(),
                state,
                cwd,
                None,
                Some("ask".into()),
                None,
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
            let _ = app.emit("assistant://task-updated", json!({"sessionId":id}));
            if linked_to_project {
                let _ = app.emit("projects://assistant-updated", ());
            }
            let checkpoint = DispatchCheckpoint { target: id, prompt };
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
            let task = target_task(app, scope, &target).await?;
            update(|store| {
                if store.watches.len() >= 100 {
                    return Err("关注数量已达上限".into());
                }
                store.watches.retain(|watch| {
                    !(watch.session_id == target && watch.audience == scope.audience)
                });
                store.watches.push(Watch {
                    id: Uuid::now_v7().to_string(),
                    session_id: target,
                    audience: scope.audience.clone(),
                    recurring,
                    last_prompt_id: None,
                });
                Ok(())
            })?;
            Ok(format!("已关注《{}》", task.title))
        }
        Action::Unwatch { target } => {
            update(|store| {
                store.watches.retain(|watch| {
                    !(watch.session_id == target && watch.audience == scope.audience)
                });
                Ok(())
            })?;
            Ok("已取消关注".into())
        }
        Action::Schedule { time } => {
            let when = chrono::NaiveTime::parse_from_str(&time, "%H:%M")
                .map_err(|_| "请指定本机时间 HH:MM")?;
            let schedule_id = Uuid::now_v7().to_string();
            let memo = when.format("%H:%M").to_string();
            update(|store| {
                if store.schedules.len() >= 40 {
                    return Err("定时汇总数量已达上限".into());
                }
                store.schedules.push(DigestSchedule {
                    id: schedule_id.clone(),
                    audience: scope.audience.clone(),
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
            update(|store| {
                let count = store.schedules.len();
                store
                    .schedules
                    .retain(|entry| entry.id != schedule_id || entry.audience != scope.audience);
                if count == store.schedules.len() {
                    return Err("未找到这项定时汇总".into());
                }
                Ok(())
            })?;
            Ok("已取消定时汇总".into())
        }
        Action::LinkProject { target, project_id } => {
            let task = target_task(app, scope, &target).await?;
            let project = allowed_project(app, scope, &project_id).await?;
            crate::projects::attach_independent_session(&project_id, &task)?;
            let _ = app.emit("projects://assistant-updated", ());
            Ok(format!("任务已移入《{project}》"))
        }
        Action::Restore { target } => {
            archived_task(app, scope, &target).await?;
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
                    .retain(|item| item.audience != scope.audience || item.key != key);
                if store.memories.len() >= 128 {
                    return Err("助理记忆数量已达上限".into());
                }
                store.memories.push(Memory {
                    audience: scope.audience.clone(),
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
                    .retain(|item| item.audience != scope.audience || item.key != key);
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
        prompt: Uuid::now_v7().to_string(),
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
        auth.check_session(app, target)?;
    }
    action_progress(
        proposal,
        ActionProgress::Sending {
            process: action_process_id(),
            dispatch: checkpoint.clone(),
        },
    )?;
    if let Some(auth) = &auth {
        if let Err(error) = crate::weixin::submit_assistant_prompt(
            app,
            auth,
            target,
            text,
            Vec::new(),
            checkpoint.prompt.clone(),
        ) {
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
                None,
                None,
                Some(checkpoint.prompt.clone()),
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
    Ok(format!(
        "已受理任务 #{target} 的提交请求，请在原任务查看执行结果"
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
        schema("assistant_tasks", "Search authorized tasks by title or conversation content, inspect a task, list status and pending interactions. Use real session IDs from here for actions.", json!({
            "query": {"type":"string"}, "target": {"type":"string"}, "status": {"type":"string"},
            "workspaces": {"type":"boolean"}, "watches": {"type":"boolean"}, "schedules":{"type":"boolean"}, "archived":{"type":"boolean"}, "memories":{"type":"boolean"}, "projects":{"type":"boolean"}
        }), &[]),
        schema("assistant_task_action", "Perform a user-requested task operation using the session permission mode. Report only the actual tool receipt; do not ask for a second confirmation.", json!({
            "kind":{"enum":["new","continue","stop","pause","rename","archive","pin","watch","unwatch","schedule","unschedule","restore","linkProject","remember","forget"]},
            "target":{"type":"string"}, "cwd":{"type":"string"}, "text":{"type":"string"}, "title":{"type":"string"},
            "pinned":{"type":"boolean"}, "recurring":{"type":"boolean"}, "time":{"type":"string"}, "scheduleId":{"type":"string"}, "projectId":{"type":"string"}, "key":{"type":"string"}, "value":{"type":"string"}
        }), &["kind"]),
        schema("assistant_files", "List deliverable files in this conversation or an authorized task. Use returned file IDs for delivery.", json!({"target":{"type":"string"}}), &[]),
        schema("assistant_file_action", "Send the user-selected deliverable to the bound Weixin chat using the session permission mode. Only send the requested files. Files produced during an incoming Weixin request will already be queued on completion.", json!({
            "target":{"type":"string"}, "fileId":{"type":"string"}
        }), &["target","fileId"]),
        schema("assistant_audio", "Generate a downloadable speech audio file from text using the current desktop's installed voice. Use for an explicit request for an audio file.", json!({
            "title":{"type":"string"}, "text":{"type":"string"}
        }), &["title","text"]),
    ]
}

pub(crate) async fn call_tool(
    app: &AppHandle,
    session_id: &str,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let scope = conversation(session_id)?.ok_or("此工具仅可从我的助理使用")?;
    if scope.audience != "local" {
        crate::weixin::assistant_authorization(&scope.audience)?;
    }
    match name {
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
            let (title, detail) = action_details(app, &scope, &action).await?;
            let proposal = propose(&scope, action, title, detail)?;
            // Runtime already gates use_tool/MCPTool through the ordinary
            // session permission policy before reaching this service. Keep the
            // durable checkpoint/deduplication, without a second UI approval.
            if !has_live_prompt(session_id) {
                return Err("当前回合已结束，操作未执行".into());
            }
            let message = resolve_action(app, Some(session_id), None, &proposal.id, true).await?;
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
) -> Result<(String, String), String> {
    let (verb, target, detail) = match action {
        Action::New {
            cwd,
            text,
            project_id,
        } => {
            if text.trim().is_empty() || text.len() > 32_000 || cwd.len() > 4096 {
                return Err("任务内容或工作区无效".into());
            }
            let resolved = app
                .state::<crate::shell_fs::FilesystemAccess>()
                .require_workspace(cwd)?;
            let cwd = resolved.to_string_lossy();
            if is_workspace(&resolved)
                || (scope.audience != "local"
                    && !crate::weixin::assistant_workspaces(&scope.audience)?
                        .iter()
                        .any(|path| path == &cwd))
            {
                return Err("请选择此对话可访问的任务工作区".into());
            }
            let project = if let Some(id) = project_id {
                format!("《{}》\n", allowed_project(app, scope, id).await?)
            } else {
                String::new()
            };
            return Ok(("新建任务".into(), format!("{project}{cwd}\n{text}")));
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
        Action::Watch { target, recurring } => (
            "关注任务",
            target,
            if *recurring {
                "持续关注"
            } else {
                "下次结束时提醒"
            }
            .into(),
        ),
        Action::Unwatch { target } => ("取消关注", target, String::new()),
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
                .find(|entry| entry.id == *schedule_id && entry.audience == scope.audience)
                .ok_or("未找到这项定时汇总")?;
            return Ok(("取消定时汇总".into(), format!("每天 {}", schedule.time)));
        }
        Action::LinkProject { target, project_id } => {
            let task = target_task(app, scope, target).await?;
            let project = allowed_project(app, scope, project_id).await?;
            return Ok((
                "移入项目".into(),
                format!(
                    "《{}》→《{project}》\n任务编号 {}",
                    task.title, task.session_id
                ),
            ));
        }
        Action::Restore { target } => {
            let task = archived_task(app, scope, target).await?;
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

async fn task_context(
    app: &AppHandle,
    scope: &Conversation,
    args: &Value,
) -> Result<Value, String> {
    if args.get("workspaces").and_then(Value::as_bool) == Some(true) {
        let roots = if scope.audience == "local" {
            crate::sessions::list_workspaces()
                .into_iter()
                .map(|workspace| workspace.cwd)
                .collect()
        } else {
            crate::weixin::assistant_workspaces(&scope.audience)?
        };
        return Ok(json!({"workspaces": roots}));
    }
    if args.get("watches").and_then(Value::as_bool) == Some(true) {
        let watches = read_store()?
            .watches
            .into_iter()
            .filter(|watch| watch.audience == scope.audience)
            .collect::<Vec<_>>();
        return Ok(json!({"watches": watches}));
    }
    if args.get("schedules").and_then(Value::as_bool) == Some(true) {
        let schedules = read_store()?
            .schedules
            .into_iter()
            .filter(|entry| entry.audience == scope.audience)
            .collect::<Vec<_>>();
        return Ok(json!({"schedules": schedules}));
    }
    if args.get("memories").and_then(Value::as_bool) == Some(true) {
        return Ok(json!({"memories": memory_values(&scope.audience)?}));
    }
    if args.get("projects").and_then(Value::as_bool) == Some(true) {
        let visible = if scope.audience == "local" {
            None
        } else {
            Some(
                list_tasks(app, &scope.audience)
                    .await?
                    .into_iter()
                    .filter_map(|task| task.project_id)
                    .collect::<std::collections::HashSet<_>>(),
            )
        };
        let projects = crate::projects::projects_load()?
            .into_iter()
            .filter_map(|project| {
                let id = project.get("id")?.as_str()?;
                visible
                    .as_ref()
                    .is_none_or(|ids| ids.contains(id))
                    .then(|| json!({"id":id,"name":project.get("name")}))
            })
            .collect::<Vec<_>>();
        return Ok(json!({"projects":projects}));
    }
    let tasks = if args.get("archived").and_then(Value::as_bool) == Some(true) {
        archived_tasks(app, &scope.audience).await?
    } else {
        list_tasks(app, &scope.audience).await?
    };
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
    for task in tasks.into_iter().filter(|task| {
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
        let snippet = if scope.audience == "local" {
            hit.and_then(|hit| hit.snippet.clone())
        } else if hit.is_some() {
            crate::sessions::public_task_reply(&task.session_id, &task.cwd, Some(query))
                .ok()
                .flatten()
        } else {
            None
        };
        if !query.is_empty()
            && !task.title.to_lowercase().contains(&needle)
            && !task.cwd.to_lowercase().contains(&needle)
            && !(if scope.audience == "local" {
                hit.is_some()
            } else {
                snippet.is_some()
            })
        {
            continue;
        }
        if scope.audience != "local"
            && crate::org::require_assistant_task_access(app, &task.session_id).await?
        {
            remember_project_source(scope, &task.session_id)?;
        }
        let interactions = suite.as_ref().map(|suite| json!({
            "permissions": suite.permissions.iter().filter(|entry| entry.session_id == task.session_id).count(),
            "questions": suite.questions.iter().filter(|entry| entry.session_id == task.session_id).count(),
            "plans": suite.plan_approvals.iter().filter(|entry| entry.session_id == task.session_id).count(),
        }));
        let latest_reply = target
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
    Ok(json!({"tasks": results}))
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
    crate::weixin::attach_assistant_file(app, session_id, file.clone());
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
    desktop_delivered: bool,
    #[serde(default)]
    weixin_delivered: bool,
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
    active: Option<String>,
    last_terminal: Option<&'static str>,
}

impl LivePrompts {
    fn promote(&mut self, prompt: &str, token: Uuid) -> bool {
        if self.posted.get(prompt) != Some(&token) {
            return false;
        }
        self.active = Some(prompt.into());
        self.last_terminal = None;
        true
    }

    fn settle(&mut self, prompt: &str, status: &'static str) -> Option<&'static str> {
        self.posted.remove(prompt)?;
        if self.active.as_deref() == Some(prompt) {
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

fn live_prompt(session_id: &str) -> Option<String> {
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
}

pub(crate) fn post_prompt<T>(
    session_id: &str,
    prompt: &str,
    token: Uuid,
    enqueue: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut running = RUNNING.get_or_init(Default::default).lock().unwrap();
    let live = running.entry(session_id.into()).or_default();
    if live.posted.contains_key(prompt) {
        return Err("该消息正在处理，请等待当前发送结束".into());
    }
    live.posted.insert(prompt.into(), token);
    // Only the synchronous, unbounded ACP send runs inside this critical
    // section. No completion or promotion can slip past registration.
    match enqueue() {
        Ok(response) => Ok(response),
        Err(error) => {
            live.posted.remove(prompt);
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
    complete: &crate::harness::bridge::CompleteEvent,
    status: &'static str,
) {
    settle_posting(&complete.session_id, &complete.prompt_id, None, status);
    // Completing a dispatched action is independent of the session badge.
    finish_dispatched_action(
        &complete.session_id,
        &complete.prompt_id,
        match status {
            "completed" => "任务回合已完成",
            "stopped" => "任务回合已停止",
            "paused" => "任务回合已暂停",
            _ => "任务回合未完成，请打开任务查看",
        },
    );
    if !read_store().is_ok_and(|store| {
        store
            .watches
            .iter()
            .any(|watch| watch.session_id == complete.session_id)
    }) {
        return;
    }
    let result = update(|store| {
        for watch in store.watches.iter_mut().filter(|watch| {
            watch.session_id == complete.session_id
                && watch.last_prompt_id.as_deref() != Some(&complete.prompt_id)
        }) {
            watch.last_prompt_id = Some(complete.prompt_id.clone());
            {
                store.notices.push(Notice {
                    id: Uuid::now_v7().to_string(),
                    audience: watch.audience.clone(),
                    source_session: Some(complete.session_id.clone()),
                    body: match status {
                        "completed" => "最近一轮已结束".into(),
                        "stopped" => "最近一轮已停止".into(),
                        "paused" => "最近一轮已暂停".into(),
                        _ => "最近一轮未能完成".into(),
                    },
                    desktop_delivered: false,
                    weixin_delivered: false,
                });
            }
        }
        store
            .watches
            .retain(|watch| watch.recurring || watch.session_id != complete.session_id);
        Ok(())
    });
    if let Err(error) = result {
        tracing::warn!(%error, "could not record assistant watch notice");
    }
}

fn in_quiet_time(now: chrono::NaiveTime, prefs: &Preferences) -> bool {
    match (
        chrono::NaiveTime::parse_from_str(&prefs.quiet_start, "%H:%M"),
        chrono::NaiveTime::parse_from_str(&prefs.quiet_end, "%H:%M"),
    ) {
        (Ok(start), Ok(end)) if start < end => start <= now && now < end,
        (Ok(start), Ok(end)) if start > end => now >= start || now < end,
        _ => false,
    }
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
            if !read_store().is_ok_and(|store| {
                store
                    .watches
                    .iter()
                    .any(|watch| watch.session_id == session_id)
            }) {
                return;
            }
            if let Err(error) = update(|store| {
                for watch in store
                    .watches
                    .iter()
                    .filter(|watch| watch.session_id == session_id)
                {
                    let id = format!("{}:{request_id}", watch.id);
                    if !store.notices.iter().any(|notice| notice.id == id) {
                        store.notices.push(Notice {
                            id,
                            audience: watch.audience.clone(),
                            source_session: Some(session_id.into()),
                            body: body.into(),
                            desktop_delivered: false,
                            weixin_delivered: false,
                        });
                    }
                }
                Ok(())
            }) {
                tracing::warn!(%error, %request_id, "assistant interaction reminder was not saved");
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
    // Keep delivery flags on the same record. A persistently offline
    // channel must not monopolize the head of the queue after a restart.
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

async fn tick(app: &AppHandle) -> Result<(), String> {
    let snapshot = read_store()?;
    let now = chrono::Local::now();
    if in_quiet_time(now.time(), &snapshot.preferences) {
        return Ok(());
    }
    let today = now.date_naive().to_string();
    let time = now.format("%H:%M").to_string();
    for schedule in snapshot.schedules {
        if schedule.last_day.as_ref() == Some(&today) || time < schedule.time {
            continue;
        }
        let Ok(tasks) = list_tasks(app, &schedule.audience).await else {
            continue;
        };
        let total = tasks.len();
        let mut counts = std::collections::BTreeMap::new();
        for task in tasks {
            *counts
                .entry(task.status.unwrap_or_else(|| "unknown".into()))
                .or_insert(0) += 1;
        }
        let count = |key: &str| counts.get(key).copied().unwrap_or(0);
        let body = format!("任务汇总：共 {total} 项，运行中 {}，待处理 {}，最近一轮已结束 {}，失败 {}，状态未知 {}。",
            count("working") + count("planning"), count("awaiting_permission") + count("awaiting_answer")
                + count("awaiting_approval"), count("completed"), count("failed"), count("unknown"));
        update(|store| {
            if let Some(live) = store
                .schedules
                .iter_mut()
                .find(|item| item.id == schedule.id && item.last_day.as_ref() != Some(&today))
            {
                live.last_day = Some(today.clone());
                {
                    store.notices.push(Notice {
                        id: Uuid::now_v7().to_string(),
                        audience: schedule.audience,
                        source_session: None,
                        body,
                        desktop_delivered: false,
                        weixin_delivered: false,
                    });
                }
            }
            Ok(())
        })?;
    }
    for notice in next_notices()? {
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
        let desktop_done = notice.desktop_delivered
            || !snapshot.preferences.desktop_reminders
            || crate::notifications::assistant_desktop_reminder(
                app,
                &notice.id,
                notice.source_session.as_deref(),
                &message,
            )
            .await
            .is_ok();
        let weixin_done = notice.weixin_delivered
            || !remote
            || !snapshot.preferences.weixin_reminders
            || crate::weixin::notify_assistant(
                &notice.audience,
                &notice.id,
                notice.source_session.as_deref(),
                &message,
            )
            .await
            .is_ok();
        record_notice_delivery(notice, &message, desktop_done, weixin_done)?;
    }
    Ok(())
}

fn record_notice_delivery(
    notice: Notice,
    message: &str,
    desktop_done: bool,
    weixin_done: bool,
) -> Result<(), String> {
    update(|store| {
        if let Some(item) = store.notices.iter_mut().find(|item| item.id == notice.id) {
            item.desktop_delivered |= desktop_done;
            item.weixin_delivered |= weixin_done;
        }
        if desktop_done && weixin_done {
            store.notices.retain(|item| item.id != notice.id);
            if store.activity.len() >= MAX_ACTIVITY {
                store.activity.remove(0);
            }
            store.activity.push(Activity {
                title: message.chars().take(256).collect(),
                status: "提醒".into(),
                session_id: notice.source_session,
                at: chrono::Utc::now().to_rfc3339(),
            });
        }
        Ok(())
    })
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

fn memory_values(audience: &str) -> Result<std::collections::BTreeMap<String, String>, String> {
    Ok(read_store()?
        .memories
        .into_iter()
        .filter(|item| item.audience == audience)
        .rev()
        .take(16)
        .map(|item| (item.key, item.value))
        .collect())
}

async fn archived_tasks(app: &AppHandle, audience: &str) -> Result<Vec<SessionSummary>, String> {
    let tasks = if audience == "local" {
        let access = app.state::<crate::shell_fs::FilesystemAccess>();
        crate::sessions::list_all_sessions(true)?
            .into_iter()
            .filter(|task| {
                task.archived == Some(true)
                    && !task.hidden
                    && !is_workspace(Path::new(&task.cwd))
                    && access.require_workspace(&task.cwd).is_ok()
            })
            .collect()
    } else {
        crate::weixin::assistant_archived_sessions(app, audience)?
    };
    authorized_project_tasks(app, tasks).await
}

async fn archived_task(
    app: &AppHandle,
    scope: &Conversation,
    target: &str,
) -> Result<SessionSummary, String> {
    archived_tasks(app, &scope.audience)
        .await?
        .into_iter()
        .find(|task| task.session_id == target)
        .ok_or_else(|| "没有找到该归档任务，或任务不在授权范围内".into())
}

async fn allowed_project(
    app: &AppHandle,
    scope: &Conversation,
    id: &str,
) -> Result<String, String> {
    if scope.audience != "local"
        && !list_tasks(app, &scope.audience)
            .await?
            .iter()
            .any(|task| task.project_id.as_deref() == Some(id))
    {
        return Err("没有可通过当前微信访问的目标项目任务".into());
    }
    let project = crate::projects::load_local_project(id)?.ok_or("目标项目不存在")?;
    Ok(project
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("项目")
        .to_owned())
}

pub(crate) async fn check_conversation_access(
    app: &AppHandle,
    session_id: &str,
) -> Result<(), String> {
    let workspace = app
        .state::<HarnessState>()
        .session_workspace(session_id)
        .ok()
        .or_else(|| crate::meta::session_workspace(session_id));
    if !workspace.as_deref().is_some_and(is_workspace) {
        return Ok(());
    }
    let scope = conversation(session_id)?.ok_or("助理会话已失效，请从侧栏重新打开")?;
    if !conversation_scope_current(app, &scope).await? {
        return Err("微信或组织项目范围已变化，请从侧栏重新打开助理".into());
    }
    Ok(())
}

async fn conversation_scope_current(app: &AppHandle, scope: &Conversation) -> Result<bool, String> {
    if scope.audience == "local" {
        return Ok(true);
    }
    if crate::weixin::assistant_audience()?.as_deref() != Some(&scope.audience) {
        return Ok(false);
    }
    for source in &scope.shared_project_sources {
        if !crate::org::assistant_project_source_access(app, source).await? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn remember_project_source(scope: &Conversation, source: &str) -> Result<(), String> {
    if scope.audience == "local" || scope.shared_project_sources.iter().any(|id| id == source) {
        return Ok(());
    }
    update(|store| {
        let live = store
            .conversations
            .iter_mut()
            .find(|entry| entry.session_id == scope.session_id && entry.audience == scope.audience)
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
    use super::*;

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
        let result = post_prompt(sid, &id, Uuid::now_v7(), || {
            crate::harness::agent_runtime::enqueue_prepared_prompt(&client.tx, req)
                .map_err(|err| err.to_string())
        });
        assert!(result.is_err());
        assert!(!has_live_prompt(sid));
    }

    #[test]
    fn phase5_watch_completion_survives_full_queue_and_partial_delivery_restart() {
        let Some(step) = crate::providers::phase5_restart(&["full", "drain", "retry", "verify"])
        else {
            return;
        };
        let event = crate::harness::bridge::CompleteEvent {
            session_id: "task".into(),
            prompt_id: "turn".into(),
            stop_reason: "end_turn".into(),
            turn_id: None,
            cancel_trigger: None,
            cancellation_category: None,
            agent_result: None,
            recovery_summary: false,
        };
        if step == "full" {
            update(|store| {
                for i in 0..200 {
                    store.notices.push(Notice {
                        id: i.to_string(),
                        audience: "local".into(),
                        source_session: None,
                        body: "old".into(),
                        desktop_delivered: false,
                        weixin_delivered: false,
                    });
                }
                store.watches.push(Watch {
                    id: "watch".into(),
                    session_id: "task".into(),
                    audience: "fixture".into(),
                    recurring: false,
                    last_prompt_id: None,
                });
                Ok(())
            })
            .unwrap();
            observe_completion(&event, "completed");
            return;
        }
        observe_completion(&event, "completed");
        let mut restored = read_store().unwrap();
        assert!(restored.watches.is_empty());
        if step == "drain" {
            assert_eq!(restored.notices.len(), 201);
            let batch = notice_batch(&mut restored).collect::<Vec<_>>();
            assert_eq!(batch.len(), 200);
            for old in batch {
                assert!(old.source_session.is_none());
                record_notice_delivery(old, "old", true, true).unwrap();
            }
            let next = notice_batch(&mut read_store().unwrap()).next().unwrap();
            assert_eq!(next.source_session.as_deref(), Some("task"));
            record_notice_delivery(next, "new", true, false).unwrap();
        } else if step == "retry" {
            assert_eq!(restored.notices.len(), 1);
            let next = notice_batch(&mut restored).next().unwrap();
            assert!(next.desktop_delivered && !next.weixin_delivered);
            record_notice_delivery(next, "new", true, true).unwrap();
        } else {
            assert!(restored.notices.is_empty());
            assert_eq!(
                restored
                    .activity
                    .iter()
                    .filter(|a| a.title == "new")
                    .count(),
                1
            );
        }
    }

    #[test]
    fn overflow_notices_survive_restart_and_drain_in_order() {
        let mut store = Store::default();
        for index in 0..202 {
            store.notices.push(Notice {
                id: index.to_string(),
                audience: "local".into(),
                source_session: None,
                body: "提醒".into(),
                desktop_delivered: false,
                weixin_delivered: false,
            });
        }
        let mut restored: Store =
            serde_json::from_slice(&serde_json::to_vec(&store).unwrap()).unwrap();
        for item in &mut store.notices[..200] {
            item.desktop_delivered = true;
            item.audience = "weixin".into();
        }
        assert_eq!(notice_batch(&mut store).count(), 200);
        let mut retried: Store =
            serde_json::from_slice(&serde_json::to_vec(&store).unwrap()).unwrap();
        let mut second = notice_batch(&mut retried);
        assert_eq!(second.next().unwrap().id, "200");
        assert_eq!(second.next().unwrap().id, "201");
        assert!(second.all(|n| n.desktop_delivered && !n.weixin_delivered));
        restored.notices.drain(..200);
        assert_eq!(
            notice_batch(&mut restored)
                .map(|item| item.id)
                .collect::<Vec<_>>(),
            ["200", "201"]
        );
    }

    #[test]
    fn quiet_hours_can_cross_midnight() {
        let prefs = Preferences {
            quiet_start: "22:30".into(),
            quiet_end: "07:00".into(),
            ..Default::default()
        };
        let time = |value| chrono::NaiveTime::parse_from_str(value, "%H:%M").unwrap();
        assert!(in_quiet_time(time("22:30"), &prefs));
        assert!(in_quiet_time(time("06:59"), &prefs));
        assert!(!in_quiet_time(time("07:00"), &prefs));
        assert!(!in_quiet_time(time("14:00"), &prefs));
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
    fn assistant_action_fields_use_the_tool_protocol_names() {
        let action = serde_json::from_value::<Action>(json!({
            "kind":"unschedule","scheduleId":"schedule-1"
        }))
        .unwrap();
        assert!(matches!(action, Action::Unschedule{schedule_id} if schedule_id == "schedule-1"));
    }
}
