//! Native allocation and recovery of managed session directories.
use std::path::{Path, PathBuf};

pub(crate) fn is_task_directory(base: &Path, path: &Path) -> bool {
    path.parent() == Some(base.join("Tasks").as_path()) && workspace_uuid(path).is_some()
}

fn workspace_uuid(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?;
    uuid::Uuid::parse_str(name)
        .is_ok_and(|id| id.to_string() == name)
        .then_some(name)
}

fn managed_base(path: &Path) -> Option<PathBuf> {
    let base = path.parent()?.parent()?;
    crate::paths::managed_workspace_roots()
        .into_iter()
        .find(|root| root == base)
}

pub(crate) fn prepare_task_directory(base: &Path, request_id: &str) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(request_id).map_err(|_| "任务目录请求 ID 无效")?;
    if id.to_string() != request_id {
        return Err("任务目录请求 ID 无效".into());
    }
    let root = prepare_workspace_directory(base, "Tasks", request_id, "任务")?;
    for path in [root.join(".echoagent"), root.join(".echoagent/tmp")] {
        create_owned_directory(&path, "临时")?;
        if path.canonicalize().map_err(|e| e.to_string())? != path {
            return Err("任务内部目录不能是链接".into());
        }
    }
    Ok(root)
}

pub(crate) fn prepare_project_directory(base: &Path, project_id: &str) -> Result<PathBuf, String> {
    crate::projects::validate_project_id(project_id)?;
    prepare_workspace_directory(base, "Projects", project_id, "项目")
}

pub(crate) fn is_missing_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
}

pub(crate) enum ManagedWorkspace {
    Task { base: PathBuf, id: String },
    Project { base: PathBuf, id: String },
    Assistant { base: PathBuf, id: String },
}

impl ManagedWorkspace {
    /// The caller supplies a workspace saved by the native assistant before it
    /// created a session. Only its managed Assistant directory can be restored.
    pub(crate) fn for_pending_assistant(cwd: &Path) -> Option<Self> {
        let base = managed_base(cwd)?;
        if cwd.parent()? != base.join("Assistant") {
            return None;
        }
        let id = workspace_uuid(cwd)?.to_owned();
        Some(Self::Assistant { base, id })
    }

    pub(crate) fn for_session(session_id: &str, cwd: &Path) -> Option<Self> {
        let category = cwd.parent()?;
        let base = managed_base(cwd)?;
        let id = cwd.file_name()?.to_str()?.to_owned();
        if is_task_directory(&base, cwd) {
            return Some(Self::Task { base, id });
        }
        if category != base.join("Projects")
            || crate::projects::session_project_id(session_id)
                .ok()
                .flatten()
                .as_deref()
                != Some(id.as_str())
        {
            return None;
        }
        let project = crate::projects::load_local_project(&id).ok().flatten()?;
        (project
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .map(Path::new)
            == Some(cwd))
        .then_some(Self::Project { base, id })
    }

    pub(crate) fn recreate(
        self,
        access: &crate::shell_fs::FilesystemAccess,
    ) -> Result<PathBuf, String> {
        let base = match &self {
            Self::Task { base, .. } | Self::Project { base, .. } | Self::Assistant { base, .. } => {
                base
            }
        };
        let parent = base.parent().ok_or("默认工作区缺少上层目录")?;
        if base.ends_with("workspaces/default") {
            create_owned_directory(parent, "默认工作区上层目录")?;
        }
        if parent.canonicalize().map_err(|error| error.to_string())? != parent {
            return Err("默认工作区不能通过链接指向其他位置".into());
        }
        create_owned_directory(base, "默认工作区")?;
        if base.canonicalize().map_err(|error| error.to_string())? != *base {
            return Err("默认工作区不能通过链接指向其他位置".into());
        }
        // The native default root is authorized during startup. It may have
        // disappeared before startup or while the app was open.
        access.authorize_workspace(&base.to_string_lossy())?;
        match self {
            Self::Task { base, id } => prepare_task_directory(&base, &id),
            Self::Project { base, id } => prepare_project_directory(&base, &id),
            Self::Assistant { base, id } => {
                prepare_workspace_directory(&base, "Assistant", &id, "助理")
            }
        }
    }
}

fn prepare_workspace_directory(
    base: &Path,
    category: &str,
    id: &str,
    label: &str,
) -> Result<PathBuf, String> {
    let base = base
        .canonicalize()
        .map_err(|e| format!("默认{label}目录不可用：{e}"))?;
    let parent = base.join(category);
    create_owned_directory(&parent, label)?;
    if parent.canonicalize().map_err(|e| e.to_string())? != parent {
        return Err(format!("默认{label}目录不能通过链接指向其他位置"));
    }
    let directory = parent.join(id);
    create_owned_directory(&directory, label)?;
    if directory.canonicalize().map_err(|e| e.to_string())? != directory {
        return Err(format!("{label}目录不能通过链接指向其他位置"));
    }
    Ok(directory)
}

fn create_owned_directory(path: &Path, label: &str) -> Result<(), String> {
    match std::fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            if meta.is_dir() && !meta.file_type().is_symlink() {
                Ok(())
            } else {
                Err(format!("{label}目录位置已被文件或链接占用"))
            }
        }
        Err(e) => Err(format!("无法创建{label}目录：{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deleted_managed_workspace_recovery_contract() {
        let home = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "session_workspace::tests::isolated_deleted_workspace",
                "--exact",
                "--nocapture",
            ])
            .env("ECHO_MANAGED_WORKSPACE_TEST", "1")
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

    #[tokio::test]
    async fn isolated_deleted_workspace() {
        if std::env::var("ECHO_MANAGED_WORKSPACE_TEST").as_deref() != Ok("1") {
            return;
        }
        use agent_client_protocol as acp;
        use echo_agent_runtime::session::{
            info::Info,
            storage::{
                stream_replay_updates_at, JsonlStorageAdapter, ReplayEmission, SessionUpdate,
                StorageAdapter,
            },
        };

        let home = crate::paths::echo_agent_home_dir().canonicalize().unwrap();
        let base = crate::paths::default_workspace_dir().unwrap();
        let task_uuid = uuid::Uuid::now_v7().to_string();
        let cwd = prepare_task_directory(&base, &task_uuid).unwrap();
        let id = "persisted-task";
        crate::meta::bind_session_workspace(id, &cwd).unwrap();
        let info = Info {
            id: acp::SessionId::new(id),
            cwd: cwd.to_string_lossy().into_owned(),
        };
        let storage = JsonlStorageAdapter::with_root(home.clone());
        storage
            .init_session(&info, acp::ModelId::new("fixture"))
            .await
            .unwrap();
        storage
            .append_update(
                &info,
                &SessionUpdate::Acp(Box::new(acp::SessionNotification::new(
                    info.id.clone(),
                    acp::SessionUpdate::UserMessageChunk(acp::ContentChunk::new(
                        acp::ContentBlock::Text(acp::TextContent::new("saved turn")),
                    )),
                ))),
            )
            .await
            .unwrap();
        std::fs::write(cwd.join("old-output.txt"), "workspace only").unwrap();
        std::fs::remove_dir_all(home.join("workspaces")).unwrap();
        let access = crate::shell_fs::FilesystemAccess::default();
        let state = crate::harness::state::HarnessState::default();

        assert_eq!(
            crate::harness::commands::trusted_session_history_cwd(&state, id, None).unwrap(),
            cwd
        );
        let mut replay = Vec::new();
        assert_eq!(
            stream_replay_updates_at(id, &home, |update| replay.push(update)).unwrap(),
            ReplayEmission::Emitted
        );
        assert_eq!(replay.len(), 1);
        assert!(!base.exists());
        assert!(
            ManagedWorkspace::for_session(id, &home.join("elsewhere").join(&task_uuid)).is_none()
        );

        let selected = home.join("selected-workspace");
        std::fs::create_dir(&selected).unwrap();
        let copied = echo_agent_runtime::session::fork::fork_session(
            echo_agent_runtime::session::fork::ForkSessionRequest {
                source_session_id: id.into(),
                source_cwd: info.cwd.clone(),
                new_cwd: selected.to_string_lossy().into_owned(),
                fresh_continuation: true,
                ..Default::default()
            },
            "isolated-test",
            None,
        )
        .await
        .unwrap();
        assert_eq!(copied.parent_session_id, id);
        assert_eq!(copied.new_cwd, selected.to_string_lossy());
        assert!(copied.chat_messages_copied > 0);
        assert!(!base.exists());

        for _ in 0..2 {
            assert_eq!(
                ManagedWorkspace::for_session(id, &cwd)
                    .unwrap()
                    .recreate(&access)
                    .unwrap(),
                cwd
            );
        }
        assert!(cwd.join(".echoagent/tmp").is_dir());
        assert!(!cwd.join("old-output.txt").exists());
        assert_eq!(
            crate::meta::session_workspace(id).as_deref(),
            Some(cwd.as_path())
        );

        std::fs::remove_dir_all(&cwd).unwrap();
        std::fs::write(&cwd, "file at original path").unwrap();
        assert!(!is_missing_directory(&cwd));
        assert!(ManagedWorkspace::for_session(id, &cwd)
            .unwrap()
            .recreate(&access)
            .is_err());
        assert_eq!(
            std::fs::read_to_string(&cwd).unwrap(),
            "file at original path"
        );

        let project_id = "proj_example";
        let project_cwd = base.join("Projects").join(project_id);
        crate::projects::write_to(
            &home.join("echoagent-projects.json"),
            &[serde_json::json!({ "id": project_id, "name": "Example", "cwd": project_cwd })],
        )
        .unwrap();
        crate::meta::bind_session_scope("project-session", &project_cwd, Some(project_id)).unwrap();
        assert!(ManagedWorkspace::for_session(id, &project_cwd).is_none());
        assert_eq!(
            ManagedWorkspace::for_session("project-session", &project_cwd)
                .unwrap()
                .recreate(&access)
                .unwrap(),
            project_cwd
        );
    }

    #[test]
    fn task_directories_are_isolated_and_retryable() {
        let base = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::now_v7().to_string();
        let first = prepare_task_directory(base.path(), &id).unwrap();
        std::fs::write(first.join("result.txt"), "kept").unwrap();
        assert_eq!(prepare_task_directory(base.path(), &id).unwrap(), first);
        let second =
            prepare_task_directory(base.path(), &uuid::Uuid::now_v7().to_string()).unwrap();
        assert_ne!(first, second);
        assert!(is_task_directory(
            &base.path().canonicalize().unwrap(),
            &first
        ));
        assert!(!is_task_directory(
            base.path(),
            &base.path().join("Tasks/my-project")
        ));
        assert!(!second.join("result.txt").exists());
        assert!(first.join(".echoagent/tmp").is_dir());
        assert!(second.join(".echoagent/tmp").is_dir());
        assert_eq!(
            std::fs::read_to_string(first.join("result.txt")).unwrap(),
            "kept"
        );
        assert!(prepare_task_directory(base.path(), "../../elsewhere").is_err());
    }

    #[test]
    fn project_directories_are_stable_and_separate_from_task_directories() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().canonicalize().unwrap();
        let first = prepare_project_directory(&base, "proj_first").unwrap();
        std::fs::write(first.join("result.txt"), "kept").unwrap();
        assert_eq!(first, base.join("Projects").join("proj_first"));
        assert_eq!(
            prepare_project_directory(&base, "proj_first").unwrap(),
            first
        );
        let second = prepare_project_directory(&base, "proj_second").unwrap();
        assert_ne!(first, second);
        assert!(!second.join("result.txt").exists());
        assert!(!is_task_directory(&base, &first));
        assert!(prepare_project_directory(&base, "../elsewhere").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cannot_allocate_through_a_symlink() {
        let base = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), base.path().join("Tasks")).unwrap();
        assert!(prepare_task_directory(base.path(), &uuid::Uuid::now_v7().to_string()).is_err());
        let projects = base.path().join("Projects");
        std::fs::create_dir(&projects).unwrap();
        std::os::unix::fs::symlink(outside.path(), projects.join("proj_link")).unwrap();
        assert!(prepare_project_directory(base.path(), "proj_link").is_err());
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
    }
}
