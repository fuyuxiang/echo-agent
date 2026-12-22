//! A project turn reserves its real working tree inside this runtime. The
//! registry owns no leases, so cancelling/dropping a turn also frees its root.
//! This does not lock external programs, other devices or remote services.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};

static WRITERS: Mutex<Vec<Weak<Writer>>> = Mutex::new(Vec::new());

pub(super) struct Writer {
    root: PathBuf,
    session: String,
    owner: String,
}

pub(super) fn claim(
    cwd: &Path,
    session: &str,
    parent: Option<&str>,
) -> Result<Arc<Writer>, &'static str> {
    let root = cwd
        .canonicalize()
        .map_err(|_| "无法确认项目工作目录，请检查目录是否可用")?;
    let mut writers = WRITERS.lock().map_err(|_| "无法检查项目工作目录占用情况")?;
    writers.retain(|writer| writer.strong_count() > 0);
    // A nested agent belongs to the original task, but holds its own lease
    // in case it is still running when the parent turn finishes.
    let owner = match parent {
        Some(id) => writers
            .iter()
            .filter_map(Weak::upgrade)
            .find(|writer| writer.session == id)
            .map_or_else(|| id.to_owned(), |writer| writer.owner.clone()),
        None => session.to_owned(),
    };
    if writers.iter().filter_map(Weak::upgrade).any(|writer| {
        writer.owner != owner && (root.starts_with(&writer.root) || writer.root.starts_with(&root))
    }) {
        return Err(
            "另一个项目任务正在使用此工作目录。请等待任务结束，或选择独立的工作目录后重试。",
        );
    }
    let writer = Arc::new(Writer {
        root,
        session: session.to_owned(),
        owner,
    });
    writers.push(Arc::downgrade(&writer));
    Ok(writer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn concurrent_project_turns_have_only_one_writer() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = Barrier::new(2);
        let claims = std::thread::scope(|scope| {
            let jobs = ["a", "b"].map(|id| {
                let barrier = &barrier;
                let root = dir.path();
                scope.spawn(move || {
                    barrier.wait();
                    claim(root, id, None)
                })
            });
            jobs.map(|job| job.join().unwrap())
        });
        assert_eq!(claims.iter().filter(|c| c.is_ok()).count(), 1);
        drop(claims);
        assert!(claim(dir.path(), "retry", None).is_ok());
    }

    #[test]
    fn other_tasks_can_use_siblings_but_not_parent_or_subdirectories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        let nested = root.join("src");
        let sibling = dir.path().join("app-next");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir(&sibling).unwrap();
        let _writer = claim(&root, "one", None).unwrap();
        assert!(claim(&nested, "two", None).is_err());
        assert!(claim(dir.path(), "two", None).is_err());
        assert!(claim(&sibling, "two", None).is_ok());
        #[cfg(unix)]
        {
            let alias = dir.path().join("alias");
            std::os::unix::fs::symlink(&root, &alias).unwrap();
            assert!(claim(&alias, "two", None).is_err());
        }
    }

    #[test]
    fn continuation_and_subagents_keep_the_original_tasks_lease() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let parent = claim(root, "first", None).unwrap();
        let child = claim(root, "child", Some("first")).unwrap();
        let nested = claim(root, "nested", Some("child")).unwrap();
        drop((parent, child));
        assert!(claim(root, "first", None).is_ok());
        assert!(claim(root, "other", None).is_err());
        drop(nested);
        assert!(claim(root, "other", None).is_ok());
    }

    #[test]
    fn cancelled_turn_releases_the_directory_without_a_completion_callback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut turn = Box::pin(async {
            let _writer = claim(root, "running", None).unwrap();
            std::future::pending::<()>().await;
        });
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(turn.as_mut().poll(&mut cx).is_pending());
        assert!(claim(root, "next", None).is_err());
        drop(turn);
        assert!(claim(root, "next", None).is_ok());
    }
}
