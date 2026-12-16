//! Latest admitted local attachments. A continuation id is not a filesystem grant.
use super::state::HarnessState;
use echo_agent_tools::desktop_outputs::AttachmentSnapshot;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub(super) struct Inputs {
    prompt: String,
    root: PathBuf,
    paths: Vec<String>,
    digests: Vec<[u8; 32]>,
}

fn fingerprint(path: &Path) -> Result<[u8; 32], String> {
    use std::io::Read;
    let file = crate::shell_fs::open_regular_file_no_follow(path)?;
    let limit = crate::shell_fs::MAX_ATTACHMENT_FILE_BYTES;
    let mut hash = Sha256::new();
    let bytes = std::io::copy(&mut file.take(limit + 1), &mut hash).map_err(|e| e.to_string())?;
    if bytes > limit {
        return Err("附件已超出大小限制".into());
    }
    Ok(hash.finalize().into())
}

impl HarnessState {
    pub(super) async fn prepare_inputs(
        &self,
        access: &crate::shell_fs::FilesystemAccess,
        session: &str,
        root: &Path,
        parent: Option<&str>,
        mut paths: Vec<String>,
    ) -> Result<Option<Inputs>, String> {
        let prior = if let Some(id) = parent {
            if !paths.is_empty() {
                return Err("续做时请沿用原附件，如需替换请发送新消息".into());
            }
            self.recovery_inputs
                .lock()
                .map_err(|_| "无法核对原附件")?
                .get(session)
                .filter(|v| v.prompt == id && v.root == root)
                .cloned()
        } else {
            None
        };
        if let Some(old) = &prior {
            paths = old.paths.clone();
        }
        if paths.is_empty() {
            return Ok(None);
        }
        let paths = access
            .validate_session_attachments(root, &paths)
            .map_err(|e| {
                if prior.is_some() {
                    format!("无法重新核对原附件，请重新选择。{e}")
                } else {
                    e
                }
            })?;
        let files = paths.clone();
        let digests = tokio::task::spawn_blocking(move || {
            files
                .iter()
                .map(|p| fingerprint(Path::new(p)))
                .collect::<Result<Vec<_>, String>>()
        })
        .await
        .map_err(|e| e.to_string())??;
        if prior
            .as_ref()
            .is_some_and(|v| v.paths != paths || v.digests != digests)
        {
            return Err("原附件已更改，已停止续做。请重新选择文件后发送。".into());
        }
        Ok(Some(Inputs {
            prompt: String::new(),
            root: root.into(),
            paths,
            digests,
        }))
    }

    pub(super) fn input_commit(
        &self,
        session: &str,
        id: &str,
        inputs: Option<Inputs>,
    ) -> impl FnOnce() + Send + 'static {
        let entries = self.recovery_inputs.clone();
        let session = session.to_owned();
        let id = id.to_owned();
        move || {
            let mut entries = entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut inputs) = inputs {
                inputs.prompt = id;
                entries.insert(session, inputs);
            } else {
                entries.remove(&session);
            }
        }
    }
}
impl Inputs {
    pub(super) fn paths(&self) -> Vec<String> {
        self.paths.clone()
    }

    pub(super) fn snapshots(&self) -> Vec<AttachmentSnapshot> {
        self.paths
            .iter()
            .zip(&self.digests)
            .map(|(path, sha256)| AttachmentSnapshot {
                path: path.clone(),
                sha256: *sha256,
            })
            .collect()
    }
}

pub(crate) fn validate_goal_attachments(
    access: &crate::shell_fs::FilesystemAccess,
    workspace: &Path,
    snapshots: &[AttachmentSnapshot],
) -> Result<(), String> {
    let expected = snapshots.iter().map(|s| s.path.clone()).collect::<Vec<_>>();
    let paths = access
        .validate_session_attachments(workspace, &expected)
        .map_err(|e| format!("无法访问目标的原附件。请重新选择原文件后恢复目标。{e}"))?;
    if paths != expected {
        return Err("目标附件的路径已变化，请重新选择原文件。使用其他文件时请创建新目标".into());
    }
    for snapshot in snapshots {
        if fingerprint(Path::new(&snapshot.path))? != snapshot.sha256 {
            return Err("目标附件内容已变化。请使用原版本恢复，或用当前文件创建新目标".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn recovery_requires_live_parent_workspace_and_identical_content() {
        let state = HarnessState::default();
        let access = crate::shell_fs::FilesystemAccess::new();
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        access.authorize_workspace(root.to_str().unwrap()).unwrap();
        let p = root.join("input.docx");
        std::fs::write(&p, "first").unwrap();
        let original = vec![p.to_string_lossy().into_owned()];
        let inputs = state
            .prepare_inputs(&access, "s", &root, None, original)
            .await
            .unwrap();
        state.input_commit("s", "a", inputs)();
        // A queued replacement with no attachments must not erase A on withdrawal.
        let pending = state.input_commit("s", "b", None);
        drop(pending);
        let resumed = state
            .prepare_inputs(&access, "s", &root, Some("a"), vec![])
            .await
            .unwrap()
            .unwrap();
        // Validation stores the native canonical spelling, including Windows verbatim paths.
        assert_eq!(
            resumed.paths(),
            vec![p.canonicalize().unwrap().to_string_lossy().into_owned()]
        );
        assert!(state
            .prepare_inputs(&access, "other", &root, Some("a"), vec![])
            .await
            .unwrap()
            .is_none());
        assert!(state
            .prepare_inputs(&access, "s", &root, Some("wrong"), vec![])
            .await
            .unwrap()
            .is_none());
        assert!(state
            .prepare_inputs(&access, "s", root.join("sub").as_path(), Some("a"), vec![])
            .await
            .unwrap()
            .is_none());
        std::fs::write(&p, "other").unwrap();
        assert!(state
            .prepare_inputs(&access, "s", &root, Some("a"), vec![])
            .await
            .is_err());
        state.forget_session_workspace("s");
        assert!(state
            .prepare_inputs(&access, "s", &root, Some("a"), vec![])
            .await
            .unwrap()
            .is_none());
    }

    #[test]
    fn equal_length_replacement_is_detected() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("input.docx");
        std::fs::write(&p, "first").unwrap();
        let original = fingerprint(&p).unwrap();
        std::fs::write(&p, "other").unwrap();
        assert_ne!(original, fingerprint(&p).unwrap());
    }

    #[test]
    fn goal_snapshot_needs_current_file_grant_and_matching_bytes() {
        let workspace = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let file = other.path().join("goal.txt");
        std::fs::write(&file, "first").unwrap();
        let access = crate::shell_fs::FilesystemAccess::new();
        let root = access
            .authorize_workspace(&workspace.path().to_string_lossy())
            .unwrap();
        let path = access.authorize_file(&file).unwrap();
        let inputs = [AttachmentSnapshot {
            path: path.to_string_lossy().into_owned(),
            sha256: fingerprint(&path).unwrap(),
        }];
        validate_goal_attachments(&access, &root, &inputs).unwrap();
        access.revoke_authorized_file(&path).unwrap();
        assert!(validate_goal_attachments(&access, &root, &inputs).is_err());
        access.authorize_file(&path).unwrap();
        std::fs::write(&path, "other").unwrap();
        assert!(validate_goal_attachments(&access, &root, &inputs).is_err());
    }
}
