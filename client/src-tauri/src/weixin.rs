//! Personal Weixin remote control. Transport stays in the native process so a
//! hidden desktop window does not interrupt delivery. The channel only routes
//! to the existing session and interaction services; it owns no Agent state.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Listener, Manager, State};
use url::Url;
use uuid::Uuid;

use crate::harness::bridge::{CompleteEvent, PermissionFrontend, QuestionFrontend};
use crate::harness::state::HarnessState;
use crate::sessions::SessionSummary;

mod delivery;
use delivery::DeliveryCheck;

const API_BASE: &str = "https://ilinkai.weixin.qq.com";
const PROTOCOL_VERSION: &str = "2.4.9";
const CREDENTIAL_ACCOUNT: &str = "echoagent-weixin-personal";
const SESSION_EXPIRED: &str = "微信接口返回错误 -14";
const STATUS_CHANGED: &str = "weixin://status-changed";
const MAX_STATE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_REPLY_CHARS: usize = 3_600;
pub(crate) const MAX_REPLY_BYTES: usize = 32_000;
const MAX_INPUT_CHARS: usize = 32_000;
const TASKS_PER_PAGE: usize = 5;
const MAX_SEEN: usize = 256;
const MAX_INFLIGHT: usize = 64;
const MAX_ROUTES: usize = 256;
const MAX_OUTBOX: usize = 256;
static BINDING_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static OUTBOX_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static OUTBOX_NOTIFY: OnceLock<tokio::sync::Notify> = OnceLock::new();

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Binding {
    bot_id: String,
    user_id: String,
    base_url: String,
    active_session: Option<String>,
    allowed_workspaces: Vec<String>,
    default_workspace: Option<String>,
    shared_sessions: Vec<String>,
    access_revision: String,
    cursor: String,
    context_token: Option<String>,
    seen_ids: VecDeque<String>,
    uncommitted_ids: VecDeque<String>,
    // Preserve replay protection for an oversized or repeated poll without
    // retaining thousands of potentially long identifiers in the binding.
    #[serde(skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    uncommitted_digests: std::collections::BTreeSet<String>,
    inflight: VecDeque<InboundAttempt>,
    outbound_routes: VecDeque<(String, String)>,
    outbound_pending: VecDeque<(String, String)>,
    outbox: VecDeque<OutboundText>,
    file_outbox: VecDeque<OutboundFile>,
    assistant_requests: Vec<AssistantRequest>,
    assistant_notice_ids: VecDeque<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_reminders: Option<ProjectSubscriptions>,
    recent_codes: VecDeque<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ProjectSubscriptions {
    account: String,
    projects: std::collections::BTreeSet<String>,
}

impl Binding {
    fn subscribed(&self, account: &str, project: &str) -> bool {
        self.project_reminders
            .as_ref()
            .is_some_and(|entry| entry.account == account && entry.projects.contains(project))
    }

    fn subscribe(&mut self, account: &str, project: &str, enabled: bool) -> Result<(), String> {
        if enabled {
            let entry = self
                .project_reminders
                .get_or_insert_with(|| ProjectSubscriptions {
                    account: account.into(),
                    projects: Default::default(),
                });
            if entry.account != account {
                return Err("微信提醒已关联其他组织账号，请用本人的微信重新扫码绑定".into());
            }
            entry.projects.insert(project.into());
        } else if self.subscribed(account, project) {
            if let Some(entry) = &mut self.project_reminders {
                entry.projects.remove(project);
            }
            self.outbox.retain(|item| {
                !item.project_access.as_ref().is_some_and(|access| {
                    access.reminder.is_some()
                        && access.projects.iter().any(|binding| {
                            binding.account_id == account && binding.project_id == project
                        })
                })
            });
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
enum AssistantRequest {
    Current {
        prompt: String,
        session: String,
        process: Uuid,
    },
    Legacy(String, String),
}

impl Binding {
    fn matches_poll(&self, start: &Binding) -> bool {
        self.bot_id == start.bot_id && self.user_id == start.user_id && self.cursor == start.cursor
    }

    fn inbound_digest(id: &str) -> String {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(id.as_bytes()))
    }

    fn already_processed(&self, id: &str) -> bool {
        self.seen_ids
            .iter()
            .chain(&self.uncommitted_ids)
            .any(|old| old == id)
            || (!self.uncommitted_digests.is_empty()
                && self.uncommitted_digests.contains(&Self::inbound_digest(id)))
    }

    fn check_inbound_capacity(&self) -> Result<(), String> {
        if self.inflight.len() >= MAX_INFLIGHT {
            return Err("微信待确认指令过多，暂缓接收新指令".into());
        }
        Ok(())
    }

    fn record_inbound(&mut self, id: &str) -> Result<(), String> {
        if !valid_inbound_id(id) || self.already_processed(id) {
            return Err("微信消息编号缺失或已处理".into());
        }
        self.check_inbound_capacity()?;
        self.uncommitted_ids.push_back(id.to_owned());
        // Only the most recent MAX_SEEN ids survive commit_poll. Earlier ids
        // still need to be recognized until the cursor is durably advanced.
        while self.uncommitted_ids.len() > MAX_SEEN {
            if let Some(old) = self.uncommitted_ids.pop_front() {
                self.uncommitted_digests.insert(Self::inbound_digest(&old));
            }
        }
        Ok(())
    }

    fn commit_poll(&mut self, cursor: &str) {
        if self.cursor == cursor {
            return;
        }
        self.cursor = cursor.into();
        self.uncommitted_digests.clear();
        self.seen_ids.append(&mut self.uncommitted_ids);
        while self.seen_ids.len() > MAX_SEEN {
            self.seen_ids.pop_front();
        }
    }
}

impl AssistantRequest {
    fn prompt(&self) -> &str {
        match self {
            Self::Current { prompt, .. } | Self::Legacy(prompt, _) => prompt,
        }
    }

    fn session(&self) -> &str {
        match self {
            Self::Current { session, .. } | Self::Legacy(_, session) => session,
        }
    }

    fn belongs_to(&self, process_id: Uuid) -> bool {
        matches!(self, Self::Current { process, .. } if *process == process_id)
    }
}

fn assistant_process_id() -> Uuid {
    static PROCESS: OnceLock<Uuid> = OnceLock::new();
    *PROCESS.get_or_init(Uuid::now_v7)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboundText {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    check: Option<DeliveryCheck>,
    // Direct replies are bound to the request's access revision. Background
    // updates and queues from older versions still require an explicit share.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reply_revision: Option<String>,
    client_id: String,
    text: String,
    session_id: Option<String>,
    context_token: Option<String>,
    request_code: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    echo_update_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_access: Option<ProjectReplyAccess>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectReplySource {
    session_id: String,
    binding: crate::org::ProjectSessionBinding,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectReplyAccess {
    // Retry temporary validation failures without making old notifications evergreen.
    #[serde(default)]
    expires_at: Option<i64>,
    revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reminder: Option<(crate::project_reminders::Kind, String)>,
    #[serde(default)]
    catalog_only: bool,
    // Retain session-based authorization for replies queued by earlier versions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sources: Vec<ProjectReplySource>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    projects: Vec<crate::org::ProjectSessionBinding>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboundAttempt {
    message_id: String,
    description: String,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct PromptAuthorization {
    bot_id: String,
    user_id: String,
    access_revision: String,
}

impl PromptAuthorization {
    fn from_binding(binding: &Binding) -> Self {
        Self {
            bot_id: binding.bot_id.clone(),
            user_id: binding.user_id.clone(),
            access_revision: binding.access_revision.clone(),
        }
    }

    pub(crate) fn assistant_audience(&self) -> String {
        use sha2::{Digest, Sha256};
        let identity = (&self.bot_id, &self.user_id, &self.access_revision);
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&identity).expect("serializable identity"))
        )
    }

    pub(crate) fn check_session(&self, app: &AppHandle, id: &str) -> Result<(), String> {
        self.with_session(app, id, |_, _| Ok(()))
    }

    pub(crate) fn check_task(&self, app: &AppHandle, id: &str) -> Result<(), String> {
        self.with_task(app, id, |_, _| Ok(()))
    }

    fn check_interaction(&self, app: &AppHandle, session_id: &str) -> Result<(), String> {
        let audience = self.assistant_audience();
        if crate::assistant::is_assistant_session(session_id)
            && crate::assistant::prompt_audience(session_id).as_deref() != Some(audience.as_str())
        {
            return Err("此操作须在桌面对话中确认".into());
        }
        // Synchronize with enqueue before reading admission. A desktop task
        // may send its own interactions only when explicitly shared.
        self.with_task(app, session_id, |binding, cwd| {
            if has_session_share(binding, session_id, cwd)
                || app
                    .state::<WeixinState>()
                    .assistant_turns
                    .lock()
                    .unwrap()
                    .get(session_id)
                    .is_some_and(|turn| turn.is_active_for(self))
            {
                Ok(())
            } else {
                Err("请在桌面确认此操作".into())
            }
        })
    }

    fn require_current(&self, binding: &Binding) -> Result<(), String> {
        if self.bot_id != binding.bot_id || self.user_id != binding.user_id {
            return Err("微信绑定已变化".into());
        }
        if self.access_revision != binding.access_revision {
            return Err("微信访问授权已变化，请确认任务后重新发送".into());
        }
        Ok(())
    }

    fn with_binding<T>(
        &self,
        run: impl FnOnce(&Binding) -> Result<T, String>,
    ) -> Result<T, String> {
        let _guard = BINDING_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let binding = load_binding()?.ok_or("微信已解除绑定")?;
        self.require_current(&binding)?;
        run(&binding)
    }

    fn with_session<T>(
        &self,
        app: &AppHandle,
        session_id: &str,
        run: impl FnOnce(&Binding, &Path) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_task(app, session_id, |binding, cwd| {
            if !has_session_share(binding, session_id, cwd) {
                return Err(
                    "此任务未开启文件读取或后台通知，请在桌面 Echo 的微信设置中管理".into(),
                );
            }
            run(binding, cwd)
        })
    }

    fn with_task<T>(
        &self,
        app: &AppHandle,
        session_id: &str,
        run: impl FnOnce(&Binding, &Path) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_binding(|binding| {
            let session =
                crate::sessions::find_session_summary(session_id)?.ok_or("会话不存在或已归档")?;
            let access = app.state::<crate::shell_fs::FilesystemAccess>();
            let workspace = task_session_workspace(binding, &session, &access)
                .ok_or("当前任务不可用或本机无法访问其工作区")?;
            run(binding, &workspace)
        })
    }

    pub(crate) fn enqueue<T>(
        &self,
        app: &AppHandle,
        session_id: &str,
        workspace: &Path,
        enqueue: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        // Revocation and the synchronous ACP enqueue use the same lock. The
        // completion future does not keep the lock or delay access changes.
        self.with_task(app, session_id, |_, current_workspace| {
            if workspace != current_workspace {
                return Err("会话工作区已变化，请重新选择任务".into());
            }
            enqueue()
        })
    }
}

fn rotate_access_revision(binding: &mut Binding) {
    binding.access_revision = Uuid::now_v7().to_string();
}

#[derive(Clone, Debug)]
struct Login {
    qrcode: String,
    base_url: String,
    created: Instant,
}

#[derive(Clone, Debug)]
enum PendingKind {
    Permission {
        allow: Option<String>,
        deny: Option<String>,
        target: Option<String>,
    },
    Question {
        questions: Vec<String>,
    },
    Plan {
        can_approve: bool,
    },
}

#[derive(Clone, Debug)]
struct Pending {
    request_id: String,
    session_id: String,
    kind: PendingKind,
}

impl Pending {
    async fn check_access(
        &self,
        app: &AppHandle,
        auth: &PromptAuthorization,
    ) -> Result<(), String> {
        // Echo can request approval for a different task. Check both the
        // conversation and the task whose title or file the preview reveals.
        if let PendingKind::Permission {
            target: Some(id), ..
        } = &self.kind
        {
            crate::org::require_assistant_task_access(app, id).await?;
            auth.check_task(app, id)?;
        }
        crate::org::require_assistant_task_access(app, &self.session_id).await?;
        auth.check_interaction(app, &self.session_id)
    }
}

#[derive(Default)]
struct InteractionCodes {
    active: HashMap<String, Pending>,
    recent: VecDeque<String>,
    audience: Option<String>,
    // A bare or quoted reply only targets approvals already shown in WeChat.
    shown: HashMap<String, ApprovalDelivery>,
}

struct ApprovalDelivery {
    client_id: String,
    message_id: Option<String>,
    presented: bool,
}

impl InteractionCodes {
    fn lookup(&self, auth: &PromptAuthorization, code: &str) -> Option<&Pending> {
        if self.audience.as_deref()? != auth.assistant_audience() {
            return None;
        }
        self.active.get(code)
    }

    fn register(&mut self, binding: &Binding, pending: Pending) -> String {
        let audience = PromptAuthorization::from_binding(binding).assistant_audience();
        if self.audience.as_deref() != Some(audience.as_str()) {
            self.active.clear();
            self.shown.clear();
            self.audience = Some(audience);
        }
        if let Some((code, _)) = self.active.iter().find(|(_, old)| {
            old.request_id == pending.request_id && old.session_id == pending.session_id
        }) {
            return code.clone();
        }
        let mut code = String::new();
        while code.is_empty()
            || self.active.contains_key(&code)
            || self.recent.contains(&code)
            || binding.recent_codes.contains(&code)
            || binding
                .outbox
                .iter()
                .any(|entry| entry.request_code.as_ref() == Some(&code))
        {
            code = Uuid::now_v7().simple().to_string()[28..].to_ascii_uppercase();
        }
        self.recent.push_back(code.clone());
        if self.recent.len() > MAX_ROUTES {
            self.recent.pop_front();
        }
        self.active.insert(code.clone(), pending);
        code
    }

    fn close(&mut self, id: &str) {
        self.active.retain(|_, entry| entry.request_id != id);
        self.shown.retain(|code, _| self.active.contains_key(code));
    }

    fn track_delivery(&mut self, binding: &Binding, code: &str, request_id: &str, client_id: &str) {
        let audience = PromptAuthorization::from_binding(binding).assistant_audience();
        if self.audience.as_deref() == Some(audience.as_str())
            && self
                .active
                .get(code)
                .is_some_and(|pending| pending.request_id == request_id)
        {
            self.shown
                .entry(code.into())
                .or_insert_with(|| ApprovalDelivery {
                    client_id: client_id.into(),
                    message_id: None,
                    presented: false,
                });
        }
    }

    fn mark_presented(&mut self, binding: &Binding, client_id: &str, message_id: Option<String>) {
        let audience = PromptAuthorization::from_binding(binding).assistant_audience();
        if self.audience.as_deref() != Some(audience.as_str()) {
            return;
        }
        if let Some(delivery) = self
            .shown
            .values_mut()
            .find(|delivery| delivery.client_id == client_id)
        {
            delivery.presented = true;
            if message_id.is_some() {
                delivery.message_id = message_id;
            }
        }
    }

    fn permission_code(
        &self,
        binding: &Binding,
        verb: &str,
        code: Option<&str>,
        reference: Option<&Value>,
    ) -> Result<String, String> {
        let audience = PromptAuthorization::from_binding(binding).assistant_audience();
        if self.audience.as_deref() != Some(audience.as_str()) {
            return Err("当前没有待处理的确认。".into());
        }
        let quoted_id = reference
            .and_then(|value| value.get("svr_id"))
            .and_then(protocol_id);
        if reference.is_some() {
            let quoted = quoted_id
                .as_ref()
                .and_then(|id| {
                    self.shown.iter().find_map(|(candidate, delivery)| {
                        (delivery.message_id.as_ref() == Some(id)).then_some(candidate)
                    })
                })
                .ok_or("这条引用没有对应的待确认操作，请回复消息里的确认号。")?;
            if code.is_some_and(|code| code != quoted) {
                return Err("引用消息与确认号不一致，请重新选择。".into());
            }
            return Ok(quoted.clone());
        }
        if let Some(code) = code {
            return Ok(code.into());
        }
        let mut candidates = self
            .active
            .iter()
            .filter(|(_, pending)| matches!(pending.kind, PendingKind::Permission { .. }));
        match (candidates.next(), candidates.next()) {
            (Some((code, _)), None)
                if self
                    .shown
                    .get(code)
                    .is_some_and(|delivery| delivery.presented) =>
            {
                Ok(code.clone())
            }
            (Some(_), Some(_)) => Err(format!(
                "有多项操作待确认。请引用对应消息回复，或回复“{verb} 确认号”。"
            )),
            _ => Err("当前没有可直接回复的确认，请查看待确认消息。".into()),
        }
    }
}

fn permission_reply(input: &str) -> Option<(&str, Option<String>)> {
    let mut parts = input.split_whitespace();
    let verb = parts.next()?;
    if !matches!(verb, "允许" | "拒绝") {
        return None;
    }
    let code = parts.next();
    if parts.next().is_some()
        || code.is_some_and(|code| {
            !matches!(code.len(), 4 | 8) || !code.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    {
        return None;
    }
    Some((verb, code.map(str::to_ascii_uppercase)))
}

#[derive(Default)]
pub(crate) struct WeixinState {
    login: Mutex<Option<Login>>,
    login_generation: AtomicU64,
    worker: Mutex<Option<JoinHandle<()>>>,
    outbox_worker: Mutex<Option<JoinHandle<()>>>,
    connection: Mutex<Connection>,
    output: Mutex<HashMap<(String, String), ReplyOutput>>,
    pending: Mutex<InteractionCodes>,
    assistant_turns: Mutex<HashMap<String, AssistantTurn>>,
    prompt_gates: Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
}

#[derive(Default)]
struct Connection {
    generation: u64,
    running: bool,
    last_success: Option<SystemTime>,
    last_error: Option<String>,
    outbox_error: Option<String>,
    paused_until: Option<Instant>,
}

impl Connection {
    fn reset(&mut self, running: bool) -> u64 {
        *self = Self {
            generation: self.generation + 1,
            running,
            ..Default::default()
        };
        self.generation
    }

    fn pause_remaining(&self) -> Option<Duration> {
        self.paused_until
            .and_then(|until| until.checked_duration_since(Instant::now()))
    }

    // Ignore late responses from the previous QR login. Compare only the state
    // visible to the user so an ordinary successful poll emits no event.
    fn update(&mut self, generation: u64, change: impl FnOnce(&mut Self)) -> bool {
        if self.generation != generation {
            return false;
        }
        let before = self.status(true, true);
        change(self);
        self.status(true, true) != before
    }

    fn report(&mut self, outbox: bool, error: Option<String>) {
        if error.as_deref() == Some(SESSION_EXPIRED) {
            self.paused_until = Some(Instant::now() + Duration::from_secs(3600));
            self.last_error = None;
            self.outbox_error = None;
        } else if outbox {
            self.outbox_error = error;
        } else {
            if error.is_none() {
                self.last_success = Some(SystemTime::now());
                if self.pause_remaining().is_none() {
                    self.paused_until = None;
                }
            }
            self.last_error = error;
        }
    }

    fn status(&self, binding_present: bool, has_credential: bool) -> ConnectionStatus {
        let connected = binding_present && has_credential;
        let session_expired = connected && self.paused_until.is_some();
        let last_error = if session_expired {
            Some("微信会话已失效，可重新扫码绑定".into())
        } else {
            self.last_error
                .as_ref()
                .or(self.outbox_error.as_ref())
                .cloned()
        };
        let healthy = connected && self.running && last_error.is_none();
        ConnectionStatus {
            binding_present,
            connected,
            connecting: healthy && self.last_success.is_none(),
            session_expired,
            online: healthy
                && self.last_success.is_some_and(|instant| {
                    instant
                        .elapsed()
                        .is_ok_and(|age| age < Duration::from_secs(90))
                }),
            last_error,
        }
    }
}

#[derive(Default)]
struct ReplyOutput {
    filter: echo_agent_memory::text_utils::PublicText,
    text: String,
    private: bool,
}

impl ReplyOutput {
    fn push(&mut self, text: &str, private: bool) {
        self.private |= private;
        if self.private {
            self.text.clear();
        } else if self.text.len() < MAX_REPLY_BYTES {
            let public = self.filter.push(text);
            let end =
                public.floor_char_boundary((MAX_REPLY_BYTES - self.text.len()).min(public.len()));
            self.text.push_str(&public[..end]);
        }
    }

    fn finish(mut self) -> Option<String> {
        if self.private {
            return None;
        }
        self.text.push_str(&self.filter.finish());
        (!self.text.trim().is_empty()).then_some(self.text)
    }
}

struct AssistantTurn {
    check: DeliveryCheck,
    prompt_id: String,
    authorization: PromptAuthorization,
    admitted: bool,
    send_created_text: bool,
    files: Vec<crate::assistant::DeliveryFile>,
    project_access: Option<ProjectReplyAccess>,
    _completion: tokio::sync::oneshot::Sender<()>,
}

impl AssistantTurn {
    fn is_active_for(&self, auth: &PromptAuthorization) -> bool {
        self.admitted && &self.authorization == auth
    }
}

pub(crate) fn scope_project_reply(
    app: &AppHandle,
    session_id: &str,
    prompt_id: &str,
    audience: &str,
    projects: Vec<crate::org::ProjectSessionBinding>,
    catalog_only: bool,
) -> Result<(), String> {
    let authorization = assistant_authorization(audience)?;
    let state = app.state::<WeixinState>();
    let mut turns = state.assistant_turns.lock().unwrap();
    let turn = turns
        .get_mut(session_id)
        .filter(|turn| {
            turn.prompt_id == prompt_id && turn.authorization.assistant_audience() == audience
        })
        .ok_or("微信查询回合已结束")?;
    let access = turn
        .project_access
        .get_or_insert_with(|| ProjectReplyAccess {
            expires_at: ProjectReplyAccess::expires(),
            revision: authorization.access_revision,
            reminder: None,
            catalog_only,
            sources: Vec::new(),
            projects: Vec::new(),
        });
    for project in projects {
        if !access.projects.contains(&project) {
            access.projects.push(project);
        }
    }
    Ok(())
}

pub(crate) fn assistant_audience() -> Result<Option<String>, String> {
    Ok(load_binding()?
        .map(|binding| PromptAuthorization::from_binding(&binding).assistant_audience()))
}

pub(crate) fn assistant_authorization(audience: &str) -> Result<PromptAuthorization, String> {
    let binding = load_binding()?.ok_or("微信已解除绑定")?;
    let authorization = PromptAuthorization::from_binding(&binding);
    if authorization.assistant_audience() != audience {
        return Err("微信连接或授权已变化，请重新打开助理".into());
    }
    Ok(authorization)
}

pub(crate) fn assistant_sessions(
    app: &AppHandle,
    audience: &str,
) -> Result<Vec<SessionSummary>, String> {
    assistant_authorization(audience)?.with_binding(|binding| Ok(accessible_sessions(app, binding)))
}

pub(crate) fn request_handoff(
    audience: &str,
    session: &str,
    id: &str,
    title: &str,
    detail: &str,
    files: &[String],
) -> Result<(), String> {
    let binding = load_binding()?.ok_or("微信已解除绑定")?;
    if PromptAuthorization::from_binding(&binding).assistant_audience() != audience {
        return Err("微信绑定或授权已变化".into());
    }
    if files.is_empty() {
        let text = format!("{title}\n{detail}\n\n回复“确认助理 {id}”执行，或“拒绝助理 {id}”取消。");
        return queue_text(&binding, &text, Some(session), None);
    }
    let list = files
        .iter()
        .enumerate()
        .map(|(index, name)| format!("{}. {name}", index + 1))
        .collect::<Vec<_>>()
        .join("\n");
    let text = format!("{title}\n{detail}\n\n本轮附件\n{list}\n仅交给本人任务，不向团队发布。\n回复“确认助理 {id} 1”选择第 1 个，多个编号用逗号分隔。回复“拒绝助理 {id}”取消。");
    queue_text(&binding, &text, Some(session), None)
}

fn handoff_reply(code: &str) -> Result<(&str, Option<Vec<usize>>), String> {
    let Some((id, selection)) = code.trim().split_once(char::is_whitespace) else {
        return Ok((code.trim(), None));
    };
    let indices = selection
        .split([',', '，', '、'])
        .map(|value| {
            value
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|&index| (1..=crate::shell_fs::MAX_ATTACHMENT_COUNT).contains(&index))
                .ok_or("请用逗号分隔本轮附件编号")
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((id, Some(indices)))
}

struct WorkerGuard {
    app: AppHandle,
    generation: u64,
    outbox: bool,
}

impl WorkerGuard {
    fn is_current(&self) -> bool {
        self.app
            .state::<WeixinState>()
            .connection
            .lock()
            .unwrap()
            .generation
            == self.generation
    }

    async fn wait_if_paused(&self) -> bool {
        let pause = self
            .app
            .state::<WeixinState>()
            .connection
            .lock()
            .unwrap()
            .pause_remaining();
        if let Some(remaining) = pause {
            tokio::time::sleep(remaining.min(Duration::from_secs(30))).await;
        }
        pause.is_some()
    }

    fn update(&self, change: impl FnOnce(&mut Connection)) {
        let state = self.app.state::<WeixinState>();
        if state
            .connection
            .lock()
            .unwrap()
            .update(self.generation, change)
        {
            let _ = self.app.emit(STATUS_CHANGED, ());
        }
    }

    fn report(&self, error: Option<String>) {
        self.update(|connection| connection.report(self.outbox, error));
    }
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.update(|connection| connection.running = false);
    }
}

#[derive(PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionStatus {
    binding_present: bool,
    connected: bool,
    connecting: bool,
    session_expired: bool,
    online: bool,
    last_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WeixinStatus {
    #[serde(flatten)]
    connection: ConnectionStatus,
    bot_id: Option<String>,
    active_session: Option<String>,
    active_session_title: Option<String>,
    allowed_workspaces: Vec<String>,
    default_workspace: Option<String>,
    shared_sessions: Vec<SharedSession>,
    pending_replies: usize,
    context_ready: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedSession {
    session_id: String,
    title: String,
    cwd: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QrStart {
    qr_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QrPoll {
    status: String,
    connected: bool,
}

fn state_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("weixin-channel.json")
}

fn load_binding() -> Result<Option<Binding>, String> {
    let path = state_path();
    match std::fs::metadata(&path) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取微信通道配置失败：{error}")),
    }
    let raw = crate::shell_fs::read_regular_file_bounded(&path, MAX_STATE_BYTES)?;
    let binding: Binding =
        serde_json::from_slice(&raw).map_err(|error| format!("微信通道配置无效：{error}"))?;
    if binding.bot_id.is_empty() || binding.user_id.is_empty() {
        return Err("微信通道配置缺少绑定身份".into());
    }
    validate_base_url(&binding.base_url)?;
    Ok(Some(binding))
}

fn save_binding(binding: &Binding) -> Result<(), String> {
    let raw = serde_json::to_vec_pretty(binding)
        .map_err(|error| format!("序列化微信通道配置失败：{error}"))?;
    if raw.len() as u64 > MAX_STATE_BYTES {
        return Err("微信通道配置超出容量限制".into());
    }
    crate::paths::write_private_file(&state_path(), &raw)
}

fn mutate_binding<F>(change: F) -> Result<Binding, String>
where
    F: FnOnce(&mut Binding) -> Result<(), String>,
{
    let _guard = BINDING_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let mut binding = load_binding()?.ok_or("请先绑定微信")?;
    change(&mut binding)?;
    save_binding(&binding)?;
    Ok(binding)
}

fn validate_base_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "微信服务器地址无效".to_string())?;
    let host = url.host_str().ok_or("微信服务器地址缺少主机名")?;
    if url.scheme() != "https"
        || !(host == "weixin.qq.com" || host.ends_with(".weixin.qq.com"))
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("微信服务器地址不在允许的 HTTPS 域名内".into());
    }
    Ok(url)
}

fn api_url(base: &str, path: &str) -> Result<Url, String> {
    validate_base_url(base)?
        .join(path)
        .map_err(|_| "无法构造微信接口地址".to_string())
}

fn api_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("初始化微信连接失败：{error}"))
}

fn client_version() -> u32 {
    // Weixin's protocol uses a 0x00MMNNPP channel-version header.
    (2 << 16) | (4 << 8) | 9
}

fn uin_header() -> String {
    let value = Uuid::now_v7().as_u128() as u32;
    base64::engine::general_purpose::STANDARD.encode(value.to_string())
}

async fn api_post(
    base: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let url = api_url(base, path)?;
    let mut request = api_client(timeout)?
        .post(url)
        .header("AuthorizationType", "ilink_bot_token")
        .header("X-WECHAT-UIN", uin_header())
        .header("iLink-App-Id", "bot")
        .header("iLink-App-ClientVersion", client_version().to_string())
        .json(&body);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            "微信连接超时".into()
        } else {
            format!("微信连接失败：{error}")
        }
    })?;
    if !response.status().is_success() {
        return Err(format!("微信接口返回 HTTP {}", response.status()));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| "微信接口返回格式无效".to_string())?;
    let ret = value.get("ret").and_then(Value::as_i64).unwrap_or(0);
    let errcode = value.get("errcode").and_then(Value::as_i64).unwrap_or(0);
    if errcode == -14 || ret == -14 {
        return Err(SESSION_EXPIRED.into());
    }
    if ret != 0 || errcode != 0 {
        return Err(format!(
            "微信接口返回错误 {}",
            if errcode != 0 { errcode } else { ret }
        ));
    }
    Ok(value)
}

async fn api_get(base: &str, path: &str, timeout: Duration) -> Result<Value, String> {
    let url = api_url(base, path)?;
    let response = api_client(timeout)?
        .get(url)
        .header("iLink-App-Id", "bot")
        .header("iLink-App-ClientVersion", client_version().to_string())
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "微信扫码状态检查超时".into()
            } else {
                format!("微信扫码状态检查失败：{error}")
            }
        })?;
    if !response.status().is_success() {
        return Err(format!("微信扫码状态接口返回 HTTP {}", response.status()));
    }
    response
        .json()
        .await
        .map_err(|_| "微信扫码状态格式无效".to_string())
}

fn base_info() -> Value {
    json!({"channel_version": PROTOCOL_VERSION, "bot_agent": format!("EchoAgent/{}", env!("CARGO_PKG_VERSION"))})
}

fn cdn_url(media: &Value) -> Result<Url, String> {
    let raw = if let Some(full) = media
        .get("full_url")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
    {
        full.to_string()
    } else {
        let query = media
            .get("encrypt_query_param")
            .and_then(Value::as_str)
            .ok_or("附件缺少下载地址")?;
        format!(
            "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param={}",
            urlencoding::encode(query)
        )
    };
    let url = Url::parse(&raw).map_err(|_| "微信附件地址无效")?;
    let host = url.host_str().ok_or("微信附件地址缺少主机名")?;
    if url.scheme() != "https"
        || !(host == "weixin.qq.com" || host.ends_with(".weixin.qq.com"))
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("微信附件下载地址不在允许的域名内".into());
    }
    Ok(url)
}

// cipher 0.4's in-place block API uses generic-array 0.14 internally.
#[allow(deprecated)]
fn decrypt_media(mut bytes: Vec<u8>, raw_key: &str, hex_key: bool) -> Result<Vec<u8>, String> {
    let decoded = if hex_key {
        hex::decode(raw_key).map_err(|_| "微信附件密钥无效")?
    } else {
        base64::engine::general_purpose::STANDARD
            .decode(raw_key)
            .map_err(|_| "微信附件密钥无效")?
    };
    let key = if decoded.len() == 32 && decoded.iter().all(|b| b.is_ascii_hexdigit()) {
        hex::decode(&decoded).map_err(|_| "微信附件密钥无效")?
    } else {
        decoded
    };
    if key.len() != 16 || bytes.is_empty() || !bytes.len().is_multiple_of(16) {
        return Err("微信附件加密格式无效".into());
    }
    let cipher = aes::Aes128::new_from_slice(&key).map_err(|_| "微信附件密钥无效")?;
    for block in bytes.as_chunks_mut::<16>().0 {
        cipher.decrypt_block(aes::cipher::generic_array::GenericArray::from_mut_slice(
            block,
        ));
    }
    let padding = *bytes.last().unwrap() as usize;
    if padding == 0
        || padding > 16
        || !bytes[bytes.len() - padding..]
            .iter()
            .all(|b| *b as usize == padding)
    {
        return Err("微信附件解密校验失败".into());
    }
    bytes.truncate(bytes.len() - padding);
    Ok(bytes)
}

#[allow(deprecated)]
fn encrypt_media(mut bytes: Vec<u8>, key: &[u8; 16]) -> Result<Vec<u8>, String> {
    let padding = 16 - bytes.len() % 16;
    bytes.extend(std::iter::repeat_n(padding as u8, padding));
    let cipher = aes::Aes128::new_from_slice(key).map_err(|_| "微信附件密钥无效")?;
    for block in bytes.as_chunks_mut::<16>().0 {
        cipher.encrypt_block(aes::cipher::generic_array::GenericArray::from_mut_slice(
            block,
        ));
    }
    Ok(bytes)
}

async fn send_workspace_file(
    app: &AppHandle,
    authorization: &PromptAuthorization,
    session_id: &str,
    relative: &str,
) -> Result<(), String> {
    use std::path::Component;
    crate::org::require_assistant_task_access(app, session_id).await?;
    let root =
        authorization.with_session(app, session_id, |_, workspace| Ok(workspace.to_path_buf()))?;
    let relative = PathBuf::from(relative.trim());
    if relative.as_os_str().is_empty()
        || relative.is_absolute()
        || relative.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err("请使用当前工作区内的相对文件路径".into());
    }
    let candidate = root.join(&relative);
    let path = candidate.canonicalize().map_err(|_| "文件不存在")?;
    let metadata = std::fs::symlink_metadata(&candidate).map_err(|_| "文件不存在")?;
    if !path.starts_with(&root) || !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("只能发送当前工作区内的普通文件".into());
    }
    if metadata.len() > crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES {
        return Err("文件不能超过 20 MB".into());
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("文件名无效")?;
    let delivery = crate::assistant::DeliveryFile {
        path: path.to_string_lossy().into_owned(),
        name: name.into(),
        sha256: None,
    };
    queue_delivery(
        app,
        session_id,
        &delivery,
        authorization,
        FileGrant::WorkspaceFile,
        false,
        None,
    )
    .await
    .map(|_| ())
}

async fn upload_file(
    binding: &Binding,
    name: &str,
    bytes: Vec<u8>,
    recheck: impl std::future::Future<Output = Result<bool, String>> + Send,
) -> Result<Option<Value>, String> {
    use md5::Digest;
    let is_image = matches!(
        Path::new(name)
            .extension()
            .and_then(|v| v.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp")
    ) && image::guess_format(&bytes).is_ok();
    let mut key = [0_u8; 16];
    let mut file_key = [0_u8; 16];
    getrandom::fill(&mut key).map_err(|_| "无法生成微信附件密钥")?;
    getrandom::fill(&mut file_key).map_err(|_| "无法生成微信附件标识")?;
    let size = bytes.len();
    let digest = hex::encode(md5::Md5::digest(&bytes));
    let encrypted = encrypt_media(bytes, &key)?;
    let encrypted_size = encrypted.len();
    let response = api_post(
        &binding.base_url,
        "ilink/bot/getuploadurl",
        Some(&token()?),
        json!({
            "filekey": hex::encode(file_key), "media_type": if is_image { 1 } else { 3 },
            "to_user_id": binding.user_id, "rawsize": size, "rawfilemd5": digest,
            "filesize": encrypted_size, "no_need_thumb": true, "aeskey": hex::encode(key),
            "base_info": base_info()
        }),
        Duration::from_secs(15),
    )
    .await?;
    let upload_url = if let Some(full) = response
        .get("upload_full_url")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
    {
        Url::parse(full).map_err(|_| "微信上传地址无效")?
    } else {
        let query = response
            .get("upload_param")
            .and_then(Value::as_str)
            .ok_or("微信未返回上传地址")?;
        Url::parse_with_params(
            "https://novac2c.cdn.weixin.qq.com/c2c/upload",
            &[
                ("encrypted_query_param", query),
                ("filekey", &hex::encode(file_key)),
            ],
        )
        .map_err(|_| "微信上传地址无效")?
    };
    let host = upload_url.host_str().ok_or("微信上传地址无效")?;
    if upload_url.scheme() != "https"
        || !(host == "weixin.qq.com" || host.ends_with(".weixin.qq.com"))
    {
        return Err("微信上传地址不在允许的域名内".into());
    }
    if !recheck.await? {
        return Ok(None);
    }
    let upload = api_client(Duration::from_secs(60))?
        .post(upload_url)
        .header("Content-Type", "application/octet-stream")
        .body(encrypted)
        .send()
        .await
        .map_err(|e| format!("上传微信附件失败：{e}"))?;
    if !upload.status().is_success() {
        return Err(format!("微信附件上传返回 HTTP {}", upload.status()));
    }
    let query = upload
        .headers()
        .get("x-encrypted-param")
        .and_then(|v| v.to_str().ok())
        .ok_or("微信附件上传缺少下载参数")?;
    Ok(Some(uploaded_file_item(
        name,
        is_image,
        size,
        encrypted_size,
        query,
        &key,
    )))
}

fn uploaded_file_item(
    name: &str,
    is_image: bool,
    size: usize,
    encrypted_size: usize,
    query: &str,
    key: &[u8; 16],
) -> Value {
    let key64 = base64::engine::general_purpose::STANDARD.encode(hex::encode(key));
    if is_image {
        json!({"type": 2, "image_item": {"media": {"encrypt_query_param": query, "aes_key": key64, "encrypt_type": 1}, "mid_size": encrypted_size}})
    } else {
        json!({"type": 4, "file_item": {"media": {"encrypt_query_param": query, "aes_key": key64, "encrypt_type": 1}, "file_name": name, "len": size.to_string()}})
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboundFile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    check: Option<DeliveryCheck>,
    client_id: String,
    session_id: String,
    name: String,
    sha256: String,
    access_revision: String,
    context_token: Option<String>,
    desktop_grant: bool,
    #[serde(default)]
    task_result: bool,
    awaiting_receipt: bool,
    #[serde(default)]
    receipt_since: i64,
    #[serde(default)]
    confirmed: bool,
}

fn outbox_file_path(data_dir: &Path, client_id: &str) -> Result<PathBuf, String> {
    let id = Uuid::parse_str(client_id).map_err(|_| "无效的微信附件编号")?;
    if id.to_string() != client_id {
        return Err("无效的微信附件编号".into());
    }
    Ok(data_dir.join("weixin-outbox").join(client_id))
}

pub(crate) async fn queue_desktop_file(
    app: &AppHandle,
    session_id: &str,
    file: &crate::assistant::DeliveryFile,
    split_original: bool,
) -> Result<usize, String> {
    let binding = load_binding()?.ok_or("请先在设置中绑定微信")?;
    queue_delivery(
        app,
        session_id,
        file,
        &PromptAuthorization::from_binding(&binding),
        FileGrant::Desktop,
        split_original,
        None,
    )
    .await
}

pub(crate) async fn queue_authorized_file(
    app: &AppHandle,
    session_id: &str,
    file: &crate::assistant::DeliveryFile,
    audience: &str,
) -> Result<usize, String> {
    queue_delivery(
        app,
        session_id,
        file,
        &assistant_authorization(audience)?,
        FileGrant::TaskResult,
        true,
        None,
    )
    .await
}

const MAX_QUEUED_FILES: usize = 24;
const MAX_LARGE_FILE: u64 = 200 * 1024 * 1024;
static FILE_STAGING: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

#[derive(Clone, Copy, PartialEq, Eq)]
enum FileGrant {
    Desktop,
    TaskResult,
    WorkspaceFile,
}

async fn queue_delivery(
    app: &AppHandle,
    session_id: &str,
    file: &crate::assistant::DeliveryFile,
    authorization: &PromptAuthorization,
    grant: FileGrant,
    split_original: bool,
    check: Option<DeliveryCheck>,
) -> Result<usize, String> {
    let check = match check {
        Some(check) => check,
        None => DeliveryCheck::capture(&authorization.access_revision, Some(session_id))?,
    };
    let staging = FILE_STAGING.get_or_init(Default::default).lock().await;
    let app = app.clone();
    let session_id = session_id.to_owned();
    let file = file.clone();
    let authorization = authorization.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _staging = staging;
        stage_file_delivery(
            &app,
            &session_id,
            &file,
            &authorization,
            grant,
            split_original,
            check,
        )
    })
    .await
    .map_err(|error| format!("准备微信附件失败：{error}"))?
}

fn stage_file_delivery(
    app: &AppHandle,
    session_id: &str,
    file: &crate::assistant::DeliveryFile,
    authorization: &PromptAuthorization,
    grant: FileGrant,
    split_original: bool,
    check: DeliveryCheck,
) -> Result<usize, String> {
    use sha2::{Digest, Sha256};
    let check_path = |_: &Binding, root: &Path| {
        crate::document_verification::workspace_path(root, &file.path).map(|_| ())
    };
    match grant {
        FileGrant::Desktop => (),
        FileGrant::TaskResult => authorization.with_task(app, session_id, check_path)?,
        FileGrant::WorkspaceFile => authorization.with_session(app, session_id, check_path)?,
    }
    if file.name.is_empty()
        || file
            .name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
    {
        return Err("文件名无效".into());
    }
    let original_path = Path::new(&file.path);
    let limit = crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES as usize;
    let bytes = crate::shell_fs::read_regular_file_bounded(original_path, MAX_LARGE_FILE)?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    if file
        .sha256
        .as_ref()
        .is_some_and(|expected| expected != &sha256)
    {
        return Err("文件内容已变化，请重新选择要发送的版本".into());
    }
    let parts = if bytes.len() <= limit {
        vec![(file.name.clone(), bytes)]
    } else if original_path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
    {
        split_wav(&file.name, &bytes, limit)?
    } else if split_original {
        split_binary(&file.name, &sha256, &bytes, limit)?
    } else {
        return Err("文件超过微信单文件 20 MB 上限，可从桌面打开原件或选择分卷发送".into());
    };
    let data_dir = crate::paths::desktop_data_dir(app)?;
    let mut staged = Vec::with_capacity(parts.len());
    let result = (|| {
        for (name, bytes) in parts {
            let id = Uuid::now_v7().to_string();
            let path = outbox_file_path(&data_dir, &id)?;
            let sha256 = format!("{:x}", Sha256::digest(&bytes));
            // The private writer creates the outbox on the first staged attachment.
            crate::paths::write_private_file(&path, &bytes)?;
            staged.push((id, name, path, sha256));
        }
        mutate_binding(|binding| {
            authorization.require_current(binding)?;
            if binding.file_outbox.len() + staged.len() > MAX_QUEUED_FILES {
                return Err("微信待发送附件过多，请稍后再发送".into());
            }
            for (id, name, _, sha256) in &staged {
                binding.file_outbox.push_back(OutboundFile {
                    check: Some(check.clone()),
                    client_id: id.clone(),
                    session_id: session_id.into(),
                    name: name.clone(),
                    sha256: sha256.clone(),
                    access_revision: binding.access_revision.clone(),
                    context_token: binding.context_token.clone(),
                    desktop_grant: grant == FileGrant::Desktop,
                    task_result: grant == FileGrant::TaskResult,
                    awaiting_receipt: false,
                    receipt_since: 0,
                    confirmed: false,
                });
            }
            Ok(())
        })?;
        Ok::<_, String>(())
    })();
    if let Err(error) = result {
        for (_, _, path, _) in staged {
            let _ = std::fs::remove_file(path);
        }
        return Err(error);
    }
    let status = if staged.len() > 1 {
        "微信附件已分段排队"
    } else {
        "微信附件已排队"
    };
    let _ = crate::assistant::record(
        file.name.clone(),
        status,
        (!session_id.is_empty()).then(|| session_id.into()),
    );
    OUTBOX_NOTIFY
        .get_or_init(tokio::sync::Notify::new)
        .notify_one();
    Ok(staged.len())
}

fn split_wav(name: &str, bytes: &[u8], limit: usize) -> Result<Vec<(String, Vec<u8>)>, String> {
    if bytes.get(..4) != Some(b"RIFF") || bytes.get(8..12) != Some(b"WAVE") {
        return Err("音频格式无效，无法分段".into());
    }
    let mut format = None;
    let mut audio = None;
    let mut start = 12;
    while let Some(header) = bytes.get(start..start + 8) {
        let size = u32::from_le_bytes(header[4..8].try_into().expect("chunk size")) as usize;
        let end = start + 8 + size;
        let value = bytes.get(start + 8..end).ok_or("音频数据不完整")?;
        match &header[..4] {
            b"fmt " if format.is_none() => format = Some(value),
            b"data" if audio.is_none() => audio = Some(value),
            _ => {}
        }
        start = end + size % 2;
    }
    let format = format
        .filter(|format| format.len() >= 16 && format[..2] == [1, 0])
        .ok_or("超限音频需要 PCM WAV 格式才能分段")?;
    let audio = audio.ok_or("音频缺少数据")?;
    let frame = u16::from_le_bytes([format[12], format[13]]) as usize;
    let header = 28 + format.len() + format.len() % 2;
    if frame == 0 || audio.is_empty() || audio.len() % frame != 0 || limit <= header + frame {
        return Err("音频采样帧无效，无法分段".into());
    }
    let segment = ((limit - header - 1) / frame) * frame;
    let stem = Path::new(name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("录音");
    let total = audio.len().div_ceil(segment);
    Ok(audio
        .chunks(segment)
        .enumerate()
        .map(|(index, chunk)| {
            let mut wav = Vec::with_capacity(header + chunk.len() + chunk.len() % 2);
            wav.extend(b"RIFF");
            wav.extend(((header + chunk.len() + chunk.len() % 2 - 8) as u32).to_le_bytes());
            wav.extend(b"WAVEfmt ");
            wav.extend((format.len() as u32).to_le_bytes());
            wav.extend(format);
            if format.len() % 2 == 1 {
                wav.push(0);
            }
            wav.extend(b"data");
            wav.extend((chunk.len() as u32).to_le_bytes());
            wav.extend(chunk);
            if chunk.len() % 2 == 1 {
                wav.push(0);
            }
            (format!("{stem}-{:02}-of-{total:02}.wav", index + 1), wav)
        })
        .collect())
}

fn split_binary(
    name: &str,
    sha256: &str,
    bytes: &[u8],
    limit: usize,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut parts = bytes
        .chunks(limit)
        .enumerate()
        .map(|(index, chunk)| (format!("{name}.part{:02}", index + 1), chunk.to_vec()))
        .collect::<Vec<_>>();
    let manifest = json!({"name": name, "sha256": sha256, "size": bytes.len(),
        "parts": parts.iter().map(|(name, _)| name).collect::<Vec<_>>()});
    parts.push((
        format!("{name}.echo-parts.json"),
        serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?,
    ));
    Ok(parts)
}

async fn deliver_file_head(app: &AppHandle, file: OutboundFile) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let binding = load_binding()?.ok_or("微信已解除绑定")?;
    let auth = PromptAuthorization::from_binding(&binding);
    if !binding
        .file_outbox
        .iter()
        .any(|row| row.client_id == file.client_id)
    {
        return Ok(());
    }
    let policy = match &file.check {
        Some(check) => check.clone(),
        None => DeliveryCheck::capture(&file.access_revision, Some(&file.session_id))?,
    };
    let path = outbox_file_path(&crate::paths::desktop_data_dir(app)?, &file.client_id)?;
    let retire = |status: &str| -> Result<(), String> {
        mutate_binding(|current| {
            if current.bot_id == binding.bot_id && current.user_id == binding.user_id {
                current
                    .file_outbox
                    .retain(|item| item.client_id != file.client_id);
            }
            Ok(())
        })?;
        let _ = std::fs::remove_file(&path);
        let _ = crate::assistant::record(
            file.name.clone(),
            status,
            (!file.session_id.is_empty()).then(|| file.session_id.clone()),
        );
        Ok(())
    };
    let check = || async {
        let allowed = delivery::verify(&binding, &file.client_id, &policy, async {
            if file.access_revision != auth.access_revision {
                return Ok(false);
            }
            if let Some(scope) = &policy.file_scope {
                if !project_reply_access_current(app, &binding, scope).await? {
                    return Ok(false);
                }
            }
            if !file.session_id.is_empty() {
                if !policy.task_access(app, &file.session_id).await? {
                    return Ok(false);
                }
                if !file.desktop_grant
                    && !crate::assistant::queued_weixin_access(
                        app,
                        &file.session_id,
                        &auth.assistant_audience(),
                    )
                    .await?
                {
                    return Ok(false);
                }
            }
            let local = if file.desktop_grant {
                auth.with_binding(|_| Ok(()))
            } else if file.task_result {
                auth.check_task(app, &file.session_id)
            } else {
                auth.check_session(app, &file.session_id)
            };
            Ok(local.is_ok())
        })
        .await?;
        if allowed == Some(false) {
            retire("授权已变化，附件未发送")?;
        }
        Ok::<bool, String>(allowed == Some(true))
    };
    if file.confirmed {
        return retire("微信已接受附件");
    }
    if file.awaiting_receipt {
        let elapsed = chrono::Utc::now()
            .timestamp()
            .saturating_sub(file.receipt_since);
        if elapsed < 30 {
            tokio::time::sleep(Duration::from_secs(2)).await;
            return Ok(());
        }
        return retire("微信发送结果待核验");
    }
    if !check().await? {
        return Ok(());
    }
    let bytes = match crate::shell_fs::read_regular_file_bounded(
        &path,
        crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES,
    ) {
        Ok(bytes) if format!("{:x}", Sha256::digest(&bytes)) == file.sha256 => bytes,
        _ => return retire("附件不可用或内容已变化"),
    };
    let Some(item) = upload_file(&binding, &file.name, bytes, check()).await? else {
        return Ok(());
    };
    let _guard = OUTBOX_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if !check().await? {
        return Ok(());
    }
    let credential = token()?;
    mutate_binding(|current| {
        auth.require_current(current)?;
        let queued = current
            .file_outbox
            .iter_mut()
            .find(|item| item.client_id == file.client_id)
            .ok_or("附件已取消")?;
        queued.awaiting_receipt = true;
        queued.receipt_since = chrono::Utc::now().timestamp();
        Ok(())
    })?;
    let reply = api_post(
        &binding.base_url, "ilink/bot/sendmessage", Some(&credential),
        json!({"msg":{"from_user_id":"","to_user_id":binding.user_id,"client_id":file.client_id,
            "message_type":2,"message_state":2,"context_token":file.context_token.as_ref().or(binding.context_token.as_ref()),
            "item_list":[item]},"base_info":base_info()}),
        Duration::from_secs(15),
    ).await;
    match reply {
        Ok(response) => {
            if let Some(message_id) = response.get("message_id").and_then(protocol_id) {
                mutate_binding(|current| {
                    if auth.require_current(current).is_ok() && !file.session_id.is_empty() {
                        remember_outbound_route(current, message_id, file.session_id.clone());
                    }
                    Ok(())
                })?;
            }
            retire("微信已接受附件")
        }
        Err(error) if error == SESSION_EXPIRED => Err(error),
        Err(error) => {
            tracing::warn!(%error, "Weixin attachment receipt is uncertain; waiting for the channel echo");
            Ok(())
        }
    }
}

#[derive(Default)]
struct StagedAttachments(Vec<String>);

impl Drop for StagedAttachments {
    fn drop(&mut self) {
        for name in &self.0 {
            let path = std::path::Path::new(name);
            if std::fs::remove_file(path).is_ok() {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::remove_dir(parent);
                }
            }
        }
    }
}

impl StagedAttachments {
    fn into_paths(mut self) -> Vec<String> {
        std::mem::take(&mut self.0)
    }
}

async fn download_attachments(
    app: &AppHandle,
    message: &Value,
) -> Result<StagedAttachments, String> {
    let Some(items) = message.get("item_list").and_then(Value::as_array) else {
        return Ok(StagedAttachments::default());
    };
    if items
        .iter()
        .filter(|item| matches!(item.get("type").and_then(Value::as_u64), Some(2 | 4)))
        .count()
        > 10
    {
        return Err("单条消息附件不能超过 10 个".into());
    }
    let mut saved = StagedAttachments::default();
    let mut total_bytes = 0_u64;
    for item in items {
        let kind = item.get("type").and_then(Value::as_u64).unwrap_or(0);
        let (details, name, mime) = match kind {
            2 => (
                item.get("image_item"),
                Some("image.jpg".to_string()),
                "image/jpeg",
            ),
            4 => (
                item.get("file_item"),
                item.get("file_item")
                    .and_then(|v| v.get("file_name"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                "application/octet-stream",
            ),
            _ => continue,
        };
        let details = details.ok_or("微信附件信息不完整")?;
        let media = details.get("media").ok_or("微信附件缺少媒体引用")?;
        let url = cdn_url(media)?;
        let mut response = api_client(Duration::from_secs(60))?
            .get(url)
            .send()
            .await
            .map_err(|e| format!("下载微信附件失败：{e}"))?;
        if !response.status().is_success() {
            return Err(format!("下载微信附件返回 HTTP {}", response.status()));
        }
        let max = crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES as usize;
        if response
            .content_length()
            .is_some_and(|length| length as usize > max + 16)
        {
            return Err("微信附件超过大小限制".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("读取微信附件失败：{e}"))?
        {
            if bytes.len() + chunk.len() > max + 16 {
                return Err("微信附件超过大小限制".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let aes_key = details
            .get("aeskey")
            .and_then(Value::as_str)
            .map(|key| (key, true))
            .or_else(|| {
                media
                    .get("aes_key")
                    .and_then(Value::as_str)
                    .map(|key| (key, false))
            });
        if let Some((key, hex_key)) = aes_key {
            bytes = decrypt_media(bytes, key, hex_key)?;
        }
        total_bytes = total_bytes
            .checked_add(bytes.len() as u64)
            .ok_or("微信附件总大小超出限制")?;
        if total_bytes > crate::shell_fs::MAX_ATTACHMENT_TOTAL_BYTES {
            return Err("单条消息的附件总大小不能超过 64 MB".into());
        }
        let (name, mime) = if kind == 2 {
            match image::guess_format(&bytes).map_err(|_| "微信图片格式不受支持")? {
                image::ImageFormat::Png => ("image.png".to_string(), "image/png"),
                image::ImageFormat::Jpeg => ("image.jpg".to_string(), "image/jpeg"),
                image::ImageFormat::Gif => ("image.gif".to_string(), "image/gif"),
                image::ImageFormat::WebP => ("image.webp".to_string(), "image/webp"),
                _ => return Err("微信图片格式不受支持".into()),
            }
        } else {
            (name.ok_or("微信文件缺少文件名")?, mime)
        };
        let path = crate::attachment_blob::save_managed_blob(
            app,
            &app.state::<crate::shell_fs::FilesystemAccess>(),
            &bytes,
            mime,
            Some(&name),
        )?;
        saved.0.push(path);
    }
    Ok(saved)
}

fn token() -> Result<String, String> {
    crate::org::credential_read(CREDENTIAL_ACCOUNT)?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "微信绑定凭据不存在，请重新扫码".into())
}

// Missing means an older binding used its first shared workspace. An
// explicit empty value asks for a fresh task directory on every request.
fn default_workspace(binding: &Binding) -> Option<&str> {
    binding
        .default_workspace
        .as_deref()
        .or_else(|| binding.allowed_workspaces.first().map(String::as_str))
}

fn preferred_workspace(
    access: &crate::shell_fs::FilesystemAccess,
    binding: &Binding,
    requested: Option<&str>,
) -> Result<String, String> {
    // A missing old directory must not prevent revoking its optional share.
    // The directory is always validated again when actually creating a task.
    let previous = default_workspace(binding).unwrap_or_default();
    let cwd = requested.unwrap_or(previous);
    if cwd.is_empty() || cwd == previous {
        return Ok(cwd.into());
    }
    crate::assistant::task_workspace(access, cwd).map(|path| path.to_string_lossy().into_owned())
}

fn connection_status(
    state: &WeixinState,
    binding_present: bool,
) -> Result<ConnectionStatus, String> {
    let has_credential = binding_present
        && crate::org::credential_read(CREDENTIAL_ACCOUNT)?.is_some_and(|value| !value.is_empty());
    Ok(state
        .connection
        .lock()
        .unwrap()
        .status(binding_present, has_credential))
}

#[tauri::command]
pub(crate) fn weixin_status(state: State<'_, WeixinState>) -> Result<WeixinStatus, String> {
    let binding = load_binding()?;
    let sessions = if binding
        .as_ref()
        .is_some_and(|b| b.active_session.is_some() || !b.shared_sessions.is_empty())
    {
        crate::sessions::list_all_sessions(true).unwrap_or_default()
    } else {
        Vec::new()
    };
    let active_session_title = binding
        .as_ref()
        .and_then(|value| value.active_session.as_ref())
        .and_then(|id| sessions.iter().find(|session| &session.session_id == id))
        .map(|session| session.title.clone());
    let shared_sessions = binding
        .as_ref()
        .map(|value| {
            value
                .shared_sessions
                .iter()
                .map(|id| {
                    let session = sessions.iter().find(|session| &session.session_id == id);
                    SharedSession {
                        session_id: id.clone(),
                        title: session
                            .map(|session| session.title.clone())
                            .unwrap_or_else(|| "已移除的任务".into()),
                        cwd: session
                            .map(|session| session.cwd.clone())
                            .unwrap_or_default(),
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(WeixinStatus {
        connection: connection_status(&state, binding.is_some())?,
        bot_id: binding.as_ref().map(|value| value.bot_id.clone()),
        active_session: binding
            .as_ref()
            .and_then(|value| value.active_session.clone()),
        active_session_title,
        allowed_workspaces: binding
            .as_ref()
            .map(|value| value.allowed_workspaces.clone())
            .unwrap_or_default(),
        default_workspace: binding
            .as_ref()
            .and_then(default_workspace)
            .map(str::to_string),
        shared_sessions,
        pending_replies: binding
            .as_ref()
            .map_or(0, |value| value.outbox.len() + value.file_outbox.len()),
        context_ready: binding.as_ref().is_some_and(|value| {
            value
                .context_token
                .as_ref()
                .is_some_and(|token| !token.is_empty())
        }),
    })
}

#[tauri::command]
pub(crate) async fn weixin_qr_start(state: State<'_, WeixinState>) -> Result<QrStart, String> {
    let generation = {
        let mut login = state.login.lock().unwrap();
        *login = None;
        state.login_generation.fetch_add(1, Ordering::SeqCst) + 1
    };
    let local_tokens: Vec<String> = if load_binding()?.is_some() {
        crate::org::credential_read(CREDENTIAL_ACCOUNT)?
            .into_iter()
            .collect()
    } else {
        Vec::new()
    };
    let result = api_post(
        API_BASE,
        "ilink/bot/get_bot_qrcode?bot_type=3",
        None,
        json!({"local_token_list": local_tokens}),
        Duration::from_secs(15),
    )
    .await?;
    let qrcode = result
        .get("qrcode")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("微信未返回二维码")?;
    let qr_url = result
        .get("qrcode_img_content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("微信未返回二维码链接")?;
    let mut login = state.login.lock().unwrap();
    if state.login_generation.load(Ordering::SeqCst) != generation {
        return Err("二维码已刷新，请使用最新的二维码".into());
    }
    *login = Some(Login {
        qrcode: qrcode.into(),
        base_url: API_BASE.into(),
        created: Instant::now(),
    });
    Ok(QrStart {
        qr_url: qr_url.into(),
    })
}

#[tauri::command]
pub(crate) fn weixin_qr_cancel(state: State<'_, WeixinState>) {
    let mut login = state.login.lock().unwrap();
    *login = None;
    state.login_generation.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub(crate) async fn weixin_qr_poll(
    app: AppHandle,
    state: State<'_, WeixinState>,
    verify_code: Option<String>,
) -> Result<QrPoll, String> {
    let login = state
        .login
        .lock()
        .unwrap()
        .clone()
        .ok_or("请先获取绑定二维码")?;
    if login.created.elapsed() > Duration::from_secs(300) {
        let mut active = state.login.lock().unwrap();
        if active
            .as_ref()
            .is_some_and(|value| value.qrcode == login.qrcode)
        {
            *active = None;
        }
        return Ok(QrPoll {
            status: "expired".into(),
            connected: false,
        });
    }
    let mut path = format!(
        "ilink/bot/get_qrcode_status?qrcode={}",
        urlencoding::encode(&login.qrcode)
    );
    if let Some(code) = verify_code.as_deref() {
        if code.len() > 32 || !code.chars().all(|ch| ch.is_ascii_digit()) {
            return Err("配对码必须为数字".into());
        }
        path.push_str("&verify_code=");
        path.push_str(code);
    }
    let result = match api_get(&login.base_url, &path, Duration::from_secs(40)).await {
        Ok(value) => value,
        Err(error) if error.contains("超时") => {
            return Ok(QrPoll {
                status: "wait".into(),
                connected: false,
            });
        }
        Err(error) => return Err(error),
    };
    let status = result
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("wait");
    if status == "scaned_but_redirect" {
        if let Some(host) = result.get("redirect_host").and_then(Value::as_str) {
            let redirected = format!("https://{host}");
            validate_base_url(&redirected)?;
            if let Some(active) = state.login.lock().unwrap().as_mut() {
                if active.qrcode == login.qrcode {
                    active.base_url = redirected;
                }
            }
        }
    }
    if status == "binded_redirect" {
        let mut active = state.login.lock().unwrap();
        if active
            .as_ref()
            .is_none_or(|value| value.qrcode != login.qrcode)
        {
            return Err("扫码已结束，请重新获取二维码".into());
        }
        // A redirect supplies no new credential and cannot repair an expired login.
        let connected = connection_status(&state, load_binding()?.is_some())?.online;
        if connected {
            *active = None;
        }
        return Ok(QrPoll {
            status: status.into(),
            connected,
        });
    }
    if status == "confirmed" {
        let account = crate::org::backup_account(&app.state::<crate::org::OrgState>()).await;
        let mut active = state.login.lock().unwrap();
        if active
            .as_ref()
            .is_none_or(|value| value.qrcode != login.qrcode)
        {
            return Err("二维码已刷新，请使用最新的二维码".into());
        }
        let bot_id = result
            .get("ilink_bot_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("微信绑定缺少机器人标识")?;
        let user_id = result
            .get("ilink_user_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("微信绑定缺少用户标识")?;
        let bot_token = result
            .get("bot_token")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("微信绑定缺少凭据")?;
        let base_url = result
            .get("baseurl")
            .and_then(Value::as_str)
            .unwrap_or(API_BASE);
        validate_base_url(base_url)?;
        crate::org::credential_write(CREDENTIAL_ACCOUNT, bot_token)?;
        let save_result = (|| -> Result<(), String> {
            let _guard = BINDING_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
            let previous = load_binding()?.filter(|value| value.user_id == user_id);
            if let Some(previous) = &previous {
                adopt_echo_account(previous)?;
            }
            let mut binding = previous.unwrap_or_default();
            // New QR authorization starts with every project opted out.
            binding.project_reminders = account.map(|account| ProjectSubscriptions {
                account,
                projects: Default::default(),
            });
            binding.bot_id = bot_id.into();
            binding.user_id = user_id.into();
            binding.base_url = base_url.into();
            rotate_access_revision(&mut binding);
            binding.cursor.clear();
            binding.context_token = None;
            binding.seen_ids.clear();
            binding.uncommitted_ids.clear();
            binding.uncommitted_digests.clear();
            binding.inflight.clear();
            binding.outbound_routes.clear();
            binding.outbound_pending.clear();
            binding.outbox.clear();
            binding.assistant_notice_ids.clear();
            binding.file_outbox.clear();
            binding.assistant_requests.clear();
            save_binding(&binding)
        })();
        if let Err(error) = save_result {
            let _ = crate::org::credential_delete(CREDENTIAL_ACCOUNT);
            return Err(error);
        }
        *active = None;
        drop(active);
        start_worker(&app);
        let _ = app.emit("assistant://binding-changed", ());
    }
    Ok(QrPoll {
        status: status.into(),
        connected: status == "confirmed",
    })
}

// The desktop picker ranks by task count. Keep command numbers stable
// when a task is created in a less frequently used directory.
fn numbered_workspaces(app: &AppHandle) -> Vec<String> {
    let mut directories = crate::assistant::task_workspaces(app);
    directories.sort();
    directories
}

#[tauri::command]
pub(crate) fn weixin_task_workspaces(app: AppHandle) -> Vec<String> {
    crate::assistant::task_workspaces(&app)
}

#[tauri::command]
pub(crate) async fn weixin_set_workspaces(
    app: AppHandle,
    workspaces: Vec<String>,
    default_workspace: Option<String>,
) -> Result<WeixinStatus, String> {
    let _outbox_guard = OUTBOX_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if workspaces.len() > 24 {
        return Err("普通文件和后台通知最多可选 24 个工作区".into());
    }
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let mut allowed = Vec::new();
    for cwd in workspaces {
        let canonical = crate::assistant::task_workspace(&access, &cwd)?
            .to_string_lossy()
            .into_owned();
        if !allowed.contains(&canonical) {
            allowed.push(canonical);
        }
    }
    let sessions = crate::sessions::list_all_sessions(false)?;
    mutate_binding(|binding| {
        let preferred = preferred_workspace(&access, binding, default_workspace.as_deref())?;
        if binding
            .allowed_workspaces
            .iter()
            .any(|cwd| !allowed.contains(cwd))
        {
            adopt_echo_account(binding)?;
            rotate_access_revision(binding);
        }
        binding.default_workspace = Some(preferred);
        binding.allowed_workspaces = allowed;
        if binding.active_session.as_ref().is_some_and(|id| {
            !sessions.iter().any(|session| {
                &session.session_id == id
                    && task_session_workspace(binding, session, &access).is_some()
            })
        }) {
            binding.active_session = None;
        }
        Ok(())
    })?;
    let _ = app.emit("assistant://binding-changed", ());
    weixin_status(app.state::<WeixinState>())
}

#[tauri::command]
pub(crate) async fn weixin_revoke_session(
    app: AppHandle,
    session_id: String,
) -> Result<WeixinStatus, String> {
    let _outbox_guard = OUTBOX_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let session = crate::sessions::list_all_sessions(false)?
        .into_iter()
        .find(|session| session.session_id == session_id);
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let mut retained_access = false;
    mutate_binding(|binding| {
        retained_access = session.as_ref().is_some_and(|session| {
            !session.hidden
                && access.require_workspace(&session.cwd).is_ok_and(|cwd| {
                    binding
                        .allowed_workspaces
                        .iter()
                        .any(|root| root == &cwd.to_string_lossy())
                })
        });
        adopt_echo_account(binding)?;
        revoke_session_access(binding, &session_id, retained_access)
    })?;
    if !retained_access {
        app.state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .active
            .retain(|_, pending| pending.session_id != session_id);
        let _ = app.emit("assistant://binding-changed", ());
    }
    weixin_status(app.state::<WeixinState>())
}

fn revoke_session_access(
    binding: &mut Binding,
    session_id: &str,
    retained_access: bool,
) -> Result<(), String> {
    if !binding.shared_sessions.iter().any(|id| id == session_id) {
        return Err("任务未单独授权微信访问".into());
    }
    binding.shared_sessions.retain(|id| id != session_id);
    if !retained_access {
        rotate_access_revision(binding);
        binding
            .outbox
            .retain(|message| message.session_id.as_deref() != Some(session_id));
        binding
            .outbound_pending
            .retain(|(_, target)| target != session_id);
        if binding.active_session.as_deref() == Some(session_id) {
            binding.active_session = None;
        }
    }
    Ok(())
}

fn adopt_echo_account(binding: &Binding) -> Result<(), String> {
    crate::assistant::adopt_bound_account_state(
        &PromptAuthorization::from_binding(binding).assistant_audience(),
    )
}

fn session_accessible(
    binding: &Binding,
    session: &SessionSummary,
    access: &crate::shell_fs::FilesystemAccess,
) -> bool {
    task_session_workspace(binding, session, access)
        .is_some_and(|cwd| has_session_share(binding, &session.session_id, &cwd))
}

// A desktop handoff or workspace opt-in additionally permits unsolicited
// updates and /文件. It never determines whether the user can operate a task.
fn has_session_share(binding: &Binding, session_id: &str, cwd: &Path) -> bool {
    crate::assistant::is_workspace(cwd)
        || binding
            .allowed_workspaces
            .iter()
            .any(|root| Path::new(root) == cwd)
        || binding.shared_sessions.iter().any(|id| id == session_id)
}

fn task_session_workspace(
    binding: &Binding,
    session: &SessionSummary,
    access: &crate::shell_fs::FilesystemAccess,
) -> Option<PathBuf> {
    if session.hidden || session.archived.unwrap_or(false) {
        return None;
    }
    let cwd = access.require_workspace(&session.cwd).ok()?;
    if crate::assistant::is_workspace(&cwd) {
        let audience = PromptAuthorization::from_binding(binding).assistant_audience();
        return (crate::assistant::audience_allows_session(&session.session_id, &audience)
            || crate::assistant::owns_previous_weixin_session(&session.session_id, &audience))
        .then_some(cwd);
    }
    (!session.assistant_conversation).then_some(cwd)
}

fn accessible_sessions(app: &AppHandle, binding: &Binding) -> Vec<SessionSummary> {
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    crate::sessions::list_all_sessions(false)
        .unwrap_or_default()
        .into_iter()
        .filter(|session| {
            !crate::assistant::is_workspace(Path::new(&session.cwd))
                && session_accessible(binding, session, &access)
        })
        .collect()
}

pub(crate) fn short_id(id: &str) -> &str {
    id.get(id.len().saturating_sub(8)..).unwrap_or(id)
}

fn task_page_command(input: &str) -> Result<Option<usize>, String> {
    let input = input.trim();
    let rest = input
        .strip_prefix("任务")
        .or_else(|| input.strip_prefix("/sessions"));
    let Some(rest) = rest else {
        return Ok(None);
    };
    if rest.is_empty() {
        return Ok(Some(1));
    }
    if !rest
        .chars()
        .next()
        .is_some_and(|first| first.is_whitespace() || first.is_ascii_digit())
    {
        return Ok(None);
    }
    let number = rest.trim();
    if number.is_empty() {
        return Ok(Some(1));
    }
    let page = number
        .parse::<usize>()
        .map_err(|_| "页码无效，请发送“任务2”或“任务 2”翻页".to_string())?;
    if !(1..10_000).contains(&page) {
        return Err("页码无效，请发送“任务2”或“任务 2”翻页".into());
    }
    Ok(Some(page))
}

pub(crate) fn weixin_list_label(value: &str, max_chars: usize) -> String {
    let clean: String = value
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    let normalized = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = normalized.chars();
    let mut label: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        label.push('…');
    }
    label
}

fn format_task_page(
    sessions: &[SessionSummary],
    active_session: Option<&str>,
    page: usize,
) -> Result<String, String> {
    let total_pages = sessions.len().div_ceil(TASKS_PER_PAGE).max(1);
    if page == 0 || page > total_pages {
        return Err(format!(
            "只有 {total_pages} 页任务，请发送“任务”从第一页查看"
        ));
    }
    if sessions.is_empty() {
        return Ok("当前没有可查看的任务。".into());
    }

    let mut sections = vec![format!(
        "Echo 任务 · {page}/{total_pages}（共 {} 个）",
        sessions.len()
    )];
    for session in sessions
        .iter()
        .skip((page - 1) * TASKS_PER_PAGE)
        .take(TASKS_PER_PAGE)
    {
        let title = weixin_list_label(&session.title, 32);
        let title = if title.is_empty() {
            "未命名任务"
        } else {
            &title
        };
        let folder = PathBuf::from(&session.cwd)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| session.cwd.clone());
        let folder = weixin_list_label(&folder, 18);
        let folder = if folder.is_empty() {
            "工作区"
        } else {
            &folder
        };
        let current = if active_session == Some(session.session_id.as_str()) {
            "【当前】"
        } else {
            ""
        };
        sections.push(format!(
            "• {current}{title}\n  #{} · {folder}",
            short_id(&session.session_id)
        ));
    }
    let mut guidance = String::from("继续任务，发送“切换 #编号”。");
    if page > 1 {
        guidance.push_str(&format!("\n上一页：发送“任务{}”", page - 1));
    }
    if page < total_pages {
        guidance.push_str(&format!("\n下一页：发送“任务{}”", page + 1));
    }
    sections.push(guidance);
    Ok(sections.join("\n\n"))
}

fn new_task_location(
    args: &Value,
    project_label: impl FnOnce(&str) -> Option<String>,
) -> Option<String> {
    let project = match args.get("projectId") {
        None | Some(Value::Null) => None,
        Some(id) => Some(project_label(id.as_str()?)?),
    };
    let cwd = match args.get("cwd") {
        None => "",
        Some(path) => path.as_str()?,
    };
    if cwd.chars().count() > 240 || cwd.chars().any(char::is_control) {
        return None;
    }
    match (project, cwd) {
        (Some(label), "") => Some(format!("在{label}中新建任务")),
        (Some(label), _) => Some(format!("在{label}的工作区《{cwd}》新建任务")),
        (None, "") => None,
        (None, _) => Some(format!("在工作区《{cwd}》新建任务")),
    }
}

fn permission_effect(
    app: &AppHandle,
    authorization: &PromptAuthorization,
    permission: &PermissionFrontend,
) -> Option<String> {
    let raw = permission.raw_input.as_ref()?;
    if raw.get("_truncated").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let tool = raw.get("tool_name").and_then(Value::as_str)?;
    if tool != permission.title
        || !matches!(
            raw.get("variant").and_then(Value::as_str),
            Some("UseTool" | "MCPTool")
        )
    {
        return None;
    }
    let args = raw.get("tool_input")?;
    let field = |name| args.get(name).and_then(Value::as_str);
    let workspace_path = |name| {
        let path = Path::new(field(name)?);
        if !path.is_absolute() {
            return None;
        }
        let relative = authorization
            .with_task(app, &permission.session_id, |_, root| {
                let relative = path
                    .strip_prefix(dunce::simplified(root))
                    .map_err(|error| error.to_string())?;
                Ok(relative.to_string_lossy().into_owned())
            })
            .ok()?;
        (!relative.is_empty()
            && relative.chars().count() <= 240
            && !relative.chars().any(char::is_control))
        .then_some(relative)
    };
    match tool {
        "echoagent-office__office_create" if args.get("pdfPages").is_none_or(Value::is_null) => {
            Some(format!(
                "在当前工作区新建《{}》",
                workspace_path("outputPath")?
            ))
        }
        "echoagent-office__office_document_update" => Some(format!(
            "用修改后的版本替换工作区里的《{}》",
            workspace_path("path")?
        )),
        "echoagent-office__office_revise_docx" => Some(format!(
            "修改《{}》，另存为《{}》",
            workspace_path("source")?,
            workspace_path("outputPath")?
        )),
        "echoagent-office__assistant_file_action" => {
            let target = field("target")?;
            authorization.check_task(app, target).ok()?;
            let file = crate::assistant::find_file(app, target, field("fileId")?).ok()?;
            let name = weixin_list_label(&file.name, 140);
            Some(format!("将《{name}》发回这个微信单聊"))
        }
        "echoagent-office__assistant_task_action" => match field("kind")? {
            kind @ ("new" | "continue") => {
                let task = field("text")?;
                if task.trim().is_empty() || task.chars().count() > 300 {
                    return None;
                }
                let location = if kind == "new" {
                    new_task_location(args, |id| {
                        crate::assistant::project_permission_label(&permission.session_id, id)
                    })?
                } else {
                    let target = field("target")?;
                    authorization.check_task(app, target).ok()?;
                    let title = crate::sessions::find_session_summary(target)
                        .ok()
                        .flatten()?
                        .title;
                    format!("继续任务《{}》", weixin_list_label(&title, 120))
                };
                Some(format!("{location}：{}", weixin_list_label(task, 300)))
            }
            _ => None,
        },
        _ => None,
    }
}

#[tauri::command]
pub(crate) async fn weixin_handoff(app: AppHandle, session_id: String) -> Result<String, String> {
    let binding = load_binding()?.ok_or("请先在 Echo 对话中发送“绑定微信”")?;
    token()?;
    crate::org::require_assistant_task_access(&app, &session_id).await?;
    let session = crate::sessions::find_session_summary(&session_id)?
        .filter(|entry| !entry.hidden && entry.archived != Some(true))
        .ok_or("会话不存在")?;
    app.state::<crate::shell_fs::FilesystemAccess>()
        .require_workspace(&session.cwd)?;
    if crate::assistant::is_workspace(Path::new(&session.cwd)) {
        return Err("在微信发送“返回助理”即可打开助理".into());
    }
    let binding = mutate_binding(|current| {
        PromptAuthorization::from_binding(&binding).require_current(current)?;
        if !current.shared_sessions.contains(&session_id) {
            if current.shared_sessions.len() >= 128 {
                return Err(
                    "单独交接任务已达 128 个，请在 Echo 的微信连接面板撤销不再需要的任务".into(),
                );
            }
            current.shared_sessions.push(session_id.clone());
        }
        current.active_session = Some(session_id.clone());
        Ok(())
    })?;
    let text = format!(
        "已切换至 #{}《{}》\n项目：{}\n在微信直接发送消息即可继续。",
        short_id(&session.session_id),
        session.title,
        session.cwd
    );
    if binding.context_token.is_some() {
        return match send_text(&binding, &text, Some(&session.session_id)).await {
            Ok(()) => Ok("会话已交接，微信通知已加入发送队列".into()),
            Err(error) => Ok(format!(
                "会话已交接；微信通知未能排队：{error}。可在微信发送“状态”查看。"
            )),
        };
    }
    Ok("已绑定会话；请先在微信向 Bot 发送“状态”以建立聊天".into())
}

async fn notify_lifecycle(binding: &Binding, credential: &str, start: bool) -> Result<(), String> {
    api_post(
        &binding.base_url,
        if start {
            "ilink/bot/msg/notifystart"
        } else {
            "ilink/bot/msg/notifystop"
        },
        Some(credential),
        json!({ "base_info": base_info() }),
        Duration::from_secs(8),
    )
    .await
    .map(|_| ())
}

fn shutdown_identity(
    binding: Result<Option<Binding>, String>,
    read_credential: impl FnOnce() -> Result<String, String>,
) -> Option<(Binding, String)> {
    // An unbound profile has no lifecycle notification to send. In particular,
    // never open a system credential prompt just because the app is quitting.
    let binding = binding.ok().flatten()?;
    Some((binding, read_credential().ok()?))
}

pub(crate) async fn shutdown(app: &AppHandle) {
    let state = app.state::<WeixinState>();
    state.connection.lock().unwrap().reset(false);
    if let Some(worker) = state.worker.lock().unwrap().take() {
        worker.abort();
    }
    if let Some(worker) = state.outbox_worker.lock().unwrap().take() {
        worker.abort();
    }
    if let Some((binding, credential)) = shutdown_identity(load_binding(), token) {
        if let Err(error) = notify_lifecycle(&binding, &credential, false).await {
            tracing::warn!(%error, "failed to notify Weixin channel stop");
        }
    }
}

#[tauri::command]
pub(crate) async fn weixin_disconnect(app: AppHandle) -> Result<(), String> {
    let state = app.state::<WeixinState>();
    {
        let mut login = state.login.lock().unwrap();
        *login = None;
        state.login_generation.fetch_add(1, Ordering::SeqCst);
    }
    shutdown(&app).await;
    app.state::<WeixinState>()
        .pending
        .lock()
        .unwrap()
        .active
        .clear();
    app.state::<WeixinState>().output.lock().unwrap().clear();
    let _guard = BINDING_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    if let Some(binding) = load_binding()? {
        adopt_echo_account(&binding)?;
        if let Ok(data_dir) = crate::paths::desktop_data_dir(&app) {
            for item in binding.file_outbox {
                if let Ok(path) = outbox_file_path(&data_dir, &item.client_id) {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }
    app.state::<WeixinState>()
        .assistant_turns
        .lock()
        .unwrap()
        .clear();
    crate::org::credential_delete(CREDENTIAL_ACCOUNT)?;
    match std::fs::remove_file(state_path()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("删除微信通道配置失败：{error}")),
    }?;
    let _ = app.emit("assistant://binding-changed", ());
    Ok(())
}

pub(crate) fn completed_reply_excerpt(
    app: &AppHandle,
    session: &str,
    prompt: &str,
) -> Option<String> {
    let state = app.try_state::<WeixinState>()?;
    let outputs = state.output.lock().unwrap();
    let output = outputs
        .get(&(session.to_owned(), prompt.to_owned()))
        .filter(|output| !output.private)?;
    let excerpt = output.text.trim();
    if excerpt.is_empty() {
        return None;
    }
    let mut bounded: String = excerpt.chars().take(450).collect();
    if bounded.len() < excerpt.len() {
        bounded.push('…');
    }
    Some(bounded)
}

pub(crate) fn init(app: &AppHandle) {
    let update_app = app.clone();
    app.listen("agent://update", move |event| {
        let Ok(value) = serde_json::from_str::<Value>(event.payload()) else {
            return;
        };
        let Some(session_id) = value.get("sessionId").and_then(Value::as_str) else {
            return;
        };
        let meta = value.get("_meta");
        if meta
            .and_then(|value| value.get("isReplay").or_else(|| value.get("replay")))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return;
        }
        let kind = value
            .get("sessionUpdate")
            .or_else(|| value.get("type"))
            .and_then(Value::as_str);
        if kind == Some("plan_approval_resolved") {
            if let Some(id) = value.get("requestId").and_then(Value::as_str) {
                update_app
                    .state::<WeixinState>()
                    .pending
                    .lock()
                    .unwrap()
                    .close(id);
            }
            return;
        }
        if kind != Some("agent_message_chunk") {
            return;
        }
        let Some(prompt_id) = meta
            .and_then(|value| value.get("promptId").or_else(|| value.get("prompt_id")))
            .and_then(Value::as_str)
        else {
            return;
        };
        let Some(content) = value.get("content") else {
            return;
        };
        let delta = if let Some(blocks) = content.as_array() {
            blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect::<String>()
        } else {
            content
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        if delta.is_empty() {
            return;
        }
        let state = update_app.state::<WeixinState>();
        use echo_agent_runtime::session::{
            helpers::host_prompt_admission::DESKTOP_ONLY_REPLY_META, PRIVATE_MEMORY_LOOKUP_META,
        };
        let private = meta.is_some_and(|value| {
            [PRIVATE_MEMORY_LOOKUP_META, DESKTOP_ONLY_REPLY_META]
                .into_iter()
                .any(|key| value.get(key).and_then(Value::as_bool) == Some(true))
        });
        let mut outputs = state.output.lock().unwrap();
        let key = (session_id.to_string(), prompt_id.to_string());
        if outputs.len() < MAX_ROUTES || outputs.contains_key(&key) {
            outputs.entry(key).or_default().push(&delta, private);
        }
    });
    let complete_app = app.clone();
    app.listen("agent://complete", move |event| {
        let Ok(complete) = serde_json::from_str::<CompleteEvent>(event.payload()) else {
            return;
        };
        let output = complete_app
            .state::<WeixinState>()
            .output
            .lock()
            .unwrap()
            .remove(&(complete.session_id.clone(), complete.prompt_id.clone()))
            .and_then(ReplyOutput::finish);
        if complete.stop_reason == "end_turn" && complete.cancellation_category.is_none() {
            if let Some(text) = output.clone() {
                let app = complete_app.clone();
                let session = complete.session_id.clone();
                let prompt = complete.prompt_id.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = crate::assistant::observe_project_result(&app, &session, &prompt, &text).await {
                        tracing::debug!(%error, "Echo could not evaluate project result");
                    }
                });
            }
        }
        let turn = {
            let state = complete_app.state::<WeixinState>();
            let mut turns = state.assistant_turns.lock().unwrap();
            if turns
                .get(&complete.session_id)
                .is_some_and(|turn| turn.prompt_id == complete.prompt_id)
            {
                turns.remove(&complete.session_id)
            } else {
                None
            }
        };
        if let Some(turn) = turn {
            let app = complete_app.clone();
            tauri::async_runtime::spawn(async move {
                // Keep the original local binding. Remote checks belong to
                // delivery, where an unavailable project can be retried.
                let check = turn.check.with_scope(turn.project_access.as_ref());
                let Ok(binding) =
                    turn.authorization
                        .with_task(&app, &complete.session_id, |binding, _| Ok(binding.clone()))
                else {
                    let _ = finish_assistant_request(&turn.authorization, &complete.prompt_id);
                    return;
                };
                let deliver =
                    complete.stop_reason == "end_turn" && complete.cancellation_category.is_none();
                let mut body = if deliver {
                    output
                        .filter(|text| !text.trim().is_empty())
                        .unwrap_or_else(|| "本轮已结束，可在桌面查看记录。".into())
                } else {
                    format!("回合结束：{}", complete.stop_reason)
                };
                if !deliver && !turn.files.is_empty() {
                    body.push_str("\n已生成的文件可在桌面成果中查看。");
                }
                for file in turn.files.into_iter().filter(|_| deliver) {
                    let mut file_check = check.clone();
                    file_check.file_scope = turn.project_access.clone();
                    match queue_delivery(
                        &app,
                        &complete.session_id,
                        &file,
                        &turn.authorization,
                        FileGrant::TaskResult,
                        true,
                        Some(file_check),
                    )
                    .await
                    {
                        Ok(count) if count > 1 && file.name.to_lowercase().ends_with(".wav") => {
                            body.push_str(&format!(
                                "\n音频已拆成 {count} 段单独播放：{}",
                                file.name
                            ));
                        }
                        Ok(count) if count > 1 => body.push_str(&format!(
                            "\n附件已分卷排队：{}。请下载全部分卷和清单；原件可在桌面会话的成果中打开。",
                            file.name
                        )),
                        Ok(_) => body.push_str(&format!("\n附件已排队：{}", file.name)),
                        Err(error) => body.push_str(&format!(
                            "\n附件《{}》：{error}，可在桌面打开原件。",
                            file.name
                        )),
                    }
                }
                if let Err(error) = queue_scoped_text(
                    &binding, &body, Some(&complete.session_id), None, turn.project_access, Some(&binding.access_revision), Some(check),
                ) {
                    tracing::warn!(%error, "Weixin assistant reply was not queued");
                }
                let _ = finish_assistant_request(&turn.authorization, &complete.prompt_id);
            });
            return;
        }
        let Some(binding) = load_binding().ok().flatten() else {
            return;
        };
        if crate::assistant::chat_foreground(&complete_app) {
            return;
        }
        let authorization = PromptAuthorization::from_binding(&binding);
        if crate::assistant::audience_allows_session(&complete.session_id, &authorization.assistant_audience()) {
            if complete.stop_reason == "end_turn" && complete.cancellation_category.is_none() {
                let Some(body) = output else { return; };
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = notify_assistant(
                        &authorization.assistant_audience(), &complete.prompt_id,
                        Some(&complete.session_id), &body, None,
                    ).await {
                        tracing::warn!(%error, "could not queue Echo reply for Weixin");
                    }
                });
            }
            return;
        }
        let Some(session) = accessible_sessions(&complete_app, &binding)
            .into_iter()
            .find(|s| s.session_id == complete.session_id)
        else {
            return;
        };
        if binding.active_session.as_deref() != Some(&complete.session_id)
            && !binding.shared_sessions.contains(&complete.session_id)
        {
            return;
        }
        let mut body = if complete.stop_reason == "end_turn" {
            output
                .filter(|text| !text.trim().is_empty())
                .unwrap_or_else(|| "任务已完成，可在桌面查看完整记录。".into())
        } else {
            format!("任务结束：{}", complete.stop_reason)
        };
        if body.len() >= 32_000 {
            body.push_str("\n（回复较长，完整记录请在桌面查看。）");
        }
        let text = format!(
            "#{}《{}》\n{}",
            short_id(&session.session_id),
            session.title,
            body
        );
        tauri::async_runtime::spawn(async move {
            if let Err(error) = queue_scoped_text(&binding, &text, Some(&session.session_id), None, None, None, None) {
                tracing::warn!(%error, "failed to deliver Weixin task result");
            }
        });
    });
    let permission_app = app.clone();
    app.listen("agent://permission", move |event| {
        let Ok(permission) = serde_json::from_str::<PermissionFrontend>(event.payload()) else {
            return;
        };
        let Some(binding) = load_binding().ok().flatten() else {
            return;
        };
        let authorization = PromptAuthorization::from_binding(&binding);
        if authorization
            .check_interaction(&permission_app, &permission.session_id)
            .is_err()
        {
            return;
        }
        let allow = permission
            .options
            .iter()
            .find(|option| option.kind == "allow");
        let deny = permission
            .options
            .iter()
            .find(|option| option.kind == "deny");
        if allow.is_none() && deny.is_none() {
            return;
        }
        let effect = permission_effect(&permission_app, &authorization, &permission);
        let can_allow = allow.is_some() && effect.is_some();
        let code = permission_app
            .state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .register(
                &binding,
                Pending {
                    request_id: permission.request_id.clone(),
                    session_id: permission.session_id.clone(),
                    kind: PendingKind::Permission {
                        allow: can_allow
                            .then(|| allow.map(|v| v.option_id.clone()))
                            .flatten(),
                        deny: deny.map(|v| v.option_id.clone()),
                        target: permission
                            .raw_input
                            .as_ref()
                            .filter(|_| {
                                can_allow
                                    && matches!(
                                        permission.title.as_str(),
                                        "echoagent-office__assistant_file_action"
                                            | "echoagent-office__assistant_task_action"
                                    )
                            })
                            .and_then(|raw| raw["tool_input"]["target"].as_str())
                            .map(str::to_owned),
                    },
                },
            );
        let text = if let Some(effect) = effect.filter(|_| can_allow) {
            let reply = if deny.is_some() {
                "回复“允许”或“拒绝”。"
            } else {
                "回复“允许”。"
            };
            format!("要{effect}吗？\n{reply}\n确认号 {code}")
        } else {
            let reply = if deny.is_some() {
                "\n也可以回复“拒绝”。"
            } else {
                ""
            };
            format!("这项操作需要在桌面核对详情并确认。{reply}\n确认号 {code}")
        };
        tauri::async_runtime::spawn(async move {
            let _ = send_interaction_text(
                &binding,
                &text,
                &permission.session_id,
                &code,
                &permission.request_id,
            )
            .await;
        });
    });
    let question_app = app.clone();
    app.listen("agent://question", move |event| {
        let Ok(question) = serde_json::from_str::<QuestionFrontend>(event.payload()) else {
            return;
        };
        let Some(binding) = load_binding().ok().flatten() else {
            return;
        };
        if PromptAuthorization::from_binding(&binding)
            .check_interaction(&question_app, &question.session_id)
            .is_err()
        {
            return;
        }
        let prompts: Vec<_> = question
            .questions
            .iter()
            .map(|q| q.question.clone())
            .collect();
        if prompts.is_empty() {
            return;
        }
        let code = question_app
            .state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .register(
                &binding,
                Pending {
                    request_id: question.request_id.clone(),
                    session_id: question.session_id.clone(),
                    kind: PendingKind::Question {
                        questions: prompts.clone(),
                    },
                },
            );
        let list = prompts
            .iter()
            .enumerate()
            .map(|(i, text)| format!("{}. {}", i + 1, text))
            .collect::<Vec<_>>()
            .join("\n");
        let answer_hint = if prompts.len() == 1 {
            format!("回答 {code} 你的答案")
        } else {
            format!("回答 {code} 1=答案;2=答案")
        };
        let text = format!(
            "#{} 需要回答：\n{}\n回复“{}”。",
            short_id(&question.session_id),
            list,
            answer_hint
        );
        tauri::async_runtime::spawn(async move {
            let _ = send_interaction_text(
                &binding,
                &text,
                &question.session_id,
                &code,
                &question.request_id,
            )
            .await;
        });
    });
    let plan_app = app.clone();
    app.listen("agent://plan-approval", move |event| {
        let Ok(plan) =
            serde_json::from_str::<crate::harness::bridge::PlanApprovalFrontend>(event.payload())
        else {
            return;
        };
        let Some(binding) = load_binding().ok().flatten() else {
            return;
        };
        if PromptAuthorization::from_binding(&binding)
            .check_interaction(&plan_app, &plan.session_id)
            .is_err()
        {
            return;
        }
        let detail = plan
            .plan_content
            .unwrap_or_else(|| "请在桌面查看方案详情".into());
        let can_approve = detail.chars().count() <= 2400 && detail != "请在桌面查看方案详情";
        let code = plan_app
            .state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .register(
                &binding,
                Pending {
                    request_id: plan.request_id.clone(),
                    session_id: plan.session_id.clone(),
                    kind: PendingKind::Plan { can_approve },
                },
            );
        let text = if can_approve {
            format!(
                "#{} 方案待确认：\n{}\n回复“通过 {}”或“拒绝 {}”。",
                short_id(&plan.session_id),
                detail,
                code,
                code
            )
        } else {
            format!(
                "#{} 方案较长，请在桌面审阅后批准；微信可回复“拒绝 {}”。",
                short_id(&plan.session_id),
                code
            )
        };
        tauri::async_runtime::spawn(async move {
            let _ =
                send_interaction_text(&binding, &text, &plan.session_id, &code, &plan.request_id)
                    .await;
        });
    });
    let closed_app = app.clone();
    for event_name in ["agent://permission-closed", "agent://question-closed"] {
        let closed_app = closed_app.clone();
        app.listen(event_name, move |event| {
            let Ok(payload) = serde_json::from_str::<Value>(event.payload()) else {
                return;
            };
            let Some(id) = payload.get("requestId").and_then(Value::as_str) else {
                return;
            };
            closed_app
                .state::<WeixinState>()
                .pending
                .lock()
                .unwrap()
                .close(id);
        });
    }
    start_worker(app);
}

fn start_worker(app: &AppHandle) {
    let state = app.state::<WeixinState>();
    let running = !matches!(load_binding(), Ok(None));
    let generation = state.connection.lock().unwrap().reset(running);
    if let Some(old) = state.worker.lock().unwrap().take() {
        old.abort();
    }
    if let Some(old) = state.outbox_worker.lock().unwrap().take() {
        old.abort();
    }
    if !running {
        return;
    }
    let guard = |outbox| WorkerGuard {
        app: app.clone(),
        generation,
        outbox,
    };
    *state.worker.lock().unwrap() = Some(tauri::async_runtime::spawn(worker_loop(guard(false))));
    *state.outbox_worker.lock().unwrap() =
        Some(tauri::async_runtime::spawn(outbox_loop(guard(true))));
}

async fn outbox_loop(worker: WorkerGuard) {
    let app = &worker.app;
    let mut failures = 0_u32;
    loop {
        let notified = OUTBOX_NOTIFY
            .get_or_init(tokio::sync::Notify::new)
            .notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let binding = match load_binding() {
            Ok(Some(value)) => value,
            Ok(None) => return,
            Err(error) => {
                worker.report(Some(format!("读取微信发送队列失败，正在重试：{error}")));
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        if worker.wait_if_paused().await {
            continue;
        }
        if binding.outbox.is_empty() && binding.file_outbox.is_empty() {
            worker.report(None);
            notified.await;
            continue;
        }
        let next = binding.next_delivery(chrono::Utc::now().timestamp());
        if let delivery::Next::Wait(delay) = next {
            if let Some(delay) = delay {
                worker.report(Some(
                    "项目权限暂时无法核对，相关消息已保留，将自动重试。".into(),
                ));
                tokio::select! {
                    _ = notified => (),
                    _ = tokio::time::sleep(delay) => (),
                }
            } else {
                notified.await;
            }
            continue;
        }
        if let Err(error) = token() {
            worker.report(Some(format!("读取微信凭据失败，正在重试：{error}")));
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }
        let (result, echo_update) = match next {
            delivery::Next::Text(message) => (
                deliver_outbox_message(app, &message.client_id).await,
                message.echo_update_id.as_deref(),
            ),
            delivery::Next::File(file) => (deliver_file_head(app, file.clone()).await, None),
            delivery::Next::Wait(_) => continue,
        };
        if !worker.is_current() {
            return;
        }
        match result {
            Ok(()) => {
                failures = 0;
                worker.report(None);
            }
            Err(error) => {
                tracing::warn!(%error, "Weixin reply remains queued");
                worker.report(Some(if error == SESSION_EXPIRED {
                    error.clone()
                } else {
                    format!("微信回复发送失败，正在重试：{error}")
                }));
                if let Some(id) = echo_update {
                    crate::assistant::report_weixin_delivery(app, id, Err(&error));
                }
                failures = (failures + 1).min(5);
                tokio::time::sleep(Duration::from_secs((5_u64 << (failures - 1)).min(80))).await;
            }
        }
    }
}

impl ProjectReplyAccess {
    fn expires() -> Option<i64> {
        Some(chrono::Utc::now().timestamp() + 24 * 60 * 60)
    }
    fn expired(&self, now: i64) -> bool {
        self.expires_at.is_some_and(|deadline| now >= deadline)
    }
}

async fn project_reply_access_current(
    app: &AppHandle,
    binding: &Binding,
    scope: &ProjectReplyAccess,
) -> Result<bool, String> {
    if scope.revision != binding.access_revision || scope.expired(chrono::Utc::now().timestamp()) {
        return Ok(false);
    }
    if let Some((kind, id)) = &scope.reminder {
        let [source] = scope.projects.as_slice() else {
            return Ok(false);
        };
        if !binding.subscribed(&source.account_id, &source.project_id)
            || crate::harness::policy::require_feature("notifications").is_err()
        {
            return Ok(false);
        }
        let reader = crate::org::AssistantProjectReader::current(app)
            .await
            .ok_or("暂时无法核对项目账号")?;
        let fresh = crate::project_reminders::event_id(&reader, source, *kind).await?;
        reader.check_current().await?;
        return Ok(fresh.as_ref() == Some(id));
    }
    if scope.sources.is_empty() && scope.projects.is_empty() {
        return Ok(true);
    }
    let reader = crate::org::AssistantProjectReader::current(app)
        .await
        .ok_or("暂时无法核对项目账号")?;
    if !scope.sources.is_empty() {
        let visible = accessible_sessions(app, binding);
        for source in &scope.sources {
            let current = crate::org::project_binding(&source.session_id)?;
            if current.as_ref() != Some(&source.binding)
                || !visible.iter().any(|s| s.session_id == source.session_id)
            {
                return Ok(false);
            }
        }
    }
    let mut projects = HashMap::new();
    for expected in scope
        .sources
        .iter()
        .map(|source| &source.binding)
        .chain(&scope.projects)
    {
        if !reader.check_read(expected, &mut projects).await? {
            return Ok(false);
        }
    }
    reader.check_current().await?;
    Ok(true)
}

async fn deliver_outbox_message(app: &AppHandle, id: &str) -> Result<(), String> {
    let _guard = OUTBOX_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let binding = load_binding()?.ok_or("微信已解除绑定")?;
    let Some(message) = binding.outbox.iter().find(|row| row.client_id == id) else {
        return Ok(());
    };
    let check = match &message.check {
        Some(check) => check.clone(),
        None => DeliveryCheck::capture(&binding.access_revision, message.session_id.as_deref())?
            .with_scope(message.project_access.as_ref()),
    };
    let allowed = delivery::verify(
        &binding,
        id,
        &check,
        delivery::text_access(app, &binding, message, &check),
    )
    .await?;
    match allowed {
        None => return Ok(()),
        Some(false) => {
            mutate_binding(|current| {
                if current.bot_id == binding.bot_id && current.user_id == binding.user_id {
                    current.outbox.retain(|row| row.client_id != id);
                }
                Ok(())
            })?;
            return Ok(());
        }
        Some(true) => {}
    }
    if let Some(session_id) = &message.session_id {
        let checked = mutate_binding(|current| {
            if current.bot_id != binding.bot_id
                || current.user_id != binding.user_id
                || current.access_revision != binding.access_revision
                || !current
                    .outbox
                    .iter()
                    .any(|row| row.client_id == message.client_id)
            {
                return Ok(());
            }
            if !current
                .outbound_pending
                .iter()
                .any(|(id, _)| id == &message.client_id)
            {
                current
                    .outbound_pending
                    .push_back((message.client_id.clone(), session_id.clone()));
                while current.outbound_pending.len() > MAX_ROUTES {
                    current.outbound_pending.pop_front();
                }
            }
            Ok(())
        })?;
        if checked.bot_id != binding.bot_id
            || checked.user_id != binding.user_id
            || checked.access_revision != binding.access_revision
            || !checked
                .outbox
                .iter()
                .any(|row| row.client_id == message.client_id)
        {
            return Ok(());
        }
    }
    if let (Some(code), Some(request)) = (&message.request_code, &message.request_id) {
        app.state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .track_delivery(&binding, code, request, &message.client_id);
    }
    let response = api_post(
        &binding.base_url,
        "ilink/bot/sendmessage",
        Some(&token()?),
        json!({
            "msg": {
                "from_user_id": "", "to_user_id": binding.user_id,
                "client_id": message.client_id, "message_type": 2,
                "message_state": 2,
                "context_token": reply_context(message, &binding),
                "item_list": [{"type": 1, "text_item": {"text": message.text}}]
            },
            "base_info": base_info()
        }),
        Duration::from_secs(15),
    )
    .await?;
    let response_id = response.get("message_id").and_then(|value| {
        value
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| value.as_u64().map(|number| number.to_string()))
    });
    let saved = mutate_binding(|current| {
        if current.bot_id != binding.bot_id || current.user_id != binding.user_id {
            return Ok(());
        }
        if let Some(index) = current
            .outbox
            .iter()
            .position(|row| row.client_id == message.client_id)
        {
            current.outbox.remove(index);
            if let Some(session_id) = &message.session_id {
                if let Some(message_id) = &response_id {
                    remember_outbound_route(current, message_id.clone(), session_id.clone());
                }
            }
        }
        Ok(())
    })?;
    if saved.bot_id == binding.bot_id
        && saved.user_id == binding.user_id
        && saved.access_revision == binding.access_revision
        && message.request_code.is_some()
    {
        app.state::<WeixinState>()
            .pending
            .lock()
            .unwrap()
            .mark_presented(&saved, &message.client_id, response_id);
    }
    if let Some(id) = message.echo_update_id.as_deref() {
        if saved.user_id == binding.user_id
            && saved.bot_id == binding.bot_id
            && saved.access_revision == binding.access_revision
            && !saved
                .outbox
                .iter()
                .any(|part| part.echo_update_id.as_deref() == Some(id))
        {
            crate::assistant::report_weixin_delivery(app, id, Ok(()));
        }
    }
    Ok(())
}

fn recover_inflight(binding: &Binding) -> Result<(), String> {
    let process = assistant_process_id();
    if binding
        .assistant_requests
        .iter()
        .any(|entry| !entry.belongs_to(process))
    {
        mutate_binding(|current| {
            if current.bot_id != binding.bot_id || current.user_id != binding.user_id {
                return Err("微信绑定已变化".into());
            }
            let interrupted = current
                .assistant_requests
                .iter()
                .filter(|entry| !entry.belongs_to(process))
                .count();
            if interrupted == 0 {
                return Ok(());
            }
            if current.outbox.len() >= MAX_OUTBOX {
                return Err("微信待发送消息过多，暂缓恢复".into());
            }
            current.outbox.push_back(OutboundText {
                check: None,
                reply_revision: None,
                client_id: Uuid::now_v7().to_string(),
                text: format!(
                    "有 {interrupted} 条助理请求在重启时结果待核验，请先查看原任务和成果。"
                ),
                session_id: None,
                context_token: current.context_token.clone(),
                request_code: None,
                request_id: None,
                echo_update_id: None,
                project_access: None,
            });
            current
                .assistant_requests
                .retain(|entry| entry.belongs_to(process));
            Ok(())
        })?;
        OUTBOX_NOTIFY
            .get_or_init(tokio::sync::Notify::new)
            .notify_one();
    }
    loop {
        let current = load_binding()?.ok_or("微信已解除绑定")?;
        if current.bot_id != binding.bot_id || current.user_id != binding.user_id {
            return Err("微信绑定已变化".into());
        }
        let Some(attempt) = current.inflight.front().cloned() else {
            return Ok(());
        };
        mutate_binding(|current| {
            if current.bot_id != binding.bot_id || current.user_id != binding.user_id {
                return Err("微信绑定已变化".into());
            }
            if current
                .inflight
                .front()
                .is_none_or(|front| front.message_id != attempt.message_id)
            {
                return Ok(());
            }
            if current.outbox.len() >= MAX_OUTBOX {
                return Err("微信待发送消息过多，暂缓接收新指令".into());
            }
            current.outbox.push_back(OutboundText {
                check: None,
                reply_revision: None,
                client_id: Uuid::now_v7().to_string(),
                text: format!(
                    "上次微信指令的执行结果未能确认：{}。请先发送“状态”或在桌面核对，再决定是否重发。",
                    attempt.description
                ),
                session_id: None,
                context_token: current.context_token.clone(),
                request_code: None, request_id: None, echo_update_id: None, project_access: None,
            });
            current.inflight.pop_front();
            Ok(())
        })?;
        OUTBOX_NOTIFY
            .get_or_init(tokio::sync::Notify::new)
            .notify_one();
    }
}

async fn worker_loop(worker: WorkerGuard) {
    let app = &worker.app;
    let mut failures = 0_u32;
    let mut notified_start = false;
    loop {
        let binding = match load_binding() {
            Ok(Some(value)) => value,
            Ok(None) => return,
            Err(error) => {
                worker.report(Some(format!("读取微信通道配置失败，正在重试：{error}")));
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        if worker.wait_if_paused().await {
            continue;
        }
        if let Err(error) = recover_inflight(&binding) {
            tracing::warn!(%error, "failed to reconcile unfinished Weixin command");
            worker.report(Some(format!("恢复未完成的微信指令失败，正在重试：{error}")));
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }
        let token = match token() {
            Ok(value) => value,
            Err(error) => {
                worker.report(Some(format!("读取微信凭据失败，正在重试：{error}")));
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        if !notified_start {
            match notify_lifecycle(&binding, &token, true).await {
                Ok(()) => notified_start = true,
                Err(error) if error == SESSION_EXPIRED => {
                    tracing::warn!(%error, "failed to notify Weixin channel start");
                    worker.report(Some(error));
                    continue;
                }
                Err(error) => tracing::warn!(%error, "failed to notify Weixin channel start"),
            }
        }
        let response = api_post(
            &binding.base_url,
            "ilink/bot/getupdates",
            Some(&token),
            json!({"get_updates_buf": binding.cursor, "base_info": base_info()}),
            Duration::from_secs(50),
        )
        .await;
        if !worker.is_current() {
            return;
        }
        let response = match response {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!(%error, "Weixin polling failed");
                worker.report(Some(error));
                failures = (failures + 1).min(6);
                let delay = (5_u64 << (failures - 1)).min(120);
                tokio::time::sleep(Duration::from_secs(delay)).await;
                continue;
            }
        };
        let Some(messages) = response.get("msgs").and_then(Value::as_array) else {
            worker.report(Some("微信消息响应缺少有效消息列表，正在重试".into()));
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        let messages = messages.clone();
        let mut processed_all = true;
        for message in messages {
            if let Err(error) = process_message(app, &binding, &message).await {
                tracing::warn!(%error, "Weixin message failed");
                processed_all = false;
                break;
            }
        }
        if !processed_all {
            worker.report(Some("处理微信消息失败，正在重试".into()));
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }
        if let Some(cursor) = response
            .get("get_updates_buf")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            if let Err(error) = mutate_binding(|current| {
                if !current.matches_poll(&binding) {
                    return Err("微信绑定或消息进度已变化".into());
                }
                current.commit_poll(cursor);
                Ok(())
            }) {
                tracing::warn!(%error, "failed to save Weixin cursor");
                worker.report(Some(format!("保存微信消息进度失败，正在重试：{error}")));
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        }
        failures = 0;
        worker.report(None);
    }
}

fn protocol_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .or_else(|| value.as_u64().map(|number| number.to_string()))
}

fn remember_outbound_route(binding: &mut Binding, message_id: String, session_id: String) {
    binding.outbound_routes.retain(|(id, _)| id != &message_id);
    binding.outbound_routes.push_back((message_id, session_id));
    while binding.outbound_routes.len() > MAX_ROUTES {
        binding.outbound_routes.pop_front();
    }
}

fn reply_context<'a>(message: &'a OutboundText, binding: &'a Binding) -> Option<&'a String> {
    message
        .context_token
        .as_ref()
        .or(binding.context_token.as_ref())
}

fn reconcile_bot_echo(binding: &mut Binding, message: &Value) -> bool {
    let Some(client_id) = message.get("client_id").and_then(Value::as_str) else {
        return false;
    };
    let Some((_, session_id)) = binding
        .outbound_pending
        .iter()
        .find(|(id, _)| id == client_id)
        .cloned()
    else {
        return false;
    };
    let mut confirmed = false;
    if let Some(message_id) = message.get("message_id").and_then(protocol_id) {
        confirmed = true;
        remember_outbound_route(binding, message_id, session_id.clone());
    }
    if let Some(items) = message.get("item_list").and_then(Value::as_array) {
        for item in items {
            if let Some(message_id) = item.get("msg_id").and_then(protocol_id) {
                confirmed = true;
                remember_outbound_route(binding, message_id, session_id.clone());
            }
        }
    }
    if !confirmed {
        return false;
    }
    binding.outbox.retain(|entry| {
        entry.client_id != client_id || entry.session_id.as_ref() != Some(&session_id)
    });
    binding.outbound_pending.retain(|(id, _)| id != client_id);
    true
}

fn valid_inbound_id(id: &str) -> bool {
    id.len() <= 1024 && !id.trim().is_empty()
}

fn message_id(message: &Value) -> Option<String> {
    let id = |key| message.get(key).and_then(protocol_id);
    id("message_id").or_else(|| id("client_id")).or_else(|| {
        Some(format!(
            "seq:{}:{}",
            message.get("seq")?.as_u64()?,
            message.get("create_time_ms")?.as_u64()?
        ))
    })
}

fn quoted_session_marker(reference: &Value) -> Result<Option<&str>, String> {
    let item_text = reference
        .get("message_item")
        .and_then(|item| item.get("text_item"))
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str);
    let title = reference.get("title").and_then(Value::as_str);
    let mut markers = [item_text, title].into_iter().flatten().filter_map(|text| {
        let rest = text.trim_start().strip_prefix('#')?;
        let marker = rest.split(|ch: char| !ch.is_ascii_hexdigit()).next()?;
        (marker.len() == 8).then_some(marker)
    });
    let marker = markers.next();
    if let (Some(marker), Some(other)) = (marker, markers.next()) {
        if !marker.eq_ignore_ascii_case(other) {
            return Err("引用消息包含冲突的任务编号，请先发送“任务”并重新选择。".into());
        }
    }
    Ok(marker)
}

fn quoted_session_target<'a>(
    binding: &Binding,
    sessions: &'a [SessionSummary],
    all_sessions: &[SessionSummary],
    reference: &Value,
) -> Result<Option<&'a str>, String> {
    let quoted_id = reference.get("svr_id").and_then(protocol_id);
    let marker = quoted_session_marker(reference)?;
    if let Some((_, mapped)) = quoted_id.as_deref().and_then(|quoted| {
        binding
            .outbound_routes
            .iter()
            .find(|(message_id, _)| message_id == quoted)
    }) {
        let session = sessions
            .iter()
            .find(|session| session.session_id == *mapped)
            .ok_or("引用消息所属任务已不可访问，请发送“任务”重新选择。")?;
        if marker.is_some_and(|marker| !short_id(mapped).eq_ignore_ascii_case(marker)) {
            return Err("引用消息包含冲突的任务编号，请先发送“任务”并重新选择。".into());
        }
        return Ok(Some(&session.session_id));
    }
    if let Some(marker) = marker {
        let mut matches = all_sessions
            .iter()
            .filter(|session| short_id(&session.session_id).eq_ignore_ascii_case(marker));
        if let (Some(session), None) = (matches.next(), matches.next()) {
            if let Some(authorized) = sessions.iter().find(|s| s.session_id == session.session_id) {
                return Ok(Some(&authorized.session_id));
            }
        }
        return Err("引用消息所属任务已不可访问或编号不唯一，请先发送“任务”并重新选择。".into());
    }
    if quoted_id.is_some() {
        return Err(
            "无法识别引用消息所属任务，请先发送“任务”并使用“切换 #编号”选择任务，再发送内容。"
                .into(),
        );
    }
    Ok(None)
}

async fn process_message(app: &AppHandle, start: &Binding, message: &Value) -> Result<(), String> {
    let mut binding = load_binding()?.ok_or("微信未绑定")?;
    if !binding.matches_poll(start) {
        return Err("微信绑定或消息进度已变化".into());
    }
    let authorization = PromptAuthorization::from_binding(&binding);
    if message.get("message_type").and_then(Value::as_u64) == Some(2)
        && message
            .get("client_id")
            .and_then(Value::as_str)
            .is_some_and(|client_id| {
                binding
                    .outbound_pending
                    .iter()
                    .any(|(id, _)| id == client_id)
                    || binding
                        .file_outbox
                        .iter()
                        .any(|file| file.client_id == client_id && file.awaiting_receipt)
            })
    {
        mutate_binding(|current| {
            authorization.require_current(current)?;
            reconcile_bot_echo(current, message);
            if let Some(client_id) = message.get("client_id").and_then(Value::as_str) {
                let session = current
                    .file_outbox
                    .iter_mut()
                    .find(|file| file.client_id == client_id && file.awaiting_receipt)
                    .map(|file| {
                        file.confirmed = true;
                        file.session_id.clone()
                    });
                if let Some(session) = session.filter(|id| !id.is_empty()) {
                    if let Some(id) = message.get("message_id").and_then(protocol_id) {
                        remember_outbound_route(current, id, session);
                    }
                }
            }
            Ok(())
        })?;
        if let Some(client_id) = message.get("client_id").and_then(Value::as_str) {
            app.state::<WeixinState>()
                .pending
                .lock()
                .unwrap()
                .mark_presented(
                    &binding,
                    client_id,
                    message.get("message_id").and_then(protocol_id),
                );
        }
        OUTBOX_NOTIFY
            .get_or_init(tokio::sync::Notify::new)
            .notify_one();
        return Ok(());
    }
    if message.get("from_user_id").and_then(Value::as_str) != Some(binding.user_id.as_str())
        || message
            .get("group_id")
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty())
        || message.get("message_type").and_then(Value::as_u64) != Some(1)
    {
        return Ok(());
    }
    let Some(id) = message_id(message).filter(|id| valid_inbound_id(id)) else {
        tracing::warn!("skipping Weixin message with invalid identifier");
        // A malformed row cannot be repaired by replaying the same poll.
        let _ = send_text(
            &binding,
            "消息编号缺失或过长，本次未执行。请重新发送。",
            None,
        )
        .await;
        return Ok(());
    };
    if binding.already_processed(&id) {
        return Ok(());
    }
    let context = message
        .get("context_token")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty());
    if let Some(context) = context {
        let first_context = binding.context_token.as_ref().is_none_or(String::is_empty);
        binding = mutate_binding(|current| {
            authorization.require_current(current)?;
            current.context_token = Some(context.into());
            OUTBOX_NOTIFY
                .get_or_init(tokio::sync::Notify::new)
                .notify_one();
            Ok(())
        })?;
        if first_context {
            let _ = app.emit(STATUS_CHANGED, ());
        }
    }
    let mut input = String::new();
    if let Some(items) = message.get("item_list").and_then(Value::as_array) {
        for item in items {
            if let Some(value) = item
                .get("text_item")
                .and_then(|v| v.get("text"))
                .and_then(Value::as_str)
            {
                input.push_str(value);
            } else if let Some(value) = item
                .get("voice_item")
                .and_then(|v| v.get("text"))
                .and_then(Value::as_str)
            {
                input.push_str(value);
            }
        }
    }
    if input.len() > MAX_INPUT_CHARS {
        send_text(&binding, "消息过长，请拆分成较短的指令发送。", None).await?;
        return Ok(());
    }
    binding.check_inbound_capacity()?;
    let attachments = match download_attachments(app, message).await {
        Ok(paths) => paths,
        Err(error) => {
            send_text(&binding, &format!("附件接收失败：{error}"), None).await?;
            return Ok(());
        }
    };
    if input.trim().is_empty() && attachments.0.is_empty() {
        send_text(
            &binding,
            "暂不支持这条消息的格式。请发送文字、语音转写、图片或常见文档。",
            None,
        )
        .await?;
        return Ok(());
    }
    let description: String = if input.trim().is_empty() {
        "附件消息".into()
    } else {
        input.trim().chars().take(80).collect()
    };
    let bot_id = binding.bot_id.clone();
    binding = mutate_binding(|current| {
        if current.bot_id != bot_id {
            return Err("微信绑定已变化".into());
        }
        if !current.matches_poll(start) {
            return Err("微信绑定或消息进度已变化".into());
        }
        current.record_inbound(&id)?;
        current.inflight.push_back(InboundAttempt {
            message_id: id.clone(),
            description,
        });
        Ok(())
    })?;
    let reference = message
        .get("item_list")
        .and_then(Value::as_array)
        .and_then(|items| items.iter().find_map(|item| item.get("ref_msg")));
    let prompt = if input.trim().is_empty() {
        "请查看我发送的附件。"
    } else {
        input.trim()
    };
    let result = route_message(
        app,
        &mut binding,
        &authorization,
        prompt,
        reference,
        attachments.into_paths(),
    )
    .await;
    if let Err(error) = result {
        send_text(&binding, &format!("无法执行：{error}"), None).await?;
    }
    if !id.is_empty() {
        mutate_binding(|current| {
            current.inflight.retain(|attempt| attempt.message_id != id);
            Ok(())
        })?;
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum EchoRoute {
    Project,
    TaskQuery,
}

fn default_new_task_prompt(input: &str) -> Option<&str> {
    input
        .strip_prefix("新任务：")
        .or_else(|| input.strip_prefix("新任务:"))
        .or_else(|| input.strip_prefix("/new "))
}

fn echo_route(input: &str, reference: Option<&Value>, attachments: &[String]) -> Option<EchoRoute> {
    if reference.is_some() {
        return None;
    }
    if attachments.is_empty() {
        if let Some(query) = crate::assistant::ReadQuery::parse(input) {
            return Some(if query.is_project() {
                EchoRoute::Project
            } else {
                EchoRoute::TaskQuery
            });
        }
    }
    // Route explicit project assignments to Echo. Keep ordinary instructions
    // mentioning a project, quoted replies and numbered workspaces in place.
    static ASSIGN: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"^(?:请|麻烦)?(?:帮我)?(?:给|为|向|在)\s*",
            r"(?<target>(?:项目\s*)?[《“][^》”\r\n]{1,120}[》”](?:\s*项目)?|[\p{L}\p{N} _·.-]{0,120}?项目)",
            r"\s*(?:里|下|中)?\s*(?<action>(?:发送?|发起|下发|派发?|分派|分配|指派|布置|安排|新建|创建|新增|添加|建)",
            r"\s*(?:一个|一项|一条|个|条)?新?任务)?"
        ))
        .expect("valid project assignment pattern")
    });
    let new_task = default_new_task_prompt(input);
    let request = ASSIGN.captures(new_task.unwrap_or(input).trim_start())?;
    let target = &request["target"];
    let named_project =
        target != "项目" && (target.starts_with("项目") || target.ends_with("项目"));
    (request.name("action").is_some() || (new_task.is_some() && named_project))
        .then_some(EchoRoute::Project)
}

fn return_to_echo(
    binding: &mut Binding,
    authorization: &PromptAuthorization,
) -> Result<(), String> {
    if binding.active_session.is_some() {
        *binding = mutate_binding(|current| {
            authorization.require_current(current)?;
            current.active_session = None;
            Ok(())
        })?;
    }
    Ok(())
}

async fn route_message(
    app: &AppHandle,
    binding: &mut Binding,
    authorization: &PromptAuthorization,
    input: &str,
    reference: Option<&Value>,
    attachments: Vec<String>,
) -> Result<(), String> {
    if attachments.is_empty() {
        if let Some((verb, code)) = permission_reply(input) {
            let code = app
                .state::<WeixinState>()
                .pending
                .lock()
                .unwrap()
                .permission_code(binding, verb, code.as_deref(), reference)?;
            return resolve_interaction(app, binding, verb, &code, "").await;
        }
    }
    if let Some(route) = echo_route(input, reference, &attachments) {
        if route == EchoRoute::Project {
            return_to_echo(binding, authorization)?;
        }
        return send_assistant_prompt(app, authorization, input, attachments).await;
    }
    // Keep hidden and unauthorized ids for ambiguity detection, but never
    // make them candidates for dispatch. A truncated id cannot distinguish
    // a revoked task from a different accessible task with the same suffix.
    let all_sessions = crate::sessions::list_all_sessions(reference.is_some()).unwrap_or_default();
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let sessions: Vec<_> = all_sessions
        .iter()
        .filter(|session| task_session_workspace(binding, session, &access).is_some())
        .cloned()
        .collect();
    let quoted_target = reference
        .map(|reference| quoted_session_target(binding, &sessions, &all_sessions, reference))
        .transpose()?
        .flatten();
    if attachments.is_empty() {
        if let Some(request) = crate::assistant::WeixinFileRequest::parse(input) {
            let audience = authorization.assistant_audience();
            let current = if let Some(target) = quoted_target.or(binding.active_session.as_deref())
            {
                Some(target.to_owned())
            } else {
                crate::assistant::current_session(&audience)?
            };
            let Some(id) = current else {
                return send_text(binding, "当前会话里还没有可发送的文件。", None).await;
            };
            authorization.check_task(app, &id)?;
            if let Some(question) =
                crate::assistant::return_weixin_file(app, &id, &audience, &request).await?
            {
                return send_text(binding, &question, Some(&id)).await;
            }
            return Ok(());
        }
    }
    if attachments.is_empty() && matches!(input, "返回助理" | "/assistant") {
        return_to_echo(binding, authorization)?;
        return send_text(binding, "已返回 Echo。", None).await;
    }
    if attachments.is_empty() {
        if let Some((verb, code)) = input.split_once(' ') {
            if matches!(verb, "确认助理" | "拒绝助理") {
                let (id, indices) = handoff_reply(code)?;
                let result = crate::assistant::resolve_action(
                    app,
                    None,
                    Some(&authorization.assistant_audience()),
                    id,
                    verb == "确认助理",
                    indices.as_deref(),
                )
                .await?;
                let session =
                    crate::assistant::current_session(&authorization.assistant_audience())?
                        .ok_or("助理会话已变化")?;
                return send_text(binding, &result, Some(&session)).await;
            }
        }
    }
    if attachments.is_empty() && (input == "帮助" || input == "/help") {
        return send_text(
            binding,
            concat!(
                "Echo · 微信常用指令\n\n",
                "• 查看所有项目 / 项目列表 2：查看项目、翻页\n",
                "• “给《新品》项目发任务，整理上线清单”\n",
                "  新建的任务仅自己可见，发出后可继续和 Echo 聊天。\n",
                "• 任务 / 任务2：查看任务、翻页\n",
                "• 切换 #编号：进入已有任务\n",
                "• 状态 / 停止：查看或停止当前任务\n",
                "• 工作区：查看可用目录\n",
                "• 新任务：内容（新建并进入独立任务）\n",
                "• 返回助理：回到 Echo\n",
                "• /文件 相对路径：取回文件（需桌面交接或开启工作区文件读取）",
            ),
            None,
        )
        .await;
    }
    if attachments.is_empty() {
        if let Some(page) = task_page_command(input)? {
            let (sessions, projects): (Vec<_>, Vec<_>) =
                crate::assistant::catalog_tasks(app, false)
                    .await?
                    .into_iter()
                    .map(|entry| (entry.summary, entry.project))
                    .unzip();
            let text = format_task_page(&sessions, binding.active_session.as_deref(), page)?;
            let projects = projects
                .into_iter()
                .skip((page - 1) * TASKS_PER_PAGE)
                .take(TASKS_PER_PAGE)
                .flatten()
                .collect();
            authorization.with_binding(|_| Ok(()))?;
            return queue_scoped_text(
                binding,
                &text,
                None,
                None,
                Some(ProjectReplyAccess {
                    expires_at: ProjectReplyAccess::expires(),
                    revision: authorization.access_revision.clone(),
                    reminder: None,
                    catalog_only: true,
                    sources: Vec::new(),
                    projects,
                }),
                Some(&binding.access_revision),
                None,
            );
        }
    }
    if let Some(target) = attachments
        .is_empty()
        .then(|| {
            input
                .strip_prefix("切换 ")
                .or_else(|| input.strip_prefix("/switch "))
        })
        .flatten()
    {
        let target = target.trim().trim_start_matches('#');
        let matches: Vec<_> = sessions
            .iter()
            .filter(|s| {
                s.session_id == target || short_id(&s.session_id).eq_ignore_ascii_case(target)
            })
            .collect();
        if matches.len() != 1 {
            return Err("未找到唯一会话，请发送“任务”查看编号".into());
        }
        crate::org::require_assistant_task_access(app, &matches[0].session_id).await?;
        *binding = mutate_binding(|current| {
            authorization.require_current(current)?;
            current.active_session = Some(matches[0].session_id.clone());
            Ok(())
        })?;
        return send_text(
            binding,
            &format!(
                "已切换到 #{}《{}》",
                short_id(&matches[0].session_id),
                matches[0].title
            ),
            Some(&matches[0].session_id),
        )
        .await;
    }
    if attachments.is_empty() && (input == "状态" || input == "/status") {
        if binding.active_session.is_none() {
            return send_text(binding, "当前对话是 Echo。可以直接问某个任务的进展。", None).await;
        }
        let current = sessions
            .iter()
            .find(|s| Some(&s.session_id) == binding.active_session.as_ref())
            .ok_or("尚未选择任务，请发送“任务”")?;
        crate::org::require_assistant_task_access(app, &current.session_id).await?;
        return send_text(
            binding,
            &format!(
                "当前任务 #{}《{}》\n工作区：{}\n状态：{}",
                short_id(&current.session_id),
                current.title,
                current.cwd,
                current.status.as_deref().unwrap_or("未知")
            ),
            Some(&current.session_id),
        )
        .await;
    }
    if attachments.is_empty() && (input == "工作区" || input == "/workspaces") {
        let workspaces = numbered_workspaces(app);
        let text = if workspaces.is_empty() {
            "暂无可选工作区。发送“新任务：内容”会自动创建独立任务目录。".into()
        } else {
            format!(
                "可用于新任务的工作区：\n{}",
                workspaces
                    .iter()
                    .enumerate()
                    .map(|(index, cwd)| format!(
                        "{}. {}{}",
                        index + 1,
                        cwd,
                        if default_workspace(binding) == Some(cwd.as_str()) {
                            "（默认）"
                        } else {
                            ""
                        }
                    ))
                    .collect::<Vec<_>>()
                    .join("\n")
            )
        };
        return send_text(binding, &text, None).await;
    }
    if attachments.is_empty() && (input == "停止" || input == "/stop") {
        if binding.active_session.is_none() {
            let session = crate::assistant::current_session(&authorization.assistant_audience())?
                .ok_or("没有正在运行的助理会话")?;
            authorization.check_session(app, &session)?;
            let prompt = app
                .state::<WeixinState>()
                .assistant_turns
                .lock()
                .unwrap()
                .get(&session)
                .filter(|turn| turn.is_active_for(authorization))
                .map(|turn| turn.prompt_id.clone())
                .ok_or("没有正在运行的微信助理回合")?;
            crate::harness::commands::agent_cancel(
                app.state(),
                session.clone(),
                Some("stop".into()),
                Some(prompt),
                None,
                None,
                None,
                None,
            )
            .await?;
            return send_text(binding, "已处理停止请求。", Some(&session)).await;
        }
        let current = sessions
            .iter()
            .find(|s| Some(&s.session_id) == binding.active_session.as_ref())
            .ok_or("尚未选择任务")?;
        crate::org::require_assistant_task_access(app, &current.session_id).await?;
        authorization.check_task(app, &current.session_id)?;
        crate::harness::commands::agent_cancel(
            app.state::<HarnessState>(),
            current.session_id.clone(),
            Some("stop".into()),
            None,
            None,
            None,
            None,
            None,
        )
        .await?;
        return send_text(
            binding,
            &format!(
                "已请求停止 #{}《{}》",
                short_id(&current.session_id),
                current.title
            ),
            Some(&current.session_id),
        )
        .await;
    }
    if let Some(relative) = attachments
        .is_empty()
        .then(|| {
            input
                .strip_prefix("/文件 ")
                .or_else(|| input.strip_prefix("/file "))
        })
        .flatten()
    {
        let current = sessions
            .iter()
            .find(|s| Some(&s.session_id) == binding.active_session.as_ref())
            .ok_or("尚未选择任务")?;
        send_workspace_file(app, authorization, &current.session_id, relative).await?;
        return send_text(
            binding,
            &format!(
                "已加入微信发送队列 #{}：{}",
                short_id(&current.session_id),
                relative.trim()
            ),
            Some(&current.session_id),
        )
        .await;
    }
    if let Some((verb, rest)) = attachments
        .is_empty()
        .then(|| input.split_once(' '))
        .flatten()
    {
        let code = rest.split_whitespace().next().unwrap_or("").to_uppercase();
        if matches!(verb, "通过" | "拒绝" | "回答") {
            return resolve_interaction(app, binding, verb, &code, rest).await;
        }
    }
    let default_prompt = default_new_task_prompt(input);
    let numbered_prompt = input
        .strip_prefix("新任务 ")
        .and_then(|rest| rest.split_once('：').or_else(|| rest.split_once(':')))
        .and_then(|(number, prompt)| {
            number
                .trim()
                .parse::<usize>()
                .ok()
                .map(|index| (index, prompt))
        });
    if input.starts_with("新任务 ") && numbered_prompt.is_none() {
        return Err("请使用“新任务 2：内容”并填写有效工作区编号".into());
    }
    if let Some((workspace_index, prompt)) = default_prompt
        .map(|prompt| (None, prompt))
        .or_else(|| numbered_prompt.map(|(index, prompt)| (Some(index), prompt)))
    {
        if workspace_index == Some(0) {
            return Err("工作区编号从 1 开始".into());
        }
        let prompt = prompt.trim();
        if prompt.is_empty() {
            return Err("新任务内容不能为空".into());
        }
        ensure_runtime(app).await?;
        let cwd = authorization.with_binding(|current| {
            let selected = match workspace_index {
                Some(index) => numbered_workspaces(app)
                    .get(index - 1)
                    .cloned()
                    .ok_or("工作区编号无效，请发送“工作区”查看可用目录")?,
                None => default_workspace(current).unwrap_or_default().to_owned(),
            };
            if selected.is_empty() {
                return crate::harness::commands::agent_prepare_task_workspace(
                    app.clone(),
                    Uuid::now_v7().to_string(),
                );
            }
            crate::assistant::task_workspace(&access, &selected)
                .map(|path| path.to_string_lossy().into_owned())
                .map_err(|_| {
                    "工作区不可用，请发送“工作区”查看可用目录或在桌面更改默认工作区".to_owned()
                })
        })?;
        let session_id = crate::harness::commands::agent_new_session(
            app.clone(),
            app.state::<HarnessState>(),
            cwd,
            None,
            Some("ask".into()),
            None,
            None,
            None,
        )
        .await?;
        *binding = mutate_binding(|current| {
            authorization.require_current(current)?;
            current.active_session = Some(session_id.clone());
            Ok(())
        })?;
        send_text(
            binding,
            &format!("已创建任务 #{}，正在提交消息。", short_id(&session_id)),
            Some(&session_id),
        )
        .await?;
        return submit_assistant_prompt(
            app,
            authorization,
            &session_id,
            prompt.into(),
            attachments,
            Uuid::now_v7().to_string(),
        );
    }
    if quoted_target.is_none() && binding.active_session.is_none() {
        return send_assistant_prompt(app, authorization, input, attachments).await;
    }
    let current = sessions
        .iter()
        .find(|s| {
            Some(s.session_id.as_str()) == quoted_target.or(binding.active_session.as_deref())
        })
        .ok_or("尚未选择任务，请发送“任务”选择已有会话，或发送“新任务：...”")?;
    crate::org::require_assistant_task_access(app, &current.session_id).await?;
    authorization.check_task(app, &current.session_id)?;
    ensure_runtime(app).await?;
    if app
        .state::<HarnessState>()
        .session_workspace(&current.session_id)
        .is_err()
    {
        crate::harness::commands::agent_load_session(
            app.clone(),
            app.state::<HarnessState>(),
            current.session_id.clone(),
            current.cwd.clone(),
        )
        .await?;
    }
    submit_assistant_prompt(
        app,
        authorization,
        &current.session_id,
        input.into(),
        attachments,
        Uuid::now_v7().to_string(),
    )?;
    send_text(
        binding,
        &format!(
            "已接收 #{}《{}》的请求",
            short_id(&current.session_id),
            current.title
        ),
        Some(&current.session_id),
    )
    .await
}

async fn send_assistant_prompt(
    app: &AppHandle,
    authorization: &PromptAuthorization,
    input: &str,
    attachments: Vec<String>,
) -> Result<(), String> {
    authorization.with_binding(|_| Ok(()))?;
    let session = crate::assistant::open(app).await?;
    let state = app.state::<HarnessState>();
    ensure_runtime(app).await?;
    if state.session_workspace(&session.session_id).is_err() {
        crate::harness::commands::agent_load_session(
            app.clone(),
            state,
            session.session_id.clone(),
            session.cwd,
        )
        .await?;
    }
    submit_assistant_prompt(
        app,
        authorization,
        &session.session_id,
        input.into(),
        attachments,
        Uuid::now_v7().to_string(),
    )
}

pub(crate) fn submit_assistant_prompt(
    app: &AppHandle,
    authorization: &PromptAuthorization,
    session_id: &str,
    input: String,
    attachments: Vec<String>,
    prompt_id: String,
) -> Result<(), String> {
    let weixin = app.state::<WeixinState>();
    let check = DeliveryCheck::capture(&authorization.access_revision, Some(session_id))?;
    // Register before the durable queue and before spawn. Session-wide
    // withdrawal now includes turns still waiting for their per-session gate.
    let admission =
        echo_agent_runtime::session::helpers::host_prompt_admission::HostPromptAdmission::begin(
            session_id, &prompt_id,
        )?;
    mutate_binding(|binding| {
        authorization.require_current(binding)?;
        if binding
            .assistant_requests
            .iter()
            .any(|entry| entry.prompt() == prompt_id)
        {
            return Err("此回合已进入微信处理队列".into());
        }
        if binding
            .assistant_requests
            .iter()
            .filter(|entry| {
                entry.session() == session_id && entry.belongs_to(assistant_process_id())
            })
            .count()
            >= 8
        {
            return Err("该会话的待处理消息已达上限，请稍候".into());
        }
        if binding.assistant_requests.len() >= MAX_INFLIGHT {
            return Err("待处理的助理请求过多".into());
        }
        binding.assistant_requests.push(AssistantRequest::Current {
            prompt: prompt_id.clone(),
            session: session_id.into(),
            process: assistant_process_id(),
        });
        Ok(())
    })?;
    let gate = {
        let mut gates = weixin.prompt_gates.lock().unwrap();
        gates.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = gates.get(session_id).and_then(std::sync::Weak::upgrade) {
            gate
        } else {
            let gate = std::sync::Arc::new(tokio::sync::Mutex::new(()));
            gates.insert(session_id.into(), std::sync::Arc::downgrade(&gate));
            gate
        }
    };
    let app = app.clone();
    let authorization = authorization.clone();
    let session_id = session_id.to_owned();
    tauri::async_runtime::spawn(async move {
        let _turn_guard = gate.lock().await;
        if admission.withdrawn() || authorization.check_task(&app, &session_id).is_err() {
            let _ = finish_assistant_request(&authorization, &prompt_id);
            crate::assistant::finish_dispatched_action(
                &session_id,
                &prompt_id,
                if admission.withdrawn() {
                    "任务请求已停止，未派发"
                } else {
                    "授权已变化，任务请求未派发"
                },
            );
            return;
        }
        let (completion, mut done) = tokio::sync::oneshot::channel();
        app.state::<WeixinState>()
            .assistant_turns
            .lock()
            .unwrap()
            .insert(
                session_id.clone(),
                AssistantTurn {
                    check,
                    prompt_id: prompt_id.clone(),
                    authorization: authorization.clone(),
                    admitted: false,
                    send_created_text: explicitly_requests_file_delivery(&input),
                    files: Vec::new(),
                    project_access: None,
                    _completion: completion,
                },
            );
        let mut result = crate::harness::commands::agent_send_from_weixin(
            app.clone(),
            &authorization,
            session_id.clone(),
            input,
            attachments,
            prompt_id.clone(),
            &admission,
        )
        .await;
        if admission.withdrawn() {
            app.state::<WeixinState>()
                .assistant_turns
                .lock()
                .unwrap()
                .remove(&session_id);
            let _ = finish_assistant_request(&authorization, &prompt_id);
            crate::assistant::finish_dispatched_action(
                &session_id,
                &prompt_id,
                "任务请求已停止，未派发",
            );
            return;
        }
        drop(admission);
        if result.is_ok()
            && tokio::time::timeout(Duration::from_secs(5), &mut done)
                .await
                .is_err()
        {
            let unclaimed = app
                .state::<WeixinState>()
                .assistant_turns
                .lock()
                .unwrap()
                .get(&session_id)
                .is_some_and(|turn| turn.prompt_id == prompt_id);
            if unclaimed {
                result = Err("没有可核验的回合回执，请先在桌面查看任务和成果".into());
            } else {
                // The host already claimed completion. Give its delivery work
                // time to queue attachments before releasing the next request.
                let _ = done.await;
            }
        }
        if let Err(error) = result {
            let weixin = app.state::<WeixinState>();
            {
                let mut turns = weixin.assistant_turns.lock().unwrap();
                if turns
                    .get(&session_id)
                    .is_some_and(|turn| turn.prompt_id == prompt_id)
                {
                    turns.remove(&session_id);
                }
            }
            let _ = finish_assistant_request(&authorization, &prompt_id);
            crate::assistant::mark_dispatch_uncertain(&prompt_id);
            if let Ok(binding) =
                authorization.with_task(&app, &session_id, |binding, _| Ok(binding.clone()))
            {
                let _ = send_text(
                    &binding,
                    &format!("本轮助理请求未完成：{error}"),
                    Some(&session_id),
                )
                .await;
            }
        }
    });
    Ok(())
}

fn explicitly_requests_file_delivery(text: &str) -> bool {
    let text = text.trim().trim_end_matches(['。', '！', '!', '？', '?']);
    ["发给我", "发我", "发回微信", "发到这个微信"]
        .iter()
        .any(|suffix| text.ends_with(suffix))
        && !["不要发", "不用发", "无需发", "别发", "禁止发", "先确认"]
            .iter()
            .any(|phrase| text.contains(phrase))
}

fn finish_assistant_request(auth: &PromptAuthorization, prompt_id: &str) -> Result<(), String> {
    mutate_binding(|binding| {
        if auth.bot_id == binding.bot_id && auth.user_id == binding.user_id {
            binding
                .assistant_requests
                .retain(|entry| entry.prompt() != prompt_id);
        }
        Ok(())
    })?;
    Ok(())
}

pub(crate) fn admit_assistant_turn(app: &AppHandle, session_id: &str, prompt_id: &str) {
    if let Some(turn) = app
        .state::<WeixinState>()
        .assistant_turns
        .lock()
        .unwrap()
        .get_mut(session_id)
    {
        if turn.prompt_id == prompt_id {
            turn.admitted = true;
        }
    }
}

pub(crate) fn cancel_assistant_updates(ids: &[String]) -> Result<(), String> {
    if ids.is_empty() || load_binding()?.is_none() {
        return Ok(());
    }
    mutate_binding(|binding| {
        binding.outbox.retain(|message| {
            message
                .echo_update_id
                .as_ref()
                .is_none_or(|id| !ids.contains(id))
        });
        Ok(())
    })?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReminderSettings {
    connected: bool,
    context_ready: bool,
    enabled: bool,
    requires_rebind: bool,
}

#[tauri::command]
pub(crate) async fn weixin_project_reminder_settings(
    app: AppHandle,
    project_id: String,
    expected_generation: u64,
    enabled: Option<bool>,
) -> Result<ReminderSettings, String> {
    Uuid::parse_str(&project_id).map_err(|_| "项目 ID 无效")?;
    let reader = crate::org::AssistantProjectReader::current(&app)
        .await
        .ok_or("请先登录组织")?;
    crate::org::require_project_account_generation(&app, expected_generation).await?;
    let Some(mut binding) = load_binding()? else {
        if enabled == Some(true) {
            return Err("请先在 Echo 助理中绑定微信".into());
        }
        return Ok(ReminderSettings {
            connected: false,
            context_ready: false,
            enabled: false,
            requires_rebind: false,
        });
    };
    let auth = PromptAuthorization::from_binding(&binding);
    let account = reader.account_id();
    let requires_rebind = binding
        .project_reminders
        .as_ref()
        .is_some_and(|s| s.account != account);
    let connected = !requires_rebind && token().is_ok();
    if let Some(enable) = enabled {
        if enable {
            crate::harness::policy::require_feature("notifications")?;
            if !connected {
                return Err("请在当前组织账号下重新绑定本人的微信".into());
            }
            let project = reader.snapshot(&project_id).await?;
            if !matches!(project["role"].as_str(), Some("admin" | "collaborator")) {
                return Err("当前项目权限只允许查看".into());
            }
        }
        // Revocation and the actual delivery share the same critical section.
        let _guard = OUTBOX_LOCK
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        reader.check_current().await?;
        binding = mutate_binding(|current| {
            auth.require_current(current)?;
            current.subscribe(account, &project_id, enable)
        })?;
    }
    reader.check_current().await?;
    Ok(ReminderSettings {
        connected,
        requires_rebind,
        context_ready: connected
            && binding
                .context_token
                .as_ref()
                .is_some_and(|s| !s.is_empty())
            && crate::assistant::current_session(&auth.assistant_audience())?.is_some(),
        enabled: connected && binding.subscribed(account, &project_id),
    })
}

#[tauri::command]
pub(crate) async fn weixin_project_remind(
    app: AppHandle,
    project_id: String,
    task_id: String,
    kind: crate::project_reminders::Kind,
    expected_generation: u64,
) -> Result<bool, String> {
    let Some(binding) = load_binding()? else {
        return Ok(false);
    };
    let audience = PromptAuthorization::from_binding(&binding).assistant_audience();
    let Some((source, id)) =
        crate::project_reminders::verify(&app, project_id, task_id, kind, expected_generation)
            .await?
    else {
        return Ok(false);
    };
    if !binding.subscribed(&source.account_id, &source.project_id) {
        return Ok(false);
    }
    token().map_err(|_| "请先在 Echo 助理中绑定微信")?;
    enqueue_assistant_notice(
        &audience,
        &id,
        None,
        kind.message(),
        Some(vec![source]),
        Some(kind),
    )
}

pub(crate) async fn notify_assistant(
    audience: &str,
    id: &str,
    session_id: Option<&str>,
    text: &str,
    projects: Option<Vec<crate::org::ProjectSessionBinding>>,
) -> Result<(), String> {
    enqueue_assistant_notice(audience, id, session_id, text, projects, None).map(|_| ())
}

fn enqueue_assistant_notice(
    audience: &str,
    id: &str,
    session_id: Option<&str>,
    text: &str,
    projects: Option<Vec<crate::org::ProjectSessionBinding>>,
    reminder: Option<crate::project_reminders::Kind>,
) -> Result<bool, String> {
    let auth = assistant_authorization(audience)?;
    let current = crate::assistant::current_session(audience)?;
    let target = session_id.or(current.as_deref()).ok_or("助理会话已变化")?;
    let texts = outbound_segments(text, None);
    let project_access = projects.map(|projects| ProjectReplyAccess {
        expires_at: ProjectReplyAccess::expires(),
        revision: auth.access_revision.clone(),
        reminder: reminder.map(|kind| (kind, id.into())),
        catalog_only: true,
        sources: Vec::new(),
        projects,
    });
    let check = DeliveryCheck::capture(&auth.access_revision, Some(target))?
        .with_scope(project_access.as_ref());
    let mut queued = false;
    mutate_binding(|binding| {
        auth.require_current(binding)?;
        if reminder.is_some() {
            let Some([source]) = project_access
                .as_ref()
                .map(|scope| scope.projects.as_slice())
            else {
                return Err("项目提醒缺少来源".into());
            };
            if !binding.subscribed(&source.account_id, &source.project_id) {
                return Err("此账号未开启项目微信提醒".into());
            }
            if binding.context_token.as_ref().is_none_or(String::is_empty) {
                return Err("请先在微信给 Echo 发一条消息".into());
            }
        }
        if binding.assistant_notice_ids.iter().any(|item| item == id) {
            return Ok(());
        }
        if binding.outbox.len() + texts.len() > MAX_OUTBOX {
            return Err("微信待发送消息过多".into());
        }
        if binding.assistant_notice_ids.len() >= MAX_ROUTES {
            binding.assistant_notice_ids.pop_front();
        }
        binding.assistant_notice_ids.push_back(id.into());
        queued = true;
        for text in texts {
            binding.outbox.push_back(OutboundText {
                check: Some(check.clone()),
                reply_revision: None,
                client_id: Uuid::now_v7().to_string(),
                text,
                session_id: Some(target.into()),
                context_token: binding.context_token.clone(),
                request_code: None,
                request_id: None,
                echo_update_id: reminder.is_none().then(|| id.into()),
                project_access: project_access.clone(),
            });
        }
        Ok(())
    })?;
    OUTBOX_NOTIFY
        .get_or_init(tokio::sync::Notify::new)
        .notify_one();
    Ok(queued)
}

pub(crate) fn attach_assistant_file(
    app: &AppHandle,
    session_id: &str,
    file: crate::assistant::DeliveryFile,
    require_explicit_delivery: bool,
) {
    if let Some(turn) = app
        .state::<WeixinState>()
        .assistant_turns
        .lock()
        .unwrap()
        .get_mut(session_id)
    {
        if turn.admitted
            && (!require_explicit_delivery || turn.send_created_text)
            && turn.files.len() < 20
            && !turn
                .files
                .iter()
                .any(|item| item.path == file.path && item.sha256 == file.sha256)
        {
            turn.files.push(file);
        }
    }
}

pub(crate) async fn ensure_runtime(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<HarnessState>();
    let init = crate::harness::commands::agent_init(
        app.clone(),
        state,
        app.state::<crate::harness::bridge::Permissions>(),
        app.state::<crate::harness::bridge::Questions>(),
        app.state::<crate::harness::bridge::PlanApprovals>(),
        app.state::<crate::harness::bridge::FolderTrusts>(),
        None,
    )
    .await?;
    if init.ok {
        Ok(())
    } else {
        Err("Agent 尚未就绪，请打开桌面检查模型连接".into())
    }
}

async fn resolve_interaction(
    app: &AppHandle,
    binding: &Binding,
    verb: &str,
    code: &str,
    rest: &str,
) -> Result<(), String> {
    let authorization = PromptAuthorization::from_binding(binding);
    let pending = app
        .state::<WeixinState>()
        .pending
        .lock()
        .unwrap()
        .lookup(&authorization, code)
        .cloned()
        .ok_or("确认编号不存在或已过期")?;
    let request_id = pending.request_id.clone();
    pending.check_access(app, &authorization).await?;
    let permission = matches!(&pending.kind, PendingKind::Permission { .. });
    let resolved = match pending.kind {
        PendingKind::Permission { allow, deny, .. } => {
            let option = match verb {
                "允许" => allow.ok_or("操作参数未能在微信完整展示，请在桌面审阅后批准")?,
                "拒绝" => deny.ok_or("此操作不支持微信拒绝")?,
                _ => return Err("此确认只支持“允许”或“拒绝”".into()),
            };
            crate::harness::commands::agent_resolve_permission(
                app.clone(),
                app.state::<crate::harness::bridge::Permissions>(),
                pending.request_id,
                Some(option),
                Some(false),
            )
            .await?
        }
        PendingKind::Question { questions } => {
            if verb != "回答" {
                return Err("请用“回答 编号 内容”回复问题".into());
            }
            let answer = rest
                .trim()
                .split_once(' ')
                .map(|(_, value)| value.trim())
                .unwrap_or("");
            if answer.is_empty() {
                return Err("回答内容不能为空".into());
            }
            let values = if questions.len() == 1 {
                vec![answer.to_string()]
            } else {
                let mut values = vec![String::new(); questions.len()];
                for pair in answer.split(';') {
                    let (number, value) = pair
                        .split_once('=')
                        .ok_or("请按“1=答案;2=答案”填写每个问题")?;
                    let index = number.trim().parse::<usize>().map_err(|_| "问题编号无效")?;
                    if index == 0 || index > questions.len() {
                        return Err("问题编号无效".into());
                    }
                    values[index - 1] = value.trim().into();
                }
                if values.iter().any(|value| value.is_empty()) {
                    return Err("请回答每个问题".into());
                }
                values
            };
            let answers = questions
                .iter()
                .map(|question| (question.clone(), json!("Other")))
                .collect();
            let annotations = questions
                .into_iter()
                .zip(values)
                .map(|(question, value)| {
                    (
                        question,
                        crate::harness::commands::QuestionAnnotationDto {
                            preview: None,
                            notes: Some(value),
                        },
                    )
                })
                .collect();
            crate::harness::commands::agent_resolve_question(
                app.state::<crate::harness::bridge::Questions>(),
                pending.request_id,
                Some(answers),
                Some(annotations),
                None,
                Some("accepted".into()),
                Some(false),
            )
            .await?
        }
        PendingKind::Plan { can_approve } => {
            if verb == "通过" && !can_approve {
                return Err("方案详情不完整，请在桌面审阅后批准".into());
            }
            let outcome = match verb {
                "通过" => "approved",
                "拒绝" => "cancelled",
                _ => return Err("请用“通过”或“拒绝”回复计划".into()),
            };
            crate::harness::commands::agent_resolve_plan_approval(
                app.state::<crate::harness::bridge::PlanApprovals>(),
                pending.request_id,
                outcome.into(),
                None,
            )
            .await?
        }
    };
    app.state::<WeixinState>()
        .pending
        .lock()
        .unwrap()
        .close(&request_id);
    if permission && resolved {
        if verb == "拒绝" {
            return send_text(binding, "已拒绝这项操作。", Some(&pending.session_id)).await;
        }
        return Ok(());
    }
    send_text(
        binding,
        if resolved {
            "确认已处理。"
        } else {
            "确认已在桌面或其他设备处理。"
        },
        Some(&pending.session_id),
    )
    .await
}

fn outbound_segments(text: &str, label_session_id: Option<&str>) -> Vec<String> {
    let label = label_session_id.map(|id| format!("#{}", short_id(id)));
    let chars: Vec<char> = text.chars().collect();
    let chunks: Vec<String> = chars
        .chunks(MAX_REPLY_CHARS - 80)
        .map(|chunk| chunk.iter().collect())
        .collect();
    chunks
        .iter()
        .enumerate()
        .map(|(index, chunk)| {
            let mut body = String::new();
            let mut content = chunk.as_str();
            if let Some(label) = label.as_deref() {
                body.push_str(label);
                body.push('\n');
                if index == 0 {
                    if let Some(rest) = content.strip_prefix(label) {
                        content = rest.trim_start_matches('\n');
                    }
                }
            }
            if chunks.len() > 1 {
                body.push_str(&format!("（{}/{}）\n", index + 1, chunks.len()));
            }
            body.push_str(content);
            body
        })
        .collect()
}

fn queue_text(
    binding: &Binding,
    text: &str,
    session_id: Option<&str>,
    interaction: Option<(&str, &str)>,
) -> Result<(), String> {
    queue_scoped_text(
        binding,
        text,
        session_id,
        interaction,
        None,
        Some(&binding.access_revision),
        None,
    )
}

fn queue_scoped_text(
    binding: &Binding,
    text: &str,
    session_id: Option<&str>,
    interaction: Option<(&str, &str)>,
    project_access: Option<ProjectReplyAccess>,
    reply_revision: Option<&str>,
    check: Option<DeliveryCheck>,
) -> Result<(), String> {
    let check = match check {
        Some(check) => check,
        None => DeliveryCheck::capture(&binding.access_revision, session_id)?
            .with_scope(project_access.as_ref()),
    };
    // The Echo conversation still needs its full routing ID in the outbox.
    let label_session_id = session_id
        .filter(|id| interaction.is_none() && !crate::assistant::is_assistant_session(id));
    let segments = outbound_segments(text, label_session_id);
    if segments.is_empty() {
        return Ok(());
    }
    mutate_binding(|current| {
        PromptAuthorization::from_binding(binding).require_current(current)?;
        if project_access
            .as_ref()
            .is_some_and(|scope| scope.revision != current.access_revision)
        {
            return Err("微信项目访问授权已变化".into());
        }
        if current.outbox.len() + segments.len() > MAX_OUTBOX {
            return Err("微信待发送消息过多，请恢复网络后重试".into());
        }
        if let Some((code, _)) = interaction {
            current.recent_codes.push_back(code.into());
            if current.recent_codes.len() > MAX_ROUTES {
                current.recent_codes.pop_front();
            }
        }
        for text in segments {
            current.outbox.push_back(OutboundText {
                check: Some(check.clone()),
                reply_revision: reply_revision.map(str::to_owned),
                client_id: Uuid::now_v7().to_string(),
                text,
                session_id: session_id.map(str::to_string),
                context_token: current.context_token.clone(),
                request_code: interaction.map(|(code, _)| code.to_owned()),
                request_id: interaction.map(|(_, id)| id.to_owned()),
                echo_update_id: None,
                project_access: project_access.clone(),
            });
        }
        Ok(())
    })?;
    OUTBOX_NOTIFY
        .get_or_init(tokio::sync::Notify::new)
        .notify_one();
    Ok(())
}

async fn send_text(binding: &Binding, text: &str, session_id: Option<&str>) -> Result<(), String> {
    queue_text(binding, text, session_id, None)
}

async fn send_interaction_text(
    binding: &Binding,
    text: &str,
    session_id: &str,
    request_code: &str,
    request_id: &str,
) -> Result<(), String> {
    queue_text(
        binding,
        text,
        Some(session_id),
        Some((request_code, request_id)),
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn weixin_handoff_requires_explicit_file_numbers_not_paths() {
        assert_eq!(
            super::handoff_reply("ABC12345 2，1").unwrap(),
            ("ABC12345", Some(vec![2, 1]))
        );
        assert_eq!(
            super::handoff_reply("ABC12345").unwrap(),
            ("ABC12345", None)
        );
        for input in [
            "ABC12345 0",
            "ABC12345 1,/tmp/private",
            "ABC12345 全部",
            "ABC12345 1,",
        ] {
            assert!(super::handoff_reply(input).is_err());
        }
    }

    #[test]
    fn project_reminder_opt_in_cannot_follow_an_account_switch() {
        let mut binding = super::Binding::default();
        assert!(!binding.subscribed("a", "p"));
        binding.subscribe("a", "p", true).unwrap();
        assert!(binding.subscribed("a", "p"));
        assert!(!binding.subscribed("a", "other"));
        assert!(!binding.subscribed("b", "p"));
        assert!(binding.subscribe("b", "p", true).is_err());
        let queued = serde_json::from_value(json!({
            "clientId":"pending", "text":"synthetic", "projectAccess":{
                "revision":"r", "reminder":["due","event"],
                "projects":[{"accountId":"a","projectId":"p","taskId":"t"}]
            }
        }))
        .unwrap();
        binding.outbox.push_back(queued);
        binding.subscribe("b", "p", false).unwrap();
        assert_eq!(binding.outbox.len(), 1);
        binding.subscribe("a", "p", false).unwrap();
        assert!(binding.outbox.is_empty());
        assert!(!binding.subscribed("a", "p"));
        assert!(binding.subscribe("b", "p", true).is_err());
    }

    #[test]
    fn pending_project_access_preserves_a_deadline_across_restart() {
        use super::ProjectReplyAccess;

        let old: ProjectReplyAccess = serde_json::from_value(json!({"revision":"v1"})).unwrap();
        assert!(!old.expired(101));
        let scope = ProjectReplyAccess {
            expires_at: Some(100),
            ..old
        };
        let restored: ProjectReplyAccess =
            serde_json::from_slice(&serde_json::to_vec(&scope).unwrap()).unwrap();
        assert!(!restored.expired(99));
        assert!(restored.expired(100));
    }

    #[test]
    fn queued_project_replies_keep_current_catalog_and_legacy_delivery_scopes() {
        let binding = json!({"accountId":"team", "projectId":"launch", "taskId":"release-notes"});
        let catalog: super::ProjectReplyAccess = serde_json::from_value(json!({
            "revision":"current", "projects":[binding.clone()]
        }))
        .unwrap();
        assert!(catalog.sources.is_empty());
        assert_eq!(
            serde_json::to_value(catalog).unwrap()["projects"],
            json!([binding.clone()]),
        );

        let legacy: super::ProjectReplyAccess = serde_json::from_value(json!({
            "revision":"earlier", "sources":[{"sessionId":"shared-task", "binding":binding}]
        }))
        .unwrap();
        assert!(legacy.projects.is_empty());
        assert_eq!(legacy.sources[0].session_id, "shared-task");
    }

    #[test]
    fn weixin_connection_reports_transitions_without_repeating_poll_events() {
        let mut connection = super::Connection::default();
        let generation = connection.reset(true);
        assert!(connection.status(true, true).connecting);
        let missing = connection.status(true, false);
        assert!(missing.binding_present && !missing.connected && !missing.connecting);
        assert_eq!(json!(missing)["bindingPresent"], true);
        assert!(connection.update(generation, |c| c.report(false, None)));
        assert!(connection.status(true, true).online);
        assert!(!connection.update(generation, |c| c.report(false, None)));
        for outbox in [false, true] {
            let timeout = |c: &mut super::Connection| c.report(outbox, Some("微信连接超时".into()));
            assert!(connection.update(generation, timeout));
            assert!(!connection.update(generation, timeout));
            let offline = connection.status(true, true);
            assert!(offline.connected && !offline.online && !offline.session_expired);
            assert!(connection.update(generation, |c| c.report(outbox, None)));
            assert!(connection.status(true, true).online);
        }
    }

    #[test]
    fn weixin_session_expiry_is_shared_by_both_workers_and_isolated_across_rebinds() {
        for outbox in [false, true] {
            let mut connection = super::Connection::default();
            let previous = connection.reset(true);
            let expire = |c: &mut super::Connection| {
                c.report(outbox, Some("微信接口返回错误 -14".into()));
            };
            connection.update(previous, |c| {
                c.report(false, Some("微信接口返回错误 -140".into()))
            });
            assert!(!connection.status(true, true).session_expired);
            assert!(connection.update(previous, expire));
            let paused = connection.status(true, true);
            assert!(paused.connected && paused.session_expired && !paused.online);
            assert_eq!(json!(paused)["sessionExpired"], true);
            assert!(connection.pause_remaining().is_some());
            connection.update(previous, |c| c.report(!outbox, None));
            assert!(connection.status(true, true).session_expired);
            connection.paused_until = Some(super::Instant::now() - super::Duration::from_secs(1));
            assert!(connection.update(previous, |c| c.report(false, None)));
            assert!(connection.status(true, true).online);
            assert!(connection.update(previous, expire));
            let current = connection.reset(true);
            assert!(!connection.update(previous, expire));
            assert!(connection.status(true, true).connecting);
            assert!(connection.update(current, |c| c.report(false, None)));
            assert!(connection.status(true, true).online);
        }
    }

    #[test]
    fn unbound_shutdown_never_reads_system_credentials() {
        for binding in [Ok(None), Err("invalid binding".to_string())] {
            assert!(
                super::shutdown_identity(binding, || panic!("unexpected credential access"))
                    .is_none()
            );
        }
        let binding = super::Binding {
            bot_id: "owned-bot".into(),
            ..Default::default()
        };
        let identity =
            super::shutdown_identity(Ok(Some(binding)), || Ok("synthetic-credential".into()))
                .unwrap();
        assert_eq!(identity.0.bot_id, "owned-bot");
        assert_eq!(identity.1, "synthetic-credential");
        assert!(
            super::shutdown_identity(Ok(Some(super::Binding::default())), || Err("locked".into()))
                .is_none()
        );
    }

    use super::{
        cdn_url, decrypt_media, default_workspace, encrypt_media,
        explicitly_requests_file_delivery, format_task_page, message_id, outbound_segments,
        permission_reply, quoted_session_marker, quoted_session_target, reconcile_bot_echo,
        reply_context, revoke_session_access, task_page_command, uploaded_file_item,
        validate_base_url, Binding, InboundAttempt, OutboundText,
    };
    use crate::sessions::SessionSummary;
    use aes::cipher::{BlockEncrypt, KeyInit};
    use base64::Engine;
    use serde_json::json;

    #[test]
    fn task_access_does_not_share_background_updates_or_arbitrary_files() {
        let root = tempfile::tempdir().unwrap();
        let access = crate::shell_fs::FilesystemAccess::default();
        let mut binding = Binding::default();
        let mut task: SessionSummary = serde_json::from_value(json!({
            "sessionId": "task-a", "title": "任务", "cwd": root.path(), "permissionMode": "ask"
        }))
        .unwrap();
        assert!(super::task_session_workspace(&binding, &task, &access).is_none());
        let cwd = access.authorize_workspace(&task.cwd).unwrap();
        assert_eq!(
            super::task_session_workspace(&binding, &task, &access),
            Some(cwd.clone())
        );
        binding.active_session = Some(task.session_id.clone());
        assert!(!super::session_accessible(&binding, &task, &access));
        binding.shared_sessions.push(task.session_id.clone());
        assert!(super::session_accessible(&binding, &task, &access));
        revoke_session_access(&mut binding, &task.session_id, false).unwrap();
        assert!(!super::session_accessible(&binding, &task, &access));
        assert!(super::task_session_workspace(&binding, &task, &access).is_some());
        binding
            .allowed_workspaces
            .push(cwd.to_string_lossy().into_owned());
        assert!(super::session_accessible(&binding, &task, &access));
        task.hidden = true;
        assert!(super::task_session_workspace(&binding, &task, &access).is_none());
        task.hidden = false;
        task.archived = Some(true);
        assert!(super::task_session_workspace(&binding, &task, &access).is_none());
        task.archived = Some(false);
        task.assistant_conversation = true;
        assert!(super::task_session_workspace(&binding, &task, &access).is_none());
    }

    #[test]
    fn only_an_admitted_turn_for_the_current_binding_can_reply_without_sharing() {
        let mut binding = Binding::default();
        let auth = super::PromptAuthorization::from_binding(&binding);
        let mut turn = super::AssistantTurn {
            check: Default::default(),
            prompt_id: "prompt".into(),
            authorization: auth.clone(),
            admitted: false,
            send_created_text: false,
            files: vec![],
            project_access: None,
            _completion: tokio::sync::oneshot::channel().0,
        };
        assert!(!turn.is_active_for(&auth));
        turn.admitted = true;
        assert!(turn.is_active_for(&auth));
        super::rotate_access_revision(&mut binding);
        assert!(!turn.is_active_for(&super::PromptAuthorization::from_binding(&binding)));
    }

    #[test]
    fn project_messages_return_to_echo_but_task_queries_keep_the_active_task() {
        use super::{echo_route, EchoRoute};
        for input in [
            "查看所有项目",
            "项目列表 2",
            "看看《新品》项目的进展",
            "给《新品》项目发任务：准备清单",
            "请帮我给月报项目发个任务，核对数据",
            "在《新品》项目里新建一个任务，整理文档并发给我",
            "新任务：给项目《新品》派发任务：准备清单",
            "新任务：给《新品》项目准备清单",
            "新任务：在月报项目里核对数据",
            "新任务: 给《新品》发一项新任务",
            "给这个项目安排一个任务",
        ] {
            assert_eq!(
                echo_route(input, None, &[]),
                Some(EchoRoute::Project),
                "{input}"
            );
            assert_eq!(echo_route(input, Some(&json!({})), &[]), None, "{input}");
        }
        assert_eq!(
            echo_route("有哪些任务", None, &[]),
            Some(EchoRoute::TaskQuery)
        );
        let attachments = ["file.pdf".to_string()];
        assert_eq!(echo_route("查看所有项目", None, &attachments), None);
        assert_eq!(
            echo_route("给《新品》项目发任务：审阅附件", None, &attachments),
            Some(EchoRoute::Project)
        );
        for input in [
            "为项目生成日报",
            "新任务：为项目生成日报",
            "新任务：给《新品》写一篇评论",
            "给《新品》项目写一份文档",
            "切换 #12345678",
            "新任务 2：给《新品》项目发任务：准备清单",
            "任务2",
            "不要给《新品》项目发任务",
            "请解释如何给项目发任务",
        ] {
            assert_eq!(echo_route(input, None, &[]), None, "{input}");
        }
    }

    #[test]
    fn new_task_approval_requires_a_known_project_or_a_workspace() {
        let location = |args| {
            super::new_task_location(&args, |id| {
                (id == "p1").then(|| "个人项目《新品》".to_string())
            })
        };
        assert_eq!(
            location(json!({"projectId": "p1", "projectName": "伪造名称"})).as_deref(),
            Some("在个人项目《新品》中新建任务")
        );
        assert_eq!(
            location(json!({"projectId": "p1", "cwd": "/work"})).as_deref(),
            Some("在个人项目《新品》的工作区《/work》新建任务")
        );
        assert_eq!(
            location(json!({"cwd": "/work"})).as_deref(),
            Some("在工作区《/work》新建任务")
        );
        for args in [
            json!({}),
            json!({"projectId": "missing", "cwd": "/work"}),
            json!({"projectId": "p1", "cwd": null}),
            json!({"projectId": "p1", "cwd": "/work\nother"}),
            json!({"projectId": "p1", "cwd": "x".repeat(241)}),
            json!({"projectId": 42, "cwd": "/work"}),
        ] {
            assert_eq!(location(args), None);
        }
    }

    #[test]
    fn task_pages_accept_compact_and_spaced_commands() {
        assert_eq!(task_page_command("任务").unwrap(), Some(1));
        assert_eq!(task_page_command("任务2").unwrap(), Some(2));
        assert_eq!(task_page_command("任务 2").unwrap(), Some(2));
        assert_eq!(task_page_command("/sessions 2").unwrap(), Some(2));
        assert_eq!(task_page_command("任务完成了吗").unwrap(), None);
        assert!(task_page_command("任务0").is_err());
        assert!(task_page_command("任务 2x").is_err());
    }

    #[test]
    fn task_page_is_scannable_and_shows_usable_navigation() {
        let sessions: Vec<SessionSummary> = (0..7)
            .map(|index| {
                serde_json::from_value(json!({
                    "sessionId": format!("session-{index:08}"),
                    "title": if index == 0 { "修复\n 一个 任务".to_string() } else { format!("任务 {index}") },
                    "cwd": "/repo/日常",
                    "permissionMode": "ask"
                }))
                .unwrap()
            })
            .collect();
        let first = format_task_page(&sessions, Some(&sessions[0].session_id), 1).unwrap();
        assert!(first.contains("Echo 任务 · 1/2（共 7 个）"));
        assert!(first.contains("• 【当前】修复 一个 任务\n  #00000000 · 日常"));
        assert_eq!(first.matches("• ").count(), 5);
        assert!(first.contains("下一页：发送“任务2”"));
        assert!(first.contains("继续任务，发送“切换 #编号”"));

        let second = format_task_page(&sessions, None, 2).unwrap();
        assert_eq!(second.matches("• ").count(), 2);
        assert!(second.contains("上一页：发送“任务1”"));
        assert!(!second.contains("下一页："));
    }

    #[test]
    fn remote_approval_selects_only_a_shown_matching_confirmation() {
        let mut binding = Binding::default();
        let mut codes = super::InteractionCodes::default();
        let pending = |id: &str| super::Pending {
            request_id: id.into(),
            session_id: "session".into(),
            kind: super::PendingKind::Permission {
                allow: Some("once".into()),
                deny: Some("deny".into()),
                target: None,
            },
        };
        assert_eq!(permission_reply("允许"), Some(("允许", None)));
        assert_eq!(
            permission_reply("拒绝 ab12"),
            Some(("拒绝", Some("AB12".into())))
        );
        assert!(permission_reply("允许 新建任务").is_none());
        let first = codes.register(&binding, pending("first"));
        assert_eq!(first.len(), 4);
        assert!(codes.permission_code(&binding, "允许", None, None).is_err());
        codes.track_delivery(&binding, &first, "first", "client-1");
        assert!(codes.permission_code(&binding, "允许", None, None).is_err());
        codes.mark_presented(&binding, "client-1", None);
        codes.mark_presented(&binding, "client-1", Some("message-1".into()));
        assert_eq!(
            codes.permission_code(&binding, "允许", None, None).unwrap(),
            first
        );
        let second = codes.register(&binding, pending("second"));
        codes.track_delivery(&binding, &second, "second", "client-2");
        codes.mark_presented(&binding, "client-2", Some("message-2".into()));
        assert!(codes.permission_code(&binding, "允许", None, None).is_err());
        let quote = json!({"svr_id":"message-1"});
        assert_eq!(
            codes
                .permission_code(&binding, "允许", None, Some(&quote))
                .unwrap(),
            first
        );
        assert!(codes
            .permission_code(&binding, "允许", Some(&second), Some(&quote))
            .is_err());
        codes.close("first");
        assert!(codes
            .permission_code(&binding, "允许", None, Some(&quote))
            .is_err());
        binding.access_revision = "revoked".into();
        assert!(codes
            .permission_code(&binding, "允许", Some(&second), None)
            .is_err());
    }

    #[test]
    fn new_text_attachments_require_same_chat_delivery_intent() {
        assert!(explicitly_requests_file_delivery(
            "写个 Markdown 文件发给我。"
        ));
        assert!(!explicitly_requests_file_delivery(
            "帮我写一份关于agent介绍的markdown文件"
        ));
        assert!(!explicitly_requests_file_delivery(
            "写个 Markdown 文件发给同事"
        ));
        assert!(!explicitly_requests_file_delivery(
            "写个 Markdown 文件，先别发给我"
        ));
    }

    #[test]
    fn quoted_reply_can_recover_session_without_server_message_id() {
        let session_id = "0199f962-73ed-72ff-a1bb-12345678";
        let segments = outbound_segments(&"好".repeat(4000), Some(session_id));
        assert_eq!(segments.len(), 2);
        assert!(segments
            .iter()
            .all(|segment| segment.starts_with("#12345678\n")));
        let already_labeled = outbound_segments(
            &format!("#12345678《任务》\n{}", "好".repeat(4000)),
            Some(session_id),
        );
        assert!(already_labeled
            .iter()
            .all(|segment| segment.starts_with("#12345678\n")));
        let reference = json!({"message_item": {"text_item": {"text": segments[1]}}});
        assert_eq!(quoted_session_marker(&reference).unwrap(), Some("12345678"));
        assert_eq!(
            quoted_session_marker(&json!({"title": "#12345678《任务》"})).unwrap(),
            Some("12345678")
        );
    }

    #[test]
    fn echo_reply_can_be_quoted_without_a_visible_session_number() {
        let session_id = "echo-session-12345678";
        let session: SessionSummary = serde_json::from_value(json!({
            "sessionId": session_id,
            "title": "Echo",
            "cwd": "/echo",
            "permissionMode": "ask"
        }))
        .unwrap();
        let sessions = [session];
        let binding = Binding {
            outbound_routes: [("server-message-id".into(), session_id.into())].into(),
            ..Binding::default()
        };
        let segments = outbound_segments("你好！", None);
        assert_eq!(segments, ["你好！"]);
        let reference = json!({
            "svr_id": "server-message-id",
            "message_item": { "text_item": { "text": segments[0] } }
        });
        assert_eq!(quoted_session_marker(&reference).unwrap(), None);
        assert_eq!(
            quoted_session_target(&binding, &sessions, &sessions, &reference).unwrap(),
            Some(session_id)
        );
    }

    #[test]
    fn quoted_routing_requires_unique_authorized_identity() {
        let session = |id| -> SessionSummary {
            serde_json::from_value(json!({
                "sessionId": id,
                "title": "task",
                "cwd": "/repo",
                "permissionMode": "ask"
            }))
            .unwrap()
        };
        let revoked = "task-aaaaaaaa";
        let current = "task-bbbbbbbb";
        let binding = Binding {
            active_session: Some(current.into()),
            outbound_routes: [("sent-before-revoke".into(), revoked.into())].into(),
            ..Binding::default()
        };
        let sessions = [session(current)];
        for reference in [
            json!({"title": "#aaaaaaaa revoked"}),
            json!({"svr_id": "unrecognized"}),
            json!({"svr_id": "sent-before-revoke", "title": "#bbbbbbbb misleading"}),
            json!({"title": "#bbbbbbbb current", "message_item": {"text_item": {"text": "#aaaaaaaa revoked"}}}),
        ] {
            assert!(quoted_session_target(&binding, &sessions, &sessions, &reference).is_err());
        }
        assert_eq!(
            quoted_session_target(
                &binding,
                &sessions,
                &sessions,
                &json!({"title": "#BBBBBBBB current"})
            )
            .unwrap(),
            Some(current)
        );
        assert_eq!(
            quoted_session_target(
                &binding,
                &sessions,
                &sessions,
                &json!({"svr_id": "expired-mapping", "title": "#bbbbbbbb current"})
            )
            .unwrap(),
            Some(current)
        );
        assert_eq!(
            quoted_session_target(
                &binding,
                &sessions,
                &sessions,
                &json!({"title": "no routing marker"})
            )
            .unwrap(),
            None
        );
        assert!(quoted_session_target(
            &binding,
            &sessions,
            &[session(current), session("unauthorized-bbbbbbbb")],
            &json!({"title": "#bbbbbbbb ambiguous"})
        )
        .is_err());
    }

    #[test]
    fn queued_reply_and_inbound_attempt_survive_serialization() {
        let mut binding = Binding {
            bot_id: "bot".into(),
            user_id: "user".into(),
            base_url: "https://ilinkai.weixin.qq.com".into(),
            ..Binding::default()
        };
        binding.outbox.push_back(OutboundText {
            check: None,
            reply_revision: Some("revision".into()),
            client_id: "stable-id".into(),
            text: "reply".into(),
            session_id: Some("session".into()),
            context_token: Some("context".into()),
            request_code: None,
            request_id: None,
            echo_update_id: None,
            project_access: None,
        });
        binding.inflight.push_back(InboundAttempt {
            message_id: "inbound-id".into(),
            description: "创建任务".into(),
        });
        let restored: Binding =
            serde_json::from_slice(&serde_json::to_vec(&binding).unwrap()).unwrap();
        assert_eq!(restored.outbox[0].client_id, "stable-id");
        assert_eq!(
            restored.outbox[0].reply_revision.as_deref(),
            Some("revision")
        );
        let mut old_queue = serde_json::to_value(&restored.outbox[0]).unwrap();
        old_queue.as_object_mut().unwrap().remove("replyRevision");
        let old: OutboundText = serde_json::from_value(old_queue).unwrap();
        assert!(old.reply_revision.is_none());
        assert_eq!(restored.inflight[0].message_id, "inbound-id");
        assert_eq!(
            message_id(&json!({"client_id": "fallback"})).as_deref(),
            Some("fallback")
        );
        assert_eq!(
            message_id(&json!({"message_id": null, "client_id": "fallback"})).as_deref(),
            Some("fallback")
        );
        assert_eq!(
            message_id(&json!({"message_id": "", "seq": 12, "create_time_ms": 34})).as_deref(),
            Some("seq:12:34")
        );
    }

    #[test]
    fn choosing_a_default_is_independent_of_file_sharing() {
        let access = crate::shell_fs::FilesystemAccess::default();
        let binding = Binding {
            allowed_workspaces: vec!["/no-longer-present".into()],
            ..Binding::default()
        };
        let choose = |path| super::preferred_workspace(&access, &binding, path);
        assert_eq!(choose(None).unwrap(), "/no-longer-present");
        assert_eq!(
            choose(Some("/no-longer-present")).unwrap(),
            "/no-longer-present"
        );
        assert_eq!(choose(Some("")).unwrap(), "");
        let root = tempfile::tempdir().unwrap();
        let path = root.path().to_str().unwrap();
        assert!(choose(Some(path)).is_err());
        let native = access.authorize_workspace(path).unwrap();
        assert_eq!(choose(Some(path)).unwrap(), native.to_string_lossy());
    }

    #[test]
    fn default_workspace_migrates_and_delayed_reply_keeps_its_context() {
        let mut binding = Binding {
            allowed_workspaces: vec!["/repo/A".into(), "/repo/B".into()],
            context_token: Some("latest".into()),
            ..Binding::default()
        };
        assert_eq!(default_workspace(&binding), Some("/repo/A"));
        binding.default_workspace = Some("/repo/B".into());
        assert_eq!(default_workspace(&binding), Some("/repo/B"));
        binding.allowed_workspaces.clear();
        assert_eq!(default_workspace(&binding), Some("/repo/B"));
        binding.allowed_workspaces.push("/repo/A".into());
        binding.default_workspace = Some(String::new());
        assert_eq!(default_workspace(&binding), Some(""));
        let queued = OutboundText {
            check: None,
            reply_revision: None,
            client_id: "id".into(),
            text: "reply".into(),
            session_id: None,
            context_token: Some("original".into()),
            request_code: None,
            request_id: None,
            echo_update_id: None,
            project_access: None,
        };
        assert_eq!(
            reply_context(&queued, &binding).map(String::as_str),
            Some("original")
        );
    }

    #[test]
    fn colliding_approval_codes_do_not_overwrite_or_close_each_other() {
        let b = Binding::default();
        let mut codes = super::InteractionCodes::default();
        let make = |id: &str| super::Pending {
            session_id: id.into(),
            request_id: format!("{id}-12345678"),
            kind: super::PendingKind::Plan { can_approve: true },
        };
        let first = codes.register(&b, make("a"));
        let second = codes.register(&b, make("b"));
        assert_ne!(first, second);
        let auth = super::PromptAuthorization::from_binding(&b);
        assert!(codes.lookup(&auth, &first).is_some());
        let mut rebound = b.clone();
        super::rotate_access_revision(&mut rebound);
        assert!(codes
            .lookup(&super::PromptAuthorization::from_binding(&rebound), &first)
            .is_none());
        assert_eq!(first, codes.register(&b, make("a")));
        codes.close("a-12345678");
        assert_eq!(codes.active[&second].session_id, "b");
        assert_ne!(first, codes.register(&b, make("c")));
    }

    #[test]
    fn invalid_inbound_does_not_block_the_next_row_or_retain_staging() {
        let mut binding = Binding::default();
        let ids = [" ".into(), "x".repeat(1025), "valid".to_owned()];
        for id in ids.into_iter().filter(|id| super::valid_inbound_id(id)) {
            binding.record_inbound(&id).unwrap();
        }
        binding.commit_poll("next");
        assert_eq!(binding.seen_ids.len(), 1);
        assert!(binding.already_processed("valid"));
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("new");
        let mut register = |id: &str| -> Result<Vec<String>, String> {
            std::fs::write(&path, "attachment").unwrap();
            let staged = super::StagedAttachments(vec![path.to_string_lossy().into_owned()]);
            binding.record_inbound(id)?;
            Ok(staged.into_paths())
        };
        assert!(register("valid").is_err());
        assert!(!path.exists());
        std::fs::create_dir_all(tmp.path()).unwrap();
        assert_eq!(register("next").unwrap().len(), 1);
        assert!(path.exists());
    }

    #[test]
    fn large_poll_can_continue_without_losing_replay_protection() {
        let mut b = Binding::default();
        for index in 0..4097 {
            b.record_inbound(&index.to_string()).unwrap();
        }
        let mut b: Binding = serde_json::from_slice(&serde_json::to_vec(&b).unwrap()).unwrap();
        assert!(b.record_inbound("0").is_err());
        assert!(b.record_inbound("4096").is_err());
        b.record_inbound("4097").unwrap();
        b.commit_poll("next");
        assert!(b.uncommitted_digests.is_empty());
        assert!(b.already_processed("4097"));
    }

    #[test]
    fn uncommitted_poll_cannot_evict_a_message_before_cursor_commit() {
        let mut b = Binding::default();
        assert!(b.record_inbound("").is_err());
        for i in 0..257 {
            b.record_inbound(&i.to_string()).unwrap();
        }
        let mut restored: Binding =
            serde_json::from_slice(&serde_json::to_vec(&b).unwrap()).unwrap();
        assert!(restored.record_inbound("0").is_err());
        restored.commit_poll("");
        assert!(restored.record_inbound("0").is_err());
        restored.commit_poll("next");
        assert!(restored.uncommitted_ids.is_empty());
        assert!(!restored.matches_poll(&b));
        assert!(restored.record_inbound("256").is_err());
    }

    #[test]
    fn queued_weixin_admission_joins_session_stop_before_task_runs() {
        use echo_agent_runtime::session::helpers::host_prompt_admission::{
            withdraw_session, HostPromptAdmission,
        };
        let queued = HostPromptAdmission::begin("weixin-queued", "b").unwrap();
        let unrelated = HostPromptAdmission::begin("weixin-other", "b").unwrap();
        withdraw_session("weixin-queued");
        let next = HostPromptAdmission::begin("weixin-queued", "c").unwrap();
        assert!(queued.withdrawn());
        assert!(!next.withdrawn() && !unrelated.withdrawn());
    }

    #[test]
    fn incomplete_attachment_batch_removes_only_new_files() {
        let tmp = tempfile::tempdir().unwrap();
        let staged = tmp.path().join("new");
        let retained = tmp.path().join("old");
        std::fs::write(&staged, "partial").unwrap();
        std::fs::write(&retained, "prior").unwrap();
        drop(super::StagedAttachments(vec![staged
            .to_string_lossy()
            .into_owned()]));
        assert!(!staged.exists());
        assert!(retained.exists());
    }

    #[test]
    fn bot_echo_maps_id_only_quotes_to_the_sent_session() {
        let mut binding = Binding::default();
        binding
            .outbound_pending
            .push_back(("client-1".into(), "session-1".into()));
        let echo = json!({
            "client_id": "client-1", "message_id": 18446744073709551615_u64,
            "item_list": [{"msg_id": 18446744073709551614_u64}]
        });
        for id in ["client-1", "client-2"] {
            binding.outbox.push_back(OutboundText {
                check: None,
                reply_revision: None,
                client_id: id.into(),
                text: "text".into(),
                session_id: Some("session-1".into()),
                context_token: None,
                request_code: None,
                request_id: None,
                echo_update_id: None,
                project_access: None,
            });
        }
        assert!(!reconcile_bot_echo(
            &mut binding,
            &json!({"client_id":"client-1"})
        ));
        assert_eq!(binding.outbox.len(), 2);
        assert!(reconcile_bot_echo(&mut binding, &echo));
        assert_eq!(binding.outbox.front().unwrap().client_id, "client-2");
        assert!(!reconcile_bot_echo(&mut binding, &echo));
        assert!(binding.outbound_pending.is_empty());
        assert!(binding
            .outbound_routes
            .iter()
            .any(|(id, target)| id == "18446744073709551615" && target == "session-1"));
        assert!(binding
            .outbound_routes
            .iter()
            .any(|(id, target)| id == "18446744073709551614" && target == "session-1"));
    }

    #[test]
    fn revoking_handoff_clears_active_session_and_queued_reply() {
        let mut binding = Binding {
            active_session: Some("session".into()),
            shared_sessions: vec!["session".into()],
            ..Binding::default()
        };
        binding.outbox.push_back(OutboundText {
            check: None,
            reply_revision: None,
            client_id: "queued".into(),
            text: "reply".into(),
            session_id: Some("session".into()),
            context_token: None,
            request_code: None,
            request_id: None,
            echo_update_id: None,
            project_access: None,
        });
        let admitted_message = super::PromptAuthorization::from_binding(&binding);
        revoke_session_access(&mut binding, "session", false).unwrap();
        assert!(binding.active_session.is_none());
        assert!(binding.shared_sessions.is_empty());
        assert!(binding.outbox.is_empty());
        assert!(admitted_message.require_current(&binding).is_err());
        binding.shared_sessions.push("session".into());
        assert!(admitted_message.require_current(&binding).is_err());
        assert!(super::PromptAuthorization::from_binding(&binding)
            .require_current(&binding)
            .is_ok());
    }

    #[test]
    fn revoking_redundant_handoff_keeps_active_workspace_session() {
        let mut binding = Binding {
            active_session: Some("session".into()),
            shared_sessions: vec!["session".into()],
            allowed_workspaces: vec!["/repo".into()],
            ..Binding::default()
        };
        binding.outbox.push_back(OutboundText {
            check: None,
            reply_revision: None,
            client_id: "queued".into(),
            text: "reply".into(),
            session_id: Some("session".into()),
            context_token: None,
            request_code: None,
            request_id: None,
            echo_update_id: None,
            project_access: None,
        });
        let admitted_message = super::PromptAuthorization::from_binding(&binding);
        revoke_session_access(&mut binding, "session", true).unwrap();
        assert_eq!(binding.active_session.as_deref(), Some("session"));
        assert_eq!(binding.outbox.len(), 1);
        assert!(binding.shared_sessions.is_empty());
        assert!(admitted_message.require_current(&binding).is_ok());
    }

    #[test]
    fn rejects_untrusted_api_and_media_hosts() {
        assert!(validate_base_url("https://ilinkai.weixin.qq.com").is_ok());
        assert!(validate_base_url("http://ilinkai.weixin.qq.com").is_err());
        assert!(validate_base_url("https://ilinkai.weixin.qq.com.evil.test").is_err());
        assert!(cdn_url(
            &json!({"full_url": "https://novac2c.cdn.weixin.qq.com/c2c/download?x=1"})
        )
        .is_ok());
        assert!(cdn_url(&json!({"full_url": "https://example.com/private"})).is_err());
    }

    #[test]
    fn first_attachment_creates_the_private_outbox() {
        let desktop = tempfile::tempdir().unwrap();
        let client_id = uuid::Uuid::now_v7().to_string();
        let path = super::outbox_file_path(desktop.path(), &client_id).unwrap();
        assert!(!desktop.path().join("weixin-outbox").exists());
        assert!(super::outbox_file_path(desktop.path(), "../other-file").is_err());

        let bytes = b"test attachment";
        crate::paths::write_private_file(&path, bytes).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode =
                |path: &std::path::Path| path.metadata().unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(path.parent().unwrap()), 0o700);
            assert_eq!(mode(&path), 0o600);
        }
    }

    #[test]
    fn office_and_audio_use_downloadable_file_items() {
        let key = [0x3a; 16];
        for name in ["方案.docx", "演示.pptx", "录音.wav", "录音.mp3"] {
            let item = uploaded_file_item(name, false, 42, 48, "fixture-download", &key);
            assert_eq!(item["type"], 4);
            assert_eq!(item["file_item"]["file_name"], name);
            assert_eq!(item["file_item"]["len"], "42");
            let media = &item["file_item"]["media"];
            assert_eq!(media["encrypt_query_param"], "fixture-download");
            assert_eq!(media["encrypt_type"], 1);
            assert_eq!(
                base64::engine::general_purpose::STANDARD
                    .decode(media["aes_key"].as_str().unwrap())
                    .unwrap(),
                hex::encode(key).as_bytes()
            );
        }
        let image = uploaded_file_item("预览.png", true, 42, 48, "fixture-download", &key);
        assert_eq!(image["type"], 2);
        assert_eq!(image["image_item"]["mid_size"], 48);
    }

    #[test]
    fn split_pcm_wav_stays_bounded_and_preserves_sample_order() {
        let samples = (0..40).collect::<Vec<u8>>();
        let mut original = Vec::new();
        original.extend(b"RIFF");
        original.extend((36 + samples.len() as u32).to_le_bytes());
        original.extend(b"WAVEfmt ");
        original.extend(16_u32.to_le_bytes());
        original.extend([1, 0, 1, 0, 0x80, 0x3e, 0, 0, 0, 0x7d, 0, 0, 2, 0, 16, 0]);
        original.extend(b"data");
        original.extend((samples.len() as u32).to_le_bytes());
        original.extend(&samples);
        let parts = super::split_wav("录音.wav", &original, 60).unwrap();
        assert_eq!(parts.len(), 3);
        let bytes: Vec<_> = parts
            .iter()
            .flat_map(|(name, bytes)| {
                assert!(name.ends_with(".wav"));
                assert!(bytes.len() <= 60);
                assert_eq!(&bytes[8..12], b"WAVE");
                bytes[44..].iter().copied()
            })
            .collect();
        assert_eq!(bytes, samples);
        assert!(super::split_wav("broken.wav", &original[..50], 60).is_err());
    }

    #[test]
    fn assistant_audience_changes_when_access_is_revoked_or_binding_changes() {
        let mut binding = Binding {
            bot_id: "bot".into(),
            user_id: "user".into(),
            access_revision: "original".into(),
            ..Default::default()
        };
        let before = super::PromptAuthorization::from_binding(&binding).assistant_audience();
        binding.access_revision = "new grant".into();
        assert_ne!(
            before,
            super::PromptAuthorization::from_binding(&binding).assistant_audience()
        );
        binding.access_revision = "original".into();
        binding.user_id = "other".into();
        assert_ne!(
            before,
            super::PromptAuthorization::from_binding(&binding).assistant_audience()
        );
    }

    #[test]
    #[allow(deprecated)]
    fn decrypts_weixin_media_and_rejects_invalid_padding() {
        let key = [7_u8; 16];
        let cipher = aes::Aes128::new_from_slice(&key).unwrap();
        let mut plaintext = b"hello Weixin".to_vec();
        plaintext.extend(std::iter::repeat_n(4_u8, 4));
        let mut encrypted = plaintext.clone();
        cipher.encrypt_block(aes::cipher::generic_array::GenericArray::from_mut_slice(
            &mut encrypted,
        ));
        let key64 = base64::engine::general_purpose::STANDARD.encode(key);
        assert_eq!(
            decrypt_media(encrypted.clone(), &key64, false).unwrap(),
            b"hello Weixin"
        );
        assert_eq!(
            decrypt_media(
                encrypt_media(b"round trip".to_vec(), &key).unwrap(),
                &key64,
                false
            )
            .unwrap(),
            b"round trip"
        );
        let mut invalid = [0_u8; 16];
        cipher.encrypt_block(aes::cipher::generic_array::GenericArray::from_mut_slice(
            &mut invalid,
        ));
        assert!(decrypt_media(invalid.to_vec(), &key64, false).is_err());
    }
    #[test]
    fn assistant_queue_recovers_only_prior_process_requests() {
        let process = uuid::Uuid::now_v7();
        let legacy: super::AssistantRequest =
            serde_json::from_value(json!(["old", "task"])).unwrap();
        let current = super::AssistantRequest::Current {
            prompt: "new".into(),
            session: "task".into(),
            process,
        };
        let prior = super::AssistantRequest::Current {
            prompt: "prior".into(),
            session: "task".into(),
            process: uuid::Uuid::now_v7(),
        };
        let still_queued = [legacy, current, prior]
            .into_iter()
            .filter(|item| item.belongs_to(process))
            .collect::<Vec<_>>();
        assert_eq!(still_queued.len(), 1);
        assert_eq!(still_queued[0].prompt(), "new");
        assert_eq!(still_queued[0].session(), "task");
    }

    #[test]
    fn weixin_reply_capture_discards_private_turns() {
        let mut output = super::ReplyOutput::default();
        output.push("partial", false);
        output.push("local-only answer", true);
        output.push("trailing text", false);
        assert!(output.finish().is_none());
        let mut output = super::ReplyOutput::default();
        output.push("<thi", false);
        output.push("nk>hidden</think>public reply", false);
        assert_eq!(output.finish().as_deref(), Some("public reply"));
    }
}
