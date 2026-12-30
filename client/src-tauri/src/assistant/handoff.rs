//! The host owns the one current personal-assistant turn. Never persist picker
//! grants or expose paths through the selection UI, tool arguments or receipts.
use super::{Action, Conversation, Proposal};
use crate::{org, projects, shell_fs::FilesystemAccess};
use echo_agent_tools::desktop_outputs::AttachmentSnapshot;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::Mutex};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

static CURRENT: Mutex<Option<Turn>> = Mutex::new(None);
const PREFIX: &str = "assistant-handoff-";

pub(super) fn prompt_id(proposal: &Proposal) -> String {
    let id = Uuid::now_v7().to_string();
    if proposal.handoff.is_some() {
        format!("{PREFIX}{id}")
    } else {
        id
    }
}

struct Turn {
    token: Uuid,
    session: String,
    prompt: String,
    audience: String,
    files: Vec<AttachmentSnapshot>,
    project_ids: Vec<String>,
}

impl Turn {
    fn matches(&self, session: &str, audience: &str, token: Uuid) -> bool {
        self.token == token && self.session == session && self.audience == audience
    }
}

pub(crate) fn register_inputs(
    session: &str,
    prompt: &str,
    token: Uuid,
    audience: Option<String>,
    request: &str,
    files: Vec<AttachmentSnapshot>,
) {
    let project_ids = request
        .split('#')
        .skip(1)
        .map(|suffix| {
            suffix
                .chars()
                .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
                .collect::<String>()
        })
        .filter(|id| !id.is_empty())
        .collect();
    *CURRENT.lock().unwrap() = Some(Turn {
        token,
        session: session.into(),
        prompt: prompt.into(),
        audience: audience.unwrap_or_else(|| "local".into()),
        files,
        project_ids,
    });
}

pub(super) fn invalidate(token: Option<Uuid>) {
    let mut current = CURRENT.lock().unwrap();
    if token.is_none_or(|token| current.as_ref().is_some_and(|turn| turn.token == token)) {
        *current = None;
    }
}

pub(super) fn explicit_project(session: &str, prompt: &str, id: &str) -> bool {
    CURRENT.lock().unwrap().as_ref().is_some_and(|turn| {
        turn.session == session && turn.prompt == prompt && turn.project_ids.as_slice() == [id]
    })
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Handoff {
    token: Uuid,
    existing: Option<ExistingTask>,
    pub selected: Vec<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct ExistingTask {
    local_project: Option<String>,
    team: Option<org::ProjectSessionBinding>,
    workspace: String,
}

fn existing_task(target: &str) -> Result<ExistingTask, String> {
    let team = org::project_binding(target)?;
    if team
        .as_ref()
        .is_some_and(|binding| binding.task_id.is_some())
    {
        return Err("个人助理不能直接交办到团队工作项，请选择本人会话".into());
    }
    let task = crate::sessions::find_session_summary(target)?.ok_or("目标任务已不可用")?;
    Ok(ExistingTask {
        local_project: projects::session_project_id(target)?,
        team,
        workspace: task.cwd,
    })
}

impl Handoff {
    pub fn prepare(
        session: &str,
        prompt: &str,
        audience: &str,
        action: &Action,
    ) -> Result<Option<Self>, String> {
        let text = match action {
            Action::New { text, .. } | Action::Continue { text, .. } => text,
            _ => return Ok(None),
        };
        let current = CURRENT.lock().unwrap();
        let turn = current
            .as_ref()
            .filter(|turn| {
                turn.session == session && turn.prompt == prompt && turn.audience == audience
            })
            .ok_or("本轮助理请求已失效")?;
        if turn.files.is_empty() {
            return Ok(None);
        }
        if turn.files.iter().any(|input| text.contains(&input.path)) {
            return Err("请从任务说明中移除原附件路径，附件由本人选择".into());
        }
        let token = turn.token;
        drop(current);
        let existing = if let Action::Continue { target, .. } = action {
            Some(existing_task(target)?)
        } else {
            None
        };
        Ok(Some(Self {
            token,
            existing,
            selected: vec![],
        }))
    }

    pub fn files(&self, session: &str, audience: &str) -> Result<Vec<AttachmentSnapshot>, String> {
        let current = CURRENT.lock().unwrap();
        let turn = current
            .as_ref()
            .filter(|turn| turn.matches(session, audience, self.token))
            .ok_or("来源回合已变化，请重新发送附件")?;
        Ok(turn.files.clone())
    }

    pub fn names(&self, session: &str, audience: &str) -> Result<Vec<String>, String> {
        Ok(self
            .files(session, audience)?
            .iter()
            .map(|file| crate::weixin::weixin_list_label(file_name(file), 255))
            .collect())
    }

    pub fn confirm(
        &mut self,
        session: &str,
        audience: &str,
        indices: &[usize],
    ) -> Result<(), String> {
        select(&self.files(session, audience)?, indices)?;
        if !self.selected.is_empty() && self.selected != indices {
            return Err("已确认的交办附件不可替换".into());
        }
        self.selected = indices.to_vec();
        Ok(())
    }

    pub fn inputs(
        &self,
        proposal: &Proposal,
        scope: &Conversation,
    ) -> Result<Vec<AttachmentSnapshot>, String> {
        if let Action::Continue { target, .. } = &proposal.action {
            if self.existing.as_ref() != Some(&existing_task(target)?) {
                return Err("任务的项目、账号或工作区已变化，请重新确认".into());
            }
        }
        let files = self.files(&proposal.session_id, &scope.audience)?;
        select(&files, &self.selected)
    }
}

fn select(
    files: &[AttachmentSnapshot],
    indices: &[usize],
) -> Result<Vec<AttachmentSnapshot>, String> {
    if indices.is_empty() || indices.len() > files.len() {
        return Err("请选择本轮要交办的附件".into());
    }
    let mut selected = Vec::new();
    for &id in indices {
        let input = id
            .checked_sub(1)
            .and_then(|index| files.get(index))
            .ok_or("附件编号无效")?;
        if selected.contains(input) {
            return Err("附件编号重复".into());
        }
        selected.push(input.clone());
    }
    Ok(selected)
}

fn file_name(input: &AttachmentSnapshot) -> &str {
    Path::new(&input.path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("附件")
}

fn read_checked(input: &AttachmentSnapshot) -> Result<Vec<u8>, String> {
    let bytes = crate::shell_fs::read_regular_file_bounded(
        Path::new(&input.path),
        crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES,
    )
    .map_err(|_| "附件已撤回或无法读取，请重新选择")?;
    if <[u8; 32]>::from(Sha256::digest(&bytes)) != input.sha256 {
        return Err("附件内容已变化，请重新选择".into());
    }
    Ok(bytes)
}

pub(super) fn checked_files(
    app: &AppHandle,
    proposal: &Proposal,
    scope: &Conversation,
) -> Result<Vec<AttachmentSnapshot>, String> {
    let Some(handoff) = &proposal.handoff else {
        return Ok(vec![]);
    };
    let inputs = handoff.inputs(proposal, scope)?;
    let access = app.state::<FilesystemAccess>();
    crate::harness::validate_goal_attachments(&access, Path::new(&scope.cwd), &inputs)
        .map_err(|_| "原附件已变化、被撤回或失去读取权限，请重新选择")?;
    Ok(inputs)
}

pub(super) fn stage(
    app: &AppHandle,
    proposal: &Proposal,
    scope: &Conversation,
    target: &str,
) -> Result<Vec<String>, String> {
    let files = checked_files(app, proposal, scope)?;
    if files.is_empty() {
        return Ok(vec![]);
    }
    validate_destination(proposal, target)?;
    let access = app.state::<FilesystemAccess>();
    let mut staged = Vec::new();
    for input in files {
        let result = read_checked(&input).and_then(|bytes| {
            crate::attachment_blob::save_managed_blob(
                app,
                &access,
                &bytes,
                "application/octet-stream",
                Some(file_name(&input)),
            )
        });
        match result {
            Ok(path) => staged.push(path),
            Err(error) => {
                discard(&staged);
                return Err(error);
            }
        }
    }
    Ok(staged)
}

fn validate_destination(proposal: &Proposal, target: &str) -> Result<(), String> {
    let binding = org::project_binding(target)?;
    if binding
        .as_ref()
        .is_some_and(|value| value.task_id.is_some())
    {
        return Err("私人材料不能转交到团队工作项".into());
    }
    match &proposal.action {
        Action::Continue {
            target: expected, ..
        } if expected == target => Ok(()),
        Action::New { project_id, .. } => {
            if proposal
                .project
                .as_ref()
                .and_then(|project| project.team.as_ref())
                != binding.as_ref()
                || (binding
                    .as_ref()
                    .is_none_or(|team| Some(&team.project_id) != project_id.as_ref())
                    && &projects::session_project_id(target)? != project_id)
            {
                return Err("交办目标已变化，请重新确认".into());
            }
            Ok(())
        }
        _ => Err("交办目标不匹配".into()),
    }
}

// The task may have spent time in a channel queue. Recheck the original
// grants and exact bytes again after prompt preparation, before admission.
pub(crate) fn verify_handoff_inputs(
    app: &AppHandle,
    target: &str,
    prompt: &str,
    workspace: &Path,
    audience: Option<&str>,
    admitted: &[AttachmentSnapshot],
) -> Result<(), String> {
    if !prompt.starts_with(PREFIX) {
        return Ok(());
    }
    let store = super::read_store()?;
    let Some(proposal) = store.actions.iter().find(|action| {
        action.handoff.is_some() && matches!(&action.progress, super::ActionProgress::Sending { dispatch, .. } if dispatch.matches(target, prompt))
    }) else { return Err("交办请求已撤回或目标不匹配".into()) };
    if proposal.audience.as_deref().unwrap_or("local") != audience.unwrap_or("local") {
        return Err("交办入口或授权已变化".into());
    }
    let scope = super::conversation_for_operation(&proposal.session_id, audience)?;
    super::check_catalog_audience(&scope)?;
    validate_destination(proposal, target)?;
    let expected = checked_files(app, proposal, &scope)?;
    crate::harness::validate_goal_attachments(
        &app.state::<FilesystemAccess>(),
        workspace,
        admitted,
    )
    .map_err(|_| "交办副本已变化，请重新选择")?;
    if !expected
        .iter()
        .map(|file| file.sha256)
        .eq(admitted.iter().map(|file| file.sha256))
    {
        return Err("交办附件与确认版本不一致，已停止执行".into());
    }
    Ok(())
}

pub(super) fn discard(staged: &[String]) {
    for path in staged {
        if std::fs::remove_file(path).is_ok() {
            if let Some(dir) = Path::new(path).parent() {
                let _ = std::fs::remove_dir(dir);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell_fs::FilesystemAccess;
    use sha2::{Digest, Sha256};

    fn input(path: &Path, body: &[u8]) -> AttachmentSnapshot {
        std::fs::write(path, body).unwrap();
        AttachmentSnapshot {
            path: path.to_string_lossy().into_owned(),
            sha256: Sha256::digest(body).into(),
        }
    }

    #[test]
    fn handoff_limits_selection_to_this_turn_and_exact_input_bytes() {
        let source = tempfile::tempdir().unwrap();
        let access = FilesystemAccess::new();
        let root = access
            .authorize_workspace(&source.path().to_string_lossy())
            .unwrap();
        let inputs = [
            input(&root.join("private.txt"), b"private"),
            input(&root.join("selected.txt"), b"report"),
        ];
        let selected = select(&inputs, &[2]).unwrap();
        assert_eq!(selected, &inputs[1..]);
        assert_eq!(read_checked(&selected[0]).unwrap(), b"report");
        for ids in [vec![], vec![0], vec![3], vec![2, 2]] {
            assert!(select(&inputs, &ids).is_err());
        }
        std::fs::write(&inputs[1].path, b"forged").unwrap();
        assert!(read_checked(&selected[0]).is_err());
        std::fs::remove_file(&inputs[1].path).unwrap();
        assert!(read_checked(&selected[0]).is_err());
    }

    #[test]
    fn confirmation_is_bound_to_original_channel_and_single_revision() {
        let input = Turn {
            token: Uuid::now_v7(),
            session: "s".into(),
            prompt: "p".into(),
            audience: "phone".into(),
            files: vec![],
            project_ids: vec![],
        };
        assert!(input.matches("s", "phone", input.token));
        assert!(!input.matches("s", "local", input.token));
        assert!(!input.matches("s", "new-phone", input.token));
        assert!(!input.matches("other", "phone", input.token));
        assert!(!input.matches("s", "phone", Uuid::now_v7()));
    }

    #[test]
    fn pending_handoff_ignores_other_channels_and_dies_on_replacement_or_stop() {
        let source = tempfile::tempdir().unwrap();
        let file = input(&source.path().join("report.txt"), b"original");
        let action = Action::New {
            cwd: String::new(),
            project_id: Some("project".into()),
            text: "审阅".into(),
        };
        let token = Uuid::now_v7();
        register_inputs(
            "s",
            "p",
            token,
            Some("phone".into()),
            "给 #project 交办",
            vec![file.clone()],
        );
        assert!(explicit_project("s", "p", "project"));
        assert!(!explicit_project("s", "p", "other"));
        let mut handoff = Handoff::prepare("s", "p", "phone", &action)
            .unwrap()
            .unwrap();
        assert!(handoff.confirm("s", "local", &[1]).is_err());
        assert!(handoff.confirm("s", "phone", &[]).is_err());
        assert!(handoff.confirm("s", "phone", &[1]).is_ok());
        assert_eq!(handoff.names("s", "phone").unwrap(), ["report.txt"]);
        assert!(!serde_json::to_string(&handoff)
            .unwrap()
            .contains("report.txt"));
        register_inputs("s", "p", Uuid::now_v7(), None, "second", vec![file]);
        assert!(handoff.files("s", "phone").is_err());
        let next = Handoff::prepare("s", "p", "local", &action)
            .unwrap()
            .unwrap();
        invalidate(Some(token));
        assert!(next.files("s", "local").is_ok());
        invalidate(Some(next.token));
        assert!(next.files("s", "local").is_err());
        for audience in [None, Some("phone".to_string())] {
            let token = Uuid::now_v7();
            register_inputs("s", "p", token, audience.clone(), "继续做", vec![]);
            let channel = audience.as_deref().unwrap_or("local");
            let resume = Action::Continue {
                target: "already-validated".into(),
                text: "继续".into(),
            };
            for ordinary in [&action, &resume] {
                assert!(Handoff::prepare("s", "p", channel, ordinary)
                    .unwrap()
                    .is_none());
            }
            invalidate(Some(token));
        }
    }
}
