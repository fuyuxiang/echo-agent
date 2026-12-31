use echo_agent_tools::desktop_outputs::ReviewBaseline;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct DesktopDelivery {
    /// A plan may declare expected files. This never grants filesystem access.
    pub expected_outputs: Vec<PathBuf>,
    // A pending-only plan is not yet an active delivery.
    #[serde(default)]
    plan_only: bool,
    // A successful workspace write can be checked against the existing output
    // journal on resume. The mapping alone never proves that a file exists.
    written_by: std::collections::BTreeMap<PathBuf, String>,
    // Writes can finish before a declaration in the same turn. Keep unrelated
    // edits out of the persistent delivery journal.
    #[serde(skip)]
    recent_writes: std::collections::BTreeMap<PathBuf, String>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    write_hashes: std::collections::BTreeMap<PathBuf, String>,
    #[serde(skip)]
    pub continuing: bool,
    /// Only a successful host-bound operation supplies a digest. A journal
    /// can require verification on resume, but never authorize another write.
    receipts: std::collections::BTreeMap<PathBuf, String>,
    #[serde(skip)]
    pub desktop: bool,
    // Older journals stored just the tool name. Keep them conservative.
    declined: Option<String>,
    refusals: Vec<Refusal>,
    #[serde(skip)]
    pub verification_error: Option<String>,
    prompt_id: String,
    #[serde(skip)]
    review_baseline: ReviewBaseline,
    #[serde(skip)]
    review_session: String,
    pub(super) goal_id: Option<String>,
    // Only one goal can be suspended. Ordinary turns must not inherit its
    // permissions, refusals, or file receipts.
    #[serde(skip_serializing_if = "Option::is_none")]
    parked_goal: Option<Box<DesktopDelivery>>,
    pub operation_scope: String,
    workspace: PathBuf,
    completed: bool,
}

impl DesktopDelivery {
    pub(super) fn begin_turn(mut self, cwd: &Path, id: &str, parent: Option<&str>) -> Self {
        self.recent_writes.clear();
        let workspace = dunce::simplified(cwd);
        if self.goal_id.is_some() {
            self.parked_goal = None;
            let parked_goal =
                (!self.completed && self.workspace == workspace).then(|| Box::new(self));
            self = Self {
                parked_goal,
                ..Self::default()
            };
        }
        let continuing = !self.completed
            && self.workspace == workspace
            && !self.prompt_id.is_empty()
            && id != self.prompt_id
            && parent == Some(self.prompt_id.as_str());
        if !continuing {
            self = Self {
                parked_goal: self.parked_goal.filter(|p| p.workspace == workspace),
                workspace: workspace.to_owned(),
                operation_scope: id.into(),
                ..Self::default()
            };
        } else if self.operation_scope.is_empty() {
            self.operation_scope = self.prompt_id.clone();
        }
        self.continuing = continuing;
        self.prompt_id = id.to_owned();
        self.review_baseline = ReviewBaseline::default();
        self.review_session.clear();
        self.desktop = true;
        self
    }

    /// Only a resolved built-in goal command supplies this runtime-owned ID.
    pub(super) fn begin_goal(mut self, cwd: &Path, id: &str, goal_id: String) -> Self {
        if let Some(saved) = self.parked_goal.take() {
            self = *saved;
        }
        let parent =
            (self.goal_id.take().as_ref() == Some(&goal_id)).then(|| self.prompt_id.clone());
        let mut next = self.begin_turn(cwd, id, parent.as_deref());
        next.goal_id = Some(goal_id);
        next
    }

    pub(super) fn retain_goal(&mut self, current: Option<&str>) {
        if self
            .parked_goal
            .as_ref()
            .is_some_and(|p| p.goal_id.as_deref() != current)
        {
            self.parked_goal = None;
        }
    }

    pub(super) fn has_refusal(&self) -> bool {
        self.declined.is_some() || !self.refusals.is_empty()
    }

    pub(super) fn refuse(&mut self, action: Refusal) {
        if let Refusal::Reads(paths) = action {
            for path in paths {
                self.refuse(Refusal::Read(path));
            }
            return;
        }
        if !self.refusals.contains(&action) {
            self.refusals.push(action);
        }
    }

    pub(super) fn filter_refused_sources(
        &self,
        task: &mut echo_agent_tools::implementations::read_file::document::DocumentTask,
    ) {
        task.required_sources
            .retain(|path| !self.blocks_read(Path::new(path)));
        task.documents
            .retain(|path, _| !self.blocks_read(Path::new(path)));
    }

    pub(super) fn blocks_read(&self, path: &Path) -> bool {
        self.declined.as_deref() == Some("read_file")
            || self
                .refusals
                .iter()
                .any(|r| matches!(r, Refusal::Read(p) if overlaps(p,path)))
    }

    /// Recheck at dispatch even for deferred calls and rewritten inputs.
    /// Unknown effects cannot be proven independent of a refused operation.
    pub(super) fn blocks(&self, action: &Refusal) -> bool {
        if !self.has_refusal() {
            return false;
        }
        match action {
            Refusal::Read(p) => self.blocks_read(p),
            Refusal::Reads(paths) => paths.iter().any(|p| self.blocks_read(p)),
            Refusal::Write(paths) => {
                self.declined.is_some()
                    || paths.is_empty()
                    || self.refusals.iter().any(|r| match r {
                        Refusal::Write(denied) | Refusal::Reads(denied) => {
                            paths.iter().any(|p| denied.iter().any(|d| overlaps(p, d)))
                        }
                        Refusal::Read(d) => paths.iter().any(|p| overlaps(p, d)),
                        Refusal::Unknown => true,
                        Refusal::Local(_) | Refusal::Web => false,
                    })
            }
            Refusal::Local(name) => {
                self.declined.as_ref() == Some(name) || self.refusals.contains(action)
            }
            Refusal::Web => {
                self.declined.is_some()
                    || self
                        .refusals
                        .iter()
                        .any(|r| matches!(r, Refusal::Web | Refusal::Unknown))
            }
            Refusal::Unknown => true,
        }
    }

    pub(super) fn declare_outputs(&mut self, names: &[String]) -> Result<(), &'static str> {
        if names.len() > 20 {
            return Err("交付清单最多支持 20 个文件");
        }
        let mut paths = Vec::new();
        for raw in names {
            let rel = Path::new(raw);
            if raw.is_empty() || raw.len() > 1024 || raw.contains(['*','?','[',']'])
                || raw.chars().any(char::is_control)
                || rel.components().any(|c| !matches!(c, Component::Normal(s) if !s.to_string_lossy().starts_with(['.','~']))) {
                return Err("交付清单须使用工作区内的相对文件路径");
            }
            let path = self.workspace.join(rel);
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
        self.plan_only = false;
        self.written_by
            .retain(|p, _| paths.contains(p) || self.receipts.contains_key(p));
        self.write_hashes
            .retain(|p, _| self.written_by.contains_key(p));
        for p in &paths {
            if let Some(hash) = self.recent_writes.get(p) {
                self.write_hashes.insert(p.clone(), hash.clone());
                self.written_by.insert(p.clone(), self.prompt_id.clone());
            }
        }
        self.expected_outputs = paths;
        self.track_declared();
        Ok(())
    }

    pub(super) fn bind_review_session(&mut self, session: String) {
        self.review_session = session;
        self.track_declared();
    }

    fn can_review(&self, path: &Path) -> bool {
        !self.blocks_read(path)
            && !echo_agent_tools::desktop_outputs::is_input(&self.review_session, path)
    }

    fn track_declared(&mut self) {
        let paths = self
            .expected_outputs
            .iter()
            .filter(|path| {
                self.can_review(path) && !self.blocks(&Refusal::Write(vec![(*path).clone()]))
            })
            .cloned()
            .collect::<Vec<_>>();
        self.review_baseline.track(&self.workspace, &paths);
    }

    pub(super) fn update_plan(
        &mut self,
        args: &serde_json::Value,
        started: bool,
    ) -> Result<(), &'static str> {
        if !args["expectedOutputs"].is_null() {
            let names = serde_json::from_value::<Vec<String>>(args["expectedOutputs"].clone())
                .map_err(|_| "交付清单必须是相对路径数组")?;
            self.declare_outputs(&names)?;
        }
        self.plan_only = !started;
        Ok(())
    }

    pub(super) fn workspace_root(&self) -> &Path {
        &self.workspace
    }

    pub(super) fn record_write(&mut self, path: &Path, digest: Option<String>) {
        // Tool targets may keep the Windows verbatim prefix from the raw session
        // cwd, while `workspace` (and persisted keys) are simplified.
        let path = dunce::simplified(path);
        let path: &Path = &path;
        if !path.starts_with(&self.workspace) {
            return;
        }
        self.recent_writes.remove(path);
        self.write_hashes.remove(path);
        self.written_by.remove(path);
        let Some(digest) = digest else { return };
        self.recent_writes
            .insert(path.to_path_buf(), digest.clone());
        if self.receipts.contains_key(path) || self.expected_outputs.iter().any(|p| p == path) {
            self.write_hashes.insert(path.to_path_buf(), digest);
            self.written_by
                .insert(path.to_path_buf(), self.prompt_id.clone());
        }
    }

    pub(super) fn publish_outputs(
        &self,
        observation: echo_agent_tools::desktop_outputs::Observation,
        folder: &Path,
    ) -> std::io::Result<Vec<PathBuf>> {
        use echo_agent_tools::desktop_outputs;
        let current = self
            .written_by
            .iter()
            .filter(|(path, id)| **id == self.prompt_id && !self.blocks_read(path))
            .map(|(path, _)| path.clone())
            .collect::<Vec<_>>();
        let mut verified =
            observation.publish_bound(folder, &self.prompt_id, &current, &self.write_hashes)?;
        if self.continuing && !self.written_by.is_empty() {
            for row in desktop_outputs::list(folder, &self.workspace)? {
                if !row.removed
                    && row.prompt_id != self.prompt_id
                    && self.written_by.get(&row.path) == Some(&row.prompt_id)
                    && self.expected_outputs.contains(&row.path)
                    && !self.blocks_read(&row.path)
                    && self.write_hashes.get(&row.path).is_some_and(|digest| {
                        desktop_outputs::matches_write(&self.workspace, &row.path, digest)
                    })
                    && desktop_outputs::readable(&row.path)
                {
                    verified.push(row.path);
                }
            }
        }
        Ok(verified)
    }

    pub(super) fn publish_review(
        &self,
        folder: &Path,
        session: &str,
        verified: &[PathBuf],
    ) -> std::io::Result<Vec<PathBuf>> {
        let candidates = self
            .unverified_paths(verified)
            .into_iter()
            .filter(|path| {
                !self.blocks_read(path) && !self.blocks(&Refusal::Write(vec![path.to_path_buf()]))
            })
            .cloned()
            .collect::<Vec<_>>();
        echo_agent_tools::desktop_outputs::publish_review(
            folder,
            &self.workspace,
            session,
            &self.prompt_id,
            &candidates,
            &self.review_baseline,
        )
    }

    fn unverified_paths(&self, verified: &[PathBuf]) -> Vec<&PathBuf> {
        if self.plan_only
            && !self
                .expected_outputs
                .iter()
                .any(|p| self.written_by.contains_key(p) || verified.contains(p))
        {
            return Vec::new();
        }
        self.expected_outputs
            .iter()
            .filter(|p| !self.receipts.contains_key(*p) && !verified.contains(p))
            .collect()
    }

    fn display_path(&self, path: &Path) -> String {
        path.strip_prefix(&self.workspace)
            .unwrap_or(path)
            .display()
            .to_string()
    }

    #[cfg(test)]
    pub(super) fn unverified(&self, verified: &[PathBuf]) -> Vec<String> {
        self.unverified_paths(verified)
            .into_iter()
            .map(|p| self.display_path(p))
            .collect()
    }

    pub(super) fn missing_declared_outputs(&self) -> Vec<String> {
        if self.plan_only {
            return Vec::new();
        }
        self.expected_outputs
            .iter()
            .filter(|p| {
                self.can_review(p)
                    && !echo_agent_tools::desktop_outputs::readable_declaration(&self.workspace, p)
            })
            .map(|p| self.display_path(p))
            .collect()
    }

    pub(super) fn missing_declared(
        &self,
        verified: &[PathBuf],
        observed: &[PathBuf],
    ) -> Vec<String> {
        self.unverified_paths(verified)
            .into_iter()
            .filter(|p| !observed.contains(*p))
            .filter(|p| {
                self.can_review(p)
                    && !echo_agent_tools::desktop_outputs::readable_declaration(&self.workspace, p)
            })
            .map(|p| self.display_path(p))
            .collect()
    }

    pub(super) fn unconfirmed_declared(
        &self,
        verified: &[PathBuf],
        observed: &[PathBuf],
    ) -> Vec<String> {
        self.unverified_paths(verified)
            .into_iter()
            .filter(|p| !observed.contains(*p) && self.can_review(p))
            .filter(|p| echo_agent_tools::desktop_outputs::readable_declaration(&self.workspace, p))
            .map(|p| self.display_path(p))
            .collect()
    }

    pub(super) fn record_receipt(&mut self, path: &Path, result: &str) -> Result<(), &'static str> {
        let receipt: serde_json::Value =
            serde_json::from_str(result).map_err(|_| "无效的文件回执")?;
        let saved = Path::new(receipt["path"].as_str().ok_or("缺少文件路径")?);
        let digest = receipt["sha256"].as_str().ok_or("缺少文件摘要")?;
        let path = dunce::simplified(path);
        let path: &Path = &path;
        if !path.starts_with(&self.workspace)
            || dunce::simplified(saved).as_os_str() != path.as_os_str()
            || digest.len() != 64
            || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("文件回执与实际操作不匹配");
        }
        let digest = digest.to_ascii_lowercase();
        self.receipts.insert(path.to_path_buf(), digest.clone());
        self.record_write(path, Some(digest));
        Ok(())
    }

    pub(super) fn has_receipts(&self) -> bool {
        !self.receipts.is_empty()
    }

    pub(super) fn complete(&mut self) {
        self.completed = true;
    }

    pub(super) fn load(folder: &Path) -> Result<Self, String> {
        let path = folder.join("desktop-delivery.json");
        let metadata = match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            other => other.map_err(|e| e.to_string())?,
        };
        if !metadata.is_file() || metadata.len() > 128 * 1024 {
            return Err("交付任务记录不是有效的普通文件或超过大小上限".into());
        }
        serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| format!("交付任务记录无法恢复，原记录已保留：{e}"))
    }

    pub(super) fn save(&self, folder: &Path) -> Result<(), String> {
        use std::io::Write;
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        // Win32 rename needs the extended path for long session directories.
        // Keep it local to this write so the workspace identity is unchanged.
        #[cfg(windows)]
        let folder = &std::fs::canonicalize(folder).map_err(|e| e.to_string())?;
        let mut file = tempfile::NamedTempFile::new_in(folder).map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        if bytes.len() > 128 * 1024 {
            return Err("交付任务记录超过大小上限".into());
        }
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        file.as_file().sync_all().map_err(|e| e.to_string())?;
        file.persist(folder.join("desktop-delivery.json"))
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(super) enum Refusal {
    Read(PathBuf),
    Reads(Vec<PathBuf>),
    Write(Vec<PathBuf>),
    Local(String),
    Web,
    Unknown,
}

pub(super) fn resolved_target(p: &Path) -> Option<PathBuf> {
    // A dangling symlink is not a missing leaf. Resolving it must fail,
    // otherwise a later create could follow it to an unreviewed location.
    let ancestor = p.ancestors().find(
        |a| !matches!(a.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound),
    )?;
    let canonical = dunce::canonicalize(ancestor).ok()?;
    let rest = p.strip_prefix(ancestor).ok()?;
    // Joining an empty suffix adds a trailing separator. On a regular file
    // that makes metadata() fail, losing its device/inode identity.
    if rest.as_os_str().is_empty() {
        return Some(canonical);
    }
    rest.components()
        .all(|c| matches!(c, Component::Normal(_)))
        .then(|| canonical.join(rest))
}

fn overlaps(a: &Path, b: &Path) -> bool {
    // Compare the normalized destination, including through symlinked parents
    // for files that have not been created yet. Unknown paths fail closed.
    let (Some(a), Some(b)) = (resolved_target(a), resolved_target(b)) else {
        return true;
    };
    #[cfg(unix)]
    if let (Ok(left), Ok(right)) = (a.metadata(), b.metadata()) {
        use std::os::unix::fs::MetadataExt;
        if left.dev() == right.dev() && left.ino() == right.ino() {
            return true;
        }
    }
    a.starts_with(&b) || b.starts_with(&a)
}

/// Verify only actual host receipts. Other files are checked by Observation
/// before publication, with no assumption that a mentioned name is mandatory.
pub(super) async fn missing_outputs(delivery: &DesktopDelivery, cwd: &Path) -> Vec<String> {
    let root = match tokio::fs::canonicalize(cwd).await {
        Ok(root) => root,
        Err(_) => {
            return delivery
                .receipts
                .keys()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
        }
    };
    let mut missing = Vec::new();
    for (path, expected) in &delivery.receipts {
        if delivery.blocks_read(path) {
            missing.push(path.to_string_lossy().into_owned());
            continue;
        }
        let checked = async {
            let canonical = tokio::fs::canonicalize(path).await.ok()?;
            if !canonical.starts_with(&root)
                || dunce::simplified(&canonical) != dunce::simplified(path)
            {
                return None;
            }
            let metadata = tokio::fs::symlink_metadata(path).await.ok()?;
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() == 0 {
                return None;
            }
            let expected = expected.clone();
            let valid = tokio::task::spawn_blocking(move || {
                use sha2::{Digest, Sha256};
                use std::io::Read;
                let Ok(file) = std::fs::File::open(&canonical) else {
                    return false;
                };
                let mut digest = Sha256::new();
                if metadata.len() > 128 * 1024 * 1024
                    || std::io::copy(&mut file.take(metadata.len() + 1), &mut digest).ok()
                        != Some(metadata.len())
                    || format!("{:x}", digest.finalize()) != expected
                {
                    return false;
                }
                echo_agent_tools::desktop_outputs::readable(&canonical)
            })
            .await
            .ok()?;
            valid.then_some(())
        };
        if !matches!(
            tokio::time::timeout(std::time::Duration::from_secs(2), checked).await,
            Ok(Some(()))
        ) {
            missing.push(path.to_string_lossy().into_owned());
        }
    }
    missing
}

pub(super) const JSON_PREFIX: &str = "desktop-json-";

pub(super) fn memory_tool(name: &str) -> bool {
    matches!(
        name,
        "memory_search" | "memory_get" | "memory_manage" | "memory_list" | "conversation_history"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[tokio::test]
    async fn long_windows_session_folder_persists_delivery_and_documents() {
        use echo_agent_tools::implementations::read_file::document;
        use echo_agent_tools::types::resources::{Resources, SessionFolder};
        use std::os::windows::ffi::OsStrExt;

        let root = tempfile::tempdir().unwrap();
        // Also cover a directory that fits MAX_PATH until the leaf is appended.
        for length in [246_usize, 287] {
            let base = dunce::simplified(root.path()).join("session".repeat(10));
            let pad = length.saturating_sub(base.as_os_str().encode_wide().count() + 1);
            let folder = base.join("x".repeat(pad.max(1)));
            let delivery = DesktopDelivery::default().begin_turn(root.path(), "turn", None);
            delivery.save(&folder).unwrap();
            DesktopDelivery::load(&folder)
                .unwrap()
                .save(&folder)
                .unwrap();
            assert!(folder.join("desktop-delivery.json").is_file());
            let mut resources = Resources::new();
            resources.insert(SessionFolder(folder.clone()));
            document::begin_task(&resources.into_shared(), "objective", "turn", false, false)
                .await
                .unwrap();
            assert!(folder.join("documents").join("task.json").is_file());
        }
    }

    async fn missing_outputs(paths: &[PathBuf], cwd: &Path) -> Vec<String> {
        use sha2::{Digest, Sha256};
        let mut delivery = DesktopDelivery::default();
        for p in paths {
            delivery.receipts.insert(
                p.clone(),
                format!("{:x}", Sha256::digest(std::fs::read(p).unwrap_or_default())),
            );
        }
        super::missing_outputs(&delivery, cwd).await
    }

    #[test]
    fn only_a_bound_unfinished_turn_can_reuse_state() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut d = DesktopDelivery::default().begin_turn(root, "a", None);
        d.declare_outputs(&["summary.txt".into(), "report.xlsx".into()])
            .unwrap();
        d.refuse(Refusal::Unknown);
        d.save(root).unwrap();
        let prev = DesktopDelivery::load(root).unwrap();
        let resumed = prev.clone().begin_turn(root, "b", Some("a"));
        assert!(resumed.continuing && resumed.has_refusal());
        assert_eq!(resumed.operation_scope, "a");
        assert_eq!(
            resumed.unverified(&[root.join("summary.txt")]),
            vec!["report.xlsx"]
        );
        let mut completed = prev.clone();
        completed.complete();
        for fresh in [
            prev.clone().begin_turn(root, "b", None),
            prev.clone().begin_turn(root, "b", Some("stale")),
            prev.begin_turn(&root.join("other"), "b", Some("a")),
            completed.begin_turn(root, "b", Some("a")),
        ] {
            assert!(!fresh.continuing && !fresh.has_refusal());
            assert!(fresh.expected_outputs.is_empty());
            assert_eq!(fresh.operation_scope, "b");
        }
    }

    #[test]
    fn goal_resume_reuses_only_its_own_unfinished_work() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut d = DesktopDelivery::default().begin_goal(root, "a", "goal-1".into());
        d.refuse(Refusal::Read(root.join("data")));
        d.save(root).unwrap();
        let d = DesktopDelivery::load(root).unwrap();
        assert!(d
            .clone()
            .begin_goal(root, "b", "goal-1".into())
            .has_refusal());
        assert!(!d
            .clone()
            .begin_goal(root, "b", "goal-2".into())
            .has_refusal());
        let mut d = d;
        d.declare_outputs(&["report.txt".into()]).unwrap();
        let mut other = d.begin_turn(root, "b", Some("a"));
        assert!(!other.has_refusal() && other.expected_outputs.is_empty());
        other.complete();
        other.begin_turn(root, "c", None).save(root).unwrap();
        let restored = DesktopDelivery::load(root).unwrap();
        let resumed = restored.clone().begin_goal(root, "d", "goal-1".into());
        assert!(resumed.has_refusal() && resumed.continuing);
        assert_eq!(resumed.operation_scope, "a");
        assert_eq!(resumed.expected_outputs, [root.join("report.txt")]);
        assert!(!restored.begin_goal(root, "d", "other".into()).has_refusal());
    }

    fn hash(data: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(data))
    }

    #[test]
    fn phase5_task_folder_refused_external_changes_stay_missing_after_resume() {
        use echo_agent_tools::desktop_outputs::{list, Observation};
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        let root = folder.join("Tasks/018e927e-5953-7817-8b19-9b41c9b51dc4");
        std::fs::create_dir_all(&root).unwrap();
        let root = dunce::canonicalize(root).unwrap();
        let allowed = root.join("mine.txt");
        let refused = root.join("external.txt");
        let mut d = DesktopDelivery::default().begin_turn(&root, "a", None);
        d.declare_outputs(&["mine.txt".into(), "external.txt".into()])
            .unwrap();
        let before = Observation::begin(&root, &[]).unwrap();
        d.refuse(Refusal::Read(refused.clone()));
        std::fs::write(&refused, "ambient").unwrap();
        std::fs::write(&allowed, "first").unwrap();
        d.record_write(&allowed, Some(hash(b"first")));
        let verified = d.publish_outputs(before, folder).unwrap();
        assert_eq!(verified, vec![allowed.clone()]);
        assert_eq!(d.unverified(&verified), ["external.txt"]);
        d.save(folder).unwrap();

        let resumed = DesktopDelivery::load(folder)
            .unwrap()
            .begin_turn(&root, "b", Some("a"));
        assert!(resumed.blocks_read(&refused));
        let before = Observation::begin(&root, &[]).unwrap();
        std::fs::write(&refused, "other").unwrap();
        std::fs::write(&allowed, "other").unwrap();
        let verified = resumed.publish_outputs(before, folder).unwrap();
        assert!(verified.is_empty());
        assert_eq!(resumed.unverified(&verified), ["mine.txt", "external.txt"]);
        let rows = list(folder, &root).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, allowed);
        assert_eq!(rows[0].prompt_id, "a");
    }

    #[test]
    fn output_replaced_after_write_is_not_verified_even_at_same_size_and_mtime() {
        use echo_agent_tools::desktop_outputs::Observation;
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let path = root.join("summary.txt");
        let mut d = DesktopDelivery::default().begin_turn(&root, "a", None);
        let observation = Observation::begin(&root, &[]).unwrap();
        std::fs::write(&path, "first").unwrap();
        let modified = path.metadata().unwrap().modified().unwrap();
        d.record_write(&path, Some(hash(b"first")));
        d.declare_outputs(&["summary.txt".into()]).unwrap();
        std::fs::write(&path, "other").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert!(d.publish_outputs(observation, &root).unwrap().is_empty());
        assert_eq!(d.unverified(&[]), ["summary.txt"]);
        assert!(echo_agent_tools::desktop_outputs::list(&root, &root)
            .unwrap()
            .iter()
            .all(|r| r.removed));
    }

    #[test]
    fn only_unchanged_outputs_from_this_task_survive_a_pause() {
        use echo_agent_tools::desktop_outputs::Observation;
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let path = root.join("verified.txt");
        let mut d = DesktopDelivery::default().begin_turn(&root, "a", None);
        d.declare_outputs(&["verified.txt".into(), "pending.txt".into()])
            .unwrap();
        let observe = || Observation::begin(&root, &[]).unwrap();
        let before = observe();
        std::fs::write(&path, "hello").unwrap();
        d.record_write(&path, Some(hash(b"hello")));
        assert_eq!(
            d.publish_outputs(before, &root).unwrap(),
            vec![path.clone()]
        );
        d.save(&root).unwrap();
        let resumed = DesktopDelivery::load(&root)
            .unwrap()
            .begin_turn(&root, "b", Some("a"));
        let verified = resumed.publish_outputs(observe(), &root).unwrap();
        assert_eq!(resumed.unverified(&verified), vec!["pending.txt"]);
        std::fs::write(path, "edited elsewhere").unwrap();
        assert!(resumed
            .publish_outputs(observe(), &root)
            .unwrap()
            .is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_write_and_receipt_paths_match_simplified_workspace() {
        use echo_agent_tools::desktop_outputs::Observation;
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let verbatim = |path: &Path| PathBuf::from(format!(r"\\?\{}", path.display()));
        let path = root.join("report.txt");
        let target = verbatim(&path);
        assert_ne!(target, path);

        let mut d = DesktopDelivery::default().begin_turn(&root, "a", None);
        d.declare_outputs(&["report.txt".into()]).unwrap();
        let observation = Observation::begin(&root, &[]).unwrap();
        std::fs::write(&path, "hello").unwrap();
        d.record_write(&target, Some(hash(b"hello")));
        assert!(d.written_by.contains_key(&path));
        let verified = d.publish_outputs(observation, &root).unwrap();
        assert_eq!(verified, vec![path.clone()]);
        assert!(d.unverified(&verified).is_empty());

        let mut receipt = DesktopDelivery::default().begin_turn(&root, "b", None);
        receipt.declare_outputs(&["receipt.txt".into()]).unwrap();
        let receipt_path = root.join("receipt.txt");
        std::fs::write(&receipt_path, "ok").unwrap();
        let expected = hash(b"ok");
        let payload = serde_json::json!({"path": receipt_path, "sha256": expected}).to_string();
        receipt
            .record_receipt(&verbatim(&receipt_path), &payload)
            .unwrap();
        assert_eq!(
            receipt.receipts.get(&receipt_path).map(String::as_str),
            Some(expected.as_str())
        );
    }

    #[test]
    fn inputs_protect_only_the_owning_session_without_claiming_files_are_missing() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let path = root.join("same.txt");
        std::fs::write(&path, "old").unwrap();
        let _inputs = echo_agent_tools::desktop_outputs::bind_inputs(
            "a",
            &[path.to_string_lossy().into_owned()],
        );
        let mut a = DesktopDelivery::default().begin_turn(&root, "pa", None);
        let mut b = DesktopDelivery::default().begin_turn(&root, "pb", None);
        for (task, session) in [(&mut a, "a"), (&mut b, "b")] {
            task.bind_review_session(session.into());
            task.declare_outputs(&["same.txt".into()]).unwrap();
            assert!(task.missing_declared_outputs().is_empty());
            assert!(task.missing_declared(&[], &[]).is_empty());
        }
        assert!(a.unconfirmed_declared(&[], &[]).is_empty());
        assert_eq!(b.unconfirmed_declared(&[], &[]), ["same.txt"]);
        std::fs::write(&path, "new").unwrap();
        assert!(a.publish_review(&root, "a", &[]).unwrap().is_empty());
        assert_eq!(b.publish_review(&root, "b", &[]).unwrap(), [path]);
    }

    #[test]
    fn unchanged_outputs_are_disclosed_without_becoming_receipts() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        std::fs::write(root.join("old.txt"), "unchanged").unwrap();
        let mut task = DesktopDelivery::default().begin_turn(&root, "p", None);
        task.declare_outputs(&["old.txt".into(), "absent.txt".into()])
            .unwrap();
        let observed = task.publish_review(&root, "s", &[]).unwrap();
        assert!(observed.is_empty());
        assert_eq!(task.unconfirmed_declared(&[], &observed), ["old.txt"]);
        assert_eq!(task.missing_declared(&[], &observed), ["absent.txt"]);
    }

    #[test]
    fn observed_script_output_is_displayable_but_never_journaled() {
        use echo_agent_tools::desktop_outputs::{list, list_for_display, Observation};
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let folder = temp.path().join("session");
        std::fs::create_dir_all(&folder).unwrap();
        let mut d = DesktopDelivery::default().begin_turn(&root, "p", None);
        d.declare_outputs(&["chart.png".into()]).unwrap();
        let observation = Observation::begin(&root, &[]).unwrap();
        let path = root.join("chart.png");
        std::fs::write(&path, "png").unwrap();
        let verified = d.publish_outputs(observation, &folder).unwrap();
        assert!(verified.is_empty());
        let observed = d.publish_review(&folder, "s", &verified).unwrap();
        assert_eq!(observed, vec![path.clone()]);
        let rows = list_for_display(&folder, &root).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].pending_verification && !rows[0].output.removed);
        assert!(list(&folder, &root).unwrap().is_empty());
        assert!(d.missing_declared(&verified, &observed).is_empty());
        assert!(d.missing_declared_outputs().is_empty());

        let mut missing = DesktopDelivery::default().begin_turn(&root, "q", None);
        missing.declare_outputs(&["missing.png".into()]).unwrap();
        assert_eq!(missing.missing_declared_outputs(), vec!["missing.png"]);
        assert_eq!(missing.missing_declared(&[], &[]), vec!["missing.png"]);
    }

    #[test]
    fn legacy_inferred_requirements_are_never_restored() {
        let d: DesktopDelivery = serde_json::from_value(serde_json::json!({
            "json_shape":"array", "paths":["unrequested.docx"], "declined":"read_file"
        }))
        .unwrap();
        assert!(d.expected_outputs.is_empty());
        assert!(d.blocks_read(Path::new("file")));
        let serialized = serde_json::to_value(d).unwrap();
        assert!(serialized.get("paths").is_none() && serialized.get("json_shape").is_none());
    }

    #[test]
    fn pending_plans_require_progress_or_matching_writes_before_warning() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut task = DesktopDelivery::default().begin_turn(root, "first", None);
        let pending = serde_json::json!({"todos":[{"id":"a","status":"pending"}], "expectedOutputs":["a.txt", "b.txt"]});
        task.update_plan(&pending, false).unwrap();
        task.record_write(&root.join("unrelated.txt"), Some(hash(b"content")));
        assert!(!serde_json::to_string(&task)
            .unwrap()
            .contains("unrelated.txt"));
        assert!(task.unverified(&[]).is_empty());
        let mut started = task.clone();
        started
            .update_plan(
                &serde_json::json!({"todos":[{"id":"a","status":"completed"}]}),
                true,
            )
            .unwrap();
        assert_eq!(started.unverified(&[]), ["a.txt", "b.txt"]);
        started.update_plan(&pending, true).unwrap();
        assert_eq!(started.unverified(&[]), ["a.txt", "b.txt"]);
        task.declare_outputs(&[]).unwrap();
        task.record_write(&root.join("a.txt"), Some(hash(b"content")));
        task.update_plan(&pending, false).unwrap();
        assert_eq!(task.unverified(&[root.join("a.txt")]), ["b.txt"]);
    }

    #[test]
    fn declared_list_is_replaceable_and_never_counts_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("old.txt"), "old").unwrap();
        let mut d = DesktopDelivery::default().begin_turn(root, "a", None);
        d.declare_outputs(&["old.txt".into(), "nested/new.txt".into()])
            .unwrap();
        assert_eq!(d.unverified(&[]), vec!["old.txt", "nested/new.txt"]);
        for raw in ["", "../outside", "/tmp/a", "out/*", ".secret"] {
            assert!(d.declare_outputs(&[raw.into()]).is_err());
        }
        assert_eq!(d.expected_outputs.len(), 2);
        d.declare_outputs(&[]).unwrap();
        assert!(d.unverified(&[]).is_empty());
    }

    #[test]
    #[cfg(unix)]
    fn refusal_covers_aliases_and_new_files_under_symlinked_parents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("actual")).unwrap();
        std::fs::write(root.join("actual/data"), "abc").unwrap();
        std::fs::hard_link(root.join("actual/data"), root.join("copy")).unwrap();
        std::os::unix::fs::symlink(root.join("actual"), root.join("alias")).unwrap();
        let mut d = DesktopDelivery::default().begin_turn(root, "a", None);
        d.refuse(Refusal::Read(root.join("actual/data")));
        d.refuse(Refusal::Write(vec![root.join("actual/new")]));
        assert!(d.blocks_read(&root.join("copy")));
        assert!(d.blocks_read(&root.join("alias/data")));
        assert!(d.blocks(&Refusal::Write(vec![root.join("alias/new")])));
    }

    #[test]
    fn refusals_block_equivalent_targets_and_unknown_effects_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("nested")).unwrap();
        let mut d = DesktopDelivery::default().begin_turn(root, "a", None);
        d.refuse(Refusal::Write(vec![root.join("a")]));
        assert!(d.blocks(&Refusal::Write(vec![root.join("nested/../a")])));
        assert!(!d.blocks(&Refusal::Read(root.join("a"))));
        assert!(!d.blocks(&Refusal::Write(vec![root.join("b")])));
        assert!(d.blocks(&Refusal::Unknown));
        d.refuse(Refusal::Read(root.join("nested")));
        assert!(d.blocks_read(&root.join("nested/secret.txt")));
        assert!(!d.blocks_read(&root.join("other.txt")));
        let mut task =
            echo_agent_tools::implementations::read_file::document::DocumentTask::default();
        let secret = root
            .join("nested/secret.txt")
            .to_string_lossy()
            .into_owned();
        let allowed = root.join("other.txt").to_string_lossy().into_owned();
        task.required_sources
            .extend([secret.clone(), allowed.clone()]);
        task.documents.insert(secret.clone(), Default::default());
        d.filter_refused_sources(&mut task);
        assert!(!task.documents.contains_key(&secret));
        assert_eq!(
            task.required_sources.into_iter().collect::<Vec<_>>(),
            [allowed]
        );
        assert!(!d.blocks(&Refusal::Local("office_calculate".into())));
        assert!(!d.blocks(&Refusal::Web));
        d.refuse(Refusal::Reads(vec![
            root.join("docs/one"),
            root.join("docs/two"),
        ]));
        assert!(d.blocks_read(&root.join("docs/two")));
        assert!(d.blocks(&Refusal::Reads(vec![
            root.join("docs/one"),
            root.join("unrelated")
        ])));
        assert!(!d.blocks(&Refusal::Write(vec![root.join("independent")])));
        assert!(!d.blocks(&Refusal::Web));
        d.refuse(Refusal::Web);
        assert!(d.blocks(&Refusal::Web));
        assert!(!d.blocks(&Refusal::Write(vec![root.join("b")])));
        d.refuse(Refusal::Unknown);
        assert!(d.blocks(&Refusal::Write(vec![root.join("b")])));
    }

    #[tokio::test]
    async fn verify_each_receipt_independently_across_resume() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let mut d = DesktopDelivery::default().begin_turn(&root, "a", None);
        d.declare_outputs(&["future.txt".into(), "summary.txt".into()])
            .unwrap();
        for name in ["original.txt", "summary.txt"] {
            let path = root.join(name);
            std::fs::write(&path, name).unwrap();
            let receipt =
                serde_json::json!({"path":path,"sha256":format!("{:x}", Sha256::digest(name))})
                    .to_string();
            assert!(d.record_receipt(&root.join("other.txt"), &receipt).is_err());
            d.record_receipt(&path, &receipt).unwrap();
        }
        d.save(&root).unwrap();
        let d = DesktopDelivery::load(&root)
            .unwrap()
            .begin_turn(&root, "b", Some("a"));
        assert!(super::missing_outputs(&d, &root).await.is_empty());
        assert_eq!(d.unverified(&[]), vec!["future.txt"]);
        std::fs::write(root.join("summary.txt"), "changed.txt").unwrap();
        let next = d.clone().begin_turn(&root, "c", None);
        assert!(!next.has_receipts());
        assert_eq!(next.operation_scope, "c");
        assert_eq!(
            super::missing_outputs(&d, &root).await,
            vec![root.join("summary.txt").to_string_lossy()]
        );
    }

    #[test]
    fn corrupt_delivery_journal_is_reported_and_preserved() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("desktop-delivery.json");
        assert!(DesktopDelivery::load(folder.path())
            .unwrap()
            .expected_outputs
            .is_empty());
        std::fs::write(&path, b"broken").unwrap();
        assert!(DesktopDelivery::load(folder.path()).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"broken");
    }
    #[tokio::test]
    async fn checks_regular_nonempty_outputs_and_office_signatures() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let a = root.join("a.xlsx");
        assert_eq!(
            missing_outputs(std::slice::from_ref(&a), &root).await.len(),
            1
        );
        tokio::fs::write(&a, b"not an office file").await.unwrap();
        assert_eq!(
            missing_outputs(std::slice::from_ref(&a), &root).await.len(),
            1
        );
        tokio::fs::write(&a, b"PK\x03\x04header").await.unwrap();
        assert_eq!(
            missing_outputs(std::slice::from_ref(&a), &root).await.len(),
            1
        );
        let txt = root.join("交接记录.txt");
        tokio::fs::write(&txt, "内容").await.unwrap();
        assert!(missing_outputs(&[txt], &root).await.is_empty());
        tokio::fs::remove_file(&a).await.unwrap();
        tokio::fs::create_dir(&a).await.unwrap();
        assert_eq!(missing_outputs(&[a], &root).await.len(), 1);
    }
}
