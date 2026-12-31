//! Per-account recovery index. Journals remain authoritative after a crash.
//! A directory change invalidates the in-process index (including external writers).
use super::*;
use std::time::{Duration, Instant, SystemTime};

#[derive(Default)]
struct Admissions {
    modified: Option<SystemTime>,
    open: HashMap<String, (String, String)>,
}
impl Admissions {
    fn track(&mut self, id: &str, row: &PendingProjectRun) {
        if row.body["status"] == "running" {
            self.open.insert(
                id.to_owned(),
                (
                    row.binding.account_id.clone(),
                    row.binding.project_id.clone(),
                ),
            );
        } else {
            self.open.remove(id);
        }
    }
    fn matching(&self, account: &str, project: &str) -> Vec<String> {
        self.open
            .iter()
            .filter(|(_, (a, p))| a == account && p == project)
            .map(|(id, _)| id.clone())
            .collect()
    }
}
static INDEX: std::sync::LazyLock<Mutex<HashMap<PathBuf, Admissions>>> =
    std::sync::LazyLock::new(Default::default);
fn modified(dir: &Path) -> Option<SystemTime> {
    std::fs::metadata(dir).ok()?.modified().ok()
}

pub(super) fn write(path: &Path, row: &PendingProjectRun, bytes: &[u8]) -> Result<(), String> {
    let Some(dir) = path
        .parent()
        .filter(|p| p.ends_with("project-run-admissions"))
    else {
        return crate::paths::write_private_file(path, bytes);
    };
    let mut cache = INDEX.lock().map_err(|_| "执行记录索引不可用")?;
    let before = modified(dir);
    crate::paths::write_private_file(path, bytes)?;
    if let Some(index) = cache.get_mut(dir) {
        if index.modified == before && before.is_some() {
            index.track(
                path.file_stem()
                    .and_then(|s| s.to_str())
                    .ok_or("执行记录名称无效")?,
                row,
            );
            index.modified = modified(dir);
        } else {
            cache.remove(dir);
        }
    }
    Ok(())
}

pub(super) fn open_runs(dir: &Path, account: &str, project: &str) -> Result<Vec<String>, String> {
    let stamp = modified(dir);
    {
        let cache = INDEX.lock().map_err(|_| "执行记录索引不可用")?;
        if let Some(index) = cache
            .get(dir)
            .filter(|v| stamp.is_some() && v.modified == stamp)
        {
            return Ok(index.matching(account, project));
        }
    }
    // Only cold starts scan historical journals. Never hold the writer lock during this scan.
    let entries = match std::fs::read_dir(dir) {
        Ok(rows) => rows,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    let mut index = Admissions {
        modified: stamp,
        ..Default::default()
    };
    for row in entries {
        let entry = row.map_err(|e| e.to_string())?;
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".json"))
            .filter(|v| Uuid::parse_str(v).is_ok())
        else {
            continue;
        };
        match read_project_run(&entry.path()) {
            Ok(Some(record)) => index.track(id, &record),
            Ok(None) => {}
            Err(error) => tracing::warn!(%error,"unreadable project journal"),
        }
    }
    let runs = index.matching(account, project);
    let mut cache = INDEX.lock().map_err(|_| "执行记录索引不可用")?;
    if modified(dir) == stamp {
        cache.insert(dir.to_owned(), index);
    }
    Ok(runs)
}

#[derive(Default)]
struct Attempts(HashMap<PathBuf, (Instant, u32)>);
impl Attempts {
    fn reserve(&mut self, path: &Path, now: Instant) -> bool {
        let mut failures = 0;
        if let Some(&(until, count)) = self.0.get(path) {
            if now < until {
                return false;
            }
            failures = count;
        }
        self.0.insert(
            path.into(),
            (
                now + Duration::from_secs(3 << failures.min(5)),
                failures + 1,
            ),
        );
        true
    }
}
static ATTEMPTS: std::sync::LazyLock<Mutex<Attempts>> = std::sync::LazyLock::new(Default::default);
// Backoff limits immediate retries. Fairness must survive both an expired
// backoff and a new process with no in-memory attempts. Store only a basename,
// using it as an exclusive lower bound even if the delivery has been removed.
pub(super) struct DeliveryCursor(PathBuf);

impl DeliveryCursor {
    pub(super) fn new(account: &str, project: &str) -> Self {
        Self::in_directory(&crate::paths::echo_agent_home_dir(), account, project)
    }

    fn in_directory(home: &Path, account: &str, project: &str) -> Self {
        let key = hex::encode(Sha256::digest(json!([account, project]).to_string()));
        Self(
            home.join("project-run-cursors")
                .join(format!("{key}.outbox")),
        )
    }

    pub(super) fn advance(&self, row: &Path) -> Result<(), String> {
        let name = row
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("执行记录名称无效")?;
        crate::paths::write_private_file(&self.0, name.as_bytes())
    }

    pub(super) fn order(&self, rows: &mut Vec<PathBuf>) -> Result<usize, String> {
        let after = match std::fs::read_to_string(&self.0) {
            Ok(name) => name,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error.to_string()),
        };
        let before = rows.len();
        {
            let mut attempts = ATTEMPTS.lock().unwrap();
            let now = Instant::now();
            attempts.0.retain(|_, (time, _)| {
                now.saturating_duration_since(*time) < Duration::from_secs(600)
            });
            rows.retain(|path| attempts.0.get(path).is_none_or(|(until, _)| now >= *until));
        }
        rows.sort_unstable();
        let next = rows.partition_point(|path| {
            path.file_name()
                .is_some_and(|name| name <= std::ffi::OsStr::new(&after))
        });
        rows.rotate_left(next);
        Ok(before - rows.len())
    }
}
pub(super) fn reserve(path: &Path) -> bool {
    ATTEMPTS.lock().unwrap().reserve(path, Instant::now())
}
pub(super) fn forget(path: &Path) {
    ATTEMPTS.lock().unwrap().0.remove(path);
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(account: &str, project: &str, status: &str) -> PendingProjectRun {
        PendingProjectRun {
            local_run: None,
            rejected_body: None,
            admitted: true,
            binding: ProjectSessionBinding {
                account_id: account.into(),
                project_id: project.into(),
                task_id: Some("task".into()),
            },
            body: json!({"status":status}),
        }
    }
    #[test]
    fn history_is_filtered_before_pagination_and_terminal_writes_invalidate_index() {
        let mut index = Admissions::default();
        for n in 0..2049 {
            index.track(&n.to_string(), &row("a", "p", "completed"));
        }
        index.track("foreign", &row("b", "p", "running"));
        index.track("different", &row("a", "q", "running"));
        assert!(index.matching("a", "p").is_empty());
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project-run-admissions");
        let id = Uuid::now_v7().to_string();
        let path = dir.join(format!("{id}.json"));
        write_project_run(&path, &row("a", "p", "running")).unwrap();
        assert_eq!(open_runs(&dir, "a", "p").unwrap(), [id]);
        write_project_run(&path, &row("a", "p", "completed")).unwrap();
        assert!(open_runs(&dir, "a", "p").unwrap().is_empty());
        assert!(path.is_file());
    }
    #[test]
    fn slow_or_cancelled_delivery_yields_to_unattempted_rows() {
        let dir = tempfile::tempdir().unwrap();
        let mut rows = (0..129)
            .map(|n| dir.path().join(format!("{n:03}")))
            .collect::<Vec<_>>();
        let first = rows[0].clone();
        for path in &rows[..128] {
            assert!(reserve(path));
        }
        assert!(!reserve(&first));
        let cursor = DeliveryCursor::in_directory(dir.path(), "a", "p");
        assert_eq!(cursor.order(&mut rows).unwrap(), 128);
        assert_eq!(rows[0], dir.path().join("128"));
        for n in 0..128 {
            forget(&dir.path().join(format!("{n:03}")));
        }
        let mut retry = Attempts::default();
        let now = Instant::now();
        assert!(retry.reserve(&first, now));
        assert!(retry.reserve(&first, now + Duration::from_secs(3)));
        assert!(!retry.reserve(&first, now + Duration::from_secs(7)));
    }

    #[test]
    fn durable_delivery_rotation_survives_long_gaps_and_restart() {
        const PREVIOUS: &str = "ECHO_TEST_PROJECT_DELIVERY_CHECKPOINT";
        if let Some(path) = std::env::var_os(PREVIOUS) {
            let dir = PathBuf::from(path);
            let mut rows = (0..129)
                .map(|i| dir.join(format!("{i:03}.json")))
                .collect::<Vec<_>>();
            DeliveryCursor::in_directory(&dir, "a", "p")
                .order(&mut rows)
                .unwrap();
            assert_eq!(rows[0], dir.join("008.json"));
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let rows = (0..129)
            .map(|n| dir.path().join(format!("{n:03}.json")))
            .collect::<Vec<_>>();
        let mut reached = HashSet::new();
        // Only the first eight attempts fit before the refresh is cancelled.
        // Reopen the checkpoint on each refresh without any remembered backoff.
        for round in 0..17 {
            let cursor = DeliveryCursor::in_directory(dir.path(), "a", "p");
            let mut page = rows.clone();
            cursor.order(&mut page).unwrap();
            for row in &page[..8] {
                cursor.advance(row).unwrap();
                reached.insert(row.clone());
            }
            if round == 0 {
                let child = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "org::run_sync::tests::durable_delivery_rotation_survives_long_gaps_and_restart"])
                    .env(PREVIOUS, dir.path())
                    .output().unwrap();
                assert!(
                    child.status.success()
                        && String::from_utf8_lossy(&child.stdout).contains("1 passed"),
                    "{child:?}"
                );
            }
        }
        assert_eq!(reached.len(), 129);
        for (account, project) in [("a", "other"), ("b", "p")] {
            let mut page = rows.clone();
            DeliveryCursor::in_directory(dir.path(), account, project)
                .order(&mut page)
                .unwrap();
            assert_eq!(page[0], rows[0]);
        }
    }
}
