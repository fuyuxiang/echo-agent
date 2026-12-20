//! In-process desktop prompt admission. The host can withdraw a request
//! until the Runtime has actually queued it on the session actor.

use agent_client_protocol as acp;
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use uuid::Uuid;

const TICKET_KEY: &str = "echo.agent/desktopPromptAdmission";
pub const EDIT_PROMPT_KEY: &str = "echo.agent/desktopPromptEdit";
pub const DESKTOP_ONLY_REPLY_META: &str = "desktopOnlyReply";

#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPromptEdit {
    pub source_prompt_index: u32,
    pub source_prompt_id: String,
}
// Valid only for an IPC submission the desktop renderer has already posted.
const IPC_RACE_WINDOW: Duration = Duration::from_secs(300);
type PromptKey = (String, String);
type HostReply = Pin<Box<dyn Future<Output = Result<String, String>> + Send>>;

struct PendingReply {
    text: String,
    reply: HostReply,
    desktop_only: bool,
}

#[derive(Default)]
struct Admissions {
    active: HashMap<PromptKey, (Uuid, Phase)>,
    early_withdrawals: HashMap<PromptKey, Instant>,
    on_promote: HashMap<Uuid, Box<dyn FnOnce() + Send>>,
    replies: HashMap<Uuid, PendingReply>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Preparing,
    Withdrawn,
    Dispatched,
}

fn admissions() -> &'static Mutex<Admissions> {
    static ADMISSIONS: OnceLock<Mutex<Admissions>> = OnceLock::new();
    ADMISSIONS.get_or_init(|| Mutex::new(Admissions::default()))
}

pub struct HostPromptAdmission {
    key: PromptKey,
    ticket: Uuid,
}

impl HostPromptAdmission {
    pub fn begin(session_id: &str, prompt_id: &str) -> Result<Self, String> {
        let key = (session_id.to_owned(), prompt_id.to_owned());
        let mut state = admissions().lock().unwrap();
        if state.active.contains_key(&key) {
            return Err("该消息正在处理，请等待当前发送结束".into());
        }
        let ticket = Uuid::new_v4();
        let phase = if state
            .early_withdrawals
            .remove(&key)
            .is_some_and(|time| time.elapsed() < IPC_RACE_WINDOW)
        {
            Phase::Withdrawn
        } else {
            Phase::Preparing
        };
        state.active.insert(key.clone(), (ticket, phase));
        Ok(Self { key, ticket })
    }

    pub fn withdrawn(&self) -> bool {
        admissions()
            .lock()
            .unwrap()
            .active
            .get(&self.key)
            .is_some_and(|(_, phase)| *phase == Phase::Withdrawn)
    }

    /// Register before IPC enqueue. Dropping an unpromoted ticket discards
    /// the pending attachment snapshot without changing the active turn.
    pub fn on_promote(&self, commit: impl FnOnce() + Send + 'static) {
        admissions()
            .lock()
            .unwrap()
            .on_promote
            .insert(self.ticket, Box::new(commit));
    }

    /// An in-process reply is evaluated only when this admitted turn starts.
    pub fn respond_with(
        &self,
        text: String,
        reply: impl Future<Output = Result<String, String>> + Send + 'static,
        desktop_only: bool,
    ) {
        admissions().lock().unwrap().replies.insert(
            self.ticket,
            PendingReply {
                text,
                reply: Box::pin(reply),
                desktop_only,
            },
        );
    }

    pub fn attach(&self, request: &mut acp::PromptRequest) {
        request.meta.get_or_insert_with(Default::default).insert(
            TICKET_KEY.into(),
            serde_json::json!(self.ticket.to_string()),
        );
    }
}

impl Drop for HostPromptAdmission {
    fn drop(&mut self) {
        let mut state = admissions().lock().unwrap();
        state.active.remove(&self.key);
        state.on_promote.remove(&self.ticket);
        state.replies.remove(&self.ticket);
    }
}

pub(crate) fn take_reply(session: &str, prompt: &str, text: &str) -> Option<(HostReply, bool)> {
    let mut state = admissions().lock().unwrap();
    let (ticket, Phase::Dispatched) = *state.active.get(&(session.into(), prompt.into()))? else {
        return None;
    };
    let pending = state.replies.remove(&ticket)?;
    (pending.text == text).then_some((pending.reply, pending.desktop_only))
}

/// Only an outstanding desktop submission may extend the host automation
/// fence to its previous prompt. A late cancel cannot identify it by name alone.
pub fn is_dispatched(session: &str, prompt: &str) -> bool {
    matches!(
        admissions()
            .lock()
            .unwrap()
            .active
            .get(&(session.into(), prompt.into())),
        Some((_, Phase::Dispatched))
    )
}

pub(crate) fn promote(session: &str, prompt: &str) {
    let commit = {
        let mut state = admissions().lock().unwrap();
        let Some(&(ticket, Phase::Dispatched)) = state.active.get(&(session.into(), prompt.into()))
        else {
            return;
        };
        state.on_promote.remove(&ticket)
    };
    if let Some(commit) = commit {
        commit();
    }
}

/// Return true only if this exact prompt was prevented from reaching the actor.
/// A posted desktop IPC can be polled after its cancel IPC on the host pool.
pub fn withdraw(session_id: &str, prompt_id: &str, ipc_posted: bool) -> bool {
    let key = (session_id.to_owned(), prompt_id.to_owned());
    let mut state = admissions().lock().unwrap();
    if let Some((_, phase)) = state.active.get_mut(&key) {
        if *phase == Phase::Dispatched {
            return false;
        }
        *phase = Phase::Withdrawn;
        return true;
    }
    if ipc_posted {
        state
            .early_withdrawals
            .retain(|_, time| time.elapsed() < IPC_RACE_WINDOW);
        state.early_withdrawals.insert(key, Instant::now());
    }
    ipc_posted
}

pub fn withdraw_session(session_id: &str) {
    for ((session, _), (_, phase)) in &mut admissions().lock().unwrap().active {
        if session == session_id && *phase == Phase::Preparing {
            *phase = Phase::Withdrawn;
        }
    }
}

/// Check the ticket under the same lock as withdraw, through the synchronous
/// actor enqueue. The caller also holds Runtime's normal session dispatch
/// lock, so a cancel that loses this race follows the prompt to that actor.
pub(crate) fn dispatch<T>(
    session_id: &str,
    prompt_id: &str,
    meta: Option<&acp::Meta>,
    enqueue: impl FnOnce(Option<HostPromptEdit>) -> T,
) -> Result<T, acp::Error> {
    let edit = meta.and_then(|meta| meta.get(EDIT_PROMPT_KEY));
    let Some(ticket) = meta.and_then(|meta| meta.get(TICKET_KEY)) else {
        return if edit.is_some() {
            Err(acp::Error::invalid_params().data("editing requires a desktop prompt admission"))
        } else {
            Ok(enqueue(None))
        };
    };
    let mut state = admissions().lock().unwrap();
    let key = (session_id.to_owned(), prompt_id.to_owned());
    let entry = state.active.get_mut(&key).filter(|(expected, phase)| {
        *phase == Phase::Preparing
            && ticket.as_str().and_then(|id| Uuid::parse_str(id).ok()) == Some(*expected)
    });
    let Some((_, phase)) = entry else {
        return Err(acp::Error::invalid_params().data("desktop prompt withdrawn before admission"));
    };
    let edit = edit
        .map(|value| serde_json::from_value::<HostPromptEdit>(value.clone()))
        .transpose()
        .map_err(|_| acp::Error::invalid_params().data("无效的编辑消息标识"))?;
    if edit.as_ref().is_some_and(|edit| {
        edit.source_prompt_id.is_empty()
            || edit.source_prompt_id.len() > 256
            || edit.source_prompt_id.chars().any(char::is_control)
            || edit.source_prompt_id == prompt_id
            || meta
                .and_then(|meta| meta.get("sendNow"))
                .and_then(|value| value.as_bool())
                == Some(true)
    }) {
        return Err(acp::Error::invalid_params().data("无效的编辑消息标识"));
    }
    *phase = Phase::Dispatched;
    Ok(enqueue(edit))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(admission: &HostPromptAdmission) -> acp::PromptRequest {
        let mut request =
            acp::PromptRequest::new(acp::SessionId::new(admission.key.0.clone()), Vec::new());
        admission.attach(&mut request);
        request
    }

    #[test]
    fn withdrawn_preparation_cannot_enqueue_and_a_new_turn_still_can() {
        let session = "withdraw-before-actor";
        let old = HostPromptAdmission::begin(session, "old").unwrap();
        let prompt = request(&old);
        assert!(withdraw(session, "old", false));
        assert!(old.withdrawn());
        assert!(
            dispatch(session, "old", prompt.meta.as_ref(), |_| panic!(
                "old prompt dispatched"
            ))
            .is_err()
        );
        let new = HostPromptAdmission::begin(session, "new").unwrap();
        assert!(dispatch(session, "new", request(&new).meta.as_ref(), |_| 1).is_ok());
        assert!(!withdraw(session, "new", true));
    }

    #[test]
    fn only_the_promoted_ticket_commits_inputs_once() {
        let session = "desktop-promote";
        let (tx, rx) = std::sync::mpsc::channel();
        for id in ["a", "b", "c"] {
            let ticket = HostPromptAdmission::begin(session, id).unwrap();
            let tx = tx.clone();
            ticket.on_promote(move || tx.send(id).unwrap());
            assert!(!is_dispatched(session, id));
            promote(session, id);
            dispatch(session, id, request(&ticket).meta.as_ref(), |_| ()).unwrap();
            assert!(is_dispatched(session, id));
            promote("other", id);
            if id != "b" {
                promote(session, id);
                promote(session, id);
            }
            drop(ticket);
            assert!(!is_dispatched(session, id));
            promote(session, id);
        }
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), ["a", "c"]);
    }

    #[test]
    fn exact_cancel_ipc_can_win_before_the_send_handler_is_polled() {
        let session = "cancel-ipc-first";
        assert!(!withdraw(session, "untracked", false));
        assert!(withdraw(session, "optimistic", true));
        let admission = HostPromptAdmission::begin(session, "optimistic").unwrap();
        assert!(admission.withdrawn());
        assert!(
            dispatch(
                session,
                "optimistic",
                request(&admission).meta.as_ref(),
                |_| panic!("withdrawn prompt dispatched")
            )
            .is_err()
        );
    }

    #[test]
    fn edit_metadata_requires_the_live_desktop_admission_ticket() {
        let session = "edit-admission";
        let mut meta = acp::Meta::new();
        meta.insert(
            EDIT_PROMPT_KEY.into(),
            serde_json::json!({
                "sourcePromptIndex": 3,
                "sourcePromptId": "original",
            }),
        );
        assert!(dispatch(session, "replacement", Some(&meta), |_| ()).is_err());

        let admission = HostPromptAdmission::begin(session, "replacement").unwrap();
        let mut prompt = request(&admission);
        meta.extend(prompt.meta.take().unwrap());
        let edit = dispatch(session, "replacement", Some(&meta), |edit| edit)
            .unwrap()
            .unwrap();
        assert_eq!(edit.source_prompt_index, 3);
        assert_eq!(edit.source_prompt_id, "original");
        assert!(dispatch(session, "replacement", Some(&meta), |_| ()).is_err());
    }
}
