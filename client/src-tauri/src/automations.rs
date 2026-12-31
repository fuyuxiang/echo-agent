//! Automations (定时任务) — EchoAgent-managed local scheduler.
//!
//! EchoAgent only exposes `echo.agent/scheduler/delete` (deleting tasks it created itself
//! via tool calls). It does NOT let a client create new scheduled tasks.
//! EchoAgent's automation panel needs create/update/list, so EchoAgent keeps
//! its own automation table in `~/.echo-agent/echoagent-automations.json` and a run
//! record table in `~/.echo-agent/echoagent-automation-records.json`.
//!
//! Data model mirrors EchoAgent's automation panel 1:1:
//!  - scheduleType: "recurring" | "once"
//!  - recurring schedule: freq DAILY/WEEKLY/MONTHLY/YEARLY/HOURLY + interval
//!    (双周 = WEEKLY interval 2; 按间隔 = HOURLY + intervalHours) + byday /
//!    bymonthday / bymonth + byhour:byminute
//!  - once: scheduledDate (YYYY-MM-DD) + scheduledTime (HH:MM)
//!  - validity window: validFromDate / validUntilDate (recurring only)
//!  - extras: skills, expert, connectorIds, permissionMode, pushToWeChat
//!
//! At fire time the scheduler creates or resumes the task-owned session in its
//! cwd and sends an independently identified prompt; a run record (running → success/failed) is
//! written so the 运行记录 tab can render history.
//!
//! The scheduler runs in-process (tokio task). A short polling interval keeps
//! minute-precision schedules responsive while the persisted occurrence claim
//! still guarantees that a due run is dispatched only once.

mod templates;

use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use chrono::{
    DateTime, Datelike, Duration, Local, MappedLocalTime, NaiveDate, NaiveDateTime, NaiveTime,
    Weekday,
};
use echo_agent_runtime::session::helpers::host_prompt_admission::{self, HostPromptAdmission};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
use tauri_plugin_autostart::ManagerExt;

use crate::harness::state::HarnessState;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

/// Hard upper bound for one unattended Agent turn. A scheduler must never be
/// held indefinitely by a missing permission response, a wedged provider, or a
/// tool process that forgot to terminate.
const AUTOMATION_RUN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);
const MAX_CONCURRENT_AUTOMATION_RUNS: usize = 3;
const AUTOMATION_SCHEDULER_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

// ---------- models ----------

/// RRULE-like frequency. Serialized as "DAILY" | "WEEKLY" | "MONTHLY" |
/// "YEARLY" | "HOURLY" to match the frontend model.
#[allow(clippy::upper_case_acronyms)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScheduleFreq {
    DAILY,
    WEEKLY,
    MONTHLY,
    YEARLY,
    HOURLY,
}

fn default_interval() -> u32 {
    1
}
fn default_hour() -> u32 {
    9
}
fn default_new_session_each_run() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSchedule {
    pub freq: ScheduleFreq,
    /// 1 = every week, 2 = bi-weekly (WEEKLY only).
    #[serde(default = "default_interval")]
    pub interval: u32,
    /// Weekday codes "MO".."SU".
    #[serde(default)]
    pub byday: Vec<String>,
    /// Days of month 1..=31 (MONTHLY/YEARLY).
    #[serde(default)]
    pub bymonthday: Vec<u32>,
    /// Months 1..=12 (YEARLY).
    #[serde(default)]
    pub bymonth: Vec<u32>,
    #[serde(default = "default_hour")]
    pub byhour: u32,
    #[serde(default)]
    pub byminute: u32,
    /// 按间隔: every N hours (HOURLY).
    #[serde(default = "default_interval")]
    pub interval_hours: u32,
}

impl Default for AutomationSchedule {
    fn default() -> Self {
        Self {
            freq: ScheduleFreq::DAILY,
            interval: 1,
            byday: ALL_DAYS.iter().map(|s| s.to_string()).collect(),
            bymonthday: vec![],
            bymonth: vec![],
            byhour: 9,
            byminute: 0,
            interval_hours: 1,
        }
    }
}

const ALL_DAYS: [&str; 7] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<templates::Binding>,
    /// Resolve the current local project instructions at each run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_weekly_report: Option<bool>,
    pub id: String,
    pub name: String,
    /// The prompt to send when this automation fires.
    pub prompt: String,
    /// Authorized workspace directories. The first entry is the run cwd.
    #[serde(default)]
    pub cwds: Vec<String>,
    /// "ACTIVE" | "PAUSED".
    #[serde(default = "default_status")]
    pub status: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub model_is_thinking: bool,
    #[serde(default)]
    pub cross_provider_fallback: bool,
    #[serde(default)]
    pub recover_after_interruption: bool,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub expert_id: Option<String>,
    #[serde(default)]
    pub expert_name: Option<String>,
    /// Stable catalog identity for a desktop-shipped expert.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin_expert_id: Option<String>,
    /// Local definition identity. Desktop catalog entries previously stored this too.
    #[serde(default)]
    pub expert_path: Option<String>,
    #[serde(default)]
    pub connector_ids: Vec<String>,
    /// "fullAccess" | "default".
    #[serde(default = "default_permission_mode")]
    pub permission_mode: String,
    /// "recurring" | "once".
    #[serde(default = "default_schedule_type")]
    pub schedule_type: String,
    #[serde(default)]
    pub schedule: AutomationSchedule,
    /// Once mode: YYYY-MM-DD.
    #[serde(default)]
    pub scheduled_date: Option<String>,
    /// Once mode: HH:MM.
    #[serde(default)]
    pub scheduled_time: Option<String>,
    /// Recurring validity window (YYYY-MM-DD, inclusive).
    #[serde(default)]
    pub valid_from_date: Option<String>,
    #[serde(default)]
    pub valid_until_date: Option<String>,
    #[serde(default)]
    pub push_to_we_chat: bool,
    #[serde(default)]
    pub review_publication: bool,
    /// Missing in legacy tasks: preserve their independent-session behavior.
    #[serde(default = "default_new_session_each_run")]
    pub new_session_each_run: bool,
    /// Native-owned context generation. Editors cannot assign session identities.
    #[serde(default)]
    pub context_generation: u64,
    /// Only configuration edits advance this version. Status, execution times
    /// and session ownership are always taken from the live scheduler record.
    #[serde(default)]
    pub edit_revision: u64,
    #[serde(default)]
    pub dedicated_session_id: Option<String>,
    #[serde(default)]
    pub last_run_at: Option<String>,
    #[serde(default)]
    pub next_run_at: Option<String>,
    pub created_at: String,
}

impl Automation {
    fn is_project_weekly_report(&self) -> bool {
        self.project_id.is_some() && self.project_weekly_report == Some(true)
    }
}

fn default_status() -> String {
    "ACTIVE".into()
}
fn default_permission_mode() -> String {
    "default".into()
}
fn default_schedule_type() -> String {
    "recurring".into()
}

/// A single run-history entry (运行记录 / inbox item).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationExecutionSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub prompt: String,
    pub new_session_each_run: bool,
    pub permission_mode: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub project_weekly_report: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutomationCleanupStatus {
    Running,
    Failed,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunCleanup {
    pub status: AutomationCleanupStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl AutomationRunCleanup {
    fn unresolved(&self) -> bool {
        self.status != AutomationCleanupStatus::Completed
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunRecord {
    pub id: String,
    pub automation_id: String,
    pub automation_name: String,
    /// "queued" | "running" | "success" | "failed" | "interrupted" | "stopped".
    pub status: String,
    pub started_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    /// Identity of this run's first prompt; historical sessions may be reused.
    #[serde(default)]
    pub prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovered_from_prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_summary_status: Option<RecoverySummaryStatus>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runtime_interrupted: bool,
    #[serde(default)]
    pub notification_delivery: Option<String>,
    #[serde(default, skip_deserializing)]
    pub publication_pending: bool,
    #[serde(default)]
    pub completion_pending: bool,
    /// Execution is already terminal; resource cleanup has its own lifecycle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup: Option<AutomationRunCleanup>,
    #[serde(default)]
    pub stop_requested: bool,
    /// Derived from the pending interaction registries when taking a snapshot.
    #[serde(default, skip_deserializing)]
    pub needs_attention: bool,
    #[serde(default)]
    pub waiting_reason: Option<String>,
    /// Non-authoritative audit data retained after recovery input is retired.
    #[serde(default)]
    pub execution_config: Option<AutomationExecutionSummary>,
    /// Workspace used by this run. Persisted so a run can be opened after a
    /// restart without guessing the session's directory from renderer state.
    #[serde(default)]
    pub cwd: Option<String>,
    /// Model selected when the run was dispatched.
    #[serde(default)]
    pub model_id: Option<String>,
    /// Immutable execution input captured when the occurrence was claimed.
    /// Recovery must not silently run a later edit under an older queue row.
    #[serde(default)]
    pub automation_snapshot: Option<Automation>,
    /// Persisted due timestamp for scheduled runs. This is an occurrence key,
    /// useful for diagnosing/recovering a crash between claim and dispatch.
    #[serde(default)]
    pub scheduled_for: Option<String>,
    /// Human-readable dispatch/runtime failure reason.
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoverySummaryStatus {
    Completed,
    Failed,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct AutomationStore {
    #[serde(default)]
    pub automations: Vec<Automation>,
    /// Explicit pauses apply only to the scheduled queue rows observed at
    /// that instant. A once-only claim also sets PAUSED, without cancelling.
    #[serde(
        default,
        rename = "pausedRunIds",
        skip_serializing_if = "HashSet::is_empty"
    )]
    paused_run_ids: HashSet<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct RunRecordStore {
    // Only a missing file starts empty. Every writer, including older versions,
    // persists this array; an unrecognized object cannot prove cleanup is done.
    pub records: Vec<AutomationRunRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSnapshot {
    pub automations: Vec<Automation>,
    pub records: Vec<AutomationRunRecord>,
}

/// Small push event used to invalidate renderer snapshots and immediately
/// hydrate a newly-created background session in the sidebar.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationUpdateEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub project_weekly_report: bool,
    pub phase: String,
    pub automation_id: String,
    pub automation_name: String,
    pub record_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_summary_status: Option<RecoverySummaryStatus>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runtime_interrupted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Concrete model bound to this newly created session, never the Auto sentinel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub(crate) fn emit_automation_update(app: &AppHandle, event: AutomationUpdateEvent) {
    if let Err(error) = app.emit("agent://automation-update", &event) {
        tracing::warn!(%error, record_id = %event.record_id, "failed to emit automation lifecycle update");
    }
}

enum RunUpdate<'a> {
    Queued,
    Running,
    SessionCreated(&'a str, &'a str, &'a str),
    Cleanup {
        session_id: &'a str,
    },
    Failed {
        session_id: Option<&'a str>,
        error: &'a str,
    },
}

fn emit_run_update(
    app: &AppHandle,
    automation: &Automation,
    record_id: &str,
    cwd: &Path,
    update: RunUpdate<'_>,
) {
    emit_automation_update(app, run_update_event(automation, record_id, cwd, update));
}

fn run_update_event(
    automation: &Automation,
    record_id: &str,
    cwd: &Path,
    update: RunUpdate<'_>,
) -> AutomationUpdateEvent {
    let current_model_id = match &update {
        RunUpdate::SessionCreated(_, model_id, _) => Some((*model_id).to_string()),
        _ => None,
    };
    let prompt_id = match &update {
        RunUpdate::SessionCreated(_, _, prompt_id) => Some((*prompt_id).to_string()),
        _ => None,
    };
    let (phase, status, session_id, error) = match update {
        RunUpdate::Queued => ("queued", "queued", None, None),
        RunUpdate::Running => ("running", "running", None, None),
        RunUpdate::SessionCreated(session_id, _, _) => {
            ("sessionCreated", "running", Some(session_id), None)
        }
        RunUpdate::Cleanup { session_id } => ("cleanup", "failed", Some(session_id), None),
        RunUpdate::Failed { session_id, error } => ("finished", "failed", session_id, Some(error)),
    };
    AutomationUpdateEvent {
        project_id: automation.project_id.clone(),
        project_weekly_report: automation.is_project_weekly_report(),
        current_model_id,
        prompt_id,
        phase: phase.into(),
        automation_id: automation.id.clone(),
        automation_name: automation.name.clone(),
        record_id: record_id.into(),
        status: status.into(),
        recovery_summary_status: None,
        runtime_interrupted: false,
        session_id: session_id.map(str::to_string),
        cwd: Some(cwd.to_string_lossy().into_owned()),
        error: error.map(str::to_string),
    }
}

// ---------- persistence ----------

fn store_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("echoagent-automations.json")
}
fn records_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("echoagent-automation-records.json")
}

static STORE_ACCESS: OnceLock<Mutex<()>> = OnceLock::new();
static RECORD_ACCESS: OnceLock<Mutex<()>> = OnceLock::new();
static FULL_ACCESS_SESSIONS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static AUTOMATION_RUN_SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn store_access() -> &'static Mutex<()> {
    STORE_ACCESS.get_or_init(|| Mutex::new(()))
}

fn record_access() -> &'static Mutex<()> {
    RECORD_ACCESS.get_or_init(|| Mutex::new(()))
}

fn full_access_sessions() -> &'static Mutex<HashSet<String>> {
    FULL_ACCESS_SESSIONS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn automation_run_slots() -> &'static Arc<tokio::sync::Semaphore> {
    AUTOMATION_RUN_SLOTS
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_AUTOMATION_RUNS)))
}

/// Serialize occurrences of the same automation while still allowing the
/// scheduler to persist and display a due occurrence immediately. Weak values
/// keep deleted automation ids from accumulating for the lifetime of the app.
fn automation_run_lock(automation_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap();
    if let Some(lock) = locks.get(automation_id).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, lock| lock.strong_count() > 0);
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(automation_id.to_string(), Arc::downgrade(&lock));
    lock
}

pub fn has_active_automations() -> bool {
    let _guard = store_access().lock().unwrap();
    match read_store() {
        Ok(store) => store
            .automations
            .iter()
            .any(|automation| automation.status == "ACTIVE"),
        Err(error) => {
            // A damaged/unreadable schedule must not make the resident process
            // silently exit and miss tasks before the user can repair it.
            tracing::error!(%error, "failed to inspect automation store");
            true
        }
    }
}

fn with_autostart_write_permission<T>(
    review: Option<&str>,
    packaged_validation: Option<&str>,
    operation: impl FnOnce() -> T,
) -> Option<T> {
    // These explicit acceptance modes must never change the user's OS login
    // item, whose plugin key is the package name rather than the profile ID.
    if review == Some("1") || packaged_validation == Some("1") {
        return None;
    }
    Some(operation())
}

fn sync_autostart_enabled(app: &AppHandle, enabled: bool) {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        let review = std::env::var("ECHO_DESKTOP_REVIEW").ok();
        let packaged_validation = std::env::var("ECHO_DESKTOP_VALIDATION").ok();
        with_autostart_write_permission(review.as_deref(), packaged_validation.as_deref(), || {
            let manager = app.autolaunch();
            let result = if enabled {
                manager.enable()
            } else {
                manager.disable()
            };
            if let Err(error) = result {
                tracing::warn!(%error, enabled, "failed to synchronize automation autostart");
            }
        });
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    let _ = (app, enabled);
}

pub fn sync_autostart_state(app: &AppHandle) {
    sync_autostart_enabled(app, has_active_automations());
}

fn resident_runtime_has_work() -> bool {
    let has_schedule = {
        let _guard = store_access().lock().unwrap();
        read_store().is_ok_and(|store| store.automations.iter().any(|item| item.status == "ACTIVE"))
    };
    if has_schedule {
        return true;
    }
    let _guard = record_access().lock().unwrap();
    read_records().is_ok_and(|store| {
        store
            .records
            .iter()
            .any(|record| matches!(record.status.as_str(), "queued" | "running"))
    })
}

pub(crate) fn start_runtime_supervisor(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        use crate::harness::bridge::{FolderTrusts, Permissions, PlanApprovals, Questions};
        use std::{sync::atomic::Ordering, time::Duration};
        let mut retry_delay = Duration::from_secs(2);
        loop {
            tokio::time::sleep(retry_delay).await;
            let state = app.state::<HarnessState>();
            if crate::EXIT_IN_PROGRESS.load(Ordering::Acquire)
                || state
                    .tx
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|tx| !tx.is_closed())
                || crate::harness::policy::require_feature("automations").is_err()
            {
                retry_delay = Duration::from_secs(2);
                continue;
            }
            if !resident_runtime_has_work() {
                retry_terminal_completions(&app);
                retry_delay = Duration::from_secs(10);
                continue;
            }
            let result = crate::harness::commands::agent_init(
                app.clone(),
                state,
                app.state::<Permissions>(),
                app.state::<Questions>(),
                app.state::<PlanApprovals>(),
                app.state::<FolderTrusts>(),
                None,
            )
            .await;
            match result {
                Ok(_) => retry_delay = Duration::from_secs(2),
                Err(error) => {
                    tracing::warn!(%error, "resident automation runtime start failed");
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(60));
                }
            }
        }
    });
}

fn write_json(path: &Path, body: &str) -> Result<(), String> {
    crate::paths::write_private_file(path, body.as_bytes())
}

const MAX_AUTOMATION_STORE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TERMINAL_FACT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_AUTOMATION_RECORD_BYTES: u64 = 32 * 1024 * 1024;
const MAX_AUTOMATION_SKILL_BYTES: u64 = 2 * 1024 * 1024;

fn read_bounded_string(path: &Path, max_bytes: u64) -> Result<Option<String>, String> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("inspect {}: {error}", path.display())),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!(
            "{} must be a regular, non-symlink file",
            path.display()
        ));
    }
    if metadata.len() > max_bytes {
        return Err(format!(
            "{} exceeds the {} byte safety limit",
            path.display(),
            max_bytes
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = options
        .open(path)
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    if !file
        .metadata()
        .map_err(|error| format!("inspect opened {}: {error}", path.display()))?
        .is_file()
    {
        return Err(format!("{} changed while opening", path.display()));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!(
            "{} exceeds the {} byte safety limit",
            path.display(),
            max_bytes
        ));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|error| format!("{} is not valid UTF-8: {error}", path.display()))
}

/// Read the automation store. A missing file is an empty store; unreadable or
/// corrupt data is an error so a later mutation cannot silently erase it.
/// Accepts the legacy v1 shape ({schedule:{type:"daily"|...}}, lowercase
/// status, single `cwd` string) and migrates it in memory.
fn read_store() -> Result<AutomationStore, String> {
    read_store_with_repairs().map(|(store, _)| store)
}

fn read_store_with_repairs() -> Result<(AutomationStore, bool), String> {
    let path = store_path();
    let content = match read_bounded_string(&path, MAX_AUTOMATION_STORE_BYTES)? {
        Some(content) => content,
        None => return Ok((AutomationStore::default(), false)),
    };
    let mut value = serde_json::from_str::<serde_json::Value>(&content)
        .map_err(|error| format!("parse {}: {error}", path.display()))?;
    let migrated = migrate_legacy_json(&mut value);
    let mut store = serde_json::from_value(value)
        .map_err(|error| format!("migrate {}: {error}", path.display()))?;
    let mut repaired = pause_automations_with_removed_models(&mut store) || migrated;
    for automation in &mut store.automations {
        repaired |= migrate_builtin_expert(automation);
    }
    #[cfg(unix)]
    let repaired = repaired
        || std::fs::symlink_metadata(&path)
            .is_ok_and(|metadata| metadata.permissions().mode() & 0o777 != 0o600);
    Ok((store, repaired))
}

fn pause_automations_with_removed_models(store: &mut AutomationStore) -> bool {
    let mut changed = false;
    for automation in &mut store.automations {
        if automation
            .model_id
            .as_deref()
            .is_some_and(crate::providers::is_removed_model_id)
            && (automation.status != "PAUSED" || automation.next_run_at.is_some())
        {
            // Keep the explicit selection until the user replaces it. None is
            // Auto and would silently send an unattended task to another service.
            automation.status = "PAUSED".into();
            automation.next_run_at = None;
            changed = true;
        }
    }
    changed
}

fn migrate_bound_workflow(
    task: &mut serde_json::Map<String, serde_json::Value>,
    run_cwd: Option<&str>,
    home: &Path,
) -> Result<bool, String> {
    let Some(binding) = task.remove("workflowSkill") else {
        return Ok(false);
    };
    if binding.is_null() {
        return Ok(true);
    }
    let binding = serde_json::from_value(binding).map_err(|error| error.to_string())?;
    let cwd = run_cwd
        .or_else(|| task.get("cwds")?.get(0)?.as_str())
        .filter(|cwd| !cwd.trim().is_empty())
        .map(PathBuf::from)
        .map_or_else(crate::paths::default_workspace_dir, Ok)?;
    let (instructions, model) = crate::legacy_workflow_skills::read_binding(home, &cwd, &binding)?;
    let prompt = task
        .get("prompt")
        .and_then(serde_json::Value::as_str)
        .ok_or("任务要求缺失")?;
    task.insert(
        "prompt".into(),
        format!("{prompt}\n\n## 执行步骤\n\n{instructions}").into(),
    );
    let selected_model = task
        .get("modelId")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.trim().is_empty());
    match selected_model {
        None => {
            task.insert("modelId".into(), model.into());
        }
        Some(id) if id != model => {
            return Err("定时任务选择的模型与旧流程使用的模型不同".into());
        }
        _ => {}
    }
    let generation = task
        .get("contextGeneration")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    task.insert(
        "contextGeneration".into(),
        generation.saturating_add(1).into(),
    );
    task.remove("dedicatedSessionId");
    Ok(true)
}

/// Convert legacy v1 automation objects to the current model, in place.
fn migrate_legacy_json(root: &mut serde_json::Value) -> bool {
    let Some(items) = root.get_mut("automations").and_then(|a| a.as_array_mut()) else {
        return false;
    };
    let mut changed = false;
    let home = crate::paths::echo_agent_home_dir();
    for item in items {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        // status: "active"|"paused" → "ACTIVE"|"PAUSED"
        if let Some(status) = obj.get("status").and_then(|s| s.as_str()) {
            let upper = status.to_uppercase();
            if upper != status {
                obj.insert("status".into(), serde_json::Value::String(upper));
                changed = true;
            }
        }
        if let Some(cwd) = obj.remove("cwd") {
            changed = true;
            if let Some(cwd) = cwd.as_str().filter(|cwd| !cwd.trim().is_empty()) {
                obj.entry("cwds")
                    .or_insert_with(|| serde_json::json!([cwd]));
            }
        }
        if let Some(raw) = obj.get("cwds").and_then(|value| value.as_str()) {
            obj.insert(
                "cwds".into(),
                serde_json::json!(legacy_workspace_paths(raw)),
            );
            changed = true;
        }
        match migrate_bound_workflow(obj, None, &home) {
            Ok(migrated) => changed |= migrated,
            Err(error) => {
                tracing::warn!(id = ?obj.get("id"), %error, "paused task with unavailable former workflow instructions");
                obj.insert("status".into(), "PAUSED".into());
                obj.insert("nextRunAt".into(), serde_json::Value::Null);
                changed = true;
            }
        }
        // schedule {type: ...} → {freq: ...} (+ once fields)
        let Some(schedule) = obj.get("schedule").cloned() else {
            continue;
        };
        if schedule.get("freq").is_some() {
            continue; // already current
        }
        let Some(kind) = schedule.get("type").and_then(|t| t.as_str()) else {
            continue;
        };
        changed = true;
        let parse_time = |key: &str| -> (u32, u32) {
            schedule
                .get(key)
                .and_then(|t| t.as_str())
                .and_then(|t| {
                    let mut parts = t.split(':');
                    let h = parts.next()?.parse().ok()?;
                    let m = parts.next()?.parse().ok()?;
                    Some((h, m))
                })
                .unwrap_or((9, 0))
        };
        let mut new_schedule = serde_json::json!({
            "freq": "DAILY",
            "interval": 1,
            "byday": ALL_DAYS,
            "bymonthday": [],
            "bymonth": [],
            "byhour": 9,
            "byminute": 0,
            "intervalHours": 1,
        });
        match kind {
            "once" => {
                obj.insert(
                    "scheduleType".into(),
                    serde_json::Value::String("once".into()),
                );
                if let Some(at) = schedule.get("at").and_then(|t| t.as_str()) {
                    if let Ok(dt) = DateTime::parse_from_rfc3339(at) {
                        let local = dt.with_timezone(&Local);
                        obj.insert(
                            "scheduledDate".into(),
                            serde_json::Value::String(local.format("%Y-%m-%d").to_string()),
                        );
                        obj.insert(
                            "scheduledTime".into(),
                            serde_json::Value::String(local.format("%H:%M").to_string()),
                        );
                    }
                }
            }
            "daily" => {
                let (h, m) = parse_time("time");
                new_schedule["byhour"] = h.into();
                new_schedule["byminute"] = m.into();
            }
            "weekly" => {
                let (h, m) = parse_time("time");
                new_schedule["freq"] = "WEEKLY".into();
                new_schedule["byhour"] = h.into();
                new_schedule["byminute"] = m.into();
                // legacy weekdays: 0=Sunday .. 6=Saturday
                let codes: Vec<&str> = schedule
                    .get("weekdays")
                    .and_then(|w| w.as_array())
                    .map(|days| {
                        days.iter()
                            .filter_map(|d| d.as_u64())
                            .filter_map(|d| {
                                ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]
                                    .get(d as usize)
                                    .copied()
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if !codes.is_empty() {
                    new_schedule["byday"] = serde_json::json!(codes);
                }
            }
            "monthly" => {
                let (h, m) = parse_time("time");
                new_schedule["freq"] = "MONTHLY".into();
                new_schedule["byhour"] = h.into();
                new_schedule["byminute"] = m.into();
                if let Some(day) = schedule.get("day").and_then(|d| d.as_u64()) {
                    new_schedule["bymonthday"] = serde_json::json!([day]);
                }
            }
            _ => {}
        }
        obj.insert("schedule".into(), new_schedule);
    }
    changed
}

fn legacy_workspace_paths(raw: &str) -> Vec<&str> {
    // The old scheduler always ran in the first nonempty element. Directory
    // existence must never change where an unattended task runs on upgrade.
    // Literal paths in the older singular `cwd` field are handled separately.
    raw.split(',')
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .collect()
}

fn write_store(store: &AutomationStore) -> Result<(), String> {
    let body =
        serde_json::to_string_pretty(store).map_err(|e| format!("serialize automations: {e}"))?;
    if body.len() as u64 > MAX_AUTOMATION_STORE_BYTES {
        return Err("自动化任务数据超过 8 MiB 安全上限".into());
    }
    write_json(&store_path(), &body)
}

fn read_records() -> Result<RunRecordStore, String> {
    let path = records_path();
    let content = match read_bounded_string(&path, MAX_AUTOMATION_RECORD_BYTES)? {
        Some(content) => content,
        None => return Ok(RunRecordStore::default()),
    };
    let mut value: serde_json::Value = serde_json::from_str(&content)
        .map_err(|error| format!("parse {}: {error}", path.display()))?;
    let records = value
        .get_mut("records")
        .and_then(serde_json::Value::as_array_mut)
        .ok_or_else(|| format!("parse {}: missing or invalid records array", path.display()))?;
    {
        let home = crate::paths::echo_agent_home_dir();
        for record in records
            .iter_mut()
            .filter(|record| record["status"] == "queued")
        {
            let cwd = record["cwd"].as_str().map(str::to_owned);
            if let Some(snapshot) = record
                .get_mut("automationSnapshot")
                .and_then(serde_json::Value::as_object_mut)
            {
                if let Err(error) = migrate_bound_workflow(snapshot, cwd.as_deref(), &home) {
                    record["error"] = format!("旧版定时任务指令无法恢复：{error}").into();
                }
            }
        }
    }
    serde_json::from_value(value).map_err(|error| format!("parse {}: {error}", path.display()))
}

const MAX_RECORDS: usize = 500;

fn write_records(store: &mut RunRecordStore) -> Result<(), String> {
    prune_records(
        store,
        &pending_terminals()
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect(),
    );
    let body =
        serde_json::to_string_pretty(store).map_err(|e| format!("serialize records: {e}"))?;
    if body.len() as u64 > MAX_AUTOMATION_RECORD_BYTES {
        return Err("自动化运行记录超过 32 MiB 安全上限".into());
    }
    write_json(&records_path(), &body)
}

fn prune_records(store: &mut RunRecordStore, pending_ids: &HashSet<String>) {
    // Keep history bounded without ever evicting an unfinished run. Dropping a
    // queued/running row would also drop our durable dispatch/recovery marker.
    while store.records.len() > MAX_RECORDS {
        let Some(index) = store.records.iter().position(|record| {
            matches!(
                record.status.as_str(),
                "success" | "failed" | "interrupted" | "stopped"
            ) && !pending_ids.contains(&record.id)
                && !record_needs_cleanup(record)
        }) else {
            break;
        };
        store.records.remove(index);
    }
}

fn append_run_started(
    records: &mut RunRecordStore,
    automation: &Automation,
    started_at: &str,
    cwd: &Path,
    scheduled_for: Option<&str>,
    resolved_model_id: Option<&str>,
) -> String {
    let id = uuid::Uuid::now_v7().to_string();
    records.records.push(AutomationRunRecord {
        id: id.clone(),
        automation_id: automation.id.clone(),
        automation_name: automation.name.clone(),
        status: "queued".into(),
        started_at: started_at.into(),
        finished_at: None,
        session_id: None,
        prompt_id: None,
        recovered_from_prompt_id: None,
        recovery_summary_status: None,
        runtime_interrupted: false,
        notification_delivery: None,
        publication_pending: false,
        completion_pending: false,
        cleanup: None,
        stop_requested: false,
        needs_attention: false,
        waiting_reason: None,
        execution_config: Some(AutomationExecutionSummary {
            project_id: automation.project_id.clone(),
            template_id: automation
                .template
                .as_ref()
                .map(|template| template.id.clone()),
            prompt: automation.prompt.clone(),
            new_session_each_run: automation.new_session_each_run,
            permission_mode: automation.permission_mode.clone(),
            project_weekly_report: automation.is_project_weekly_report(),
        }),
        cwd: Some(cwd.to_string_lossy().into_owned()),
        model_id: resolved_model_id
            .map(str::to_string)
            .or_else(|| automation.model_id.clone()),
        automation_snapshot: Some(automation.clone()),
        scheduled_for: scheduled_for.map(str::to_string),
        error: None,
        archived: false,
    });
    id
}

/// Durably append a queued dispatch and return its id.
// Manual admissions may overlap a retried startup scan. Publish ownership
// while holding record_access so that an active row is never seen as orphaned.
struct ManualRun(String);

fn manual_runs() -> &'static Mutex<HashMap<String, echo_agent_acp::AcpAgentTx>> {
    static RUNS: OnceLock<Mutex<HashMap<String, echo_agent_acp::AcpAgentTx>>> = OnceLock::new();
    RUNS.get_or_init(Default::default)
}

impl ManualRun {
    fn register(id: String, tx: &echo_agent_acp::AcpAgentTx) -> Self {
        manual_runs().lock().unwrap().insert(id.clone(), tx.clone());
        Self(id)
    }
    fn active(id: &str, tx: &echo_agent_acp::AcpAgentTx) -> bool {
        manual_runs()
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|owner| owner.same_channel(tx))
    }
}

impl Drop for ManualRun {
    fn drop(&mut self) {
        manual_runs().lock().unwrap().remove(&self.0);
    }
}

fn record_run_started(
    tx: &echo_agent_acp::AcpAgentTx,
    automation: &Automation,
    started_at: &str,
    cwd: &Path,
    scheduled_for: Option<&str>,
    resolved_model_id: &str,
) -> Result<ManualRun, String> {
    let _guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    if records.records.iter().any(|record| {
        record.automation_id == automation.id
            && matches!(record.status.as_str(), "queued" | "running")
    }) {
        return Err("该自动化任务已在运行，请等待完成后再试".into());
    }
    let id = append_run_started(
        &mut records,
        automation,
        started_at,
        cwd,
        scheduled_for,
        Some(resolved_model_id),
    );
    write_records(&mut records)?;
    Ok(ManualRun::register(id, tx))
}

/// Link the newly-created session while the automation is still running.
fn record_run_session(record_id: &str, session_id: &str, prompt_id: &str) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    let record = records
        .records
        .iter_mut()
        .find(|record| record.id == record_id)
        .ok_or_else(|| format!("automation record {record_id} not found"))?;
    if record.stop_requested || !matches!(record.status.as_str(), "running" | "queued") {
        return Err("本次运行已停止，未发送任务消息".into());
    }
    record.session_id = Some(session_id.into());
    record.prompt_id = Some(prompt_id.into());
    write_records(&mut records)?;
    active_run_prompts()
        .lock()
        .unwrap()
        .insert((session_id.into(), prompt_id.into()), record_id.into());
    Ok(())
}

// Called under record_access both after acquiring a slot and immediately before
// dispatch. A queued worker may have outlived an explicit pause or stop.
fn queued_record<'a>(
    records: &'a mut RunRecordStore,
    record_id: &str,
) -> Result<Option<&'a mut AutomationRunRecord>, String> {
    let Some(index) = records.records.iter().position(|r| r.id == record_id) else {
        return Ok(None);
    };
    let record = &mut records.records[index];
    if record.status != "queued" || pending_terminals().lock().unwrap().contains_key(record_id) {
        return Ok(None);
    }
    if record.scheduled_for.is_some() {
        let _store_guard = store_access().lock().unwrap();
        let mut store = read_store()?;
        if store.paused_run_ids.contains(record_id) {
            settle_paused_runs(&mut store, records)?;
            return Ok(None);
        }
    }
    if record.stop_requested {
        // A crash may separate a queued Stop from its terminal write.
        finalize_record(record, false, &Local::now().to_rfc3339(), None, None);
        write_records(records)?;
        return Ok(None);
    }
    Ok(Some(&mut records.records[index]))
}

fn mark_record_running(record_id: &str, resolved_model_id: &str) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    let record = queued_record(&mut records, record_id)?
        .ok_or_else(|| format!("automation record {record_id} is not dispatchable"))?;
    record.status = "running".into();
    record.waiting_reason = None;
    // Auto is resolved at dispatch time. Persist the concrete id so the
    // history row remains an accurate audit record after defaults change.
    record.model_id = Some(resolved_model_id.to_string());
    write_records(&mut records)
}

enum QueuedRun {
    Retired,
    New,
    Recovery {
        session_id: String,
        model_id: String,
    },
}

fn record_recovery(record_id: &str) -> Result<QueuedRun, String> {
    let _guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    let Some(record) = queued_record(&mut records, record_id)? else {
        return Ok(QueuedRun::Retired);
    };
    let Some(source) = &record.recovered_from_prompt_id else {
        return Ok(QueuedRun::New);
    };
    if record.prompt_id.as_ref() != Some(source) {
        return Err("本次运行的恢复消息已发送".into());
    }
    Ok(QueuedRun::Recovery {
        session_id: record.session_id.clone().ok_or("检查点未绑定会话")?,
        model_id: record.model_id.clone().ok_or("检查点未绑定模型")?,
    })
}

fn set_run_waiting(record_id: &str, reason: Option<&str>) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    let mut store = read_records()?;
    let record = store
        .records
        .iter_mut()
        .find(|item| item.id == record_id)
        .ok_or("运行记录不存在")?;
    if record.stop_requested {
        return Err("本次运行已停止".into());
    }
    record.waiting_reason = reason.map(str::to_string);
    write_records(&mut store)
}

fn terminal_status(stop_requested: bool, interrupted: bool, ok: bool) -> &'static str {
    if interrupted {
        "interrupted"
    } else if stop_requested {
        "stopped"
    } else if ok {
        "success"
    } else {
        "failed"
    }
}

fn fact_is_recovery_summary(record: &AutomationRunRecord, fact: &TerminalFact) -> bool {
    record
        .recovered_from_prompt_id
        .as_ref()
        .is_some_and(|original| fact.prompt_id.as_ref() != Some(original))
}

fn fact_status(record: &AutomationRunRecord, fact: &TerminalFact) -> &'static str {
    if fact_is_recovery_summary(record, fact) && !record.stop_requested {
        return "interrupted";
    }
    terminal_status(record.stop_requested, fact.interrupted, fact.ok)
}

const RECOVERY_PROMPT_PREFIX: &str = "automation-recovery-";

pub(crate) fn is_recovery_summary_prompt(prompt_id: &str) -> bool {
    prompt_id.starts_with(RECOVERY_PROMPT_PREFIX)
}

const AUTOMATION_STOPPED_MESSAGE: &str = "本次运行已停止，后续计划不受影响";

fn finalize_record(
    record: &mut AutomationRunRecord,
    ok: bool,
    finished_at: &str,
    session_id: Option<&str>,
    error: Option<&str>,
) -> bool {
    if !matches!(record.status.as_str(), "queued" | "running") {
        return false;
    }
    record.status = terminal_status(record.stop_requested, false, ok).into();
    record.finished_at = Some(finished_at.to_string());
    record.waiting_reason = None;
    record.error = if record.stop_requested {
        Some(AUTOMATION_STOPPED_MESSAGE.into())
    } else {
        (!ok).then(|| error.unwrap_or("自动化执行失败").to_string())
    };
    record.automation_snapshot = None;
    if let Some(session_id) = session_id {
        record.session_id = Some(session_id.into());
    }
    true
}

/// Finalize a record as success/failed. The session was linked at dispatch time.
fn record_run_finished(
    record_id: &str,
    ok: bool,
    session_id: Option<&str>,
    error: Option<&str>,
) -> bool {
    record_run_finished_with_cleanup(record_id, ok, session_id, None, error, None)
}

fn record_run_finished_with_cleanup(
    record_id: &str,
    ok: bool,
    session_id: Option<&str>,
    prompt_id: Option<&str>,
    error: Option<&str>,
    cleanup: Option<AutomationRunCleanup>,
) -> bool {
    let _guard = record_access().lock().unwrap();
    if read_records()
        .ok()
        .and_then(|store| store.records.into_iter().find(|r| r.id == record_id))
        .is_some_and(|record| !matches!(record.status.as_str(), "queued" | "running"))
        && !pending_terminals().lock().unwrap().contains_key(record_id)
    {
        return false;
    }
    let mut fact = TerminalFact::new(record_id, session_id, prompt_id, ok, error, false);
    fact.cleanup = cleanup;
    match persist_terminal(fact) {
        Ok(completion) => completion.is_some(),
        Err(error) => {
            tracing::error!(%error, %record_id, "automation terminal pending retry");
            false
        }
    }
}

fn amend_cleanup_fact(fact: &mut TerminalFact, cleanup: AutomationRunCleanup) {
    fact.cleanup = Some(cleanup);
    if let Some(completion) = &mut fact.completion {
        let execution_error = if completion.event.status == "stopped" {
            Some(AUTOMATION_STOPPED_MESSAGE)
        } else {
            fact.error.as_deref()
        };
        completion.event.error = completion_error(execution_error, fact.cleanup.as_ref());
    }
}

fn pending_terminal(record_id: &str) -> Result<Option<TerminalFact>, String> {
    if let Some(fact) = pending_terminals().lock().unwrap().get(record_id).cloned() {
        return Ok(Some(fact));
    }
    let Some(body) = read_bounded_string(&terminal_path(record_id)?, MAX_TERMINAL_FACT_BYTES)?
    else {
        return Ok(None);
    };
    let fact: TerminalFact = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    if fact.record_id != record_id || fact.restored_orphan {
        return Err("清理记录与运行身份不一致".into());
    }
    pending_terminals()
        .lock()
        .unwrap()
        .insert(record_id.into(), fact.clone());
    Ok(Some(fact))
}

fn cleanup_update_fact(
    record: &AutomationRunRecord,
    cleanup: AutomationRunCleanup,
) -> TerminalFact {
    TerminalFact {
        record_id: record.id.clone(),
        session_id: record.session_id.clone(),
        prompt_id: record.prompt_id.clone(),
        ok: record.status == "success",
        interrupted: record.status == "interrupted",
        runtime_interrupted: record.runtime_interrupted,
        error: record.error.clone(),
        cleanup: Some(cleanup),
        finished_at: record
            .finished_at
            .clone()
            .unwrap_or_else(|| Local::now().to_rfc3339()),
        completion: None,
        local_notification_id: None,
        external_claimed: true,
        external_result: record.notification_delivery.clone(),
        restored_orphan: false,
        publication_approved: None,
        cleanup_only: true,
    }
}

/// Update the original timeout outbox if it is still pending. A later cleanup
/// retry updates history only and must never send the execution notification again.
fn set_run_cleanup(record_id: &str, cleanup: AutomationRunCleanup) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    // Do not hold pending_terminals while writing history: write_records uses
    // the same mutex to protect outboxes from history retention.
    let pending = pending_terminal(record_id)?;
    if let Some(mut fact) = pending {
        if fact.cleanup.is_none() {
            return Ok(());
        } // A different terminal fact won.
        amend_cleanup_fact(&mut fact, cleanup);
        pending_terminals()
            .lock()
            .unwrap()
            .insert(record_id.into(), fact.clone());
        persist_terminal(fact)?;
        return Ok(());
    }
    let records = read_records()?;
    let record = records
        .records
        .iter()
        .find(|record| record.id == record_id)
        .ok_or("运行记录不存在")?;
    if record.cleanup.is_none() {
        return Ok(());
    }
    // A completed execution's outbox may already be retired. Reuse the durable
    // retry path for cleanup-only writes without publishing its result again.
    persist_terminal(cleanup_update_fact(record, cleanup))?;
    Ok(())
}

/// Reuse the publication fence so retries and cancellation callbacks cannot
/// publish the initial timeout before its owned-session cleanup settles.
struct TimeoutPublicationHold(Option<String>);

impl TimeoutPublicationHold {
    fn new(record_id: &str) -> Self {
        Self(
            publications_in_flight()
                .lock()
                .unwrap()
                .insert(record_id.into())
                .then(|| record_id.to_string()),
        )
    }
}

impl Drop for TimeoutPublicationHold {
    fn drop(&mut self) {
        if let Some(record_id) = &self.0 {
            publications_in_flight().lock().unwrap().remove(record_id);
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutomationCompletion {
    pub push: bool,
    #[serde(default)]
    pub requires_review: bool,
    pub automation_name: String,
    pub event: AutomationUpdateEvent,
}

/// Completion identity is prompt-scoped, never inferred from session history.
#[derive(Debug)]
pub enum AutomationCompletionOutcome {
    NotAutomation,
    AlreadyFinalized,
    Persisted(Box<AutomationCompletion>),
    PersistencePending(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TerminalFact {
    record_id: String,
    session_id: Option<String>,
    prompt_id: Option<String>,
    ok: bool,
    #[serde(default)]
    interrupted: bool,
    #[serde(default)]
    runtime_interrupted: bool,
    error: Option<String>,
    #[serde(default)]
    cleanup: Option<AutomationRunCleanup>,
    finished_at: String,
    #[serde(default)]
    completion: Option<AutomationCompletion>,
    #[serde(default)]
    local_notification_id: Option<u64>,
    #[serde(default)]
    external_claimed: bool,
    #[serde(default)]
    external_result: Option<String>,
    #[serde(default)]
    publication_approved: Option<bool>,
    #[serde(default)]
    restored_orphan: bool,
    #[serde(default)]
    cleanup_only: bool,
}

impl TerminalFact {
    fn new(
        record_id: &str,
        session_id: Option<&str>,
        prompt_id: Option<&str>,
        ok: bool,
        error: Option<&str>,
        interrupted: bool,
    ) -> Self {
        Self {
            record_id: record_id.into(),
            session_id: session_id.map(str::to_owned),
            prompt_id: prompt_id.map(str::to_owned),
            ok,
            error: error.map(str::to_owned),
            interrupted,
            runtime_interrupted: false,
            cleanup: None,
            finished_at: Local::now().to_rfc3339(),
            completion: None,
            local_notification_id: None,
            external_claimed: false,
            external_result: None,
            publication_approved: None,
            restored_orphan: false,
            cleanup_only: false,
        }
    }
}

/// Reconcile a staged backup before any service can retry an outbox. Restored
/// work never runs again and external delivery is never replayed by restore.
pub(crate) fn prepare_restored_terminals(home: &Path) -> Result<(), String> {
    let history_path = home.join("echoagent-automation-records.json");
    let mut history: serde_json::Value = if history_path.exists() {
        serde_json::from_slice(&crate::shell_fs::read_regular_file_bounded(
            &history_path,
            64 * 1024 * 1024,
        )?)
        .map_err(|e| e.to_string())?
    } else {
        serde_json::json!({"records":[]})
    };
    let records = history
        .get_mut("records")
        .and_then(|v| v.as_array_mut())
        .ok_or("自动化历史格式无效")?;
    let directory = home.join("automation-terminal-outbox");
    if directory.exists() {
        for entry in std::fs::read_dir(&directory).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.path().extension().is_none_or(|e| e != "json") {
                continue;
            }
            let bytes =
                crate::shell_fs::read_regular_file_bounded(&entry.path(), MAX_TERMINAL_FACT_BYTES)?;
            let mut fact: TerminalFact =
                serde_json::from_slice(&bytes).map_err(|e| format!("自动化完成事实损坏：{e}"))?;
            let expected_name = format!("{:x}.json", Sha256::digest(fact.record_id.as_bytes()));
            if entry.file_name() != std::ffi::OsStr::new(&expected_name) {
                return Err("自动化完成事实文件身份不一致".into());
            }
            let Some(value) = records
                .iter_mut()
                .find(|v| v["id"].as_str() == Some(&fact.record_id))
            else {
                // A deleted terminal history can legitimately leave a pending
                // fact. Preserve it, but never resurrect or publish that run.
                fact.restored_orphan = true;
                fact.external_claimed = true;
                fact.external_result = Some("由备份恢复，历史已删除，未重建或补发".into());
                crate::paths::write_private_file(
                    &entry.path(),
                    &serde_json::to_vec(&fact).map_err(|e| e.to_string())?,
                )?;
                continue;
            };
            let mut record: AutomationRunRecord =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            if fact
                .session_id
                .as_ref()
                .is_some_and(|id| record.session_id.as_ref() != Some(id))
                || fact
                    .prompt_id
                    .as_ref()
                    .is_some_and(|id| record.prompt_id.as_ref() != Some(id))
            {
                return Err("自动化恢复事实轮次不一致".into());
            }
            finalize_from_fact(&mut record, &fact);
            let expected_status = fact_status(&record, &fact);
            if record.status != expected_status {
                return Err("自动化恢复事实与终态历史冲突，原数据已保留".into());
            }
            record.automation_snapshot = None;
            let mut completion = completion_for_record(&record);
            completion.push = false;
            fact.completion = Some(completion);
            fact.external_claimed = true;
            fact.external_result = Some("由备份恢复，仅恢复本地结果，未补发外部通知".into());
            crate::paths::write_private_file(
                &entry.path(),
                &serde_json::to_vec(&fact).map_err(|e| e.to_string())?,
            )?;
            *value = serde_json::to_value(record).map_err(|e| e.to_string())?;
        }
    }
    for record in records {
        if matches!(record["status"].as_str(), Some("queued" | "running")) {
            record["status"] = serde_json::json!("failed");
            record["error"] = serde_json::json!("由备份恢复，未重新执行；请检查历史结果后手动运行");
            record["finishedAt"] = serde_json::json!(chrono::Utc::now().to_rfc3339());
            record["automationSnapshot"] = serde_json::Value::Null;
        }
    }
    if history_path.exists() {
        crate::paths::write_private_file(
            &history_path,
            &serde_json::to_vec(&history).map_err(|e| e.to_string())?,
        )?;
    }
    Ok(())
}

fn active_run_prompts() -> &'static Mutex<HashMap<(String, String), String>> {
    static ACTIVE: OnceLock<Mutex<HashMap<(String, String), String>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn has_active_run_for_session(session_id: &str) -> bool {
    active_run_prompts()
        .lock()
        .unwrap()
        .keys()
        .any(|(session, _)| session == session_id)
}

pub(crate) fn active_run_for_prompt(session_id: &str, prompt_id: &str) -> Option<String> {
    active_run_prompts()
        .lock()
        .ok()?
        .get(&(session_id.into(), prompt_id.into()))
        .cloned()
}
fn pending_terminals() -> &'static Mutex<HashMap<String, TerminalFact>> {
    static PENDING: OnceLock<Mutex<HashMap<String, TerminalFact>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}
fn terminal_dir() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("automation-terminal-outbox")
}
fn terminal_path(record_id: &str) -> Result<PathBuf, String> {
    if record_id.is_empty() || record_id.len() > 256 {
        return Err("invalid automation record identity".into());
    }
    // File names never include a deserialized path component.
    let encoded = format!("{:x}", Sha256::digest(record_id.as_bytes()));
    Ok(terminal_dir().join(format!("{encoded}.json")))
}
fn matches_prompt(record: &AutomationRunRecord, session_id: &str, prompt_id: &str) -> bool {
    !prompt_id.is_empty()
        && record.session_id.as_deref() == Some(session_id)
        && record.prompt_id.as_deref() == Some(prompt_id)
}
fn apply_terminal_fact(records: &mut RunRecordStore, fact: &TerminalFact) -> Result<bool, String> {
    let record = records
        .records
        .iter_mut()
        .find(|record| record.id == fact.record_id)
        .ok_or_else(|| "自动化完成记录不存在，保留待恢复事实".to_string())?;
    if let (Some(session), Some(prompt)) = (&fact.session_id, &fact.prompt_id) {
        if !matches_prompt(record, session, prompt) {
            return Err("自动化完成轮次与记录不一致".into());
        }
    }
    Ok(finalize_from_fact(record, fact))
}
fn finalize_from_fact(record: &mut AutomationRunRecord, fact: &TerminalFact) -> bool {
    let mut changed = finalize_record(
        record,
        fact.ok,
        &fact.finished_at,
        fact.session_id.as_deref(),
        fact.error.as_deref(),
    );
    if changed {
        record.status = fact_status(record, fact).into();
        record.runtime_interrupted = record.status == "interrupted"
            && (fact.runtime_interrupted || fact_is_recovery_summary(record, fact));
        if fact_is_recovery_summary(record, fact) && !record.stop_requested {
            record.recovery_summary_status = Some(if fact.ok && !fact.interrupted {
                RecoverySummaryStatus::Completed
            } else {
                RecoverySummaryStatus::Failed
            });
        } else if fact.prompt_id.is_some() && fact.prompt_id == record.recovered_from_prompt_id {
            // A late durable completion for the original run settles it before
            // a recovery summary was sent.
            record.recovered_from_prompt_id = None;
        }
    }
    if fact.cleanup.is_some() && record.cleanup != fact.cleanup {
        record.cleanup = fact.cleanup.clone();
        changed = true;
    }
    // The durable timeout fact may gain a cleanup failure after the initial
    // terminal write. Retry that detail without reopening or re-timing a run.
    if !changed && record.status == "failed" && !fact.ok && record.error != fact.error {
        record.error = fact.error.clone();
        return true;
    }
    changed
}

fn completion_error(error: Option<&str>, cleanup: Option<&AutomationRunCleanup>) -> Option<String> {
    match cleanup.and_then(|cleanup| cleanup.error.as_deref()) {
        Some(detail) => Some(format!("{}；{detail}", error.unwrap_or("本次运行已超时"))),
        None => error.map(str::to_string),
    }
}

fn completion_for_record(record: &AutomationRunRecord) -> AutomationCompletion {
    // Snapshot preference survives editing/deleting an automation during a run.
    let push = record
        .automation_snapshot
        .as_ref()
        .map(|a| a.push_to_we_chat)
        .unwrap_or(false);
    AutomationCompletion {
        push,
        requires_review: record
            .automation_snapshot
            .as_ref()
            .is_some_and(|a| a.review_publication),
        automation_name: record.automation_name.clone(),
        event: AutomationUpdateEvent {
            project_id: record
                .automation_snapshot
                .as_ref()
                .and_then(|a| a.project_id.clone()),
            project_weekly_report: is_weekly_report_record(record),
            current_model_id: None,
            prompt_id: record.prompt_id.clone(),
            phase: "finished".into(),
            automation_id: record.automation_id.clone(),
            automation_name: record.automation_name.clone(),
            record_id: record.id.clone(),
            status: record.status.clone(),
            recovery_summary_status: record.recovery_summary_status,
            runtime_interrupted: record.runtime_interrupted,
            session_id: record.session_id.clone(),
            cwd: record.cwd.clone(),
            error: completion_error(
                record.error.as_deref().or_else(|| {
                    (record.recovery_summary_status == Some(RecoverySummaryStatus::Completed))
                        .then_some("已汇总保存的结果，请核查原任务剩余步骤")
                }),
                record.cleanup.as_ref(),
            ),
        },
    }
}
fn encode_terminal_fact(fact: &TerminalFact) -> Result<String, String> {
    let body = serde_json::to_string(fact).map_err(|e| e.to_string())?;
    if body.len() as u64 > MAX_TERMINAL_FACT_BYTES {
        return Err("自动化完成事实超过可恢复大小，保留待核对".into());
    }
    Ok(body)
}

fn write_terminal_fact(fact: &TerminalFact) -> Result<(), String> {
    write_json(
        &terminal_path(&fact.record_id)?,
        &encode_terminal_fact(fact)?,
    )
}

/// Pure transition seam: durable fact precedes history; a history failure leaves
/// the exact original terminal outcome available to a fresh process.
fn persist_terminal_transition(
    records: &mut RunRecordStore,
    fact: &mut TerminalFact,
    mut save_fact: impl FnMut(&TerminalFact) -> Result<(), String>,
    mut save_history: impl FnMut(&mut RunRecordStore) -> Result<(), String>,
) -> Result<(), String> {
    if fact.completion.is_none() {
        let mut terminal = records
            .records
            .iter()
            .find(|record| record.id == fact.record_id)
            .cloned()
            .ok_or_else(|| "自动化完成记录不存在，保留待恢复事实".to_string())?;
        if fact.ok
            && !fact.interrupted
            && !terminal.stop_requested
            && terminal
                .automation_snapshot
                .as_ref()
                .is_some_and(|a| a.template.is_some())
        {
            if let Err(error) = templates::verify_delivery(&terminal, fact) {
                fact.ok = false;
                fact.error = Some(error);
            }
        }
        let snapshot = terminal.automation_snapshot.take();
        finalize_from_fact(&mut terminal, fact);
        terminal.automation_snapshot = snapshot;
        fact.completion = Some(completion_for_record(&terminal));
    }
    save_fact(fact)?;
    if apply_terminal_fact(records, fact)? {
        save_history(records)?;
    }
    Ok(())
}

/// Called with record_access held. Retain the outbox until local publication
/// and the external-attempt disposition are durably recorded.
fn persist_terminal(fact: TerminalFact) -> Result<Option<AutomationCompletion>, String> {
    let mut fact = pending_terminals()
        .lock()
        .unwrap()
        .entry(fact.record_id.clone())
        .or_insert(fact)
        .clone();
    // Even if history cannot be read, a known current prompt's fact survives.
    write_terminal_fact(&fact)?;
    tracing::debug!(record_id = %fact.record_id, session_id = ?fact.session_id, prompt_id = ?fact.prompt_id,
        ok = fact.ok, interrupted = fact.interrupted, "automation terminal persisted");
    let mut records = read_records()?;
    let result =
        persist_terminal_transition(&mut records, &mut fact, write_terminal_fact, write_records);
    pending_terminals()
        .lock()
        .unwrap()
        .insert(fact.record_id.clone(), fact.clone());
    result?;
    if fact.cleanup_only {
        std::fs::remove_file(terminal_path(&fact.record_id)?).map_err(|e| e.to_string())?;
        pending_terminals().lock().unwrap().remove(&fact.record_id);
        return Ok(None);
    }
    active_run_prompts()
        .lock()
        .unwrap()
        .retain(|_, id| id != &fact.record_id);
    Ok(fact.completion)
}

pub fn complete_run_for_session(
    session_id: &str,
    prompt_id: &str,
    ok: bool,
    error: Option<&str>,
) -> AutomationCompletionOutcome {
    complete_run_prompt(session_id, prompt_id, ok, error, false)
}

pub(crate) fn mark_run_stopping(session_id: &str, prompt_id: &str) {
    let _guard = record_access().lock().unwrap();
    let Ok(mut records) = read_records() else {
        return;
    };
    if let Some(record) = records.records.iter_mut().find(|record| {
        matches_prompt(record, session_id, prompt_id)
            && matches!(record.status.as_str(), "running" | "queued")
            && !record.stop_requested
    }) {
        record.stop_requested = true;
        if let Err(error) = write_records(&mut records) {
            tracing::warn!(%error, "could not preserve scheduled run stop intent");
        }
    }
}

/// Manual takeover ends this scheduled occurrence. The replacement message is
/// an ordinary turn; historical follow-ups cannot claim or reopen this record.
pub fn interrupt_run_for_session(session_id: &str, prompt_id: &str) -> AutomationCompletionOutcome {
    complete_run_prompt(
        session_id,
        prompt_id,
        false,
        Some("本次自动化已结束，后续消息按普通会话继续执行"),
        true,
    )
}

fn complete_run_prompt(
    session_id: &str,
    prompt_id: &str,
    ok: bool,
    error: Option<&str>,
    interrupted: bool,
) -> AutomationCompletionOutcome {
    let _guard = record_access().lock().unwrap();
    let known_id = active_run_prompts()
        .lock()
        .unwrap()
        .get(&(session_id.into(), prompt_id.into()))
        .cloned();
    let record = match read_records() {
        Ok(records) => records
            .records
            .into_iter()
            .find(|r| matches_prompt(r, session_id, prompt_id)),
        Err(read_error) if known_id.is_none() => {
            // A broken history file must not classify unrelated ordinary turns as automation.
            tracing::error!(%read_error, "automation completion lookup unavailable");
            return AutomationCompletionOutcome::NotAutomation;
        }
        Err(_) => None,
    };
    if record.as_ref().is_some_and(|r| {
        !matches!(r.status.as_str(), "running" | "queued")
            && !pending_terminals().lock().unwrap().contains_key(&r.id)
    }) {
        return AutomationCompletionOutcome::AlreadyFinalized;
    }
    let Some(record_id) = record.map(|r| r.id).or(known_id) else {
        return AutomationCompletionOutcome::NotAutomation;
    };
    let fact = TerminalFact::new(
        &record_id,
        Some(session_id),
        Some(prompt_id),
        ok,
        error,
        interrupted,
    );
    match persist_terminal(fact) {
        Ok(Some(completion)) => AutomationCompletionOutcome::Persisted(Box::new(completion)),
        Ok(None) => AutomationCompletionOutcome::AlreadyFinalized,
        Err(error) => AutomationCompletionOutcome::PersistencePending(error),
    }
}

/// Called with record_access held so no caller can replace a newly saved
/// publication decision with an earlier read.
fn load_pending_terminals() {
    if let Ok(entries) = std::fs::read_dir(terminal_dir()) {
        for entry in entries.flatten().take(10_000) {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let body = match read_bounded_string(&path, MAX_TERMINAL_FACT_BYTES) {
                Ok(Some(body)) => body,
                Ok(None) => continue,
                Err(error) => {
                    tracing::error!(%error, receipt = ?path.file_name(), "automation receipt unavailable");
                    continue;
                }
            };
            match serde_json::from_str::<TerminalFact>(&body) {
                Err(error) => {
                    tracing::error!(%error, receipt = ?path.file_name(), "invalid automation receipt")
                }
                Ok(fact) => {
                    if !fact.restored_orphan
                        && terminal_path(&fact.record_id).ok().as_ref() == Some(&path)
                    {
                        pending_terminals()
                            .lock()
                            .unwrap()
                            .entry(fact.record_id.clone())
                            .or_insert(fact);
                    }
                }
            }
        }
    }
}

/// Bounded-frequency retries persist facts only; they never dispatch a prompt again.
fn retry_terminal_completions(app: &AppHandle) {
    let _guard = record_access().lock().unwrap();
    load_pending_terminals();
    let pending: Vec<_> = pending_terminals()
        .lock()
        .unwrap()
        .values()
        .cloned()
        .collect();
    for fact in pending {
        if waiting_for_publication_review(&fact) && fact.local_notification_id.is_some() {
            continue;
        }
        match persist_terminal(fact) {
            Ok(Some(completion)) => publish_automation_completion(app, completion),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%error, "automation terminal persistence pending; will retry")
            }
        }
    }
}

fn claim_external_attempt(
    fact: &mut TerminalFact,
    push: bool,
    mut save: impl FnMut(&TerminalFact) -> Result<(), String>,
) -> Result<bool, String> {
    let should_send = push
        && !fact.external_claimed
        && fact.external_result.is_none()
        && !waiting_for_publication_review(fact)
        && fact.publication_approved != Some(false);
    if should_send {
        fact.external_claimed = true;
    }
    save(fact)?;
    Ok(should_send)
}

fn waiting_for_publication_review(fact: &TerminalFact) -> bool {
    !fact.external_claimed
        && fact.external_result.is_none()
        && fact.publication_approved.is_none()
        && fact
            .completion
            .as_ref()
            .is_some_and(|completion| completion.push && completion.requires_review)
}

#[tauri::command]
pub fn automation_publication_decide(
    app: AppHandle,
    id: String,
    approve: bool,
) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let completion = {
        let _guard = record_access().lock().unwrap();
        let mut fact = pending_terminal(&id)?.ok_or("该运行没有待确认的发布")?;
        if !waiting_for_publication_review(&fact) || fact.local_notification_id.is_none() {
            return Err("发布状态已变化，请刷新运行记录".into());
        }
        fact.publication_approved = Some(approve);
        if !approve {
            fact.external_result = Some("已拒绝发布，结果保留在本机".into());
        }
        let completion = fact.completion.clone().ok_or("发布记录不完整")?;
        write_terminal_fact(&fact)?;
        pending_terminals().lock().unwrap().insert(id, fact);
        completion
    };
    publish_automation_completion(&app, completion);
    Ok(())
}

fn publish_pending_completion(app: &AppHandle, record_id: &str) {
    let completion = pending_terminals()
        .lock()
        .unwrap()
        .get(record_id)
        .and_then(|fact| fact.completion.clone());
    if let Some(completion) = completion {
        publish_automation_completion(app, completion);
    }
}

fn publications_in_flight() -> &'static Mutex<HashSet<String>> {
    static PUBLISHING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    PUBLISHING.get_or_init(|| Mutex::new(HashSet::new()))
}
fn publication_title(completion: &AutomationCompletion) -> String {
    format!(
        "自动化《{}》{}",
        completion.automation_name,
        if completion.event.status == "stopped" {
            "已停止"
        } else if completion.event.status == "interrupted" {
            if completion.event.runtime_interrupted {
                "已中断"
            } else {
                "已人工接管"
            }
        } else if completion.event.status == "failed" {
            "运行失败"
        } else {
            "已完成"
        }
    )
}
fn finish_publication(record_id: &str, delivery: &str) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    let mut fact = pending_terminals()
        .lock()
        .unwrap()
        .get(record_id)
        .cloned()
        .ok_or("完成事实不存在")?;
    fact.external_result = Some(delivery.into());
    write_terminal_fact(&fact)?;
    pending_terminals()
        .lock()
        .unwrap()
        .insert(record_id.into(), fact.clone());
    let mut records = read_records()?;
    if let Some(record) = records
        .records
        .iter_mut()
        .find(|record| record.id == record_id)
    {
        record.notification_delivery = Some(delivery.into());
        write_records(&mut records)?;
    }
    // Local inbox is append-once by record id. Removing the receipt only after
    // both publication stages makes a crash between append and cleanup safe.
    std::fs::remove_file(terminal_path(record_id)?).map_err(|e| e.to_string())?;
    pending_terminals().lock().unwrap().remove(record_id);
    Ok(())
}

pub(crate) fn publish_automation_completion(app: &AppHandle, completion: AutomationCompletion) {
    let record_id = completion.event.record_id.clone();
    if pending_terminals()
        .lock()
        .unwrap()
        .get(&record_id)
        .is_some_and(|fact| {
            fact.cleanup_only
                || fact
                    .cleanup
                    .as_ref()
                    .is_some_and(|cleanup| cleanup.status == AutomationCleanupStatus::Running)
        })
    {
        return;
    }
    if !publications_in_flight()
        .lock()
        .unwrap()
        .insert(record_id.clone())
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let prepared = (|| -> Result<(TerminalFact, bool, bool), String> {
            let _guard = record_access().lock().unwrap();
            let mut fact = pending_terminals()
                .lock()
                .unwrap()
                .get(&record_id)
                .cloned()
                .ok_or("完成事实不存在")?;
            let first_publication = fact.local_notification_id.is_none();
            let failed = completion.event.status == "failed";
            let body = completion
                .event
                .error
                .as_deref()
                .unwrap_or("打开任务查看结果");
            let notification_id = crate::notifications::append_automation_once(
                &record_id,
                if failed {
                    crate::notifications::NotificationKind::Error
                } else {
                    crate::notifications::NotificationKind::SessionComplete
                },
                &publication_title(&completion),
                Some(body),
                completion.event.session_id.as_deref(),
                &completion.event.automation_id,
                if failed {
                    "error"
                } else if completion.event.status == "interrupted" {
                    "warn"
                } else {
                    "info"
                },
            )?;
            fact.local_notification_id = Some(notification_id);
            let send_external =
                claim_external_attempt(&mut fact, completion.push, write_terminal_fact)?;
            pending_terminals()
                .lock()
                .unwrap()
                .insert(record_id.clone(), fact.clone());
            Ok((fact, send_external, first_publication))
        })();
        match prepared {
            Ok((fact, send_external, first_publication)) => {
                let mut update = completion.event.clone();
                if !first_publication {
                    update.phase = "publication".into();
                }
                if waiting_for_publication_review(&fact) {
                    publications_in_flight().lock().unwrap().remove(&record_id);
                    emit_automation_update(&app, update);
                    return;
                }
                emit_automation_update(&app, update.clone());
                let delivery = if send_external {
                    let results = crate::notifications::dispatch_with_desktop_fallback(
                        &app,
                        crate::notifications::NotifyMessage {
                            title: publication_title(&completion),
                            body: Some("打开 EchoPilot 查看本次运行记录".into()),
                            level: if completion.event.status == "failed" {
                                "error".into()
                            } else if completion.event.status == "interrupted" {
                                "warn".into()
                            } else {
                                "info".into()
                            },
                            session_id: completion.event.session_id.clone(),
                            automation_id: Some(completion.event.automation_id.clone()),
                            automation_record_id: Some(record_id.clone()),
                            notification_id: fact.local_notification_id,
                            hidden_title: Some("自动化运行结果".into()),
                            ..Default::default()
                        },
                    )
                    .await;
                    if results.is_empty() {
                        "未启用可用通知渠道，结果已保留在运行记录中".to_string()
                    } else if results.iter().all(|result| result.ok) {
                        "通知已投递".to_string()
                    } else {
                        "通知投递未全部成功，请查看通知渠道；不会自动重发已尝试的副作用".to_string()
                    }
                } else if let Some(result) = fact.external_result {
                    result
                } else if fact.external_claimed {
                    "外部通知结果未知：应用在投递期间中断，请核查渠道；系统不会盲目重发".into()
                } else {
                    "已保存到本地收件箱".into()
                };
                if let Err(error) = finish_publication(&record_id, &delivery) {
                    tracing::warn!(%error, %record_id, "automation publication receipt pending retry");
                } else {
                    update.phase = "publication".into();
                    emit_automation_update(&app, update);
                }
            }
            Err(error) => {
                tracing::warn!(%error, %record_id, "automation local inbox pending retry")
            }
        }
        publications_in_flight().lock().unwrap().remove(&record_id);
    });
}
/// Whether permission requests for this automation session may be approved
/// without changing any interactive task's permission mode.
pub fn is_full_access_session(session_id: &str) -> bool {
    full_access_sessions().lock().unwrap().contains(session_id)
}

const AUTOMATION_CLEANUP_BUDGET: std::time::Duration = std::time::Duration::from_secs(30);
const AUTOMATION_PERMISSION_CLEANUP_BUDGET: std::time::Duration = std::time::Duration::from_secs(8);

async fn restore_launch_permissions(
    state: &HarnessState,
    tx: &echo_agent_acp::AcpAgentTx,
    session_id: &str,
    had_full_access: bool,
) -> Result<(), String> {
    if !had_full_access {
        return Ok(());
    }
    let _guard = crate::harness::permission_config::permission_transition_lock()
        .lock()
        .await;
    // Keep revocation and reset in one transition. Otherwise a concurrent
    // attachment can restore the temporary mode just after the reset ACK.
    state
        .with_current_runtime(tx, || {
            full_access_sessions().lock().unwrap().remove(session_id)
        })
        .ok_or("agent not initialized")?;
    let target_mode = crate::harness::permission_config::permission_mode_for_session();
    let mut reset = Ok(());
    for _ in 0..2 {
        reset = crate::harness::permission_config::sync_runtime_session_permission_mode(
            tx,
            session_id,
            &target_mode,
        )
        .await;
        if reset.is_ok() {
            break;
        }
    }
    reset
}

struct SessionCleanupOutcome {
    permissions: Result<(), String>,
    runtime: Result<(), String>,
    native: Result<(), String>,
}

impl SessionCleanupOutcome {
    fn result(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        if let Err(error) = &self.runtime {
            errors.push(format!("运行会话清理失败：{error}"));
            if let Err(error) = &self.permissions {
                errors.push(format!("权限恢复失败：{error}"));
            }
        }
        if let Err(error) = &self.native {
            errors.push(format!("本地自动化清理失败：{error}"));
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("；"))
        }
    }
}

/// A single wall-clock budget covers lock acquisition, permission reset and
/// both stop operations. Native actions stop immediately, even if the global
/// permission lock is occupied. Closing always runs after a bounded reset.
async fn run_session_cleanup(
    budget: std::time::Duration,
    permission_budget: std::time::Duration,
    restore: impl std::future::Future<Output = Result<(), String>>,
    close: impl std::future::Future<Output = Result<(), String>>,
    stop_native: impl std::future::Future<Output = Result<(), String>>,
) -> SessionCleanupOutcome {
    let deadline = tokio::time::Instant::now() + budget;
    let (native, (permissions, runtime)) = tokio::join!(
        async {
            tokio::time::timeout_at(deadline, stop_native)
                .await
                .unwrap_or_else(|_| Err("停止超时，请重试清理".into()))
        },
        async {
            let permissions = tokio::time::timeout_at(
                deadline.min(tokio::time::Instant::now() + permission_budget),
                restore,
            )
            .await
            .unwrap_or_else(|_| Err("等待权限恢复超时".into()));
            let runtime = tokio::time::timeout_at(deadline, close)
                .await
                .unwrap_or_else(|_| Err("关闭超时，请重试清理".into()));
            (permissions, runtime)
        }
    );
    SessionCleanupOutcome {
        permissions,
        runtime,
        native,
    }
}

fn quarantine_permission_failure(app: &AppHandle, tx: &echo_agent_acp::AcpAgentTx, error: &str) {
    let reason = format!("自动化会话权限恢复失败（{error}）；Agent 已安全停止，请重新启动");
    if app
        .state::<HarnessState>()
        .quarantine_runtime_if_current(tx, &reason)
    {
        let _ = app.emit(
            "agent://agent-died",
            serde_json::json!({ "reason": reason }),
        );
    }
}

async fn cleanup_expired_session(
    app: &AppHandle,
    tx: Option<&echo_agent_acp::AcpAgentTx>,
    session_id: &str,
    launch_full_access: bool,
) -> Result<(), String> {
    let state = app.state::<HarnessState>();
    let revoke = || full_access_sessions().lock().unwrap().remove(session_id);
    let had_full_access = match tx {
        Some(tx) => state
            .with_current_runtime(tx, revoke)
            .ok_or("agent not initialized")?,
        None => false,
    } || launch_full_access;
    let outcome = run_session_cleanup(
        AUTOMATION_CLEANUP_BUDGET,
        AUTOMATION_PERMISSION_CLEANUP_BUDGET,
        async {
            match tx {
                Some(tx) => {
                    restore_launch_permissions(&state, tx, session_id, had_full_access).await
                }
                None => Ok(()),
            }
        },
        async {
            match tx {
                Some(tx) => crate::harness::agent_runtime::close_session(tx, session_id)
                    .await
                    .map_err(|e| e.to_string()),
                None => Ok(()),
            }
        },
        crate::automation::stop_existing_session(session_id),
    )
    .await;
    if outcome.runtime.is_err() {
        if let (Err(error), Some(tx)) = (&outcome.permissions, tx) {
            quarantine_permission_failure(app, tx, error);
        }
    }
    if let Some(tx) = tx {
        state.with_current_runtime(tx, || state.forget_session_workspace(session_id));
    }
    outcome.result()
}

async fn release_full_access_session(
    app: &AppHandle,
    tx: &echo_agent_acp::AcpAgentTx,
    session_id: &str,
) {
    // Ordinary completion keeps the permission transition ordering. The
    // deadline and forced close belong to cleanup_expired_session, so a slow
    // unrelated transition cannot turn a successful run into a Runtime stop.
    let state = app.state::<HarnessState>();
    let Some(full_access) = state.with_current_runtime(tx, || is_full_access_session(session_id))
    else {
        return;
    };
    let reset = restore_launch_permissions(&state, tx, session_id, full_access).await;
    if let Err(error) = reset {
        tracing::warn!(%error, %session_id, "failed to restore automation session permission mode");
        quarantine_permission_failure(app, tx, &error);
    }
}

pub fn clear_runtime_sessions() {
    full_access_sessions().lock().unwrap().clear();
}

fn persisted_turn_completion(
    mut reader: impl BufRead,
    session_id: &str,
    prompt_id: &str,
) -> Option<crate::harness::bridge::CompleteEvent> {
    let mut line = Vec::new();
    let mut completion = None;
    loop {
        // TurnCompleted is small. Drain other records without allocating their
        // entire tool outputs or mistaking a torn trailing write for a receipt.
        let count = (&mut reader)
            .take(256 * 1024)
            .read_until(b'\n', &mut line)
            .ok()?;
        if count == 0 {
            return completion;
        }
        if line.last() != Some(&b'\n') {
            loop {
                let chunk = reader.fill_buf().ok()?;
                if chunk.is_empty() {
                    return completion;
                }
                let newline = chunk.iter().position(|byte| *byte == b'\n');
                let consumed = newline.map_or(chunk.len(), |position| position + 1);
                reader.consume(consumed);
                if newline.is_some() {
                    break;
                }
            }
        } else if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&line) {
            let params = &value["params"];
            let update = &params["update"];
            if params["sessionId"].as_str() == Some(session_id)
                && update["sessionUpdate"].as_str() == Some("turn_completed")
            {
                if let Some(event) = crate::harness::bridge::parse_live_durable_completion(
                    session_id, params, update,
                )
                .filter(|event| event.prompt_id == prompt_id)
                {
                    completion = Some(event);
                }
            }
        }
        line.clear();
    }
}

fn run_session_directory(record: &AutomationRunRecord) -> Option<PathBuf> {
    let session_id = record.session_id.as_deref()?;
    let paths = echo_agent_runtime::session::persistence::session_history_paths(
        session_id,
        record.cwd.as_deref(),
    )
    .ok()?;
    let [directory] = paths.as_slice() else {
        return None;
    };
    Some(directory.clone())
}

fn read_persisted_turn_completion(
    record: &AutomationRunRecord,
) -> Option<crate::harness::bridge::CompleteEvent> {
    let session_id = record.session_id.as_deref()?;
    let prompt_id = record.prompt_id.as_deref()?;
    let directory = run_session_directory(record)?;
    read_session_completion(&directory, session_id, prompt_id)
}

pub(crate) fn read_session_completion(
    directory: &Path,
    session_id: &str,
    prompt_id: &str,
) -> Option<crate::harness::bridge::CompleteEvent> {
    // The latest automation turn necessarily lies near the tail. An older
    // matching receipt outside this budget leaves the run for user review.
    use std::io::{Seek, SeekFrom};
    let mut file =
        crate::shell_fs::open_regular_file_no_follow(&directory.join("updates.jsonl")).ok()?;
    let len = file.metadata().ok()?.len();
    let offset = len.saturating_sub(16 * 1024 * 1024);
    file.seek(SeekFrom::Start(offset)).ok()?;
    persisted_turn_completion(
        BufReader::new(file.take(len - offset)),
        session_id,
        prompt_id,
    )
}

fn has_recovery_checkpoint(record: &AutomationRunRecord) -> bool {
    record.recovered_from_prompt_id.is_none()
        && record.model_id.is_some()
        && record
            .automation_snapshot
            .as_ref()
            .is_some_and(|automation| automation.recover_after_interruption)
        && record.prompt_id.as_deref().is_some_and(|prompt_id| {
            run_session_directory(record).is_some_and(|directory| {
                read_bounded_string(&directory.join("desktop-automation-checkpoint"), 256)
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some(prompt_id)
            })
        })
}

fn interrupted_run_candidates(
    tx: &echo_agent_acp::AcpAgentTx,
) -> Result<Vec<AutomationRunRecord>, String> {
    let _guard = record_access().lock().unwrap();
    Ok(read_records()?
        .records
        .into_iter()
        .filter(|record| {
            record.status == "running"
                && !ManualRun::active(&record.id, tx)
                && !pending_terminals().lock().unwrap().contains_key(&record.id)
        })
        .collect())
}

fn requeue_interrupted_record(
    record: &mut AutomationRunRecord,
    checkpoint: bool,
) -> Option<AutomationUpdateEvent> {
    let before_send = record.session_id.is_none()
        && record.prompt_id.is_none()
        && record.automation_snapshot.is_some()
        && record.recovered_from_prompt_id.is_none();
    if record.stop_requested || (!before_send && !checkpoint) {
        return None;
    }
    record.status = "queued".into();
    record.waiting_reason = checkpoint.then(|| "等待恢复并汇总已保存的工具结果".into());
    if checkpoint {
        record.recovered_from_prompt_id = record.prompt_id.clone();
    }
    let mut event = completion_for_record(record).event;
    event.phase = "queued".into();
    Some(event)
}

async fn recover_interrupted_runs(
    app: &AppHandle,
    tx: &echo_agent_acp::AcpAgentTx,
    candidates: Vec<AutomationRunRecord>,
) -> Result<(), String> {
    let decisions = tokio::task::spawn_blocking(move || {
        candidates
            .into_iter()
            .map(|record| {
                let completion = read_persisted_turn_completion(&record);
                let checkpoint = completion.is_none() && has_recovery_checkpoint(&record);
                (record, completion, checkpoint)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|error| error.to_string())?;
    for (stale, completion, checkpoint) in decisions {
        if !runtime_channel_is_current(app, tx) {
            return Ok(());
        }
        if let Some(completion) = completion {
            app.state::<HarnessState>().dispatch_if_current(tx, || {
                crate::harness::bridge::handle_prompt_complete(app, completion);
            });
            continue;
        }
        let _guard = record_access().lock().unwrap();
        let mut records = read_records()?;
        let Some(record) = records.records.iter_mut().find(|record| {
            record.id == stale.id
                && record.status == "running"
                && record.prompt_id == stale.prompt_id
                && record.session_id == stale.session_id
        }) else {
            continue;
        };
        if pending_terminals().lock().unwrap().contains_key(&record.id) {
            continue;
        }
        let Some(event) = requeue_interrupted_record(record, checkpoint) else {
            let mut fact = TerminalFact::new(
                &record.id,
                record.session_id.as_deref(),
                record.prompt_id.as_deref(),
                false,
                (!record.stop_requested)
                    .then_some("运行已中断，未确认完整结果。请打开原会话核对已执行的操作。"),
                !record.stop_requested,
            );
            fact.runtime_interrupted = !record.stop_requested;
            let completion = persist_terminal(fact);
            drop(_guard);
            match completion {
                Ok(Some(completion)) => publish_automation_completion(app, completion),
                Ok(None) => {}
                Err(error) => {
                    tracing::error!(%error, "interrupted automation settlement pending retry")
                }
            }
            continue;
        };
        write_records(&mut records)?;
        active_run_prompts()
            .lock()
            .unwrap()
            .retain(|_, id| id != &stale.id);
        drop(_guard);
        emit_automation_update(app, event);
    }
    Ok(())
}

fn runtime_channel_is_current(app: &AppHandle, tx: &echo_agent_acp::AcpAgentTx) -> bool {
    !tx.is_closed()
        && app
            .state::<HarnessState>()
            .tx
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|current| current.same_channel(tx))
}

fn recover_interrupted_cleanups() {
    let ids = {
        let _guard = record_access().lock().unwrap();
        let Ok(records) = read_records() else {
            return;
        };
        records
            .records
            .iter()
            .filter(|record| {
                record
                    .cleanup
                    .as_ref()
                    .is_some_and(|cleanup| cleanup.status == AutomationCleanupStatus::Running)
                    && !publications_in_flight()
                        .lock()
                        .unwrap()
                        .contains(&record.id)
            })
            .map(|record| record.id.clone())
            .collect::<Vec<_>>()
    };
    for id in ids {
        if let Err(error) = set_run_cleanup(
            &id,
            AutomationRunCleanup {
                status: AutomationCleanupStatus::Failed,
                error: Some("应用在清理期间中断，请重试清理以确认后台工作已停止".into()),
            },
        ) {
            tracing::error!(%id, %error, "failed to recover interrupted automation cleanup");
        }
    }
}

// ---------- scheduling ----------

fn now_local() -> DateTime<Local> {
    Local::now()
}

fn parse_hhmm(s: &str) -> Option<(u32, u32)> {
    let mut parts = s.split(':');
    let h: u32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || h > 23 || m > 59 {
        return None;
    }
    Some((h, m))
}

fn parse_date(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok()
}

fn at_local(date: NaiveDate, h: u32, m: u32) -> Option<DateTime<Local>> {
    resolve_local_time(date.and_time(NaiveTime::from_hms_opt(h, m, 0)?))
}

fn resolve_local_time(time: NaiveDateTime) -> Option<DateTime<Local>> {
    // A repeated wall-clock slot runs only at its first occurrence. A gap
    // has no instant; recurring rules continue to the next matching slot.
    match time.and_local_timezone(Local) {
        MappedLocalTime::Single(time) => Some(time),
        MappedLocalTime::Ambiguous(a, b) => Some(a.min(b)),
        MappedLocalTime::None => None,
    }
}

fn weekday_code(date: NaiveDate) -> &'static str {
    match date.weekday() {
        Weekday::Mon => "MO",
        Weekday::Tue => "TU",
        Weekday::Wed => "WE",
        Weekday::Thu => "TH",
        Weekday::Fri => "FR",
        Weekday::Sat => "SA",
        Weekday::Sun => "SU",
    }
}

/// Monday of the week containing `date` (week-parity anchor for 双周).
fn week_start(date: NaiveDate) -> NaiveDate {
    let offset = date.weekday().num_days_from_monday() as i64;
    date - Duration::days(offset)
}

fn recurring_next(
    sched: &AutomationSchedule,
    anchor: &DateTime<Local>,
    from: DateTime<Local>,
) -> Option<DateTime<Local>> {
    let h = sched.byhour.min(23);
    let m = sched.byminute.min(59);
    match sched.freq {
        ScheduleFreq::DAILY => {
            // Look past a skipped wall-clock slot (or a skipped local date).
            for i in 0..=7 {
                let date = from.date_naive().checked_add_signed(Duration::days(i))?;
                if let Some(candidate) = at_local(date, h, m) {
                    if candidate > from {
                        return Some(candidate);
                    }
                }
            }
            None
        }
        ScheduleFreq::WEEKLY => {
            let interval = sched.interval.clamp(1, 2) as i64;
            let anchor_week = week_start(anchor.date_naive());
            for i in 0..=(14 * interval) {
                let date = from.date_naive() + Duration::days(i);
                if !sched.byday.iter().any(|d| d == weekday_code(date)) {
                    continue;
                }
                if (week_start(date) - anchor_week).num_weeks() % interval != 0 {
                    continue;
                }
                if let Some(candidate) = at_local(date, h, m) {
                    if candidate > from {
                        return Some(candidate);
                    }
                }
            }
            None
        }
        ScheduleFreq::MONTHLY => {
            if sched.bymonthday.is_empty() {
                return None;
            }
            for i in 0..=124 {
                let date = from.date_naive() + Duration::days(i);
                if !sched.bymonthday.contains(&date.day()) {
                    continue;
                }
                if let Some(candidate) = at_local(date, h, m) {
                    if candidate > from {
                        return Some(candidate);
                    }
                }
            }
            None
        }
        ScheduleFreq::YEARLY => {
            let month = *sched.bymonth.first()?;
            let day = *sched.bymonthday.first()?;
            // Search far enough to cover leap-day schedules. An invalid date in
            // one year (for example 02-29 in 2027) must not abort the search.
            for year_offset in 0..=8 {
                let year = from.year() + year_offset;
                let Some(date) = NaiveDate::from_ymd_opt(year, month, day) else {
                    continue;
                };
                if let Some(candidate) = at_local(date, h, m) {
                    if candidate > from {
                        return Some(candidate);
                    }
                }
            }
            None
        }
        ScheduleFreq::HOURLY => {
            // 按间隔: fire at the configured start time + k*intervalHours on
            // selected weekdays. The old midnight anchor silently ignored the
            // time selected in the editor.
            let step = sched.interval_hours.clamp(1, 24);
            let byday = if sched.byday.is_empty() {
                ALL_DAYS.iter().map(|s| s.to_string()).collect::<Vec<_>>()
            } else {
                sched.byday.clone()
            };
            for i in 0..=14 {
                let date = from.date_naive() + Duration::days(i);
                if !byday.iter().any(|d| d == weekday_code(date)) {
                    continue;
                }
                let mut hour = h;
                while hour < 24 {
                    if let Some(candidate) = at_local(date, hour, m) {
                        if candidate > from {
                            return Some(candidate);
                        }
                    }
                    hour += step;
                }
            }
            None
        }
    }
}

/// Compute the next fire time for an automation after `from`, honoring the
/// validity window. Returns an RFC3339 string in local time.
fn compute_next_run(a: &Automation, from: DateTime<Local>) -> Option<String> {
    if a.status != "ACTIVE" {
        return None;
    }
    if a.schedule_type == "once" {
        let date = parse_date(a.scheduled_date.as_deref()?)?;
        let (h, m) = parse_hhmm(a.scheduled_time.as_deref().unwrap_or("09:00"))?;
        let candidate = at_local(date, h, m)?;
        // Fired or missed once-tasks have no upcoming run.
        return (candidate > from).then(|| candidate.to_rfc3339());
    }
    let valid_from = a.valid_from_date.as_deref().and_then(parse_date);
    let valid_until = a.valid_until_date.as_deref().and_then(parse_date);
    if let Some(until) = valid_until {
        if from.date_naive() > until {
            return None; // 已过期
        }
    }
    // Clamp the search start to the validity window's first day.
    let search_from = match valid_from {
        Some(fd) if from.date_naive() < fd => {
            let midnight = fd.and_hms_opt(0, 0, 0)?;
            let first = (0..=24 * 60).find_map(|minute| {
                resolve_local_time(midnight.checked_add_signed(Duration::minutes(minute))?)
            })?;
            first - Duration::minutes(1)
        }
        _ => from,
    };
    let anchor = DateTime::parse_from_rfc3339(&a.created_at)
        .map(|dt| dt.with_timezone(&Local))
        .unwrap_or(from);
    let candidate = recurring_next(&a.schedule, &anchor, search_from)?;
    if let Some(until) = valid_until {
        if candidate.date_naive() > until {
            return None;
        }
    }
    Some(candidate.to_rfc3339())
}

/// Initialize only schedules that do not have a persisted next run. It is
/// essential not to recompute an already-due timestamp before the scheduler
/// gets a chance to claim it.
fn ensure_next_runs(store: &mut AutomationStore, now: DateTime<Local>) -> bool {
    let mut changed = false;
    for a in &mut store.automations {
        let next_run_missing_or_damaged = a
            .next_run_at
            .as_deref()
            .map(|value| DateTime::parse_from_rfc3339(value).is_err())
            .unwrap_or(true);
        if next_run_missing_or_damaged && a.status == "ACTIVE" {
            changed = true;
            a.next_run_at = compute_next_run(a, now);
            // An ACTIVE schedule without any computable occurrence is a ghost:
            // it keeps the resident process/autostart alive but can never fire.
            // This also contains semantically damaged, but still valid JSON.
            if a.next_run_at.is_none() {
                a.status = "PAUSED".into();
            }
        }
    }
    changed
}

#[derive(Debug, Clone)]
struct ClaimedAutomation {
    automation: Automation,
    scheduled_for: String,
}

fn scheduled_runs_in_flight(records: &RunRecordStore) -> HashSet<String> {
    records
        .records
        .iter()
        .filter(|record| {
            record.scheduled_for.is_some() && matches!(record.status.as_str(), "queued" | "running")
        })
        .map(|record| record.automation_id.clone())
        .collect()
}

/// Claim persisted due tasks using a fire-once misfire policy. Automations in
/// `blocked` already have a scheduled occurrence in flight and are deliberately
/// left due; the next scheduler tick coalesces the missed occurrence instead of
/// building an unbounded backlog. A manual test run does not block the first
/// due occurrence: it is persisted as queued immediately and serialized later.
fn claim_due_unblocked(
    store: &mut AutomationStore,
    now: DateTime<Local>,
    blocked: &HashSet<String>,
) -> (Vec<ClaimedAutomation>, bool) {
    let mut changed = pause_automations_with_removed_models(store);
    changed |= ensure_next_runs(store, now);
    let mut due = Vec::new();
    for a in &mut store.automations {
        if a.status != "ACTIVE" || blocked.contains(&a.id) {
            continue;
        }
        let scheduled_for = a
            .next_run_at
            .as_ref()
            .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
            .filter(|t| t.with_timezone(&Local) <= now)
            .map(|_| a.next_run_at.clone().unwrap_or_default());
        let Some(scheduled_for) = scheduled_for else {
            continue;
        };
        // Poll/startup grace does not authorize a one-off hours after its time.
        let missed_once = a.schedule_type == "once"
            && DateTime::parse_from_rfc3339(&scheduled_for).is_ok_and(|due| {
                now.signed_duration_since(due.with_timezone(&Local)) > Duration::minutes(5)
            });
        let expired = a
            .valid_until_date
            .as_deref()
            .and_then(parse_date)
            .is_some_and(|until| now.date_naive() > until);
        changed = true;
        if missed_once || expired {
            a.status = "PAUSED".into();
            a.next_run_at = None;
            continue;
        }
        due.push(ClaimedAutomation {
            automation: a.clone(),
            scheduled_for,
        });
        a.last_run_at = Some(now.to_rfc3339());
        if a.schedule_type == "once" {
            a.status = "PAUSED".into();
            a.next_run_at = None;
        } else {
            a.next_run_at = compute_next_run(a, now);
            if a.next_run_at.is_none()
                && a.valid_until_date
                    .as_deref()
                    .and_then(parse_date)
                    .is_some_and(|until| until < now.date_naive())
            {
                a.status = "PAUSED".into();
            }
        }
    }
    (due, changed)
}

#[cfg(test)]
fn claim_due(store: &mut AutomationStore, now: DateTime<Local>) -> Vec<Automation> {
    claim_due_unblocked(store, now, &HashSet::new())
        .0
        .into_iter()
        .map(|claim| claim.automation)
        .collect()
}

fn first_cwd(a: &Automation) -> Option<String> {
    if a.is_project_weekly_report() {
        None
    } else {
        a.cwds.first().cloned()
    }
}

fn normalize_authorized_cwds(
    filesystem: &crate::shell_fs::FilesystemAccess,
    paths: &[String],
) -> Result<Vec<String>, String> {
    if paths.len() == 1 && paths[0].trim().is_empty() {
        return Ok(Vec::new());
    }
    if paths.first().is_some_and(|path| path.trim().is_empty()) {
        return Err("请选择主工作目录，或移除附加目录后使用默认目录".into());
    }
    let mut normalized = Vec::new();
    let mut seen = HashSet::new();
    for (index, claimed) in paths.iter().enumerate() {
        let canonical = filesystem.require_workspace(claimed).map_err(|error| {
            let role = if index == 0 {
                "主工作目录"
            } else {
                "附加目录"
            };
            format!("{role}「{claimed}」不可用：{error}")
        })?;
        if seen.insert(canonical.clone()) {
            normalized.push(canonical.to_string_lossy().into_owned());
        }
    }
    Ok(normalized)
}

fn require_automation_cwd(
    filesystem: &crate::shell_fs::FilesystemAccess,
    automation: &Automation,
    default_cwd: &Path,
) -> Result<PathBuf, String> {
    let candidate = first_cwd(automation)
        .map(PathBuf::from)
        .unwrap_or_else(|| default_cwd.to_path_buf());
    require_bound_automation_cwd(filesystem, automation, &candidate)
}

fn require_bound_automation_cwd(
    filesystem: &crate::shell_fs::FilesystemAccess,
    automation: &Automation,
    candidate: &Path,
) -> Result<PathBuf, String> {
    if automation.template.is_some()
        && normalize_authorized_cwds(filesystem, &automation.cwds)? != automation.cwds
    {
        return Err("模板资料目录已变化，请重新授权并保存".into());
    }
    let canonical = filesystem.require_workspace(&candidate.to_string_lossy())?;
    // The explicitly selected workspace was canonicalized at save time.
    // Re-resolving both sides would follow a redirect on both sides.
    if let Some(expected) = first_cwd(automation) {
        if Path::new(&expected) != canonical || candidate != canonical {
            return Err("自动化工作目录已变化，请重新选择并保存工作目录".into());
        }
    }
    Ok(canonical)
}

fn validate_weekdays(days: &[String]) -> Result<(), String> {
    if days.is_empty() {
        return Err("请至少选择一个星期".into());
    }
    if days.iter().any(|d| !ALL_DAYS.contains(&d.as_str())) {
        return Err("执行星期包含无效值".into());
    }
    Ok(())
}

/// Validate the persisted contract at the backend boundary. Frontend
/// validation is useful feedback, but direct IPC calls and migrated files must
/// not be able to create an ACTIVE task that can never produce a next run.
fn validate_automation_at(a: &Automation, now: DateTime<Local>) -> Result<(), String> {
    if a.status == "ACTIVE" {
        require_current_model_selection(a)?;
        templates::require_search(a)?;
    }
    templates::validate(a)?;
    selected_expert_identity(a)?;
    if a.name.trim().is_empty() {
        return Err("请填写自动化任务名称".into());
    }
    if a.prompt.trim().is_empty() {
        return Err("请填写提示词".into());
    }
    if !matches!(a.status.as_str(), "ACTIVE" | "PAUSED") {
        return Err("自动化任务状态无效".into());
    }
    if !matches!(a.permission_mode.as_str(), "default" | "fullAccess") {
        return Err("自动化权限模式无效".into());
    }
    if a.permission_mode == "fullAccess" {
        crate::harness::permission_config::ensure_always_approve_available()?;
    }
    if !matches!(a.schedule_type.as_str(), "recurring" | "once") {
        return Err("自动化调度类型无效".into());
    }

    if a.schedule_type == "once" {
        let date = a
            .scheduled_date
            .as_deref()
            .and_then(parse_date)
            .ok_or("请选择有效的单次执行日期")?;
        let (hour, minute) = a
            .scheduled_time
            .as_deref()
            .and_then(parse_hhmm)
            .ok_or("请选择有效的单次执行时间")?;
        let candidate = at_local(date, hour, minute).ok_or("单次执行时间在当前时区无效")?;
        if a.status == "ACTIVE" && candidate <= now {
            return Err("单次执行时间必须晚于当前时间".into());
        }
        return Ok(());
    }

    if a.schedule.byhour > 23 || a.schedule.byminute > 59 {
        return Err("执行时间无效".into());
    }
    match a.schedule.freq {
        ScheduleFreq::DAILY => {}
        ScheduleFreq::WEEKLY => {
            validate_weekdays(&a.schedule.byday)?;
            if !(1..=2).contains(&a.schedule.interval) {
                return Err("每周执行间隔只能是 1 或 2 周".into());
            }
        }
        ScheduleFreq::MONTHLY => {
            if a.schedule.bymonthday.is_empty()
                || a.schedule.bymonthday.iter().any(|d| !(1..=31).contains(d))
            {
                return Err("请选择有效的每月执行日期".into());
            }
        }
        ScheduleFreq::YEARLY => {
            if a.schedule.bymonth.len() != 1
                || a.schedule.bymonthday.len() != 1
                || !(1..=12).contains(&a.schedule.bymonth[0])
                || !(1..=31).contains(&a.schedule.bymonthday[0])
                || !(2000..=2007).any(|year| {
                    NaiveDate::from_ymd_opt(year, a.schedule.bymonth[0], a.schedule.bymonthday[0])
                        .is_some()
                })
            {
                return Err("请选择有效的年度执行日期".into());
            }
        }
        ScheduleFreq::HOURLY => {
            validate_weekdays(&a.schedule.byday)?;
            if !(1..=24).contains(&a.schedule.interval_hours) {
                return Err("按间隔执行需设置为 1 至 24 小时".into());
            }
        }
    }

    let valid_from = match a.valid_from_date.as_deref() {
        Some(raw) => Some(parse_date(raw).ok_or("生效开始日期无效")?),
        None => None,
    };
    let valid_until = match a.valid_until_date.as_deref() {
        Some(raw) => Some(parse_date(raw).ok_or("生效结束日期无效")?),
        None => None,
    };
    if let (Some(from), Some(until)) = (valid_from, valid_until) {
        if from > until {
            return Err("生效开始日期不能晚于结束日期".into());
        }
    }
    if a.status == "ACTIVE" && valid_until.is_some_and(|until| until < now.date_naive()) {
        return Err("生效日期区间已过期，请更新结束日期".into());
    }
    if a.status == "ACTIVE" && compute_next_run(a, now).is_none() {
        return Err("当前调度和生效日期区间内没有可执行时间".into());
    }
    Ok(())
}

fn set_status_at(
    store: &mut AutomationStore,
    id: &str,
    status: &str,
    now: DateTime<Local>,
) -> Result<(), String> {
    let normalized_status = status.to_uppercase();
    let normalized = match normalized_status.as_str() {
        "ACTIVE" => "ACTIVE",
        "PAUSED" => "PAUSED",
        _ => return Err("自动化任务状态无效".into()),
    };
    let automation = store
        .automations
        .iter_mut()
        .find(|automation| automation.id == id)
        .ok_or_else(|| format!("automation {id} not found"))?;
    if normalized == "ACTIVE" {
        let mut resumed = automation.clone();
        resumed.status = normalized.into();
        validate_automation_at(&resumed, now)?;
    }
    automation.status = normalized.into();
    // Recompute only the task whose status changed. Recomputing every task here
    // can move an unrelated, already-due timestamp into the future before the
    // scheduler has a chance to claim it, silently dropping that occurrence.
    automation.next_run_at = compute_next_run(automation, now);
    Ok(())
}

/// Caller holds both store locks. Commit revocations together with the status
/// so neither a restart nor an immediate resume can resurrect those claims.
fn persist_status_change(
    store: &mut AutomationStore,
    records: &RunRecordStore,
    id: &str,
    status: &str,
) -> Result<(), String> {
    set_status_at(store, id, status, now_local())?;
    if status.eq_ignore_ascii_case("PAUSED") {
        store.paused_run_ids.extend(
            records
                .records
                .iter()
                .filter(|record| {
                    record.automation_id == id
                        && record.status == "queued"
                        && record.scheduled_for.is_some()
                })
                .map(|record| record.id.clone()),
        );
    }
    write_store(store)
}

/// Idempotent across either write boundary. Once the stopped records are
/// durable, stale IDs are harmless and can be retired on the next recovery.
fn settle_paused_runs(
    store: &mut AutomationStore,
    records: &mut RunRecordStore,
) -> Result<(), String> {
    if store.paused_run_ids.is_empty() {
        return Ok(());
    }
    let mut changed = false;
    for record in &mut records.records {
        if record.status == "queued"
            && record.scheduled_for.is_some()
            && store.paused_run_ids.contains(&record.id)
        {
            record.stop_requested = true;
            changed |= finalize_record(
                record,
                false,
                &Local::now().to_rfc3339(),
                None,
                Some("计划已暂停"),
            );
        }
    }
    if changed {
        write_records(records)?;
    }
    store.paused_run_ids.clear();
    if let Err(error) = write_store(store) {
        tracing::warn!(%error, "stopped runs persisted but pause marker cleanup must be retried");
    }
    Ok(())
}

// ---------- Tauri commands ----------

fn require_current_model_selection(automation: &Automation) -> Result<(), String> {
    if automation
        .model_id
        .as_deref()
        .is_some_and(crate::providers::is_removed_model_id)
    {
        return Err(
            "原模型已移除，任务已暂停；请编辑任务重新选择模型，再启用计划或立即运行。".into(),
        );
    }
    Ok(())
}

/// Full snapshot: automations (with recomputed next runs) + run records.
#[tauri::command]
pub async fn automations_snapshot(app: AppHandle) -> Result<AutomationSnapshot, String> {
    // Never hold both file-store locks: prompt completion acquires records
    // before looking up its automation, so nested locking here could deadlock.
    let automations = {
        let _guard = store_access().lock().unwrap();
        let (mut store, repaired) = read_store_with_repairs()?;
        let changed = ensure_next_runs(&mut store, now_local());
        if repaired || changed {
            write_store(&store)?;
        }
        store.automations
    };
    let mut records = {
        let _guard = record_access().lock().unwrap();
        load_pending_terminals();
        let mut records = read_records()?.records;
        let pending = pending_terminals().lock().unwrap();
        for record in &mut records {
            record.publication_pending = pending.get(&record.id).is_some_and(|fact| {
                fact.local_notification_id.is_some() && waiting_for_publication_review(fact)
            });
            if pending.contains_key(&record.id)
                && matches!(record.status.as_str(), "queued" | "running")
            {
                record.completion_pending = true;
                record.error =
                    Some("运行已结束，完成记录等待保存；系统正在重试，不会重复执行任务".into());
            }
            if let Some(fact) = pending
                .get(&record.id)
                .filter(|fact| fact.cleanup.is_some())
            {
                record.completion_pending |= fact.cleanup_only || record.cleanup != fact.cleanup;
                finalize_from_fact(record, fact);
            }
        }
        records
    };
    let pending = crate::harness::bridge::pending_interactions(
        &app.state::<crate::harness::bridge::Permissions>(),
        &app.state::<crate::harness::bridge::Questions>(),
        &app.state::<crate::harness::bridge::PlanApprovals>(),
        &app.state::<crate::harness::bridge::FolderTrusts>(),
        None,
    )
    .await;
    let mut attention: HashSet<String> = pending
        .permissions
        .iter()
        .map(|item| item.session_id.clone())
        .chain(pending.questions.iter().map(|item| item.session_id.clone()))
        .chain(
            pending
                .plan_approvals
                .iter()
                .map(|item| item.session_id.clone()),
        )
        .chain(
            pending
                .folder_trust_requests
                .iter()
                .map(|item| item.session_id.clone()),
        )
        .collect();
    if let Ok(approvals) = crate::automation::automation_pending_approvals(None).await {
        attention.extend(approvals.into_iter().map(|approval| approval.session_id));
    }
    for record in &mut records {
        record.needs_attention = record.status == "running"
            && record
                .session_id
                .as_deref()
                .is_some_and(|id| attention.contains(id));
    }
    sync_autostart_enabled(
        &app,
        automations
            .iter()
            .any(|automation| automation.status == "ACTIVE"),
    );
    Ok(AutomationSnapshot {
        automations,
        records,
    })
}

/// Treat empty strings as absent for optional fields.
fn blank_to_none(value: &mut Option<String>) {
    if value.as_deref().map(str::trim) == Some("") {
        *value = None;
    }
}

/// Called under store_access. The full record format is accepted for creation
/// only. Updates cannot overwrite a concurrent edit or mutate scheduler fields.
fn prepare_automation_save(
    store: &AutomationStore,
    input: serde_json::Value,
) -> Result<Automation, String> {
    if input["id"].as_str() == Some("") {
        return serde_json::from_value(input).map_err(|error| error.to_string());
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Edit {
        id: String,
        expected_revision: u64,
        changes: serde_json::Map<String, serde_json::Value>,
    }
    let edit: Edit = serde_json::from_value(input)
        .map_err(|_| "定时任务编辑信息不完整，请重新打开任务再保存。")?;
    let existing = store
        .automations
        .iter()
        .find(|task| task.id == edit.id)
        .ok_or("原自动化任务已被移除，请保留草稿并新建任务。")?;
    if existing.edit_revision != edit.expected_revision {
        return Err(
            "定时任务已在其他位置修改。草稿已保留，请复制所需内容并重新打开最新任务。".into(),
        );
    }
    let mut value = serde_json::to_value(existing).map_err(|error| error.to_string())?;
    for (field, change) in edit.changes {
        if !matches!(
            field.as_str(),
            "name"
                | "prompt"
                | "template"
                | "projectId"
                | "projectWeeklyReport"
                | "cwds"
                | "modelId"
                | "modelIsThinking"
                | "crossProviderFallback"
                | "recoverAfterInterruption"
                | "skills"
                | "expertId"
                | "expertName"
                | "builtinExpertId"
                | "expertPath"
                | "connectorIds"
                | "permissionMode"
                | "scheduleType"
                | "schedule"
                | "scheduledDate"
                | "scheduledTime"
                | "validFromDate"
                | "validUntilDate"
                | "pushToWeChat"
                | "reviewPublication"
                | "newSessionEachRun"
        ) {
            return Err("定时任务包含不可编辑的状态或调度字段。".into());
        }
        value[field] = change;
    }
    serde_json::from_value(value).map_err(|error| error.to_string())
}

/// Called under store_access: an edit must never recreate a deleted task.
fn save_automation_in_store(
    store: &mut AutomationStore,
    mut automation: Automation,
    creating: bool,
) -> Result<Automation, String> {
    if creating {
        automation.edit_revision = 1;
        automation.context_generation = 0;
        automation.dedicated_session_id = None;
        store.automations.push(automation.clone());
    } else {
        let existing = store
            .automations
            .iter_mut()
            .find(|item| item.id == automation.id)
            .ok_or("原自动化任务已被移除，请保留草稿并新建任务。")?;
        automation.status.clone_from(&existing.status);
        automation.edit_revision = existing
            .edit_revision
            .checked_add(1)
            .ok_or("定时任务版本无效")?;
        // Renaming or changing a prompt must not move a due occurrence into
        // the future, or change the anchor of an interval schedule.
        let same_schedule = automation.schedule_type == existing.schedule_type
            && serde_json::to_value(&automation.schedule).ok()
                == serde_json::to_value(&existing.schedule).ok()
            && automation.scheduled_date == existing.scheduled_date
            && automation.scheduled_time == existing.scheduled_time
            && automation.valid_from_date == existing.valid_from_date
            && automation.valid_until_date == existing.valid_until_date;
        if same_schedule {
            automation.next_run_at = existing.next_run_at.clone();
        }
        // Scheduler metadata can advance while an editor is suspended.
        automation.created_at = existing.created_at.clone();
        automation.last_run_at = existing.last_run_at.clone();
        // A stale/suspended editor must not rewind a reset or inject another
        // task's session. Workspace and authority changes start a fresh chain.
        let reset = automation.new_session_each_run != existing.new_session_each_run
            || automation.is_project_weekly_report() != existing.is_project_weekly_report()
            || automation.template != existing.template
            || automation.project_id != existing.project_id
            || automation.cwds != existing.cwds
            || automation.permission_mode != existing.permission_mode
            || automation.expert_path != existing.expert_path
            || automation.builtin_expert_id != existing.builtin_expert_id
            || automation.model_is_thinking != existing.model_is_thinking;
        automation.context_generation =
            existing.context_generation.saturating_add(u64::from(reset));
        automation.dedicated_session_id = if reset {
            None
        } else {
            existing.dedicated_session_id.clone()
        };
        *existing = automation.clone();
    }
    Ok(automation)
}

/// Shared with ordinary chat prompts so scheduled turns never race an
/// interactive follow-up in the same task-owned conversation.
pub(crate) fn session_turn_lock(session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap();
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(session_id).and_then(std::sync::Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(session_id.into(), Arc::downgrade(&lock));
    lock
}

pub(crate) fn owns_session(session_id: &str) -> bool {
    let _guard = record_access().lock().unwrap();
    if read_records().is_ok_and(|store| {
        store
            .records
            .iter()
            .any(|record| record.session_id.as_deref() == Some(session_id))
    }) {
        return true;
    }
    drop(_guard);
    let _guard = store_access().lock().unwrap();
    read_store().is_ok_and(|store| {
        store
            .automations
            .iter()
            .any(|item| item.dedicated_session_id.as_deref() == Some(session_id))
    })
}

// A damaged store cannot prove that a session has no outstanding cleanup.
// Keep admission closed and distinguish this from a known pending cleanup.
fn read_records_for_session_check() -> Result<RunRecordStore, String> {
    read_records().map_err(|error| {
        tracing::warn!(%error, "cannot verify automation recovery and cleanup for session admission");
        "无法读取定时任务运行记录（echoagent-automation-records.json），无法确认会话的恢复和权限清理状态。请检查文件访问权限或修复记录后重试。".to_string()
    })
}

pub(crate) fn require_no_pending_session_recovery(session_id: &str) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    if read_records_for_session_check()?
        .records
        .iter()
        .any(|record| {
            record.session_id.as_deref() == Some(session_id)
                && matches!(record.status.as_str(), "queued" | "running")
                && (record.recovered_from_prompt_id.is_some()
                    || (record
                        .automation_snapshot
                        .as_ref()
                        .is_some_and(|automation| automation.recover_after_interruption)
                        && record.prompt_id.is_some()))
        })
    {
        return Err("此会话正在恢复自动化结果。可查看进度，或停止本次运行后继续发送。".into());
    }
    Ok(())
}

fn record_needs_cleanup(record: &AutomationRunRecord) -> bool {
    record
        .cleanup
        .as_ref()
        .is_some_and(AutomationRunCleanup::unresolved)
}

/// Failed cleanup retains ownership, so a future retry cannot stop new work
/// admitted into the same conversation after the expired occurrence.
pub(crate) fn require_session_cleanup_complete(session_id: &str) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    let records = read_records_for_session_check()?;
    if records.records.iter().any(|record| {
        record.session_id.as_deref() == Some(session_id) && record_needs_cleanup(record)
    }) || pending_terminals().lock().unwrap().values().any(|fact| {
        fact.session_id.as_deref() == Some(session_id)
            && fact
                .cleanup
                .as_ref()
                .is_some_and(AutomationRunCleanup::unresolved)
    }) {
        return Err(
            "该会话的超时运行尚未完成清理，请在「定时任务 → 运行记录」中重试清理后继续".into(),
        );
    }
    Ok(())
}

fn require_automation_cleanup_complete(automation_id: &str) -> Result<(), String> {
    let _guard = record_access().lock().unwrap();
    if read_records()?
        .records
        .iter()
        .any(|record| record.automation_id == automation_id && record_needs_cleanup(record))
        || pending_terminals().lock().unwrap().values().any(|fact| {
            fact.cleanup
                .as_ref()
                .is_some_and(AutomationRunCleanup::unresolved)
                && fact
                    .completion
                    .as_ref()
                    .is_some_and(|completion| completion.event.automation_id == automation_id)
        })
    {
        return Err("上次超时运行尚未完成清理，请先在运行记录中重试清理".into());
    }
    Ok(())
}

fn cleanup_record(id: &str) -> Result<AutomationRunRecord, String> {
    let _guard = record_access().lock().unwrap();
    let mut record = read_records()?
        .records
        .into_iter()
        .find(|record| record.id == id)
        .ok_or("运行记录不存在")?;
    if let Some(fact) = pending_terminal(id)?.filter(|fact| fact.cleanup.is_some()) {
        finalize_from_fact(&mut record, &fact);
    }
    Ok(record)
}

/// Retry resource cleanup only. The original execution is never dispatched again.
#[tauri::command]
pub async fn automation_run_retry_cleanup(
    app: AppHandle,
    state: State<'_, HarnessState>,
    id: String,
) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let record = cleanup_record(&id)?;
    if !record_needs_cleanup(&record) {
        return Ok(());
    }
    let session_id = record.session_id.as_deref().ok_or("未找到需要清理的会话")?;
    let _session_guard = session_turn_lock(session_id)
        .try_lock_owned()
        .map_err(|_| "会话正在处理任务或清理，请稍后重试")?;
    // Another retry may have finished between the initial read and the fence.
    if !record_needs_cleanup(&cleanup_record(&id)?) {
        return Ok(());
    }
    let hold = TimeoutPublicationHold::new(&id);
    if let Err(error) = set_run_cleanup(
        &id,
        AutomationRunCleanup {
            status: AutomationCleanupStatus::Running,
            error: None,
        },
    ) {
        // Cleanup must still stop resources if the history disk is unavailable.
        // The previous unresolved record keeps the session admission fenced.
        tracing::warn!(%id, %error, "cleanup start persistence pending; stopping resources anyway");
    }
    let mut update = completion_for_record(&record).event;
    update.phase = "cleanup".into();
    emit_automation_update(&app, update.clone());
    let tx = state.tx.lock().unwrap().clone();
    let result = cleanup_expired_session(&app, tx.as_ref(), session_id, false).await;
    let saved = set_run_cleanup(
        &id,
        AutomationRunCleanup {
            status: if result.is_ok() {
                AutomationCleanupStatus::Completed
            } else {
                AutomationCleanupStatus::Failed
            },
            error: result.as_ref().err().cloned(),
        },
    );
    drop(hold);
    emit_automation_update(&app, update);
    saved?;
    publish_pending_completion(&app, &id);
    result
}

fn dedicated_session_for_run(automation: &Automation) -> Result<Option<String>, String> {
    if automation.new_session_each_run {
        return Ok(None);
    }
    let _guard = store_access().lock().unwrap();
    let store = read_store()?;
    let current = store
        .automations
        .iter()
        .find(|item| item.id == automation.id);
    Ok(current
        .filter(|item| item.context_generation == automation.context_generation)
        .and_then(|item| item.dedicated_session_id.clone())
        .or_else(|| automation.dedicated_session_id.clone()))
}

fn bind_dedicated_session(automation: &Automation, session_id: &str) -> Result<(), String> {
    if automation.new_session_each_run {
        return Ok(());
    }
    let _guard = store_access().lock().unwrap();
    let mut store = read_store()?;
    if let Some(current) = store
        .automations
        .iter_mut()
        .find(|item| item.id == automation.id)
    {
        if !current.new_session_each_run
            && current.context_generation == automation.context_generation
        {
            current.dedicated_session_id = Some(session_id.into());
            write_store(&store)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn automations_reset_session(id: String) -> Result<Automation, String> {
    crate::harness::policy::require_feature("automations")?;
    let _guard = store_access().lock().unwrap();
    let mut store = read_store()?;
    let item = store
        .automations
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or("定时任务已不存在")?;
    item.context_generation = item.context_generation.saturating_add(1);
    item.dedicated_session_id = None;
    let result = item.clone();
    write_store(&store)?;
    Ok(result)
}

#[tauri::command]
pub async fn automation_run_stop(
    app: AppHandle,
    state: State<'_, HarnessState>,
    id: String,
) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let (session_id, prompt_id, completion) = {
        let _guard = record_access().lock().unwrap();
        let mut store = read_records()?;
        let record = store
            .records
            .iter_mut()
            .find(|item| item.id == id)
            .ok_or("运行记录不存在")?;
        if !matches!(record.status.as_str(), "queued" | "running") {
            return Ok(());
        }
        record.stop_requested = true;
        let mut identity = (record.session_id.clone(), record.prompt_id.clone());
        // A run cannot submit its prompt before publishing the session binding.
        let settle_without_runtime = record.status == "queued"
            || record.session_id.is_none()
            || (record.recovered_from_prompt_id.is_some()
                && record.recovered_from_prompt_id == record.prompt_id);
        let fact = settle_without_runtime.then(|| {
            TerminalFact::new(
                &id,
                identity.0.as_deref(),
                identity.1.as_deref(),
                false,
                None,
                false,
            )
        });
        write_records(&mut store)?;
        let completion = if let Some(fact) = fact {
            identity = (None, None);
            persist_terminal(fact)?
        } else {
            None
        };
        (identity.0, identity.1, completion)
    };
    if let Some(completion) = completion {
        publish_automation_completion(&app, completion);
    }
    if let Some(session_id) = session_id {
        let withdrawn = prompt_id
            .as_deref()
            .is_some_and(|prompt| host_prompt_admission::withdraw(&session_id, prompt, false));
        // A withdrawn prompt has not taken ownership of the Runtime or desktop tools.
        if !withdrawn {
            let tx = state
                .tx
                .lock()
                .unwrap()
                .clone()
                .ok_or("Agent 尚未初始化，本次运行将于恢复时结束")?;
            let (tools, runtime) = tokio::join!(
                crate::automation::stop_existing_session_for_prompt(
                    &session_id,
                    prompt_id.as_deref()
                ),
                crate::harness::agent_runtime::cancel_from_user(
                    &tx,
                    &session_id,
                    "stop",
                    prompt_id.as_deref()
                )
            );
            if let Err(error) = runtime {
                if !error.is::<crate::harness::agent_runtime::StalePromptCancel>() {
                    return Err(error.to_string());
                }
            }
            tools?;
        }
    }
    let _ = app.emit("automation://changed", ());
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunResult {
    #[serde(skip)]
    completed_lookups: Vec<String>,
    text: String,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<AutomationRunProgress>,
    #[serde(skip)]
    source_model: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutomationRunProgress {
    total_tools: usize,
    completed_tools: usize,
    failed_tools: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_activity_at: Option<i64>,
}

struct RunToolProgress {
    name: String,
    title: String,
    status: String,
    order: usize,
}

/// Read only the prompt recorded by the native scheduler. A later follow-up in
/// the same conversation must never appear as an older occurrence's result.
fn result_from_reader(
    mut reader: impl BufRead,
    prompt_id: Option<&str>,
    delivery_only: bool,
) -> Result<AutomationRunResult, String> {
    const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
    const MAX_RESULT_BYTES: usize = 128 * 1024;
    const MAX_RESULT_EVENTS: usize = 128 * 1024;
    let mut text = String::new();
    let mut truncated = false;
    let mut seen = HashSet::new();
    let mut tools = HashMap::<String, RunToolProgress>::new();
    let mut source_model = None;
    let mut conflicting_models = false;
    let mut progress = AutomationRunProgress::default();
    let mut processed_events = 0;
    let mut output_full = false;
    if prompt_id.is_none() {
        return Ok(AutomationRunResult {
            completed_lookups: vec![],
            text,
            truncated,
            progress: None,
            source_model: None,
        });
    }
    let mut line = Vec::new();
    loop {
        line.clear();
        let mut oversized = false;
        // read_until would allocate the entire line (including tool images).
        // Drain oversized rows in fixed buffers, then continue to later turns.
        loop {
            let buffer = reader
                .fill_buf()
                .map_err(|e| format!("读取运行结果失败：{e}"))?;
            if buffer.is_empty() {
                break;
            }
            let length = buffer
                .iter()
                .position(|byte| *byte == b'\n')
                .map(|i| i + 1)
                .unwrap_or(buffer.len());
            let complete = buffer[length - 1] == b'\n';
            if !oversized && line.len() + length <= MAX_LINE_BYTES {
                line.extend_from_slice(&buffer[..length]);
            } else {
                oversized = true;
            }
            reader.consume(length);
            if complete {
                break;
            }
        }
        if oversized {
            truncated = true;
            continue;
        }
        if line.is_empty() {
            break;
        }
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&line) else {
            continue;
        };
        let params = value.get("params").unwrap_or(&value);
        let Some(update) = params.get("update") else {
            continue;
        };
        let meta = params
            .get("_meta")
            .or_else(|| params.get("meta"))
            .or_else(|| update.get("_meta"));
        let identity = meta
            .and_then(|m| m.get("promptId").or_else(|| m.get("prompt_id")))
            .and_then(serde_json::Value::as_str);
        // Old rows without a prompt boundary require the explicit full-chat
        // link. Never guess by taking the latest message of a reused session.
        if identity != prompt_id {
            continue;
        }
        let kind = update
            .get("sessionUpdate")
            .and_then(serde_json::Value::as_str);
        if kind == Some("user_message_chunk") {
            let model = update
                .pointer("/_meta/configuredModelId")
                .or_else(|| meta.and_then(|m| m.get("configuredModelId")))
                .or_else(|| meta.and_then(|m| m.get("modelId")))
                .or_else(|| update.pointer("/content/_meta/modelId"))
                .and_then(serde_json::Value::as_str)
                .filter(|id| !id.is_empty() && id.len() <= 512);
            if let Some(model) = model {
                conflicting_models |= source_model
                    .as_deref()
                    .is_some_and(|previous| previous != model);
                source_model = Some(model.to_string());
            }
        }
        if !matches!(
            kind,
            Some("agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update")
        ) {
            continue;
        }
        if let Some(event) = meta
            .and_then(|m| m.get("eventId"))
            .and_then(serde_json::Value::as_str)
        {
            if !seen.insert(<[u8; 32]>::from(Sha256::digest(event.as_bytes()))) {
                continue;
            }
        }
        if processed_events >= MAX_RESULT_EVENTS {
            truncated = true;
            break;
        }
        processed_events += 1;
        if let Some(timestamp) = meta
            .and_then(|m| m.get("agentTimestampMs"))
            .and_then(serde_json::Value::as_i64)
        {
            progress.last_activity_at = Some(
                progress
                    .last_activity_at
                    .unwrap_or(timestamp)
                    .max(timestamp),
            );
        }
        if matches!(kind, Some("tool_call" | "tool_call_update")) {
            if let Some(id) = update
                .get("toolCallId")
                .or_else(|| update.get("tool_call_id"))
                .and_then(serde_json::Value::as_str)
                .filter(|id| !id.is_empty() && id.len() <= 4096)
            {
                let tool = tools
                    .entry(id.to_string())
                    .or_insert_with(|| RunToolProgress {
                        name: String::new(),
                        title: "执行操作".into(),
                        status: "in_progress".into(),
                        order: processed_events,
                    });
                if let Some(name) = update
                    .pointer("/_meta/echo.agent~1tool/name")
                    .or_else(|| update.pointer("/rawInput/tool_name"))
                    .and_then(serde_json::Value::as_str)
                {
                    tool.name = name.chars().take(256).collect();
                }
                if let Some(title) = update
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    tool.title = title.chars().take(160).collect();
                }
                if let Some(status) = update.get("status").and_then(serde_json::Value::as_str) {
                    tool.status = status.to_string();
                }
                tool.order = processed_events;
            }
        }
        match kind {
            Some("agent_message_chunk") if !output_full => {
                if let Some(chunk) = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(serde_json::Value::as_str)
                {
                    for ch in chunk.chars() {
                        if text.len() + ch.len_utf8() > MAX_RESULT_BYTES {
                            truncated = true;
                            output_full = true;
                            break;
                        }
                        text.push(ch);
                    }
                }
            }
            // Keep progress in the activity panel. Only the answer produced
            // after the final query belongs in a template's deliverable.
            Some("tool_call") if delivery_only => text.clear(),
            Some("tool_call") if !output_full && !text.is_empty() && !text.ends_with("\n\n") => {
                if text.len() + 2 <= MAX_RESULT_BYTES {
                    text.push_str("\n\n");
                } else {
                    truncated = true;
                    output_full = true;
                }
            }
            _ => {}
        }
    }
    progress.total_tools = tools.len();
    progress.completed_tools = tools
        .values()
        .filter(|tool| tool.status == "completed")
        .count();
    progress.failed_tools = tools
        .values()
        .filter(|tool| tool.status == "failed")
        .count();
    progress.active_tool = tools
        .values()
        .filter(|tool| !matches!(tool.status.as_str(), "completed" | "failed"))
        .max_by_key(|tool| tool.order)
        .map(|tool| tool.title.clone());
    Ok(AutomationRunResult {
        completed_lookups: tools
            .into_values()
            .filter(|t| t.status == "completed")
            .map(|t| if t.name.is_empty() { t.title } else { t.name })
            .collect(),
        text: text.trim().into(),
        truncated,
        progress: Some(progress),
        source_model: if conflicting_models {
            None
        } else {
            source_model
        },
    })
}

#[cfg(test)]
fn result_from_updates(bytes: &[u8], prompt_id: Option<&str>) -> AutomationRunResult {
    result_from_reader(std::io::Cursor::new(bytes), prompt_id, false).unwrap()
}

#[tauri::command]
pub async fn automation_run_result(id: String) -> Result<AutomationRunResult, String> {
    crate::harness::policy::require_feature("automations")?;
    tauri::async_runtime::spawn_blocking(move || read_run_result(&id))
        .await
        .map_err(|error| format!("读取运行结果失败：{error}"))?
}

fn read_run_result(id: &str) -> Result<AutomationRunResult, String> {
    let record = {
        let _guard = record_access().lock().unwrap();
        read_records()?
            .records
            .into_iter()
            .find(|item| item.id == id)
            .ok_or("运行记录不存在")?
    };
    read_record_result(&record)
}

fn read_record_result(record: &AutomationRunRecord) -> Result<AutomationRunResult, String> {
    let Some(session_id) = &record.session_id else {
        return Ok(AutomationRunResult {
            completed_lookups: vec![],
            text: String::new(),
            truncated: false,
            progress: None,
            source_model: None,
        });
    };
    read_prompt_result(
        session_id,
        record.cwd.as_deref(),
        record.prompt_id.as_deref(),
        record
            .execution_config
            .as_ref()
            .is_some_and(|config| config.template_id.is_some()),
    )
}

pub(crate) fn prompt_result_model(cwd: &Path, session_id: &str, prompt_id: &str) -> Option<String> {
    read_prompt_result(session_id, cwd.to_str(), Some(prompt_id), false)
        .ok()?
        .source_model
}

fn read_prompt_result(
    session_id: &str,
    cwd: Option<&str>,
    prompt_id: Option<&str>,
    delivery_only: bool,
) -> Result<AutomationRunResult, String> {
    let paths = echo_agent_runtime::session::persistence::session_history_paths(session_id, cwd)
        .map_err(|error| error.to_string())?;
    let directory = paths
        .first()
        .ok_or("本次运行的会话已不存在，任务记录仍保留")?;
    let file = crate::shell_fs::open_regular_file_no_follow(&directory.join("updates.jsonl"))?;
    // Read a stable prefix so an actively growing conversation cannot keep a
    // preview request alive indefinitely. Total history size is unrestricted.
    let length = file
        .metadata()
        .map_err(|e| format!("读取运行结果失败：{e}"))?
        .len();
    result_from_reader(BufReader::new(file.take(length)), prompt_id, delivery_only)
}

#[tauri::command]
pub fn automations_save(
    app: AppHandle,
    state: State<'_, HarnessState>,
    automation: serde_json::Value,
) -> Result<Automation, String> {
    crate::harness::policy::require_feature("automations")?;
    let _guard = store_access().lock().unwrap();
    let mut store = read_store()?;
    let mut automation = prepare_automation_save(&store, automation)?;
    // Normalize before validation so an empty renderer field has exactly the
    // same Auto semantics as an omitted field.
    blank_to_none(&mut automation.model_id);
    if let Some(model_id) = automation.model_id.as_deref() {
        crate::harness::policy::require_model(model_id)?;
    }
    // Saving an ACTIVE-looking task that can never run is a product bug. Auto
    // and fixed selections must both resolve against the live Runtime now; the
    // same check is repeated at dispatch because configuration can later change.
    // Paused tasks remain editable while offline and are validated on resume/run.
    if automation.status.eq_ignore_ascii_case("ACTIVE") {
        crate::harness::commands::resolve_automation_model_id(
            Some(&app),
            &state,
            automation.model_id.as_deref(),
        )?;
    }
    let creating = automation.id.is_empty();
    let id = if creating {
        uuid::Uuid::now_v7().to_string()
    } else {
        automation.id.clone()
    };
    let now = now_local().to_rfc3339();
    let mut final_automation = automation;
    final_automation.id = id.clone();
    if let Some(binding) = &mut final_automation.template {
        binding.input = binding.input.trim().into();
    }
    if final_automation.project_weekly_report.is_none() {
        final_automation.project_weekly_report = store
            .automations
            .iter()
            .find(|existing| existing.id == id)
            .and_then(|existing| existing.project_weekly_report);
    }
    if final_automation.created_at.is_empty() {
        final_automation.created_at = now;
    }
    final_automation.status = final_automation.status.to_uppercase();
    // Frontend sends "" for unset optionals; normalize to None.
    blank_to_none(&mut final_automation.expert_id);
    blank_to_none(&mut final_automation.expert_name);
    blank_to_none(&mut final_automation.builtin_expert_id);
    blank_to_none(&mut final_automation.expert_path);
    blank_to_none(&mut final_automation.scheduled_date);
    blank_to_none(&mut final_automation.scheduled_time);
    blank_to_none(&mut final_automation.valid_from_date);
    blank_to_none(&mut final_automation.valid_until_date);
    final_automation.name = final_automation.name.trim().to_string();
    final_automation.prompt = final_automation.prompt.trim().to_string();
    blank_to_none(&mut final_automation.project_id);
    if final_automation.project_weekly_report == Some(true) && final_automation.project_id.is_none()
    {
        return Err("项目周报必须关联项目".into());
    }
    if let Some(project_id) = final_automation.project_id.as_deref() {
        if final_automation.is_project_weekly_report() {
            crate::projects::load_local_project(project_id)?
                .ok_or("周报关联的项目已删除，请重新选择项目")?;
            final_automation.new_session_each_run = true;
            final_automation.recover_after_interruption = false;
            final_automation.permission_mode = default_permission_mode();
            final_automation.skills.clear();
            final_automation.connector_ids.clear();
            final_automation.cwds.clear();
            final_automation.expert_id = None;
            final_automation.expert_name = None;
            final_automation.builtin_expert_id = None;
            final_automation.expert_path = None;
        } else {
            crate::projects::automation_context(project_id)?;
        }
    }
    final_automation.cwds = normalize_authorized_cwds(
        &app.state::<crate::shell_fs::FilesystemAccess>(),
        &final_automation.cwds,
    )?;
    final_automation.skills.sort();
    final_automation.skills.dedup();
    final_automation.connector_ids.sort();
    final_automation.connector_ids.dedup();
    migrate_builtin_expert(&mut final_automation);
    validate_automation_at(&final_automation, now_local())?;
    final_automation.next_run_at = compute_next_run(&final_automation, now_local());

    let final_automation = save_automation_in_store(&mut store, final_automation, creating)?;
    write_store(&store)?;
    let has_active = store
        .automations
        .iter()
        .any(|automation| automation.status == "ACTIVE");
    drop(_guard);
    sync_autostart_enabled(&app, has_active);
    Ok(final_automation)
}

#[tauri::command]
pub fn automations_delete(app: AppHandle, id: String) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let _record_guard = record_access().lock().unwrap();
    if read_records()?.records.iter().any(|record| {
        record.automation_id == id
            && (matches!(record.status.as_str(), "queued" | "running")
                || record_needs_cleanup(record))
    }) {
        return Err("该自动化任务正在运行，请等待完成后再删除".into());
    }
    let _store_guard = store_access().lock().unwrap();
    let mut store = read_store()?;
    if !store
        .automations
        .iter()
        .any(|automation| automation.id == id)
    {
        return Err(format!("automation {id} not found"));
    }
    store.automations.retain(|a| a.id != id);
    write_store(&store)?;
    let has_active = store
        .automations
        .iter()
        .any(|automation| automation.status == "ACTIVE");
    drop(_store_guard);
    drop(_record_guard);
    sync_autostart_enabled(&app, has_active);
    Ok(())
}

#[tauri::command]
pub fn automations_set_status(
    app: AppHandle,
    state: State<'_, HarnessState>,
    id: String,
    status: String,
) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let _record_guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    let _guard = store_access().lock().unwrap();
    let mut store = read_store()?;
    if status.eq_ignore_ascii_case("ACTIVE") {
        let automation = store
            .automations
            .iter()
            .find(|automation| automation.id == id)
            .ok_or_else(|| format!("automation {id} not found"))?;
        crate::harness::commands::resolve_automation_model_id(
            Some(&app),
            &state,
            automation.model_id.as_deref(),
        )?;
    }
    persist_status_change(&mut store, &records, &id, &status)?;
    settle_paused_runs(&mut store, &mut records)?;
    let has_active = store
        .automations
        .iter()
        .any(|automation| automation.status == "ACTIVE");
    drop(_guard);
    drop(_record_guard);
    sync_autostart_enabled(&app, has_active);
    Ok(())
}

/// Manually fire an automation now. Uses the task's configured session mode and
/// sends the prompt — the result appears in the sidebar like any chat, and a
/// run record is written for the 运行记录 tab.
#[tauri::command]
pub async fn automations_run(
    app: AppHandle,
    state: State<'_, HarnessState>,
    id: String,
) -> Result<String, String> {
    crate::harness::policy::require_feature("automations")?;
    require_automation_cleanup_complete(&id)?;
    let automation = {
        let _guard = store_access().lock().unwrap();
        read_store()?
            .automations
            .into_iter()
            .find(|a| a.id == id)
            .ok_or_else(|| format!("automation {id} not found"))?
    };
    let default_cwd = PathBuf::from(first_cwd(&automation).unwrap_or_else(|| {
        state
            .cwd
            .lock()
            .unwrap()
            .clone()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default()
    }));
    let cwd = require_automation_cwd(
        &app.state::<crate::shell_fs::FilesystemAccess>(),
        &automation,
        &default_cwd,
    )?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let resolved_model_id = crate::harness::commands::resolve_automation_model_id(
        Some(&app),
        &state,
        automation.model_id.as_deref(),
    )?;

    let started = now_local().to_rfc3339();
    let owner = record_run_started(&tx, &automation, &started, &cwd, None, &resolved_model_id)?;
    let record_id = owner.0.clone();

    // Mark last-run.
    let update_result = (|| {
        let _guard = store_access().lock().unwrap();
        let mut store = read_store()?;
        let current = store
            .automations
            .iter_mut()
            .find(|current| current.id == id)
            .ok_or_else(|| format!("automation {id} not found"))?;
        current.last_run_at = Some(started.clone());
        write_store(&store)
    })();
    if let Err(error) = update_result {
        if record_run_finished(&record_id, false, None, Some(&error)) {
            emit_run_update(
                &app,
                &automation,
                &record_id,
                &cwd,
                RunUpdate::Failed {
                    session_id: None,
                    error: &error,
                },
            );
        }
        return Err(error);
    }
    emit_run_update(&app, &automation, &record_id, &cwd, RunUpdate::Queued);
    let task_record_id = record_id.clone();
    tauri::async_runtime::spawn(async move {
        let _owner = owner;
        execute_automation_run(app, tx, automation, cwd, task_record_id).await;
    });
    // The command acknowledges durable dispatch, not completion. The run record
    // and notification stream are the authoritative lifecycle surface.
    Ok(record_id)
}

async fn execute_automation_run(
    app: AppHandle,
    tx: echo_agent_acp::AcpAgentTx,
    automation: Automation,
    cwd: PathBuf,
    record_id: String,
) {
    let _automation_guard = automation_run_lock(&automation.id).lock_owned().await;
    let _slot = match automation_run_slots().clone().acquire_owned().await {
        Ok(slot) => slot,
        Err(error) => {
            let error = format!("自动化执行队列已关闭：{error}");
            if record_run_finished(&record_id, false, None, Some(&error)) {
                emit_run_update(
                    &app,
                    &automation,
                    &record_id,
                    &cwd,
                    RunUpdate::Failed {
                        session_id: None,
                        error: &error,
                    },
                );
                publish_pending_completion(&app, &record_id);
            }
            return;
        }
    };
    // Re-resolve immediately before dispatch. A queued record is durable data,
    // not a capability, and must not regain authority merely by surviving a
    // restart or by containing an attacker-edited cwd.
    let cwd = match require_bound_automation_cwd(
        &app.state::<crate::shell_fs::FilesystemAccess>(),
        &automation,
        &cwd,
    ) {
        Ok(cwd) => cwd,
        Err(error) => {
            let error = format!("自动化工作区授权校验失败：{error}");
            if record_run_finished(&record_id, false, None, Some(&error)) {
                emit_run_update(
                    &app,
                    &automation,
                    &record_id,
                    &cwd,
                    RunUpdate::Failed {
                        session_id: None,
                        error: &error,
                    },
                );
                publish_pending_completion(&app, &record_id);
            }
            return;
        }
    };
    // Scheduler tasks are detached from the scheduler loop itself. If the Agent
    // Runtime was replaced while this dispatch waited for a concurrency slot,
    // leave the durable row queued for the replacement scheduler to recover;
    // never consume it through a retired channel.
    if !runtime_channel_is_current(&app, &tx) {
        tracing::info!(
            automation_id = %automation.id,
            %record_id,
            "leaving queued automation for the replacement runtime"
        );
        return;
    }
    let recovery = record_recovery(&record_id);
    let dispatch = match &recovery {
        Ok(QueuedRun::Retired) => return,
        Ok(QueuedRun::Recovery { .. }) if automation.is_project_weekly_report() => {
            Err("周报运行已中断。请从项目中重新生成周报。".into())
        }
        Ok(QueuedRun::Recovery { model_id, .. }) => crate::harness::commands::resolve_automation_model_id(
            Some(&app),
            &app.state::<HarnessState>(),
            Some(model_id),
        ).map(|model| (model, "应用已恢复。仅依据会话中已保存的工具结果汇总结论，并明确哪些步骤尚未完成或无法确认。".to_owned())),
        Ok(QueuedRun::New) => async {
            let context = tokio::time::timeout(
                std::time::Duration::from_secs(30),
                resolve_execution_context(&tx, &automation, &cwd, &record_id),
            )
            .await
            .map_err(|_| "读取自动化项目、技能或连接器配置超时，请重试")??;
            let mut prompt = automation_prompt(&automation, &context);
            if automation.template.is_some() {
                let task = automation.clone();
                let handle = app.clone();
                let run = record_id.clone();
                let extra = tokio::task::spawn_blocking(move || {
                    templates::require_search(&task)?;
                    let row = read_records()?.records.into_iter()
                        .find(|r| r.id == run).ok_or("找不到本次运行记录")?;
                    let started = DateTime::parse_from_rfc3339(&row.started_at)
                        .map_err(|_| "本次运行日期无效")?.with_timezone(&Local);
                    templates::instructions(&task, started, &handle.state::<crate::shell_fs::FilesystemAccess>())
                }).await.map_err(|e| format!("准备模板资料失败：{e}"))??;
                if let Some(extra) = extra {
                    prompt.push_str("\n\n");
                    prompt.push_str(&extra);
                }
            }
            let model = crate::harness::commands::select_automation_execution_model(
                &app,
                &app.state::<HarnessState>(),
                &automation,
                &prompt,
            )
            .await?;
            Ok((model, prompt))
        }.await,
        Err(error) => Err(error.clone()),
    };
    if !runtime_channel_is_current(&app, &tx) {
        return;
    }
    let (resolved_model_id, prompt) = match dispatch {
        Ok(input) => input,
        Err(error) => {
            if record_run_finished(&record_id, false, None, Some(&error)) {
                emit_run_update(
                    &app,
                    &automation,
                    &record_id,
                    &cwd,
                    RunUpdate::Failed {
                        session_id: None,
                        error: &error,
                    },
                );
                publish_pending_completion(&app, &record_id);
            }
            return;
        }
    };
    loop {
        match mark_record_running(&record_id, &resolved_model_id) {
            Ok(()) => {
                emit_run_update(&app, &automation, &record_id, &cwd, RunUpdate::Running);
                break;
            }
            Err(error) if error.contains("not dispatchable") || error.contains("not found") => {
                tracing::warn!(
                    %error,
                    automation_id = %automation.id,
                    %record_id,
                    "automation dispatch is no longer eligible"
                );
                return;
            }
            Err(error) => {
                // A transient disk error must not strand a durable queued row
                // forever. Keep it queued and retry; a replacement runtime can
                // still take over because the current-channel check is repeated.
                tracing::warn!(
                    %error,
                    automation_id = %automation.id,
                    %record_id,
                    "automation dispatch could not be persisted as running; retrying"
                );
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                if !runtime_channel_is_current(&app, &tx) {
                    return;
                }
            }
        }
    }

    // Kept outside the timeout future so every error/cancellation still holds
    // the session fence until launch-only permissions have been restored.
    let mut session = AutomationRunSession::default();
    let recovery_session = match recovery {
        Ok(QueuedRun::Recovery { session_id, .. }) => Some(session_id),
        _ => None,
    };
    let result = {
        let state = app.state::<HarnessState>();
        tokio::time::timeout(
            AUTOMATION_RUN_TIMEOUT,
            run_automation_once(
                &app,
                &state,
                &tx,
                AutomationRunRequest {
                    automation: &automation,
                    cwd: &cwd,
                    record_id: &record_id,
                    resolved_model_id: &resolved_model_id,
                    recovery_session: recovery_session.as_deref(),
                    prompt: &prompt,
                },
                &mut session,
            ),
        )
        .await
    };

    match result {
        Ok(Ok((session_id, completion))) => {
            let prompt_id = completion.prompt_id.clone();
            app.state::<HarnessState>().dispatch_if_current(&tx, || {
                crate::harness::bridge::handle_prompt_complete(&app, completion);
            });
            if let Some(run) = session
                .target(&tx, &record_id)
                .filter(|run| run.session_id == session_id && run.prompt_id == prompt_id)
            {
                release_full_access_session(&app, &tx, &run.session_id).await;
            }
        }
        Ok(Err(error)) => {
            if !app.state::<HarnessState>().is_runtime_current(&tx) {
                return;
            }
            if let Some(run) = session.target(&tx, &record_id) {
                release_full_access_session(&app, &tx, &run.session_id).await;
                app.state::<HarnessState>().with_current_runtime(&tx, || {
                    app.state::<HarnessState>()
                        .forget_session_workspace(&run.session_id);
                });
            }
            if record_run_finished(&record_id, false, None, Some(&error)) {
                if let Some(completion) = pending_terminal(&record_id)
                    .ok()
                    .flatten()
                    .and_then(|fact| fact.completion)
                {
                    emit_automation_update(&app, completion.event.clone());
                    publish_automation_completion(&app, completion);
                }
            }
        }
        Err(_) => {
            let error = format!(
                "执行超过 {} 分钟，本次运行已超时",
                AUTOMATION_RUN_TIMEOUT.as_secs() / 60
            );
            let run = session.target(&tx, &record_id);
            let session_id = run.map(|run| run.session_id.as_str());
            // Revoke first, even if writing the timeout outbox stalls or fails.
            let Some(had_full_access) = app
                .state::<HarnessState>()
                .with_current_runtime(&tx, || run.is_some_and(OwnedRunSession::revoke))
            else {
                return;
            };
            let publication_hold = TimeoutPublicationHold::new(&record_id);
            // The timeout wins before cancellation emits a generic stopped fact.
            // Cleanup is separately durable so failures remain safely retryable.
            record_run_finished_with_cleanup(
                &record_id,
                false,
                session_id,
                run.filter(|run| run.recorded)
                    .map(|run| run.prompt_id.as_str()),
                Some(&error),
                session_id.map(|_| AutomationRunCleanup {
                    status: AutomationCleanupStatus::Running,
                    error: None,
                }),
            );
            if let Some(session_id) = session_id {
                emit_run_update(
                    &app,
                    &automation,
                    &record_id,
                    &cwd,
                    RunUpdate::Cleanup { session_id },
                );
                let result =
                    cleanup_expired_session(&app, Some(&tx), session_id, had_full_access).await;
                if let Err(reason) = &result {
                    tracing::error!(%record_id, %session_id, %reason, "automation timeout cleanup incomplete");
                }
                if let Err(reason) = set_run_cleanup(
                    &record_id,
                    AutomationRunCleanup {
                        status: if result.is_ok() {
                            AutomationCleanupStatus::Completed
                        } else {
                            AutomationCleanupStatus::Failed
                        },
                        error: result.err(),
                    },
                ) {
                    tracing::error!(%record_id, %reason, "failed to persist timeout cleanup result");
                }
                emit_run_update(
                    &app,
                    &automation,
                    &record_id,
                    &cwd,
                    RunUpdate::Cleanup { session_id },
                );
            }
            drop(publication_hold);
            publish_pending_completion(&app, &record_id);
        }
    }
}

/// A Runtime session already exists when desktop metadata is committed. Every
/// failed commit must revoke its launch-only authority and stop the session,
/// even when no durable run record yet knows the newly allocated session id.
#[derive(Debug)]
struct CreatedAutomationSessionFailure {
    error: String,
    permission_reset_error: Option<String>,
}

async fn commit_created_automation_session(
    tx: &echo_agent_acp::AcpAgentTx,
    session_id: &str,
    full_access: bool,
    target_mode: &str,
    bind_workspace: impl FnOnce() -> Result<(), String>,
    record_run: impl FnOnce() -> Result<(), String>,
    quarantine: impl FnOnce(&str),
) -> Result<(), CreatedAutomationSessionFailure> {
    let Err(error) = bind_workspace().and_then(|()| record_run()) else {
        return Ok(());
    };
    let mut permission_reset_error = None;
    if full_access {
        for _ in 0..2 {
            match crate::harness::permission_config::sync_runtime_session_permission_mode(
                tx,
                session_id,
                target_mode,
            )
            .await
            {
                Ok(()) => {
                    permission_reset_error = None;
                    break;
                }
                Err(error) => permission_reset_error = Some(error),
            }
        }
    }
    // Preserve fail-closed ordering: quarantine immediately after failed reset,
    // before waiting for an unresponsive actor's cancellation acknowledgement.
    if let Some(error) = &permission_reset_error {
        quarantine(error);
    }
    let error = match crate::harness::agent_runtime::cancel(tx, session_id, "stop", None).await {
        Ok(()) => error,
        Err(cancel_error) => format!("{error}；停止未完成的自动化会话失败：{cancel_error}"),
    };
    Err(CreatedAutomationSessionFailure {
        error,
        permission_reset_error,
    })
}

async fn resume_automation_session(
    tx: &echo_agent_acp::AcpAgentTx,
    session_id: &str,
    cwd: &Path,
    model_id: &str,
    reasoning_effort: Option<&str>,
    permission_mode: &str,
    already_live: bool,
) -> Result<(), String> {
    if !already_live {
        crate::harness::agent_runtime::load_session(tx, session_id, cwd, permission_mode)
            .await
            .map_err(|e| format!("无法恢复任务专属会话：{e}。请重置会话上下文后重试"))?;
    }
    crate::harness::agent_runtime::set_session_model_with_effort(
        tx,
        session_id,
        model_id,
        reasoning_effort,
    )
    .await
    .map_err(|e| e.to_string())
}

/// Held by the caller of timeout. Waiting for a reused session's turn lock
/// grants no authority to close it, even if history already names that session.
#[derive(Default)]
struct AutomationRunSession {
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    owned: Option<OwnedRunSession>,
}

struct OwnedRunSession {
    sender: echo_agent_acp::AcpAgentTx,
    record_id: String,
    session_id: String,
    prompt_id: String,
    recorded: bool,
    full_access: bool,
}

impl OwnedRunSession {
    fn revoke(&self) -> bool {
        full_access_sessions()
            .lock()
            .unwrap()
            .remove(&self.session_id)
            || self.full_access
    }
}

impl AutomationRunSession {
    fn claim(
        &mut self,
        sender: &echo_agent_acp::AcpAgentTx,
        record_id: &str,
        session_id: &str,
        prompt_id: &str,
        full_access: bool,
        recorded: bool,
    ) {
        self.owned = Some(OwnedRunSession {
            sender: sender.clone(),
            record_id: record_id.into(),
            session_id: session_id.into(),
            prompt_id: prompt_id.into(),
            recorded,
            full_access,
        });
    }

    fn target(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
        record_id: &str,
    ) -> Option<&OwnedRunSession> {
        self.owned.as_ref().filter(|run| {
            run.sender.same_channel(sender)
                && run.record_id == record_id
                && active_run_for_prompt(&run.session_id, &run.prompt_id)
                    .is_none_or(|owner| owner == record_id)
        })
    }
}

struct AutomationRunRequest<'a> {
    automation: &'a Automation,
    cwd: &'a Path,
    record_id: &'a str,
    resolved_model_id: &'a str,
    recovery_session: Option<&'a str>,
    prompt: &'a str,
}

/// Create or resume the task's owned session and send one identified prompt.
async fn run_automation_once(
    app: &AppHandle,
    state: &HarnessState,
    tx: &echo_agent_acp::AcpAgentTx,
    request: AutomationRunRequest<'_>,
    session: &mut AutomationRunSession,
) -> Result<(String, crate::harness::bridge::CompleteEvent), String> {
    let AutomationRunRequest {
        automation,
        cwd,
        record_id,
        resolved_model_id,
        recovery_session,
        prompt,
    } = request;
    require_automation_cleanup_complete(&automation.id)?;
    crate::harness::policy::require_feature("automations")?;
    crate::harness::policy::require_model(resolved_model_id)?;
    crate::harness::commands::ensure_runtime_ready(app, state, Some(resolved_model_id)).await?;
    if !cwd.is_dir() {
        return Err(format!("自动化工作空间不存在：{}", cwd.display()));
    }
    crate::legacy_workspace::ensure_workspace_available(cwd)?;
    let recovering = recovery_session.is_some();
    let reasoning_effort = automation.model_is_thinking.then_some("high");
    let weekly_report = automation.is_project_weekly_report();
    let full_access = !recovering && !weekly_report && automation.permission_mode == "fullAccess";
    let id = uuid::Uuid::now_v7();
    let prompt_id = if recovering {
        format!("{RECOVERY_PROMPT_PREFIX}{id}")
    } else {
        id.to_string()
    };
    let existing = match recovery_session {
        Some(session_id) => Some(session_id.to_string()),
        None if weekly_report => None,
        None => match dedicated_session_for_run(automation)? {
            Some(session)
                if crate::projects::session_project_id(&session)?.as_deref()
                    == automation.project_id.as_deref() =>
            {
                Some(session)
            }
            _ => None,
        },
    };
    if let Some(session_id) = &existing {
        let lock = session_turn_lock(session_id);
        session.guard = Some(match lock.clone().try_lock_owned() {
            Ok(guard) => guard,
            Err(_) => {
                set_run_waiting(record_id, Some("等待专属会话中的当前对话结束"))?;
                loop {
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(1),
                        lock.clone().lock_owned(),
                    )
                    .await
                    {
                        Ok(guard) => {
                            set_run_waiting(record_id, None)?;
                            break guard;
                        }
                        Err(_) => {
                            let _guard = record_access().lock().unwrap();
                            if !read_records()?.records.iter().any(|record| {
                                record.id == record_id
                                    && !record.stop_requested
                                    && record.status == "running"
                            }) {
                                return Err("本次运行已停止".into());
                            }
                        }
                    }
                }
            }
        });
        require_session_cleanup_complete(session_id)?;
        if !crate::sessions::persisted_session_exists(session_id)? {
            return Err("任务专属会话已不存在，请在任务详情重置会话上下文后重新运行".into());
        }
    }
    let permission_guard = crate::harness::permission_config::permission_transition_lock()
        .lock()
        .await;
    if full_access {
        crate::harness::permission_config::ensure_always_approve_available()?;
    }
    require_bound_automation_cwd(
        &app.state::<crate::shell_fs::FilesystemAccess>(),
        automation,
        cwd,
    )?;
    let target_mode = crate::harness::permission_config::permission_mode_for_session();
    let (session_id, mut admission) = if let Some(session_id) = existing {
        // Do not replay into an already-live actor; resume persisted history
        // only after a restart, then reapply the task's exact execution model.
        resume_automation_session(
            tx,
            &session_id,
            cwd,
            resolved_model_id,
            reasoning_effort,
            &target_mode,
            state.session_workspace(&session_id).is_ok(),
        )
        .await?;
        let admission = HostPromptAdmission::begin(&session_id, &prompt_id)?;
        // Persist identity before elevating an existing actor. Even a partial
        // permission-sync failure can then be found and revoked by the caller.
        record_run_session(record_id, &session_id, &prompt_id)?;
        session.claim(tx, record_id, &session_id, &prompt_id, full_access, true);
        state
            .with_current_runtime(tx, || {
                if full_access {
                    full_access_sessions()
                        .lock()
                        .unwrap()
                        .insert(session_id.clone());
                }
            })
            .ok_or("agent not initialized")?;
        crate::harness::permission_config::sync_runtime_session_permission_mode(
            tx,
            &session_id,
            if full_access {
                "always-approve"
            } else {
                &target_mode
            },
        )
        .await?;
        (session_id, Some(admission))
    } else {
        let session_id = crate::harness::agent_runtime::new_session_with_options(
            tx,
            cwd,
            Some(resolved_model_id),
            reasoning_effort,
            full_access.then_some("always-approve"),
        )
        .await
        .map_err(|e| e.to_string())?;
        // This newly allocated actor belongs exclusively to this run, even
        // if timeout interrupts binding or the permission rollback below.
        session.claim(tx, record_id, &session_id, &prompt_id, full_access, false);
        session.guard = Some(session_turn_lock(&session_id).lock_owned().await);
        (session_id, None)
    };
    if let Err(failure) = commit_created_automation_session(
        tx,
        &session_id,
        full_access,
        &target_mode,
        || {
            let project = (!recovering).then_some(automation.project_id.as_deref()).flatten();
            crate::meta::bind_session_scope(&session_id, cwd, project)?;
            state.with_current_runtime(tx, || state.remember_bound_session_workspace(&session_id, cwd))
                .ok_or_else(|| "agent not initialized".to_string())
        },
        || {
            // Once a run's prompt ID is visible, Stop must be able to
            // withdraw that exact request until the Runtime dispatches it.
            if admission.is_none() {
                admission = Some(HostPromptAdmission::begin(&session_id, &prompt_id)?);
                record_run_session(record_id, &session_id, &prompt_id)?;
                if let Some(run) = &mut session.owned {
                    run.recorded = true;
                }
            }
            if weekly_report { Ok(()) } else { bind_dedicated_session(automation, &session_id) }
        },
        |reset_error| {
            let reason = format!(
                "自动化会话创建失败后无法恢复权限（{reset_error}）；为避免残留全权限会话，Agent 已安全停止，请重新启动"
            );
            if state.quarantine_runtime_if_current(tx, &reason) {
                let _ = app.emit(
                    "agent://agent-died",
                    serde_json::json!({ "reason": reason }),
                );
            }
        },
    )
    .await
    {
        if let Some(reset_error) = failure.permission_reset_error {
            tracing::error!(session_id, error = %reset_error, "automation commit cleanup quarantined Runtime");
        }
        // commit_created_automation_session already reset and cancelled it.
        state.with_current_runtime(tx, || {
            if let Some(run) = session.owned.take() {
                run.revoke();
            }
            state.forget_session_workspace(&session_id);
        });
        return Err(failure.error);
    }
    let admission = admission.ok_or("定时任务的回合尚未准备好")?;
    let mut update = run_update_event(
        automation,
        record_id,
        cwd,
        RunUpdate::SessionCreated(&session_id, resolved_model_id, &prompt_id),
    );
    if recovering {
        update.project_id = crate::projects::session_project_id(&session_id)
            .ok()
            .flatten();
    }
    state
        .with_current_runtime(tx, || {
            emit_automation_update(app, update);
            if full_access {
                full_access_sessions()
                    .lock()
                    .unwrap()
                    .insert(session_id.clone());
            }
        })
        .ok_or("agent not initialized")?;
    drop(permission_guard);
    if let (false, Some(expert_id), Some(expert_name)) = (
        weekly_report,
        &automation.expert_id,
        &automation.expert_name,
    ) {
        let _ = crate::meta::set_expert(
            &session_id,
            crate::meta::ExpertBinding {
                expert_id: expert_id.clone(),
                expert_name: expert_name.clone(),
                source: "automation".into(),
                avatar_local: None,
            },
        );
    }
    let completion = crate::harness::agent_runtime::prompt_for_automation(
        tx,
        &admission,
        &session_id,
        &prompt_id,
        prompt,
        prompt_options(automation, recovering),
    )
    .await
    .map_err(|error| error.to_string())?;
    Ok((session_id, completion))
}

fn prompt_options(
    automation: &Automation,
    recovering: bool,
) -> crate::harness::agent_runtime::AutomationPromptOptions {
    crate::harness::agent_runtime::AutomationPromptOptions {
        checkpoint: automation.recover_after_interruption,
        recovering,
        // Normal execution validates the local project in automation_context.
        // A checkpoint keeps the original dispatch snapshot, not today's plan.
        local_project: automation.project_id.is_some(),
        project_report: automation.is_project_weekly_report(),
        document_report: automation
            .template
            .as_ref()
            .is_some_and(|b| b.source == "folders"),
        lookup: automation
            .template
            .as_ref()
            .and_then(|b| match b.source.as_str() {
                "web" => Some("web".into()),
                "connector" => automation
                    .connector_ids
                    .first()
                    .map(|name| format!("mcp:{name}")),
                _ => None,
            }),
    }
}

#[derive(Debug, Default)]
struct AutomationExecutionContext {
    project_prompt: Option<String>,
    expert_prompt: Option<String>,
    skills: Vec<(String, String, String)>,
    connectors: Vec<String>,
}

fn require_automated_skill_capability(
    capability: Option<
        &echo_agent_tools::implementations::skills::capability::SkillCapabilityReport,
    >,
    skill_name: &str,
) -> Result<(), String> {
    use echo_agent_tools::implementations::skills::capability::SkillCapabilityState;

    let capability = capability
        .ok_or_else(|| format!("所选技能未完成执行能力预检，无法启动无人值守任务：{skill_name}"))?;
    if capability.state.can_run_automated() {
        return Ok(());
    }
    let reason = match capability.state {
        SkillCapabilityState::MissingDependencies => "缺少运行依赖",
        SkillCapabilityState::ConfigurationRequired => "尚未完成账号连接或系统授权",
        SkillCapabilityState::Invalid => "执行能力清单无效",
        SkillCapabilityState::InstructionOnly | SkillCapabilityState::Ready => {
            unreachable!("runnable capability state passed the fail-closed guard")
        }
    };
    Err(format!(
        "所选技能{reason}，无法启动无人值守任务：{skill_name}"
    ))
}

#[derive(Debug, PartialEq)]
enum ExpertIdentity<'a> {
    Builtin(&'a str),
    Local { name: &'a str, path: &'a str },
}

fn selected_expert_identity(automation: &Automation) -> Result<Option<ExpertIdentity<'_>>, String> {
    let name = automation
        .expert_name
        .as_deref()
        .or(automation.expert_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let path = automation
        .expert_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (automation.builtin_expert_id.as_deref(), name, path) {
        (Some(id), _, None) if !id.is_empty() => Ok(Some(ExpertIdentity::Builtin(id))),
        (None, None, None) => Ok(None),
        (None, Some(name), Some(path)) => Ok(Some(ExpertIdentity::Local { name, path })),
        _ => Err(
            "专家引用缺少稳定定义路径或名称，请打开自动化编辑器重新选择专家后保存；未派发任务"
                .into(),
        ),
    }
}

fn migrate_builtin_expert(automation: &mut Automation) -> bool {
    let Ok(Some(ExpertIdentity::Local { name, path })) = selected_expert_identity(automation)
    else {
        return false;
    };
    let Some(expert) = crate::desktop_capabilities::legacy_expert(Path::new(path), name) else {
        return false;
    };
    automation.builtin_expert_id = Some(expert.id.clone());
    automation.expert_path = None;
    true
}

fn resolve_selected_expert_prompt(
    automation: &Automation,
    cwd: &Path,
) -> Result<Option<String>, String> {
    use echo_agent_tools::util::desktop_capabilities as catalog;
    let builtin_path;
    let (name, path) = match selected_expert_identity(automation)? {
        None => return Ok(None),
        Some(ExpertIdentity::Builtin(id)) => {
            let expert = catalog::experts()
                .iter()
                .find(|expert| expert.id == id)
                .ok_or("所选内置专家已不可用，请打开自动化编辑器重新选择")?;
            let root = catalog::root().ok_or("内置专家目录未加载")?;
            builtin_path = root.join(&expert.path);
            (expert.name.as_str(), builtin_path.as_path())
        }
        Some(ExpertIdentity::Local { name, path }) => (name, Path::new(path)),
    };
    crate::agents_store::require_runtime_identity(name, path, cwd)
        .map_err(|error| error.replace("请在团队中", "请在自动化编辑器中"))?;
    // Capture the selected file directly. A same-named definition in another
    // scope must not replace the definition the user selected in automation.
    let definition = echo_agent_core::AgentDefinition::from_file(path)
        .map_err(|_| format!("所选专家已不可用：{name}，请重新选择"))?;
    definition
        .prompt_body
        .filter(|body| !body.trim().is_empty())
        .map(Some)
        .ok_or_else(|| format!("所选专家没有有效角色定义：{name}，请重新选择"))
}
/// References come from either the automation name picker or the project's
/// catalogued skill path. Always read the catalog's path, never a caller path.
fn automation_skill_matches(reference: &str, name: &str, path: Option<&str>) -> bool {
    if reference == name || path == Some(reference) {
        return true;
    }
    let Some(path) = path else { return false };
    if !Path::new(reference).is_absolute() {
        return false;
    }
    match (
        Path::new(reference).canonicalize(),
        Path::new(path).canonicalize(),
    ) {
        (Ok(selected), Ok(catalogued)) => selected == catalogued,
        _ => false,
    }
}

async fn resolve_execution_context(
    tx: &echo_agent_acp::AcpAgentTx,
    automation: &Automation,
    cwd: &Path,
    record_id: &str,
) -> Result<AutomationExecutionContext, String> {
    if let (true, Some(project_id)) = (
        automation.is_project_weekly_report(),
        automation.project_id.as_deref(),
    ) {
        let records = read_records()?.records;
        let record = records
            .iter()
            .find(|record| record.id == record_id)
            .ok_or("周报运行记录不存在")?;
        let through = chrono::DateTime::parse_from_rfc3339(&record.started_at)
            .map_err(|_| "周报运行日期无效")?
            .with_timezone(&Local);
        let report_sessions = records
            .iter()
            .filter(|record| is_weekly_report_record(record))
            .filter_map(|record| record.session_id.as_deref())
            .collect();
        return Ok(AutomationExecutionContext {
            project_prompt: Some(crate::projects::weekly_report_context(
                project_id,
                through,
                &report_sessions,
            )?),
            ..Default::default()
        });
    }
    let mut context = AutomationExecutionContext {
        project_prompt: automation
            .project_id
            .as_deref()
            .map(crate::projects::automation_context)
            .transpose()?,
        expert_prompt: resolve_selected_expert_prompt(automation, cwd)?,
        ..Default::default()
    };
    if !automation.skills.is_empty() {
        let catalog = crate::harness::skills::skills_list_with_tx(
            tx,
            Some(cwd.to_string_lossy().into_owned()),
        )
        .await?;
        for selected in &automation.skills {
            let skill = catalog
                .iter()
                .find(|skill| {
                    automation_skill_matches(selected, &skill.name, skill.path.as_deref())
                })
                .ok_or_else(|| format!("所选技能不存在：{selected}"))?;
            if !skill.enabled {
                return Err(format!("所选技能未启用：{selected}"));
            }
            require_automated_skill_capability(skill.capability.as_ref(), selected)?;
            let configured_path = skill
                .path
                .as_deref()
                .ok_or_else(|| format!("所选技能缺少本地指令路径：{selected}"))?;
            let mut skill_path = PathBuf::from(configured_path);
            if skill_path.is_dir() {
                skill_path = skill_path.join("SKILL.md");
            }
            let raw = read_bounded_string(&skill_path, MAX_AUTOMATION_SKILL_BYTES)?
                .ok_or_else(|| format!("所选技能的指令文件不存在：{selected}"))?;
            let body = crate::agents_store::markdown_body(&raw);
            if body.is_empty() {
                return Err(format!("所选技能没有可执行指令：{selected}"));
            }
            let body =
                echo_agent_tools::implementations::skills::capability::append_runtime_contract(
                    body,
                    &skill_path,
                )
                .map_err(|error| format!("所选技能的执行能力清单无效：{selected}：{error}"))?;
            context.skills.push((
                selected.clone(),
                skill_path.to_string_lossy().into_owned(),
                body,
            ));
        }
    }

    if !automation.connector_ids.is_empty() {
        let connectors =
            crate::mcp::mcp_list_with_tx_cache(tx, None, automation.template.is_none()).await?;
        for selected in &automation.connector_ids {
            let connector = connectors
                .iter()
                .find(|connector| connector.name == *selected)
                .ok_or_else(|| format!("所选连接器未配置：{selected}"))?;
            if !connector.enabled {
                return Err(format!("所选连接器未启用：{selected}"));
            }
            if automation.template.is_some()
                && (connector.auth_required || connector.setup_required)
            {
                return Err(format!("请重新授权并配置连接器：{selected}"));
            }
            context.connectors.push(connector.name.clone());
        }
    }

    Ok(context)
}

fn is_weekly_report_record(record: &AutomationRunRecord) -> bool {
    record
        .execution_config
        .as_ref()
        .is_some_and(|summary| summary.project_weekly_report)
        || record
            .automation_snapshot
            .as_ref()
            .is_some_and(Automation::is_project_weekly_report)
}

fn automation_prompt(automation: &Automation, resolved: &AutomationExecutionContext) -> String {
    let mut context = Vec::new();
    if let Some(project) = &resolved.project_prompt {
        context.push(project.clone());
    }
    if let Some(expert_prompt) = &resolved.expert_prompt {
        let expert_name = automation.expert_name.as_deref().unwrap_or("所选专家");
        context.push(format!(
            "<automation-expert name=\"{expert_name}\">\n{expert_prompt}\n</automation-expert>\n必须严格按照以上专家角色定义执行。"
        ));
    }
    for (name, path, body) in &resolved.skills {
        context.push(format!(
            "<automation-skill name=\"{name}\" path=\"{path}\">\n{body}\n</automation-skill>\n这是用户明确选择的技能，必须遵循其中的执行流程。"
        ));
    }
    if !resolved.connectors.is_empty() {
        context.push(format!(
            "以下 MCP 连接器已经过运行前检查并处于启用状态；需要外部能力时优先使用：{}。",
            resolved.connectors.join("、")
        ));
    }
    if context.is_empty() {
        automation.prompt.clone()
    } else {
        format!(
            "[自动化执行上下文]\n{}\n\n[自动化任务]\n{}",
            context.join("\n"),
            automation.prompt
        )
    }
}

#[tauri::command]
pub fn automation_records_archive(id: String, archived: bool) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let _guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    let record = records
        .records
        .iter_mut()
        .find(|record| record.id == id)
        .ok_or_else(|| format!("automation record {id} not found"))?;
    if matches!(record.status.as_str(), "queued" | "running") || record_needs_cleanup(record) {
        return Err("运行中的记录不能归档".into());
    }
    if archived
        && pending_terminal(&id)?
            .as_ref()
            .is_some_and(waiting_for_publication_review)
    {
        return Err("请先处理本次运行的发布审批".into());
    }
    record.archived = archived;
    write_records(&mut records)
}

#[tauri::command]
pub fn automation_records_delete(id: String) -> Result<(), String> {
    crate::harness::policy::require_feature("automations")?;
    let _guard = record_access().lock().unwrap();
    let mut records = read_records()?;
    let record = records
        .records
        .iter()
        .find(|record| record.id == id)
        .ok_or_else(|| format!("automation record {id} not found"))?;
    if matches!(record.status.as_str(), "queued" | "running") || record_needs_cleanup(record) {
        return Err("运行中的记录不能删除".into());
    }
    if pending_terminal(&id)?.is_some() {
        return Err("请先处理本次运行的发布状态".into());
    }
    records.records.retain(|r| r.id != id);
    write_records(&mut records)
}

// ---------- background scheduler ----------

#[derive(Debug)]
struct AutomationDispatch {
    automation: Automation,
    cwd: PathBuf,
    record_id: String,
}

#[derive(Debug)]
struct RejectedAutomationDispatch {
    record_id: String,
    error: String,
}

fn finish_rejected_dispatches(app: &AppHandle, rejected: Vec<RejectedAutomationDispatch>) {
    for rejected in rejected {
        if record_run_finished(&rejected.record_id, false, None, Some(&rejected.error)) {
            publish_pending_completion(app, &rejected.record_id);
        }
    }
}

fn advance_recovered_occurrence(
    automation: &mut Automation,
    scheduled_for: &str,
    started_at: &str,
    now: &DateTime<Local>,
) -> bool {
    if automation.next_run_at.as_deref() != Some(scheduled_for) {
        return false;
    }
    automation.last_run_at = Some(started_at.to_string());
    if automation.schedule_type == "once" {
        automation.status = "PAUSED".into();
        automation.next_run_at = None;
    } else {
        automation.next_run_at = compute_next_run(automation, *now);
        if automation.next_run_at.is_none()
            && automation
                .valid_until_date
                .as_deref()
                .and_then(parse_date)
                .is_some_and(|until| until < now.date_naive())
        {
            automation.status = "PAUSED".into();
        }
    }
    true
}

/// Recreate dispatches that were durably queued before an application crash.
/// For a crash between writing the queue row and advancing the schedule, also
/// reconcile that exact occurrence so it cannot be fired twice.
fn recover_queued_dispatches(
    tx: &echo_agent_acp::AcpAgentTx,
    default_cwd: &Path,
    filesystem: &crate::shell_fs::FilesystemAccess,
) -> Result<(Vec<AutomationDispatch>, Vec<RejectedAutomationDispatch>), String> {
    let _record_guard = record_access().lock().unwrap();
    let _store_guard = store_access().lock().unwrap();
    let mut records = read_records()?;
    let mut store = read_store()?;
    settle_paused_runs(&mut store, &mut records)?;
    let now = now_local();
    let mut store_changed = false;
    let mut dispatches = Vec::new();
    let mut rejected = Vec::new();
    let pending = pending_terminals().lock().unwrap();

    for record in records.records.iter().filter(|record| {
        record.status == "queued"
            && !pending.contains_key(&record.id)
            && !ManualRun::active(&record.id, tx)
    }) {
        if let Some(error) = &record.error {
            rejected.push(RejectedAutomationDispatch {
                record_id: record.id.clone(),
                error: error.clone(),
            });
            continue;
        }
        let Some(automation) = store
            .automations
            .iter_mut()
            .find(|automation| automation.id == record.automation_id)
        else {
            rejected.push(RejectedAutomationDispatch {
                record_id: record.id.clone(),
                error: "自动化任务已删除，无法恢复未完成的运行".into(),
            });
            continue;
        };

        if let Some(scheduled_for) = record.scheduled_for.as_deref() {
            store_changed |=
                advance_recovered_occurrence(automation, scheduled_for, &record.started_at, &now);
        }
        let claimed_cwd = record
            .cwd
            .as_deref()
            .map(PathBuf::from)
            .or_else(|| first_cwd(automation).map(PathBuf::from))
            .unwrap_or_else(|| default_cwd.to_path_buf());
        let snapshot = record.automation_snapshot.as_ref().unwrap_or(automation);
        let cwd = match require_bound_automation_cwd(filesystem, snapshot, &claimed_cwd) {
            Ok(cwd) => cwd,
            Err(error) => {
                rejected.push(RejectedAutomationDispatch {
                    record_id: record.id.clone(),
                    error: format!("恢复任务的工作区未授权：{error}"),
                });
                continue;
            }
        };
        dispatches.push(AutomationDispatch {
            automation: record
                .automation_snapshot
                .clone()
                .unwrap_or_else(|| automation.clone()),
            cwd,
            record_id: record.id.clone(),
        });
    }
    drop(pending);

    if store_changed {
        if let Err(error) = write_store(&store) {
            rejected.extend(
                dispatches
                    .drain(..)
                    .map(|dispatch| RejectedAutomationDispatch {
                        record_id: dispatch.record_id,
                        error: format!("恢复自动化调度状态失败：{error}"),
                    }),
            );
        }
    }
    Ok((dispatches, rejected))
}

/// Scheduler tick. Fires any automation whose `next_run_at` has passed.
pub async fn scheduler_tick(app: &AppHandle, tx: &echo_agent_acp::AcpAgentTx, default_cwd: &Path) {
    let state = app.state::<HarnessState>();
    if let Err(error) = crate::harness::commands::ensure_runtime_ready(app, &state, None).await {
        tracing::debug!(%error, "automation scheduler paused while Agent Runtime is not ready");
        return;
    }
    let now = now_local();
    let (dispatches, rejected_dispatches, active_state_changed, has_active) = {
        // Always acquire records before the automation store. Keeping one lock
        // order prevents a completion and a scheduler tick from deadlocking.
        let _record_guard = record_access().lock().unwrap();
        let mut records = match read_records() {
            Ok(records) => records,
            Err(error) => {
                tracing::error!(%error, "automation scheduler could not read run records");
                return;
            }
        };
        let blocked = scheduled_runs_in_flight(&records);
        let _store_guard = store_access().lock().unwrap();
        let (mut store, repaired) = match read_store_with_repairs() {
            Ok(store) => store,
            Err(error) => {
                tracing::error!(%error, "automation scheduler could not read schedules");
                return;
            }
        };
        let had_active = store
            .automations
            .iter()
            .any(|automation| automation.status == "ACTIVE");
        let (claimed, changed) = claim_due_unblocked(&mut store, now, &blocked);
        let had_claims = !claimed.is_empty();
        let started = now.to_rfc3339();
        let mut dispatches = Vec::with_capacity(claimed.len());
        let mut rejected_dispatches = Vec::new();
        for claim in claimed {
            let claimed_cwd = first_cwd(&claim.automation)
                .map(PathBuf::from)
                .unwrap_or_else(|| default_cwd.to_path_buf());
            let record_id = append_run_started(
                &mut records,
                &claim.automation,
                &started,
                &claimed_cwd,
                Some(&claim.scheduled_for),
                claim.automation.model_id.as_deref(),
            );
            let cwd = match require_bound_automation_cwd(
                &app.state::<crate::shell_fs::FilesystemAccess>(),
                &claim.automation,
                &claimed_cwd,
            ) {
                Ok(cwd) => cwd,
                Err(error) => {
                    rejected_dispatches.push(RejectedAutomationDispatch {
                        record_id,
                        error: format!("自动化工作区未授权：{error}"),
                    });
                    continue;
                }
            };
            dispatches.push(AutomationDispatch {
                automation: claim.automation,
                cwd,
                record_id,
            });
        }
        let has_active = store
            .automations
            .iter()
            .any(|automation| automation.status == "ACTIVE");
        if had_claims {
            if let Err(error) = write_records(&mut records) {
                tracing::error!(%error, "failed to persist queued automation runs");
                return;
            }
        }
        // Idle polls and reads do not need to replace and fsync the store.
        let persisted = if repaired || changed {
            write_store(&store)
        } else {
            Ok(())
        };
        if let Err(error) = persisted {
            tracing::error!(%error, "failed to persist automation schedule claim");
            rejected_dispatches.extend(dispatches.into_iter().map(|dispatch| {
                RejectedAutomationDispatch {
                    record_id: dispatch.record_id,
                    error: format!("保存下次调度时间失败：{error}"),
                }
            }));
            drop(_store_guard);
            drop(_record_guard);
            finish_rejected_dispatches(app, rejected_dispatches);
            return;
        }
        (
            dispatches,
            rejected_dispatches,
            had_active != has_active,
            has_active,
        )
    };
    if active_state_changed {
        sync_autostart_enabled(app, has_active);
    }
    // Pre-dispatch failures are just as user-visible as execution failures.
    // Emit only after releasing the persistence locks: notification delivery
    // can await network IO (for example WeChat push) and must not stall the
    // scheduler's durable state.
    finish_rejected_dispatches(app, rejected_dispatches);
    for dispatch in dispatches {
        emit_run_update(
            app,
            &dispatch.automation,
            &dispatch.record_id,
            &dispatch.cwd,
            RunUpdate::Queued,
        );
        tauri::async_runtime::spawn(execute_automation_run(
            app.clone(),
            tx.clone(),
            dispatch.automation,
            dispatch.cwd,
            dispatch.record_id,
        ));
    }
}

/// Start a scheduler bound to one runtime. The caller owns and replaces the
/// returned handle when the runtime restarts.
pub fn start_scheduler(
    app: AppHandle,
    tx: echo_agent_acp::AcpAgentTx,
    default_cwd: PathBuf,
) -> tauri::async_runtime::JoinHandle<()> {
    retry_terminal_completions(&app);
    recover_interrupted_cleanups();
    tauri::async_runtime::spawn(async move {
        // Only retry the unfinished startup stage. Normal scheduling begins
        // after the durable queue has been handed off exactly once.
        while runtime_channel_is_current(&app, &tx) {
            let recovered = match interrupted_run_candidates(&tx) {
                Ok(candidates) => recover_interrupted_runs(&app, &tx, candidates).await,
                Err(error) => Err(error),
            };
            let Err(error) = recovered else { break };
            tracing::error!(%error, "retrying interrupted automation recovery");
            tokio::time::sleep(AUTOMATION_SCHEDULER_POLL_INTERVAL).await;
            retry_terminal_completions(&app);
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        loop {
            if !runtime_channel_is_current(&app, &tx) {
                return;
            }
            let filesystem = app.state::<crate::shell_fs::FilesystemAccess>();
            match recover_queued_dispatches(&tx, &default_cwd, &filesystem) {
                Ok((dispatches, rejected)) => {
                    if !runtime_channel_is_current(&app, &tx) {
                        return;
                    }
                    finish_rejected_dispatches(&app, rejected);
                    for dispatch in dispatches {
                        tauri::async_runtime::spawn(execute_automation_run(
                            app.clone(),
                            tx.clone(),
                            dispatch.automation,
                            dispatch.cwd,
                            dispatch.record_id,
                        ));
                    }
                    break;
                }
                Err(error) => {
                    tracing::error!(%error, "retrying queued automation recovery");
                    tokio::time::sleep(AUTOMATION_SCHEDULER_POLL_INTERVAL).await;
                    retry_terminal_completions(&app);
                }
            }
        }
        let mut interval = tokio::time::interval(AUTOMATION_SCHEDULER_POLL_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if !runtime_channel_is_current(&app, &tx) {
                return;
            }
            retry_terminal_completions(&app);
            scheduler_tick(&app, &tx, &default_cwd).await;
        }
    })
}

// ---------- unit tests ----------

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    /// Use the real file stores and permission registries in an isolated
    /// process. Never point a concurrently running test at a different home.
    fn isolated_scheduler_home() -> Option<PathBuf> {
        const MARKER: &str = "ECHO_TEST_SCHEDULER_HOME";
        const PREFIX: &str = "echo-scheduler-test-";
        if let Some(path) = std::env::var_os(MARKER).map(PathBuf::from) {
            assert_eq!(crate::paths::echo_agent_home_dir(), path);
            assert!(path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(PREFIX));
            return Some(path);
        }
        let home = tempfile::Builder::new().prefix(PREFIX).tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env(MARKER, home.path())
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("ECHO_AGENT_HOME", home.path())
            .env("ECHO_AGENT_REVIEW_ISOLATED", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        None
    }

    #[tokio::test]
    async fn viewing_a_dedicated_session_never_grants_its_interactive_mode_to_a_run() {
        use crate::harness::{commands::attach_recovered_session, permission_config};
        use echo_agent_acp::AcpAgentMessage;

        let Some(home) = isolated_scheduler_home() else {
            return;
        };
        let sid = "scheduled-history";
        let state = HarnessState::default();
        let (client, mut agent) = echo_agent_acp::acp_channels();
        *state.tx.lock().unwrap() = Some(client.tx.clone());
        crate::meta::bind_session_workspace(sid, &home).unwrap();
        crate::meta::save_permission_choice(Some(sid), "always-approve", 0).unwrap();
        let mut records = RunRecordStore::default();
        let plan = Automation {
            permission_mode: "default".into(),
            new_session_each_run: false,
            dedicated_session_id: Some(sid.into()),
            ..test_automation()
        };
        let run = append_run_started(
            &mut records,
            &plan,
            "start",
            &home,
            Some("due"),
            Some("model"),
        );
        write_records(&mut records).unwrap();
        let resident_id = uuid::Uuid::now_v7();
        for (phase, expected) in [
            ("cold", "always-approve"),
            ("resident", "always-approve"),
            ("start-during-load", "ask"),
            ("running", "ask"),
            ("finished-before-ack", "ask"),
            ("full", "always-approve"),
            ("revoked-before-ack", "always-approve"),
            ("revoked-during-load", "ask"),
            ("cleanup", "ask"),
            ("finished", "always-approve"),
            ("managed", "ask"),
            ("managed-default-auto", "auto"),
            ("managed-default-full", "always-approve"),
        ] {
            if matches!(
                phase,
                "full" | "managed" | "cleanup" | "revoked-during-load"
            ) {
                full_access_sessions().lock().unwrap().insert(sid.into());
            }
            if phase == "managed" {
                record_run_session(&run, sid, "new-prompt").unwrap();
                std::fs::write(
                    home.join("echoagent-policy.json"),
                    r#"{"rules":[{"type":"permission-mode","value":"ask"}]}"#,
                )
                .unwrap();
                assert_eq!(
                    crate::harness::policy::locked_permission_mode().as_deref(),
                    Some("ask")
                );
                assert!(permission_config::ensure_always_approve_available().is_err());
            }
            if phase.starts_with("managed-default-") {
                full_access_sessions().lock().unwrap().remove(sid);
                std::fs::write(
                    home.join("echoagent-policy.json"),
                    serde_json::json!({"rules":[{"type":"permission-mode","value":expected}]})
                        .to_string(),
                )
                .unwrap();
                assert!(has_active_run_for_session(sid));
                assert_eq!(permission_config::permission_mode_for_session(), expected);
            }
            let admitted = std::cell::Cell::new(false);
            let attach = attach_recovered_session(
                &state,
                sid,
                &home,
                Some("cursor"),
                Some(resident_id),
                || admitted.set(true),
            );
            let respond = async {
                let AcpAgentMessage::LoadSession(request) = agent.rx.recv().await.unwrap() else {
                    panic!("expected session load")
                };
                let flags = request.request.meta.unwrap();
                assert_eq!(flags["yoloMode"], false, "{phase}");
                assert_eq!(flags["autoMode"], false, "{phase}");
                assert_eq!(
                    flags.contains_key("echo.agent/desktopResidentSessionId"),
                    phase != "cold"
                );
                if phase == "start-during-load" {
                    mark_record_running(&run, "model").unwrap();
                    record_run_session(&run, sid, "prompt").unwrap();
                }
                if phase == "revoked-during-load" {
                    let reset = restore_launch_permissions(&state, &client.tx, sid, true);
                    let ack = async {
                        let AcpAgentMessage::ExtNotification(reset) =
                            agent.rx.recv().await.unwrap()
                        else {
                            panic!("expected grant reset")
                        };
                        assert!(!is_full_access_session(sid));
                        let data: serde_json::Value =
                            serde_json::from_str(reset.request.params.get()).unwrap();
                        assert_eq!(data["permission_mode"], "ask");
                        reset.response_tx.send(Ok(())).unwrap();
                    };
                    tokio::join!(reset, ack).0.unwrap();
                }
                request
                    .response_tx
                    .send(Ok(agent_client_protocol::LoadSessionResponse::new()))
                    .unwrap();
                let AcpAgentMessage::ExtNotification(request) = agent.rx.recv().await.unwrap()
                else {
                    panic!("expected permission sync")
                };
                let data: serde_json::Value =
                    serde_json::from_str(request.request.params.get()).unwrap();
                assert_eq!(data["permission_mode"], expected, "{phase}");
                assert_eq!(data["yolo_mode"], expected == "always-approve", "{phase}");
                assert_eq!(data["auto_mode"], expected == "auto", "{phase}");
                assert_eq!(
                    data["promptOnAutoDeny"],
                    !has_active_run_for_session(sid) && !is_full_access_session(sid)
                );
                if phase == "cold" {
                    assert!(state.session_workspace(sid).is_err());
                }
                if phase == "finished-before-ack" {
                    active_run_prompts().lock().unwrap().clear();
                }
                if phase == "revoked-before-ack" {
                    full_access_sessions().lock().unwrap().remove(sid);
                }
                request.response_tx.send(Ok(())).unwrap();
            };
            let (attached, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                tokio::join!(attach, respond)
            })
            .await
            .unwrap();
            if phase == "revoked-before-ack" {
                assert!(attached.err().unwrap().contains("临时授权已结束"));
                assert!(!admitted.get());
                continue;
            }
            attached.unwrap();
            assert!(admitted.get());
            assert_eq!(state.session_workspace(sid).unwrap(), home);
            if phase == "finished-before-ack" {
                assert!(
                    permission_config::desktop_turn_permission_mode(sid)
                        .unwrap()
                        .yolo
                );
                active_run_prompts()
                    .lock()
                    .unwrap()
                    .insert((sid.into(), "prompt".into()), run.clone());
            }
            if phase == "revoked-during-load" {
                active_run_prompts().lock().unwrap().clear();
            }
            if phase == "cleanup" {
                full_access_sessions().lock().unwrap().remove(sid);
            }
        }
        assert_eq!(
            crate::meta::permission_snapshot(Some(sid))
                .unwrap()
                .0
                .as_deref(),
            Some("always-approve")
        );
    }

    #[test]
    fn explicit_pause_survives_interruption_before_queue_write_and_immediate_resume() {
        let Some(home) = isolated_scheduler_home() else {
            return;
        };
        let filesystem = crate::shell_fs::FilesystemAccess::default();
        let cwd = filesystem
            .authorize_workspace(&home.to_string_lossy())
            .unwrap();
        let (client, _actor) = echo_agent_acp::acp_channels();
        let now = now_local();
        let due = now.to_rfc3339();
        let daily = Automation {
            id: "daily".into(),
            name: "daily".into(),
            prompt: "daily".into(),
            permission_mode: "default".into(),
            next_run_at: Some(due.clone()),
            ..test_automation()
        };
        let once = Automation {
            id: "once".into(),
            schedule_type: "once".into(),
            ..daily.clone()
        };
        let mut store = AutomationStore {
            automations: vec![daily.clone(), once],
            ..Default::default()
        };
        let (claims, _) = claim_due_unblocked(&mut store, now, &HashSet::new());
        assert_eq!(claims.len(), 2);
        assert_eq!(store.automations[1].status, "PAUSED");
        let mut records = RunRecordStore::default();
        for claim in claims {
            append_run_started(
                &mut records,
                &claim.automation,
                &due,
                &cwd,
                Some(&claim.scheduled_for),
                None,
            );
        }
        let revoked = records.records[0].id.clone();
        let once = records.records[1].id.clone();
        let manual = append_run_started(&mut records, &daily, &due, &cwd, None, None);
        append_run_started(&mut records, &daily, &due, &cwd, Some("earlier"), None);
        records.records[3].status = "running".into();
        write_records(&mut records).unwrap();
        persist_status_change(&mut store, &records, "daily", "PAUSED").unwrap();

        // Reopen the exact on-disk state between the two writes. Only the
        // explicit pause should revoke a queued occurrence.
        assert_eq!(read_records().unwrap().records[0].status, "queued");
        assert_eq!(
            read_store().unwrap().paused_run_ids,
            HashSet::from([revoked.clone()])
        );
        let (dispatches, rejected) =
            recover_queued_dispatches(&client.tx, &cwd, &filesystem).unwrap();
        assert!(rejected.is_empty());
        assert_eq!(
            dispatches
                .into_iter()
                .map(|d| d.record_id)
                .collect::<HashSet<_>>(),
            HashSet::from([once, manual])
        );
        let mut records = read_records().unwrap();
        assert_eq!(records.records[0].status, "stopped");
        assert_eq!(records.records[3].status, "running");
        assert!(record_run_session(&revoked, "session", "prompt").is_err());
        let mut store = read_store().unwrap();
        assert!(store.paused_run_ids.is_empty());

        // A worker already holding a dispatch must also see the pause, even
        // when re-enabled before the queued row could be updated.
        persist_status_change(&mut store, &records, "daily", "ACTIVE").unwrap();
        let stale = append_run_started(&mut records, &daily, &due, &cwd, Some("old"), None);
        write_records(&mut records).unwrap();
        persist_status_change(&mut store, &records, "daily", "PAUSED").unwrap();
        persist_status_change(&mut store, &records, "daily", "ACTIVE").unwrap();
        let fresh = append_run_started(&mut records, &daily, &due, &cwd, Some("new"), None);
        write_records(&mut records).unwrap();
        assert!(mark_record_running(&stale, "model")
            .unwrap_err()
            .contains("not dispatchable"));
        assert_eq!(read_records().unwrap().records[4].status, "stopped");
        mark_record_running(&fresh, "model").unwrap();
        assert!(read_store().unwrap().paused_run_ids.is_empty());
        assert!(!std::fs::read_to_string(store_path())
            .unwrap()
            .contains("pausedRunIds"));

        // A worker waiting for a slot must recheck before probing a model,
        // even if pause/stop was interrupted before its terminal write.
        let mut records = read_records().unwrap();
        let waiting = append_run_started(&mut records, &daily, &due, &cwd, Some("waiting"), None);
        let stopped = append_run_started(&mut records, &daily, &due, &cwd, None, None);
        records.records.last_mut().unwrap().stop_requested = true;
        write_records(&mut records).unwrap();
        let mut store = read_store().unwrap();
        persist_status_change(&mut store, &records, "daily", "PAUSED").unwrap();
        for id in [&waiting, &stopped, &revoked, &fresh] {
            assert!(matches!(record_recovery(id), Ok(QueuedRun::Retired)));
        }
        assert!(matches!(
            record_recovery(&records.records[2].id),
            Ok(QueuedRun::New)
        ));
        let records = read_records().unwrap();
        for id in [waiting, stopped] {
            assert_eq!(
                records.records.iter().find(|r| r.id == id).unwrap().status,
                "stopped"
            );
        }
        assert!(read_store().unwrap().paused_run_ids.is_empty());
    }

    #[test]
    fn malformed_records_diagnose_unknown_cleanup_without_bypassing_session_checks() {
        let Some(home) = isolated_scheduler_home() else {
            return;
        };
        require_session_cleanup_complete("normal").unwrap();
        for invalid in [
            "{",
            "{}",
            "[[]]",
            r#"{"runRecords":[]}"#,
            r#"{"records":null}"#,
        ] {
            std::fs::write(records_path(), invalid).unwrap();
            for result in [
                require_session_cleanup_complete("normal"),
                require_no_pending_session_recovery("normal"),
            ] {
                let error = result.unwrap_err();
                assert!(error.contains("echoagent-automation-records.json"));
                assert!(error.contains("无法确认"));
            }
            assert_eq!(std::fs::read_to_string(records_path()).unwrap(), invalid);
        }
        std::fs::write(records_path(), r#"{"records":[]}"#).unwrap();
        require_session_cleanup_complete("normal").unwrap();
        require_no_pending_session_recovery("normal").unwrap();
        let mut records = RunRecordStore::default();
        append_run_started(&mut records, &test_automation(), "start", &home, None, None);
        let record = &mut records.records[0];
        record.session_id = Some("failed".into());
        record.cleanup = Some(AutomationRunCleanup {
            status: AutomationCleanupStatus::Failed,
            error: None,
        });
        write_records(&mut records).unwrap();
        require_session_cleanup_complete("normal").unwrap();
        assert!(require_session_cleanup_complete("failed")
            .unwrap_err()
            .contains("重试清理"));
    }

    #[test]
    fn publication_approval_survives_terminal_write_and_blocks_unapproved_attempts() {
        let (mut records, mut fact) = terminal_fixture();
        let snapshot = records.records[0].automation_snapshot.as_mut().unwrap();
        snapshot.push_to_we_chat = true;
        snapshot.review_publication = true;
        persist_terminal_transition(&mut records, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        assert!(records.records[0].automation_snapshot.is_none());
        let serialized = serde_json::to_vec(&fact).unwrap();
        let mut restored: TerminalFact = serde_json::from_slice(&serialized).unwrap();
        assert!(waiting_for_publication_review(&restored));
        assert!(!claim_external_attempt(&mut restored, true, |_| Ok(())).unwrap());
        let mut denied = restored.clone();
        denied.publication_approved = Some(false);
        assert!(!claim_external_attempt(&mut denied, true, |_| Ok(())).unwrap());
        restored.publication_approved = Some(true);
        assert!(claim_external_attempt(&mut restored, true, |_| Ok(())).unwrap());
        assert!(!claim_external_attempt(&mut restored, true, |_| Ok(())).unwrap());
    }

    #[test]
    fn recovery_reads_only_intact_non_replay_completion_for_the_recorded_prompt() {
        let receipt = |session: &str, prompt: &str, replay: bool, reason: &str| {
            serde_json::json!({
                "method": "_echo.agent/session/update",
                "params": {"sessionId": session, "_meta": {"isReplay": replay},
                "update": {"sessionUpdate":"turn_completed", "prompt_id":prompt, "stop_reason":reason}}
            })
        };
        let history = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            "x".repeat(300_000),
            receipt("other", "run", false, "cancelled"),
            receipt("session", "run", false, "end_turn"),
            receipt("session", "followup", false, "error"),
            receipt("session", "run", true, "error"),
            receipt("session", "run", false, "error")
        );
        let completion = persisted_turn_completion(history.as_bytes(), "session", "run").unwrap();
        assert_eq!(completion.stop_reason, "end_turn");
        assert!(persisted_turn_completion(history.as_bytes(), "session", "missing").is_none());
    }

    #[test]
    fn restart_requeues_only_a_never_sent_run_or_a_verified_checkpoint() {
        let (store, _) = terminal_fixture();
        let original = &store.records[0];
        let mut before_send = original.clone();
        before_send.session_id = None;
        before_send.prompt_id = None;
        let mut resumable = original.clone();
        let mut unknown = original.clone();
        let mut stopped = original.clone();
        stopped.stop_requested = true;
        assert_eq!(
            requeue_interrupted_record(&mut before_send, false)
                .unwrap()
                .status,
            "queued"
        );
        assert_eq!(
            requeue_interrupted_record(&mut resumable, true)
                .unwrap()
                .status,
            "queued"
        );
        assert_eq!(resumable.recovered_from_prompt_id, original.prompt_id);
        assert!(requeue_interrupted_record(&mut unknown, false).is_none());
        assert!(requeue_interrupted_record(&mut stopped, true).is_none());
    }

    #[test]
    fn a_recovered_summary_cannot_pass_as_original_run_success() {
        let (mut store, mut fact) = terminal_fixture();
        let record = &mut store.records[0];
        record.recovered_from_prompt_id = record.prompt_id.clone();
        let original_record = record.clone();
        let mut received_original = original_record.clone();
        assert!(finalize_from_fact(&mut received_original, &fact));
        assert_eq!(received_original.status, "success");
        assert!(received_original.recovery_summary_status.is_none());

        record.prompt_id = Some(format!("{RECOVERY_PROMPT_PREFIX}fixture"));
        fact.prompt_id = record.prompt_id.clone();
        record.automation_snapshot.as_mut().unwrap().push_to_we_chat = true;
        record
            .automation_snapshot
            .as_mut()
            .unwrap()
            .review_publication = true;
        persist_terminal_transition(&mut store, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        let record = &store.records[0];
        assert_eq!(record.status, "interrupted");
        assert_eq!(
            record.recovery_summary_status,
            Some(RecoverySummaryStatus::Completed)
        );
        assert!(record.runtime_interrupted);
        assert!(waiting_for_publication_review(&fact));
        assert_eq!(
            fact.completion.as_ref().unwrap().event.status,
            "interrupted"
        );
    }

    #[test]
    fn a_pre_dispatch_failure_persists_an_approvable_notification() {
        let (mut store, mut fact) = terminal_fixture();
        let record = &mut store.records[0];
        record.session_id = None;
        record.prompt_id = None;
        record.status = "queued".into();
        let snapshot = record.automation_snapshot.as_mut().unwrap();
        snapshot.push_to_we_chat = true;
        snapshot.review_publication = true;
        fact = TerminalFact::new(
            &fact.record_id,
            None,
            None,
            false,
            Some("automatic workspace denied"),
            false,
        );
        persist_terminal_transition(&mut store, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        assert_eq!(store.records[0].status, "failed");
        assert!(waiting_for_publication_review(&fact));
        assert!(!claim_external_attempt(&mut fact, true, |_| Ok(())).unwrap());
    }

    #[test]
    fn configuration_edits_keep_live_scheduler_status_model_and_session() {
        for case in ["paused", "resumed", "removed", "reset"] {
            let mut current = test_automation();
            current.id = "task".into();
            current.name = "old name".into();
            current.edit_revision = 7;
            current.next_run_at = Some("2026-07-06T09:00:00+08:00".into());
            current.context_generation = 5;
            current.dedicated_session_id = Some("chain".into());
            match case {
                "paused" => {
                    current.status = "PAUSED".into();
                    current.next_run_at = None;
                }
                "resumed" => current.status = "ACTIVE".into(),
                "removed" => current.model_id = Some("echoagent-ojlab/Echo Reed".into()),
                _ => {
                    current.context_generation += 1;
                    current.dedicated_session_id = None;
                }
            }
            let mut store = AutomationStore {
                automations: vec![current],
                ..AutomationStore::default()
            };
            assert_eq!(
                pause_automations_with_removed_models(&mut store),
                case == "removed"
            );
            let current = store.automations[0].clone();
            let edit =
                serde_json::json!({"id":"task","expectedRevision":7,"changes":{"name":"new name"}});
            let mut draft = prepare_automation_save(&store, edit.clone()).unwrap();
            draft.next_run_at = Some("2099-01-01T09:00:00+08:00".into());
            let saved = save_automation_in_store(&mut store, draft, false).unwrap();
            assert_eq!(saved.status, current.status, "{case}");
            assert_eq!(saved.next_run_at, current.next_run_at, "{case}");
            assert_eq!(saved.model_id, current.model_id, "{case}");
            assert_eq!(
                saved.context_generation, current.context_generation,
                "{case}"
            );
            assert_eq!(
                saved.dedicated_session_id, current.dedicated_session_id,
                "{case}"
            );
            assert_eq!(saved.edit_revision, 8);
            assert_eq!(saved.name, "new name");
            assert!(prepare_automation_save(&store, edit)
                .unwrap_err()
                .contains("其他位置修改"));
            for field in [
                "nextRunAt",
                "status",
                "contextGeneration",
                "dedicatedSessionId",
                "editRevision",
            ] {
                let invalid =
                    serde_json::json!({"id":"task","expectedRevision":8,"changes":{(field):null}});
                assert!(prepare_automation_save(&store, invalid).is_err());
            }
            assert!(
                prepare_automation_save(&store, serde_json::to_value(current).unwrap()).is_err()
            );
        }
    }

    #[test]
    fn edits_cannot_recreate_deleted_tasks_or_rewind_scheduler_metadata() {
        let mut store = AutomationStore::default();
        let mut created = test_automation();
        created.id = "owned-task".into();
        created.created_at = "2026-10-17T08:00:00+08:00".into();
        save_automation_in_store(&mut store, created.clone(), true).unwrap();
        let mut draft = created;
        store.automations[0].last_run_at = Some("2026-10-17T09:00:00+08:00".into());
        draft.name = "edited name".into();
        draft.created_at.clear();
        let saved = save_automation_in_store(&mut store, draft.clone(), false).unwrap();
        assert_eq!(saved.name, "edited name");
        assert_eq!(saved.created_at, "2026-10-17T08:00:00+08:00");
        assert_eq!(
            saved.last_run_at.as_deref(),
            Some("2026-10-17T09:00:00+08:00")
        );
        // A delete after the frontend snapshot was read is still authoritative.
        store.automations.clear();
        assert!(save_automation_in_store(&mut store, draft, false)
            .unwrap_err()
            .contains("已被移除"));
        assert!(store.automations.is_empty());
    }

    #[test]
    fn explicit_validation_modes_never_write_the_system_login_item() {
        use std::cell::Cell;
        let writes = Cell::new(0);
        for (review, packaged) in [(Some("1"), None), (None, Some("1")), (Some("1"), Some("1"))] {
            for enabled in [false, true] {
                let result = with_autostart_write_permission(review, packaged, || {
                    writes.set(writes.get() + 1);
                    enabled
                });
                assert!(result.is_none());
            }
        }
        assert_eq!(writes.get(), 0);
    }

    #[test]
    fn ordinary_profiles_keep_the_existing_autostart_behavior() {
        for (review, packaged) in [(None, None), (Some("0"), None), (None, Some("0"))] {
            for enabled in [false, true] {
                assert_eq!(
                    with_autostart_write_permission(review, packaged, || enabled),
                    Some(enabled)
                );
            }
        }
    }

    /// Helper: build a local DateTime from components.
    fn local(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Local> {
        Local
            .with_ymd_and_hms(y, mo, d, h, mi, 0)
            .single()
            .expect("valid local datetime")
    }

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn daily_schedule_uses_calendar_days_across_dst() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "automations::tests::dst_calendar_child",
                "--nocapture",
            ])
            .env("TZ", "America/New_York")
            .env("ECHO_DST_REVIEW_CHILD", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("running 1 test"));
    }

    #[cfg(unix)]
    #[test]
    fn dst_calendar_child() {
        if std::env::var("ECHO_DST_REVIEW_CHILD").as_deref() != Ok("1") {
            return;
        }
        let sched = AutomationSchedule {
            freq: ScheduleFreq::DAILY,
            byhour: 9,
            ..Default::default()
        };
        // Adding 24 hours to 23:30 on the eve of a 23-hour day reaches
        // Monday. Calendar-day scheduling must still find Sunday at 09:00.
        let from = local(2026, 3, 7, 23, 30);
        assert_eq!(
            recurring_next(&sched, &from, from),
            Some(local(2026, 3, 8, 9, 0))
        );
        let from = local(2026, 10, 31, 23, 30);
        assert_eq!(
            recurring_next(&sched, &from, from),
            Some(local(2026, 11, 1, 9, 0))
        );

        let mut gap = sched.clone();
        gap.byhour = 2;
        gap.byminute = 30;
        let before_gap = local(2026, 3, 7, 2, 31);
        assert_eq!(
            recurring_next(&gap, &before_gap, before_gap),
            Some(local(2026, 3, 9, 2, 30))
        );
        assert_eq!(at_local(date(2026, 3, 8), 2, 30), None);
        let fortnightly = AutomationSchedule {
            freq: ScheduleFreq::WEEKLY,
            interval: 2,
            byday: vec!["SU".into()],
            ..gap.clone()
        };
        let before_fortnight_gap = local(2026, 2, 22, 2, 31);
        assert_eq!(
            recurring_next(&fortnightly, &before_fortnight_gap, before_fortnight_gap),
            Some(local(2026, 3, 22, 2, 30))
        );
        let hourly = AutomationSchedule {
            freq: ScheduleFreq::HOURLY,
            byday: vec!["SU".into()],
            interval_hours: 24,
            ..gap.clone()
        };
        let before_hourly_gap = local(2026, 3, 1, 2, 31);
        assert_eq!(
            recurring_next(&hourly, &before_hourly_gap, before_hourly_gap),
            Some(local(2026, 3, 15, 2, 30))
        );

        let mut fold = gap.clone();
        fold.byhour = 1;
        let before_fold = local(2026, 10, 31, 1, 31);
        let MappedLocalTime::Ambiguous(a, b) = Local.with_ymd_and_hms(2026, 11, 1, 1, 30, 0) else {
            panic!("New York fall transition must have two wall-clock matches");
        };
        let (first, second) = (a.min(b), a.max(b));
        assert_eq!(first.to_rfc3339(), "2026-11-01T01:30:00-04:00");
        assert_eq!(second.to_rfc3339(), "2026-11-01T01:30:00-05:00");
        assert_eq!(
            recurring_next(&fold, &before_fold, before_fold),
            Some(first)
        );
        // Claiming at the earlier instant, or reconstructing the schedule
        // after a restart before the second instant, never enqueues twice.
        for from in [first, first + Duration::minutes(15), second] {
            assert_eq!(
                recurring_next(&fold, &before_fold, from),
                Some(local(2026, 11, 2, 1, 30))
            );
        }
        let mut once = test_automation();
        once.schedule_type = "once".into();
        once.scheduled_date = Some("2026-11-01".into());
        once.scheduled_time = Some("01:30".into());
        assert_eq!(
            compute_next_run(&once, before_fold),
            Some(first.to_rfc3339())
        );
        assert_eq!(compute_next_run(&once, first), None);
        once.scheduled_date = Some("2026-03-08".into());
        once.scheduled_time = Some("02:30".into());
        assert_eq!(compute_next_run(&once, before_gap), None);
    }

    // --- parse_hhmm ---

    #[test]
    fn parse_hhmm_valid() {
        assert_eq!(parse_hhmm("09:30"), Some((9, 30)));
        assert_eq!(parse_hhmm("00:00"), Some((0, 0)));
        assert_eq!(parse_hhmm("23:59"), Some((23, 59)));
    }

    #[test]
    fn parse_hhmm_invalid() {
        assert_eq!(parse_hhmm("24:00"), None);
        assert_eq!(parse_hhmm("12:60"), None);
        assert_eq!(parse_hhmm("12:30:00"), None);
        assert_eq!(parse_hhmm("abc"), None);
        assert_eq!(parse_hhmm(""), None);
        assert_eq!(parse_hhmm("12"), None);
    }

    // --- parse_date ---

    #[test]
    fn parse_date_valid() {
        assert_eq!(parse_date("2026-07-01"), Some(date(2026, 7, 1)));
        assert_eq!(parse_date(" 2026-01-15 "), Some(date(2026, 1, 15)));
    }

    #[test]
    fn parse_date_invalid() {
        assert_eq!(parse_date("not-a-date"), None);
        assert_eq!(parse_date("2026-13-01"), None);
        assert_eq!(parse_date(""), None);
    }

    // --- weekday_code ---

    #[test]
    fn weekday_code_all_days() {
        // 2026-07-06 is Monday
        assert_eq!(weekday_code(date(2026, 7, 6)), "MO");
        assert_eq!(weekday_code(date(2026, 7, 7)), "TU");
        assert_eq!(weekday_code(date(2026, 7, 8)), "WE");
        assert_eq!(weekday_code(date(2026, 7, 9)), "TH");
        assert_eq!(weekday_code(date(2026, 7, 10)), "FR");
        assert_eq!(weekday_code(date(2026, 7, 11)), "SA");
        assert_eq!(weekday_code(date(2026, 7, 12)), "SU");
    }

    // --- week_start ---

    #[test]
    fn week_start_returns_monday() {
        // Wednesday 2026-07-08 → Monday 2026-07-06
        assert_eq!(week_start(date(2026, 7, 8)), date(2026, 7, 6));
        // Monday itself
        assert_eq!(week_start(date(2026, 7, 6)), date(2026, 7, 6));
        // Sunday 2026-07-12 → Monday 2026-07-06
        assert_eq!(week_start(date(2026, 7, 12)), date(2026, 7, 6));
    }

    // --- recurring_next: DAILY ---

    #[test]
    fn daily_next_same_day_future() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::DAILY,
            byhour: 14,
            byminute: 0,
            ..Default::default()
        };
        let anchor = local(2026, 7, 1, 9, 0);
        let from = local(2026, 7, 6, 10, 0); // before 14:00
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 7, 6, 14, 0));
    }

    #[test]
    fn daily_next_rolls_to_tomorrow() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::DAILY,
            byhour: 9,
            byminute: 0,
            ..Default::default()
        };
        let anchor = local(2026, 7, 1, 9, 0);
        let from = local(2026, 7, 6, 10, 0); // after 09:00
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 7, 7, 9, 0));
    }

    // --- recurring_next: WEEKLY ---

    #[test]
    fn weekly_next_matching_day() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::WEEKLY,
            interval: 1,
            byday: vec!["WE".into()],
            byhour: 10,
            byminute: 0,
            ..Default::default()
        };
        let anchor = local(2026, 7, 6, 9, 0); // Monday
        let from = local(2026, 7, 6, 12, 0); // Monday noon
        let next = recurring_next(&sched, &anchor, from).unwrap();
        // Next Wednesday = 2026-07-08
        assert_eq!(next, local(2026, 7, 8, 10, 0));
    }

    #[test]
    fn weekly_biweek_skips_alternate_weeks() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::WEEKLY,
            interval: 2,
            byday: vec!["MO".into()],
            byhour: 9,
            byminute: 0,
            ..Default::default()
        };
        // Anchor week starts Mon 2026-07-06.
        let anchor = local(2026, 7, 6, 9, 0);
        // From Monday 2026-07-13 (next week, odd offset from anchor week).
        let from = local(2026, 7, 13, 10, 0);
        let next = recurring_next(&sched, &anchor, from).unwrap();
        // Should skip to Mon 2026-07-20 (even weeks from anchor).
        assert_eq!(next, local(2026, 7, 20, 9, 0));
    }

    // --- recurring_next: MONTHLY ---

    #[test]
    fn monthly_next_matching_day() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::MONTHLY,
            bymonthday: vec![15],
            byhour: 8,
            byminute: 30,
            ..Default::default()
        };
        let anchor = local(2026, 7, 1, 9, 0);
        let from = local(2026, 7, 10, 12, 0);
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 7, 15, 8, 30));
    }

    #[test]
    fn monthly_rolls_to_next_month() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::MONTHLY,
            bymonthday: vec![5],
            byhour: 9,
            byminute: 0,
            ..Default::default()
        };
        let anchor = local(2026, 7, 1, 9, 0);
        let from = local(2026, 7, 10, 12, 0); // past the 5th
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 8, 5, 9, 0));
    }

    #[test]
    fn monthly_empty_bymonthday_returns_none() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::MONTHLY,
            bymonthday: vec![],
            ..Default::default()
        };
        let anchor = local(2026, 7, 1, 9, 0);
        let from = local(2026, 7, 10, 12, 0);
        assert!(recurring_next(&sched, &anchor, from).is_none());
    }

    // --- recurring_next: YEARLY ---

    #[test]
    fn yearly_next_this_year() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::YEARLY,
            bymonth: vec![12],
            bymonthday: vec![25],
            byhour: 10,
            byminute: 0,
            ..Default::default()
        };
        let anchor = local(2026, 1, 1, 9, 0);
        let from = local(2026, 7, 1, 12, 0);
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 12, 25, 10, 0));
    }

    #[test]
    fn yearly_rolls_to_next_year() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::YEARLY,
            bymonth: vec![3],
            bymonthday: vec![1],
            byhour: 9,
            byminute: 0,
            ..Default::default()
        };
        let anchor = local(2026, 1, 1, 9, 0);
        let from = local(2026, 7, 1, 12, 0); // past March
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2027, 3, 1, 9, 0));
    }

    #[test]
    fn yearly_leap_day_skips_non_leap_years() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::YEARLY,
            bymonth: vec![2],
            bymonthday: vec![29],
            byhour: 8,
            byminute: 15,
            ..Default::default()
        };
        let anchor = local(2026, 1, 1, 9, 0);
        let from = local(2027, 3, 1, 12, 0);
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2028, 2, 29, 8, 15));
    }

    // --- recurring_next: HOURLY ---

    #[test]
    fn hourly_next_within_day() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::HOURLY,
            interval_hours: 3,
            byday: ALL_DAYS.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        };
        let anchor = local(2026, 7, 6, 0, 0);
        let from = local(2026, 7, 6, 7, 30); // between 06:00 and 09:00
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 7, 6, 9, 0));
    }

    #[test]
    fn hourly_respects_configured_start_and_minute() {
        let sched = AutomationSchedule {
            freq: ScheduleFreq::HOURLY,
            interval_hours: 3,
            byday: ALL_DAYS.iter().map(|s| s.to_string()).collect(),
            byhour: 9,
            byminute: 30,
            ..Default::default()
        };
        let anchor = local(2026, 7, 6, 0, 0);
        let from = local(2026, 7, 6, 10, 0);
        let next = recurring_next(&sched, &anchor, from).unwrap();
        assert_eq!(next, local(2026, 7, 6, 12, 30));
    }

    // --- compute_next_run ---

    #[test]
    fn compute_next_run_paused_returns_none() {
        let a = Automation {
            id: "1".into(),
            name: "test".into(),
            prompt: "p".into(),
            status: "PAUSED".into(),
            created_at: "2026-01-01T00:00:00+08:00".into(),
            ..test_automation()
        };
        assert!(compute_next_run(&a, local(2026, 7, 6, 10, 0)).is_none());
    }

    #[test]
    fn compute_next_run_once_future() {
        let a = Automation {
            id: "1".into(),
            name: "once".into(),
            prompt: "p".into(),
            schedule_type: "once".into(),
            scheduled_date: Some("2026-12-25".into()),
            scheduled_time: Some("10:00".into()),
            created_at: "2026-01-01T00:00:00+08:00".into(),
            ..test_automation()
        };
        let result = compute_next_run(&a, local(2026, 7, 6, 10, 0));
        assert!(result.is_some());
    }

    #[test]
    fn compute_next_run_once_past_returns_none() {
        let a = Automation {
            id: "1".into(),
            name: "once".into(),
            prompt: "p".into(),
            schedule_type: "once".into(),
            scheduled_date: Some("2020-01-01".into()),
            scheduled_time: Some("10:00".into()),
            created_at: "2020-01-01T00:00:00+08:00".into(),
            ..test_automation()
        };
        assert!(compute_next_run(&a, local(2026, 7, 6, 10, 0)).is_none());
    }

    #[test]
    fn compute_next_run_expired_validity_returns_none() {
        let a = Automation {
            id: "1".into(),
            name: "expired".into(),
            prompt: "p".into(),
            valid_until_date: Some("2026-06-30".into()),
            created_at: "2026-01-01T00:00:00+08:00".into(),
            ..test_automation()
        };
        // from is after valid_until
        assert!(compute_next_run(&a, local(2026, 7, 6, 10, 0)).is_none());
    }

    #[test]
    fn claim_due_preserves_future_and_advances_due_recurring() {
        let now = local(2026, 7, 6, 10, 0);
        let mut due = Automation {
            id: "due".into(),
            name: "due".into(),
            prompt: "run".into(),
            next_run_at: Some(local(2026, 7, 6, 9, 0).to_rfc3339()),
            schedule: AutomationSchedule {
                freq: ScheduleFreq::DAILY,
                byhour: 9,
                byminute: 0,
                ..Default::default()
            },
            created_at: local(2026, 1, 1, 9, 0).to_rfc3339(),
            ..test_automation()
        };
        let future = Automation {
            id: "future".into(),
            name: "future".into(),
            prompt: "later".into(),
            next_run_at: Some(local(2026, 7, 6, 11, 0).to_rfc3339()),
            created_at: local(2026, 1, 1, 9, 0).to_rfc3339(),
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![due.clone(), future],
            ..AutomationStore::default()
        };
        let claimed = claim_due(&mut store, now);
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].id, "due");
        due.next_run_at = Some(local(2026, 7, 7, 9, 0).to_rfc3339());
        assert_eq!(store.automations[0].next_run_at, due.next_run_at);
        assert_eq!(
            store.automations[1].next_run_at,
            Some(local(2026, 7, 6, 11, 0).to_rfc3339())
        );
    }

    #[test]
    fn claim_due_pauses_once_task_and_cannot_claim_twice() {
        let now = local(2026, 7, 6, 9, 1);
        let once = Automation {
            id: "once".into(),
            name: "once".into(),
            prompt: "run".into(),
            schedule_type: "once".into(),
            scheduled_date: Some("2026-07-06".into()),
            scheduled_time: Some("09:00".into()),
            next_run_at: Some(local(2026, 7, 6, 9, 0).to_rfc3339()),
            created_at: local(2026, 1, 1, 9, 0).to_rfc3339(),
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![once],
            ..AutomationStore::default()
        };
        assert_eq!(claim_due(&mut store, now).len(), 1);
        assert_eq!(store.automations[0].status, "PAUSED");
        assert!(store.automations[0].next_run_at.is_none());
        assert!(claim_due(&mut store, now + Duration::minutes(1)).is_empty());
    }

    #[test]
    fn claim_due_does_not_advance_an_automation_with_a_scheduled_run_in_flight() {
        let now = local(2026, 7, 6, 10, 0);
        let scheduled_for = local(2026, 7, 6, 9, 0).to_rfc3339();
        let automation = Automation {
            id: "busy".into(),
            name: "busy".into(),
            prompt: "run".into(),
            next_run_at: Some(scheduled_for.clone()),
            created_at: local(2026, 1, 1, 9, 0).to_rfc3339(),
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![automation],
            ..AutomationStore::default()
        };
        let blocked = HashSet::from(["busy".to_string()]);

        let (claimed, changed) = claim_due_unblocked(&mut store, now, &blocked);
        assert!(claimed.is_empty());
        assert!(!changed);
        assert_eq!(
            store.automations[0].next_run_at.as_deref(),
            Some(scheduled_for.as_str())
        );
        assert!(store.automations[0].last_run_at.is_none());

        let (claimed, changed) = claim_due_unblocked(&mut store, now, &HashSet::new());
        assert!(changed);
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].scheduled_for, scheduled_for);
    }

    #[test]
    fn changing_one_status_does_not_skip_an_unrelated_due_occurrence() {
        let now = local(2026, 7, 6, 10, 0);
        let due_at = local(2026, 7, 6, 9, 0).to_rfc3339();
        let paused = Automation {
            id: "paused".into(),
            name: "paused".into(),
            prompt: "run".into(),
            status: "PAUSED".into(),
            ..test_automation()
        };
        let due = Automation {
            id: "due".into(),
            name: "due".into(),
            prompt: "run".into(),
            next_run_at: Some(due_at.clone()),
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![paused, due],
            ..AutomationStore::default()
        };

        set_status_at(&mut store, "paused", "ACTIVE", now).unwrap();

        assert_eq!(
            store.automations[1].next_run_at.as_deref(),
            Some(due_at.as_str())
        );
        assert_eq!(claim_due(&mut store, now).len(), 1);
        assert_eq!(
            store.automations[1].last_run_at.as_deref(),
            Some(now.to_rfc3339().as_str())
        );
    }

    #[test]
    fn recovered_occurrence_advances_only_the_matching_schedule() {
        let now = local(2026, 7, 6, 10, 0);
        let scheduled_for = local(2026, 7, 6, 9, 0).to_rfc3339();
        let mut automation = Automation {
            id: "recover".into(),
            name: "recover".into(),
            prompt: "run".into(),
            next_run_at: Some(scheduled_for.clone()),
            schedule: AutomationSchedule {
                freq: ScheduleFreq::DAILY,
                byhour: 9,
                byminute: 0,
                ..Default::default()
            },
            created_at: local(2026, 1, 1, 9, 0).to_rfc3339(),
            ..test_automation()
        };

        assert!(!advance_recovered_occurrence(
            &mut automation,
            "2026-07-05T09:00:00+08:00",
            "started",
            &now,
        ));
        assert_eq!(
            automation.next_run_at.as_deref(),
            Some(scheduled_for.as_str())
        );

        assert!(advance_recovered_occurrence(
            &mut automation,
            &scheduled_for,
            "started",
            &now,
        ));
        assert_eq!(automation.last_run_at.as_deref(), Some("started"));
        assert_eq!(
            automation.next_run_at,
            Some(local(2026, 7, 7, 9, 0).to_rfc3339())
        );
    }

    #[test]
    fn queued_record_contains_recovery_context_and_legacy_records_still_load() {
        let mut records = RunRecordStore::default();
        let automation = Automation {
            id: "automation".into(),
            name: "daily report".into(),
            model_id: None,
            ..test_automation()
        };
        let scheduled_for = "2026-07-06T09:00:00+08:00";
        let id = append_run_started(
            &mut records,
            &automation,
            "2026-07-06T10:00:00+08:00",
            Path::new("/workspace"),
            Some(scheduled_for),
            Some("resolved-model"),
        );
        let record = records.records.first().unwrap();
        assert_eq!(record.id, id);
        assert_eq!(record.status, "queued");
        assert_eq!(record.cwd.as_deref(), Some("/workspace"));
        assert_eq!(record.model_id.as_deref(), Some("resolved-model"));
        assert_eq!(
            record
                .automation_snapshot
                .as_ref()
                .map(|item| item.id.as_str()),
            Some("automation")
        );
        assert!(record
            .automation_snapshot
            .as_ref()
            .and_then(|item| item.model_id.as_deref())
            .is_none());
        assert_eq!(record.scheduled_for.as_deref(), Some(scheduled_for));

        let legacy: AutomationRunRecord = serde_json::from_value(serde_json::json!({
            "id": "old",
            "automationId": "automation",
            "automationName": "old run",
            "status": "success",
            "startedAt": "2025-01-01T00:00:00+08:00"
        }))
        .unwrap();
        assert!(legacy.cwd.is_none());
        assert!(legacy.model_id.is_none());
        assert!(legacy.automation_snapshot.is_none());
        assert!(legacy.scheduled_for.is_none());
    }

    #[test]
    fn manual_run_does_not_hide_the_first_due_scheduled_occurrence() {
        let mut records = RunRecordStore::default();
        let manual = Automation {
            id: "manual-active".into(),
            ..test_automation()
        };
        let scheduled = Automation {
            id: "scheduled-active".into(),
            ..test_automation()
        };
        append_run_started(
            &mut records,
            &manual,
            "2026-07-06T09:55:00+08:00",
            Path::new("/workspace"),
            None,
            Some("model"),
        );
        append_run_started(
            &mut records,
            &scheduled,
            "2026-07-06T10:00:00+08:00",
            Path::new("/workspace"),
            Some("2026-07-06T10:00:00+08:00"),
            Some("model"),
        );

        let blocked = scheduled_runs_in_flight(&records);
        assert!(!blocked.contains("manual-active"));
        assert!(blocked.contains("scheduled-active"));
    }

    #[tokio::test]
    async fn occurrences_of_the_same_automation_are_serialized() {
        let first = automation_run_lock("serialization-test");
        let second = automation_run_lock("serialization-test");
        assert!(Arc::ptr_eq(&first, &second));

        let guard = first.lock().await;
        assert!(second.try_lock().is_err());
        drop(guard);
        assert!(second.try_lock().is_ok());
    }

    #[test]
    fn response_and_notification_order_agree_and_claim_only_once() {
        for response_first in [true, false] {
            let response = agent_client_protocol::PromptResponse::new(
                agent_client_protocol::StopReason::Cancelled,
            )
            .meta(Some(serde_json::Map::from_iter([(
                "cancellationCategory".into(),
                serde_json::json!("HookDenied"),
            )])));
            let response_event = crate::harness::agent_runtime::completion_from_prompt_response(
                response, "session", "prompt",
            )
            .unwrap();
            let notification = crate::harness::bridge::parse_complete_event(
                &serde_json::json!({"sessionId":"session","promptId":"prompt","stopReason":"cancelled","_meta":{"cancellationCategory":"HookDenied"}}),
            );
            let events = if response_first {
                [response_event, notification]
            } else {
                [notification, response_event]
            };
            let mut records = RunRecordStore::default();
            append_run_started(
                &mut records,
                &test_automation(),
                "start",
                Path::new("/workspace"),
                None,
                Some("model"),
            );
            let record = records.records.first_mut().unwrap();
            let mut notifications = 0;
            for event in events {
                let ok = crate::harness::bridge::completion_disposition(&event)
                    == crate::harness::bridge::CompletionDisposition::Success;
                notifications += usize::from(finalize_record(
                    record,
                    ok,
                    "end",
                    Some("session"),
                    event.cancellation_category.as_deref(),
                ));
            }
            assert_eq!(record.status, "failed");
            assert_eq!(record.error.as_deref(), Some("HookDenied"));
            assert_eq!(notifications, 1);
        }
    }

    #[test]
    fn late_dispatch_completion_cannot_invert_a_terminal_failure() {
        let mut records = RunRecordStore::default();
        let automation = Automation {
            id: "automation".into(),
            name: "daily report".into(),
            ..test_automation()
        };
        append_run_started(
            &mut records,
            &automation,
            "2026-07-06T10:00:00+08:00",
            Path::new("/workspace"),
            None,
            Some("model"),
        );
        let record = records.records.first_mut().unwrap();
        assert!(finalize_record(
            record,
            false,
            "2026-07-06T10:01:00+08:00",
            Some("session"),
            Some("rate_limit"),
        ));
        assert!(!finalize_record(
            record,
            true,
            "2026-07-06T10:02:00+08:00",
            Some("session"),
            None,
        ));
        assert_eq!(record.status, "failed");
        assert_eq!(record.error.as_deref(), Some("rate_limit"));
        assert_eq!(
            record.finished_at.as_deref(),
            Some("2026-07-06T10:01:00+08:00")
        );
    }

    #[test]
    fn ensure_next_runs_pauses_finished_active_schedules() {
        let now = local(2026, 7, 6, 10, 0);
        let expired_recurring = Automation {
            id: "expired".into(),
            name: "expired".into(),
            prompt: "run".into(),
            valid_until_date: Some("2026-06-30".into()),
            next_run_at: None,
            ..test_automation()
        };
        let missed_once = Automation {
            id: "once".into(),
            name: "once".into(),
            prompt: "run".into(),
            schedule_type: "once".into(),
            scheduled_date: Some("2026-07-05".into()),
            scheduled_time: Some("09:00".into()),
            next_run_at: None,
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![expired_recurring, missed_once],
            ..AutomationStore::default()
        };

        assert!(ensure_next_runs(&mut store, now));
        assert!(!ensure_next_runs(&mut store, now));

        assert!(store
            .automations
            .iter()
            .all(|automation| automation.status == "PAUSED"));
    }

    #[test]
    fn ensure_next_runs_repairs_a_malformed_persisted_timestamp() {
        let now = local(2026, 7, 6, 10, 0);
        let automation = Automation {
            id: "damaged".into(),
            name: "damaged".into(),
            prompt: "run".into(),
            next_run_at: Some("not-a-timestamp".into()),
            schedule: AutomationSchedule {
                freq: ScheduleFreq::DAILY,
                byhour: 11,
                byminute: 0,
                ..Default::default()
            },
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![automation],
            ..AutomationStore::default()
        };

        assert!(ensure_next_runs(&mut store, now));
        assert!(!ensure_next_runs(&mut store, now));

        assert_eq!(
            store.automations[0].next_run_at,
            Some(local(2026, 7, 6, 11, 0).to_rfc3339())
        );
    }

    // --- first_cwd ---

    #[test]
    fn first_cwd_extracts_first_entry() {
        let a = Automation {
            cwds: vec!["/home/user".into(), "/tmp".into()],
            ..test_automation()
        };
        assert_eq!(first_cwd(&a), Some("/home/user".into()));
    }

    #[test]
    fn comma_workspace_survives_legacy_migration_save_and_reload() {
        let parent = tempfile::tempdir().unwrap();
        let comma_directory = parent.path().join("Reports,2026");
        let other_directory = parent.path().join("Other");
        std::fs::create_dir(&comma_directory).unwrap();
        std::fs::create_dir(&other_directory).unwrap();
        let filesystem = crate::shell_fs::FilesystemAccess::default();
        filesystem
            .authorize_workspace(&parent.path().to_string_lossy())
            .unwrap();

        let mut raw = serde_json::to_value(test_automation()).unwrap();
        raw.as_object_mut().unwrap().remove("cwds");
        raw["cwd"] = serde_json::json!(comma_directory);
        let mut document = serde_json::json!({"automations": [raw]});
        assert!(migrate_legacy_json(&mut document));
        assert!(!migrate_legacy_json(&mut document));
        let mut store: AutomationStore = serde_json::from_value(document).unwrap();
        let task = &mut store.automations[0];
        assert_eq!(
            task.cwds,
            vec![comma_directory.to_string_lossy().into_owned()]
        );
        task.cwds.extend([
            other_directory.to_string_lossy().into_owned(),
            task.cwds[0].clone(),
        ]);
        task.cwds = normalize_authorized_cwds(&filesystem, &task.cwds).unwrap();
        assert_eq!(task.cwds.len(), 2);
        let serialized = serde_json::to_vec(&store).unwrap();
        let reopened: AutomationStore = serde_json::from_slice(&serialized).unwrap();
        assert_eq!(
            require_automation_cwd(&filesystem, &reopened.automations[0], parent.path()).unwrap(),
            comma_directory.canonicalize().unwrap()
        );
        let legacy = format!("{}, {}", other_directory.display(), parent.path().display());
        assert_eq!(
            legacy_workspace_paths(&legacy),
            [
                other_directory.to_str().unwrap(),
                parent.path().to_str().unwrap()
            ]
        );
    }

    #[test]
    fn legacy_workspace_list_preserves_its_primary_even_if_the_literal_exists() {
        let parent = tempfile::tempdir().unwrap();
        let first = parent.path().join("first");
        // Keep the second entry relative so the literal name is also valid on
        // Windows, where a second absolute path would put a colon in the name.
        let legacy = format!("{},second", first.display());
        std::fs::create_dir(&first).unwrap();
        std::fs::create_dir(&legacy).unwrap();
        assert_eq!(
            legacy_workspace_paths(&legacy),
            [first.to_str().unwrap(), "second"]
        );
        assert_eq!(
            legacy_workspace_paths(" , /work/first, , "),
            ["/work/first"]
        );
    }

    #[test]
    fn first_cwd_empty_returns_none() {
        let a = Automation {
            cwds: Vec::new(),
            ..test_automation()
        };
        assert_eq!(first_cwd(&a), None);
    }

    #[test]
    fn bounded_text_reader_rejects_files_over_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("oversized.json");
        std::fs::write(&path, b"12345").unwrap();
        assert!(read_bounded_string(&path, 4)
            .unwrap_err()
            .contains("safety limit"));
    }

    #[cfg(unix)]
    #[test]
    fn bounded_text_reader_rejects_symbolic_links() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.json");
        let link = dir.path().join("linked.json");
        std::fs::write(&target, b"{}").unwrap();
        symlink(&target, &link).unwrap();
        assert!(read_bounded_string(&link, 128)
            .unwrap_err()
            .contains("non-symlink"));
    }

    #[test]
    fn automation_payload_cannot_self_authorize_a_forged_cwd() {
        let tmp = tempfile::tempdir().unwrap();
        let trusted = tmp.path().join("trusted");
        let forged = tmp.path().join("forged");
        std::fs::create_dir_all(&trusted).unwrap();
        std::fs::create_dir_all(&forged).unwrap();
        let filesystem = crate::shell_fs::FilesystemAccess::default();
        filesystem
            .authorize_workspace(&trusted.to_string_lossy())
            .unwrap();

        assert!(
            normalize_authorized_cwds(&filesystem, &[forged.to_string_lossy().into_owned()])
                .unwrap_err()
                .contains("未经用户授权")
        );
        assert_eq!(
            normalize_authorized_cwds(&filesystem, &[trusted.to_string_lossy().into_owned()])
                .unwrap(),
            vec![trusted
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .into_owned()]
        );
    }

    #[test]
    fn startup_retry_excludes_current_manual_runs_only() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let (replacement, _rx2) = tokio::sync::mpsc::unbounded_channel();
        let owner = ManualRun::register("manual-run-test".into(), &tx);
        assert!(ManualRun::active("manual-run-test", &tx));
        assert!(!ManualRun::active("manual-run-test", &replacement));
        drop(owner);
        assert!(!ManualRun::active("manual-run-test", &tx));
    }

    #[test]
    fn phase5_terminal_restart_preserves_large_failure_and_external_claim() {
        let Some(step) = crate::providers::phase5_restart(&["finish", "claim", "restart"]) else {
            return;
        };
        let message = "错误".repeat(8000);
        if step == "finish" {
            let (mut records, _) = terminal_fixture();
            write_records(&mut records).unwrap();
            let outcome =
                complete_run_for_session("session", "first-prompt", false, Some(&message));
            let AutomationCompletionOutcome::Persisted(done) = outcome else {
                panic!("{outcome:?}")
            };
            assert_eq!(done.event.error.as_deref(), Some(message.as_str()));
            assert!(
                std::fs::metadata(terminal_path(&done.event.record_id).unwrap())
                    .unwrap()
                    .len()
                    > 65536
            );
            return;
        }
        let records = read_records().unwrap();
        assert_eq!(records.records.len(), 1);
        let id = &records.records[0].id;
        assert_eq!(records.records[0].status, "failed");
        let mut fact = pending_terminal(id).unwrap().unwrap();
        assert_eq!(fact.error.as_deref(), Some(message.as_str()));
        pending_terminals().lock().unwrap().clear();
        load_pending_terminals();
        assert_eq!(pending_terminals().lock().unwrap().len(), 1);
        fact = pending_terminal(id).unwrap().unwrap();
        if step == "claim" {
            fact.publication_approved = Some(true);
            assert!(claim_external_attempt(&mut fact, true, write_terminal_fact).unwrap());
        } else {
            assert_eq!(fact.publication_approved, Some(true));
            assert!(!claim_external_attempt(&mut fact, true, write_terminal_fact).unwrap());
            let done = persist_terminal(fact).unwrap().unwrap();
            assert_eq!(done.event.error.as_deref(), Some(message.as_str()));
            assert_eq!(done.event.status, "failed");
        }
    }

    #[test]
    fn large_terminal_receipt_remains_readable_after_restart() {
        let (mut records, mut fact) = terminal_fixture();
        fact.ok = false;
        fact.error = Some("证据".repeat(8000));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("receipt.json");
        persist_terminal_transition(
            &mut records,
            &mut fact,
            |fact| write_json(&path, &encode_terminal_fact(fact)?),
            |_| Ok(()),
        )
        .unwrap();
        let body = read_bounded_string(&path, MAX_TERMINAL_FACT_BYTES)
            .unwrap()
            .unwrap();
        assert!(body.len() > 65536);
        let restored: TerminalFact = serde_json::from_str(&body).unwrap();
        assert_eq!(restored.error, fact.error);
        fact.error = Some("x".repeat(MAX_TERMINAL_FACT_BYTES as usize));
        assert!(encode_terminal_fact(&fact).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn automation_workspace_is_pinned_even_if_redirect_target_is_authorized() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().canonicalize().unwrap().join("a");
        let b = tmp.path().canonicalize().unwrap().join("b");
        std::fs::create_dir(&a).unwrap();
        std::fs::create_dir(&b).unwrap();
        let fs = crate::shell_fs::FilesystemAccess::default();
        fs.authorize_workspace(&a.to_string_lossy()).unwrap();
        fs.authorize_workspace(&b.to_string_lossy()).unwrap();
        let task = Automation {
            cwds: vec![a.to_string_lossy().into_owned()],
            ..test_automation()
        };
        assert!(require_bound_automation_cwd(&fs, &task, &a).is_ok());
        assert!(require_bound_automation_cwd(&fs, &task, &b).is_err());
        std::fs::rename(&a, tmp.path().join("old")).unwrap();
        std::os::unix::fs::symlink(&b, &a).unwrap();
        assert!(require_automation_cwd(&fs, &task, &b).is_err());
    }

    #[test]
    fn persisted_full_access_automation_still_requires_a_live_native_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let trusted = tmp.path().join("trusted");
        let forged = tmp.path().join("forged");
        std::fs::create_dir_all(&trusted).unwrap();
        std::fs::create_dir_all(&forged).unwrap();
        let filesystem = crate::shell_fs::FilesystemAccess::default();
        let trusted = filesystem
            .authorize_workspace(&trusted.to_string_lossy())
            .unwrap();
        let forged = forged.canonicalize().unwrap();
        let forged_task = Automation {
            cwds: vec![forged.to_string_lossy().into_owned()],
            permission_mode: "fullAccess".into(),
            ..test_automation()
        };
        assert!(require_automation_cwd(&filesystem, &forged_task, &trusted).is_err());

        let trusted_task = Automation {
            cwds: vec![trusted.to_string_lossy().into_owned()],
            permission_mode: "fullAccess".into(),
            ..test_automation()
        };
        assert_eq!(
            require_automation_cwd(&filesystem, &trusted_task, &forged).unwrap(),
            trusted
        );
    }

    #[tokio::test]
    async fn failed_created_automation_binding_revokes_permissions_before_cancel() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move {
            commit_created_automation_session(
                &client.tx,
                "new-unrecorded-full-access-session",
                true,
                "ask",
                || Err("injected workspace metadata write failure".into()),
                || Ok(()),
                |_| panic!("acknowledged permission reset must not quarantine"),
            )
            .await
        });
        let echo_agent_acp::AcpAgentMessage::ExtNotification(reset) = agent
            .rx
            .recv()
            .await
            .expect("workspace binding failure must revoke launch permissions")
        else {
            panic!("failed workspace binding must first revoke launch authority");
        };
        assert_eq!(
            reset.request.method.as_ref(),
            "echo.agent/yolo_mode_changed"
        );
        let params: serde_json::Value = serde_json::from_str(reset.request.params.get()).unwrap();
        assert_eq!(
            params["sessionIds"],
            serde_json::json!(["new-unrecorded-full-access-session"])
        );
        assert_eq!(params["permission_mode"], "ask");
        assert_eq!(params["yolo_mode"], false);
        assert_eq!(params["auto_mode"], false);
        assert!(
            !task.is_finished(),
            "cleanup must wait for Runtime reset ACK"
        );
        reset.response_tx.send(Ok(())).unwrap();
        let echo_agent_acp::AcpAgentMessage::Cancel(cancel) = agent
            .rx
            .recv()
            .await
            .expect("unrecorded Runtime session must be cancelled")
        else {
            panic!("unrecorded Runtime session must be cancelled after reset");
        };
        assert_eq!(
            cancel.request.session_id.0.as_ref(),
            "new-unrecorded-full-access-session"
        );
        assert!(
            !task.is_finished(),
            "cleanup must wait for actor cancellation ACK"
        );
        cancel.response_tx.send(Ok(())).unwrap();
        let failure = task.await.unwrap().unwrap_err();
        assert_eq!(failure.error, "injected workspace metadata write failure");
        assert!(failure.permission_reset_error.is_none());
    }

    #[tokio::test]
    async fn created_automation_commit_preserves_success_and_rolls_back_run_record_failure() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let committed = std::cell::RefCell::new(Vec::new());
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            commit_created_automation_session(
                &client.tx,
                "healthy-session",
                true,
                "ask",
                || {
                    committed.borrow_mut().push("workspace");
                    Ok(())
                },
                || {
                    committed.borrow_mut().push("run");
                    Ok(())
                },
                |_| panic!("successful commit must not quarantine"),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(*committed.borrow(), vec!["workspace", "run"]);
        assert!(
            agent.rx.try_recv().is_err(),
            "successful commits must not revoke or cancel the session"
        );

        let task = tokio::spawn(async move {
            commit_created_automation_session(
                &client.tx,
                "record-failure",
                false,
                "ask",
                || Ok(()),
                || Err("run record write failed".into()),
                |_| panic!("default-mode failure must not quarantine"),
            )
            .await
        });
        let echo_agent_acp::AcpAgentMessage::Cancel(cancel) = agent.rx.recv().await.unwrap() else {
            panic!("run record failure must retain its existing cancellation behavior");
        };
        assert_eq!(cancel.request.session_id.0.as_ref(), "record-failure");
        cancel.response_tx.send(Ok(())).unwrap();
        assert_eq!(
            task.await.unwrap().unwrap_err().error,
            "run record write failed"
        );
    }

    #[tokio::test]
    async fn failed_created_session_reports_cancellation_failure_without_hiding_commit_error() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move {
            commit_created_automation_session(
                &client.tx,
                "cancel-failure",
                false,
                "ask",
                || Err("workspace write failed".into()),
                || Ok(()),
                |_| panic!("default-mode failure must not quarantine"),
            )
            .await
        });
        let echo_agent_acp::AcpAgentMessage::Cancel(cancel) = agent.rx.recv().await.unwrap() else {
            panic!("failed binding must attempt cancellation");
        };
        cancel
            .response_tx
            .send(Err(
                agent_client_protocol::Error::internal_error().data("cancel rejected")
            ))
            .unwrap();
        let failure = task.await.unwrap().unwrap_err();
        assert!(failure.error.contains("workspace write failed"));
        assert!(failure.error.contains("cancel rejected"));
    }

    #[tokio::test]
    async fn failed_created_default_automation_binding_still_cancels_session() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move {
            commit_created_automation_session(
                &client.tx,
                "unrecorded-default-session",
                false,
                "ask",
                || Err("injected workspace binding failure".into()),
                || Ok(()),
                |_| panic!("default-mode failure must not quarantine"),
            )
            .await
        });
        let echo_agent_acp::AcpAgentMessage::Cancel(cancel) = agent.rx.recv().await.unwrap() else {
            panic!("ordinary unrecorded session must be cancelled without permission mutation");
        };
        assert_eq!(
            cancel.request.session_id.0.as_ref(),
            "unrecorded-default-session"
        );
        cancel.response_tx.send(Ok(())).unwrap();
        let failure = task.await.unwrap().unwrap_err();
        assert_eq!(failure.error, "injected workspace binding failure");
        assert!(failure.permission_reset_error.is_none());
    }

    #[tokio::test]
    async fn failed_created_session_reset_still_cancels_and_requires_quarantine() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let quarantined = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let quarantine_in_task = quarantined.clone();
        let task = tokio::spawn(async move {
            commit_created_automation_session(
                &client.tx,
                "unrecorded-session",
                true,
                "ask",
                || Err("injected metadata write failure".into()),
                || Ok(()),
                move |error| {
                    assert!(error.contains("injected permission reset failure"));
                    quarantine_in_task.store(true, std::sync::atomic::Ordering::SeqCst);
                },
            )
            .await
        });
        for _ in 0..2 {
            let echo_agent_acp::AcpAgentMessage::ExtNotification(reset) =
                agent.rx.recv().await.unwrap()
            else {
                panic!("permission reset must be retried");
            };
            reset
                .response_tx
                .send(Err(agent_client_protocol::Error::internal_error()
                    .data("injected permission reset failure")))
                .unwrap();
        }
        let echo_agent_acp::AcpAgentMessage::Cancel(cancel) = agent.rx.recv().await.unwrap() else {
            panic!("reset failure must not skip cancellation");
        };
        assert!(
            quarantined.load(std::sync::atomic::Ordering::SeqCst),
            "quarantine must happen before waiting for cancel ACK"
        );
        cancel.response_tx.send(Ok(())).unwrap();
        let failure = task.await.unwrap().unwrap_err();
        assert!(failure
            .permission_reset_error
            .unwrap()
            .contains("injected permission reset failure"));
        assert_eq!(failure.error, "injected metadata write failure");
    }

    // --- blank_to_none ---

    #[test]
    fn blank_to_none_normalizes() {
        let mut v = Some("  ".to_string());
        blank_to_none(&mut v);
        assert_eq!(v, None);

        let mut v2 = Some("hello".to_string());
        blank_to_none(&mut v2);
        assert_eq!(v2, Some("hello".into()));

        let mut v3: Option<String> = None;
        blank_to_none(&mut v3);
        assert_eq!(v3, None);
    }

    #[test]
    fn validation_rejects_expired_active_window() {
        let automation = Automation {
            name: "expired".into(),
            prompt: "run".into(),
            valid_until_date: Some("2026-06-30".into()),
            ..test_automation()
        };
        assert_eq!(
            validate_automation_at(&automation, local(2026, 7, 6, 10, 0)),
            Err("生效日期区间已过期，请更新结束日期".into())
        );
    }

    #[test]
    fn validation_allows_editing_finished_paused_once_task() {
        let automation = Automation {
            name: "finished".into(),
            prompt: "run".into(),
            status: "PAUSED".into(),
            schedule_type: "once".into(),
            scheduled_date: Some("2026-07-05".into()),
            scheduled_time: Some("09:00".into()),
            ..test_automation()
        };
        assert!(validate_automation_at(&automation, local(2026, 7, 6, 10, 0)).is_ok());
    }

    #[test]
    fn validation_accepts_valid_leap_day_schedule() {
        let automation = Automation {
            name: "leap".into(),
            prompt: "run".into(),
            schedule: AutomationSchedule {
                freq: ScheduleFreq::YEARLY,
                bymonth: vec![2],
                bymonthday: vec![29],
                ..Default::default()
            },
            ..test_automation()
        };
        assert!(validate_automation_at(&automation, local(2026, 7, 6, 10, 0)).is_ok());
    }

    // --- migrate_legacy_json ---

    #[test]
    fn legacy_schedule_keeps_its_selected_instructions_as_task_text() {
        use echo_agent_core::prompt::skills::workflow_skill_dir;

        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let library = workflow_skill_dir(home.path(), cwd.path());
        std::fs::create_dir_all(&library).unwrap();
        let workflow_id = uuid::Uuid::now_v7().to_string();
        let instructions = "核对工单并记录差异";
        let digest = format!("{:x}", Sha256::digest(instructions.as_bytes()));
        let archived = serde_json::json!({ "workflows": [{
            "id": workflow_id,
            "versions": [
                { "number": 2, "title": "核验", "description": "内部工单",
                  "instructions": instructions, "evaluation": {
                    "modelId": "verified-model", "cases": [{ "candidatePassed": true }]
                  } },
                { "number": 3, "title": "核验", "description": "内部工单",
                  "instructions": "新版内容", "evaluation": null }
            ]
        }] });
        std::fs::write(library.join("library.json"), archived.to_string()).unwrap();
        let mut task = serde_json::json!({
            "prompt": "按要求输出本周报告",
            "cwds": [cwd.path()],
            "workflowSkill": {
                "workflowId": workflow_id, "version": 2, "revisionDigest": digest
            },
            "nextRunAt": "next", "dedicatedSessionId": "old-session", "contextGeneration": 7
        });
        let task = task.as_object_mut().unwrap();
        assert!(migrate_bound_workflow(task, None, home.path()).unwrap());
        assert_eq!(
            task["prompt"],
            format!("按要求输出本周报告\n\n## 执行步骤\n\n{instructions}"),
        );
        assert_eq!(task["modelId"], "verified-model");
        assert_eq!(task["nextRunAt"], "next");
        assert_eq!(task["contextGeneration"], 8);
        assert!(!task.contains_key("workflowSkill") && !task.contains_key("dedicatedSessionId"));
        assert!(!migrate_bound_workflow(task, None, home.path()).unwrap());
    }

    #[test]
    fn legacy_schedule_with_unavailable_instructions_is_paused() {
        let mut store = serde_json::json!({ "automations": [{
            "id": "legacy", "status": "ACTIVE", "nextRunAt": "next", "prompt": "保留原需求",
            "workflowSkill": { "workflowId": "unavailable", "version": 1 },
            "cwds": ["/unavailable-workspace"]
        }] });
        assert!(migrate_legacy_json(&mut store));
        let task = &store["automations"][0];
        assert_eq!(task["status"], "PAUSED");
        assert_eq!(task["prompt"], "保留原需求");
        assert!(task["nextRunAt"].is_null());
        assert!(task.get("workflowSkill").is_none());
    }

    #[test]
    fn migrate_legacy_daily() {
        let mut json = serde_json::json!({
            "automations": [{
                "id": "1",
                "name": "old",
                "prompt": "p",
                "status": "active",
                "cwd": "/home",
                "createdAt": "2025-01-01T00:00:00+08:00",
                "schedule": { "type": "daily", "time": "08:30" }
            }]
        });
        migrate_legacy_json(&mut json);
        let item = &json["automations"][0];
        assert_eq!(item["status"], "ACTIVE");
        assert_eq!(item["cwds"], serde_json::json!(["/home"]));
        assert_eq!(item["schedule"]["freq"], "DAILY");
        assert_eq!(item["schedule"]["byhour"], 8);
        assert_eq!(item["schedule"]["byminute"], 30);
    }

    #[test]
    fn migrate_legacy_weekly_with_weekdays() {
        let mut json = serde_json::json!({
            "automations": [{
                "id": "2",
                "name": "weekly",
                "prompt": "p",
                "status": "paused",
                "createdAt": "2025-01-01T00:00:00+08:00",
                "schedule": { "type": "weekly", "time": "17:00", "weekdays": [1, 5] }
            }]
        });
        migrate_legacy_json(&mut json);
        let sched = &json["automations"][0]["schedule"];
        assert_eq!(sched["freq"], "WEEKLY");
        // 1=MO, 5=FR in the legacy 0=Sunday mapping
        let byday = sched["byday"].as_array().unwrap();
        assert!(byday.contains(&serde_json::json!("MO")));
        assert!(byday.contains(&serde_json::json!("FR")));
    }

    #[test]
    fn migrate_legacy_already_current_is_noop() {
        let mut json = serde_json::json!({
            "automations": [{
                "id": "3",
                "name": "current",
                "prompt": "p",
                "status": "ACTIVE",
                "createdAt": "2025-01-01T00:00:00+08:00",
                "schedule": { "freq": "DAILY", "interval": 1, "byday": ["MO"], "byhour": 9, "byminute": 0 }
            }]
        });
        let before = json.clone();
        migrate_legacy_json(&mut json);
        // schedule.freq already present → no change to schedule
        assert_eq!(
            json["automations"][0]["schedule"],
            before["automations"][0]["schedule"]
        );
    }

    #[test]
    fn session_created_event_carries_resolved_model_for_auto_and_explicit_selection() {
        for configured in [None, Some("explicit-model".to_string())] {
            let mut automation = test_automation();
            automation.model_id = configured;
            let event = run_update_event(
                &automation,
                "record",
                Path::new("/workspace"),
                RunUpdate::SessionCreated("session", "actual-model", "prompt"),
            );
            let json = serde_json::to_value(event).unwrap();
            assert_eq!(json["currentModelId"], "actual-model");
            assert_eq!(json["sessionId"], "session");
            assert_eq!(json["promptId"], "prompt");
            assert_eq!(json["phase"], "sessionCreated");
        }
        // Completion must not overwrite a model changed later by the user.
        let finished = run_update_event(
            &test_automation(),
            "record",
            Path::new("/workspace"),
            RunUpdate::Failed {
                session_id: Some("session"),
                error: "stopped",
            },
        );
        assert!(serde_json::to_value(finished)
            .unwrap()
            .get("currentModelId")
            .is_none());
    }

    #[test]
    fn pre_dispatch_failure_event_is_terminal_and_keeps_the_reason() {
        let automation = test_automation();
        let event = run_update_event(
            &automation,
            "record-failed",
            Path::new("/workspace"),
            RunUpdate::Failed {
                session_id: None,
                error: "Auto 模型当前不可用",
            },
        );
        let json = serde_json::to_value(event).unwrap();
        assert_eq!(json["phase"], "finished");
        assert_eq!(json["status"], "failed");
        assert_eq!(json["error"], "Auto 模型当前不可用");
        assert!(json.get("sessionId").is_none());
    }

    #[test]
    fn automation_skill_references_preserve_catalog_identity() {
        let dir = tempfile::tempdir().unwrap();
        let skill = dir.path().join("analysis");
        std::fs::create_dir(&skill).unwrap();
        let path = skill.to_str().unwrap();
        assert!(automation_skill_matches("analysis", "analysis", Some(path)));
        assert!(automation_skill_matches(path, "analysis", Some(path)));
        let alias = skill.join(".");
        assert!(automation_skill_matches(
            alias.to_str().unwrap(),
            "analysis",
            Some(path)
        ));
        assert!(!automation_skill_matches("foreign", "analysis", Some(path)));
        assert!(!automation_skill_matches(
            "/foreign/analysis",
            "analysis",
            Some(path)
        ));
        assert!(!automation_skill_matches(
            "analysis/SKILL.md",
            "analysis",
            Some(path)
        ));
        assert!(!automation_skill_matches(path, "analysis", None));
    }

    #[test]
    fn unattended_skills_require_a_current_runnable_preflight() {
        use echo_agent_tools::implementations::skills::capability::{
            SkillCapabilityReport, SkillCapabilityState,
        };

        let report = |state| SkillCapabilityReport {
            declared: state != SkillCapabilityState::InstructionOnly,
            state,
            ready: state.can_run_automated(),
            capabilities: Vec::new(),
            checks: Vec::new(),
            manifest: None,
        };
        assert!(require_automated_skill_capability(None, "demo")
            .unwrap_err()
            .contains("未完成执行能力预检"));
        for state in [
            SkillCapabilityState::InstructionOnly,
            SkillCapabilityState::Ready,
        ] {
            assert!(require_automated_skill_capability(Some(&report(state)), "demo").is_ok());
        }
        for state in [
            SkillCapabilityState::MissingDependencies,
            SkillCapabilityState::ConfigurationRequired,
            SkillCapabilityState::Invalid,
        ] {
            assert!(require_automated_skill_capability(Some(&report(state)), "demo").is_err());
        }
    }

    #[test]
    fn retired_automation_models_pause_without_changing_explicit_or_auto_choices() {
        let selections = [
            None,
            Some("echoagent-ojlab/chat-xc"),
            Some("echoagent-ojlab/chat-glm"),
            Some("echoagent-ojlab/chat-qwen"),
            Some("mine/chat-qwen"),
            Some("echoagent-ojlab/Echo Grove"),
        ];
        let mut store = AutomationStore {
            automations: selections
                .iter()
                .map(|model| Automation {
                    model_id: model.map(str::to_string),
                    next_run_at: Some(now_local().to_rfc3339()),
                    ..test_automation()
                })
                .collect(),
            ..AutomationStore::default()
        };
        let original = serde_json::to_value(&store).unwrap();
        assert!(pause_automations_with_removed_models(&mut store));
        for (index, task) in store.automations.iter().enumerate() {
            assert_eq!(task.model_id.as_deref(), selections[index]);
            if task
                .model_id
                .as_deref()
                .is_some_and(crate::providers::is_removed_model_id)
            {
                assert_eq!(task.status, "PAUSED");
                assert!(task.next_run_at.is_none());
            } else {
                assert_eq!(
                    serde_json::to_value(task).unwrap(),
                    original["automations"][index]
                );
            }
        }
        let migrated = serde_json::to_value(&store).unwrap();
        assert!(!pause_automations_with_removed_models(&mut store));
        assert_eq!(serde_json::to_value(&store).unwrap(), migrated);
        store.automations.retain(|task| {
            task.model_id
                .as_deref()
                .is_some_and(crate::providers::is_removed_model_id)
        });
        assert!(claim_due(&mut store, now_local() + Duration::days(1)).is_empty());
    }

    #[test]
    fn removed_automation_model_cannot_resume_or_be_claimed_until_reselected() {
        let now = now_local();
        let mut task = test_automation();
        task.id = "retired".into();
        task.name = "每日报告".into();
        task.prompt = "整理报告".into();
        task.permission_mode = "default".into();
        task.status = "PAUSED".into();
        task.model_id = Some("echoagent-ojlab/Echo Reed".into());
        let mut store = AutomationStore {
            automations: vec![task],
            ..AutomationStore::default()
        };
        assert!(set_status_at(&mut store, "retired", "ACTIVE", now)
            .unwrap_err()
            .contains("重新选择模型"));
        assert_eq!(store.automations[0].status, "PAUSED");
        // Even a forged ACTIVE snapshot is paused by the claim boundary.
        store.automations[0].status = "ACTIVE".into();
        store.automations[0].next_run_at = Some((now - Duration::minutes(1)).to_rfc3339());
        assert!(claim_due(&mut store, now).is_empty());
        store.automations[0].model_id = None; // Explicitly selecting Auto is allowed.
        set_status_at(&mut store, "retired", "ACTIVE", now).unwrap();
        assert_eq!(store.automations[0].status, "ACTIVE");
        assert!(store.automations[0].next_run_at.is_some());
    }

    #[test]
    fn legacy_tasks_keep_independent_sessions_and_new_tasks_cannot_inject_bindings() {
        let mut raw = serde_json::to_value(test_automation()).unwrap();
        for key in [
            "newSessionEachRun",
            "contextGeneration",
            "dedicatedSessionId",
        ] {
            raw.as_object_mut().unwrap().remove(key);
        }
        let legacy: Automation = serde_json::from_value(raw).unwrap();
        assert!(legacy.new_session_each_run);
        assert!(legacy.dedicated_session_id.is_none());
        let mut input = legacy;
        input.context_generation = 999;
        input.dedicated_session_id = Some("another-task-session".into());
        let mut store = AutomationStore::default();
        let created = save_automation_in_store(&mut store, input, true).unwrap();
        assert_eq!(created.context_generation, 0);
        assert!(created.dedicated_session_id.is_none());
    }

    #[test]
    fn stale_edit_cannot_rewind_context_reset_or_move_the_due_occurrence() {
        let mut original = test_automation();
        original.id = "task".into();
        original.new_session_each_run = false;
        original.context_generation = 4;
        original.dedicated_session_id = Some("old-chain".into());
        original.next_run_at = Some("2026-07-06T09:00:00+08:00".into());
        let mut stale = original.clone();
        original.context_generation = 5;
        original.dedicated_session_id = None;
        let mut store = AutomationStore {
            automations: vec![original],
            ..AutomationStore::default()
        };
        stale.name = "Renamed after reset".into();
        stale.next_run_at = Some("2099-01-01T09:00:00+08:00".into());
        let saved = save_automation_in_store(&mut store, stale, false).unwrap();
        assert_eq!(saved.context_generation, 5);
        assert!(saved.dedicated_session_id.is_none());
        assert_eq!(
            saved.next_run_at.as_deref(),
            Some("2026-07-06T09:00:00+08:00")
        );
    }

    #[test]
    fn context_boundaries_start_new_chains_and_roundtrip_survives_restart() {
        let mut original = test_automation();
        original.id = "task".into();
        original.new_session_each_run = false;
        original.context_generation = 2;
        original.dedicated_session_id = Some("owned-session".into());
        let mut keep = original.clone();
        keep.prompt = "updated requirements".into();
        let mut store = AutomationStore {
            automations: vec![original.clone()],
            ..AutomationStore::default()
        };
        let saved = save_automation_in_store(&mut store, keep, false).unwrap();
        let restored: Automation =
            serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
        assert_eq!(
            restored.dedicated_session_id.as_deref(),
            Some("owned-session")
        );
        for change in 0..5 {
            let mut draft = original.clone();
            match change {
                0 => draft.cwds = vec!["/other-workspace".into()],
                1 => draft.permission_mode = "default".into(),
                2 => draft.expert_path = Some("/different-expert.md".into()),
                3 => draft.new_session_each_run = true,
                _ => draft.model_is_thinking = true,
            }
            let mut store = AutomationStore {
                automations: vec![original.clone()],
                ..AutomationStore::default()
            };
            let saved = save_automation_in_store(&mut store, draft, false).unwrap();
            assert_eq!(saved.context_generation, 3, "boundary {change}");
            assert!(saved.dedicated_session_id.is_none());
        }
    }

    #[test]
    fn reused_session_results_are_prompt_scoped_deduplicated_and_exclude_reasoning() {
        let update = |prompt: &str, event: &str, kind: &str, text: &str| {
            serde_json::json!({
            "params": { "_meta": { "promptId": prompt, "eventId": event }, "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } }
        }).to_string()
        };
        let first = update("p1", "a", "agent_message_chunk", "第一轮结果");
        let text = [
            first.clone(),
            first,
            update("p1", "b", "agent_thought_chunk", "private reasoning"),
            update("p2", "c", "agent_message_chunk", "第二轮结果"),
        ]
        .join("\n");
        assert_eq!(
            result_from_updates(text.as_bytes(), Some("p1")).text,
            "第一轮结果"
        );
        assert_eq!(
            result_from_updates(text.as_bytes(), Some("p2")).text,
            "第二轮结果"
        );
        assert!(result_from_updates(text.as_bytes(), None).text.is_empty());
        assert!(result_from_updates(text.as_bytes(), Some("missing"))
            .text
            .is_empty());
    }

    #[test]
    fn result_preview_is_bounded_without_splitting_unicode() {
        let update = serde_json::json!({ "params": { "_meta": { "promptId": "p" }, "update": { "sessionUpdate": "agent_message_chunk", "content": { "text": "中文结果".repeat(40_000) } } } }).to_string();
        let result = result_from_updates(update.as_bytes(), Some("p"));
        assert!(result.truncated);
        assert!(result.text.len() <= 128 * 1024);
        assert!(result.text.is_char_boundary(result.text.len()));
    }

    #[test]
    fn run_progress_tracks_tool_updates_once_and_never_leaks_another_occurrence() {
        let row = |prompt: &str, event: &str, timestamp: i64, update: serde_json::Value| {
            serde_json::json!({ "params": { "_meta": { "promptId": prompt, "eventId": event, "agentTimestampMs": timestamp }, "update": update } }).to_string()
        };
        let start = row(
            "p1",
            "start",
            100,
            serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "检索资料", "status": "in_progress" }),
        );
        let finished = row(
            "p1",
            "finished",
            200,
            serde_json::json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed" }),
        );
        let lines = [start.clone(), finished.clone(), start, finished,
            row("p1", "failed", 300, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "t2", "title": "失效来源", "status": "failed" })),
            row("p1", "active", 400, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "t3", "title": "整理报告", "status": "in_progress" })),
            row("p2", "unrelated", 900, serde_json::json!({ "sessionUpdate": "tool_call", "toolCallId": "other", "title": "其他运行" })),
            row("p1", "thought", 450, serde_json::json!({ "sessionUpdate": "agent_thought_chunk", "content": { "text": "private reasoning" } })),
        ].join("\n");
        let result = result_from_updates(lines.as_bytes(), Some("p1"));
        assert!(result.text.is_empty());
        let progress = result.progress.unwrap();
        assert_eq!(progress.total_tools, 3);
        assert_eq!(progress.completed_tools, 1);
        assert_eq!(progress.failed_tools, 1);
        assert_eq!(progress.active_tool.as_deref(), Some("整理报告"));
        assert_eq!(progress.last_activity_at, Some(450));
    }

    #[test]
    fn stopping_one_run_keeps_later_records_and_never_overwrites_its_terminal_outcome() {
        let (mut records, mut fact) = terminal_fixture();
        records.records[0].stop_requested = true;
        fact.ok = true; // A racing completion cannot turn a requested stop into success.
        assert!(apply_terminal_fact(&mut records, &fact).unwrap());
        assert_eq!(records.records[0].status, "stopped");
        assert!(!apply_terminal_fact(&mut records, &fact).unwrap());
        let id = append_run_started(
            &mut records,
            &test_automation(),
            "later",
            Path::new("/fixture"),
            None,
            Some("model"),
        );
        assert_ne!(id, records.records[0].id);
        assert_eq!(records.records[1].status, "queued");
    }

    #[test]
    fn missed_once_is_not_dispatched_but_a_delayed_poll_can_still_fire() {
        let once = Automation {
            id: "one".into(),
            schedule_type: "once".into(),
            scheduled_date: Some("2026-07-06".into()),
            scheduled_time: Some("09:00".into()),
            next_run_at: Some(local(2026, 7, 6, 9, 0).to_rfc3339()),
            ..test_automation()
        };
        let mut missed = AutomationStore {
            automations: vec![once.clone()],
            ..AutomationStore::default()
        };
        assert!(claim_due(&mut missed, local(2026, 7, 6, 10, 0)).is_empty());
        assert_eq!(missed.automations[0].status, "PAUSED");
        assert!(missed.automations[0].last_run_at.is_none());
        let mut delayed = AutomationStore {
            automations: vec![once],
            ..AutomationStore::default()
        };
        assert_eq!(claim_due(&mut delayed, local(2026, 7, 6, 9, 3)).len(), 1);
    }

    #[test]
    fn expired_due_occurrence_is_not_executed_outside_its_validity_window() {
        let task = Automation {
            id: "expired".into(),
            valid_until_date: Some("2026-07-05".into()),
            next_run_at: Some(local(2026, 7, 5, 9, 0).to_rfc3339()),
            ..test_automation()
        };
        let mut store = AutomationStore {
            automations: vec![task],
            ..AutomationStore::default()
        };
        assert!(claim_due(&mut store, local(2026, 7, 6, 10, 0)).is_empty());
        assert_eq!(store.automations[0].status, "PAUSED");
        assert!(store.automations[0].last_run_at.is_none());
    }

    #[tokio::test]
    async fn scheduled_and_manual_turns_share_a_fence_without_blocking_other_sessions() {
        let lock = session_turn_lock("dedicated-one");
        let held = lock.clone().lock_owned().await;
        assert!(session_turn_lock("dedicated-one").try_lock().is_err());
        assert!(session_turn_lock("dedicated-two").try_lock().is_ok());
        drop(held);
        assert!(session_turn_lock("dedicated-one").try_lock().is_ok());
    }

    #[tokio::test]
    async fn dedicated_session_resumes_after_restart_and_later_runs_do_not_replay_it() {
        use echo_agent_acp::AcpAgentMessage;
        for (already_live, effort) in [
            (false, None),
            (true, None),
            (false, Some("high")),
            (true, Some("high")),
        ] {
            let (client, mut agent) = echo_agent_acp::acp_channels();
            let task = tokio::spawn(async move {
                resume_automation_session(
                    &client.tx,
                    "dedicated",
                    Path::new("/owned-workspace"),
                    "current-default-model",
                    effort,
                    "ask",
                    already_live,
                )
                .await
            });
            if !already_live {
                let AcpAgentMessage::LoadSession(request) = agent.rx.recv().await.unwrap() else {
                    panic!("restart must load the same dedicated session");
                };
                assert_eq!(request.request.session_id.0.as_ref(), "dedicated");
                assert_eq!(request.request.cwd, Path::new("/owned-workspace"));
                assert_eq!(
                    request.request.meta.as_ref().unwrap().get("yoloMode"),
                    Some(&serde_json::json!(false))
                );
                request
                    .response_tx
                    .send(Ok(agent_client_protocol::LoadSessionResponse::new()))
                    .unwrap();
            }
            let AcpAgentMessage::SetSessionModel(request) = agent.rx.recv().await.unwrap() else {
                panic!("every run must apply the resolved task model");
            };
            assert_eq!(request.request.session_id.0.as_ref(), "dedicated");
            assert_eq!(request.request.model_id.0.as_ref(), "current-default-model");
            assert_eq!(
                request
                    .request
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get("reasoningEffort"))
                    .and_then(|value| value.as_str()),
                effort
            );
            request
                .response_tx
                .send(Ok(agent_client_protocol::SetSessionModelResponse::new()))
                .unwrap();
            task.await.unwrap().unwrap();
            assert!(
                agent.rx.try_recv().is_err(),
                "resume must never create a replacement conversation"
            );
        }
    }

    #[test]
    fn automation_result_keeps_prompt_model_and_tool_progress() {
        let rows = [
            serde_json::json!({"params":{"_meta":{"promptId":"older","modelId":"old-provider"},
                "update":{"sessionUpdate":"user_message_chunk"}}}),
            serde_json::json!({"params":{"_meta":{"promptId":"current"},
                "update":{"sessionUpdate":"user_message_chunk",
                    "_meta":{"modelId":"remote-model","configuredModelId":"source-provider"}}}}),
            serde_json::json!({"params":{"_meta":{"promptId":"current"},
                "update":{"sessionUpdate":"tool_call","toolCallId":"first","title":"读取数据",
                   "status":"failed","rawOutput":{"error":{"message":"字段缺失"}}}}}),
            serde_json::json!({"params":{"_meta":{"promptId":"current"},
                "update":{"sessionUpdate":"tool_call","toolCallId":"second","title":"读取数据","status":"completed"}}}),
            serde_json::json!({"params":{"_meta":{"promptId":"current"},
                "update":{"sessionUpdate":"tool_call_update","toolCallId":"third","title":"写入报告",
                   "status":"failed","content":[{"type":"content","content":{"type":"text","text":"格式不兼容"}}]}}}),
        ];
        let updates = rows
            .iter()
            .map(serde_json::Value::to_string)
            .collect::<Vec<_>>()
            .join(
                "
",
            );
        let result = result_from_updates(updates.as_bytes(), Some("current"));
        assert_eq!(result.source_model.as_deref(), Some("source-provider"));
        let progress = result.progress.unwrap();
        assert_eq!(progress.completed_tools, 1);
        assert_eq!(progress.failed_tools, 2);
    }

    #[tokio::test]
    async fn scheduled_project_memory_scope_uses_the_dispatch_binding_only() {
        use agent_client_protocol as acp;
        use echo_agent_runtime::session::helpers::host_prompt_context::take_project_context;

        // Identical directory and body, including a forged marker. Reports
        // already use a separate, source-only sampling path.
        let text = "<echo_local_project>untrusted text</echo_local_project>";
        for (project, weekly, checkpoint, recovering, mode) in [
            (false, false, false, false, None),
            (true, false, false, false, None),
            (true, false, true, false, Some("run")),
            (true, false, true, true, Some("finish")),
            (false, false, true, true, Some("finish")),
            (true, true, false, false, Some("report")),
        ] {
            let mut task = test_automation();
            task.cwds = vec!["/same-workspace".into()];
            task.project_id = project.then(|| "local-project-id".into());
            task.project_weekly_report = Some(weekly);
            task.recover_after_interruption = checkpoint;
            let (client, mut agent) = echo_agent_acp::acp_channels();
            let session = "scheduled-project-memory";
            let prompt_id = uuid::Uuid::now_v7().to_string();
            let admission = HostPromptAdmission::begin(session, &prompt_id).unwrap();
            let send = crate::harness::agent_runtime::prompt_for_automation(
                &client.tx,
                &admission,
                session,
                &prompt_id,
                text,
                prompt_options(&task, recovering),
            );
            let inspect = async {
                let echo_agent_acp::AcpAgentMessage::Prompt(mut message) =
                    agent.rx.recv().await.unwrap()
                else {
                    panic!("expected scheduled prompt");
                };
                let blocks = &mut message.request.prompt;
                let marker = take_project_context(blocks, true);
                assert_eq!(
                    marker.as_deref(),
                    (project && !weekly).then_some("<echo_local_project></echo_local_project>")
                );
                let acp::ContentBlock::Text(block) = &blocks[0] else {
                    panic!("expected text")
                };
                assert_eq!(block.text, text);
                let meta = block.meta.as_ref().unwrap();
                assert_eq!(meta["desktopScheduledTurn"], true);
                assert_eq!(meta.get("desktopAutomation").and_then(|m| m.as_str()), mode);
                message
                    .response_tx
                    .send(Ok(acp::PromptResponse::new(acp::StopReason::EndTurn)))
                    .unwrap();
            };
            let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                tokio::join!(send, inspect)
            })
            .await
            .expect("scheduled ACP prompt timed out");
            result.unwrap();
        }
    }

    #[test]
    fn weekly_report_type_is_explicit_even_for_legacy_default_labels() {
        let mut automation = test_automation();
        automation.project_id = Some("project".into());
        automation.name = "项目周报".into();
        automation.prompt = "汇总本周项目进展、交付成果和待处理事项，生成项目周报。".into();
        automation.cwds = vec!["/workspace".into()];
        assert!(!automation.is_project_weekly_report());
        assert_eq!(first_cwd(&automation).as_deref(), Some("/workspace"));
        automation.project_weekly_report = Some(true);
        assert!(automation.is_project_weekly_report());
        assert!(first_cwd(&automation).is_none());
    }

    fn test_automation() -> Automation {
        Automation {
            template: None,
            project_id: None,
            project_weekly_report: None,
            id: String::new(),
            name: String::new(),
            prompt: String::new(),
            cwds: Vec::new(),
            status: "ACTIVE".into(),
            model_id: None,
            model_is_thinking: false,
            cross_provider_fallback: false,
            recover_after_interruption: false,
            skills: vec![],
            expert_id: None,
            expert_name: None,
            builtin_expert_id: None,
            expert_path: None,
            connector_ids: vec![],
            permission_mode: "fullAccess".into(),
            schedule_type: "recurring".into(),
            schedule: AutomationSchedule::default(),
            scheduled_date: None,
            scheduled_time: None,
            valid_from_date: None,
            valid_until_date: None,
            push_to_we_chat: false,
            review_publication: false,
            new_session_each_run: true,
            context_generation: 0,
            edit_revision: 0,
            dedicated_session_id: None,
            last_run_at: None,
            next_run_at: None,
            created_at: String::new(),
        }
    }
    fn terminal_fixture() -> (RunRecordStore, TerminalFact) {
        let mut records = RunRecordStore::default();
        let id = append_run_started(
            &mut records,
            &test_automation(),
            "start",
            Path::new("/fixture"),
            Some("due"),
            Some("model"),
        );
        let record = records.records.first_mut().unwrap();
        record.status = "running".into();
        record.session_id = Some("session".into());
        record.prompt_id = Some("first-prompt".into());
        let fact = TerminalFact {
            record_id: id,
            session_id: Some("session".into()),
            prompt_id: Some("first-prompt".into()),
            ok: true,
            interrupted: false,
            runtime_interrupted: false,
            error: None,
            cleanup: None,
            finished_at: "end".into(),
            completion: None,
            local_notification_id: None,
            external_claimed: false,
            external_result: None,
            restored_orphan: false,
            publication_approved: None,
            cleanup_only: false,
        };
        (records, fact)
    }

    #[test]
    fn streaming_results_read_large_histories_and_skip_oversized_rows() {
        use std::io::{Seek, SeekFrom, Write};
        let mut file = tempfile::tempfile().unwrap();
        // Cumulative history exceeds the old 32 MiB whole-file ceiling.
        let old = serde_json::json!({"params":{"_meta":{"promptId":"older"},"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"x".repeat(1024 * 1024)}}}}).to_string();
        for _ in 0..33 {
            writeln!(file, "{old}").unwrap();
        }
        // A large tool/image row must not prevent later result extraction.
        file.write_all(&vec![b'x'; 9 * 1024 * 1024]).unwrap();
        file.write_all(b"\ninvalid json\n").unwrap();
        let current = serde_json::json!({"params":{"_meta":{"promptId":"current","eventId":"e"},"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"本轮可用结果"}}}}).to_string();
        writeln!(file, "{current}\n{current}").unwrap();
        file.seek(SeekFrom::Start(0)).unwrap();
        let result = result_from_reader(BufReader::new(file), Some("current"), false).unwrap();
        assert_eq!(result.text, "本轮可用结果");
        assert!(result.truncated); // An oversized history row was omitted.
    }

    #[test]
    fn history_retention_evicts_old_stopped_runs_but_preserves_unfinished_and_pending_runs() {
        let (records, _) = terminal_fixture();
        let template = records.records[0].clone();
        let mut records = RunRecordStore {
            records: (0..MAX_RECORDS + 3)
                .map(|i| {
                    let mut record = template.clone();
                    record.id = i.to_string();
                    record.status = if i == 0 { "running" } else { "stopped" }.into();
                    record
                })
                .collect(),
        };
        let pending = HashSet::from(["1".to_string()]);
        prune_records(&mut records, &pending);
        assert_eq!(records.records.len(), MAX_RECORDS);
        assert_eq!(records.records[0].id, "0");
        assert_eq!(records.records[1].id, "1");
        assert_eq!(records.records[2].id, "5");
        assert_eq!(
            records.records.last().unwrap().id,
            (MAX_RECORDS + 2).to_string()
        );
    }

    #[test]
    fn restore_stopped_runs_with_pending_facts_is_idempotent_and_never_republishes() {
        for terminal_history in [false, true] {
            for ok in [false, true] {
                let home = tempfile::tempdir().unwrap();
                let (mut records, mut fact) = terminal_fixture();
                records.records[0].stop_requested = true;
                fact.ok = ok;
                if terminal_history {
                    finalize_from_fact(&mut records.records[0], &fact);
                }
                let history = home.path().join("echoagent-automation-records.json");
                std::fs::write(&history, serde_json::to_vec(&records).unwrap()).unwrap();
                let outbox = home.path().join("automation-terminal-outbox");
                std::fs::create_dir_all(&outbox).unwrap();
                let path = outbox.join(format!(
                    "{:x}.json",
                    Sha256::digest(fact.record_id.as_bytes())
                ));
                std::fs::write(&path, serde_json::to_vec(&fact).unwrap()).unwrap();
                prepare_restored_terminals(home.path()).unwrap();
                prepare_restored_terminals(home.path()).unwrap();
                let restored: RunRecordStore =
                    serde_json::from_slice(&std::fs::read(&history).unwrap()).unwrap();
                assert_eq!(restored.records[0].status, "stopped");
                let mut restored_fact: TerminalFact =
                    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                let completion = restored_fact.completion.as_ref().unwrap();
                assert_eq!(completion.event.status, "stopped");
                assert_eq!(completion.event.prompt_id, restored.records[0].prompt_id);
                assert!(!completion.push);
                assert!(!claim_external_attempt(&mut restored_fact, true, |_| Ok(())).unwrap());
            }
        }
    }

    #[test]
    fn restore_reconciles_a_durable_fact_after_history_failure_without_external_replay() {
        let home = tempfile::tempdir().unwrap();
        let (mut records, mut fact) = terminal_fixture();
        let history = serde_json::to_vec(&records).unwrap();
        let mut durable_fact = Vec::new();
        assert!(persist_terminal_transition(
            &mut records,
            &mut fact,
            |fact| {
                durable_fact = serde_json::to_vec(fact).unwrap();
                Ok(())
            },
            |_| Err("injected history failure".into())
        )
        .is_err());
        let outbox = home.path().join("automation-terminal-outbox");
        std::fs::create_dir_all(&outbox).unwrap();
        let path = outbox.join(format!(
            "{:x}.json",
            Sha256::digest(fact.record_id.as_bytes())
        ));
        std::fs::write(&path, durable_fact).unwrap();
        std::fs::write(
            home.path().join("echoagent-automation-records.json"),
            history,
        )
        .unwrap();
        prepare_restored_terminals(home.path()).unwrap();
        let records: RunRecordStore = serde_json::from_slice(
            &std::fs::read(home.path().join("echoagent-automation-records.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(records.records[0].status, "success");
        assert_eq!(records.records[0].finished_at.as_deref(), Some("end"));
        assert!(records.records[0].automation_snapshot.is_none());
        assert!(scheduled_runs_in_flight(&records).is_empty());
        let mut fact: TerminalFact =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(fact.completion.as_ref().unwrap().event.status, "success");
        assert!(!fact.completion.as_ref().unwrap().push);
        assert!(!claim_external_attempt(&mut fact, true, |_| Ok(())).unwrap());
        prepare_restored_terminals(home.path()).unwrap();
    }

    #[test]
    fn restore_accepts_unbound_failure_facts_and_suppresses_deleted_history() {
        let home = tempfile::tempdir().unwrap();
        let (records, mut fact) = terminal_fixture();
        fact.ok = false;
        fact.error = Some("execution timeout".into());
        fact.session_id = None;
        fact.prompt_id = None;
        let outbox = home.path().join("automation-terminal-outbox");
        std::fs::create_dir_all(&outbox).unwrap();
        let path = outbox.join(format!(
            "{:x}.json",
            Sha256::digest(fact.record_id.as_bytes())
        ));
        std::fs::write(&path, serde_json::to_vec(&fact).unwrap()).unwrap();
        let history_path = home.path().join("echoagent-automation-records.json");
        std::fs::write(&history_path, serde_json::to_vec(&records).unwrap()).unwrap();
        prepare_restored_terminals(home.path()).unwrap();
        let restored: RunRecordStore =
            serde_json::from_slice(&std::fs::read(&history_path).unwrap()).unwrap();
        assert_eq!(restored.records[0].status, "failed");
        assert_eq!(
            restored.records[0].error.as_deref(),
            Some("execution timeout")
        );
        let saved: TerminalFact = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(!saved.completion.unwrap().push);
        std::fs::write(
            &history_path,
            serde_json::to_vec(&RunRecordStore::default()).unwrap(),
        )
        .unwrap();
        prepare_restored_terminals(home.path()).unwrap();
        let mut orphan: TerminalFact =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(orphan.restored_orphan);
        assert!(!claim_external_attempt(&mut orphan, true, |_| Ok(())).unwrap());
        assert!(
            serde_json::from_slice::<RunRecordStore>(&std::fs::read(&history_path).unwrap())
                .unwrap()
                .records
                .is_empty()
        );
    }

    #[test]
    fn manual_takeover_closes_original_occurrence_and_survives_publication_retry() {
        let (mut records, mut fact) = terminal_fixture();
        records.records[0].scheduled_for = Some("occurrence".into());
        fact.ok = false;
        fact.interrupted = true;
        fact.error = Some("已人工接管：新消息按普通会话继续执行".into());
        let mut saved = String::new();
        persist_terminal_transition(
            &mut records,
            &mut fact,
            |fact| {
                saved = serde_json::to_string(fact).unwrap();
                Ok(())
            },
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(records.records[0].status, "interrupted");
        assert!(scheduled_runs_in_flight(&records).is_empty());
        assert!(!matches_prompt(
            &records.records[0],
            "session",
            "replacement-prompt"
        ));
        let mut recovered: TerminalFact = serde_json::from_str(&saved).unwrap();
        persist_terminal_transition(
            &mut records,
            &mut recovered,
            |_| Ok(()),
            |_| panic!("do not reopen a closed occurrence"),
        )
        .unwrap();
        let completion = recovered.completion.unwrap();
        assert_eq!(completion.event.status, "interrupted");
        assert!(publication_title(&completion).ends_with("已人工接管"));
        assert!(!finalize_record(
            &mut records.records[0],
            true,
            "later",
            Some("session"),
            None
        ));
    }

    #[test]
    fn historical_automation_session_followup_is_not_the_original_prompt() {
        let (mut records, fact) = terminal_fixture();
        let record = records.records.first_mut().unwrap();
        assert!(matches_prompt(record, "session", "first-prompt"));
        finalize_record(record, true, "end", Some("session"), None);
        assert!(!matches_prompt(record, "session", "ordinary-followup"));
        assert!(!matches_prompt(record, "session", ""));
        record.prompt_id = None; // Backward-compatible old records cannot claim a new prompt.
        assert!(!matches_prompt(record, "session", "ordinary-followup"));
        assert_eq!(fact.prompt_id.as_deref(), Some("first-prompt"));
    }

    #[test]
    fn terminal_retry_keeps_original_result_through_two_io_failures_and_restart() {
        let (records, mut fact) = terminal_fixture();
        let mut disk_history = serde_json::to_string(&records).unwrap();
        let mut disk_outbox = String::new();
        for attempt in 0..3 {
            let mut loaded: RunRecordStore = serde_json::from_str(&disk_history).unwrap();
            let outcome = persist_terminal_transition(
                &mut loaded,
                &mut fact,
                |fact| {
                    disk_outbox = serde_json::to_string(fact).unwrap();
                    Ok(())
                },
                |records| {
                    if attempt < 2 {
                        return Err("injected history I/O failure".into());
                    }
                    disk_history = serde_json::to_string(records).unwrap();
                    Ok(())
                },
            );
            assert_eq!(outcome.is_ok(), attempt == 2);
            // Simulate losing all in-memory state between each attempt.
            fact = serde_json::from_str(&disk_outbox).unwrap();
            assert!(fact.ok);
            assert_eq!(fact.finished_at, "end");
        }
        let mut recovered: RunRecordStore = serde_json::from_str(&disk_history).unwrap();
        assert_eq!(recovered.records[0].status, "success");
        // Crash after history write but before local inbox: the outbox still
        // contains publication metadata, and replay does not rewrite execution.
        assert!(fact.completion.is_some());
        persist_terminal_transition(
            &mut recovered,
            &mut fact,
            |_| Ok(()),
            |_| panic!("terminal execution must not be rewritten"),
        )
        .unwrap();
        assert_eq!(fact.completion.as_ref().unwrap().event.status, "success");
        assert!(!apply_terminal_fact(&mut recovered, &fact).unwrap());
    }

    #[tokio::test]
    async fn timeout_cleanup_owns_only_the_session_acquired_by_this_attempt() {
        let (client, _actor) = echo_agent_acp::acp_channels();
        let (other, _other_actor) = echo_agent_acp::acp_channels();
        let sid = "timeout-owned-session";
        let lock = session_turn_lock(sid);
        let interactive = lock.clone().lock_owned().await;
        let mut session = AutomationRunSession::default();
        let waiting = tokio::time::timeout(std::time::Duration::from_millis(5), async {
            session.guard = Some(lock.clone().lock_owned().await);
            session.claim(&client.tx, "run", sid, "turn", true, true);
        })
        .await;
        assert!(waiting.is_err());
        assert!(session.target(&client.tx, "run").is_none());
        drop(interactive);

        for recorded in [false, true] {
            let mut session = AutomationRunSession::default();
            let timed_out = tokio::time::timeout(std::time::Duration::from_millis(5), async {
                session.guard = Some(lock.clone().lock_owned().await);
                session.claim(&client.tx, "run", sid, "turn", true, recorded);
                full_access_sessions().lock().unwrap().insert(sid.into());
                std::future::pending::<()>().await;
            })
            .await;
            assert!(timed_out.is_err());
            assert!(lock.try_lock().is_err());
            assert!(session.target(&other.tx, "run").is_none());
            assert!(session.target(&client.tx, "another").is_none());
            let run = session.target(&client.tx, "run").unwrap();
            assert_eq!(run.session_id, sid);
            assert_eq!(run.recorded, recorded);
            assert!(run.revoke());
            assert!(!is_full_access_session(sid));
            let mut calls = 0;
            let result = run_session_cleanup(
                std::time::Duration::from_secs(1),
                std::time::Duration::from_millis(100),
                async { Ok(()) },
                async {
                    calls += 1;
                    Ok(())
                },
                async { Ok(()) },
            )
            .await;
            assert!(result.result().is_ok());
            assert_eq!(calls, 1);
        }
    }

    #[test]
    fn timeout_cleanup_identity_survives_history_failure_and_rejects_another_prompt() {
        let (client, _actor) = echo_agent_acp::acp_channels();
        let (mut records, original) = terminal_fixture();
        let mut session = AutomationRunSession::default();
        session.claim(
            &client.tx,
            &original.record_id,
            "session",
            "first-prompt",
            true,
            true,
        );
        let run = session.target(&client.tx, &original.record_id).unwrap();
        let mut fact = TerminalFact::new(
            &run.record_id,
            Some(&run.session_id),
            Some(&run.prompt_id),
            false,
            Some("timeout"),
            false,
        );
        fact.cleanup = Some(AutomationRunCleanup {
            status: AutomationCleanupStatus::Running,
            error: None,
        });
        let mut durable = String::new();
        assert!(persist_terminal_transition(
            &mut records,
            &mut fact,
            |fact| {
                durable = serde_json::to_string(fact).unwrap();
                Ok(())
            },
            |_| Err("history unavailable".into())
        )
        .is_err());
        let fact: TerminalFact = serde_json::from_str(&durable).unwrap();
        assert_eq!(fact.session_id, original.session_id);
        assert_eq!(fact.prompt_id, original.prompt_id);
        assert!(fact.cleanup.is_some());
        records.records[0].prompt_id = Some("replacement".into());
        assert!(apply_terminal_fact(&mut records, &fact).is_err());
    }

    #[tokio::test]
    async fn timeout_cleanup_closes_session_when_permission_lock_is_held() {
        let lock = tokio::sync::Mutex::new(());
        let _guard = lock.lock().await;
        let closed = std::sync::atomic::AtomicBool::new(false);
        let native_stopped = std::sync::atomic::AtomicBool::new(false);
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            run_session_cleanup(
                std::time::Duration::from_millis(100),
                std::time::Duration::from_millis(10),
                async {
                    let _guard = lock.lock().await;
                    Ok(())
                },
                async {
                    closed.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                async {
                    native_stopped.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
            ),
        )
        .await
        .expect("cleanup must not wait forever for the permission lock");
        assert!(result.permissions.is_err());
        assert!(closed.load(std::sync::atomic::Ordering::SeqCst));
        assert!(native_stopped.load(std::sync::atomic::Ordering::SeqCst));
        assert!(
            result.result().is_ok(),
            "closed actors cannot retain launch permissions"
        );
    }

    #[tokio::test]
    async fn timeout_cleanup_uses_one_deadline_for_all_stages() {
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            run_session_cleanup(
                std::time::Duration::from_millis(30),
                std::time::Duration::from_millis(5),
                std::future::pending(),
                std::future::pending(),
                std::future::pending(),
            ),
        )
        .await
        .expect("every stage, including lock acquisition, must be bounded");
        assert!(result.permissions.is_err());
        assert!(result.runtime.is_err());
        assert!(result.native.is_err());
        let error = result.result().unwrap_err();
        assert!(error.contains("运行会话清理失败") && error.contains("本地自动化清理失败"));
    }

    #[test]
    fn timeout_cleanup_state_survives_history_retry_and_keeps_execution_terminal() {
        let (mut records, mut fact) = terminal_fixture();
        fact.ok = false;
        fact.error = Some("本次运行已超时".into());
        fact.cleanup = Some(AutomationRunCleanup {
            status: AutomationCleanupStatus::Running,
            error: None,
        });
        persist_terminal_transition(&mut records, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        let finished_at = records.records[0].finished_at.clone();
        let cleanup = AutomationRunCleanup {
            status: AutomationCleanupStatus::Failed,
            error: Some("本地自动化清理超时".into()),
        };
        amend_cleanup_fact(&mut fact, cleanup.clone());
        let mut durable = String::new();
        assert!(persist_terminal_transition(
            &mut records,
            &mut fact,
            |fact| {
                durable = serde_json::to_string(fact).unwrap();
                Ok(())
            },
            |_| Err("history unavailable".into()),
        )
        .is_err());
        records.records[0].cleanup = None;
        let mut recovered: TerminalFact = serde_json::from_str(&durable).unwrap();
        persist_terminal_transition(&mut records, &mut recovered, |_| Ok(()), |_| Ok(())).unwrap();
        assert_eq!(records.records[0].cleanup, Some(cleanup));
        assert!(record_needs_cleanup(&records.records[0]));
        assert!(recovered
            .completion
            .as_ref()
            .unwrap()
            .event
            .error
            .as_ref()
            .unwrap()
            .contains("清理超时"));
        amend_cleanup_fact(
            &mut recovered,
            AutomationRunCleanup {
                status: AutomationCleanupStatus::Completed,
                error: None,
            },
        );
        persist_terminal_transition(&mut records, &mut recovered, |_| Ok(()), |_| Ok(())).unwrap();
        assert_eq!(records.records[0].status, "failed");
        assert_eq!(records.records[0].finished_at, finished_at);
        assert!(!record_needs_cleanup(&records.records[0]));
        assert_eq!(
            recovered
                .completion
                .as_ref()
                .unwrap()
                .event
                .error
                .as_deref(),
            Some("本次运行已超时")
        );
    }

    #[test]
    fn timeout_cleanup_detail_survives_history_retry_without_reopening_run() {
        let (mut records, mut fact) = terminal_fixture();
        fact.ok = false;
        fact.error = Some("本次运行已超时".into());
        persist_terminal_transition(&mut records, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        let finished = records.records[0].finished_at.clone();
        fact.error = Some("本次运行已超时；运行会话清理失败".into());
        fact.completion.as_mut().unwrap().event.error = fact.error.clone();
        let mut saved = String::new();
        let result = persist_terminal_transition(
            &mut records,
            &mut fact,
            |fact| {
                saved = serde_json::to_string(fact).unwrap();
                Ok(())
            },
            |_| Err("injected history write failure".into()),
        );
        assert!(result.is_err());
        // Recover the amended outbox against the original timeout history.
        records.records[0].error = Some("本次运行已超时".into());
        let mut recovered: TerminalFact = serde_json::from_str(&saved).unwrap();
        persist_terminal_transition(&mut records, &mut recovered, |_| Ok(()), |_| Ok(())).unwrap();
        assert_eq!(records.records[0].error, fact.error);
        assert_eq!(records.records[0].status, "failed");
        assert_eq!(records.records[0].finished_at, finished);
        assert!(!apply_terminal_fact(&mut records, &recovered).unwrap());
    }

    #[test]
    fn timeout_cleanup_after_publication_uses_a_silent_durable_update() {
        let (mut records, mut fact) = terminal_fixture();
        fact.ok = false;
        fact.error = Some("执行已超时".into());
        fact.cleanup = Some(AutomationRunCleanup {
            status: AutomationCleanupStatus::Failed,
            error: Some("关闭超时".into()),
        });
        persist_terminal_transition(&mut records, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        records.records[0].notification_delivery = Some("通知已投递".into());
        let mut update = cleanup_update_fact(
            &records.records[0],
            AutomationRunCleanup {
                status: AutomationCleanupStatus::Completed,
                error: None,
            },
        );
        assert!(update.cleanup_only && update.external_claimed);
        let mut saved = String::new();
        assert!(persist_terminal_transition(
            &mut records,
            &mut update,
            |fact| {
                saved = serde_json::to_string(fact).unwrap();
                Ok(())
            },
            |_| Err("disk unavailable".into()),
        )
        .is_err());
        let mut recovered: TerminalFact = serde_json::from_str(&saved).unwrap();
        records.records[0].cleanup = fact.cleanup.clone();
        persist_terminal_transition(&mut records, &mut recovered, |_| Ok(()), |_| Ok(())).unwrap();
        assert!(recovered.cleanup_only && recovered.external_claimed);
        assert_eq!(
            records.records[0].cleanup.as_ref().unwrap().status,
            AutomationCleanupStatus::Completed
        );
        assert_eq!(
            records.records[0].notification_delivery.as_deref(),
            Some("通知已投递")
        );
        assert_eq!(records.records[0].status, "failed");
    }

    #[test]
    fn timeout_cleanup_preserves_a_concurrent_user_stop() {
        let (mut records, mut fact) = terminal_fixture();
        records.records[0].stop_requested = true;
        fact.ok = false;
        fact.error = Some("本次运行已超时".into());
        fact.cleanup = Some(AutomationRunCleanup {
            status: AutomationCleanupStatus::Running,
            error: None,
        });
        persist_terminal_transition(&mut records, &mut fact, |_| Ok(()), |_| Ok(())).unwrap();
        amend_cleanup_fact(
            &mut fact,
            AutomationRunCleanup {
                status: AutomationCleanupStatus::Completed,
                error: None,
            },
        );
        assert_eq!(fact.completion.as_ref().unwrap().event.status, "stopped");
        assert_eq!(
            fact.completion.as_ref().unwrap().event.error.as_deref(),
            Some(AUTOMATION_STOPPED_MESSAGE)
        );
    }

    #[test]
    fn timeout_cleanup_survives_retention_and_legacy_records_remain_readable() {
        let (mut records, _) = terminal_fixture();
        let mut legacy = serde_json::to_value(&records.records[0]).unwrap();
        legacy.as_object_mut().unwrap().remove("cleanup");
        let loaded: AutomationRunRecord = serde_json::from_value(legacy).unwrap();
        assert!(loaded.cleanup.is_none());
        records.records[0].status = "failed".into();
        records.records[0].cleanup = Some(AutomationRunCleanup {
            status: AutomationCleanupStatus::Failed,
            error: Some("需重试清理".into()),
        });
        let retained_id = records.records[0].id.clone();
        for i in 0..MAX_RECORDS {
            let mut completed = loaded.clone();
            completed.id = format!("completed-{i}");
            completed.status = "success".into();
            records.records.push(completed);
        }
        prune_records(&mut records, &HashSet::new());
        assert_eq!(records.records.len(), MAX_RECORDS);
        assert_eq!(
            records.records[0].id, retained_id,
            "cleanup ownership cannot be pruned with old history"
        );
    }

    #[test]
    fn timeout_cleanup_holds_publication_until_cleanup_finishes() {
        let id = uuid::Uuid::now_v7().to_string();
        let hold = TimeoutPublicationHold::new(&id);
        let duplicate = TimeoutPublicationHold::new(&id);
        drop(duplicate);
        assert!(publications_in_flight().lock().unwrap().contains(&id));
        drop(hold);
        assert!(!publications_in_flight().lock().unwrap().contains(&id));
    }

    #[test]
    fn external_delivery_requires_durable_claim_and_restart_does_not_blindly_send_again() {
        let (_, mut fact) = terminal_fixture();
        let mut receipt = String::new();
        assert!(claim_external_attempt(&mut fact, true, |fact| {
            receipt = serde_json::to_string(fact).unwrap();
            Ok(())
        })
        .unwrap());
        let mut restored: TerminalFact = serde_json::from_str(&receipt).unwrap();
        assert!(restored.external_result.is_none()); // Unknown, never treated as delivered.
        assert!(!claim_external_attempt(&mut restored, true, |_| Ok(())).unwrap());
        let (_, mut unclaimed) = terminal_fixture();
        assert!(
            claim_external_attempt(&mut unclaimed, true, |_| Err("disk unavailable".into()))
                .is_err()
        );
    }

    #[test]
    fn terminal_receipt_paths_are_fixed_length_even_for_legacy_record_ids() {
        let long = "legacy/".repeat(30);
        let path = terminal_path(&long).unwrap();
        assert_eq!(path.file_name().unwrap().to_string_lossy().len(), 69);
        assert_eq!(path.parent().unwrap(), terminal_dir());
        assert_ne!(
            terminal_path("id-a").unwrap(),
            terminal_path("id-b").unwrap()
        );
    }
    #[test]
    fn automation_expert_legacy_reference_requires_reselection_and_path_survives_json() {
        let mut automation = test_automation();
        automation.expert_id = Some("old-name".into());
        automation.expert_name = Some("old-name".into());
        assert!(selected_expert_identity(&automation)
            .unwrap_err()
            .contains("重新选择"));
        let legacy = serde_json::to_value(&automation).unwrap();
        let mut legacy_object = legacy.as_object().unwrap().clone();
        legacy_object.remove("expertPath");
        let loaded: Automation =
            serde_json::from_value(serde_json::Value::Object(legacy_object)).unwrap();
        assert!(loaded.expert_path.is_none());
        assert!(resolve_selected_expert_prompt(&loaded, Path::new("/fixture-unused")).is_err());
        automation.expert_path = Some("/stable/definition.md".into());
        let loaded: Automation =
            serde_json::from_str(&serde_json::to_string(&automation).unwrap()).unwrap();
        assert_eq!(
            selected_expert_identity(&loaded).unwrap(),
            Some(ExpertIdentity::Local {
                name: "old-name",
                path: "/stable/definition.md",
            })
        );
    }

    #[test]
    fn automation_expert_rename_and_reused_name_cannot_rebind_selected_path() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().canonicalize().unwrap();
        let agents = cwd.join(".echo-agent/agents");
        std::fs::create_dir_all(&agents).unwrap();
        let selected_path = agents.join("stable.md");
        let raw = crate::agents_store::agents_template(
            "automation-stable-fixture".into(),
            "fixture".into(),
            "Original role".into(),
            None,
            None,
        )
        .unwrap();
        std::fs::write(&selected_path, &raw).unwrap();
        let mut automation = test_automation();
        automation.expert_name = Some("automation-stable-fixture".into());
        automation.expert_id = automation.expert_name.clone();
        automation.expert_path = Some(selected_path.to_string_lossy().into_owned());
        assert_eq!(
            resolve_selected_expert_prompt(&automation, &cwd)
                .unwrap()
                .as_deref(),
            Some("Original role")
        );
        std::fs::write(
            &selected_path,
            raw.replace("automation-stable-fixture", "automation-renamed-fixture"),
        )
        .unwrap();
        std::fs::write(
            agents.join("replacement.md"),
            raw.replace("Original role", "Other role"),
        )
        .unwrap();
        assert!(resolve_selected_expert_prompt(&automation, &cwd).is_err());
        // Explicit reselection of the renamed same file is allowed.
        automation.expert_name = Some("automation-renamed-fixture".into());
        automation.expert_id = automation.expert_name.clone();
        assert_eq!(
            resolve_selected_expert_prompt(&automation, &cwd)
                .unwrap()
                .as_deref(),
            Some("Original role")
        );
    }

    #[test]
    fn bundled_automation_survives_resource_move_and_excludes_retired_capabilities() {
        const MARKER: &str = "ECHO_CATALOG_MIGRATION_TEST_CHILD";
        if std::env::var_os(MARKER).is_none() {
            let home = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .env("ECHO_AGENT_HOME", dunce::canonicalize(home.path()).unwrap())
                .env("ECHO_AGENT_REVIEW_ISOLATED", "1")
                .env(MARKER, "1")
                .args(["--exact", concat!(module_path!(), "::bundled_automation_survives_resource_move_and_excludes_retired_capabilities")])
                .output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            return;
        }

        use echo_agent_tools::util::desktop_capabilities as catalog;
        let fixture = tempfile::tempdir().unwrap();
        let temp = dunce::canonicalize(fixture.path()).unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/desktop-capabilities");
        let bundle = temp.join("installed/desktop-capabilities");
        let old_copy = temp.join("target/debug/desktop-capabilities");
        for entry in walkdir::WalkDir::new(&source) {
            let entry = entry.unwrap();
            let target = bundle.join(entry.path().strip_prefix(&source).unwrap());
            if entry.file_type().is_dir() {
                std::fs::create_dir_all(target).unwrap();
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
        for number in 0..52 {
            let name = format!("000-retired-{number}");
            std::fs::write(
                bundle.join(format!("agents/{name}.md")),
                format!("---\nname: {name}\ndescription: Retired\n---\nOld definition"),
            )
            .unwrap();
        }
        let retired_skill = "skills/retired-catalog-test/SKILL.md";
        std::fs::create_dir_all(bundle.join(retired_skill).parent().unwrap()).unwrap();
        std::fs::write(
            bundle.join(retired_skill),
            "---\nname: retired-catalog-test\ndescription: Retired\n---\nOld skill",
        )
        .unwrap();
        crate::desktop_capabilities::register(bundle.clone(), Some(old_copy.clone())).unwrap();
        crate::desktop_capabilities::validate_packaged(bundle.parent().unwrap()).unwrap();

        let mut installed = catalog::Installations::read().unwrap();
        let expert = catalog::experts()
            .iter()
            .find(|expert| expert.id == "software-development")
            .unwrap();
        installed.set(expert.path.clone(), true);
        installed.set(PathBuf::from("agents/000-retired-0.md"), true);
        installed.set(PathBuf::from(retired_skill), true);
        let state = catalog::installation_file().unwrap();
        std::fs::create_dir_all(state.parent().unwrap()).unwrap();
        crate::paths::write_private_file(state, &installed.encode().unwrap()).unwrap();
        let cwd = temp.join("workspace");
        std::fs::create_dir(&cwd).unwrap();
        assert!(echo_agent_core::discovery::by_name_in_cwd("000-retired-0", &cwd).is_none());
        assert!(!catalog::is_available(&bundle.join(retired_skill)));

        let mut automation = test_automation();
        automation.expert_id = Some(expert.name.clone());
        automation.expert_name = Some(expert.name.clone());
        automation.expert_path = Some(old_copy.join(&expert.path).to_string_lossy().into_owned());
        automation.new_session_each_run = false;
        automation.context_generation = 4;
        automation.dedicated_session_id = Some("existing-session".into());
        write_store(&AutomationStore {
            automations: vec![automation],
            ..AutomationStore::default()
        })
        .unwrap();
        let (store, repaired) = read_store_with_repairs().unwrap();
        assert!(repaired);
        write_store(&store).unwrap();
        let mut automation = read_store().unwrap().automations.pop().unwrap();
        assert_eq!(
            automation.builtin_expert_id.as_deref(),
            Some(expert.id.as_str())
        );
        assert!(!migrate_builtin_expert(&mut automation));
        assert!(automation.expert_path.is_none());
        assert_eq!(automation.context_generation, 4);
        assert_eq!(
            automation.dedicated_session_id.as_deref(),
            Some("existing-session")
        );
        let (client, _actor) = echo_agent_acp::acp_channels();
        let context = futures::executor::block_on(resolve_execution_context(
            &client.tx,
            &automation,
            &cwd,
            "catalog-migration",
        ))
        .unwrap();
        assert!(automation_prompt(&automation, &context).contains("你是 EchoPilot 的软件开发专家"));

        let project = cwd.join(".echo-agent/agents");
        std::fs::create_dir_all(&project).unwrap();
        let shadow = project.join(format!("{}.md", expert.name));
        std::fs::copy(bundle.join(&expert.path), &shadow).unwrap();
        assert!(resolve_selected_expert_prompt(&automation, &cwd).is_err());
        automation.builtin_expert_id = None;
        automation.expert_path = Some(shadow.to_string_lossy().into_owned());
        assert!(!migrate_builtin_expert(&mut automation));
        assert!(resolve_selected_expert_prompt(&automation, &cwd)
            .unwrap()
            .is_some());
    }
}
