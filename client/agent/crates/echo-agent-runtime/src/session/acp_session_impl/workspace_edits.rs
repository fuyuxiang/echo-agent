use std::path::{Path, PathBuf};

use echo_agent_tools::{
    computer::local::workspace_edit::WorkspaceEdit,
    implementations::codex::apply_patch::{Hunk, parse_patch},
    implementations::echo_agent_build_hashline::edit::types::HashlineOp,
    types::resources::resolve_model_path,
};
use echo_agent_workspace::permission::{ClientType, types::WorkspaceEditRequest};

use super::{SessionActor, ToolInput};

#[derive(Clone, Copy)]
enum EditKind {
    Create,
    Replace,
    Modify,
    Manual,
}

fn edit_targets(input: &ToolInput, cwd: &Path, display: Option<&Path>) -> Vec<(PathBuf, EditKind)> {
    let model_path = |path: &str| resolve_model_path(cwd, display, path);
    match input {
        ToolInput::Write(input) => vec![(model_path(&input.file_path), EditKind::Replace)],
        ToolInput::SearchReplace(input) => vec![(
            model_path(&input.file_path),
            if input.old_string.is_empty() {
                EditKind::Replace
            } else {
                EditKind::Modify
            },
        )],
        ToolInput::HashlineEdit(input) => vec![(
            model_path(&input.file_path),
            if input
                .edits
                .iter()
                .any(|edit| matches!(edit, HashlineOp::Write { .. }))
            {
                EditKind::Replace
            } else {
                EditKind::Modify
            },
        )],
        ToolInput::ApplyPatch(input) => {
            let Ok(parsed) = parse_patch(&input.patch) else {
                return Vec::new();
            };
            let mut targets = Vec::new();
            // The patch tool joins operands to its execution cwd directly.
            for hunk in parsed.hunks {
                match hunk {
                    Hunk::AddFile { path, .. } => targets.push((cwd.join(path), EditKind::Create)),
                    Hunk::DeleteFile { path } => targets.push((cwd.join(path), EditKind::Manual)),
                    Hunk::UpdateFile {
                        path,
                        move_path: Some(destination),
                        ..
                    } => {
                        targets.push((cwd.join(path), EditKind::Manual));
                        targets.push((cwd.join(destination), EditKind::Manual));
                    }
                    Hunk::UpdateFile {
                        path,
                        move_path: None,
                        ..
                    } => {
                        targets.push((cwd.join(path), EditKind::Modify));
                    }
                }
            }
            targets
        }
        _ => Vec::new(),
    }
}

pub(super) fn write_paths(input: &ToolInput, cwd: &Path, display: Option<&Path>) -> Vec<PathBuf> {
    edit_targets(input, cwd, display)
        .into_iter()
        .map(|(path, _)| path)
        .collect()
}

impl SessionActor {
    pub(super) async fn workspace_edit_request(
        &self,
        input: &ToolInput,
        cwd: &Path,
        display: Option<&Path>,
    ) -> (Option<WorkspaceEditRequest>, Option<WorkspaceEdit>) {
        // Delegated agents may have model-selected or overlay directories.
        // Desktop task workspace grants originate in the native session binding.
        if self.startup_hints.is_subagent
            || self.workspace_ops.is_proxy()
            || ClientType::from_client_identifier(self.client_identifier.as_deref())
                != ClientType::Desktop
        {
            return (None, None);
        }
        let targets = edit_targets(input, cwd, display);
        if targets.is_empty() {
            return (None, None);
        }
        // A queued Full Access write may be re-evaluated in Ask or Auto.
        // Preserve the original snapshot, only entering it for WORKSPACE_EDIT.
        let guard = self.guard_workspace_edit(cwd, &targets).await;
        let request = WorkspaceEditRequest {
            targets: targets.into_iter().map(|(path, _)| path).collect(),
            guarded: guard.is_some(),
        };
        (Some(request), guard)
    }

    async fn guard_workspace_edit(
        &self,
        cwd: &Path,
        targets: &[(PathBuf, EditKind)],
    ) -> Option<WorkspaceEdit> {
        let mut guard = WorkspaceEdit::new(cwd).ok()?;
        for (path, kind) in targets {
            if matches!(kind, EditKind::Manual) {
                return None;
            }
            let before = guard.add_file(path).ok()?;
            match (kind, before) {
                (EditKind::Create | EditKind::Replace, None) | (EditKind::Modify, Some(_)) => {}
                (EditKind::Replace, Some(bytes))
                    if self
                        .file_state_tracker
                        .is_unchanged_task_output(path, cwd, &bytes)
                        .await => {}
                _ => return None,
            }
        }
        Some(guard)
    }
}
