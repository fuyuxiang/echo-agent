//! Native allocation of project and independent task directories. Existing sessions are
//! never relocated or recreated when their directory disappears.
use std::path::{Path, PathBuf};

pub(crate) fn is_task_directory(base: &Path, path: &Path) -> bool {
    path.parent()
        .is_some_and(|parent| parent == base.join("Tasks"))
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| uuid::Uuid::parse_str(name).is_ok_and(|id| id.to_string() == name))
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
